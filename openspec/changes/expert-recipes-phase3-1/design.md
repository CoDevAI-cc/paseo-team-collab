# Design: Expert Recipes Phase 3-1

## Schema Migrations & Backward Compatibility

- **`bots.sqlite` (`BOT_MEMORY_SCHEMA_VERSION = 18`)**:
  - Dual-path schema definition: all 8 new columns on `bot_dispatches` exist in both `CREATE TABLE IF NOT EXISTS bot_dispatches` and the idempotent `ALTER TABLE bot_dispatches ADD COLUMN` block.
  - All new columns are nullable with no destructive changes so older binaries can still read/write rows.
  - Hot backup: when `0 < PRAGMA user_version < 18` and `bots.sqlite` exists with size `> 0`, `createPreMigrationBackupIfNeeded()` runs `VACUUM INTO '<dbPath>.pre-v18-<stamp>.bak'` and applies `0o600` permissions before executing DDL.
  - `bot_memory_fts` remains `USING fts5(..., tokenize='trigram')`; existing `bot_dispatches` and `bot_memory_docs`/`bot_memory_fts` rows are untouched.
- **`usage.sqlite` `turn_events`**:
  - Adds nullable `dispatch_id TEXT` and partial index `idx_turn_events_dispatch_id ON turn_events(dispatch_id) WHERE dispatch_id IS NOT NULL` in both `CREATE TABLE` and `migrateTurnEventsColumns()`.
  - `recordTurnEnd` accepts optional `dispatchId?: string | null` (defaults to `NULL`), preserving all existing callers.

## Rollback & Recovery

- No `DROP TABLE` or `DROP COLUMN` is performed during upgrade.
- If a release must roll back, old code ignores the nullable columns and sparse indexes; if a corrupted migration ever occurred, restore `bots.sqlite.pre-v18-<stamp>.bak` after stopping the daemon.

## Scoring Protocol & Redaction

- Format: `SCORE: <recipeId@vN | adhoc:<shortName>> | <pass|rework|fail> | <0-100> | miss=<comma-separated phrases or none>`.
- Multi-line input scans a bounded tail (`65,536` chars) with per-line cap (`1,024` chars) and returns the **last valid** `SCORE:` line using linear-time regexes.
- `review_outcome` accepts only `pass`, `rework`, or `fail` (no `pass_first`/`pass_retry`/`unreviewed`).
- `review_score` accepts only integers `0..100` (no 1–5 guessing or floats).
- `miss_tags_json` stores deduplicated, whitespace-collapsed tags capped at 10 items and 64 code points (`NULL` when empty). Any tag triggering `redactSecrets`, extra credential/JWT/Hub-token patterns, sensitive absolute paths (`/Users/`, `/home/`, `/etc/`, `/root/`, `~/.ssh`, `~/.paseo`, `bots.sqlite`, `usage.sqlite`, `secrets.json`), or `MEMORY.md`/`memory/{daily,archive,private,shared}` is dropped before persistence.

## Attribution & Usage Join Rules

- `recordDispatchScore` refuses to overwrite existing non-null `recipe_id` or `recipe_version` when the incoming score conflicts (`errorCode: "recipe_mismatch"`), and never alters `recipe_digest`.
- `joinDispatchesWithTurnUsage` resolves strictly in order:
  1. Exact `turn_events.dispatch_id = bot_dispatches.dispatch_id` (`joinQuality: "exact"`, `joinSource: "dispatch_id"`).
  2. Exact `(turn_events.agent_id = bot_dispatches.target_agent_id AND turn_events.turn_id = bot_dispatches.turn_id)` (`joinQuality: "exact"`, `joinSource: "agent_turn"`).
  3. Otherwise `joinQuality: "unlinked"`, `joinSource: null`, `usage: null`.
- `agent-turn-after.ts` populates `turn_events.dispatch_id` via exact `findDispatchIdForAgentTurn(agent.id, turnId)` when `!ownership.isManagedBotAfter`.
