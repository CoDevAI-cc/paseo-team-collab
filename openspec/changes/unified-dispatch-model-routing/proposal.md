# 提案：统一派发与动态模型路由（Phase 1）

> 在 `paseo-team-collab` 中建立三层配置（宿主机 / Bot / 仓库）驱动的统一派发与动态模型路由体系（PR-1～PR-4），先在 PR-1 落地零 DDL 的路由核心、参数适配与 Scheme B 运行时守卫。

## 1. 背景与目标

- 当前 `bot_dispatch_agent` 仅做简单的默认 provider 解析与 `unattendedChildModeGuard` 校验，缺少按角色/风险选型、异构只读审查、跨 provider 参数适配（如 `pi` 无 `modeId`）、叶节点防嵌套派发和只读 shell 硬拦截。
- Phase 1 分 4 个 PR 渐进交付：
  - **PR-1（本 PR 基础层）**：`shared/model-routing.ts` 分层配置与元数据契约、`ModelRouter` + `ProviderParamAdapter`、`RepoTeamCollabConfigLoader`、Scheme B 守卫（`leaf` 防嵌套、`LAZY_TOOL_CONFIG` 净化、`ReadonlyDispatchGuard` 严格只读拦截）、`bot_dispatch_agent` 与 `index.server.ts` 钩子挂载及单测/集成测试。
  - **PR-2（熔断与跨 Provider 接力）**：按 provider 的熔断器（`failureThreshold: 2`、`cooldownSec: 300`、`quotaMaxCooldownSec: 1800`）、首字节超时故障转移（`firstByteTimeoutSec: 60`）以及跨 provider 接力自动新建延续会话。
  - **PR-3（显式切换、Plan 降档与卡死自动升级）**：支持显式 provider/profile 切换、`stepDownOnPlanApprove` 自动降档、`loop:*` 死循环只读诊断与外层连续失败接管升级。
  - **PR-4（UI、用户文档与归档）**：Workbench / Settings 配置界面、终端/时间线展示、用户指南（`docs/`）与 `openspec archive`。

## 2. 已确认的 3 项关键取舍

1. **跨 Provider 接力统一新建延续会话（rollover）**：人工主线程与自动化主线程在跨 provider 接力时均自动新建延续会话（`autoRolloverPrimaryThreads: true`），保留原线程历史不改写，延续会话首条消息明确标注 `[Routing] 原计划 X -> 实际 Y`。
2. **卡死自动升级默认策略**：命中 `loop:*` 死循环时默认启动只读 `advisor` 诊断会话（`loopDefaultMode: "advisor"`）；命中外层连续失败阈值（`failureStreakThreshold: 2`）时默认启动可写 `takeover` 接管会话（`outerFailureDefaultMode: "takeover"`），且启动前先停止旧会话。
3. **异构审查候选全不可用时的降级策略**：启用 `allowHeterogeneousDegradation: true` 时，降级为同家族独立只读会话，并在 `agent.metadata["team-collab.routing"]`、审计事件和 `[Routing]` 输出中显式标注 `heterogeneous_degraded`；关闭时直接报错 `heterogeneous_unavailable` 阻断派发。

## 3. 不做清单

- 不修改任何 SQLite DDL（不触碰 `server/bot-memory.ts` 与 `server/usage-ledger.ts` 的表结构）。
- 不修改宿主机实时 `~/.paseo/plugin-data/team-collab/bots-registry.json`（测试全部使用 `os.tmpdir()`）。
- 不在 PR-1 修改 `client/`、`index.client.tsx`、`assets/screenshots/` 或 `docs/` 用户指南（延后至 PR-4）。
- 不在 PR-1 执行 `openspec archive`（延后至 PR-4）。
- 不在 Phase 1 实现按花费自动降档/禁升逻辑（仅预留 `BudgetRoutingAdvisor` 接口与 `NOOP_BUDGET_ROUTING_ADVISOR`，留待 Phase 2 接入）。
