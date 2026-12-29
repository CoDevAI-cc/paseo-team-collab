# Spec Delta: shell-policy-and-gitea-lease

## Purpose

Unify Shell lexing and Git command policy inspection into a single pure, zero-I/O module (`C2`), consolidate Gitea session lease bootstrapping, UDS script protocol templates, and four-tier multi-repo lease adjudication (`C1`), preserve PR #141 human-readable lease metadata, and provide a controlled, memory-only short-lived Gitea lease path for interactive Bot main sessions (such as OPS) without weakening L1 attribution or L2 credential isolation.

## ADDED Requirements

### Requirement: Single Zero-IO Shell Lexer and Three-View Git Command Policy (C2)

The plugin SHALL provide a single zero-I/O module (`server/shell-git-policy.ts`, forbidding `node:fs`, `node:child_process`, and `node:net`) backing all three views: protected Git/Forge write inspection, strict read-only shell allowlist evaluation, and lexical target-repo extraction. Legacy exports in `server/attribution-guard.ts`, `server/dispatch-guards.ts`, and `server/gitea-uds-server.ts` SHALL delegate to this module so no duplicate shell lexer remains.

#### Scenario: ANSI-C, locale, backslash, and prefix-wrapper evasions are caught consistently across views

- **WHEN** a command attempts to bypass detection via ANSI-C or locale quoting (such as `git $'push' origin main`, `$'git' commit -m x`, `git $'\x70ush'`, or `$"git" push`), backslash/quote splitting (`g\it p"us"h`), `env -S "git push"`, `command -p gt pr create`, or `git -c core.sshCommand=... push`
- **THEN** `evaluateReadonlyShellCommand` rejects the command as unsafe (`allowed: false`) and `inspectProtectedGitWriteCommand` marks it as protected (and records forbidden config/override flags where applicable) without missing the write operation

#### Scenario: Safe read-only git reflog/peel chains remain allowed while mutating flags and redirections are blocked

- **WHEN** a read-only dispatched agent runs `cd /repo && git log @{1}..HEAD` or `git show HEAD^{tree}` versus `git log --rotate-to=x`, `git diff --output=/tmp/a`, `git branch -D main`, `echo {a,b}`, `git status > /tmp/out`, or `git status $(id)`
- **THEN** the safe `cd && git` and reflog/peel commands return `allowed: true`, while every mutating flag, unsafe brace expansion, redirection, or command substitution returns `allowed: false`

#### Scenario: Lexical target-repo extraction ignores commit message literals

- **WHEN** a user runs `git commit -m "fix --repo evil/repo"` in a workspace whose remote is `org/real-repo`
- **THEN** `extractGitTargetRepoFromCommand` does not treat `--repo evil/repo` inside the commit message argument as the command's target repository

### Requirement: Unified Gitea Session Lease Bootstrap and PR #141 Metadata Preservation (C1)

`AttributionGuard.handleAgentOpenBefore` and `BotRuntime.handleAgentOpenBefore` SHALL delegate Gitea UDS registration, shim injection, strict-host propagation, and bounded prewarm resolution to `server/gitea-session-bootstrap.ts`. All registration, prewarm, and reopen paths SHALL preserve PR #141 sanitized metadata (`botName`, `workspaceName`, `taskTitle`, `replacesLeaseId`, and default purpose strings) via `HubLeaseBroker`.

#### Scenario: Human workspace and managed bot sessions share one bootstrap path and preserve PR #141 metadata

- **WHEN** a human-claimed Gitea workspace session or a member-triggered managed bot workspace session opens on a strict Gitea host
- **THEN** both invoke `bootstrapGiteaSession`, register UDS IPC credentials with sanitized `workspaceName` (plus `botName` and `taskTitle` for bots), enforce the configured bounded open timeout, and never inject plaintext Gitea tokens into the agent environment

#### Scenario: Expired lease reopen propagates PR #141 metadata and replacesLeaseId

- **WHEN** a previously active Gitea lease expires and UDS triggers a reopen request
- **THEN** the reopen request carries the session's `botName`, `workspaceName`, `taskTitle`, and `replacesLeaseId` through `HubLeaseBroker` sanitization, omitting empty fields to remain compatible with Hub strict schema validation

### Requirement: Unified UDS Client Script Templates and Host PR #13 Compatibility (C1)

`server/git-configurator.ts` SHALL generate both `git-cred-uds.mjs` and `gitea-cli-uds.mjs` from shared UDS transport and error-formatting templates (`server/gitea-uds-script-templates.ts`). Generated scripts SHALL preserve `MISSING_SESSION_IPC` fail-closed diagnostics when `TEAM_COLLAB_CRED_SOCK` or `TEAM_COLLAB_CRED_IPC_TOKEN` is absent, exit 0 for non-`get` operations and GitHub hosts, and remain orthogonal to host-side background `git fetch` noise reduction (`goodideal/paseo#13`).

#### Scenario: Missing session IPC fails closed without leaking credentials or colliding with GitHub/non-get paths

- **WHEN** `git-cred-uds.mjs` or `gitea-cli-uds.mjs` runs against a strict Gitea host without `TEAM_COLLAB_CRED_SOCK` or `TEAM_COLLAB_CRED_IPC_TOKEN`
- **THEN** the script exits non-zero with `MISSING_SESSION_IPC` and an actionable diagnostic distinguishing missing IPC from unapproved Hub JWT leases, while `store`/`erase` and `github.com` requests still exit 0 cleanly

### Requirement: Single Four-Tier Multi-Repo Lease Adjudicator (C1)

Both `GiteaUdsServer.handleRequest` and `createGiteaLeaseVerifier` SHALL call `evaluateGiteaMultiRepoLease` in memory-only `server/gitea-lease-decision.ts` (forbidding `node:fs`). Lookup order SHALL strictly follow four tiers: (1) active lease for target `repoSlug`, (2) unexpired pending approval for target `repoSlug`, (3) latest status for target `repoSlug`, and (4) narrow-scope hint for another active lease or `LEASE_MISSING`.

#### Scenario: Multi-repo lease on Repo A never shadows Repo B status across UDS and permission verification

- **WHEN** a member holds an active lease for `org/repo-a` and an expired or pending lease for `org/repo-b`, and executes a write targeting `org/repo-b`
- **THEN** both `createGiteaLeaseVerifier` and `GiteaUdsServer.handleRequest` adjudicate against `org/repo-b` via the same four-tier evaluator (returning pending/expired/reopen status for `org/repo-b` instead of falsely reporting `org/repo-a` scope denial unless `org/repo-b` has no lease record at all)

### Requirement: Scoped Short-Lived Gitea Leases for Interactive Bot Main Sessions (OPS)

Interactive, non-scheduled Bot main sessions in non-Git Bot data directories SHALL support `bot_main_scoped` UDS sessions only with verified Option A `triggeredByMemberId`, bound `hubUserId`, and a non-empty deterministic `repoSlugs` allowlist (no wildcard). Leases SHALL be requested on-demand per target repo with default 1800s TTL (hard cap 3600s), PR #141 metadata, human Hub approval, and full L1 attribution checks.

#### Scenario: Interactive OPS main session pushes to an owned Gitea repo after human Hub approval without borrowing CTO

- **WHEN** a bound member (`@jerry`, `hubUserId: 7`) interacts with OPS in its Bot data directory, OPS has `org/app` in its member-owned allowed workspace intersection, and OPS runs `git -C <owned-worktree> push`
- **THEN** `bootstrapGiteaSession` registers a `bot_main_scoped` UDS session with `repoSlugs: ["org/app"]` and no plaintext token; on first write without an active lease, the broker requests a single-repo short-lived lease (`ttlSec <= 3600`, default `1800`) with sanitized `botName`, `workspaceName`, and `taskTitle` and surfaces the Hub `approvalUrl`; after `@jerry` approves in Hub, retrying the push passes L1 attribution and redeems a single-use token over UDS directly inside OPS

#### Scenario: Unattended, scheduled, unowned, or out-of-scope OPS main session requests fail closed

- **WHEN** an OPS scheduled run, an interactive session lacking `triggeredByMemberId`, or an OPS command targeting a repo owned by another member or outside `allowedProjectKeys` attempts a Gitea write or UDS credential lookup
- **THEN** no `bot_main_scoped` lease is issued or redeemed, `bot.ownerMemberId` is never used as a fallback, and the request is denied with an explicit reason (`MISSING_TRIGGERED_BY_MEMBER`, `ACTOR_OWNER_MISMATCH`, or `REPO_SCOPE_DENIED`)

### Requirement: Memory-Only Storage, Audit, and Revocation for Scoped Bot Main Leases

All `bot_main_scoped` IPC tokens, active leases, and pending approvals SHALL remain strictly memory-only per §12.6 with zero `bots.sqlite` schema changes (`user_version` stays `16`) and zero plaintext token logging. Audit events SHALL reuse `"policy_guard"` with masked lease IDs, and closing/archiving the session, reassigning target workspaces, deleting/detaching the bot, or reloading the plugin SHALL immediately forget the session and revoke scoped leases best-effort.

#### Scenario: Scoped OPS short-lived lease is revoked on session close, workspace handoff, or plugin reload

- **WHEN** a `bot_main_scoped` OPS session closes or is archived, its target workspace is reassigned to another member, or the plugin reloads
- **THEN** the UDS session token is forgotten immediately, scoped leases are revoked best-effort via `HubLeaseBroker`, no lease token or IPC secret is persisted to disk or `bots.sqlite`, and stale IPC credentials are rejected fail-closed
