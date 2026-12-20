# 提案：隐藏 Bot（后台运行）

> 本变更在 `paseo-team-collab` 中新增「隐藏 Bot（后台运行）」前台呈现开关：允许将仅承担后台调度、巡检、进化或审计职责的 Bot（例如 `harness-curator`）从前台聊天入口隐藏，同时保持所有后台执行、事件订阅、委派、Inbox 告警、进化提案与任务汇总照常运行。

## 1. 背景与目标

部分常驻 Bot 只需通过定时调度、事件订阅或跨 Bot 委派在后台运行，不需要占据顶部 `BotDock`、输入框 `+ Bot` 与 `/bot` 等前台对话入口。

## 2. 约束与拍板决策（D1–D10）

- **核心架构约束**：`hidden` 仅是前台呈现标识，不是权限或启用开关。服务端 `listBots`、`getBotInbox`、`getBotTaskSummaryCountsMap`、`BotScheduler`、事件订阅、delegation 与 evolution 路径一律不过滤 `hidden`，仅由客户端前台入口过滤。
- **D1 契约与持久化**：`BotDefinitionSchema` 新增 `hidden: z.boolean().catch(false).default(false)`；`teamCollabBotsCreateRpc` / `teamCollabBotsUpdateRpc` 增加可选 `hidden`；`createBot` 默认 `false`，`updateBot` 省略 `hidden` 保留原值；个人主 Bot（`isPrimaryPersonalBot === true`）强制 `hidden: false`。不升级 settings `version: 1`。
- **D2 服务端语义不变**：`listBots` 返回全部有权限查看的 Bot；`team_bot_list`（位于 `server/bot-delegation.ts`）不过滤 `hidden` 并透出 `hidden` 字段与 `hidden=true` 文本标记。
- **D3 单一真源**：在 `shared/bots.ts` 导出 `isBotFrontstageVisible` 与 `partitionBotsByVisibility`，客户端统一引用。
- **D4 前台入口过滤**：`BotDock` 默认隐藏并在菜单提供持久化开关 `botWorkbenchUi.showHiddenBots`（开启后归入尾部可折叠「后台 Bot」分组，告警计数与主 Bot 选择仍基于全量 `summaries`）；`AgentBotComposerItem` 过滤 `hidden`；`/bot` 排除 `hidden`；`team-collab-open-bots` 优先首个非 `hidden`，全 `hidden` 回退首个；`AgentBotsPanel` 不过滤。
- **D5 管理与恢复**：`BotEditorModal` 新增开关并禁用主 Bot 隐藏；`BotWorkbenchScreen` 顶部展示「后台 Bot」横幅及「在前台显示」恢复按钮（仅 `canEdit` 可见）；`BotTopologyView` 与 `BotGraphDetailDrawer` 保留节点并展示「后台」徽标。
- **D6–D9**：补齐中英双语 i18n、全量契约/后台/UI 单测、OpenSpec 归档、文档与脱敏预览截图；严禁修改 `package.json` 版本号与 README 版本徽章。

## 3. 不做清单

- 不用 `canMemberViewBot` 或权限过滤实现隐藏。
- 不停用后台定时任务、事件订阅、委派或任务汇总。
- 不在 `AgentBotsPanel` 隐藏已挂载 Bot。
- 不允许隐藏个人主 Bot（`isPrimaryPersonalBot === true`）。
- 不升级 `team-bots` 或 `sidebar-device-prefs` 的 `version: 1`。
