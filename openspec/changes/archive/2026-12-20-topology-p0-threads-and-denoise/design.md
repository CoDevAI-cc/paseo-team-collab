# 设计：全局协同拓扑 P0

## 1. 触发器去噪（P0-1）

- 在 `server/bot-graph-service.ts` 新增 `isDispatchCallbackTriggerRun(run)`：当 `triggerId` 或 `source` trim 后以 `dispatch:` 开头时返回 `true`。
- 在 `getTopology` 的 `for (const run of recentTriggerRuns)` 循环中立即跳过命中项，使其不进入 `triggerAccum` 也不生成 `trigger_bot` 边。
- `visibleDispatches`、`dispatchByTargetAgent`、`dispatchById` 与 Tier-2 工作区/Agent 归属逻辑保持原样。

## 2. 成员生命周期摘要（P0-2）

- 在 `shared/bot-graph-model.ts` 新增 `BotGraphMemberLifecycleSummarySchema`、`createEmptyMemberLifecycleSummary()` 和 `summarizeMemberBotLifecycle(bots)`，字段包括 `totalBots`、`runningBots`、`needsReplyBots`、`waitingPermissionBots`、`errorBots`、`pausedBots`、`idleBots`。
- `BotGraphTopologyMemberNodeSchema` 移除 `activeTaskCount`，新增 `lifecycleSummary`。
- `server/bot-graph-service.ts` 按 `bot.ownerMemberId` 汇总同源 Tier-1 Bot 节点状态生成 `lifecycleSummary`；成员卡与成员详情抽屉共享 `client/bot-topology-view.tsx` 导出的 `buildMemberLifecycleSegments(member, t)`。
- 成员节点宽屏高度从 `58` 调整为 `62`，避免 2 行摘要截断。

## 3. Bot 节点线程摘要与非重叠布局（P0-3）

- 在 `shared/bot-graph-model.ts` 新增 `BOT_GRAPH_BOT_THREAD_SUMMARY_LIMIT = 5`、`BotGraphBotThreadSummarySchema`、`sortBotGraphThreadSummaries` 和 `resolveThreadWaitingDurationMs`。
- 排序优先级：`waiting_permission` (0) < `needsReply` / `needs_input` (1) < `error` (2) < `running` (3) < `active` (4) < `ready_to_archive` (5)；等待态（rank 0–1）按 `waitingSince` 升序（等待最久优先），非等待态按 `lastActivityAt` 降序、主线程优先。
- `server/bot-graph-service.ts` 批量调用 `memoryStore.queryThreadTaskClosures` 推导 `lifecycleState`，过滤已归档线程（`!thr.archivedAt`），按优先级截取前 5 条写入 `threadSummaries`，其余（最多 45 条）写入 `extraThreads`。
- `computeTopologyCanvasLayout` 接收可选 `expandedBotKeys`：折叠态高 `94px`，展开态按 `94 + 10 + threadSummaries.length * 44 + (overflowCount > 0 ? 30 : 0)` 递增，Tier-1 连线锚点固定在卡片顶部 `47px` 处，避免展开后连线跳动。
- `client/bot-topology-view.tsx` 使用外层 `<View>` 包裹同级兄弟 `<Pressable>`，确保无嵌套 `<Pressable>`、字体 `>= 10px`、无 Web 专有样式键。
- `client/bot-graph-detail-drawer.tsx` 在 Bot 详情区块合并渲染 `threadSummaries` 与 `extraThreads`，支持一键调用 `openHostBotWorkbench` 打开对应线程。
