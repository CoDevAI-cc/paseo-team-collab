# 技术设计：Bot 与侧栏状态语义拆分及文案统一（bot-status-semantics-split）

## 1. 现状根因与源码证据

### 1.1 Bug 1：`server/bot-graph-service.ts` `hasUnread` 死分支与已读游标缺失

- **缺陷位置**：
  - `server/bot-graph-service.ts:711-713`：`if (thr.lastTurnCompletedAt && thr.kind !== "delegation") { hasUnread = true; }`
  - `server/bot-graph-service.ts:725-727`：`else if (hasUnread && activeThreads.some((t) => t.lastTurnStopKind && !t.lastTurnAsksUser)) { status = "idle"; }`
  - `server/bot-graph-service.ts:1734-1790`：`rawThreadSummaries` 逐线程计算 `runtimeStatus` 时，完全没有 `"unread"` 分支，也未校验 `bot_thread_reads`。
- **为何不能直接把第 726 行改成 `"unread"`**：
  - `server/bot-memory.ts:2428-2436`（`clearThreadTurnStop`）只清空 `last_turn_stop_kind` 和 `last_turn_asks_user`，**不会清空 `last_turn_completed_at`**；`markThreadRead`（`server/bot-memory.ts:2439-2484`）写入独立游标表 `bot_thread_reads(thread_id, member_id, last_read_at)`，也不改 `last_turn_completed_at`。
  - 如果直接把 `hasUnread` 映射为 `"unread"` 而不比对 `bot_thread_reads`，任何曾完成过一次回合的非委派 Bot 将**永久卡在「待查看」**，且打开线程/标记已读后无法清除。
- **对照现有正确机制（`server/bot-runtime.ts`）**：
  - `server/bot-runtime.ts:716-740, 1999-2000, 2054-2085` 已完整跑通按成员隔离的已读游标机制：`resolveBotReaderKey(bot, actorMemberId)` + `memoryStore.getThreadReadMap(bot.id, readerKey)` + `isIsoAfter(thread.lastTurnCompletedAt ?? null, readMap.get(thread.threadId) ?? null)`，且有单测 `tests/bots-runtime.test.ts:1940-2080` 覆盖 `markRead` 清除单成员未读与 `needs_input` 的行为。
  - 同时发现缓存失效漏点：`index.server.ts:3310-3318`（`teamCollabBotsMarkReadRpc`）与 `index.server.ts:4969`（`agent.turn.before` 自动 `markThreadRead`）未调用 `botGraphServiceRef?.invalidateTopologyCache()`，接入已读游标后必须补齐失效调用，避免 3s 拓扑 TTL 缓存延迟刷新。

### 1.2 Bug 2：`commandCenterSummary.rootThreads` 与周边口径未排除委派线程

- **缺陷位置**：
  - `server/bot-graph-service.ts:3558-3566`：循环遍历所有 `threadNodes`（含 `kind === "delegation"`）直接累加 `rootThreads.total`、`settled`、`needsReply`、`active`。
  - `server/bot-graph-service.ts:694-702`（`evaluateBotNodeStatus`）与 `1749-1778`（`rawThreadSummaries`）：未过滤 `kind === "delegation"`，导致委派线程的 `asks_user` / `attentionReason` 直接置位 callee 的 `hasNeedsInput`、`runtimeStatus = "needs_input"`、`needsReply = true` 与 `botNode.needsReplyThreadCount`。
  - `server/bot-graph-service.ts:882-884`（`buildRoomPresenceSummaries`）：`botPendingReply` 未排除委派线程。
  - `server/bot-runtime.ts:2075-2085`（`evaluateThreadsAndRuntimeStatus`）：`(isCompletedUnread && isAsksUser) || isAttentionNeedsInput` 未排除 `threadKind === "delegation"`，导致委派线程也会给 callee 计入 `needsInputCount` 并进入 `getBotInbox().needsInput`（`server/bot-runtime.ts:2376-2390`）。

### 1.3 侧栏状态混用根因

- `client/remote-workspaces.ts:2174-2206`（`aggregateWorkspaceAgents`）把 `ag.attentionReason === "permission"` 映射为 `agentStatus = "needs_input"`，且完全未识别 `ag.attentionReason ∈ {"question", "asks_user", "input"}`。
- `shared/sidebar-model.ts:80-81, 305-315` 中 `SidebarAgentStatus` 缺少 `"waiting_permission"`，`SidebarStatusBucket` 缺少 `"waiting_permission"`，把 `permissionCount` 和 `questionCount` 合并成同一个 `"needs_input"` 桶（中文「待确认」）。

---

## 2. 统一状态机与判定规则（方案 1 + 1a）

抽出一份纯函数单源模块 `shared/bot-status.ts`（零 Node/DOM 依赖），供 `server/bot-runtime.ts` 与 `server/bot-graph-service.ts` 共用，消除双套逻辑漂移。

### 2.1 单线程状态推导（`deriveBotThreadRuntimeStatus`）

输入：`threadKind`（`"human" | "delegation" | "schedule"`）、`pendingPermissions`、`attentionReason`、`requiresAttention`、`isLiveRunning`、`isLiveError`、`lastTurnCompletedAt`、`lastTurnStopKind`、`lastTurnAsksUser`、`lastReadAt`。

判定变量：

- `isPermission = pendingPermissions > 0 || (requiresAttention && attentionReason === "permission")`
- `isAttentionQuestion = requiresAttention && (attentionReason === "question" || attentionReason === "asks_user" || attentionReason === "input")`
- `isAsksUser = Boolean(lastTurnAsksUser || lastTurnStopKind === "asks_user")`
- `isFailedStop = lastTurnStopKind === "failed" || lastTurnStopKind === "quota"`
- `isCompletedUnread = isIsoAfter(lastTurnCompletedAt ?? null, lastReadAt ?? null)`
- `isUnackedAsksUser = isAsksUser && (lastTurnCompletedAt ? isCompletedUnread : !lastReadAt)`（兼顾历史无 `lastTurnCompletedAt` 测试夹具与真实已读游标）
- `hasInputSignal = isUnackedAsksUser || isAttentionQuestion`（严格遵守 **1a 规则**，普通完成回合不触发）

按 `threadKind` 分流：

| 优先级 | 条件                                                   | `threadKind !== "delegation"`（人机 / 定时） | `threadKind === "delegation"`（委派线程）            |  `needsReply`（面向用户）   |
| :----: | :----------------------------------------------------- | :------------------------------------------- | :--------------------------------------------------- | :-------------------------: |
|   1    | `isPermission`                                         | `"waiting_permission"`（待审批）             | `"waiting_permission"`（待审批，仍由人审批，不丢失） |           `false`           |
|   2    | `isLiveRunning`                                        | `"running"`（运行中）                        | `"running"`（运行中）                                |           `false`           |
|   3    | `hasInputSignal`                                       | `"needs_input"`（待你回复）                  | `"delegation_waiting"`（等上游确认）                 | 非委派 `true`；委派 `false` |
|   4    | `isLiveError \|\| (isCompletedUnread && isFailedStop)` | `"error"`（异常）                            | `"error"`（异常）                                    |           `false`           |
|   5    | `isCompletedUnread && threadKind === "human"`          | `"unread"`（待查看）                         | `"idle"`（内部委派不产生人机未读）                   |           `false`           |
|   6    | 其他                                                   | `"idle"`（空闲）                             | `"idle"`（空闲）                                     |           `false`           |

说明：

- **已读清理链路**：
  - 用户打开线程 / 调 `team_collab.bots.mark_read` → `botMemoryStore.markThreadRead` 写入 `bot_thread_reads.last_read_at = max(now, last_turn_completed_at)` → `isCompletedUnread` 立即变为 `false`，同时清除该成员视角下的 `"unread"` 与已读的 `"needs_input"`。
  - 用户在线程发送新消息触发 `agent.turn.before` → `clearThreadTurnStop` 清空 `last_turn_stop_kind / last_turn_asks_user`，同时个人 Bot 写 `markThreadRead`，且 `index.server.ts` 调 `botGraphServiceRef?.invalidateTopologyCache()` 使 3s 缓存即时失效。
  - 定时任务线程（`kind === "schedule"`）默认不因普通完成亮 `"unread"`，与 `bot-runtime.ts:2082` 保持一致，避免定时巡检持续把 Bot 置为「待查看」；仅在 `waiting_permission / error / 显式 asks_user` 时升级提示。

### 2.2 Bot 聚合状态优先级

1. **图服务 `BotGraphService`（拓扑 / 生态图 / 数字办公室）**：
   - 先判护栏停机：`bot.guardrails.pausedByGuardrail` → `"paused"`。
   - 否则按所有未归档线程的聚合信号判定，严格遵守统一优先级：
     **`waiting_permission > running > needs_input > error > delegation_waiting > unread > idle`**
   - 其中 `needs_input` 仅来自 `kind !== "delegation"` 线程；`unread` 仅来自 `kind === "human"` 且 `isCompletedUnread === true` 的线程；`delegation_waiting` 仅来自 `kind === "delegation"` 线程。
2. **运行态 `BotRuntime`（BotDock / Workbench / Inbox）**：
   - 保持对历史护栏与演进提案的兼容：`paused` 仅在无活跃信号时生效，未决演进提案 `pendingEvolutionCount > 0` 仍触发 `unread`（对应 `tests/bots-runtime.test.ts:2052-2065`）。
   - 对线程级与聚合级状态，**明确记录差异与对齐**：
     - 线程级两者完全一致（均走 `deriveBotThreadRuntimeStatus`）。
     - Bot 聚合级统一收敛为 **`waiting_permission > running > needs_input > error > delegation_waiting > unread > paused > idle`**（仅当 `bot.guardrails.pausedByGuardrail` 且无更高信号时为 `paused`；图服务侧若护栏停机已阻止执行，保留首判 `paused` 语义并在 `design` 中标注）。
     - **兼容性核查**：已检视 `tests/bots-runtime.test.ts:1940-2080`，现有测试仅断言 `waiting_permission` 覆盖 `needs_input / error / running / unread`，以及无运行线程时的 `needs_input / unread`；未断言 `needs_input > running`。若实现阶段发现其他单测依赖 `bot-runtime` 的 `needs_input > running`（例如一个线程在跑、另一条人类线程等回复时希望 Dock 提示「待你回复」），则可在 Dock 徽标层通过 `needsInputCount > 0` 独立显示 `?` 角标，同时保持聚合状态优先级一致。

### 2.3 委派阻塞双视角聚合（含 `depth >= 1` 多跳委派）

假设调用链为 `COO (root caller) -> CTO (mid hop, depth=1) -> OPS (leaf callee, depth=2)`：

1. **Callee 侧（`delegationWaitingCount`）**：
   - 定义：该 Bot 拥有的未归档 `kind === "delegation"` 线程中，`runtimeStatus === "delegation_waiting"` 的数量。
   - **严禁计入** `needsReplyThreadCount`、`needsInputCount`、`commandCenterSummary.rootThreads.*`、`needsReplyBotCount`、`buildRoomPresenceSummaries.hasPendingReply`。
   - Callee 卡片/线程展示：**等上游确认**（不使用「待回复 / 待你回复」）。
2. **Caller 侧（`blockedByCalleeCount`）**：
   - 定义：以该 Bot 为直接 `callerBotId`（`del.callerBotId === bot.id && del.botId !== bot.id`）的活跃委派中，满足以下任一条件的**去重委派条数**（按 `delegationId` 去重）：
     - `del.status === "waiting_permission" || del.status === "needs_input"`（已包含 `server/bot-delegation.ts:3116, 3909` `propagatePauseToAncestors` 向上冒泡后的祖先委派）；或
     - 该委派对应的 callee 线程 `del.botThreadId` 实时状态为 `"waiting_permission"` 或 `"delegation_waiting"`（兜底 DB 尚未落盘时的瞬时状态）。
   - **多跳防重复与展示优先级（`depth >= 1`）**：
     - `OPS`（叶节点）：`delegationWaitingCount = 1`，`blockedByCalleeCount = 0`，`needsReplyThreadCount = 0` → 展示 **等上游确认**（若为权限请求则展示 **待审批**）。
     - `CTO`（中间跳）：对 `OPS` 有 1 条直接出边受阻，故 `blockedByCalleeCount = 1`；`CTO` 自己对 `COO` 的线程属 `kind === "delegation"`，故 `needsReplyThreadCount = 0`。UI 展示优先级：**`blockedByCalleeCount > 0`（下游待处理）优先于 `delegationWaitingCount > 0`（等上游确认）**，准确指出瓶颈在下游。
     - `COO`（根调用方）：仅统计 `del.callerBotId === COO` 的直接出边（`del_1`），故 `blockedByCalleeCount = 1`（**不会**把 `del_1` 和 `del_2` 重复相加成 2）；若 `COO` 并行委派给 `CTO` 和 `QA` 且两者同时受阻，则 `blockedByCalleeCount = 2`。
     - `COO` 的面向用户根线程（`kind === "human"`）：仅当 `COO` 自己真正向用户发问（1a 规则）时才亮 **待你回复**；若 `COO` 只是在等下游被阻塞，则 `COO` 显示 **下游待处理**（`blockedByCalleeCount`），而不是误报「待你回复」。
3. **Inbox (`getBotInbox`) 与委派线程**：
   - `waiting_permission` 与 `error` 仍进入 `needsInput` 干预列表（权限审批必须由人放行，不可吞掉）。
   - `delegation_waiting`（委派线程的输入等待）不进入面向用户的 `needsInput` 回复队列，防止用户被无关内部委派打扰；用户可在 caller 的委派卡或拓扑连线上看到 **下游待处理** 并跳转或介入。

### 2.4 `commandCenterSummary.rootThreads` 精确口径（Bug 2）

`server/bot-graph-service.ts:3558-3566` 改为：

```ts
for (const thr of threadNodes) {
  if (thr.kind === "delegation") continue;
  commandCenterSummary.rootThreads.total += 1;
  if (thr.lifecycleState === "ready_to_archive") {
    commandCenterSummary.rootThreads.settled += 1;
  } else if (thr.needsReply || thr.runtimeStatus === "needs_input") {
    commandCenterSummary.rootThreads.needsReply += 1;
  } else {
    commandCenterSummary.rootThreads.active += 1;
  }
}
```

保证不变量：`rootThreads.total === settled + needsReply + active`，且全部仅统计非委派根会话。

---

## 3. 字段与类型变更清单（零 DB Schema 变更、完全向后兼容）

| 模块文件                       | 类型 / Schema                                                                                    | 变更内容                                                                                                                                           | 向后兼容策略                                                                                             |
| :----------------------------- | :----------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------- |
| `shared/bots.ts`               | `BotRuntimeStatusSchema` / `BotRuntimeStatus`                                                    | 新增枚举值 `"delegation_waiting"`                                                                                                                  | 所有下游字段均用 `.catch("idle").default("idle")`，旧端安全降级为空闲                                    |
| `shared/bots.ts`               | `BotRuntimeSummarySchema` / `BotRuntimeSummary`                                                  | 新增可选字段 `delegationWaitingCount?: number`、`blockedByCalleeCount?: number`                                                                    | `.int().nonnegative().catch(0).optional()`                                                               |
| `shared/bot-graph-model.ts`    | `BotGraphTopologyBotNodeSchema`                                                                  | 新增可选字段 `delegationWaitingCount?: number`、`blockedByCalleeCount?: number`、`unreadThreadCount?: number`                                      | `.int().nonnegative().catch(0).optional()`                                                               |
| `shared/bot-graph-model.ts`    | `BotGraphMemberLifecycleSummarySchema`                                                           | 新增可选字段 `unreadBots?: number`、`delegationWaitingBots?: number`                                                                               | `.int().nonnegative().catch(0).optional()`                                                               |
| `shared/bot-graph-model.ts`    | `sortBotGraphThreadSummaries` / `sortBotGraphTopologyThreads`                                    | 调整排序权重：`waiting_permission(0) < needs_input(1) < error(2) < delegation_waiting(3) < running(4) < unread(5) < idle(6) < ready_to_archive(7)` | 纯函数，零破坏                                                                                           |
| `shared/bot-status.ts`（新建） | `resolveBotReaderKey`、`isIsoAfter`、`deriveBotThreadRuntimeStatus`、`aggregateBotRuntimeStatus` | 统一线程与 Bot 状态判定、已读游标比较与 1a 规则                                                                                                    | 新增纯共享模块                                                                                           |
| `server/bot-memory.ts`         | `BotMemoryStore`                                                                                 | 新增批量查询 `getThreadReadMapForThreads(threadIds, memberId)`（利用现有索引 `idx_bot_thread_reads_member`），避免 `getTopology` 逐 Bot N+1 查询   | 纯只读 SQL，不改表结构                                                                                   |
| `shared/sidebar-model.ts`      | `SidebarAgentStatus`                                                                             | `"running" \| "waiting_permission" \| "needs_input" \| "error" \| "idle"`                                                                          | 增量联合类型                                                                                             |
| `shared/sidebar-model.ts`      | `SidebarStatusBucket`                                                                            | `"waiting_permission" \| "needs_input" \| "error" \| "unread" \| "running" \| "idle"`                                                              | `STATUS_GROUP_ORDER` 首位新增 `waiting_permission`                                                       |
| `shared/contracts.ts`          | `SidebarStatusFacetSchema`                                                                       | 新增枚举值 `"waiting_permission"`                                                                                                                  | 不升 `settings.version`（`version: 1`），历史 `SavedSidebarView` 含 `statuses: ["needs_input"]` 照常解析 |

### 3.1 侧栏旧快照与筛选兼容细节

1. **老宿主/无 `triage` 快照降级**：`client/remote-workspaces.ts:2339-2348` 中 `projected.indicator` 只有 `"needs_input" | "running" | "failed"`。当 `agentInfo.agentStatus === "idle"` 且 `projected.indicator === "needs_input"` 时：
   - 若 `(baseTriage?.permissionCount ?? 0) > 0` → 升级为 `"waiting_permission"`；
   - 否则保持 `"needs_input"`（绝不错误降为 `"idle"`）。
2. **`aggregateWorkspaceAgents` 优先级**：
   - `ag.attentionReason === "permission"` → `hasPermissionWait = true` → `"waiting_permission"`
   - `ag.attentionReason ∈ {"question", "asks_user", "input"}` → `hasQuestionWait = true` → `"needs_input"`
   - `runningCount > 0 || mainAgent ∈ {"running", "initializing"}` → `"running"`
   - `mainAgent.status === "error" || mainAgent.attentionReason === "error"` → `"error"`
   - 默认 `"idle"`。
3. **`matchesQuickFilter("attention")` 与 `faceted-filters.ts`**：
   - `"attention"` 快捷筛选和 `"attention"` facet 同时命中 `waiting_permission`、`needs_input` 与 `error`。
   - 历史已保存视图若仅勾选 `statuses: ["needs_input"]`，继续准确匹配 `needs_input` 桶，无需迁移；用户可在筛选面板独立勾选 `待审批` 与 `待你回复`。

---

## 4. 5 套中英文文案精确映射表

### 4.1 统一规范表

| 状态语义                             | 统一中文（`zh-CN.json`）                               | 统一英文（`en.json`）                                                 | 覆盖 key（现有改写 + 新增）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| :----------------------------------- | :----------------------------------------------------- | :-------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. `waiting_permission`**          | **待审批**                                             | **Needs approval**（短徽标 `Approval`）                               | `bots.statusWaitingPermission`、`bots.dockStatusWaitingPermission`、`bots.delegationStatusWaitingPermission`、`botGraph.runtimeStatusWaitingPermission`（原「等待审批」→「待审批」）、`botGraph.memberAwaitingApprovalCount`（`{{count}} 待审批`）、`sidebarRow.urgencyPermission`、`triage.stagePermission`、`delegationCard.statusWaitingApproval`；**新增**：`sidebarView.statusWaitingPermission`（`待审批`）、`filterSheet.statusWaitingPermission`（`待审批`）、`sidebarRow.detailAgentWaitingPermission`（`等待审批` / `Waiting for approval`）、`botGraph.officeStatusWaitingPermission`（`待审批` / `Approval`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **2. 面向用户 `needs_input`**        | **待你回复**                                           | **Needs your reply**（短徽标 `Needs reply`）                          | `bots.statusNeedsInput`（原「等你回复」→「待你回复」）、`bots.dockStatusNeedsInput`（原「待回复」→「待你回复」）、`botGraph.runtimeStatusNeedsInput`（原「等待回复」→「待你回复」）、`botGraph.needsReplySummary` / `OneBot`（`{{bots}} 个助手 · {{threads}} 条待你回复`）、`botGraph.memberNeedsReplyCount`（`{{count}} 待你回复`）、`botGraph.botThreadsNeedsReply` / `One`（`{{count}} 条待你回复`）、`botGraph.p0ReplyCount` / `One`（`{{count}} 条线程待你回复`）、`botGraph.liveStatusWaitingReply`（`{{count}} 待你回复`）、`botGraph.officeStatusPending`（原「待办」→「待你回复」）、`botGraph.officeLegendPending`（原「待回复」→「待你回复」）、`botGraph.officeRoomPrivatePendingReply`（原「待回复」→「待你回复」）、`botGraph.officeBadgePendingShort`（`{{count}} 待你回复` / `{{count}} reply`）、`sidebarView.statusNeedsInput`（原「待确认」→「待你回复」）、`filterSheet.statusNeedsInput`（原「待确认」→「待你回复」）、`sidebarRow.detailAgentNeedsInput`（原「等待确认 / 输入」→「等待你回复」）、`sidebarRow.urgencyQuestion`（原「待回复」→「待你回复」）、`triage.stageQuestion`（原「等待回复」→「待你回复」）、`usage.filterStopAsksUser`（原「待回复」→「待你回复」）、`bots.inboxNeedsAttentionEmpty`（`暂无待审批、待你回复或异常事项。`） |
| **3. `unread`**                      | **待查看**                                             | **Unread**                                                            | `bots.statusUnread`（原「未读」→「待查看」）、`bots.statusUnreadCount`（原「未读 {{count}}」→「待查看 {{count}}」）、`botGraph.runtimeStatusUnread`（原「有未读」→「待查看」）、`sidebarView.urgencyUnread`（原「待查阅」→「待查看」）、`sidebarView.statusUnread`（原「待查阅」→「待查看」）、`filterSheet.statusUnread`（原「待查阅」→「待查看」）、`sidebarRow.urgencyUnread`（原「未读」→「待查看」）；**新增**：`botGraph.liveStatusUnread`（`{{count}} 待查看` / `{{count}} unread`）、`botGraph.officeStatusUnread`（`待查看` / `Unread`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **4. 委派阻塞 `delegation_waiting`** | caller 侧：**下游待处理**<br>callee 侧：**等上游确认** | caller 侧：**Downstream pending**<br>callee 侧：**Awaiting upstream** | **caller 侧改写**：`bots.delegationStatusNeedsInput`（原「等你回复」→「下游待处理」 / `Downstream pending`）、`delegationCard.statusWaitingInput`（原「待回复」→「下游待处理」 / `Downstream pending`）；**caller 侧新增**：`bots.statusBlockedByCallee`（`下游待处理` / `Downstream pending`）、`botGraph.blockedByCalleeCount`（`{{count}} 下游待处理` / `{{count}} downstream`）；**callee 侧新增**：`bots.statusDelegationWaiting`（`等上游确认` / `Awaiting upstream`）、`bots.dockStatusDelegationWaiting`（`等上游确认` / `Upstream`）、`botGraph.runtimeStatusDelegationWaiting`（`等上游确认` / `Awaiting upstream`）、`botGraph.officeStatusDelegationWaiting`（`等上游确认` / `Upstream`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **5. `bot_tasks.waiting`**           | **等待中**                                             | **Waiting**                                                           | `bots.tasksStatusWaiting`（已为 `等待中` / `Waiting`，保持并在 i18n 单测中加锁断言）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

---

## 5. 受影响文件完整清单

### 5.1 Shared 与 Server（PR-1）

- `shared/bot-status.ts`（新建：单源状态判定、已读比较、`resolveBotReaderKey`）
- `shared/bots.ts`（`BotRuntimeStatusSchema` 增 `"delegation_waiting"`，`BotRuntimeSummarySchema` 增可选计数，`computeBotDockAlertSummary` / `botUrgencyRank` / `threadQuickJumpRank` 适配 `delegation_waiting` 不计入用户干预或未读）
- `shared/bot-graph-model.ts`（`BotGraphTopologyBotNodeSchema`、`BotGraphMemberLifecycleSummarySchema`、`summarizeMemberBotLifecycle`、`sortBotGraphThreadSummaries`、`sortBotGraphTopologyThreads`）
- `server/bot-memory.ts`（新增 `getThreadReadMapForThreads` 批量读游标查询）
- `server/bot-runtime.ts`（`evaluateThreadsAndRuntimeStatus` 接共享判定并按 `kind === "delegation"` 分流，计算 `delegationWaitingCount` / `blockedByCalleeCount`，`getBotInbox` 过滤委派 `delegation_waiting`）
- `server/bot-graph-service.ts`（修复 Bug 1 接入批量读游标与 `"unread"`，修复 Bug 2 `rootThreads` 过滤委派，计算 `delegationWaitingCount` / `blockedByCalleeCount` / `unreadThreadCount`，修正 `buildRoomPresenceSummaries`）
- `index.server.ts`（`teamCollabBotsMarkReadRpc` 与 `agent.turn.before` 写读游标后调用 `botGraphServiceRef?.invalidateTopologyCache()`）

### 5.2 Client、侧栏模型、i18n 与 Preview（PR-2，除穷举编译点外）

- `shared/sidebar-model.ts`（`SidebarAgentStatus`、`SidebarStatusBucket`、`resolveWorkspaceStatusBucket`、`STATUS_GROUP_ORDER`、`matchesQuickFilter`）
- `shared/contracts.ts`（`SidebarStatusFacetSchema` 新增 `"waiting_permission"`）
- `shared/faceted-filters.ts`（`ALL_STATUS_FACETS`、`matchesStatusOption`）
- `shared/workspace-detail-model.ts`（拆分 `waiting_permission` 与 `needs_input` 详情文本）
- `client/remote-workspaces.ts`（`aggregateWorkspaceAgents` 与 `buildSidebarWorkspaceItem` 拆出 `waiting_permission` 与 `needs_input`）
- `client/sidebar-view.tsx`、`client/sidebar-filter-sheet.tsx`、`client/sidebar-row.tsx`（新增 `status:waiting_permission` 分组/筛选与统一文案）
- `client/bot-task-timeline-card.tsx`（`BOT_RUNTIME_STATUS_KEYS` 增 `delegation_waiting`）
- `client/bot-dock.tsx`、`client/bot-avatars.tsx`、`client/bot-workbench-screen.tsx`、`client/bot-inbox-sheet.tsx`、`client/agent-bots-panel.tsx`、`client/thread-picker.tsx`、`client/tasks-header-popover.tsx`、`client/bot-tasks-panel.tsx`（渲染 `delegation_waiting`、`blockedByCalleeCount`、`unread` 与统一文案）
- `client/bot-graph-live-model.ts`、`client/bot-graph-live-view.tsx`、`client/bot-topology-view.tsx`、`client/bot-graph-detail-drawer.tsx`、`client/bot-graph-screen.tsx`、`client/bot-digital-office-view.tsx`（渲染 `unread`、`delegation_waiting`、`blockedByCalleeCount`，修正 `isSilentIdleBot` / `extractLiveP0Items` / `computeLiveBotCornerBadges` 排除委派线程与正确展示待查看/下游待处理/等上游确认）
- `client/bot-delegation-timeline-card.tsx`（`delegationCard.statusWaitingInput` 文案对齐）
- `client/locales/zh-CN.json`、`client/locales/en.json`（5 套状态文案统一 + 新增双语 key）
- `preview/showcase.ts`、`scripts/capture-screenshots.mjs`（脱敏 Acme Corp 样本覆盖全部 5 套状态、2 跳委派链与侧栏分组，补 `zh-CN` 实拍场景）

---

## 6. 风险点与边界 Case

1. **`depth >= 1` 多跳委派与双向状态冲突**：中间节点（如 CTO）既是上游（COO）的 callee，又是下游（OPS）的 caller。必须确保：(a) 仅直接出边计入 `blockedByCalleeCount`（防多层重复累加）；(b) 中间节点 `kind === "delegation"` 线程永不计入 `needsReplyThreadCount`；(c) 中间节点同时有 `blockedByCalleeCount > 0` 与 `delegationWaitingCount > 0` 时，界面优先提示「下游待处理」。
2. **未读游标冷启动与清理一致性**：
   - 未写过 `bot_thread_reads` 的历史人类线程若有 `last_turn_completed_at`，在 `bot-runtime.ts` 与 `bot-graph-service.ts` 行为保持一致（均判定为未读，打开/调 `markRead` 立即清除）。
   - `teamCollabBotsMarkReadRpc` 和 `agent.turn.before` 必须同步调用 `botGraphServiceRef?.invalidateTopologyCache()`，否则拓扑 3s TTL 内仍显示旧「待查看」。
   - 跨成员隐私房间（`buildRoomPresenceSummaries`）计算其他成员私人 Bot 状态时，读游标 key 必须使用 `bot.ownerMemberId` 而非 `actorMemberId`，且过滤 `kind === "delegation"`。
3. **混合状态优先级**：同一 Bot 下同时存在多条不同状态线程时，严格按 `waiting_permission > running > needs_input > error > delegation_waiting > unread > idle` 裁决主状态；同时通过 `needsReplyThreadCount`、`blockedByCalleeCount`、`unreadThreadCount` 保留次级角标信息，避免运行中遮盖待处理项。
4. **委派线程上的权限审批（`waiting_permission`）**：委派线程触发工具权限审批时，绝不可吞掉审批请求——callee 仍保留 `waiting_permission`（**待审批**）与 `waitingPermissionCount` 供用户一键批准，同时 `needsReply = false`（不计入 `needsReplyThreadCount`），并在 caller 侧计入 `blockedByCalleeCount`（**下游待处理**）。
5. **侧栏旧快照与已保存视图兼容**：`SavedSidebarView` 旧数据含 `statuses: ["needs_input"]` 须无损解析；老宿主仅上报 `projected.indicator = "needs_input"` 时结合 `triage.permissionCount` 精准区分 `waiting_permission` 与 `needs_input`；`settings.version` 保持 `1`。
6. **仓内机械守卫约束**：零新增 RPC 与 contribution ID；禁止直读 `providers.snapshot().entries`；`zh-CN.json` / `en.json` key 100% 同步；不误改 `pending_confirm`（任务收口）与演进提案「待确认」；`preview/showcase.ts` 严守 Acme Corp 脱敏规范。
