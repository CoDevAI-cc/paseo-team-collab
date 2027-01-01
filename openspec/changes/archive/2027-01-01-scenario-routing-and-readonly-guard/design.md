# Design: L3 业务场景偏好层与 Codex Read-Only 硬护栏

## 1. L1–L4 分层路由模型与 Schema 设计

保留 `teamCollabSettings.version = 1` 与零 SQLite DDL 约束，将路由决策收敛为四层职责分离结构：

| 层级                | 配置载体                                                              | 职责边界                                                                                                                                                      | 是否硬约束                                                       |
| :------------------ | :-------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------- |
| **L1 能力目录**     | `modelRouting.catalog`                                                | 描述每个 `provider/model` 的 `family`、`tiers[]`、业务 `caps`、并发软硬上限、模型默认 `thinkingOptionId`、以及可选只读能力覆盖                                | 否（事实元数据）                                                 |
| **L2 档位默认序**   | `modelRouting.tierModels`                                             | 定义 `fast / standard / plan / review / max` 五档的一档多模默认优先级队列                                                                                     | 否（默认基线）                                                   |
| **L3 业务场景偏好** | `modelRouting.scenarios`（新增）                                      | 按确定性键（`scenario` / `recipeId` / 标签）声明某类业务的 `tier?`、`preferredModels[]`、`requiredCaps[]`、`readonly?`、`heterogeneous?`、`thinkingOptionId?` | `requiredCaps` / `readonly` 为硬约束；`preferredModels` 为优先序 |
| **L4 运行时护栏**   | `ModelRouter` + `RoutingFailoverManager` + `RoutingEscalationService` | 会话粘性、异构排重、`readonly` 硬拒、熔断器、软硬并发限流、失败 2 次自动升档、Plan Gate 批准降档                                                              | 是（运行态强制）                                                 |

### 1.1 L1 `catalog` 轻量扩展

在 `shared/model-routing.ts` 保持现有 `vision`、`tools`、`longContext` 不变，扩充 3 个可选轻量业务 `caps` 布尔字段，避免引入复杂打分矩阵：

- `coding?: boolean`：代码编写、重构、调试与代码审查强项（如 `gemini-helium`、`gpt-6.2-sol`、`claude-sonnet-5-5`、`gemini-4-neon`、`gpt-6.3-astra`）。
- `computerUse?: boolean`：GUI / 浏览器交互与视觉定位验收（如 `gpt-6.1-terra`、`gemini-helium`、`gemini-4-neon`）。
- `chineseCopy?: boolean`：中文 B2B 官网文案、通稿、方案书、PPT 排版表达（如 `gemini-helium`、`glm-5.4`、`gemini-4-neon`）。

同时新增可选只读能力覆写字段（默认由 `providers.snapshot().modes` 实时推断，仅在需要人工锁定或宿主未上报时覆写）：

```ts
export const ROUTING_READONLY_CAPABILITY_LEVELS = [
  "native_readonly_mode", // provider 支持非交互只读 mode 或宿主 OS 级只读沙箱
  "tool_strip_enforced", // 宿主保证严格按 request.tools 裁剪写/shell 工具
  "prompt_only", // 无原生只读隔离，不发 permission request 时仅靠 prompt
] as const;
```

- 在 `HostModelRoutingSettingsSchema` 增加可选 `providerReadonlySupport?: Record<string, RoutingReadonlyCapabilityLevel>` 与 `readonlyGuardMode?: "strict" | "warn"`（默认 `"strict"`）。

### 1.2 L3 `scenarios` 确定性定义与 10 条专家配方映射

新增 `RoutingScenarioRuleSchema`（挂载于 `HostModelRoutingSettingsSchema.scenarios?: Record<string, RoutingScenarioRule>`，默认 `{}`）：

```ts
export const RoutingScenarioRuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  enabled: z.boolean().catch(true).default(true),
  matchRecipes: z
    .array(z.string().trim().min(1).max(128))
    .max(32)
    .catch(() => [])
    .default(() => []),
  matchTags: z
    .array(z.string().trim().min(1).max(64))
    .max(16)
    .catch(() => [])
    .default(() => []),
  presetId: z.string().trim().min(1).max(64).optional().catch(undefined),
  tier: RoutingTierSchema.optional().catch(undefined),
  preferredModels: z
    .array(z.string().trim().min(1).max(160))
    .max(16)
    .catch(() => [])
    .default(() => []),
  requiredCaps: z
    .array(RoutingCapabilityRequirementSchema)
    .max(8)
    .catch(() => [])
    .default(() => []),
  readonly: z.boolean().optional().catch(undefined),
  heterogeneous: z.boolean().optional().catch(undefined),
  thinkingOptionId: z.string().trim().min(1).max(64).optional().catch(undefined),
});
```

基于当前三厂商定价（`antigravity`: `gemini-4-carbon` 4/20 无 xhigh、`gemini-4-neon` 3/15、`gemini-helium` 1.5/7.5；`codex`: `gpt-6-luna` 0.1/0.5、`gpt-6.1-terra` 1/5 视觉/computer use、`gpt-6.2-sol` 2/10、`gpt-6.3-astra` 8/40；`glm-acp-agent`: `glm-5.3-flash`/`glm-5.3`/`glm-5.4`），推荐的 7 个 L3 场景与 `knowledge/expert-recipes.md` 现行 **10 条配方** 映射如下：

| L3 `scenario` ID    | 映射的专家配方（10/10 全覆盖）                                  | 基准档位 / 约束                                         | 推荐 `preferredModels` 序（基于当前三厂商池）                                                                                                              | 必填 `caps`            |
| :------------------ | :-------------------------------------------------------------- | :------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------- |
| `patrol-scheduled`  | `ops-host-patrol@v1`、`ops-ci-perf-triage@v1`                   | `fast`、`readonly: true`、`least_loaded`                | `glm-acp-agent/glm-5.3-flash` -> `antigravity/gemini-helium`（`codex/gpt-6-luna` 仅限非只读定时任务，待 Phase 2 只读沙箱就绪后再放行只读）                 | `tools`                |
| `ui-visual-qa`      | `cto-ui-visual-qa@v2`、`cmo-media-final-review@v1`              | `standard` / `fast`、`readonly: true`                   | `antigravity/gemini-helium` -> `glm-acp-agent/glm-5.4`（Phase 2 解锁只读后将 `codex/gpt-6.1-terra` 纳入视觉/computer-use 备选）                            | `vision`, `tools`      |
| `impl-fullstack`    | `cto-frontend-impl@v2`                                          | `standard`、`overflow`                                  | `antigravity/gemini-helium` -> `codex/gpt-6.2-sol` -> `antigravity/claude-sonnet-5-5`                                                                      | `coding`, `tools`      |
| `b2b-content-ops`   | `cmo-b2b-copy@v1`、`cmo-html-ppt@v1`、`cmo-batch-pricing@v1`    | `standard`（批量核价可配 `thinkingOptionId: "medium"`） | `antigravity/gemini-helium` -> `glm-acp-agent/glm-5.4` -> `antigravity/gemini-4-neon`                                                                      | `chineseCopy`          |
| `architecture-plan` | （OpenSpec / 方案设计与评审任务）                               | `plan`、`priority`                                      | `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon` -> `antigravity/claude-opus-5-5` -> `codex/gpt-6.3-astra`                                     | `longContext`, `tools` |
| `high-risk-review`  | `cto-high-risk-review@v1`                                       | `review`、`readonly: true`、`heterogeneous: true`       | `antigravity/gemini-4-neon` -> `antigravity/claude-sonnet-5-5` -> `glm-acp-agent/glm-5.4`（Phase 2 只读沙箱就绪后引入 `codex/gpt-6.2-sol` 强化跨家族异构） | `coding`, `tools`      |
| `deep-debug-peak`   | `cto-bug-triage@v1`（常规走 `impl`，2 次失败升档 `plan`/`max`） | `standard` 起步，升档 `plan`/`max`                      | 起步 `antigravity/gemini-helium` -> `codex/gpt-6.2-sol`；升档 `antigravity/gemini-4-neon` -> `antigravity/gemini-4-carbon` -> `codex/gpt-6.3-astra`        | `coding`, `tools`      |

> 注：以上具体模型名仅写在运维侧 `team-collab.json` 配置示例中，绝不硬编码进 `shared/`、`server/`、`client/` 源码（严守 `openspec/specs/model-routing/spec.md` 零厂商硬编码要求）。

### 1.3 合并与回退顺序 + 解耦现存配置冲突

#### (1) 候选队列合并顺序

`ModelRouter.resolveInternal()` 按以下确定性顺序构造候选列表（去重保留首次出现）：

1. **显式指定**：`input.explicitProvider`（`source: "explicit"`，跳过 `excludePresets` 但仍受 `readonly` 硬护栏与 `disallowedFallbacks` 约束）。
2. **L3 `scenario` 偏好**：若命中规则（解析优先级见 §5 拍板点 1），先合并 `scenario.requiredCaps`、`scenario.readonly`（不降低显式 `readonly: true`）、`scenario.heterogeneous`，再将 `scenario.preferredModels` 加入同档候选队头（`source: "scenario"`，`sameTier: true`）。
3. **Preset 覆盖与 L2 `tierModels`（解耦 `preset.primary` 互斥 bug）**：
   - **现状问题**：`server/model-router.ts:1614-1635` 中 `if (mergedPreset.primary?.trim())` 与 `else if (effectiveTier === mergedPreset.tier && !explicitProvider)` 互斥，一旦 preset 或 bot override 设置了 `primary`，整个 L2 `tierModels` 队列会被跳过。
   - **修复语义**：若 `mergedPreset.primary` 非空，仅作为同档加权队头压入候选，**不再跳过** `addTierMatchedCandidates()`；后续紧接 `mergedPreset.preferredModels` 与 `resolveOrderedTierModels(effectiveTier, ...)`。这样 `primary` 熔断、满载或被 `readonly`/异构过滤时，自动回退到 L2 `tierModels` 同档其余模型。
4. **Preset `fallbackChain`**：保持 `peer_first` 先于 `tier_down`（`sameTier: strategy !== "tier_down"`）。
5. **Default 兜底**：`fallbackDefaultProvider` -> `bot.provider/model` -> 宿主首个可用 provider（`sameTier: false`）。

#### (2) `thinkingOptionId` 优先级解耦

- **现状问题**：`server/model-router.ts:2249-2263` 顺序为 `explicit > fallbackChain > mergedPreset > catalog > snapshotDefault`。线上 `team-collab.json` 为 8 个 preset 全量写了 `thinkingOptionId`（如 `high`），导致 `catalog` 里的模型级配置（如 `claude-sonnet-5-5: "medium"`、`gpt-6-luna: "medium"`、`gemini-4-carbon` 不支持 `xhigh`）完全失效。
- **修复语义**：默认优先级调整为：
  `1. input.explicitThinkingOptionId` -> `2. scenario.thinkingOptionId` -> `3. fallbackChain[i].thinkingOptionId` -> `4. catalog[selected].thinkingOptionId` -> `5. mergedPreset.thinkingOptionId` -> `6. snapshot defaultThinkingOptionId`。
- 同时保留 `adaptProviderParams`（`server/model-router.ts:467-506`）的运行时校验：若选定值不在 provider `thinkingOptions` 列表中，自动映射回该模型 `defaultThinkingOptionId` 或剥离，避免请求报非法参数。
- **迁移规则**：若希望某 preset（如 `scout`）强制低思考预算覆盖所有模型，直接在 `scenario`（`patrol-scheduled`）设置 `thinkingOptionId: "low"` 或显式传参，无需在 `preset` 与 `catalog` 间二选一。

---

## 2. Prompt Cache 会话粘性与换模边界

### 2.1 核心原则

**只在派发创建（`action: "create"`）与显式阶段切换边界执行选模；活跃会话内（`action: "send"`、多轮 tool call）默认严禁换模。**

- 现有代码路径：`DispatchExecutor.executeSend`（`server/dispatch-executor.ts:712-809`）已直接复用现有 `agentId`，不重跑 `ModelRouter`；所有新建会话在 `executeCreate` / `RoutingExecutionKernel.executeRoutedCreate` 选定模型后写入 `metadata["team-collab.routing"]`。
- 新增显式不变量：
  - L3 `scenarios` 匹配、L2 `tierModels` 重排、或运行态软饱和（`softSaturated`）**绝不触发**对运行中活跃会话的原地模型切换。
  - 同一会话的增量追单（`send`）保持原 `provider/model/thinkingOptionId`，确保前缀 KV Cache 命中率。

### 2.2 允许换模的白名单事件

| 事件类型                       | 触发点（源码位置）                                                              | 换模方式                                                                                      | 缓存代价与必要性                                                          |
| :----------------------------- | :------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------ |
| 1. 首字节超时 / 创建期熔断接力 | `DispatchExecutor.armFirstByteWatch`（`server/dispatch-executor.ts:1322-1550`） | 归档卡死子会话并按 `excludeProviders` 新建接力会话（`hop > 0`）                               | 零有效缓存损失（原会话尚未产生首字节）                                    |
| 2. Plan Gate 批准自动降档      | `bot-delegation.ts:5258-5276`（`stepDownOnPlanApprove`）                        | 同 provider 原地 `setModel`（`applySameProviderModelSwitch`），跨 provider 仅托管线程允许接力 | 跨模型会重建一次前缀缓存，但后续数十轮 `impl` 单价下降 50%+，总体显著省费 |
| 3. 失败 2 次 / 循环自动升档    | `RoutingEscalationService`（`server/routing-escalation.ts:815-890`）            | `advisor` 新建只读顾问会话或 `takeover` 新建接管会话，注入 4 段精简摘要                       | 主动止损换取收敛；单任务上限 `maxAutoStepsPerTask`（默认 1）              |
| 4. 人工 / 主 Bot 显式切档      | `bot_switch_model_tier`（`server/bot-tools.ts:2679-2720`）                      | 调用 `switchAgentModelTier`                                                                   | 显式人工决策，必须执行                                                    |
| 5. 主线程 rollover             | `autoRolloverPrimaryThreads`（`server/routing-execution-kernel.ts:1141,1270`）  | 新建主线程承接摘要                                                                            | 上下文膨胀后本就需重置，顺带刷新路由                                      |

### 2.3 缓存失效代价说明

主流 provider（Anthropic / Google / OpenAI）的 Prompt Cache 强绑定 `(provider, model, systemPrompt, tools, prefix)`：会话中途跨模型或修改系统提示/工具列表会导致 100% 缓存未命中，首轮输入成本放大约 5–20 倍（以 100k 上下文为例，单次重建即消耗数倍常规轮次费用）并显著拉长 TTFT。因此，L3 场景偏好与 L4 负载均衡必须严格限定在新建边界，绝不做“按轮次动态切模”。

---

## 3. `codex` 及无原生只读 mode provider 的 `readonly: true` 硬护栏

### 3.1 现状漏洞核实（源码证据）

1. **选模不校验只读能力**：`ModelRouter.resolveInternal()`（`server/model-router.ts:1710-1790`）的 Stage 1 只过滤 `enabled`、`excludePresets`、`disallowedFallbacks`、`requiredCaps`，不检查候选 provider 是否具备只读隔离能力。
2. **`adaptProviderParams` 忽略 `readonly`**：`server/model-router.ts:424-520` 参数中无 `readonly` 字段，仍调用 `evaluateUnattendedChildModeGuard`（`shared/bots.ts:4754-4859`），后者将 `read-only`/`plan` 判为 interactive（`shared/bots.ts:4689-4703`）并强改为 `auto`/`full-access`。
3. **宿主 SDK 无沙箱参数**：`WorkspaceAgentsCreateClient.agents.create`（`server/dispatch-executor.ts:223-236`）与 `server/routing-execution-kernel.ts:947-960` 仅支持 `config: { provider, modeId?, thinkingOptionId?, systemPrompt? }`，无 `sandboxMode` 或 `approvalPolicy` 字段。
4. **Hook 层对无 permission request 的 provider 失效**：`applyDispatchOpenBeforeGuard`（`server/dispatch-guards.ts:575-696`）仅在 `isLeaf` 时裁剪嵌套派发工具，对 `isReadonly` 仅追加 `[Read-Only Dispatch Guard]` 文本提示；`evaluateReadonlyDispatchPermissionGuard`（`server/dispatch-guards.ts:750-828`）仅在宿主触发 `agent.permission.before` 时生效。`codex` 运行在 `auto`/`auto-review`/`full-access` 下不触发权限询问，写文件与 mutating shell 直接落地。

### 3.2 三种方案对比

| 维度         | 方案 A：路由层能力矩阵硬拒                                                                                                                                           | 方案 B：派发层原生只读沙箱透传（宿主协同）                                                                                                                                                                                | 方案 C：工作区快照 / `git status` 事后强校验                                                                                                                     |
| :----------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **核心机制** | 根据 `providers.snapshot().modes` 实时探测只读 mode（结合 `providerReadonlySupport` 配置），在 Stage 1 硬淘汰无原生只读隔离能力的 provider（`readonly_unsupported`） | 推动 Paseo 宿主为 `codex` 暴露非交互只读 mode（底层映射 `codex` `--sandbox read-only` + `approval=never`）并在 `modes[]` 标注只读属性；`adaptProviderParams` 在 `readonly: true` 时优先锁定该 mode 并豁免 unattended 强改 | 派发前记录 `HEAD` + `git status --porcelain` 指纹，会话结束（`turn.after`/`close.after`）比对增量；发现工作区被修改即标定高危审计、拦截交付（标红 `NO_APPROVE`） |
| **防写强度** | **事前阻断（100% 零穿透）**，不进入执行期                                                                                                                            | **OS/沙箱层事前阻断（强隔离）**，连 shell 重定向/子进程均无法写盘                                                                                                                                                         | **仅事后检测**，无法阻止已发生的磁盘修改、网络副作用或未跟踪路径写入                                                                                             |
| **落地依赖** | **纯本插件可立即落地**，零宿主协议改造                                                                                                                               | 依赖 Paseo 宿主 daemon 与 `@getpaseo/plugin` 暴露只读 mode 元数据                                                                                                                                                         | 纯本插件可落地（限于 Git worktree）                                                                                                                              |
| **业务影响** | 短期内 `codex/*` 无法进入 `scout` / `review` 队列（与当前手工 `excludePresets` 等价，但升级为系统级强制门禁，防漏配）                                                | 解锁 `codex/gpt-6.2-sol` 进 `review` 异构池、`codex/gpt-6.1-terra` 进只读视觉 QA                                                                                                                                          | 无法单独作为唯一安全边界，适合作为旁路兜底检测                                                                                                                   |
| **残余风险** | 若宿主仅配了单一无只读能力的 provider，则 `readonly` 派发报错阻断（需显式切 `readonlyGuardMode: "warn"` 才会降级）                                                   | 若 `codex` CLI 版本行为变化或只读目录外有写权限（如 `/tmp`），需配合 C 复核                                                                                                                                               | 只能事后发现，无法防止破坏性命令执行                                                                                                                             |

### 3.3 推荐策略与 `codex/gpt-6.2-sol` 分期解阻断路径

采用 **「A（Phase 1 硬止损） + 写工具裁剪（纵深） -> B + C（Phase 2 解锁 `codex` 进 `review`）」** 组合策略：

1. **Phase 1（纯插件侧立刻落地，替代脆弱的手工 `excludePresets`）**：
   - 在 `ModelRouter` Stage 1 增加 `readonly` 能力门禁：当 `readonlyFlag === true` 且 `hostSettings.readonlyGuardMode !== "warn"` 时，判定候选 provider 的只读等级：
     - 显式 `providerReadonlySupport[providerId]` 优先；
     - 否则检测 `snapshotState.modesByProvider.get(providerId)` 是否暴露原生只读 mode（如 `read-only` / `readonly` / `plan` 且配合非交互标志或宿主明确权限拦截能力）；
     - 对判定为 `prompt_only` 的 provider（当前 `codex` 命中，因仅有 `auto` / `auto-review` / `full-access`），在 Stage 1 直接淘汰，trace 写入 `reason: "readonly_unsupported"`；若全部候选被淘汰，返回新失败码 `readonly_unsupported`（拒绝静默回退到不安全执行）。
   - 纵深加固：`applyDispatchOpenBeforeGuard`（`server/dispatch-guards.ts:640-660`）在 `isReadonly === true` 且 `Array.isArray(request.tools)` 时，额外过滤掉命中 `isWriteToolName(tool.name)` 的写工具（对不支持 `request.tools` 过滤的 provider 不依赖此项放行）。
   - `adaptProviderParams` 接收 `readonly: boolean`：当 provider 具备原生只读 mode 且 `readonly === true` 时，优先选择该只读 mode，并由 `evaluateUnattendedChildModeGuard` 豁免“把只读 mode 强改为 `auto`/`full-access`”。
2. **Phase 2（安全解锁 `codex/gpt-6.2-sol` 进入 `review` 与 `gpt-6.1-terra` 进入只读 QA）**：
   - **前置条件（宿主协同，方案 B）**：Paseo 宿主为 `codex` 接入非交互只读 mode（例如 `read-only` 映射 `--sandbox read-only --ask-for-approval never`），并在 `providers.snapshot().modes[]` 暴露 `{ id: "read-only", isUnattended: true, isReadonly: true }`（或由宿主声明只读能力）。
   - **叠加检测（方案 C）**：在 `DispatchExecutor.executeCreate` 对 `readonly: true` 的 Git 工作区记录派发前 `git status --porcelain` + `HEAD` 指纹，在 `agent-turn-after` / 结算前复核；一旦检测到工作区出现新增脏改动，立即写入高危审计 `bot.dispatch.readonly_violation` 并在结果摘要强制注入 `[READONLY_VIOLATION -> NO_APPROVE]`。
   - **解阻断验证**：满足上述两项并通过实测（尝试 `echo x > /tmp/probe` 与修改 repo 文件均被 `codex` sandbox 拒绝）后，移除 live 配置中 `codex/gpt-6.2-sol` 的 `excludePresets: ["review"]`，使其自动进入 `review` 异构池。

---

## 4. 遗留清理与 UI 收口核验清单

全部结论均已对照当前 `main @ d966bdf` 源码与运行态 `team-collab.json` 逐行核实：

| 项                                                                  | 核验源码与行号                                                                                                                                                                                                                                                  | 现状实证结论                                                                                                                                                                                                                                                                                                                  | 推荐处置动作                                                                                                                                                                                                                                             |
| :------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`catalog.tier` 单值兼容字段**                                     | `shared/model-routing.ts:96-97,158-174`；`server/routing-escalation.ts:259-266`；`server/model-pool-recommender.ts:415`；`client/model-routing-pool-editor.tsx:72,94,133-135`；`client/model-routing-settings-section.tsx:143,695-697,938`                      | **存在真实 bug**：`server/routing-escalation.ts:259-266` 的 `lookupCatalogTier()` 仅读取 `catalog[clean]?.tier ?? catalog[provId]?.tier`，完全忽略 `tiers[]`！线上 `team-collab.json` 全量只写 `tiers[]`，导致升档查档位恒返回 `null`。同时 UI 与推荐器仍在回写过时的单值 `tier`。                                            | 1. **立即修复** `lookupCatalogTier` 改用 `resolveCatalogEntryTiers(entry)[0]`；2. Schema 继续保留 `tier` 可选读取兼容旧 JSON；3. 停止 UI 与推荐器新写入 `tier`，统一只写 `tiers[]`。                                                                     |
| **UI 强制物化 `fallbackChain: []`**                                 | `shared/model-routing.ts:236-240`；`client/model-routing-settings-section.tsx:96-100,1049`                                                                                                                                                                      | `clonePreset` 与保存逻辑无条件写出 `fallbackChain: []`（即使原配置未声明），导致每次 UI 保存把 8 个 preset 全部塞入空数组，污染配置文件 diff。                                                                                                                                                                                | 保存序列化时若 `normalizedChain.length === 0` 且未显式配置，则省略 `fallbackChain` 字段（`excludePresets: []` 同理仅非空时写出）；Schema 解析仍默认 `[]` 保持运行时类型不变。                                                                            |
| **预览条 schema 校验失败静默回退**                                  | `client/model-routing-preview-bar.tsx:139-145`                                                                                                                                                                                                                  | `HostModelRoutingSettingsSchema.safeParse(draft)` 失败时把 `draftSettings` 置为 `undefined`，随后仍发 RPC，服务端因此静默拿**已保存旧配置**算预览结果，UI 不报任何警告，极易误导管理员以为草稿生效。                                                                                                                          | `safeParse` 失败时禁止发 RPC 或不回退旧配置，直接在预览条结果区展示结构化校验失败提示（含首个 Zod issue 路径与原因），引导修正草稿。                                                                                                                     |
| **`preset.escalationTarget` 消费核验**                              | `shared/model-routing.ts:246,516`；`server/model-router.ts:733-734,764`；`server/routing-escalation.ts:840-850`；`client/model-routing-settings-section.tsx:2034-2038`                                                                                          | **已消费但存在前后端契约错位**：后端 `routing-escalation.ts:840-850` 把它当作 `explicitProvider`（`provider/model` 规格）传入 `ModelRouter`，但 UI `client/model-routing-settings-section.tsx:2035` 写了 `placeholder="peak"`（诱导用户填 preset ID）。若按 UI 提示填入 `"peak"`，会错误地被当作 `explicitProvider: "peak"`。 | 明确双形态语义：在 `routing-escalation.ts` 中若 `escalationTarget` 命中 `hostSettings.presets` 键名则按目标 `presetId` 解析（走其 `tier` 与队列），含 `/` 则按 `explicitProvider` 解析；同步修正 UI placeholder 与帮助文案。                             |
| **`preset.stepDownOnPlanApprove` 消费核验**                         | `shared/model-routing.ts:262,333,345,528`；`server/model-router.ts:750-753,777`；`server/bot-delegation.ts:5258-5276`；`tests/model-routing-switch-escalation.test.ts:608-825`                                                                                  | **真实有效消费（非死字段）**：当 Plan Gate APPROVE 触发时，`bot-delegation.ts:5258-5276` 读取 `effectivePreset.stepDownOnPlanApprove` 调用 `switchAgentModelTier` 降档（默认 `plan`/`architect` -> `impl`），且安全跳过非托管跨 provider 会话。                                                                               | **保留**，作为 Prompt Cache 粘性白名单中的合法阶段切换事件；在 UI 帮助文案中明确“仅在 Plan Gate 批准时触发”。                                                                                                                                            |
| **`gemini-pro-orchestrator` / `gemini-pro-orchestrator-neon` 去留** | 运行源码 `shared/`、`server/`、`client/`：**0 引用**；测试：`tests/model-routing-failover.test.ts:1619-1728,1960`、`tests/model-routing-settings-ui.test.tsx:597`；运行态 `~/.paseo/plugin-settings/team-collab/team-collab.json:48-58,145-166,281-282,364-367` | 二者为 Antigravity 内部黑盒双模型路由体，实际执行模型与真实成本在单会话内不可预测：既破坏 L3 确定性路由与异构审查的“跨家族证明”，也会导致 `modelsDevPriceOverrides` 估算失真及 Prompt Cache 漂移。源码侧已彻底清零。                                                                                                          | **建议从 live `team-collab.json` 的 `catalog`、`tierModels.plan` 与 `modelsDevPriceOverrides` 中下线**（`presets.review.disallowedFallbacks` 可保留作防御性黑名单或在移除目录后一并清理）；仓库测试仅保留厂商无关的 `disallowedFallbacks` 契约覆盖即可。 |

---

## 5. 待 `@jerry` 拍板的 3 个设计选项

1. **L3 `scenarios` 匹配字段粒度**：
   - 选项 A：仅支持 `bot_dispatch_agent` 新增独立 `scenario` 参数（显式声明，最干净，但调用方需额外传参）。
   - 选项 B：仅绑定现有 `recipeId`（自动生效，但无配方的普通派发无法命中 L3）。
   - **选项 C（推荐）**：二者合一，解析序为 `显式 scenario 参数 > recipeId 精确匹配 matchRecipes > labels/tag 匹配 matchTags > 跳过 L3 回落 L2`。兼顾现有 10 条配方零改动自动生效与无配方场景的显式调用。
2. **`thinkingOptionId` 默认优先级**：
   - 选项 A：维持现有 `preset > catalog`（需手动删空 8 个 preset 的 `thinkingOptionId` 才能让模型级配置生效）。
   - **选项 B（推荐）**：调整为 `explicit > scenario > fallback > catalog > preset > snapshotDefault`。直接修复 `gemini-4-carbon`（无 `xhigh`）、`claude-sonnet-5-5`（`medium`）等模型级思考档位被 preset 覆盖的问题，且未配置模型级字段的旧配置自动回落到 `preset`。
   - 选项 C：新增全局开关 `thinkingPrecedence: "preset_first" | "catalog_first"`，增加一层配置心智。
3. **`codex/gpt-6.2-sol` 进入 `review` 只读池的准入门槛**：
   - **选项 A（推荐）**：Phase 1 先由路由层硬拒 `prompt_only`（替代手工 `excludePresets`）；Phase 2 必须同时满足「Paseo 宿主暴露 `codex` 原生非交互 `read-only` sandbox mode（方案 B）」+「派发前后 `git status` 脏检（方案 C）」后才放行进 `review`。安全边界可验证、无写穿透风险。
   - 选项 B：不等待宿主改造，仅靠插件侧工具裁剪 + 事后 `git status` 脏检提前放行 `codex` 进 `review`（存在 shell 旁路写盘且事后无法撤销的风险）。
   - 选项 C：永久禁止 `codex` 参与任何 `readonly: true` 任务（安全但长期损失 OpenAI 家族参与跨家族异构审查的能力）。
