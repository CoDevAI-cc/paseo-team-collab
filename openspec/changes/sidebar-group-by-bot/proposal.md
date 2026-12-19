# 提案：Sidebar 按分派 Bot 分组与筛选

> 本文档定义 `paseo-team-collab` 侧边栏「按分派 Bot 分组与筛选」的变更范围与决策基线。双源架构、优先级 tie-break 算法与兼容降级细节见 [design.md](design.md)，规格与验收场景见 [specs/sidebar-bot-grouping/spec.md](specs/sidebar-bot-grouping/spec.md)，分批实施清单见 [tasks.md](tasks.md)。

## 1. 背景与现状缺口

1. **缺少分派 Bot 分组维度**：`SidebarGroupBy` 仅支持 `owner | host | project | pr | status | label | none`，无法按实际分派/执行该工作区的 Team Bot 归组查看。
2. **元数据未记录首派 Bot**：`bot_create_workspace`、`bot_dispatch_agent`、`bot_handoff_workspace` 与原生 `create_agent` 兜底 Hook 仅维护 `team-collab.owner`（人类归属与 Git 凭据）或 `bots.sqlite` 任务链接，未在 `workspace.metadata` 写入独立的首派 Bot 锚点。
3. **筛选口径割裂**：既有 `quickFilter: "bot"` 仅匹配 `owner.kind === "bot" || owner.id === "system-bot"`，无法覆盖人类成员名下由 Team Bot 分派推进的工作区；多维分面筛选（Faceted Filters）缺少 `botIds` 维度。
4. **隐私与历史记录缺口**：删除 Bot 时 `deleteBotData` 删除 `bot_dispatches` 与配置定义但保留 `bot_tasks`/`bot_task_links`，缺少 tombstones 用于对已删除私有 Bot 执行 fail-closed 鉴权；`bot_task_links` 缺少 `workspace_id` 索引。

## 2. 已拍板产品决策（D1–D4）与加固约束（H1–H3）

1. **D1 跨 Host 合并粒度**：按逻辑 `botId` 跨 Host 合并分组与筛选（与 `groupBy: "owner"` 一致），如需缩小节点范围可叠加 Host 筛选。
2. **D2 个人 Bot 隐私可见性**：严格沿用 `canMemberViewBot`，服务端与客户端双重 fail-closed。
3. **D3 行内角标展示**：
   - `groupBy === "bot"`：隐藏与分组标题重复的主 Bot 名称；仅多 Bot 参与时在元数据行展示紧凑 `<Icon name="Bot" /> +N` 药丸（不增行高，保持 `fontSize >= 10`）。
   - `groupBy !== "bot"`：`standard`/`custom` 密度下展示轻量 `<Icon name="Bot" /> <shortName|name>`（多 Bot 附 `+N`），`compact` 密度下隐藏。
   - 悬浮 `(i)` 详情卡始终展示全部参与 Bot 及其活跃/首派标记。
4. **D4 `quickFilter: "bot"` 文案**：改为 `"Bots"` / `"Bot 分派"`（移除等宽 `mono: true`），`sidebarView.groupBot` 保留 `"@system-bot"` 用于兼容分组。
5. **H1 已删除私有 Bot 隐私 fail-closed**：在 `bots.sqlite` 新增 `bot_tombstones` 表在删除前记录快照；无法证明当前 `actorMemberId` 有权查看的已删除 Bot 严格过滤，禁止无条件返回 `isDeleted: true`。
6. **H2 `bot_task_links` 历史记录防漏查**：`queryWorkspaceBotActivity` SQL 使用 `COALESCE(NULLIF(TRIM(l.workspace_id), ''), CASE WHEN l.kind = 'workspace' THEN l.target_id END)` 并覆盖 `kind = 'agent'` 经 `liveMap` 反查，确保无新 metadata 的历史存量工作区完整召回。
7. **H3 切换 `actingMemberId` 即时刷新**：切换视角后立即带新 `actorMemberId` 并发刷新 `teamCollabSidebarSnapshotRpc` 与 `teamCollabTriageSnapshotRpc`（不等 30s 轮询），并以单调请求序号丢弃过期乱序响应。

## 3. 不做清单

- **不改动** `<BotDock />` 任何交互（不做点击 BotDock 过滤侧边栏联动）。
- **不改变** `team-collab.owner` 语义：Git 凭据、提交署名与 `AttributionGuard` 继续归属人类成员。
- **不将** `team-collab.attached-bots`（顾问挂载 Bot）混入分派 Bot 归属。
- **不升级** `sidebar-device-prefs` 的 `version: 1`，不改动 `package.json` 版本号与 README 版本徽章。
