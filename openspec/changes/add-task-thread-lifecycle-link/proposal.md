# 提案：任务与人类对话线程生命周期联动（Task ↔ Thread Lifecycle Link）

> 本文档定义 `paseo-team-collab` 的「任务驱动人类对话线程可收尾、软归档、反向自动恢复、手动改绑及 Task Flow 关联线程补齐」变更范围与决策基线。精确契约、SQLite 迁移、全子任务树聚合算法、并发防护与状态机矩阵见 [design.md](design.md)，需求规格见 [specs/bot-task-thread-lifecycle/spec.md](specs/bot-task-thread-lifecycle/spec.md)、[specs/bot-task-management/spec.md](specs/bot-task-management/spec.md) 与 [specs/bot-collaboration-graph/spec.md](specs/bot-collaboration-graph/spec.md)，分批实施计划见 [tasks.md](tasks.md)。

---

## 1. 背景与现状缺口

核验当前工作区源码后，人类对话线程（`kind === "human"`）与 Task 之间存在 4 处缺口：

1. **已完成任务的普通线程长期滞留活跃列表**：`bot_tasks.source_thread_id` 与 `bot_task_links(kind='thread')` 仅做弱引用；现有 `sweepStaleDelegationThreads`（[bot-runtime.ts](../../../server/bot-runtime.ts)）只清理 7 天闲置的 `kind === "delegation"` 线程，任务全部终结的人类对话线程不会进入可收尾或自动软归档。
2. **软归档线程续聊或派发会误落主线程**：`BotRuntime.ensureThreadAgent`（[bot-runtime.ts](../../../server/bot-runtime.ts)）只查询活跃线程 `listThreads(bot.id)`，传入已软归档的 `requestedThreadId` 时会静默落回主线程；`agent.turn.before`（[index.server.ts](../../../index.server.ts)）也不会在用户续发消息时恢复软归档线程。
3. **任务侧缺少手动改绑与完整线程摘要**：`teamCollabBotsTaskUpdateRpc`（[bot-contracts.ts](../../../shared/bot-contracts.ts)）未开放 `sourceThreadId` 更新字段，任务创建后无法关联、改绑或解绑线程；[bot-tasks-panel.tsx](../../../client/bot-tasks-panel.tsx) 仅展示“打开线程”按钮，不显示关联线程标题、类型和归档态；[bot-workbench-screen.tsx](../../../client/bot-workbench-screen.tsx) 的 `handleSwitchToTaskThread` 跳转已归档线程时会落回主线程。
4. **任务推进图缺少线程上下文与跳转**：`BotGraphTaskFlowNode`（[bot-graph-model.ts](../../../shared/bot-graph-model.ts)）不含关联线程摘要，[bot-task-flow-view.tsx](../../../client/bot-task-flow-view.tsx) 与 [bot-graph-detail-drawer.tsx](../../../client/bot-graph-detail-drawer.tsx) 无法看到任务所属线程或一键跳回线程。

---

## 2. 已拍板 9 项产品与工程共识（D1–D9）

1. **D1 可收尾与自动软归档**：当 `kind === "human"` 线程关联的任务全部进入终态时，线程进入“可收尾（ready to archive）”状态（UI 可随时一键归档），经过静默冷却期后自动软归档。
2. **D2 长期线程永久豁免**：主线程（`isPrimary === true`）与已钉选线程（`pinnedAt != null`）永久豁免自动归档，不新增独立“保持开启”开关。
3. **D3 全子任务树完成判定**：直接关联任务（`sourceThreadId === threadId` 或存在 `kind = "thread"` link 指向 `threadId`）及其全部后代子任务（沿 `parentTaskId` 向下遍历，防环且深度上限 `<= 6`）均进入终态（`done` 或 `cancelled`），且至少关联过 1 个任务，才算可收尾；任一直接任务或后代处于非终态（`pending | in_progress | waiting | blocked`）即退出可收尾态。
4. **D4 零任务线程不参与**：从未关联过任何 Task 的普通 `human` 线程不参与自动归档，保持手动归档。
5. **D5 冷却期与安全护栏**：默认 24 小时无新活动后自动归档，起算点为 `max(全部关联任务及后代子任务的最后终态/更新时间, 线程 lastActivityAt)`；支持在宿主机全局设置与 Bot 级 guardrails 调整冷却时长或关闭自动归档（`0` 关闭）；扩展复用 `isThreadSafeToAutoArchive`，当 `running`、`waitingOn > 0`、`pendingPermissions > 0`、`requiresAttention === true`、存在双向在途委派/活跃派发或 `lastTurnAsksUser === true` 时暂停自动归档。
6. **D6 可恢复软归档**：`BotThreadArchivedReason` 新增 `"tasks_completed"`，移出活跃线程列表但保留底层 Paseo Agent，不调用底层 Agent 的硬 `archive()`。
7. **D7 反向自动恢复（Reopen）**：对非 `paseo_archived` 的软归档线程，区分 `"tasks_completed"` 与 `"user"` 明确恢复策略（详情见 [design.md](design.md) 五节 5×3 矩阵），覆盖用户续发消息、显式绑定/派发活跃任务、任务从终态重开、任务树新增/改挂活跃后代子任务。
8. **D8 工作台 UI 与手动改绑**：线程列表行展示任务进度标/可收尾标；线程顶栏展示可点击关联任务标签（直达任务详情），可收尾态展示自动归档倒计时条及「立即归档」「钉选保留」按钮；任务创建/编辑/详情支持同 Bot 权限校验下的关联/改绑/解绑；任务面板补充关联线程标题、类型与归档状态。
9. **D9 Task Flow 图谱补齐**：`BotGraphTaskFlowNode` 补全经过跨 Bot fail-closed 过滤的关联线程摘要；[bot-task-flow-view.tsx](../../../client/bot-task-flow-view.tsx) 任务卡片显示精简线程标（不新增独立 Thread 节点）；[bot-graph-detail-drawer.tsx](../../../client/bot-graph-detail-drawer.tsx) 列出关联线程并复用 `openHostBotWorkbench` 一键跳转。

---

## 3. 分批交付范围与验收基准

| 批次                                     | 核心交付范围                                                                                                                                                                                                                                                                                                                            | 验收标准                                                                                                                                             |
| :--------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Batch 1（Shared + SQLite + Server）**  | `BotThreadArchivedReason` `"tasks_completed"`、任务/线程/图谱摘要契约、`team-collab` 与 `BotGuardrails` 两级冷却配置、`bots.sqlite` `v7 -> v8` 幂等部分索引、2-SQL 递归闭包查询与跨 Bot 双轨处理、15 分钟节流 Sweep + 扩展护栏 + CAS 防竞态、`reopenSoftArchivedThread` 原子恢复、5×3 反向恢复矩阵、手动改绑/解绑及旧 `origin` 链接清理 | `npm run check:fast` 通过；SQLite 升级、2-SQL 去 N+1、跨 Bot 脱敏与防误关、6 类护栏、CAS 与唯一主线程索引、5×3 恢复矩阵单测全绿                      |
| **Batch 2（Client UI + i18n）**          | 线程选择器进度标、工作台顶栏关联任务标签与可收尾倒计时条、归档原因徽章与归档线程跳转修复、任务面板关联线程信息条、任务编辑器关联/改绑/解绑线程选择器、宿主机设置与 Bot Guardrails 冷却配置项、Task Flow 任务卡片精简线程标与详情抽屉一键跳线程、中英双语 i18n                                                                           | `npm run check:fast` 通过；线程列表/工作台/任务/图谱 UI 单测以及 `native-styles`、`sidebar-ui-i18n`、`paseo-runtime-invariants`、`host-modules` 全绿 |
| **Batch 3（Preview + Docs + 门禁收尾）** | `preview/showcase.ts` 与 `preview/host.tsx` 脱敏场景补齐、截图变更评估（严格基于虚构 Acme Corp 数据）、架构文档与双语用户指南/README/OVERVIEW 同步、PR 前置全量门禁与 `openspec archive`                                                                                                                                                | `npm run check:agent`、`npm run preview:verify`（Dark/Light 0 控制台报错）、`tests/manifest-assets.test.ts`、`openspec validate --strict` 全绿       |

---

## 4. 不做清单

- **不新增**独立“保持开启”线程开关（主线程与已钉选线程永久豁免已覆盖需求）。
- **不对**从未关联过 Task 的普通 `human` 线程执行自动归档。
- **不调用**底层 Paseo Agent 的硬 `archive()`（仅可恢复软归档）。
- **不在** `bot_threads` 冗余持久化 `tasks_settled_at` 列（动态从任务表聚合推导，避免跨 Bot 改挂与软取消状态漂移）。
- **不升级** `team-collab`、`team-bots`、`sidebar-device-prefs` 设置 Schema 的 `version: 1`，不改动 `package.json` 版本号与 README 版本徽章。
- **不在** Task Flow 图谱中新增独立 Thread 节点或新边类型（仅在任务卡片展示精简线程标、在抽屉列出关联线程并支持跳转）。
- **不做**跨宿主机分布式任务-线程自动归档联动。
