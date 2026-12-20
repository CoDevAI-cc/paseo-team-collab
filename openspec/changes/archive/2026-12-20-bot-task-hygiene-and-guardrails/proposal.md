# Change: Bot Task Hygiene and Guardrails

## Why

Production use of Team Collab Bots revealed four operational friction points and one contract-testing gap in the task lifecycle:

1. **Alert fatigue**: Normal completions awaiting bot confirmation (`execution_finished_unconfirmed`) share `driftState = "needs_review"` with real failures (`execution_failed_or_closed`), turning `BotDock`, Workbench tabs, topology cards, task flow nodes, and `InboxSheet` red even on clean runs, while blocking `waiting_permission` links are not surfaced on `BotTasksPanel`.
2. **Stale `in_progress` tasks**: When linked executions finish cleanly and the owner bot sits idle, tasks stay `in_progress` indefinitely until a human notices.
3. **Interactive child agent stalls**: Managed bots spawning unattended child agents via native `create_agent` (often inheriting `background: true`) or `bot_dispatch_agent(action="create")` can pass `plan`/`default` or omit `modeId` on interactive-default providers (e.g. `glm-acp-agent`), stalling silently on permission prompts.
4. **Lingering child agents on terminal tasks**: Closing a task as `done` or `cancelled` does not detect or warn about linked sub-agents that are still running or blocked on permissions.
5. **Test payload drift**: `agent.create.after` and `agent.turn.after` receive `PluginHookAgent` without `labels`, yet existing tests did not strictly lock the `before -> after` metadata bridge against real `@getpaseo/plugin` types.

## What Changes

- **Mechanism 1 — Tiered drift alerts (with CTO refinement #1)**: Add `driftState: "pending_confirm"` for `execution_finished_unconfirmed` (neutral UI styling), reserve `driftState: "needs_review"` and red badges strictly for `execution_failed_or_closed`, add `pendingConfirm` and `waitingPermission` counts/fields across task/bot/graph contracts, add `driftStates` + `includeWaitingPermission` filter options on `team_collab.bots.tasks_list.request` so the second `BotTasksPanel` chip surfaces `needs_review`, `pending_confirm`, and `waiting_permission` tasks, and keep `BotInboxSheet` on `onlyDriftAlert: true` (`needs_review` only).
- **Mechanism 2 — 10m idle auto-reconciliation nudge (with CTO refinement #2)**: Extend `BotGuardrailsSchema` with `taskReconcileGraceMinutes` (default `10`, `0` disables) and optional bot-level `quietHours*` fields, bump `bots.sqlite` schema `v6 -> v7` adding `bot_tasks.last_reconcile_fingerprint`, `bot_tasks.last_reconcile_nudged_at`, and `bot_task_links.last_terminal_at`. When an owner bot is fully idle, outside quiet hours, not paused by guardrails, and not awaiting user reply, send one restart-safe deduplicated reconciliation reminder per terminal batch within a 24h lookback window using **only trusted terminal timestamps** (never `link.createdAt`). Silently skip archived/closed `sourceThreadId` without falling back to Primary.
- **Mechanism 3 — Unattended child `modeId` guardrail (with CTO refinement #3)**: Move guardrail evaluation ahead of the `background === true` early return in `agent.create.before`, identify managed-bot children strictly via causal lineage signals (zero false positives on human foreground creation), honor `providers.snapshot()` native `modes[].isUnattended === true` before falling back to `getBotModePermissivenessRank`, never inject `modeId` when `modes: []` (e.g. `pi`), default `unattendedChildModeGuard` to `"coerce"` (`confirm` bots warn only), support `team-collab.allow-interactive-mode` escape hatch, and fix `bot_dispatch_agent(action="create")` to tag source metadata and resolve safe `modeId`.
- **Mechanism 4 — Terminal lingering sub-agent detection**: Inspect linked active/permission-waiting sub-agents when a task enters `done`/`cancelled`. Return structured `lingeringAgents` warnings non-destructively by default; support opt-in `archiveLingeringAgents: true` guarded by four hard protections (`managed_bot_thread`, `shared_with_active_task`, `self_agent`, `policy_denied`).
- **Mechanism 5 — Host real-payload contract tests**: Add `tests/host-payload-contracts.test.ts` validating strict `@getpaseo/plugin` `PluginHookAgent` (no `labels`) and `PluginHookPayload` flows across `agent.create.before -> agent.create.after -> agent.turn.after`, `modeId` guardrails, and terminal lingering detection.

## Impact

- Affected specs: `bot-task-management`, `bot-collaboration-graph`.
- Backward compatibility: All new Zod fields use `.catch(<default>).default(<default>)` or `.optional()`, settings stay at `version: 1`, `bots.sqlite` migrates idempotently `v6 -> v7` via `PRAGMA table_info`, and `package.json` stays at `0.7.0`.
- Non-goals: No automatic mutation of business `status` (`pending | in_progress | waiting | blocked | done | cancelled`); no auto-archiving without explicit `archiveLingeringAgents: true`; no `openspec archive` until independent Tier 2 review approves.
