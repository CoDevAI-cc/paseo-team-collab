## MODIFIED Requirements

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
