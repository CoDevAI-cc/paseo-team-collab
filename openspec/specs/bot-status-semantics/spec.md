# bot-status-semantics Specification

## Purpose

Split Bot and Sidebar runtime status semantics (`waiting_permission`, `needs_input`, `unread`, `delegation_waiting`, and `waiting`), integrate batch `bot_thread_reads` cursor evaluation into `BotGraphService`, exclude delegation threads from `commandCenterSummary.rootThreads`, and standardize bilingual status labels across the plugin UI.

## Requirements

### Requirement: User-Facing Reply Detection Under Rule 1a

For non-delegation threads (`kind !== "delegation"`), `BotRuntime` and `BotGraphService` SHALL emit `needs_input` (**待你回复**) only when explicit 1a signals are present: unacknowledged `lastTurnAsksUser` / `lastTurnStopKind === "asks_user"`, or live host `requiresAttention` with `attentionReason` in `{"question", "asks_user", "input"}`. Normal completed human turns without 1a signals SHALL resolve to `unread` (**待查看**) when unread, never `needs_input`.

#### Scenario: Normal completed human turn without 1a signal resolves to unread and clears on read

- **WHEN** a human thread completes a turn with `lastTurnStopKind = "completed"` and `lastTurnAsksUser = false`
- **THEN** both `BotRuntime` and `BotGraphService` resolve the thread and Bot to `status = "unread"` (**待查看**) rather than `needs_input` or `idle`
- **AND** once the viewing member invokes `markRead` (or sends a new turn advancing `bot_thread_reads`), the topology cache is invalidated immediately and the thread and Bot return to `idle`

### Requirement: Delegation Waiting Split and Caller Blocker Rollup

For delegation threads (`kind === "delegation"`), input-wait signals SHALL resolve to `delegation_waiting` (**等上游确认**) with `needsReply = false` and SHALL NOT increment callee `needsReplyThreadCount`, `needsInputCount`, or `getBotInbox().needsInput`. Delegation `waiting_permission` SHALL remain **待审批** without incrementing `needsReplyThreadCount`, and callers SHALL expose `blockedByCalleeCount` (**下游待处理**) for distinct active direct outbound blocked delegations.

#### Scenario: Callee delegation thread asks caller a question without polluting user reply counts

- **WHEN** Bot COO delegates a task to Bot CTO on a `kind === "delegation"` thread and CTO pauses with `lastTurnAsksUser = true`
- **THEN** CTO's delegation thread resolves to `runtimeStatus = "delegation_waiting"` with `needsReply = false`, CTO reports `needsReplyThreadCount = 0` and `delegationWaitingCount = 1`, CTO is excluded from user-facing `needsReplyBotCount` and `getBotInbox().needsInput`, and COO reports `blockedByCalleeCount = 1`

#### Scenario: Multi-hop delegation chain does not double-count caller blockers

- **WHEN** COO delegates to CTO (`depth = 1`), CTO delegates to OPS (`depth = 2`), and OPS pauses for input or permission
- **THEN** OPS reports `needsReplyThreadCount = 0`, CTO reports `blockedByCalleeCount = 1` and `needsReplyThreadCount = 0`, and COO reports `blockedByCalleeCount = 1` (counting only its direct outbound blocked delegation rather than both hops)

### Requirement: Graph Read-Cursor Integration and Status Priority

`BotGraphService` SHALL evaluate `unread` and unacknowledged `asks_user` states in batch against `bot_thread_reads` using the viewer's reader key (and `bot.ownerMemberId` for private room presence summaries), with zero DB schema changes. Bot node status SHALL follow the priority order `waiting_permission > running > needs_input > error > delegation_waiting > unread > idle` after `pausedByGuardrail`.

#### Scenario: Mixed thread states obey canonical priority order

- **WHEN** a Bot has one `running` thread, one human `needs_input` thread, and one human `unread` thread simultaneously (and no pending permissions)
- **THEN** `BotGraphService` resolves the Bot's aggregate status to `running` while preserving `needsReplyThreadCount = 1` and `unreadThreadCount = 1`
- **AND** if a pending permission arrives on any thread, the aggregate status immediately elevates to `waiting_permission`

### Requirement: Root Thread Summary Excludes Delegation Threads

`commandCenterSummary.rootThreads` (`total`, `settled`, `needsReply`, `active`) SHALL exclude every thread with `kind === "delegation"` while preserving the invariant `total === settled + needsReply + active`.

#### Scenario: Delegation threads are excluded from commandCenterSummary.rootThreads

- **WHEN** a Bot has 1 active human thread (`needsReply = true`) and 2 active `kind === "delegation"` threads (1 `delegation_waiting`, 1 `running`)
- **THEN** `commandCenterSummary.rootThreads` reports `{ total: 1, settled: 0, needsReply: 1, active: 0 }`

### Requirement: Sidebar Permission vs User-Reply Split With Backward Compatibility

`SidebarAgentStatus`, `SidebarStatusBucket`, and `SidebarStatusFacetSchema` SHALL separate `waiting_permission` (**待审批**) from `needs_input` (**待你回复**) without bumping `settings.version` or breaking historical `SavedSidebarView` records or older host snapshots.

#### Scenario: Sidebar distinguishes permission approval from user reply

- **WHEN** Workspace A has an agent with `attentionReason = "permission"` (or `triage.permissionCount > 0`) and Workspace B has an agent with `attentionReason = "question"` (or `triage.questionCount > 0`)
- **THEN** Workspace A resolves to `agentStatus = "waiting_permission"` and status bucket `"waiting_permission"` (**待审批**), while Workspace B resolves to `agentStatus = "needs_input"` and status bucket `"needs_input"` (**待你回复**)
- **AND** an existing `SavedSidebarView` containing `facets.statuses = ["needs_input"]` continues to parse and filter without migration

### Requirement: Unified Five-Set Bilingual Status Labels

All plugin UI views and both `client/locales/zh-CN.json` and `client/locales/en.json` SHALL standardize the five runtime status families (`待审批`, `待你回复`, `待查看`, caller `下游待处理` / callee `等上游确认`, and `等待中`) without altering unrelated task-settlement (`pending_confirm`) or evolution-proposal confirmation labels.

#### Scenario: Bilingual locale keys stay complete and free of legacy status drift

- **WHEN** the i18n invariant suite runs against `client/locales/zh-CN.json` and `client/locales/en.json`
- **THEN** `waiting_permission` maps to `待审批` / `Needs approval`, user-facing `needs_input` maps to `待你回复` / `Needs your reply`, `unread` maps to `待查看` / `Unread`, `delegation_waiting` maps to `下游待处理` / `Downstream pending` (caller) and `等上游确认` / `Awaiting upstream` (callee), and `bot_tasks.waiting` maps to `等待中` / `Waiting` with zero missing keys between locales
