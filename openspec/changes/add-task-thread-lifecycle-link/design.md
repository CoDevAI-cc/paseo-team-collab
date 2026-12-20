# 技术设计：任务与人类对话线程生命周期联动

本文档定义 `paseo-team-collab` 实现任务驱动人类对话线程可收尾、软归档、反向自动恢复、任务手动改绑线程及 Task Flow 关联线程补齐的模块边界、数据契约、SQLite 迁移、算法、并发策略、UI 改动与边界测试矩阵。

---

## 一、分层模块清单与依赖方向

所有模块继续满足 `tests/host-modules.test.ts`、`tests/paseo-runtime-invariants.test.ts`、`tests/native-styles.test.tsx` 与 `tests/sidebar-ui-i18n.test.ts` 约束（相对导入带 `.js`/`.json` 后缀，零新增三方运行时依赖，UI 文本全部走 `useTeamCollabTranslation()`）。

| 模块路径                                                                                                                                                    | 层级    | 职责说明                                                                                                                                                                                                                                                                                                                                                                                                                             |
| :---------------------------------------------------------------------------------------------------------------------------------------------------------- | :------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [shared/bots.ts](../../../shared/bots.ts)                                                                                                                   | Shared  | `BotThreadArchivedReasonSchema` 增加 `"tasks_completed"`；`BotGuardrailsSchema` 增加 `taskAutoArchiveHours`；`BotThreadSummarySchema` 增加可选 `taskSummary`；导出 `resolveEffectiveTaskAutoArchiveHours` 与冷却/倒计时纯函数                                                                                                                                                                                                        |
| [shared/bot-tasks.ts](../../../shared/bot-tasks.ts)                                                                                                         | Shared  | 新增 `BotThreadTaskBriefSchema`、`BotThreadAutoArchivePauseReasonSchema`、`BotThreadTaskSummarySchema`、`BotTaskThreadLifecycleStateSchema`、`BotTaskThreadBriefSchema`；`BotTaskRecordSchema` 增加可选 `sourceThread` / `linkedThreads`                                                                                                                                                                                             |
| [shared/bot-graph-model.ts](../../../shared/bot-graph-model.ts)                                                                                             | Shared  | `BotGraphTaskFlowNodeSchema` 增加 `sourceThreadId?: string                                                                                                                                                                                                                                                                                                                                                                           | null`与`linkedThreads: BotTaskThreadBrief[]`（默认 `[]`）；按需核验/微调 `computeTaskFlowCanvasLayout` 卡片高度 |
| [shared/settings.ts](../../../shared/settings.ts)                                                                                                           | Shared  | `TeamCollabSettingsSchema`、`DEFAULT_TEAM_COLLAB_SETTINGS` 与 `TeamCollabPoliciesSchema` 增加 `botThreadTaskAutoArchiveHours`（保持 `version: 1`）                                                                                                                                                                                                                                                                                   |
| [shared/bot-contracts.ts](../../../shared/bot-contracts.ts) & [shared/contracts.ts](../../../shared/contracts.ts)                                           | Shared  | `teamCollabBotsTaskUpdateRpc.input` 新增 `sourceThreadId`（支持 `null` 显式解绑）；重导出新增类型与 Schema                                                                                                                                                                                                                                                                                                                           |
| [server/bot-memory.ts](../../../server/bot-memory.ts)                                                                                                       | Server  | `BOT_MEMORY_SCHEMA_VERSION` 升至 `8`；新增部分索引 `idx_bot_threads_human_auto_archive`；`mapBotThreadRow` 识别 `"tasks_completed"`；新增 `queryThreadTaskClosures`、`findHumanAutoArchiveCandidateThreads`、`archiveTaskCompletedThreadsBatch`、`reopenSoftArchivedThread`、`listActiveDelegationsByCallerAgentId`、`hasRunningDispatchForThread`；扩展 `updateTask` 原子同步 `source_thread_id` 与 `bot_task_links(kind='thread')` |
| [server/bot-runtime.ts](../../../server/bot-runtime.ts)                                                                                                     | Server  | 统一 `getThreadAutoArchiveBlockReason` 并扩展 `isThreadSafeToAutoArchive`；新增 `sweepTaskCompletedHumanThreads` 与 `reopenThreadIfSoftArchived`；修复 `ensureThreadAgent` 软归档恢复与存活复核；`evaluateThreadsAndRuntimeStatus` 与 `readBrain` 注入 `taskSummary`；支持 `getDefaultTaskAutoArchiveHours` 回调                                                                                                                     |
| [server/bot-task-service.ts](../../../server/bot-task-service.ts)                                                                                           | Server  | 新增 `setThreadReopener` 回调注入；新增闭包聚合与脱敏 `buildThreadTaskSummaryMap`、`buildTaskThreadBriefsMap`；在任务创建/更新/链接/派发/委派/Hook 入口校验权限并触发反向恢复；`updateTaskForMember` / `updateTaskForBotTool` 支持 `sourceThreadId` 改绑/解绑与跨 Bot 清理                                                                                                                                                           |
| [server/bot-task-tools.ts](../../../server/bot-task-tools.ts)                                                                                               | Server  | `bot_task_update` 输入增加 `sourceThreadId`（nullable optional），透传 `updateTaskForBotTool`                                                                                                                                                                                                                                                                                                                                        |
| [server/bot-graph-service.ts](../../../server/bot-graph-service.ts)                                                                                         | Server  | `getTaskFlow` 调用 `buildTaskThreadBriefsMap` 注入 `sourceThreadId` 与 `linkedThreads`，对不可见 Bot / 无有效 tombstone 已删 Bot 执行 fail-closed 过滤                                                                                                                                                                                                                                                                               |
| [index.server.ts](../../../index.server.ts)                                                                                                                 | Server  | `getPolicies()` 透传 `botThreadTaskAutoArchiveHours`；注入 `botTaskService.setThreadReopener(...)`；`BotScheduler.onTick` 挂载 15 分钟节流 + 重入锁的 `sweepTaskCompletedHumanThreads`；`agent.turn.before` 对非自动化且非子代理的人类续发消息触发软归档线程恢复                                                                                                                                                                     |
| [client/thread-picker.tsx](../../../client/thread-picker.tsx)                                                                                               | Client  | 线程列表行 `rowMetaLine` 显示任务进度标与「可收尾」标记                                                                                                                                                                                                                                                                                                                                                                              |
| [client/bot-workbench-screen.tsx](../../../client/bot-workbench-screen.tsx)                                                                                 | Client  | 顶栏下方新增关联任务标签条与可收尾倒计时条（「立即归档」「钉选保留」）；归档列表与预览 Banner 支持 `"tasks_completed"` 徽章；修复归档线程跳转及自动恢复后无缝切回活跃态                                                                                                                                                                                                                                                              |
| [client/bot-inspector-panels.tsx](../../../client/bot-inspector-panels.tsx) & [client/bot-tasks-panel.tsx](../../../client/bot-tasks-panel.tsx)             | Client  | 透传 `threads` / `archivedThreads`；任务卡片展示关联线程标题、类型、生命周期状态并支持直达；菜单增加「关联/改绑线程」                                                                                                                                                                                                                                                                                                                |
| [client/bot-task-editor-modal.tsx](../../../client/bot-task-editor-modal.tsx)                                                                               | Client  | 创建/编辑模式增加线程选择器（`[不关联]` / 活跃线程 / 可恢复软归档线程）；切换 `ownerBotId` 时按单调请求序号重置拉取目标 Bot 线程；解绑显式传 `null`；选中已归档线程且任务非终态时展示自动恢复提示                                                                                                                                                                                                                                    |
| [client/settings-screen.tsx](../../../client/settings-screen.tsx) & [client/bot-skills-triggers-panels.tsx](../../../client/bot-skills-triggers-panels.tsx) | Client  | 宿主机全局策略增加 `botThreadTaskAutoArchiveHours` 下拉项；Bot Guardrails 卡片增加 `taskAutoArchiveHours` 覆盖选项组                                                                                                                                                                                                                                                                                                                 |
| [client/bot-task-flow-view.tsx](../../../client/bot-task-flow-view.tsx) & [client/bot-graph-detail-drawer.tsx](../../../client/bot-graph-detail-drawer.tsx) | Client  | 任务卡片 `pillRow` 展示精简线程标（不新增 Thread 节点）；详情抽屉列出关联线程并复用 `openHostBotWorkbench` 一键跳转                                                                                                                                                                                                                                                                                                                  |
| [client/locales/en.json](../../../client/locales/en.json) & [client/locales/zh-CN.json](../../../client/locales/zh-CN.json)                                 | Client  | 补充中英双语翻译 Key                                                                                                                                                                                                                                                                                                                                                                                                                 |
| [preview/showcase.ts](../../../preview/showcase.ts) & [preview/host.tsx](../../../preview/host.tsx)                                                         | Preview | 补充虚构 Acme Corp 可收尾线程、`"tasks_completed"` 已归档线程、任务 `sourceThread` / `linkedThreads` 与图谱线程数据                                                                                                                                                                                                                                                                                                                  |

**依赖解耦**：`BotTaskService` 与 `BotRuntime` 之间不引入双向类引用，沿用 [index.server.ts](../../../index.server.ts) 既有 `botTaskService.setDispatchSender(...)` 模式，新增 `botTaskService.setThreadReopener(...)` 回调，由 `BotRuntime` 完成底层 Agent 存活检查与原子恢复。

---

## 二、数据契约、设置兼容与 SQLite 迁移设计

### 2.1 新增与扩展 Zod 契约

1. **`BotThreadArchivedReasonSchema`**（[shared/bots.ts](../../../shared/bots.ts)）：
   - 改为 `z.enum(["user", "paseo_archived", "auto_stale", "tasks_completed"])`。
   - `BotThreadSummarySchema.archivedReason` 已有 `.nullable().optional().catch("user")`，旧客户端遇到新枚举值会自动降级到 `"user"`，不破坏解析。
2. **`BotThreadTaskBriefSchema` & `BotThreadAutoArchivePauseReasonSchema` & `BotThreadTaskSummarySchema`**（[shared/bot-tasks.ts](../../../shared/bot-tasks.ts)）：
   - `BotThreadTaskBriefSchema`：`{ taskId, title, status, ownerBotId, isDirect }`（仅放对当前查看者可见的直接关联任务，上限 8 条）。
   - `BotThreadAutoArchivePauseReasonSchema`：`z.enum(["running", "waiting_on", "pending_permission", "requires_attention", "active_delegation", "asks_user"])`。
   - `BotThreadTaskSummarySchema`（挂在 `BotThreadSummarySchema.taskSummary?: BotThreadTaskSummary | null`）：
     - `totalCount` / `activeCount` / `terminalCount`：全闭包权威计数（整数，不含任何敏感字段）；
     - `allTasksTerminal`：`totalCount > 0 && activeCount === 0`；
     - `readyToArchive`：`!archivedAt && kind === "human" && !isPrimary && !pinnedAt && allTasksTerminal`；
     - `cooldownBaseAt`：ISO 字符串或 `null`（`max(lastTaskActivityAt, thread.lastActivityAt)`）；
     - `cooldownHours`：非负整数（`0` 表示关闭自动归档）；
     - `autoArchiveAt`：ISO 字符串或 `null`（仅 `readyToArchive && cooldownHours > 0` 时有值）；
     - `autoArchivePausedReason`：`BotThreadAutoArchivePauseReason | null`（仅 `readyToArchive` 时评估护栏返回原因）；
     - `directTasks`：`BotThreadTaskBrief[]`（经 `isTaskVisibleToMember` 过滤，上限 8 条）。
3. **`BotTaskThreadLifecycleStateSchema` & `BotTaskThreadBriefSchema`**（[shared/bot-tasks.ts](../../../shared/bot-tasks.ts)）：
   - `BotTaskThreadLifecycleStateSchema`：`z.enum(["active", "ready_to_archive", "archived"])`。
   - `BotTaskThreadBriefSchema`（供 `BotTaskRecord` 和 `BotGraphTaskFlowNode` 复用）：
     `{ threadId, botId, title, kind, isPrimary, pinned, lifecycleState, archivedAt, archivedReason, autoArchiveAt, relation: "source" | "link" }`。
   - `BotTaskRecordSchema` 新增可选 `sourceThread?: BotTaskThreadBrief | null` 与 `linkedThreads?: BotTaskThreadBrief[]`（默认省略/空数组，兼容既有历史快照与 fixture）。
4. **`BotGraphTaskFlowNodeSchema`**（[shared/bot-graph-model.ts](../../../shared/bot-graph-model.ts)）：
   - 新增 `sourceThreadId: z.string().trim().max(128).nullable().optional()`（对齐 `BotTaskRecordSchema.sourceThreadId`）与 `linkedThreads: z.array(BotTaskThreadBriefSchema).optional()`（保持 `.optional()` 以确保 Batch 1 期间 `preview/showcase.ts` 通过 `tsc -p preview/tsconfig.json --noEmit`；服务端 `getTaskFlow` 始终填充数组）。
5. **RPC 与 Tool 扩展**：
   - `teamCollabBotsTaskUpdateRpc.input`（[shared/bot-contracts.ts](../../../shared/bot-contracts.ts)）与 `bot_task_update`（[server/bot-task-tools.ts](../../../server/bot-task-tools.ts)）新增 `sourceThreadId: z.string().trim().min(1).max(128).nullable().optional()`：
     - 省略（`undefined`）：保持原绑定不变；
     - `null`：显式解绑，同步清除旧 `oldThreadId` 的 `bot_task_links(kind='thread')`；
     - 非空字符串：校验目标线程存在、归属目标 `ownerBotId` 且非 `paseo_archived`；在同一 SQLite 事务内更新 `bot_tasks.source_thread_id`、删除旧 `oldThreadId` 对应的 `bot_task_links(kind='thread')`（若旧链接存在），并为新线程写入 `relation='origin'` 链接，避免旧线程残留绑定导致误算或误恢复；
     - 若同时变更 `ownerBotId` 且未传 `sourceThreadId`，旧 `sourceThreadId` 不属于新 `ownerBotId` 时自动清空为 `NULL` 并删除对应旧 `bot_task_links(kind='thread')`。
   - **`linkTask(kind="thread")` 对称前置校验**：`linkTaskForMember` 与 `linkTaskForBotTool` 在 `kind === "thread"` 时，必须前置校验目标线程存在、目标线程所属 `threadBot` 对当前成员/Bot 可访问且可写（`canMemberViewBot` + `canMemberWriteBot` / `canBotAccessTargetBot`），防止跨成员越权绑定不可见私有 Bot 线程；当任务为活跃态且显式绑定 `"paseo_archived"` 线程时拒绝报错（与 E2 行为对称）。
   - **不新增独立 RPC**：顶栏「立即归档」与「钉选保留」直接复用 `team_collab.bots.thread_update.request`。

### 2.2 设置向后兼容方案（两级覆盖，全保留 `version: 1`）

| 作用域         | 所在 Schema（保持 `version: 1`）                  | 字段定义                                                                                   | 语义                                                                                                                                                                  |
| :------------- | :------------------------------------------------ | :----------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 宿主机全局默认 | `TeamCollabSettingsSchema`（`id: "team-collab"`） | `botThreadTaskAutoArchiveHours: z.number().int().min(0).max(720).catch(24).default(24)`    | 默认 24h；`0` 关闭；上限 720h（30 天）。同步在 `DEFAULT_TEAM_COLLAB_SETTINGS` 设 `24`，`TeamCollabPoliciesSchema` 加可选字段并经 `index.server.ts:getPolicies()` 透传 |
| Bot 级可选覆盖 | `BotGuardrailsSchema`（位于 `team-bots`）         | `taskAutoArchiveHours: z.number().int().min(0).max(720).nullable().catch(null).optional()` | `null` / `undefined` 继承全局；`0` 单独关闭该 Bot；`1..720` 覆盖该 Bot 冷却时长；传 `null` 显式清除覆盖                                                               |

纯函数 `resolveEffectiveTaskAutoArchiveHours(guardrails, hostDefaultHours)` 置于 [shared/bots.ts](../../../shared/bots.ts)：若 `typeof guardrails.taskAutoArchiveHours === "number"` 返回该值（经 `0..720` 钳制），否则返回 `hostDefaultHours`（非法值回落 `24`）。

### 2.3 SQLite 迁移设计（`BOT_MEMORY_SCHEMA_VERSION: 7 -> 8`）

- **不新增 `bot_threads` 或 `bot_tasks` 表列**：
  - 放弃在 `bot_threads` 物化 `tasks_settled_at` 列的方案，原因：跨 Bot 任务改挂、`parentTaskId` 重挂、`deleteBotData` 软取消任务及动态修改冷却配置都会让冗余时间戳失真；动态从任务表按索引递归推导可将事实源收敛为唯一一份，且零历史列回填风险。
- **幂等新增部分索引**：

```sql
CREATE INDEX IF NOT EXISTS idx_bot_threads_human_auto_archive
  ON bot_threads(bot_id, last_activity_at ASC)
  WHERE archived_at IS NULL AND is_primary = 0 AND pinned_at IS NULL AND kind = 'human';
```

- **同步改动**：
  - `BOT_MEMORY_SCHEMA_VERSION` 由 `7` 递增至 `8`（[server/bot-memory.ts](../../../server/bot-memory.ts)），无破坏性变更，沿用 `CREATE INDEX IF NOT EXISTS` 幂等执行。
  - `mapBotThreadRow` 新增 `row.archived_reason === "tasks_completed"` 识别分支。
  - 扩展 `archiveThreadsBatch` 支持 `"tasks_completed"`，并新增专用 CAS 批量软归档方法 `archiveTaskCompletedThreadsBatch` 与原子恢复方法 `reopenSoftArchivedThread`。
- **升级首次 Sweep 行为说明**：
  - 老库中若存在“非主线程、未钉选、关联任务已全部终态且静默超过 24h”的历史 `human` 线程，插件升级后的首次定时 Sweep 会将其软归档为 `"tasks_completed"`（单次批上限 200，保留底层 Agent，支持随时恢复或续发消息恢复）。若团队不希望存量立即归档，可在设置中将 `botThreadTaskAutoArchiveHours` 调大或临时设为 `0`。

---

## 三、全子任务树完成判定、去 N+1 批查询与跨 Bot 隐私双轨处理

### 3.1 2-SQL 批查询闭包算法（`BotMemoryStore.queryThreadTaskClosures`）

入参 `threadIds: readonly string[]` 按 **400 ID/批** 分块（避免超出 SQLite `SQLITE_MAX_VARIABLE_NUMBER`），每批最多执行 **2 条索引 SQL**，零 N+1：

1. **SQL 1（直接关联映射）**：命中 `idx_bot_tasks_thread` 与 `idx_bot_task_links_target`：
   ```sql
   SELECT DISTINCT source_thread_id AS thread_id, task_id
   FROM bot_tasks
   WHERE source_thread_id IN (?, ...)
   UNION
   SELECT DISTINCT l.target_id AS thread_id, l.task_id
   FROM bot_task_links l
   WHERE l.kind = 'thread' AND l.target_id IN (?, ...)
   ```
   若本批直接关联结果为空，立即返回空 Map，**跳过 SQL 2**。
2. **SQL 2（递归展开后代子任务）**：命中 `idx_bot_tasks_parent`，`UNION` 原生去重防环，不依赖冗余 `root_task_id`：
   ```sql
   WITH RECURSIVE
     seed(task_id) AS (VALUES (?), (?)),
     tree(task_id, depth) AS (
       SELECT task_id, 0 FROM seed
       UNION
       SELECT c.task_id, tree.depth + 1
       FROM bot_tasks c
       INNER JOIN tree ON c.parent_task_id = tree.task_id
       WHERE tree.depth < 6
     )
   SELECT DISTINCT t.*
   FROM tree
   INNER JOIN bot_tasks t ON t.task_id = tree.task_id
   ```
   若 `seed` 任务数超过 400，同样按 400 分块执行并合并至内存 `tasksById` Map（同时构建 `childrenByParentId` 邻接表）。
3. **内存 BFS 汇总**（每线程单遍遍历）：
   - 以 `directTaskIds` 为起点沿 `childrenByParentId` 向下 BFS，使用 `visited` 集合防环、`depth <= BOT_TASK_MAX_TREE_DEPTH (6)` 且 `maxVisited = 2000`。
   - 一次遍历计算：`totalCount`、`activeCount`（`pending | in_progress | waiting | blocked`）、`terminalCount`（`done | cancelled`）、`lastTaskActivityAt = max(completedAt ?? updatedAt, updatedAt)`、`directTaskRows`。

### 3.2 完成判定、冷却起算点与零任务规则

- **零任务线程**：`totalCount === 0` 时，`allTasksTerminal = false`、`readyToArchive = false`、`cooldownBaseAt = null`、`autoArchiveAt = null`。
- **至少 1 个任务**：
  - `allTasksTerminal = totalCount > 0 && activeCount === 0`。只要任意直接任务或任意后代子任务为非终态，立即退出可收尾态。
  - `readyToArchive = !thread.archivedAt && resolveBotThreadKind(thread) === "human" && !thread.isPrimary && !thread.pinnedAt && allTasksTerminal`。
  - `cooldownBaseAt = maxIso(lastTaskActivityAt, thread.lastActivityAt)`。
  - `autoArchiveAt = readyToArchive && cooldownHours > 0 ? addHoursIso(cooldownBaseAt, cooldownHours) : null`。

### 3.3 跨 Bot 不可见后代的双轨处理

| 维度                                     | 处理规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 原因                                                                                    |
| :--------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- |
| **服务端完成判定**                       | `totalCount`、`activeCount`、`terminalCount`、`allTasksTerminal`、`readyToArchive`、`cooldownBaseAt`、`autoArchiveAt` 一律基于闭包内**全部真实任务状态**计算，不做成员可见性过滤                                                                                                                                                                                                                                                                                                                                                             | 防止其他成员私有 Bot 的子任务仍在运行时，因当前视角看不见而误将线程判为可收尾并自动归档 |
| **UI 与 RPC 展示（脱敏 / fail-closed）** | 1. `directTasks` 经 `isTaskVisibleToMember`（`canMemberViewBot` + `bot_tombstones`）过滤，上限 8 条，绝不返回不可见任务的 `taskId`、`title`、`ownerBotId`。<br>2. 若可见直接任务已全部终态但存在不可见活跃后代，`readyToArchive` 为 `false` 且 `activeCount > 0`，UI 仅渲染中性文案（“子任务进行中”），不泄露任何私有 Bot 名或任务标题。<br>3. `BotTaskRecord.sourceThread` / `linkedThreads` 与 `BotGraphTaskFlowNode.linkedThreads` 按 `thread.botId` 执行 fail-closed 过滤（不可见 Bot 或无有效可见 tombstone 的已删 Bot 线程直接省略）。 | 杜绝共享宿主机场景下越权泄露其他成员私有 Bot 或私有任务信息                             |

---

## 四、冷却期、Sweep 调度、护栏扩展与并发竞态

### 4.1 复用既有定时 Sweep（不另起 `setInterval`）

- 挂载点：[index.server.ts](../../../index.server.ts) 中既有 `BotScheduler.onTick`（每 60s 触发），与 `sweepStaleDelegationThreads` 并列调用 `botRuntime.sweepTaskCompletedHumanThreads(paseo, nowMs)`。
- 节流间隔：`TASK_COMPLETED_SWEEP_INTERVAL_MS = 15 * 60_000`（15 分钟；适配最小 1h 冷却时长，空载查询部分索引仅 < 1ms）。
- 重入保护：`let taskCompletedSweepInFlight = false`，`try { ... } finally { taskCompletedSweepInFlight = false; }`，防止慢速 `agents.list` 导致多轮并发叠跑。
- API 失败 fail-closed：若 `paseo?.agents?.list` 不可用或 `fetchLiveAgentStatusMap` 抛错（需与“正常返回空列表”区分，建议给 `fetchLiveAgentStatusMap` 增加可选 `{ throwOnError: true }` 供 Sweep 使用），本轮 Sweep 立即放弃归档并记录 warn 日志。

### 4.2 扩展 `isThreadSafeToAutoArchive` 与 `getThreadAutoArchiveBlockReason`

在 [server/bot-runtime.ts](../../../server/bot-runtime.ts) 封装统一方法 `getThreadAutoArchiveBlockReason(thread, liveStates, options?: { respectPin?: boolean; respectAsksUser?: boolean }): BotThreadAutoArchivePauseReason | "exempt" | null`：

1. **永久豁免**（返回 `"exempt"`）：`thread.archivedAt != null`、`thread.isPrimary === true`、`respectPin !== false && thread.pinnedAt != null`。
2. **在途委派与派发（双向校验）**（返回 `"active_delegation"`）：
   - 入向：`memoryStore.listActiveDelegationsByBotAgentId(thread.agentId).length > 0`；
   - 出向：`memoryStore.listActiveDelegationsByCallerAgentId(thread.agentId).length > 0`（防止人类线程发起委派后子 Bot 仍在跑时被关掉）；
   - 派发：`memoryStore.hasRunningDispatchForThread(thread.threadId)`（`bot_dispatches` 中 `source_thread_id = ? AND status = 'running'`）。
3. **实时 Agent 状态护栏**（命中任一即暂停）：
   - `(st.pendingPermissions ?? 0) > 0` → `"pending_permission"`；
   - `st.requiresAttention === true` → `"requires_attention"`；
   - `st.status === "running"` → `"running"`；
   - `Math.max(st.waitingOn ?? 0, st.localWaitingOn ?? 0, st.backgroundWorkCount ?? 0) > 0` → `"waiting_on"`；
   - 若 `st.archivedAt != null`：不纳入 `"tasks_completed"` 归档，改为走既有 `handleManagedAgentArchived(thread.agentId, st.archivedAt)` 标记 `"paseo_archived"`。
4. **反问用户护栏**（仅在 `respectAsksUser !== false` 时启用，用于任务驱动自动归档）：
   - `thread.lastTurnAsksUser === true || thread.lastTurnStopKind === "asks_user"` → `"asks_user"`。

`isThreadSafeToAutoArchive` 直接委托该方法判断是否返回 `null`，`sweepTaskCompletedHumanThreads` 与 `evaluateThreadsAndRuntimeStatus` 共享同一判断源，确保 UI 展示的暂停原因与 Sweep 实际行为 100% 一致。

### 4.3 并发竞态防护与 `idx_bot_threads_single_primary` 唯一索引保障

1. **乐观锁 CAS + 事务内闭包与冷却截止时间重验**：
   `BotMemoryStore.archiveTaskCompletedThreadsBatch` 在 `BEGIN IMMEDIATE` 事务内对每条候选线程执行：
   - 重新批量查询闭包并核验 `totalCount > 0 && activeCount === 0`（防止 `fetchLiveAgentStatusMap` 等待窗口内刚新建或重开任务引发 TOCTOU 误归档）；
   - 重新计算 `cooldownBaseAt = maxIso(lastTaskActivityAt, row.last_activity_at)`，并重验 `cooldownHours > 0 && nowMs >= Date.parse(cooldownBaseAt) + cooldownHours * 3_600_000`（防止等待 `agents.list` 期间已完成任务更新 `updated_at`/`completed_at` 或刚绑定新完成任务导致冷却推迟却被提前误归档）；
   - 执行条件更新：
     ```sql
     UPDATE bot_threads
     SET archived_at = ?, archived_reason = 'tasks_completed', is_primary = 0
     WHERE thread_id = ?
       AND bot_id = ?
       AND archived_at IS NULL
       AND is_primary = 0
       AND pinned_at IS NULL
       AND kind = 'human'
       AND last_activity_at = ?
     ```
     若 `changes === 0`（等待期间用户续发消息、钉选、设为主线程或已归档），直接跳过不报错。
   - 仅更新 SQLite 软归档字段，**绝不调用** `paseo.agents.ref(agentId).archive()`。
   - 归档成功后写入审计事件 `bot.thread.auto_archived_tasks_completed`（含 `threadId`、`cooldownHours`、`cooldownBaseAt`）。
2. **`idx_bot_threads_single_primary` 唯一索引保障**：
   - 自动归档永久排除 `is_primary = 1`，永不触碰主线程槽位。
   - 顶栏「立即归档」走既有 `archiveThreadWithPrimaryFallback`（同事务先置 `is_primary = 0` 再提拔 fallback）。
   - 手动批量归档沿用 `archiveThreadsBatch`（拒绝主线程）。
   - 反向恢复新增 `BotMemoryStore.reopenSoftArchivedThread(threadId, { timestamp, allowedReasons })`（`BEGIN IMMEDIATE` 事务）：
     - 先执行 `UPDATE bot_threads SET archived_at = NULL, archived_reason = NULL, delegation_settled_at = NULL, last_activity_at = ? WHERE thread_id = ? AND archived_at IS NOT NULL AND archived_reason IN (...)`（保持 `is_primary = 0`，绝不碰撞唯一索引）；
     - 仅当 `changes === 1` 时，若该 `bot_id` 当前不存在活跃 `is_primary = 1` 的线程且本线程 `kind === 'human'`，同事务内将该线程提升为 `is_primary = 1` 并返回 `{ thread, promotedToPrimary: true }`，由 `BotRuntime` 调用 `syncBotPrimaryAgentId`。

---

## 五、反向自动恢复（Reopen）状态机与边界策略

### 5.1 触发事件 × 归档原因策略矩阵

| 触发事件                              | 涉及入口                                                                                                                                                                                                        | `tasks_completed` | `user`                               | `paseo_archived`                                                                         | 理由与边界                                                                                                                                                                                                       |
| :------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------- | :----------------------------------- | :--------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **E1 用户续发消息**                   | `BotRuntime.sendMessage(threadId)`、`index.server.ts:agent.turn.before`（`!isAutomatedSend && !isChildSubagent`）                                                                                               | 自动恢复          | 自动恢复                             | **禁止恢复**                                                                             | 用户主动往该线程发消息即明确续聊意图；`sendMessage` 对 `paseo_archived` 抛错提示开新线程，`agent.turn.before` 忽略                                                                                               |
| **E2 绑定/创建/派发活跃任务到该线程** | `createTaskForMember/BotTool`、`updateTaskForMember/BotTool(sourceThreadId)`、`linkTaskForMember/BotTool(kind='thread')`、`dispatchTaskToBot`、`ensureTaskForDispatch/Handoff`、`captureNativeCreateAgentChild` | 自动恢复          | **显式指定时自动恢复**（隐式不适用） | 显式报错拒绝；`dispatchTaskToBot` 隐式沿用旧 `sourceThreadId` 时回落活跃主线程并更新链接 | 若绑定目标任务本身已处于终态（`done`/`cancelled`），`tasks_completed` 与 `user` **均不恢复**（补录历史记录不唤醒旧线程）                                                                                         |
| **E3 关联任务从终态重开为非终态**     | `updateTaskForMember/BotTool`（`isBotTaskTerminalStatus(prev) && isBotTaskActiveStatus(next)`）                                                                                                                 | 自动恢复          | **不自动恢复**                       | 禁止恢复                                                                                 | 沿 `parentTaskId` 向上追溯自身及全部祖先（防环，depth `<= 6`）。`tasks_completed` 的归档前提失效故自动撤销；`user` 为人工主动归档/rollover，后台不得擅自弹回旧线程，由任务卡提示并提供「立即派给 Bot 执行」走 E2 |
| **E4 任务树新增/改挂活跃后代子任务**  | `createTaskForMember/BotTool(parentTaskId)`、`ensureTaskForDelegation(parentTaskId)`、`updateTaskForMember/BotTool(parentTaskId)`（目标任务为非终态）                                                           | 自动恢复          | **不自动恢复**                       | 禁止恢复                                                                                 | 同 E3，沿 `parentTaskId` 向上追溯祖先找关联线程；若子任务自身同时显式指定了 `sourceThreadId` 指向某 `user` 归档线程，则按 E2 恢复                                                                                |
| **E5 后台自动化回调**                 | `agent.turn.before`（`isAutomatedSend === true`）                                                                                                                                                               | 不恢复            | 不恢复                               | 禁止恢复                                                                                 | 防止孤立回调消息把已归档线程误拉回活跃列表                                                                                                                                                                       |

### 5.2 `ensureThreadAgent` 存活核验、跨 Bot 祖先恢复隔离与瞬时异常降级

1. **修复 `BotRuntime.ensureThreadAgent`**：传入 `requestedThreadId` 时改为先查 `memoryStore.getThread(requestedThreadId)`（包含已归档）并校验 `thread.botId === bot.id`：
   - 未归档：直接复用；
   - `archivedReason === "paseo_archived"`：`allowArchivedFallback` 为真时落回活跃主线程，否则抛出明确错误（提示底层 Agent 已归档，请新开线程）；
   - `archivedReason` 为 `"tasks_completed"` / `"user"` / `"auto_stale"`：调用 `inspectManagedAgentRefreshState(thread.agentId, paseo)` 核验底层 Agent 存活状态后走下方第 2 条规则处理。
2. **`paseo` 探测瞬时异常绝不误标 `"paseo_archived"`**：
   - `reopenThreadIfSoftArchived` 探测底层 Agent 存活时，区分 `probeStatus`: `"confirmed_alive" | "confirmed_dead" | "transient_error" | "unavailable"`；
   - **仅在 `probeStatus === "confirmed_dead"`**（明确确认底层 Agent 已被硬归档或返回 not found / 空对象）时，才调用 `handleManagedAgentArchived` 标记 `"paseo_archived"` 并拒绝恢复；
   - 若 `paseo` 不可用（`"unavailable"`）或探测抛瞬时异常（`"transient_error"`），**绝不可**将线程篡改为不可逆的 `"paseo_archived"`：
     - E1 / E2 显式交互（`mode === "explicit"`）抛出明确的可重试错误；
     - E3 / E4 系统自动恢复（`mode === "system"`）输出 `console.warn` 日志并安全跳过，保留原 `archived_reason`。
3. **跨 Bot 祖先线程恢复权限隔离（E3/E4）**：
   - E3/E4 沿 `parentTaskId` 向上追溯并触发 `"tasks_completed"` 祖先线程恢复属于系统级一致性操作，**不得**使用子任务变更触发者的 `actorMemberId` 对祖先 Bot 做成员鉴权拦截；
   - `emitTaskChange` 广播仅含 `revision/hostId/botIds/taskId/eventKind/updatedAt`（不含任务或线程标题内容），且各成员后续列表/详情/图谱查询仍严格按 `canMemberViewBot` + `bot_tombstones` 隔离，绝不泄密。
4. **回调委托与原子鉴权 / 防循环**：
   - `BotTaskService` 经 `setThreadReopener` 调用 `BotRuntime.reopenThreadIfSoftArchived({ threadId, allowedReasons, mode, paseo })`，并将被恢复线程的 `botId` 纳入 `emitTaskChange` 广播。
   - 所有任务创建/更新/链接/派发（含 `linkTask(kind="thread")` 对目标线程所属 Bot 的访问/写权限校验）及线程归档/恢复均先完成 `assertCanView` / `canMemberWriteBot` / `assertBotCanMutateTask` 校验，再写库与触发恢复（`CODING_STANDARDS.md` §2）。
   - `reopenSoftArchivedThread` 仅变更 `bot_threads` 归档状态与 `last_activity_at`，不修改任务表、不发消息、不递归触发事件。

---

## 六、UI 交互、图谱补齐与双语 i18n 设计

### 6.1 组件改动明细

| 组件                                                                                                                                                        | 具体改动                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 关键约束                                                                                                                     |
| :---------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------- |
| [client/thread-picker.tsx](../../../client/thread-picker.tsx)                                                                                               | `renderThreadRow` 的 `rowMetaLine` 新增精简任务进度标：`readyToArchive` → 琥珀/成功语义「可收尾」；`activeCount > 0` → `{{count}} 进行中`；主线程/钉选且 `allTasksTerminal` → `{{count}} 已完成`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 无嵌套 `<Pressable>`、`fontSize >= 10`、图标仅用 `preview/lucide-icons.ts` 白名单                                            |
| [client/bot-workbench-screen.tsx](../../../client/bot-workbench-screen.tsx)                                                                                 | 1. `renderChatPane()` 顶栏下方新增**关联任务标签条**（展示 `directTasks` 最多 4 个 + `+N` 溢出直达 `"tasks"` Tab，点击聚焦任务）；<br>2. 当 `activeThread.taskSummary.readyToArchive === true` 时渲染**可收尾倒计时条**：分钟级倒计时（仅展示时挂载 60s 定时器）、暂停护栏原因、关闭自动归档时的手动收尾提示、以及「立即归档」（`handleArchiveThread`）与「钉选保留」（`handleTogglePinThread`）按钮；<br>3. 归档 Modal 与预览 Banner 识别 `archivedReason === "tasks_completed"` 并保留恢复按钮；<br>4. 修复 `handleSwitchToTaskThread` 与 `requestedThreadId`：目标在 `archivedThreads` 时切到 `setViewingArchivedThreadId(clean)`；若预览中的归档线程被自动恢复进 `threads`，自动切换至 `selectedThreadId` | 窄屏 `flexWrap: "wrap"` / 横向滚动；全语义色 `theme.colors.*` 兼容暗/亮主题；按钮 `hitSlop` 与防连点 `disabled={threadBusy}` |
| [client/bot-inspector-panels.tsx](../../../client/bot-inspector-panels.tsx) & [client/bot-tasks-panel.tsx](../../../client/bot-tasks-panel.tsx)             | 透传 `threads` 与 `archivedThreads`；任务卡片渲染结构化关联线程信息条（图标 + 线程标题 + 类型标 + `活跃/可收尾/已归档` 态，支持多关联线程 `+N`），点击跳转对应线程（含归档态）；更多菜单新增「关联/改绑线程」直开编辑 Modal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 避免无意义的“打开线程”按钮；不可见线程服务端已过滤                                                                           |
| [client/bot-task-editor-modal.tsx](../../../client/bot-task-editor-modal.tsx)                                                                               | 创建和编辑模式均支持选择/改绑/解绑 `sourceThreadId`（`[不关联]` + 同 Bot 活跃线程 + 可恢复软归档线程，过滤 `paseo_archived`）；切换 `ownerBotId` 时清空旧选择并用单调 `threadsSeqRef` 拉取目标 Bot 线程；解绑显式传 `null`；选中已归档线程且任务非终态时显示自动恢复提示                                                                                                                                                                                                                                                                                                                                                                                                                                      | 初始化 key 保持 `edit:<taskId>` / `create:<botId>` 避免后台快照覆盖用户草稿                                                  |
| [client/settings-screen.tsx](../../../client/settings-screen.tsx) & [client/bot-skills-triggers-panels.tsx](../../../client/bot-skills-triggers-panels.tsx) | 宿主机策略区增加 `botThreadTaskAutoArchiveHours` 选项（关闭 / 1h / 6h / 12h / 24h / 72h / 7d）；Bot Guardrails 增加 `taskAutoArchiveHours` 覆盖芯片组（继承全局 / 关闭 / 6h / 24h / 72h / 7d）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 仅可编辑成员可见/可操作写控件                                                                                                |
| [client/bot-task-flow-view.tsx](../../../client/bot-task-flow-view.tsx) & [client/bot-graph-detail-drawer.tsx](../../../client/bot-graph-detail-drawer.tsx) | `bot-task-flow-view.tsx`：任务卡片 `pillRow` 显示精简线程标（`<Icon name="MessageSquare" size={10} />` + 截断标题 + `+N`，不新增独立 Thread 节点）；必要时微调 `computeTaskFlowCanvasLayout` 的 `cardH` 防止 124px 固定高度裁剪溢出。<br>`bot-graph-detail-drawer.tsx`：`selection.kind === "task_node"` 新增「关联线程」列表区块，显示标题、类型与生命周期状态，复用 `openHostBotWorkbench({ hostId, botId: thr.botId, threadId: thr.threadId, actorMemberId })` 一键跳转                                                                                                                                                                                                                                    | 仅使用 `preview/lucide-icons.ts` 已有图标（`MessageSquare`、`Pin`、`Archive`、`Check`、`Clock`、`Link`）                     |

### 6.2 中英双语 i18n Key 清单

新增 Key 同步写入 [client/locales/en.json](../../../client/locales/en.json) 与 [client/locales/zh-CN.json](../../../client/locales/zh-CN.json)：

| Key                                            | `zh-CN`                                                                                                            | `en`                                                                                                                                                                      |
| :--------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bots.threadReadyToArchiveBadge`               | `可收尾`                                                                                                           | `Ready to archive`                                                                                                                                                        |
| `bots.threadActiveTasksBadge`                  | `{{count}} 进行中`                                                                                                 | `{{count}} active`                                                                                                                                                        |
| `bots.threadAllTasksDoneBadge`                 | `{{count}} 已完成`                                                                                                 | `{{count}} done`                                                                                                                                                          |
| `bots.threadTasksCompletedBadge`               | `任务完成自动归档`                                                                                                 | `Auto-archived (tasks completed)`                                                                                                                                         |
| `bots.threadReadyBannerCountdown`              | `关联任务已全部结束，将在 {{remaining}} 后自动归档`                                                                | `All linked tasks are done. Auto-archiving in {{remaining}}`                                                                                                              |
| `bots.threadReadyBannerPaused`                 | `关联任务已全部结束，自动归档已暂停：{{reason}}`                                                                   | `All linked tasks are done. Auto-archive paused: {{reason}}`                                                                                                              |
| `bots.threadReadyBannerManual`                 | `关联任务已全部结束（自动归档已关闭）`                                                                             | `All linked tasks are done (auto-archive off)`                                                                                                                            |
| `bots.threadArchiveNowAction`                  | `立即归档`                                                                                                         | `Archive now`                                                                                                                                                             |
| `bots.threadPinToKeepAction`                   | `钉选保留`                                                                                                         | `Pin to keep`                                                                                                                                                             |
| `bots.threadPauseReasonRunning`                | `Bot 运行中`                                                                                                       | `Bot is running`                                                                                                                                                          |
| `bots.threadPauseReasonWaitingOn`              | `等待后台任务完成`                                                                                                 | `Waiting on background work`                                                                                                                                              |
| `bots.threadPauseReasonPendingPermission`      | `存在待审批权限`                                                                                                   | `Pending permission request`                                                                                                                                              |
| `bots.threadPauseReasonRequiresAttention`      | `需要人工介入`                                                                                                     | `Requires attention`                                                                                                                                                      |
| `bots.threadPauseReasonActiveDelegation`       | `存在进行中的委派/派发`                                                                                            | `Active delegation or dispatch`                                                                                                                                           |
| `bots.threadPauseReasonAsksUser`               | `等待用户回复`                                                                                                     | `Waiting for user reply`                                                                                                                                                  |
| `bots.threadLinkedTasksLabel`                  | `关联任务`                                                                                                         | `Linked tasks`                                                                                                                                                            |
| `bots.threadSubtasksActivePill`                | `子任务进行中`                                                                                                     | `Subtasks active`                                                                                                                                                         |
| `bots.tasksLinkedThreadLabel`                  | `关联线程`                                                                                                         | `Linked thread`                                                                                                                                                           |
| `bots.tasksLinkedThreadNone`                   | `不关联线程`                                                                                                       | `No linked thread`                                                                                                                                                        |
| `bots.tasksBindThreadAction`                   | `关联/改绑线程`                                                                                                    | `Bind / change thread`                                                                                                                                                    |
| `bots.tasksThreadReopenHint`                   | `保存后将自动恢复该已归档线程`                                                                                     | `Saving will reopen this archived thread`                                                                                                                                 |
| `bots.threadKindHuman`                         | `对话`                                                                                                             | `Chat`                                                                                                                                                                    |
| `bots.threadKindDelegation`                    | `委派`                                                                                                             | `Delegation`                                                                                                                                                              |
| `bots.threadKindSchedule`                      | `定时`                                                                                                             | `Schedule`                                                                                                                                                                |
| `bots.threadLifecycleActive`                   | `活跃`                                                                                                             | `Active`                                                                                                                                                                  |
| `bots.threadLifecycleReady`                    | `可收尾`                                                                                                           | `Ready`                                                                                                                                                                   |
| `bots.threadLifecycleArchived`                 | `已归档`                                                                                                           | `Archived`                                                                                                                                                                |
| `bots.threadLifecycleUserArchived`             | `已手动归档`                                                                                                       | `Manually archived`                                                                                                                                                       |
| `bots.guardrailTaskAutoArchiveLabel`           | `任务完成后自动归档线程`                                                                                           | `Auto-archive thread after tasks complete`                                                                                                                                |
| `bots.guardrailTaskAutoArchiveInherit`         | `继承全局（{{hours}} 小时）`                                                                                       | `Inherit global ({{hours}}h)`                                                                                                                                             |
| `bots.guardrailTaskAutoArchiveOff`             | `关闭`                                                                                                             | `Off`                                                                                                                                                                     |
| `bots.guardrailTaskAutoArchiveHours`           | `{{hours}} 小时`                                                                                                   | `{{hours}}h`                                                                                                                                                              |
| `settings.policyBotThreadTaskAutoArchive`      | `任务完成线程自动归档`                                                                                             | `Task-completed thread auto-archive`                                                                                                                                      |
| `settings.policyBotThreadTaskAutoArchiveHint`  | `普通对话线程关联的任务及全部子任务终结且静默达到此时长后自动软归档（保留底层 Agent）；设为关闭则仅提示手动归档。` | `Soft-archive human threads after all linked tasks and subtasks finish and remain idle for this duration (keeps underlying agent). Set to Off for manual archiving only.` |
| `settings.policyBotThreadTaskAutoArchiveOff`   | `关闭`                                                                                                             | `Off`                                                                                                                                                                     |
| `settings.policyBotThreadTaskAutoArchiveHours` | `{{hours}} 小时`                                                                                                   | `{{hours}}h`                                                                                                                                                              |
| `botGraph.linkedThreadsSection`                | `关联线程（{{count}}）`                                                                                            | `Linked threads ({{count}})`                                                                                                                                              |
| `botGraph.openThreadAction`                    | `打开线程`                                                                                                         | `Open thread`                                                                                                                                                             |

### 6.3 窄屏/移动端与暗色主题适配

- 线程顶栏关联任务标签条使用横向 `ScrollView` + `showsHorizontalScrollIndicator={false}`，倒计时条使用 `flexWrap: "wrap"`，按钮保持独立 `<Pressable>` + `hitSlop={4}`，避免 280px–375px 窄屏截断与重叠。
- 全部背景、边框、文字色均使用 `theme.colors.*`，不硬编码深/浅色值；`npm run preview:verify` 需在 Dark / Light 双主题下确认零控制台报错、零徽章重叠。

---

## 七、已识别风险与边界测试矩阵

| 风险 / 边界场景                                       | 潜在后果                                                                                              | 缓解措施                                                                                                                 | 必写测试                                                                       |
| :---------------------------------------------------- | :---------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------- |
| **存量老库升级后首次 Sweep**                          | 已终结超过 24h 的旧普通线程批量被软归档                                                               | 仅软归档保留 Agent、单轮限 200 条、支持设置 `0` 关闭或调大阈值；在文档说明                                               | `bots-store-memory` + `bots-phase3-scheduler-guardrails` 迁移与 Sweep 限额用例 |
| **Sweep 等待 `agents.list` 窗口期 TOCTOU**            | 期间用户发消息/钉选/新建或重开任务，或已完成任务更新 `updated_at`/`completed_at` 推迟冷却期而被误归档 | `BEGIN IMMEDIATE` 内重查闭包 + 重算 `cooldownBaseAt` 与截止时间 + `last_activity_at` / `pinned_at` / `is_primary` CAS    | `bots-store-memory` + `bot-runtime` / `bot-tasks-service` 并发竞态模拟测试     |
| **探测 Agent 瞬时异常误标不可逆 `paseo_archived`**    | 正常存活的软归档线程因一次网络抖动永久不可恢复                                                        | 仅 `confirmed_dead` 才标 `paseo_archived`；`transient_error`/`unavailable` 时显式报错重试、系统恢复 warn 跳过            | `bot-tasks-service` + `bots-runtime` 瞬时异常降级测试                          |
| **跨 Bot 祖先恢复被触发者权限误拦或越权绑定私有线程** | 跨 Bot 子任务重开无法恢复祖先线程，或通过 `linkTask(kind="thread")` 绑定不可见私有 Bot 线程           | E3/E4 系统级恢复不拦触发者且广播不泄密；`linkTask(kind="thread")` 对称前置校验目标线程 Bot 访问/写权限                   | `bot-tasks-service` 跨 Bot 恢复隔离与越权绑定拒绝测试                          |
| **跨 Bot 私有后代子任务**                             | 误判完成而关线程，或向无权限成员泄露私密标题                                                          | 双轨处理：完成判定看全量真实任务；展示字段经 `canMemberViewBot` + `bot_tombstones` fail-closed 过滤                      | `bot-tasks-service` + `bot-graph-service` 跨成员可见性双轨测试                 |
| **任务树成环或深度超过 6 层**                         | 递归死循环或 OOM                                                                                      | SQL `UNION` + `depth < 6`；内存 BFS `visited` + `maxVisited = 2000`                                                      | `bots-store-memory` 构造自环/互环/7 层树用例                                   |
| **任务改绑或换 `ownerBotId` 残留旧 `origin` 链接**    | 旧线程持续误判活跃或重开时误恢复旧线程                                                                | 同一事务内删除旧 `bot_task_links(kind='thread', target_id=oldThreadId)` 并写入新链接；跨 Bot 改主且未指定线程时置 `NULL` | `bot-tasks-service` 改绑、解绑(`null`)、换 Bot 测试                            |
| **Task Flow 卡片固定 124px 高度溢出**                 | 新增线程标后与底部 `mountedAgents` 芯片重叠裁剪                                                       | `computeTaskFlowCanvasLayout` 按需微调 `cardH` 并以 `preview:verify` 真浏览器核验                                        | `bot-graph-ui` + `npm run preview:verify`                                      |
| **点击已归档线程误落回主线程**                        | 任务面板/抽屉跳回历史归档线程失败                                                                     | `handleSwitchToTaskThread` 检查 `archivedThreads` 切预览态，自动恢复后自动切回 `selectedThreadId`                        | `bots-workbench-ui` 跳转归档态与恢复切换测试                                   |
| **`agents.list` 瞬时报错被当成空列表**                | 绕过护栏误归档仍在运行的线程                                                                          | Sweep 使用 `throwOnError: true`，API 报错直接 fail-closed 跳过本轮                                                       | `bots-phase3-scheduler-guardrails` API 异常跳过 Sweep 测试                     |
| **反向恢复碰撞 `idx_bot_threads_single_primary`**     | 唯一索引违例导致恢复失败                                                                              | `reopenSoftArchivedThread` 恢复时保持 `is_primary = 0`，仅在无活跃主线程时同事务原子提升                                 | `bots-store-memory` 并发/无主线程恢复唯一索引测试                              |
