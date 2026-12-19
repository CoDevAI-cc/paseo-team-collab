# 技术设计：Bot Task List（Phase 2）与全局协同拓扑图/任务推进图（Phase 3）

本文档定义 `paseo-team-collab` 插件在 Phase 2（统一任务台账、派发自动补建、事实态与业务态分离、聊天流卡片与 Workbench 任务面板）及 Phase 3（固定三层协同拓扑图、任务推进图与双向联动）的完整模块边界、SQLite 迁移、工具/Hook/RPC 契约与跨端渲染方案。

---

## 一、整体分层架构与模块清单

所有模块严格遵守 `tests/host-modules.test.ts` 与 `tests/sidebar-ui-i18n.test.ts` 边界：`client/` 与 `shared/` 仅导入 `react`、`react-native`、`zod`、`@tanstack/react-query`、`@getpaseo/plugin(/*)`，相对导入强制带 `.js`/`.json` 后缀，禁止跨包引入 `preview/`。

| 模块路径                                                                                                                                                         | 阶段    | 职责说明                                                                                                                                                                                                                                                                  |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shared/bot-tasks.ts`                                                                                                                                            | Phase 2 | Task / Dependency / Link / Deliverable / Event / DriftAlert / TimelineCard Zod Schema、状态转换表、DAG 环校验纯函数、上下文摘要排序与 `2048 bytes` 截断格式化                                                                                                             |
| `shared/bot-graph-model.ts`                                                                                                                                      | Phase 3 | 全局三层拓扑聚合模型、动态双层 `Bot ↔ Bot` 边合并、已归档 Agent 折叠算法、Kahn 拓扑分层 + Bot 泳道坐标布局纯函数                                                                                                                                                          |
| `shared/bot-contracts.ts` & `shared/contracts.ts`                                                                                                                | P2 + P3 | 导出 Phase 2 / Phase 3 RPC 契约、事件订阅契约与常量；全量由 `tests/server-entry.test.ts` 自动扫描注册校验                                                                                                                                                                 |
| `shared/bots.ts` & `shared/settings.ts`                                                                                                                          | P2 + P3 | `BOT_CANONICAL_INSPECTOR_TABS` 与 `BotWorkbenchUiInspectorTabSchema` 增补 `"tasks"`；`SidebarDevicePreferencesSchema` 新增 `botGraphShowHistory30d`（保持 `version: 1` + `.catch().default()`）；`BotRuntimeSummarySchema` 增补 `activeTaskCount` / `driftAlertTaskCount` |
| `server/bot-memory.ts`                                                                                                                                           | Phase 2 | `BOT_MEMORY_SCHEMA_VERSION` 在本分支先行升至 `5`（加注释说明合入 Phase 1 v5 后 rebase 升至 `6`），100% 幂等创建 5 张任务表与 3 张旧表增量 `task_id` 列及索引，提供单库事务读写方法                                                                                        |
| `server/bot-task-service.ts`                                                                                                                                     | Phase 2 | 核心任务域服务：权限校验、CRUD、DAG 环拦截、派发自动补建、Paseo 实时执行态批量拉取、防抖红灯漂移判定、时间线卡片安全写入、事件广播、`[Active Bot Tasks]` 上下文构建                                                                                                       |
| `server/bot-task-tools.ts`                                                                                                                                       | Phase 2 | 5 个内置 MCP 工具：`bot_task_list`、`bot_task_get`、`bot_task_create`、`bot_task_update`、`bot_task_link`                                                                                                                                                                 |
| `server/bot-graph-service.ts`                                                                                                                                    | Phase 3 | 跨 `bots.sqlite`（Tasks/Delegations/Dispatches/Threads）、`usage.sqlite`（Handoffs）与 Paseo 实时快照聚合拓扑图与单根任务推进图，按成员可见性裁剪                                                                                                                         |
| `server/bot-tools.ts`、`server/bot-delegation.ts`、`server/bot-runtime.ts`、`server/bot-scheduler.ts`、`index.server.ts`                                         | P2 + P3 | 接入派发/委派/交接/定时自动补建 `taskId`、原生 `create_agent` Hook 兜底（放行受管子 Agent 的 `background: true`）、上下文注入、RPC 与订阅注册                                                                                                                             |
| `client/bot-task-timeline-card.tsx`、`client/bot-tasks-panel.tsx`、`client/bot-task-editor-modal.tsx`                                                            | Phase 2 | 聊天流紧凑单行任务变更卡片、Workbench `"tasks"` 面板、新建/编辑/指派模态框、实时订阅同步与「立即派给 Bot 执行」                                                                                                                                                           |
| `client/bot-graph-screen.tsx`、`client/bot-topology-view.tsx`、`client/bot-task-flow-view.tsx`、`client/bot-graph-detail-drawer.tsx`、`client/web.ts`            | Phase 3 | 全局协同拓扑图 + 任务推进图双视图屏幕、右侧详情抽屉（含复用 `InPlacePermissionPanel` 原地审批）、Web 专属 `Platform.OS === "web"` SVG 连线覆盖层                                                                                                                          |
| `client/bot-workbench-screen.tsx`、`client/bot-inbox-sheet.tsx`、`client/bot-dock.tsx`、`client/usage-screen.tsx`、`client/host-registry.ts`、`index.client.tsx` | P2 + P3 | Tab 挂载、聚焦任务通知总线、漂移红灯角标联动、图谱快捷入口与 Screen/TimelineRenderer/CommandCenter 注册                                                                                                                                                                   |

---

## 二、统一 SQLite 存储设计与无损平滑迁移

### 2.1 选库依据与运行参数

任务及关联表落地在现有 `dataDir/bots/bots.sqlite`（由 [bot-memory.ts](../../../server/bot-memory.ts) 的 `BotMemoryStore` 管理），而非 `usage.sqlite`，原因如下：

1. `bot_threads`、`bot_delegations`、`bot_dispatches`、`bot_trigger_runs` 均已在 `bots.sqlite` 内；同库可在单次 `BEGIN IMMEDIATE` 事务中原子写入 `bot_tasks`、`bot_task_links`、`bot_task_events` 及外键关联，避免跨库双写不一致。
2. 在 `BotMemoryStore.initializeSchema()` 头部补齐与 `UsageLedger` 一致的 SQLite 并发保护参数：`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;`。

### 2.2 完整 DDL（一次性覆盖 Phase 2 与 Phase 3）

`BOT_MEMORY_SCHEMA_VERSION` 合入主干后的目标版本号为 **`v6`**（因并行中的 Phase 1 `feat/thread-manual-primary` 已占用 `v5` 的 `bot_threads` 唯一主线程约束）；在当前尚未合入 Phase 1 的分支上先按 `5` 实现，并在常量定义处添加明确注释标明“合并 Phase 1 (v5) 后 rebase 升至 `6`”。全部迁移逻辑禁止依赖 `currentUserVersion === 4` 等硬条件判断，以下 5 张新表与索引全部通过 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` 幂等创建：

```sql
-- 1. 统一任务主表（全局表；单 Bot Task List 即按 owner_bot_id 过滤）
CREATE TABLE IF NOT EXISTS bot_tasks (
  task_id TEXT PRIMARY KEY,                      -- tsk_<16hex>
  root_task_id TEXT NOT NULL,                    -- 根任务 ID；根任务本身等于 task_id，子任务继承根任务 ID
  parent_task_id TEXT,                           -- 父任务 ID，NULL 表示根任务
  title TEXT NOT NULL,                           -- 1..160 字符
  summary TEXT NOT NULL DEFAULT '',              -- 0..4000 字符，简述目标与上下文
  status TEXT NOT NULL DEFAULT 'pending',        -- pending | in_progress | waiting | blocked | done | cancelled
  priority TEXT NOT NULL DEFAULT 'normal',       -- urgent | high | normal | low
  owner_bot_id TEXT NOT NULL,                    -- 当前负责 Bot ID
  requester_kind TEXT NOT NULL DEFAULT 'member', -- member | bot | schedule | event | system
  requester_id TEXT,                             -- memberId | bot:<botId> | schedule:<id> | event:<kind>
  source_thread_id TEXT,                         -- 来源 Bot 线程 ID（可为空）
  source_agent_id TEXT,                          -- 发起时的调用方 Agent ID（如原生人类会话或父 Bot 线程 Agent）
  source_schedule_id TEXT,                       -- 仅当由 Schedule 触发产出时填写
  source_trigger_run_id TEXT,                    -- 对应 bot_trigger_runs.run_id
  openspec_ref TEXT,                             -- 可选仓库 OpenSpec 变更标识或路径，如 bot-task-list-and-topology-graph
  blocked_reason TEXT,                           -- status=blocked/waiting 时的说明
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]', -- 字符串数组 JSON（最多 20 条）
  auto_created INTEGER NOT NULL DEFAULT 0,       -- 1=派发/委派/交接/Hook 自动补建
  auto_create_source TEXT,                       -- dispatch | delegation | handoff | native_create_agent_hook | schedule | null
  started_at TEXT,                               -- 首次进入 in_progress 的 ISO 时间戳
  completed_at TEXT,                             -- 进入 done/cancelled 的 ISO 时间戳（重开时置 NULL）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_tasks_owner_status
  ON bot_tasks(owner_bot_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_tasks_root
  ON bot_tasks(root_task_id, parent_task_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_bot_tasks_parent
  ON bot_tasks(parent_task_id) WHERE parent_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bot_tasks_thread
  ON bot_tasks(source_thread_id, updated_at DESC) WHERE source_thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bot_tasks_updated
  ON bot_tasks(updated_at DESC);

-- 2. 任务前置阻塞依赖（DAG 边：task_id 依赖 depends_on_task_id）
CREATE TABLE IF NOT EXISTS bot_task_dependencies (
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id)
);
CREATE INDEX IF NOT EXISTS idx_bot_task_deps_upstream
  ON bot_task_dependencies(depends_on_task_id, task_id);

-- 3. 任务与执行实体的多对多关联表
CREATE TABLE IF NOT EXISTS bot_task_links (
  link_id TEXT PRIMARY KEY,                      -- tlk_<12hex>
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,                            -- agent | workspace | delegation | dispatch | handoff | thread
  target_id TEXT NOT NULL,                       -- agentId | workspaceId | delegationId | dispatchId | handoffId | threadId
  host_id TEXT,                                  -- 预留多机扩展，单机默认为当前 hostId
  workspace_id TEXT,                             -- 辅助定位所属工作区
  target_bot_id TEXT,                            -- 若关联 delegation/thread，记录被委派 Bot ID
  relation TEXT NOT NULL DEFAULT 'executes',     -- executes | delegates | hands_off | observes | origin
  label TEXT,                                    -- 简短显示名
  created_at TEXT NOT NULL,
  UNIQUE(task_id, kind, target_id)
);
CREATE INDEX IF NOT EXISTS idx_bot_task_links_task
  ON bot_task_links(task_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_bot_task_links_target
  ON bot_task_links(kind, target_id);

-- 4. 任务产出交付物表
CREATE TABLE IF NOT EXISTS bot_task_deliverables (
  deliverable_id TEXT PRIMARY KEY,               -- tdl_<12hex>
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,                            -- pr | commit | file | openspec | url | artifact | note
  label TEXT NOT NULL,
  ref TEXT NOT NULL,                             -- PR URL / commit SHA / 文件相对路径 / OpenSpec 路径
  workspace_id TEXT,
  agent_id TEXT,
  created_by TEXT,                               -- member:<id> | bot:<id> | hook
  created_at TEXT NOT NULL,
  UNIQUE(task_id, kind, ref)
);
CREATE INDEX IF NOT EXISTS idx_bot_task_deliverables_task
  ON bot_task_deliverables(task_id, created_at ASC);

-- 5. 任务变更审计事件表（驱动时间线、推进图耗时与 30 天历史动态边）
CREATE TABLE IF NOT EXISTS bot_task_events (
  event_id TEXT PRIMARY KEY,                     -- tev_<12hex>
  task_id TEXT NOT NULL,
  event_kind TEXT NOT NULL,                      -- created | auto_created | status_changed | reassigned | linked | deliverable_added | dispatched_to_bot | updated
  actor_kind TEXT NOT NULL,                      -- member | bot | system | hook
  actor_id TEXT,
  from_status TEXT,
  to_status TEXT,
  from_bot_id TEXT,
  to_bot_id TEXT,
  summary TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_task_events_task
  ON bot_task_events(task_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_bot_task_events_bot_pair
  ON bot_task_events(from_bot_id, to_bot_id, created_at DESC)
  WHERE from_bot_id IS NOT NULL AND to_bot_id IS NOT NULL;
```

### 2.3 既有表增量列迁移与兼容性分析

按 `BotMemoryStore` 既有 `PRAGMA table_info(...)` 探测 + `ALTER TABLE ADD COLUMN` 惯例，对 3 张历史表做纯增量扩展：

| 既有表             | 新增列         | 配套索引                                                                                                                                                                                                         | 用途                                                                                      |
| :----------------- | :------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| `bot_dispatches`   | `task_id TEXT` | `idx_bot_dispatches_task_id ON bot_dispatches(task_id) WHERE task_id IS NOT NULL`                                                                                                                                | 让派发回调（`handleDispatchedAgentTurnAfter` / `ClosedOrArchived`）直接回查并更新关联任务 |
| `bot_delegations`  | `task_id TEXT` | `idx_bot_delegations_task_id ON bot_delegations(task_id) WHERE task_id IS NOT NULL` 与 `idx_bot_delegations_bot_pair ON bot_delegations(caller_bot_id, bot_id, created_at DESC) WHERE caller_bot_id IS NOT NULL` | 关联委派产生的 Task；支撑 Phase 3 30 天历史 `Bot ↔ Bot` 边高效查询                        |
| `bot_trigger_runs` | `task_id TEXT` | 按需保留轻索引                                                                                                                                                                                                   | 记录定时器/事件触发关联或产出的 Task                                                      |

**兼容性结论**：

- **100% 幂等无冲突迁移**：全部建表、建索引与 `PRAGMA table_info(...)` 补列均不依赖 `currentUserVersion === 4` 等硬条件判断；无论是 v0–v4 老库、还是合入 Phase 1 后的 v5 库，开启 `BotMemoryStore` 时均能幂等补齐任务表并在 `BEGIN IMMEDIATE` 中平滑提交 `PRAGMA user_version = ${BOT_MEMORY_SCHEMA_VERSION}`。`bot_threads` 既往迁移语句有 `addedKindCol || currentUserVersion < 4` 等条件保护，不重复执行。
- **降级不破坏旧版**：`bot_threads` 与 `bot_delegations` 分别使用显式列名常量 `THREAD_SELECT_COLS` / `DELEGATION_SELECT_COLS` 查询；`mapBotDispatchRow` 只取已知字段，忽略新增 `task_id`。即使分支回切旧版，旧版代码仍可安全读写已有数据。
- **删除 Bot 时的任务安全处理**：核查发现现行 `deleteBotData(botId)` 会直接 `DELETE` 该 Bot 的全部表行。新增任务表后须区别处理：对 `owner_bot_id = botId` 且处于非终态（`pending | in_progress | waiting | blocked`）的任务，将其软取消（`status = 'cancelled'`, `blocked_reason = 'Owner bot deleted'`）而不是物理删除，确保跨 Bot 根任务树不断链、`root_task_id` 与依赖图不产生悬空节点。

---

## 三、入表门槛、`bot_task_*` 工具契约与派发自动补建边界

### 3.1 入表门槛与 Prompt 约束

在 `buildBotPromptInstructions`（[bot-memory.ts](../../../server/bot-memory.ts)）的 `[Bot Tooling Conventions]` 中明确写入三项规则：

1. **禁止入表**：单轮问答、概念解释、状态查询、简短确认回复**禁止**调用 `bot_task_create`。
2. **必须入表**：涉及多步执行、产生明确交付物（PR/Commit/文件修改/OpenSpec/报告）、或需要派发 Agent / 跨 Bot 委派的工作，应先调用 `bot_task_create` 建表并传入 `taskId`（若省略则由系统自动补建并返回 `taskId`）。
3. **派发与原生 `create_agent` 协同规范**：受限工作区内的常规派发优先调用 `bot_dispatch_agent`；当业务规程要求使用 Paseo 原生 `create_agent`（如显式前台 `background: false` 或自定义 provider/mode）时，先调用 `bot_task_create` 并将返回的 `taskId` 传入 `labels["team-collab.task-id"]`（未传则由 `agent.create.after` Hook 自动补建）。

### 3.2 `bot_task_*` 5 个内置工具契约

在新增模块 `server/bot-task-tools.ts` 中定义 5 个只读/可控写入工具，随 `createBotBuiltinTools` 向所有托管 Bot 默认注入（不再限制必须开启 `orchestration` 组才可记录自身任务，但受 `capabilities.disabledTools` 过滤；工具本身不触发 `writePolicy === "confirm"` 拦截，派发或交接动作仍沿用原有确认门禁）：

| 工具名            | 入参要点                                                                                                                                                                                                                                         | 行为与约束                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| :---------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bot_task_list`   | `status?`（数组或单个）、`includeClosed?`（默认 false）、`scope?`（`"mine" \| "related"`，默认 `"mine"`）、`limit?`（1–50，默认 20）                                                                                                             | 默认仅返回 `owner_bot_id = liveBot.id` 的任务；`"related"` 返回我有权查看的跨 Bot 同树关联任务；附带实时执行态摘要与 `driftAlert` 标记                                                                                                                                                                                                                                                                                                                     |
| `bot_task_get`    | `taskId`                                                                                                                                                                                                                                         | 校验 Bot/发起成员对目标任务的可见权限（`canMemberViewBot`）；返回主记录、`links`、`dependencies`（含是否满足）、`deliverables`、最近 20 条 `events` 及实时执行态明细                                                                                                                                                                                                                                                                                       |
| `bot_task_create` | `title`、`summary?`、`status?`（默认 `pending`）、`priority?`（默认 `normal`）、`ownerBotId?`（默认自己）、`parentTaskId?`、`dependsOn?`、`openspecRef?`、`blockedReason?`、`acceptanceCriteria?`                                                | 跨 Bot 建任务（`ownerBotId !== liveBot.id`）时复用 `canBotDelegateToTarget` 与成员可见性校验；写 `dependsOn` 前执行 DAG 环路与深度（`<= 6`）校验；写入父/自线程时间线卡片                                                                                                                                                                                                                                                                                  |
| `bot_task_update` | `taskId`、`title?`、`summary?`、`status?`、`priority?`、`ownerBotId?`、`parentTaskId?`（支持 `null`）、`dependsOn?`（支持 `[]` 清空）、`blockedReason?`（支持 `null`）、`openspecRef?`（支持 `null`）、`acceptanceCriteria?`、`deliverablesAdd?` | 遵循显式 `null` 清空、`undefined` 保持原则；**校验 Bot 写边界（仅 `owner_bot_id === liveBot.id` 或具备目标 Bot 可见/委派权的 `requester_id === "bot:" + liveBot.id` 可改写）**；修改 `parentTaskId`（含置 `null` 拆分为新根任务或改挂其他父任务）时先执行**父子环路检测与深度（`<= 6`）校验**，并在**同一事务内级联重算该节点与全部子孙节点的 `root_task_id`**；改 `ownerBotId` 时校验对目标 Bot 的委派/访问权限；状态变化或转派时在对应线程追加时间线卡片 |
| `bot_task_link`   | `taskId`、`kind`（`agent \| workspace \| delegation \| dispatch \| handoff \| thread`）、`targetId`、`relation?`、`label?`、`deliverable?`                                                                                                       | **校验 Bot 写边界（仅 `owner_bot_id === liveBot.id` 或具备目标 Bot 可见/委派权的 `requester_id === "bot:" + liveBot.id` 可写）**；幂等绑定执行实体或追加交付物（PR/Commit/File/OpenSpec）；重复绑定返回 `{ ok: true, deduplicated: true }`                                                                                                                                                                                                                 |

### 3.3 派发自动补建：覆盖能力核查与兜底架构（核心实证）

核查源码与 `@getpaseo/plugin` 类型定义（`node_modules/@getpaseo/plugin/dist/server/lifecycle.d.ts` 与 `mcp/paseo/create_agent.json`）后，4 条派发/委派路径的能力边界如下表：

| 派发路径                                      | 源码位置与调用方式                                                                                                        | 自动补建与返回 `taskId` 能力                                | 关键约束与实施机制                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| :-------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`bot_dispatch_agent`**（`create` / `send`） | [bot-tools.ts](../../../server/bot-tools.ts) L681–816                                                                     | **100% 同步可控**：自动补建并返回 `taskId`                  | 入参增 `taskId?`、`taskTitle?`；未传时创建 `ownerBotId = liveBot.id`、`status = 'in_progress'`、`autoCreateSource = 'dispatch'` 的 Task；同流绑定 `agent` / `dispatch` / `workspace` 链路，写 `bot_dispatches.task_id`，插时间线卡片；`structuredContent` 与 `text` 同步返回 `taskId` 与 `taskAutoCreated: true`；`handleDispatchedAgentTurnAfter` 回调文本附 `Task ID: <taskId>` 并自动记录提取到的 `prUrl` 交付物                                                                                                                                 |
| **`team_bot_delegate`**                       | [bot-delegation.ts](../../../server/bot-delegation.ts) L958–1469                                                          | **100% 同步可控**：自动补建并返回 `taskId`                  | 入参增 `taskId?`、`parentTaskId?`。Bot→Bot 委派时：若传 `parentTaskId`（或将当前 Bot 的自有 `taskId` 作为来源传入）则在目标 Bot 名下自动新建子 Task（`parentTaskId` 指向调用方任务，继承 `root_task_id`）；若均未传，则在目标 Bot 名下自动补建独立 Task（`requester_kind='bot'`, `requester_id='bot:<callerBotId>'`）。人类 Agent 调用时补建于目标 Bot 名下（`requester_kind='member'`）。均绑定 `delegation` + `thread` + `bot_delegations.task_id`，同步返回 `taskId` 并在 `buildDelegationTaskEnvelope` 与 `buildDelegationCallbackMessage` 透传 |
| **`bot_handoff_workspace`**                   | [bot-tools.ts](../../../server/bot-tools.ts) L818–968                                                                     | **100% 同步可控**：自动补建并返回 `taskId`                  | 入参增 `taskId?`。未传时自动建 `status = 'waiting'`、`autoCreateSource = 'handoff'` 的 Task，绑定 `handoff` 与 `workspace` 链路，在交接返回体中同步返回 `taskId`                                                                                                                                                                                                                                                                                                                                                                                    |
| **Paseo 原生 `create_agent`**（MCP 工具）     | SDK `lifecycle.d.ts` L104–218、`mcp/paseo/create_agent.json`、[index.server.ts](../../../index.server.ts) L2363/2409/2849 | **无法改写 MCP 工具同步返回体；采用三层异步 Hook 兜底补建** | 见下节实证说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

#### 原生 `create_agent` 源码核查发现与三层兜底方案

1. **已核实的 SDK 硬边界**：
   - `@getpaseo/plugin/dist/server/lifecycle.d.ts` 注册的钩子仅有 `workspace.create.*`、`worktree.create.*`、`agent.create.before`、`agent.create.after`、`agent.open.before`、`agent.permission.*`、`agent.turn.*`、`agent.close.after`、`agent.archive.after`、`terminal.create.before`、`command.run.before`。
   - **没有 `tool.call.before` / `tool.call.after` 钩子**：插件无法拦截 Paseo 原生 `create_agent` 的 MCP 执行结果，也无法向调用方的当前工具响应 JSON 注入 `taskId`。
2. **已核实的现行代码陷阱（必须修复）**：
   - [bot-runtime.ts](../../../server/bot-runtime.ts) L542 创建托管 Bot 线程 Agent 时设置 `background: true`。
   - `mcp/paseo/create_agent.json` 明确标注：`background` 省略时子 Agent **继承调用方可见性**，因此 Bot 调用原生 `create_agent` 派生的子 Agent 默认也是 `background: true`。
   - 现行 [index.server.ts](../../../index.server.ts) 在 `agent.create.before`（L2363）、`agent.create.after`（L2409）和 `agent.turn.after`（L2849）均在函数入口无条件 `if (agent.background) return;`。如果不调整判断顺序，Bot 调用原生 `create_agent` 产生的子 Agent 将被**100% 静默忽略**。
3. **三层兜底落地方案**：
   - **Layer 1（提示词优先引导）**：在 `[Bot Tooling Conventions]` 中明确：受限工作区常规派发优先使用 `bot_dispatch_agent`（可同步获知 `taskId` 并受 `allowedProjectKeys` 护栏保护）；当业务规程要求使用原生 `create_agent`（如显式前台 `background: false` 或自定义 provider/mode）时，先调 `bot_task_create` 并将 `taskId` 传入 `labels["team-collab.task-id"]`。
   - **Layer 2（Hook 放行与去重补建）**：调整 `index.server.ts` 中 `agent.create.before`、`agent.create.after`、`agent.turn.after`、`agent.close.after`、`agent.archive.after` 的过滤逻辑：先排除 `isInternalOptimizerAgentRecord`、`namingManager.isInternalAgent`、`isManagedBotMetadata` 与 `internal === true`；再检测该 Agent 的 `parentAgentId` 或 `labels["paseo.parent-agent-id"]` 是否指向某个受管 Bot 线程 Agent（`bot_threads.agent_id`）或已入表任务关联的 Agent（`bot_task_links(kind='agent')`），**同时覆盖 `background: true` 与 `background: false` 两类受管 Bot 子 Agent**。
     - 若命中，即使 `agent.background === true` **也不早退**（仅跳过 `triageMonitor` 与 `namingManager` 等非后台逻辑）；当子 Agent 为 `background: false` 前台会话时，同样在放行后执行关联去重与自动补建。
     - **去重**：先检查 `bot_dispatches` 与 `bot_task_links` 是否已为该 `agent.id` 建链（`bot_dispatch_agent` 创建后同步记录），已存在则直接跳过防重复建任务。
     - **绑定或补建**：若 `metadata["team-collab.task-id"]` 或 `labels["team-collab.task-id"]` 存在且归属合法，则绑定至该 Task；否则在 `agent.create.after` 自动补建 1 条 `status = 'in_progress'`、`auto_create_source = 'native_create_agent_hook'` 的 Task（标题取 `agent.title` 或兜底 `"Subagent <shortId>"`），尝试通过 `paseo.agents.ref(agent.id).setMetadata({ [TEAM_COLLAB_TASK_ID_META_KEY]: taskId })` 回写标记，向父 Bot 线程追加紧凑单行任务卡片，并在父 Bot 下次打开/续轮时通过 `[Active Bot Tasks]` 摘要或 `bot_task_list` 告知 `taskId`。
     - **终结同步不重发**：在 `agent.turn.after` / `agent.close.after` / `agent.archive.after` 更新对应关联的事实态并在满足漂移条件时触发红灯待验收告警，但**不额外**向父 Bot 发第二条文本消息（避免与原生 `create_agent(subscribe=true)` 自带回调冲突）。
   - **Layer 3（明确声明的 3 类覆盖盲区）**：
     1. Bot 传 `create_agent({ detached: true })` 且未填写 `labels["team-collab.task-id"]`：因无 `parentAgentId` 关联，无法识别归属（属独立会话）。
     2. Bot 传 `create_agent({ serverId: "<remote>" })` 在远程宿主机创建 Agent：当前插件 Hook 仅监听本机 daemon。
     3. Bot 调用原生 `send_agent_prompt` 向与当前 Bot 无父子或任务关联的已有 Agent 发消息：SDK 无对应的 tool hook。

---

## 四、事实态与业务态分离模型及漂移告警

### 4.1 双态模型定义

| 维度                             | 取值域                                                                                                                                                                                    | 维护方                           | 修改规则                                                                                                                                 |
| :------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------- |
| **业务态（`status`）**           | `pending` \| `in_progress` \| `waiting` \| `blocked` \| `done` \| `cancelled`                                                                                                             | Bot（`bot_task_*`）或 人工（UI） | Paseo 执行事件绝不直接改写 `status` 为 `done` 或 `blocked`（删除 Bot 软取消除外）                                                        |
| **事实态（`executionSummary`）** | 每条关联实体的 `LinkRuntimeStatus`：`initializing \| running \| waiting_permission \| needs_input \| idle \| completed \| failed \| aborted \| canceled \| closed \| archived \| unknown` | 服务端只读实时计算               | 实时拉取 Paseo `paseo.agents.list` 映射；查不到的 Agent 回退查 `bot_dispatches` / `bot_delegations` 终态，仍缺失则标 `closed`/`archived` |

### 4.2 高效批量实时态读取（禁止唤醒已关闭会话）

遵守 [cross-host-handoff.ts](../../../server/cross-host-handoff.ts) 与 [CODING_STANDARDS.md](../../../CODING_STANDARDS.md) 约束：

1. 调用 `paseo.agents.list` 时**必须完整处理分页**（同时兼容 `hasMore`/`nextCursor` 与 `hasNextPage`/`endCursor`，单页 `limit = 200`，循环上限 20 页），构造单次请求的 `Map<agentId, LiveAgentMeta>`，并在 `BotTaskService` 内设置 `2s` 短期内存快照缓存复用同批并发查询。
2. **严禁**对已关闭/未知 Agent 调用 `timeline.refetch()`，避免唤醒已挂起的 provider 进程。
3. 映射优先级：若 Paseo `agents.list` 存在记录，按 `pendingPermissions > 0` → `waiting_permission`、`status === 'running' || waitingOn > 0` → `running`、`requiresAttention && attentionReason === 'error' || status === 'error'` → `failed`、`status === 'idle'` → `idle`、`archivedAt` → `archived`、`status === 'closed'` → `closed` 映射；若结合 `bot_dispatches` / `bot_delegations` 终态（如 `completed` / `aborted` / `failed`），当 Agent 当前处于 `idle` 且最近一条活跃 dispatch 已结算为 `completed`/`failed`/`aborted`，标记该关联链路为对应终态。

### 4.3 红色漂移待验收告警（`driftAlert`）与防抖规则

仅当 `task.status === "in_progress"` 时参与漂移检测：

1. 统计该 Task 下 `relation IN ('executes', 'delegates')` 的链接集合：
   - 活跃态集合：`initializing`、`running`、`waiting_permission`、`needs_input`。
   - 终结态集合：`idle`（且无正在运行的关联 dispatch/delegation，或原生子 Agent 已停止）、`completed`、`failed`、`aborted`、`canceled`、`closed`、`archived`。
2. **判定与防抖规则**：
   - 若存在任意活跃态链接，或没有任何执行态链接：`driftState = "none"`。
   - 若 `activeLinkCount === 0` 且 `terminalLinkCount > 0`：
     - 若存在 `failed` / `aborted` / `canceled` / `closed` / `archived` 终结，且关联 Bot 线程当前未在 `running`：立即置为 `driftState = "needs_review"`（红色告警，`reason = "execution_failed_or_closed"`）。
     - 若执行态为 `completed` / `idle`，检查 `lastTerminalAt` 距今时长与关联 Bot 线程状态：
       - 若关联 Bot 线程当前正处于 `running`（正在处理 `[Dispatched Agent Result]` 回调验收）且距今 `<= 60s`：置为 `driftState = "settling"`（中性“Bot 验收中”，不闪红）。
       - 若关联 Bot 线程非 `running` 且距今 `<= 15s`：同样保持 `settling`（防止回调函数排队几秒期间 UI 抖动闪红）。
       - 一旦超出防抖窗口（空闲超过 `15s` 或 Bot 运行超过 `60s` 仍未改 Task 状态），置为 `driftState = "needs_review"`（红色告警 `theme.colors.statusDanger`，`reason = "execution_finished_unconfirmed"`）。
3. UI 呈现：Task List 红色高亮边框/标签 + 快捷操作按钮「标为完成」「标为阻塞」「打开线程验收」；`BotInboxSheet` 与 `BotDock` 告警徽标同步汇总显示该 Bot 下 `driftAlertTaskCount`。

---

## 五、双通道交互、人工管理与上下文注入策略

### 5.1 聊天流紧凑单行任务变更卡片

- **注册契约**：在 `shared/bot-tasks.ts` 定义 `TEAM_COLLAB_BOT_TASK_TIMELINE_KIND = "team-collab-bot-task-card"`、`TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION = 1` 及 `BotTaskTimelineCardDataSchema`（含 `taskId`、`rootTaskId`、`botId`、`title`、`action`（`created|auto_created|status_changed|reassigned|deliverable_added|dispatched_to_bot`）、`status`、`previousStatus?`、`priority`、`autoCreated`、`summarySnippet?`、`blockedReason?`、`deliverablesPreview`（最多 3 条）、`eventAt`）。
- **服务端投递**：借鉴 `cross-host-handoff.ts` 的 `timeline.append` 模式，在 `BotTaskService.appendTimelineCardSafe(threadId, data, paseo)` 中检查 `thread.agentId` 是否存活（`status !== "closed"`）且 `typeof timeline?.append === "function"`；写入失败只记警告日志，绝不阻塞工具或 RPC 返回。
- **前端渲染（`client/bot-task-timeline-card.tsx`）**：
  - 在 `index.client.tsx` 通过 `client.addTimelineRenderer` 注册。
  - **默认单行紧凑态**：左侧状态色点 + 动作简词（如 `自动建单` / `已阻塞` / `已完成`）+ 单行截断标题 + 右侧状态药丸 + 展开箭头；整行使用单个 `<Pressable>` 切换展开，严格禁止内部嵌套 `<Pressable>`（若展开区有「在任务列表中定位」按钮，采用外层 `<View>` 容器将标题折叠头与展开区操作按钮拆分同级）。
  - **点击定位**：通过 `client/host-registry.ts` 新增 `requestFocusBotTask({ hostId, botId, taskId })`，若已在目标 Bot 工作台则直接展开 Inspector 并切到 `"tasks"` Tab 高亮滚动至该卡片；若在原生 Agent Tab 则调用 `openBotWorkbench({ hostId, botId, inspectorTab: "tasks", focusTaskId: taskId })`。

### 5.2 工作台 Task List 面板与人工 CRUD

- **挂载位置**：扩展 `BOT_CANONICAL_INSPECTOR_TABS` 为 `["tasks", "setup", "knowledge", "memory", "capabilities", "runtime"]`，将 `"tasks"` 作为默认首 Tab（仍保持 `inspectorTabByBot` 记忆每个 Bot 的上次 Tab 偏好；同时保持桌面顶栏 `MAX_TOPBAR_BOT_ACTIONS = 4` 不增加新按钮）。在顶栏 `Inspector` 按钮与手机端 `tasks` Tab 标签上展示 `(活跃数)` 及漂移告警红点。
- **面板与弹窗能力（`client/bot-tasks-panel.tsx`、`client/bot-task-editor-modal.tsx`）**：
  - **筛选**：全部活跃（默认） / 待验收告警 / 等待与阻塞 / 已完成与已取消 + 关键词搜索（遵循 `isComposing` 中文输入法合成保护）。
  - **人工新建**：仅填写标题（必填）及可选摘要、优先级、所属 Bot（默认为当前 Bot，可指派给当前成员有权编辑的其他 Bot）、父任务、前置依赖、验收标准、OpenSpec 引用；默认 `status = "pending"` 入表。
  - **人工编辑/指派/取消**：支持修改以上全部字段（清空可选字段传显式 `null`）、增删交付物、更改业务状态、一键取消任务（`status = "cancelled"`）或一键重开。只读用户不显示任何新建/编辑/取消/派发按钮。
  - **一键「立即派给 Bot 执行」**：对 `pending` / `waiting` / `blocked` / 漂移态任务提供明确按钮，调用 `team_collab.bots.task_dispatch.request` RPC：
    1. 原子校验 `canMemberEditBot`；
    2. 校验任务当前无未满足的 `dependsOn` 阻塞（或需用户弹窗确认强行派发）；
    3. 原子将任务置为 `in_progress`（记录 `started_at` 与 `dispatched_to_bot` 事件）；
    4. 向目标 Bot 的主线程或 `sourceThreadId`（或新建指定线程）发送结构化派发指令 `[Task Assigned: <taskId>] <title>\nSummary: ...\nAcceptance Criteria: ...`；
    5. 插入紧凑任务卡片并切换前端选中线程至该执行线程。
- **实时同步**：新增 `team_collab.bots.tasks.events` 订阅（仅推送轻信号 `{ revision, hostId, botIds, taskId }`，零敏感全量载荷）；前端 `BotTasksPanel` 使用单调递增 `loadSeqRef` 拉取 `team_collab.bots.tasks_list.request` 并兜底 `10s` 轮询，保证旧响应绝不覆盖新状态。

### 5.3 Bot 会话上下文注入与 Token 预算控制

在 `BotRuntime.handleAgentOpenBefore`（[bot-runtime.ts](../../../server/bot-runtime.ts) L3687）读取当前 Bot 的活跃任务并传入 `buildBotPromptInstructions` 拼入 `[Active Bot Tasks]` 段：

1. **零开销裁剪**：若该 Bot 没有任何 `in_progress | blocked | waiting | pending` 任务，**整段省略**，不消耗任何 token。
2. **硬上限控制**：整段 UTF-8 字节上限 `2048 bytes`（约 500–650 tokens），最多注入 `12` 条，单条正文截断至 `<= 160 bytes`；若存在未注入条数，尾部追加 `...(+N more active tasks; call bot_task_list for full list)`。
3. **确定性优先级排序**（确保关键任务不被长待办挤出）：
   1. 命中当前开启线程 `source_thread_id === currentThreadId` 的任务；
   2. `status === 'in_progress'` 且处于红色漂移告警（`needs_review`）的任务；
   3. 其他 `in_progress` 任务（按 `priority` 降序、`updated_at` 降序）；
   4. `blocked` / `waiting` 任务（附简短阻塞原因）；
   5. `pending` 任务（按 `priority` 降序、`created_at` 升序）。
4. **Prompt Cache 保护**：人工在 UI 新建 `pending` 任务只写数据库并触发 UI 刷新，**绝不主动对打开中的空闲 Bot 会话调用 `reload()`**，防止每次新增待办都打断大模型前缀缓存；Bot 会在下一轮工具调用 `bot_task_list` 或用户点击「立即派给 Bot 执行」（直接带 `Task ID` 进对话）时立刻感知，新开/重启会话则会直接拿到最新 `[Active Bot Tasks]`。

---

## 六、Phase 3：全局协同拓扑图与任务推进图设计

### 6.1 页面入口与路由设计

新增独立全屏视图 `TEAM_BOT_GRAPH_SCREEN_ID = "team-collab-bot-graph"`（挂载 `client/bot-graph-screen.tsx`）：

- **URL 参数**：`view?: "topology" | "task_flow"`、`hostId?`、`rootTaskId?`、`taskId?`、`focusBotId?`、`focusNodeKey?`。
- **顶栏切换**：SegmentedTabs 在「全局协同拓扑」与「任务推进图」间无刷新切换，保持选中宿主机与成员身份上下文。
- **多入口直达**：
  - `BotDock` 顶栏新增图标按钮（使用已白名单图标 `GitMerge`）；
  - `BotWorkbenchScreen` 的 `"tasks"` 面板顶栏「推进图 / 拓扑」按钮；
  - `TeamUsageScreen` 顶栏/操作区快捷跳转入口；
  - `Command Center` 新增全局命令 `team-collab-open-bot-graph`。

### 6.2 视图 1：全局协同拓扑图（`client/bot-topology-view.tsx`）

1. **固定三层布局**：
   - 左列/顶层（`tier = 0`）：**用户（Members）** + 独立辅助触发器节点（如 `Schedule / Event` 仅作为轻量来源标签，不与成员节点混淆）；
   - 中列/中层（`tier = 1`）：**Bots**（展示头像、名称、scope、`activeTaskCount`、红色漂移徽章、运行状态环）；
   - 右列/底层（`tier = 2`）：**Workspaces / Agents**（以 Workspace 为分组容器，展示所有者、分支与内部活跃 Agent 卡片；无归属 Workspace 的孤立/临时 Agent 归入 `"Unassigned / Direct Agents"` 虚分组）。
   - 响应式：桌面端（容器宽度 `>= 900px`）水平三列排版；窄屏或移动端（`< 900px` / `layout.compact`）自动切为纵向三层可折叠区块，确保无横向溢出与挤压。
2. **`Bot ↔ Bot` 纯动态双层连线（严禁静态配置线）**：
   - 边数据完全由后端 `BotGraphService` 动态聚合产生，**绝不读取** `bot.allowedDelegateBotIds` 绘制未发生的静态连线：
     - **活跃实线层（Solid）**：聚合当前处于 `running / waiting_permission / needs_input` 的跨 Bot `bot_delegations`，以及当前非终态跨 Bot `bot_tasks`（`parent_task_id` 跨 Bot、`requester_id = 'bot:<fromBotId>'`、或未满足的跨 Bot `dependsOn`）。实线渲染数量胶囊（如 `3`）并按最高严重度着色：`statusDanger`（存在 blocked/driftAlert/failed） > `statusWarning`（waiting_permission/needs_input/waiting） > `accent`（正常进行中）。
     - **近 30 天历史淡虚线层（Dashed，可一键开关）**：受持久化设备偏好 `botGraphShowHistory30d` 控制（默认 `true`），聚合最近 30 天（`created_at >= now - 30d`）已完结的跨 Bot `bot_delegations`、`bot_task_events`（`reassigned` / `dispatched_to_bot`）及已完结跨 Bot `bot_tasks`。若同一对 `(fromBotId, toBotId)` 已存在活跃实线，历史虚线以轻微偏移弧线或仅在抽屉历史区展示，避免双线重合遮挡。
3. **已归档 Agent 折叠**：
   - 对每个 Workspace（或直接挂载在 Bot 下的子 Agent），所有 `status === "closed"` 或已归档的历史 Agent 不在主画布平铺卡片，统一折叠为一枚可点击的 `已归档 +N` 计数徽章。
   - 点击徽章在右侧详情抽屉列出这 `N` 个历史 Agent 的标题、最近任务与终态摘要，保护画布可读性。
4. **右侧详情抽屉（`client/bot-graph-detail-drawer.tsx`）**：
   - 桌面宽屏在右侧展开固定 `380px` 抽屉；宽度 `< 1100px` 或移动端自动用 `<Modal>` 抽屉展示。
   - 点击任意节点（Member / Bot / Workspace / Agent / 归档折叠徽章）或任意连线（`Member→Bot`、`Bot↔Bot`、`Bot→Workspace/Agent`）展示：
     - **详情概览与关联任务清单**：支持点击任一任务「查看推进图」直接切换视图；
     - **近 30 天历史协作明细**（当点击 `Bot↔Bot` 边时展示活跃项与 30 天历史明细）；
     - **inline pending permission 原地审批**：当节点或其关联 Agent 存在 `pendingPermissions` 时，直接复用 `client/in-place-actions.tsx` 的 `InPlacePermissionPanel`（传递 `hostId`、`agentId`、`workspaceId`、`permission`、`owner`、`actingMemberId`、`onCompleted`）在抽屉内放行或拒绝，无需离开拓扑图；
     - **一键直跳**：跳往 Bot 对应线程（`openBotWorkbench`）、Workspace（`navigation.openWorkspace`）或原生 Agent（`navigation.openAgent`）。

### 6.3 视图 2：任务推进图（`client/bot-task-flow-view.tsx`）

1. **根任务选择器与切换**：顶部提供根任务快速选择器（按最近活跃、含漂移告警或阻塞优先排序），也可接收来自拓扑图或 Task List 的 `rootTaskId`。
2. **横向 DAG + Bot 泳道布局（`shared/bot-graph-model.ts`）**：
   - **X 轴分层**：综合树内所有 `parentTaskId` 与 `dependsOn` 边构建 DAG，用 Kahn 拓扑排序计算每个 Task 的最深前置层级 `columnIndex = max(前驱层 + 1)`，保证前置任务永远在后置任务左侧；
   - **Y 轴泳道**：按参与该根任务的所有 `ownerBotId` 分配横向泳道，泳道左侧固定展示 `<BotAvatar>` 与 Bot 名称；支持切换「Bot 泳道模式 / 纯结构树模式」。
3. **节点卡片内容**：
   - 标题、业务态色标、红色漂移告警标签（若存在）；
   - 挂载 Agent/委派实时执行态标签（可点击定位至拓扑图或跳转原生 Agent）；
   - 耗时徽章（`started_at` 至 `completed_at` 或当前时刻）；
   - 阻塞原因（`blockedReason` 与未满足的前置依赖标题）；
   - 产出物列表（PR 链接通过 `openExternalUrl` 打开、OpenSpec/文件路径支持复制或打开）。
4. **连线类型区分**：
   - `parentTaskId` 父子拆解线（实线，标识子任务拆分）；
   - `dependsOn` 前置阻塞线（未完成时 `statusDanger` 虚线/高亮，已满足时 `statusSuccess` 细线）；
   - 跨 Bot 泳道流转线（清晰指示任务从上游 Bot 交接到下游 Bot）。

### 6.4 双向联动机制

- **拓扑图 → 推进图**：在拓扑图右侧抽屉点击任意关联任务或 `Bot↔Bot` 边中的任务项「查看推进图」，切至 `task_flow` Tab 并携带 `rootTaskId` 与 `highlightTaskId`，自动滚动聚焦该节点。
- **推进图 → 拓扑图**：在推进图点击任意节点的「在拓扑中定位」、或点击泳道头 / 挂载 Agent 徽章，切回 `topology` Tab，高亮对应的 Bot / Workspace / Agent 节点，并高亮该 `rootTaskId` 涉及的跨 Bot 连线子图，淡化无关连线。

### 6.5 跨端渲染与宿主白名单合规方案

为严格满足 `tests/host-modules.test.ts`（禁止引入任何第三方图库）与 `tests/native-styles.test.tsx`（禁止 Native 出现 `cursor`/`boxShadow`/`position: fixed` 等 Web CSS 属性）：

1. **布局计算纯函数化**：全部坐标、列宽、行高、曲线起止点与交叉规避均在 `shared/bot-graph-model.ts` 纯函数计算，前端只消费确定性坐标对象。
2. **节点与交互胶囊统一用 RN 原语**：所有节点卡片、已归档折叠徽章、连线中点数量胶囊全部使用 React Native `<View>` + `<Pressable>` + `<Text>`，保证 Web / Electron / iOS / Android 交互完全一致，且遵守零嵌套 `<Pressable>` 与 `fontSize >= 10`。
3. **Web 端 SVG 曲线层封装在 `client/web.ts`**：在 `client/web.ts` 新增 `GraphEdgeSvgOverlay`（仅在 `Platform.OS === "web"` 时渲染，利用 React 的 `React.createElement("svg", ...)` / `<path>` 绘制平滑三次贝塞尔曲线、虚线和箭头，设置 `pointerEvents: "none"` 以避免遮挡下方胶囊按钮点击）；iOS/Android 原生端自动降级为纯 RN 样式正交线框 + 清晰带方向关系标签胶囊，确保 `tests/native-styles.test.tsx` 零违规。
4. **图标严格限定白名单**：所有新界面仅使用已在 `preview/lucide-icons.ts` 注册的 Lucide 图标（如 `ListChecks`、`Layers`、`GitBranch`、`GitMerge`、`GitPullRequest`、`ArrowRightLeft`、`Play`、`AlertTriangle`、`ShieldAlert`、`Bot`、`Users`、`User`、`Clock`、`Link`、`FileText`、`ExternalLink`、`Send`、`Plus`、`Pencil`、`Archive`、`Check`、`Ban`、`RefreshCw`、`Filter`、`Search`、`ChevronRight`、`ChevronDown`、`X`），避免原生宿主出现空图标。

---

## 七、RPC、Subscription、Settings 与权限契约

### 7.1 新增 RPC 与 Subscription 清单

所有 RPC 均定义于 `shared/bot-contracts.ts`（经 `shared/contracts.ts` 导出），命名严格匹配 `/^[a-z][a-z0-9._-]*$/` 并在 `index.server.ts` 注册：

| 契约名称                                                | 阶段    | 关键入参                                                                                                                                                                                                                     | 关键出参                                                                                                                                                                                                              |
| :------------------------------------------------------ | :------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `team_collab.bots.tasks_list.request`                   | Phase 2 | `actorMemberId?`, `botId?`（不传则跨可见 Bot 查询）, `status[]?`, `onlyDriftAlert?`, `rootTaskId?`, `search?`, `includeClosed?`, `limit`（`1..200`，默认 50）, `cursor?`                                                     | `hostId`, `tasks`（含实时 `executionSummary`、`driftState`、`unmetDependencies`、`links`、`deliverables`）, `counts`, `nextCursor?`                                                                                   |
| `team_collab.bots.task_get.request`                     | Phase 2 | `actorMemberId?`, `taskId`                                                                                                                                                                                                   | `found`, `task`（含关联任务、依赖详情与最近 `events`）, `canEdit`                                                                                                                                                     |
| `team_collab.bots.task_create.request`                  | Phase 2 | `actorMemberId`, `ownerBotId`, `title`, `summary?`, `status?`（默认 `pending`）, `priority?`, `parentTaskId?`, `dependsOn?`, `openspecRef?`, `blockedReason?`, `acceptanceCriteria?`, `sourceThreadId?`                      | `ok`, `task`                                                                                                                                                                                                          |
| `team_collab.bots.task_update.request`                  | Phase 2 | `actorMemberId`, `taskId`, `title?`, `summary?`, `status?`, `priority?`, `ownerBotId?`, `parentTaskId?`, `dependsOn?`, `blockedReason?`, `openspecRef?`, `acceptanceCriteria?`, `deliverablesAdd?`, `deliverablesRemoveIds?` | `ok`, `task`                                                                                                                                                                                                          |
| `team_collab.bots.task_link.request`                    | Phase 2 | `actorMemberId`, `taskId`, `kind`, `targetId`, `relation?`, `label?`, `deliverable?`                                                                                                                                         | `ok`, `task`, `deduplicated`                                                                                                                                                                                          |
| `team_collab.bots.task_dispatch.request`                | Phase 2 | `actorMemberId`, `taskId`, `threadId?`, `promptNote?`, `ignoreDependencies?`                                                                                                                                                 | `ok`, `task`, `threadId`, `agentId`                                                                                                                                                                                   |
| `team_collab.bots.tasks.events`（`defineSubscription`） | Phase 2 | `botId?`                                                                                                                                                                                                                     | 流式推送 `{ revision, hostId, botIds, taskId, eventKind, updatedAt }`                                                                                                                                                 |
| `team_collab.bots.topology.request`                     | Phase 3 | `actorMemberId?`, `includeHistory30d`（默认 true）, `focusRootTaskId?`                                                                                                                                                       | `hostId`, `generatedAt`, `nodes`（members / triggers / bots / workspaces / agents + 归档计数）, `edges`（`member_bot` / `bot_bot_active` / `bot_bot_history_30d` / `bot_workspace` / `bot_agent`）, `rootTaskChoices` |
| `team_collab.bots.task_flow.request`                    | Phase 3 | `actorMemberId?`, `rootTaskId`                                                                                                                                                                                               | `hostId`, `rootTask`, `tasks`（含泳道、拓扑列位、实时态、耗时与产出物）, `edges`（`parent` / `depends_on` / `handoff`）, `lanes`                                                                                      |

### 7.2 请求级原子权限矩阵

遵守 [CODING_STANDARDS.md](../../../CODING_STANDARDS.md) 第 2 条，**所有权限检查必须在任何数据库写入或状态变更前原子完成**：

- **读访问（`list` / `get` / `topology` / `task_flow`）**：
  - 依据目标任务的 `owner_bot_id` 查出对应 Bot，调用 `canMemberViewBot(bot, actorMemberId, memberTeams)`。
  - 对全局拓扑图与跨 Bot 任务推进图：**不可见的 `personal` Bot 及其专属任务、边、Workspace/Agent 绑定一律从图谱裁剪，不暴露标题与数量**；若跨 Bot 根任务包含个别调用方不可见的子任务，则替换为不可见脱敏占位或从该成员视图隐藏该子分支。
- **写操作（`create` / `update` / `link` / `dispatch`）**：
  - 人工写操作：个人 Bot 严格校验 `canMemberEditBot(bot, actorMemberId)`；团队 Bot 允许该 Bot 所在团队成员（满足 `canMemberViewBot` 且属于团队成员，或 `maintainerMemberIds` / `ownerMemberId`）人工新建、改状态、指派和派发任务；未登录访客（`actorMemberId` 为空）一律拒绝写操作并在前端隐藏交互按钮；跨 Bot 转派须同时满足源 Bot 写权限与目标 Bot 可见/委派权限。
  - **Bot 工具写边界（`bot_task_update` / `bot_task_link`）**：仅允许 `owner_bot_id === liveBot.id` 或 `requester_id === "bot:" + liveBot.id`（且对目标 `owner_bot_id` 具备可见或委派权限）修改或关联任务，防止任意 Bot 越权篡改无关 Bot 的任务。

### 7.3 设备偏好扩展（保持 `version: 1`）

在 `shared/settings.ts` 的 `SidebarDevicePreferencesSchema` 中新增/扩充字段（不提升 `version: 1`，遵守 `tests/settings-schema.test.ts`）：

- `BotWorkbenchUiInspectorTabSchema` 增补 `"tasks"` 枚举值，并在 `client/bot-workbench-screen.tsx` 的默认 tab 回退中将新打开 Bot 的默认 Tab 设为 `"tasks"`（已有用户持久化旧 Tab 仍平滑兼容）；
- `SidebarDevicePreferencesSchema` 新增 `botGraphShowHistory30d: z.boolean().catch(true).default(true)`。

---

## 八、既有概念边界矩阵

| 概念                            | 核心定位                                 | 与 Task 的关系                                                                                                                                | 严格隔离边界                                                                              |
| :------------------------------ | :--------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| **Thread**（`bot_threads`）     | 沟通与交互会话容器（人工 / 委派 / 定时） | Task 通过 `source_thread_id` 与 `bot_task_links(kind='thread')` 溯源并在此展示变更卡片；一个 Thread 可承载多个任务，一个任务也可跨多个 Thread | 不以 Thread 生命周期代替 Task 状态；归档旧 Thread（如 `auto_stale`）不自动取消未完成 Task |
| **OpenSpec**（`openspec/`）     | 仓库级架构提案、规格增量与实施文档       | Task 可通过 `openspec_ref` 与 `bot_task_deliverables(kind='openspec')` 引用具体 Change ID 或文件路径                                          | 不替代仓库 `openspec/` 作为规格真相，也不要求日常运行类任务必须先建 OpenSpec              |
| **Schedule**（`bot.schedules`） | 定时 / 事件驱动唤醒器                    | Schedule 触发后若进入具体多步执行、派发 Agent 或委派，可关联/创建带 `source_schedule_id` 的 Task                                              | 定时配置列表本身留在 Workbench `"runtime"` Tab，绝不把未触发的周期计划混入 Task List      |

---

## 九、风险点与缓解策略

| 风险点                                                | 触发场景                                                                                             | 缓解与兜底方案                                                                                                    |
| :---------------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| **1. `background: true` 继承漏抓原生 `create_agent`** | Bot 线程本身为 `background: true`，原生 `create_agent` 子 Agent 默认继承该标志                       | 调整 `index.server.ts` 钩子入口顺序，对命中 `parentAgentId` 属于托管 Bot 的子 Agent 放行追踪与去重补建，不早退    |
| **2. 回调竞态导致误闪红灯**                           | 子 Agent 刚 `turn_completed`，`[Dispatched Agent Result]` 刚入队给 Bot，Bot 尚未调 `bot_task_update` | 实施 15s 空闲宽限 + Bot 线程 `running` 时 60s `"settling"` 缓冲，避免状态频繁跳变闪红                             |
| **3. 大量任务下 `agents.list` 轮询延迟**              | 每次任务列表与拓扑图加载需融合 Paseo 运行态                                                          | 分页拉取加 `2s` TTL 共享快照缓存，绝不遍历调用单个 `ref.refresh()` 或 `timeline.refetch()`                        |
| **4. 跨端 SVG 与样式合规失败**                        | 直接在共享 TSX 引入 `<svg>` 或 Web 专属 CSS 导致 `native-styles.test.tsx` 报错                       | Web SVG 曲线层全部收拢到 `client/web.ts` 并加 `Platform.OS === "web"` 门控；Native 端纯 RN 原语渲染               |
| **5. 人工新建 `pending` 任务频繁打断 Prompt Cache**   | 用户连续在 UI 添加待办时若强制 `reload` 空闲 Bot 会话将重置缓存                                      | 新建 `pending` 任务不主动 `reload` 空闲会话；仅在下次打开会话时注入 `<= 2048 bytes` 摘要，立即执行走一键派发      |
| **6. Showcase 虚构数据与文档一致性**                  | 新增图表/面板若缺少 Acme Corp 示例或遗漏图标白名单会触发现有测试失败                                 | 同步补充 `preview/showcase.ts` 虚构数据、`preview/lucide-icons.ts` 检查及 `npm run preview:verify` 实机浏览器核验 |
