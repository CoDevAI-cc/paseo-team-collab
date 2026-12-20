# Tasks: 任务与人类对话线程生命周期联动

> 本变更分 **3 个原子提交批次** 推进。当前处于 OpenSpec 评审阶段，所有任务初始均为未勾选状态，待 CTO 给出 `GO` 后按批次实施。

## Batch 1（Commit 1）：Shared 契约、Settings、SQLite 迁移与 Server 生命周期引擎

- [x] **契约与设置（`shared/`）**
  - `shared/bots.ts`：`BotThreadArchivedReasonSchema` 增 `"tasks_completed"`；`BotGuardrailsSchema` 增 `taskAutoArchiveHours`（nullable optional `0..720`）；`BotThreadSummarySchema` 增可选 `taskSummary`；新增 `resolveEffectiveTaskAutoArchiveHours` 与冷却/倒计时纯函数。
  - `shared/bot-tasks.ts`：新增 `BotThreadTaskBriefSchema`、`BotThreadAutoArchivePauseReasonSchema`、`BotThreadTaskSummarySchema`、`BotTaskThreadLifecycleStateSchema`、`BotTaskThreadBriefSchema`；`BotTaskRecordSchema` 增可选 `sourceThread` / `linkedThreads`。
  - `shared/bot-graph-model.ts`：`BotGraphTaskFlowNodeSchema` 增 `sourceThreadId` 与 `linkedThreads`（默认 `[]`）；按需调整 `computeTaskFlowCanvasLayout` 卡片高度预留。
  - `shared/settings.ts`：`TeamCollabSettingsSchema`、`DEFAULT_TEAM_COLLAB_SETTINGS` 与 `TeamCollabPoliciesSchema` 增 `botThreadTaskAutoArchiveHours`（默认 `24`，保持 `version: 1`）。
  - `shared/bot-contracts.ts` & `shared/contracts.ts`：`teamCollabBotsTaskUpdateRpc.input` 增 `sourceThreadId`（支持 `null` 显式解绑）；重导出新增类型。
- [x] **SQLite 存储与迁移（`server/bot-memory.ts`）**
  - `BOT_MEMORY_SCHEMA_VERSION` 递增为 `8`，幂等创建 `idx_bot_threads_human_auto_archive` 部分索引；`mapBotThreadRow` 识别 `"tasks_completed"`。
  - 新增 `queryThreadTaskClosures`（400-ID 分块，2-SQL 递归防环 depth `<= 6` + 内存 BFS 去 N+1）。
  - 新增 `findHumanAutoArchiveCandidateThreads`、`archiveTaskCompletedThreadsBatch`（`BEGIN IMMEDIATE` 事务内重查闭包 + CAS）、`reopenSoftArchivedThread`（保护 `idx_bot_threads_single_primary`）。
  - 新增 `listActiveDelegationsByCallerAgentId`、`hasRunningDispatchForThread`。
  - 扩展 `updateTask` 原子处理 `sourceThreadId` 绑定/改绑/解绑及旧 `bot_task_links(kind='thread')` 清理。
- [x] **运行时、任务服务、工具与图谱服务（`server/` + `index.server.ts`）**
  - `server/bot-runtime.ts`：抽出统一 `getThreadAutoArchiveBlockReason` 并扩展 `isThreadSafeToAutoArchive`（6 类护栏 + 双向委派/派发校验）；新增 `sweepTaskCompletedHumanThreads`（`throwOnError` fail-closed）与 `reopenThreadIfSoftArchived`；修复 `ensureThreadAgent` 软归档存活复核与恢复；`evaluateThreadsAndRuntimeStatus` 与 `readBrain` 注入 `taskSummary`；支持读取 `botThreadTaskAutoArchiveHours`。
  - `server/bot-task-service.ts`：新增 `setThreadReopener`；实现 `buildThreadTaskSummaryMap` 与 `buildTaskThreadBriefsMap`（双轨：判定看全量，展示 fail-closed）；在创建/更新/链接/派发/委派/Hook 入口按 5×3 策略矩阵前置鉴权并触发恢复；处理 `sourceThreadId` 改绑/解绑及跨 Bot 换主清理。
  - `server/bot-task-tools.ts`：`bot_task_update` 增 `sourceThreadId` 透传。
  - `server/bot-graph-service.ts`：`getTaskFlow` 注入 fail-closed 过滤后的 `sourceThreadId` 与 `linkedThreads`。
  - `index.server.ts`：`getPolicies()` 透传 `botThreadTaskAutoArchiveHours`；注入 `setThreadReopener`；`BotScheduler.onTick` 接入 15 分钟节流 + 重入锁的 `sweepTaskCompletedHumanThreads`；`agent.turn.before` 对非自动化且非子代理的人类续发触发恢复。
- [x] **Batch 1 单测与验收**
  - 更新/新增测试：`tests/settings-schema.test.ts`、`tests/bots-store-memory.test.ts`、`tests/bot-tasks-service.test.ts`、`tests/bot-graph-service.test.ts`、`tests/server-entry.test.ts`、`tests/bots-phase3-scheduler-guardrails.test.ts`（覆盖 `v7 -> v8` 幂等迁移、2-SQL 递归防环/超 6 层、跨 Bot 不可见后代防误关+脱敏、6 类护栏暂停、Sweep 异常 fail-closed 与 CAS、唯一主线程索引、5×3 恢复矩阵、改绑清理旧 `origin` 链接、`ensureThreadAgent` 与 `agent.turn.before` 恢复）。
  - 验收命令：`npm run check:fast` 与上述定向 Vitest 全绿。

## Batch 2（Commit 2）：工作台 UI、线程选择、任务手动改绑、设置页、图谱视图与双语 i18n

- [ ] **线程列表与工作台交互**
  - `client/thread-picker.tsx`：`rowMetaLine` 新增任务进度标（进行中计数 / 可收尾标记 / 主线程或钉选全部完成计数）。
  - `client/bot-workbench-screen.tsx`：顶栏下方新增关联任务标签条（点击聚焦 `"tasks"`）与可收尾倒计时条（含护栏暂停/关闭提示、「立即归档」「钉选保留」按钮）；归档 Modal 与 Banner 增 `"tasks_completed"` 徽章；修复 `handleSwitchToTaskThread` / `requestedThreadId` 跳转归档线程与自动恢复后无缝切回活跃态。
- [ ] **任务面板与编辑器手动改绑**
  - `client/bot-inspector-panels.tsx` & `client/bot-tasks-panel.tsx`：透传 `threads` / `archivedThreads`；任务卡片渲染关联线程标题、类型、生命周期状态（活跃/可收尾/已归档）及跳转；菜单增加「关联/改绑线程」。
  - `client/bot-task-editor-modal.tsx`：创建/编辑支持 `[不关联]` / 同 Bot 活跃线程 / 可恢复软归档线程；切换 `ownerBotId` 时按单调 `threadsSeqRef` 重拉线程；解绑显式传 `null`；选中归档线程且非终态时显示自动恢复提示。
- [ ] **设置页与 Guardrails 配置**
  - `client/settings-screen.tsx`：宿主机策略区增 `botThreadTaskAutoArchiveHours` 下拉项（关闭 / 1h / 6h / 12h / 24h / 72h / 7d）。
  - `client/bot-skills-triggers-panels.tsx`：Bot Guardrails 卡片增 `taskAutoArchiveHours` 覆盖芯片组（继承全局 / 关闭 / 6h / 24h / 72h / 7d）。
- [ ] **Task Flow 图谱与双语 i18n**
  - `client/bot-task-flow-view.tsx`：任务卡片 `pillRow` 增精简线程标（不新增独立 Thread 节点）。
  - `client/bot-graph-detail-drawer.tsx`：`task_node` 详情抽屉列关联线程列表并经 `openHostBotWorkbench` 一键跳线程。
  - `client/locales/en.json` & `client/locales/zh-CN.json`：补齐 [design.md](design.md) §6.2 全部双语 Key。
- [ ] **Batch 2 单测与验收**
  - 更新/新增测试：`tests/bots-thread-picker-ui.test.tsx`、`tests/bots-workbench-ui.test.tsx`、`tests/bot-tasks-ui.test.tsx`、`tests/bot-graph-ui.test.tsx`、`tests/native-styles.test.tsx`、`tests/sidebar-ui-i18n.test.ts`、`tests/paseo-runtime-invariants.test.ts`、`tests/host-modules.test.ts`。
  - 验收命令：`npm run check:fast` 与上述 UI 及守卫测试全绿。

## Batch 3（Commit 3）：Preview 脱敏演示、文档同步、截图评估与 PR 前置全量门禁

- [ ] **Preview 脱敏场景与截图评估**
  - `preview/showcase.ts` & `preview/host.tsx`：使用虚构 Acme Corp 数据补充可收尾线程、`"tasks_completed"` 归档线程、任务 `sourceThread` / `linkedThreads`、图谱 `linkedThreads` 及 `updateBotTask(sourceThreadId)` 交互 mock。
  - 评估 UI 变更是否影响现有 `assets/screenshots/`；若显著变化，按 `RELEASING.md` §3 通过 `scripts/capture-screenshots.mjs` 基于虚构数据重截。
- [ ] **文档同步**
  - 更新 `docs/team-bots-2026-architecture.md`、`docs/guide.md`、`docs/guide.zh-CN.md`、`README.md`、`README.zh-CN.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`（严禁在 `OVERVIEW*.md` 添加安装命令或徽章，严禁改动 `package.json` 版本号与 README 版本徽章）。
- [ ] **PR 前置全量门禁与 OpenSpec 归档**
  - 执行 `npm run check:agent`（CI 等价全量检查）。
  - 执行 `npm run preview:verify`（280px Dark/Light 侧栏 + Workbench + 图谱真浏览器 0 控制台报错、无重叠裁剪）。
  - 执行 `tests/manifest-assets.test.ts` 与 `openspec validate add-task-thread-lifecycle-link --type change --strict`。
  - PR 合并前执行 `openspec archive add-task-thread-lifecycle-link` 同步主规格至 `openspec/specs/`。
