# Spec Delta: host-snapshot-and-read-paths

## Purpose

Unify Paseo host workspace and agent list pagination under `HostSnapshotService`, remove `BotGraphService` cache penetration into `BotTaskService`, and eliminate slow-path bottlenecks in `team_collab.bots.tasks_list.request` and `team_collab.bots.brain_read.request` without altering client RPC contracts or `bots.sqlite` table schemas.

## ADDED Requirements

### Requirement: Unified Cycle-Safe Host Pagination with Bounded Page Limit

All server-side Paseo `workspaces.list` and `agents.list` scans SHALL route through `server/host-snapshot-service.ts`. Requests SHALL pass `{ page: { limit, cursor? } }` with `limit` clamped to `[1, 200]`, normalize both `{ hasMore, nextCursor }` and `{ hasNextPage, endCursor }`, guard cycles via `seenCursors`, and return `{ complete, truncatedReason }`. No module SHALL read raw `providers.snapshot().entries`.

#### Scenario: Dual pageInfo schema variants paginate to completion

- **WHEN** `paseo.agents.list` or `paseo.workspaces.list` returns `{ hasNextPage: true, endCursor: "c2" }` on page 1, `{ hasMore: true, nextCursor: "c3" }` on page 2, and `{ hasMore: false, nextCursor: null }` on page 3
- **THEN** `paginateHostList` collects all three pages with `limit <= 200`, deduplicates entries according to policy, and returns `complete: true` and `truncatedReason: "none"`

#### Scenario: Multi-step cursor cycle terminates fail-closed

- **WHEN** page 1 returns cursor `"c1"`, page 2 returns `"c2"`, and page 3 loops back to `"c1"`
- **THEN** `paginateHostList` stops immediately without infinite looping and returns `complete: false` with `truncatedReason: "cursor_cycle"`

#### Scenario: Page limit above 200 is clamped

- **WHEN** a caller passes `pageLimit: 500`
- **THEN** the underlying Paseo list call receives `page.limit === 200`

### Requirement: Shared 2-Second Single-Flight Live Host Snapshots

`HostSnapshotService` SHALL cache live agents (`includeBackground: true`) and workspaces for `2_000ms` with single-flight deduplication per host handle and query variant, using a generation counter so invalidated or disposed in-flight loads never populate stale entries. Failed calls SHALL NOT be cached and SHALL release in-flight locks in `finally`.

#### Scenario: Concurrent multi-service readers share one Paseo agents.list fetch

- **WHEN** `BotRuntime`, `BotTaskService`, and `BotGraphService` concurrently request live agents for the same Paseo host within a `2_000ms` window
- **THEN** `paseo.agents.list` is invoked exactly once, all three callers receive projections of the same `HostAgentsSnapshot`, and subsequent calls within `2_000ms` hit memory without new IPC calls

#### Scenario: Invalidation during an in-flight fetch prevents stale cache population

- **WHEN** `getLiveAgentsSnapshot` is awaiting `paseo.agents.list` and `invalidateAgents()` is called before the request resolves
- **THEN** the resolved snapshot is returned to the caller but is NOT written into the TTL cache, and the next caller triggers a fresh fetch

#### Scenario: Failed Paseo list call is not cached

- **WHEN** `paseo.agents.list` rejects with a transient error
- **THEN** `getLiveAgentsSnapshot` returns `null` (or rethrows when `throwOnError: true`), clears the in-flight entry, and a subsequent call retries `paseo.agents.list` immediately

#### Scenario: Sweep and archive reconciliation fail closed on incomplete snapshots

- **WHEN** `getLiveAgentsSnapshot` returns `complete: false` due to `max_pages` or `cursor_cycle`
- **THEN** sweep helpers and archive reconciliation do NOT mark absent agents or threads as deleted or `paseo_archived`

### Requirement: Zero Cross-Service Live Cache Penetration

`BotGraphService` SHALL inject `HostSnapshotService` directly for workspaces and live agents instead of calling `BotTaskService.fetchLiveAgentsSnapshotForGraph`. `BotTaskService` SHALL remove its private `liveAgentCache` fields and delegate live-agent lookups to `HostSnapshotService`.

#### Scenario: Graph topology and task flow read live snapshots directly from HostSnapshotService

- **WHEN** `BotGraphService` builds a topology or task-flow payload
- **THEN** it obtains both workspaces and live agents from `HostSnapshotService` without reading `BotTaskService` internal caches

### Requirement: Non-Blocking Throttled Brain Reconciliation

`team_collab.bots.brain_read.request` SHALL keep its RPC contract unchanged and invoke `reconcileArchivedThreads` via `HostSnapshotService` in `"throttled_background"` mode. Threads present in the live snapshot with `archivedAt` SHALL be archived synchronously; fallback `agents.ref().refresh()` probes for absent threads SHALL run asynchronously per `botId` behind a `30_000ms` cooldown, single-flight lock, batch cap `<= 5`, concurrency `<= 3`, and `3_000ms` per-probe timeout.

#### Scenario: Concurrent fan-out of brain_read across N bots avoids N agent scans and serial refresh stalls

- **WHEN** a client concurrently invokes `team_collab.bots.brain_read.request` for 6 visible bots while each bot has 10 historical threads missing from `agents.list`
- **THEN** `paseo.agents.list` runs at most once, none of the 6 RPC responses block waiting on `agents.ref().refresh()`, and repeated unchanged reads within `2_000ms` hit the `bots.brain_read` cache

#### Scenario: Direct synchronous reconcileArchivedThreads preserves existing behavior

- **WHEN** a caller invokes `botRuntime.reconcileArchivedThreads(botId, paseo)` without specifying `mode: "throttled_background"`
- **THEN** missing threads are reconciled synchronously before the promise resolves

### Requirement: Stat-Cached Brain Disk Reads and Narrow Read-Cache Invalidation

`discoverHostSkills` SHALL cache host skill roots by root `mtimeMs` and short TTL (`10_000ms`), and `listArchiveMemories` / `listKnowledgeInDir` SHALL cache per-file metadata by `(mtimeMs, size)` so unchanged files skip `fs.readFileSync`. `bots.brain_read` responses SHALL use a `2_000ms` single-flight cache invalidated only by bot, brain, memory, knowledge, skill, evolution, or thread mutations.

#### Scenario: Unchanged skill and archive markdown files skip repeated synchronous file reads

- **WHEN** `readBrain` is called twice for a bot whose host skill directories and archive memory `.md` files have unchanged `(mtimeMs, size)`
- **THEN** the second read reuses cached parsed skill and archive summary entries without calling `fs.readFileSync` on unchanged files

### Requirement: Deduplicated Tasks List Hydration and Batched SQLite Lookups

`BotTaskService.listTasksForMember` SHALL keep its RPC contract unchanged and share one request-scoped `TaskHydrationContext` (`treeProgressCache`, single `botStore.listBots()` read, `hydratedById` reuse) across counts and page hydration. `BotMemoryStore` SHALL add chunked (`<= 400`) `getBotDispatchesByIds`, `getDelegationsByIds`, and batched `requesterIds` filtering to eliminate per-link and per-bot N+1 queries.

#### Scenario: Hydrating tasks with multiple dispatch and delegation links avoids N+1 queries

- **WHEN** `hydrateTaskRecords` hydrates 50 tasks referencing 40 dispatches and 30 delegations across multiple root trees
- **THEN** `BotMemoryStore` fetches dispatches and delegations via batched `IN (...)` queries rather than per-link `getBotDispatch`/`getDelegation` lookups and reads `botStore.listBots()` at most once per request

### Requirement: Scoped Task Counts Cache and Zero Schema Version Bump

Derived `BotTaskListCounts` SHALL be cached per `(sortedVisibleBotIds, liveSnapshotVersion, taskWriteGen)` with `2_000ms` TTL and single-flight, and unrelated lifecycle events (such as `bots.mark_read`) SHALL NOT invalidate task read caches. `BotMemoryStore` SHALL keep `PRAGMA user_version = 16` with zero table or column changes, creating `idx_bot_task_links_exec_task` and `idx_bot_task_events_progress_note` idempotently.

#### Scenario: Pagination and filter switches reuse shared derived counts and live snapshot

- **WHEN** a client requests `tasks_list` page 1 (`limit: 50`) and immediately requests page 2 (`cursor: "50"`) or switches `direction` within `2_000ms` with no intervening task mutation
- **THEN** both requests reuse the cached `HostAgentsSnapshot` and derived `BotTaskListCounts` without re-hydrating all active linked and outbound tasks

#### Scenario: Additive partial indexes preserve bots.sqlite version 16 compatibility

- **WHEN** `BotMemoryStore` initializes on an existing `user_version = 16` database
- **THEN** `idx_bot_task_links_exec_task` and `idx_bot_task_events_progress_note` are created idempotently with `CREATE INDEX IF NOT EXISTS`, `PRAGMA user_version` remains `16`, and no tables or columns are altered
