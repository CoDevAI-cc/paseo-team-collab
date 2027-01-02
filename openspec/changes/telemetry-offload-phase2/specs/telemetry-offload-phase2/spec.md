## ADDED Requirements

### Requirement: Strict Allowlisted Telemetry Ingest

CoDevAI-Hub SHALL expose `POST /api/agent-hub/env-daemon/team-bots/telemetry/usage-ingest` and `POST /api/agent-hub/env-daemon/team-bots/telemetry/audit-ingest` authenticated via `cdah_env_*` with optional member checks via `resolveTeamBotMemberForEnvAsync`. Both endpoints SHALL enforce Zod `.strict()` allowlists and reject caller-supplied `envId`/`env_id`, free-text fields, and private memory or secret patterns without echoing offending text.

#### Scenario: Free-text or private memory field rejected

- **WHEN** an ingest payload includes `prompt_preview`, `detail`, `result_summary`, `envId`, or an identifier containing `MEMORY.md` / `/Users/` / `sk-...`
- **THEN** Hub MUST reject the request or item without persisting the value and MUST NOT echo raw offending text in error responses or logs

### Requirement: Bounded Idempotent Ingest and Rate Limiting

Both telemetry ingest endpoints SHALL enforce batch limits (`<= 100` items, `<= 262144` bytes) and per-env rate limits (`60 RPM`, `1000 items/min`) returning `429` with `Retry-After` on breach, and SHALL deduplicate retries idempotently.

#### Scenario: Idempotent replay does not double-count rollups

- **WHEN** a node retries a previously ingested `usage-ingest` batch containing identical `(env_id, turn_key)` rows
- **THEN** Hub MUST return `status: "duplicate"` for already-persisted rows and MUST NOT increment `agent_usage_daily_rollups` again

### Requirement: Hard Storage Isolation and Cross-Dialect Parity

Hub SHALL store team-collab telemetry exclusively in `agent_usage_events`, `agent_usage_daily_rollups`, and `agent_audit_events` registered in `src/storage/schema/config-schema.ts` with 1:1 SQLite/PostgreSQL parity, zero DB foreign keys, and zero partial indexes. These endpoints SHALL NOT read or write `api_logs` or `control_plane_audit_logs`.

#### Scenario: Separate audit domain isolation

- **WHEN** `usage-ingest` or `audit-ingest` succeeds with `inserted` rows
- **THEN** row counts in `api_logs` and `control_plane_audit_logs` remain unchanged

### Requirement: Per-Stream Hub ACK Pruning Gate

`paseo-team-collab` SHALL support per-stream ACK pruning gates (`turnEvents`, `auditEvents`) while remaining backward compatible with legacy `requireHubAckBeforePrune`. The 4 non-uploaded auxiliary tables (`budget_alert_events`, `cross_host_transfers`, `handoff_annotations`, `handoff_events`) MUST be exempt from Hub ACK gating so enabling ACK gating on `turn_events` and `audit_events` never stalls auxiliary table pruning.

#### Scenario: Auxiliary tables prune normally when ACK gate is enabled

- **WHEN** `hubBindingState === "attached"` and `requireHubAckStreams` enables `turnEvents` and `auditEvents`
- **THEN** expired un-acked `turn_events` and `audit_events` are retained, while expired terminal `budget_alert_events`, `cross_host_transfers`, resolved `handoff_annotations`, and non-latest terminal `handoff_events` are pruned normally

### Requirement: Canonical Mixed-Precision Sync Cursor Ordering

Sync cursors across `compareSyncCursors`, `hub_sync_state.watermark_cursor`, and SQLite keyset scans SHALL order mixed-precision ISO-8601 timestamps chronologically (`Z`, `.000Z`, `.500Z`, `.500123Z`, timezone offsets) without stalling on ASCII `'Z' > '.'`.

#### Scenario: Mixed fractional precision within the same second advances cleanly

- **WHEN** records share the same second with `2027-01-01T00:00:00Z` and `2027-01-01T00:00:00.500Z`
- **THEN** canonical UTC comparison and pagination process every record exactly once and advance the watermark to `2027-01-01T00:00:00.500Z`

### Requirement: Unbounded Scoped Efficiency Dashboard and Keyset Audit View

Hub telemetry views SHALL isolate data across `host`, `team`, `member`, `bot`, and `shared_group_id`, render charts using lazy-loaded `G2Chart` (no `echarts`/`zrender`/`BaseChart`), compute usage KPIs and trends from SQL aggregates / `agent_usage_daily_rollups` without a `MAX_SUMMARY_SCAN_ROWS` truncation cap, and paginate audit events using keyset cursors.

#### Scenario: High-volume usage range avoids truncation

- **WHEN** an authorized admin queries a 90-day efficiency overview exceeding 5,000 raw `agent_usage_events` rows
- **THEN** KPI totals and daily trend points reflect the complete dataset without `truncated: true`
