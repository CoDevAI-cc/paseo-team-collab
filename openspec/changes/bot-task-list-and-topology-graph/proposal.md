# 提案：Team Bots 统一任务台账（Phase 2）与全局协同拓扑图/任务推进图（Phase 3）

> 本文档覆盖 `paseo-team-collab` 的「Phase 2（Bot Task List）+ Phase 3（全局协同拓扑图与任务推进图）」联合架构设计。精确存储 DDL、工具与派发自动补建边界、RPC 契约及跨端渲染方案见 [design.md](design.md)，需求规格增量见 [specs/bot-task-management/spec.md](specs/bot-task-management/spec.md) 与 [specs/bot-collaboration-graph/spec.md](specs/bot-collaboration-graph/spec.md)，分期实施清单见 [tasks.md](tasks.md)。

---

## 1. 背景与现状缺口

核验现行 `paseo-team-collab` 源码后，当前 Team Bots 在任务追踪与多实体协同观测上存在以下结构性缺口：

1. **执行记录分散，缺乏统一任务实体与业务状态机**：[bot-memory.ts](../../../server/bot-memory.ts)（`dataDir/bots/bots.sqlite`，当前 `BOT_MEMORY_SCHEMA_VERSION = 4`）分别维护 `bot_threads`、`bot_delegations`、`bot_dispatches` 与 `bot_trigger_runs`，彼此之间没有统一的 Task 主体、`parentTaskId` 父子拆解、`dependsOn` 前置依赖与交付物索引，也无法表达人工维护的业务推进态与阻塞原因。
2. **派发与跨 Bot 委派缺少 Task 串接**：[bot-tools.ts](../../../server/bot-tools.ts) 的 `bot_dispatch_agent` / `bot_handoff_workspace` 与 [bot-delegation.ts](../../../server/bot-delegation.ts) 的 `team_bot_delegate` 在发起执行后仅写局部记录，没有统一 `taskId` 贯穿派发、回调与验收；Bot 会话启动注入（`buildBotPromptInstructions`）也感知不到当前待办与活跃任务。
3. **Bot 调用原生 `create_agent` 存在后台属性漏抓隐患**：[bot-runtime.ts](../../../server/bot-runtime.ts) 创建 Bot 线程 Agent 时固定传入 `background: true`。根据 Paseo MCP 工具定义，未显式传 `background` 的原生 `create_agent` 子 Agent 会继承父 Agent 可见性（即同为 `background: true`）；而 [index.server.ts](../../../index.server.ts) 在 `agent.create.before`、`agent.create.after` 与 `agent.turn.after` 入口直接对 `background === true` 早退，导致 Bot 通过原生 `create_agent` 派生子 Agent 时完全绕过插件追踪。
4. **运行态终结与业务验收脱节**：关联 Agent 已经完成、报错、被中止或已归档，但 Bot 尚未回调验收或用户尚未知晓时，现有界面只能靠零散通知或逐个点进线程排查，缺乏统一“执行已停但业务仍 `in_progress`”的告警提示。
5. **缺少多 Bot 协同与根任务推进全局视图**：[bot-dock.tsx](../../../client/bot-dock.tsx)、[bot-inbox-sheet.tsx](../../../client/bot-inbox-sheet.tsx) 与 [bot-workbench-screen.tsx](../../../client/bot-workbench-screen.tsx) 仅能按单个 Bot 或扁平告警查看，无法直观呈示「用户 → Bots → Workspaces/Agents」三层关系、`Bot ↔ Bot` 动态协作热度，以及单个根任务跨 Bot 拆解、阻塞与产出物链路。

---

## 2. 已拍板产品决策（D1–D6）

1. **D1 统一结构化存储（`bots.sqlite` 本分支 `5` / 合并后目标 `v6`）**：
   - 在插件 `dataDir/bots/bots.sqlite` 中新建统一的 `bot_tasks` 及关联表（`bot_task_dependencies`、`bot_task_links`、`bot_task_deliverables`、`bot_task_events`），不在各 Bot 目录散落 Markdown 任务文件。
   - Schema 一次性覆盖 Phase 2 与 Phase 3 全部字段，并为 `bot_dispatches`、`bot_delegations`、`bot_trigger_runs` 增量补充 `task_id` 列。由于并行中的 Phase 1（`feat/thread-manual-primary`）已占用 `v5`（`bot_threads` 唯一主线程约束），合入主干后的目标版本号为 **`v6`**；本分支在尚未合入 Phase 1 前先按 `5` 实现并标注 rebase 升至 `6` 的注释，全部建表/加列操作强制 100% 幂等（基于 `CREATE TABLE/INDEX IF NOT EXISTS` 与 `PRAGMA table_info` 探测，不依赖 `currentUserVersion === 4` 硬条件），确保从 v0–v5 历史库无损平滑迁移。
   - 单个 Bot 的 Task List 为全局 `bot_tasks` 表按 `owner_bot_id` 过滤的视图，共享同一数据源与实时订阅。
2. **D2 入表门槛、MCP 工具与派发自动补建**：
   - **入表门槛**：单轮问答、纯解释或简单确认不建 Task；多步推进、有明确交付物、或需要派发 Agent / 跨 Bot 委派的任务建 Task。
   - **内置工具**：向所有托管 Bot 注入 `bot_task_list`、`bot_task_get`、`bot_task_create`、`bot_task_update`、`bot_task_link` 5 个工具。
   - **派发自动补建**：Bot 调用 `bot_dispatch_agent`、`team_bot_delegate` 或 `bot_handoff_workspace` 未显式传 `taskId` 时，系统在同事务/同执行流中自动补建关联 Task 并同步返回 `taskId`（不拦截报错卡壳）。Bot 调用 Paseo 原生 `create_agent` 时，受限于 `@getpaseo/plugin` 尚无拦截改写 MCP 返回体的 Hook，采用「受限工作区常规派发优先走 `bot_dispatch_agent`；确需原生 `create_agent`（如显式前台 `background: false` 或自定义 provider/mode）时先调 `bot_task_create` 并传入 `labels["team-collab.task-id"]` + 调整 `agent.create.after` / `agent.turn.after` 同时覆盖 `background: true` 与 `background: false` 的受管 Bot 子 Agent 放行兜底自动补建 + 明确记录 3 类盲区」的三层方案，不在文档中虚构不可达成的同步拦截能力。
3. **D3 事实态与业务态分离**：
   - 关联 `agentId`、`workspaceId`、`delegationId`、`dispatchId` 的真实执行态由服务端实时从 Paseo 运行态读取并只读映射，绝不自动覆盖业务态。
   - 业务态（`pending | in_progress | waiting | blocked | done | cancelled`）由 Bot 与人工显式维护；当业务态仍为 `in_progress`、存在执行链路、且全部活跃执行链路均已进入终态（考虑防抖宽限后），UI 标红告警提示待验收并给出快捷操作。
4. **D4 交互并存与人工介入**：
   - **双通道并存**：Bot 维护 Task 时在所属线程聊天流插入紧凑单行任务变更卡片（`team-collab-bot-task-card`，点击可展开摘要/交付物并定位至任务列表），同时侧栏/工作台 `"tasks"` Tab 实时同步刷新。
   - **完整人工管理**：用户在 UI Task List 可直接新建、编辑、改状态、填写阻塞原因/验收标准、指派给指定 Bot 或取消任务；人工新建默认以 `pending` 入表；Bot 会话开启（`agent.open.before`）自动注入确定性优先级的精简 `[Active Bot Tasks]` 摘要（硬上限 `2048 bytes`、最多 `12` 条），并提供「立即派给 Bot 执行」一键按钮发入线程启动处理。
5. **D5 Phase 3 拆分为两个双向联动视图**：
   - **全局协同拓扑图**：固定三层布局（`用户 → Bots → Workspaces/Agents`）；`Bot ↔ Bot` 仅绘制**纯动态双层连线**（活跃实线展示当前进行中/阻塞的跨 Bot 任务与委派，带数量与告警色；近 30 天历史协作淡虚线可一键开关），不做静态手配连线；已归档 Agent 折叠为 `+N` 计数徽章；点击任意节点或连线在右侧抽屉查看关联任务、原地处理 pending permission（复用 `InPlacePermissionPanel`），并一键直跳 Thread / Workspace / Agent。
   - **任务推进图**：以单个根任务（`rootTaskId`）展开横向 DAG 与 Bot 泳道，展示 `parentTaskId` 拆解、跨 Bot 流转、`dependsOn` 前置阻塞、挂载 Agent 实时状态、耗时、阻塞原因与产出物链接，并与全局协同拓扑图双向高亮联动。
6. **D6 与既有概念边界**：
   - `Thread` 是沟通容器（Task 通过 `sourceThreadId` 溯源关联，不一一绑定强制拆毁）；
   - `OpenSpec` 是仓库级规格文档（Task 可通过 `openspecRef` 引用但不替代仓库规格）；
   - `Schedule` 是定时触发器（仅在触发执行并产出具体工作项时关联 Task，不把周期配置本身混入 Task List）。

---

## 3. 分期交付范围与验收基准

| 阶段                                               | 核心交付范围                                                                                                                                                                                                                                                                                                                                                                     | 验收标准                                                                                                                                                                                                                                                                                                |
| :------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Phase 2：Bot Task List（结构化台账与双端交互）** | `shared/bot-tasks.ts` 契约与 `settings` 兼容扩展；`bots.sqlite` 幂等迁移（本分支 `v5`、合并 Phase 1 后目标 `v6`）；`BotTaskService` 与 5 个 `bot_task_*` 工具；派发/委派/交接自动补建与原生 `create_agent` Hook 兜底；事实态/业务态分离与红色漂移告警；聊天流紧凑单行卡片 + Workbench `"tasks"` 首 Tab 人工 CRUD 与「立即派给 Bot 执行」；Bot 会话 `2048 bytes` 活跃任务摘要注入 | 历史 v0–v5 库零丢数幂等升级；`parentTaskId` 改挂环检与 `root_task_id` 级联重算、Bot 写权限边界单测通过；4 条派发路径覆盖与原生 Hook（`background: true/false`）兜底单测全绿；漂移防抖告警、DAG 环拦截、上下文字节上限、原子鉴权与 iOS/Android `native-styles.test.tsx` 全绿；`npm run check:agent` 通过 |
| **Phase 3：全局协同拓扑图与任务推进图**            | `shared/bot-graph-model.ts` 纯拓扑与 Kahn 泳道布局算法；`BotGraphService` 与 `topology`/`task_flow` RPC；`client/web.ts` Web 门控 SVG 连线层 + Native 纯 RN 降级；三层全局协同拓扑图（纯动态双层 `Bot ↔ Bot` 线、30 天开关、归档 Agent 折叠）；右侧详情抽屉（含原地审批 pending permission 与跳转）；单根任务横向推进图与双向联动；Preview 虚构数据集与截图验证                  | 严格满足 `tests/host-modules.test.ts` 5 个宿主模块白名单（零新增三方图库）；不可见私有 Bot 节点与跨 Bot 边彻底裁剪；拓扑与推进图双向跳转高亮、原地审批、iOS/Android `native-styles.test.tsx` 与 `npm run preview:verify` 零错误通过                                                                     |

---

## 4. 不做清单

- **不采用**在各个 Bot 目录维护散落 `TASKS.md` 作为事实源（坚持统一结构化 SQLite）。
- **不在拓扑图中绘制**基于 `allowedDelegateBotIds` 静态配置的固定连线（`Bot ↔ Bot` 边 100% 由真实动态与历史协作记录驱动）。
- **不把** Schedule 定时触发器配置本身混入 Task List，也不替代 `openspec/` 仓库级规格管理。
- **不引入** `d3`、`reactflow`、`react-native-svg` 等第三方图形依赖（严格遵守 Paseo 插件无 `node_modules` 运行约束与 `tests/host-modules.test.ts` 校验）。
- **不强行改写** Paseo 原生 `create_agent` MCP 返回体（需等宿主扩展 Hook 能力后才可实现；本方案仅以 `agent.create.after` 做异步兜底）。
- **不把**历史 `bot_dispatches` / `bot_delegations` 批量回填生成假 Task（避免升级后出现大量历史遗留待办；近 30 天历史拓扑虚线直接聚合读取既有历史表与新 Task 表）。
- **不做**跨宿主机分布式任务事务同步（Schema 仅在链接记录中预留 `host_id` 字段以备后续联邦查询扩展）。
