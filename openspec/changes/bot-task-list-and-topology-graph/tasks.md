# 任务清单：Bot Task List（Phase 2）与全局协同拓扑图/任务推进图（Phase 3）

本清单将交付拆分为 **Phase 2（Bot Task List）**、**Phase 3（全局协同拓扑图与任务推进图）** 与 **PR 前置验收与归档门禁** 三个批次。全部设计与规范确认 `GO` 后再分批实施。

---

## Phase 2：Bot Task List（结构化台账、自动补建与双端交互）

- [x] **P2-T1：Shared 任务契约、设置兼容与常量定义**
  - 新增 `shared/bot-tasks.ts`：定义 `BotTaskStatusSchema`（`pending | in_progress | waiting | blocked | done | cancelled`）、`BotTaskPrioritySchema`、`BotTaskRecordSchema`、`BotTaskLinkSchema`、`BotTaskDeliverableSchema`、`BotTaskEventSchema`、`BotTaskDriftStateSchema`、`BotTaskTimelineCardDataSchema`，以及 DAG 环检测、`sortActiveTasksForPrompt`、`formatActiveBotTasksPromptBlock`（`2048 bytes` / `12` 条上限）纯函数。
  - 更新 `shared/bots.ts`：`BOT_CANONICAL_INSPECTOR_TABS` 与 `BotWorkbenchUiInspectorTabSchema` 增补 `"tasks"`（作为默认首 Tab 备选）；`BotRuntimeSummarySchema` 新增 `activeTaskCount` 与 `driftAlertTaskCount`（`.catch(0).default(0)`）。
  - 更新 `shared/settings.ts`（保持 `version: 1`）：扩展 `BotWorkbenchUiInspectorTabSchema` 支持 `"tasks"`。
  - 更新 `shared/bot-contracts.ts` 与 `shared/contracts.ts`：新增并导出 `team_collab.bots.tasks_list.request`、`team_collab.bots.task_get.request`、`team_collab.bots.task_create.request`、`team_collab.bots.task_update.request`、`team_collab.bots.task_link.request`、`team_collab.bots.task_dispatch.request` 与订阅 `team_collab.bots.tasks.events`；新增常量 `TEAM_COLLAB_TASK_ID_META_KEY` 与 `TEAM_COLLAB_BOT_TASK_TIMELINE_KIND`。

- [x] **P2-T2：`bots.sqlite` 幂等迁移与持久化方法（`server/bot-memory.ts`）**
  - 并行中的 Phase 1 已占用 `v5`（`bot_threads` 唯一主线程约束），合入主干后目标版本为 **`v6`**；本分支先行将 `BOT_MEMORY_SCHEMA_VERSION` 设为 `5` 并加注释说明“合并 Phase 1 (v5) 后 rebase 升至 `6`”，并在 `initializeSchema()` 启用 `PRAGMA journal_mode = WAL; synchronous = NORMAL; busy_timeout = 5000;`。
  - 100% 幂等创建 5 张新表（`bot_tasks`、`bot_task_dependencies`、`bot_task_links`、`bot_task_deliverables`、`bot_task_events`）及复合/部分索引，禁止依赖 `currentUserVersion === 4` 硬条件。
  - 使用 `PRAGMA table_info(...)` 幂等为 `bot_dispatches`、`bot_delegations`、`bot_trigger_runs` 增量增加 `task_id TEXT` 及辅助索引，并在 `BEGIN IMMEDIATE` 中提交 `PRAGMA user_version = ${BOT_MEMORY_SCHEMA_VERSION}`。
  - 调整 `deleteBotData(botId)`：将未终结任务软取消（`status='cancelled'`, `blocked_reason='Owner bot deleted'`），保留任务历史与跨 Bot 树不断链。
  - 实现 `BotMemoryStore` 事务级 CRUD、依赖读写、**`parentTaskId` 改挂时的环检/深度校验与同事务级联重算全部子孙节点 `root_task_id`**、链接去重绑定、交付物写入、事件审计与查询方法。

- [x] **P2-T3：统一任务域服务 `BotTaskService`（`server/bot-task-service.ts`）**
  - 实现请求级原子鉴权（`canMemberViewBot` / `canMemberEditBot` / 团队协作写权限与转派双边检查，以及 **Bot 工具写边界：仅 `owner_bot_id === liveBot.id` 或具备目标 Bot 可见/委派权的 `requester_id === "bot:" + liveBot.id` 可写**）、`parentTaskId` 与 `dependsOn` 环路/深度（`<= 6`）拦截、`root_task_id` 级联重算、显式 `null` 清空字段语义。
  - 实现分页拉取 `paseo.agents.list`（兼容 `hasMore`/`nextCursor` 与 `hasNextPage`/`endCursor`，`2s` 短期快照缓存，禁调 `timeline.refetch()`）以只读映射执行态与未满足前置依赖。
  - 实现 `in_progress` 红色漂移待验收告警判定（含 15s 空闲宽限 / 60s 运行中 `"settling"` 防抖逻辑）。
  - 实现安全向 Bot 线程写入 `team-collab-bot-task-card` 时间线卡片（检测存活状态与 `timeline.append`）、内存事件总线推送 `team_collab.bots.tasks.events`、以及 `[Active Bot Tasks]` 上下文注入构建。

- [x] **P2-T4：`bot_task_*` 内置工具与派发/委派/Hook 自动补建**
  - 新增 `server/bot-task-tools.ts`：实现 `bot_task_list`、`bot_task_get`、`bot_task_create`、`bot_task_update`、`bot_task_link`，在 `server/bot-runtime.ts` 默认向托管 Bot 注入并受 `disabledTools` 管控。
  - 更新 `server/bot-tools.ts`：`bot_dispatch_agent` 与 `bot_handoff_workspace` 支持可选 `taskId`/`taskTitle`，缺省自动补建 Task、写 `bot_dispatches.task_id` 并同步返回 `taskId`。
  - 更新 `server/bot-delegation.ts`：`team_bot_delegate` 支持可选 `taskId`/`parentTaskId`，缺省自动补建关联 Task、写 `bot_delegations.task_id` 并在委派入站信封及 `[Bot Result]` 回调透传 `Task ID`。
  - 更新 `server/bot-runtime.ts`：在 `handleAgentOpenBefore` 注入 `[Active Bot Tasks]`（`<= 2048 bytes`、`<= 12` 条）及「单轮问答不建 Task、多步/派发建 Task、受限工作区常规派发优先用 `bot_dispatch_agent`，需原生 `create_agent`（如显式前台 `background: false` 或自定义 provider/mode）时先调 `bot_task_create` 并传入 `labels["team-collab.task-id"]`」规程；在 `handleDispatchedAgentTurnAfter` / `ClosedOrArchived` 回调附带 `Task ID` 并自动将提取的 `prUrl` 写入交付物、刷新任务事实态。
  - 更新 `index.server.ts`：调整 `agent.create.before`、`agent.create.after`、`agent.turn.after`、`agent.close.after`、`agent.archive.after` 过滤顺序，识别由受管 Bot 线程调用原生 `create_agent`（覆盖 `background: true` 与 `background: false`）派生的子 Agent（按 `parentAgentId` / `labels["paseo.parent-agent-id"]`），去重后自动绑定或补建 Task（`native_create_agent_hook`），回写子 Agent `metadata["team-collab.task-id"]` 并在父线程插入任务卡片。
  - 更新 `server/bot-scheduler.ts`：定时/事件触发执行并生成交付物或派发任务时支持将 `task_id` 回写 `bot_trigger_runs.task_id`。

- [x] **P2-T5：Phase 2 服务端 RPC 与 Subscription 接线（`index.server.ts`）**
  - 注册 Phase 2 新增 6 个 RPC handler 与 `team_collab.bots.tasks.events` 推送订阅。
  - 在 `BotRuntime.buildSummary` / `listBots` 汇总每个 Bot 的 `activeTaskCount` 与 `driftAlertTaskCount`（仅对可见 Bot 统计）。

- [x] **P2-T6：Phase 2 客户端双通道 UI 与实时联动**
  - 新增 `client/bot-task-timeline-card.tsx` 并在 `index.client.tsx` 通过 `client.addTimelineRenderer` 注册（默认单行紧凑卡片、零嵌套 `<Pressable>`、展开显示详情与定位按钮）。
  - 新增 `client/bot-tasks-panel.tsx` 与 `client/bot-task-editor-modal.tsx`：接入 `BotWorkbenchScreen` 右侧 Inspector 首个 Tab `"tasks"`；支持筛选、搜索（带 `isComposing` 保护）、人工 CRUD、红色漂移待验收提示与快捷操作、以及「立即派给 Bot 执行」按钮。
  - 扩展 `client/host-registry.ts`：封装任务 RPC 调用、订阅监听与 `requestFocusBotTask` 聚焦总线，支持从聊天卡片或 `BotInboxSheet` 直达并高亮任务。
  - 同步更新 `client/locales/en.json` 与 `client/locales/zh-CN.json`（100% key 与插值对齐，无禁用黑话）。

- [x] **P2-T7：Phase 2 自动化测试**
  - 新增/扩充服务端测试：覆盖 v0/v4/Phase-1 v5 幂等 SQLite 无损迁移与降级兼容性、删除 Bot 软取消、**`parentTaskId` 改挂环检/深度校验与同事务级联重算全部子孙 `root_task_id`**、**Bot 写权限边界（禁止无关 Bot 越权修改他人任务）**、DAG `dependsOn` 环拦截、显式 `null` 清空、`bot_task_*` 权限、派发/委派/交接自动补建与去重、原生 `create_agent`（覆盖 `background: true` 与 `background: false`）Hook 兜底、漂移判定与 15s/60s 防抖、`[Active Bot Tasks]` `2048 bytes` 截断排序。
  - 扩充客户端测试：`tests/native-styles.test.tsx` 纳入 `BotTaskTimelineCard` 与 `BotTasksPanel`（iOS/Android 双平台校验）、`tests/paseo-runtime-invariants.test.ts`（Icon 白名单与 `fontSize >= 10`）、`tests/sidebar-ui-i18n.test.ts` 与 `tests/server-entry.test.ts`。

---

## Phase 3：全局协同拓扑图与任务推进图

- [ ] **P3-T1：纯逻辑图聚合与布局引擎（`shared/bot-graph-model.ts`）**
  - 实现全局三层拓扑聚合模型：固定三层（用户/触发来源 → Bots → Workspaces/Agents）、纯动态双层 `Bot ↔ Bot` 边（活跃实线含数量与严重度色 + 近 30 天历史淡虚线，严禁静态连线）及已归档 Agent 折叠算法。
  - 实现单根任务推进图（`rootTaskId`）横向 DAG + Bot 泳道布局纯函数：Kahn 拓扑分层确定列序、Bot 泳道行分配、区分父子拆解/前置依赖/跨 Bot 流转边坐标。
  - 编写纯单测验证确定性坐标无重叠、孤立/归档节点折叠、双向高亮子图筛选逻辑。

- [ ] **P3-T2：服务端图谱聚合服务与 RPC（`server/bot-graph-service.ts`、`index.server.ts`）**
  - 聚合 `bots.sqlite`（Tasks/Dependencies/Links/Events/Delegations/Dispatches/Threads）、`usage.sqlite`（Handoffs）与 Paseo 实时快照，计算 `team_collab.bots.topology.request` 与 `team_collab.bots.task_flow.request`。
  - 严格按调用成员执行 `canMemberViewBot` 裁剪，禁止暴露不可见私有 Bot 节点、边与任务标题。
  - 在 `shared/settings.ts` 新增设备偏好 `botGraphShowHistory30d`（保持 `version: 1`），在 `index.server.ts` 注册 Phase 3 两个 RPC。

- [ ] **P3-T3：Web SVG 曲线层与跨端原生降级（`client/web.ts`）**
  - 在 `client/web.ts` 内实现严格受 `Platform.OS === "web"` 门控的 `GraphEdgeSvgOverlay`（渲染贝塞尔曲线、箭头、实线/虚线与高亮态，`pointerEvents: "none"`）。
  - Native 端（iOS/Android）提供纯 RN 样式连接器降级组件，不引入任何第三方 SVG/图表依赖库。

- [ ] **P3-T4：全局协同拓扑图与右侧详情抽屉**
  - 新增 `client/bot-topology-view.tsx`：三层布局（宽屏水平三列、窄屏纵向折叠）、动态双层 `Bot ↔ Bot` 边、近 30 天历史虚线一键开关、已归档 Agent `+N` 折叠徽章与连线数量胶囊。
  - 新增 `client/bot-graph-detail-drawer.tsx`：点击节点/连线/归档徽章展示任务详情与 30 天历史协作清单；**直接复用 `client/in-place-actions.tsx` 的 `InPlacePermissionPanel` 处理关联 Agent 的 pending permission**；支持直跳 Bot Thread、Workspace 与原生 Agent。

- [ ] **P3-T5：任务推进图、图谱全屏视图与双向联动**
  - 新增 `client/bot-task-flow-view.tsx`：展示单根任务横向 DAG / Bot 泳道（支持切换纯结构树）、任务状态/漂移告警、挂载 Agent 实时状态、耗时、阻塞原因与产出物链接。
  - 新增 `client/bot-graph-screen.tsx` 并以 `TEAM_BOT_GRAPH_SCREEN_ID = "team-collab-bot-graph"` 注册至 `index.client.tsx`（含 Command Center 快捷命令），打通拓扑图与推进图双向高亮跳转及 `BotDock` / `BotWorkbenchScreen` / `TeamUsageScreen` 快捷入口。
  - 同步补充 `client/locales/en.json` 与 `client/locales/zh-CN.json`。

- [ ] **P3-T6：Phase 3 自动化测试与 Preview 沙盒数据集**
  - 扩充 `preview/showcase.ts`（仅使用虚构 Acme Corp 成员与 `mac-studio-01` / `linux-runner-eu` 数据）覆盖 Showcase Bot Tasks、30 天动态协同边与多级推进图 DAG，并经 `tests/manifest-assets.test.ts` Zod 契约校验。
  - 编写 `BotGraphService` 成员可见性裁剪、30 天历史边聚合同步/历史去重、推进图 DAG 计算单测；将 `BotGraphScreen`、`BotTopologyView`、`BotTaskFlowView`、`BotGraphDetailDrawer` 纳入 `tests/native-styles.test.tsx` iOS/Android 双端测试。

---

## PR 前置文档、视觉验收与 OpenSpec 归档门禁

- [ ] **G-1：全量自动化检查门禁**
  - 运行 `npm run check:agent`（覆盖 `typecheck`、`oxlint --deny-warnings`、`oxfmt --check`、全量 Vitest、Vite preview build、`npm pack --dry-run`），确认全部通过且无新增告警。

- [ ] **G-2：真实浏览器视觉与布局回归**
  - 更新 `scripts/capture-screenshots.mjs`（加入 Workbench `tasks` Tab、`view=bot-graph&tab=topology`、`view=bot-graph&tab=task_flow` 验证用例），运行 `npm run preview:verify` 验证 280px Dark/Light 侧栏、Workbench 与新图谱在真实 Chromium 中 0 控制台报错、无按钮遮挡、无文字截断碰撞。
  - 按需刷新 `assets/screenshots/*.png`（严禁出现任何真实工作区、私人路径或真实凭据）。

- [ ] **G-3：双语文档同步更新**
  - 同步更新 `docs/team-bots-2026-architecture.md`、`docs/guide.md`、`docs/guide.zh-CN.md`、`README.md`、`README.zh-CN.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md` 中关于 Bot Task List 与全局协同拓扑图/任务推进图的说明与架构图，确保通过 `tests/manifest-assets.test.ts`。

- [ ] **G-4：Track L / Tier 2 独立双轴审查**
  - 交付/合入前走 Track L（Tier 2）独立只读双轴审查（`Standards` + `Spec`）并逐项核验 `CODING_STANDARDS.md` 5 条人工判断准则（异步竞态与序列号保护、请求级原子鉴权、显式失败与完整分页、保留用户状态与显式 `null` 清空、280px/Workbench/图谱视觉正交）。

- [ ] **G-5：OpenSpec 归档校验**
  - Phase 2 与 Phase 3 全部任务完成并勾选 `[x]` 后，执行 `openspec archive bot-task-list-and-topology-graph`（归档至 `openspec/changes/archive/YYYY-MM-DD-bot-task-list-and-topology-graph/`），运行 `openspec validate --archived` 确认该变更验证通过。
