# bot-collaboration-graph Specification

## Purpose

Define the global 3-tier bot collaboration topology graph, purely dynamic dual-layer bot-to-bot edges, archived agent folding, interactive inspection drawer with in-place permission handling, and root-task horizontal DAG and bot swimlane flow view.

## Requirements

### Requirement: Global 3-Tier Collaboration Topology Layout and Member Visibility Filtering

The plugin SHALL provide a dedicated graph screen (`team-collab-bot-graph`) whose Topology view arranges entities in a 4-stage Thread-first causal flow (`Sources: Members / Triggers → Bots & First-Class Thread Nodes → Bot Tasks → Outbound Targets: Target Bots / Workspaces & Agents / Handoff Targets`) and strictly filters out private bots, threads, tasks, edges, agent links, and handoff targets that the acting member is not permitted to view via `canMemberViewBot`.

#### Scenario: Private personal bots of other members are excluded from topology

- **WHEN** Member A opens the Global Collaboration Topology view on a shared host containing Member B's `personal` bot and its threads/tasks
- **THEN** Member B's private bot node, its thread nodes, its task nodes, its collaboration edges, and its exclusive agent or handoff links are omitted completely from the returned topology payload and canvas

#### Scenario: Thread-first causal flow connects source through thread and task to outbound target

- **WHEN** Member Alice starts a thread on Bot A that creates a task and delegates to Bot B, dispatches a coding Agent, or hands off a workspace to Member Bob
- **THEN** the Topology payload and layout connect `member:alice → thread:<id> → task:<id>` and route directed outbound edges from the task/thread to Bot B's thread, the coding Agent, or `handoff_member:bob`

#### Scenario: Tasks hidden by task-level canViewTask on a visible Bot are omitted with their edges

- **WHEN** Member A views Global Topology or Task Flow containing a visible Bot that owns a task excluded by task-level `canViewTask` (`server/bot-task-service.ts:867/1285/1375`)
- **THEN** that hidden task's node and all edges incident to it are omitted completely from both Topology and Task Flow payloads and canvases

### Requirement: Pure Dynamic Dual-Layer Bot-to-Bot Edges

Topology edges SHALL derive solely from real records (never static `allowedDelegateBotIds`), split into 9 semantic kinds (`member_thread`, `trigger_thread`, `thread_task`, `delegation`, `cross_bot_task`, `task_event`, `agent_dispatch`, `workspace_link`, `handoff`) with `layer: "active" | "history_30d"`. Toolbar chips SHALL filter edge kinds; 30d history SHALL default hidden (`botGraphShowHistory30d` default `false`), toggle independently, and show a hint when empty.

#### Scenario: Static delegation allowlist without activity renders no edge

- **WHEN** Bot A lists Bot B in `allowedDelegateBotIds` but has zero active tasks/delegations and zero collaboration records with Bot B in the last 30 days
- **THEN** no `delegation` or `cross_bot_task` edge is emitted between Bot A and Bot B

#### Scenario: Mixed collaboration signals emit separate semantic edges instead of merging counts

- **WHEN** Bot A and Bot B have an active `bot_delegations` record, a cross-bot `depends_on` task, a `reassigned` `bot_task_events` record, and a workspace `handoff` record
- **THEN** `getTopology` emits distinct `delegation`, `cross_bot_task`, `task_event`, and `handoff` edges instead of collapsing them into a single aggregated count edge, and clicking each edge filter chip toggles only the matching edge kind

#### Scenario: 30-day historical edges toggle independently of active edges

- **WHEN** a user with no saved `botGraphShowHistory30d` preference opens Topology, OR a user with saved `botGraphShowHistory30d = true` toggles it off
- **THEN** the default state is `false` (hiding `layer = 'history_30d'` dashed edges and displaying a clickable `"N 30d history edges hidden"` hint when active edges are zero), while explicit saved `true` is preserved until toggled

### Requirement: Archived Agent Folding and Interactive Detail Drawer with In-Place Permissions

Closed or archived agents on each workspace (or direct bot group) SHALL be folded into an interactive `Archived +N` count badge instead of cluttering the topology canvas. Clicking any node, edge, or archived badge SHALL open a detail drawer displaying related tasks, 30-day collaboration details, direct jumps to Bot Thread / Workspace / Native Agent, and inline pending permission resolution via `InPlacePermissionPanel`.

#### Scenario: Archived agents fold into count badge and expand in drawer

- **WHEN** a workspace has 2 active agents and 5 closed/archived agents
- **THEN** the workspace card renders the 2 active agents plus a single clickable `+5 archived` badge, and pressing that badge opens the detail drawer listing the 5 historical agents

#### Scenario: Pending permission is resolved inline from the topology drawer

- **WHEN** the user selects a Bot or Agent node that has an active `pendingPermission` request
- **THEN** the detail drawer renders `InPlacePermissionPanel`, allowing the user to approve or deny the permission without leaving the graph screen

### Requirement: Root-Task Horizontal Task Flow DAG and Bot Swimlanes

Task Flow SHALL expand selected `rootTaskIds` (default `<= 3`, cap `6` roots / `180` nodes, `rootTaskId` compatible) into stacked Root-Blocks via `shared/bot-graph-model.ts` (Kahn X-layers, `ownerBotId` swimlanes, tree toggle, cross-root `depends_on`, minimal single-root chrome). Nodes SHALL show `progress`, status, `executorKind`, tiered drift, depth-2/run/reopen stats, agent state, blockers, and deliverables; `BotGraphRootTaskChoice` SHALL share `computeTaskProgress()`.

#### Scenario: Multi-bot root task renders swimlanes and dependency edges

- **WHEN** a root task splits via `parentTaskId` across Bot A and Bot B with a `dependsOn` constraint from Task 1 to Task 2
- **THEN** `shared/bot-graph-model.ts` places Task 1 in an earlier column than Task 2, groups nodes into Bot A and Bot B swimlanes, and distinguishes `parent` decomposition edges from `dependsOn` blocking edges

#### Scenario: Clean finished execution renders neutral badge instead of red border in Task Flow

- **WHEN** a task node in Task Flow has `driftState = 'pending_confirm'` and `driftReason = 'execution_finished_unconfirmed'` without `blocked` status or pending permissions
- **THEN** `computeTaskSeverity` returns `'normal'`, the node keeps its default border color with a neutral `pendingConfirmBadge`, and `rootTaskChoices.driftAlertTasks` excludes it while `pendingConfirmTasks` counts it

#### Scenario: Failed execution keeps red alert styling in Task Flow and Topology

- **WHEN** a task node has `driftState = 'needs_review'` and `driftReason = 'execution_failed_or_closed'`
- **THEN** `computeTaskSeverity` returns `'danger'`, the Task Flow node and Topology bot card display red alert indicators, and the detail drawer displays the failure drift message

#### Scenario: Three concurrent root demands render side-by-side in stacked blocks with cross-root dependency and cap enforcement

- **WHEN** a user selects 3 active root tasks (with a `depends_on` edge linking a task in Root 1 to a task in Root 2) OR attempts to select more than 6 roots or exceeds 180 total nodes
- **THEN** Task Flow renders 3 distinct Root-Block sections on one screen with the cross-root dependency edge connecting them, caps selection at 6 roots, and truncates completed leaf nodes above 180 total nodes while surfacing `truncatedTaskCount`

#### Scenario: Task Flow nodes and Topology root focus chips share unified subtree progress

- **WHEN** a multi-root Task Flow view and Topology focus root selector display 2 concurrent root tasks where Root 1 has 2 `done` and 1 `cancelled` subtasks
- **THEN** both `BotGraphTaskFlowNode.progress` and `BotGraphRootTaskChoice.progress` report identical `computeTaskProgress()` counts (`done = 2`, `effectiveTotal = 2`, `cancelled = 1`), Task Flow cards render the progress bar under the title, and Topology focus root chips show the matching overall ratio

### Requirement: Bidirectional Linking Between Topology Graph and Task Flow Graph

`team-collab-bot-graph` SHALL default to `task_flow` (unless `params.tab === "topology"`), restoring `botGraphLastRootTaskIdsByHost` or up to 3 active roots. `TasksHeaderPopover` SHALL stay strictly an alert/drift aggregator. Topology and Task Flow SHALL support two-way multi-root linking: opening Task Flow adds `rootTaskId` (cap 6, evicting oldest), highlights `taskId`, and opens the drawer; locating in Topology sets `focusRootTaskIds` to expand the subgraph.

#### Scenario: Graph screen defaults to Task Flow with persisted multi-root selection

- **WHEN** a user opens `team-collab-bot-graph` without passing `params.tab`
- **THEN** `BotGraphScreen` renders the `task_flow` tab by default, restoring saved `botGraphLastRootTaskIdsByHost[hostId]` or auto-selecting the top `<= 3` active roots

#### Scenario: Navigating from Topology task to Task Flow and back to Topology

- **WHEN** a user clicks `"View Task Flow"` on a task inside the Topology detail drawer and then clicks `"Locate in Topology"` on a node in the Task Flow view
- **THEN** the graph screen switches from `topology` to `task_flow` focusing that `rootTaskId` and `taskId` (adding the root into `selectedRootTaskIds` if missing), and subsequently switches back to `topology` setting `focusRootTaskIds` to highlight and expand the corresponding Thread/Task/Bot/Agent subgraph

#### Scenario: Tasks header popover remains scoped to interventions and drift alerts

- **WHEN** a user opens the top-bar `TasksHeaderPopover` while a host has routine active tasks alongside 1 `waiting_permission` thread and 1 `needs_review` drift task
- **THEN** the popover surfaces only the intervention and drift alert items without turning into a full task list

### Requirement: Cross-Platform Rendering Compliance Within Paseo Host Module Boundaries

Graph layouts SHALL use pure TypeScript in `shared/bot-graph-model.ts` without third-party graph or SVG libraries. Interactive nodes and pills SHALL use React Native primitives with zero nested `<Pressable>` and `fontSize >= 10`; Web SVG overlays MUST stay inside `client/web.ts` gated by `Platform.OS === "web"`, native builds MUST pass `tests/native-styles.test.tsx`, and icons MUST exist in `preview/lucide-icons.ts`.

#### Scenario: Graph screens pass native-style and host-module invariant suites

- **WHEN** `tests/host-modules.test.ts`, `tests/paseo-runtime-invariants.test.ts`, and `tests/native-styles.test.tsx` execute against the Phase 3 graph modules on both `ios` and `android` platforms
- **THEN** zero forbidden package imports, zero Web-only style keys (`cursor`, `boxShadow`, `position: "fixed"`), zero nested `<Pressable>`, zero sub-10px fonts, and zero missing icons are reported

### Requirement: Task Flow Node Linked Thread Context Without Standalone Thread Nodes

Inside `BotTaskFlowView` only, `BotGraphTaskFlowNode` SHALL include `sourceThreadId` and `linkedThreads` (default `[]`), failing closed for invisible or deleted Bots without visible tombstones. Task Flow cards SHALL render compact thread badges without standalone Thread nodes or edges (which live in Global Topology), and `BotGraphDetailDrawer` SHALL list linked threads with `openHostBotWorkbench` jumps.

#### Scenario: Task Flow card displays compact thread pill without adding Thread nodes

- **WHEN** a task node in `BotTaskFlowView` is linked to an active or ready-to-archive thread titled `"Apple Pay cutover"` (plus 1 additional thread)
- **THEN** the task card renders a compact `<Icon name="MessageSquare" />` badge with the truncated title and `+1` indicator, while `flow.tasks` and `flow.edges` contain zero standalone Thread nodes or thread edges

#### Scenario: Graph detail drawer lists linked threads and navigates via openHostBotWorkbench

- **WHEN** the user selects a `task_node` in `BotGraphDetailDrawer` and clicks `"Open thread"` on a linked thread row
- **THEN** the drawer displays the thread title, kind, and lifecycle state (`Active` / `Ready` / `Archived`) and invokes `openHostBotWorkbench({ hostId, botId, threadId, actorMemberId })`

#### Scenario: Private bot thread is strictly redacted from Task Flow payload

- **WHEN** Member A loads `getTaskFlow` for a cross-bot task tree where one task links to a thread owned by Member B's private personal Bot
- **THEN** that private thread is completely excluded from `linkedThreads` (and `sourceThreadId` is `null` if it referenced the private thread)

### Requirement: First-Class Thread Nodes and Noise-Controlled Folding in Global Topology

Global Topology SHALL expose `threads`, `tasks`, and `handoffTargets` as first-class nodes with independent anchors, sort threads deterministically by urgency, and auto-fold to Bot summary mode when exceeding caps (`3` threads/Bot, `24` threads, `3` tasks/thread, `40` tasks, `120` edges).

#### Scenario: Multi-root focus expands matching threads and tasks while dimming unrelated nodes

- **WHEN** `focusRootTaskIds` contains 2 root task IDs on a Topology graph with 5 Bots and 15 threads
- **THEN** threads and tasks participating in either focused root expand and render at full opacity while unrelated Bots stay folded and dimmed

#### Scenario: High-density host exceeding scale caps auto-folds into Bot-aggregated mode

- **WHEN** a host has more than 24 active threads or 40 active tasks in Topology
- **THEN** the canvas auto-folds into Bot-aggregated mode displaying a non-blocking `"High density: auto-folded to Bot summary view"` banner while still allowing single-Bot expansion or root-task focus filtering

#### Scenario: Clicking a Thread or Handoff node opens detail drawer with direct navigation

- **WHEN** a user selects a first-class `thread` node or a `handoff_member` / `handoff_team` node in Global Topology
- **THEN** `BotGraphDetailDrawer` opens showing trigger source, linked tasks, outbound links, and a direct jump button (`openHostBotWorkbench` for threads, workspace/board info for handoffs)
