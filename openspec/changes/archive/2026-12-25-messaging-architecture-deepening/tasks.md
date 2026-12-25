# 任务清单：消息与结算链路架构收拢

## Wave 0 — OpenSpec 规格与脱敏基线留档

- [x] 新建 `openspec/changes/messaging-architecture-deepening/proposal.md`
- [x] 新建 `openspec/changes/messaging-architecture-deepening/design.md`
- [x] 新建 `openspec/changes/messaging-architecture-deepening/specs/result-settlement/spec.md`
- [x] 新建 `openspec/changes/messaging-architecture-deepening/tasks.md`
- [x] 只读查询实库生成脱敏基线 `openspec/changes/messaging-architecture-deepening/baseline.md`
- [x] 通过 `openspec validate messaging-architecture-deepening --strict --no-interactive`

## Wave 1 PR-A — `#1` Result-settlement pipeline 收拢（零 schema 改动）

- [x] 新增 `shared/result-settlement.ts`（唯一优先级、命名上限常量、脱敏前置格式化、溢出指针编解码，纯函数、Hermes 安全）
- [x] 新增 `server/result-overflow-store.ts`（`0o700`/`0o600` 原子落盘、防穿越回读、失败优雅降级）
- [x] 收拢 5 处调用点：`shared/turn-classifier.ts`、`index.server.ts`、`server/bot-runtime.ts`、`server/bot-delegation.ts`、`server/bot-memory.ts`
- [x] 委派终态在截断前从完整脱敏文本解析 `VERDICT:` 行
- [x] 核查 `docs/`、`README.md`、`OVERVIEW.md` 是否引用过期截断上限
- [x] 新增定向单测覆盖优先级、Markdown 保留、全量脱敏、溢出往返、路径穿越、降级与 `v15` 零变更断言
- [x] 通过完整验证门禁（`typecheck`、`lint`、`format:check`、`test:agent`、`vite build`、`pack:check`）

> 范围外后续跟进项（Wave 3+）：`server/bot-scheduler.ts:982,1136,1170` 与 `server/bot-notifier.ts:381` 存在未脱敏 `.slice(0, 240|400)`，PR-A 与 PR-B 均不改动这两个文件，留待后续通知/调度收拢 PR 统一处理。

## Wave 2 PR-B — `#5` 离散委派状态替换字符串前缀协议 + 观测列一次性升 `v16`

- [x] `BOT_MEMORY_SCHEMA_VERSION` 由 `15` 升级至 `16`：在 `bot_delegations` 建表 DDL 与 `PRAGMA table_info` + `ALTER TABLE` 幂等迁移中一次性增补 5 列（`outcome_kind`、`callback_retryability`、`callback_delivered_at`、`callback_next_retry_at`、`sync_fallback`）
- [x] 迁移事务内幂等回填存量前缀：`result_summary LIKE 'TIMEOUT:%'` → `outcome_kind = 'timeout'`、`callback_last_error LIKE '[permanent]%'` → `callback_retryability = 'permanent'`（仅在目标列为 `NULL` 时写入）
- [x] 清理写路径字符串前缀协议（`server/bot-delegation.ts` 不再写入 `[permanent] ` 与 `TIMEOUT: still in progress` 机器状态前缀），读路径与 SQL 优先读离散列并保留带删除期限注释的只读兼容兜底（发版 1 周后删除）
- [x] 同步写入 `callback_delivered_at`（`callback_delivered` 置真时落盘、失败释放重试时清空）、`callback_next_retry_at`（可重试失败观测值）与 `sync_fallback`（`sync`/`auto` 回落异步/暂停时置 `1`）；不提前搬迁 `claim*` 或独立退避定时器（留给 PR-C/D）
- [x] 在 `/tmp` 隔离副本完成实库 `v15 -> v16` 双次幂等升级演练与全量回归单测
- [x] **人工确认与备份实库后再合入主干**

## Wave 2 PR-C — `#2` Unify the one-shot delivery gate（已合入 `#123` / `a919d7f`，零 schema 改动，保持 `v16`）

- [x] 收拢单一深模块 `server/delivery-gate.ts`（`OneShotDeliveryGate`），集中管理 6 处 `claim*` 与委派回调 `release` / `succeed` 原子 SQLite 语义
- [x] 移除 `server/bot-delegation.ts` 中的易失内存 Set `inFlightCallbackDeliveries`，完全依托 SQLite `deliveryGate`（v16 离散列，无新增租约列）保证并发互斥与重启不重投
- [x] 收敛全部调用点：`server/bot-delegation.ts`、`server/bot-runtime.ts`、`server/bot-scheduler.ts`、`index.server.ts` 与相关测试改走 `memoryStore.deliveryGate.*`，移除 `server/bot-memory.ts` 中的 8 个冗余浅方法
- [x] 修正 `tests/bots-store-memory.test.ts:441` 陈旧 `user_version = 13` 注释并明确断言 `callback_delivered_at` 粘性语义
- [x] 补充 `tests/delivery-gate.test.ts` 覆盖双连接并发双抢、失败释放重试 / `permanent` 过滤、重启不重投、`callback_delivered_at` 粘性及 `user_version === 16` / 33 列零变更断言

> 范围说明：独立退避定时器不纳入 PR-C，已在 PR-D 实施。

## Wave 2 PR-D — `#3` Callback delivery channel 深模块 + 独立指数退避定时器（已合入 `#124` / `d631ddf`，零 schema 改动，保持 `v16`）

- [x] 新增 `server/callback-delivery-channel.ts`（`CallbackDeliveryChannel`），通过 `CallbackDeliveryAdapter` seam 注入生产 `createPaseoCallbackDeliveryAdapter` 与测试 `createMemoryCallbackDeliveryAdapter`
- [x] 移除 `server/bot-delegation.ts` 中的 `PERMANENT_CALLBACK_ERROR_RE` 正则判定，内部状态机与重试调度完全依赖结构化 `retryability: "retryable" | "permanent"` 与 v16 `callback_retryability` 列（生产 adapter 仅基于 `isArchivedCallerBotThread`、缓存/刷新 `archivedAt` 快照、错误 `code` 与 HTTP `404`/`410` 返回 `permanent`）
- [x] 将 `index.server.ts` `botScheduler` 60s `onTick` 中的 `retryPendingCallbacks` 移除，改为 `CallbackDeliveryChannel` 内置独立指数退避定时器（按最早 `callback_next_retry_at` 动态调度、最小/最大延迟钳制、并发重入防护、`dispose()` 干净清理、启动时恢复未投递队列）
- [x] `pre-send catch` 与发送失败路径统一走 `handleDeliveryFailure`（补齐 `bot.delegation.callback_failed` 审计与耗尽后 `failDeferredParentOnCallbackFailure` 回调）并保留 `sendCompletedOk` 防二次释放保护
- [x] 里程碑 `sendDirect` 现经生产 `createPaseoCallbackDeliveryAdapter` 执行，新增已归档 caller 前置检查（`isArchivedCallerBotThread` / 缓存 `archivedAt`）
- [x] 新增 `tests/callback-delivery-channel.test.ts` 覆盖独立指数退避、`permanent` 停投、成功清错、重启恢复、`dispose()` 清理、`v16`/33 列零变更与无正则重试判定

## Wave 3+ PR-E ~ PR-G

- [x] PR-E：`#4` 瘦身 `agent.turn.after` hook（已合入 `#125` / `2b6b30e`；编排逻辑下沉至独立可测模块 `server/agent-turn-after.ts`，`index.server.ts` 仅保留极薄依赖注入 adapter；零 schema 变更，保持 `v16`）
  - [x] 核查并收拢遗留 `.slice`：`server/bot-scheduler.ts:986,1140,1174` 改走 `settleResultText(..., { surface: "triggerEventSummary" })`，`server/bot-notifier.ts:381` 改走 `settleResultText(..., { surface: "triggerRunSummary", singleLine: false })`（保留换行并在截断前脱敏）
  - [x] 新增 `tests/agent-turn-after.test.ts`（跳过条件、步骤调用顺序、分支优先级与 `relayedAfterTurn` 门控、异常隔离与 `finally` `clearTurnMutatedTasks`、以及 `bot-scheduler` / `bot-notifier` 脱敏+截断回归）
- [x] PR-F：`#6` 收窄版 — 统一真漂移的 `turn-ownership` 身份解析与 stale-turn 守卫（已合入 `#126` / `06bd693`；零 schema 变更，保持 `v16`）
  - [x] 新增纯模块 `server/turn-routing.ts`（零 `node:*`、依赖注入 lookup）：`resolveManagedThreadContext`、`isTurnStaleForRecord`、`isChildSubagentAgent`
  - [x] 收拢 3 处调用点且保留领域有意差异：`server/agent-turn-after.ts`（消除 `sourceThreadId` 与 `activeThreadId` 兜底链漂移并复用 `isChildSubagentAgent`）、`server/bot-delegation.ts`（`resolveManagedCallerContext` 复用 `resolveManagedThreadContext`、`handleBotTurnAfterInner` 复用 `isTurnStaleForRecord`；保留 `parentDel`/`pendingOpenContext`/`settledDelegationFallback`/`actorMemberId` 与 reload 兜底）、`server/bot-runtime.ts`（`handleDispatchedAgentTurnAfter` 复用 `isTurnStaleForRecord`；保留 `dispatchId` > `turnId` > `queuedBehindTurnId` > `eligible[0]` 与 `resolveDispatchCallbackThread` 拒绝回退 primary 策略）
  - [x] 新增 `tests/turn-routing.test.ts`（单元测试 + `agent-turn-after` / `bot-runtime` / `bot-delegation` 跨路径一致性回归）
  - [ ] 后续二期按需项（不在 PR-F/PR-G 扩面）：`readResultOverflow`（`server/result-overflow-store.ts:111`）当前零生产调用（仅 `tests/result-settlement.test.ts` 覆盖），留二期按需接入生产 UI/RPC
- [x] PR-G：`#7` `ensureTaskFor*` 接口收窄 + PR-F LOW-4 + 文档对齐（已合入 `#127` / `b3641bc`）
  - [x] 收窄 `server/bot-task-service.ts` 三个浅接口并同步全部调用点（`server/bot-delegation.ts`、`server/bot-tools.ts`、`tests/bot-tasks-service.test.ts`）：`ensureTaskForDispatch`（9 -> 5，从 `bot_dispatches` 内部解析线程/目标/工作区/`taskId`）、`ensureTaskForDelegation`（23 -> 6 顶层，从 `bot_delegations`/`bot_threads`/`botStore` 内部解析身份与线程并移除 `onCallerTaskCreated` 改复用 `botTaskTurnMutatedHook`，分组为 `taskContent`/`taskRef`/`callerBackfill`）、`ensureTaskForHandoff`（9 -> 5 顶层，归并 `handoff` 子对象与 `targetLabel`）
  - [x] 收口 PR-F 复审 LOW-4：`server/agent-turn-after.ts:730`（`emitTurnStopAlert` 调用位于 `:713`，`isSubagent` 行位于 `:730`）`soundAlertHub.emitTurnStopAlert` 的 `isSubagent` 替换为 `isChildSubagentAgent(agent, snapshot.snapLabels)`（保留仅读 `snapshot.snapLabels` 语义）并补单测
  - [x] 对齐过期文档：`docs/team-bots-2026-architecture.md`、`openspec/changes/messaging-architecture-deepening/design.md`、`openspec/changes/messaging-architecture-deepening/tasks.md`（标明 `readResultOverflow` 留二期与 `LEGACY_DELEGATION_*` 只读兼容兜底）
  - [x] 实库指标复测（对照 `baseline.md`）：OPS 上线后实库核验通过 — `user_version=16`、`integrity_check=ok`、`daemon.log` 就绪后 0 报错；上线后 `bot_dispatches` 摘要 `>240` 字占比从 `0/130 (0.0%)` 升至 `25/26 (96.2%，p50/p90/max=2000)`；`bot_delegations` 终态 `18/18 (100%)` 一次送达（平均 `callback_attempts=1.00`，`sync_fallback=1`，无新超时）
  - [x] `openspec archive messaging-architecture-deepening`（本 PR 完成归档）
