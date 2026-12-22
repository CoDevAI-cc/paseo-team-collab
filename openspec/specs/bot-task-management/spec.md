# bot-task-management Specification

## Purpose

Define unified SQLite persistence, creation thresholds, automatic task backfill on dispatch and delegation, factual-vs-business status separation with drift alerts, dual in-chat/workbench UI controls, and bounded prompt injection for Team Collab Bot Tasks.

## Requirements

### Requirement: Unified Bot Task Persistence and Lossless SQLite Migration

The plugin SHALL store Bot tasks, dependencies, links, deliverables, and events in `dataDir/bots/bots.sqlite` using idempotent migrations to `v13`, losslessly upgrading `v4`–`v12` while preserving prior schema. Migration SHALL add nullable `caller_thread_id` and `caller_task_id` to `bot_delegations`, create the 5 outbound/delegation indexes, and backfill only unambiguous legacy orphan delegations without guessing. Single-bot views filter by `owner_bot_id`.

#### Scenario: Existing v4 or Phase 1 v5 database upgrades idempotently on startup

- **WHEN** `BotMemoryStore` opens an existing `bots.sqlite` at `PRAGMA user_version = 4`, `5`, `10`, `11`, or `12` containing historical rows
- **THEN** all 5 task tables and indexes are created idempotently, missing `task_id` columns on `bot_dispatches`, `bot_delegations`, and `bot_trigger_runs`, PR #60 `turn_id`/`queued_behind_turn_id`, PR #62 `cooldown_key` + `idx_bot_trigger_runs_cooldown` + `idx_bot_dispatches_running`, PR #64 `bot_emitted_pr_events` + `idx_bot_emitted_pr_events_created_at`, plus `caller_thread_id` and `caller_task_id` on `bot_delegations` and the 5 outbound/delegation indexes are ensured, `PRAGMA user_version` advances to `13`, and all existing rows remain intact and readable

#### Scenario: Deleting an owner bot preserves cross-bot task history

- **WHEN** a bot referenced as `owner_bot_id` on tasks is deleted via `deleteBotData`
- **THEN** open tasks owned by that bot are soft-cancelled (`status = 'cancelled'`, `blocked_reason = 'Owner bot deleted'`) instead of hard-deleting `bot_tasks` rows, preserving `root_task_id` trees and dependency edges

#### Scenario: Unambiguous legacy orphan delegation backfills while ambiguous or unlinked records stay unattached

- **WHEN** startup migration inspects legacy `bot_delegations` rows with `caller_bot_id IS NOT NULL` where either `task_id` points to a rootless task `C` with exactly 1 active caller task `T` in `caller_thread_id` at `d.created_at`, OR `>= 2` candidate caller tasks exist, OR `task_id IS NULL`
- **THEN** the unique-candidate Class O2 task `C` is reparented under `T` with cascaded `root_task_id`, `delegates` link, and `caller_task_id = T.task_id`, while ambiguous Class O2 tasks and Class O1 (`task_id IS NULL`) records are left untouched without guessing or deleting data, and rerunning migration produces identical state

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

Dispatch tools without `taskId` SHALL auto-create and return `taskId` synchronously. Managed `team_bot_delegate` SHALL resolve caller parent in order: explicit `parentTaskId`/cross-bot `taskId`, unique turn task, unique active `callerThreadId` task, or `delegation_caller_backfill` without guessing; backfilled tasks MUST NOT auto-close. Native `create_agent` hooks (`background: true|false`) MUST bypass background skip, deduplicate `bot_dispatches`, and bind/backfill tasks.

#### Scenario: Plugin dispatch without taskId auto-creates and returns taskId

- **WHEN** a managed bot calls `bot_dispatch_agent(action="create")` omitting `taskId`
- **THEN** a foreground task with `status = 'in_progress'`, `auto_created = 1`, and `auto_create_source = 'dispatch'` is persisted (preserving PR #60 `paseo.parent-agent-id` / FIFO `send` settlement and PR #62 orphan sweep / hourly circuit-breaker decoupling), linked to the agent and `dispatchId`, and `taskId` is returned synchronously in `structuredContent` and included in `[Dispatched Agent Result]` callbacks

#### Scenario: Bot-to-bot delegation auto-creates child task in target bot scope

- **WHEN** Bot A invokes `team_bot_delegate` targeting Bot B with `parentTaskId`, with a unique active task in its current thread, or without any active task
- **THEN** a child task owned by Bot B is created (inheriting `root_task_id` from the explicit/matched/backfilled caller parent task), linked to `delegationId`, persisted on `bot_delegations.task_id` alongside `caller_thread_id` and `caller_task_id`, returned synchronously as `taskId`, and passed in both the delegation prompt envelope and `[Bot Result]` callback

#### Scenario: Ambiguous multi-active caller thread auto-backfills without guessing

- **WHEN** managed Bot A invokes `team_bot_delegate` targeting Bot B without `parentTaskId` while Bot A's current thread has 2 active tasks and zero unique current-turn mutated task
- **THEN** the server does NOT attach to either existing task; candidate matching filters strictly by `owner_bot_id = callerBot.id` and `callerThreadId` (so `ambiguousCandidateTaskIds` is strictly a subset of tasks owned by `callerBot.id` and MUST NOT leak task IDs owned by another Bot), auto-creates a caller task `P` with `auto_created = 1`, `auto_create_source = 'delegation_caller_backfill'`, and `status = 'in_progress'`, records up to 5 `ambiguousCandidateTaskIds` in `bot_task_events.detail_json` and `structuredContent` with reparenting guidance, and parents the target task under `P`

#### Scenario: Same-turn fan-out shares one auto-backfilled caller task

- **WHEN** managed Bot A starts a turn with zero active thread tasks and invokes `team_bot_delegate` sequentially for Bot B and Bot C in the same turn
- **THEN** the first call creates caller backfill task `P` and registers it in the turn tracker, and the second call reuses `P` (`matched_current_turn`) so both Bot B and Bot C subtasks share one parent `P` and `root_task_id`

#### Scenario: Follow-up delegation reuses existing target task and records reopen event

- **WHEN** the live `bot_busy` guard (`server/bot-delegation.ts:1514/:1528-1544`) allows dispatch and a caller invokes `team_bot_delegate` passing a `taskId` owned by target Bot B whose business status is `done` or `cancelled`, OR retries without `taskId` within 60 seconds using identical `(effectiveParentTaskId, targetBot.id, normalizedTaskSummary, intent)` and `threadMode !== 'new_thread'`
- **THEN** target-side reuse and 60s retry deduplication run downstream of `bot_busy` (never bypassing active-turn rejection), no duplicate `bot_tasks` row is created, a new `bot_delegations` row is appended, and when the explicit target task was terminal it transitions back to `in_progress` with a `bot_task_events` `status_changed` entry containing `{ reopen: true, delegationId }`

#### Scenario: Auto-backfilled caller task enters pending_confirm instead of auto-done

- **WHEN** all delegated child tasks and `bot_delegations` runs under a `delegation_caller_backfill` caller task `P` finish cleanly while `P.status` remains `in_progress`
- **THEN** `P.status` stays `in_progress`, `P.driftState` transitions to `pending_confirm` (`execution_finished_unconfirmed`) past the debounce grace window, and existing idle reconciliation nudges the caller Bot without auto-closing `P` to `done`

#### Scenario: Native `create_agent` child agent (`background: true` or `false`) is captured without duplication

- **WHEN** a managed bot invokes Paseo native `create_agent` (either inheriting `background: true` or passing `background: false`) with or without `labels["team-collab.task-id"]`
- **THEN** `agent.create.after` matches the child agent via `parentAgentId`, skips duplicate creation if already linked by `bot_dispatches`, binds `labels["team-collab.task-id"]` or creates a `native_create_agent_hook` task, appends a timeline card to the parent bot thread, and exposes the `taskId` on subsequent `[Active Bot Tasks]` context injections

### Requirement: Separation of Factual Execution State and Business Status with Drift Alerting

The plugin SHALL derive factual execution state read-only from `agents.list` snapshots and fallbacks without overwriting business `status`. Clean terminal runs (`execution_finished_unconfirmed`) and settled subtrees (`subtree_finished_unconfirmed`, including zero-link parents) SHALL surface `pending_confirm` and reuse idle per-thread reconciliation without primary fallback; red `needs_review` SHALL be reserved for `execution_failed_or_closed` and active `waiting_permission`.

#### Scenario: Execution finishes while business status remains in_progress past grace window

- **WHEN** a task has `status = 'in_progress'`, at least one `executes` or `delegates` link, zero active executions, zero failed executions, and its last linked agent finished `completed`, `idle`, `closed`, or `archived` past the `15s` idle (`60s` running-bot settling) debounce window
- **THEN** `driftState` transitions to `'pending_confirm'` with `driftReason = 'execution_finished_unconfirmed'`, `driftAlertTaskCount` stays unchanged, `pendingConfirmTaskCount` increments, and UI renders a neutral confirmation prompt instead of a red alert

#### Scenario: Execution fails or aborts while business status remains in_progress

- **WHEN** a task has `status = 'in_progress'`, zero active executions, and at least one `failed`, `aborted`, or `canceled` execution link (immediately when the bot thread is idle, or past `60s` when running)
- **THEN** `driftState` transitions to `'needs_review'` with `driftReason = 'execution_failed_or_closed'`, `driftAlertTaskCount` increments, and UI surfaces a red alert

#### Scenario: Tasks tab red dot and review filter chip align on blocking permissions

- **WHEN** an active task has a linked execution agent with `pendingPermissions > 0`
- **THEN** `waitingPermissionTaskCount` and `counts.waitingPermission` increment, the Workbench Tasks tab displays a red dot for `driftAlertTaskCount + waitingPermissionTaskCount > 0`, the second `BotTasksPanel` review chip includes `needs_review`, `pending_confirm`, and `waiting_permission` tasks via `driftStates` + `includeWaitingPermission`, and `BotInboxSheet` keeps `onlyDriftAlert: true` strictly returning `needs_review`

#### Scenario: All subtasks finish cleanly triggers subtree_finished_unconfirmed without auto-closing parent

- **WHEN** an `in_progress` parent task has zero direct execution links (`execLinkSummaries.length === 0`) or zero active executions and all non-cancelled subtasks finish `done` (`subtree.settled && !subtree.stuck && subtree.done > 0`) past the debounce window
- **THEN** parent `status` remains `in_progress`, `driftState` becomes `'pending_confirm'` with `driftReason = 'subtree_finished_unconfirmed'`, UI shows `"Pending Rollup"`, and idle reconciliation nudges the owner Bot once instead of auto-closing

### Requirement: Dual In-Chat Timeline Card and Synchronized Workbench Task List with Human CRUD

Task changes (including `progress_note`) SHALL append compact `team-collab-bot-task-card` rows and sync live via `team_collab.bots.tasks.events`. Workbench `"tasks"` SHALL use a 3-tier layout: `"Received"` (by thread) and `"Outbound"` (by root + legacy orphans) with cross-bot jumps, `executorKind`, depth-2, dual-lane progress, 3-section detail, and delegation/reopen history. Authorized humans MUST get CRUD, orphan attach, and dispatch; viewers see no write controls.

#### Scenario: Compact timeline card expands and focuses the workbench task list

- **WHEN** a `team-collab-bot-task-card` item renders in a thread timeline
- **THEN** it displays as a compact single-line summary by default without nested `<Pressable>` elements, expands on press to show summary and deliverables, and navigates/focuses the matching item in the `"tasks"` inspector panel

#### Scenario: Human creates pending task and dispatches it to a bot

- **WHEN** an authorized member creates a task from the Workbench `"tasks"` panel and clicks `"Dispatch to Bot Now"`
- **THEN** the task is created with `status = 'pending'`, and dispatching atomically verifies authorization, transitions `status` to `'in_progress'`, sends `[Task Assigned: <taskId>]` to the target bot thread, appends a timeline card, and switches focus to that thread

#### Scenario: Received view groups tasks by thread with trigger source and runtime state

- **WHEN** the user views the `"Received"` tab in `BotTasksPanel` for a Bot with tasks originating from a `human` chat thread, a `delegation` thread, and a `schedule`/`event` automated thread
- **THEN** tasks are grouped under their respective thread headers labeled `"User"`, `"Delegated"`, and `"Scheduled / Auto"` with live thread runtime state, and pressing a thread header opens that thread

#### Scenario: Outbound view groups by root task and navigates bidirectionally across Bots

- **WHEN** the user switches to `"Outbound"` on Bot A and clicks the jump action on a task delegated to Bot B (and subsequently clicks `"Open Caller Bot"` on Bot B)
- **THEN** `"Outbound"` groups rows under their `rootTaskId` (with unattached legacy orphans in a collapsible fallback group), jumps open Bot B's Workbench focused on the delegated task, and the reverse jump returns to Bot A's `"Outbound"` tab focused on the caller task

#### Scenario: Expanding a Tier-3 task displays delegation execution ledger and reopen history

- **WHEN** a user expands a task that underwent 1 initial delegation, 1 rejection verdict, and 1 reopened follow-up run
- **THEN** the task list displays a single task row, and the expanded detail renders `delegations` / `outboundDelegations` entries in chronological `attemptIndex` order (showing status, verdict, duration, callback delivery) alongside `bot_task_events` reopen entries

#### Scenario: Progress note and three-part progress render across timeline card, list rows, and detail drawer

- **WHEN** a task records a `progress_note` event and has 2 child tasks plus 1 deliverable
- **THEN** a compact `progress_note` timeline card appends to the source thread, root/parent rows show the dual-lane bar (`Tasks x/y · Runs a/b`), `"Pending Rollup"` or blocker chip, and expandable completed items, child rows show `"Self"` and `"Subtree"` chips, and the detail view renders the fixed 3 sections (`Self Progress`, `Subtree Progress`, `Completed Items`)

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

`BotTaskRecord` SHALL expose optional `sourceThread` and `linkedThreads` summaries (preserving `source` and continuation `link` relations) filtered fail-closed by `canMemberViewBot` and `bot_tombstones`. Workbench `"tasks"` SHALL render thread title, kind, lifecycle badge, one-click navigation (including archived preview), compact continuation chips for multi-thread links, and a bind/change thread action.

#### Scenario: Task panel displays linked thread title, kind, and archived status

- **WHEN** a task in `BotTasksPanel` is linked to a soft-archived `human` thread titled `"v2.4 cutover"`
- **THEN** the task card displays `"v2.4 cutover"`, its thread kind label (`Chat`), and its lifecycle status (`Archived`), and clicking it opens that thread in preview mode

#### Scenario: Invisible private-bot thread link is omitted from task metadata

- **WHEN** Member A reads a visible task that also carries a `kind = 'thread'` link pointing to a thread under Member B's private personal Bot
- **THEN** `sourceThread` and `linkedThreads` omit Member B's thread entry completely

#### Scenario: Cross-thread continuation renders secondary thread link chips

- **WHEN** a task originates in thread `thr-1` (`relation = 'source'`) and continues across thread `thr-2` (`relation = 'link'`), both visible to the acting member
- **THEN** `linkedThreads` includes both threads, the task card displays `thr-1` plus a `+1` continuation indicator (and expanded detail lists both with one-click jumps)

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

### Requirement: Unified Outbound Task Ledger and Delegation Execution History

`tasks_list` SHALL accept `direction: "received" | "outbound" | "all"` (default `"received"`) over `bot_tasks` + `bot_task_links` with one row per task across delegations, dispatches, and handoffs. `bot_delegations` MUST act strictly as fail-closed execution detail (`task_get`, returning up to `50` chronological `bot_task_events`), with `task_id IS NULL` rows in `legacyUnlinkedDelegations` and no attempt table.

#### Scenario: Outbound query unifies Bot delegation, Agent dispatch, and Human handoff with deduplication

- **WHEN** Bot A owns Task 1 (delegated to Bot B with 3 follow-up `bot_delegations` rows), Task 2 (dispatched to a coding Agent via `bot_dispatch_agent`), and Task 3 (handed off to a member via `handoff`)
- **THEN** `tasks_list(botId="bot-a", direction="outbound")` returns Tasks 1, 2, and 3 exactly once each with `delegationRunCount = 3` on Task 1 and no duplicate rows from follow-ups or retries

#### Scenario: Class O1 unlinked legacy delegation is preserved and returned separately

- **WHEN** `bot_delegations` contains a historical row with `caller_bot_id = 'bot-a'` and `task_id IS NULL`
- **THEN** `tasks_list(botId="bot-a", direction="outbound")` includes that record inside `legacyUnlinkedDelegations` so the UI renders it under `"Unattached Legacy Delegations"` without dropping history

#### Scenario: Private bot delegation runs are redacted fail-closed in task_get

- **WHEN** Member A calls `team_collab.bots.task_get.request` on a visible task that has an outbound or inbound `bot_delegations` row involving Member B's private personal Bot
- **THEN** the response omits that private delegation row and its `resultSummary` completely from `delegations` and `outboundDelegations`

#### Scenario: Task detail returns up to 50 chronological events including reopen transitions

- **WHEN** a member calls `team_collab.bots.task_get.request` on a visible task with 60 historical `bot_task_events` rows including `status_changed` reopen entries
- **THEN** `detail.events` returns the latest `50` events ordered chronologically so reopen history remains visible alongside `delegations` and `outboundDelegations`

### Requirement: First-Class Task Executor Kind Derivation and Delegation Depth-2 Guardrail Display

`BotTaskRecord` SHALL expose `executorKind: "self" | "bot" | "agent" | "member"` (plus optional `executorKinds`) derived by `member > bot > agent > self`, orthogonal to `requesterKind`, counting only outbound cross-bot delegations as `"bot"`. `MAX_BOT_DELEGATION_DEPTH = 2` and cycle checks MUST fall back to settled `delegation` thread history and validate `parentTaskId` cross-bot ancestry; UI surfaces MUST show `"Depth limit reached (2/2)"` when `delegationDepth >= 2`.

#### Scenario: Executor kind priority handles empty links, inbound delegations, and hybrid execution

- **WHEN** tasks are hydrated with (a) empty `executionSummary.links`, (b) only an inbound delegation where `targetBotId === ownerBotId`, (c) both an outbound bot delegation and an agent dispatch link, and (d) a `hands_off` workspace/handoff link plus an agent dispatch link
- **THEN** `deriveBotTaskExecutorKind` returns (a) `"self"`, (b) `"self"`, (c) `"bot"` with `executorKinds = ["bot", "agent"]`, and (d) `"member"` with `executorKinds = ["member", "agent"]`

#### Scenario: Scheduled or event-triggered task preserves trigger source independently of executorKind

- **WHEN** a recurring schedule creates a task (`requesterKind = "schedule"`) that dispatches a coding Agent
- **THEN** the task retains `requesterKind = "schedule"` (trigger group `"Scheduled / Auto"`) while exposing `executorKind = "agent"`

#### Scenario: Depth-2 guardrail blocks 3rd hop and cycles across settled threads and parentTaskId chains

- **WHEN** a depth-2 delegation thread has settled and is reopened by a follow-up asking to delegate to a 3rd Bot, OR a bot attempts a `parentTaskId`-linked delegation forming a 3rd cross-bot hop or `A -> B -> A` cycle
- **THEN** the server rejects the delegation with `depth_limit_exceeded` or `cycle_detected`, and tasks at `delegationDepth >= 2` carry `delegationDepthLimitReached = true` rendering `"Depth limit reached (2/2)"` in Task List, Task Flow, and Graph Detail Drawer

### Requirement: Three-Part Task Progress Model (Self Progress, Subtree Rollup, Completed Items)

Each task SHALL expose realtime-derived three-part progress without new tables or materialized counters: self checklist (compatible with legacy `string[]`) plus `progress_note` events, `parent_task_id`-only subtree/execution dual-lane rollup (excluding `cancelled` from ratio), and immutable 3-source completed items.

#### Scenario: Legacy string acceptance criteria upgrade transparently and progress_note appends to timeline

- **WHEN** a task stored with legacy `acceptance_criteria_json` `["Tests pass"]` is read, toggled done, and receives a `progressNote` update
- **THEN** reading returns `{ id, text: "Tests pass", done: false, doneAt: null, doneBy: null }`, toggling persists the object array and logs `event_kind = 'updated'` with `{ kind: 'acceptance', id, done }`, and `progressNote` logs `event_kind = 'progress_note'` populating `progress.self.lastNote` and a timeline card

#### Scenario: Three completed subtasks trigger pending rollup without auto-closing parent

- **WHEN** an `in_progress` root task has 3 child tasks all in status `done` and zero active direct executions
- **THEN** `progress.subtree` computes `done = 3`, `effectiveTotal = 3`, `settled = true`, `stuck = false`, the root task stays `in_progress` (never auto-set to `done`), and past the grace window `driftState = 'pending_confirm'` with `driftReason = 'subtree_finished_unconfirmed'`

#### Scenario: Cancelled subtasks are excluded from ratio numerator and denominator

- **WHEN** a root task has either (a) 2 `done` and 1 `cancelled` subtasks, or (b) 0 `done` and 2 `cancelled` subtasks
- **THEN** case (a) reports ratio `"2/2"` with a separate `"Cancelled 1"` chip, and case (b) has `done = 0`, `effectiveTotal = 0`, and MUST NOT emit `subtree_finished_unconfirmed`

#### Scenario: Mixed child tasks and execution links aggregate in dual lanes without double counting

- **WHEN** a parent task has 1 delegated child task on Bot B (backed by a `bot_delegations` row), 1 self subtask, and 1 direct agent dispatch link
- **THEN** the task lane counts only Task nodes (`total = 2`, never adding `bot_delegations` to the task denominator), the execution lane tracks agent/delegation/handoff links independently, and UI displays `"Tasks x/y · Runs a/b"` rather than one merged percentage

#### Scenario: Completed items unify three immutable sources and label prior deliveries after reopen

- **WHEN** a task tree has 1 `bot_task_deliverables` row, 1 completed `bot_delegations` row, and 1 distinct `openspec_ref`, and is later reopened (`done -> in_progress`)
- **THEN** `BotTaskDetail.completedItems` returns all 3 fail-closed items sorted newest-first without deletion, deduplicating matching `openspec` refs, and marks entries predating the latest reopen event with `isPriorAttempt = true` (`"Prior delivery"`)

#### Scenario: Reparenting under descendant is rejected and subtree rollup guards cycles, depth, and 500-row cap

- **WHEN** `updateTask` attempts to set `parentTaskId` to itself or a descendant (including with surrounding whitespace), OR `computeTaskProgress` traverses a task tree with `dependsOn` links, malformed cycles, depth `> 6`, or `> 500` rows
- **THEN** `updateTask` fails atomically before external side effects, and `computeTaskProgress` traverses `parent_task_id` only with `visited` and depth `<= 6` guards while setting `truncated = true` at the 500-row limit

#### Scenario: Blocked reasons in progress.subtree are redacted fail-closed for invisible child tasks

- **WHEN** Member A reads a visible parent task whose `blocked` descendant is hidden by `canMemberViewBot` or task-level `canViewTask`
- **THEN** `progress.subtree.blockedReasons` omits that invisible descendant's `taskId`, `title`, `ownerBotName`, and `reason` completely so no private metadata leaks

### Requirement: Thread-Scoped Default for bot_task_list

`bot_task_list` SHALL accept `scope?: "thread" | "mine" | "related"` (no `.default("mine")`) and optional `threadId`. In a thread context, omitting `scope` SHALL default to `"thread"`, otherwise `"mine"`. Conflicting `scope` + `threadId` or context-less `"thread"` MUST fail fast. `scope: "thread"` SHALL expand thread task closures (depth `6`, cap `2000`, schema `v13` unchanged), fail closed for unauthorized threads, and intersect human-actor visibility on `team` Bots.

#### Scenario: Default scope resolves to thread in thread context and falls back to mine without context

- **WHEN** a Bot invokes `bot_task_list` omitting `scope` with `callerThreadId`, with only `sourceAgentId`/`context.agent.id` mapped to a thread via `getThreadByAgentId`, with an explicit `threadId`, or with no thread context at all
- **THEN** the first three cases resolve `scope = "thread"` with the corresponding `threadId`, the no-context case falls back to `scope = "mine"` and `threadId = null`, and `structuredContent` always returns `{ tasks, scope, threadId }` for both empty and non-empty results

#### Scenario: Conflicting scope and threadId or missing thread context fails fast

- **WHEN** a Bot invokes `bot_task_list` with `scope: "mine"` or `"related"` alongside `threadId`, OR invokes `scope: "thread"` with neither active thread context nor `threadId`
- **THEN** the tool rejects the request immediately with `isError: true` and an explicit error message

#### Scenario: Multi-human thread isolation and delegation subtree expansion with depth and cycle guards

- **WHEN** a shared `team` Bot handles separate human threads `thr_alice` and `thr_bob` (with delegated subtasks, grandchildren, `bot_task_links(kind='thread')` continuations, a `done` root with active child, depth 6/7 chains, and a synthetic `A <-> B` parent cycle)
- **THEN** default `scope: "thread"` isolates `thr_alice` and `thr_bob` (while `scope: "mine"` returns both), includes reachable subtasks and continuations up to depth 6 while truncating depth 7, terminates safely on `A <-> B` cycles, keeps active children visible when `includeClosed: false`, and allows explicit `statuses: ["done"]` to override `includeClosed: false`

#### Scenario: Cross-bot private threadId fails closed and team bot redacts private subtasks and thread metadata

- **WHEN** a personal Bot or a `team` Bot (operating in Bob's thread) passes Alice's private personal Bot `threadId` or a nonexistent `threadId`, OR views a `team` thread task tree containing a blocked private subtask, unmet dependency, or `kind='thread'` link owned by Alice's private personal Bot
- **THEN** inaccessible or missing `threadId` queries fail closed returning `{ tasks: [], scope: "thread", threadId }` with `isError` falsy, and same-tree reads intersect `canBotViewTask` with `isTaskVisibleToMember` plus intersected `canViewThreadBot` so private subtasks, `kind='thread'` links, unmet dependencies, and `progress.subtree.blockedReasons` are completely omitted

#### Scenario: Active tasks prompt truncation footer and tooling conventions align on scope="mine"

- **WHEN** `formatActiveBotTasksPromptBlock` truncates tasks (either normally or under a narrow `maxBytes` cap) and `[Bot Tooling Conventions]` or `bot_task_list` description is rendered
- **THEN** every truncation footer instructs `call bot_task_list(scope="mine") for full list`, `bot_task_list` description documents `"thread"` default alongside `"mine"` / `"related"` / `threadId`, and `[Bot Tooling Conventions]` documents `scope="thread"` default with `scope="mine"` and `scope="related"`
