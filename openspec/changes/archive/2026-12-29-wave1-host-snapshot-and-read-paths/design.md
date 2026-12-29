# 设计文档：Wave 1 Group 1 — 宿主分页快照收拢与读路径慢请求治理

## 1. 核验后的现状清单

### 1.1 C4：Paseo 宿主分页、单页漏扫与缓存穿透清单

以下均为 `main @ edde358` 代码实证：

| #              | 文件与行号                                                                 | 资源与入参形状                                                                             | `pageInfo` 字段解析            | 游标防环                           | 缓存 / Single-Flight                     | 现状问题                                                                              |
| :------------- | :------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------- | :----------------------------- | :--------------------------------- | :--------------------------------------- | :------------------------------------------------------------------------------------ |
| 1              | `index.server.ts:338-371` (`listAllWorkspaces`)                            | `workspaces.list({ page: { limit: 200, cursor } })`                                        | 仅 `hasMore` + `nextCursor`    | 有 `seenCursors`                   | 无（外层 `sidebar.snapshot` 有 5s 缓存） | 漏判 `hasNextPage`/`endCursor`，被 4 处调用（`1094`/`1514`/`1812`/`2506`）            |
| 2              | `server/cross-host-handoff.ts:532-569` (`listAllWorkspaces`)               | `workspaces.list({ page: { limit: 200, cursor } })`                                        | 仅 `hasMore` + `nextCursor`    | 有 `seenCursors`                   | 无                                       | 与 #1 重复实现，漏判 `hasNextPage`/`endCursor`                                        |
| 3              | `server/cross-host-handoff.ts:571-652` (`listActiveAgents`)                | `agents.list({ limit, cursor })`（**扁平传参**）                                           | 仅 `hasMore` + `nextCursor`    | 有 `seenCursors`                   | 无                                       | 未包在 `page: { limit, cursor }` 内；漏判 `hasNextPage`/`endCursor`                   |
| 4              | `server/triage-monitor.ts:363-399` (`listActiveWorkspaces`)                | `workspaces.list({ page: { limit: 200, cursor } })`                                        | 仅 `hasMore` + `nextCursor`    | 有 `seenCursors`                   | 无                                       | 与 #1 重复实现，漏判 `hasNextPage`/`endCursor`                                        |
| 5              | `server/triage-monitor.ts:401-419` (`listActiveAgents`)                    | `agents.list()`（**无分页参数**）                                                          | 无                             | 无                                 | 无                                       | 仅取首页，超过首页上限会静默漏扫活跃 Agent                                            |
| 6              | `server/naming-manager.ts:2297-2348` (`findWorkspacePromptContext`)        | `agents.list({ page: { limit: 200, cursor } })`                                            | 仅 `hasMore` + `nextCursor`    | 仅 `nextCursor === cursor`         | 无                                       | 缺 `seenCursors` 多步防环；漏判 `hasNextPage`/`endCursor`                             |
| 7              | `server/naming-manager.ts:816-829`（安全 cwd 兜底）                        | `workspaces.list({ page: { limit: 20 } })`                                                 | 无                             | 无                                 | 无                                       | 有界单页兜底，可切到 `HostSnapshotService` 缓存首页避免额外 IPC                       |
| 8              | `server/bot-tools.ts:1696-1744` (`bot_list_workspaces`)                    | `workspaces.list({ page: { limit: 200, cursor } })`                                        | 仅 `hasNextPage` + `endCursor` | **无**                             | 无                                       | 漏判 `hasMore`/`nextCursor`；连自环 `endCursor === cursor` 也未拦截                   |
| 9              | `server/bot-tools.ts:1779-1827` (`bot_list_agents`)                        | `agents.list({ page: { limit: 200, cursor } })`                                            | 仅 `hasNextPage` + `endCursor` | **无**                             | 无                                       | 漏判 `hasMore`/`nextCursor`；缺防环                                                   |
| 10             | `server/bot-tools.ts:3794-3836` (`resolveAllowedWorkspaces`)               | `workspaces.list({ page: { limit: 200, cursor } })`                                        | 仅 `hasNextPage` + `endCursor` | 有 `seenCursors`                   | 无                                       | 漏判 `hasMore`/`nextCursor`                                                           |
| 11             | `server/bot-delegation.ts:4651-4709` (`syncNonce` 查找)                    | `agents.list({ page: { limit: 200, cursor } })`                                            | 双字段                         | 仅 `nextCursor === cursor`         | 无                                       | 缺 `seenCursors` 多步防环                                                             |
| 12             | `server/bot-sweep-helpers.ts:94-141` (`listLiveAgentsForSweep`)            | `agents.list({ includeBackground: true, page: { limit: 200, cursor } })`                   | 双字段                         | 仅 `nextCursor === cursor`         | 无                                       | 缺 `seenCursors` 多步防环；未与实时快照共享                                           |
| 13             | `server/bot-task-service.ts:2046-2235` (`fetchLiveAgentMetaMap`)           | `agents.list({ includeBackground: true, page: { limit: 200, cursor } })`                   | 双字段                         | 仅 `nextCursor === cursor`         | 有私有 `2s` TTL + single-flight          | 缺 `seenCursors`；缓存私有在 `BotTaskService` 内，导致跨服务穿透                      |
| 14             | `server/bot-runtime.ts:2595-2750` (`fetchLiveAgentStatusSnapshot`)         | `agents.list({ includeBackground: true, includeArchived?, page: { limit: 200, cursor } })` | 双字段                         | 有 `seenCursors` + `complete` 标记 | **无**                                   | 每次 `listBots`/`getBot`/`brain_read` 都无缓存重扫，最大 50 页                        |
| 15             | `server/bot-graph-service.ts:230-289` (`fetchWorkspacesMap`) & `602, 2250` | 兜底 `workspaces.list`；实时 Agent 调 `taskService.fetchLiveAgentsSnapshotForGraph`        | 兜底双字段                     | 兜底有 `seenCursors`               | 穿透读 `BotTaskService` 私有缓存         | `BotGraphService` 强耦合 `BotTaskService` 内部缓存（`bot-task-service.ts:1692-1707`） |
| 16（附带发现） | `server/attribution-guard.ts:2456` & `2905`                                | `workspaces.list()` / `agents.list()`（**无分页参数**）                                    | 无                             | 无                                 | 无（workspace 同步有 in-flight 锁）      | 单页截断风险，PR-1 可一并迁入统一分页服务                                             |

> 注：`server/bot-task-service.ts` 内另外 3 处翻页循环（`3589-3602` `listAllActiveTasksWithExecLinksForBots`、`3604-3622` `listAllInProgressTasksForBots`、`4157-4181` `listAllTasksMatching`）均为本地 `bots.sqlite` 的 `offset/limit=200` 批读，不属于 Paseo 宿主 API 翻页，但在下节 `tasks_list` 慢请求中被无条件重复调用。

---

### 1.2 慢请求热点 A：`team_collab.bots.tasks_list.request`（Wave 0 全量 495 次 / 早期 3h 抽样 18 次）

**Wave 0 全量基线**（OPS 核查，自 `2026-12-28T06:44:00Z` 起，含轮转日志 `20261228-1558-01-daemon.log`）：

- 累计 **495 次**慢请求：p50 `979ms` / p95 `2,444ms` / max `4,270ms`。
- 突发分布：峰值 `07:41Z` 单分钟 **116 次**，relay 286 + direct 209，均值并发 `inflightRequests=23`；最新重载后稳态（`09:18Z–09:44Z`）为 `0` 次。

**完整调用链（代码实证）**：
`index.server.ts:3157-3181` → `rpcReadCache.getOrLoad("bots.tasks_list", cacheKey)` → `BotTaskService.listTasksForMember` (`server/bot-task-service.ts:4298-4580`) → `fetchLiveAgentMetaMap` + 3 轮任务查询与 `hydrateTaskRecords` (`2718-2860`) + `hydrateProgressForTree` (`2309-2350`)。

**代码实证成因**：

1. **Wave 0 `#139` 外层缓存被高频击穿与碎片化**：
   - `index.server.ts` 在 `agent.create.after`（`3879`/`3883`）、`agent.permission.before`（`3989`）、`agent.close.after`（`4540`/`4542`）、`agent.archive.after`（`4566`/`4568`）及 `bots.mark_read`（`2909`）均直接调用 `rpcReadCache.invalidateBuckets(ALL_READ_CACHE_BUCKETS)`，把 `"bots.tasks_list"` 一并清空。
   - `cacheKey` 拼接 13 个过滤参数（`index.server.ts:3160-3174`），而 `client/bot-tasks-panel.tsx:995`（每 10s 静默轮询且可能连续拉多页）、`client/bot-inbox-sheet.tsx:184`、`client/tasks-header-popover.tsx:190` 各自传入不同组合，无法共享缓存。
2. **每次缓存未命中无条件执行 3 次水合（`server/bot-task-service.ts:4351-4571`）**：
   - **第 1 次水合（`4354-4373`）**：全量拉取所有带执行链路的活跃任务 + 全部 `in_progress` 任务，执行 `hydrateTaskRecords` 仅为了计算 `counts.driftAlert` / `pendingConfirm` / `waitingPermission`。
   - **第 2 次水合（`4388-4410`）**：调用 `collectOutboundCandidates({ includeClosed: false })`——先扫 `visibleBotIds` 全部活跃任务，再按 `visibleBotIds` **逐个 Bot 循环查** `listAllTasksMatching({ requesterId: "bot:" + botId })`（`4231-4246`），再查 `listRecentDelegationsForGraph(..., "1970-01-01T00:00:00.000Z", 500)`（`4249-4253`）——随后再执行一次 `hydrateTaskRecords` 仅为了算 `counts.outboundActive`。
   - **第 3 次水合（`4456-4475` 或 `4553-4571`）**：`direction === "outbound" || "all"` 时再次重复调用 `collectOutboundCandidates` + `hydrateTaskRecords`；`direction === "received"` 时查完分页行再跑第 3 次 `hydrateTaskRecords`，且 3 次水合之间**不共享 `treeProgressCache` 也不复用已水合记录**。
3. **`hydrateTaskRecords` 与 `hydrateProgressForTree` 内部存在 N+1 查询与重复克隆**：
   - `server/bot-task-service.ts:2777-2790` 与 `2337-2349` 在双层循环内逐条调用 `memoryStore.getBotDispatch(id)` / `memoryStore.getDelegation(id)`（`server/bot-memory.ts` 目前无批量 `ByIds` 查询）。
   - `hydrateTaskRecords`（`2800`）与 `hydrateProgressForTree`（`2320`）反复调 `botStore.listBots()`，每次触发 `fs.statSync` + 全量 `structuredClone`（`server/bot-store.ts:532-548`）。
   - `hydrateTaskRecords:2816-2825` 按 Bot 逐个查 `memoryStore.listThreads(botId)`；`getParentRowCached:2828-2835` 逐条查 `memoryStore.getTask(taskId)`。
4. **SQLite 局部索引缺口（代码实证）**：
   - `listActiveTasksWithExecLinksForBots`（`server/bot-memory.ts:6527-6537`）的 `EXISTS` 子查询在 `bot_task_links` 上仅命中 `idx_bot_task_links_task(task_id, created_at)`，需回表过滤 `relation` 与 `kind`。
   - `listLatestProgressNotesForTasks`（`server/bot-memory.ts:7253-7266`）过滤 `WHERE task_id IN (...) AND event_kind = 'progress_note'`，现有 `idx_bot_task_events_task(task_id, created_at ASC)` 未包含 `event_kind`，事件多时需扫描同任务全部事件行。

**需运行态采样确认项**：

- 线上 495 次慢请求（峰值 `07:41Z` 116 次、`inflightRequests=23`）中，Paseo `agents.list` IPC 等待耗时与本地 SQLite 3 次水合 CPU 耗时的具体占比；`bot_tasks` / `bot_task_links` / `bot_delegations` 活跃行数分布（实施 PR-3 前用只读阶段计时日志采样确认，不改写线上库）。

---

### 1.3 慢请求热点 B：`team_collab.bots.brain_read.request`（Wave 0 全量 221 次 / 早期 3h 抽样 13 次）

**Wave 0 全量基线**（OPS 核查，自 `2026-12-28T06:44:00Z` 起，含轮转日志 `20261228-1558-01-daemon.log`）：

- 累计 **221 次**慢请求：p50 `1,141ms` / p95 `2,326ms` / max `2,860ms`。
- 突发分布：峰值 `07:48Z` 单分钟 **38 次**，集中桌面端直连 + 外网 relay 重连突发；最新重载后稳态（`09:18Z–09:44Z`）为 `0` 次。

**完整调用链（代码实证）**：
`index.server.ts:2894-2902` → `botRuntime.assertCanViewById` → `botRuntime.reconcileArchivedThreads(input.botId, servicePaseo)`（`server/bot-runtime.ts:3669-3698`）→ `botRuntime.readBrain(input, liveMap)`（`server/bot-runtime.ts:3792-3890`）。

**代码实证成因**：

1. **无任何读缓存与 single-flight**：`teamCollabBotsBrainReadRpc` 未接入 `rpcReadCache`。
2. **前端扇出放大（代码实证）**：`client/bot-tasks-screen.tsx:271-306` 在挂载或任意 Bot 线程列表变化（`botsBrainSyncKey` 变化）时，通过 `Promise.allSettled(targetBots.map(item => readBotBrain(...)))` **并发拉取宿主机所有可见 Bot 的完整大脑**，只为了取 `threads` 和 `archivedThreads`。此外 `client/bot-workbench-screen.tsx:609` 与 `client/bot-task-editor-modal.tsx:349` 也会主动调用 `readBotBrain`。
3. **`reconcileArchivedThreads` 阻塞读路径（最严重 IPC 放大）**：
   - 每次 `brain_read` 都调 `this.fetchLiveAgentStatusMap(paseo)`（`server/bot-runtime.ts:3679`），走无缓存全量 `agents.list` 分页（最高 50 页）。在 `BotTasksScreen` 对 N 个 Bot 并发扇出时，瞬间并发发起 **N 次全量 `agents.list` 翻页**。
   - 对所有 `archivedReason !== "paseo_archived"` 且未出现在活跃 `liveMap` 里的线程（含所有软归档、超时归档或已关闭的历史线程，因 `agents.list` 默认不带 `includeArchived`），`3688-3695` 在 `for` 循环中**逐条串行 `await inspectManagedAgentRefreshState(thread.agentId, paseo)`**（逐个发 `paseo.agents.ref(id).refresh()` IPC 且无显式超时），并同步写 SQLite。
4. **`readBrain` 在事件循环内执行大量同步扫盘 I/O（`server/bot-runtime.ts:3792-3890`）**：
   - `resolveBotSkills`（`server/bot-skills.ts:166-225` → `discoverHostSkills` `91-155`）：每次调用都无缓存遍历 4 个宿主技能根目录（`~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`、`~/.paseo/skills`，最多 200 个技能），对每个目录同步执行 `realpathSync` + `statSync` + **`fs.readFileSync(SKILL.md)`**。N 个 Bot 并发扇出即同步读 `N * 宿主技能数` 个文件。
   - `botStore.listArchiveMemories`（`server/bot-store.ts:977-1035`）：每次递归 `readdirSync` + `statSync` + **`fs.readFileSync` 读取全部归档 `.md` 文件全文**，只为截取首行 140 字符 `snippet`。
   - `listAccessibleKnowledgeForBot`（`server/bot-knowledge-access.ts:377-469` → `botStore.listKnowledgeInDir:1129-1185`）：递归扫 4 层作用域目录并同步读取所有知识文档元数据/内容。
   - `listEvolutionProposals(limit: 30)` 对每个 `pending` 提案同步读磁盘算冲突状态（`server/bot-runtime.ts:3841-3857`）。

**需运行态采样确认项**：

- 线上 221 次慢请求（峰值 `07:48Z` 38 次）中，`reconcileArchivedThreads` 触发的 `agents.list` + 串行 `ref().refresh()` 耗时与 `discoverHostSkills` / `listArchiveMemories` / `listAccessibleKnowledgeForBot` 同步扫盘耗时的各自占比，以及单 Bot 未标记 `paseo_archived` 的历史线程数量。

---

## 2. 模块 Seam 边界与最小 TypeScript 接口草案

### 2.1 深模块 1：`server/host-snapshot-service.ts`（C4 统一宿主分页与实时快照）

隐藏所有 Paseo 分页细节（`limit <= 200` 钳制、`hasMore`/`hasNextPage` 与 `nextCursor`/`endCursor` 双字段规范化、`seenCursors` 多步防环、`{ page: { limit, cursor } }` 统一传参、`2s` TTL + single-flight + generation 失效守卫）。调用方只面对强类型快照或分页结果。

```ts
export const HOST_LIST_MAX_PAGE_LIMIT = 200;
export const DEFAULT_HOST_SNAPSHOT_TTL_MS = 2_000;
export const DEFAULT_HOST_LIST_MAX_PAGES = 20;

export type HostPaginationTruncatedReason = "none" | "max_pages" | "cursor_cycle" | "early_stop";

export interface NormalizedHostPageInfo {
  hasMore: boolean;
  nextCursor: string | null;
}

export interface HostPaginatedResult<TEntry> {
  entries: TEntry[];
  complete: boolean;
  pagesFetched: number;
  truncatedReason: HostPaginationTruncatedReason;
}

export interface PaginateHostListOptions<TEntry> {
  fetchPage: (page: { limit: number; cursor?: string }) => Promise<
    | {
        entries?: readonly TEntry[] | null;
        pageInfo?: {
          hasMore?: boolean;
          nextCursor?: string | null;
          hasNextPage?: boolean;
          endCursor?: string | null;
        } | null;
      }
    | null
    | undefined
  >;
  pageLimit?: number; // 自动钳制到 [1, 200]
  maxPages?: number; // 默认 20，最大允许调用方显式指定到 50
  getKey?: (entry: TEntry) => string | null;
  dedupePolicy?: "last_wins" | "first_wins" | "none";
  earlyStop?: (collected: readonly TEntry[]) => boolean;
}

export function normalizeHostPageInfo(pageInfo: unknown): NormalizedHostPageInfo;
export function paginateHostList<TEntry>(
  options: PaginateHostListOptions<TEntry>,
): Promise<HostPaginatedResult<TEntry>>;

export interface NormalizedHostAgent {
  id: string;
  title: string | null;
  status: string | null;
  archivedAt: string | null;
  background: boolean;
  workspaceId: string | null;
  cwd: string | null;
  parentAgentId: string | null;
  provider: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  currentModeId: string | null;
  availableModeIds: readonly string[] | null;
  metadata: Record<string, unknown> | null;
  labels: Readonly<Record<string, string>> | null;
  lastActivityAt: string | null;
  error: boolean;
  requiresAttention: boolean;
  attentionReason: string | null;
  pendingPermissions: number;
  pendingPermissionSummaries: readonly TriagePermissionSummary[];
  waitingOn: number;
  localWaitingOn: number;
  backgroundWorkCount: number;
  activeTurn: unknown;
  rawPendingPermissions: readonly unknown[] | null;
  metadataTaskId: string | null;
}

export interface HostAgentsSnapshot {
  byId: ReadonlyMap<string, NormalizedHostAgent>;
  entries: readonly NormalizedHostAgent[];
  complete: boolean;
  truncatedReason: HostPaginationTruncatedReason;
  fetchedAtMs: number;
  version: number; // 每次成功刷新单调递增，供下游衍生缓存做版本号
}

export interface HostWorkspacesSnapshot<TWorkspace extends { id: string } = RawWorkspaceSnapshot> {
  byId: ReadonlyMap<string, TWorkspace>;
  entries: readonly TWorkspace[];
  complete: boolean;
  truncatedReason: HostPaginationTruncatedReason;
  fetchedAtMs: number;
  version: number;
}

export interface HostSnapshotServiceOptions {
  ttlMs?: number; // 默认 2_000
  now?: () => number;
}

export class HostSnapshotService {
  constructor(options?: HostSnapshotServiceOptions);

  getLiveAgentsSnapshot(
    paseo: PaseoApi | null | undefined,
    options?: {
      forceRefresh?: boolean;
      includeArchived?: boolean;
      maxPages?: number;
      throwOnError?: boolean;
      nowMs?: number;
    },
  ): Promise<HostAgentsSnapshot | null>;

  getWorkspacesSnapshot(
    paseo: PaseoApi | null | undefined,
    options?: {
      forceRefresh?: boolean;
      maxPages?: number;
      throwOnError?: boolean;
      nowMs?: number;
    },
  ): Promise<HostWorkspacesSnapshot | null>;

  invalidateAgents(): void;
  invalidateWorkspaces(): void;
  invalidateAll(): void;
  dispose(): void;
}
```

**关键语义与降级规则**：

1. **单份超集快照复用**：默认 `agents.list` 统一传 `{ includeBackground: true, page: { limit: 200, cursor } }`，缓存一份超集快照同时服务后台包含型调用方（`BotTaskService`、`BotRuntime`、`BotGraphService`、`bot-sweep-helpers`）和前台过滤型调用方（`TriageMonitor`、`CrossHostHandoff`、`BotTools`、`NamingManager` 在内存中过滤 `background` / `archivedAt`）。`includeArchived: true` 使用独立缓存变体键（仅软归档同步调用），不污染活跃快照。
2. **错误与不完整快照语义**：
   - `paseo.agents.list` / `paseo.workspaces.list` 抛错或不可用时：**绝不负缓存**，在 `finally` 释放 `inFlight`；`throwOnError: true` 时原样抛出，默认返回 `null`。
   - 命中 `maxPages` 或 `seenCursors` 游标环时：`complete = false`、`truncatedReason = "max_pages" | "cursor_cycle"`。对于巡检清理与归档同步调用方，看见 `complete === false` 必须 fail-closed（不得将未返回 Agent 误判为已删除/已归档）。
   - 单次 `forceRefresh: true` 跳过旧缓存与复用中的 `inFlight`，若拉取完成时 `generation` 未变化则顺便更新缓存；若期间发生 `invalidate*()` 或 `dispose()` 则丢弃写回。
3. **投影适配器（零下游契约震荡）**：模块导出纯投影函数 `toLiveAgentMeta(agent)`、`toLiveAgentState(agent)`、`toSweepLiveAgentInfo(agent)`、`toActiveAgentSnapshot(agent)`，保持各域既有类型定义不变，同时允许 `BotGraphService` 直接注入 `hostSnapshotService`，彻底删除 `BotTaskService.fetchLiveAgentsSnapshotForGraph` 及 `BotTaskService` 私有 `liveAgentCache` 字段。

---

### 2.2 深模块 2：`brain_read` 读路径解耦与磁盘 Stat 缓存

1. **`reconcileArchivedThreads` 读路径解耦（`server/bot-runtime.ts`）**：
   - 保持既有签名 `reconcileArchivedThreads(botId, paseo, options?: { mode?: "sync" | "throttled_background"; nowMs?: number })` 向后兼容（默认 `"sync"`，保障现有单测行为不变）。
   - `teamCollabBotsBrainReadRpc` 调用时传 `mode: "throttled_background"`：
     - 同步阶段：调用 `hostSnapshotService.getLiveAgentsSnapshot(paseo)`（共享 `2s` 快照 + single-flight），对出现在快照中且 `archivedAt != null` 的线程立即执行 `handleManagedAgentArchived`（纯内存命中 + 仅必要时写库）。
     - 兜底探活阶段（仅当快照 `complete === true` 且存在未命中快照的非 `paseo_archived` 线程）：按 `botId` 施加 `30_000ms` 冷却时间 + 单飞锁（`reconcileProbeInFlightByBot`），在后台异步执行有界探测（单次最多探测 `5` 个线程，并发度 `<= 3`，单次 `ref().refresh()` 硬超时 `3_000ms` 且 `finally` 清理 timer）；仅当实际翻转了线程状态时失效对应 `brain_read` 缓存。
2. **轻量磁盘目录 Stat 缓存**：
   - `server/bot-skills.ts`：`discoverHostSkills(roots)` 增加按规范化 `roots` 键索引的 `10_000ms` TTL + 根目录 `mtimeMs` 校验缓存（支持导出 `invalidateHostSkillsCache()` 供测试与变更钩子调用）。
   - `server/bot-store.ts`：`listArchiveMemories` 与 `listKnowledgeInDir` 增加进程内按文件路径索引的 `(mtimeMs, size) -> { snippet, bytes, updatedAt }` 缓存（命中且 `mtimeMs` + `size` 未变时跳过 `fs.readFileSync`，目录消失或文件删除时按当次扫描结果清理过期键）。
3. **`bots.brain_read` 精准读缓存**：
   - 在读缓存中增加 `"bots.brain_read"` 桶（`2s` TTL + single-flight），缓存键 `buildCanonicalRpcCacheKey({ botId, actorMemberId })`。
   - 仅在真正影响大脑内容的写操作（`bots.update/delete/brain_save/memory_*/knowledge_*/skill_*/evolution_*/thread_*` 及后台探活状态变更）时失效，不被无关任务或工作区事件清空。

---

### 2.3 深模块 3：`tasks_list` 单次水合上下文与派生计数缓存

1. **单次请求共享 `TaskHydrationContext`（`server/bot-task-service.ts`）**：
   - 新增内部结构 `TaskHydrationContext`：在一次 `listTasksForMember` 生命周期内创建并复用 `treeProgressCache`、一次性读取 `botById` / `memberNameById`（避免反复 `botStore.listBots()` 触发 `structuredClone`）、`managedAgentIdsByBot`、`hydratedById: Map<string, BotTaskRecord>`。
   - 消除重复水合：
     - `direction === "received"` 分页结果中若某行已在活跃计数阶段水合且 `direction` 字段一致，直接复用 `hydratedById` 缓存对象，只对剩余未水合行跑增量水合。
     - `direction === "outbound" || "all"` 且 `includeClosed === false`、无 `statuses`/`rootTaskId`/`sourceThreadId`/`search` 额外过滤时，直接复用已算好的 `hydratedActiveOutboundAll`，不再第二次执行 `collectOutboundCandidates` + `hydrateTaskRecords`。
2. **消除 N+1 SQLite 查询（`server/bot-memory.ts` + `server/bot-task-service.ts`）**：
   - `BotMemoryStore` 新增两个 chunked（每批 `<= 400`）批量查询：
     - `getBotDispatchesByIds(dispatchIds: readonly string[]): Map<string, BotDispatchRecord>`
     - `getDelegationsByIds(delegationIds: readonly string[]): Map<string, BotDelegationRecord>`
     - `listTasks` 支持 `requesterIds?: readonly string[]`（`requester_id IN (...)`），替换 `collectOutboundCandidates`（`server/bot-task-service.ts:4231-4246`）按 Bot 循环的 N 次 SQL 查询。
     - `listCrossBotDelegationTaskIds(callerBotIds: readonly string[], options?: { activeOnly?: boolean; limit?: number }): Map<string, Set<string>>` 替代 `collectOutboundCandidates:4249-4253` 全历史 `"1970-01-01"` 的 `listRecentDelegationsForGraph` 扫描。
   - `hydrateTaskRecords`（`2777-2790`）与 `hydrateProgressForTree`（`2337-2349`）先收集全部 `dispatch`/`delegation` targetId，再一次性批量拉取。
3. **派生 `counts` 共享缓存 + 精准失效**：
   - 在 `BotTaskService` 内增加短期 `counts` 缓存（`2s` TTL + single-flight），键为 `buildCanonicalRpcCacheKey({ visibleBotIds: sorted, liveVersion: liveSnapshot?.version ?? 0, taskWriteGen })`。
   - 这样 `BotTasksPanel` 翻页/切筛选、`BotInboxSheet`、`TasksHeaderPopover` 即使 `tasks_list` 入参不同，仍共享同一份 `counts` 与同一份 `HostAgentsSnapshot`，不再重复跑 Hydration #1 和 #2。
   - `index.server.ts` 将 `"bots.tasks_list"` 从无关事件（`bots.mark_read`、未关联任务的普通 `agent.create.after` / `agent.permission.before`）的 `ALL_READ_CACHE_BUCKETS` 清空名单中剥离；仅在任务/委派/派发写操作以及关联任务 Agent 状态变化时递增 `taskWriteGen` 并失效。

---

### 2.4 替代 Wave 0 `#139` `server/rpc-read-cache.ts` 的演进路径

| 阶段                     | `server/rpc-read-cache.ts` 状态                                                                                                                                                                                    | 变化与切换动作                                                                                                                                                                   |
| :----------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PR-1（C4 基座）**      | 原样保留，零行为改动                                                                                                                                                                                               | 落地 `HostSnapshotService`，全仓 9+ 处翻页切入；宿主生命周期钩子按资源粒度调用 `hostSnapshotService.invalidateAgents()` / `invalidateWorkspaces()`。                             |
| **PR-2（`brain_read`）** | 扩展 `"bots.brain_read"` 桶（或由独立读缓存统一管理）                                                                                                                                                              | `reconcileArchivedThreads` 切至共享快照 + 节流后台探活；落地 Skills/Archive/Knowledge 磁盘 stat 缓存；仅大脑/线程写操作失效 `bots.brain_read`。                                  |
| **PR-3（`tasks_list`）** | 收窄 `"bots.tasks_list"` 失效触发点                                                                                                                                                                                | 落地 `TaskHydrationContext`、批量 SQLite 查询、派生 `counts` 缓存、2 个幂等部分索引；无关钩子不再误杀 `"bots.tasks_list"`。                                                      |
| **PR-4（收尾收敛）**     | 从外层大桶兜底收敛为轻量复合 RPC 合并层（保留 `sidebar.snapshot` / `triage.snapshot` / `bots.list` / `bots.get` / `bots.brain_read`），评估移除冗余 `bots.tasks_list` 外层桶与 `ALL_READ_CACHE_BUCKETS` 粗粒度全清 | 基于 PR-1~PR-3 线上 24h 慢请求观测结果决定：若 `tasks_list` 内层 `counts` + `HostSnapshotService` 已满足 P95 目标，则卸载外层 `bots.tasks_list` 重复缓存以降低内存与失效复杂度。 |

---

## 3. `bots.sqlite` Schema 变更评估

- **结论**：**零表结构变更、零列新增、不升级 `BOT_MEMORY_SCHEMA_VERSION`（维持 `user_version = 16`）**。
- **PR-1 / PR-2**：完全不触碰 `bots.sqlite` DDL。
- **PR-3 仅追加 2 个幂等部分索引**（在 `BotMemoryStore` 初始化路径执行 `CREATE INDEX IF NOT EXISTS`）：
  1. `idx_bot_task_links_exec_task ON bot_task_links(task_id) WHERE relation IN ('executes', 'delegates') AND kind IN ('agent', 'dispatch', 'delegation')` — 将 `listActiveTasksWithExecLinksForBots` 的 `EXISTS` 变为索引覆盖扫描。
  2. `idx_bot_task_events_progress_note ON bot_task_events(task_id, created_at DESC) WHERE event_kind = 'progress_note'` — 直接覆盖 `listLatestProgressNotesForTasks` 窗口函数查询，避免扫描非进度备注事件。
- **向后兼容性**：SQLite 纯二级索引对既有读写 SQL 完全透明；即使代码回滚到 `main @ edde358`，旧版本仍以 `user_version = 16` 正常打开数据库，无需数据回迁。

---

## 4. 硬约束核对

| 约束项                                    | 核对结果                                                                                                                                                                                           |
| :---------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RPC 名与客户端贡献 ID 正则                | 本变更**不新增任何 RPC**（保留现有 `shared/bot-contracts.ts` 契约，不触碰 `client/` UI `add*` 贡献点）；既有 RPC 名称继续满足 `tests/server-entry.test.ts` 与 `shared/rpc-permissions.ts` 白名单。 |
| 禁直读 raw `providers.snapshot().entries` | `HostSnapshotService` 仅封装 `paseo.workspaces.list` 与 `paseo.agents.list`，严禁触碰 `providers.snapshot()`；`tests/paseo-runtime-invariants.test.ts` 守卫保持 100% 通过。                        |
| `limit <= 200` 分页上限                   | `paginateHostList` 硬钳制 `Math.max(1, Math.min(200, Math.floor(pageLimit ?? 200)))`，全仓统一满足 `AGENTS.md` 与 `tests/server-entry.test.ts` 约束。                                              |
| 不改 `client/` 协议                       | `teamCollabBotsTasksListRpc` 与 `teamCollabBotsBrainReadRpc` 的入参、出参 Schema 零变更，客户端无需改动即可直接受益。                                                                              |

---

## 5. PR 拆分粒度、合入顺序与热点文件冲突避让

采用 **4 个小而聚焦的 PR**，单 PR 生产代码控制在 300–700 行内：

| 顺序                   | PR 主题                                                                           | 主要触及文件                                                                                                                                                                                                                                                                                                                                                                                                       | 串行/冲突避让说明                                                                                                                                                                                                          |
| :--------------------- | :-------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PR-1（推荐首切）**   | `refactor(server): unify host pagination and shared 2s live snapshot service`     | 新增 `server/host-snapshot-service.ts`、`tests/host-snapshot-service.test.ts`；替换 `index.server.ts`、`server/cross-host-handoff.ts`、`server/triage-monitor.ts`、`server/naming-manager.ts`、`server/bot-tools.ts`、`server/bot-delegation.ts`、`server/bot-sweep-helpers.ts`、`server/bot-task-service.ts`、`server/bot-runtime.ts`、`server/bot-graph-service.ts`（及 `server/attribution-guard.ts` 单页修复） | **最先合入**。触及多个热点文件，但每处改动局限于替换翻页 helper 与注入 `hostSnapshotService`（不改业务逻辑）。Group 2 / Group 3 若触及 `index.server.ts`、`bot-tools.ts`、`bot-task-service.ts`，需在 PR-1 合入后 rebase。 |
| **PR-2**               | `perf(bots): decouple brain_read reconciliation and cache disk scans`             | `server/bot-runtime.ts`、`server/bot-skills.ts`、`server/bot-store.ts`、`server/rpc-read-cache.ts`、`index.server.ts`、对应单测                                                                                                                                                                                                                                                                                    | 依赖 PR-1（复用 `HostSnapshotService`）。`server/bot-runtime.ts` 与 `index.server.ts` 改动集中于 `reconcileArchivedThreads` 与 `brain_read` handler，不碰 `bot-task-service.ts` 与 `bot-tools.ts`。                        |
| **PR-3**               | `perf(tasks): eliminate redundant tasks_list hydration and N+1 SQLite queries`    | `server/bot-memory.ts`、`server/bot-task-service.ts`、`index.server.ts`、对应单测                                                                                                                                                                                                                                                                                                                                  | 依赖 PR-1（复用 `HostAgentsSnapshot.version`）。与 Group 2/3 若涉及 `bot-task-service.ts` / `bot-memory.ts` 需串行合入；不碰 `bot-tools.ts` 与 `bot-runtime.ts`。                                                          |
| **PR-4（按实测触发）** | `refactor(server): narrow rpc-read-cache buckets after wave1 read path hardening` | `server/rpc-read-cache.ts`、`index.server.ts`、`tests/rpc-read-cache.test.ts`                                                                                                                                                                                                                                                                                                                                      | 依赖 PR-2、PR-3 在真实宿主机验证 24h 后再决定合入，纯清理减债。                                                                                                                                                            |

---

## 6. 回滚方式

1. **空窗重载回滚（无数据迁移风险）**：PR-1 至 PR-4 均不改变 `bots.sqlite` 表结构（维持 `user_version = 16`），不改变客户端 RPC 协议。任意 PR 如在运行态出现回归，直接 `git revert` 对应 PR 后执行 `paseo plugin reload team-collab` 即可秒级回滚。
2. **与 Wave 0 `#139` 兼容回退**：
   - PR-1 期间 `server/rpc-read-cache.ts` 保持原样启用，若需临时回退 PR-1 仅回滚 `HostSnapshotService` 接入即可回到 `#139` 基线。
   - PR-2 的 `brain_read` 节流后台探活提供内部选项开关（默认 `"throttled_background"`，支持按需切回 `"sync"`）且单测覆盖两种模式。
   - PR-3 新增的 2 个部分索引为纯只读加速结构，代码回滚无需 `DROP INDEX`，旧代码无缝兼容。

---

## 7. 量化验收指标

| 验收维度                          | 量化目标                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 验证手段                                                                                             |
| :-------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- |
| **C4 分页收拢**                   | 全仓 Paseo `workspaces.list` / `agents.list` 翻页循环从分散 9+ 处收拢至 `server/host-snapshot-service.ts` 单一实现（0 处手写游标循环残留，0 处未分页截断）                                                                                                                                                                                                                                                                                                            | `rg` 静态检查 + 新增 AST/文本守卫用例                                                                |
| **共享 2s TTL 快照**              | 同一 `2s` 窗口内，并发触发 `bots.list` + `bots.tasks_list` + `bots.brain_read` + `graph` 时，底层 `paseo.agents.list` 仅执行 `1` 次                                                                                                                                                                                                                                                                                                                                   | `tests/host-snapshot-service.test.ts` 并发 single-flight 单测                                        |
| **`BotGraphService` 零穿透**      | `BotGraphService` 不再调用 `taskService.fetchLiveAgentsSnapshotForGraph`，`BotTaskService` 移除私有 `liveAgentCache` 字段                                                                                                                                                                                                                                                                                                                                             | 代码审查 + `tests/bot-graph.test.ts` 回归                                                            |
| **防环与双字段回归**              | 单测覆盖：`hasMore/nextCursor`、`hasNextPage/endCursor`、混合字段、自环（`A -> A`）、多步环（`A -> B -> A`）、超 `200` 钳制、`maxPages` 截断标 `complete: false`、异常不负缓存                                                                                                                                                                                                                                                                                        | `tests/host-snapshot-service.test.ts`                                                                |
| **`tasks_list` 慢请求与查询次数** | 单次缓存未命中的 `listTasksForMember`：`hydrateTaskRecords` 有效行水合不重复，`getBotDispatch`/`getDelegation` N+1 降为 `<= 2` 次批量 SQL，`botStore.listBots()` 降为 `1` 次；对照 Wave 0 全量基线（495 次，p50 `979ms` / p95 `2,444ms` / max `4,270ms`，峰值 `07:41Z` 116 次/min，`inflightRequests=23`），突发压测（23+ 并发混合筛选）p95 `< 300ms`、单次稳态 p95 `< 150ms`、无并发雪崩；上线后稳态窗口保持 `0` 次、24h 累计慢请求 `<= 5` 次且无单分钟 `> 5` 次尖峰 | 单测 SQL/调用计数断言 + 23 并发突发压测 + 线上 reload 后 24h 日志复测（含轮转日志）                  |
| **`brain_read` 慢请求与扫盘次数** | N 个 Bot 并发 `brain_read` 时：`agents.list` 仅 `1` 次，`agents.ref().refresh()` 在读路径同步阻塞 `0` 次，未变更的 `SKILL.md` / 归档 `.md` 二次读取 `0` 次 `fs.readFileSync`；对照 Wave 0 全量基线（221 次，p50 `1,141ms` / p95 `2,326ms` / max `2,860ms`，峰值 `07:48Z` 38 次/min，桌面端直连 + 外网 relay 重连突发），重连扇出突发压测 p95 `< 250ms`、稳态 p95 `< 120ms`；上线后稳态窗口保持 `0` 次、24h 累计慢请求 `<= 3` 次且无单分钟 `> 3` 次尖峰                | 单测 mock I/O 计数断言 + 桌面直连/relay 重连并发突发压测 + 线上 reload 后 24h 日志复测（含轮转日志） |
| **全量质量门禁**                  | 每个 PR 合入前 `npm run check:agent`（typecheck + oxlint + format:check + 全量 Vitest）全绿，0 警告                                                                                                                                                                                                                                                                                                                                                                   | CI 与本地 `npm run check:agent`                                                                      |

### 7.1 附注：`bot_trigger_runs` 审计语义澄清（不扩本组编码范围）

OPS 核查确认以下存量 `queued` 记录**并非真卡死**，本变更不改动其表结构与写入逻辑：

- **38 条 `queued/NULL`**：由 `recordTriggerAudit()`（`server/bot-delegation.ts:684-704`）固定写入 `status="queued"` 的只写触发审计行（31 条 `delegation` + 7 条 `task_reconcile`/`dispatch` 事件），不存在对应的待结算执行体。
- **2 条 `ci-watch` `queued/queued`**：同一 `dedicated` Agent 重叠触发产生的 FIFO 排队滞后。
- **后续建议**：另立轻量变更或看板过滤任务，显式区分「只写审计行（`audit_only` / 独立字段或来源过滤）」与「需结算运行态」，避免运维看板误报卡死。
