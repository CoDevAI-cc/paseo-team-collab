## MODIFIED Requirements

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

Topology edges SHALL be derived exclusively from real collaboration records (`bot_delegations`, `bot_tasks`, `bot_task_dependencies`, `bot_task_events`, `bot_dispatches`, and workspace handoffs) and MUST NOT draw static `allowedDelegateBotIds` lines. Mixed Bot-to-Bot traffic edges SHALL be split into 9 explicit semantic kinds (`member_thread`, `trigger_thread`, `thread_task`, `delegation`, `cross_bot_task`, `task_event`, `agent_dispatch`, `workspace_link`, `handoff`) with an orthogonal `layer: "active" | "history_30d"` field. The Topology toolbar SHALL provide edge-kind filter chips (`all`, `delegation`, `cross_bot_task`, `agent_dispatch`, `handoff`, `trigger`, `task_event`). Historical 30-day edges SHALL default to hidden (`botGraphShowHistory30d` default `false`, preserving explicit user-saved `true`) and toggle independently of active edges, showing a clickable hidden-history hint chip when active edges are empty and hidden 30-day edges exist.

#### Scenario: Static delegation allowlist without activity renders no edge

- **WHEN** Bot A lists Bot B in `allowedDelegateBotIds` but has zero active tasks/delegations and zero collaboration records with Bot B in the last 30 days
- **THEN** no `delegation` or `cross_bot_task` edge is emitted between Bot A and Bot B

#### Scenario: Mixed collaboration signals emit separate semantic edges instead of merging counts

- **WHEN** Bot A and Bot B have an active `bot_delegations` record, a cross-bot `depends_on` task, a `reassigned` `bot_task_events` record, and a workspace `handoff` record
- **THEN** `getTopology` emits distinct `delegation`, `cross_bot_task`, `task_event`, and `handoff` edges instead of collapsing them into a single aggregated count edge, and clicking each edge filter chip toggles only the matching edge kind

#### Scenario: 30-day historical edges toggle independently of active edges

- **WHEN** a user with no saved `botGraphShowHistory30d` preference opens Topology, OR a user with saved `botGraphShowHistory30d = true` toggles it off
- **THEN** the default state is `false` (hiding `layer = 'history_30d'` dashed edges and displaying a clickable `"N 30d history edges hidden"` hint when active edges are zero), while explicit saved `true` is preserved until toggled

### Requirement: Root-Task Horizontal Task Flow DAG and Bot Swimlanes

The Task Flow view SHALL expand one or more selected root tasks (`rootTaskIds: string[]`, default top `<= 3` active roots, hard cap `6` roots and `180` nodes, backward-compatible with single `rootTaskId`) into stacked Root-Block sections laid out by `shared/bot-graph-model.ts`. Each root block SHALL run independent Kahn topological layering along the X-axis and `ownerBotId` swimlanes along the Y-axis (with an option to toggle tree mode), while cross-root `depends_on` constraints render as connecting edges between blocks. Single-root selection degrades without extra block chrome. Each task node SHALL expose `progress` (rendering a compact progress bar under the title, overall dual-lane ratio on root nodes, and independent progress per root in multi-root views), business status, `executorKind` badge, tiered drift indicators (red `needs_review` alerts strictly for `execution_failed_or_closed`, neutral `pending_confirm` confirmation badges for `execution_finished_unconfirmed` and `subtree_finished_unconfirmed`), depth-2 limit badge when `delegationDepth >= 2`, `delegationRunCount`, `reopenCount`, mounted agent live status, elapsed duration, blocking reasons / unmet `dependsOn` items, and clickable deliverable links. `BotGraphRootTaskChoice` SHALL expose `progress` and derive `totalTasks` / `activeTasks` / `blockedTasks` from the same `computeTaskProgress()` source used by Task List and Task Flow.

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

`team-collab-bot-graph` SHALL open on `task_flow` by default (unless `params.tab === "topology"`), restoring persisted `botGraphLastRootTaskIdsByHost` (device pref, `version: 1`) or falling back to up to 3 most recently updated active root tasks. `TasksHeaderPopover` SHALL remain strictly an exception/drift alert aggregator. The Topology view and Task Flow view SHALL support two-way navigation with multi-root target highlighting: opening a task's flow from Topology ensures its `rootTaskId` is included in `selectedRootTaskIds` (replacing the oldest entry if at cap 6), switches to `task_flow`, highlights `taskId`, and opens the drawer; inspecting a swimlane, mounted agent, or task from Task Flow navigates back to Topology with `focusRootTaskIds` highlighting the matching subgraph and auto-expanding its threads and tasks.

#### Scenario: Graph screen defaults to Task Flow with persisted multi-root selection

- **WHEN** a user opens `team-collab-bot-graph` without passing `params.tab`
- **THEN** `BotGraphScreen` renders the `task_flow` tab by default, restoring saved `botGraphLastRootTaskIdsByHost[hostId]` or auto-selecting the top `<= 3` active roots

#### Scenario: Navigating from Topology task to Task Flow and back to Topology

- **WHEN** a user clicks `"View Task Flow"` on a task inside the Topology detail drawer and then clicks `"Locate in Topology"` on a node in the Task Flow view
- **THEN** the graph screen switches from `topology` to `task_flow` focusing that `rootTaskId` and `taskId` (adding the root into `selectedRootTaskIds` if missing), and subsequently switches back to `topology` setting `focusRootTaskIds` to highlight and expand the corresponding Thread/Task/Bot/Agent subgraph

#### Scenario: Tasks header popover remains scoped to interventions and drift alerts

- **WHEN** a user opens the top-bar `TasksHeaderPopover` while a host has routine active tasks alongside 1 `waiting_permission` thread and 1 `needs_review` drift task
- **THEN** the popover surfaces only the intervention and drift alert items without turning into a full task list

### Requirement: Task Flow Node Linked Thread Context Without Standalone Thread Nodes

Inside Task Flow (`BotTaskFlowView`) only, `BotGraphTaskFlowNode` SHALL include `sourceThreadId` and `linkedThreads` (default `[]`), omitting threads whose owning Bot is invisible or deleted without a visible tombstone (fail-closed). `bot-task-flow-view.tsx` SHALL display compact thread badge(s) on task cards without adding standalone Thread nodes or edges in Task Flow DAGs, and `bot-graph-detail-drawer.tsx` SHALL list linked threads with `openHostBotWorkbench` jumps. Standalone Thread nodes are governed separately in Global Topology by `First-Class Thread Nodes and Noise-Controlled Folding in Global Topology`.

#### Scenario: Task Flow card displays compact thread pill without adding Thread nodes

- **WHEN** a task node in `BotTaskFlowView` is linked to an active or ready-to-archive thread titled `"Apple Pay cutover"` (plus 1 additional thread)
- **THEN** the task card renders a compact `<Icon name="MessageSquare" />` badge with the truncated title and `+1` indicator, while `flow.tasks` and `flow.edges` contain zero standalone Thread nodes or thread edges

#### Scenario: Graph detail drawer lists linked threads and navigates via openHostBotWorkbench

- **WHEN** the user selects a `task_node` in `BotGraphDetailDrawer` and clicks `"Open thread"` on a linked thread row
- **THEN** the drawer displays the thread title, kind, and lifecycle state (`Active` / `Ready` / `Archived`) and invokes `openHostBotWorkbench({ hostId, botId, threadId, actorMemberId })`

#### Scenario: Private bot thread is strictly redacted from Task Flow payload

- **WHEN** Member A loads `getTaskFlow` for a cross-bot task tree where one task links to a thread owned by Member B's private personal Bot
- **THEN** that private thread is completely excluded from `linkedThreads` (and `sourceThreadId` is `null` if it referenced the private thread)

## ADDED Requirements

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
