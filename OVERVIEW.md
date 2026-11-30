# Team Collab

Team Collab adds workspace ownership attribution, Git worktree credential isolation, unclaimed commit protection, per-reader federated live triage, multi-team workspace handoff with anchored annotations, a three-view team flow board, cross-host Git workspace handoff, and a per-member SQLite usage ledger for shared single-host or multi-host Paseo daemons.

## Core mechanisms

### 1. Workspace ownership and inheritance

- Each workspace records its active `member` or `system-bot` owner in `team-collab.owner` metadata.
- When `enforceWorktreeOnCreate` is enabled, creating a workspace against a local Git main checkout that already has commits is converted into an isolated `worktree` branch workspace; non-Git directories and empty repositories keep their original creation mode.
- Child agents created inside a workspace inherit the workspace member owner. Unattended workflow runs (such as `gitea-workflow`) match assignees against the member roster first and fall back to `system-bot` when unmatched.

### 2. Git worktree configuration and credential isolation

- Binding a member to an isolated worktree enables `extensions.worktreeConfig` and writes `user.name`, `user.email`, `core.sshCommand`, `credential.helper`, and any required `url.<https>/.pushInsteadOf` entries only to that worktree config without modifying the main repository checkout.
- Member tokens and SSH key paths are stored in `<PASEO_HOME>/plugin-data/team-collab/secrets.json` (file mode `0600`). Outbound RPCs return masked previews only, and tokens are never written into `.git` configuration files.
- During `agent.open.before`, the plugin injects `GIT_AUTHOR_*`, `GIT_COMMITTER_*`, `GH_TOKEN`, `GITEA_TOKEN`, `GITLAB_TOKEN`, and a per-member `tea` CLI wrapper `PATH` for the effective owner.

### 3. Unclaimed workspace commit protection

- When `blockUnclaimedGitCommitPush` is enabled, unclaimed workspaces and disallowed shared main checkouts append guard instructions to interactive sessions and deny `git commit`, `git push`, `gh pr create`, and `tea pr create` permission requests in `agent.permission.before`.

### 4. SQLite federated usage ledger, redacted summaries, and handoff briefs

- Uses Node.js built-in `node:sqlite` at `<PASEO_HOME>/plugin-data/team-collab/usage.sqlite` (mode `0600`) to maintain `turn_events`, `daily_rollups`, `member_read_receipts`, `workspace_handoffs`, `handoff_events`, `handoff_annotations`, `budget_alert_events`, and `audit_events`.
- On `agent.turn.after`, performs a single `wholeTurns: true` tail fetch and applies rule-based extraction without extra LLM calls to capture prompt previews, redacted result summaries, changed files, tool call counts, PR/MR links, stop reasons (`completed`, `asks_user`, `quota`, `unfinished`, `silent`, `failed`, `canceled`), and follow-up nudge quotes. Secret masking redacts Bearer tokens, `sk-*`, `ghp_*`, `glpat-*`, URL-embedded credentials, and private key blocks.
- Generates workspace handoff briefs (previous owner, branch and dirty status, result summary, changed files, PR/MR links, and blockers) on ownership changes or detail inspection, with copy support in triage details, the header owner popover, and the sidebar hover detail card.
- Distinguishes cumulative and per-turn reset providers when computing token and cost deltas, prunes expired per-turn rows per `retentionDays` while retaining daily rollups, and supports multi-host aggregation with CSV and JSON export.

### 5. Per-reader live triage, in-place actions, and cache countdowns

- Provides a multi-host hub on the `team-usage` screen that aggregates all online hosts and falls back to basic observation mode for older remote hosts that lack newer RPCs.
- Persists read watermarks, issue acknowledgements, and 1-hour snooze states per `(readerKey, agentId)` (`member:<id>` or persisted `device:<id>`) without waking closed sessions (`status === "closed"`).
- Runs 30-second throttled sampling on live running sessions (sleeping after 10 minutes without active readers) to detect repeated tool loops (`looping`) and long silences (`stuck`), while suppressing premature unread states on parent sessions that still have active child agents.
- Supports in-place approve and deny for `tool` and explicit-action `mode` requests with pre/post `refresh()` verification, inline confirmation for persistent grants (such as Always Allow) and cross-member actions (act only or claim and act), navigation to the session for `plan` and `question` requests, and turn-ID checks before quick follow-ups or inline replies.
- Computes `5m` / `1h` Prompt Cache countdowns and compaction cooldowns for recent Claude sessions using `O_NOFOLLOW` bounded tail reads (`<= 1MB`), provides estimated countdowns for other cache-reporting providers, and checks daily member and workspace budgets (`80%` visual warning and once-per-day `100%` alert).

### 6. Team workspace organizer, faceted filters, and safe batch archiving

- Adds an optional **Team Collab** sidebar view via `addSidebarView` (enabled under `Settings → Sidebar → Sidebar view`), electing a single primary sidebar instance across connected hosts and persisting device layout preferences through `defineSettings` (`scope: "device"`).
- Supports grouping by member, host, project, PR status, activity status, or flat list, three row densities (compact, standard, custom fields), dual-track host/member semantic palettes, native `workspace_labels` coloring, step progress and elapsed runtime, PR/MR status and conflict badges, linked `#Issue` references, active `:port` indicators, background process counts, single-line workspace notes (`team-collab.note`, up to 280 characters), and hover detail cards.
- Includes five-dimensional faceted filtering (status, host, project, `prefix:val` or emoji-grouped labels, PR/MR status), cross-host soft-delete synced Saved Views (`saved-views.json`), and a link finder screen (`team-collab-links`) for locating workspaces by `#PR`, `!MR`, `#Issue`, branch, or `:port`.
- Shows merge banners only on online `open` / `draft` to `merged` transitions. Batch archiving categorizes workspaces into running (`forbidden`), clean merged own worktrees (`safe_clean_merged`), and manual-confirm items (`risky_manual` across 7 risk reasons), limits concurrency to at most 3 per host, and verifies daemon `archivedAt` responses.
- Supports per-device notification filtering by workspace owner (`all` / `selected`) in settings when supported by connected hosts.

### 7. Multi-team in-place handoff, anchored annotations, and flow board

- Members can belong to zero or more normalized team slugs (such as `fe`, `be`, `qa`, `pm`, `ops`). Workspaces can be handed off to a member or a `@team:<slug>` pool through the Handoff Panel (`addWorkspacePanel` and `addFilePanel` for `HANDOFF.md`) or `/handoff [@member | @team:<slug>] [note]`.
- Ownership (`team-collab.owner`) and team pool state (`team-collab.pending-team`) are stored separately: entering a team pool clears the previous member's Git credentials and activates unclaimed commit protection; team members can inspect context, add annotations, or return changes before claiming; claiming injects the claiming member's credentials and reloads idle sessions. Running agents block silent handoff unless explicitly interrupted.
- Persists multi-hop `handoff_events` and anchored `handoff_annotations` (`action_required`, `question`, `note` with `open` / `resolved` states) in `usage.sqlite`, mirroring secret-redacted context one-way to `<worktree>/.paseo/HANDOFF.md` (ignored locally via `<gitCommonDir>/info/exclude` without editing `.gitignore`, refusing symlinks).
- The Handoff Panel supports returning with annotations to the previous owner or forwarding to a team or member, and dispatching unresolved annotations plus `.paseo/HANDOFF.md` instructions to the active or a new agent session.
- The `team-usage` hub provides Live Triage, Flow Board (directly reachable via `team-collab-open-board`), Usage Ledger, and Audit views. The Flow Board aggregates online workspaces by handoff stage or team, optionally reads `agent-harness` role metadata to render agent role tracks (falling back to basic session status when absent), and adapts between multi-column desktop scrolling and compact mobile layouts.

### 8. Cross-host Git workspace handoff

- For Git workspaces with at least one commit (non-unborn HEAD), provides asynchronous job-based cross-host handoff with `<= 2 MiB` chunking (preferring top-level `PCH1` `Uint8Array` frames with Base64 fallback). Clean pushed branches take a fast path; unpushed commits, dirty diffs, and non-ignored untracked files are packed into an incremental `git bundle`, `--binary --full-index` patches, and an untracked archive (excluding `.gitignore` entries and nested `.git`, rejecting out-of-tree symlinks).
- Target hosts match existing repositories by normalized Remote URL and Git Root Commit SHA to prevent cross-repository writes, or initialize a new project (`git clone`, `checkout --detach HEAD`, bundle prefetch, and `workspaces.create`) under a suggested directory. Uses ordered project-then-workspace locking, suffixed branch fallback, unarchived `lineageId` round-trip reuse, and automatic rollback on failure.
- Supports daemon-direct transfer (`paseo.hosts.client`) and App-client chunked relay orchestration, merges multi-hop `handoff_events`, annotations, and `.paseo/HANDOFF.md`, and locks landed source workspaces with `team-collab.migrated-to` (with optional auto-archive, manual force unlock, TOCTOU digest checks before source commit, and `transferId` reconciliation after disconnects).

## Known limitations

- The server component requires Node.js `>=22.13.0` for flag-free built-in `node:sqlite` support.
- `secrets.json` and `usage.sqlite` rely on host filesystem `0600` permissions for multi-developer attribution and credential isolation on a shared trusted host; they do not replace OS-level multi-tenant sandboxing.
- Direct commits in a shared main Git checkout are blocked by default; enable `allowSharedLocalCheckoutCommit` explicitly if direct main-checkout commits are required.
- Cross-host handoff supports Git repositories with at least one commit only and does not transfer `.gitignore`-ignored files (rely on target `.worktreeinclude`), member Git credentials, or underlying agent CLI private session state.
- On standard upstream Paseo hosts without `plugins.invoke`, cross-host handoff automatically routes through the App-client chunked relay channel (`app_relay`), and per-device owner notification filtering degrades to a read-only notice.
