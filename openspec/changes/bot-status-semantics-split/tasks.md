# 任务清单：Bot 与侧栏状态语义拆分及文案统一

## PR-1：后端与共享层状态语义拆分 + 2 个已证实 Bug 修复（零 DB Schema 变更）

- [ ] 创建 `openspec/changes/bot-status-semantics-split/` 四件套（`proposal.md`、`design.md`、`tasks.md`、`specs/bot-status-semantics/spec.md`）并通过 `openspec validate bot-status-semantics-split`。
- [ ] 新建 `shared/bot-status.ts`，抽离单源纯函数：`resolveBotReaderKey`、`isIsoAfter`、`deriveBotThreadRuntimeStatus`（按 `kind === "delegation"` 分流并严格遵守 1a 规则）与 `aggregateBotRuntimeStatus`（`waiting_permission > running > needs_input > error > delegation_waiting > unread > idle`）。
- [ ] 更新 `shared/bots.ts`：`BotRuntimeStatusSchema` 新增 `"delegation_waiting"`；`BotRuntimeSummarySchema` 新增可选 `delegationWaitingCount` / `blockedByCalleeCount`；更新 `computeBotDockAlertSummary`、`botUrgencyRank`、`threadQuickJumpRank` 使 `delegation_waiting` 不计入面向用户的干预或未读计数。
- [ ] 更新 `shared/bot-graph-model.ts`：`BotGraphTopologyBotNodeSchema` 新增可选 `delegationWaitingCount`、`blockedByCalleeCount`、`unreadThreadCount`；`BotGraphMemberLifecycleSummarySchema` 及 `summarizeMemberBotLifecycle` 适配新状态；更新 `sortBotGraphThreadSummaries` / `sortBotGraphTopologyThreads` 优先级。
- [ ] 更新 `server/bot-memory.ts`：新增只读批量查询 `getThreadReadMapForThreads(threadIds, memberId)`（复用现有 `idx_bot_thread_reads_member` 索引，零表结构变更）。
- [ ] 更新 `server/bot-runtime.ts`：`evaluateThreadsAndRuntimeStatus` 接入 `shared/bot-status.ts`，委派线程输入等待分流为 `delegation_waiting`（不计入 `needsInputCount` / `unreadThreadCount`），汇总 `delegationWaitingCount` 与 `blockedByCalleeCount`；确认 `getBotInbox().needsInput` 仅包含面向用户干预项（保留 `waiting_permission` / `error`，排除 `delegation_waiting`）。
- [ ] 更新 `server/bot-graph-service.ts`：
  - 修复 Bug 1：接入 `getThreadReadMapForThreads` 与 `deriveBotThreadRuntimeStatus`，`evaluateBotNodeStatus` 与 `rawThreadSummaries` 正确输出 `"unread"`（已读即清、不永久卡住）。
  - 修复 Bug 2：`commandCenterSummary.rootThreads` 循环顶部跳过 `thr.kind === "delegation"`；`botNode.needsReplyThreadCount` 与 `buildRoomPresenceSummaries` 均排除委派线程；`buildRoomPresenceSummaries` 使用 `bot.ownerMemberId` 读取游标。
  - 计算并输出 callee `delegationWaitingCount`、caller 直接出边去重 `blockedByCalleeCount`（适配 `depth >= 1` 多跳委派）与 `unreadThreadCount`。
- [ ] 更新 `index.server.ts`：在 `teamCollabBotsMarkReadRpc` 与 `agent.turn.before` 调用 `markThreadRead` 后执行 `botGraphServiceRef?.invalidateTopologyCache()`。
- [ ] 更新 `client/bot-task-timeline-card.tsx` 与 `client/locales/{zh-CN,en}.json` 最小穷举键 `botGraph.runtimeStatusDelegationWaiting`，保证 PR-1 独立通过类型检查与 i18n 守卫。
- [ ] 补齐并运行 PR-1 定向单测：`tests/bot-status.test.ts`（新建）、`tests/bot-graph-service.test.ts`、`tests/command-center-v3-backend.test.ts`、`tests/bots-runtime.test.ts`、`tests/bot-graph-model.test.ts`、`tests/bots-delegation.test.ts`，并通过 `npm run check:agent`。

## PR-2：前端视图、侧栏审批拆分、5 套文案统一与预览验收

- [ ] 拆开侧栏权限审批与用户回复：`shared/sidebar-model.ts`（`SidebarAgentStatus` / `SidebarStatusBucket` / `resolveWorkspaceStatusBucket` / `STATUS_GROUP_ORDER` / `matchesQuickFilter`）、`shared/contracts.ts`（`SidebarStatusFacetSchema` 新增 `"waiting_permission"`，不升 `settings.version`）、`shared/faceted-filters.ts`、`shared/workspace-detail-model.ts`、`client/remote-workspaces.ts`（`aggregateWorkspaceAgents` 与 `buildSidebarWorkspaceItem` 旧快照兼容）。
- [ ] 更新侧栏视图：`client/sidebar-view.tsx`、`client/sidebar-filter-sheet.tsx`、`client/sidebar-row.tsx` 支持 `status:waiting_permission`（`待审批`）与 `status:needs_input`（`待你回复`）独立分组、筛选与行内徽标。
- [ ] 更新 Bot 视图：`client/bot-dock.tsx`、`client/bot-avatars.tsx`、`client/bot-workbench-screen.tsx`、`client/bot-inbox-sheet.tsx`、`client/agent-bots-panel.tsx`、`client/thread-picker.tsx`、`client/tasks-header-popover.tsx`、`client/bot-tasks-panel.tsx`、`client/bot-delegation-timeline-card.tsx` 正确渲染 `delegation_waiting`（`等上游确认`）、caller `blockedByCalleeCount`（`下游待处理`）、`unread`（`待查看`）及 `waiting_permission`（`待审批`）。
- [ ] 更新协作图与数字办公室视图：`client/bot-graph-live-model.ts`、`client/bot-graph-live-view.tsx`、`client/bot-topology-view.tsx`、`client/bot-graph-detail-drawer.tsx`、`client/bot-graph-screen.tsx`、`client/bot-digital-office-view.tsx` 呈现 `待查看`、`下游待处理`、`等上游确认`，确保 `extractLiveP0Items` / `isSilentIdleBot` / `computeLiveBotCornerBadges` 与新语义一致。
- [ ] 统一 5 套双语文案：`client/locales/zh-CN.json` 与 `client/locales/en.json` 全量同步（不误改任务 `pending_confirm` 与演进提案「待确认」）。
- [ ] 更新脱敏预览样本与截图校验：`preview/showcase.ts` 补齐 5 套状态、2 跳委派链及侧栏 `待审批 / 待你回复 / 待查看` Acme Corp 样本；`scripts/capture-screenshots.mjs` 在 `VERIFY_SHOTS` 补齐 Dock / Bots 列表 / 拓扑 / 生态图 / 数字办公室 / 侧栏状态分组 `zh-CN` 校验场景。
- [ ] 补齐并运行 PR-2 定向单测：`tests/sidebar-model.test.ts`、`tests/remote-workspaces.test.ts`、`tests/faceted-filters.test.ts`、`tests/workspace-detail-model.test.ts`、`tests/sidebar-ui-i18n.test.ts`、`tests/sidebar-row.test.tsx`、`tests/sidebar-filter-sheet.test.tsx`、`tests/bots-ui.test.tsx`、`tests/bots-workbench-ui.test.tsx`、`tests/bot-graph-ui.test.tsx`、`tests/bot-graph-live-pr-b.test.tsx`、`tests/bot-digital-office-view.test.tsx`、`tests/bot-delegation-timeline-card.test.tsx`，并通过 `npm run check:agent` 与 `npm run preview:verify`。
