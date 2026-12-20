# Design: Bot Task Hygiene and Guardrails

## 1. Tiered Drift Alerting (`pending_confirm` vs `needs_review` + `waitingPermission`)

- Extend `BotTaskDriftStateSchema` to `["none", "settling", "pending_confirm", "needs_review"]` and harden `BotTaskSiblingSummarySchema.driftState` with `.catch("none").optional()`.
- `hydrateTaskRecords` emits:
  - `needs_review` + `execution_failed_or_closed` when `failedCount > 0` (immediate when owner bot thread is idle, after 60s when running).
  - `pending_confirm` + `execution_finished_unconfirmed` when `failedCount === 0` past grace (15s idle / 60s running).
- Counts & summaries remain backward compatible:
  - `driftAlert` / `driftAlertTaskCount` / `driftAlertTasks` count **only** `needs_review`.
  - Add `pendingConfirm` / `pendingConfirmTaskCount` / `pendingConfirmTasks` and `waitingPermission` / `waitingPermissionTaskCount` (optional `.catch(0)` where appropriate).
  - `BotRuntimeSummary` and `computeBotDockAlertSummary` exclude `pendingConfirmTaskCount` from `totalAttentionCount` and `botUrgencyRank`.
- Filtering parity (CTO refinement #1):
  - `teamCollabBotsTasksListRpc.input` keeps `onlyDriftAlert?: boolean` strictly for `needs_review` (`BotInboxSheet` keeps this to avoid duplicating its Permissions section).
  - Add `driftStates?: ("pending_confirm" | "needs_review")[]` and `includeWaitingPermission?: boolean`.
  - `BotTasksPanel` chip 2 queries `{ driftStates: ["needs_review", "pending_confirm"], includeWaitingPermission: true, includeClosed: false }`. Red border/text applies only when `counts.driftAlert + counts.waitingPermission > 0`. Cards render red permission-blocking alerts (`hasPendingPermission`), red failure drift alerts (`needs_review`), and neutral clock hints (`pending_confirm`).
  - Workbench Inspector button and desktop/mobile Tasks Tab red dots trigger on `driftAlertTaskCount + waitingPermissionTaskCount > 0`.
- Prompt & tool output:
  - `resolvePromptSortBucket` orders `needs_review` before `pending_confirm` before other `in_progress`.
  - `[Active Bot Tasks]` and `bot_task_list` tag `[NEEDS_REVIEW]` vs `[PENDING_CONFIRM]`, plus `pending_permissions=N` when blocking permissions exist.

## 2. 10m Idle Auto-Reconciliation Nudge

- `BotGuardrailsSchema` (settings `version: 1`):
  - `taskReconcileGraceMinutes: int 0..1440` (`.catch(10).default(10)`; `0` disables).
  - `quietHoursStart?`, `quietHoursEnd?`, `quietHoursTimezone?` (optional bot-level override; falls back to enabled schedules' quiet hours via `isBotWithinQuietHours`).
- `bots.sqlite` migration `v6 -> v7` via `PRAGMA table_info`:
  - `bot_tasks.last_reconcile_fingerprint TEXT`
  - `bot_tasks.last_reconcile_nudged_at TEXT`
  - `bot_task_links.last_terminal_at TEXT`
- Lifecycle hooks (`notifyDelegationUpdated`, `handleLinkedAgentTurnAfter`, `handleLinkedAgentClosedOrArchived`) persist `last_terminal_at` onto `bot_task_links`.
- Trusted timestamp rule (CTO refinement #2):
  - Auto-reconciliation resolves each terminal execution link's timestamp strictly from `terminalAtByTargetId`, `bot_task_links.last_terminal_at`, `dispatch.completedAt`/`updatedAt` (non-running), `delegation.completedAt`/`updatedAt` (terminal), or `live.lastActivityAt` (terminal).
  - Tasks with any terminal execution link lacking a trusted timestamp are skipped — **never** falling back to `link.createdAt` or `task.updatedAt`.
  - Require `graceMinutes * 60_000 <= nowMs - maxTrustedTerminalMs <= 24h` (`BOT_TASK_RECONCILE_MAX_LOOKBACK_MS`) to prevent first-boot backlog storms.
- Eligibility & routing:
  - Skip silently (no `bot_trigger_runs` spam) when `liveMap === null`, `taskReconcileGraceMinutes === 0`, `pausedByGuardrail`, within quiet hours, any unarchived bot thread is running/initializing/waiting/permission-blocked/has `backgroundWorkCount > 0`, or target thread is awaiting human input (`lastTurnAsksUser` / `asks_user` / `question` / `input`).
  - If `task.sourceThreadId` is set and archived/closed/missing, silently skip without falling back to Primary.
  - If `task.sourceThreadId` is null, require an existing unarchived idle Primary thread (never cold-spawn).
- Restart-safe dedup & batching:
  - `terminalFingerprint = sha256(sorted "${kind}:${targetId}:${runtimeStatus}:${trustedTermIso}" joined by "|").slice(0, 16)`.
  - Atomic `claimTaskReconcileNudge(taskId, fingerprint, nowIso)` updates SQLite where `status = 'in_progress'` and fingerprint differs (`changes === 1`) **before** sending.
  - Group eligible tasks by `(botId, targetThreadId)`, max 5 tasks per message, max 1 batch per bot per tick, guarded by `BotScheduler.inFlightTriggerKeys` and `checkAutoRunGuardrails` right before delivery.
  - Send via `botRuntime.sendAutomatedMessage(..., { threadId, strictThreadId: true })`. Delivery failures stay fail-closed (fingerprint remains claimed) with 1 `failed` trigger run and warning log.

## 3. Unattended Child `modeId` Guardrail

- Shared provider mode extraction (`shared/bot-model-picker.ts`):
  - Add `ProviderModeCapability { id, isUnattended? }`, `ProviderModeCapabilities { modes, defaultModeId }`, and `extractProviderModeCapabilities(entry)` reading `modes` / `availableModes` and `defaultModeId` (preserving `null` for unknown vs `[]` for providers with no dynamic modes such as `pi`).
- Mode ranking & native `isUnattended` priority (CTO refinement #3):
  - Extend `getBotModePermissivenessRank` with `auto-review` / `auto_review` (rank 3) and `full` (rank 4).
  - `resolveUnattendedChildModeCandidates(writePolicy, capabilities)`:
    1. If `modes` is `[]`, return `[]` (never inject `modeId`).
    2. If any mode exposes boolean `isUnattended`, prefer modes with `isUnattended === true` (ordered by `getBotWritePolicyModeCandidates(writePolicy)` first, then snapshot order). If metadata exists and zero modes are `isUnattended === true`, return `[]`.
    3. Otherwise fall back to `getBotWritePolicyModeCandidates(writePolicy)` plus `auto-review`/`full` restricted to rank `>= 2` and intersected with `modes` (excluding `isUnattended === false`).
    4. If `modes == null`, return `[]` (never guess unknown provider mode IDs).
- Causal managed-bot child detection in `agent.create.before` (executed **before** `if (reqRec.background === true) return`):
  - Skip `internal === true`, optimizer, naming-internal, and `isManagedBotMetadata(request.metadata)`.
  - Match strictly via (A) `parentAgentId` / `callerAgentId` / `labels["paseo.parent-agent-id"]` in `bot_threads` or `bot.primaryAgentId`, (B) up to 4 hops via `bot_dispatches`, bounded `managedBotChildAgentToBotId`, or `agents.ref(id).current()?.parentAgentId`, or (C) `metadata["team-collab.dispatched-by-bot"]`. Never inspect workspace ownership/history metadata.
- Strategy:
  - `BotGuardrailsSchema.unattendedChildModeGuard: "coerce" | "block" | "warn" | "off"` (`.catch("coerce").default("coerce")`).
  - Escape hatch: `labels["team-collab.allow-interactive-mode"] === "true"` or `metadata["team-collab.allow-interactive-mode"] === true`.
  - `writePolicy === "confirm"` warns only and never elevates.
  - `safe-auto` / `auto` under `"coerce"` rewrites `config.modeId` to the best supported unattended candidate, stamps `metadata["team-collab.mode-guard"]`, and records a `policy_guard` audit event; under `"block"` throws an error listing supported candidates and escape hatch; under `"warn"` logs and emits an audit event.
  - Fix `bot_dispatch_agent(action="create")` at source to tag `metadata["team-collab.dispatched-by-bot"]`, evaluate the guardrail, and pass resolved `modeId` with unsupported-mode retry.
  - Fallback in `agent.create.after` logs a warning if an older host omitted `parentAgentId` in `agent.create.before` and created an interactive child under an autonomous bot.
  - Cache provider mode capabilities for 30s with a 2000ms bounded timeout on `providers.snapshot()`.

## 4. Terminal Lingering Sub-Agent Detection

- Add `BotTaskLingeringAgentSchema` and optional `archiveLingeringAgents?: boolean` (default `false`) on `teamCollabBotsTaskUpdateRpc.input` and `bot_task_update`, plus optional `lingeringAgents` on output.
- In both `updateTaskForMember` and `updateTaskForBotTool`, when a task becomes `done`/`cancelled` (or is already terminal with explicit `archiveLingeringAgents: true`), inspect deduplicated `executes`/`delegates` linked agents (plus cascaded auto-created subtasks, excluding `thread`/`origin` links) that are active (`initializing | running | waiting_permission | needs_input`) in `liveMap`.
- Default behavior is non-destructive warning only (`console.warn` + `lingeringAgents` returned).
- When `archiveLingeringAgents: true`, enforce four hard protection boundaries before calling `paseo.agents.ref(agentId).archive()`:
  1. `managed_bot_thread` (`memoryStore.getThreadByAgentId(agentId)`),
  2. `shared_with_active_task` (linked to another non-terminal non-cascaded task),
  3. `self_agent` (equals caller agent ID),
  4. `policy_denied` (Bot tool with `writePolicy === "confirm"` or outside `allowedProjectKeys`) / `live_unavailable` (`liveMap === null`).
- `BotTasksPanel` displays a dismissible banner above the task list (so it persists after the terminal task leaves the `active` filter) with red styling for `waiting_permission`, warning toast, and an optional one-click archive button for eligible agents.

## 5. Host Real-Payload Contract Tests

- Create `tests/host-payload-contracts.test.ts` typing payloads with `PluginHookAgent` and `PluginHookPayload` from `@getpaseo/plugin/server` and asserting `"labels" in payload.agent === false`.
- Cover background and foreground `before -> after` task-id bridging, quoted label keys, negative proof without `before` bridge, cross-bot forged label ACL rejection + metadata cleanup, `modeId` guardrail matrix (`antigravity`, `glm-acp-agent`, `pi`, human foreground), and `turn.after` tiering + terminal lingering detection.
