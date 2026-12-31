# Specification: Cross-Host Dispatch MVP

## ADDED Requirements

### Requirement: `bots.sqlite` v20 Cross-Host Dispatch Schema and Concurrency-Safe Migration

`BotMemoryStore` SHALL upgrade `bots.sqlite` to `BOT_MEMORY_SCHEMA_VERSION = 20` by adding nullable `target_server_id TEXT` and `origin_server_id TEXT` columns and sparse index `idx_bot_dispatches_remote_running` on `bot_dispatches` idempotently without modifying `bot_tasks.icon_key` (reserved by `v19`).

#### Scenario: Direct `v18 -> v20` and incremental `v19 -> v20` upgrades create backup and preserve data

- **WHEN** `BotMemoryStore` opens an existing `v18` database or a `v19` database containing `bot_tasks.icon_key`
- **THEN** it creates a WAL-safe `bots.sqlite.pre-v20-<stamp>.bak` snapshot with `0o600` permissions before executing DDL
- **AND** it adds nullable `target_server_id` and `origin_server_id` columns and `idx_bot_dispatches_remote_running` to `bot_dispatches` without altering `bot_tasks.icon_key`
- **AND** it sets `PRAGMA user_version = 20`, preserves `bot_memory_fts` with `tokenize='trigram'`, and treats legacy rows with `target_server_id IS NULL` as local-host dispatches

#### Scenario: Reopening an already-migrated `v20` database is idempotent

- **WHEN** `BotMemoryStore` reopens a `v20` database
- **THEN** no additional `.pre-v20-*.bak` backup is created, no duplicate `ALTER TABLE` errors occur, and existing local and remote `bot_dispatches` rows remain intact

### Requirement: `bot_dispatch_agent` Optional `serverId` Extension and Parameter Boundary

`bot_dispatch_agent` SHALL accept an optional `serverId` parameter; omitting `serverId` or passing the local host ID MUST preserve existing local behavior identically, while specifying a remote `serverId` MUST execute through `paseo.hosts.client(serverId)` under a strict parameter allowlist and guaranteed client disposal.

#### Scenario: Local behavior is unchanged when `serverId` is omitted or equals local host

- **WHEN** `bot_dispatch_agent` is called without `serverId` or with `serverId` equal to the local daemon's `hostId`
- **THEN** it executes the local `DispatchExecutor` path without opening `paseo.hosts.client(...)` and persists `target_server_id = NULL`

#### Scenario: Remote `create` or `send` executes via `paseo.hosts.client(serverId)` and updates audit/task/SCORE chains

- **WHEN** `bot_dispatch_agent` is called with an online remote `serverId` that passes all authorization, allowlist, secret, and confirmation gates
- **THEN** it opens `paseo.hosts.client(serverId)`, executes the remote `create` or `send`, always calls `remoteClient.dispose()` in `finally`, persists a local `bot_dispatches` row with `target_server_id = serverId` and `origin_server_id = originHostId`, writes `bot_task_links` with `host_id = serverId` for remote `agent`/`workspace` targets, records an audit event in `usage.sqlite`, and preserves local `SCORE:` auto-ingestion for linked recipes

#### Scenario: Local-only parameters and non-leaf remote requests are rejected fail-closed

- **WHEN** a remote `bot_dispatch_agent(serverId=...)` call passes `lazyToolConfig`, local dynamic routing parameters (`profile`, `risk`, `targetPaths`, `producerProvider`, `producerFamily`, `requiredCaps`, `reviewMode`), `leaf: false`, or privileged spoofing labels (`paseo.parent-agent-id`, `team-collab.owner*`)
- **THEN** the tool refuses the request before contacting the remote workspace/agent and returns a structured error without invoking remote `list_models` or falling back to local `ModelRouter`

### Requirement: Composite `(serverId, projectKey)` Fail-Closed Scope and Managed Bot Protection

Remote dispatches SHALL require an explicit, non-wildcard `(serverId, projectKey)` allowlist match in `bot.guardrails.allowedRemoteProjectKeys` and MUST deny any target that is a managed Team Bot workspace or agent.

#### Scenario: Unlisted or wildcard remote projects are denied fail-closed

- **WHEN** a bot with empty `allowedRemoteProjectKeys`, only local `allowedProjectKeys`, a mismatched `serverId`, or a wildcard entry (`ez-dev1:*` or `*:repo`) attempts to dispatch to a remote host
- **THEN** `bot_dispatch_agent` denies the request with a `policy_guard` audit event and does not create or message any remote agent

#### Scenario: Remote managed Team Bot workspaces and agents are always denied

- **WHEN** a remote target workspace or agent matches managed Bot metadata, managed Bot directory, or internal Bot agent markers even if its project key is allowlisted
- **THEN** both the remote authz probe and origin executor deny the request with `remote_managed_bot_forbidden`

### Requirement: Cross-User and Cross-Tenant Isolation Without Identity Borrowing

Before dispatching to a remote host, the origin daemon SHALL verify caller authorization via the remote `team_collab.dispatch.remote_authz_probe.request` RPC and MUST fail closed unless explicit authorization exists via remote `roster.json` mapping or matching Hub `shared_group_id`.

#### Scenario: Unauthorized user, missing remote plugin, or unshared owner is denied fail-closed

- **WHEN** the remote `team-collab` plugin is unavailable, the probe times out, `originMemberId` is absent from remote `roster.json` and Hub `shared_group_id` does not match, or the remote workspace is owned by another unshared member
- **THEN** the dispatch is blocked with `remote_authz_denied` or `remote_plugin_unavailable` and recorded in the audit log
- **AND** neither origin nor remote borrows the remote workspace's `ownerMemberId` or any remote roster member as the caller identity

#### Scenario: Authorized caller via remote `roster.json` or matching Hub `shared_group_id` is allowed

- **WHEN** `originMemberId` is explicitly mapped in remote `roster.json` (matching workspace owner or authorized team) or both hosts share a verified identical Hub `shared_group_id` without conflicting private ownership
- **THEN** the remote authz probe returns `authorized: true` with explicit `authzSource` and the origin records `originMemberId` in all audit/task records

### Requirement: Zero Credential and Secret Forwarding Across Hosts

Cross-host dispatch SHALL never forward local credential environment variables (`TEAM_COLLAB_CRED_SOCK`, `TEAM_COLLAB_CRED_IPC_TOKEN`, local Gitea/GitHub/GitLab tokens, Hub JWTs) or payloads containing plaintext secrets or credential socket paths.

#### Scenario: Payload containing `TEAM_COLLAB_CRED_SOCK` or plaintext secret is blocked before transmission

- **WHEN** `prompt`, `systemPrompt`, `title`, or `labels` on a remote dispatch contains `TEAM_COLLAB_CRED_SOCK`, `TEAM_COLLAB_CRED_IPC_TOKEN`, a local `.sock` path, or a secret pattern (`Bearer `, `sk-`, `ghp_`, `glpat_`, `PRIVATE KEY`)
- **THEN** `scanRemoteDispatchPayloadForSecrets` blocks the call with `remote_secret_blocked` before invoking `paseo.hosts.client(serverId)` and logs a redacted `policy_guard` audit event

### Requirement: Confirmation Gate for Remote Write and Destructive Actions

Any remote dispatch that is not strictly read-only (`readonly !== true`), or any remote dispatch under `writePolicy = "confirm"`, SHALL require `confirmed: true` together with an explicit `confirmServerId` matching `serverId`, and MUST write an audit event.

#### Scenario: Missing confirmation or mismatched `confirmServerId` returns confirmation challenge

- **WHEN** a write-capable remote `bot_dispatch_agent(serverId="ez-dev1")` call omits `confirmed: true` or omits/mismatches `confirmServerId`
- **THEN** the tool refuses to execute, returns `confirmationRequired: true` echoing `targetServerId: "ez-dev1"`, and awaits explicit confirmation

#### Scenario: Confirmed remote dispatch executes and logs explicit server echo

- **WHEN** the caller supplies `confirmed: true` and `confirmServerId: "ez-dev1"` matching `serverId: "ez-dev1"`
- **THEN** the dispatch proceeds and `usage.sqlite` records an audit event containing `originServerId`, `targetServerId`, `confirmed: true`, and `authzSource`

### Requirement: Verified Remote Settlement Without Trusting Conservative `settled`

Local orphan sweep SHALL ignore remote dispatches (`target_server_id IS NOT NULL`), and `RemoteDispatchReconciler` MUST actively verify remote agent state before marking any remote dispatch terminal, never fabricating `completed` from conservative `settled` hints or unreachable hosts.

#### Scenario: Conservative `settled` hint while remote agent is still running does not settle

- **WHEN** a remote subscription or disconnect produces a conservative `settled` hint for a remote dispatch, and active verification via `remoteClient.agents.ref(agentId).refresh()` reports `status = "running"` or an active turn
- **THEN** the dispatch remains `running` and no premature completion callback is sent

#### Scenario: Remote `closed` or `null` status never invokes `timeline.refetch`

- **WHEN** remote `refresh()` reports `status = "closed"` or `status = null`
- **THEN** `RemoteDispatchReconciler` MUST NOT call `timeline.refetch` on that remote agent

#### Scenario: Unreachable remote host retries and settles as `failed` with `[remote_state_unknown]`, never `completed`

- **WHEN** the remote host is unreachable or times out across the configured verification retry window
- **THEN** the dispatch remains `running` during transient backoff and, upon exhausting the verification window, transitions to `status = "failed"` with summary prefix `[remote_state_unknown]` and an audit event, and MUST NEVER transition to `completed`

#### Scenario: Verified remote `idle` with completed assistant turn settles and triggers callback and `SCORE:` chain

- **WHEN** remote `refresh()` reports `status = "idle"` (unarchived, no pending permissions) and guarded tail `timeline.refetch` confirms a completed assistant turn after `dispatch.createdAt` with no failed/incomplete tool calls
- **THEN** the dispatch transitions to `completed`, delivers the terminal callback to the origin bot thread, marks `bot_task_links` terminal, and applies any valid `SCORE:` line to the local `bot_dispatches` record
