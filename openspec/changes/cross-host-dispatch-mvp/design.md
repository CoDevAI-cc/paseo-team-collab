# Design: Cross-Host Dispatch MVP

## 1. Existing Codebase Anchors (Verified)

| Capability                               | Verified Source Location                                                           | Key Behavior in Current Main (`8e08b78`)                                                                                                      |
| :--------------------------------------- | :--------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| Host list & identity                     | `index.server.ts:838-895`                                                          | `resolveHostIdentity` reads `paseo.hosts.list()` (`self.serverId`, online `hosts[].serverId`)                                                 |
| Cross-host daemon client & plugin RPC    | `server/cross-host-handoff.ts:127-141, 3812, 4111, 4278`                           | `paseo.hosts.client(targetHostId)` + `getPluginRpcInvoker(client)` + `remoteClient.dispose()` in `finally`                                    |
| `bots.sqlite` schema & backup            | `server/bot-memory.ts:941, 974-1044, 1190-1231, 1510-1575, 1805-1935`              | `BOT_MEMORY_SCHEMA_VERSION = 18`; `VACUUM INTO` `.pre-vN-*.bak` (`0o600`, retains 2); `PRAGMA table_info(bot_dispatches)` additive migrations |
| `bot_task_links.host_id`                 | `server/bot-memory.ts:1276-1295`, `server/bot-task-service.ts:6807-6958`           | `bot_task_links` already has `host_id TEXT`, currently hardcoded to `this.getHostId()` in `ensureTaskForDispatch`                             |
| `bot_dispatch_agent` tool & executor     | `server/bot-tools.ts:1328-1625`, `server/dispatch-executor.ts:521-1255`            | Local `paseo.workspaces.ref` / `paseo.agents.ref`, `getConfirmGateError` (`bot-tools.ts:236`), leaf guard (`dispatch-guards.ts:28, 684`)      |
| Guardrails & project allowlist           | `shared/bots.ts:637-664, 4355-4372`                                                | `isProjectAllowedByGuardrails` treats empty `allowedProjectKeys: []` as `true` (local legacy permissive default)                              |
| Roster & Hub group                       | `server/secret-store.ts:344, 461-515`, `server/hub-expert-recipe-client.ts:89`     | `roster.json` holds `TeamMemberProfile[]`; Hub DTOs carry `sharedGroupId: number \| null`                                                     |
| Local credential env strip list          | `server/attribution-guard.ts:150-185`                                              | Lists `TEAM_COLLAB_CRED_SOCK`, `TEAM_COLLAB_CRED_IPC_TOKEN`, `GITEA_TOKEN`, `GITHUB_TOKEN`, etc.                                              |
| Local dispatch settlement & orphan sweep | `server/bot-runtime.ts:8140-8804, 8806-9057`, `server/agent-turn-after.ts:683-904` | `probeAgentForDispatchClose` forbids `timeline.refetch` on `closed`/`null`; `sweepOrphanRunningDispatches` scans local `liveMap`              |
| `SCORE:` ingestion                       | `server/bot-memory.ts:4745, 4918, 4953-5060`                                       | `applyScoreLineToTaskDispatches` matches `bot_dispatches` by `task_id` / `bot_task_links` + `recipe_id`/`recipe_version`                      |

---

## 2. Schema Migration (`bots.sqlite` v20 & Concurrency Avoidance)

### 2.1 Version & Merge Order

- Current `main` (`8e08b78`) is at `BOT_MEMORY_SCHEMA_VERSION = 18`.
- In-flight branch `feat/cc-v3-backend-writes` (`tsk_6d160126112e440a`) reserves **`BOT_MEMORY_SCHEMA_VERSION = 19`** to add `bot_tasks.icon_key`.
- This MVP bumps **`BOT_MEMORY_SCHEMA_VERSION = 20`** and ONLY modifies `bot_dispatches` (never adds, drops, or alters `bot_tasks.icon_key`).
- **Recommended merge order**:
  1. Merge `CC v3 PR-2 (v19)` into `main` first.
  2. Rebase and merge `cross-host-dispatch-mvp (v20)` second.
- Because both `v19` and `v20` use `PRAGMA table_info(...)` idempotent additive checks:
  - **`v18 -> v20` direct upgrade** (if tested before `v19` lands or on an environment jumping directly): triggers `createPreMigrationBackupIfNeeded` (`bots.sqlite.pre-v20-<stamp>.bak`, `0o600`), adds `target_server_id` and `origin_server_id` + index, sets `PRAGMA user_version = 20`.
  - **`v19 -> v20` upgrade** (standard production path after `v19` merges): triggers `.pre-v20-*.bak`, preserves existing `bot_tasks.icon_key` values untouched, adds `target_server_id` and `origin_server_id` + index, sets `PRAGMA user_version = 20`.
  - **Idempotent reopen at `v20`**: no backup generated, no `ALTER TABLE` executed, `bot_memory_fts` remains `tokenize='trigram'`.

### 2.2 DDL & Model Mapping

- Dual-path columns on `bot_dispatches` (present in both `CREATE TABLE IF NOT EXISTS bot_dispatches` and the `PRAGMA table_info(bot_dispatches)` block as `addedV20DispatchCols`):
  - `target_server_id TEXT` — nullable; `NULL` means the local daemon host (100% backward-compatible with all legacy rows).
  - `origin_server_id TEXT` — nullable; stores the originating daemon `hostId` when persisted by v20+ (`NULL` tolerated on legacy rows without mutating historical data).
- Sparse partial index:
  ```sql
  CREATE INDEX IF NOT EXISTS idx_bot_dispatches_remote_running
    ON bot_dispatches(target_server_id, status, created_at ASC)
    WHERE target_server_id IS NOT NULL AND status = 'running';
  ```
- `BotDispatchRecord` (`server/bot-memory.ts:285`) adds:
  - `targetServerId: string | null`
  - `originServerId: string | null`
- New repository query helper:
  - `listRunningRemoteDispatches(limit = 200): BotDispatchRecord[]` — queries `WHERE target_server_id IS NOT NULL AND status = 'running' ORDER BY created_at ASC, rowid ASC LIMIT ?`.
  - Existing `listAllRunningDispatches` retains its full result set; `sweepOrphanRunningDispatches` explicitly partitions or skips `dsp.targetServerId != null` so local sweep never touches remote dispatches.
- Rollback safety: additive nullable columns only; older binaries ignore unknown columns, and `.pre-v20-*.bak` (`0o600`, max 2 retained) provides clean point-in-time recovery.

---

## 3. `bot_dispatch_agent` Cross-Host Contract

### 3.1 Input Extension & Routing Split

Extend `bot_dispatch_agent` input schema (`server/bot-tools.ts:1333`):

- `serverId: z.string().trim().min(1).max(128).optional()` — target Paseo host `serverId`.
- `confirmServerId: z.string().trim().min(1).max(128).optional()` — explicit server confirmation echo required when confirmation gate fires for a remote write/destructive dispatch.

Routing resolution:

1. Resolve local `originHostId` via `resolveHostIdentity(context.paseo)` (fallback to `hostId`).
2. If `input.serverId` is omitted OR equals `originHostId`: execute the existing local `DispatchExecutor` path unchanged (`targetServerId = null`).
3. If `input.serverId` differs from `originHostId`: enter `executeRemoteCreate` / `executeRemoteSend`.

### 3.2 Parameter Forwarding Matrix (Allowlist vs Denylist)

| Category                                    | Parameters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Remote Behavior                                                                                                                                                                                                                                                             |
| :------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Allowed (forwarded after validation)**    | `action` (`create` \| `send`), `workspaceId` (`create`), `agentId` (`send`), `prompt` (prefixed `[dispatched by bot:<botId>@<originHostId>] `), `title`, `provider` (explicit string, or bot configured `provider`/`model`), `modeId` (checked against remote provider unattended mode guard), `thinkingOptionId`, `systemPrompt` (with `[Leaf Dispatch Guard]` + tool budget appended), `allowInteractiveMode` (only when explicitly `true`), `readonly`, `taskId`, `taskTitle`, `notifyOnComplete`, `confirmed`, `confirmServerId` | Validated locally, scanned for secrets, forwarded over `paseo.hosts.client(serverId)`                                                                                                                                                                                       |
| **Normalized locally, never forwarded raw** | `recipe`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Resolved locally via Hub read-only cache (`resolveExpertRecipeWithCache`) so origin Hub credentials never leave the origin host; only normalized `recipe` label string is forwarded, and `recipe_id`/`recipe_version`/`recipe_digest` are written to local `bot_dispatches` |
| **Forced invariant on remote child**        | `leaf`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Always coerced to `true` (`labels["team-collab.dispatch-leaf"] = "true"` + `[Leaf Dispatch Guard]` in `systemPrompt`). Passing `leaf: false` on a remote dispatch is rejected (`remote_leaf_required`)                                                                      |
| **Allowed safe labels**                     | Non-privileged user labels + stamped `team-collab.dispatch-leaf`, optional `team-collab.dispatch-readonly`, `team-collab.task-id`, `recipe`                                                                                                                                                                                                                                                                                                                                                                                          | Metadata carries `team-collab.dispatched-by-bot`, `team-collab.origin-host-id`, `team-collab.dispatch-id`                                                                                                                                                                   |
| **Forbidden (fail-closed reject)**          | `lazyToolConfig` (origin-local file path), local dynamic routing params (`profile`, `risk`, `targetPaths`, `producerProvider`, `producerFamily`, `requiredCaps`, `reviewMode`)                                                                                                                                                                                                                                                                                                                                                       | Rejected with `remote_param_forbidden` / `remote_routing_unsupported` instead of misrouting against the origin host's `providers.snapshot()` or calling remote `list_models`                                                                                                |
| **Forbidden / stripped (never forwarded)**  | `paseo.parent-agent-id` (dangling local agent ID), `paseo.open-agent-tab.*`, `team-collab.owner*`, `team-collab.allow-interactive-mode` (unless `allowInteractiveMode: true`), any `env` payload, `TEAM_COLLAB_CRED_SOCK`, `TEAM_COLLAB_CRED_IPC_TOKEN`, `TEAM_COLLAB_SHIM_DIR`, `TEAM_COLLAB_OWNER_ID`, `TEAM_COLLAB_GITEA_STRICT_HOSTS`, plaintext tokens/keys                                                                                                                                                                     | Privileged label keys rejected (`remote_label_forbidden`); secret/socket patterns in `prompt`/`systemPrompt`/`title`/`labels` rejected (`remote_secret_blocked`)                                                                                                            |

### 3.3 Remote Execution Flow

```text
bot_dispatch_agent(serverId=remote)
  1. Caller leaf check + local task bind check + forbidden param/label/secret scan
  2. Remote destructive/write confirmation gate (confirmed=true + confirmServerId === serverId)
  3. Verify target serverId online via paseo.hosts.list()
  4. Acquire remoteClient = await paseo.hosts.client(serverId)  [try / finally dispose()]
  5. Invoke remote RPC `team_collab.dispatch.remote_authz_probe.request` via getPluginRpcInvoker(remoteClient)
     - Verify target workspace/agent exists, is not archived, is not a managed Bot workspace/agent
     - Verify composite (serverId, projectKey) allowlist locally against remote workspace project candidates
     - Verify cross-tenant authorization (roster.json mapping OR matching Hub shared_group_id); never borrow remote ownerMemberId
  6. Execute remote `wsRef.agents.create(...)` (with remote provider mode guard) or `agentRef.send(...)`
  7. Persist local `bot_dispatches` row (`target_server_id = serverId`, `origin_server_id = originHostId`)
  8. Call `botTaskService.ensureTaskForDispatch(..., targetHostId: serverId)`
     - `bot_task_links(kind='agent'|'workspace')` stores `host_id = serverId`; `kind='dispatch'` stores `host_id = originHostId`
  9. Record `usageLedger.recordAuditEvent` with `{ originServerId, targetServerId, workspaceId, agentId, authzSource, confirmed }`
 10. Register dispatch with `RemoteDispatchReconciler` for verified settlement
```

---

## 4. Fail-Closed Security Gates

### 4.1 Composite `(serverId, projectKey)` Allowlist

- Add additive field to `BotGuardrailsSchema` (`shared/bots.ts:637`):
  ```ts
  allowedRemoteProjectKeys: z
    .array(z.string().trim().min(1).max(260))
    .catch(() => [])
    .default(() => []),
  ```
- Keeping `allowedRemoteProjectKeys` separate from local `allowedProjectKeys` avoids breaking local bots whose `allowedProjectKeys` is `[]` (legacy local unrestricted) while guaranteeing **100% fail-closed semantics** for remote hosts.
- Pure helper `isRemoteProjectAllowedByGuardrails(guardrails, serverId, candidates)` in `shared/bots.ts`:
  - Parses entries strictly as `<entryServerId>:<entryProjectKey>` (split on first `:`).
  - Rejects empty list, missing `:`, wildcard `*` in either segment, or case-insensitive `entryServerId !== serverId`.
  - Matches `entryProjectKey` against normalized remote workspace candidates (`[ws.id, ws.projectId, ws.projectName, ws.projectDisplayName, dir, path.basename(dir)]` — matching `docs/host-runtime-deltas.md` §6) by exact equality or `/<entryProjectKey>` path suffix.
  - Returns `false` by default on any missing/ambiguous candidate.
- Managed Bot protection: both local verification (against returned snapshot) and remote probe reject any workspace/agent matching `isManagedBotMetadata`, `isManagedBotDirectory`, or `isInternalBotAgentRecord` (`remote_managed_bot_forbidden`).

### 4.2 Cross-User & Cross-Tenant Isolation (Remote Authz Probe RPC)

- Define new permitted RPC in `shared/contracts.ts` (registered in `index.server.ts`):
  - Name: `team_collab.dispatch.remote_authz_probe.request`
  - Permissions: `["workspace.read"]` (subset of `PASEO_DAEMON_PERMISSIONS`).
  - Input: `{ action: "create" | "send", workspaceId?: string, agentId?: string, originServerId: string, originMemberId: string, originTeamSlug?: string | null, originSharedGroupId?: number | null }`
  - Output: `{ ok: boolean, authorized: boolean, authzSource: "roster_member" | "roster_team" | "hub_shared_group" | null, errorCode?: string, message?: string, workspaceId?: string | null, projectCandidates?: string[], isManagedBot?: boolean, workspaceOwnerId?: string | null, remoteSharedGroupId?: number | null }`
- Authorization rules evaluated on the remote daemon (all fail-closed):
  1. `originMemberId` MUST be non-empty (origin derives it strictly from `triggeredByMemberId?.trim() || liveBot.ownerMemberId?.trim()`; never defaults to `"unknown"` or remote host's owner).
  2. Reject immediately if target workspace/agent is missing, archived, or a managed Bot workspace/agent.
  3. **Path A — Remote `roster.json` explicit mapping**:
     - Remote `secretStore.getEffectiveRoster()` contains an enabled member `m` with `m.id === originMemberId`.
     - If remote workspace has an owner (`workspaceOwnerId`): allowed ONLY if `workspaceOwnerId === originMemberId` OR (`originTeamSlug` / `pendingTeam` matches a team that `m.teams` belongs to). If `workspaceOwnerId` belongs to another member without shared team membership → **deny** (`remote_owner_mismatch`).
  4. **Path B — Hub `shared_group_id` authorization**:
     - Both `originSharedGroupId` and remote host's verified `remoteSharedGroupId` are positive integers and strictly equal (`originSharedGroupId === remoteSharedGroupId`).
     - If `workspaceOwnerId` is set to a different member who is not explicitly shared via team/group → **deny** (`remote_owner_mismatch`).
  5. **No match or probe unavailable**:
     - If `getPluginRpcInvoker(remoteClient)` is `null`, the RPC throws/times out, or neither Path A nor Path B succeeds → **deny** (`remote_plugin_unavailable` / `remote_authz_denied`).
  6. **Anti-borrowing rule**: Neither origin nor remote may substitute remote `workspaceOwnerId` or any remote roster member as the caller identity. All origin audit events, tasks, and recipe runs record `originMemberId` / `bot:<botId>`.

### 4.3 Credential & Secret Boundary Guard

- Pure validator `scanRemoteDispatchPayloadForSecrets(payload)` in `shared/remote-dispatch-guard.ts` (reusing `redactSecrets` from `shared/turn-classifier.ts` + explicit denylist from `server/attribution-guard.ts:150-185`):
  - Blocks any occurrence of:
    - Env variable names/assignments: `TEAM_COLLAB_CRED_SOCK`, `TEAM_COLLAB_CRED_IPC_TOKEN`, `TEAM_COLLAB_SHIM_DIR`, `TEAM_COLLAB_OWNER_ID`, `TEAM_COLLAB_GITEA_STRICT_HOSTS`, `GITEA_TOKEN`, `GITEA_CLI_TOKEN`, `TEA_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`.
    - Local credential socket path patterns (e.g. `team-collab-cred*.sock`, `/tmp/team-collab-*.sock`).
    - Plaintext credentials/tokens detected by `redactSecrets` (when `redactSecrets(text) !== text`) plus JWT (`eyJ[A-Za-z0-9_-]+\.eyJ...`), `Bearer `, `sk-`, `ghp_`, `glpat_`, `-----BEGIN .* PRIVATE KEY-----`.
  - Applies across `prompt`, `systemPrompt`, `title`, and all `labels` keys and values.
  - Remote `agents.create` call NEVER passes `env` properties from the origin daemon process.
  - Any rejection records a `policy_guard` audit event (`bot.dispatch_agent.remote_secret_blocked`) with redacted metadata only.

### 4.4 Destructive / Write Cross-Host Confirmation Gate

- For any remote dispatch (`serverId !== originHostId`):
  - If `input.readonly !== true` (write-capable or potentially destructive on remote host) OR `liveBot.guardrails.writePolicy === "confirm"`:
    - Require BOTH `input.confirmed === true` AND `input.confirmServerId === input.serverId`.
    - When missing or mismatched, return non-executing confirmation challenge:
      ```json
      {
        "confirmationRequired": true,
        "targetServerId": "<serverId>",
        "requiredConfirmServerId": "<serverId>",
        "action": "create | send",
        "workspaceId": "...",
        "readonly": false
      }
      ```
    - When satisfied, execute and write mandatory `usageLedger.recordAuditEvent` (`action: "bot.dispatch_agent.remote_create" | "bot.dispatch_agent.remote_send"`, `riskLevel: "high"` when non-readonly, `detail` containing `{ originServerId, targetServerId, confirmed: true, confirmServerId, workspaceId, agentId, authzSource }`).
  - For strictly read-only remote dispatches (`readonly === true` AND `writePolicy !== "confirm"`), `confirmed` is not forced, but audit logging remains mandatory (`riskLevel: "medium"`).

---

## 5. Remote Settlement & Verification (`RemoteDispatchReconciler`)

### 5.1 Isolation from Local Orphan Sweep

- `BotRuntime.sweepOrphanRunningDispatches` (`server/bot-runtime.ts:8806`) queries local `liveMap` and treats absent `targetAgentId` as missing/closed.
- Phase A MUST filter `candidates` in `sweepOrphanRunningDispatches` to `dsp.targetServerId === null`, preventing false local closure of remote dispatches.

### 5.2 Active Remote State Verification (Never Trust Conservative `settled`)

- `RemoteDispatchReconciler` (`server/remote-dispatch-reconciler.ts`) polls/reconciles all `memoryStore.listRunningRemoteDispatches()` on a bounded interval (default `10_000ms`) and whenever a remote subscription/notification hint arrives.
- **Core Rule**: Any hint or conservative `settled` event from `subscribe_agent` (e.g., due to missing snapshot, transport reconnect, or stream drop) ONLY schedules an immediate verification pass — it **never** transitions `bot_dispatches.status` directly.
- Verification sequence per remote dispatch (grouped by `targetServerId` so one `paseo.hosts.client(targetServerId)` is opened and disposed per host per tick):
  1. Call `remoteClient.agents.ref(dsp.targetAgentId).refresh()` with bounded timeout (`5_000ms`).
  2. Evaluate observed remote snapshot:
     - **Still active** (`status === "running"` or `activeTurn != null`): keep `status = "running"`, reset consecutive error counter.
     - **Awaiting human input / permissions** (`isAttentionReasonAwaitingUser` or `pendingPermissions > 0`): mark paused via `settlementGuard.markDispatchPaused(dsp.dispatchId)` and emit `onPaused` wakeup hook; keep `status = "running"`.
     - **Idle** (`status === "idle"` and `!activeTurn` and `!archivedAt`):
       - Fetch tail timeline via `ref.timeline.refetch({ direction: "tail", limit: 12, wholeTurns: true })` (bounded timeout `5_000ms`).
       - Evaluate via shared `evaluateTimelineForDispatch` semantics:
         - Verified `completed` turn after `dsp.createdAt` (matching `turnId` if set, final business entry `assistant_message`, no failed/incomplete tool calls) → settle via `handleDispatchedAgentTurnAfter` (`status = "completed"`, verified `resultSummary`, `prUrl`, `changedFiles`), deliver terminal callback to origin thread, mark `bot_task_links` terminal, and run `applyScoreLineToTaskDispatches` if summary/progress contains a `SCORE:` line.
         - Explicit error in timeline → settle as `failed` with redacted error summary.
         - Timeline shows `asks_user` → mark paused, keep `running`.
         - Timeline empty/incomplete (race before remote flush) → keep `running` and re-verify on next tick (never fabricate `completed`).
     - **Error** (`status === "error"`): settle as `failed` with redacted error message.
     - **Closed / Archived / Confirmed 404**:
       - **Hard invariant**: NEVER call `timeline.refetch` when `status === "closed"` or `status === null` (`docs/host-runtime-deltas.md` / `bot-runtime.ts:8363`).
       - If `archivedAt != null` or confirmed `404`/`not_found`: settle as `closed` (with `resultSummary = "[remote_agent_closed] Remote agent archived or removed on <targetServerId>."`).
       - If `status === "closed"` and unarchived: respect `SWEEP_CLOSED_GRACE_MS` before settling as `closed`.
     - **Unreachable / Timeout / Connection Lost / `status === null` (`unknown`)**:
       - Increment per-dispatch transient failure counter and schedule exponential backoff (`10s -> 20s -> 40s -> 60s`).
       - Keep `status = "running"` while elapsed unreachable window `< remoteVerifyTimeoutMs` (default `15 * 60_000ms` or `maxConsecutiveFailures = 12`).
       - Once verification window is exhausted without ever observing a verified terminal state: settle as `status = "failed"` with explicit summary `"[remote_state_unknown] Unable to verify remote agent '<agentId>' on host '<targetServerId>' after repeated attempts."` and record `policy_guard` audit event (`bot.dispatch_agent.remote_verify_unknown`). **Never transition an unverified/unknown remote dispatch to `completed`.**

---

## 6. Phase A Implementation Plan (File Map)

### Modified Files

1. `shared/bots.ts` — add `allowedRemoteProjectKeys` to `BotGuardrailsSchema` (`.catch(() => []).default(() => [])`) and pure `isRemoteProjectAllowedByGuardrails`.
2. `shared/contracts.ts` — define `teamCollabDispatchRemoteAuthzProbeRpc` (`definePermittedRpc`, permissions `["workspace.read"]`), re-export remote dispatch guard helpers/error codes.
3. `server/bot-memory.ts` — bump `BOT_MEMORY_SCHEMA_VERSION = 20`, add `target_server_id` / `origin_server_id` (dual path) + `idx_bot_dispatches_remote_running`, extend `BotDispatchRecord`, `createBotDispatch`, `mapBotDispatchRow`, add `listRunningRemoteDispatches`.
4. `server/bot-tools.ts` — add `serverId` & `confirmServerId` to `bot_dispatch_agent`, wire remote confirmation gate, parameter/secret validation, and `originMemberId` / `originSharedGroupId` passing.
5. `server/dispatch-executor.ts` — implement `executeRemoteCreate` and `executeRemoteSend` using `paseo.hosts.client(serverId)` + `remote_authz_probe` + remote unattended mode guard + `finally { remoteClient.dispose() }`.
6. `server/bot-task-service.ts` — extend `ensureTaskForDispatch` with optional `targetHostId` so `bot_task_links` stamps `host_id = targetHostId` for remote `agent`/`workspace` links and `originHostId` for `dispatch` link.
7. `server/bot-runtime.ts` — exclude `targetServerId != null` rows in `sweepOrphanRunningDispatches` and expose clean hook/helper for `RemoteDispatchReconciler` to invoke verified settlement & callback delivery.
8. `index.server.ts` — register `server.handle(teamCollabDispatchRemoteAuthzProbeRpc, ...)` handler and wire `RemoteDispatchReconciler` startup/periodic sweep/dispose lifecycle.
9. `server/bot-memory.ts` (`[Bot Tooling Conventions]` prompt line ~11322) — update instruction to reflect `bot_dispatch_agent(serverId=...)` support for allowlisted remote hosts.

### New Files

1. `shared/remote-dispatch-guard.ts` — pure composite `(serverId, projectKey)` parser, parameter allowlist/denylist validator, privileged label filter, and credential/secret/socket scanner (`scanRemoteDispatchPayloadForSecrets`).
2. `server/remote-dispatch-reconciler.ts` — `RemoteDispatchReconciler` implementing active remote `refresh()` + guarded `timeline.refetch()` verification, exponential backoff, `remote_state_unknown` exhaustion handling, and `SCORE:` / callback settlement delegation.
3. `tests/cross-host-dispatch-schema.test.ts` — `v18 -> v20`, `v19 -> v20`, idempotent reopen, `.pre-v20-*.bak` (`0o600`), legacy `NULL` compatibility, `trigram` FTS preservation.
4. `tests/cross-host-dispatch-security.test.ts` — composite `(serverId, projectKey)` fail-closed matrix, managed Bot rejection, cross-tenant `roster.json` vs Hub `shared_group_id` authz probe, anti-borrowing `ownerMemberId`, secret/socket blocking, forbidden params/labels, `confirmed` + `confirmServerId` gate.
5. `tests/cross-host-dispatch-reconciler.test.ts` — local sweep isolation, spurious `settled` signal rejected when remote still `running`, `closed`/`null` never calls `timeline.refetch`, unreachable backoff -> `failed` (`[remote_state_unknown]`), verified `completed` -> callback + `SCORE:` ingestion.
