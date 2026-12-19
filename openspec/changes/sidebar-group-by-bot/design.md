# 设计文档：Sidebar 按分派 Bot 分组与筛选

## 1. 双源数据架构（零新增 RPC，防 N+1）

1. **轻量首派锚点（Write-Once Metadata）**：
   - 键名：`team-collab.dispatched-bot`（独立于 `team-collab.owner`）。
   - 字段：`botId`、`botName?`、`botShortName?`、`botScope?`、`ownerMemberId?`、`teamSlug?`、`originHostId?`、`dispatchedAt`、`source: "create_workspace" | "dispatch" | "handoff" | "native_agent"`。
   - 写入时机：`bot_create_workspace`、`bot_dispatch_agent`（`create`/`send`）、`bot_handoff_workspace`、`agent.create.after` 仅在工作区尚无合法 `team-collab.dispatched-bot` 时写入一次，后续多 Bot 参与不覆盖首派记录。
   - `bot_assign_workspace` 不写入该键。
   - 跨 Host 交接导出/导入与落地透传保留该键。
2. **服务端批量聚合（`bots.sqlite` + 2s `liveAgentCache`）**：
   - 新增幂等索引：`idx_bot_task_links_workspace` 与 `idx_bot_dispatches_workspace`。
   - 新增 `bot_tombstones` 表在 `BotRuntime.deleteBot` 前留存 `name / short_name / scope / owner_member_id / team_slug / maintainer_member_ids_json / deleted_at`；重新创建同 ID Bot 时清除 tombstone。
   - `BotMemoryStore.queryWorkspaceBotActivity(workspaceIds?)` 每 Host 仅执行 2 条索引 SQL：
     - `bot_task_links l JOIN bot_tasks t` 使用 `COALESCE(NULLIF(TRIM(l.workspace_id), ''), CASE WHEN l.kind = 'workspace' THEN l.target_id END) AS resolved_workspace_id`，同时召回 `kind = 'agent'` 且 `workspace_id` 为空的历史行交由 `liveMap` 反查；
     - `bot_dispatches` 按 `workspace_id` 批量查询。
   - 复用既有 `teamCollabSidebarSnapshotRpc`（新增可选入参 `actorMemberId` 与出参 `workspaceBots`、`botCatalog`）与 `teamCollabTriageSnapshotRpc`（非 `unchanged` 帧附带 `workspaceBots`、`botCatalog`）。
   - `snapshotCache` 缓存未按视角过滤的原始工作区基础数据，每次响应按当前 `actorMemberId` 裁剪 `workspaceBots` 与 `botCatalog`，避免跨视角缓存串漏。

## 2. 隐私 fail-closed 规则（H1）

- 在世 Bot：严格按 `canMemberViewBot(bot, actorMemberId, memberTeams)` 裁剪。
- 已删除 Bot（`botStore.getBot(botId) === null`）：
  1. 命中 `bot_tombstones`：按 tombstone 的 `scope / ownerMemberId / teamSlug / maintainerMemberIds` 调用 `canMemberViewBot`；
  2. 未命中 tombstone 但 `workspace.metadata["team-collab.dispatched-bot"]` 含同 `botId` 且有 `botScope`：按 metadata 构造范围对象调用 `canMemberViewBot`；
  3. 均未命中但存在 `(workspaceId, botId)` 关联的 `bot_tasks` 且 `requester_kind === "member" && requester_id.toLowerCase() === actor`：仅对该请求者可见；
  4. 其余一律过滤，禁止输出 `isDeleted: true`。
- 客户端对 `workspace.metadata["team-collab.dispatched-bot"]` 执行二次隐私核验；对缺少 `botScope` 的遗留元数据且未在服务端 `botCatalog`/`workspaceBots` 出现时默认隐藏。

## 3. 主分组归属 4 级优先级与去重

每个 Workspace 严格仅渲染 1 行，纯函数 `resolveWorkspaceBotAttribution` 按以下顺序选取唯一主 Bot：

1. **Tier 1a（活跃 Agent）**：`hasActiveAgent === true`（未归档且处于 `initializing | running | waiting_permission | needs_input`，或 `liveMap` 缺失时 `bot_dispatches.status === "running"`）；同层按 `activeAgentLastActivityAtMs DESC → isInitial DESC → firstSeenAtMs ASC → botId ASC`。
2. **Tier 1b（活跃 Task）**：无 Tier 1a，存在 `hasActiveTask === true`（仅 `pending | in_progress | waiting | blocked`，排除 `done | cancelled`）；同层按 `activeTaskUpdatedAtMs DESC → isInitial DESC → firstSeenAtMs ASC → botId ASC`。
3. **Tier 2（首派 Bot）**：无活跃项，取 `isInitial === true`（优先可见 `metadata` 首派锚点，历史无 metadata 则取 SQLite 最早关联记录）；同层按 `firstSeenAtMs ASC → lastActivityAtMs DESC → botId ASC`。
4. **Tier 3（`@system-bot` 兼容）**：无具体可见 Team/Personal Bot，但 `owner.kind === "bot" || owner.id === "system-bot"`，归入 `bot:__system_bot__`。
5. **Tier 4（人工兜底）**：其余工作区归入 `bot:__manual__`。

- `SidebarGroupKind` 新增 `"dispatched_bot"` 与 `"manual_no_bot"`，保持既有 `"bot"` 专用于 `groupBy === "owner"` 的 `@system-bot` 组，避免误触发 Owner 拖拽、成员成本徽章与 `@owner` 隐藏逻辑。
- 默认分组顺序：`Pinned` → 在世 Bot（按名称/ID 排序）→ 已删除 Bot（按名称/ID 排序）→ `@system-bot` → `Manual / No Bot`；支持 `prefs.sectionOrder["bot"]` 自定义顺序。

## 4. 向后兼容与多 Host 刷新（H3）

- `SidebarGroupBySchema` 新增 `"bot"`，保持 `sidebarDevicePreferencesSettings.version = 1`。
- `SidebarFacetFiltersSchema` 所有数组字段统一 `.catch(() => []).default([])` 并新增 `botIds`；`SavedViewsStore.list()` 缓存克隆显式拷贝 `botIds`。
- 旧 Daemon / 上游 Paseo 节点无 `workspaceBots` / `botCatalog` 时，客户端自动回退到可见 `metadata` / `@system-bot` / `Manual / No Bot`，零报错。
- `mergePartialSnapshot` 按 `workspaceId` 增量更新 `workspaceBots` 并保留最新 `botCatalog`。
- `usePeriodicHostSnapshotRefresh` 监听 `actingMemberId` 变化立即并发拉取，`host-registry` 按 `actorKey` 隔离在途全量请求并用单调 `snapshotRequestSeq` 丢弃过期响应；`sharedTriageFeed` 的 `triggerSignature` 纳入 `actingMemberId` 触发无 `sinceRevision` 的即时全量刷新。
