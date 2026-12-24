# Spec Delta: gitea-lease-and-attribution

## Purpose

Establish L1 identity binding and anti-tampering in `paseo-team-collab` (PR-1) and define the 5-PR cross-repo contract with `codevai-hub` (PR-2 to PR-5) for 4h member-activated Gitea (`git.ezcloud.cc`) ephemeral leases without L3 OS-account isolation or push proxy.

## ADDED Requirements

### Requirement: Backward-Compatible Member Hub User Binding

`TeamMemberProfileSchema` in `shared/settings.ts` SHALL include optional `hubUserId` validated as a positive integer with `.catch(undefined)`, keeping `teamCollabSettings.version` at `1` so legacy persisted settings and rosters load without migration errors. Settings UI edits SHALL preserve, validate, and clear `hubUserId` cleanly.

#### Scenario: Legacy roster without hubUserId and invalid hubUserId parse safely under v1

- **WHEN** `TeamCollabSettingsSchema` or `TeamMemberProfileSchema` parses a legacy member without `hubUserId`, a valid member with `hubUserId: 42`, or a malformed value such as `hubUserId: 0` or `"abc"`
- **THEN** `teamCollabSettings.version` remains `1`, valid `hubUserId: 42` is preserved, legacy entries omit `hubUserId` cleanly, and malformed values fall back to `undefined` without failing schema parse

### Requirement: Workspace Ownership Anti-Tampering on Assign, Handoff, and /iam

`team_collab.workspace.assign.request`, `AttributionGuard.assignWorkspaceOwner`, `team_collab.handoff.create.request`, `executeWorkspaceHandoff`, `AttributionGuard.handoffWorkspaceUnlocked` (when `targetKind === "member"`), and `/iam` SHALL reject overwriting or releasing a workspace owned by a human member (`owner.kind === "member"`) when `targetMemberId !== owner.id`, unless `actorMemberId === owner.id` or `handoffFromMemberId === owner.id` with `confirmed === true` is supplied and audited.

#### Scenario: Cross-member overwrite or direct member handoff is rejected while owner transfer and confirmed handoff succeed

- **WHEN** workspace `ws_1` is owned by `@alice` and `@bob` (or an unidentified caller) invokes `assignWorkspaceOwner`, `handoffWorkspace` (`targetKind: "member"`), `team_collab.handoff.create.request`, or `/iam` to assign `ws_1` to `@bob` or `null`
- **THEN** the operation is rejected without mutating workspace owner metadata or Git config; when `@alice` (`actorMemberId: "alice"`) releases or transfers `ws_1`, or when an explicit call passes `handoffFromMemberId: "alice"` with `confirmed: true`, the reassignment succeeds and records handoff and audit entries

### Requirement: Bot Workspace Assign and Handoff Trigger Validation

`bot_assign_workspace` and `bot_handoff_workspace` SHALL verify `triggeredByMemberId` before modifying a workspace owned by a human member. `bot_assign_workspace` SHALL require `triggeredByMemberId === owner.id`; `bot_handoff_workspace` (`targetKind === "member"`) SHALL NOT accept Bot-level `confirmed: true` alone and SHALL require `triggeredByMemberId === owner.id` or explicit `handoffFromMemberId === owner.id` with `confirmed === true`.

#### Scenario: bot_assign_workspace and bot_handoff_workspace block cross-member hijack without owner trigger or explicit confirmed handoff

- **WHEN** a bot with `triggeredByMemberId: "bob"` or `triggeredByMemberId: null` calls `bot_assign_workspace` or `bot_handoff_workspace(targetKind: "member")` on a workspace owned by `@alice` to assign it to `@charlie` or `null` with only `confirmed: true`
- **THEN** the tool returns an error without modifying workspace ownership; for `bot_handoff_workspace(targetKind: "member")`, the transfer succeeds when triggered by `@alice` (`triggeredByMemberId: "alice"`) or when explicitly passing `handoffFromMemberId: "alice"` with `confirmed: true`

### Requirement: Managed Bot Permission Hook Guard Enforcement

`index.server.ts` SHALL NOT return early from `agent.permission.before` for managed bots (`isManagedBotMetadata` or `isManagedBotDirectory`) before invoking `AttributionGuard.handleAgentPermissionBefore`. Managed bots SHALL still invoke `botDelegation.handleBotPermissionRequested` and `botRuntime.handleScheduledRunPermissionRequested`, and guard denials SHALL take full effect.

#### Scenario: Managed bot write command is intercepted by AttributionGuard

- **WHEN** a managed bot session (with `team-collab.bot-id` metadata or a managed bot `cwd` and `background: true`) triggers `agent.permission.before` with a protected Git or Gitea write command
- **THEN** `botDelegation.handleBotPermissionRequested` and `botRuntime.handleScheduledRunPermissionRequested` are called, `AttributionGuard.handleAgentPermissionBefore` executes, and a guard denial blocks the permission request via blocking decision return or `respondToPermission({ behavior: "deny" })`

### Requirement: Strict Three-Way Attribution for Gitea Writes

For Gitea (`git.ezcloud.cc`) `git commit`, `git push`, `gt`, and `tea` writes, `AttributionGuard` SHALL enforce fail-closed `actorMemberId === workspaceOwner.id === gitAuthorAndCommitter`, block command-level Git config injection (`GIT_CONFIG*`, `--config-env`, non-author `git -c`, compound `git config` + write), forbid `SYSTEM_BOT`, require bound `hubUserId`, and expose `giteaLeaseVerifier` for PR-4. GitHub-only repos keep existing boundaries.

#### Scenario: Gitea write enforces three-way consistency, config-injection blocking, hubUserId, and PR-4 lease seam

- **WHEN** a Gitea (`git.ezcloud.cc`) write command is requested by `SYSTEM_BOT`, a member lacking `hubUserId`, a mismatched `--worktree` or inline Git author/committer, a command-level config injection (`GIT_CONFIG_COUNT`, `git -c include.path=...`, or compound `git config --worktree user.name ... && git commit`), or a failing or mismatched `giteaLeaseVerifier`
- **THEN** `AttributionGuard` denies the operation fail-closed with a specific reason and actionable message

#### Scenario: Valid Gitea member write and GitHub-only repo write are permitted

- **WHEN** an authorized member with matching `actorMemberId === workspaceOwner.id`, bound `hubUserId`, and matching `--worktree` Git identity executes a Gitea (`git.ezcloud.cc`) write, or a claimed member without `hubUserId` executes `git commit` / `git push` / `gh pr create` in a GitHub-only worktree
- **THEN** `AttributionGuard` allows the operation

### Requirement: Option A Trigger Enforcement for Team Bots and Scheduled Runs

For `team` bots and unattended scheduled runs, `leaseMemberId` and Gitea write attribution SHALL use only `triggeredByMemberId` and SHALL NEVER fall back to `ownerMemberId`; runs without an explicit triggering member SHALL be blocked with a clear authorization prompt.

#### Scenario: Team bot without triggeredByMemberId and unattended scheduled run are blocked without fallback

- **WHEN** a `team` bot thread with no `createdByMemberId` or any unattended scheduled run opens a Hub lease session or requests a Gitea (`git.ezcloud.cc`) write command
- **THEN** `BotRuntime` does not fall back to `ownerMemberId` for `leaseMemberId` and `AttributionGuard` blocks the Gitea write with an explicit triggering-member authorization message

### Requirement: Cross-Repo 5-PR Lease Lifecycle and Honest L1+L2 Boundary

PR-2 and PR-3 in `codevai-hub` SHALL add 4h member-JWT-activated Gitea leases and API/UI; PR-4 in `paseo-team-collab` SHALL wire UDS credential helper, `gt`/`tea` shims, and real-time `lease.member_user_id` verification; PR-5 SHALL clean up legacy plaintext credentials and archive this change. L1+L2 SHALL prevent misuse and eliminate persistent local Gitea tokens without claiming L3 OS isolation or push proxy.

#### Scenario: PR-4 connects Hub lease verification and PR-5 completes archival

- **WHEN** PR-2 through PR-5 land across `codevai-hub` and `paseo-team-collab`
- **THEN** Gitea (`git.ezcloud.cc`) writes authenticate via 4h member-activated Hub ephemeral HTTPS tokens over UDS with real-time `lease.member_user_id` verification, legacy plaintext Gitea tokens are removed, and `openspec archive gitea-lease-and-attribution-l1-l2` succeeds
