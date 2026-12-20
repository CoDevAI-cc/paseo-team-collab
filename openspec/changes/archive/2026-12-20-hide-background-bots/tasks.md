# Tasks: 隐藏 Bot（后台运行）

- [x] `shared/` 契约与纯函数：`BotDefinitionSchema.hidden`、`BotCreateStarterPreset.hidden`、`isBotFrontstageVisible`、`partitionBotsByVisibility`、`teamCollabBotsCreateRpc/UpdateRpc.input.hidden`、`BotGraphTopologyBotNodeSchema.hidden`、`BotWorkbenchUiPreferencesSchema.showHiddenBots`。
- [x] `server/` 持久化与语义不变：`createBot` / `updateBot` / `ensurePrimaryBot`（含 `BotStore` 兜底强制主 Bot `hidden: false`）；`listBots` / `getBotInbox` / `getBotTaskSummaryCountsMap` / scheduler 不过滤；`server/bot-delegation.ts` `team_bot_list` 透出 `hidden`；`server/bot-graph-service.ts` 拓扑节点透出 `hidden`。
- [x] `client/locales/en.json` & `zh-CN.json`：补齐全部 11 个双语词条。
- [x] 前台入口过滤：`BotDock` 默认隐藏 + 菜单持久化开关 + 尾部可折叠「后台 Bot」分组 + 全量告警计数；`BotInboxSheet` 徽标；`AgentBotComposerItem` 过滤；`/bot` slash 与 `team-collab-open-bots` 过滤及全隐藏回退；保持 `AgentBotsPanel` 不过滤。
- [x] 管理与恢复路径：`BotEditorModal` 开关与主 Bot 禁用提示；`BotWorkbenchScreen` 顶部横幅与「在前台显示」动作；`BotTopologyView` / `BotGraphDetailDrawer`「后台」徽标。
- [x] 测试覆盖：`settings-schema`、`bots-runtime`、`bots-phase3-scheduler-guardrails`、`bots-delegation`、`bot-graph-service`、`bots-ui`、`bots-editor-ui`、`bots-workbench-ui`、`bot-graph-ui`、`client-entry`。
- [x] 预览与文档：`preview/showcase.ts`、`preview/main.tsx`、`scripts/capture-screenshots.mjs`、脱敏截图刷新、`docs/team-bots-2026-architecture.md`、`docs/guide*.md`、`README*.md`、`OVERVIEW*.md`。
- [x] 门禁校验与 OpenSpec 归档。
