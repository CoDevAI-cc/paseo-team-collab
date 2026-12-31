# Spec Delta: bot-collaboration-graph

## ADDED Requirements

### Requirement: Active-First SQL Truncation With Explicit Drop Counts

When loading `tasks`, `dispatches`, `delegations`, `trigger_runs`, and `task_events` for the topology snapshot, the backend SHALL prioritize active and blocked records ahead of historical terminal records before applying row limits. The snapshot SHALL preserve the boolean `truncated` object and emit `droppedCounts` (per category) and `droppedActiveCount` (total active/blocked records dropped due to hard safety caps, expected to be `0` under normal load).

#### Scenario: Terminal records hit SQL limit without hiding blocked or active items

- **WHEN** a visible Bot has 500+ completed tasks and 3 `blocked` or `in_progress` tasks
- **THEN** `getTopology` returns all 3 active/blocked tasks, records the exact count of dropped terminal tasks in `droppedCounts.tasks`, sets `truncated.tasks = true`, and reports `droppedActiveCount = 0`

### Requirement: Cross-Member Visibility Enforcement for Workspace Handoffs

When reading `usageLedger.listWorkspaceHandoffs()`, `BotGraphService` SHALL pass the viewer's explicitly allowed `workspaceIds` set (never omitting the filter when zero workspaces are visible) and SHALL filter out any handoff whose source Bot, target Bot, or workspace is invisible to `actorMemberId`.

#### Scenario: Member A cannot view Member B workspace handoffs or workspace names

- **WHEN** Member B hands off a private workspace to another Bot or member and Member A requests the topology snapshot
- **THEN** Member A's payload excludes Member B's workspace ID, workspace name, handoff target, and handoff edge completely

### Requirement: Archetype Endpoint Folding and Cross-Kind Edge Deduplication

Before classifying bot-to-bot collaboration edges in `inferOrgArchetype`, `thread:` and `task:` endpoints SHALL be foldable to their owning `bot:` node key without breaking the `filteredEdges.length === 0` early-return semantics. When aggregating edges across multiple semantic kinds, the model SHALL provide deduplicated task/item counts (`dedupedTaskCount`, `dedupedCount`) so the same task referenced by multiple edge kinds is not double-counted.

#### Scenario: Cross-bot edges using thread or task endpoints are not misclassified as flat

- **WHEN** two visible Bots collaborate via an active `delegation` or `cross_bot_task` edge whose endpoints use `thread:<id>` or `task:<id>`
- **THEN** `inferOrgArchetype` resolves both endpoints to owning `bot:` keys and classifies the topology as `hub_spoke` or `hybrid` rather than `flat`

#### Scenario: Same task across multiple edge kinds is deduplicated in counts

- **WHEN** task `tsk_1` appears on both a `delegation` edge and a `cross_bot_task` edge between the same pair of Bots
- **THEN** cross-kind edge aggregation reports `dedupedTaskCount = 1` without removing existing per-kind `count` compatibility fields

### Requirement: Topology Snapshot Coalescing, Short-TTL Cache, and Write-Generation Invalidation

`BotGraphService.getTopology()` SHALL coalesce concurrent requests sharing the same viewer/query/generation key, serve repeat reads within a short TTL (default 3s), strictly isolate cache entries by `actorMemberId` and authorization fingerprint, and invalidate cached snapshots immediately whenever `writeGeneration` advances on graph sync or task/bot mutations.

#### Scenario: Concurrent and TTL reads reuse one computation while mutations and different members stay isolated

- **WHEN** Member A fires two concurrent `getTopology` requests followed by a third within TTL, then Member B calls `getTopology`, and then a graph sync invalidation fires
- **THEN** Member A's three reads trigger 1 backend build, Member B triggers an isolated build with zero cross-member leakage, and the next read after invalidation triggers a fresh build
