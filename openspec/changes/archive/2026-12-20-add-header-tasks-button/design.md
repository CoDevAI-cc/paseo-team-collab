# 设计：add-header-tasks-button

## 1. 徽标计数口径与图标方案

- `@getpaseo/plugin@0.18.2` 的 `PluginButton` 不提供原生 `badge` 字段，且省略 `label` 即渲染为 icon-only 顶栏按钮；`button.icon` 接受 `ComponentType<PluginButtonIconProps>`。
- 因此由 `TasksHeaderButtonIcon` 订阅共享 Bot summaries，经 `computeBotDockAlertSummary` → `computeTasksHeaderBadgeCount` 仅累加 `interventionCount + driftAlertTaskCount`（严格忽略 `unreadMessageCount`、`evolutionCount`、`runningCount`、`delegatedRunningTotal` 与 `totalAttentionCount`）。
- 计数为 0 时直接返回 `<Icon name="ListChecks" size={size} color={color} />`；大于 0 时在右上角渲染 `fontSize: 10` 的无负偏移圆角徽标（超过 99 显示 `99+`），满足 Android 不裁切与 `fontSize >= 10` 约束。

## 2. Inbox / Tasks 跳转总线与共享摘要缓存

- `BotDock` 原本以本地 state 管理 `inboxOpen`。为保持改动最小且不破坏现有行为，在 `client/host-registry.ts` 的 `globalThis.__teamCollabHostRegistry.v1` 中增加：
  - `requestOpenBotInbox({ focusInterventionKey })` / `subscribeOpenBotInbox(listener)`：返回是否有已挂载 `BotDock` 接管。
  - `publishSharedBotSummaries` / `getSharedBotSummaries` / `useSharedBotSummaries` / `refreshSharedBotSummaries`：`BotDock` 在每次 `listBots` 后回写，顶栏按钮开启且缓存过期（`>= 4.5s`）时才发起去重轮询，避免重复 RPC。
- 点击行为：
  - 需介入项 → 打开 `BotInboxSheet` 并高亮对应行；无 `BotDock` 时回退 `openHostBotWorkbench` 直达对应线程。
  - 漂移告警任务 → `requestFocusBotTask` + `openHostBotWorkbench({ inspectorTab: "tasks", focusTaskId })`。
  - 「打开全部」 / `+N more` → 打开 `BotInboxSheet`；无 `BotDock` 时回退 `openHostBotGraph`。

## 3. 生命周期与幂等控制

- `createTasksHeaderButtonController` 按 `workspaceId` 维护 `Map<{ signature, registration }>`，签名包含 `${badgeCount}:${languageOverride}`：
  - 偏好关闭或未知工作区 → 立即 `remove()` 并删除缓存。
  - 签名未变 → 不重复注册也不调用 `update`。
  - 签名变化 → 原地 `registration.update({ title })`，不触发卸载重建。
  - 插件清理 `dispose()` → 置 `stopped = true`、移除全部注册并清理定时/防抖句柄。
