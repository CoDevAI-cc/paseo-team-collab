# Workspace Agent Cancel Specification

## ADDED Requirements

### Requirement: Guarded Cancel-Only RPC

The plugin SHALL expose `team_collab.workspaces.agent.cancel` with permissions `["workspace.write", "hub.execute"]`. The RPC MUST only invoke `cancel()` on the target agent handle and MUST NOT expose `delete`, `archive`, or `kill_agent` operations.

#### Scenario: Cancel interrupts active turn without deleting or archiving agent

- **WHEN** an authorized member sends a valid cancel request matching the agent's active turn ID on a clean workspace
- **THEN** the backend invokes `ref.cancel()` once, preserves the agent, returns `{ ok: true, code: "ok", cancelledTurnId }`, invalidates topology cache, and records a high-risk audit event with `category: "agent"` and `action: "workspace.agent_cancel"`.

### Requirement: Request-Scoped Fail-Closed Authorization

The RPC handler MUST rely strictly on request-scoped `context.paseo` and MUST NOT fall back to background `server.paseo`. The handler MUST authorize workspace ownership / `canMemberEdit` before querying the target agent (preventing enumeration oracles), require `agent.workspaceId` to be present and equal to the requested `workspaceId`, and reject missing context, missing permissions, non-owners, unverifiable workspace ownership, and internal managed Team Bots.

#### Scenario: Missing request-scoped context fails closed

- **WHEN** `context.paseo` is undefined or lacks `agents.ref`
- **THEN** the handler rejects with `code: "permission_denied"` and logs a high-risk audit event without touching `server.paseo`.

#### Scenario: Internal managed Team Bot is protected

- **WHEN** the target agent matches `isInternalBotAgentRecord`
- **THEN** the handler rejects with `code: "internal_bot_protected"` without calling `cancel()` and records a high-risk audit event.

### Requirement: Single-Hop Cross-Host Routing and Offline Rejection

When `serverId` identifies a remote host, the handler SHALL invoke `paseo.hosts.client(serverId)` strictly once. Offline or unreachable hosts MUST be rejected immediately with `code: "host_offline"`.

#### Scenario: Remote host offline returns host_offline

- **WHEN** the target host status is offline/error/unknown or `paseo.hosts.client(serverId)` fails
- **THEN** the handler returns `{ ok: false, code: "host_offline" }` without calling local `agents.ref` and records a high-risk audit event.

### Requirement: Optimistic Turn Lock and Idempotency

Every cancel request MUST include `expectedTurnId` and `idempotencyKey`.

#### Scenario: Stale expectedTurnId is rejected

- **WHEN** `expectedTurnId` does not match the agent's live active turn ID
- **THEN** the handler returns `{ ok: false, code: "turn_conflict", currentTurnId }` without calling `cancel()` and records a high-risk audit event.

#### Scenario: Duplicate idempotencyKey replays success without calling cancel twice

- **WHEN** an authorized caller repeats the same `idempotencyKey` within the cache TTL after a successful cancel (or concurrently while in flight)
- **THEN** the handler returns the cached/in-flight result with `replayed: true` and does not invoke `cancel()` a second time. Failed responses are never cached, and payload mismatches return structured `code: "cancel_failed"` with an audit event.

### Requirement: Git Dirty and Unknown Fail-Safe Confirmation

For local workspaces, the handler SHALL inspect the workspace working tree using `inspectWorkspaceGitWorkingTree` (1500ms timeout, `GIT_TERMINAL_PROMPT: "0"`) combined with cached `gitRuntime.isDirty`. For remote hosts, the handler MUST NOT invoke local `inspectWorkspaceGitWorkingTree` and MUST rely solely on the remote snapshot's cached `isDirty` (treating `null` as `dirtyUnknown: true, dirtyReason: "remote_probe_unavailable"`).

#### Scenario: Dirty workspace blocks unconfirmed cancel

- **WHEN** the working tree is dirty and `confirmDirty` is not `true`
- **THEN** the handler returns `{ ok: false, code: "dirty_confirmation_required", isDirty: true, dirtyUnknown: false, dirtyFileCount, dirtyFiles }` without calling `cancel()`.

#### Scenario: Timed-out or unknown dirty probe blocks unconfirmed cancel

- **WHEN** Git status probing fails or times out and cached dirty state is not known clean
- **THEN** the handler returns `{ ok: false, code: "dirty_confirmation_required", isDirty: null, dirtyUnknown: true, dirtyReason }` without calling `cancel()`.

#### Scenario: Explicit confirmation allows cancel

- **WHEN** `confirmDirty` is `true` and all auth, host, and turn checks pass
- **THEN** the handler proceeds to invoke `cancel()` and records the confirmation state in the audit log.

### Requirement: Workspace Agent Cancel UI

The collab graph workspace cards and detail drawer `工作区` tab SHALL display an interrupt action for active workspace agents with clear confirmation, dirty/unknown warnings, optional bounded reason input, and explicit error feedback.

#### Scenario: Dirty warning modal requires explicit confirmation

- **WHEN** a user clicks interrupt on a running agent in a dirty or unknown-dirty workspace (or receives `dirty_confirmation_required`)
- **THEN** the modal warns about uncommitted/unknown changes and only sends `confirmDirty: true` after explicit user confirmation.
