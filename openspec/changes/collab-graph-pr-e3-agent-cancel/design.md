# Design: Guarded Workspace Agent Cancel Control

## RPC Naming & Alignment

- RPC name: `team_collab.workspaces.agent.cancel` (declared via `definePermittedRpc` in `shared/bot-contracts.ts`).
- Matches both `tests/server-entry.test.ts` (`RPC_NAME_PATTERN = /^[a-z][a-z0-9._-]*$/`) and the PR-E2 contract naming convention (`team_collab.bots.schedule.toggle`, `team_collab.bots.schedule.rerun`).
- Permissions: `["workspace.write", "hub.execute"]` (subset of `PASEO_DAEMON_PERMISSIONS`).
- Input schema is `.strict()` with no generic `action` field so callers cannot request `delete`, `archive`, or `kill_agent`.

## Authorization & Fail-Closed Chain

1. **Request-scoped Paseo only**:
   - The `index.server.ts` handler passes the RPC callback's `{ paseo }` directly into `executeWorkspaceAgentCancel` **without** calling `resolveServicePaseo(paseo)`.
   - If `paseo` is missing or lacks `agents.ref`, fail closed immediately with `code: "permission_denied"` and record a high-risk audit event (`reason: "missing_request_context"`).
2. **Host resolution & single-hop remote routing**:
   - If `input.serverId` is provided and differs from the local `selfHostId`, resolve the remote host status from `paseo.hosts.list()`. If the target host is offline/error/unknown or `paseo.hosts.client(serverId)` is missing/throws/times out, return `code: "host_offline"` (never multi-hop or fall back to another host).
   - Remote calls execute strictly once via `paseo.hosts.client(serverId)`.
3. **Agent & Workspace lookup**:
   - Refresh the target agent via `targetPaseo.agents.ref(agentId).refresh()`. If unavailable or missing, return `code: "not_found"`.
   - Confirm the agent belongs to `input.workspaceId` (if the agent exposes `workspaceId` and it mismatches, fail closed with `code: "permission_denied"`).
4. **Internal managed Team Bot protection**:
   - Reuse `isInternalBotAgentRecord(ag)` from `shared/bots.ts` (same helper used by `server/bot-tools.ts:2514-2559`). Reject immediately with `code: "internal_bot_protected"`.
5. **Owner / member edit check (fail-closed)**:
   - Fetch workspace metadata via `targetPaseo.workspaces.ref(workspaceId).refresh()`.
   - Reject if workspace metadata cannot be read or owner metadata is missing (cannot verify ownership).
   - Allow only when `actorMemberId` matches `owner.id` (for member-owned workspaces), or when `owner.kind === "bot"` and `canMemberEditBot(bot, actorMemberId)` returns `true` for the owning bot in `BotStore`.
   - If an explicit `canMemberEdit` callback/metadata boolean is false, reject with `code: "permission_denied"`.
6. **Active turn & optimistic lock**:
   - Extract live turn ID from `ag.activeTurn?.id ?? ag.activeTurn?.turnId`.
   - If agent is not running/initializing, return `code: "not_running"`.
   - If live turn ID is missing or does not match `input.expectedTurnId`, return `code: "turn_conflict"` with `currentTurnId`.
7. **Idempotency (post-auth)**:
   - Reuse `BoundedIdempotencyCache` keyed by `actorMemberId + "\0" + rpcName + "\0" + idempotencyKey` (5-minute TTL, in-flight dedup, payload fingerprint check).
   - Checked **after** authorization so unauthorized callers cannot replay or probe cached cancel results.
   - Replays return `{ ...cachedResult, replayed: true }` without invoking `cancel()` again.
8. **Git dirty guard (shared helper)**:
   - Reuse `inspectWorkspaceGitWorkingTree` from `server/handoff-executor.ts` (`timeout: 1_500`, `GIT_TERMINAL_PROMPT: "0"`).
   - Merge with cached `gitRuntime.isDirty` from workspace snapshot:
     - `probe.isDirty === true` or `cachedIsDirty === true` → dirty (`isDirty: true, dirtyUnknown: false`).
     - `probe.isDirty === null` and `cachedIsDirty !== true` → unknown (`isDirty: null, dirtyUnknown: true, dirtyReason: "probe_timeout_or_unavailable"`).
     - `probe.isDirty === false` and `cachedIsDirty !== true` → clean (`isDirty: false, dirtyUnknown: false`).
   - When dirty or unknown and `input.confirmDirty !== true`, reject with `code: "dirty_confirmation_required"` and include sanitized, truncated `dirtyFiles` (max 12 entries, each sanitized & capped at 120 chars, relative paths only) and `dirtyFileCount`.
9. **Cancel execution**:
   - Invoke `ref.cancel()` **only** (never `stop`, `delete`, `archive`, or `kill`). If `typeof ref.cancel !== "function"`, return `code: "cancel_unsupported"`.
   - Invalidate `botGraphService.invalidateTopologyCache()` and `rpcReadCache` on success.

## Audit Logging & Redaction

- Extend `AuditCategorySchema` with `"agent"` (zero SQLite migration: `audit_events.category` is `TEXT NOT NULL`).
- Emit `UsageLedger.recordAuditEvent` with:
  - `category: "agent"`
  - `action: "workspace.agent_cancel"`
  - `riskLevel: "high"`
  - `actorSource: "plugin_rpc"`
- Record on success **and** key refusal branches (`missing_request_context`, `permission_denied`, `internal_bot_protected`, `host_offline`, `turn_conflict`, `dirty_confirmation_required`, `not_running`, `cancel_unsupported`).
- Redact tokens/secrets via `sanitizeTextPreview` / `sanitizeMultilineRedacted` and truncate `reason` (max 240 chars) and dirty file paths before writing.

## Data Projection & Client UI

- `server/host-snapshot-service.ts` adds optional `activeTurnId` and `isInternalBot` to `LiveAgentMetaProjection` and `toLiveAgentMeta` (never touches raw `providers.snapshot().entries`).
- `shared/bot-graph-model.ts` adds optional `activeTurnId`, `canCancel`, `cancelDisabledReason`, `isInternalBot`, `serverId` to `BotGraphTopologyAgentSummarySchema`.
- `server/bot-graph-service.ts` projects those fields onto workspace agents using `workspacesById`, `hostStatusById`, `botStore`, and `params.actorMemberId`.
- `client/bot-graph-detail-drawer.tsx` renders an "Interrupt turn" (`中断回合`) button for active workspace agents (both in the bot drawer `工作区` tab and the workspace detail drawer) plus a single confirmation `Modal` handling:
  - Clear non-destructive wording ("interrupts current turn only, keeps agent and history").
  - Explicit risk callout + confirmation checkbox/button when dirty or dirty-unknown (`dirty_confirmation_required`).
  - Optional reason input (max 240 chars with counter).
  - Stable `idempotencyKey` per confirmation attempt and `expectedTurnId` guard.
  - Explicit error feedback for `host_offline`, `turn_conflict`, `permission_denied`, `internal_bot_protected`, `dirty_confirmation_required`.
  - Refreshes topology via `onPermissionCompleted()` after success or conflict.
- `client/bot-graph-live-view.tsx` surfaces a compact interrupt action cue or opens the confirmation modal via callback when viewing a running cancellable workspace card.
