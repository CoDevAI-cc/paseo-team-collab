# sidebar-bot-grouping Specification

## Purpose

Enable grouping, 6-dimensional faceted filtering, search, unified `quickFilter: "bot"`, and Saved Views compatibility for Team Collab sidebar workspaces attributed to dispatched Bots without altering `team-collab.owner` semantics or `<BotDock />` behavior.

## ADDED Requirements

### Requirement: Dispatched Bot Grouping Without Duplicate Rows

The sidebar SHALL support `groupBy: "bot"` with dedicated `SidebarGroupKind` values (`"dispatched_bot"` and `"manual_no_bot"`), rendering each workspace at most once using the 4-tier priority order (active agent → active task → initial dispatched Bot → `@system-bot` fallback → manual/no-bot fallback).

#### Scenario: Active agent Bot supersedes initial dispatched Bot

- **WHEN** workspace `ws-1` was initially created by `bot-a` and currently has an active running agent dispatched by `bot-b`
- **THEN** `ws-1` appears once under `bot:bot-b`, lists `bot-a` in `otherBots`, and displays a compact `+1` indicator in `groupBy: "bot"` mode

#### Scenario: Completed tasks fall back to initial dispatched Bot

- **WHEN** all tasks/agents linked to `bot-b` on `ws-1` are `done`, `cancelled`, `closed`, or `archived`
- **THEN** `ws-1` reverts to primary group `bot:bot-a`

#### Scenario: Legacy workspace without metadata is recovered from SQLite links

- **WHEN** a workspace lacks `team-collab.dispatched-bot` metadata but has historical `bot_task_links` (`kind = 'workspace'` with null `workspace_id`, or `kind = 'agent'` resolved via `liveMap`)
- **THEN** `queryWorkspaceBotActivity` and `buildWorkspaceBotBriefs` recover its participating Bots and assign the earliest seen Bot as initial

### Requirement: Independent `team-collab.dispatched-bot` Write-Once Metadata

`bot_create_workspace`, `bot_dispatch_agent`, `bot_handoff_workspace`, and native `agent.create.after` capture SHALL write `team-collab.dispatched-bot` only when absent, MUST preserve `team-collab.owner` unchanged, and MUST propagate the key across cross-host handoffs. `bot_assign_workspace` MUST NOT write this key.

#### Scenario: Second Bot dispatch does not overwrite initial Bot anchor

- **WHEN** `bot-a` creates workspace `ws-2` and `bot-b` subsequently dispatches an agent into `ws-2`
- **THEN** `metadata["team-collab.dispatched-bot"].botId` remains `"bot-a"` while `bots.sqlite` tracks both `bot-a` and `bot-b`

### Requirement: 6-Dimensional Faceted Filters, Unified Quick Filter, and Saved Views Compatibility

`SidebarFacetFilters` SHALL include `botIds` (OR within dimension, AND across dimensions, matching any participating Bot plus `__system_bot__` and `__manual__`). `quickFilter: "bot"` SHALL match workspaces owned by `@system-bot` OR associated with any visible dispatched Bot. Legacy Saved Views JSON missing `facets.botIds` MUST parse with `botIds: []`.

#### Scenario: Multi-bot workspace matches each participating Bot facet

- **WHEN** `ws-1` has primary `bot-b` and secondary `bot-a`
- **THEN** filtering by `botIds: ["bot-a"]` or `botIds: ["bot-b"]` both match `ws-1` and `computeFacetCounts` counts `ws-1` under both Bots

#### Scenario: Legacy Saved View missing `botIds` loads cleanly

- **WHEN** `SavedViewsStore` reads a `saved-views.json` entry whose `facets` omits `botIds`
- **THEN** the parsed view defaults `facets.botIds` to `[]` and subsequent cached `list()` calls preserve `botIds`

### Requirement: Fail-Closed Privacy for Private and Deleted Bots

Private personal Bots and deleted Bots whose visibility cannot be proven for `actorMemberId` MUST be excluded from server snapshots, triage payloads, client attribution, facet counts, and `quickFilter: "bot"` counts. Switching `actingMemberId` SHALL trigger immediate refresh without waiting for the 30s poll interval and reject stale out-of-order responses.

#### Scenario: Deleted personal Bot is hidden from teammates

- **WHEN** Alice deletes her personal Bot `alice-helper` (leaving soft-cancelled tasks linked to a shared workspace) and Bob queries the sidebar snapshot
- **THEN** `bot_tombstones` authorizes Alice to see `alice-helper (Deleted)` while Bob receives no entry for `alice-helper`

#### Scenario: Unprovable deleted Bot fails closed

- **WHEN** a deleted `botId` has neither a tombstone nor valid `botScope` metadata proving visibility for `actorMemberId`
- **THEN** `buildWorkspaceBotBriefs` filters out that Bot entry instead of returning `isDeleted: true`

### Requirement: Narrow-Sidebar Density Safety and Non-Regression

Inline Bot badges SHALL hide primary Bot name in `groupBy: "bot"` (showing only `+N` when multiple Bots participate), hide completely in `compact` density when `groupBy !== "bot"`, stay `fontSize >= 10`, and never alter `<BotDock />` interactions.

#### Scenario: Narrow 280px sidebar displays compact `+N` without duplicating primary Bot name

- **WHEN** the sidebar renders at 280px width with `groupBy: "bot"` for a multi-bot workspace
- **THEN** the workspace row hides the primary Bot name (already in the group header), shows only a compact `+N` badge (`fontSize >= 10`), and leaves `<BotDock />` interactions unchanged
