# 技术设计：Sidebar BotDock 与 Bot 多话题治理

本文档按 M1 / M2 / M3 三个里程碑给出共享契约、服务端持久化与运行态、客户端状态及跨端 UI 设计。所有代码遵循仓库约束：客户端与共享层仅使用允许的宿主模块，禁止在原生组件树中使用 Web 专用样式与嵌套 `<Pressable>`，所有持久化偏好字段保持 `version: 1` 并带 `.catch().default()`。

---

## 一、M1：BotDock 排序、可见性与聚合收件箱

### 1.1 统一排序与置顶模型（`shared/bots.ts`）

保持单一不变量：`botOrder ⊇ pinnedBotKeys`，且 `pinnedBotKeys` 中元素相对顺序与 `botOrder` 前缀一致。

- `computeBotDockReorder({ sortedKeys, pinnedKeys, existingOrder, targetKey, targetIndex })`：
  1. 对当前可见序 `sortedKeys` 去重后，移除 `targetKey` 得到 `remainingKeys`。
  2. 将 `targetIndex` 钳位至 `[0, remainingKeys.length]` 并插回得到 `nextVisibleOrder`。
  3. 计算 `otherPinnedCount`（`remainingKeys` 中仍属于 `pinnedKeys` 的数量）。位置规则：若 `targetIndex < otherPinnedCount`，`targetKey` 设为置顶；若 `targetIndex > otherPinnedCount`，`targetKey` 取消置顶；若恰好落在边界 `targetIndex === otherPinnedCount`，保留 `targetKey` 原置顶态。
  4. 将 `existingOrder` / `pinnedKeys` 中当前未在线主机（disconnected host）的历史 key 保留在末尾，生成最终 `{ pinnedBotKeys, botOrder }`，确保 `sortBotsForDock(items, pinnedBotKeys, botOrder)` 精确还原 `nextVisibleOrder`。
- `computeBotDockDragDrop(...)` 与 `computeBotDockTogglePin(...)` 均收敛到同一套约束输出，消除双数组不同步。
- 客户端 [web.ts](../../../client/web.ts) 新增原子更新函数 `updateBotDockOrder(pinnedBotKeys, botOrder)`，在单次 `updateSidebarPreferences` 中落盘两字段，避免 CAS `save(values, revision)` 竞态丢更新。

### 1.2 设备偏好与跨端状态同步（`shared/settings.ts`、`client/web.ts`、`client/host-registry.ts`）

- `SidebarDevicePreferencesSchema` 新增 `botDockScopeFilter: z.enum(["all", "team", "mine"]).catch("all").default("all")`，不升版本号、不加 `.strict()`。
- [client/web.ts](../../../client/web.ts) 同步更新 `SidebarPreferences`、默认常量、`cloneSidebarPreferences`、`normalizeSidebarPreferences`、`sidebarPreferencesEqual`、`diffSidebarPreferences`，并新增 Web 专用横向拖拽 Hook `useWebBotDockDragItem`（严格包裹在 `Platform.OS === "web"` 内，按元素水平中点判断 `"before" | "after"`）。
- [client/host-registry.ts](../../../client/host-registry.ts) 在全局注册表状态 `GlobalRegistryV1State` 中增加当前活跃 Bot 状态：`activeBot: { hostId, botId, threadId } | null`，提供 `setActiveTeamCollabBot` / `useActiveTeamCollabBot`；`BotWorkbenchScreen` 挂载与切换话题时更新，卸载时仅在仍匹配当前 Bot 时清空。
- `openBotWorkbench` 参数扩展可选 `inspectorTab?: "soul" | "memory" | "mcp" | "skills" | "triggers"`，支持点击进化提案直达 `soul` 或 `skills` 审查面。

### 1.3 按需收件箱 RPC（`shared/bot-contracts.ts`、`server/bot-memory.ts`、`server/bot-runtime.ts`、`index.server.ts`）

为避免给 5 秒轮询的 `team_collab.bots.list.request` 增加大字段负载，新增按需 RPC `team_collab.bots.inbox.request`：

- **输入**：`{ actorMemberId?: string | null, sinceHours?: number }`（`sinceHours` 范围 `1..72`，默认 `24`）。
- **输出**：
  - `hostId: string`
  - `pendingEvolution`: 仅返回 `{ proposalId, botId, botName, target, skillId, title, createdAt }`（**显式剥离** `proposedMarkdown` 与 `rationale`，上限 200）。
  - `needsInput`: 汇总当前成员可见 Bot 下所有 `waiting_permission | needs_input | error` 活跃话题 `{ botId, botName, threadId, threadTitle, status, pendingPermissions, lastActivityAt }`（按严重度与最近活动排序，上限 200）。
  - `activities`: 合并近 `sinceHours` 小时内 `bot_delegations`（`kind: "delegation"`，带 `threadId`）与非委派 `bot_trigger_runs`（`kind: "schedule" | "event" | "manual"`，带 `triggerRunId`；仅在调度器使用独立话题且该确定性线程 `thr_sched_<sha256(botId:scheduleId)[:12]>` 仍活跃时附带 `threadId`，否则为 `null`），按时间倒序上限 100。
- **前端刷新**：打开 `BotInboxSheet` 时请求各可用主机；打开期间仅在 `bots.list` 轮询结果的聚合计数（`interventionCount` / `unreadMessageCount` / `evolutionCount` / `delegatedRunningCount`）发生变化时触发刷新，不新增定时器，使用单调递增序列号防止竞态覆盖。

### 1.4 告警拆色与 UI 结构（`client/bot-avatars.tsx`、`client/bot-dock.tsx`、`client/bot-inbox-sheet.tsx`）

- `computeBotDockAlertSummary(summaries)` 区分三类信号：
  - `interventionCount`：待审批 / 待回复 / 报错需要人类处理的计数。
  - `unreadMessageCount`：未读消息计数（`unreadThreadCount` 或扣除 `pendingEvolutionCount` 后的未读，不再把待审进化提案算作红点消息）。
  - `evolutionCount`：`pendingEvolutionCount` 合计。
- `BotAvatar` 接收可选 `unreadMessageCount` 与 `evolutionCount`，在无阻塞状态且无未读消息但存在待审进化提案时显示独立强调色标识（而非红色消息数字）。
- `BotDock`：
  - 展开态通过 `onLayout` 测量容器可用宽度计算可见卡片槽位，超出时尾部固定展示 `+N` 入口；每个卡片外层 `<View>` 挂载 Web 拖拽 ref 与左右落点指示条，内部放置两个**兄弟 `<Pressable>`**（主卡片点击打开 Bot，右上/右下 `⋯` 按钮打开菜单，禁止嵌套 `<Pressable>`）。
  - 菜单 Modal 内附带 `pickQuickJumpThreads(threads, 3)` 最近/高优话题直达项。
  - `isCompactOrTouch` 模式默认 1 行紧凑摘要条，显示拆色聚合告警徽标、过滤态标签（非 `all` 时）、前导 Bot 胶囊与 `+N`/全部入口按钮。
- `BotInboxSheet` 按「待我处理」→「全部 Bots（`sortBotsByUrgency`，带置顶/上下移与直达话题胶囊）」→「近 24 小时动态」三段渲染，所有按钮保持兄弟关系且遵守 React Native 样式规则。

---

## 二、M2：ThreadPicker 与话题生命周期治理（架构蓝图）

### 2.1 SQLite 表增量迁移（`server/bot-memory.ts`、`shared/bots.ts`）

走既有的 `PRAGMA table_info(bot_threads)` + 幂等 `ALTER TABLE` 模式：

- `kind TEXT NOT NULL DEFAULT 'human'`（枚举 `human | delegation | schedule`）
- `source_agent_ref TEXT`（新委派写入 `<hostId>:<agentId>`，存量回填 `NULL`）
- `pinned_at TEXT`（用户置顶时间戳，独立于 `is_primary`）
- `title_source TEXT NOT NULL DEFAULT 'user'`（枚举 `user | auto | default`；存量回填 `'user'`，保证既有标题不被改动）
- `delegation_settled_at TEXT`（委派结果回传 `caller` 时写入，复活时置 `NULL`）
- 索引：`idx_bot_threads_kind` on `(bot_id, kind, archived_at, last_activity_at DESC)` 与 `idx_bot_threads_sweep` on `(archived_at, kind, delegation_settled_at)`。
- 存量 `kind` 回填：`thread_id LIKE 'thr_del_%' OR title LIKE 'Delegate · %'` 或在 `bot_delegations.bot_thread_id` 中存在则标 `delegation`；`thread_id LIKE 'thr_sched_%' OR title LIKE 'Auto · %'` 标 `schedule`；其余标 `human`。
- `BotThreadSummarySchema.archivedReason` 扩展为 `z.enum(["user", "paseo_archived", "auto_stale"]).nullable().catch("user").optional()`。

### 2.2 生命周期、未读收紧与批量归档 RPC

- **委派标题**：`ensureDelegationThread` 生成 `Delegate · <caller> · <task前40字>`。
- **7 天自动归档与复活**：
  - 后台 sweep（每 30 分钟执行一次，每次最多处理 200 条陈旧委派话题；历史存量较多时会在后续轮次平滑排空）仅扫描 `kind = 'delegation' AND archived_at IS NULL AND delegation_settled_at <= now - 7d` 且无活跃运行态与待审批权限的行，写入 `archived_at` 与 `archived_reason = 'auto_stale'`。
  - 再次委派同一 `source_agent_ref` 时，若确定性线程存在且 `archived_reason = 'auto_stale'`，自动解除归档并清空 `delegation_settled_at` 复用原会话通道；若为人工归档（`"user"`），沿用现有新建随机 ID 逻辑。
  - `updateThread` 允许对 `auto_stale` 话题执行 `archived: false` 手动恢复（仅 `"paseo_archived"` 保持禁止恢复）。
- **未读口径收紧**：仅 `kind === "human"` 或出现 `waiting_permission | needs_input | error` 需人类介入的话题计入未读；普通后台委派或定时完成不再产生主未读红点。
- **批量归档 RPC**：新增 `team_collab.bots.threads_batch_archive.request`，输入使用可辨识联合 `mode: { kind: "ids", threadIds } | { kind: "settled" }`，禁止归档 `is_primary`，主话题重提升在整批结束后最多执行一次，输出显式包含 `archivedThreadIds` 与 `failed`。
- **`thread_update` 置顶支持**：增加可选 `pinned?: boolean` 更新 `pinned_at`。

### 2.3 工作台布局收敛与 `ThreadPicker`（`client/bot-workbench-screen.tsx`、`client/thread-picker.tsx`）

- 顶栏移除 `320px` 横滑芯片条，改为「当前话题选择器按钮 + `<= 4` 个 Bot 级按钮（设置、Triggers、Inspector、更多）」。
- `SidebarDevicePreferences` 增加 `botWorkbenchInspectorOpen: z.boolean().catch(false).default(false)`；Inspector 默认收起，宽度 `< 1100px` 时浮层覆盖不挤压聊天区。
- 独立 `ThreadPicker` 组件（列表体与容器解耦，桌面弹窗 / 移动全高 Sheet）：内置搜索框、单列表分组（`human` 优先按需处理 > 置顶 > 主话题 > 最近活跃；`delegation` 默认折叠显计数，有进行中/待审批自动展开，带「归档全部已结算」；`schedule` 默认折叠，有异常或未读浮出）、行内展示 `createdBy` 归属标记与相对时间、单条重命名/置顶/归档及多选批量归档。

---

## 三、M3：空白话题自动命名与 `@Bot` 发现增强（架构蓝图）

### 3.1 空白人工话题确定性自动命名（`server/bot-runtime.ts`、`server/bot-memory.ts`）

- 新建人工话题时若用户未传入 `title`，`title_source` 记为 `'default'`；填入标题则记为 `'user'`；主话题初始不改名。
- 当 `title_source === 'default'` 的非主人工话题收到首条用户消息时：
  1. 同步对消息文本执行去前缀、去换行与空白折叠，截取不超过 24 个字符作为标题并写入，同时将 `title_source` 更新为 `'auto'`，并尝试调用 `agents.ref(thread.agentId).setTitle(...)`。
  2. 若随后观测到宿主侧将该 Agent 的标题更新为非空且不同于默认占位符的值，且本地仍为 `title_source === 'auto'`，则采纳宿主标题。
  3. 用户通过重命名接口修改标题时，将 `title_source` 锁定为 `'user'`，后续不再自动覆盖。
- 注：因宿主尚未向插件暴露 `naming-manager` API，暂不通过临时子 Agent 触发额外 LLM 命名；后续在宿主能力对齐后再以显式 opt-in 方式接入。

### 3.2 `@Bot` 发现增强与宿主需求备忘（`server/bot-delegation.ts`）

- `team_bot_list` 返回体除已挂载 Bot 详情与实时状态外，补充列出「当前调用方成员可见但尚未挂载到本 Agent 的其他 Bot 摘要（ID、名称、短名、职责说明）」。
- `team_bot_delegate` 在目标 `botId` 属于可见 Bot 但未在 `attachedBotIds` 中时，返回显式结构化引导（`attach_required` 及如何在输入框下方或 Bots 面板挂载该 Bot 的一步操作指引），避免只报冷冰冰的错误文本。
- 在 OpenSpec 中附带一份给 Paseo 宿主的接口需求摘要：建议 `PluginComposer` 补充输入监听与 `@` 补全提供者接口，并向插件暴露宿主级轻量命名服务。
