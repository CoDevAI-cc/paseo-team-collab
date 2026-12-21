# Spec Delta: bot-hub-binding

## Purpose

Enable optional, credential-free Hub blueprint bindings on Team Bots with lazy `cdah_env_*` credential loading and read-only baseline digest checks that degrade cleanly to Standalone mode.

## ADDED Requirements

### Requirement: Lazy Hub Environment Credential Loading

The daemon SHALL load Hub environment credentials lazily on each call from `CDAH_ENV_CREDENTIAL` or `~/.cdah/env-credential.json` with optional `CDAH_HUB_URL` override, without module-level reads, caching, or credential logging. It SHALL validate the `cdah_env_` prefix, positive integer `envId` (accepting pure-digit strings), trimmed 1–64 character `envSlug`, and `http`/`https` `hubUrl` without userinfo, query, or hash.

#### Scenario: Missing default credential file falls back cleanly

- **WHEN** `CDAH_ENV_CREDENTIAL` is unset and `~/.cdah/env-credential.json` does not exist
- **THEN** `loadHubCredentials()` returns `{ ok: false, reason: "file_missing" }` without throwing

#### Scenario: Invalid URL or credential prefix is rejected

- **WHEN** the credential file contains a non-`cdah_env_` token or a `hubUrl` with userinfo, query, hash, or disallowed scheme
- **THEN** `loadHubCredentials()` returns `{ ok: false, reason: "invalid_shape" }` or `{ ok: false, reason: "invalid_hub_url" }` without leaking the raw token

### Requirement: Credential-Free BotHubBinding Schema

`BotDefinitionSchema` SHALL include optional `hubBinding` using `BotHubBindingSchema.optional().catch(undefined)`, storing only non-secret binding metadata (`hubUrl`, `envId`, `envSlug`, `blueprintId`, `state`, `lastSyncedDigest`, `lastSeenDigest`, `lastSeenAt`) and stripping unknown keys by default.

#### Scenario: Legacy bot record parses without hubBinding

- **WHEN** a persisted `bots-registry.json` entry lacks `hubBinding`
- **THEN** `BotDefinitionSchema.parse` succeeds with `"hubBinding" in parsed === false`

#### Scenario: Corrupted hubBinding does not drop the bot

- **WHEN** a persisted `bots-registry.json` entry contains an invalid `hubBinding` (such as non-numeric `envId` or malformed `hubUrl`)
- **THEN** `BotStore.readRegistry()` preserves the bot and its other fields with `hubBinding` cleared to `undefined`, and `bot_hub_status` reports `standalone` with `no_binding`

#### Scenario: Accidental credential spread is stripped on attach

- **WHEN** an object containing `envCredential` is passed to `bot_hub_attach`
- **THEN** the persisted `hubBinding` and `bots-registry.json` contain neither the `envCredential` key nor its value

### Requirement: Read-Only Baseline Summary Client

`fetchTeamBotsBaseline` SHALL send `GET {hubUrl}/api/agent-hub/env-daemon/team-bots/baseline` with `Authorization: Bearer <envCredential>`, `redirect: "error"`, and URL-encoded `memberId` (forwarded for future Hub compatibility; current Hub ignores it and scopes by `env.owner_user_id`), enforce timeout cancellation, and return discriminated results without exposing headers or credentials.

#### Scenario: Credential-bearing error codes are omitted

- **WHEN** the Hub returns a non-2xx JSON response whose `code` contains `cdah_env_` or the active credential
- **THEN** `fetchTeamBotsBaseline` omits `code` and returns only safe status metadata

### Requirement: Digest-Only Baseline Sync

`syncBaselineForBot` SHALL check Standalone conditions before network access, match blueprints by `id` then `slug`, and update only `lastSeenDigest` and `lastSeenAt` without modifying `lastSyncedDigest` or local template files.

#### Scenario: Mismatched credential or detached binding stays Standalone

- **WHEN** `hubBinding.state === "detached"` or the current credential `(hubUrl, envId, envSlug)` differs from `hubBinding`
- **THEN** `syncBaselineForBot` returns `standalone` (`detached` or `binding_mismatch`) without calling `fetch` or auto-rebinding

#### Scenario: Matching remote digest updates seen metadata only

- **WHEN** the baseline response contains the bound blueprint with a new `content_sha256`
- **THEN** `syncBaselineForBot` returns `update_available` (or `never_synced` when `lastSyncedDigest` is null), updates `lastSeenDigest` and `lastSeenAt` via `patchBot`, preserves concurrent bot edits and `lastSyncedDigest`, and leaves `SOUL.md`, `AGENTS.md`, skills, knowledge, and memory untouched

#### Scenario: Concurrent detach during fetch is preserved

- **WHEN** the bot is detached while the baseline HTTP request is in flight
- **THEN** `syncBaselineForBot` does not overwrite the detached state upon completion

### Requirement: Bot Hub Binding Tools

`createBotBuiltinTools` SHALL expose `bot_hub_status`, `bot_hub_attach`, `bot_hub_detach`, and `bot_sync_baseline` closure-bound to the current bot (no `botId` parameter), with `writePolicy: "confirm"` gating `bot_hub_attach` and `bot_hub_detach`, while `bot_sync_baseline` intentionally omits a `confirmed` gate and falls back to `bot.ownerMemberId` when `memberId` is omitted.

#### Scenario: Confirm policy gates mutations but allows read-only baseline sync

- **WHEN** `writePolicy` is `"confirm"` and `confirmed` is omitted or `false`
- **THEN** `bot_hub_attach` and `bot_hub_detach` return `{ confirmationRequired: true }`, whereas `bot_hub_status` and `bot_sync_baseline` proceed without requiring confirmation
