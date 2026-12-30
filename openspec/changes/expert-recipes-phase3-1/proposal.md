# Change: Expert Recipes Phase 3-1 (`bots.sqlite` v18 + `turn_events.dispatch_id` + `SCORE:` Foundation)

## Why

Phase 2-3 (`ac044ce5`) added Hub expert recipe resolution and `bot_dispatch_agent(recipe=...)`, but dispatch records do not yet persist recipe attribution, model tier, structured review scores, or exact `turn_events` linkage. Phase 3-1 builds the local SQLite schema, pure `SCORE:` parser/redactor, repository helpers, and minimal dispatch wiring required before Hub score ingestion (`P3-2`) and async reporting/dashboards (`P3-3`).

## What Changes

- **`bots.sqlite` v17 → v18**: Add 8 nullable columns to `bot_dispatches` (`recipe_id`, `recipe_version`, `recipe_digest`, `model_tier`, `review_score`, `review_outcome`, `miss_tags_json`, `hub_reported_at`) plus sparse partial indexes (`idx_bot_dispatches_recipe_lookup`, `idx_bot_dispatches_hub_report`). Run a WAL-safe `VACUUM INTO` hot backup (`bots.sqlite.pre-v18-<timestamp>.bak`, `0o600`) before upgrading existing databases with `0 < user_version < 18`. Keep `bot_memory_fts` on `tokenize='trigram'`.
- **`usage.sqlite` `turn_events`**: Add nullable `dispatch_id TEXT` and sparse partial index `idx_turn_events_dispatch_id` in both `CREATE TABLE` and idempotent `migrateTurnEventsColumns()`. Extend `recordTurnEnd` with optional `dispatchId` and add exact-only `lookupTurnEventsForDispatches`.
- **Pure `SCORE:` parser & redactor (`shared/recipe-score.ts`)**: Parse `SCORE: <recipeId@vN | adhoc:<shortName>> | <pass|rework|fail> | <0-100> | miss=<...>`. Support ASCII `,` and fullwidth `，`, `none`/`无`/empty → `[]`, dedupe, cap at `<= 10` tags and `<= 64` chars, reject control chars/out-of-range scores/invalid outcomes, and drop tags containing secrets, sensitive absolute paths, or `MEMORY.md` references.
- **Repository & minimal dispatch wiring**: Persist `recipe_id`/`recipe_version`/`recipe_digest`/`model_tier` from `bot_dispatch_agent` through `DispatchExecutor` into `bot_dispatches`, link `turn_events.dispatch_id` via exact `(target_agent_id, turn_id)` in `agent-turn-after.ts`, and expose `recordDispatchScore`, `applyScoreLineToDispatch`, `listDispatchesByRecipe`, `listPendingHubReportDispatches`, and `joinDispatchesWithTurnUsage`.

## Out of Scope (Non-Goals)

- Hub `agent_recipe_runs` table or `/env-daemon/team-bots/recipe-runs` endpoint (`P3-2`).
- Background retry queue for Hub score uploads, scorecard API, or Web/Mobile UI (`P3-3`).
- Any live database modification, `paseo plugin reload`, or changes to `hub-expert-recipe-client.ts` caching/HTTP logic.
- Heuristic timestamp-window matching between `bot_dispatches` and `turn_events`.
