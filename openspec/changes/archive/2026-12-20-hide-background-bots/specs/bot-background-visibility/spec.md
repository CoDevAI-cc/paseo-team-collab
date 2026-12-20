# Spec Delta: bot-background-visibility

## Purpose

Allow Team Bots to be marked as background-only (`hidden: true`) so they stay out of foreground chat entry points while keeping all backend execution, alerting, delegation, evolution, and task aggregation unchanged.

## ADDED Requirements

### Requirement: Hidden Bot Presentational Contract and Primary Bot Protection

`BotDefinition` SHALL persist `hidden: boolean` (default `false`, `.catch(false)`), and `createBot`/`updateBot` RPCs SHALL accept optional `hidden`. `updateBot` omitting `hidden` SHALL preserve the existing value. A primary personal bot (`scope === "personal" && isPrimaryPersonalBot === true`) SHALL always coerce `hidden` to `false` on create, update, and claim.

#### Scenario: Legacy bot record defaults to visible

- **WHEN** a persisted `bots-registry.json` record lacks the `hidden` field
- **THEN** `BotDefinitionSchema` parses it as `hidden: false` without bumping settings `version: 1`

#### Scenario: Primary personal bot cannot be hidden

- **WHEN** a caller calls `createBot`, `updateBot`, or `ensurePrimaryBot` with `isPrimaryPersonalBot: true` and `hidden: true`
- **THEN** the persisted bot has `hidden: false`

### Requirement: Backend Execution, Alerts, and Delegation Remain Unfiltered

`listBots`, `getBotInbox`, `getBotTaskSummaryCountsMap`, scheduler ticks, event subscriptions, `team_bot_list`, `team_bot_delegate`, and `getTopology` SHALL NOT exclude bots with `hidden: true`. `team_bot_list` SHALL expose `hidden: boolean` on every returned bot item.

#### Scenario: Hidden bot schedule and alerts remain active

- **WHEN** a bot with `hidden: true` has an enabled schedule, an active task, a pending evolution proposal, and a `waiting_permission` thread
- **THEN** `scheduler.tick` queues the schedule run normally, `listBots` includes its `activeTaskCount`, and `getBotInbox` includes its pending evolution proposal and `needsInput` entry

### Requirement: Foreground Entry Filtering via Shared Visibility Helpers

Client foreground entries SHALL use `isBotFrontstageVisible` and `partitionBotsByVisibility` from `shared/bots.ts`. `BotDock` SHALL hide hidden bots by default while retaining full `summaries` for alert pills, delegated counts, and primary selection. `AgentBotComposerItem` and `/bot` SHALL exclude hidden bots; `team-collab-open-bots` SHALL prefer the first visible bot and fall back to the first hidden bot when all are hidden; `AgentBotsPanel` SHALL remain unfiltered.

#### Scenario: Dock keeps alert badges while hiding background bot from frontstage tiles

- **WHEN** a visible bot and a hidden bot with alerts are returned by `listBots`
- **THEN** `BotDock` omits the hidden bot from frontstage tiles by default while counting its alerts in header pills

### Requirement: Background Bot Reveal, Management, and Recovery UI

`BotDock` SHALL expose a menu toggle persisted in `botWorkbenchUi.showHiddenBots` that reveals hidden bots inside a collapsible Background Bots group at the tail. `BotEditorModal` SHALL provide a `hidden` toggle disabled for primary personal bots, `BotWorkbenchScreen` SHALL render a Background banner with `Show in foreground` recovery (`hidden: false`) for editors, and `BotTopologyView` and `BotGraphDetailDrawer` SHALL retain hidden bots with a Background badge.

#### Scenario: User reveals hidden bot in Dock and restores it from Workbench

- **WHEN** a user enables `Show hidden bots` in the `BotDock` menu, opens the hidden bot from the Background Bots group, and clicks `Show in foreground`
- **THEN** `showHiddenBots: true` persists across remounts and Workbench invokes `updateBot({ hidden: false })`
