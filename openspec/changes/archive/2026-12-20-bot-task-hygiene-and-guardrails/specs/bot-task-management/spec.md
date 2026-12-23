## MODIFIED Requirements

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

### Requirement: Bounded Active Task Context Injection into Bot Sessions

During `agent.open.before` for managed bot sessions, `BotRuntime` SHALL inject an `[Active Bot Tasks]` prompt section ordered deterministically (current thread first, `needs_review`, `pending_confirm`, other `in_progress`, `blocked`/`waiting`, `pending`) bounded to at most `12` tasks and `2048` UTF-8 bytes, tagging `[NEEDS_REVIEW]` vs `[PENDING_CONFIRM]`, and omit it when zero active tasks exist. Manual `pending` UI creation MUST NOT force-`reload()` open idle sessions.

#### Scenario: Large backlog truncates deterministically within 2048 bytes

- **WHEN** a bot owns 30 active tasks when a session opens including both `needs_review` and `pending_confirm` entries
- **THEN** `[Active Bot Tasks]` orders `needs_review` ahead of `pending_confirm`, tags them `[NEEDS_REVIEW]` and `[PENDING_CONFIRM]` respectively within `12` items and `2048` UTF-8 bytes, and appends a `+N more` hint directing the bot to `bot_task_list`

## ADDED Requirements

### Requirement: Idle Auto-Reconciliation Nudge With Restart-Safe Deduplication

When an `in_progress` task remains `pending_confirm` past `taskReconcileGraceMinutes` (default `10`, `0` disables) within a `24h` lookback window using only trusted terminal timestamps (never `link.createdAt`), and the owner bot is idle, outside quiet hours, unpaused, and not awaiting user reply, `BotScheduler` SHALL send one batched reminder per `(botId, targetThreadId)` using atomic SQLite fingerprint claiming (`bots.sqlite` `v7`).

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
