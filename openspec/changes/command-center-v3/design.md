# 技术设计：协作指挥台 v3（command-center-v3）

## 1. PR-1 后端口径与拓扑快照扩展（`user_version = 18`，零迁移）

### 1.1 RPC 复用与向后兼容扩展

沿用现有 `team_collab.bots.topology.request`（`definePermittedRpc`，`permissions: ["workspace.read"]`），输入参数保持兼容；输出 `BotGraphTopologyPayloadSchema` 新增可选字段：

```ts
droppedCounts?: {
  tasks: number;           // 源查询被 LIMIT 截断丢弃的 tasks 行数
  dispatches: number;      // 源查询被 LIMIT 截断丢弃的 dispatches 行数
  delegations: number;     // 源查询被 LIMIT 截断丢弃的 delegations 行数
  triggerRuns: number;     // 源查询被 LIMIT 截断丢弃的 trigger_runs 行数
  taskEvents: number;      // 源查询被 LIMIT 截断丢弃的 task_events 行数
  taskFlowTasks?: number;  // 可选：TaskFlow 180 节点上限裁剪计数
};
droppedActiveCount?: number; // 被安全上限丢弃的活跃/阻塞项总数（正常应为 0）

triggerRunSummary?: {
  total: number;
  succeeded: number;        // status === "completed"
  failed: number;           // status === "failed" | "blocked_*"
  unsettled: number;        // status === "queued" 或 settlement_status IS NOT NULL AND settled_at IS NULL
  fallbackCount: number;    // fallback_reason 非空且非空白的条数
  topFallbackReasons: Array<{
    reason: string;         // 经 redactSecrets + 截断（<= 80 chars）
    count: number;
  }>;                       // 按 count 降序、最多 5 条
};

commandCenterSummary?: {
  rootThreads: {
    total: number;
    settled: number;        // ready_to_archive 或非活跃且无 pending_reply
    active: number;
    needsReply: number;
  };
  rootTasks: {
    total: number;
    done: number;
    inProgress: number;
    pendingConfirm: number; // driftState === "pending_confirm" 或 status === "waiting"
    blocked: number;
    cancelled: number;
  };
  subtasks: {
    total: number;
    done: number;
    inProgress: number;
    pendingConfirm: number;
    blocked: number;
    cancelled: number;
  };
  crossBotOwnership: Array<{
    ownerBotId: string;
    totalSubtasks: number;
    done: number;
    inProgress: number;
    pendingConfirm: number;
    blocked: number;
  }>;
};
```

现有 `truncated` 布尔对象、所有边字段及节点字段全部保留不变。`BotGraphTopologyEdge` 和 `BotGraphAggregatedTopologyEdge` 新增可选字段 `dedupedTaskCount` / `dedupedCount`（按 `taskId` 或回退边项稳定 key `item.kind:item.id` 去重计数）。

### 1.2 SQL 活跃/阻塞置顶与丢弃计数

在 `server/bot-memory.ts` 为以下 5 类查询增加活跃/阻塞优先排序（`CASE WHEN <active_or_blocked> THEN 0 ELSE 1 END ASC`）与对应精确计数方法：

- `bot_tasks`：`status IN ('pending', 'in_progress', 'waiting', 'blocked')` 置顶（其内部 `blocked` 最高），仅对终态记录按 `updated_at DESC` 截断；
- `bot_dispatches`：`status = 'running'` 置顶；
- `bot_delegations`：`status IN ('running', 'waiting_permission', 'needs_input')` 置顶；
- `bot_trigger_runs`：`status = 'queued' OR (settlement_status IS NOT NULL AND settled_at IS NULL)` 置顶；
- `bot_task_events`：关联活跃/阻塞任务或近期 `created_at DESC` 优先（同时保留原有窗口语义，不误丢近期变更）。

同步新增计数 SQL（按相同 `WHERE` 条件计算总量与活跃量）：

- `droppedCounts[k] = max(0, totalMatching - returnedCount)`
- `droppedActiveCount = sum(max(0, activeMatching[k] - activeReturned[k]))`
- 保持 `truncated[k] = droppedCounts[k] > 0` 向后兼容。

### 1.3 `listWorkspaceHandoffs()` 跨成员权限边界

`server/usage-ledger.ts` 的 `listWorkspaceHandoffs(workspaceIds)` 在 `workspaceIds !== undefined && uniqueIds.length === 0` 时返回空 Map，不会退化为全表扫描。
在 `BotGraphService.computeTopology` 中：

1. 先计算 `visibleWorkspaceIds`：从 `workspacesById` 中仅保留**未归属他人私有 Bot**且（属于当前可见 Bot、或属于当前 `actorMemberId`、或被当前可见任务的 `links` 引用且未被不可见 Bot 拥有）的工作区 ID；
2. 若 `visibleWorkspaceIds.length === 0`，直接跳过调用（或传入 `[]`）；
3. 拿到 handoff 记录后，仍再次校验 `prevBot` 可见、`currBot`（若目标为 Bot）可见且 `currBot !== prevBot`、以及工作区未归属不可见 Bot；目标为 `member:` 时仅在当前成员可见范围内暴露（同成员、或存在可见关联任务/队伍成员）。

### 1.4 `flat` 误判修复与跨 `kind` 去重

在 `shared/bot-graph-archetype.ts` 的 `inferOrgArchetype` 中：

- 仅在解析协作边（`delegation` / `cross_bot_task` / `bot_bot_active`）时，允许传入可选映射或按拓扑结构将 `thread:<id>`、`task:<id>` 端点折叠为归属 `bot:<id>`；
- 当输入同时包含 `threads` / `tasks`（或调用方传入 `resolveBotNodeKey`）时，先折叠端点再剔除自环与不可见 Bot，保留 PR #213 的 `filteredEdges.length === 0` 提前返回语义不变；
- `shared/bot-graph-model.ts` 在 `aggregateFoldedTopologyEdges` 新增跨 `kind` 去重计数（按 `item.kind === "task" ? task:<id> : item.rootTaskId ? task:<rootTaskId> : <item.kind>:<item.id>` 去重），输出 `dedupedTaskCount` 与 `dedupedCount`；同时提供纯函数 `dedupeCrossKindEdgeItems(edges)` 供后续前端分层图/生态图直接复用，不破坏既有 `count` 与 `edgeKey` 字段。

### 1.5 `bot_trigger_runs` 保留保护与摘要聚合

- 提供 `BotMemoryStore.pruneExpiredTriggerRuns({ retentionDays, nowMs, maxDelete })` 保护性清理方法：
  - 绝不删除 `status = 'queued'` 的记录；
  - 绝不删除 `settlement_status IS NOT NULL AND settled_at IS NULL` 的未结算记录；
  - 对 `status = 'failed'` 或 `fallback_reason IS NOT NULL` 的记录强制保留更长窗口（默认至少 `max(retentionDays, 30)` 天或显式 `errorRetentionDays`），避免排障线索丢失；
  - 默认 `retentionDays` 最小钳制为 `7` 天。
- 在 `BotGraphService` 中基于当前窗口可见 `bot_trigger_runs`（跳过不可见任务关联的 run）汇总 `triggerRunSummary`，`fallback_reason` 经 `sanitizeTextPreview(..., 80)`（内部含凭据脱敏）后聚合并按频次降序取 Top 5。

### 1.6 刷新缓存（coalescing + 短 TTL + 写代数失效）与批量查询

- `BotGraphService` 在原有 `topologyInFlight` 并发单飞基础上，增加短 TTL 结果缓存（默认 `3_000ms`，构造参数可配置 `topologyCacheTtlMs`）；
- 缓存 Key 与单飞 Key 统一包含：`hostId`、`hostName`、`viewerHostId`、`sharePresenceSummary`、`actorMemberId`、actor 团队权限指纹、roster/bots 指纹、`mode`、`includeHidden`、`includeHistory30d`、`focusRootIds`、`paseo` 实例 ID、`taskWriteGen`、`graphWriteGen`、显式 `nowMs`（live 模式不入 key，改用 TTL 控制）。不同 `actorMemberId` 绝不串缓存；
- 增加单调递增 `writeGeneration` 与 `invalidateTopologyCache()` 方法，在 `index.server.ts` 接入 `botTaskService.addSubscriber(...)`（覆盖全部 `notifyGraphSync`、`emitTaskChange`、bot CRUD、settings 变更与 deliveryGate 变更）时立即递增并清空缓存；
- 批量查询消除 N+1：
  - 在 `BotMemoryStore` 新增 `listThreadsForBots(botIds, options?)` 一次性拉取多 Bot 线程，替换 `collectInvisibleAgentIds` 和 `buildRoomPresenceSummaries` 中循环调 `listThreads(bot.id)`；
  - 在 `BotGraphService.getTaskFlow` 中对 `task.links` 引用的 `dispatch`、`delegation`、`thread` ID 做前置批量预取（复用 `getBotDispatchesByIds`、`getDelegationsByIds`、`getThreadsByIds`），消除循环内单条 SQL 查询。

## 2. PR-2 后端写操作接口与 `user_version = 19` 增量迁移

### 2.1 `bot_tasks.icon_key` 增量迁移（`user_version = 18 -> 19`）

- 在 `server/bot-memory.ts` 将 `BOT_MEMORY_SCHEMA_VERSION` 升至 `19`，沿用 `createPreMigrationBackupIfNeeded` 自动生成 `bots.sqlite.pre-v19-*.bak`（最多保留 2 份）；
- 增量 DDL（幂等检查 `PRAGMA table_info(bot_tasks)`）：
  ```sql
  ALTER TABLE bot_tasks ADD COLUMN icon_key TEXT NULL;
  ```
- 10 个允许的 `iconKey` 白名单（`BotTaskIconKeySchema`）：
  `rocket | bug | shield | layers | cpu | database | message-square | file-text | compass | sparkles`
- 兼容与回滚：旧记录 `icon_key = NULL` 时前端回退默认图标；回滚代码到 PR-1 时 SQLite 忽略多余可空列，无需重建库。

### 2.2 PR-2 新增 RPC 契约（`definePermittedRpc`）

全部使用 `team_collab.bots.*` 命名，满足 `^[a-z][a-z0-9._-]*$`，并仅使用 `PASEO_DAEMON_PERMISSIONS` 合法值：

1. **`team_collab.bots.thread_reply_and_dispatch.request`**（`permissions: ["workspace.write"]`）
   - 入参：`{ actorMemberId, threadId, decisionText (1..4000), targetBotId, title?, iconKey?, workspaceId?, idempotencyKey? }`
   - 语义：先校验 `actorMemberId` 对来源线程、目标 Bot 与可选工作区的写/派发权限 → 事务内回写决策、清 `last_turn_asks_user = 0`、回填 `delegation_settled_at`、创建新委派并落关联任务（带 `iconKey`）；若后置实时派发失败则补偿回滚线程结算态并清理新建任务/委派 → 调 `notifyGraphSync` 失效拓扑缓存。
   - 幂等：`idempotencyKey` 重复提交（含并发 in-flight 双发）返回首次结果并置 `replayed: true`，不重复建委派。

2. **`team_collab.bots.task_action.request`**（`permissions: ["workspace.write"]`）
   - 入参：`{ actorMemberId, taskId, action: "accept" | "close" | "transfer", targetBotId?, note?, expectedUpdatedAt?, idempotencyKey? }`
   - 语义：严格写前鉴权（`transfer` 额外校验目标 Bot 可见且可派发）；支持 `expectedUpdatedAt` 事务内乐观并发检查（冲突显式返回 `CONFLICT_STALE_VERSION`，不静默覆盖）；更新 `bot_tasks` 状态/归属并同事务写 `bot_task_events`（含 `detail_json.action`、`note`、`actorMemberId`、`fromStatus/toStatus`、`fromBotId/toBotId`）；触发 `notifyGraphSync`。

3. **`team_collab.bots.direct_delegate.request`**（`permissions: ["workspace.write"]`）
   - 入参：`{ actorMemberId, targetBotId, title (1..160), summary (0..4000), priority?, iconKey? (10 图标白名单), workspaceId?, idempotencyKey? }`
   - 语义：校验 `actorMemberId` 对 `targetBotId`（及可选 `workspaceId`）权限 → 事务内创建任务（持久化 `icon_key`）与直派委派 → 触发实时派发（失败则补偿清理新建任务/委派）→ 广播 `notifyGraphSync`。

#### 幂等键存储与冲突错误码约定（PR-2）

- **幂等键（`idempotencyKey`）**：不新增 SQLite 幂等表；使用有界内存 TTL 表（按 `${actorMemberId}\0${rpcName}\0${idempotencyKey}` 分键，默认 TTL `5` 分钟、上限 `1000` 条 LRU 淘汰，含并发 in-flight 去重与请求 SHA-256 指纹校验）缓存首次成功结果，防止双击/网络重试重复建委派。进程重启后的跨重启并发保护由 SQLite 乐观锁 `expectedUpdatedAt` 与线程结算态 `delegation_settled_at` 兜底。
- **标准错误码**：
  - `CONFLICT_STALE_VERSION`：`expectedUpdatedAt` 与数据库当前 `updated_at` 不一致（拒绝静默覆盖）；
  - `CONFLICT_ALREADY_SETTLED`：目标线程已结算或任务已处终态且不支持该动作；
  - `CONFLICT_IDEMPOTENCY_MISMATCH`：同一 `actorMemberId` 同一 `idempotencyKey` 传入不同请求体；
  - `PERMISSION_DENIED`：`actorMemberId` 对来源线程、任务、工作区或目标 Bot 无操作权限；
  - `INVALID_TARGET_BOT`：`targetBotId` 不存在、已隐藏/停用或不允许派发；
  - `INVALID_ICON_KEY`：`iconKey` 不在 10 图标白名单内；
  - `NOT_FOUND`：目标线程或任务不存在。

## 3. PR-3 ~ PR-5 边界约束

- 前端通过 CSS 变量实现深/浅双主题（对比度 >= 4.5:1），禁止 `filter: invert()` 与外部 CDN；
- 所有客户端新增列表渲染保持 Hermes 循环闭包安全（禁 `for...of` 内挂延迟回调，改用 `.map()` / `.forEach()`）；
- 客户端贡献 ID 保持 `/^[a-z][a-z0-9-]*$/`；`fontSize >= 10`；图标必须在 `preview/lucide-icons.ts` 白名单内。
