# Change: Collab Graph PR-E2 — Schedule Toggle & Schedule-Only Failed Rerun

## Why

The collab graph detail drawer (`定时` tab) currently displays schedules and trigger run history as read-only cards. Operators who spot a noisy or failing schedule have to jump out to Bot Settings to pause it or rerun it, and full-array `updateBot({ schedules })` writes risk clobbering concurrent changes to other schedules.

## What Changes

- Add `team_collab.bots.schedule.toggle` RPC (`definePermittedRpc`, permissions `["automation.manage", "daemon.manage"]`):
  - Enforces server-side `canMemberEditBot` (fail-closed) and records `UsageLedger.recordAuditEvent`.
  - Updates only the target `scheduleId`'s `enabled` field (`.strict()` schema rejects full `schedules` array replacement).
  - Requires `expectedUpdatedAt` optimistic lock; mismatches fail with `CONFLICT_STALE_VERSION`.
  - Performs atomic synchronous read-modify-write via `BotStore.patchBot` so concurrent toggles on different schedules never overwrite each other.
  - Explicitly documents and surfaces that pausing a schedule only stops future triggers and does not interrupt running instances.
- Add `team_collab.bots.schedule.rerun` RPC (`definePermittedRpc`, permissions `["automation.manage", "daemon.manage"]`):
  - Reuses `BotScheduler.triggerManualRun` and allows rerunning only failed trigger runs whose source belongs to `BotDefinition.schedules`.
  - Rejects non-schedule triggers (`NON_SCHEDULE_TRIGGER`) and non-failed runs (`TRIGGER_NOT_FAILED`).
  - Reuses existing `bot_trigger_runs.cooldown_key` (zero SQLite schema migration / no v21) for a 30s per-schedule cooldown (`SCHEDULE_RERUN_COOLDOWN`).
  - Supports `idempotencyKey` via bounded idempotency cache (in-flight dedup and replay flag).
  - Enforces `canMemberEditBot` (fail-closed) and records `UsageLedger.recordAuditEvent`.
- Extend graph topology contracts with minimal optional fields:
  - `BotGraphTopologyBotNode`: `canEdit`, `updatedAt`.
  - `BotGraphTopologyTriggerNode`: `lastRunId`, `lastRunSource`, `isSchedule`, `cooldownUntil`.
- Update the drawer `定时` tab (`client/bot-graph-detail-drawer.tsx`) with Pause/Enable buttons, in-flight non-interruption notice, schedule-only failed rerun button with confirmation and 30s countdown (`重跑 (28s)`), and `!canEdit` read-only disabled state. **No delete schedule button** is rendered in the drawer (deletion stays in Bot Settings only).
- Update `preview/showcase.ts` and `preview/host.tsx` with realistic states covering enabled, paused, failed rerunnable, 30s cooldown, non-schedule failed (non-rerunnable), and `!canEdit` read-only bots.

## Out of Scope

- SQLite schema migration / v21 changes (`bot_trigger_runs.cooldown_key` and `idx_bot_trigger_runs_cooldown` already exist).
- Deleting schedules from the collab graph drawer (kept exclusively in Bot Settings).
- PR-E3 (`agent.cancel`), PR-E4 (generic dispatch retry), and PR-E1 non-blocking P2 follow-ups.
