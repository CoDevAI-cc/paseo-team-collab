# 任务清单：add-header-tasks-button

- [x] 在 `shared/settings.ts` 新增 `showTasksHeaderButton: z.boolean().catch(false).default(false)` 及默认值，并在 `client/web.ts` 同步全部 6 处镜像逻辑（保持 `version: 1`）。
- [x] 在 `client/settings-screen.tsx` 的侧边栏视图偏好卡片新增开关，并在 `client/locales/en.json`、`client/locales/zh-CN.json` 补齐开关及 hint 双语文案。
- [x] 在 `client/tasks-header-badge.ts` 抽取纯徽标计数、列表均衡截断（上限 8 条）与顶栏按钮注册控制器。
- [x] 在 `client/host-registry.ts` 增加跨节点 `requestOpenBotInbox` 事件总线与 `sharedBotSummaries` 去重缓存，并在 `client/bot-dock.tsx` 与 `client/bot-inbox-sheet.tsx` 接入发布/打开/高亮逻辑。
- [x] 新增 `client/tasks-header-popover.tsx`（icon-only 图标徽标 + 分组轻列表 Popover + 跳转/回退）并在 `index.client.tsx` 接入 `syncTasksHeaderButton()` 及偏好/摘要/宿主/语言监听与清理。
- [x] 补齐 `tests/tasks-header-button.test.tsx`、`tests/settings-schema.test.ts`、`tests/host-registry.test.ts`、`tests/client-entry.test.ts` 与 `tests/native-styles.test.tsx` 测试，通过全量检查与 `preview:verify`。
- [x] 更新双语 `docs/guide*.md`、`README*.md`、`OVERVIEW*.md` 并归档 OpenSpec。
