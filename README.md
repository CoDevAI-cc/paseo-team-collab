[English](./README.md) | [简体中文](./README.zh-CN.md)

# Team Collab (`@paseo-plugin/team-collab`)

Team Collab is a team collaboration plugin for single-host and multi-host shared Paseo daemons. It provides workspace ownership attribution, Git worktree credential isolation, unclaimed commit/push blocking, federated live triage, multi-team workspace handoff and flow board views, cross-host workspace handoff, and a per-member SQLite usage and audit ledger.

## Core Capabilities

1. **Workspace Ownership and Worktree Enforcement**: Stores member or `system-bot` ownership in `team-collab.owner` metadata. When `enforceWorktreeOnCreate` is enabled, creating a workspace in a local Git main checkout with existing commits is converted into an isolated `worktree`, and child agents inherit the workspace owner.
2. **Git Worktree Credential Isolation and Environment Injection**: Enables `extensions.worktreeConfig` when binding a member to a worktree so identity and credential routing are scoped to that worktree without altering the main repository. On `agent.open.before`, injects `GIT_AUTHOR_*`, `GIT_COMMITTER_*`, `GH_TOKEN`, `GITEA_TOKEN`, `GITLAB_TOKEN`, and the per-member `tea` CLI shim `PATH`.
3. **Unclaimed Workspace Commit Protection**: When `blockUnclaimedGitCommitPush` is enabled, unclaimed workspaces and disallowed shared main checkouts append guard instructions to interactive sessions and deny `git commit`, `git push`, `gh pr create`, and `tea pr create` requests during `agent.permission.before`.
4. **SQLite Federated Usage Ledger and Redacted Summaries**: Uses Node.js built-in `node:sqlite` to record per-turn usage, daily rollups, stop-reason classification, and redacted result summaries. Distinguishes cumulative and per-turn reset providers, aggregates across connected hosts, alerts on daily budget thresholds, and exports CSV/JSON.
5. **Live Triage and In-Place Actions**: Tracks read watermarks, acknowledged issue fingerprints, and 1-hour snooze state per `(readerKey, agentId)`. Samples active sessions to detect `looping` and `stuck` issues, supports in-place approve/deny on eligible permission requests with inline confirmation for persistent grants and cross-member actions, and estimates Prompt Cache countdowns.
6. **Team Sidebar View and Safe Batch Archiving**: Registers a federated sidebar view via `addSidebarView` supporting grouping by member, host, project, PR status, or activity, five-dimensional faceted filtering, Saved Views, a link finder screen, and tiered validation for batch archiving.
7. **Multi-Team In-Place Handoff, Anchored Annotations, and Flow Board**: Supports handing workspaces to a specific member or a `@team:<slug>` pool, persists multi-hop `handoff_events` and section/file-anchored annotations, mirrors sanitized context to `.paseo/HANDOFF.md`, and projects all online workspaces onto a stage or team Flow Board.
8. **Cross-Host Git Workspace Handoff and Split-Brain Lock**: Transfers Git workspaces, handoff history, annotations, and agent carryover context via asynchronous jobs and chunked transfers (preferring top-level `PCH1` `Uint8Array` frames with Base64 fallback). Verifies repositories by normalized Remote URL and Root Commit SHA, locks migrated source workspaces with `team-collab.migrated-to`, and supports auto-archiving or manual force unlock.

## Prerequisites and Trust Boundary

- **Paseo**: `>= 0.17.3` (declared in `paseo-plugin.json`)
- **Node.js**: `>= 22.13.0` (required for flag-free built-in `node:sqlite` on the server side)

> **Trust boundary**: Paseo plugins are unsandboxed, trusted code. Running `paseo plugin install` grants trust to the repository: server code runs under the Paseo daemon OS user on the host, and client contributions run inside the Paseo App process.

## Installation

Repository URL: `https://github.com/CoDevAI-cc/paseo-team-collab`

This plugin has **zero third-party runtime dependencies** and only uses Paseo host modules and Node.js built-in modules. No `build` step is required at install time.

### 1. Install Directly from GitHub

```bash
paseo plugin install git:CoDevAI-cc/paseo-team-collab
```

To pin a specific branch or tag:

```bash
paseo plugin install git:CoDevAI-cc/paseo-team-collab --ref main
```

### 2. Install from a Local Clone (Development)

```bash
git clone https://github.com/CoDevAI-cc/paseo-team-collab.git
paseo plugin install /absolute/path/to/paseo-team-collab
```

After editing source files locally, reload the plugin instance:

```bash
paseo plugin reload team-collab
```

### 3. Enable and Verify Status

Ensure external plugins are enabled in the target daemon `config.json` (run `paseo reload` after editing):

```json
{
  "pluginsEnabled": true
}
```

Confirm the plugin reports `running`:

```bash
paseo plugin ls
```

## Entry Points and Daily Usage

- **Plugin Settings**: `Settings → Plugins → Team Collab` to manage the member roster, functional team slugs (such as `fe`, `be`, `qa`), Git/SSH credentials, retention days, daily budget limits, and policy toggles (`enforceWorktreeOnCreate`, `blockUnclaimedGitCommitPush`, `allowSharedLocalCheckoutCommit`).
- **Sidebar View**: Select the Team Collab sidebar view (`team-collab-workspaces`) under `Settings → Sidebar → Sidebar view`.
- **Workspace Slash Commands**:
  - `/iam [@member | clear]`: Claim the current workspace for a member, or pass `clear` / `none` to unassign it.
  - `/handoff [@member | @team:<slug>] [note]`: Hand off the current workspace to a member or team pool; invoke without arguments to open the Handoff Panel.
- **Workspace and File Panels**: Adds the workspace Handoff Panel (`team-collab-handoff`) and associates `HANDOFF.md` with the file panel (`team-collab-handoff-file`).
- **Command Center Shortcuts**:
  - `team-collab-open-usage`: Open the Team Hub (defaults to Live Triage and Usage Ledger at `team-usage`)
  - `team-collab-open-board`: Open the Multi-Team Flow Board (`team-usage?tab=board`)
  - `team-collab-open-audit`: Open the Security and Permission Audit Log (`team-usage?tab=audit`)
  - `team-collab-open-handoff`: Open the Handoff Panel for the current workspace
  - `team-collab-find-links`: Search workspaces by `#PR`, `!MR`, `#Issue`, branch, or `:port` (`team-collab-links`)
  - `team-collab-open-settings`: Open Team Collab plugin settings (`team-collab-settings`)

## Directory Structure and Runtime Boundaries

| Path                           | Responsibility and Boundary                                                                                                                  |
| :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo-plugin.json`            | Plugin manifest (ID, description, localized metadata, and `requirements.paseo >= 0.17.3`)                                                    |
| `OVERVIEW.md`                  | Feature overview and known limitations (English, paired with `OVERVIEW.zh-CN.md` for marketplace and host detail listings)                   |
| `index.client.tsx` + `client/` | Paseo App client contributions (sidebar view, handoff panel, flow board, triage and usage screens, slash commands, cross-host orchestration) |
| `index.server.ts` + `server/`  | Paseo daemon server logic (lifecycle hooks, RPC handlers, Git worktree configurator, SQLite ledger, cross-host export/import coordinator)    |
| `shared/`                      | Shared Zod RPC contracts, settings schemas, pure sidebar/board models, and secret-redacting turn classifiers                                 |
| `tests/`                       | Vitest unit and component interaction tests (excluded from the runtime distribution tarball)                                                 |

## Local Data and Security

- **Credential Store**: `<PASEO_HOME>/plugin-data/team-collab/secrets.json` is written with file mode `0600`. All RPC responses return masked previews only, and tokens are never written to `.git/config`.
- **Ledger Database**: `<PASEO_HOME>/plugin-data/team-collab/usage.sqlite` (mode `0600`) stores `turn_events`, `daily_rollups`, `member_read_receipts`, `workspace_handoffs`, `handoff_events`, `handoff_annotations`, `budget_alert_events`, and `audit_events`.
- **Handoff Mirror File**: `<worktree>/.paseo/HANDOFF.md` is secret-redacted before writing, refuses symlinks, and is excluded locally via `<gitCommonDir>/info/exclude` without modifying repository `.gitignore`.
- **Permission Scope**: Host filesystem `0600` permissions prevent accidental cross-member attribution and credential leakage on a shared trusted host; they do not replace OS-level multi-tenant sandboxing.

## Standard Paseo Compatibility and Known Limitations

| Area                                     | Behavior on Standard (Upstream) Paseo                                                                                                                                                                                                                                   |
| :--------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cross-Host Handoff Transport             | When the host does not expose `plugins.invoke`, `probe` returns `supportsDaemonDirect: false` and the client routes transfers through App-client chunked relay (`app_relay`). Even if direct transfer is attempted and fails, it falls back with the same `transferId`. |
| Per-Device Owner Notification Filtering  | When the host does not implement the custom notification filter RPCs, the settings section degrades to a read-only notice without affecting other features.                                                                                                             |
| `agent.create.before` Attribution        | Does not depend on custom `request.labels`. When standard `agent.open.before` carries `request.labels` (such as `gitea-workflow`) and `request.metadata` lacks an owner, `team-collab.owner` is written back via non-blocking fire-and-forget `setMetadata`.            |
| Partial or Empty-Shell `agent.lastUsage` | `UsageLedger` ignores snapshots with no finite counters (such as post-compact `contextWindowUsedTokens`-only objects) and merges partial snapshots missing `totalCostUsd` into the baseline to avoid false per-turn resets.                                             |
| Shared Main Checkout Commits             | Direct commits and pushes in a non-worktree Git main checkout are blocked by default unless `allowSharedLocalCheckoutCommit` is explicitly enabled.                                                                                                                     |
| Cross-Host Handoff Scope                 | Only supports Git repositories with at least one commit (non-unborn HEAD). Does not transfer `.gitignore`-ignored files, member Git credentials, or underlying agent CLI private session state.                                                                         |

## Local Development, Testing, and Packaging

### Development Checks

```bash
npm install
npm run typecheck
npm test
npm run lint
npm run format:check
npm run pack:check
```

### Packaging Verification

```bash
npm pack --ignore-scripts
```

The tarball includes only the `package.json` `files` whitelist (`paseo-plugin.json`, `OVERVIEW.md`, `OVERVIEW.*.md`, `README.md`, `README.*.md`, `LICENSE`, `index.client.tsx`, `index.server.ts`, `client/`, `server/`, `shared/`) and excludes `tests/`, `vitest.config.ts`, and other development-only files.

### Publishing to npm or the Paseo Registry

`package.json` currently keeps `"private": true` to prevent accidental publishing. To publish to npm or submit to the Paseo Registry:

1. Set `name` in `package.json` to an npm scope you control and remove `"private": true`.
2. Review `paseo-plugin.json` version requirements along with `OVERVIEW.md` and `OVERVIEW.zh-CN.md` (used for marketplace listing pages).
3. Run `npm run typecheck && npm test && npm run pack:check` to verify the package contents, then run `npm publish --access public`.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](./LICENSE).
