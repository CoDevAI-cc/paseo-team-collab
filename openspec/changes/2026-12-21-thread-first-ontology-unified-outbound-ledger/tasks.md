# 实施任务清单（9 批次：Batch 1–3、3b、3c、4–7）

> 每批次可独立开发、测试与审查。前置分支（PR #49 `ee9a8b4`、PR #51 `607d6dc`、PR #52 `4df93d4`、PR #56、PR #57 `e1338c4`、PR #58 `9096670`、PR #59 `c0ff353`、PR #60 `660c960`、PR #62、PR #63 `219f311`、PR #64 `63dfa99`、PR #65 `1a75efc`、PR #66 `467f584`）均已合入 `main@467f584`（PR #64 已占 `v12`，`BOT_MEMORY_SCHEMA_VERSION = 12`）；本变更主体直接基于 `main@467f584` 实施（目标 `v13`），无前置合并依赖，唯一顺序约束为 `Batch 1 → 2 → 3 → 3b → 3c → 4/5/6 → 7`。

## 交付拆分（Step 4a / Step 4a.1 / Step 4b）与前置基线保留

- **Step 4a（已合入 `origin/main` PR #67 `82a6c48`，分支 `feat/step4a-unified-outbound-ledger-and-progress`）**：Step 1 OpenSpec 基线重锚（`main@467f584`、`v12 → v13`）+ **Batch 1 / Batch 2 / Batch 3 / Batch 3b**；不执行 `openspec archive`，保留变更目录供后续步骤续接。
- **Step 4a.1（当前分支 `feat/bot-task-list-thread-scope`，基线 `origin/main @ d3a5ad1`，已含 PR #67 `82a6c48` + PR #68 `d3a5ad1`）**：**Batch 3c**（`bot_task_list` 线程级默认收口）；**零 SQLite schema 变更（保持 `BOT_MEMORY_SCHEMA_VERSION = 13`）**，**不执行 `openspec archive`**，保留变更目录供 Step 4b 续接。
- **Step 4b（后续 PR）**：**Batch 4 / Batch 5 / Batch 6 / Batch 7**（三层 Task List UI、多根任务推进图、全局协同拓扑、脱敏截图/文档同步与最终 `openspec archive`）。
- **须完整保留叠加的前置 PR（已合入 `main@467f584`）**：
  - **PR #60（`660c960`）**：`bot_dispatches.turn_id` / `queued_behind_turn_id`、统一 `bot_dispatch_agent(create)` 前台化与原生子 Agent 感知（`paseo.parent-agent-id`）、FIFO `send` 回合结算。
  - **PR #62**：`bot_trigger_runs.cooldown_key` + `idx_bot_trigger_runs_cooldown`（schema `v11`）、`idx_bot_dispatches_running`、全表孤儿 running `bot_dispatches` 扫尾（`sweepOrphanRunningDispatches`）、按线程空闲对账（含 `needs_review`、`maxThreadsPerBot`、`skipThreadIds`）、派发回调与每小时自动运行熔断解耦。
  - **PR #63（`219f311`）**：Paseo PR 模板与标题校验工作流。
  - **PR #64（`63dfa99`）**：`turn.pr_created` 真实创建判定与 `bot_emitted_pr_events` + `idx_bot_emitted_pr_events_created_at`（schema `v12`）。
  - **PR #65（`1a75efc`）**：`eventSubscriptions.threadMode` 专属 `thr_evt_` 线程隔离与封堵静默 `primary` 回退（`ensureDelegationThread` 显式必传 `threadMode`、`dispatchTaskToBot` `fallbackThreadTitle`、`collectIdleReconcileCandidates` 改查活跃 `origin` 链接否则跳过）。
  - **PR #66（`467f584`）**：Phase 1.5 Hub blueprint 三路合并预览/应用与 Skill PR-only promote。
  - PR #57（`e1338c4`）/#58（`9096670`）/#59（`c0ff353`）已在 `main@467f584` 基线内，无需重复实现。

## Batch 1: 数据层、契约扩展与 SQLite 迁移回填

- **依赖**：无（直接基于 `main@467f584` 的 `v12` 基线开工）
- **涉及文件**：`shared/bot-tasks.ts`、`shared/bots.ts`、`server/bot-memory.ts`、`tests/bots-store-memory.test.ts`
- **叠加面**：**高** — 叠加在已合入 PR #52 / #60 / #62 / #64 的 `server/bot-memory.ts`、`shared/bots.ts` 之上，直接复用既有回调、里程碑、`turn_id`/`queued_behind_turn_id`、`cooldown_key` 与 `bot_emitted_pr_events` 表及索引
- [ ] 1.1 在 `shared/bot-tasks.ts` 扩展 `BotTaskAutoCreateSourceSchema`（新增 `"delegation_caller_backfill"`），新增 `BotTaskExecutorKindSchema`、`BotTaskDelegationRunSchema` 与纯函数 `deriveBotTaskExecutorKind`（优先级 `member > bot > agent > self`，区分入向/出向委派与混合执行），并在 `BotTaskRecordSchema` / `BotTaskDetailSchema` 增加可选兼容字段（`.catch().default()` / `.optional()`）
- [ ] 1.2 在 `shared/bots.ts` 的 `BotDelegationRecordSchema`（`:322`）补充可选 `callerThreadId`、`callerTaskId`（直接保留并复用 `:346-348` 既有的 `callbackAttempts`、`callbackLastError`、`lastNotifiedTaskStatus`）
- [ ] 1.3 在 `server/bot-memory.ts` 将 `BOT_MEMORY_SCHEMA_VERSION` 从 `12`（PR #64）推进至 `13`，沿用 `PRAGMA table_info` + `ALTER TABLE` 幂等追加 `bot_delegations.caller_thread_id` 与 `bot_delegations.caller_task_id`，创建 5 个查询索引（`idx_bot_tasks_requester_status`、`idx_bot_task_links_relation_target_bot`、`idx_bot_delegations_task_created`、`idx_bot_delegations_caller_task`、`idx_bot_delegations_caller_bot_orphan`）
- [ ] 1.4 实现启动一次性幂等存量孤儿回填（触发条件 `addedCallerCols || currentUserVersion < BOT_MEMORY_SCHEMA_VERSION`）：补齐 `caller_thread_id` / 已知 `caller_task_id`；对 Class O2 仅在唯一活跃候选时自动挂载并级联 `root_task_id`，0 候选活跃任务补建 `delegation_caller_backfill`，歧义或 Class O1（`task_id IS NULL`）保留原状不猜测
- [ ] 1.5 在 `server/bot-memory.ts` 补充按 `task_id` / `caller_task_id` 查委派明细、按 `caller_bot_id` 查 `task_id IS NULL` 未挂载委派、查 `bot_threads(agent_id)` 最新已结案委派记录等查询方法
- **验收标准**：`v4`/`v5`/`v10`/`v11`/`v12` 升至 `v13` 幂等无数据丢失（含已有 `bot_emitted_pr_events` 存量行保留与重复打开两次幂等）；唯一候选 O2 自动挂载、多候选 O2 与 O1 不误挂；`deriveBotTaskExecutorKind` 7 类边界单测全绿
- **验证命令**：`npm run test:agent -- tests/bots-store-memory.test.ts tests/bot-tasks-service.test.ts`

## Batch 2: 运行时自动补挂、消歧与防环加固

- **依赖**：Batch 1
- **涉及文件**：`server/bot-delegation.ts`、`server/bot-task-service.ts`、`index.server.ts`、`tests/bots-delegation.test.ts`、`tests/bot-tasks-service.test.ts`
- **叠加面**：**高** — 叠加在已合入 PR #52 / #56 / #60 / #62 的 `server/bot-delegation.ts`（`turnOwnerByAgentId`、实时 `bot_busy` 守卫、`sweepOrphanRunningDispatches` 调用）、`server/bot-task-service.ts`（按线程空闲对账）、`index.server.ts`（`paseo.parent-agent-id`、FIFO `send`）之上
- [ ] 2.1 扩展 `resolveManagedCallerContext`（`server/bot-delegation.ts:751`）返回 `callerThreadId` / `callerThread`，优先采用 PR #56 的 `turnOwnerByAgentId`（`:224,:2443-2466`）解析归属后再回退 `getOldestActiveDelegationByBotAgentId`；当活跃委派为空且 `thread.kind === "delegation"` 时，回查该线程最新 `bot_delegations` 行继承 `depth` 与 `delegationChain`（`:778`、`:2502` 同，覆盖已结案追问窗口）
- [ ] 2.2 在 `BotDelegationService` 维护回合级变更任务映射 `activeTurnMutatedTaskIdsByAgent: Map<string, { taskIds: Set<string>; turnStartedAt: number }>`（在 `bot_task_create`/`bot_task_update`/补建时登记；覆盖 4 条清理路径：正常 `agent.turn.before`/`after`（`index.server.ts:3446`/`3568`）、回合异常/中止、`agent.close.after`/`agent.archive.after`（`index.server.ts:4026`/`4044`）以及 30 分钟 TTL 过期惰性清理）
- [ ] 2.3 实现 4 步确定性消歧与 `delegation_caller_backfill` 自动补建（显式 `parentTaskId`/跨 Bot `taskId` > `C_turn` 唯一 > `C` 唯一 > 自动补建并返回最多 5 个 `ambiguousCandidateTaskIds` 与重挂提示）；候选查询强制限定 `owner_bot_id = callerBot.id` 且 `callerThreadId`（不变量：`ambiguousCandidateTaskIds` ⊆ 调用方 Bot 自有任务，严禁仅按 `source_thread_id` 查询而泄露他 Bot 任务 ID）；同步在 `callerTask` 写 `origin` 线程 link 与 `delegates` 委派 link
- [ ] 2.4 实现去重与重开逻辑（严格放在 PR #56 实时 `bot_busy` 守卫 `server/bot-delegation.ts:1495-1548`、`:1514/:1528-1544` 放行之后，严禁绕过运行中拒绝）：同回合扇出复用同一个补建 `P`；目标侧传既有 `taskId` 复用任务行（终态则重开为 `in_progress`、写 `bot_task_events` `{ reopen: true, delegationId }` 并触发 `reopenTasksCompletedThreadsForTaskTree`）；未传 `taskId` 且 `threadMode !== "new_thread"` 时 60 秒内相同 `(effectiveParentTaskId, targetBot.id, normalizedTaskSummary, intent)` 去重
- [ ] 2.5 补齐 `validateDelegationTaskRefs`（`server/bot-task-service.ts:728-796`）沿 `parentTaskId` 的跨 Bot 祖先链深度（`MAX_BOT_DELEGATION_DEPTH = 2`）与防环校验，并与 `callerCtx.currentDepth` / `currentChain` 合并检查；确认补建任务不自动改写 `done`，正常完成后走 `pending_confirm` + 10m 空闲对账
- **验收标准**：无孤儿委派产生；多活跃候选不挂错且 `ambiguousCandidateTaskIds` 不含其他 Bot 任务 ID；Map 过期 TTL（超过 30 分钟自动忽略并清理）与回合异常/中止后清理有单测覆盖；同回合扇出只建 1 个 `P`；追问终态任务不产生重复 `bot_tasks` 行并能恢复 `"tasks_completed"` 祖先线程；已结案深度 2 线程与 `parentTaskId` 3 跳/环路被硬拦截
- **验证命令**：`npm run test:agent -- tests/bots-delegation.test.ts tests/bots-phase2-primary-and-delegation.test.ts tests/bot-tasks-service.test.ts`

## Batch 3: 统一查询、聚合 API 与图 Payload 演进

- **依赖**：Batch 1、Batch 2
- **涉及文件**：`shared/bot-contracts.ts`、`shared/bot-graph-model.ts`、`shared/settings.ts`、`server/bot-task-service.ts`、`server/bot-graph-service.ts`、`index.server.ts`、`client/web.ts`、`client/host-registry.ts`、`tests/bot-graph-service.test.ts`、`tests/bot-graph-model.test.ts`、`tests/server-entry.test.ts`、`tests/settings-schema.test.ts`、`tests/host-registry.test.ts`
- **叠加面**：**低-中** — `index.server.ts` 叠加在已合入 PR #52 / #56 / #60 / #62 之上
- [ ] 3.1 扩展 `teamCollabBotsTasksListRpc` 支持 `direction: "received" | "outbound" | "all"`（默认 `"received"`）、`legacyUnlinkedDelegations`、`receivedActive`/`outboundActive` 计数；「派出的」统一聚合 `bot_tasks` + `bot_task_links`（Bot 委派 / Agent 派发 / `handoff` 交还）并保证单任务不重复
- [ ] 3.2 扩展 `teamCollabBotsTaskGetRpc` 返回经 `canMemberViewBot` fail-closed 过滤的 `delegations` 与 `outboundDelegations`（含派生 `attemptIndex`、`durationMs`），`events` 上限扩至 `50`
- [ ] 3.3 扩展 `shared/bot-graph-model.ts` 与 `server/bot-graph-service.ts` 的 `BotGraphTopologyPayload`：新增一等 `threads`、`tasks`、`handoffTargets` 节点，拆分为 9 种语义边 + `layer: "active" | "history_30d"`，严禁读 `allowedDelegateBotIds`；支持多根 `focusRootTaskIds` 与折叠规模阈值（3 线程/Bot、24 线程、3 任务/线程、40 任务、120 边）
- [ ] 3.4 扩展 `teamCollabBotsTaskFlowRpc` 与 `BotGraphTaskFlowPayload` 支持 `rootTaskIds: string[]`（1..6，兼容单值 `rootTaskId`）、`rootGroups`、`crossRootEdges` 与 `truncatedTaskCount`（上限 6 根 / 180 节点），并实现按根分块堆叠布局
- [ ] 3.5 在 `shared/settings.ts`（保持 `version: 1`）将 `botGraphShowHistory30d` 默认改为 `false` 并新增 `botGraphLastRootTaskIdsByHost`（`.catch().default({})`），同步更新 `client/web.ts` 全部 6 处字段映射与 `client/host-registry.ts` 参数透传
- **验收标准**：`tasks_list`/`task_get` 按方向与可见性正确过滤；9 种语义边不再合并计数；多根 flow payload 截断与跨根依赖准确；私有 Bot 线程/任务/委派明细完全脱敏
- **验证命令**：`npm run test:agent -- tests/bot-graph-service.test.ts tests/bot-graph-model.test.ts tests/server-entry.test.ts tests/settings-schema.test.ts tests/host-registry.test.ts`

## Batch 3b: 三段式任务进展模型（纯函数、Hydrate/API 与口径统一）

- **依赖**：Batch 1、Batch 2、Batch 3（本批为 Batch 4、Batch 5、Batch 6 的前置依赖）
- **涉及文件**：`shared/bot-tasks.ts`、`shared/bot-contracts.ts`、`shared/bot-graph-model.ts`、`server/bot-memory.ts`、`server/bot-task-service.ts`、`server/bot-task-tools.ts`、`server/bot-graph-service.ts`、`tests/bot-task-progress.test.ts`、`tests/bot-tasks-service.test.ts`、`tests/bot-graph-service.test.ts`
- **叠加面**：**低-中** — `server/bot-task-service.ts`、`server/bot-memory.ts` 叠加在已合入 PR #52 / #56 / #60 / #62 之上
- [ ] 3b.1 在 `shared/bot-tasks.ts` 新增 `BotTaskAcceptanceCriterionSchema`（Zod union 兼容旧 `string[]`，上限 20）、`BotTaskProgressSchema`、`BotTaskCompletedItemSchema`、纯函数 `formatAcceptanceCriteriaForPrompt()`（输出 `- [x] <text>` / `- [ ] <text>`，兼容对象与旧字符串）；同步更新 `shared/bot-contracts.ts:991/:1018` 与 `server/bot-task-tools.ts:138/153/185/205` 输入契约为 `string | { id?, text, done? }`（旧字符串等价 `{ text, done: false }`，服务端统一归一为 `{ id, text, done, doneAt, doneBy }`）；扩展 `BotTaskEventKindSchema` 与 `BotTaskTimelineCardActionSchema` 新增 `"progress_note"`；扩展 `BotTaskDriftReasonSchema` 新增 `"subtree_finished_unconfirmed"`；新增零 IO 纯函数 `computeTaskProgress()`（仅沿 `parent_task_id`、`visited` + 深度 `<= 6`、双泳道不重复计数、`cancelled` 排除出分母）；为 `validateTaskParentReparenting` 的子树高度 BFS（`shared/bot-tasks.ts:500-515`）补充 `maxVisited` 上限
- [ ] 3b.2 编写单测 `tests/bot-task-progress.test.ts`，覆盖父任务仅有 3 个 `done` 子任务、零 exec link → `pending_confirm` + `subtree_finished_unconfirmed`（不自动 `done`）、`cancelled` 分母排除与全取消不触发 `subtree_finished_unconfirmed`、混合下级双泳道不重复计数、`reopen` 保留完成项并标「上次交付」、`formatAcceptanceCriteriaForPrompt()` 渲染对象项无 `[object Object]`、`progress.subtree.blockedReasons` 私有子任务 fail-closed 脱敏、环与深度 `> 6` 守卫、500 节点上限 `truncated: true` 降级
- [ ] 3b.3 在 `server/bot-memory.ts`、`server/bot-task-service.ts`、`server/bot-task-tools.ts` 实现 `acceptance_criteria_json` union 读取与对象数组落盘（勾选写 `updated` + `{ kind: "acceptance", id, done }`）；修复 `server/bot-task-service.ts:3022` 等提示词/摘要渲染点改调 `formatAcceptanceCriteriaForPrompt()`（`c.text` + `[x]/[ ]`），实施前 grep 全仓 `acceptanceCriteria` 的 `${c}` / `.join` / `.map` 渲染点；为 `updateTaskForMember` / `updateTaskForBotTool` 接入可选 `progressNote`（写 `progress_note` 事件与 timeline card）；补齐 `parentTaskId.trim()` 归一化与前置 `validateTaskParentReparenting` 校验，阻断把父任务设为自身或自身后代
- [ ] 3b.4 实现 `hydrateProgressForTree(rootIds)`（每根 1 次树查询 + 1 次 links/delegations 批量 + 请求级 Map 记忆化）与列表 `progress_note` 单 SQL 窗口批量查询；实现三源并集 `completedItems`（`bot_task_deliverables` + completed `bot_delegations` + 去重 `openspec_ref`，fail-closed 脱敏 + `isPriorAttempt` 派生）；在 `hydrateTaskRecords` 漂移推导中将 `subtree_finished_unconfirmed` 作为独立于 `execLinkSummaries.length > 0 && terminalCount > 0`（`server/bot-task-service.ts:1594`）的并列条件实现并复用 PR #62 按线程空闲对账提醒（遵守 PR #65 无 `primaryThread` 回退规则，仅查 `sourceThreadId` 或活跃 `origin` 线程链接，否则跳过）
- [ ] 3b.5 在 `shared/bot-contracts.ts`、`shared/bot-graph-model.ts`、`listTasksForMember` / `listTasksForBotTool`（`limit <= 200`；全量 `self`/`execution` + 根/父节点 `subtree`）、`getTaskForMember`（`completedItems`）与 `BotGraphService`（`BotGraphTaskFlowNode.progress` 与 `BotGraphRootTaskChoice.progress` 替换原手写计数循环）接入统一进展口径
- **验收标准**：`computeTaskProgress` 全边界单测通过；`BotGraphRootTaskChoice` 与 `tasks_list` 计数完全一致；私密 Bot 阻塞原因与完成项严格脱敏；零新增 SQLite 表与物化计数列
- **验证命令**：`npm run test:agent -- tests/bot-task-progress.test.ts tests/bot-tasks-service.test.ts tests/bot-graph-service.test.ts tests/bots-store-memory.test.ts`

## Batch 3c (Step 4a.1): bot_task_list 线程级任务收口

- **依赖**：Batch 3b（基于 `origin/main @ d3a5ad1` 在独立分支 `feat/bot-task-list-thread-scope` 交付；零 SQLite schema 变更，保持 `BOT_MEMORY_SCHEMA_VERSION = 13`；不执行 `openspec archive`，保留变更目录供 Step 4b 续接）
- **涉及文件**：`server/bot-memory.ts`、`server/bot-task-service.ts`、`server/bot-task-tools.ts`、`shared/bot-tasks.ts`、`tests/bot-tasks-service.test.ts`、`tests/bots-phase2-tools-skills.test.ts`
- **叠加面**：**低** — 仅增量修改任务查询、Bot 工具与 Prompt 提示文本，不触碰 PR #68 Hub UI 文件与 SQLite DDL
- [ ] 3c.1 在 `server/bot-memory.ts` 新增 `listThreadScopedTasks(threadId, maxDepth = BOT_TASK_MAX_TREE_DEPTH)`（种子 UNION + Pass 1 从存在的 `root_task_id` 展开 + Pass 2 兜底未命中种子，带 `UNION` 去重、深度 6 与 `MAX_VISITED = 2000` 保护），并更新 `[Bot Tooling Conventions]` 说明 `scope="thread"` 默认与 `"mine"` / `"related"`
- [ ] 3c.2 在 `server/bot-task-service.ts` 抽取共享 `compareBotTaskDbRows` 比较器，新增 `listTasksForBotToolWithMeta`（保留 `listTasksForBotTool` 委托兼容），实现 `scope` / `threadId` / `callerThreadId` / `callerAgentId` 解析、fail-fast 校验、跨 Bot 私有线程 fail-closed `[]` 及 `team` Bot 人类 actor 交集过滤（`canBotViewTask ∩ isTaskVisibleToMember`、`baseBotThreadViewer ∩ memberThreadViewer`）
- [ ] 3c.3 在 `server/bot-task-tools.ts` 移除 `scope` `.default("mine")` 并扩展为 `"thread" | "mine" | "related"` + 可选 `threadId`，透传 `callerThreadId` / `callerAgentId`，更新工具描述并在空/非空 `structuredContent` 返回 `{ tasks, scope, threadId }`
- [ ] 3c.4 在 `shared/bot-tasks.ts` 的 `formatActiveBotTasksPromptBlock` 将 3 处截断提示改为 `call bot_task_list(scope="mine") for full list`
- [ ] 3c.5 在 `tests/bot-tasks-service.test.ts` 与 `tests/bots-phase2-tools-skills.test.ts` 补齐 6 类回归单测（默认 scope 与校验、多人类线程隔离、树展开/深度 6-7/环保护、跨 Bot 私有 `threadId` fail-closed、同树私有子任务与线程元数据脱敏、Prompt 与工具说明对齐）
- **验收标准**：`npm run check:agent` 与 `openspec validate 2026-12-21-thread-first-ontology-unified-outbound-ledger --strict` 全部通过；零 schema 变更；未改动 PR #68 Hub UI 文件
- **验证命令**：`npm run test:agent -- tests/bot-tasks-service.test.ts tests/bots-phase2-tools-skills.test.ts`

## Batch 4: 三层 Task List UI 与双语文案

- **依赖**：Batch 3、Batch 3b
- **涉及文件**：`client/bot-tasks-panel.tsx`、`client/bot-task-timeline-card.tsx`、`client/bot-task-editor-modal.tsx`、`client/bot-inspector-panels.tsx`、`client/bot-workbench-screen.tsx`、`client/host-registry.ts`、`client/locales/zh-CN.json`、`client/locales/en.json`、`tests/bot-tasks-ui.test.tsx`、`tests/bots-workbench-ui.test.tsx`（`:2899/:3787`）、`tests/sidebar-ui-i18n.test.ts`、`tests/native-styles.test.tsx`
- **叠加面**：**中** — 叠加在已合入 PR #49 / #51 的 `client/bot-inspector-panels.tsx`、`client/bot-workbench-screen.tsx`、`client/locales/{zh-CN,en}.json` 之上
- [ ] 4.1 实现第 1 层「我收到的 / 我派出的」主轴切换与跨 Bot 双向跳转（`openHostBotWorkbench({ tasksDirection, focusTaskId })`）
- [ ] 4.2 实现第 2 层分组：「收到的」按所属线程分组（组头标触发源：用户 / 委派 / 定时自动 + 线程运行态，点击进线程）；「派出的」按根任务分组，并挂载可折叠的「未挂载的历史委派」分组（Class O2 提供「挂载到根任务」操作）
- [ ] 4.3 实现第 3 层卡片：`executorKind` 主徽标与混合执行次级 chip、业务状态/运行态双色、深度上限 `2/2` 标注、跨线程续跑 `linkedThreads` chips；根行接入双段进度条（`任务 x/y · 执行 a/b`）+ `待汇总` 徽标 + 首条 `blockedReasons` 卡点 chip + `已取消 n` chip + 展开三源完成项（旧项标「上次交付」）；子任务行接入「自己」（checklist `x/y` + 双色）与「下级」（`n 任务 · m 执行`）chips；详情区固定三段分区（自身 checklist + `progress_note` 输入与时间线 / 下级子任务与卡点 / 完成项），并渲染 `bot_delegations` 明细与 `bot_task_events` 重开历史；`bot-task-timeline-card.tsx` 支持 `progress_note`
- [ ] 4.4 迁移 `client/bot-task-editor-modal.tsx` 全部 8 处 `acceptanceCriteria` 逻辑（`:53` 类型、`normalizeLineList` `:181`、`:192`、`:204 .join("\n")`、`:217`、`:433-434 stringArraysEqual`、`:475`）：union→文本行读取（取 `.text`）、写回保留既有 `id`/`done`/`doneAt`/`doneBy`、更新脏比较避免无变更误提交或丢失勾选状态
- [ ] 4.5 补齐 `design.md` Decision 11/12 中 `bots.*` 全部双语文案键，保持无嵌套 `<Pressable>`、`fontSize >= 10` 与移动端样式安全
- **验收标准**：三层结构、触发源、执行体、双色状态、三段式进展、未挂载分组与委派明细在桌面/窄屏均可交互，编辑器保留 checklist 勾选态不出现 `[object Object]`，只读视角无写按钮，双语 key 完整覆盖
- **验证命令**：`npm run test:agent -- tests/bot-tasks-ui.test.tsx tests/bots-workbench-ui.test.tsx tests/sidebar-ui-i18n.test.ts tests/native-styles.test.tsx`

## Batch 5: 多根任务推进图与默认视图/双向联动

- **依赖**：Batch 3、Batch 3b
- **涉及文件**：`client/bot-graph-screen.tsx`、`client/bot-task-flow-view.tsx`、`client/bot-graph-detail-drawer.tsx`、`client/tasks-header-popover.tsx`、`client/locales/zh-CN.json`、`client/locales/en.json`、`tests/bot-graph-ui.test.tsx`、`tests/tasks-header-popover.test.tsx`
- **叠加面**：**低** — 仅 `client/locales/*.json` 叠加在已合入 PR #49 / #51 之上
- [ ] 5.1 将 `BotGraphScreen` 默认 Tab 改为 `task_flow`（保留 `params.tab === "topology"` 覆写），读取与写回 `botGraphLastRootTaskIdsByHost`，缺省自动选中前 `<= 3` 个活跃根
- [ ] 5.2 重构 `BotTaskFlowView` 支持多根选择器（上限 6 根提示）、按根分块垂直堆叠（单根自动退化无多余块头）、跨根 `depends_on` 连线与超 180 节点截断提示；卡片标题下加紧凑进度条，根节点卡展示整体双段比例（多根独立进度），并补齐 `executorKind`、`delegationRunCount`、`reopenCount`、`待汇总` 与深度上限 `2/2` 徽标
- [ ] 5.3 将 `handleOpenTaskFlow` / `handleLocateInTopology` 扩展至多根聚焦集合 `focusRootTaskIds`（跳入不在列表的根时自动加入，满 6 根替换最久未聚焦项）；`BotGraphDetailDrawer` 任务详情采用固定三段分区（自身进展 / 下级进展 / 完成项）；保持 `BotTaskFlowView` 内不添加独立 Thread 节点（保留紧凑线程 pill）
- [ ] 5.4 回归核验 `TasksHeaderPopover` 仍仅聚合「需人工介入 / 漂移告警」，不展示普通活跃任务清单
- **验收标准**：默认进推进图并同屏渲染 3 个根需求及各自独立进度；刷新保留根选择；双向联动高亮与三段抽屉正确；顶栏弹窗保持轻量告警定位
- **验证命令**：`npm run test:agent -- tests/bot-graph-ui.test.tsx tests/tasks-header-popover.test.tsx tests/native-styles.test.tsx`

## Batch 6: 全局协同拓扑线程一等节点、拆边过滤与折叠降噪

- **依赖**：Batch 3、Batch 3b、Batch 5
- **涉及文件**：`client/bot-topology-view.tsx`、`client/bot-graph-detail-drawer.tsx`、`client/web.ts`、`preview/lucide-icons.ts`、`client/locales/zh-CN.json`、`client/locales/en.json`、`tests/bot-graph-ui.test.tsx`、`tests/paseo-runtime-invariants.test.ts`、`tests/host-modules.test.ts`
- **叠加面**：**低** — 仅 `client/locales/*.json` 叠加在已合入 PR #49 / #51 之上
- [ ] 6.1 在 `BotTopologyView` 宽屏与窄屏视图接入 4 段因果布局，渲染 Bot 容器内一等 Thread 节点、对齐的紧凑 Task 节点与 Handoff 目标卡片，连线锚点精确绑定到 Thread/Task/Target 矩形
- [ ] 6.2 渲染 9 种语义边与工具栏过滤 chips（`all`、`delegation`、`cross_bot_task`、`agent_dispatch`、`handoff`、`trigger`、`task_event`），当 30 天历史默认隐藏且无活跃边时显示可点击提示 chip `已隐藏 N 条 30 天历史连线`
- [ ] 6.3 接入聚焦优先展开（`focusRootTaskIds` 自动展开命中线程/任务并置灰无关节点）、聚焦根 chip 复用 `BotGraphRootTaskChoice.progress` 统一口径展示整体比例与 `待汇总` 徽标、规模上限自动降级（Bot 聚合模式 + 非阻断提示条），并补充 Thread / Task / Handoff 节点的详情抽屉与一键跳转
- [ ] 6.4 核验所有 `<Icon>` 名称存在于 `preview/lucide-icons.ts`，SVG 叠加层严格留在 `client/web.ts` `Platform.OS === "web"` 保护内
- **验收标准**：`触发源 → Thread → Task → 目标 Bot / Agent / 已交还` 因果链完整清晰；拆边过滤与默认折叠生效；拓扑根 chip 与推进图进度口径一致；双端样式与运行时不变量检查零违规
- **验证命令**：`npm run test:agent -- tests/bot-graph-ui.test.tsx tests/native-styles.test.tsx tests/paseo-runtime-invariants.test.ts tests/host-modules.test.ts`

## Batch 7: 全量回归、脱敏截图、文档同步与 PR 门禁

- **依赖**：Batch 1–3、Batch 3b、Batch 4–6 全部完成
- **涉及文件**：`preview/showcase.ts`、`scripts/capture-screenshots.mjs`、`assets/screenshots/bots-workbench.png`、`assets/screenshots/bot-graph-topology.png`、`assets/screenshots/bot-graph-flow.png`、`docs/guide.md`、`docs/guide.zh-CN.md`、`docs/team-bots-2026-architecture.md`、`README.md`、`README.zh-CN.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`
- **叠加面**：**中** — 叠加在已合入 PR #49 / #51 的 `preview/showcase.ts`、`scripts/capture-screenshots.mjs`、`docs/*`、`OVERVIEW*.md` 之上（注意保留既有 `bot-create-one-line.png` 与 `bot-learning-tab.png`）
- [ ] 7.1 在 `preview/showcase.ts`（仅虚构 Acme Corp 脱敏数据）补充 3 个并发根需求、深度 2 委派重试明细、`schedule` 触发任务、`handoff` 交还目标、未挂载历史记录以及三段式进展样本（checklist、`progress_note`、3/3 `待汇总`、`cancelled` chip、三源完成项与「上次交付」标签），确保与最新 Zod RPC 契约一致
- [ ] 7.2 执行 `npm run preview:verify`（确保 280px 暗/亮侧栏与 Workbench/Graph 0 控制台报错），并用 `scripts/capture-screenshots.mjs` 更新 `bots-workbench.png`、`bot-graph-topology.png`、`bot-graph-flow.png`
- [ ] 7.3 更新 `docs/guide.md`、`docs/guide.zh-CN.md`、`docs/team-bots-2026-architecture.md`、`README*.md`、`OVERVIEW*.md`（遵守 `RELEASING.md` §3，`OVERVIEW*.md` 不含安装命令与徽章）
- [ ] 7.4 运行完整 CI 等价门禁：`npm run check:agent`、`npm run preview:verify` 与 `npm run test:agent -- tests/manifest-assets.test.ts`
- [ ] 7.5 发起 PR 并完成 Tier 2 双轴审查后，**仅在合入 `main` 前**执行 `openspec archive 2026-12-21-thread-first-ontology-unified-outbound-ledger -y --skip-specs`（或常规 archive 同步 `openspec/specs/*`）；本设计稿分支不归档
- **验收标准**：`npm run check:agent`、`npm run preview:verify`、`tests/manifest-assets.test.ts` 全部通过；截图脱敏且无真实工作区/成员信息
- **验证命令**：`npm run check:agent && npm run preview:verify && npm run test:agent -- tests/manifest-assets.test.ts`
