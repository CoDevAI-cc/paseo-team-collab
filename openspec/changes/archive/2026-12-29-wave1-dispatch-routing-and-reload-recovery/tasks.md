# 任务清单

> 合入纪律：以下 4 个 PR 彼此之间以及与 Wave 1 Group 1 / Group 2 在 `server/bot-runtime.ts`、`server/bot-tools.ts`、`server/bot-memory.ts`、`index.server.ts` 上**严格串行合入**。每个 PR 交付前均须执行 `npm run format:changed` 与 `npm run check:agent`。

## PR-1：热重载 `Transport closed` 回调恢复与 `bots.sqlite` v17 增量迁移

- [x] 在 `server/bot-memory.ts` 将 `BOT_MEMORY_SCHEMA_VERSION` 从 `16` 升至 `17`：以 `PRAGMA table_info(bot_dispatches)` 幂等追加 5 个可空/带默认值列（`callback_attempts`、`callback_last_error`、`callback_retryability`、`callback_next_retry_at`、`callback_delivered_at`）与部分索引 `idx_bot_dispatches_pending_callback`，补齐行映射与 `listUndeliveredTerminalDispatches` 查询，保持 `shared/settings.ts` `version: 1` 不变。（`#149`）
- [x] 在 `server/delivery-gate.ts` 扩展 `claimBotDispatchDelivery` 写入 `callback_delivered_at`，并新增对称方法 `releaseBotDispatchDeliveryForRetry` 与 `recordBotDispatchDeliverySuccess`。（`#149`）
- [x] 在 `server/callback-delivery-channel.ts` 增加 `isTransientTransportError`（显式识别 `Transport closed` 等断连错误，跳过 2s `ref.refresh()` 空等）、`24h` 回调 TTL 过期收敛、优雅 `dispose()` 落盘护栏，并新增 `DispatchCallbackDeliveryChannel`（含 `5s` 重载首轮重连与 `[30s, 60s, 180s, 600s]` 退避、`maxAttempts = 5`、应急开关 `TEAM_COLLAB_DISABLE_DISPATCH_CALLBACK_RETRY`）。（`#149`）
- [x] 在 `server/bot-delegation.ts` 强化 `syncWaiters` 卸载与中断降级：`dispose()` 时持久化 `sync_fallback = 1`；`handleBotTurnAfter` / `cancelDelegationRecord` 检测到 `disposed` 或 `signal.aborted` 时跳过 `syncWaiter` 直接走持久化回调通道。（`#149`）
- [x] 在 `server/bot-runtime.ts` 与 `index.server.ts` 将 `handleDispatchedAgentTurnAfter` / `handleDispatchedAgentClosedOrArchived` 回调发送接入 `DispatchCallbackDeliveryChannel`（`retryable` 失败不调 `onUnavailable`），并在首次拿到可用 `servicePaseo` 时启动 `startDispatchCallbackRetry`。（`#149`）
- [x] 新增 `tests/callback-reload-recovery.test.ts`（覆盖连续 20 次模拟 `Transport closed` + 实例重建零丢唤醒零双唤醒、`24h` TTL 过期、`syncWaiter` 热重载降级、v16 兼容查询/写入回滚验证），运行 `npm run test:agent -- tests/callback-reload-recovery.test.ts` 与 `npm run check:agent`。（`#149`）

## PR-2：`handleDispatchedAgentClosedOrArchived` 假中断护栏与 Per-Agent 结算互斥

- [x] 新增 `server/dispatch-settlement-guard.ts`，实现按 `agentId` 串行化的 `withAgentLock`、`trackTurnAfter` / `waitForInFlightTurnAfter(agentId, 3_000)` 以及 `asks_user` 暂停态集合管理（`markDispatchPaused` / `clearDispatchPaused` / `isDispatchPaused`）。（`#152`）
- [x] 在 `index.server.ts` 用 `trackTurnAfter` 包裹 `agent.turn.after` 执行；在 `agent.close.after`（`:4538`）与 `agent.archive.after`（`:4564`）显式传入 `reason: "close"` 与 `reason: "archive"`。（`#152`）
- [x] 在 `server/bot-runtime.ts` 重构 `handleDispatchedAgentClosedOrArchived` 与 `sweepOrphanRunningDispatches`：接入 `isRelayInFlight` 豁免、`waitForInFlightTurnAfter` + `withAgentLock` 互斥、`asks_user` 暂停态豁免、非归档 `close` 不直接终结，以及 `archive`/`sweep` 判 `closed` 前回查末回合产物补走 `handleDispatchedAgentTurnAfter`。（`#152`）
- [x] 在 `server/bot-delegation.ts` 更新 `sweepActiveDelegations` Step A，将 `!liveTarget || liveTarget.archivedAt` 与 `!liveTarget.archivedAt && liveTarget.status === "closed"` 分别映射到 `reason: "sweep_missing"` 与 `reason: "sweep_closed"`。（`#152`）
- [x] 新增 `tests/dispatch-settlement-guard.test.ts`（覆盖 `turn.after` 与 `close`/`archive` 并发竞态、`asks_user` 后 idle close、接力在途提前关闭、完成后立即归档补结算、真实未完成归档正常通知 5 类场景），运行 `npm run test:agent -- tests/dispatch-settlement-guard.test.ts tests/bots-runtime.test.ts tests/bots-delegation.test.ts` 与 `npm run check:agent`。（`#152`）

## PR-3：C5 路由/并发槽位/接力执行内核（`server/routing-execution-kernel.ts`）

- [x] 新增 `server/routing-execution-kernel.ts`，封装 9 步统一原语 `executeRoutedCreate` 及 `rolloverManagedThread`、`relayDispatchedChild`、`switchAgentModelTier`、`armManagedThreadFirstByteWatch`，补齐子 Agent 接力向 `appendToolCallBudgetSystemPrompt` 透传 `readonly` 的缺口。（`#154`）
- [x] 重构 `server/bot-runtime.ts`，将 `createManagedThreadAgent`、`maybeWatchThreadFirstByte`、`collectTaskContextForRelay`、`rolloverThreadForProviderRelay`、`relayDispatchedChildAgent`、`switchAgentModelTier` 收口为对 `RoutingExecutionKernel` 的薄委托，验证 `server/bot-runtime.ts` 净减 `>= 900` 行。（`#154`，净减 `1,887` 行）
- [x] 在 `index.server.ts` 装配 `RoutingExecutionKernel` 并注入 `BotRuntime`，保持 `server/agent-turn-after.ts` 硬熔断解耦、`server/routing-escalation.ts` `loop:pingpong` / `same_model_noop` 与 `server/model-router.ts` Stage 2 重锚逻辑零改动回退。（`#154`）
- [x] 新增 `tests/routing-execution-kernel.test.ts`（覆盖槽位占/转/释零泄漏、3-hop 故障转移、硬熔断不触发熔断/接力、`readonly` 接力透传、托管线程 rollover 原子回滚），运行 `npm run test:agent -- tests/routing-execution-kernel.test.ts tests/model-routing.test.ts tests/model-routing-switch-escalation.test.ts tests/agent-turn-after.test.ts` 与 `npm run check:agent`。（`#154`）

## PR-4：C6 `bot_dispatch_agent` 下沉与 39 参数透传清零（`server/dispatch-executor.ts`）

- [x] 新增 `server/dispatch-executor.ts`（对标 `server/handoff-executor.ts` 先例），以 `DispatchExecutorDeps` + `DispatchSessionRequest` + `DispatchWatchAttemptState` 承载 `bot_dispatch_agent` 的 `send`、`create` 与首字节超时续跑，底层调用 `RoutingExecutionKernel.executeRoutedCreate`。（`#157`）
- [x] 重构 `server/bot-tools.ts`：删除 `DispatchFirstByteWatchParams`（39 字段）与顶层 `armDispatchFirstByteWatch`（416 行），将 `bot_dispatch_agent` 收敛为薄 adapter（校验/leaf 拦截/确认门禁/任务绑定校验/委托 `DispatchExecutor`），验证 `server/bot-tools.ts` 净减 `>= 1,100` 行。（`#157`，净减 `1,316` 行）
- [x] 在 `tests/dispatch-executor.test.ts` 覆盖 `send` 存在性错误码（`agent_not_found`/`agent_unavailable`/`agent_archived`）、`create` 多 hop 与默认 `modeId` 护栏（`default_selected` vs `coerced`）、首字节超时跨 Provider 续跑及任务链接传播，运行 `npm run test:agent -- tests/dispatch-executor.test.ts tests/bots-phase2-tools-skills.test.ts tests/host-modules.test.ts` 与 `npm run check:agent`。（`#157`）
- [ ] 全部 4 个 PR 合入并完成线上日志复核（校验 `close`/`turn.after` 乱序窗口与 `asks_user` idle close 快照）后，归档本 OpenSpec 变更。 — 说明：4 个 PR（`#149`/`#152`/`#154`/`#157`）已全部合入并随 `v0.8.0`（`#160`）发布，本归档 PR 仅完成源码与提交核验，未采集或附带线上日志复核记录。
