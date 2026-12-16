# Team Collab: Agent Guide

Team Collab (`@paseo-plugin/team-collab`) is a Paseo plugin for single-host and multi-host shared Paseo daemons. It adds workspace ownership attribution, Git worktree credential isolation, unclaimed commit/push blocking, a federated SQLite usage and audit ledger, live triage, multi-team handoff and flow boards, and cross-host Git workspace handoff.

## Repository Layout

- `index.client.tsx` — Client plugin entry (`addSidebarView`, `addNewWorkspaceItem`, `addWorkspaceRowBadgeItem`, `addScreen`, `addSidebarFooterItem`, `addSettingsScreen`, `addTimelineRenderer`, `addWorkspacePanel`, `addFilePanel`, `addCommandCenterItem`, `addSlashCommand`, workspace/agent header buttons and unclaimed composer pills).
- `index.server.ts` — Daemon plugin entry (`registerSettings`, `handle` RPCs, lifecycle hooks for `workspace.create.*`, `workspace.archive.after`, `worktree.create.after`, `agent.create.*`, `agent.open.before`, `agent.permission.*`, `agent.turn.*`, `agent.close.after`, `agent.archive.after`).
- `client/` — React Native UI rendered by React Native Web on desktop/web and natively on iOS/Android. Browser-only DOM work belongs exclusively in `client/web.ts` gated by `Platform.OS === "web"`. Team Bots UI lives in `client/bot-*.tsx` and `client/agent-bot*.tsx`.
- `server/` — Node.js (`>=22.13.0`) daemon modules (Git worktree configurator, `secrets.json` store, `node:sqlite` usage/audit/handoff ledger, triage monitor, cross-host export/import coordinator, attribution guard, and Team Bots runtime/delegation/memory in `server/bot-*.ts`).
- `shared/` — Pure logic, Zod RPC contracts (`shared/contracts.ts`, `shared/bot-contracts.ts`), settings schemas (`shared/settings.ts`), Team Bots schemas/model picker (`shared/bots.ts`, `shared/bot-model-picker.ts`), sidebar/board models, turn classifiers, and secret redaction.
- `preview/` — Dev-only Vite + React Native Web showcase harness (`npm run preview`, fictional Acme Corp fixtures in `preview/showcase.ts`). Excluded from `package.json` `files`.
- `tests/` — Vitest suites, including global AST/UI/i18n invariant guards (`tests/remote-workspaces.test.ts`, `tests/sidebar-ui-i18n.test.ts`) and typed Bot test builders (`tests/helpers/bot-fixtures.ts`). Excluded from `package.json` `files`.
- `docs/` — End-user guides (`docs/guide.md`, `docs/guide.zh-CN.md`). Read [docs/host-runtime-deltas.md](docs/host-runtime-deltas.md) when calling Paseo host APIs beyond `@getpaseo/plugin@0.18.x` types.
- `CODING_STANDARDS.md` — Review-only judgment checklist for `code-reviewer` (async races, atomic auth, explicit failures, preserving user state); excluded from `package.json` `files`.

## Verify Every Change

Use the fast inner loop during iteration, and run the full check suite (matching CI) before completing a change:

```bash
npm run check:fast   # typecheck, oxlint --deny-warnings, format:check, fast Vitest subset
npm run check        # full CI suite: typecheck, lint, format:check, npm test, preview build, pack:check
```

For quick agent-readable test output or interactive preview / local daemon reloads:

```bash
npm run test:agent
npx vite build --config preview/vite.config.ts
npm run preview
paseo plugin reload team-collab && paseo plugin logs team-collab
```

## Paseo Plugin Constraints

1. **Module Folders**: Paseo only bundles plugin modules under `client/`, `server/`, `shared/`, plus `index.client.tsx` and `index.server.ts`. Do not import runtime code from `preview/` or other folders into plugin entries.
2. **Host Modules Only**: Installed plugins have no `node_modules` at runtime. Source files under `client/`, `shared/`, and `index.client.tsx` may import only `react`, `react-native`, `zod`, `@tanstack/react-query`, `@getpaseo/plugin/*`, or relative plugin files (including type-only imports). Server modules may additionally use `node:*` built-ins. Enforced by `tests/host-modules.test.ts`.
3. **Host-Scoped Settings Registration**: Every host-scoped `defineSettings` definition (`scope: "host"`, e.g., `teamCollabSettings`) must be registered via `server.registerSettings(...)` in `index.server.ts`, or clients fail with `does not contribute RPC settings.*.read`. Device-scoped settings (`sidebarDevicePreferencesSettings`, `scope: "device"`) are persisted on the client only. Enforced by `tests/server-entry.test.ts`.
4. **Settings Schema Compatibility**: `0.1.0` is the baseline with settings at `version: 1`. When adding fields to persisted settings schemas in `shared/settings.ts`, attach `.catch(<default>).default(<default>)` so missing or unknown future values fall back gracefully without invalidating the whole document. Never bump `version` solely to add an enum value; only bump `version` with a `migrate` handler for structural breaking changes. Enforced by `tests/settings-schema.test.ts`.
5. **RPC Contract Rules**: Every RPC contract exported from `shared/contracts.ts` must have a handler registered via `server.handle(...)` in `index.server.ts` and match `/^[a-z][a-z0-9._-]*$/`. Paged workspace queries must stay within `limit <= 200`. Enforced by `tests/server-entry.test.ts`.
6. **Multi-Host Single Sidebar Election**: Paseo loads the plugin once per connected host. `client/host-registry.ts` coordinates across hosts via `globalThis` (`placeTeamCollabSidebar`) so only one active sidebar view is registered for the UI window.
7. **React Native Mobile Safety**: Never emit CSS-only style values (`zIndex: "auto"`, `position: "sticky"` / `"fixed"`, `width: "max-content"`, `cursor`, `outline*`, `userSelect`, `boxShadow`) on native (`ios` / `android`) trees. Wrap DOM access and Web-only event props (`onCompositionStart` / `onCompositionEnd`) behind `Platform.OS === "web"`. Enforced by `tests/native-styles.test.tsx`.
8. **Animations & Reduced Motion**: Shared animations go through `client/motion.tsx` (`useReduceMotion`, `useSharedLoop`, `TurningChevron`), respecting both Web `prefers-reduced-motion` and React Native `AccessibilityInfo.isReduceMotionEnabled`, and keeping the `global` shim on Web for RNW `Animated.loop(...).stop()`. Enforced by `tests/motion.test.tsx`.

## Security, Privacy, and Releases

- **Sanitized Screenshots & Docs**: Capture README/marketplace screenshots strictly from `npm run preview` (`preview/showcase.ts` fictional Acme Corp data), never from real workspaces, private repos, or personal directories. Enforced by `tests/manifest-assets.test.ts`.
- **Versioning**: Package version (`package.json`), README version badges (`README.md`, `README.zh-CN.md`), and `vX.Y.Z` Git tags must match (`RELEASING.md`). Do not bump the package version unless preparing a release. For git-sourced plugins the Paseo Registry pin is manual: push the tag first, then request the review or re-pin in `getpaseo/plugins` with the `vX.Y.Z` ref, and verify with `npm run registry:check` (`RELEASING.md` §5).
