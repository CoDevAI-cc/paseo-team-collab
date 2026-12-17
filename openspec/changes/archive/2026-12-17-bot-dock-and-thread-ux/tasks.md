# 任务清单：Sidebar BotDock 与 Bot 多话题治理

## 里程碑 M1：BotDock 排序、可见性与聚合收件箱

- [x] **M1.1 共享纯逻辑与契约**
  - `shared/bots.ts`：新增 `BotDockScopeFilterSchema`、收件箱条目标识 Schema（剥离进化 Markdown 正文）、`computeBotDockReorder` / `computeBotDockDragDrop` / `computeBotDockTogglePin`（强制维持 `botOrder ⊇ pinnedBotKeys`）、`computeBotDockAlertSummary`、`sortBotsByUrgency`、`pickQuickJumpThreads`
  - `shared/settings.ts`：`SidebarDevicePreferencesSchema` 新增 `botDockScopeFilter`（`.catch("all").default("all")`，保持 `version: 1`）
  - `shared/bot-contracts.ts` 与 `shared/contracts.ts`：导出 `teamCollabBotsInboxRpc` 及全部新增类型与辅助函数
- [x] **M1.2 服务端收件箱聚合**
  - `server/bot-memory.ts`：新增 `listPendingEvolutionSummariesForBots`、`listRecentDelegationsForBots`、`listRecentTriggerRunsForBots`
  - `server/bot-runtime.ts`：新增 `getBotInbox`（可见性过滤、汇聚 `needsInput` / `pendingEvolution` / 近 24 小时动态、调度独立话题存在性解析、容量上限控制）
  - `index.server.ts`：注册 `teamCollabBotsInboxRpc` handler
- [x] **M1.3 客户端状态、拖拽与注册表接线**
  - `client/web.ts`：同步 `botDockScopeFilter` 到偏好读取/比较/差分/克隆函数；新增原子 `updateBotDockOrder` 与 Web 端横向拖拽 Hook `useWebBotDockDragItem`
  - `client/host-registry.ts`：新增 `getBotInbox` 宿主方法、扩展 `openBotWorkbench` 的 `inspectorTab` 参数、新增响应式 `activeBot` 存储与 `useActiveTeamCollabBot`
  - `index.client.tsx`：接线 `getBotInbox` 与 `inspectorTab` 参数传递
  - `client/bot-workbench-screen.tsx`：同步活跃 Bot 状态，响应 `params.inspectorTab` 跳转指定 Tab
  - `preview/host.tsx`：补充 `getBotInbox` 演示桩数据
- [x] **M1.4 UI 组件与多语言文案**
  - `client/bot-avatars.tsx`：分离普通未读消息数字与待审进化提案角标
  - `client/bot-inbox-sheet.tsx`：新建跨主机零 Token 实时聚合收件箱弹窗（待我处理 + 紧急度排序全量 Bot 与话题直达 + 近 24 小时动态），保持无嵌套 `<Pressable>` 与原生样式合规
  - `client/bot-dock.tsx`：持久化 `scopeFilter`、当前 Bot 高亮态、拆色聚合告警徽标、桌面端可见容量测量与 `+N` 入口、卡片外包拖拽与兄弟 `⋯` 菜单按钮、菜单内置快捷直达话题、移动端 1 行紧凑摘要条
  - `client/locales/en.json`、`client/locales/zh-CN.json`：补齐全部中英文键与插值占位符
- [x] **M1.5 M1 测试与全量验收门禁**
  - 更新 `tests/settings-schema.test.ts` 与 `tests/host-registry.test.ts` 偏好结构断言
  - `tests/bots-runtime.test.ts`：覆盖统一排序模型不变量、紧急度排序、话题挑选与 `getBotInbox`
  - `tests/bots-ui.test.tsx`：覆盖选中高亮、置顶移动回归、Web 拖拽/菜单重排、`BotInboxSheet` 按需拉取与跳转、移动端紧凑条原生样式零违规
  - 运行 `npm run check` 全绿，并通过 `@CTO` `review_changes` 验收

---

## 里程碑 M2：ThreadPicker 与话题生命周期治理

- [x] **M2.1 数据表与契约升级**
  - `server/bot-memory.ts`：`bot_threads` 幂等增列 `kind` / `source_agent_ref` / `pinned_at` / `title_source` / `delegation_settled_at` 及索引，回填历史委派与定时话题类型，旧标题置 `title_source = 'user'`
  - `shared/bots.ts`：`BotThreadSummary` 增加对应字段，`archivedReason` 扩展 `"auto_stale"`（`.catch("user")`）
  - `shared/settings.ts` & `client/web.ts`：`SidebarDevicePreferences` 新增 `botWorkbenchInspectorOpen`（默认 `false`）
  - `shared/bot-contracts.ts` & `index.server.ts`：新增 `teamCollabBotsThreadsBatchArchiveRpc`，`thread_update` 增加 `pinned?: boolean`
- [x] **M2.2 服务端生命周期与未读收紧**
  - `server/bot-runtime.ts` / `server/bot-delegation.ts`：委派话题创建拼接任务前 40 字并写 `source_agent_ref`；回传结果标记 `delegation_settled_at`；7 天闲置 `auto_stale` 归档 sweep 与同调用方再委派复活；批量归档统一入口（单次 primary 重提升，绝不误归档人工与主话题）
  - `server/bot-runtime.ts`：收紧未读判断，仅 `human` 或需人工介入状态计入未读
- [x] **M2.3 工作台减负与 `ThreadPicker` 组件**
  - 新建解耦的 `client/thread-picker.tsx`（搜索、三类分组折叠、置顶/重命名/归档、多选批量归档、一键清理已结算委派、`createdBy` 标记）
  - `client/bot-workbench-screen.tsx`：顶栏收敛为当前话题按钮 + `<= 4` 个 Bot 级按钮；Inspector 改默认收起持久化抽屉（`<1100px` 浮层覆盖）
- [x] **M2.4 M2 测试与全量验收门禁**
  - 覆盖迁移回填、7 天 `auto_stale` 归档与复活、批量归档守卫、未读收紧、ThreadPicker 交互与原生样式守卫
  - 运行 `npm run check` 全绿，并通过 `@CTO` `review_changes` 验收

---

## 里程碑 M3：空白话题自动命名与 `@Bot` 发现增强

- [x] **M3.1 空白人工话题自动命名**
  - `server/bot-runtime.ts`：`createThread` 无标题非主话题写 `title_source = 'default'`；首条消息清洗截取 `<= 24` 字落盘并切为 `'auto'`；采纳宿主异步标题更新；手动改名锁定 `'user'`
- [x] **M3.2 `@Bot` 未挂载发现与提示**
  - `server/bot-delegation.ts`：`team_bot_list` 附带可见但未挂载的 Bot 列表；`team_bot_delegate` 针对未挂载可见 Bot 返回显式 `attach_required` 与操作提示
- [x] **M3.3 宿主需求备忘与 M3 全量验收**
  - 在 `openspec/changes/bot-dock-and-thread-ux/` 补充 Paseo 宿主 `@` 自动补全与命名 API 需求备忘
  - 补齐自动命名与未挂载引导单测，运行 `npm run check` 全绿，并通过 `@CTO` `review_changes` 验收
