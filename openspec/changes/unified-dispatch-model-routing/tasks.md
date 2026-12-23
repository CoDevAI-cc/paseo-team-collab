# 任务清单

## PR-1：基础层（OpenSpec + 契约 + 路由器 + Scheme B 守卫）

- [x] 新增 `openspec/changes/unified-dispatch-model-routing/`（`proposal.md`、`design.md`、`tasks.md`、`specs/unified-dispatch-model-routing/spec.md`）并通过 `openspec validate unified-dispatch-model-routing`。
- [x] 新增无 `node:*`、Hermes 安全的 `shared/model-routing.ts`，导出分层配置 schema、元数据解析、摘要格式化与 `BudgetRoutingAdvisor` 预留接口。
- [x] 保持 `teamCollabSettings` 为 `version: 1`，在 `shared/settings.ts`、`shared/bots.ts`、`shared/bot-contracts.ts`、`shared/contracts.ts` 与 `server/bot-store.ts` 接入 `modelRouting` 与 `routingPolicy`（支持显式 `null` 清除）。
- [x] 新增 `server/model-router.ts`（`RepoTeamCollabConfigLoader`、`ProviderParamAdapter`、`sanitizeLazyToolConfig`、`ModelRouter` 及 30s TTL / 2000ms 超时快照缓存）。
- [x] 新增 `server/dispatch-guards.ts`（`applyDispatchOpenBeforeGuard`、`isCallerMarkedDispatchLeaf`、`isStrictlyReadonlyShellCommand`、`evaluateReadonlyDispatchPermissionGuard`）。
- [x] 在 `server/bot-tools.ts`、`server/bot-runtime.ts` 与 `index.server.ts` 完成路由派发、叶节点拦截、`AttributionGuard -> ReadonlyDispatchGuard -> Plan Gate` 顺序挂载与归档清理。
- [x] 新增 `tests/model-routing.test.ts` 覆盖 9 组契约、缓存、适配、异构降级、防嵌套、只读拦截、钩子顺序与端到端派发用例，通过 `npm run format:changed` 与 `npm run check:agent`。

## PR-2：熔断器与跨 Provider 接力

- [x] 实现 provider 级内存熔断器（`failureThreshold`、`cooldownSec`、`quotaMaxCooldownSec`）与 `firstByteTimeoutSec` 首字节超时故障转移。
- [x] 实现跨 provider 接力自动新建延续会话（人工与自动化主线程均保留原历史，首条消息标注 `[Routing] 原计划 X -> 实际 Y`）并写入 `bot_task_events`。
- [x] 补充熔断、配额退避、超时转移与延续会话集成测试。

## PR-3：显式切换、Plan 降档与卡死自动升级

- [ ] 支持显式 `profile`/`provider` 切换与 `stepDownOnPlanApprove`（`plan`/`architect` 审批通过后自动切换至 `impl`）。
- [ ] 实现 `loop:* -> advisor`（只读诊断）与外层连续失败 `-> takeover`（先停旧会话再接管），受 `maxAutoStepsPerTask` 与 `failureStreakThreshold` 限制。
- [ ] 补充切换、降档与自动升级集成测试。

## PR-4：UI 配置面板、文档与归档

- [ ] 在 `client/` 设置页与 Bot 工作台补充 `modelRouting` / `routingPolicy` 配置界面、只读/降级徽标与 `preview/showcase.ts` 预览验证（`npm run preview:verify`）。
- [ ] 更新 `docs/guide.md` 与 `docs/guide.zh-CN.md` 用户指南及脱敏截图。
- [ ] 执行 `openspec archive unified-dispatch-model-routing`。
