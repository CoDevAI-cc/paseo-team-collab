# bot-collaboration-graph Specification

## Purpose

Define the global 3-tier bot collaboration topology graph, purely dynamic dual-layer bot-to-bot edges, archived agent folding, interactive inspection drawer with in-place permission handling, and root-task horizontal DAG and bot swimlane flow view.

## Requirements

### Requirement: Global 3-Tier Collaboration Topology Layout and Member Visibility Filtering

The plugin SHALL provide a dedicated graph screen (`team-collab-bot-graph`) whose Topology view arranges entities in three fixed tiers (`Members / Triggers → Bots → Workspaces / Agents`) and strictly filters out private bots, tasks, edges, and agent links that the acting member is not permitted to view via `canMemberViewBot`.

#### Scenario: Private personal bots of other members are excluded from topology

- **WHEN** Member A opens the Global Collaboration Topology view on a shared host containing Member B's `personal` bot and its tasks
- **THEN** Member B's private bot node, its `Bot ↔ Bot` edges, and its exclusive task links are omitted completely from the returned topology payload and canvas

### Requirement: Pure Dynamic Dual-Layer Bot-to-Bot Edges

Edges between bots (`Bot ↔ Bot`) SHALL be derived exclusively from real collaboration records (`bot_delegations`, cross-bot `bot_tasks`, `bot_task_dependencies`, and `bot_task_events`) and MUST NOT draw static `allowedDelegateBotIds` lines. Solid active edges show live counts and severity colors; dashed light edges show 30-day history controlled by `botGraphShowHistory30d`.

#### Scenario: Static delegation allowlist without activity renders no edge

- **WHEN** Bot A lists Bot B in `allowedDelegateBotIds` but has zero active tasks/delegations and zero collaboration records with Bot B in the last 30 days
- **THEN** no `Bot ↔ Bot` edge is emitted between Bot A and Bot B

#### Scenario: 30-day historical edges toggle independently of active edges

- **WHEN** the user toggles `botGraphShowHistory30d` off on the topology screen
- **THEN** historical dashed lines (`bot_bot_history_30d`) are hidden immediately while active solid lines (`bot_bot_active`) and the persisted device preference update cleanly

### Requirement: Archived Agent Folding and Interactive Detail Drawer with In-Place Permissions

Closed or archived agents on each workspace (or direct bot group) SHALL be folded into an interactive `Archived +N` count badge instead of cluttering the topology canvas. Clicking any node, edge, or archived badge SHALL open a detail drawer displaying related tasks, 30-day collaboration details, direct jumps to Bot Thread / Workspace / Native Agent, and inline pending permission resolution via `InPlacePermissionPanel`.

#### Scenario: Archived agents fold into count badge and expand in drawer

- **WHEN** a workspace has 2 active agents and 5 closed/archived agents
- **THEN** the workspace card renders the 2 active agents plus a single clickable `+5 archived` badge, and pressing that badge opens the detail drawer listing the 5 historical agents

#### Scenario: Pending permission is resolved inline from the topology drawer

- **WHEN** the user selects a Bot or Agent node that has an active `pendingPermission` request
- **THEN** the detail drawer renders `InPlacePermissionPanel`, allowing the user to approve or deny the permission without leaving the graph screen

### Requirement: Root-Task Horizontal Task Flow DAG and Bot Swimlanes

The Task Flow view SHALL expand a single `rootTaskId` into a horizontal DAG laid out by `shared/bot-graph-model.ts` using Kahn topological layering along the X-axis and `ownerBotId` swimlanes along the Y-axis (with an option to toggle tree mode). Each task node SHALL display business status, tiered drift indicators (red `needs_review` alerts strictly for `execution_failed_or_closed`, neutral `pending_confirm` confirmation badges for `execution_finished_unconfirmed`), mounted agent live status, elapsed duration, blocking reasons / unmet `dependsOn` items, and clickable deliverable links.

#### Scenario: Multi-bot root task renders swimlanes and dependency edges

- **WHEN** a root task splits via `parentTaskId` across Bot A and Bot B with a `dependsOn` constraint from Task 1 to Task 2
- **THEN** `shared/bot-graph-model.ts` places Task 1 in an earlier column than Task 2, groups nodes into Bot A and Bot B swimlanes, and distinguishes `parent` decomposition edges from `dependsOn` blocking edges

#### Scenario: Clean finished execution renders neutral badge instead of red border in Task Flow

- **WHEN** a task node in Task Flow has `driftState = 'pending_confirm'` and `driftReason = 'execution_finished_unconfirmed'` without `blocked` status or pending permissions
- **THEN** `computeTaskSeverity` returns `'normal'`, the node keeps its default border color with a neutral `pendingConfirmBadge`, and `rootTaskChoices.driftAlertTasks` excludes it while `pendingConfirmTasks` counts it

#### Scenario: Failed execution keeps red alert styling in Task Flow and Topology

- **WHEN** a task node has `driftState = 'needs_review'` and `driftReason = 'execution_failed_or_closed'`
- **THEN** `computeTaskSeverity` returns `'danger'`, the Task Flow node and Topology bot card display red alert indicators, and the detail drawer displays the failure drift message

### Requirement: Bidirectional Linking Between Topology Graph and Task Flow Graph

The Topology view and Task Flow view SHALL support two-way navigation with target highlighting: opening a task's flow from the Topology drawer switches to Task Flow for its `rootTaskId` with the task highlighted, and inspecting a swimlane, mounted agent, or task from Task Flow navigates back to Topology with the involved nodes and cross-bot subgraph highlighted.

#### Scenario: Navigating from Topology task to Task Flow and back to Topology

- **WHEN** a user clicks `"View Task Flow"` on a task inside the Topology detail drawer and then clicks `"Locate in Topology"` on a node in the Task Flow view
- **THEN** the graph screen switches from `topology` to `task_flow` focusing that `rootTaskId` and `taskId`, and subsequently switches back to `topology` highlighting the corresponding Bot/Agent nodes and subgraph edges

### Requirement: Cross-Platform Rendering Compliance Within Paseo Host Module Boundaries

Graph layouts SHALL use pure TypeScript in `shared/bot-graph-model.ts` without third-party graph or SVG libraries. Interactive nodes and pills SHALL use React Native primitives with zero nested `<Pressable>` and `fontSize >= 10`; Web SVG overlays MUST stay inside `client/web.ts` gated by `Platform.OS === "web"`, native builds MUST pass `tests/native-styles.test.tsx`, and icons MUST exist in `preview/lucide-icons.ts`.

#### Scenario: Graph screens pass native-style and host-module invariant suites

- **WHEN** `tests/host-modules.test.ts`, `tests/paseo-runtime-invariants.test.ts`, and `tests/native-styles.test.tsx` execute against the Phase 3 graph modules on both `ios` and `android` platforms
- **THEN** zero forbidden package imports, zero Web-only style keys (`cursor`, `boxShadow`, `position: "fixed"`), zero nested `<Pressable>`, zero sub-10px fonts, and zero missing icons are reported

### Requirement: Task Flow Node Linked Thread Context Without Standalone Thread Nodes

`BotGraphTaskFlowNode` SHALL include `sourceThreadId` and `linkedThreads` (default `[]`), omitting threads whose owning Bot is invisible or deleted without a visible tombstone (fail-closed). `bot-task-flow-view.tsx` SHALL display compact thread badge(s) on task cards without adding standalone Thread nodes or edges, and `bot-graph-detail-drawer.tsx` SHALL list linked threads with `openHostBotWorkbench` jumps.

#### Scenario: Task Flow card displays compact thread pill without adding Thread nodes

- **WHEN** a task node in `BotTaskFlowView` is linked to an active or ready-to-archive thread titled `"Apple Pay cutover"` (plus 1 additional thread)
- **THEN** the task card renders a compact `<Icon name="MessageSquare" />` badge with the truncated title and `+1` indicator, while `flow.tasks` and `flow.edges` contain zero standalone Thread nodes or thread edges

#### Scenario: Graph detail drawer lists linked threads and navigates via openHostBotWorkbench

- **WHEN** the user selects a `task_node` in `BotGraphDetailDrawer` and clicks `"Open thread"` on a linked thread row
- **THEN** the drawer displays the thread title, kind, and lifecycle state (`Active` / `Ready` / `Archived`) and invokes `openHostBotWorkbench({ hostId, botId, threadId, actorMemberId })`

#### Scenario: Private bot thread is strictly redacted from Task Flow payload

- **WHEN** Member A loads `getTaskFlow` for a cross-bot task tree where one task links to a thread owned by Member B's private personal Bot
- **THEN** that private thread is completely excluded from `linkedThreads` (and `sourceThreadId` is `null` if it referenced the private thread)
