# Spec Delta: bot-collaboration-graph

## Purpose

Enrich Task Flow graph nodes and detail drawer with fail-closed linked thread summaries and one-click navigation back to the corresponding Bot thread without adding standalone Thread graph nodes.

## ADDED Requirements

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
