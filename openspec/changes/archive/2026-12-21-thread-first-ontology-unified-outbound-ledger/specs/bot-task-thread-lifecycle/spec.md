## MODIFIED Requirements

### Requirement: Full Subtask-Tree Completion and Ready-to-Archive State Derivation

The system SHALL derive each `human` thread's completion state from directly linked tasks (`source_thread_id` or `bot_task_links.kind = 'thread'`, including `delegation_caller_backfill` tasks auto-created by `team_bot_delegate`) plus descendants traversed via `parent_task_id` (cycle-safe, depth `<= 6`) using chunked 2-SQL queries (`<= 400` IDs/batch). Zero-task threads MUST stay manual-only. Completion MUST use real status across all subtasks, while UI/RPC payloads MUST redact invisible cross-bot task details.

#### Scenario: Direct and descendant tasks all terminal triggers readyToArchive

- **WHEN** a non-primary, unpinned active `human` thread is linked to 1 root task whose 2 descendant subtasks across bots are all `done` or `cancelled`
- **THEN** `taskSummary.allTasksTerminal` is `true`, `taskSummary.readyToArchive` is `true`, and `taskSummary.cooldownBaseAt` equals `max(lastTaskActivityAt, thread.lastActivityAt)`

#### Scenario: Any active descendant subtask keeps thread out of readyToArchive

- **WHEN** a thread's directly linked task is `done` but a grandchild subtask (`depth <= 6`) is `in_progress`, `pending`, `waiting`, or `blocked`
- **THEN** `taskSummary.allTasksTerminal` is `false`, `taskSummary.readyToArchive` is `false`, and the thread MUST NOT be auto-archived

#### Scenario: Invisible cross-bot active subtask blocks auto-archive without leaking metadata

- **WHEN** Member A views a thread whose visible direct task is `done` while a descendant subtask owned by Member B's private bot is still `in_progress`
- **THEN** `taskSummary.readyToArchive` is `false`, `taskSummary.activeCount > 0`, auto-archive is blocked, and Member A's payload omits Member B's task ID, title, and bot name while UI renders a neutral active-subtasks indicator

#### Scenario: Zero-task human thread is excluded from auto-archive

- **WHEN** a normal `human` thread has never been linked to any task (`totalCount === 0`)
- **THEN** `taskSummary.allTasksTerminal` is `false`, `taskSummary.readyToArchive` is `false`, and the thread remains manual-archive only

#### Scenario: Cyclic or overly deep task tree terminates safely

- **WHEN** `bot_tasks` contains malformed cyclic `parent_task_id` edges or a chain deeper than `6` levels
- **THEN** `queryThreadTaskClosures` terminates deterministically via SQL `UNION` with `depth < 6` and in-memory BFS `visited` guards without throwing or looping

#### Scenario: Auto-backfilled caller task keeps caller thread active until confirmation

- **WHEN** a caller `human` thread triggers `team_bot_delegate`, producing a `delegation_caller_backfill` task `P` (`status = 'in_progress'`) and delegated child task `C`
- **THEN** `queryThreadTaskClosures` counts both `P` and `C`, keeping `taskSummary.allTasksTerminal = false` and preventing auto-archive until both `C` and `P` reach terminal status

### Requirement: Reverse Auto-Reopen Matrix for Soft-Archived Threads

`"paseo_archived"` threads MUST never auto-reopen. `"tasks_completed"` threads SHALL auto-reopen on user reply, active task bind/dispatch, task reopen (including follow-up/rework `team_bot_delegate(taskId=...)` reopening a terminal child task), or active descendant add/reparent. `"user"`-archived threads SHALL auto-reopen only on user reply or explicit active task bind/dispatch, never on task reopen or ancestor descendant changes. Binding terminal tasks MUST NOT reopen any thread. Reopen MUST verify agent liveness and preserve `idx_bot_threads_single_primary`.

#### Scenario: Reopening a terminal task revives tasks_completed thread but leaves user-archived thread archived

- **WHEN** a task linked to Thread A (`archivedReason = 'tasks_completed'`) and a task linked to Thread B (`archivedReason = 'user'`) both transition from `done` to `in_progress`
- **THEN** Thread A is atomically restored to the active list after verifying its agent is alive, while Thread B stays archived

#### Scenario: User reply revives both tasks_completed and user soft-archived threads

- **WHEN** a user calls `sendMessage` or triggers a non-automated, non-subagent `agent.turn.before` on a thread archived with `"tasks_completed"` or `"user"` whose underlying agent is still alive
- **THEN** `ensureThreadAgent` / `reopenSoftArchivedThread` restores the thread with `archived_at = NULL`, `archived_reason = NULL`, promotes it to primary only if the Bot has zero active primary threads, and continues the turn on that thread

#### Scenario: Explicit bind or dispatch of an active task revives soft-archived thread while terminal bind does not

- **WHEN** an authorized actor explicitly binds or dispatches an active task to a soft-archived thread (`"tasks_completed"` or `"user"`), versus binding an already-`done` historical task
- **THEN** the active task bind/dispatch restores the thread (if its agent is alive), while binding the `done` task leaves the thread archived

#### Scenario: Active descendant added to task tree revives tasks_completed ancestor thread

- **WHEN** a new active child task is created or reparented under a task whose ancestor is linked to a `"tasks_completed"` archived thread
- **THEN** the ancestor thread is automatically restored to the active list while any `"user"`-archived ancestor thread stays archived

#### Scenario: Follow-up delegation reopening a completed child task revives tasks_completed caller thread

- **WHEN** `team_bot_delegate(taskId=...)` reopens a completed child task `C` whose caller/ancestor thread `T1` is archived with `"tasks_completed"` and another linked thread `T2` is archived with `"user"`
- **THEN** `reopenTasksCompletedThreadsForTaskTree` restores `T1` (if its agent is alive) while keeping `T2` archived

#### Scenario: Cross-bot ancestor system reopen is not blocked by child actor permissions

- **WHEN** Member B reopens or adds an active subtask under a cross-bot parent task whose visible-only-to-Member-A ancestor thread is archived with `"tasks_completed"`
- **THEN** system-level reopen restores the ancestor thread without failing on Member B's lack of ancestor Bot membership, while `emitTaskChange` and subsequent queries keep Member A's private details redacted

#### Scenario: Transient agent probe error never mislabels thread as paseo_archived

- **WHEN** `reopenThreadIfSoftArchived` runs while `paseo` is unavailable or `refresh()` throws a transient non-not-found error
- **THEN** the thread retains its original `"tasks_completed"` or `"user"` `archivedReason` (never flipped to `"paseo_archived"`), explicit E1/E2 requests throw a retryable error, and system E3/E4 triggers log a warning and skip cleanly

#### Scenario: Dead or paseo_archived underlying agent refuses reopen

- **WHEN** a reopen trigger targets a thread whose `archivedReason` is `"paseo_archived"` or whose underlying agent is found archived/deleted on refresh
- **THEN** the thread is kept as `"paseo_archived"` and explicit user actions fail loudly telling the user to open a new thread (while implicit `dispatchTaskToBot` fallback from an archived/un-reopenable `sourceThreadId` creates a new non-primary replacement thread titled after the task per PR #65, syncing `sourceThreadId` and the `origin` link, and fails loudly if creation fails without falling back to primary)
