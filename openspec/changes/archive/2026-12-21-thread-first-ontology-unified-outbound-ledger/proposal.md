# 提案：线程一等语义全局拓扑、统一派出主账本与多根任务推进图

> 本变更围绕 `bot_tasks`、`bot_delegations`、全局协同拓扑与任务推进图做一次完整产品标准设计：以线程作为因果起点统一收/发账本，消除孤儿委派，将全局拓扑升级为线程一等节点与拆边过滤视图，将 Task List 重构为三层收/发结构，并支持多根需求同屏推进。

## Why

1. **孤儿委派与派出账本割裂**：当前 `server/bot-task-service.ts:3859`（`ensureTaskForDelegation`）仅在显式传入 `taskId` 或 `parentTaskId` 时建立父子关系，未传时目标 Bot 任务沦为孤儿根任务；`bot_delegations`、`bot_dispatches` 与工作区 `handoff` 分散在不同记录与视图中，缺少统一的「我派出的」主账本；同一派出任务被追问或重试时，执行明细与任务列表缺少分层。
2. **全局拓扑缺少线程一等节点与语义边混叠**：`shared/bot-graph-model.ts:514`（`mergeDynamicBotToBotEdges`）将 `delegation`、跨 Bot `task`、`event`、`handoff` 四类协作混成单一 `bot_bot_active` / `bot_bot_history_30d` 计数边；线程仅以最多 5 行文字折叠在 Bot 卡片内（`client/bot-topology-view.tsx`），无法表达 `触发源 → 线程 → 本 Bot 任务 → 派出对象` 的完整因果链；默认开启 30 天历史边加剧画布噪音。
3. **Task List 缺少收/发主轴与执行体字段**：`client/bot-tasks-panel.tsx` 当前按状态筛选，线程仅作为行内属性展示，未提供「我收到的（按线程分组 + 触发源）/ 我派出的（按根任务分组）」双向视图，也没有显式 `executorKind` 一等字段与点开展开的 `bot_delegations` 执行明细。
4. **任务推进图仅支持单根需求**：`BotGraphTaskFlowPayload.rootTaskId` 为单值（`shared/bot-graph-model.ts:372`），无法支撑“用户一次给 3 个需求”同屏查看与跨根依赖追踪；图界面默认停留在 `topology` 而非高频使用的 `task_flow`。
5. **任务缺少三段式整体进展与完成项视图**：首发/父任务看不到整体完成比例、卡点原因与三源完成项，子任务缺少可勾选验收清单与阶段备注时间线；`BotGraphRootTaskChoice` 与任务列表各自计数易产生口径分裂。

## What Changes

- **A · 统一派出主账本与运行时自动补挂**：
  - 「我派出的」唯一主账本收口为 `bot_tasks` + `bot_task_links`，统一覆盖派给其他 Bot、派给 Agent 与 `handoff` 交还给人/团队。
  - `team_bot_delegate` 服务端补齐 4 步确定性消歧与调用方自动补建（`auto_create_source = "delegation_caller_backfill"`），杜绝孤儿委派，且多活跃候选时禁止静默挂错。
  - `bot_delegations` 退居执行明细账本，挂在任务关系下记录每次调用、追问、重试、裁决（`approve`/`reject` 等）、回调投递与耗时；同一派出任务不因追问/重试重复出现在任务列表。
  - 最小 SQLite schema 演进（`bot_delegations` 新增 `caller_thread_id` 与 `caller_task_id` 及 5 个查询索引），提供存量孤儿委派幂等回填与「未挂载的历史委派」兜底分组。
- **B · Ontology（全局协同拓扑）线程一等节点与边拆分**：
  - 线程在全局拓扑正式升为一等节点，采用 4 段因果布局表达 `触发源（用户 / 其他 Bot / 定时事件）→ Bot 容器与线程节点 → 本 Bot 任务 → 派出对象（目标 Bot / 工作区与 Agent / 已交还对象）`。
  - 拆分混合边为 9 种语义边并保留正交 `layer: "active" | "history_30d"`，提供链路类型过滤 chips、单/多根聚焦、聚焦优先折叠以及规模上限自动降级策略；`botGraphShowHistory30d` 默认改为 `false`（保留用户显式保存的 `true`）。
  - 显式推翻旧规范 `Task Flow Node Linked Thread Context Without Standalone Thread Nodes` 对全局拓扑的限制（仅保留 Task Flow 视图内不画独立 Thread 节点的约束）。
- **C · Task List 三层结构**：
  - 第 1 层：Bot 完整清单，主轴「我收到的 / 我派出的」并支持跨 Bot 双向跳转。
  - 第 2 层：「收到的」按所属线程分组（组头显示触发源：用户 / 委派 / 定时自动 + 线程运行态，点击进线程）；「派出的」按根任务分组（外加可折叠「未挂载的历史委派」组）。
  - 第 3 层：显式一等字段 `executorKind: "self" | "bot" | "agent" | "member"` + 业务状态/运行态双色 + 委派深度上限标注；点开展开关联 `bot_delegations` 执行明细与 `bot_task_events` 重做历史。
- **D · 多根任务推进图与默认视图**：
  - `team_collab.bots.task_flow.request` 支持 `rootTaskIds: string[]`（默认前 `<= 3` 活跃根，上限 6 根 / 180 节点，按根分块堆叠并保留单根退化与跨根 `depends_on` 边）。
  - 图界面默认 Tab 切换为 `task_flow` 并记住各宿主机上次选中的根任务集合；`TasksHeaderPopover` 维持异常与待验收聚合定位；双向聚焦联动扩展到多根集合 `focusRootTaskIds`。
- **E · 既有边界固化**：
  - 完整纳入第 3 类触发源 `schedule` / `event`（「定时/自动」）、第 4 类流向 `handoff`（「已交还」）、委派深度上限 2 级展示与防环补齐（含已结案委派线程与 `parentTaskId` 跨 Bot 祖先链）、1 线程 N 任务、跨线程续跑（`linkedThreads`）以及复用 `bot_task_events` 的重做历史（不建 attempt 表）。
- **F · 三段式任务进展模型（自身进展 / 下级汇总 / 完成项，与 A–E 同级）**：
  - **F1 自身进展（零新表）**：`acceptance_criteria_json` 同列演进为可勾选 checklist（Zod union 兼容旧 `string[]`，上限 20）；`bot_task_events` 新增 `progress_note` 事件并复用 timeline card；hydrate 附 `progress.self`。
  - **F2 下级进展（实时派生、不物化）**：纯函数 `computeTaskProgress()` + 请求级 `hydrateProgressForTree(rootIds)`，仅沿 `parent_task_id` 遍历（`visited` + 深度 `<= 6` + 500 行上限降级），补齐 `updateTask` 防设为自身后代校验规范。
  - **F3 混合下级双泳道**：分母单位 = Task 节点，执行项（agent / dispatch / delegation / handoff link）独立第二泳道，恒为双段展示 `"任务 x/y · 执行 a/b"`，不合成单一百分比、不重复计数。
  - **F4 完成项（零新表）**：读取期并集 `bot_task_deliverables` + 已结算 `bot_delegations` + `openspec_ref`，不可变、不因 reopen 删除，重开后旧项标「上次交付」。
  - **F5 状态语义**：子项全部终结时父任务不自动置 `done`，改为 `driftState = "pending_confirm"` + `driftReason = "subtree_finished_unconfirmed"`（「待汇总/待验收」+ 既有空闲对账提醒）；`cancelled` 不计入分子与分母、独立显示「已取消 n」chip；`reopen` 实时派生无需修计数。
  - **F6/F7 视图与契约**：`BotTaskRecord.progress`、`BotTaskDetail.completedItems`、`BotGraphTaskFlowNode.progress`、`BotGraphRootTaskChoice.progress` 统一口径；接入 Task List 根/子行、三段详情抽屉、推进图节点卡进度条与拓扑聚焦根 chip；顶栏 popover 不变。

## Capabilities

### New Capabilities

无。所有能力演进均落在既有 3 份核心规格内。

### Modified Capabilities

- `bot-task-management`: 统一派出主账本、`team_bot_delegate` 多活跃任务消歧与调用方自动补建、`bot_delegations` 执行明细聚合、一等 `executorKind` 与委派深度上限 2 级展示/防环、存量孤儿委派回填与兜底分组、三层 Task List 与双向跳转、三段式进展模型（checklist、`progress_note`、实时子树汇总、双泳道折算、三源完成项与 `subtree_finished_unconfirmed` 漂移提示）。
- `bot-collaboration-graph`: 全局拓扑线程一等节点与 4 段因果布局、9 种语义边拆分与过滤、聚焦优先折叠与规模上限降级、30 天历史边默认关闭、多根需求推进图、默认 Tab 切换为推进图并持久化根任务集合、显式收敛旧规范中“无独立线程节点”的作用范围至 Task Flow 视图、任务推进图节点进度条与多根独立整体进度，以及 `BotGraphRootTaskChoice` 统一由 `progress.subtree` 供给。
- `bot-task-thread-lifecycle`: 明确 `delegation_caller_backfill` 调用方补建任务参与线程任务闭包计算，以及追问重开终态子任务时触发 `"tasks_completed"` 祖先/调用方线程自动恢复。

## Impact

- **受影响模块**：`shared/bot-tasks.ts`、`shared/bots.ts`、`shared/bot-contracts.ts`、`shared/bot-graph-model.ts`、`shared/settings.ts`、`server/bot-memory.ts`、`server/bot-delegation.ts`、`server/bot-task-service.ts`、`server/bot-task-tools.ts`、`server/bot-graph-service.ts`、`index.server.ts`、`client/bot-tasks-panel.tsx`、`client/bot-task-timeline-card.tsx`、`client/bot-task-editor-modal.tsx`、`client/bot-graph-screen.tsx`、`client/bot-topology-view.tsx`、`client/bot-task-flow-view.tsx`、`client/bot-graph-detail-drawer.tsx`、`client/bot-inspector-panels.tsx`、`client/host-registry.ts`、`client/web.ts`、`client/locales/{zh-CN,en}.json`、`preview/showcase.ts`、`scripts/capture-screenshots.mjs`、`docs/*`、`README*.md`、`OVERVIEW*.md`。
- **兼容性**：`teamCollabSettings` 与 `sidebarDevicePreferencesSettings` 保持 `version: 1`；`package.json` 不改版本号；SQLite 沿用 `PRAGMA table_info` + `CREATE INDEX IF NOT EXISTS` 幂等迁移（基线 `main@467f584` 已合入 PR #49/#51/#52/#56/#57/#58/#59/#60/#62/#63/#64/#65/#66，`server/bot-memory.ts` `BOT_MEMORY_SCHEMA_VERSION = 12`（PR #64）→ 目标 `v13`，无损兼容存量 `v4`/`v5`/`v10`/`v11`/`v12`）；无新增第三方运行时依赖。
- **前置基线保留（`main@467f584`）**：
  - **PR #60（`660c960`）**：`bot_dispatches.turn_id` / `queued_behind_turn_id`、统一 `bot_dispatch_agent(create)` 前台化与原生子 Agent 感知（`paseo.parent-agent-id`）、FIFO `send` 回合结算。
  - **PR #62**：`bot_trigger_runs.cooldown_key` + `idx_bot_trigger_runs_cooldown`（schema `v11`）、`idx_bot_dispatches_running`、全表孤儿 running `bot_dispatches` 扫尾（`sweepOrphanRunningDispatches`）、按线程空闲对账（含 `needs_review`、`maxThreadsPerBot`、`skipThreadIds`）、派发回调与每小时自动运行熔断解耦。
  - **PR #63（`219f311`）**：Paseo PR 模板与标题校验工作流。
  - **PR #64（`63dfa99`）**：`turn.pr_created` 真实创建判定、canonical Forge URLs 与 `bot_emitted_pr_events` + `idx_bot_emitted_pr_events_created_at`（schema `v12`）。
  - **PR #65（`1a75efc`）**：`eventSubscriptions.threadMode` 专属 `thr_evt_` 线程隔离与封堵静默 `primary` 回退（`ensureDelegationThread` 显式必传 `threadMode`、`dispatchTaskToBot` 归档回退新建非主替代线程、`collectIdleReconcileCandidates` 改查活跃 `origin` 链接否则跳过）。
  - **PR #66（`467f584`）**：Phase 1.5 Hub blueprint 三路合并预览/应用与 Skill PR-only promote。
  - PR #57（`e1338c4`）/#58（`9096670`）/#59（`c0ff353`）已在 `main@467f584` 基线内，无需重复实现。
- **不做清单**：
  - 不新建独立 attempt 表、进展表或完成项表（追问/重试进 `bot_delegations`，任务重开与 `progress_note` 进 `bot_task_events`，完成项读取期并集三源）。
  - 不物化子树进展计数列（全量请求期实时派生）。
  - 不自动把 `delegation_caller_backfill` 或子项全部完成的父/首发任务业务状态改写为 `done`。
  - 不在 Task Flow 推进图 DAG 中插入独立 Thread 节点（仅在全局拓扑中升为一等节点）。
  - 不把 `TasksHeaderPopover` 改造成全量任务清单。
  - 不涉及跨宿主机 `paseo.agents.ref()` 直接调用。
