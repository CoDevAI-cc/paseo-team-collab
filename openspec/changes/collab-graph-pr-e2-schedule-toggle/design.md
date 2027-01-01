# Design: Schedule Toggle & Schedule-Only Failed Rerun

## Architecture & Data Flow

1. **Zero Schema Migration**
   - Reuses `bot_trigger_runs.cooldown_key` and `idx_bot_trigger_runs_cooldown (bot_id, trigger_id, cooldown_key, created_at DESC)` already present in `server/bot-memory.ts`.
   - Adds read helpers `getLatestTriggerRunCreatedAtForCooldown(botId, triggerId, cooldownKey)` (includes `failed`/`queued`/`completed`/`canceled`/blocked statuses so repeated clicks during a 30s window stay blocked) and `getLatestTriggerRunCooldownsForBots` (for topology projection).
   - No `ALTER TABLE`, no new table, no schema version bump.

2. **Single-Field Toggle (`team_collab.bots.schedule.toggle`)**
   - Contract input uses `.strict()` with `{ botId, actorMemberId, scheduleId, enabled, expectedUpdatedAt }` so callers cannot pass a `schedules` array to overwrite sibling schedules.
   - Handler delegates to `BotScheduler.toggleSchedule`:
     1. Look up bot; throw `NOT_FOUND` if missing.
     2. Check `canMemberEditBot(bot, actorMemberId)` before any mutation; throw `PERMISSION_DENIED` on failure.
     3. Call `botStore.patchBot(botId, updater)` synchronously (no `await` between read and write, and `writeRegistry` clears `registryCache` before `writeFileAtomicSecure`). Node.js single-threaded execution serializes concurrent calls on different schedules cleanly without lost updates.
     4. Inside `updater`, verify `current.updatedAt === expectedUpdatedAt`; mismatch throws `CONFLICT_STALE_VERSION`.
     5. Verify `scheduleId` exists in `current.schedules`; missing throws `NOT_FOUND`.
     6. Replace only the target schedule's `enabled` boolean and bump `updatedAt` (strictly monotonic ISO timestamp: `Math.max(nowMs, Date.parse(current.updatedAt) + 1)` so rapid sequential toggles within the same millisecond always advance the version token).
     7. Emit `UsageLedger.recordAuditEvent` (`category: "policy_change"`, `action: "bot.schedule_toggle"`).
     8. Invalidate `botGraphService` topology cache and RPC read caches.
   - Output returns `{ ok: true, botId, scheduleId, enabled, updatedAt, note: "in_flight_not_interrupted" }`.

3. **Schedule-Only Failed Rerun (`team_collab.bots.schedule.rerun`)**
   - Contract input: `{ botId, actorMemberId, triggerRunId, idempotencyKey }`.
   - Handler checks `canMemberEditBot` **before** touching the idempotency cache so unauthorized callers cannot replay or probe another member's cached rerun result.
   - Uses `BoundedIdempotencyCache` keyed by `actorMemberId + "\0" + rpcName + "\0" + idempotencyKey` (5-minute TTL, in-flight deduplication, payload fingerprint check).
   - Inside execution:
     1. Validate `bot` exists (`NOT_FOUND`) and `canMemberEditBot` (`PERMISSION_DENIED`).
     2. Load `triggerRun = memoryStore.getTriggerRunTracking(triggerRunId)`. Reject if missing or `triggerRun.botId !== bot.id` (`NOT_FOUND`).
     3. Reject if `triggerRun.source !== "schedule"` or `triggerRun.triggerId` does not match an entry in `bot.schedules` (`NON_SCHEDULE_TRIGGER`).
     4. Reject if `triggerRun.status` is not a failure status (`TRIGGER_NOT_FAILED`).
     5. Compute `cooldownKey = "schedule_rerun:" + schedule.id`. Query latest `created_at` with that `cooldown_key` (and `trigger_id = schedule.id`) via `idx_bot_trigger_runs_cooldown`. If `nowMs - lastMs < 30_000`, throw `SCHEDULE_RERUN_COOLDOWN` including `cooldownUntil` ISO timestamp.
     6. Call `triggerManualRun` with `{ botId, actorMemberId, scheduleId: schedule.id }` and internal option `{ cooldownKey, source: "schedule", rerunOfRunId: triggerRunId }` so the newly recorded run inherits `source: "schedule"` and persists `cooldown_key` atomically into `bot_trigger_runs`.
     7. Emit `UsageLedger.recordAuditEvent` (`category: "policy_change"`, `action: "bot.schedule_rerun"`).
     8. Return `{ ok, botId, scheduleId, sourceTriggerRunId, run, cooldownUntil, replayed }`.

4. **Drawer `定时` Tab UI & Live Fallback**
   - `BotGraphScreen` passes `fallbackTriggers={triggersTopology?.triggers ?? null}` to `BotGraphDetailDrawer` so `live` mode can render full schedule/trigger state once backfilled.
   - Each schedule card shows:
     - Status dot, name, schedule spec, 30d run count, last run time/status.
     - Explicit pause semantics notice: `暂停仅停止后续触发，不影响运行中的实例` (`Pausing stops future triggers only; running instances continue`).
     - Toggle button (`暂停` / `启用`) carrying `expectedUpdatedAt: b.updatedAt`, disabling all schedule toggles on the same bot while any toggle is in flight. On `CONFLICT_STALE_VERSION`, displays a refresh prompt and triggers `onPermissionCompleted` / refresh callback.
     - On failed schedule runs (`isSchedule === true`, `lastRunSource === "schedule"`, failure status, `lastRunId` present), shows `重跑` button with an inline confirmation step bound to `${itemKey}:${lastRunId}` (preventing accidental click), unique `idempotencyKey` per rerun attempt, and 30s disabled countdown (`重跑 (28s)`) driven by `Math.max(localMs, serverMs)` only while the drawer is open on that bot. When `res.ok === false`, keeps `cooldownUntil`, refreshes state, and shows a warning toast + error banner with `res.run.summary`.
     - Live mode includes paused schedules in `omittedTriggerKeys` so pausing the last schedule keeps it visible via `triggers` backfill, and same-identity refreshes replace `triggersTopology` without clearing it first.
     - Non-schedule failed triggers render **no** rerun button.
     - `!canEdit` bots disable toggle and rerun buttons and display a concise read-only notice.
     - **No delete schedule button** anywhere in the drawer.
