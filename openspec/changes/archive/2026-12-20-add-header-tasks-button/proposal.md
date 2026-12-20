# 提案：可配置顶栏 Bot Tasks 快捷入口（`showTasksHeaderButton`）

## 1. 背景

当用户不在侧边栏视图停留或收起了 `BotDock` 时，需要一个可在任意工作区顶栏直接查看待处理 Bot 事项的轻量入口，且不打扰不希望在顶栏增加按钮的用户。

## 2. 变更内容

- **设备级偏好**：在 `SidebarDevicePreferencesSchema`（保持 `version: 1`，`.catch(false).default(false)`）新增 `showTasksHeaderButton`，并在 `client/web.ts` 全链路同步默认值、拷贝、归一化、相等比较与差异计算。
- **偏好开关 UI**：在 `client/settings-screen.tsx` 的侧边栏视图偏好卡片中新增「在顶栏显示 Bot Tasks 快捷入口 / Show Bot Tasks button in header」开关，双语提示明确徽标仅统计需介入项与漂移告警任务。
- **顶栏纯图标按钮与 Popover**：
  - 新增 `client/tasks-header-badge.ts`，导出 `computeTasksHeaderBadgeCount`、`formatTasksHeaderBadgeLabel`、`sliceTasksHeaderPopoverItems` 与 `createTasksHeaderButtonController`。
  - 新增 `client/tasks-header-popover.tsx`，使用自定义 `PluginButtonIcon` 渲染纯图标按钮及右上角红点计数徽标（和为 0 时不渲染徽标），并在 `kind: "popover"` 弹层中展示需介入项与漂移告警任务（合计最多 8 条，超出显示 `+N more` / `+N 更多`）、空态提示与底部「打开全部」。
  - 在 `client/host-registry.ts` 增加跨多节点共享的 `requestOpenBotInbox` / `subscribeOpenBotInbox` 事件总线及带序号防竞态的 `sharedBotSummaries` 缓存与去重刷新器；`BotDock` 发布最新 summaries 并响应打开 Inbox 请求，`BotInboxSheet` 高亮指定需介入项；无挂载 `BotDock` 时点击需介入项回退直达 Workbench 对应线程，点击「打开全部」回退打开拓扑图。
  - 在 `index.client.tsx` 注册 `syncTasksHeaderButton()`，固定 id `team-collab-tasks-header-button`，与 `team-collab-owner` 互不干扰；监听偏好、summaries、语言覆写、宿主与任务事件变更并按签名就地更新。
- **测试与文档**：新增 `tests/tasks-header-button.test.tsx`，扩展 `tests/settings-schema.test.ts`、`tests/host-registry.test.ts`、`tests/client-entry.test.ts` 与 `tests/native-styles.test.tsx`；同步双语 `docs/guide*.md`、`README*.md` 与 `OVERVIEW*.md`。

## 3. 不做清单

- 不升版 `sidebar-device-prefs`（保持 `version: 1`）。
- 不把未读消息数、进化提案数或运行中委派数计入顶栏徽标。
- 不为纯图标偏好开关新增 PNG 截图资源。
