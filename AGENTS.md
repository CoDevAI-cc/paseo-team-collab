# Team Collab & Bots: Agent Guide

**Team Collab & Bots** (`@paseo-plugin/team-collab`, plugin ID: `team-collab`) is a Paseo plugin for single-host and multi-host shared Paseo daemons. It combines persistent **Team Bots** (`BotDock`, `ThreadPicker`, `InboxSheet`, 5-Tab Workbench, multi-bot delegation, layered FTS5/Mem0 memory, skills, and budget guardrails) with human workspace ownership attribution, Git worktree credential isolation, unclaimed commit/push blocking, a federated SQLite usage and audit ledger, live triage, multi-team handoff and flow boards, and cross-host Git workspace handoff.

## Repository Layout

- `index.client.tsx` — Client plugin entry (`addSidebarView`, `addNewWorkspaceItem`, `addWorkspaceRowBadgeItem`, `addScreen`, `addSidebarFooterItem`, `addSettingsScreen`, `addTimelineRenderer`, `addWorkspacePanel`, `addFilePanel`, `addCommandCenterItem`, `addSlashCommand`, workspace/agent header buttons and unclaimed composer pills).
- `index.server.ts` — Daemon plugin entry (`registerSettings`, `handle` RPCs, lifecycle hooks for `workspace.create.*`, `workspace.archive.after`, `worktree.create.after`, `agent.create.*`, `agent.open.before`, `agent.permission.*`, `agent.turn.*`, `agent.close.after`, `agent.archive.after`).
- `client/` — React Native UI rendered by React Native Web on desktop/web and natively on iOS/Android. Browser-only DOM work belongs exclusively in `client/web.ts` gated by `Platform.OS === "web"`. Team Bots UI lives in `client/bot-*.tsx` and `client/agent-bot*.tsx`.
- `server/` — Node.js (`>=22.13.0`) daemon modules (Git worktree configurator, `secrets.json` store, `node:sqlite` usage/audit/handoff ledger, unified handoff executor in `server/handoff-executor.ts`, triage monitor, cross-host export/import coordinator, attribution guard, and Team Bots runtime/delegation/memory in `server/bot-*.ts`).
- `shared/` — Pure logic, Zod RPC contracts (`shared/contracts.ts`, `shared/bot-contracts.ts`), settings schemas (`shared/settings.ts`), Team Bots schemas/model picker (`shared/bots.ts`, `shared/bot-model-picker.ts`), sidebar/board models, turn classifiers, and secret redaction.
- `preview/` — Dev-only Vite + React Native Web showcase harness (`npm run preview`, fictional Acme Corp fixtures in `preview/showcase.ts`). Excluded from `package.json` `files`.
- `tests/` — Vitest suites, including global AST/UI/runtime/i18n/icon/font-size invariant guards (`tests/host-modules.test.ts`, `tests/paseo-runtime-invariants.test.ts`, `tests/client-entry.test.ts`, `tests/remote-workspaces.test.ts`, `tests/sidebar-ui-i18n.test.ts`) and shared test helpers (`tests/helpers/bot-fixtures.ts`, `tests/helpers/rnw-test-utils.ts`). Excluded from `package.json` `files`.
- `docs/` — End-user guides (`docs/guide.md`, `docs/guide.zh-CN.md`). Before designing or calling Paseo host, composer, icon, or provider APIs, read [docs/host-runtime-deltas.md](docs/host-runtime-deltas.md).
- `CODING_STANDARDS.md` — Review-only judgment checklist for `code-reviewer` (async races, atomic auth, explicit failures, preserving user state, UI visual orthogonality); excluded from `package.json` `files`.

## Verify Every Change

Use `npm run check:fast` during inner-loop iteration. For complete verification before completing a change, **agents should run `npm run check:agent`** (identical to CI `npm run check`, using Vitest's dot reporter to avoid verbose log truncation). Run `npm run preview:verify` whenever changing `client/` layout, badges, or theme styles.

```bash
npm run check:fast      # typecheck, oxlint --deny-warnings, format:check, fast Vitest subset
npm run check:agent     # default full agent gate (CI-equivalent + dot reporter)
npm run check           # verbose CI command
npm run format:changed  # format only modified/untracked files via oxfmt
npm run preview:verify  # 280px Dark/Light sidebar + Workbench real-browser check (0 console errors)
```

For quick targeted test runs, interactive preview, or local daemon reloads:

```bash
npm run test:agent -- <file>
npm run preview
paseo plugin ls
paseo plugin reload team-collab && paseo plugin logs team-collab | tail -n 40
paseo provider ls --json
```

## Paseo Plugin Constraints

1. **Module Folders & Host Imports**: Paseo bundles only `client/`, `server/`, `shared/`, `index.client.tsx`, and `index.server.ts` with no `node_modules` at runtime. Never import from `preview/`. Host module allowlists, relative `.js`/`.json` suffixes, no nested `<Pressable>`, `<Icon>` preview whitelist coverage, and `fontSize >= 10` are mechanically enforced by `tests/host-modules.test.ts`, `tests/sidebar-ui-i18n.test.ts`, and `tests/paseo-runtime-invariants.test.ts`.
2. **Settings Registration & Schema Compatibility**: Host-scoped `defineSettings` (`scope: "host"`) must be registered via `server.registerSettings(...)` in `index.server.ts`; device-scoped settings persist client-side only. `0.1.0` is the baseline with settings at `version: 1`: new persisted fields in `shared/settings.ts` must attach `.catch(<default>).default(<default>)`. Never bump `version` solely to add an enum value; only bump `version` with a `migrate` handler for structural breaking changes. Enforced by `tests/server-entry.test.ts` and `tests/settings-schema.test.ts`.
3. **RPC & Client Contribution IDs**: Every RPC contract in `shared/contracts.ts` must have a `server.handle(...)` in `index.server.ts` (RPC names allow dots: `/^[a-z][a-z0-9._-]*$/`), and paged workspace queries must stay `limit <= 200` (`tests/server-entry.test.ts`). By contrast, client `add*` UI contribution IDs (`addScreen`, `addSidebarView`, `addCommandCenterItem`, panels, badges, slash commands, timeline renderers, header/composer buttons, etc.) strictly forbid dots and underscores (`/^[a-z][a-z0-9-]*$/`; only `addAction`/`addKeybinding` accept dotted bare IDs) — any violation rolls back the entire client plugin UI registration silently (`tests/client-entry.test.ts`). All RPC and subscription contracts must be declared with `definePermittedRpc` / `definePermittedSubscription` (`shared/rpc-permissions.ts`) using only the 9 `PASEO_DAEMON_PERMISSIONS` values (`tests/paseo-0222-compat.test.ts`). In `index.server.ts`, resolve long-lived daemon, background, and managed bot-session APIs via `server.paseo ?? ctx.paseo` (`resolveServicePaseo`) so short-lived RPC `ctx.paseo` handles never overwrite `server.paseo` on Paseo `0.22.2+`.
4. **Multi-Host Single Sidebar Election**: Paseo loads the plugin once per connected host. `client/host-registry.ts` coordinates across hosts via `globalThis` (`placeTeamCollabSidebar`) so only one active sidebar view registers per UI window.
5. **React Native Mobile Safety & Reduced Motion**: Never emit CSS-only style values (`zIndex: "auto"`, `position: "sticky"` / `"fixed"`, `cursor`, `outline*`, `userSelect`, `boxShadow`) on native (`ios` / `android`) trees, keep DOM access and `onCompositionStart`/`onCompositionEnd` behind `Platform.OS === "web"`, and route shared animations through `client/motion.tsx` (preserving the `global` shim on Web for RNW `Animated.loop(...).stop()`). Enforced by `tests/native-styles.test.tsx` and `tests/motion.test.tsx`.

## Security, Privacy, and Releases

- **Sanitized Screenshots & Docs**: Capture README/marketplace screenshots strictly from `npm run preview` (`preview/showcase.ts` fictional Acme Corp data), never from real workspaces, private repos, or personal directories. Enforced by `tests/manifest-assets.test.ts`.
- **Versioning**: Package version (`package.json`), README version badges (`README.md`, `README.zh-CN.md`), and `vX.Y.Z` Git tags must match (`RELEASING.md`). Do not bump the package version unless preparing a release. For git-sourced plugins the Paseo Registry pin is manual: push the tag first, then request the review or re-pin in `getpaseo/plugins` with the `vX.Y.Z` ref, and verify with `npm run registry:check` (`RELEASING.md` §5).

## Pull Request Standards

Align PRs with the upstream Paseo standard (overrides any default `pr` skill template):

- **Title**: English Conventional Commits, `<= 72` chars, `<type>(<scope>): <imperative summary>` (`feat|fix|perf|refactor|test|docs|chore`; lowercase imperative verb, no trailing period, no CJK mixing, no em-dashes, no ad-hoc `[P0 Hotfix]` / `(re-open of #...)` tags). Recommended scopes: `bots`, `sidebar`, `workbench`, `tasks`, `handoff`, `gitea`, `hub`, `i18n`, `ci`, `release`. Optional `[series k/n]` is only for stacked PR series. Enforced by `.github/workflows/pr-title.yml`.
- **Body**: Follow [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) (`Linked issue`, `Type of change`, `Reasoning`, `Goals`, `Non-goals`, `QA`, `Checklist`). Never paste raw `# ...` code comments as top-level headings or dump internal session timelines (`tsk_*`, `agentId`) into the body; keep optional internal refs to one line under `Linked issue`. Enforced (along with PR title) by `.github/workflows/pr-title.yml`.
- **Scope & QA**: One focused change per PR (avoid oversized multi-topic PRs; follow Paseo's ~3,000 production-line ceiling guideline). Include actual command outputs in `QA` and sanitized `preview/showcase.ts` screenshots for UI changes.
