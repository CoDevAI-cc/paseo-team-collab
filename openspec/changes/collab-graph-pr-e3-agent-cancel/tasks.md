# Tasks

- [x] Add `"agent"` to `AuditCategorySchema`, `UsageLedger.mapAuditEventRow`, `client/audit-view.tsx`, and locales (`audit.catAgent`).
- [x] Add `team_collab.workspaces.agent.cancel` RPC contract and types in `shared/bot-contracts.ts` (permissions `["workspace.write", "hub.execute"]`, strict input, structured output).
- [x] Extend `BotGraphTopologyAgentSummarySchema` in `shared/bot-graph-model.ts`, `LiveAgentMetaProjection` in `server/host-snapshot-service.ts`, `LiveAgentMeta` in `server/bot-task-service.ts`, and projections in `server/bot-graph-service.ts`.
- [x] Implement `server/workspace-agent-cancel.ts` reusing `inspectWorkspaceGitWorkingTree` and `BoundedIdempotencyCache`, with strict request-scoped `context.paseo` fail-closed auth, internal bot protection, single-hop `paseo.hosts.client(serverId)` routing, `expectedTurnId` optimistic lock, dirty/unknown confirmation gate, and redacted high-risk audit logging.
- [x] Register `teamCollabWorkspacesAgentCancelRpc` in `index.server.ts` (without `resolveServicePaseo`) and wire client host registry (`client/host-registry.ts`, `index.client.tsx`).
- [x] Add workspace agent cancel button and confirmation modal (normal, dirty warning, unknown-dirty warning, reason input, error states, refresh) in `client/bot-graph-detail-drawer.tsx` and compact card entry in `client/bot-graph-live-view.tsx` with `zh-CN` / `en` locales.
- [x] Update `preview/showcase.ts` and `preview/host.tsx` with full mock states and interactive cancel responses.
- [x] Add backend tests covering auth fail-closed, internal bot protection, remote `host_offline` & single-hop, `expectedTurnId` conflict, dirty/unknown blocking & confirmation, `idempotencyKey` replay, and audit redaction.
- [x] Add UI interaction tests covering button states, normal/dirty/unknown modals, reason input, error feedback, and refresh behavior.
- [x] Run full verification gate (`typecheck`, `lint`, `format:check`, `test:agent`, preview build, `pack:check`, `preview:verify`) and `openspec validate collab-graph-pr-e3-agent-cancel --strict`.
