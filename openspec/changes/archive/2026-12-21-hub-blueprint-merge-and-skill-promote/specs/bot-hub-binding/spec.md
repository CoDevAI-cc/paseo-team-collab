# Spec Delta: bot-hub-binding

## Purpose

Extend Bot Hub bindings with H3a-detail blueprint fetching, local non-secret baseline snapshots, pure Markdown three-way merging, guarded preview/apply orchestration, RPCs, and Bot tools.

## ADDED Requirements

### Requirement: Blueprint Detail Digest Fields and Local Snapshot

`BotHubBindingSchema` SHALL add nullable `lastSyncedDetailDigest` and `lastSyncedAt` fields with `.catch(null).default(null)` while keeping `lastSyncedDigest` aligned to `blueprint_content_sha256`. `BotStore` SHALL persist non-secret snapshots in `<botDir>/hub-baseline-snapshot.json` with atomic `0o600` writes and reject symlinks or invalid JSON on read.

#### Scenario: Legacy binding parses with null detail digest fields

- **WHEN** a persisted `bots-registry.json` entry has `hubBinding` without `lastSyncedDetailDigest` or `lastSyncedAt`
- **THEN** `BotHubBindingSchema.parse` succeeds with both fields set to `null`

#### Scenario: Symlinked or corrupted snapshot returns null

- **WHEN** `<botDir>/hub-baseline-snapshot.json` is missing, malformed, or a symlink
- **THEN** `BotStore.readHubBaselineSnapshot` returns `null` without throwing

### Requirement: Pure Markdown Three-Way Merge

`shared/hub-three-way-merge.ts` SHALL expose pure, Node-free, Hermes-safe `threeWayMergeMarkdown` and `hasUnresolvedConflictMarkers`. It SHALL normalize CRLF, fast-forward empty local files when `base` is `null`, refuse silent overwrite of non-empty local files without a base snapshot, merge non-overlapping edits via LCS diff3, and fall back to a whole-file conflict block when exceeding the LCS pair budget.

#### Scenario: First sync with non-empty local content produces explicit conflict

- **WHEN** `base` is `null`, `local` is non-empty, and `local !== remote`
- **THEN** `threeWayMergeMarkdown` returns `status: "conflict"` with conflict markers instead of overwriting `local`

#### Scenario: Unresolved marker guard ignores Markdown Setext headings

- **WHEN** `hasUnresolvedConflictMarkers` receives text with `=======` alone vs `<<<<<<< LOCAL` or `>>>>>>> HUB`
- **THEN** Setext headings return `false` and conflict marker lines return `true`

### Requirement: H3a-detail Blueprint Client

`fetchTeamBotBlueprintDetail` SHALL fetch `GET {hubUrl}/api/agent-hub/env-daemon/team-bots/blueprints/:blueprintId?memberId=...` with `Authorization: Bearer <envCredential>`, `redirect: "error"`, and optional `If-None-Match`. It SHALL reject empty, `/`, `\`, or `..` IDs before network access, handle `304 Not Modified` before checking `response.ok`, and omit credential-bearing error codes.

#### Scenario: Invalid blueprintId is rejected before fetch

- **WHEN** `blueprintId` is empty or contains `/` or `..`
- **THEN** `fetchTeamBotBlueprintDetail` returns `{ kind: "invalid_blueprint_id" }` without issuing an HTTP request

#### Scenario: HTTP 304 returns not_modified

- **WHEN** the Hub responds with status `304` and an `ETag`
- **THEN** `fetchTeamBotBlueprintDetail` returns `{ kind: "not_modified", status: 304, etag }`

### Requirement: Guarded Blueprint Preview and Apply

`previewBlueprintForBot` SHALL stay strictly read-only and send `If-None-Match` only when `!forceRefresh` and a matching local snapshot exists. `applyBlueprintForBot` SHALL require `expectedDetailDigest`, abort on stale digests or unresolved conflicts without writing, re-verify `hubBinding` before writing changed `SOUL.md`/`AGENTS.md`, record `bot.hub.blueprint_apply` audit, and leave `USER.md`, `MEMORY.md`, `memory/`, `profiles/`, and `guardrails` untouched.

#### Scenario: Missing local snapshot omits If-None-Match

- **WHEN** `lastSyncedDetailDigest` is set but `hub-baseline-snapshot.json` is missing
- **THEN** `previewBlueprintForBot` omits `If-None-Match` so it receives full `200` content

#### Scenario: Stale digest or concurrent detach prevents writes

- **WHEN** the remote `content_sha256` differs from `expectedDetailDigest` or the binding is detached while fetching
- **THEN** `applyBlueprintForBot` performs zero writes to `SOUL.md`, `AGENTS.md`, or snapshot

### Requirement: Hub Blueprint RPCs and Bot Tools

The plugin SHALL register `hub_blueprint_preview` (`assertCanView`) and `hub_blueprint_apply` (`assertCanEdit` before any network or disk call) RPCs, and expose `bot_hub_diff_blueprint` and `bot_hub_apply_blueprint` tools. `bot_hub_apply_blueprint` SHALL unconditionally require `confirmed: true` and `expectedDetailDigest` regardless of `writePolicy`.

#### Scenario: Apply tool requires confirmation even under auto writePolicy

- **WHEN** a bot has `writePolicy: "auto"` and calls `bot_hub_apply_blueprint` with `confirmed: false`
- **THEN** the tool returns `{ confirmationRequired: true }` without network requests or disk writes
