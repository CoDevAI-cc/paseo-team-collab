# Change: Collab Graph PR-E3 — Guarded Workspace Agent Cancel Control

## Why

Operators monitoring active workspace agents in the collab graph (`工作区` cards and detail drawer `工作区` tab) currently have no in-place way to interrupt a runaway or stuck turn. Leaving the graph to locate the session slows incident response, while unguarded `stop`/`delete`/`archive`/`kill_agent` endpoints risk killing managed Team Bots, interrupting a newly started turn, or losing awareness of uncommitted edits.

## What Changes

- Add `team_collab.workspaces.agent.cancel` RPC (`definePermittedRpc`, permissions `["workspace.write", "hub.execute"]`):
  - Strictly performs `cancel` (interrupts the active turn while preserving the agent and conversation history). **Never** exposes `delete`, `archive`, or MCP-only `kill_agent`.
  - Uses **request-scoped `context.paseo` only** (never falls back to background `server.paseo`, which may hold `OWNER_PERMISSIONS`). Missing `context.paseo` fails closed with `permission_denied`.
  - Enforces plugin-side fail-closed authorization: verifies workspace ownership / `canMemberEdit` semantics (rejecting unknown or mismatched owners), rejects internal managed Team Bots via `isInternalBotAgentRecord`, and rejects offline remote hosts via single-hop `paseo.hosts.client(serverId)` with `host_offline`.
  - Requires `expectedTurnId` optimistic lock; mismatches against the agent's live active turn ID fail with `turn_conflict`.
  - Requires `idempotencyKey` deduplicated via bounded LRU/TTL cache (`BoundedIdempotencyCache`), returning a consistent replayed result without issuing a second `cancel`.
  - Probes Git working-tree cleanliness via the shared `inspectWorkspaceGitWorkingTree` helper (1500ms timeout, `GIT_TERMINAL_PROMPT: "0"`) merged with cached `gitRuntime.isDirty`. Dirty or unknown/timed-out working trees require explicit `confirmDirty: true`; otherwise the RPC returns `dirty_confirmation_required` with sanitized, truncated file list and count.
  - Records high-risk audit events (`category: "agent"`, `action: "workspace.agent_cancel"`, `riskLevel: "high"`) on success and key refusal branches with redacted, length-bounded reason/details.
- Extend `AuditCategorySchema` with `"agent"` (no SQLite schema migration; `audit_events.category` is `TEXT NOT NULL`).
- Extend `BotGraphTopologyAgentSummarySchema` and `LiveAgentMetaProjection` with minimal optional fields:
  - `activeTurnId`, `canCancel`, `cancelDisabledReason`, `isInternalBot`, `serverId`.
- Update workspace cards and detail drawer (`client/bot-graph-live-view.tsx`, `client/bot-graph-detail-drawer.tsx`, `client/locales/zh-CN.json`, `client/locales/en.json`):
  - Render an "Interrupt turn" (`中断回合`) button on running cancellable workspace agents, and disabled state with concise tooltip/reason when offline, unauthorized, protected internal bot, or missing active turn ID.
  - Provide a secondary confirmation modal explaining that only the current turn is interrupted and agent history is preserved, highlighting uncommitted/unknown working-tree risk when dirty or probe-unknown (requiring explicit confirmation before sending `confirmDirty: true`), supporting optional bounded reason input, and refreshing the topology snapshot on success.
- Update `preview/showcase.ts` and `preview/host.tsx` to cover clean cancellable, dirty warning, unknown-dirty warning, offline host, permission denied, internal bot protected, and post-cancel refresh states.

## Out of Scope

- SQLite schema migrations (`bots.sqlite` remains at `user_version = 20`).
- `delete`, `archive`, or MCP-only `kill_agent` operations.
- PR-E4 (generic dispatch retry) and PR-E1 non-blocking follow-ups.
