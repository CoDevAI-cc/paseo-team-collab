# Spec Delta: bot-graph-live

## Purpose

Evolve the Team Collab Bot Graph topology contract and backend service with mode-based live pruning, hidden-bot default filtering, split bot/thread needs-reply counts, accurate truncation reporting, readable workspace labels, structured trigger fields, cached avatar reads, stage timing logs, and privacy-safe reservation fields for the future Indicator Graph and 2.5D Digital Office phases.

## ADDED Requirements

### Requirement: Mode-Based Topology Pruning and Hidden-Bot Default Filtering

`team_collab.bots.topology.request` SHALL accept optional `mode` (`"live" | "full" | "triggers" | "archived" | "history_30d"`, defaulting to `"full"`) and optional `includeHidden` (defaulting to `false`) while preserving `permissions: ["workspace.read"]` and all existing `canMemberViewBotRecord` / `canViewTopologyTask` checks. When `includeHidden` is `false`, bots with `hidden === true` SHALL be excluded along with their private threads, subagents, workspaces, and edges.

#### Scenario: Live mode prunes triggers, empty workspaces, bare IDs, and archived history

- **WHEN** a caller requests `mode: "live"`
- **THEN** 30-day `trigger_runs` detail scanning is skipped and `triggers` is empty (`[]`), workspace groups with no retained agents (and not matching a focused root task with valid metadata) or bare `wks_*` identifiers are omitted, dangling `workspace`/`agent` edges are removed, `history_30d` edges and archived agents are excluded, `taskEvents` history is skipped, bare ID regex `/^sch [0-9a-f]{6,}|^task_reconcile|^guardrail:/` produces `0` matches across live payload labels and displays, and active/running/blocked/needs-reply entities remain present

#### Scenario: Default mode preserves backward compatibility

- **WHEN** a caller omits `mode`
- **THEN** the service treats the request as `mode: "full"` and preserves legacy graph behavior for visible non-hidden bots

#### Scenario: Hidden bots are filtered by default and retained when requested

- **WHEN** a bot has `hidden: true`
- **THEN** omitting `includeHidden` excludes the bot and its exclusive agents/edges from the topology response, while passing `includeHidden: true` includes it with `hidden: true`

### Requirement: Separate Bot and Thread Needs-Reply Counters

The topology payload and member lifecycle summaries SHALL expose optional `needsReplyBotCount` and `needsReplyThreadCount` while retaining `needsReplyBots` with identical bot-count semantics.

#### Scenario: One bot with multiple needs-reply threads

- **WHEN** a single bot in `needs_input` status has 2 active threads with `needsReply: true`
- **THEN** `needsReplyBots` equals `1`, `needsReplyBotCount` equals `1`, and `needsReplyThreadCount` equals `2`

### Requirement: Accurate Truncation Reporting and Trigger-Run Limit Expansion

`BotMemoryStore.listRecentTriggerRunsForBots` SHALL raise its clamp ceiling from `100` to `500`. `BotGraphService.getTopology` SHALL report `truncated: { tasks, dispatches, delegations, triggerRuns, taskEvents }` accurately using `limit + 1` or an exact `OFFSET <limit> LIMIT 1` existence probe when a capped query reaches `500`.

#### Scenario: Trigger runs between 101 and 500 are no longer silently clamped

- **WHEN** 120 non-dispatch trigger runs exist in the 30-day window
- **THEN** `listRecentTriggerRunsForBots` returns all 120 runs when requested with limit `500` and `truncated.triggerRuns` is `false`

#### Scenario: Exceeding any query cap sets the matching truncation flag

- **WHEN** more records exist than a topology query cap (`tasks: 500`, `dispatches: 200`, `delegations: 200`, `triggerRuns: 500`, or `taskEvents: 300`)
- **THEN** the corresponding boolean in `truncated` is `true`

### Requirement: Readable Workspace Labels and Structured Trigger Fields

Workspace groups SHALL expose optional `projectName` and `displayLabel` formatted as `<repo> / <branch>` with clean fallbacks when repository or branch is missing and short-ID disambiguation on duplicate labels. Trigger nodes SHALL retain legacy `label` while exposing structured fields (`triggerId`, `botId`, `botName`, `sourceKind`, `name`, `schedule`, `enabled`, `status`, `lastRunAt`, `lastRunStatus`, `runs`).

#### Scenario: Duplicate workspace labels receive short IDs

- **WHEN** two distinct workspaces share the same repository name and branch
- **THEN** their `displayLabel` values include short workspace IDs so they remain distinguishable

### Requirement: Process-Local Avatar Data URI Cache

`BotStore.readAvatarDataUri` SHALL cache results in a bounded in-memory `Map` keyed by `botId` and validated against the resolved `filePath`, `mtimeMs`, and `size`. Cache entries SHALL be invalidated on file modification, path change, `saveAvatarDataUri`, and `deleteBotDir`, and missing files SHALL be negatively cached.

#### Scenario: Unchanged avatar hits cache and changed mtime or path invalidates it

- **WHEN** `readAvatarDataUri` is called twice with an unchanged avatar file and then after replacing the file with a new mtime or extension
- **THEN** the second read skips file content reading, and the read after modification or extension change returns the updated data URI

### Requirement: Privacy-Safe Future Phase Reservation Fields

Visible bot nodes SHALL expose optional reservation fields (`ownerMemberId`, `isPrimaryPersonalBot`, `allowedDelegateBotIds`, `hostName`, `roomKey`), and the payload SHALL expose optional `hostName` and `viewMode` (`"indicator" | "office"`). `allowedDelegateBotIds` SHALL only include bot IDs visible to the caller.

#### Scenario: Private delegate targets never leak

- **WHEN** a visible bot's `allowedDelegateBotIds` references a private bot owned by another member
- **THEN** the topology response omits the invisible bot ID and emits no private bot names or IDs

### Requirement: Same-Host Digital Office Presence Summary Contract

For Phase 3 Digital Office, the contract SHALL define `BotGraphOfficePresenceSummarySchema` with only `{ roomKey, memberDisplayName, activeCount, blockedCount, hasPendingReply }`. Same-Host/Env frosted summaries default `office.sharePresenceSummary` to `true` with an admin opt-out toggle; cross-Host/Env summaries MUST NOT be exposed, and PR 1 SHALL NOT emit private bot summaries to other members.

#### Scenario: Cross-member frosted presence never leaks private details

- **WHEN** Phase 3 renders a same-Host/Env frosted presence summary for another member
- **THEN** only aggregate counters and `hasPendingReply` are exposed, drawer drill-in is disabled, and no bot names, bot IDs, task titles, repo names, or conversation content appear

### Requirement: Four-Corner Port Badge Metadata and Transparent Hidden Summary

Topology responses SHALL expose optional `upcomingSchedules` on bot nodes, optional `outgoingSummary` on bot and workspace nodes, and optional `hiddenSummary` (`{ omittedTriggers, omittedEmptyWorkspaces, omittedIdleBots }`) on the payload. All fields and counts MUST be computed strictly from caller-visible entities.

#### Scenario: Upcoming schedules exclude disabled, system, and bare-ID items

- **WHEN** a visible bot has an enabled future cron or interval schedule alongside a disabled schedule, a `task_reconcile` entry, a `guardrail:budget` entry, or an uncomputable schedule
- **THEN** `upcomingSchedules` includes only the enabled future schedule sorted ascending by `nextRunAt`

#### Scenario: Hidden summary counts never leak invisible private bots

- **WHEN** another member owns a hidden or private bot with triggers, empty workspaces, and idle status
- **THEN** the caller's `hiddenSummary.omittedTriggers`, `omittedEmptyWorkspaces`, and `omittedIdleBots` exclude that private bot's items completely

### Requirement: Live UI Priority Classification and PR-B Delivery Gate

The live view SHALL classify information by priority P0–P4 and unify tasks into 5 business stages (`待确认`, `进行中`, `待验收`, `已阻塞`, `已完成`) separating run counts from task completion. When PR-B updates `client/`, the topbar MUST stay within 2 rows and pass side-by-side visual review against a real snapshot.

#### Scenario: PR-B delivery enforces topbar cap and side-by-side snapshot review

- **WHEN** PR-B renders the redesigned live view with real production-density data
- **THEN** the topbar renders at most 2 rows, run counts are separated from task completion, and visual sign-off compares side-by-side against the real snapshot reference

### Requirement: Stage Timing Telemetry

`BotGraphService.getTopology` SHALL measure and emit non-negative stage timings (`hostSnapshotMs`, `sqlMs`, `hydrateMs`, `layoutMs`) via debug logging and an optional callback without logging sensitive task or conversation payloads.

#### Scenario: Stage timings are recorded as non-negative numbers

- **WHEN** `getTopology` executes for any mode
- **THEN** `hostSnapshotMs`, `sqlMs`, `hydrateMs`, and `layoutMs` are all finite non-negative numbers

### Requirement: Data-Driven Organization Archetype Inference

`shared/bot-graph-archetype.ts` (re-exported from `shared/bot-graph-model.ts`) SHALL expose pure `inferOrgArchetype` returning `"single" | "flat" | "hub_spoke" | "hybrid"` with diagnostics using only non-hidden bots, scope/owner/team metadata, and active collaboration edges (`delegation`, `cross_bot_task`, `bot_bot_active`), with zero hardcoded names or role regexes.

#### Scenario: Archetype inference classifies single, flat, hub_spoke, and hybrid purely from data

- **WHEN** `inferOrgArchetype` runs on visible bots and edges
- **THEN** hidden bots, self-loops, and `history_30d` overlay edges are ignored; `<= 1` non-hidden bot returns `"single"`; `>= 2` bots in one scope/owner/team with no bot-to-bot collab edges return `"flat"`; a unique hub (from `isPrimaryPersonalBot` or, when absent, real `delegation` out-degree `>= 1`) with all collab edges incident to it and no cycle returns `"hub_spoke"`; and mixed scopes, multiple owners/teams, multiple hubs, peer-only collab, lateral edges, or directed cycles return `"hybrid"`

### Requirement: Bounded Bidirectional Connected-Chain Tracing

`shared/bot-graph-archetype.ts` SHALL provide pure `traceConnectedChain` supporting either a starting `nodeKey` or a starting `edgeKey` / `edgeId` with cycle-safe bidirectional BFS (`maxDepth` default `16`, `maxNodes` default `200`, returning `truncated: boolean`), safely handling self-loops, cycles, duplicate edges, dangling edges, and missing start IDs, and returning deterministically sorted node and edge arrays.

#### Scenario: Multi-hop chain trace handles cycles and truncation deterministically

- **WHEN** `traceConnectedChain` is invoked on a multi-hop chain, cyclic graph, dangling edge, missing start ID, or with tight `maxDepth` / `maxNodes` bounds
- **THEN** it terminates deterministically with sorted upstream/downstream/all node and edge keys, reports `truncated: true` when bounds cut off unvisited neighbors, and returns `found: false` for missing start IDs

### Requirement: Structured Coordinator Candidate Detection

`client/bot-graph-live-model.ts` SHALL delegate coordinator candidate classification to `isStructuredCoordinatorCandidate` from `shared/bot-graph-archetype.ts`, qualifying a bot strictly when `isPrimaryPersonalBot === true` or when it has an active outgoing bot-to-bot collaboration edge to another visible bot, without any name-based role regex.

#### Scenario: Bot name alone never triggers coordinator classification

- **WHEN** a bot has a role-like ID or `shortName` but `isPrimaryPersonalBot` is not `true` and it has no outgoing active bot-to-bot collaboration edge
- **THEN** `computeLiveGraphLayout` does not place it in the coordinator column

### Requirement: Phase 2/3 Terminology and Settings Placement

Phase 2 and Phase 3 SHALL lock the bilingual terminology (`指示图 / Flow Graph`, `数字办公室 / Virtual Office`, `独立助手 / Solo`, `扁平直管 / Flat`, `星型总管 / Hub`, `混合团队 / Hybrid`, `闭门办公 / Private Room`, `共享忙碌状态 / Share busy status`) mapped to underlying enums `"single" | "flat" | "hub_spoke" | "hybrid"`. When Phase 3 persists `office.sharePresenceSummary` (default `true`), it SHALL mount the field on `TeamBotsSettingsSchema` in `shared/bots.ts` rather than `shared/settings.ts`.

#### Scenario: Privacy toggle defaults to enabled under TeamBotsSettingsSchema

- **WHEN** Phase 3 implements the Virtual Office privacy configuration
- **THEN** `office.sharePresenceSummary` defaults to `true`, renders the label `共享忙碌状态 / Share busy status`, renders frosted placeholders as `闭门办公 / Private Room`, and resides in `TeamBotsSettingsSchema` (`shared/bots.ts`) without modifying `shared/settings.ts`
