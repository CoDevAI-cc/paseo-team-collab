# Spec Delta: bot-task-management

## ADDED Requirements

### Requirement: Command Center Root vs Subtree Progress and Cross-Bot Ownership Summary

The topology snapshot SHALL expose an optional `commandCenterSummary` separating root threads (`total`, `settled`, `active`, `needsReply`), root tasks, and subtask rollups (`total`, `done`, `inProgress`, `pendingConfirm`, `blocked`, `cancelled`), plus `crossBotOwnership` breaking down subtasks by `ownerBotId`.

#### Scenario: Root tasks and cross-bot subtasks are summarized separately

- **WHEN** a root task owned by Bot A decomposes into 1 completed subtask on Bot B and 1 blocked subtask on Bot C
- **THEN** `commandCenterSummary` reports 1 root task, 2 subtasks (`done = 1`, `blocked = 1`), and separate `crossBotOwnership` entries for Bot B and Bot C

### Requirement: PR-2 Task Icon Key Migration and Task Action / Direct Delegate RPCs

In PR-2 (`user_version = 19`), `bot_tasks` SHALL add a nullable `icon_key TEXT NULL` column validated against the 10-icon allowlist. Write RPCs (`task_action`, `direct_delegate`, `thread_reply_and_dispatch`) SHALL enforce auth before mutation, support optimistic concurrency and idempotency keys where applicable, record `bot_task_events`, and emit `notifyGraphSync`.

#### Scenario: Legacy tasks without icon_key remain valid after v19 migration

- **WHEN** a v18 database upgrades to v19
- **THEN** existing tasks retain `icon_key = NULL` without data loss and new direct delegations accept validated allowlisted `iconKey` values (`rocket`, `bug`, `shield`, `layers`, `cpu`, `database`, `message-square`, `file-text`, `compass`, `sparkles`)
