# 技术设计：动态模型池与阶段并发感知路由

## 1. 架构总览与模块边界

本变更在既有三层路由体系（宿主机设置 / Bot 覆盖 / 仓库配置）之上，将静态硬编码模型配置替换为**探测 + 元数据推荐 + 双层并发计数 + 四阶段过滤管线**，保持 `teamCollabSettings.version = 1` 且零 SQLite DDL 改动。

```mermaid
flowchart LR
  Snap["paseo.providers.snapshot()"] --> Picker["shared/bot-model-picker.ts"]
  Pricing["ModelsDevPricingService"] --> Rec["server/model-pool-recommender.ts"]
  Picker --> Rec
  Settings["HostModelRoutingSettings (v1)"] --> Router["server/model-router.ts"]
  Rec --> Router
  Failover["RoutingFailoverManager (dual-layer concurrency + CB)"] --> Router
  Router --> Runtime["bot-runtime.ts / bot-tools.ts"]
  Router --> Rpc["pool.inspect & routing.preview RPC"]
  Rpc --> Ui["client/model-routing-settings-section.tsx"]
```

核心模块职责：

- `shared/model-routing.ts`：纯 Zod 契约、抽象档位、8 阶段预设骨架、多档辅助函数、负载均衡模式类型、零 `node:*` 且 Hermes 安全。
- `shared/model-pricing.ts` & `server/models-dev-pricing.ts`：扩展 `models.dev` 元数据解析（`supportsTools` / `supportsVision` / `supportsReasoning` / `family`），兼容旧缓存。
- `server/model-pool-recommender.ts`：无厂商硬编码的动态冷启动推荐器，将宿主实时快照与定价元数据合成为推荐模型池与档位有序清单。
- `server/routing-failover.ts`：在保留 `providerConcurrencyLimits` 基础上，新增精确 `provider/model` 级并发计数、软/硬状态查询与占用率计算。
- `server/model-router.ts`：移除所有厂商模型特判，实现固定四阶段过滤与 `priority` / `overflow` / `least_loaded` 选优，并输出结构化 dry-run 诊断轨迹。
- `shared/contracts.ts` & `index.server.ts`：新增模型池巡检与路由试算只读 RPC。
- `client/model-routing-settings-section.tsx`：三区块产品化设置界面（模型池管理、档位与阶段编排、实时试算预览条）。

---

## 2. 零硬编码与历史补丁处置

### 2.1 移除清单

| 位置                                                                   | 当前硬编码内容                                                                                 | 改造方案                                                                                                                                                           |
| :--------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared/model-routing.ts` `cloneDefaultRoutingPresets()`               | `gemini-4-neon`、`gemini-4-hydrogen`、`pi/custom/glm-5.4`、`orchestrator-neon`                 | 清空全部内置预设的 `primary`、`preferredModels`、`fallbackChain`、`disallowedFallbacks`；仅保留抽象骨架字段                                                        |
| `shared/model-routing.ts` `DEFAULT_PROVIDER_CONCURRENCY_LIMITS`        | `{ pi: 2 }`                                                                                    | 改为空对象 `{}`；用户已持久化在 `team-collab.json` 中的 `providerConcurrencyLimits` 原样保留生效                                                                   |
| `shared/model-routing.ts` `normalizeRoutingPresetDefaults()`           | `isUntouchedLegacyReview` 自动注入 `pi/custom/glm-5.4` / `gemini-4-neon` / `orchestrator-neon` | 仅补齐厂商无关结构默认值（`firstByteTimeoutSec`、`review` 的 `maxToolCalls: 25`、老配置缺省 `loadBalanceMode` 兜底 `"priority"`）                                  |
| `server/model-router.ts`                                               | `isOrchestratorNeonSpec()` 与 `pushCandidate({ provider: "claude", source: "default" })`       | 删除 `isOrchestratorNeonSpec()`（改由 `catalog[spec].excludePresets` 与 `tierModels` 排序表达）；无任何可用候选时返回 `capability_unavailable` 而非拼造 `"claude"` |
| `server/bot-runtime.ts`                                                | `else if (bot.model) { normalizedBotSpec = "claude/" + bot.model }`                            | 当 `bot.provider` 缺失但 `bot.model` 存在时，从宿主快照反查所属 `provider`，未命中时不硬拼 `"claude/"`                                                             |
| `client/model-routing-settings-section.tsx` 与 `client/locales/*.json` | `antigravity/gemini-4-hydrogen`、`gpt-5*`、`custom/gemini-pro` 占位符                          | 改为通用中性占位符（如 `provider/model`）并优先以模型池下拉选择器替代自由文本输入                                                                                  |

### 2.2 历史 `LEGACY_REVIEW_*` 迁移补丁评估

- 已暂停 PR #111 曾计划在 `shared/model-routing.ts` 引入 `LEGACY_REVIEW_PREFERRED_MODELS` / `LEGACY_REVIEW_FALLBACK_CHAIN` 常量，把旧配置里的 `pi/custom/glm-5.4` 自动迁移为 `glm-acp-agent/glm-5.4` 等厂商模型。
- **架构决策：拒绝引入任何 `LEGACY_REVIEW_*` 补丁**。原因如下：
  1. 在开源代码中维护特定厂商的历史型号迁移表，会持续产生模型名债务，且误伤真正希望保留自定义配置的用户。
  2. 新架构下，旧配置里已保存的模型名原样保留；若某旧模型在当前宿主机快照中已下线，Stage 2 实时可用性过滤会自动跳过它，并自然回落到该档位动态池中的健康候选，无需写死替换映射。

### 2.3 `inferProviderFamily()` 优先级调整

用于异构审查跨家族排重的家族推导改为三级来源，逐步弱化静态关键词：

1. 宿主机 `catalog[spec].family`（管理员可编辑，最高优先级）。
2. `ModelsDevPricingService.resolve(provider, model)` 返回的规范 `family` 或 `providerId`（动态外部元数据）。
3. 兜底推导：若为单厂商 provider 则归一化取 `providerId`；仅在聚合型 provider 且无外部元数据时做通用前缀提取，不在路由默认配置中引用具体型号名。

---

## 3. 数据契约设计（`version: 1` 零破坏兼容）

> 严格约束：不使用 `.transform()` 或 `z.preprocess()`，保证 `z.toJSONSchema(teamCollabSettings.schema)` 通过；所有新增持久化字段均附 `.catch(...)` 与 `.default(...)`（或 `.optional().catch(undefined)`）。

### 3.1 内置阶段预设骨架（8 个，Decision 1B）

在 `cloneDefaultRoutingPresets()` 中新增 `coordinator`，全部预设不包含任何模型名；内置骨架默认 `loadBalanceMode` 按阶段负载特征设定（同时 `RoutingPresetSchema` 对老配置中缺省 `loadBalanceMode` 的已存预设仍默认解析为 `"priority"`，不改变存量用户行为）：

| Preset ID     | `tier`     | `loadBalanceMode` | `readonly` | `leaf`  | `heterogeneous` | `firstByteTimeoutSec` | 其他默认属性                       |
| :------------ | :--------- | :---------------- | :--------- | :------ | :-------------- | :-------------------- | :--------------------------------- |
| `coordinator` | `standard` | `priority`        | `false`    | `false` | `false`         | `60`                  | Bot 主编排线程骨架，允许派发子代理 |
| `scout`       | `fast`     | `least_loaded`    | `true`     | `true`  | `false`         | `60`                  | 只读快速检索                       |
| `scheduled`   | `fast`     | `least_loaded`    | `false`    | `true`  | `false`         | `60`                  | 定时任务默认骨架                   |
| `impl`        | `standard` | `overflow`        | `false`    | `true`  | `false`         | `60`                  | 常规实现主干                       |
| `plan`        | `plan`     | `priority`        | `false`    | `true`  | `false`         | `60`                  | `stepDownOnPlanApprove: "impl"`    |
| `architect`   | `plan`     | `priority`        | `false`    | `true`  | `false`         | `60`                  | `stepDownOnPlanApprove: "impl"`    |
| `review`      | `review`   | `overflow`        | `true`     | `true`  | `true`          | `45`                  | `maxToolCalls: 25`                 |
| `peak`        | `max`      | `priority`        | `false`    | `true`  | `false`         | `60`                  | 高难排障峰值档                     |

### 3.2 `RoutingCatalogEntrySchema`（一模多档模型池条目）

Key 为精确 `provider/model`（兼容旧版裸 `provider` key）：

```ts
export const ROUTING_LOAD_BALANCE_MODES = ["priority", "overflow", "least_loaded"] as const;
export const RoutingLoadBalanceModeSchema = z.enum(ROUTING_LOAD_BALANCE_MODES);
export type RoutingLoadBalanceMode = z.infer<typeof RoutingLoadBalanceModeSchema>;

export const ROUTING_CATALOG_SOURCES = ["auto", "manual"] as const;
export const RoutingCatalogSourceSchema = z.enum(ROUTING_CATALOG_SOURCES);

export const RoutingCatalogEntrySchema = z.object({
  enabled: z.boolean().catch(true).default(true),
  family: z.string().trim().min(1).max(64).catch("unknown").default("unknown"),
  tier: RoutingTierSchema.optional().catch(undefined), // 旧配置单档位向后兼容字段
  tiers: z.array(RoutingTierSchema).max(5).optional().catch(undefined), // 新多档归属
  caps: RoutingModelCapabilitiesSchema.catch(() => ({})).default(() => ({})),
  softConcurrencyLimit: z.number().int().min(1).max(100).optional().catch(undefined),
  hardConcurrencyLimit: z.number().int().min(1).max(100).optional().catch(undefined),
  excludePresets: z
    .array(z.string().trim().min(1).max(64))
    .max(32)
    .catch(() => [])
    .default(() => []),
  thinkingOptionId: z.string().trim().min(1).max(64).optional().catch(undefined),
  source: RoutingCatalogSourceSchema.optional().catch(undefined),
});
```

兼容归一化函数（纯函数，放 `shared/model-routing.ts`）：

- `resolveCatalogEntryTiers(entry)`:
  - 若 `Array.isArray(entry.tiers)`，去重保序返回 `entry.tiers`（允许显式空数组 `[]`，表示已录入池但暂不参与任何档位自动路由）。
  - 否则若 `entry.tier` 存在，返回 `[entry.tier]`。
  - 否则返回 `["standard"]`。
- 写入对称性：UI 保存模型条目时同时写入 `tiers` 与 `tier: tiers[0]`（若 `tiers` 非空），确保降级回旧版插件时仍可读到主档位。
- 软硬阈值防御：运行时若某条旧/手改配置出现 `softConcurrencyLimit > hardConcurrencyLimit`，自动按 `effectiveSoft = Math.min(soft, hard)` 钳位；UI 保存前直接校验报错拦截。

### 3.3 `RoutingTierModelsSchema` 与 `HostModelRoutingSettingsSchema`

在 `HostModelRoutingSettingsSchema` 新增 `tierModels`（显式对象结构，避免 `z.record(z.enum(...))` 在 JSON Schema 转换时的兼容性风险）：

```ts
export const RoutingTierModelsSchema = z.object({
  fast: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
  standard: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
  plan: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
  review: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
  max: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
});
```

- `HostModelRoutingSettingsSchema` 新增：
  - `tierModels: RoutingTierModelsSchema.catch(() => cloneEmptyTierModels()).default(() => cloneEmptyTierModels())`
- `RoutingPresetSchema` 与 `BotRoutingPresetOverrideSchema` 新增：
  - `loadBalanceMode: RoutingLoadBalanceModeSchema.catch("priority").default("priority")`（老配置缺省该字段时保持 `"priority"`，新装默认骨架由 `cloneDefaultRoutingPresets()` 按 Decision 1B 写入；`BotRoutingPresetOverrideSchema` 中为 `.optional().catch(undefined)`）。
- 档位有序模型解析规则 `resolveOrderedTierModels(tier, settings)`:
  1. 先取 `settings.tierModels[tier]` 中已存在且未在 `catalog` 中显式 `enabled === false` 的项（严格保序）。
  2. 再追加 `settings.catalog` 中 `enabled !== false` 且 `resolveCatalogEntryTiers(entry).includes(tier)` 但未出现在 `tierModels[tier]` 的项，保证仅编辑 `entry.tiers` 也立即生效。

### 3.4 `ModelPriceEntrySchema` 能力元数据扩展

在 `shared/model-pricing.ts` 的 `ModelPriceEntrySchema` 新增可选字段（兼容既有 `models-dev-cache.json` `version: 1`）：

- `supportsTools: z.boolean().nullable().optional().catch(null)`（映射自 `models.dev` `tool_call`）
- `supportsVision: z.boolean().nullable().optional().catch(null)`（映射自 `attachment === true` 或 `modalities.input` 含 `"image"`）
- `supportsReasoning: z.boolean().nullable().optional().catch(null)`（映射自 `reasoning === true` 或 `cost.reasoning != null`）
- `family: z.string().nullable().optional().catch(null)`（映射自 `modObj.family` 或规范 `providerId`）

---

## 4. 动态冷启动模型池推荐算法（`server/model-pool-recommender.ts`）

### 4.1 触发与缓存边界

- **热路径（`ModelRouter.resolve`）**：不触发外网拉取，也不调用 `providers.refresh()`。仅读取 `ModelRouter` 30s TTL 快照缓存（通过 `shared/bot-model-picker.ts` 解码 `compactSnapshot` / `entries`）和 `ModelsDevPricingService` 当前内存缓存。
- 当 `hostSettings.catalog` 为空且 `hostSettings.tierModels` 全部为空数组时，按 `(snapshotFetchedAtMs, pricingLastFetchedAt)` 缓存合成一份内存态推荐模型池（`recommendedCatalog` + `recommendedTierModels`），不自动落盘改写用户设置。
- **设置页探测路径（`pool.inspect` RPC）**：允许管理员点击“重新探测”时走 `readProviderCatalogFromApi({ refresh: true })`（有界超时）+ `modelsDevPricing.ensureWarm()`，返回探测明细与可一键应用的推荐草案。

### 4.2 无厂商绑定启发式分组规则

对快照中 `available === true` 且 `isSelectable !== false` 的模型（`legacy === true` 默认标记 `enabled: false` 不参与自动分组）：

1. **元数据补全**：
   - 查 `modelsDevPricing.resolve(provider, modelId)`。
   - `caps.longContext`：`contextWindow !== null ? contextWindow >= 128_000 : undefined`。
   - `caps.vision`：`pricing?.supportsVision ?? undefined`。
   - `caps.tools`：`pricing?.supportsTools ?? true`（编码代理默认具备工具调用，除非外部元数据明确 `false`）。
   - `family`：优先 `pricing?.family` -> `pricing?.providerId` -> `inferProviderFamily(spec)`。
   - `hasThinking`：`(modelOption.thinkingOptions?.length ?? 0) > 0 || pricing?.supportsReasoning === true`。
   - `defaultThinkingOptionId`：优先模型自身的 `defaultThinkingOptionId` 或 `thinkingOptions.find(o => o.isDefault)?.id`。
2. **相对成本与能力分桶**（仅使用数值指标与通用英文尺度词，零具体型号硬编码）：
   - 存在价格元数据时计算加权单价 `blended = (inputPerMillionUsd + 3 * outputPerMillionUsd) / 4`，并对宿主机所有有价模型做分位排序：
     - **低成本区**（`blended <= 1.5` 或位于宿主机最低 35% 分位）：归入 `fast`；若宿主机无中价位模型则同时归入 `standard`。
     - **中成本均衡区**（`1.5 < blended <= 6.0` 或中段 35%–75% 分位）：归入 `standard`；若具备 `hasThinking` 则同时归入 `review`。
     - **高能力/高成本区**（`blended > 6.0` 或顶部 25% 分位，且具备 `hasThinking` 或 `contextWindow >= 128_000`）：归入 `plan`、`review`、`max`。
   - 价格缺失时（离线/私有模型）按结构信号分桶：
     - 通用轻量形容词（词边界匹配 `mini` / `nano` / `lite` / `tiny` / `small` / `fast` / `instant` / `flash`）-> `fast`。
     - 通用重型形容词（词边界匹配 `pro` / `max` / `ultra` / `large` / `reasoning` / `thinking`）或具备多档 `thinkingOptions`（`>= 3` 档）-> `["standard", "plan", "review", "max"]`（天然体现一模多档，不同阶段可通过预设 `thinkingOptionId` 区分思考深度）。
     - 其余默认模型（`isDefault` 或 `shownModels` 靠前）-> `standard`。
   - **排序与异构友好**：
     - 每个档位内按 `isDefault` -> `shownModels` 顺序 -> 档位适配度（`fast` 偏好低价，`plan`/`max` 偏好高能力与长上下文）排序。
     - `review` 档位若存在多个不同 `family`，将与 `standard` 首选模型不同家族的高能力模型排在前面，确保异构审查开箱即可命中跨家族候选。
   - **全档位保底**：若某档位分桶为空且宿主机存在至少 1 个可用模型，按邻近档位回填（`fast <- standard`、`plan <- max <- standard`、`review <- plan <- standard`、`max <- plan <- standard`）。

---

## 5. 双层并发计数与四阶段路由管线

### 5.1 `RoutingFailoverManager` 双层并发计数（`server/routing-failover.ts`）

保留现有供应商级硬上限（`providerConcurrencyLimits`），升级内部状态为双层映射：

- `activeSlotByAgentId: Map<string, { providerKey: string; modelSpecKey: string }>`
  - `providerKey`: `normalizeCircuitProviderKey(spec)`（小写 provider ID）
  - `modelSpecKey`: `normalizeModelSpecKey(spec)`（小写完整 `provider/model`；无模型段时退化为 `providerKey`）
- `concurrencyCountByProvider: Map<string, number>`
- `concurrencyCountByModel: Map<string, number>`

关键方法语义：

- `getCandidateConcurrency(providerSpec, catalogEntry, excludeAgentId?) -> CandidateConcurrencySnapshot`:

  ```ts
  export interface CandidateConcurrencySnapshot {
    readonly providerKey: string;
    readonly modelSpecKey: string;
    readonly providerActive: number;
    readonly providerHardLimit: number | null;
    readonly modelActive: number;
    readonly modelSoftLimit: number | null;
    readonly modelHardLimit: number | null;
    readonly hardLimited: boolean;
    readonly softSaturated: boolean;
    readonly occupancyRatio: number;
  }
  ```

  - 扣减 `excludeAgentId` 当前自身占用的槽位后计算：
    - `hardLimited = (providerHardLimit !== null && providerActive >= providerHardLimit) || (modelHardLimit !== null && modelActive >= modelHardLimit)`
    - `effectiveSoft = modelSoftLimit !== null ? (modelHardLimit !== null ? Math.min(modelSoftLimit, modelHardLimit) : modelSoftLimit) : null`
    - `softSaturated = effectiveSoft !== null && modelActive >= effectiveSoft`
    - `occupancyRatio`：
      - 若模型或供应商配置了任一上限（`modelDenom = modelHardLimit ?? modelSoftLimit`）：
        `occupancyRatio = Math.max(modelDenom ? modelActive / modelDenom : 0, providerHardLimit ? providerActive / providerHardLimit : 0)`
      - 若均未配置任何上限：`occupancyRatio = modelActive === 0 ? 0 : modelActive / 100`（保证空闲模型 `0` 最优，且无上限模型在并发较低时优于高占用受限模型）。

- `acquireConcurrencySlot(agentId, providerSpec, options?)`：
  - `enforceLimit !== false` 时校验 `!snapshot.hardLimited`（同时覆盖 `providerConcurrencyLimits` 与 `catalog[spec].hardConcurrencyLimit`；**永不因 `softConcurrencyLimit` 拒绝获取**）。
  - 同时递增 `concurrencyCountByProvider` 与 `concurrencyCountByModel`。
- `transferConcurrencySlot(fromKey, toAgentId, options?)` & `releaseConcurrencySlot(agentId)`：
  - 原子迁移/释放双层计数，延续既有 `recentCompletedTurns` 与 `hasCompletedFirstTurnSnapshot` 竞态防泄漏机制。
- `onTurnStart` / `onTurnEnd` / `forgetAgent`：保持与 `index.server.ts` 钩子签名向后兼容，`onTurnStart` 接收完整 `actualProvider`（`provider/model`）自动维护双层计数。

### 5.2 `ModelRouter.resolve()` 固定四阶段过滤优先级

在候选集合组装完成后（顺序：`explicitProvider` -> 阶段有序模型 `primary` / `preferredModels`（严格保序） -> 档位有序模型 `tierModels[effectiveTier]` + 其余匹配 `effectiveTier` 的已启用 `catalog` 项（或冷启动推荐池） -> `fallbackChain`（`peer_first` 先于 `tier_down`） -> `fallbackDefaultProvider` / `bot.provider/model` / 快照首个可用模型；跳过 `catalog[spec]?.enabled === false` 的非显式项），严格按以下 4 步执行：

1. **阶段 1：`excludePresets` / `disallowedFallbacks` / `requiredCaps` 过滤**
   - 非显式候选若 `catalog[spec]?.excludePresets.includes(presetId)` 或命中 `mergedPreset.disallowedFallbacks`，剔除并记录诊断原因 `exclude_preset` / `disallowed_fallback`。
   - 对照 `requiredCaps` 检查 `catalog[spec]?.caps`（冷启动态对照推荐池 `caps`），不满足者剔除并记录 `missing_caps`。
   - 剩余为空 -> 返回 `{ ok: false, reason: "capability_unavailable", ... }`。
2. **阶段 2：实时可用性 / 硬并发上限 / 熔断 / 排除列表过滤**
   - 宿主快照非空时：若对应 provider `available === false`，剔除（`provider_unavailable`）；若该 provider 返回了非空可选模型列表且候选含具体 `modelId` 但不在列表中且非 `source === "explicit"` / `manual` 自定义项，剔除（`model_unavailable`）。
   - `excludeProviders` 排重：若排除项包含 `/`，精确按 `modelSpecKey` 排除（不误杀同 provider 下其他健康模型）；若为裸 provider，则按 `providerKey` 排除整供应商。
   - 熔断过滤：`circuitBreaker.isOpen(cand.provider)` 为真则剔除（`circuit_open`）。
   - 硬并发上限过滤：`concurrency.hardLimited === true`（命中 `providerConcurrencyLimits` 或 `catalog[spec].hardConcurrencyLimit`）则剔除（`hard_concurrency_limit`）。
   - **关键约束**：本阶段**不检查** `softConcurrencyLimit`。
   - 剩余为空 -> 返回 `{ ok: false, reason: "circuit_open", ... }`（保持 `bot-runtime.ts` 重试与不回落旧路径语义）。
3. **阶段 3：异构跨家族排重**（仅当 `mergedPreset.heterogeneous && (producerProvider || producerFamily)`）
   - 筛出 `candProviderId !== producerProviderId && candLower !== producerLower && candFamily !== producerFamily` 的候选集 `heteroPool`。
   - 若 `heteroPool.length > 0`：进入阶段 4 的候选集为 `heteroPool`，`reason` 追加 `heterogeneous_selected`。
   - 否则若 `hostSettings.allowHeterogeneousDegradation !== false`：先优先取不同家族（`candFamily !== producerFamily`，兼容聚合多家族 provider）作为降级子集，仍为空则退回整个阶段 2 候选集；标记 `heterogeneousDegraded = true`，`reason` 追加 `heterogeneous_degraded`。
   - 否则：返回 `{ ok: false, reason: "heterogeneous_unavailable", ... }`。
4. **阶段 4：`loadBalanceMode` 选优**（在阶段 3 产出的 `selectionPool` 上执行）
   - **软饱和禁跨档降级红线**：`overflow` 和 `least_loaded` **只在同级候选池（阶段显式列表 + 目标档位 `tierModels`/匹配 `catalog` + `peer_first`）内分流**；同级全部软饱和（未撞硬上限或熔断）时选同级占用率最低者，**绝不因软饱和降档到 `tier_down` / `default`**，仅当同级池经阶段 2 硬过滤后为空才允许进入 `tier_down` / `default`。
   - `priority`（默认）：选 `selectionPool[0]`。
   - `overflow`：
     - 从前向后在同级候选池中找第一个 `!c.softSaturated` 的候选。
     - 若找到且不是 `selectionPool[0]`：选中该候选，设 `fallbackUsed = true`，`reason` 追加 `concurrency_overflow:<topSpec>-><selectedSpec>`（如 `concurrency_overflow:pi/m1->antigravity/m2`）。
     - 若同级池中**所有**候选均已 `softSaturated`（但因通过阶段 2，均未达硬上限或熔断）：在同级池内按 `(occupancyRatio ASC, modelActive ASC, providerActive ASC, originalIndex ASC)` 选出最低占用率候选，**绝不降档到 `tier_down` / `default` 或返回 `circuit_open`**；`reason` 追加 `concurrency_overflow:saturated-><selectedSpec>(active=<n>/<cap>)`。
   - `least_loaded`：
     - 在同级候选池内按 `(occupancyRatio ASC, modelActive ASC, providerActive ASC, originalIndex ASC)` 选出最优候选，**绝不因软饱和降档到 `tier_down` / `default`**；`reason` 追加 `least_loaded:<selectedSpec>(active=<n>/<cap>)`（若不是 `selectionPool[0]` 则标记 `fallbackUsed = true`）。

### 5.3 `thinkingOptionId` 继承优先级

在 `adaptProviderParams` 之前，按以下顺序确定目标 `thinkingOptionId`：

1. `input.explicitThinkingOptionId`
2. `selected.thinkingOptionId`（若来自 `fallbackChain` 项自带设置）
3. `mergedPreset.thinkingOptionId`
4. `catalog[selected.provider]?.thinkingOptionId`（模型池条目默认思考档位）
5. 快照中该模型的 `defaultThinkingOptionId`
6. `candidateThinking`（非 `fallbackChain` 候选项自带的 `thinkingOptionId`，例如 Bot 默认思考档位）

---

## 6. RPC 与服务端集成设计

新增 2 个只读 RPC（遵循 `shared/rpc-permissions.ts` `definePermittedRpc` 与 `/^[a-z][a-z0-9._-]*$/` 命名规范，不引入写入副作用）：

| RPC 名称                                         | 权限              | 输入                                                                                                                                                                                                                                               | 输出                                                                                                                                                             |
| :----------------------------------------------- | :---------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `team_collab.model_routing.pool.inspect.request` | `["daemon.read"]` | `{ refresh?: boolean }`                                                                                                                                                                                                                            | `{ fetchedAt, pricingStatus, providers, discoveredModels, recommendedCatalog, recommendedTierModels, concurrencyByProvider, concurrencyByModel, circuitStates }` |
| `team_collab.model_routing.preview.request`      | `["daemon.read"]` | `{ draftSettings?: HostModelRoutingSettings, presetId: string, risk?: RoutingRiskLevel, triggerSource?: RoutingTriggerSource, producerProvider?: string, producerFamily?: string, requiredCaps?: RoutingCapabilityRequirement[], botId?: string }` | `{ ok, decision?, summary?, failureReason?, failureMessage?, loadBalanceMode, trace: CandidateTraceEntry[] }`                                                    |

关键约束：

- `preview` 使用只读临时 `ModelRouter` 视图（复用当前 `routingFailover` 实时并发快照与熔断状态，但禁止调用 `recordFailure`/`acquireConcurrencySlot`/`recordAuditEvent`），确保未保存草稿可即时试算且零副作用。
- `pool.inspect` 在 `refresh: true` 时必须通过 `readProviderCatalogFromApi` 施加有界超时（不直接调 `providers.refresh()` 继承 120s 默认超时），且在 `index.server.ts` 使用 `resolveServicePaseo(ctx.paseo)`。

---

## 7. 设置页 UI 产品化设计（Web / Desktop / Mobile）

`client/model-routing-settings-section.tsx` 改造为三大产品化模块，严格遵守跨端约束（无 CSS-only 样式、`fontSize >= 10`、无嵌套 `<Pressable>`、图标复用现有白名单、回调使用 `.map()`/`.forEach()` 避免 Hermes 循环闭包缺陷、异步请求用单调递增 `requestSeqRef` 防旧响应覆盖）：

1. **顶部实时路由试算预览条（区块 ③）**：
   - 放在展开体顶部（普通文档流卡片，不用 `position: sticky` 确保原生安全），包含：阶段下拉（8 阶段 + 自定义）、风险切换（`low`/`normal`/`high`）、触发源切换、可选产出方模型输入（切到 `review` 时高亮提示）。
   - 草稿变更或试算条件变更后 250ms 防抖调用 `team_collab.model_routing.preview.request`；结果展示选中模型、`thinkingOptionId`、并发槽位 pill（`active/soft/hard`）、审计 `reason` 标签，以及可折叠的“候选过滤明细”列表。
2. **动态宿主模型池管理（区块 ①）**：
   - 顶栏操作：`重新探测`（调用 `pool.inspect({ refresh: true })`）、`应用推荐分组`（仅填充未手动配置的模型或经确认重建）、`+ 手动添加模型`。
   - 筛选条：按 provider 过滤芯片 + 搜索框 + 仅看已启用开关。
   - 模型列表卡片（Desktop 双栏紧凑布局，Mobile `layout.compact` 纵向堆叠）：
     - 头部：启用开关、模型名 + provider 标签、状态徽标（在线/离线/熔断/自动推荐/手动）、实时并发 pill、参考单价与上下文标签。
     - 档位多选条：5 个可点击芯片（`fast` / `standard` / `plan` / `review` / `max`），一键勾选即可让单模型同时归属多档，并自动同步对应档位的 `tierModels`。
     - 折叠高级参数：`family`、`thinkingOptionId` 下拉、`caps` 多选、`softConcurrencyLimit` / `hardConcurrencyLimit` 数字输入、`excludePresets` 阶段排除多选。
   - 底部折叠小卡片：保留供应商级硬上限（`providerConcurrencyLimits`）动态增删编辑。
3. **档位与阶段策略编排（区块 ②）**：
   - 双视图切换：`档位队列` 与 `阶段策略`。
   - **档位队列**：选定 `fast`..`max` 之一，展示该档位的有序模型列表（`tierModels[tier]`），提供上移/下移排序按钮、从模型池加入按钮、移除按钮与实时并发显示。
   - **阶段策略**：展示 8 个内置阶段（含 `coordinator`）及自定义阶段芯片；核心配置包含目标 `tier`、`loadBalanceMode`（`顺序优先` / `软满溢出` / `最低负载`）、阶段专属有序模型选择器（替代原始文本框）、思考档位选择器、回退链选择器、标志位（只读/叶节点/异构）、能力要求、超时与工具调用上限。
   - 下方保留全局开关、触发规则、熔断与自动升级参数卡片。

---

## 8. 暂停 PR #111 两项通用修复的处置设计

针对已暂停 PR #111（`fix/routing-helium-glm-acp-leaf-guard`）中剥离出的 2 项厂商无关修复，拆出独立的 **PR-1 热修**先行合入，与动态模型池主线解耦：

1. **`server/dispatch-guards.ts`**：在 `DISPATCH_LEAF_STRIPPED_TOOLS` 增加 `invoke_subagent`、`define_subagent`、`swarm`、`run_workflow`，并在 `applyDispatchOpenBeforeGuard` 对 `isLeaf === true` 追加 `[Leaf Dispatch Guard]` 系统提示词块，封堵 Antigravity 原生子代理绕过任务与预算追踪。
2. **`server/bot-runtime.ts`**：在 `createManagedThreadAgent` 路由循环中，当 `hop === 0`、触发源为 `manual`/`delegation`（默认 `manual`）、且 Bot 未配置 `routingPolicy.defaultPresetId` 时，若 Bot 显式配置了 `provider`/`model`，将其作为 `explicitProvider` 传入 `modelRouter.resolve()`，避免被默认 `impl` 预设静默覆盖；同时保留 `hop > 0` 故障转移与 `scheduled`/`background` 定时路由。
3. PR #111 中修改默认模型名与 `LEGACY_REVIEW_*` 的代码片段全部丢弃。
