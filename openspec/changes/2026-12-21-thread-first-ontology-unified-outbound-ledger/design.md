# 设计：线程一等语义全局拓扑、统一派出主账本与多根任务推进图

## Context

以下现状均已在 `main@467f584`（已合入 PR #49 `ee9a8b4`、PR #51 `607d6dc`、PR #52 `4df93d4`、PR #56、PR #57 `e1338c4`、PR #58 `9096670`、PR #59 `c0ff353`、PR #60 `660c960`、PR #62、PR #63 `219f311`、PR #64 `63dfa99`、PR #65 `1a75efc`、PR #66 `467f584`）中逐行复核（详见 `proposal.md` 的动机与不做清单）：

- **存储与迁移（`server/bot-memory.ts`）**：
  - `BOT_MEMORY_SCHEMA_VERSION = 12`（PR #52 已完成回调列与 `last_notified_task_status` 迁移；PR #60 已追加 `bot_dispatches.turn_id`/`queued_behind_turn_id`；PR #62 已追加 `bot_trigger_runs.cooldown_key` + `idx_bot_trigger_runs_cooldown` 及 `idx_bot_dispatches_running`（schema `v11`）；PR #64 已新增 `bot_emitted_pr_events` + `idx_bot_emitted_pr_events_created_at`（schema `v12`））。
  - `:575` `bot_trigger_runs`（`cooldown_key` `:585`，迁移 `:876-888` 含 `idx_bot_trigger_runs_cooldown`）。
  - `:591` `bot_delegations` 含 `caller_agent_id`、`caller_bot_id`、`depth`、`delegation_chain`、`bot_id`、`bot_thread_id`、`bot_agent_id`、`status`、`verdict`、`result_summary`、`callback_delivered`、`callback_attempts`（`:611`）、`callback_last_error`（`:612`）、`last_notified_task_status`（`:613`）与 `task_id`（通过 `:3435` `setDelegationTaskId` 回写）。缺少 `caller_thread_id` 与 `caller_task_id`。
  - `:622` `bot_dispatches`（`turn_id` `:634`、`queued_behind_turn_id` `:635`、`idx_bot_dispatches_running` `:644`，迁移 `:824-836`）。
  - `:648` `bot_tasks` 已具备 `task_id`、`root_task_id`、`parent_task_id`、`owner_bot_id`、`requester_kind`、`requester_id`、`source_thread_id`、`source_agent_id`、`source_schedule_id`、`source_trigger_run_id`、`auto_created`、`auto_create_source`、`last_reconcile_fingerprint`、`last_reconcile_nudged_at`。
  - `:686` `bot_task_dependencies`；`:695` `bot_task_links`（`kind`: `agent|workspace|delegation|dispatch|handoff|thread`；`relation`: `executes|delegates|hands_off|observes|origin`；含 `target_bot_id`、`workspace_id`、`last_terminal_at`）；`:746` `bot_task_events`；`:767-994` 已采用 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` + `PRAGMA user_version`（`:1095`）幂等迁移模式。
- **契约与权限（`shared/`）**：
  - `shared/bot-tasks.ts:44` `BotTaskAutoCreateSourceSchema` 目前为 `dispatch | delegation | handoff | native_create_agent_hook | schedule`；`:41` `BotTaskRequesterKindSchema` 为 `member | bot | schedule | event | system`；`:53` `BotTaskLinkKindSchema`；`:63` `BotTaskLinkRelationSchema`；`:209` `BotTaskRecordSchema`；`:264` `BotTaskDetailSchema`。
  - `shared/bots.ts:29` `MAX_BOT_DELEGATION_DEPTH = 2`；`:322` `BotDelegationRecordSchema`（含 `:346` `callbackAttempts`、`:347` `callbackLastError`、`:348` `lastNotifiedTaskStatus`）；`:568` `BotThreadKindSchema` = `human | delegation | schedule`；`:618` `BotTaskThreadBriefSchema`（`relation: "source" | "link"`）；`:4020` `canBotDelegateToTarget`。
- **委派与任务服务（`server/`）**：
  - `server/bot-delegation.ts:751-827` `resolveManagedCallerContext` 内部查到了 `thread`，但未向调用方返回 `callerThreadId` / `callerThread`，且 `:778` 仅读取 `getOldestActiveDelegationByBotAgentId`（已结案委派线程被追问后仍会丢失 `depth` 与 `delegationChain`，尽管 PR #52 `884e8ce` 已让 idle close 不提前结案活跃委派）。
  - `server/bot-delegation.ts:1249-1600` `team_bot_delegate` 调 `validateDelegationTaskRefs`（`server/bot-task-service.ts:728`，仅在显式传 `taskId` 且跨 Bot 且无 `parentTaskId` 时 `spawnsChild = true`）→ `ensureDelegationThread` → 实时 `bot_busy` 守卫（`:1495-1548`）→ `createDelegation` → `ensureTaskForDelegation`（`server/bot-task-service.ts:3859`，未传 `taskId`/`parentTaskId` 时目标任务直接成为无父根任务，是孤儿委派根因）。
  - `server/bot-task-service.ts:1281-1667` `hydrateTaskRecords`；`:1767` `cascadeTerminalToAutoCreatedDescendants`；`:2302-2467` `listTasksForMember`；`:2469-2552` `getTaskForMember`；`:3132` `listTasksForBotTool("related")`（当前口径 = owned OR `requesterId = "bot:<id>"` OR 共享 `rootTaskId`）；`:4001-4102` `ensureTaskForHandoff`。
- **已有能力、勿重复实现（`main@467f584` 已合入 PR #52 / #56 / #57 / #58 / #59 / #60 / #62 / #63 / #64 / #65 / #66）**：
  - `callbackAttempts` / `callbackLastError`（`shared/bots.ts:346-347`、`server/bot-memory.ts:611-612,:794-801,:3383-3384`，PR #52）：Decision 5 直接透传复用，不新增重复回调重试列或退避逻辑。
  - `last_notified_task_status`（`server/bot-memory.ts:90,:613,:802-804,:3385`、`shared/bots.ts:348`，PR #52 post-settlement 里程碑去重）：Decision 5 直接复用，不另建通知状态字段。
  - 实时 `bot_busy` 守卫（`server/bot-delegation.ts:1495-1548`，`:1514` 活跃委派冲突与 `:1528-1544` `inspectLiveAgentBusyState` / `:1537` `agent_running`，PR #56）：Decision 2 目标端去重/复用必须在其放行后执行，不另写并发锁、也不得绕过该守卫。
  - `turnOwnerByAgentId` 归属绑定（`server/bot-delegation.ts:224,:2402-2412,:2443-2466,:3074-3086`，PR #56）：Decision 1 / Decision 2 捕获 `caller_thread_id` 与 `parentDel` 时优先读取该映射，再回退 `getOldestActiveDelegationByBotAgentId`。
  - **PR #60（`660c960`）**：`bot_dispatches.turn_id` / `queued_behind_turn_id`、统一 `bot_dispatch_agent(create)` 前台化与原生子 Agent 感知（`paseo.parent-agent-id`）、FIFO `send` 回合结算。
  - **PR #62**：`bot_trigger_runs.cooldown_key` + `idx_bot_trigger_runs_cooldown`（schema `v11`）、`idx_bot_dispatches_running`、全表孤儿 running `bot_dispatches` 扫尾（`sweepOrphanRunningDispatches`，`server/bot-runtime.ts:4807`、`server/bot-delegation.ts:2614,:2689`、`server/bot-scheduler.ts:597`）、按线程空闲对账（含 `needs_review`、`maxThreadsPerBot`、`skipThreadIds`，`server/bot-task-service.ts:4876-5095`）与派发回调每小时自动运行熔断解耦。
  - **PR #63（`219f311`）**：Paseo PR 模板与标题校验工作流。
  - **PR #64（`63dfa99`）**：`turn.pr_created` 真实创建判定、canonical Forge URLs 与 `bot_emitted_pr_events` + `idx_bot_emitted_pr_events_created_at`（schema `v12`；`claimEmittedPrEvent` / `hasEmittedPrEvent` / `pruneExpiredEmittedPrEvents`）。
  - **PR #65（`1a75efc`）**：`eventSubscriptions.threadMode` 专属 `thr_evt_` 线程隔离与封堵静默 `primary` 回退——`ensureDelegationThread` 显式必传 `threadMode` 且失败 fail-closed，`dispatchTaskToBot` 归档回退新建非主替代线程（`fallbackThreadTitle`），`collectIdleReconcileCandidates` 移除 `primaryThread` 回退改为查活跃 `origin` 链接否则跳过。
  - **PR #66（`467f584`）**：Phase 1.5 Hub blueprint 预览/应用 RPC 与 Skill PR-only promote RPC 及 `buildBotPromptInstructions` Hub 约定文案。
  - **PR #57（`e1338c4`）/ #58（`9096670`）/ #59（`c0ff353`）**：已在 `main@467f584` 基线内，无需重复实现。
- **图模型与前端视图**：
  - `shared/bot-graph-model.ts:32` `BotGraphViewModeSchema` = `topology | task_flow`；`:35` `BotGraphTaskFlowLayoutModeSchema` = `swimlane | tree`；`:252` `BotGraphEdgeKindSchema`（6 种）；`:372` `BotGraphTaskFlowPayloadSchema`（`rootTaskId` 单值）；`:514` `mergeDynamicBotToBotEdges`（在 `server/bot-graph-service.ts:1067-1322` 把 `delegation`、跨 Bot `task`、`event`、`handoff` 4 类来源合并进同一计数边）；`:602` `computeTopologyHighlightSubgraph`；`:736` `computeTopologyCanvasLayout`；`:972` `computeTaskFlowDagLayers`；`:1138` `computeTaskFlowCanvasLayout`。
  - `client/bot-graph-screen.tsx:24` `parseInitialViewMode` 默认 `"topology"`，`:246` `handleOpenTaskFlow` / `:254` `handleLocateInTopology`；`client/bot-topology-view.tsx`（Bot 卡内文字 `threadSummaries` 上限 5 条）；`client/bot-task-flow-view.tsx`；`client/bot-graph-detail-drawer.tsx`；`client/bot-tasks-panel.tsx`（挂载于 `client/bot-inspector-panels.tsx:1433`，主轴为 `active | drift | closed` 状态 chips）；`client/tasks-header-popover.tsx`（顶栏异常聚合）。
  - `client/web.ts:97,172,497,850,966,1129` 维护 `SidebarDevicePreferences` 的手工同步映射，新增任何设备偏好字段都必须在这 6 处同步。
- **进展模型相关现状核查（决策 F 取证）**：
  - `server/bot-memory.ts:665,4278`：`acceptance_criteria_json` 当前仅过滤 `typeof item === "string"`；`:731` `bot_task_deliverables` 已有 `UNIQUE(task_id, kind, ref)`；`:4981` `updateTask` 已在事务内调 `validateTaskParentReparenting`，但 `server/bot-task-service.ts:2719,3457` 对比 `parentTaskId` 未做 `.trim()` 归一化，且 `shared/bot-tasks.ts:500-515` 子树高度 BFS 无 `maxVisited` 上限；`:5502` `listTasksByRootTaskId(rootTaskId, limit = 500)` 已界定单根查询上限。
  - 既有请求期派生先例：`server/bot-graph-service.ts:1653-1693`（`rootTaskChoices` 循环计数）、`server/bot-task-service.ts:1590-1632`（`driftState` 在 `hydrateTaskRecords` 中推导）、`shared/bots.ts:694`（`deriveBotTaskThreadLifecycleState` 纯函数）。
  - 任务编辑与时间线组件：`client/bot-task-timeline-card.tsx`、`client/bot-task-editor-modal.tsx`、`server/bot-task-tools.ts`。
- **既有主规范冲突说明**：
  - `openspec/specs/bot-collaboration-graph/spec.md:83` `Task Flow Node Linked Thread Context Without Standalone Thread Nodes` 禁止在任务节点视图新增独立 Thread 节点。该条款原本针对 `BotTaskFlowView`（水平 DAG），但拓扑 P0（`2026-12-20-topology-p0-threads-and-denoise`）把线程压成 Bot 卡片文字后，全局拓扑无法绘制 `成员/触发器 → 线程 → 任务 → 下游` 的因果连线。本变更**仅在全局拓扑解除该限制**（线程升为一等节点），同时在 `BotTaskFlowView` 继续保留紧凑线程标签、不插入独立 Thread 节点，避免破坏水平任务推进 DAG 的可读性。

## Goals / Non-Goals

**Goals:**

- 消除新产生的孤儿委派，确保「我派出的」在任务维度唯一收口于 `bot_tasks` + `bot_task_links`。
- 给出确定性、零静默挂错的多活跃任务消歧规则与存量孤儿委派处理策略。
- 让全局协同拓扑完整表达 `触发源 → Bot/线程 → 本 Bot 任务 → 派出对象`，拆开混叠边并控制高密度噪音。
- 重构 Task List 为三层收/发结构，暴露一等 `executorKind` 字段与 `bot_delegations` 明细。
- 推进图支持多根需求同屏与默认视图切换，并保持双向聚焦联动与严格可见性脱敏。
- 让首发/父任务与每个子任务均能看到三段式进展（自身进展、实时下级汇总、三源完成项），且 Task List、Task Flow 与 Topology 聚焦根 chip 共享唯一统计口径。

**Non-Goals:**

- 不新建独立 attempt 表、进展表或完成项表（重试/追问走 `bot_delegations`，任务重开与 `progress_note` 走 `bot_task_events`）。
- 不物化子树进展计数列（避免跨 Bot 状态流转下计数变脏）。
- 不自动将 `delegation_caller_backfill` 或子项全部完成的父/首发任务业务状态改写为 `done`。
- 不在 `BotTaskFlowView` 水平 DAG 中插入独立 Thread 节点。
- 不把 `TasksHeaderPopover` 改造成全量任务清单。
- 不引入第三方图谱/SVG 依赖，不突破 `docs/host-runtime-deltas.md` 列出的宿主边界。

## Decisions

### Decision 1: 多活跃任务消歧（`team_bot_delegate`）

扩展 `resolveManagedCallerContext`（`server/bot-delegation.ts:751`）返回 `callerThreadId: string | null` 和 `callerThread: BotThreadSummary | null`，并与 PR #56 新增的 `turnOwnerByAgentId`（`server/bot-delegation.ts:224,:2443-2466`）对齐：优先采用该映射绑定的 `delegationId` 解析当前回合归属，再回退 `getOldestActiveDelegationByBotAgentId`。当调用方是受管 Bot 且触发 `team_bot_delegate` 时，按以下 4 步确定性顺序解析调用方任务 `P`：

1. **显式参数优先**：
   - 传了 `parentTaskId`：直接使用该父任务（仍执行 `validateDelegationTaskRefs` 权限、深度与防环校验）。
   - 未传 `parentTaskId` 但传了 `taskId` 且目标任务归属**其他 Bot**（跨 Bot 场景）：现有 `spawnsChild` 分支生效，以该 `taskId` 作为父任务 `P`。
   - 未传 `parentTaskId` 但传了 `taskId` 且目标任务归属**目标 Bot**（追问/返工既有任务）：直接复用目标任务，不新建子任务；若能解析出 `callerThreadId`，仅在无歧义时回填 `bot_delegations.caller_task_id`（不强行改动目标任务既有的 `parent_task_id`）。
2. **当前回合唯一活跃任务**：在 `BotDelegationService` 维护内存映射 `activeTurnMutatedTaskIdsByAgent: Map<string, { taskIds: Set<string>; turnStartedAt: number }>`（当受管 Bot 调用 `bot_task_create`、`bot_task_update` 或执行自动补建时写入，宿主回合钩子已核验存在：`index.server.ts:3446` 注册 `agent.turn.before`，`index.server.ts:3568` 注册 `agent.turn.after` 且其 `:3829` 已用于 `botRuntime.handleScheduledRunTurnAfter`，`index.server.ts:4026` 注册 `agent.close.after`，`index.server.ts:4044` 注册 `agent.archive.after`）。
   - **清理路径**：① 正常回合结束：`agent.turn.after`（`index.server.ts:3568`）与下一回合开始 `agent.turn.before`（`index.server.ts:3446`）清理；② 回合异常/中止：`agent.turn.after` 异常/错误分支与任务/委派 `catch`/`finally` 清理；③ Agent 关闭/归档：`agent.close.after`（`index.server.ts:4026`）与 `agent.archive.after`（`index.server.ts:4044`）删除对应 `agentId` 条目；④ 超时兜底：条目带 `turnStartedAt` 时间戳，超过 TTL（30 分钟）即视为过期自动忽略并惰性删除，防止漏钩导致内存泄漏或跨回合误用。
   - **语义定位**：该 Map 仅为提高多任务匹配精度的优化；为空或过期时直接落到第 3/4 步（唯一活跃任务或安全自动补建），不影响正确性（与 Risk 4 呼应）。
   - 定义候选集 `C` = `owner_bot_id = callerBot.id` 且关联 `callerThreadId`（`source_thread_id = callerThreadId` 或存在 `bot_task_links(kind='thread', target_id=callerThreadId)`）且状态为 `pending | in_progress | waiting | blocked` 的任务；定义 `C_turn = C ∩ activeTurnMutatedTaskIdsByAgent.get(callerAgentId)?.taskIds`（跳过过期条目）。若 `|C_turn| === 1`，直接绑定该任务，标记 `callerTaskResolution = "matched_current_turn"`。
3. **当前线程唯一活跃任务**：若 `|C| === 1`，直接绑定 `C[0]`，标记 `callerTaskResolution = "matched_single_active"`。
4. **零候选或多候选歧义 → 自动补建、禁止瞎挂**：当 `|C| === 0` 或（`|C| > 1` 且 `|C_turn| !== 1`）时，**不猜测、不阻断调用**，在 `callerBot.id` + `callerThreadId` 下自动补建任务 `P`：
   - `|C| === 0`：`callerTaskResolution = "auto_backfilled_empty"`。
   - `|C| > 1`：`callerTaskResolution = "auto_backfilled_ambiguous"`，将最多 5 个候选 ID 写入 `bot_task_events.detail_json.ambiguousCandidateTaskIds` 并通过工具 `structuredContent` 返回，附带可操作提示（可用 `bot_task_update(taskId=..., parentTaskId=...)` 手工重挂）。

- **方案取舍**：相比“硬拒绝并要求 Bot 在回合内重新澄清”，选择“自动补建 + 候选提示”可以避免定时任务/无人值守委派卡死，也不增加额外的 LLM 往返耗时，同时杜绝静默挂错父任务和产生孤儿委派。
- **边界**：调用方是原生人类 Agent（`callerBot === null`）时无 Bot 任务列表，不做调用方补建，目标任务保持 `requester_kind = "member"`。
- **验收**：单活跃任务直接挂子任务；多活跃任务且无唯一回合内变更时新建 `delegation_caller_backfill` 任务并返回候选 ID，不挂错任意已有任务。

### Decision 2: 自动补建任务生命周期、关单、去重与线程归档联动

- **来源与审计标记**：
  - 在 `shared/bot-tasks.ts:44` `BotTaskAutoCreateSourceSchema` 新增 `"delegation_caller_backfill"`。
  - 复用 `auto_created = 1` + `auto_create_source = "delegation_caller_backfill"`，在 `bot_task_events` 写入 `event_kind = "auto_created"`、`actor_kind = "system"`、`actor_id = callerBot.id`、`detail_json = { origin: "delegation_caller_backfill", triggerDelegationId, callerTaskResolution, ambiguousCandidateTaskIds }`。不额外增加冗余的 `created_by` / `origin` 表列。
- **触发源推导（`requester_kind` / `requester_id`）**：
  - `caller_thread_id` 与 `parentDel` 捕获优先读取 PR #56 的 `turnOwnerByAgentId`（`server/bot-delegation.ts:224,:2443-2466`），派发时已绑定 owner 直接取用，缺失时再回退 `getOldestActiveDelegationByBotAgentId`。
  - `callerThread.kind === "schedule"` → `requester_kind = "schedule"`（`requester_id = sourceScheduleId || callerThreadId`）。
  - `callerThread.kind === "delegation"` 且存在 `parentDel.callerBotId` → `requester_kind = "bot"`、`requester_id = "bot:" + parentDel.callerBotId`。
  - `callerThread.kind === "human"` 且有 `actorMemberId` → `requester_kind = "member"`、`requester_id = actorMemberId`。
  - 兜底 → `requester_kind = "system"`、`requester_id = "bot:" + callerBot.id`。
- **初始状态与双向关联**：
  - 调用方补建任务 `P`：`status = "in_progress"`，`priority = "normal"`，标题取非默认 `callerThread.title`（若为默认标题则取 `taskSummary.slice(0, 100)`）；写入 links：`(kind='thread', target_id=callerThreadId, relation='origin')` 与 `(kind='delegation', target_id=delegationId, target_bot_id=targetBot.id, relation='delegates')`。
  - 目标子任务 `C`：`parent_task_id = P.taskId`，`root_task_id = P.rootTaskId`，`owner_bot_id = targetBot.id`，`requester_kind = "bot"`，`requester_id = "bot:" + callerBot.id`，`auto_create_source = "delegation"`。
  - **深度 1 → 深度 2 自动串联**：Bot A 在自身委派线程执行时，其收到的任务 `tsk_A` 在 `C` 中唯一（`|C| === 1`），因此 Bot A 再委派 Bot B 时自动将 `tsk_B` 挂到 `tsk_A` 下并共享 `root_task_id`。
- **关单策略**：**不自动把 `P` 改写为 `done`**。继续复用既有的事实执行态与业务状态分离机制：
  - 当 `P` 下所有委派/子任务正常终结后，经过既有 `15s`（空闲）/ `60s`（运行中）防抖窗口，`P.driftState` 进入 `"pending_confirm"`（`execution_finished_unconfirmed`），随后由既有 10 分钟空闲对账机制（`taskReconcileGraceMinutes`）提醒调用方 Bot 验收关单。
  - 若任一委派或子任务 `failed`/`aborted`/`canceled` 或子任务处于 `blocked`，`P.driftState` 亮红 `"needs_review"`（`execution_failed_or_closed`）。
- **去重**：
  - **调用方侧**：`P` 创建后立即写入 `activeTurnMutatedTaskIdsByAgent`，同一回合内 Bot A 并发派给 Bot B 和 Bot C（扇出）会复用同一个 `P`。
  - **目标侧**：必须位于 PR #56 实时 `bot_busy` 守卫（`server/bot-delegation.ts:1495-1548`，`:1514` 活跃委派冲突与 `:1528-1544` `inspectLiveAgentBusyState` / `:1537` `agent_running`）放行**之后**执行，严禁另写并发锁或绕过运行中拒绝。放行后显式传归属目标 Bot 的 `taskId` 时，复用原任务行（绝不新建第二条 `bot_tasks`），仅追加 `bot_delegations` 执行明细；若原任务已 `done`/`cancelled`，则重开为 `in_progress` 并写入 `bot_task_events`（`event_kind = "status_changed"`, `detail_json = { reopen: true, delegationId }`），同时触发 `reopenTasksCompletedThreadsForTaskTree`。未传 `taskId` 且 `threadMode !== "new_thread"` 时，60 秒内相同 `(effectiveParentTaskId, targetBot.id, normalizedTaskSummary, intent)` 的重试直接复用该子任务。
- **线程归档联动**：`P` 通过 `source_thread_id` 与 `origin` link 绑定 `callerThreadId`，`queryThreadTaskClosures` 会遍历 `P → C`（深度 `<= 6`），在子任务未终结或 `P` 仍待确认收口时阻止 `callerThreadId` 被自动归档。
- **验收**：同回合扇出只建 1 个 `P`；子任务完成 `P` 进入 `pending_confirm` 而非自动 `done`；追问终态任务仅新增 `bot_delegations` 行并记录重开事件。

### Decision 3: 存量孤儿委派（幂等回填 + 未挂载分组展示）

区分两类存量孤儿委派：

- **Class O1**：`bot_delegations.task_id IS NULL` 且 `caller_bot_id IS NOT NULL`。
- **Class O2**：`bot_delegations.task_id` 指向某条 `bot_tasks` 记录 `C`，且 `C.parent_task_id IS NULL` 且 `caller_bot_id IS NOT NULL`。

**启动一次性幂等回填**（置于 `addedCallerCols || currentUserVersion < BOT_MEMORY_SCHEMA_VERSION` 迁移事务内，目标 `user_version = 13`，所有 SQL 带幂等 `WHERE` 条件）：

1. 补齐 `caller_thread_id`：按 `bot_threads(agent_id = caller_agent_id)` 回填 `bot_delegations.caller_thread_id WHERE caller_thread_id IS NULL`。
2. 补齐已知 `caller_task_id`：当 `C.parent_task_id` 已非空且父任务归属 `caller_bot_id` 时，回填 `bot_delegations.caller_task_id = C.parent_task_id`。
3. 严格保守回填 Class O2：查询 `owner_bot_id = d.caller_bot_id AND source_thread_id = d.caller_thread_id` 且在 `d.created_at` 时刻活跃（`created_at <= d.created_at AND (completed_at IS NULL OR completed_at >= d.created_at)`）的候选任务 `T`：
   - 恰好 1 个候选 `T`（且重挂后满足树深 `<= 6` 与无环）：将 `C.parent_task_id` 指向 `T.task_id`、级联更新子树 `root_task_id`、在 `T` 下补写 `(kind='delegation', target_id=d.delegation_id, target_bot_id=d.bot_id, relation='delegates')` link、设置 `d.caller_task_id = T.task_id`。
   - 0 个候选、且 `C` 当前仍活跃、且 `d.caller_thread_id` 非空：自动补建 `P`（`auto_create_source = "delegation_caller_backfill"`），并将 `C` 挂到 `P` 下。
   - `>= 2` 个候选（有歧义）、或 `C` 已终结且 0 候选、或缺失 `caller_thread_id`、或属于 Class O1：**禁止猜测、禁止伪造任务**，保持原状不丢数据。

**前端兜底展示**：在调用方 Bot 的「我派出的」视图中，未挂载的 Class O2 任务（`outboundGroupKind = "unattached_legacy"`）与 Class O1 原始委派记录（`legacyUnlinkedDelegations`）统一收入可折叠的 **「未挂载的历史委派」** 分组；Class O2 条目提供「挂载到根任务」快捷操作（调 `updateTask({ parentTaskId })`）。

- **验收**：重复启动两次数据库结果完全一致；歧义历史数据不误挂、不丢失，可在「未挂载的历史委派」中查看与手动重挂。

### Decision 4: 最小 SQLite Schema 演进与兼容性

沿用 `server/bot-memory.ts:767-994` 的 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` + `CREATE INDEX IF NOT EXISTS` 幂等模式：

```sql
-- bot_delegations 新增 2 列（可空，旧数据默认为 NULL）
ALTER TABLE bot_delegations ADD COLUMN caller_thread_id TEXT;
ALTER TABLE bot_delegations ADD COLUMN caller_task_id TEXT;

-- 新增 5 个索引（支持派出主账本、执行明细聚合与孤儿兜底查询）
CREATE INDEX IF NOT EXISTS idx_bot_tasks_requester_status
  ON bot_tasks(requester_id, status, updated_at DESC) WHERE requester_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bot_task_links_relation_target_bot
  ON bot_task_links(relation, target_bot_id, task_id) WHERE target_bot_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bot_delegations_task_created
  ON bot_delegations(task_id, created_at ASC) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bot_delegations_caller_task
  ON bot_delegations(caller_task_id, created_at ASC) WHERE caller_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bot_delegations_caller_bot_orphan
  ON bot_delegations(caller_bot_id, created_at DESC) WHERE caller_bot_id IS NOT NULL AND task_id IS NULL;
```

- **版本策略**：
  - `BOT_MEMORY_SCHEMA_VERSION` 从 `main@467f584` 当前基线 `v12`（PR #64 已占 `v12`）推进至 `v13`。所有 `PRAGMA table_info` 检查均无条件执行，因此 `v4`/`v5`/`v10`/`v11`/`v12 → v13` 升级均无损幂等（并保留 PR #60 `bot_dispatches.turn_id`/`queued_behind_turn_id`、PR #62 `bot_trigger_runs.cooldown_key`、`idx_bot_trigger_runs_cooldown`、`idx_bot_dispatches_running` 与 PR #64 `bot_emitted_pr_events`、`idx_bot_emitted_pr_events_created_at`）。
  - `teamCollabSettings` 与 `sidebarDevicePreferencesSettings` 均保持 `version: 1`，`package.json` 不改版本号。
  - 所有新增 Zod 字段统一采用 `.optional()` 或 `.catch(<default>).default(<default>)`。
  - **已知工程坑点**：任何新增到 `SidebarDevicePreferencesSchema` 的字段（如 `botGraphLastRootTaskIdsByHost`）必须同步更新 `client/web.ts` 的 6 处位置（类型、`DEFAULT_SIDEBAR_PREFERENCES`、读转换、反序列化校验、相等判断、diff 提取），并保持 `botGraphShowHistory30d` 的既有字段名。
- **验收**：`v4`、`v5`、`v10`、`v11`、`v12`、`v13` 初始 DB 都能幂等打开且原有行完整可读。

### Decision 5: `bot_delegations` 明细账本与第 3 层展开契约

- 不新建 attempt 表，复用 `bot_delegations` 既有字段（`status`、`verdict`、`result_summary`、`callback_delivered`、`depth`、`delegation_chain`、`created_at`、`updated_at`、`completed_at`）并直接透传 `main@467f584` 已合入的 `callbackAttempts`、`callbackLastError`、`lastNotifiedTaskStatus`（`shared/bots.ts:346-348`、`server/bot-memory.ts:90,:611-613,:3383-3385`）。
- 在 `shared/bot-tasks.ts` 新增 `BotTaskDelegationRunSchema`（含派生 `attemptIndex: number`（按 `created_at ASC` 从 1 编号）与 `durationMs: number | null`）。
- **列表级轻量字段（`BotTaskRecordSchema`）**：
  - `executorKind: "self" | "bot" | "agent" | "member"`（主执行体）
  - `executorKinds?: BotTaskExecutorKind[]`（复合执行体数组）
  - `executorTargetLabel?: string | null`（展示用目标名称，按可见性脱敏）
  - `delegationRunCount?: number`（默认 `0`）
  - `latestDelegationVerdict?: BotReviewVerdict | null`
  - `delegationDepth?: number`（默认 `0`）
  - `delegationDepthLimitReached?: boolean`（`delegationDepth >= 2`）
  - `reopenCount?: number`（从 `bot_task_events` 统计 `from_status IN ('done','cancelled')` 且 `to_status` 为活跃态的次数）
  - `outboundGroupKind?: "root" | "unattached_legacy"`
  - `rootTaskTitle?: string | null`
- **详情级字段（`BotTaskDetailSchema` / `team_collab.bots.task_get.request`）**：
  - `delegations: BotTaskDelegationRun[]`（挂在 `task_id = task.taskId` 下的调用/追问/重试历史）
  - `outboundDelegations: BotTaskDelegationRun[]`（由 `caller_task_id = task.taskId` 发出的委派明细）
  - 上述明细必须经 `canMemberViewBot` fail-closed 过滤，不可见私有 Bot 的记录与摘要不得下发。
  - `events` 查询上限由 `30` 提至 `50`，完整保留重开历史。
- **验收**：对同一任务连续追问 3 次，Task List 仍只显示 1 行且徽标 `3 次委派`，点开详情按 `attemptIndex = 1, 2, 3` 展示每次裁决、耗时与回调状态。

### Decision 6: 全局协同拓扑线程一等节点、拆边过滤与折叠降噪

- **一等节点扩展（`BotGraphTopologyPayloadSchema`）**：
  - `threads: BotGraphTopologyThreadNode[]`（`nodeKey: "thread:<threadId>"`，含 `botId`、`title`、`kind`、`triggerSource`、`lifecycleState`、`runtimeStatus`、`isPrimary`、`needsReply`、`waitingDurationMs`、`taskCount`、`outboundCount`、`foldedTaskCount`、`isExpanded`）。
  - `tasks: BotGraphTopologyTaskNode[]`（`nodeKey: "task:<taskId>"`，含 `rootTaskId`、`threadId`、`ownerBotId`、`title`、`status`、`driftState`、`executorKind`、`delegationDepth`、`delegationDepthLimitReached`、`delegationRunCount`）。
  - `handoffTargets: BotGraphTopologyHandoffTargetNode[]`（`nodeKey: "handoff_member:<id>" | "handoff_team:<slug>"`，显式承载第 4 类 `handoff`「已交还」流向）。
  - 保留 `bot.threadSummaries` / `bot.extraThreads` 兼容字段，避免破坏既有详情抽屉与预览脚本渐进迁移。
- **4 段确定性水平布局（`shared/bot-graph-model.ts` `computeTopologyCanvasLayout`）**：
  - 第 0 列：触发源（Members + Schedules/Events）。
  - 第 1 列：Bot 容器，内嵌一等 Thread 子节点（每个 Thread 具备独立 `TopologyNodeRect` 与左右连线锚点，避免不同 Bot 的 `member -> thread` 连线交叉缠绕）。
  - 第 2 列：与所属 Thread 对齐的紧凑 Task 节点（折叠态显示为计数摘要 chip）。
  - 第 3 列：派出对象（工作区与 Active/Folded-Archived Agents、已交还 Member/Team 卡片），以及跨 Bot 弧线连向目标 Bot 的接收 Thread。
  - 排序确定性：Thread 按 `waiting_permission (0) > needs_input (1) > error (2) > 有活跃派出 (3) > running (4) > active (5) > ready_to_archive (6)` 排序，同级等待态按等待时长降序、非等待态按 `lastActivityAt` 降序。
- **9 种语义边拆分（`BotGraphEdgeKindSchema`）+ 正交时间层**：
  - `member_thread`（成员发起/参与线程）
  - `trigger_thread`（定时/事件触发线程）
  - `thread_task`（线程承载任务）
  - `delegation`（Bot ↔ Bot 委派）
  - `cross_bot_task`（跨 Bot 父子任务 / 依赖）
  - `task_event`（跨 Bot 转派 / `dispatched_to_bot` 事件）
  - `agent_dispatch`（派发给子 Agent）
  - `workspace_link`（关联工作区）
  - `handoff`（`handoff` 交还给人/团队或跨 Bot 工作区移交）
  - 每条边新增正交字段 `layer: "active" | "history_30d"`（禁止再按 `(fromBot, toBot)` 把上述 4 类信号合并进一条计数边）。严禁读取 `allowedDelegateBotIds` 生成静态连线。
  - 工具栏提供链路过滤 chips：`all`、`delegation`、`cross_bot_task`、`agent_dispatch`、`handoff`、`trigger`（聚合 `trigger_thread`）、`task_event`。
- **聚焦与折叠降噪**：
  - `computeTopologyHighlightSubgraph` 扩展为 `focusRootTaskIds?: readonly string[]`（兼容单值 `focusRootTaskId`）。聚焦时自动展开命中链路上的线程与任务，其余节点置灰（`opacity: 0.25`）并保持折叠。
  - **规模上限与自动降级**：阈值与 spec/tasks 保持一致（`3 线程/Bot、24 线程、3 任务/线程、40 任务、120 边`）：
    - `BOT_GRAPH_TOPOLOGY_MAX_THREADS_PER_BOT = 3`（默认每 Bot 展开前 3 条优先线程，其余折叠为 `+N 条线程` chip）
    - `BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_THREADS = 24`
    - `BOT_GRAPH_TOPOLOGY_MAX_TASKS_PER_THREAD = 3`
    - `BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_TASKS = 40`
    - `BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_EDGES = 120`
    - 超过全局阈值时自动降级为「Bot 聚合模式」并渲染顶部非阻断提示条，用户仍可单点展开某 Bot 或通过聚焦单/多根需求切入细节。
- **30 天历史边默认关闭**：`SidebarDevicePreferencesSchema.botGraphShowHistory30d` 默认值从 `true` 改为 `false`（用户已显式保存过 `true` 时保留其偏好）。当画布中活跃边为 0 且存在隐藏的历史边时，展示可点击提示 chip `已隐藏 N 条 30 天历史连线`。
- **验收**：委派、跨 Bot 任务、事件与交还渲染为独立可过滤边；超 24 线程时自动降级不卡顿；聚焦 2 个根任务时只展开相关线程与任务。

### Decision 7: 多根需求任务推进图（`rootTaskIds: string[]`）

- **RPC 契约（`shared/bot-contracts.ts:1103`）**：
  - `teamCollabBotsTaskFlowRpc.input` 支持 `rootTaskIds: z.array(BotTaskIdSchema).min(1).max(6).optional()` 并保留可选 `rootTaskId` 兼容旧调用方（二者同时传时合并去重，`rootTaskIds` 优先）。
  - `BotGraphTaskFlowPayloadSchema` 保留 `rootTaskId` 与 `rootTask`（指向首根），新增 `rootTaskIds: string[]`、`rootGroups: BotGraphTaskFlowRootGroup[]`（每组含 `rootTaskId`、`rootTask`、`tasks`、`lanes`、`edges`）、`crossRootEdges: BotGraphTaskFlowEdge[]` 与 `truncatedTaskCount: number`。
- **布局策略**：采用 **按根分块垂直堆叠（Stacked Root-Block Sections）**，而非强行把 3 个不相关需求塞进同一套 Bot 泳道：
  - 每个根任务块独立执行 `computeTaskFlowDagLayers` 与泳道/树布局，块头展示标题、状态、活跃/阻塞/待确认计数与单块折叠/移除按钮。
  - 跨根 `depends_on` 边在根块之间用带箭头的虚/实折线连接。
  - 当仅选择 1 个根任务时自动退化为无额外块头的单根视图，保持清爽。
- **默认选中与硬上限**：
  - 常数：`BOT_GRAPH_TASK_FLOW_MAX_ROOTS = 6`、`BOT_GRAPH_TASK_FLOW_MAX_NODES = 180`、`BOT_GRAPH_TASK_FLOW_DEFAULT_ROOTS = 3`。
  - 未传持久化偏好时，默认自动勾选最近更新的前 `<= 3` 个活跃根任务，直接支撑“用户一次给 3 个需求”同屏推进。
  - 超过 180 节点时优先保留活跃/阻塞/待验收节点，截断其余已完成叶节点并透出 `truncatedTaskCount` 提示。
- **`pendingHighlightTaskId` 与多根切换**：从拓扑或 Task List 跳入某个 `taskId` 时，若其 `rootTaskId` 不在当前 `selectedRootTaskIds` 中则自动追加（已达上限 6 个时替换最久未聚焦的一项），切换至 `task_flow`、高亮目标卡片并打开详情抽屉。
- **验收**：同屏渲染 3 个根需求各自独立 DAG 与泳道；跨根依赖正确连线；第 7 个根选择时给出上限提示或替换策略。

### Decision 8: `executorKind` 一等派生规则与边界

在 `shared/bot-tasks.ts` 新增纯函数 `deriveBotTaskExecutorKind(task, ctx)`，按严格优先级派生：

| 优先级 | `executorKind` | 判定条件                                                                                                                                                                         | 典型展示          |
| :----- | :------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------- |
| 1      | `"member"`     | 存在 `relation === "hands_off"` 的 link（`kind === "handoff"` 或 `kind === "workspace" && relation === "hands_off"`）                                                            | 已交还（人/团队） |
| 2      | `"bot"`        | 存在**出向**委派 link（`kind === "delegation" && relation === "delegates" && targetBotId && targetBotId !== ownerBotId`），或存在 `child.ownerBotId !== ownerBotId` 的直接子任务 | 派给 Bot          |
| 3      | `"agent"`      | 存在 `relation === "executes"` 且 `kind === "dispatch"` 的 link，或 `kind === "agent"` 且排除 `ownerBot` 自身受管线程 Agent 的 link                                              | 派给 Agent        |
| 4      | `"self"`       | 以上皆不满足（含 `executionSummary.links` 为空，或目标 Bot 自己承接的入向 `delegation` link）                                                                                    | 本 Bot 自办       |

- **边界**：
  - **混合执行（同时派 Bot 与派 Agent）**：主值取最高优先级 `executorKind = "bot"`，同时返回 `executorKinds = ["bot", "agent"]`，第 3 层卡片在主徽标旁渲染紧凑次级 chip（如 `+Agent`）。
  - **定时/事件任务（`schedule` / `event`）**：`requesterKind` 表示触发源（组头显示「定时/自动」），与 `executorKind` 完全正交，互不覆盖。
  - **入向委派任务区分**：Bot B 收到 Bot A 委派时，Bot B 自己任务上的 `delegation` link 的 `targetBotId === botB.id`，不得误判为 Bot B 又“派给 Bot”，除非 Bot B 真的继续向下游委派。
- **验收**：覆盖空 link、入向委派、出向委派、dispatch Agent、handoff、Bot+Agent 混合、schedule 来源 7 类单测用例。

### Decision 9: 委派深度上限 2 级展示与防环补齐

复核 `main@467f584` 现有实现：`shared/bots.ts:29` 已定义 `MAX_BOT_DELEGATION_DEPTH = 2`，`:4020` `canBotDelegateToTarget` 已拦截 `self_delegation`、`cycle_detected` 与 `depth_limit_exceeded`，但在当前代码中仍存在 **2 处服务端防环/深度缺口与 1 处展示缺口**，纳入本变更规范：

1. **已结案委派线程的深度断链（`server/bot-delegation.ts:778`，`handleDispatchWakeupUnavailable` `:2502` 同）**：`resolveManagedCallerContext` 仍仅查 `getOldestActiveDelegationByBotAgentId`。注：PR #52 `884e8ce`（keep active delegations alive across idle agent close）已阻止 idle close 提前结案活跃委派，**缩小了该窗口**；但一旦委派正式结案（`completed`/`failed`/`canceled`）后再于同线程追问唤醒，`activeCtx` 仍返回空，`currentDepth` 会归零为 `0`、`currentChain` 退回 `[callerBot.id]`。补齐规则：当活跃委派为空且 `thread.kind === "delegation"` 时，回查该 `thread.threadId` 最近一条 `bot_delegations` 记录继承 `depth` 与 `delegationChain`。
2. **`parentTaskId` 跨 Bot 祖先链未并入深度/防环校验（`server/bot-task-service.ts:728-796`）**：`validateDelegationTaskRefs` 仍只校验任务树深度 `BOT_TASK_MAX_TREE_DEPTH`（6），不校验委派链深度或环路。若绕过活跃委派上下文直接通过 `parentTaskId` 跨 Bot 串联任务，需沿 `effectiveParentTaskId` 向上计算跨 Bot 跳数与祖先 `ownerBotId` 链（防环 `visited` 保护），取 `Math.max(callerCtx.currentDepth, taskCrossBotDepth)` 与合并链传入 `canBotDelegateToTarget`。
3. **UI 深度上限显式标注**：列表与图节点暴露 `delegationDepth` 与 `delegationDepthLimitReached`（`>= 2`），在 Task List 第 3 层、推进图卡片、拓扑任务节点与详情抽屉标注「已达委派深度上限 (2/2)」。

- **验收**：已结案深度 2 线程追问再委派时仍被硬拦截；`A -> B -> A` 环路与通过 `parentTaskId` 构造的第 3 跳均被拒绝；第 2 级任务在 UI 可见上限标注。

### Decision 10: 入口定位、默认视图与双向联动

- **默认视图**：`BotGraphScreen` 默认打开 `task_flow`（除非显式传入 `params.tab = "topology"`）；设备偏好 `botGraphLastRootTaskIdsByHost: Record<string, string[]>` 记录各宿主机上次选中的根任务集合，缺失时自动回退至最近活跃的前 `<= 3` 个根任务。
- **入口分工**：
  - `TasksHeaderPopover`（顶栏）：保持只聚合「需人工介入 / 漂移告警」，点击直达对应线程或工作台任务面板。
  - `BotTasksPanel`（工作台右侧 Tab）：单 Bot 三层任务清单（默认「我收到的」，可切「我派出的」），通过 `openHostBotWorkbench({ hostId, botId, inspectorTab: "tasks", tasksDirection, focusTaskId })` 实现跨 Bot 双向跳转。
  - `BotGraphScreen`（全局屏）：`task_flow` 用于日常多根推进监控，`topology` 用于全局因果链路排查与折叠降噪。
- **双向联动**：`handleOpenTaskFlow(rootTaskIdOrIds, taskId)` 切到 `task_flow`、确保目标根入选并高亮 `taskId`；`handleLocateInTopology({ rootTaskIds, nodeKey })` 切到 `topology`、设置 `focusRootTaskIds` 并自动展开命中链路上的线程与任务。

### Decision 11: 双语文案、文档、脱敏截图与前置合入叠加策略

#### 双语文案键清单（同步写入 `client/locales/zh-CN.json` 与 `client/locales/en.json`）

| 命名空间     | 新增/更新键                                                                                                                                                                                                           | zh-CN 示例                                                                                                 | en 示例                                                                                                                  |
| :----------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------- |
| `bots.*`     | `tasksDirectionReceived` / `tasksDirectionOutbound`                                                                                                                                                                   | 我收到的 / 我派出的                                                                                        | Received / Outbound                                                                                                      |
| `bots.*`     | `tasksTriggerUser` / `tasksTriggerDelegation` / `tasksTriggerSchedule` / `tasksTriggerEvent`                                                                                                                          | 用户 / 委派 / 定时 / 自动事件                                                                              | User / Delegated / Schedule / Event                                                                                      |
| `bots.*`     | `tasksExecutorSelf` / `tasksExecutorBot` / `tasksExecutorAgent` / `tasksExecutorMember`                                                                                                                               | 本 Bot 自办 / 派给 Bot / 派给 Agent / 已交还                                                               | Self / Delegated Bot / Dispatched Agent / Handed Off                                                                     |
| `bots.*`     | `tasksLegacyUnattachedGroup` / `tasksLegacyAttachRootAction`                                                                                                                                                          | 未挂载的历史委派 / 挂载到根任务                                                                            | Unattached Legacy Delegations / Attach to Root Task                                                                      |
| `bots.*`     | `tasksDelegationRunsSection` / `tasksDelegationAttempt` / `tasksReopenHistoryCount`                                                                                                                                   | 委派执行明细 / 第 {{index}} 次调用 / 重开 {{count}} 次                                                     | Delegation Runs / Attempt #{{index}} / Reopened {{count}}x                                                               |
| `bots.*`     | `tasksDepthLimitBadge` / `tasksAutoBackfillBadge`                                                                                                                                                                     | 已达委派深度上限 (2/2) / 自动补建                                                                          | Depth limit reached (2/2) / Auto-backfilled                                                                              |
| `bots.*`     | `tasksJumpToCallerBot` / `tasksJumpToTargetBot` / `tasksLinkedThreadsMore`                                                                                                                                            | 查看发起 Bot / 查看目标 Bot / +{{count}} 条关联线程                                                        | Open Caller Bot / Open Target Bot / +{{count}} linked threads                                                            |
| `bots.*`     | `tasksProgressSummary` / `tasksProgressPendingRollup` / `tasksProgressCancelledChip`                                                                                                                                  | 任务 {{done}}/{{total}} · 执行 {{execDone}}/{{execTotal}} / 待汇总 / 已取消 {{count}}                      | Tasks {{done}}/{{total}} · Runs {{execDone}}/{{execTotal}} / Pending Rollup / Cancelled {{count}}                        |
| `bots.*`     | `tasksProgressSelfChip` / `tasksProgressSubtreeChip` / `tasksChecklistProgress`                                                                                                                                       | 自己 {{done}}/{{total}} / 下级 {{tasks}} 任务 · {{runs}} 执行 / 验收项 {{done}}/{{total}}                  | Self {{done}}/{{total}} / Subtree {{tasks}} tasks · {{runs}} runs / Checklist {{done}}/{{total}}                         |
| `bots.*`     | `tasksProgressNoteAction` / `tasksProgressNotePlaceholder` / `tasksCompletedItemsSection` / `tasksPriorDeliveryBadge`                                                                                                 | 记进展 / 记录阶段进展或卡点… / 完成项（{{count}}） / 上次交付                                              | Add Note / Record progress or blocker… / Completed Items ({{count}}) / Prior delivery                                    |
| `botGraph.*` | `subtreePendingConfirmBadge` / `drawerSectionSelf` / `drawerSectionSubtree` / `drawerSectionCompleted`                                                                                                                | 待汇总 / 自身进展 / 下级进展 / 完成项                                                                      | Pending Rollup / Self Progress / Subtree Progress / Completed Items                                                      |
| `botGraph.*` | `edgeKindMemberThread` / `edgeKindTriggerThread` / `edgeKindThreadTask` / `edgeKindDelegation` / `edgeKindCrossBotTask` / `edgeKindTaskEvent` / `edgeKindAgentDispatch` / `edgeKindWorkspaceLink` / `edgeKindHandoff` | 成员发起 / 触发线程 / 线程任务 / Bot 委派 / 跨 Bot 任务 / 任务事件 / 派给 Agent / 关联工作区 / 已交还      | Member / Trigger / Thread Task / Delegation / Cross-Bot Task / Task Event / Agent Dispatch / Workspace / Handoff         |
| `botGraph.*` | `filterEdgeAll` / `hiddenHistoryHint` / `topologyAutoFoldedBanner`                                                                                                                                                    | 全部链路 / 已隐藏 {{count}} 条 30 天历史连线 / 节点较多，已自动折叠为 Bot 聚合视图                         | All Links / {{count}} 30d history edges hidden / High density: auto-folded to Bot summary view                           |
| `botGraph.*` | `flowRootSelectorLabel` / `flowMaxRootsHint` / `flowTruncatedNodesHint` / `flowCrossRootDepLegend`                                                                                                                    | 选择需求（最多 {{max}} 个） / 最多同时查看 {{max}} 个根需求 / 已隐藏 {{count}} 个已完成叶节点 / 跨需求依赖 | Select Roots (max {{max}}) / Up to {{max}} roots at once / {{count}} completed leaf nodes hidden / Cross-root dependency |
| `botGraph.*` | `handoffTargetMember` / `handoffTargetTeam` / `threadNodeTitle`                                                                                                                                                       | 已交还成员 / 已交还团队 / 线程详情                                                                         | Handed off to Member / Handed off to Team / Thread Details                                                               |

- **图标白名单检查**：仅复用 `preview/lucide-icons.ts` 已存在图标（`MessageSquare`、`GitMerge`、`GitBranch`、`ArrowRightLeft`、`Terminal`、`Users`、`Zap`、`Clock`、`AlertTriangle`、`Archive`、`Filter`、`Link`、`ExternalLink`、`ChevronDown`、`ChevronRight`、`Layers`）；若需新增图标必须在同一批中同步补入 `preview/lucide-icons.ts` 并通过 `tests/paseo-runtime-invariants.test.ts`。

#### 文档与脱敏截图覆盖点

- 文档：`docs/guide.md`、`docs/guide.zh-CN.md`（任务三层收/发、多根推进图、拓扑边过滤与默认关闭 30 天历史）、`docs/team-bots-2026-architecture.md`（统一账本与线程一等节点架构节）、`README.md`、`README.zh-CN.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`（保持遵守 `RELEASING.md` §3，不含安装命令与徽章）。
- 脱敏截图：仅使用 `preview/showcase.ts` 中的虚构 Acme Corp 数据（补充 3 个并发根需求、一条深度 2 委派与重试记录、一条 `schedule` 任务、一条 `handoff` 交还与历史未挂载记录），经 `npm run preview:verify` 0 控制台报错后由 `scripts/capture-screenshots.mjs` 重生成 `assets/screenshots/bots-workbench.png`、`assets/screenshots/bot-graph-topology.png`、`assets/screenshots/bot-graph-flow.png`。

#### 前置合入状态与叠加冲突面（基线 `main@467f584`）

前置分支均已合入 `main@467f584`（PR #49 `ee9a8b4`、PR #51 `607d6dc`、PR #52 `4df93d4`、PR #56、PR #57 `e1338c4`、PR #58 `9096670`、PR #59 `c0ff353`、PR #60 `660c960`、PR #62、PR #63 `219f311`、PR #64 `63dfa99`、PR #65 `1a75efc`、PR #66 `467f584`）。本变更直接基于 `main@467f584` 起分支实施，**无前置合并依赖**；唯一顺序约束为批次内部：`Batch 1 → 2 → 3 → 3b → 4/5/6 → 7`（PR #57/#58/#59 已在基线内，无需重复实现）。

| 已合入基线 PR                                                                                                            | 叠加文件（须基于新代码增量改动）                                                                                                                                                                                             | 叠加等级 | 复用与防冲突约束                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| :----------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR #52 `fix/delegation-callback-reliability`（`4df93d4`）+ PR #56 `fix/delegation-turn-ownership-guard`                  | `server/bot-delegation.ts`、`server/bot-memory.ts`、`server/bot-task-service.ts`、`shared/bots.ts`、`index.server.ts`                                                                                                        | 高       | 复用 `callbackAttempts`/`callbackLastError`/`lastNotifiedTaskStatus`、实时 `bot_busy` 守卫（`:1495-1548`）与 `turnOwnerByAgentId`（`:224,:2443-2466`），不重复实现                                                                                                                                                                                                                                                                               |
| PR #60 `fix/p0-dispatch-unification-and-queue-collapse`（`660c960`）+ PR #62 `fix/p1-callback-orphan-reconcile-cooldown` | `server/bot-memory.ts`（PR #62 达 `v11`）、`server/bot-delegation.ts`、`server/bot-runtime.ts`、`server/bot-scheduler.ts`、`server/bot-task-service.ts`、`index.server.ts`                                                   | 高       | 完整保留 PR #60（`bot_dispatches.turn_id`/`queued_behind_turn_id`、统一 `bot_dispatch_agent(create)` 前台化、`paseo.parent-agent-id`、FIFO `send` 结算）与 PR #62（`bot_trigger_runs.cooldown_key` + `idx_bot_trigger_runs_cooldown`、`idx_bot_dispatches_running`、`sweepOrphanRunningDispatches`、按线程空闲对账 `needs_review`/`maxThreadsPerBot`/`skipThreadIds`、派发回调熔断解耦）                                                         |
| PR #63（`219f311`）+ PR #64（`63dfa99`，schema `v12`）+ PR #65（`1a75efc`）+ PR #66（`467f584`）                         | `server/bot-memory.ts`（PR #64 达 `v12`）、`server/bot-delegation.ts`、`server/bot-task-service.ts`、`shared/bots.ts`、`shared/bot-contracts.ts`、`index.server.ts`、`client/locales/{zh-CN,en}.json`、`preview/showcase.ts` | 高       | `BOT_MEMORY_SCHEMA_VERSION` 从 `v12` 顺延至 `v13`；完整保留 PR #64 `bot_emitted_pr_events` + `idx_bot_emitted_pr_events_created_at` 与 `agent.turn.after` `createdPrUrl`/`claimEmittedPrEvent`、PR #65 `eventSubscriptions.threadMode` 与封堵静默 `primary` 回退（`ensureDelegationThread` 显式必传、`dispatchTaskToBot` `fallbackThreadTitle`、`collectIdleReconcileCandidates` 改查活跃 `origin` 链接）、PR #66 Hub Phase 1.5 RPC 与提示词约定 |
| PR #49 `feat/evolution-layers-one-line-create`（`ee9a8b4`）+ PR #51（`607d6dc`）                                         | `client/bot-inspector-panels.tsx`、`client/bot-workbench-screen.tsx`、`client/locales/{zh-CN,en}.json`、`preview/showcase.ts`、`scripts/capture-screenshots.mjs`、`docs/*`、`OVERVIEW*.md`                                   | 中       | 直接在其文案、学习 Tab 与截图基线上增量合入 Task List / Graph 改动，注意双语 JSON 键名与二进制 PNG 不覆盖已有 `bot-create-one-line.png` / `bot-learning-tab.png`                                                                                                                                                                                                                                                                                 |

### Decision 12: 三段式任务进展模型（决策 F：F1–F7）

- **F1 自身进展（self）— 零新表**：
  - `acceptance_criteria_json` 同列演进为 `BotTaskAcceptanceCriterionSchema` 对象数组：`{ id, text, done, doneAt, doneBy }`；读取时 `mapBotTaskRow` 与 Zod schema 使用 union 兼容旧 `string[]`（按索引归一化为 `{ id: "ac_<idx>", text, done: false, doneAt: null, doneBy: null }`），写入一律落盘对象数组，上限沿用 `BOT_TASK_MAX_ACCEPTANCE_CRITERIA = 20`。
  - **输入契约与渲染防回归**：`shared/bot-contracts.ts:991/:1018`（create/update RPC）与 `server/bot-task-tools.ts:138/153/185/205`（`bot_task_create`/`bot_task_update`）输入统一接受 `string | { id?, text, done? }`（旧字符串归一为 `{ text, done: false }`），服务端一律补齐并落盘 `{ id, text, done, doneAt, doneBy }`。在 `shared/bot-tasks.ts` 新增纯函数 `formatAcceptanceCriteriaForPrompt()`（同时兼容字符串与对象项，输出 `- [x] <text>` / `- [ ] <text>`）替换 `server/bot-task-service.ts:3022` 模板字符串拼接，并要求实施前 grep 全仓所有 `acceptanceCriteria` 的 `${c}` / `.join` / `.map` 渲染点（含 `client/bot-task-editor-modal.tsx:53,181,192,204,217,433-434,475`）防止出现 `[object Object]`。
  - `BotTaskEventKindSchema` 与 `BotTaskTimelineCardActionSchema` 新增 `"progress_note"`（actor 为 `member | bot`，`summary` 存正文，可选 `detailJson`），通过 `teamCollabBotsTaskUpdateRpc` / `bot_task_update` 的可选 `progressNote` 写入 `bot_task_events` 并复用 `team-collab-bot-task-card` 渲染。
  - Checklist 勾选不发新事件种类，记为 `event_kind = "updated"` + `detail_json = JSON.stringify({ kind: "acceptance", id, done })`。
  - Hydrate 层注入 `progress.self = { acceptanceTotal, acceptanceDone, lastNote: { at, by, text } | null }`；列表查询按 `taskIds` 用单条 SQL 窗口函数批量取最近一条 `progress_note`。
- **F2 下级进展（subtree）— 实时派生、不物化、不加计数列**：
  - 取舍理由：仓库已有 3 处请求期派生先例（`server/bot-graph-service.ts:1653-1693`、`server/bot-task-service.ts:1590-1632`、`shared/bots.ts:694`）；物化计数在跨 Bot 子任务状态变更、重挂或重开下必然变脏。单根树深 `<= 6`（`BOT_TASK_MAX_TREE_DEPTH`）且 `listTasksByRootTaskId(limit = 500)` 已界定读取成本。
  - `shared/bot-tasks.ts` 新增零 IO 纯函数 `computeTaskProgress(params)`；服务层新增 `hydrateProgressForTree(rootIds)`，每个根 1 次树查询 + 1 次 links/delegations 批量查询，按请求级 `Map` 记忆化。超过 500 节点上限时置 `truncated: true` 降级。
  - 契约字段：
    - `progress.subtree = { total, pending, inProgress, waiting, blocked, done, cancelled, failed, effectiveTotal, blockedReasons: Array<{ taskId, title, ownerBotName, reason }> (<= 5), settled: boolean, stuck: boolean, truncated?: boolean }`。其中 `effectiveTotal = total - cancelled`；`settled = total > 0 && pending + inProgress + waiting + blocked === 0`；`stuck = blocked > 0 || failed > 0`；`blockedReasons` 严格经 `canMemberViewBot` fail-closed 过滤。
    - `progress.execution = { agentActive, agentTerminal, agentFailed, delegationActive, delegationSettled, delegationFailed, handoffActive, handoffSettled, pendingPermissions }`（按 link kind 拆分既有 `executionSummary.links`）。
  - 遍历与环守卫：仅沿 `parent_task_id` 遍历（不沿 `dependsOn`），强制 `visited` Set 与深度 `<= 6` 守卫。核对并补齐 `updateTaskForMember` / `updateTaskForBotTool` 路径：`parentTaskId` 入参先 `.trim()` 归一化并在外部线程探针前提前调用 `validateTaskParentReparenting`（同时给 `shared/bot-tasks.ts:500-515` 子树高度 BFS 补 `maxVisited` 防护），阻断把父任务设为自身或自身后代。
- **F3 混合下级双泳道（防重复计数）**：
  - 分母单位 = Task 节点（子 Bot Task、同 Bot 自做子任务一律按节点计 1 次）。
  - 执行项（`agent` / `dispatch` / `delegation` / `handoff` link）归属独立第二泳道 `progress.execution`，按所属 Task 节点计数，仅统计运行态与失败数，**不并入任务比例**。
  - 委派在目标 Bot 上已建子任务时，只以子任务节点计入分母，`bot_delegations` 仅作该子任务的执行明细。
  - UI 展示恒为双段：`"任务 x/y · 执行 a/b"`（`x = done`，`y = total - cancelled`），**永不合成单一百分比**。
- **F4 完成项（completedItems）— 零新表、读取期三源并集**：
  - ① `bot_task_deliverables`（`server/bot-memory.ts:731`，`pr|commit|file|openspec|url|artifact|note`，`UNIQUE(task_id, kind, ref)`）
  - ② 该任务树下已结算完成（`status === "completed"`，不含未完成或 `failed`/`canceled`）的 `bot_delegations`（经 `task_id`）→ `{ kind: "delegation", label: "<目标Bot> · <verdict|status>", ref: delegationId, taskId, createdAt }`
  - ③ `openspec_ref` → `{ kind: "openspec", label: openspecRef, ref: openspecRef, taskId, createdAt }`（与来源 ① 的 `(kind="openspec", ref)` 去重）。
  - 全部经 `canMemberViewBot` fail-closed 过滤并按 `createdAt DESC` 排序。完成项不可变、不因 `reopen` 删除；早于该任务最近一次 `status_changed(done|cancelled -> active)` 事件时间的条目派生 `isPriorAttempt = true`，UI 标「上次交付」。
- **F5 关键状态语义**：
  - **子项全部终结时父/首发 Task 不自动置 `done`**（严格遵循既有 factual-vs-business 漂移告警规则）。
  - `BotTaskDriftReasonSchema` 新增 `"subtree_finished_unconfirmed"`：父任务 `status === "in_progress"`、自身直接执行 `activeCount === 0` 且 `subtree.settled && !subtree.stuck && subtree.done > 0`（经 `15s`/`60s` 防抖窗口）时，派生 `driftState = "pending_confirm"`、`driftReason = "subtree_finished_unconfirmed"`，UI 显示「待汇总/待验收」并复用既有空闲对账提醒（`taskReconcileGraceMinutes`，及 PR #62 按线程空闲对账机制；同时遵守 PR #65 取消 `primaryThread` 回退规则，仅查 `sourceThreadId` 或活跃 `origin` 线程链接，否则跳过）促 Bot 确认收口。该分支在 `hydrateTaskRecords` 漂移推导中作为并列条件实现，**独立于**既有 `execLinkSummaries.length > 0 && terminalCount > 0` 前置（`server/bot-task-service.ts:1594`），父任务自身零 exec link、仅有子任务时同样适用。
  - 防误关：有 `blocked` 子项 → `settled = false`；有执行失败或 `needs_review` 子项 → 父级走 `driftState = "needs_review"`（`execution_failed_or_closed`）；全部子项均为 `cancelled`（`done === 0`）→ `cancelled` 不算完成，不触发 `subtree_finished_unconfirmed`。
  - `cancelled` 分母规则：不计入分子也不计入分母（`effectiveTotal = total - cancelled`），单独以「已取消 n」chip 展示。
  - `reopen`：实时派生无需修正计数；已勾选 checklist 与完成项保留；时间线保留 `status_changed(done|cancelled -> in_progress)` 作为重做标记。
- **F6 视图落点**：
  - Task List 根行：双段进度条（`任务 x/y · 执行 a/b`）+ `待汇总` 徽标 + 卡点 chip（取 `blockedReasons[0]`）+ `已取消 n` chip；展开显示三源完成项（倒序，旧项标「上次交付」）。
  - Task List 子任务行：「自己」chip（checklist `x/y` + 业务/运行双色）+「下级」chip（`n 任务 · m 执行`）可展开。
  - 任务详情抽屉（`client/bot-graph-detail-drawer.tsx` 与任务详情/编辑区）：固定三段分区 — 自身进展（checklist + `progress_note` 时间线）/ 下级进展（子任务列表 + 阻塞原因透传）/ 完成项。
  - 推进图节点卡（`client/bot-task-flow-view.tsx`）：标题下加进度条；根节点卡显示整体比例；多根同屏时每个根独立计算与展示。
  - 拓扑聚焦根 chip：`BotGraphRootTaskChoice` 的 `totalTasks`/`activeTasks`/`blockedTasks` 改为由同一 `progress.subtree` 供给，消除两套口径。
  - `TasksHeaderPopover`：维持状态聚合，不改。
- **F7 数据契约落点**：
  - `BotTaskRecordSchema.progress?: BotTaskProgress`（含 `self`、`subtree`、`execution`）、`BotTaskDetailSchema.completedItems?: BotTaskCompletedItem[]`（默认 `[]`）、`BotGraphTaskFlowNodeSchema.progress?: BotTaskProgress`、`BotGraphRootTaskChoiceSchema.progress?: BotTaskProgress`。
  - 列表接口 `listTasksForMember` / `listTasksForBotTool` 受 `limit <= 200` 约束，对结果集内所有任务附 `progress.self` 与 `progress.execution`，对结果集中的根/父任务计算 `progress.subtree`。

### Decision 13: `bot_task_list` 线程级默认收口（Batch 3c / Step 4a.1）

- **目标与边界**：在零 SQLite schema 变更（保持 `BOT_MEMORY_SCHEMA_VERSION = 13`，不增删表/列/索引）且不归档 OpenSpec 的前提下，把 Bot 工具 `bot_task_list` 在线程上下文内默认收口为当前线程的任务树，避免共享 `team` Bot 跨线程/跨成员拉回无关任务。
- **输入契约与默认解析（`server/bot-task-tools.ts` / `server/bot-task-service.ts`）**：
  - `scope` 枚举扩展为 `"thread" | "mine" | "related"`，**移除 Zod `.default("mine")`**，以区分调用方省略 `scope` 与显式传 `"mine"`。
  - 新增可选 `threadId?: string`。
  - 运行时 `callerThreadId` 解析顺序：显式 `callerThreadId` → `callerAgentId`（`sourceAgentId ?? context.agent?.id ?? context.agentId`）经 `memoryStore.getThreadByAgentId(...)` 反查。
  - fail-fast 校验与解析规则：
    - 显式 `scope: "mine"` 或 `"related"` 且传入非空 `threadId` → 抛错拒绝（`threadId is only supported when scope is "thread"`）。
    - 显式 `scope: "thread"` 且既无显式 `threadId` 也无 `callerThreadId` → 抛错拒绝（`scope="thread" requires an active thread context or an explicit threadId`）。
    - 省略 `scope` 时，存在 `explicitThreadId ?? resolvedCallerThreadId` 则解析为 `"thread"`，否则回退 `"mine"`。
  - 返回结构 `structuredContent`（含空结果）统一携带 `{ tasks, scope, threadId }`，同时保留 `listTasksForBotTool()` 委托 `listTasksForBotToolWithMeta()` 以兼容现有调用方。
- **闭包展开（`BotMemoryStore.listThreadScopedTasks`）**：
  - 种子集合与 `queryThreadTaskClosuresInner` 一致：`bot_tasks.source_thread_id = ?` `UNION` `bot_task_links(kind = 'thread', target_id = ?)`。
  - 按批分片读取种子行并收集去重 `root_task_id`：
    - **Pass 1**：从实际存在于 `bot_tasks` 的 `root_task_id` 出发，沿 `c.parent_task_id = tree.task_id` 执行带 `UNION` 去重（环安全）、深度上限 `BOT_TASK_MAX_TREE_DEPTH = 6` 与 `MAX_VISITED = 2000` 保护的递归 CTE。
    - **Pass 2（兜底）**：若未达 `MAX_VISITED` 且仍有种子未进入结果（例如 `root_task_id` 损坏/缺失或存在环导致不可达），从这些剩余种子执行同约束递归 CTE。
  - 过滤条件严格对齐 `memoryStore.listTasks`（显式 `statuses` 优先，否则按 `includeClosed || isBotTaskActiveStatus`），排序复用共享 `compareBotTaskDbRows` 比较器（`statusOrder` 升序 → `priorityOrder` 升序 → `updatedAt` 降序 → `createdAt` 降序）。
- **权限与脱敏**：
  - 目标线程不存在、所属 Bot 缺失或 `!canBotAccessTargetBot(bot, threadOwnerBot)` → fail-closed 返回 `{ tasks: [], scope: "thread", threadId }`。
  - `bot.scope === "team"` 时解析 `effectiveActorMemberId = callerThread?.createdByMemberId?.trim() || targetThread.createdByMemberId?.trim() || null`；若非空且 `!canMemberViewBot(threadOwnerBot, effectiveActorMemberId, teams)` → fail-closed 返回 `[]`。
  - 行级可见性取交集 `canBotViewTask(bot, row) && (!effectiveActorMemberId || isTaskVisibleToMember(row, effectiveActorMemberId))`；线程/Bot 元数据可见性取交集 `baseBotThreadViewer ∩ memberThreadViewer`，同步脱敏私有子任务、私有 `kind='thread'` 链接、未满足依赖及 `progress.subtree.blockedReasons`。
- **Prompt 与工具说明对齐**：`formatActiveBotTasksPromptBlock` 全部截断提示统一改为 `call bot_task_list(scope="mine") for full list`；`bot_task_list` 工具描述与 `[Bot Tooling Conventions]` 同步说明 `"thread"` 默认与 `"mine"` / `"related"` 用法。

## Risks / Trade-offs

- **风险 1：`botGraphShowHistory30d` 默认值由 `true` 改为 `false`** → 已显式保存 `true` 的用户不受影响；首次升级或无历史记录的用户若发现画布变空，依赖可点击提示 chip `已隐藏 N 条 30 天历史连线` 一键恢复。
- **风险 2：启动时回填存量孤儿委派可能遇到多候选歧义** → 严格采取“仅唯一候选才自动挂载、歧义与无任务记录进入「未挂载的历史委派」分组”的保守策略，宁可人工一键重挂也不误挂。
- **风险 3：线程升一等节点后画布节点/边数量上涨** → 通过聚焦优先展开 + 硬阈值（`3 线程/Bot、24 线程、3 任务/线程、40 任务、120 边`）自动降级 Bot 聚合模式兜底，确保桌面与移动端布局渲染可控。
- **风险 4：`activeTurnMutatedTaskIdsByAgent` 为内存态，进程重启后丢失** → 最坏结果是在多活跃任务并发时退化为安全自动补建（`auto_backfilled_ambiguous`）而非静默挂错，不破坏数据正确性。
- **风险 5：多根推进图节点膨胀** → 硬限制 6 根 / 180 节点并在超限时截断已完成叶节点、透出 `truncatedTaskCount`。
- **风险 6：超 500 节点大任务树导致 `subtree` 局部统计** → 受 `listTasksByRootTaskId(limit = 500)` 约束时显式透出 `progress.subtree.truncated = true` 并在 UI 显示截断提示，不静默返回错误比例。
