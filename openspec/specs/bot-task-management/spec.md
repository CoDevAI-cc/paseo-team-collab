# bot-task-management Specification

## Purpose

Define unified SQLite persistence, creation thresholds, automatic task backfill on dispatch and delegation, factual-vs-business status separation with drift alerts, dual in-chat/workbench UI controls, and bounded prompt injection for Team Collab Bot Tasks.

## Requirements

### Requirement: Unified Bot Task Persistence and Lossless SQLite Migration

The plugin SHALL store Bot tasks, dependencies, links, deliverables, and events in `dataDir/bots/bots.sqlite`, using idempotent migrations (`CREATE TABLE/INDEX IF NOT EXISTS`, `PRAGMA table_info`) targeting `v6` after merging Phase 1 (`v5`, `5` pre-rebase without `user_version === 4` checks). Single-bot views filter by `owner_bot_id`.

#### Scenario: Existing v4 or Phase 1 v5 database upgrades idempotently on startup

- **WHEN** `BotMemoryStore` opens an existing `bots.sqlite` at `PRAGMA user_version = 4` (or Phase 1 `v5`) containing historical rows
- **THEN** all 5 task tables and indexes are created idempotently, missing `task_id` columns are appended to `bot_dispatches`, `bot_delegations`, and `bot_trigger_runs`, `PRAGMA user_version` advances to the store target version, and all existing rows remain intact and readable

#### Scenario: Deleting an owner bot preserves cross-bot task history

- **WHEN** a bot referenced as `owner_bot_id` on tasks is deleted via `deleteBotData`
- **THEN** open tasks owned by that bot are soft-cancelled (`status = 'cancelled'`, `blocked_reason = 'Owner bot deleted'`) instead of hard-deleting `bot_tasks` rows, preserving `root_task_id` trees and dependency edges

### Requirement: Task Creation Threshold and Built-in `bot_task_*` Toolset

Bots MUST NOT create tasks for single-turn Q&A and SHALL use `bot_task_*` for multi-step/delegated work. `bot_task_update`/`bot_task_link` MUST enforce bot write ACL (`owner_bot_id` or permitted `bot:` requester), reject cyclic `dependsOn`/`parentTaskId` graphs (depth `<= 6`), recompute descendant `root_task_id` on reparenting, and clear fields on `null`.

#### Scenario: Cyclic dependency update is rejected atomically

- **WHEN** a bot or user calls `bot_task_update` or `bot_task_create` with a `dependsOn` edge that introduces a cycle (or points to the task itself)
- **THEN** the operation fails with a descriptive error before writing any database changes

#### Scenario: Reparenting parentTaskId validates cycles/depth and cascade-recomputes root_task_id

- **WHEN** `bot_task_update` sets `parentTaskId` to another task or `null` (splitting into an independent root)
- **THEN** parent-child cycle detection and max tree depth (`<= 6`) are validated before mutation; invalid reparenting fails atomically, and valid reparenting updates `root_task_id` for the task and all descendant subtasks inside one SQLite transaction

#### Scenario: Unauthorized bot cannot mutate or link another bot's task

- **WHEN** Bot C invokes `bot_task_update` or `bot_task_link` on a task owned by Bot B (`requester_id` is neither `bot:C` nor allowed)
- **THEN** the request fails with an authorization error without modifying any task data or events

#### Scenario: Explicit null clears optional task metadata

- **WHEN** `bot_task_update` is called with `blockedReason: null` or `openspecRef: null` while omitting `summary`
- **THEN** `blocked_reason` or `openspec_ref` is cleared to `NULL` in SQLite while `summary` retains its previous value

### Requirement: Automatic Task Backfill on Dispatch, Delegation, Handoff, and Native `create_agent` Hook

Plugin dispatch tools without `taskId` SHALL auto-create and return `taskId` synchronously. For Paseo native `create_agent` (covering both `background: true` and `false` managed-bot child agents), hooks MUST bypass the `background` early-return, deduplicate against `bot_dispatches`, bind `labels["team-collab.task-id"]`, or backfill a task asynchronously.

#### Scenario: Plugin dispatch without taskId auto-creates and returns taskId

- **WHEN** a managed bot calls `bot_dispatch_agent(action="create")` omitting `taskId`
- **THEN** a task with `status = 'in_progress'`, `auto_created = 1`, and `auto_create_source = 'dispatch'` is persisted, linked to the agent and `dispatchId`, and `taskId` is returned synchronously in `structuredContent` and included in `[Dispatched Agent Result]` callbacks

#### Scenario: Bot-to-bot delegation auto-creates child task in target bot scope

- **WHEN** Bot A invokes `team_bot_delegate` targeting Bot B with `parentTaskId` (or without `taskId`)
- **THEN** a task owned by Bot B is created (inheriting `root_task_id` when `parentTaskId` is given), linked to `delegationId`, persisted on `bot_delegations.task_id`, returned synchronously as `taskId`, and passed in both the delegation prompt envelope and `[Bot Result]` callback

#### Scenario: Native `create_agent` child agent (`background: true` or `false`) is captured without duplication

- **WHEN** a managed bot invokes Paseo native `create_agent` (either inheriting `background: true` or passing `background: false`) with or without `labels["team-collab.task-id"]`
- **THEN** `agent.create.after` matches the child agent via `parentAgentId`, skips duplicate creation if already linked by `bot_dispatches`, binds `labels["team-collab.task-id"]` or creates a `native_create_agent_hook` task, appends a timeline card to the parent bot thread, and exposes the `taskId` on subsequent `[Active Bot Tasks]` context injections

### Requirement: Separation of Factual Execution State and Business Status with Drift Alerting

The plugin SHALL derive factual execution state read-only from paginated `agents.list` snapshots and fallback records without auto-overwriting business `status`. Clean terminal runs (`execution_finished_unconfirmed`) SHALL surface neutral `pending_confirm`, while red `needs_review` alerts SHALL be reserved for `execution_failed_or_closed` and active `waiting_permission` links.

#### Scenario: Execution finishes while business status remains in_progress past grace window

- **WHEN** a task has `status = 'in_progress'`, at least one `executes` or `delegates` link, zero active executions, zero failed executions, and its last linked agent finished `completed`, `idle`, `closed`, or `archived` past the `15s` idle (`60s` running-bot settling) debounce window
- **THEN** `driftState` transitions to `'pending_confirm'` with `driftReason = 'execution_finished_unconfirmed'`, `driftAlertTaskCount` stays unchanged, `pendingConfirmTaskCount` increments, and UI renders a neutral confirmation prompt instead of a red alert

#### Scenario: Execution fails or aborts while business status remains in_progress

- **WHEN** a task has `status = 'in_progress'`, zero active executions, and at least one `failed`, `aborted`, or `canceled` execution link (immediately when the bot thread is idle, or past `60s` when running)
- **THEN** `driftState` transitions to `'needs_review'` with `driftReason = 'execution_failed_or_closed'`, `driftAlertTaskCount` increments, and UI surfaces a red alert

#### Scenario: Tasks tab red dot and review filter chip align on blocking permissions

- **WHEN** an active task has a linked execution agent with `pendingPermissions > 0`
- **THEN** `waitingPermissionTaskCount` and `counts.waitingPermission` increment, the Workbench Tasks tab displays a red dot for `driftAlertTaskCount + waitingPermissionTaskCount > 0`, the second `BotTasksPanel` review chip includes `needs_review`, `pending_confirm`, and `waiting_permission` tasks via `driftStates` + `includeWaitingPermission`, and `BotInboxSheet` keeps `onlyDriftAlert: true` strictly returning `needs_review`

### Requirement: Dual In-Chat Timeline Card and Synchronized Workbench Task List with Human CRUD

Bot task changes SHALL append a compact single-row `team-collab-bot-task-card` timeline item to the source thread while syncing live with the Workbench `"tasks"` panel via `team_collab.bots.tasks.events`. Authorized humans MUST be able to create `pending` tasks, edit, reassign, cancel, and run one-click `"Dispatch to Bot Now"`, while read-only viewers see no write controls.

#### Scenario: Compact timeline card expands and focuses the workbench task list

- **WHEN** a `team-collab-bot-task-card` item renders in a thread timeline
- **THEN** it displays as a compact single-line summary by default without nested `<Pressable>` elements, expands on press to show summary and deliverables, and navigates/focuses the matching item in the `"tasks"` inspector panel

#### Scenario: Human creates pending task and dispatches it to a bot

- **WHEN** an authorized member creates a task from the Workbench `"tasks"` panel and clicks `"Dispatch to Bot Now"`
- **THEN** the task is created with `status = 'pending'`, and dispatching atomically verifies authorization, transitions `status` to `'in_progress'`, sends `[Task Assigned: <taskId>]` to the target bot thread, appends a timeline card, and switches focus to that thread

### Requirement: Bounded Active Task Context Injection into Bot Sessions

During `agent.open.before` for managed bot sessions, `BotRuntime` SHALL inject an `[Active Bot Tasks]` prompt section ordered deterministically (current thread first, `needs_review`, `pending_confirm`, other `in_progress`, `blocked`/`waiting`, `pending`) bounded to at most `12` tasks and `2048` UTF-8 bytes, tagging `[NEEDS_REVIEW]` vs `[PENDING_CONFIRM]`, and omit it when zero active tasks exist. Manual `pending` UI creation MUST NOT force-`reload()` open idle sessions.

#### Scenario: Large backlog truncates deterministically within 2048 bytes

- **WHEN** a bot owns 30 active tasks when a session opens including both `needs_review` and `pending_confirm` entries
- **THEN** `[Active Bot Tasks]` orders `needs_review` ahead of `pending_confirm`, tags them `[NEEDS_REVIEW]` and `[PENDING_CONFIRM]` respectively within `12` items and `2048` UTF-8 bytes, and appends a `+N more` hint directing the bot to `bot_task_list`

### Requirement: Concept Boundaries with Threads, OpenSpec, and Schedules

Tasks SHALL reference `sourceThreadId` (Threads remain conversation containers), optional `openspecRef` / `openspec` deliverables (OpenSpec remains the repository specification source), and optional `sourceScheduleId` / `sourceTriggerRunId` only for concrete work produced by a trigger run. Unfired schedule definitions MUST NOT populate the Task List.

#### Scenario: Recurring schedule configuration does not pollute Task List

- **WHEN** a bot has 5 configured recurring entries in `bot.schedules` that have not created concrete tasks
- **THEN** `bot_task_list` and the Workbench `"tasks"` panel return 0 schedule configuration entries while still permitting triggered runs that execute multi-step work to attach `sourceScheduleId` to produced tasks

### Requirement: Manual Task-to-Thread Binding, Rebinding, and Atomic Link Cleanup

`teamCollabBotsTaskUpdateRpc` and `bot_task_update` SHALL accept nullable `sourceThreadId` to bind, rebind, or clear (`null`) a task's thread. Server handlers MUST enforce edit authorization, same-Bot ownership, and non-`"paseo_archived"` checks before mutation, atomically remove old `bot_task_links(kind='thread')` rows while adding the new `origin` link, and clear stale cross-Bot `sourceThreadId` on `ownerBotId` change.

#### Scenario: Rebinding sourceThreadId atomically replaces old thread origin link

- **WHEN** an authorized member updates a task via `updateTaskForMember` or `bot_task_update` from `sourceThreadId = "thr-old"` to `"thr-new"` on the same Bot
- **THEN** `bot_tasks.source_thread_id` updates to `"thr-new"`, the `bot_task_links` `(task_id, 'thread', 'thr-old')` row is deleted, and a `(task_id, 'thread', 'thr-new', relation='origin')` link exists after one transaction

#### Scenario: Explicit null unbinds sourceThreadId and deletes stale thread link

- **WHEN** an authorized member saves a task edit with `sourceThreadId: null`
- **THEN** `bot_tasks.source_thread_id` is cleared to `NULL`, the old `origin` thread link is removed, and the old thread's `taskSummary` recalculates without that task

#### Scenario: Cross-bot thread binding is rejected before mutation

- **WHEN** a member or bot attempts to set `sourceThreadId` to a thread belonging to a different Bot or a `"paseo_archived"` thread
- **THEN** the request fails with a validation error without modifying `bot_tasks` or `bot_task_links`

#### Scenario: Reassigning ownerBotId clears incompatible previous sourceThreadId

- **WHEN** `ownerBotId` changes from Bot A to Bot B without passing a new `sourceThreadId`
- **THEN** the old Bot A `source_thread_id` and its `origin` thread link are cleared atomically so Bot A's thread no longer tracks Bot B's task

#### Scenario: linkTask(kind="thread") enforces symmetric thread Bot access and rejects paseo_archived for active tasks

- **WHEN** a member or bot calls `linkTaskForMember` / `linkTaskForBotTool` with `kind: "thread"` pointing to a private Bot thread they cannot access/write, OR linking an active task to a `"paseo_archived"` thread
- **THEN** the request fails before mutation without inserting any `bot_task_links` row or triggering thread reopen

### Requirement: Enriched Visibility-Filtered Thread Metadata on Task Records and Workbench Panel

`BotTaskRecord` SHALL expose optional `sourceThread` and `linkedThreads` summaries filtered fail-closed by Bot visibility (`canMemberViewBot` and `bot_tombstones`). The workbench `"tasks"` panel SHALL render the linked thread title, kind, and lifecycle badge with one-click navigation (including archived thread preview) and a quick action to bind or change the thread.

#### Scenario: Task panel displays linked thread title, kind, and archived status

- **WHEN** a task in `BotTasksPanel` is linked to a soft-archived `human` thread titled `"v2.4 cutover"`
- **THEN** the task card displays `"v2.4 cutover"`, its thread kind label (`Chat`), and its lifecycle status (`Archived`), and clicking it opens that thread in preview mode

#### Scenario: Invisible private-bot thread link is omitted from task metadata

- **WHEN** Member A reads a visible task that also carries a `kind = 'thread'` link pointing to a thread under Member B's private personal Bot
- **THEN** `sourceThread` and `linkedThreads` omit Member B's thread entry completely

### Requirement: Idle Auto-Reconciliation Nudge With Restart-Safe Deduplication

When an `in_progress` task remains `pending_confirm` past `taskReconcileGraceMinutes` (default `10`, `0` disables) within a `24h` lookback window using only trusted terminal timestamps (never `link.createdAt`), and the owner bot is idle, outside quiet hours, unpaused, and not awaiting user reply, `BotScheduler` SHALL send one batched reminder per `(botId, targetThreadId)` using atomic SQLite fingerprint claiming (`bots.sqlite` `v9`).

#### Scenario: Same terminal batch nudges once across ticks and daemon restarts

- **WHEN** a task crosses the 10-minute grace period with a trusted `last_terminal_at` timestamp while its owner bot is idle and the plugin restarts afterward
- **THEN** `claimTaskReconcileNudge` persists `last_reconcile_fingerprint` and `last_reconcile_nudged_at` in SQLite before delivery, sends exactly one `[Task Reconciliation Reminder]` message, and does not re-nudge on subsequent ticks or after restart for the same terminal batch

#### Scenario: Historical link lacking trusted terminal timestamp is never nudged

- **WHEN** an `in_progress` task has a closed agent link whose `last_terminal_at`, `dispatch`, `delegation`, and `live.lastActivityAt` are all absent (only `link.createdAt` exists)
- **THEN** reconciliation skips the task silently without sending a reminder

#### Scenario: Quiet hours, paused guardrail, busy bot, asks_user, or archived sourceThreadId skips silently

- **WHEN** a bot is paused by guardrails, inside quiet hours, running on any unarchived thread (or `backgroundWorkCount > 0`), awaiting human reply on the target thread, or the task's `sourceThreadId` is archived/closed
- **THEN** reconciliation skips without writing repetitive `bot_trigger_runs` entries, without waking archived threads, and without falling back to the Primary thread

### Requirement: Unattended Child Agent `modeId` Guardrail

Before the `background === true` early return in `agent.create.before` and in `bot_dispatch_agent(action="create")`, the plugin SHALL detect managed-bot child agents strictly via causal lineage signals (never workspace metadata). Mode resolution SHALL prefer `isUnattended === true` before rank fallback, omit `modeId` when `modes: []`, avoid elevating `confirm` bots, and honor `team-collab.allow-interactive-mode`.

#### Scenario: Native isUnattended mode overrides fallback heuristics

- **WHEN** an autonomous (`auto` or `safe-auto`) managed bot spawns a child on a provider whose snapshot marks `full-access` with `isUnattended: true` and `auto` with `isUnattended: false`, passing `modeId: "plan"` (or omitting `modeId` when default is interactive)
- **THEN** `unattendedChildModeGuard = "coerce"` rewrites `config.modeId` to `"full-access"`, records `metadata["team-collab.mode-guard"]`, and writes a `policy_guard` audit event

#### Scenario: Human foreground creation and empty-mode providers pass through untouched

- **WHEN** a human creates a foreground agent with `modeId: "plan"` in a workspace with prior bot metadata, or a managed bot spawns a child on `pi` (`modes: []`) without `modeId`
- **THEN** `agent.create.before` leaves `config.modeId` untouched

### Requirement: Terminal Lingering Sub-Agent Detection and Safe Opt-In Archival

When `updateTaskForMember` or `updateTaskForBotTool` transitions a task into `done` or `cancelled` (or runs on a terminal task with `archiveLingeringAgents: true`), the plugin SHALL report active or permission-waiting `executes`/`delegates` agents (excluding `thread`/`origin` links) non-destructively by default, and enforce `managed_bot_thread`, `shared_with_active_task`, `self_agent`, and `policy_denied` protections on opt-in archival.

#### Scenario: Default terminal update reports lingering sub-agents without archiving

- **WHEN** a task linked to a running or permission-waiting child agent transitions to `done` without `archiveLingeringAgents: true`
- **THEN** `updateTask` succeeds, returns `lingeringAgents` with `archived: false`, emits a warning log, and leaves the child agent running

#### Scenario: Opt-in archive skips protected threads and shared agents

- **WHEN** `updateTask` transitions to `cancelled` with `archiveLingeringAgents: true` while linked to a managed bot thread, an agent shared by another active task, and an unprotected task-exclusive worker
- **THEN** only the unprotected worker is archived while the managed bot thread and shared agent remain untouched with explicit `archiveSkippedReason` values

### Requirement: Host Real-Payload Lifecycle Contract Verification

The plugin test suite SHALL verify `agent.create.before -> agent.create.after -> agent.turn.after` against strict `@getpaseo/plugin` `PluginHookAgent` and `PluginHookPayload` types where `after` payloads omit `labels` and rely on `before` bridging `labels["team-collab.task-id"]` into `metadata`.

#### Scenario: Background and foreground child creation bridges task-id without labels in after payload

- **WHEN** `agent.create.before` receives `labels["team-collab.task-id"]` (exact or quoted) and `agent.create.after` receives a strict `PluginHookAgent` omitting `labels` with no `agents.ref` cache
- **THEN** `agent.create.after` binds the pre-existing task via `metadata["team-collab.task-id"]` without creating duplicates, while skipping `before` fails to match and triggers backfill
