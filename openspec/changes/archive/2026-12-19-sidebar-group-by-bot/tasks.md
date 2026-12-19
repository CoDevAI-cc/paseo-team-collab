# Tasks: Sidebar Group & Filter by Dispatched Bot

## Commit 1 — OpenSpec Proposal & Spec

- [x] Create `openspec/changes/sidebar-group-by-bot/{proposal,design,tasks}.md` and `specs/sidebar-bot-grouping/spec.md`.

## Commit 2 — Shared Model, Facets, and Detail View

- [x] Add `TEAM_COLLAB_DISPATCHED_BOT_META_KEY`, schema, parser, and `SidebarGroupBySchema` `"bot"` (`version: 1`) in `shared/settings.ts`.
- [x] Add Bot catalog/summary RPC schemas, backward-compatible `botIds` facet defaults, and `CrossHostCollaborationPayloadSchema.dispatchedBot` in `shared/contracts.ts`.
- [x] Add `resolveWorkspaceBotAttribution`, `groupBy: "bot"` (`dispatched_bot` / `manual_no_bot`), unified `quickFilter: "bot"`, and search tokens in `shared/sidebar-model.ts`.
- [x] Extend `shared/faceted-filters.ts` to 6 dimensions (`botIds`) and add dispatched Bot row in `shared/workspace-detail-model.ts`.
- [x] Update unit tests (`settings-schema`, `sidebar-model`, `faceted-filters`, `workspace-detail-model`) and pass `npm run check:fast`.

## Commit 3 — Server Metadata, SQLite Aggregation, Tombstones, and RPC Wiring

- [x] Add `bot_tombstones` table and `workspace_id` indexes + `queryWorkspaceBotActivity` (covering `COALESCE(workspace_id, target_id)` and `kind = 'agent'`) in `server/bot-memory.ts`.
- [x] Capture bot snapshot into `bot_tombstones` on `BotRuntime.deleteBot` and clear on `createBot` in `server/bot-runtime.ts`.
- [x] Add write-once `ensureWorkspaceDispatchedBotMetadata` and fail-closed `buildWorkspaceBotBriefs` in `server/bot-task-service.ts`.
- [x] Write `team-collab.dispatched-bot` in `server/bot-tools.ts` (`bot_create_workspace`, `bot_dispatch_agent`, `bot_handoff_workspace`) without touching `team-collab.owner`.
- [x] Wire `workspaceBots` / `botCatalog` in `server/triage-monitor.ts`, `index.server.ts`, `server/saved-views-store.ts`, `server/cross-host-handoff.ts`, and `server/attribution-guard.ts`.
- [x] Update unit tests (`bot-tasks-service`, `bots-phase2-tools-skills`, `cross-host-contracts`, `faceted-filters`) and pass checks.

## Commit 4 — Client UI, i18n, Preview, Screenshots, and Docs

- [x] Wire `actorMemberId` snapshot forwarding, `snapshotRequestSeq` guard, and partial `workspaceBots` merge across `index.client.tsx`, `client/host-registry.ts`, `client/federated-observability.ts`, and `client/remote-workspaces.ts` (immediate refresh on `actingMemberId` switch).
- [x] Add `"bot"` group option, section titles/icons, and Saved View `botIds` replay in `client/web.ts` and `client/sidebar-view.tsx` (zero changes to `<BotDock />`).
- [x] Add 6th `Bot` facet section and removable chips in `client/sidebar-filter-sheet.tsx`; add compact Bot / `+N` badges in `client/sidebar-row.tsx`.
- [x] Update `client/locales/{en,zh-CN}.json`, `preview/{showcase.ts,host.tsx,main.tsx}`, `scripts/capture-screenshots.mjs`, `docs/guide*.md`, `README*.md`, and `OVERVIEW*.md`.
- [x] Update client tests (`sidebar-row`, `remote-workspaces`, `host-registry`) and pass `npm run check:agent` and `npm run preview:verify`.

## R1 Review Hardening

- [x] **HIGH-1**: Fail-closed `isMetaBotVisibleToActor`, authoritative `catalogKnown` gating in `resolveWorkspaceBotAttribution`, and `metadataOnly` tombstone check in `buildWorkspaceBotBriefs` with regression tests.
- [x] **HIGH-2**: Strict `latestSnapshotActorKey` match and `FederatedTriageResult.readerMemberId` isolation via `extractActorScopedHostBotMaps`, plus `canUseSinceRevision` guard on `unchanged: true`, with regression tests.
- [x] **HIGH-3**: Remove `requesterKind === "member"` fallback inference in `buildWorkspaceBotBriefs` and update fail-closed regression test.
- [x] **MEDIUM-1**: Indexed 3-branch `UNION ALL` CTE + 400-ID batching in `queryWorkspaceBotActivity` / `listBotTombstones`, with `EXPLAIN QUERY PLAN` and 1,200-ID batch test.
- [x] **MEDIUM-2**: Unify `bot:__system_bot__` section title to `t("sidebarView.groupBot")` in `client/sidebar-view.tsx`.
- [x] **MEDIUM-3**: Add cross-host export → import E2E test for `team-collab.dispatched-bot` preservation without polluting `team-collab.owner` in `tests/cross-host-handoff.test.ts`.
- [x] **LOW-1**: Unify deleted-bot `groupBotDeletedSuffix` (`{{name}} (deleted)` / `{{name}}（已删除）`) across locales, `sidebar-view.tsx`, and `sidebar-filter-sheet.tsx` options + `SavedViewsQuickBar` chips.
- [x] **LOW-2**: Sync `openspec/changes/sidebar-group-by-bot/tasks.md` checkboxes with delivered state.
