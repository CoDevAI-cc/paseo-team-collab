# Spec Delta: bot-hub-skill-promote

## Purpose

Provide a fail-closed local preflight gate and manual, human-confirmed PR-only H3b promotion flow for Team Bot skills and knowledge proposals.

## ADDED Requirements

### Requirement: Pure Local Skill Preflight Gate

`shared/hub-skill-preflight.ts` SHALL expose Node-free `preflightSkillBundle` aligned with Hub `team-bots-skill-gate.ts`: enforcing bundle limits (1–50 files, <=256 KB/file, <=1 MB total, <=1,572,864 JSON bytes, depth <=5), path whitelist and forbidden local assets, binary/UTF-8 checks, secret/PII/path/domain/IP/email scans, and `scripts/` ack plus unsafe pattern blocking with non-leaking messages.

#### Scenario: Secret or local path blocks promotion without echoing raw text

- **WHEN** a skill file or metadata field contains a `cdah_env_*` token, private IP, email, or `/Users/<name>/` path
- **THEN** `preflightSkillBundle` rejects with `SECRET_DETECTED` or `PII_OR_INTERNAL_PATH_DETECTED` and zero raw matched text in diagnostics

#### Scenario: Scripts require acknowledgement and reject unsafe patterns

- **WHEN** a bundle contains `scripts/*.sh` with `confirmScripts` false, or with `curl ... | sh` when `confirmScripts` is true
- **THEN** `preflightSkillBundle` returns `SCRIPTS_ACK_REQUIRED` or `UNSAFE_SCRIPT_PATTERN` respectively

### Requirement: Controlled Source Packaging and Preflight-First Ordering

`promoteSkillForBot` SHALL accept exactly one of `proposalId` or `skillId`. For `proposalId`, it SHALL require ownership by the target bot, `status === "accepted"`, and `target` in `["private_skill", "knowledge"]`, rejecting symlinks and path traversal. It SHALL run `preflightSkillBundle` before calling `loadHubCredentials()` or `fetch`.

#### Scenario: Local preflight failure makes zero credential reads or network calls

- **WHEN** a candidate skill bundle fails `preflightSkillBundle`
- **THEN** `promoteSkillForBot` returns `status: "blocked_local"` without reading credentials or sending HTTP requests

#### Scenario: Non-accepted or disallowed evolution target is rejected

- **WHEN** `proposalId` refers to a `pending`/`rejected` proposal or a `soul`/`agents`/`user_override` target
- **THEN** `promoteSkillForBot` returns `status: "blocked_local"` with `PROPOSAL_NOT_ACCEPTED` or `FORBIDDEN_TARGET`

### Requirement: PR-Only H3b Promotion Client and Metadata Audit

`promoteSkillForBot` SHALL POST to `/api/agent-hub/env-daemon/team-bots/skills/promote` using a strict payload with `memberId` (never `member_id`), optional `Idempotency-Key`, and `publish_mode: "pull_request"` only when `sourceId` is specified (never `"direct_push"`). It SHALL sanitize `422` diagnostics and `200/202` hints against credential leakage, record metadata-only audit `bot.hub.skill_promote`, and never wire into automatic schedules or auto-accept paths.

#### Scenario: Hub 422 response sanitizes echoed credentials

- **WHEN** the Hub responds with `422` containing diagnostics referencing the active credential
- **THEN** `promoteSkillForBot` returns `rejected_hub` with credentials redacted from diagnostics and hints

### Requirement: Skill Promote RPC and Bot Tool Authorization

The plugin SHALL register `hub_promote_skill` RPC (`assertCanEdit` before any disk read, preflight, credential load, or network call) and expose `bot_hub_promote_skill` tool requiring `confirmed: true` unconditionally regardless of `writePolicy`, with no `direct_push` parameter.

#### Scenario: Unauthorized editor is rejected before disk or network access

- **WHEN** a non-editor calls `hub_promote_skill` RPC
- **THEN** `BotRuntime.promoteHubSkill` throws permission denied before reading files, loading credentials, or calling `fetch`

#### Scenario: Promote tool enforces confirmation even under auto writePolicy

- **WHEN** a bot with `writePolicy: "auto"` invokes `bot_hub_promote_skill` with `confirmed: false`
- **THEN** the tool returns `{ confirmationRequired: true }` with zero disk or network operations
