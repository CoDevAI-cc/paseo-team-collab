# Tasks: Cross-Host Dispatch MVP (Phase A)

> **Merge Order Constraint**: `feat/cc-v3-backend-writes` (`BOT_MEMORY_SCHEMA_VERSION = 19`, `bot_tasks.icon_key`) MUST merge into `main` before this change (`BOT_MEMORY_SCHEMA_VERSION = 20`). Do not touch `bot_tasks.icon_key` in this change.

## 1. Schema & Pure Guards

- [ ] Bump `BOT_MEMORY_SCHEMA_VERSION` to `20` in `server/bot-memory.ts`; add nullable `target_server_id TEXT` and `origin_server_id TEXT` to `bot_dispatches` (both `CREATE TABLE` and idempotent `PRAGMA table_info(bot_dispatches)` + `ALTER TABLE` path) plus sparse index `idx_bot_dispatches_remote_running`; verify `createPreMigrationBackupIfNeeded` produces `bots.sqlite.pre-v20-*.bak` (`0o600`) for both `v18 -> v20` and `v19 -> v20`.
- [ ] Extend `BotDispatchRecord`, `createBotDispatch`, `mapBotDispatchRow`, and add `listRunningRemoteDispatches` in `server/bot-memory.ts`.
- [ ] Add `allowedRemoteProjectKeys` (`.catch(() => []).default(() => [])`) to `BotGuardrailsSchema` and implement fail-closed `isRemoteProjectAllowedByGuardrails` in `shared/bots.ts`.
- [ ] Create `shared/remote-dispatch-guard.ts` implementing composite `<serverId>:<projectKey>` parsing (no wildcards), remote parameter allowlist/denylist validation (`lazyToolConfig` & local `ModelRouter` params rejected; `leaf` forced `true`), privileged label filtering, and `scanRemoteDispatchPayloadForSecrets` (blocking `TEAM_COLLAB_CRED_SOCK`, `TEAM_COLLAB_CRED_IPC_TOKEN`, `.sock` paths, and plaintext tokens/keys).
- [ ] Define `teamCollabDispatchRemoteAuthzProbeRpc` via `definePermittedRpc` (`permissions: ["workspace.read"]`) in `shared/contracts.ts`.

## 2. Remote Authz Probe & Cross-Host Dispatch Execution

- [ ] Register `team_collab.dispatch.remote_authz_probe.request` handler in `index.server.ts`: verify target workspace/agent exists and is not a managed Bot workspace/agent; authorize caller `originMemberId` strictly via remote `roster.json` explicit mapping or matching Hub `shared_group_id`; reject unmapped/cross-owner access without ever borrowing remote `ownerMemberId`.
- [ ] Extend `bot_dispatch_agent` in `server/bot-tools.ts` with optional `serverId` and `confirmServerId`; enforce remote write/destructive confirmation gate (`confirmed: true` + `confirmServerId === serverId`), secret/param guardrails, and full audit logging.
- [ ] Implement `executeRemoteCreate` and `executeRemoteSend` in `server/dispatch-executor.ts` using `paseo.hosts.client(serverId)` (with guaranteed `remoteClient.dispose()` in `finally`), remote authz probe, remote unattended mode guard, local recipe resolution, and zero behavioral change when `serverId` is omitted or equals local `hostId`.
- [ ] Update `BotTaskService.ensureTaskForDispatch` (`server/bot-task-service.ts`) to accept optional `targetHostId` so `bot_task_links` records `host_id = targetHostId` for remote `agent`/`workspace` links and `originHostId` for `dispatch` links.
- [ ] Update `[Bot Tooling Conventions]` prompt copy in `server/bot-memory.ts` to document `bot_dispatch_agent(serverId=...)`.

## 3. Verified Remote Settlement & Reconciler

- [ ] Guard `BotRuntime.sweepOrphanRunningDispatches` (`server/bot-runtime.ts`) to skip `targetServerId != null` dispatches so local orphan sweep never prematurely closes remote agents.
- [ ] Create `server/remote-dispatch-reconciler.ts` implementing active verification via `remoteClient.agents.ref(id).refresh()` and guarded `timeline.refetch()` (never calling `timeline.refetch` on `closed`/`null` status), rejecting unverified conservative `settled` hints, exponential backoff on transient failures, `failed` (`[remote_state_unknown]`) on verification timeout exhaustion, and verified `completed` settlement wired into callback delivery and `SCORE:` auto-ingestion.
- [ ] Wire `RemoteDispatchReconciler` into `index.server.ts` lifecycle (startup recovery, periodic sweep tick, clean `dispose()`).

## 4. Verification & Test Matrix

- [ ] Add `tests/cross-host-dispatch-schema.test.ts`: `v18 -> v20` direct upgrade, `v19 -> v20` upgrade preserving `bot_tasks.icon_key`, idempotent reopen at `v20`, `.pre-v20-*.bak` (`0o600`), legacy `target_server_id = NULL` compatibility, `bot_memory_fts` `trigram` preservation.
- [ ] Add `tests/cross-host-dispatch-security.test.ts`: composite `(serverId, projectKey)` fail-closed rules, wildcard rejection, remote managed Bot workspace/agent rejection, cross-user/cross-tenant isolation (`roster.json` vs Hub `shared_group_id`), anti-borrowing `ownerMemberId`, `TEAM_COLLAB_CRED_SOCK`/secret rejection across prompt/systemPrompt/labels, forbidden param/label rejection, `confirmed` + `confirmServerId` gate + audit events, local regression when `serverId` omitted.
- [ ] Add `tests/cross-host-dispatch-reconciler.test.ts`: local sweep skips remote dispatches, spurious/conservative `settled` ignored while remote agent is `running`, `closed`/`null` skips `timeline.refetch`, unreachable remote retries then settles `failed` with `[remote_state_unknown]` (never `completed`), verified `completed` delivers callback and triggers `SCORE:` auto-ingestion.
- [ ] Run `npm run check:agent` and `openspec validate cross-host-dispatch-mvp` with zero errors.
