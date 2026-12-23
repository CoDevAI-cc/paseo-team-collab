# Spec Delta: bot-task-management

## Purpose

Extend Bot Task contracts, update RPC/tool operations, and workbench task UI with manual task-to-thread binding/rebinding/clearing and visibility-filtered thread lifecycle metadata.

## ADDED Requirements

### Requirement: Manual Task-to-Thread Binding, Rebinding, and Atomic Link Cleanup

`teamCollabBotsTaskUpdateRpc` and `bot_task_update` SHALL accept nullable `sourceThreadId` to bind, rebind, or clear (`null`) a task's thread. Server handlers MUST enforce edit authorization, same-Bot ownership, and non-`"paseo_archived"` checks before mutation, atomically remove old `bot_task_links(kind='thread')` rows while adding the new `origin` link, and clear stale cross-Bot `sourceThreadId` on `ownerBotId` change.

#### Scenario: Rebinding sourceThreadId atomically replaces old thread origin link

- **WHEN** an authorized member updates a task via `updateTaskForMember` or `bot_task_update` from `sourceThreadId = "thr-old"` to `"thr-new"` on the same Bot
- **THEN** `bot_tasks.source_thread_id` updates to `"thr-new"`, the `bot_task_links` `(task_id, 'thread', 'thr-old')` row is deleted, and a `(task_id, 'thread', 'thr-new', relation='origin')` link exists after one transaction

#### Scenario: Explicit null unbinds sourceThreadId and deletes stale thread link

- **WHEN** an authorized member saves a task edit with `sourceThreadId: null`
- **THEN** `bot_tasks.source_thread_id` is cleared to `NULL`, the old `origin` thread link is removed, and the old thread's `taskSummary` recalculates without that task

#### Scenario: Cross-bot thread binding is rejected before mutation

- **WHEN** a member or bot attempts to set `sourceThreadId` to a thread belonging to a different Bot or a `"paseo_archived"` thread
- **THEN** the request fails with a validation error without modifying `bot_tasks` or `bot_task_links`

#### Scenario: Reassigning ownerBotId clears incompatible previous sourceThreadId

- **WHEN** `ownerBotId` changes from Bot A to Bot B without passing a new `sourceThreadId`
- **THEN** the old Bot A `source_thread_id` and its `origin` thread link are cleared atomically so Bot A's thread no longer tracks Bot B's task

#### Scenario: linkTask(kind="thread") enforces symmetric thread Bot access and rejects paseo_archived for active tasks

- **WHEN** a member or bot calls `linkTaskForMember` / `linkTaskForBotTool` with `kind: "thread"` pointing to a private Bot thread they cannot access/write, OR linking an active task to a `"paseo_archived"` thread
- **THEN** the request fails before mutation without inserting any `bot_task_links` row or triggering thread reopen

### Requirement: Enriched Visibility-Filtered Thread Metadata on Task Records and Workbench Panel

`BotTaskRecord` SHALL expose optional `sourceThread` and `linkedThreads` summaries filtered fail-closed by Bot visibility (`canMemberViewBot` and `bot_tombstones`). The workbench `"tasks"` panel SHALL render the linked thread title, kind, and lifecycle badge with one-click navigation (including archived thread preview) and a quick action to bind or change the thread.

#### Scenario: Task panel displays linked thread title, kind, and archived status

- **WHEN** a task in `BotTasksPanel` is linked to a soft-archived `human` thread titled `"v2.4 cutover"`
- **THEN** the task card displays `"v2.4 cutover"`, its thread kind label (`Chat`), and its lifecycle status (`Archived`), and clicking it opens that thread in preview mode

#### Scenario: Invisible private-bot thread link is omitted from task metadata

- **WHEN** Member A reads a visible task that also carries a `kind = 'thread'` link pointing to a thread under Member B's private personal Bot
- **THEN** `sourceThread` and `linkedThreads` omit Member B's thread entry completely
