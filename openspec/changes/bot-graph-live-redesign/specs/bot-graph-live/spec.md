# Spec Delta: bot-graph-live

## Purpose

Evolve the Team Collab Bot Graph topology contract and backend service with mode-based live pruning, hidden-bot default filtering, split bot/thread needs-reply counts, accurate truncation reporting, readable workspace labels, structured trigger fields, cached avatar reads, stage timing logs, and privacy-safe reservation fields for the future Indicator Graph and 2.5D Digital Office phases.

## ADDED Requirements

### Requirement: Mode-Based Topology Pruning and Hidden-Bot Default Filtering

`team_collab.bots.topology.request` SHALL accept optional `mode` (`"live" | "full" | "triggers" | "archived" | "history_30d"`, defaulting to `"full"`) and optional `includeHidden` (defaulting to `false`) while preserving `permissions: ["workspace.read"]` and all existing `canMemberViewBotRecord` / `canViewTopologyTask` checks. When `includeHidden` is `false`, bots with `hidden === true` SHALL be excluded along with their private threads, subagents, workspaces, and edges.

#### Scenario: Live mode prunes zero-run triggers and archived history

- **WHEN** a caller requests `mode: "live"`
- **THEN** triggers with `0` recent runs and no active tasks are omitted, `history_30d` edges and archived agents are excluded, `taskEvents` history is skipped, and active/running/blocked/needs-reply entities remain present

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

### Requirement: Stage Timing Telemetry

`BotGraphService.getTopology` SHALL measure and emit non-negative stage timings (`hostSnapshotMs`, `sqlMs`, `hydrateMs`, `layoutMs`) via debug logging and an optional callback without logging sensitive task or conversation payloads.

#### Scenario: Stage timings are recorded as non-negative numbers

- **WHEN** `getTopology` executes for any mode
- **THEN** `hostSnapshotMs`, `sqlMs`, `hydrateMs`, and `layoutMs` are all finite non-negative numbers
