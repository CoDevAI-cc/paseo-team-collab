## ADDED Requirements

### Requirement: Single-field Schedule Toggle with Optimistic Locking

The daemon SHALL expose `team_collab.bots.schedule.toggle` via `definePermittedRpc` requiring `["automation.manage", "daemon.manage"]` permissions. It SHALL toggle only the `enabled` boolean of a single schedule identified by `scheduleId`, SHALL reject full `schedules` array replacement, SHALL require `expectedUpdatedAt`, and SHALL return `CONFLICT_STALE_VERSION` when `expectedUpdatedAt` does not match the current bot version.

#### Scenario: Authorized member toggles a single schedule

- **WHEN** an editable member calls `team_collab.bots.schedule.toggle` with a matching `expectedUpdatedAt`
- **THEN** only the target schedule's `enabled` field is updated, `bot.updatedAt` advances monotonically, an audit event is recorded, and the response includes `note: "in_flight_not_interrupted"`

#### Scenario: Unauthorized member is rejected fail-closed

- **WHEN** a member without `canMemberEditBot` permission calls `team_collab.bots.schedule.toggle`
- **THEN** the RPC throws `PERMISSION_DENIED`, records a `medium` risk audit event, and does not modify bot state

#### Scenario: Stale optimistic lock version is rejected

- **WHEN** a caller supplies an `expectedUpdatedAt` older than the persisted `bot.updatedAt`
- **THEN** the RPC throws `CONFLICT_STALE_VERSION` without modifying bot state

#### Scenario: Concurrent toggles on different schedules do not lose updates

- **WHEN** two toggle requests execute concurrently for different schedules on the same bot (each matching the version at read time inside the serialized store patch)
- **THEN** neither schedule update is lost in persisted `bots-registry.json`

### Requirement: Schedule-Only Failed Run Rerun with Cooldown and Idempotency

The daemon SHALL expose `team_collab.bots.schedule.rerun` via `definePermittedRpc` requiring `["automation.manage", "daemon.manage"]` permissions. It SHALL reuse `BotScheduler.triggerManualRun` and existing `bot_trigger_runs.cooldown_key` (no SQLite schema migration) to enforce a 30-second cooldown and `idempotencyKey` replay safety.

#### Scenario: Failed schedule run is rerun successfully

- **WHEN** an editable member calls `team_collab.bots.schedule.rerun` for a failed trigger run whose source is `"schedule"` and whose `triggerId` belongs to `BotDefinition.schedules`
- **THEN** a new run is queued via `triggerManualRun` with `cooldown_key = "schedule_rerun:<scheduleId>"`, an audit event is recorded, and `cooldownUntil` is returned 30 seconds in the future

#### Scenario: Non-schedule trigger run is rejected

- **WHEN** a caller attempts to rerun a failed event, manual, or deleted-schedule trigger run
- **THEN** the RPC rejects with `NON_SCHEDULE_TRIGGER` and creates no new run

#### Scenario: Repeated rerun within 30s cooldown is blocked

- **WHEN** a caller sends a new rerun with a different `idempotencyKey` within 30 seconds of a prior rerun for the same schedule
- **THEN** the RPC rejects with `SCHEDULE_RERUN_COOLDOWN` and includes the `cooldownUntil` timestamp

#### Scenario: Duplicate click with same idempotencyKey replays safely

- **WHEN** a caller retries `team_collab.bots.schedule.rerun` with the same `actorMemberId`, `idempotencyKey`, and payload within the TTL window
- **THEN** the RPC returns the original result with `replayed: true` without creating a second run

#### Scenario: Guardrail-blocked rerun reports explicit failure feedback

- **WHEN** `team_collab.bots.schedule.rerun` returns `{ ok: false, run }` due to guardrail pause or budget exhaustion
- **THEN** the drawer keeps `cooldownUntil`, refreshes state, renders the blocked reason in the error banner, and emits a warning toast instead of a success toast

### Requirement: Drawer Schedules Tab Controls and Safety Boundaries

The collab graph detail drawer `定时` tab SHALL expose Pause/Enable controls and schedule-only failed rerun controls with clear status feedback, and SHALL NOT expose any schedule delete button.

#### Scenario: Pause semantics are visible and no delete button exists

- **WHEN** a user opens the drawer `定时` tab for a bot with schedules
- **THEN** the drawer displays the non-interruption notice stating that pausing stops future triggers only and does not interrupt running instances, and renders no delete schedule button

#### Scenario: Failed schedule run shows confirmable rerun and 30s countdown

- **WHEN** a failed schedule trigger run is visible and `canEdit` is true
- **THEN** the user can confirm rerun with a generated `idempotencyKey`, and while `cooldownUntil` is in the future the button is disabled showing remaining seconds

#### Scenario: Non-schedule failed triggers and read-only viewers are gated

- **WHEN** a failed trigger is not a schedule trigger OR `canEdit` is false
- **THEN** non-schedule failed triggers render no rerun button, and read-only viewers see disabled controls with an explicit read-only hint
