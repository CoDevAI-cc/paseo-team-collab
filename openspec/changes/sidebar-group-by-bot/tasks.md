# Tasks: Sidebar Group & Filter by Dispatched Bot

## Commit 1 — OpenSpec Proposal & Spec

- [x] Create `openspec/changes/sidebar-group-by-bot/{proposal,design,tasks}.md` and `specs/sidebar-bot-grouping/spec.md`.

## Commit 2 — Shared Model, Facets, and Detail View

- [ ] Add `TEAM_COLLAB_DISPATCHED_BOT_META_KEY`, schema, parser, and `SidebarGroupBySchema` `"bot"` (`version: 1`) in `shared/settings.ts`.
- [ ] Add Bot catalog/summary RPC schemas, backward-compatible `botIds` facet defaults, and `CrossHostCollaborationPayloadSchema.dispatchedBot` in `shared/contracts.ts`.
- [ ] Add `resolveWorkspaceBotAttribution`, `groupBy: "bot"` (`dispatched_bot` / `manual_no_bot`), unified `quickFilter: "bot"`, and search tokens in `shared/sidebar-model.ts`.
- [ ] Extend `shared/faceted-filters.ts` to 6 dimensions (`botIds`) and add dispatched Bot row in `shared/workspace-detail-model.ts`.
- [ ] Update unit tests (`settings-schema`, `sidebar-model`, `faceted-filters`, `workspace-detail-model`) and pass `npm run check:fast`.

## Commit 3 — Server Metadata, SQLite Aggregation, Tombstones, and RPC Wiring

- [ ] Add `bot_tombstones` table and `workspace_id` indexes + `queryWorkspaceBotActivity` (covering `COALESCE(workspace_id, target_id)` and `kind = 'agent'`) in `server/bot-memory.ts`.
- [ ] Capture bot snapshot into `bot_tombstones` on `BotRuntime.deleteBot` and clear on `createBot` in `server/bot-runtime.ts`.
- [ ] Add write-once `ensureWorkspaceDispatchedBotMetadata` and fail-closed `buildWorkspaceBotBriefs` in `server/bot-task-service.ts`.
- [ ] Write `team-collab.dispatched-bot` in `server/bot-tools.ts` (`bot_create_workspace`, `bot_dispatch_agent`, `bot_handoff_workspace`) without touching `team-collab.owner`.
- [ ] Wire `workspaceBots` / `botCatalog` in `server/triage-monitor.ts`, `index.server.ts`, `server/saved-views-store.ts`, `server/cross-host-handoff.ts`, and `server/attribution-guard.ts`.
- [ ] Update unit tests (`bot-tasks-service`, `bots-phase2-tools-skills`, `cross-host-handoff`, `faceted-filters`) and pass `npm run check:fast`.

## Commit 4 — Client UI, i18n, Preview, Screenshots, and Docs

- [ ] Wire `actorMemberId` snapshot forwarding, `snapshotRequestSeq` guard, and partial `workspaceBots` merge across `index.client.tsx`, `client/host-registry.ts`, `client/federated-observability.ts`, and `client/remote-workspaces.ts` (immediate refresh on `actingMemberId` switch).
- [ ] Add `"bot"` group option, section titles/icons, and Saved View `botIds` replay in `client/web.ts` and `client/sidebar-view.tsx` (zero changes to `<BotDock />`).
- [ ] Add 6th `Bot` facet section and removable chips in `client/sidebar-filter-sheet.tsx`; add compact Bot / `+N` badges in `client/sidebar-row.tsx`.
- [ ] Update `client/locales/{en,zh-CN}.json`, `preview/{showcase.ts,host.tsx,main.tsx}`, `scripts/capture-screenshots.mjs`, `docs/guide*.md`, `README*.md`, and `OVERVIEW*.md`.
- [ ] Update client tests (`sidebar-row`, `remote-workspaces`, `host-registry`) and pass `npm run check:agent` and `npm run preview:verify`.
