# Spec Delta: result-settlement

## ADDED Requirements

### Requirement: Trigger Run Retention Guard and Sanitized Fallback Summary Aggregation

`BotMemoryStore` SHALL preserve `bot_trigger_runs.fallback_reason` and expose a guarded pruning helper that never deletes queued runs, unsettled runs (`settlement_status IS NOT NULL AND settled_at IS NULL`), or recent failed/fallback runs inside the extended error retention window. The topology snapshot SHALL expose `triggerRunSummary` containing counts for `total`, `succeeded`, `failed`, `unsettled`, `fallbackCount`, and the top 5 sanitized `topFallbackReasons`.

#### Scenario: Guarded pruning protects unsettled and recent fallback runs

- **WHEN** `pruneExpiredTriggerRuns` runs with expired completed runs alongside queued, unsettled, and recent `fallback_reason` runs
- **THEN** only expired settled normal runs are deleted while queued, unsettled, and recent failed/fallback runs are retained

#### Scenario: Fallback reasons are redacted and capped in snapshot summary

- **WHEN** trigger runs contain `fallback_reason` values including secret-like tokens or long text
- **THEN** `triggerRunSummary.topFallbackReasons` aggregates redacted, truncated strings (`<= 80` chars) capped at the top 5 entries
