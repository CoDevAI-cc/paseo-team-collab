# 任务清单与增量 PR 拆分计划

> 本变更为 Track L 架构演进，拆分为 4 个独立可验证、低风险的增量 PR。明确处置已暂停 PR #111（`fix/routing-helium-glm-acp-leaf-guard`）：仅保留其 2 项厂商无关通用修复作为 PR-1 独立先合，彻底丢弃其硬编码模型默认值与 `LEGACY_REVIEW_*` 补丁。

## PR-1：通用守卫与 Bot 显式模型修复（独立瘦身改造 PR #111）

> 建议标题：`fix(bots): harden leaf subagent guard and honor explicit bot model`
> 目标：快速合入 PR #111 中 2 项生产急需的通用修复，不耦合动态模型池改造；删除 PR #111 中全部厂商模型硬编码与 `LEGACY_REVIEW_*` 变更。

- [x] 在 `server/dispatch-guards.ts` 将 `invoke_subagent`、`define_subagent`、`swarm`、`run_workflow` 加入 `DISPATCH_LEAF_STRIPPED_TOOLS`，并在 `applyDispatchOpenBeforeGuard` 对 `isLeaf` 追加 `[Leaf Dispatch Guard]` 系统提示词块。
- [x] 在 `server/bot-runtime.ts` 的 `createManagedThreadAgent` 修正无 `routingPolicy.defaultPresetId` 时的路由优先级：`hop === 0` 且触发源为 `manual`/`delegation` 时尊重 Bot 显式 `provider`/`model`，同时保留 `hop > 0` 故障转移与 `scheduled`/`background` 路由。
- [x] 保留并整理 `tests/bots-runtime.test.ts` 与 `tests/model-routing.test.ts` 中对应的 2 组回归测试，移除 PR #111 中涉及具体厂商模型默认值的代码与测试改动。
- [x] 运行 `npm run check:agent` 确认全量绿灯后独立合入 `main`。

## PR-2：零硬编码契约、多档多模型池 Schema 与动态冷启动推荐引擎

> 建议标题：`feat(bots): decouple routing defaults and add dynamic model pool`
> 目标：彻底清理开源代码中的硬编码模型默认值，升级 `version: 1` 多档/并发 Schema，接入基于宿主快照与 `models.dev` 元数据的动态冷启动推荐器。

- [x] 改造 `shared/model-routing.ts`：
  - 移除 `cloneDefaultRoutingPresets()` 中全部具体厂商模型名与 `isUntouchedLegacyReview` 厂商注入逻辑；`DEFAULT_PROVIDER_CONCURRENCY_LIMITS` 改为空对象 `{}`；新增 `coordinator` 预设骨架（共 8 个内置阶段）。
  - 扩展 `RoutingCatalogEntrySchema`（`enabled`、`tiers`、`softConcurrencyLimit`、`hardConcurrencyLimit`、`excludePresets`、`thinkingOptionId`、`source`，兼容旧 `tier`）、新增 `RoutingTierModelsSchema` 与 `RoutingPreset.loadBalanceMode`（Schema 对老配置缺省默认 `"priority"`；`cloneDefaultRoutingPresets()` 按 Decision 1B 设置 `scout`/`scheduled`=`"least_loaded"`、`impl`/`review`=`"overflow"`、其余=`"priority"`），确保 `z.toJSONSchema(teamCollabSettings.schema)` 通过。
  - 导出纯函数 `resolveCatalogEntryTiers()` 与 `resolveOrderedTierModels()`。
- [x] 扩展 `shared/model-pricing.ts` 与 `server/models-dev-pricing.ts`：解析并缓存 `supportsTools`、`supportsVision`、`supportsReasoning`、`family`（兼容旧 `models-dev-cache.json`）。
- [x] 新增 `server/model-pool-recommender.ts`：基于 `shared/bot-model-picker.ts` 解码后的宿主快照 + `ModelsDevPricingService` + 无厂商绑定启发式生成动态模型池与档位有序分组（离线降级、跨家族 `review` 排序、全档位保底、不覆盖 `manual` 条目）。
- [x] 更新 `server/model-router.ts` 与 `server/bot-runtime.ts`：移除 `isOrchestratorNeonSpec()` 与 `"claude"` 兜底硬编码，接入 `tierModels`、多档 `catalog`、冷启动推荐池、`preferredModels` 严格保序与模型条目默认 `thinkingOptionId` 继承。
- [x] 补充单元测试（`tests/settings-schema.test.ts`、`tests/model-routing.test.ts`、`tests/model-pool-recommender.test.ts`）覆盖零硬编码校验、旧 `team-collab.json` 100% 兼容、冷启动有价/无价/离线场景；运行 `npm run check:agent`。

## PR-3：阶段并发感知路由（双层并发计数）与巡检/试算 RPC

> 建议标题：`feat(bots): add model-level concurrency routing and preview rpc`
> 目标：落地精确 `provider/model` 软硬并发计数、四阶段固定过滤管线（含 `overflow` / `least_loaded`）及只读巡检/试算 RPC。

- [x] 升级 `server/routing-failover.ts`：在保留 `providerConcurrencyLimits` 的同时新增精确 `provider/model` 级并发计数、双层 `acquireConcurrencySlot` / `transferConcurrencySlot` / `releaseConcurrencySlot`、以及 `getCandidateConcurrency()`（计算 `hardLimited`、`softSaturated`、`occupancyRatio`）。
- [x] 升级 `server/model-router.ts`：实现严格四阶段过滤管线（`excludePresets/caps -> 实时可用性/硬上限/熔断 -> 异构跨家族排重 -> loadBalanceMode 选优`），实现 `overflow` 软满溢出与全软饱和回退最低占用率（不误报 `circuit_open`）、`least_loaded` 选优、精确 `provider/model` 级 `excludeProviders` 排重、可审计 `reason` 标记及只读 dry-run `trace` 输出。
- [x] 在 `shared/contracts.ts` 与 `index.server.ts` 注册只读 RPC：`team_collab.model_routing.pool.inspect.request` 与 `team_collab.model_routing.preview.request`（使用 `definePermittedRpc`、`resolveServicePaseo` 与有界超时，确保试算零副作用）。
- [x] 补充并发计数、溢出分流、全软饱和回退、跨家族优先于负载均衡、以及 RPC 集成测试（`tests/model-routing-concurrency.test.ts`、`tests/server-entry.test.ts`）；运行 `npm run check:agent`。

## PR-4：设置页产品化重设计、文档更新与 OpenSpec 归档

> 建议标题：`feat(settings): redesign model routing pool and preview ui`
> 目标：交付 Web / Desktop / Mobile 三区块模型路由设置界面，补齐中英文档并完成 OpenSpec 归档。

- [x] 重设计 `client/model-routing-settings-section.tsx` 与 `client/settings-screen.tsx`：
  - 区块 ① 动态宿主模型池管理（重新探测、应用推荐、多档位勾选、并发软硬上限、排除阶段、默认思考档位、手工添加自定义模型、供应商级硬上限折叠区）。
  - 区块 ② 档位队列排序与 8 阶段预设编排（有序模型选择器、上下移动排序、`loadBalanceMode` 切换、回退链选择器，移除手写模型名占位符）。
  - 区块 ③ 顶部实时路由试算预览条（250ms 防抖 + 单调 `requestSeqRef` 防乱序、草稿态即时试算、候选过滤轨迹展开）。
- [x] 更新 `client/locales/en.json` 与 `client/locales/zh-CN.json`（清除旧厂商模型示例文案，遵循 `useTeamCollabTranslation()`），并更新 `preview/showcase.ts` 脱敏示例数据。
- [x] 新增前端与契约测试（`tests/model-routing-settings-ui.test.tsx`），运行 `npm run check:agent` 与 `npm run preview:verify`（280px 窄屏深浅色 + Workbench，0 console error）。
- [x] 更新 `docs/guide.md` 与 `docs/guide.zh-CN.md`（已完成），已通过独立异构复审 `b00dc093` `APPROVE` 并执行 `openspec archive dynamic-model-pool-and-stage-routing`。
