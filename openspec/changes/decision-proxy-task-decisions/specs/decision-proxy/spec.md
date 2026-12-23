# Spec Delta: decision-proxy

## Purpose

Add a fail-closed Decision Proxy foundation with isolated SQLite persistence, immutable risk-tier escalation rules, Unicode-bounded decision records, Shadow Mode delegation hooking, L2 quiet-hours deferral, Owner-shared precedents, task summary projection, and compact audit events.

## ADDED Requirements

### Requirement: Isolated Persistence and Zero Execution Table Pollution

The system SHALL store decisions and precedents strictly inside `bots/bots.sqlite` (`bot_task_decisions` and `decision_precedents` tables) with schema version 14 incremental migration. When a decision has a non-null `taskId`, the store SHALL insert a `decision_recorded` row into `bot_task_events` inside the same `BEGIN IMMEDIATE` transaction, and SHALL NOT insert or modify rows in `bot_task_links` or `bot_task_deliverables`.

#### Scenario: Inserting a task decision preserves execution tables

- **WHEN** `insertTaskDecision` saves a decision linked to an existing `taskId`
- **THEN** `bot_task_decisions` stores the decision, `bot_task_events` records `decision_recorded` atomically, `bot_task_links` and `bot_task_deliverables` remain unchanged, and `deriveBotTaskExecutorKind` and `driftState` are unaffected

### Requirement: Three-Tier Hard Risk Rules and Physical Non-Downgrade

`evaluateHardRiskRules` SHALL short-circuit in `L3 -> L2 -> L1` order using ReDoS-safe string and token matching with no dynamic `RegExp`. `ruleRisk` SHALL equal `max(hardRuleRisk, precedentRiskFloor)`. The evaluator model SHALL never be invoked for `L3`, and `finalRisk` SHALL equal `max(ruleRisk, model.riskTier)` with irreversible rollback cost promoted to `L3` and low confidence or non-low rollback cost promoted out of `L1`.

#### Scenario: L3 rule short-circuits before evaluator invocation

- **WHEN** an escalation hits destructive Git/release, secrets/permissions, paid/legal/public, destructive schema, guardrail violation, or `rollbackCost: "irreversible"`
- **THEN** `DecisionProxyService` records `riskTier: "L3"` and `status: "escalated_human"` without creating an ephemeral evaluator agent

#### Scenario: Model cannot downgrade rule or precedent risk floor

- **WHEN** `ruleRisk` is `"L2"` (or a matched precedent has `riskFloor: "L2"`) and the evaluator model outputs `riskTier: "L1"`
- **THEN** the persisted decision stores `riskTier: "L2"`

#### Scenario: Low confidence and non-low rollback cost promote L1 decisions

- **WHEN** an `L1` model result has confidence below `0.85` (or below `0.75`) or rollback cost above `"low"`
- **THEN** confidence `< 0.85` promotes to `L2`, confidence `< 0.75` promotes to `L3` (`escalated_human`), and `medium`/`high` rollback cost promotes to `L2`

### Requirement: Dual Unicode Code-Point Limits and Secret Redaction

All persisted decision text fields SHALL be redacted with `redactSecrets`, whitespace-collapsed, truncated by Unicode code points via `truncateCodePoints`, and validated by Zod code-point refinements (`topic <= 24`, `conclusion <= 30`, `rationale <= 40`, `overrideChoice <= 30`, `overrideNote <= 120`, and `options <= 4` items each `<= 40` code points).

#### Scenario: Surrogate-pair emoji and secrets are safely truncated and redacted

- **WHEN** a decision contains API secrets and Chinese/emoji text exceeding the field limit
- **THEN** secrets are replaced with redaction placeholders and the stored Unicode code-point length never exceeds the schema limit

### Requirement: Fail-Closed Fallback to Human

On missing precedent, top-weight conflict, 15s timeout, JSON/Schema parse failure, or runtime error, `DecisionProxyService` SHALL record `status: "escalated_human"`, `decidedBy: "human"`, and `fallbackToHuman: true` with the corresponding `fallback.*` hit, and SHALL archive any temporary agent and workspace in `finally`.

#### Scenario: Missing or conflicting precedents skip model invocation

- **WHEN** no active precedent matches or top-weight matched precedents disagree on `preferredChoice`
- **THEN** no evaluator agent is created and the decision records `fallback.no_precedent` or `fallback.precedent_conflict`

#### Scenario: Evaluator timeout falls back cleanly and archives temp agent

- **WHEN** the ephemeral evaluator agent exceeds the configured timeout
- **THEN** the decision is saved as `escalated_human` with `fallback.eval_timeout`, the timeout timer is cleared, and the temporary agent and workspace are archived

#### Scenario: Parse or runtime errors fail closed

- **WHEN** the evaluator returns invalid JSON, fails schema validation, or throws
- **THEN** the decision is saved as `escalated_human` with `fallback.eval_parse_error` or `fallback.eval_error`

### Requirement: Shadow Mode Passthrough and Internal Agent Isolation

In PR-1 Shadow Mode, `BotDelegationCoordinator` SHALL invoke `DecisionProxyService` inside a non-blocking `try/catch` for completed non-Plan-Gate escalations while preserving `verdict`, `summary`, notifications, `syncWaiters`, and terminal callbacks. Ephemeral evaluator agents SHALL carry `TEAM_COLLAB_INTERNAL_META_KEY = "decision-proxy"` and cwd `bots/_decision-proxy`, and all 8 `index.server.ts` hook guards SHALL skip them without changing `isInternalOptimizerAgentRecord`.

#### Scenario: Escalation notification and callback remain intact in Shadow Mode

- **WHEN** a delegation finishes with `verdict: "escalate_to_user"` (or `intent: "decision"` with `verdict: null`) and the proxy evaluates it as `shadow` or throws
- **THEN** `decidedBy` is `"human"`, the original escalation notification and terminal callback are still delivered, and no delegation depth is consumed

#### Scenario: Internal decision-proxy agent is isolated across server hooks

- **WHEN** an agent carries `TEAM_COLLAB_INTERNAL_META_KEY: "decision-proxy"` or cwd under `_decision-proxy`
- **THEN** `isInternalDecisionProxyAgentRecord`, `isInternalBotAgentRecord`, and `isInternalBotWorkspaceRecord` return `true`, `isInternalOptimizerAgentRecord` returns `false`, and server hooks skip it

### Requirement: L2 Cooldown and Quiet-Hours Pause-and-Defer

`computeDelayedCommitAfterIso` SHALL default to a 15-minute cooldown and reuse `isWithinQuietHours`. Minutes falling inside configured `quietHours` (including cross-midnight windows and explicit IANA timezones) SHALL pause the cooldown countdown and defer completion to the first minute outside `quietHours`.

#### Scenario: Cross-midnight quiet hours pause and defer remaining cooldown

- **WHEN** a 15-minute cooldown starts 5 minutes before a `23:00`–`07:00` quiet-hours window
- **THEN** 5 minutes elapse before `23:00`, the timer pauses overnight, and `commitAfter` lands at `07:10`

### Requirement: Owner-Shared Precedents and Override Escalation

Precedents SHALL default to `owner` scope with lowercase-normalized `owner_member_id`, enabling reuse across multiple bots owned by the same member while isolating different owners. Override precedents SHALL default to weight `3.0`. A recent override within 30 days for the same owner and domain SHALL elevate `evaluateHardRiskRules` to at least `L2`.

#### Scenario: Precedents share across same-owner bots and isolate across owners

- **WHEN** owner `alice` creates an active precedent used by `bot-a` and `bot-b` while owner `bob` runs `bot-c`
- **THEN** `bot-a` and `bot-b` match `alice`'s precedent and `bot-c` does not

### Requirement: Batch Task Projection and Compact Audit Events

`BotTaskService.hydrateTaskRecords` SHALL load `autoDecisionSummary` in a single batch query without N+1 queries and attach it only when `total > 0`. `getTaskForMember` and `getTaskForBotTool` SHALL include `decisions` (default limit 20). Each evaluation SHALL record a `usage.sqlite` `audit_events` row with `category: "decision_proxy"` and valid compact JSON `detail` within 500 Unicode code points containing `decidedBy`, `decisionId`, `taskId`, `riskTier`, and `proxyMode`.

#### Scenario: Compact audit event preserves mandatory keys under 500 code points

- **WHEN** a decision evaluation completes with multiple rule hits and long identifiers
- **THEN** the recorded `audit_events` row has `category: "decision_proxy"`, valid JSON `detail` with code-point length <= 500, and includes `decidedBy`, `decisionId`, `taskId`, `riskTier`, and `proxyMode`
