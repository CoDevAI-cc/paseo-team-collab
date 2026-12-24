# Spec Delta: evolution-review-productization

## Purpose

Productize Bot Evolution Proposal review with baseline conflict detection, CAS write and rollback guards, cross-bot batch decisions, history queries, SQLite snapshot rollback, and a calling-bot-only read-only MCP tool across PR-3a to PR-3c.

## ADDED Requirements

### Requirement: SQLite v15 Evolution Baseline and Snapshot Schema

`BotMemoryStore` SHALL upgrade `BOT_MEMORY_SCHEMA_VERSION` to `15`, create `idx_bot_evolution_status_decided`, and idempotently add baseline, source-chain, snapshot, and rollback columns to `bot_evolution_proposals`. Legacy rows missing baseline columns SHALL map to `conflictState: "unverified"` without blocking migration.

#### Scenario: Legacy v14 database migrates idempotently and marks legacy proposals unverified

- **WHEN** an existing v14 `bots.sqlite` containing a legacy `bot_evolution_proposals` row without baseline columns is opened by `BotMemoryStore`
- **THEN** `PRAGMA user_version` becomes `15`, all new columns (`base_content_sha256`, `base_existed`, `source_thread_id`, `source_task_id`, `source_agent_id`, `pre_apply_markdown`, `pre_apply_existed`, `applied_content_sha256`, `rolled_back_at`, `rolled_back_by_member_id`) and `idx_bot_evolution_status_decided` exist, reopening is idempotent, and the legacy row maps to `conflictState: "unverified"`

### Requirement: Baseline Recording and CAS Conflict Guard on Apply

`bot_propose_evolution` SHALL record disk existence, UTF-8 SHA-256 baseline, and source context (`sourceThreadId`, `sourceTaskId`, `sourceAgentId`). Pending items and writes SHALL detect `clean`, `conflicted`, or `unverified` states and block silent overwrites on conflict unless explicitly merged and verified.

#### Scenario: Conflicted target blocks silent overwrite and allows manual merge or supersede

- **WHEN** a proposal's target file changes on disk after `bot_propose_evolution` created the proposal
- **THEN** listing reports `conflictState: "conflicted"`, plain `accept` returns `{ ok: false, conflict }` without modifying disk or status, supplying `editedMarkdown` with matching `expectedCurrentSha256` writes the merged content, and `decision: "supersede"` closes the proposal without touching disk

### Requirement: Cross-Bot Batch Decision RPC and Authorization Guardrails

`team_collab.bots.evolution_batch_decide.request` SHALL support atomic cross-bot batch `accept`, `reject`, and `supersede`. Batch `accept` SHALL require `confirmHighRisk: true` for non-`knowledge` targets, batch `reject` SHALL idempotently update each bot's `memory/anti-preferences.md`, and `member`-scoped `knowledge` actions SHALL allow only the personal bot owner.

#### Scenario: High-risk batch requires confirmHighRisk and member knowledge enforces owner-only approval

- **WHEN** an editor runs batch `accept` containing a `soul` or `private_skill` proposal without `confirmHighRisk: true`, or a non-owner attempts to decide a `member`-scoped knowledge proposal
- **THEN** the server rejects the entire request before mutating any proposal or file, while `confirmHighRisk: true` permits authorized high-risk batch acceptance and batch `reject` updates each bot's `memory/anti-preferences.md`

### Requirement: Decision History Query and SQLite Snapshot CAS Rollback

`team_collab.bots.evolution_list_history.request` SHALL query decided proposals across or within bots with status, target, risk, and time filters. Accepted proposals SHALL persist pre-apply SQLite snapshots, and `team_collab.bots.evolution_rollback.request` SHALL restore or delete the target after CAS verification against `applied_content_sha256`.

#### Scenario: Rollback restores snapshot cleanly or blocks when target changed after apply

- **WHEN** an accepted proposal is rolled back before subsequent edits versus after an external edit or deletion on disk
- **THEN** an unmodified target is restored to `pre_apply_markdown` (or removed when `pre_apply_existed` was `0`), marked `rolled_back`, and audited as `bot.evolution.rollback`, whereas a modified or deleted target returns `{ ok: false, conflict }` containing `currentMarkdown`, `currentSha256`, and `currentExisted` without overwriting disk

### Requirement: Calling-Bot-Only Read-Only Evolution MCP Tool

`server/bot-tools.ts` SHALL add only `bot_evolution_list` scoped strictly to the calling bot's own proposals with optional `status` and `target` filters, and SHALL NOT expose cross-bot queries or any approval, edit, supersede, or rollback write tools.

#### Scenario: Bot inspects own proposal status without cross-bot access or write tools

- **WHEN** a bot lists its tools and invokes `bot_evolution_list`
- **THEN** `bot_evolution_list` returns only proposals belonging to the calling bot, no approval/edit/supersede/rollback MCP tools are registered, and no cross-bot parameters are accepted

### Requirement: PR-3b UI and PR-3c Documentation and Archive

PR-3b SHALL surface batch review, conflict merge UI, and history rollback controls across Workbench and Learning Tab with localization and `preview:verify`; PR-3c SHALL update user guides and archive `evolution-review-productization`.

#### Scenario: Subsequent PRs complete UI integration and OpenSpec archival

- **WHEN** PR-3b and PR-3c ship on top of PR-3a
- **THEN** the UI consumes the new RPCs cleanly, `preview:verify` passes, user guides document the workflow, and `openspec archive evolution-review-productization` completes
