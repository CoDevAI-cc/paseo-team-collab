# Spec Delta: bot-self-evolution

## Purpose

Formalize the 7-layer Team Bot cognitive asset boundaries, add `user_override` (`USER.md`) evolution proposals while keeping shared profiles human-owned, upgrade periodic learning to v4 with deterministic routing and positive `knowledge` triggers, preserve user-controlled schedule state, and add a pure-frontend one-line Bot creation draft generator.

## ADDED Requirements

### Requirement: `user_override` Evolution Target and Shared Profile Protection

`BotEvolutionTargetSchema` SHALL include `"soul"`, `"agents"`, `"user_override"`, `"private_skill"`, and `"knowledge"` without bumping settings `version: 1`. `bot_propose_evolution`, SQLite proposal deserialization (`parseEvolutionTarget`), `resolveEvolutionProposal`, `resolveEvolutionInspectorTab`, Inbox tags, proposal cards, Workbench counters, and Inspector `setup` -> `profile` sub-tab SHALL handle `"user_override"` exhaustively. Shared profiles (`profiles/members/*`, `profiles/teams/*`) SHALL remain human-owned and refused by `bot_propose_evolution`.

#### Scenario: Propose and accept a `user_override` evolution proposal

- **WHEN** a bot submits `bot_propose_evolution` with `target: "user_override"` and a human accepts it
- **THEN** SQLite persists and returns `target: "user_override"`, `resolveEvolutionProposal` writes `<bot>/USER.md` via `writeUserOverride`, and the proposal is marked `accepted`

#### Scenario: Shared profile path refusal and no-op/dedupe/reject behavior

- **WHEN** a bot submits `user_override` matching current `USER.md`, repeating an identical pending proposal, targeting `profiles/members/<id>.md`, or has a proposal rejected
- **THEN** matching content returns a no-op error, duplicate pending returns `{ ok: true, deduplicated: true }`, `profiles/` is hard-refused, and rejection appends `Avoid user_override proposal "..."` to `memory/anti-preferences.md`

#### Scenario: UI routes `user_override` to Setup Profile sub-tab

- **WHEN** a pending `user_override` proposal exists for a bot
- **THEN** `resolveEvolutionInspectorTab("user_override")` returns `"setup"`, `pendingSetupCount` includes it, the `Profile` sub-tab chip shows its pending count, the proposal card renders inside `setup` -> `profile`, and `BotInboxSheet` displays the `USER.md` tag

### Requirement: Learning Prompt v4, Routing Order, `knowledge` Positive Triggers, and Guardrails

`BOT_LEARNING_PROMPT_VERSION` SHALL be `4`. `buildDefaultLearningSchedule` step 5 SHALL specify the 7-step routing order, one-line definitions for all 7 layers, and 3 positive triggers for `target='knowledge'`. `isLegacyDefaultLearningPrompt` SHALL return `true` for unmodified v1, v2, and v3 default prompts and `false` for v4+ or custom prompts. Runtime guardrails SHALL explicitly protect `private USER.md` and forbid proposing shared profiles.

#### Scenario: Legacy v3 default prompt refreshes to v4 while preserving schedule settings

- **WHEN** `refreshLegacyLearningSchedules()` or scheduler execution runs on a bot with an unmodified v3 default `periodic-learning` prompt and `enabled: false`
- **THEN** the prompt upgrades to v4 while preserving `enabled: false`, `cronExpr`, `quietHours`, `threadMode`, and `name`, and custom prompts remain untouched

### Requirement: Preserve User-Controlled `periodic-learning` Schedule State

The runtime SHALL NOT auto-enable a disabled `periodic-learning` schedule and SHALL NOT silently inject `periodic-learning` into bots whose `schedules` omit it.

#### Scenario: Omitted schedules on `updateBot` and empty schedule lists remain unchanged

- **WHEN** `updateBot` omits `schedules` on a bot with `periodic-learning` disabled, or `refreshLegacyLearningSchedules()` runs on a bot with `schedules: []`
- **THEN** the disabled schedule remains `enabled: false` and the empty `schedules` array remains empty

### Requirement: Pure-Frontend One-Line Bot Creation MVP

In create mode (`!isEditing`), when `targetHostEntry.optimizeText` is available, `BotEditorModal` SHALL render a one-line description input and generate button above `SOUL.md`. Triggering generation SHALL call `optimizeText` concurrently via `Promise.allSettled` for `fieldKind: "bot_soul"` and `fieldKind: "bot_agents"` with `currentText: ""`, display an `AI Draft` badge for each generated field, preserve existing `AgentTextAssist` controls, auto-expand the `AGENTS.md` editor on success, toast failures without clobbering prior content, and guard against stale async responses.

#### Scenario: Concurrent one-line draft generation updates SOUL and AGENTS without auto-creating

- **WHEN** a user enters a one-line description in create mode and triggers generation
- **THEN** `optimizeText` is called twice (`bot_soul`, `bot_agents`), both drafts populate with `AI Draft` badges, `AGENTS.md` expands, and `createBot` is not called

#### Scenario: Partial failure preserves existing draft and reports error

- **WHEN** `bot_soul` succeeds and `bot_agents` fails
- **THEN** `SOUL.md` updates with its `AI Draft` badge, `AGENTS.md` keeps its prior value without a badge, and an error toast reports the failure
