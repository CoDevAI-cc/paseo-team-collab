# Spec Delta: hub-lease-broker

## Purpose

Provide a pure in-memory ephemeral key lease broker aligned with CoDevAI-Hub Task B APIs (`8e5190c7`) and wire it into `agent.open.before` for safe same-origin Hub MCP authentication with non-blocking graceful degradation.

## ADDED Requirements

### Requirement: Pure In-Memory Storage and Zero Secret Leakage

`HubLeaseBroker` SHALL keep all active leases, pending approvals, in-flight promises, polling controllers, and status summaries exclusively in RAM without importing `node:fs` or writing tokens or credentials to disk, SQLite, logs, `appendSystemPrompt`, or `env`. `getStatusSummary()` SHALL omit `token`, `ephemeral_token`, and `envCredential` fields.

#### Scenario: Full lease lifecycle performs zero disk writes

- **WHEN** `HubLeaseBroker` acquires a lease, handles `202 approval_pending` background polling, refreshes near expiry, revokes a lease, and disposes
- **THEN** no files are created or modified in the plugin data directory or `HOME`, and `getStatusSummary()` contains no token or credential values

### Requirement: CoDevAI-Hub Contract, Origin Safety, and Scope Prohibition

`HubLeaseBroker` SHALL call the Task B endpoints (`POST .../ephemeral-keys`, `GET .../ephemeral-keys/:approvalId?wait=0..25`, `DELETE .../ephemeral-keys/:leaseId`) using `Authorization: Bearer <cdah_env_*>` and `redirect: "error"`. It SHALL reject `"hub_control"` with `FORBIDDEN_SCOPE` and reject mismatched `hubBinding.hubUrl` or `hubBinding.envId` with `HUB_URL_MISMATCH` or `HUB_ENV_MISMATCH` before calling `fetch`.

#### Scenario: Mismatched Hub URL blocks credential transmission

- **WHEN** `bot.hubBinding.hubUrl` differs from the host credential `hubUrl`
- **THEN** `resolveLease` returns `{ status: "error", code: "HUB_URL_MISMATCH" }` and performs zero `fetch` calls

#### Scenario: Forbidden hub_control scope is rejected

- **WHEN** `resolveLease` is called with `"hub_control"` in `scopes`
- **THEN** it returns `{ status: "error", code: "FORBIDDEN_SCOPE" }` without loading credentials or calling `fetch`

### Requirement: Isolation, Single-Flight, Proactive Refresh, and Non-Blocking Approval Polling

The broker SHALL isolate cached entries by `${hubUrl}|${envId}|${botId}|${memberId}|${sortedScopes.join(",")}`, deduplicate concurrent identical `POST` requests, proactively re-issue leases when remaining TTL is `<= Math.min(60_000, Math.floor(totalTtlMs * 0.2))` (best-effort revoking the superseded lease), and return immediately on `202 approval_pending` while polling `GET ?wait=...` in the background until terminal settlement, expiration, attempt limit, or disposal.

#### Scenario: Team bot isolates leases per member

- **WHEN** two threads on the same team bot are created by `alice` and `bob`
- **THEN** the broker caches and injects separate tokens for `alice` and `bob`

#### Scenario: Pending approval returns immediately and caches settled token for the next turn

- **WHEN** `POST` returns `202 approval_pending` and a subsequent background `GET ?wait=...` returns `200 issued` with `ephemeral_token`
- **THEN** the first call returns `pending_approval` without blocking and the next `resolveLease` returns the settled `active` token without issuing another `POST`

### Requirement: Hook Integration and Same-Origin Header Injection

`BotRuntime.handleAgentOpenBefore` SHALL skip `HubLeaseBroker` for `purpose === "history"`, `internal === true`, unbound/detached bots, and zero-scope bots. When `active`, it SHALL clone and inject `Authorization: Bearer <token>` only into HTTP/SSE `mcpServers` entries matching the bound Hub origin without mutating inputs or touching third-party or `stdio` servers.

#### Scenario: Token is injected only into same-origin HTTP/SSE MCP headers

- **WHEN** a bot has a Hub HTTP MCP server, a third-party HTTPS MCP server, and a stdio MCP server and holds an active lease
- **THEN** only the cloned Hub HTTP MCP server receives `Authorization: Bearer <token>`, the original config object is unchanged, and neither `appendSystemPrompt` nor `env` contains the token

### Requirement: Non-Blocking Graceful Degradation

Degraded lease results (`standalone`, `cluster_mode_required`, `pending_approval`, `denied`, `expired`, `offline`, `error`) SHALL never throw or block local capabilities in `handleAgentOpenBefore`, and SHALL append one non-secret `[Hub Lease Status]` line when `appendSystemPrompt` is allowed.

#### Scenario: Degraded states keep local tools active

- **WHEN** lease resolution returns `standalone`, `cluster_mode_required`, `pending_approval`, `offline`, or `error`
- **THEN** `handleAgentOpenBefore` succeeds with local tools intact and appends a single non-secret `[Hub Lease Status]` line when prompts are allowed

### Requirement: Explicit Revocation and Shutdown Teardown

`revokeLease`, `revokeBotLeases`, and `dispose` SHALL synchronously clear matching in-memory records, bump revocation guards against stale async completions, abort in-flight/polling controllers, and send best-effort `DELETE` requests while swallowing network errors. `BotRuntime.detachHubBinding` and `BotRuntime.deleteBot` SHALL revoke that bot's leases, and `index.server.ts` cleanup SHALL call `hubLeaseBroker.dispose()`.

#### Scenario: Dispose aborts background polling and sends best-effort revoke

- **WHEN** `dispose()` is called while a background approval poll is running and an active lease is cached
- **THEN** the poll `AbortSignal` is aborted, memory maps are emptied, `getStatusSummary()` is empty, and a best-effort `DELETE` is sent without rejecting on network errors
