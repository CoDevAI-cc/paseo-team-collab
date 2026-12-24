[English](./README.md) | [简体中文](./README.zh-CN.md)

<p align="center">
  <img src="assets/logo.svg" width="120" height="120" alt="Team Collab & Bots logo">
</p>

<h1 align="center">Team Collab &amp; Bots</h1>

<p align="center">
  <strong>Humans and autonomous Team Bots working side-by-side across <a href="https://paseo.sh">Paseo</a> hosts — 5-Tab Bot Workbench, multi-bot delegation, Git worktree isolation, handoff flow boards, and federated usage ledgers.</strong>
</p>

<p align="center">
  <a href="https://github.com/CoDevAI-cc/paseo-team-collab/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/CoDevAI-cc/paseo-team-collab/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Paseo 0.17.3 or later" src="https://img.shields.io/badge/Paseo-0.17.3%2B-8b5cf6">
  <img alt="Node 22.13 or later" src="https://img.shields.io/badge/Node-22.13%2B-339933">
  <img alt="Desktop, web and mobile" src="https://img.shields.io/badge/runs%20on-desktop%20%C2%B7%20web%20%C2%B7%20mobile-0ea5e9">
  <img alt="Version 0.1.1" src="https://img.shields.io/badge/version-0.7.0-10b981">
  <img alt="Apache-2.0 License" src="https://img.shields.io/badge/license-Apache--2.0-blue">
</p>

**Team Collab & Bots** (plugin ID: `team-collab`) turns single-host and multi-host shared Paseo daemons into a unified operating layer where **human developers and persistent autonomous Bots** collaborate in the same workspaces. Spin up role-specialized **Team Bots** with isolated Souls, layered FTS5/Mem0 memory, Skills, MCPs, schedules, and multi-bot delegation (`@cto`, `@ops`)—backed by per-member Git worktree credential isolation, unclaimed commit/push blocking, live triage, team handoff flow boards, cross-host Git handoff, and a federated SQLite usage and audit ledger.

## Interface Preview

> **Live Interactive Sandbox (No Install Required):** [Open the Acme Corp Preview](https://codevai-cc.github.io/paseo-team-collab/) (100% fictional dataset).

<p align="center">
  <img src="assets/screenshots/bots-workbench.png" width="760" alt="Team Collab & Bots Workbench showcasing 3-tier Received/Outbound Tasks, executor badges, dual progress rollups, and multi-bot delegation">
</p>

<p align="center">
  <img src="assets/screenshots/bot-create-one-line.png" width="560" alt="One-line Bot creation modal generating SOUL.md and AGENTS.md AI drafts concurrently">
</p>

<p align="center">
  <img src="assets/screenshots/bot-learning-tab.png" width="760" alt="Top-level Learning Proposals tab grouping pending proposals by Bot with risk tiers, expandable diff review, and knowledge-only batch approval">
</p>

<p align="center">
  <img src="assets/screenshots/bots-schedule-triggers.png" width="760" alt="Schedule notification members, severity controls, and dedicated-thread primary fallback badge in Recent Runs">
</p>

<p align="center">
  <img src="assets/screenshots/bot-graph-topology.png" width="380" alt="4-stage Bot Collaboration Topology Graph with first-class Thread/Task/Handoff nodes, 9 semantic edge filters, default-hidden 30d history, and +N archived folding">
  &nbsp;
  <img src="assets/screenshots/bot-graph-flow.png" width="380" alt="Multi-root Task Flow DAG (default graph tab) with stacked root blocks, cross-root depends_on edges, dual progress tracks, and depth-2 badges">
</p>

<p align="center">
  <img src="assets/screenshots/sidebar.png" width="320" alt="Team Collab & Bots sidebar with BotDock, member/team pool grouping, daily spend, and worktree guards">
  &nbsp;
  <img src="assets/screenshots/handoff-panel.png" width="540" alt="Workspace handoff panel with multi-hop history and file-anchored annotations">
</p>

<p align="center">
  <img src="assets/screenshots/flow-board.png" width="760" alt="Multi-team Flow Board aggregating online hosts by handoff stage and agent role tracks">
</p>

<p align="center">
  <img src="assets/screenshots/triage.png" width="760" alt="Federated live triage queue with in-place follow-up and handoff brief">
</p>

<p align="center">
  <img src="assets/screenshots/usage-ledger.png" width="380" alt="Federated SQLite usage ledger and daily budget warnings">
  &nbsp;
  <img src="assets/screenshots/audit-log.png" width="380" alt="Security and governance audit log">
</p>

## Core Capabilities

1. **Autonomous Team Bots, 3-Tier Tasks & Multi-Root Collaboration Graph (`BotDock`, `ThreadPicker`, `InboxSheet` & `team-collab-bot-graph`)**: Host persistent personal and team-shared bots across connected daemons—each with `SOUL.md`, `AGENTS.md`, inherited/local `USER.md` profiles, read-only `knowledge/`, layered FTS5 + Mem0 memory, host/private `SKILL.md` packages, MCP bindings, timezone-aware schedules/event triggers (`bot_manage_schedule` with optional IANA `timezone`, `effectiveTimezone`, and offset-aware `nextRunAt`, plus post-settlement notifications via `notifyMemberIds` / `notifySeverity` on `source: "schedule"` runs via `BotNotifier.notifyTeammates()` in-app notifications + sound alerts without triggering outbound webhooks, and dedicated-thread primary fallback recording `delivery: "primary_fallback"` / `fallbackReason` with an owner warning and Recent Runs/`InboxSheet` badge; see [schedule triggers view](assets/screenshots/bots-schedule-triggers.png)), outbound webhooks, and budget circuit-breakers. Track structured tasks in `bots.sqlite` `v13` with a **3-tier Received / Outbound Tasks panel** (thread grouping by trigger source, outbound root grouping + collapsible **Unattached Legacy Delegations** with **Attach to Root Task**, first-class `executorKind` badges and hybrid chips, `2/2` depth limit, `Attempt #1..N` delegation runs, reopen history, and thread-scoped `bot_task_list` default) and a **three-part live progress model** (`acceptanceCriteria` checklist + `progress_note` timeline updates, dual-lane `Tasks x/y · Runs a/b` with `cancelled` excluded from denominator and neutral **Pending Rollup** / `subtree_finished_unconfirmed`, plus 3-source `completedItems` marking **Prior delivery**), alongside `bot_task_*` tools, auto-creation/dedup/4-step caller disambiguation (`delegation_caller_backfill`), parent-task reuse for native child agents (`agent.create.after`), zero-token 30m read-only `waiting` PR merge reconciliation (`gh`/`gt`, fail-closed), compact `[Active Bot Tasks]` injection, `BotTaskTimelineCard` updates, tiered drift alerts (`needs_review` vs `pending_confirm`), 10m per-thread idle reconciliation, unattended child `modeId` guardrails, lingering sub-agent checks, and the standalone fullscreen **Bot Tasks** screen (`team-collab-bot-tasks`, **All Bots** / single-bot filter, desktop split & mobile drilldown, Workbench **Pop out**). Open **Bot Collaboration & Task Flow** defaulting to **Multi-Root Task Flow** (up to 6 concurrent roots persisted in `botGraphLastRootTaskIdsByHost`, auto-selecting `<= 3` active roots, stacked root blocks with cross-root `depends_on` edges, 180-node cap, card progress bars & badges, compact thread pills, and a 3-section detail drawer), paired with **4-Stage Global Topology** (first-class Thread, Task, and Handoff target nodes, 9 semantic edge kinds with toolbar filter chips, default-off `botGraphShowHistory30d` with clickable hidden-history hint, multi-root `focusRootTaskIds` expansion/dimming, auto-fold density thresholds `3/24/3/40/120`, `+N archived` folding, and in-drawer `InPlacePermissionPanel` approvals; zero static `allowedDelegateBotIds` edges). Links `human` threads bidirectionally with their task trees (full descendant completion check, permanent exemption for Primary/pinned/zero-task threads, ready-to-archive countdown bar, configurable 24h two-tier cooldown shared with settled `delegation` `auto_stale` cleanup, 6 safety guardrails, recoverable `"tasks_completed"` soft-archive, reverse auto-reopen rules, and manual task–thread bind/rebind/unbind). Optimize prompts across all 5 layers via `AgentTextAssist`, draft `SOUL.md` & `AGENTS.md` from one sentence before saving (see [one-line Bot creation view](assets/screenshots/bot-create-one-line.png)), enable opt-in weekday 23:00 periodic learning proposals (`soul` / `agents` / `user_override` / `private_skill` / `knowledge`) reviewed in the top-level **Learning Proposals** tab (`team-collab-bot-learning`, see [learning proposals view](assets/screenshots/bot-learning-tab.png)), bundle the `harness-curator` seed template with observability tools (`bot_usage_turns`, `bot_usage_summary`, `bot_audit_recent`, `bot_recent_work_digest`, foreground `bot_dispatch_agent` create + FIFO/`turnId` `send`), and support multi-bot delegation (`@cto`, `@ops`) with `threadMode` isolation, atomic manual **Primary** switching, device-persisted `botWorkbenchUi` preferences, and direct jump to native agent chat.
2. **Workspace Ownership and Worktree Enforcement**: Stores member or `system-bot` ownership in `team-collab.owner` metadata. When `enforceWorktreeOnCreate` is enabled, creating a workspace in a local Git main checkout with existing commits is converted into an isolated `worktree`, and child agents inherit the workspace owner.
3. **Git Worktree Credential Isolation, Zero-Disk Gitea UDS Helper & Automatic Legacy Cleanup**: Enables `extensions.worktreeConfig` when binding a member to a worktree so identity and credential routing are scoped to that worktree without altering the main repository. For Gitea (`git.ezcloud.cc`), configures a static secret-free UDS Git credential helper (`bin/git-cred-uds.mjs`, `useHttpPath = true`), rewrites Gitea SSH remotes to HTTPS via `url.<base>/.insteadOf`, and runs `gt`/`tea` through zero-disk UDS shims (`bin/gitea-cli-uds.mjs`) that redeem single-use Hub `git_gitea` 4h leases per invocation without writing `cred-*.sh`, `gitea-cli/credentials/*.json`, `tea/config.yml`, or injecting `GITEA_TOKEN` into agent environments. On startup, the plugin idempotently strips legacy long-lived Gitea PATs from `secrets.json` (recording `giteaMigrationCompletedAt`), deletes legacy `bin/cred-*.sh` and `xdg/<memberId>/{gitea-cli,tea}` plaintext files, cleans legacy Gitea worktree `cred-*.sh` / `pushInsteadOf` / `core.sshCommand` entries, and disables global `gitea-cli`/`tea` token fallback in host discovery—leaving GitHub (`gh` / native SSH) and GitLab channels untouched. To migrate, deploy Hub with Gitea lease support, add each member's personal `kind='git'` PAT at Hub `#/account?tab=git-pats`, bind `hubUserId` in Team Collab Settings, and activate a 4h lease (L1+L2 prevents misuse and persistent local Gitea tokens; it does not claim L3 per-OS-user isolation or a standalone push proxy). On `agent.open.before`, injects `GIT_AUTHOR_*`, `GIT_COMMITTER_*`, `GH_TOKEN`, `GITLAB_TOKEN`, and—for Gitea sessions—session-scoped `TEAM_COLLAB_CRED_SOCK` + `TEAM_COLLAB_CRED_IPC_TOKEN` plus the per-member `gt`/`tea` shim `PATH`.
4. **Unclaimed Workspace Commit Protection**: When `blockUnclaimedGitCommitPush` is enabled, unclaimed workspaces and disallowed shared main checkouts append guard instructions to interactive sessions and deny `git commit`, `git push`, `gh pr create`, `gt pr create` / `gt pr new`, and `tea pr create` requests during `agent.permission.before`.
5. **SQLite Federated Usage Ledger and Redacted Summaries**: Uses Node.js built-in `node:sqlite` to record per-turn usage, daily rollups, stop-reason classification, and redacted result summaries. Distinguishes cumulative and per-turn reset providers, aggregates across connected hosts, alerts on daily budget thresholds, and exports CSV/JSON.
6. **Live Triage and In-Place Actions**: Tracks read watermarks, acknowledged issue fingerprints, and 1-hour snooze state per `(readerKey, agentId)`. Samples active sessions to detect `looping` and `stuck` issues, supports in-place approve/deny on eligible permission requests with inline confirmation for persistent grants and cross-member actions, and estimates Prompt Cache countdowns.
7. **Team Sidebar View and Safe Batch Archiving**: Registers a federated sidebar view via `addSidebarView` pairing the floating `BotDock` with member/dispatched-bot/host/project/PR/status/label workspace grouping (single-row multi-bot attribution with `+N` badge, leaving `team-collab.owner` Git attribution untouched), six-dimensional faceted filtering with unified **Bots** quick filter, Saved Views, a link finder screen, and tiered validation for batch archiving.
8. **Multi-Team In-Place Handoff, Anchored Annotations, and Flow Board**: Supports handing workspaces to a specific member or a `@team:<slug>` pool, persists multi-hop `handoff_events` and section/file-anchored annotations, mirrors sanitized context to `.paseo/HANDOFF.md`, and projects all online workspaces onto a stage or team Flow Board.
9. **Cross-Host Git Workspace Handoff and Split-Brain Lock**: Transfers Git workspaces, handoff history, annotations, and agent carryover context via asynchronous jobs and chunked transfers (preferring top-level `PCH1` `Uint8Array` frames with Base64 fallback). Verifies repositories by normalized Remote URL and Root Commit SHA, locks migrated source workspaces with `team-collab.migrated-to`, and supports auto-archiving or manual force unlock.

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

For step-by-step operational details, policy defaults, and multi-host data storage boundaries, see the [User Guide](./docs/guide.md).

- **Plugin Settings**: `Settings → Plugins → Team Collab & Bots` (ID: `team-collab`) to manage per-device preferences (`sidebar-device-prefs`, including default member identity, explicit **Plugin language** override `languageOverride`: `auto` | `zh-CN` | `en`, and the optional **Show Bot Tasks button in header** toggle `showTasksHeaderButton`, whose icon-only badge counts only interventions and drift-alert tasks), the member roster, functional team slugs (such as `fe`, `be`, `qa`), Git/SSH credentials, retention days, daily budget limits, thread auto-archive cooldown (`botThreadTaskAutoArchiveHours`, default `24`, `0` disables; covers task-completed human threads and settled delegation threads with no active tasks), and policy toggles (`enforceWorktreeOnCreate`, `blockUnclaimedGitCommitPush`, `allowSharedLocalCheckoutCommit`).
- **Sidebar View & BotDock**: Select the **Team Collab & Bots** sidebar view (`team-collab-workspaces`) under `Settings → Sidebar → Sidebar view` to access the floating `BotDock` and team workspace organizer.
- **Workspace Slash Commands**:
  - `/bot [list | <name> [message]]`: List, open, or message foreground Team Bots from any workspace (bots marked as **Background mode (hidden)** stay out of `BotDock`, Composer `+ Bot`, and `/bot`, while schedules, events, delegation, Inbox alerts, evolution proposals, and task counts keep running; toggle **Show hidden bots** in the `BotDock` menu or restore via the Workbench banner **Show in foreground**).
  - `/iam [@member | clear]`: Claim an unclaimed workspace for a member, or let the current owner release (`clear` / `none`) or transfer it. Cross-member overwrites are rejected unless performed by the current owner or via an explicit confirmed handoff (`/handoff` or `handoffFromMemberId` + `confirmed: true`).
  - `/handoff [@member | @team:<slug>] [note]`: Hand off the current workspace to a member or team pool; invoke without arguments to open the Handoff Panel.
- **Workspace and File Panels**: Adds the workspace Handoff Panel (`team-collab-handoff`) and associates `HANDOFF.md` with the file panel (`team-collab-handoff-file`).
- **Command Center Shortcuts**:
  - `team-collab-open-bots`: Open the Team Bots Workbench (`team-collab-bot-workbench`)
  - `team-collab-open-bot-graph`: Open the Bot Collaboration Topology & Task Flow Graph (`team-collab-bot-graph`)
  - `team-collab-open-usage`: Open the Team Hub (defaults to Live Triage and Usage Ledger at `team-usage`)
  - `team-collab-open-board`: Open the Multi-Team Flow Board (`team-usage?tab=board`)
  - `team-collab-open-audit`: Open the Security and Permission Audit Log (`team-usage?tab=audit`)
  - `team-collab-open-handoff`: Open the Handoff Panel for the current workspace
  - `team-collab-find-links`: Search workspaces by `#PR`, `!MR`, `#Issue`, branch, or `:port` (`team-collab-links`)
  - `team-collab-open-settings`: Open Team Collab & Bots plugin settings (`team-collab-settings`)

## Directory Structure and Runtime Boundaries

| Path                           | Responsibility and Boundary                                                                                                                  |
| :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo-plugin.json`            | Plugin manifest (ID, description, localized metadata, `icon`, `media`, and `requirements.paseo >= 0.17.3`)                                   |
| `assets/`                      | Plugin logo (`logo.svg`, `logo-mono.svg`, `logo.png`) and sanitized preview screenshots (`assets/screenshots/*.png`)                         |
| `OVERVIEW.md`                  | Feature overview and known limitations (English, paired with `OVERVIEW.zh-CN.md` for marketplace and host detail listings)                   |
| `index.client.tsx` + `client/` | Paseo App client contributions (sidebar view, handoff panel, flow board, triage and usage screens, slash commands, cross-host orchestration) |
| `index.server.ts` + `server/`  | Paseo daemon server logic (lifecycle hooks, RPC handlers, Git worktree configurator, SQLite ledger, cross-host export/import coordinator)    |
| `shared/`                      | Shared Zod RPC contracts, settings schemas, pure sidebar/board models, and secret-redacting turn classifiers                                 |
| `preview/`                     | Dev-only Vite + React Native Web showcase harness with fictional data (`npm run preview`, excluded from distribution tarball)                |
| `tests/`                       | Vitest unit, component interaction, host-module boundary, and asset/privacy guard tests (excluded from the runtime distribution tarball)     |

## Local Data and Security

- **Credential Store**: `<PASEO_HOME>/plugin-data/team-collab/secrets.json` is written with file mode `0600`. All RPC responses return masked previews only, and tokens are never written to `.git/config`.
- **Ledger Database**: `<PASEO_HOME>/plugin-data/team-collab/usage.sqlite` (mode `0600`) stores `turn_events`, `daily_rollups`, `member_read_receipts`, `workspace_handoffs`, `handoff_events`, `handoff_annotations`, `budget_alert_events`, and `audit_events`.
- **Handoff Mirror File**: `<worktree>/.paseo/HANDOFF.md` is secret-redacted before writing, refuses symlinks, and is excluded locally via `<gitCommonDir>/info/exclude` without modifying repository `.gitignore`.
- **Permission Scope**: Host filesystem `0600` permissions prevent accidental cross-member attribution and credential leakage on a shared trusted host; they do not replace OS-level multi-tenant sandboxing.

## Standard Paseo Compatibility and Known Limitations

| Area                                           | Behavior on Standard (Upstream) Paseo                                                                                                                                                                                                                                                                                                                    |
| :--------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cross-Host Handoff Transport                   | When the host does not expose `plugins.invoke`, `probe` returns `supportsDaemonDirect: false` and the client routes transfers through App-client chunked relay (`app_relay`). Even if direct transfer is attempted and fails, it falls back with the same `transferId`.                                                                                  |
| Per-Device Owner Notification Filtering        | When the host does not implement the custom notification filter RPCs, the settings section degrades to a read-only notice without affecting other features.                                                                                                                                                                                              |
| `agent.create.before` Attribution              | Does not depend on custom `request.labels`. When standard `agent.open.before` carries `request.labels` (such as `gitea-workflow`) and `request.metadata` lacks an owner, `team-collab.owner` is written back via non-blocking fire-and-forget `setMetadata`.                                                                                             |
| Partial or Empty-Shell `agent.lastUsage`       | `UsageLedger` ignores snapshots with no finite counters (such as post-compact `contextWindowUsedTokens`-only objects) and merges partial snapshots missing `totalCostUsd` into the baseline to avoid false per-turn resets.                                                                                                                              |
| Shared Main Checkout Commits                   | Direct commits and pushes in a non-worktree Git main checkout are blocked by default unless `allowSharedLocalCheckoutCommit` is explicitly enabled.                                                                                                                                                                                                      |
| Cross-Host Handoff Scope                       | Only supports Git repositories with at least one commit (non-unborn HEAD). Does not transfer `.gitignore`-ignored files, member Git credentials, or underlying agent CLI private session state.                                                                                                                                                          |
| Plugin UI Locale Override (`languageOverride`) | Defaults to `auto` (follows the locale injected by the Paseo host). When a host screen injects an English locale despite a Chinese app setting, selecting `简体中文` or `English` under **Settings → Plugins → Team Collab & Bots → This device → Plugin language** overrides all plugin surfaces on that device (`sidebar-device-prefs`, `version: 1`). |

## Local Development, Testing, and Packaging

### Development Checks

```bash
npm install
npm run typecheck
npm test
npm run lint
npm run format:check
npm run pack:check
npm run preview          # Fictional showcase UI at http://127.0.0.1:5179
```

### Packaging Verification

```bash
npm pack --ignore-scripts
```

The tarball includes only the `package.json` `files` whitelist (`paseo-plugin.json`, `OVERVIEW.md`, `OVERVIEW.*.md`, `README.md`, `README.*.md`, `LICENSE`, `assets/`, `index.client.tsx`, `index.server.ts`, `client/`, `server/`, `shared/`) and excludes `preview/`, `tests/`, `vitest.config.ts`, and other development-only files.

### Tag Versioning and Release Rules

This repository follows **SemVer 2.0.0** (`MAJOR.MINOR.PATCH`) with `v`-prefixed release tags (`vX.Y.Z`, e.g., `v0.1.0`) matching `package.json` `version` and README badges. Pushing a `v*` tag triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml) to verify tag/version parity and run full checks before publishing a GitHub Release. See [RELEASING.md](./RELEASING.md) for the complete release, schema compatibility, and screenshot sanitization rules.

### Publishing to npm or the Paseo Registry

`package.json` currently keeps `"private": true` to prevent accidental publishing. To publish to npm or submit to the Paseo Registry:

1. Set `name` in `package.json` to an npm scope you control and remove `"private": true`.
2. Review `paseo-plugin.json` version requirements along with `OVERVIEW.md` and `OVERVIEW.zh-CN.md` (used for marketplace listing pages).
3. Run `npm run typecheck && npm test && npm run pack:check` to verify the package contents, then run `npm publish --access public`.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](./LICENSE).
