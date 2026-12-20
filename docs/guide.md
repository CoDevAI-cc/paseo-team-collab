<img src="../assets/logo.svg" width="64" height="64" alt="Team Collab & Bots logo">

# Team Collab & Bots: User Guide

The operational reference for every **Team Collab & Bots** (plugin ID: `team-collab`) feature. For installation and architecture boundaries, see the [README](../README.md).

> **Two Pillars in One Plugin**:
>
> 1. **Autonomous Team Bots (§8)**: Role-specialized bots (`BotDock`, `ThreadPicker`, `InboxSheet`, 5-Tab Workbench, multi-bot delegation `@cto`/`@ops`, persisted workbench UI state).
> 2. **Human Team Workspaces & Governance (§1–§7)**: Member ownership, Git worktree isolation, handoff flow boards, live triage, SQLite usage ledger, and per-member voice alerts.

## 1. Setting Up Your Team Roster and Policies

Open **Settings → Plugins → Team Collab & Bots** (or run Command Center → `team-collab-open-settings`).

- **This device (`sidebar-device-prefs`)**: Select your default member identity and optionally set **Plugin language** (`languageOverride`: `auto` | `zh-CN` | `en`, default `auto`) to follow the Paseo host locale or explicitly override all plugin surfaces on this device.

### Member Roster (`team-collab` host settings)

- **Member ID**: Lowercase identifier matching `/^[a-z0-9][a-z0-9._-]{0,63}$/` (used for `@member` claims, worktree isolation, and SQLite ledger attribution).
- **Name & Email**: Written to worktree-local Git `user.name` and `user.email` when a workspace is claimed by that member.
- **Functional Teams**: Comma-separated team slugs (e.g., `fe`, `be`, `qa`, `ops`) used for `@team:<slug>` handoff pools and the Flow Board team view.
- **Git Credentials (`secrets.json`, mode `0600`)**: Optional SSH key path (`core.sshCommand`) and write-only GitHub, Gitea, or GitLab tokens (`GH_TOKEN`, `GITEA_TOKEN`, `GITEA_INSTANCE_URL`, `GITEA_CLI_CONFIG_DIR`, `GITLAB_TOKEN`, plus per-member `gt`/`tea` CLI wrapper `PATH` injected during `agent.open.before`). Existing tokens are never returned in plaintext over RPC; only masked previews are shown.
- **Import Host Accounts**: One click probes `~/.ssh/*`, existing `gt` (`gitea-cli/{config.yml,hosts.yml}` with `file` store or async `gt auth token` keyring lookup), legacy `tea`, `gh`, and `~/.gitconfig` on the daemon host to help populate member records.

### Enforcement & Ledger Policies

| Setting                          | Default | Behavior                                                                                                                                                      |
| :------------------------------- | :------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enforceWorktreeOnCreate`        | `true`  | Converts new workspaces targeting a non-empty local Git main checkout into an isolated `worktree` branch workspace.                                           |
| `blockUnclaimedGitCommitPush`    | `true`  | Appends guard instructions to sessions and denies `git commit`, `git push`, `gh pr create`, `gt pr create` / `gt pr new`, and `tea pr create` when unclaimed. |
| `allowSharedLocalCheckoutCommit` | `false` | Keeps direct commits/pushes in non-worktree main checkouts blocked unless explicitly allowed.                                                                 |
| `retentionDays`                  | `90`    | Retention window (7–3650 days) for per-turn usage ledger rows.                                                                                                |
| `auditRetentionDays`             | `180`   | Retention window (7–3650 days) for security and permission audit events.                                                                                      |
| `dailyMemberBudgetUsd`           | `0`     | Daily per-member spend alert threshold in USD (`0` disables alerts).                                                                                          |
| `dailyWorkspaceBudgetUsd`        | `0`     | Daily per-workspace spend alert threshold in USD (`0` disables alerts).                                                                                       |

## 2. Claiming Workspaces and Worktree Isolation

- **When creating a workspace**: Use the **Workspace Owner** picker on the New Workspace screen. If `enforceWorktreeOnCreate` is enabled and the project is a Git repo with commits, the plugin enforces `worktree` isolation and configures worktree-local Git identity (`extensions.worktreeConfig`).
- **In an existing workspace**:
  - Click the owner badge in the workspace header or the **Unclaimed** composer pill to assign a member or `system-bot`.
  - Or use the slash command `/iam @alice` (or `/iam clear` / `/iam none` to unassign).
- **Child Agents & Automation**: Subagents spawned inside an owned workspace inherit `team-collab.owner`. Unattended runs (such as `gitea-workflow`) match issue/PR assignees against the roster and fall back to `system-bot` if unmatched.
- **Member Change Safety**: Reassigning an active workspace while an agent turn is running defers session reload until `agent.turn.after`, avoiding mid-turn interruption.

## 3. Team Sidebar View (`team-collab-workspaces`)

Enable under **Settings → Sidebar → Sidebar view**.

- **Grouping (`Group`)**: Switch between **Owner**, **Bot** (dispatched Bot), **Host**, **Project**, **PR**, **Status**, **Label**, or **None** (flat list). When multiple Bots participate in a workspace, it stays on a single row under the primary Bot (active agent → active task → initial dispatched Bot → `@system-bot` fallback → **Manual / No Bot**) with a compact `+N` badge; `team-collab.owner` continues to govern Git credentials and attribution.
- **Sorting (`Sort`)**: Order workspaces by **Latest interaction** (advances on user prompts/replies and permission approvals, unaffected by background agent turns), **Name**, or **Newest**, with semantic direction options (**Newest first** / **Oldest first** for time-based sorts; **A → Z** / **Z → A** for **Name**).
- **Filtering & Search**: Filter across six dimensions (status, host, project, labels, PR/MR state, and dispatched Bot), use the unified **Bots** quick filter (`@system-bot` or any dispatched Bot), pin favorite workspaces/groups, and save recurring combinations as **Saved Views** (persisted on the host; legacy JSON without `botIds` degrades to `[]`).
- **Display Density**: Choose **Compact**, **Standard**, or **Custom** field toggles (`showProjectBranch`, `showProgressAndElapsed`, `showPrConflict`, `showLinkedIssues`, `showPorts`, `showSetupStatus`, `showLabels`, `showModelAndMode`, `showDiffStat`, `showBackgroundWork`, `showNote`, `showResultSummary`), plus **1–3 title lines**, **label limit** (`1`, `2`, `3`, `all`), and **Sticky group headers**.
- **Inline Editing, Compact Row Menu & Batch Archive**: Hover a row for quick icon/color picker, details, or the compact `...` action menu—featuring a top quick-action strip (Pin, Details, Style, PR), collaboration actions (**Open handoff panel**, **Assign to member** with **Release owner**), a **Customize & edit** submenu (Rename, Rename by rule, Appearance, Note, Sound, Reorder), side-by-side **Copy path / Copy branch** chips, and **Archive workspace** (automatically clamped and flipped within the scroll viewport so it stays reachable). Batch-select rows for tiered-validation archiving (warning on active agents, dirty Git worktrees, or unmerged changes).
- **Keyboard Navigation**: Enable `useBracketHistoryShortcuts` under plugin sidebar settings to navigate recently visited workspaces with shortcut keys without conflicting with Paseo's defaults.

## 4. In-Place Handoff, Anchored Annotations, and Flow Board

Open via the workspace panel **Handoff** (`team-collab-handoff`), by opening `.paseo/HANDOFF.md`, or via `/handoff`.

- **Slash Command**:
  - `/handoff` — Opens the Handoff Panel for the current workspace.
  - `/handoff @bob Check failing auth tests` — Hands the workspace directly to member `bob`.
  - `/handoff @team:qa Verify release candidate` — Places the workspace in the `@team:qa` unclaimed team pool.
- **Running-Agent Guard**: If agents are still running in the workspace, handoff prompts before interrupting (`interruptRunning`), preventing accidental mid-turn ownership flips.
- **Anchored Annotations & `.paseo/HANDOFF.md` Mirror**: Add general or file/section-anchored review notes (`open` / `resolved`). Every state change writes a secret-redacted summary to `<worktree>/.paseo/HANDOFF.md` (refusing symlinks and excluded via `<gitCommonDir>/info/exclude` so repo `.gitignore` stays untouched).
- **Flow Board (`team-collab-open-board`)**: Aggregates workspaces across connected hosts into two lenses:
  - **Stage View**: Active/In Progress, Waiting Review/Handoff (`handed_off`), Changes Requested (`changes_requested`), Merged/Done.
  - **Team View**: Columns per functional team slug (`@team:<slug>`).

## 5. Cross-Host Workspace Handoff

Transfer an active Git workspace from one Paseo daemon host to another from the Handoff Panel:

1. **Probe & Preflight**: Checks whether the target host supports daemon-direct transfer (`plugins.invoke`) or will use App-client chunked relay (`app_relay`). Verifies target repository identity using normalized Remote URL and Git Root Commit SHA to prevent cross-repo writes.
2. **Export & Transfer**: Packs branch commits (`git bundle`), dirty diffs (`--binary --full-index`), and non-ignored untracked files (refusing out-of-tree symlinks), plus handoff events, annotations, `.paseo/HANDOFF.md`, and optional agent carryover timeline context. Transfers prefer `PCH1` binary `Uint8Array` frames with Base64 fallback.
3. **Commit & Split-Brain Lock**: After target import succeeds (with TOCTOU source digest verification), the source workspace is locked with `team-collab.migrated-to` (and optionally auto-archived). Locked source workspaces reject mutations until manually unlocked via **Force Unlock**.
4. **Scope Limits**: Requires at least one commit (non-unborn `HEAD`). Does not transfer `.gitignore`-ignored files (use `.worktreeinclude` on the target), member Git credentials, or underlying agent CLI private session files.

## 6. Federated Live Triage, Usage Ledger, and Audit Log

Open **Team Hub** via the sidebar footer or Command Center (`team-collab-open-usage`, `team-collab-open-audit`).

- **Live Triage**: Tracks per-`(readerKey, agentId)` read watermarks, acknowledged issue fingerprints, and 1-hour snoozes. Flags `waiting_permission`, `looping` (repeated identical tool calls), `stuck`, `waiting_input`, and `failed` turns, with estimated Prompt Cache warmth countdowns.
- **In-Place Actions**: Approve or deny eligible permission requests directly from Triage. Persistent grants (`always` / `session` / `workspace`) and cross-member interventions require explicit inline confirmation and are recorded in the Audit Log.
- **Usage Ledger & `models.dev` Pricing**: Aggregates per-turn token counts, cache read/write tokens, estimated USD cost, stop classifications, and redacted summaries across online hosts, with CSV/JSON export. When an agent reports token usage without `totalCostUsd`, the plugin automatically estimates cost using the daemon-cached `models.dev` catalog (`models-dev-cache.json`, 24h TTL, configurable endpoint & custom price overrides under **Settings → Plugins → Team Collab & Bots**), and provides an inline **Model Pricing** lookup panel and **Backfill $0** action in the ledger toolbar.
- **Audit Log**: Records permission decisions, handoffs, cross-host migrations, and attribution guard blocks with CSV/JSON export.

## 7. Sound Alerts, Voice-by-Owner, and Task Rules

Configure under **Settings → Plugins → Team Collab & Bots** (or use Command Center / `/sound`).

- **11 Built-In Event Categories**:
  - **Waiting (6)**: Tool/mode approval (`waiting.permission_tool`), High-risk or persistent approval (`waiting.permission_high_risk`), Plan approval (`waiting.permission_plan`), Question modal (`waiting.question_modal`), Trailing question (`waiting.asks_user`), and Handoff / changes requested (`waiting.handoff`).
  - **Tasks (5)**: Completed (`task.completed`, with short/long duration variants), PR created (`task.pr_created`), Failed/unfinished (`task.failed`), Quota/rate limited (`task.quota`), and Live looping/stuck alert (`task.live_issue`).
- **6 Zero-Dependency Built-In Sound Packs**: `chime`, `marimba`, `bell`, `minimal`, `retro`, and `warm`, synthesized locally as PCM WAV (`client.playAudio` with Web Audio fallback) and deterministically assigned per member ID by default.
- **Voice Mode & Anti-Disturbance**:
  - Switch between **Uniform My Profile** (`self`) and **Voice by Workspace Owner** (`owner`).
  - Focus suppression defaults to **Silence Active Foreground Workspace** (while high-risk, plan, and question prompts bypass quiet rules). Subagent completions are muted by default while waiting prompts still sound.
- **Precedence Chain**: Master Mute/DND → Member Scope → Subagent Noise Filter → Workspace Override (`team-collab.sound`) → Focus & Cooldown (`2s`) → Structured Task Rules (project, label, role, keyword, duration) → Duration Tiering (`<30s` subtle/mute, `>=120s` long chime) → Member Per-Event Override → Member Pack → Deterministic Default Pack.
- **Quick Controls**:
  - Sidebar toolbar sound menu and Command Center shortcuts (`Mute/Unmute`, `DND 30m`, `DND 1h`, `Clear DND`).
  - Workspace slash command: `/sound`, `/sound mute`, `/sound unmute`, `/sound dnd 30m|1h|off`, `/sound ws mute|unmute|reset|<packId>`.
  - Workspace Header Popover and Sidebar Row Menu quick toggles for per-workspace mute or pack override.

## 8. Team Bots (Orchestration, Ops, Notifications, and Guardrails)

Pin personal or team-shared **Team Bots** in the floating dock at the top of the Team Sidebar (`team-collab-workspaces`). Bots are hosted in isolated directories under `<PASEO_HOME>/plugin-data/team-collab/bots/` and remain hidden from normal workspace lists.

- **Dynamic Bot Dock & Avatars**: No fixed slots—an empty dock displays a compact one-line starter strip (**Conductor**, **Ops**, **Messenger**, or custom). Choose from 3 built-in SVG presets, custom colors, Emoji, Lucide icons, or uploaded images (`<= 256 KB`, validated by image magic bytes). Multi-host setups aggregate bots across connected hosts with host color dots.
- **Personal vs. Team Scope**:
  - `personal`: Visible and usable exclusively by `ownerMemberId`; turn spend counts toward that member.
  - `team`: Shared host-wide or scoped to `teamSlug`; team chat auto-prefixes messages with `[from @memberId]`, while configuration edits remain restricted to owner and `maintainerMemberIds`.
- **5-Layer Cognitive Assets, Dual Memory & MCP Registry**:
  - Organizes each bot into 5 orthogonal layers: `SOUL.md` (persona, tone, values), `AGENTS.md` (operating manual, boot routines, collaboration/tool rules), inherited member/team profiles plus optional bot-local `USER.md` overrides, read-only `knowledge/*.md` (`when_to_use` index), and layered `MEMORY.md` + `memory/{daily,topics,private}` indexed with SQLite FTS5 (`bot_memory_read`, `bot_memory_write`, `bot_memory_search`).
  - Supports `local`, `mcp` (external Memory MCP), or `hybrid` memory modes. Host MCP templates keep credentials isolated in `secrets.json` (`botSecrets`), never returned in plaintext over RPC.
- **5-Layer AI Text Optimizer & Periodic Evolution**:
  - **Cross-Layer AI Text Optimizer (`AgentTextAssist`)**: Optimizing `SOUL.md`, `AGENTS.md`, shared or bot-override profiles (`profileTarget: "bot_user_override"` vs shared member/team profile), `knowledge/*.md`, `MEMORY.md`, `memory/*.md`, `SKILL.md`, or schedule/event prompts automatically injects the bot's relevant sibling layers so persona, operating rules, shared profile facts, static docs, and core memory stay orthogonal without duplication. The Bot Editor modal also includes a collapsible **Operating manual (`AGENTS.md`)** section with built-in AI optimization.
  - **Periodic Learning (v3) & 4-Target Evolution Proposals**: The built-in `periodic-learning` schedule (v3) audits recent work against all 5 layers, merges durable preferences into `MEMORY.md`, and routes structural improvements via `bot_propose_evolution` to a single protected layer (`soul`, `agents`, `private_skill`, or `knowledge`) with complete replacement Markdown for human approval. `bot_propose_evolution` rejects no-op proposals matching current content (or default `AGENTS.md` templates) and deduplicates identical pending proposals (`deduplicated: true`). Unmodified pre-v3 learning prompts refresh automatically on daemon startup and scheduler runs (preserving custom prompts), and can also be upgraded one-click from the Inspector **Memory** tab; long proposals support **Show full content / Collapse** before accepting or rejecting.
- **Skills, Built-In Tools & Webhooks**:
  - Attach discovered host `SKILL.md` skills (`~/.agents/skills`, `~/.claude/skills`, etc.) or manage per-bot private skills under `skills/<id>/SKILL.md`.
  - Toggle built-in tool groups (`orchestration`, `ops`, `notify`) covering workspace/agent listing, foreground task dispatch (`bot_dispatch_agent` with `action="create"` always passes `background: false`), workspace handoff, live triage, usage/audit queries, in-app + sound teammate alerts, and outbound Webhooks (**Feishu** with optional HMAC signing, **DingTalk**, **WeCom**, **Slack**, **Generic JSON**).
  - **Observability & Audit Tools (`ops` group)**:
    - `bot_usage_turns`: Read-only turn-level query over `turn_events` with `days`, `limit` (`<= 200`), `minCostUsd`, and `failedOnly`, sorted by `cost_usd` descending and returning both `total` (untruncated) and `turns` (including `toolCallCount`, `cachedInputTokens`, and `nudgeKind`) within the bot's scope (`personal` restricted to `ownerMemberId`; project-scoped bots fail closed if `workspaces.list` is unavailable and include up to 200 allowed workspaces plus their own `bot:<id>` workspace).
    - `bot_usage_summary`: Supports `groupBy` (`"member"`, `"bot"`, or `"model"`); `groupBy="bot"` aggregates `bot:<id>` workspaces into `byBot` and groups non-bot workspaces under `"non-bot"`. Uses local calendar dates to match `UsageLedger`, fails closed when `allowedProjectKeys` cannot be verified, and includes up to 200 allowed workspaces plus `bot:<id>`.
    - `bot_audit_recent` & `bot_recent_work_digest`: Both support up to `500` items; `bot_audit_recent` applies personal and project scopes in SQL (returning exact `totalCount`, `hasMore`, `countsByRisk`, and `truncated`, and failing closed if `workspaces.list` is unavailable). `bot_recent_work_digest` returns `counts.turnsInWindow`, `counts.permissionEventsInWindow`, `truncated`, `correctionsAndFailures` (up to `maxItems`), `recentHighlights` (capped at 15), and `permissionPatterns` (capped at 15), including `turnId` when recorded.
- **Triggers, `/bot` & Guardrails**:
  - Invoke or message bots from any workspace via `/bot [list | <name> [message]]` or Command Center (`team-collab-open-bots`).
  - Configure interval/cron schedules (`bot_manage_schedule`) with optional quiet hours and an optional IANA `timezone` (for example `"Asia/Shanghai"`, validated with `Intl.DateTimeFormat` on both `bot_manage_schedule` and `createBot`/`updateBot` RPCs; pass `null` in `bot_manage_schedule` to clear back to the daemon host timezone). Quiet hours and same-minute Cron deduplication evaluate in `schedule.timezone` (preventing duplicate runs across DST fall-back overlapping hours). Both `list` and `upsert` return `effectiveTimezone` and an offset-aware ISO 8601 `nextRunAt` (`cron` searches up to 366 days using cached formatters and field-skipping so monthly crons and DST transition weeks resolve accurately; `interval` uses `lastTriggerAt + intervalMinutes`, or `null` before first run).
  - **Schedule Notifications**: In the Triggers schedule editor (draft resets automatically when switching bots) or via `bot_manage_schedule`, pick target members (`notifyMemberIds`, up to 20 enabled members; personal bots can notify only their owner) and severity (`info`, `warning`, or `urgent`). Only scheduled runs (`source: "schedule"`) send notifications after reaching a terminal state (`completed`, `failed`, `needs_input`, or `canceled`) via `BotNotifier.notifyTeammates()` in-app notifications + sound alerts (does not trigger outbound webhooks), deduplicated per run with the thread reference preserved; manual runs and `waiting_permission` states never send notifications.
  - **Dedicated-Thread Fallback**: When a schedule with `threadMode: "dedicated"` cannot create a dedicated thread (or the host returns the primary thread), it falls back to the primary thread with an inline `[FALLBACK · ...]` notice placed after the leading `[Scheduled: <name>]` or `[Manual Run · <name>]` tag so run settlement stays accurate. After dispatch succeeds, the bot owner receives a `warning` alert (delivery failures are logged without blocking the run). Recent Runs and `InboxSheet` show a **Fallback · primary thread** badge (`bots.deliveryPrimaryFallback`); hover on Web (`title` tooltip) or inspect `accessibilityHint` on iOS/Android to view the sanitized reason.

    ![Schedule notification targets, severity controls, and dedicated-thread primary fallback badge](../assets/screenshots/bots-schedule-triggers.png)

  - Configure plugin event subscriptions (`handoff.*`, `triage.live_issue`, `turn.failed`, `turn.pr_created`, `budget.alert`) with cooldown and anti-recursion guards.
  - Enforce project allowlists (`allowedProjectKeys`), write confirmation policies (`confirm` vs `auto`), daily USD caps, and hourly auto-run limits with automatic circuit-breaker pause and manual **Resume**.

- **Harness Curator Seed Template (`server/bot-templates/harness-curator/`)**:
  - To enable the weekly Harness optimization loop, create a team bot from `BotDock` (with `orchestration`, `ops`, and `notify` tool groups enabled and `allowedProjectKeys: []` if auditing across bots), copy `SOUL.md`, `AGENTS.md`, and `skills/` (`trace-diagnosis`, `harness-propose`, `regression-eval` with 36 regression tasks and checkers, `pareto-select`) from `server/bot-templates/harness-curator/` into `<PASEO_HOME>/plugin-data/team-collab/bots/<botId>/`, and schedule weekly runs via `bot_manage_schedule`.
- **Manual Primary Thread, Bot Task List & Collaboration Graph (`team-collab-bot-graph`)**:
  - **Manual Primary Thread & Routing**: Promote any active `human` thread to **Primary** from the `ThreadPicker` row `⋯` menu or the workbench header `⋯` menu (owner-only for `personal` bots; owner and `maintainerMemberIds` for `team` bots). Switching Primary atomically swaps the single active Primary per bot (`idx_bot_threads_single_primary` in `bots.sqlite`), rejects archived or deleted threads, and automatically falls back to the most recently active ordinary `human` thread if the current Primary is archived or deleted. Default thread resolution follows `explicit threadId → Primary thread → lastThreadByBot → urgent → first active` (setting Primary also updates `lastThreadByBot`). Unscoped inbound messages route to the active Primary, while in-flight delegations and dispatched agents always return strictly to their originating `threadId`. Promoting a Team Bot private thread to Primary immediately enforces shared-thread private-memory isolation on subsequent `bot_memory_*` tool calls.
  - **Delegation Thread Isolation (`threadMode` & `taskId`)**: `team_bot_delegate` accepts `threadMode?: "auto" | "reuse_caller" | "per_task" | "new_thread"` (default `"auto"`). Human agents without `taskId` keep `reuse_caller` (`thr_del_<hash(bot:caller)>`) for continuous multi-round reviews, while explicit `taskId` bindings and Bot→Bot delegations default to `per_task` (`thr_del_tsk_<hash(bot:task)>`) so an upstream bot can run independent tasks on the same target bot in parallel without hitting `bot_busy`—pass the `Task ID` returned in `[Bot Result]` on follow-up or rework to resume the exact original thread. `new_thread` always creates a fresh `thr_del_<random>` thread, and `reuse_caller` never matches `thr_del_tsk_*` or `new_thread` threads. Title-based fallback matching is removed so identical Plan Gate or delegation titles from different callers never cross-talk. `thr_del_tsk_*` threads keep 7-day `auto_stale` archival and automatic revival (skipping revival and spawning a replacement when the underlying Paseo agent is deleted or archived).
  - **Structured Task List (`Tasks` Tab, `bot_task_*` Tools & Drift Alerts)**: Every Bot defaults its workbench inspector to the `Tasks` tab alongside `Setup`, `Knowledge`, `Memory`, `Capabilities`, and `Runtime`. Single-turn Q&A stays lightweight, while multi-step requests, `bot_dispatch_agent`, `bot_handoff_workspace`, `team_bot_delegate`, or child agents spawned from a bot (`agent.create.after`) automatically create or link a unified SQLite task, append a compact `BotTaskTimelineCard` inline, and inject a compact `[Active Bot Tasks]` summary (`<= 2048 bytes`, `<= 12` items) on turn open. To prevent duplicate auto-created tasks, `agent.create.before` bridges validated `labels["team-collab.task-id"]` (tolerating stray quotes around the key) into `metadata["team-collab.task-id"]` with a non-blocking `agents.ref(id).current().labels` fallback in `agent.create.after` (keeping full ownership/bot ACL checks intact and clearing rejected residual `metadata["team-collab.task-id"]`); `bot_dispatch_agent` reuses an active same-bot task linked to the target agent (manual tasks first, then latest `updatedAt`), and when no explicit `task-id` is supplied (invalid or unauthorized explicit IDs never fall back to the workspace heuristic), `agent.create.after` reuses an unambiguous active same-bot task on the target workspace (preferring the unique manual task when 1 manual + >=1 auto-created active tasks exist, or the sole active task when no manual tasks exist; auto-creating only on 0 or >=2 ambiguous matches). Execution state (linked agents, dispatches, delegations) stays separate from business status (`pending | in_progress | waiting | blocked | done | cancelled`): only failures (`failed`/`aborted`/`canceled`) raise red `needs_review` drift alerts (`execution_failed_or_closed`), while clean exits (`closed`/`archived`) surface as neutral `pending_confirm` hints (`execution_finished_unconfirmed`) and blocking permissions trigger red `waitingPermission` indicators across the Tasks tab and cards (`BotInboxSheet` keeps `onlyDriftAlert: true` strictly for `needs_review`). When an `in_progress` task stays in `pending_confirm` beyond `guardrails.taskReconcileGraceMinutes` (default `10`, `0` disables; 24h lookback cap) based strictly on real terminal timestamps, the scheduler sends one restart-safe reconciliation reminder per `(botId, targetThreadId)` when the bot is idle, unpaused, outside quiet hours, and the original unarchived thread is not awaiting user input. Child agents created by autonomous bots pass through `guardrails.unattendedChildModeGuard` (default `"coerce"`), prioritizing native provider `modes[].isUnattended === true` (never injecting `modeId` for `pi`/`modes: []`, warn-only for `confirm`, overrideable via `team-collab.allow-interactive-mode`). Moving a task to `done`/`cancelled` warns about active lingering `executes`/`delegates` sub-agents (opt-in `archiveLingeringAgents: true` enforces `managed_bot_thread`, `shared_with_active_task`, `self_agent`, `policy_denied`, and `live_unavailable` boundaries) and cascades top-down to same-bot `autoCreated` descendants only when execution links are absent or all explicitly terminal (failing closed on `liveMap === null` or `"unknown"` statuses), stopping at cross-bot, active manual, or non-cascaded active auto-created subtrees. Users can also create, edit, assign, complete, or click **Dispatch to Bot Now** directly in the panel.
  - **Global Collaboration Topology & Task Flow Graph (`team-collab-bot-graph`)**: Open from `BotDock`, the Bot `Tasks` header, the `team-usage` Hub header, or Command Center (`team-collab-open-bot-graph`). **Global Topology** renders a 3-tier view (`Humans & Triggers -> Team Bots -> Workspaces & Agents`) with purely dynamic dual-layer `Bot <-> Bot` edges (active solid edges with severity badges plus toggleable 30-day history dashed edges persisted via `botGraphShowHistory30d`), collapses closed/archived agents into `+N archived` chips, and opens a detail drawer supporting `InPlacePermissionPanel` approvals and one-click jumps to threads/workspaces/agents. **Task Flow DAG** projects any root task across Kahn-layered columns and Bot swimlanes showing parent splits, dependency states, cross-bot handoffs, elapsed duration, blockers, and deliverable links, linking bidirectionally back to highlighted topology subgraphs. All graph queries strictly filter private bots per caller via `canMemberViewBot`.
  - **Workbench State Persistence**: Reopening a Bot remembers its last active thread (falling back under `explicit → Primary → lastThreadByBot`), unsent per-thread drafts (LRU-50), inspector tab, desktop split width, and `botGraphShowHistory30d` under `sidebar-device-prefs`.
  - Switch the active thread's model or permission mode directly in embedded native `<AgentChat>` controls, adjust persistent bot defaults from the header model badge or Inspector, and jump to the underlying native agent tab from the `⋯` menu (`+ Bot` attachment remains on human-agent sessions).

## 9. Where Data Is Stored

| Scope                  | Location                                                       | Contents                                                                                                           |
| :--------------------- | :------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| **Per Host (Daemon)**  | Paseo `host` settings (`team-collab`)                          | Member roster (non-secret fields), policy toggles, retention, daily budgets.                                       |
| **Per Host (Secrets)** | `<PASEO_HOME>/plugin-data/team-collab/secrets.json` (`0600`)   | Member SSH/Git tokens plus bot & MCP secret credentials (`botSecrets`).                                            |
| **Per Host (SQLite)**  | `<PASEO_HOME>/plugin-data/team-collab/usage.sqlite` (`0600`)   | Usage turns (including `bot:<id>`), daily rollups, handoffs, and audit logs.                                       |
| **Per Host (Bots)**    | `<PASEO_HOME>/plugin-data/team-collab/bots/` (`0600` / `0700`) | `bots-registry.json`, `bots.sqlite` (threads, structured tasks/links/deliverables, FTS5 memory, runs), `<botId>/`. |
| **Per Host (Views)**   | `<PASEO_HOME>/plugin-data/team-collab/saved-views.json`        | Team-shared sidebar Saved Views.                                                                                   |
| **Per Device (App)**   | Paseo `device` settings (`sidebar-device-prefs`) + local state | Active identity, `languageOverride`, sidebar grouping/density/pins, and Bot Dock order/collapse.                   |
