# Spec Delta: unified-dispatch-model-routing

## Purpose

Introduce layered configuration (host, bot, repo), dynamic model routing with capability and heterogeneous review checks, provider parameter adaptation, and Scheme B runtime dispatch guards across Phase 1 (PR-1 to PR-4), plus a reserved `BudgetRoutingAdvisor` interface for Phase 2.

## ADDED Requirements

### Requirement: Layered Configuration Without Schema Bumps or SQLite DDL

The plugin SHALL persist host routing defaults under `teamCollabSettings.modelRouting` at `version: 1`, persist optional per-bot overrides under `BotDefinitionSchema.routingPolicy` with defensive per-field and per-override `.catch(undefined)` fallbacks and explicit `null` clearing, and load optional repository overrides from `<repo>/.paseo/team-collab.json` via a bounded `cwd + mtimeMs` cache (`<= 200` entries) without changing SQLite DDL.

#### Scenario: Corrupt modelRouting or bot routingPolicy preserves valid data

- **WHEN** `teamCollabSettings` contains invalid `modelRouting` fields or `bots-registry.json` contains a bot with a corrupt `routingPolicy` or corrupt nested `presetOverrides` entry
- **THEN** host settings fall back cleanly per field at `version: 1`, the bot is retained with valid sibling overrides intact, and `z.toJSONSchema(teamCollabSettings.schema)` succeeds

#### Scenario: Explicit null clears bot routingPolicy

- **WHEN** `BotStore.patchBot` or `BotRuntime.updateBot` passes `routingPolicy: null`
- **THEN** the persisted bot record unsets `routingPolicy` instead of keeping the previous policy

#### Scenario: Repo config caches by cwd and mtimeMs and bumps high-risk paths

- **WHEN** `<repo>/.paseo/team-collab.json` defines `highRiskPaths` matching `targetPaths`
- **THEN** the loader caches reads by `cwd + mtimeMs`, silently returns `null` when missing or corrupt, rejects `..` or null bytes in path matching, and bumps the routing tier by one step (capped at `max`)

### Requirement: ModelRouter Snapshot Preflight, Precedence, and Heterogeneous Review

`ModelRouter` SHALL read provider snapshots only via `shared/bot-model-picker.ts` decoders with a 30s TTL and `2000ms` timeout cache (never caching failures, reading raw `.entries`, or calling `providers.refresh()`). It SHALL resolve `profile > triggerSource > bot.routingPolicy.defaultPresetId > impl`, filter by `requiredCaps`, and prefer a different provider and family when `heterogeneous` is `true` and a producer is known.

#### Scenario: Heterogeneous review degrades explicitly when allowed

- **WHEN** `heterogeneous === true`, a producer provider/family is known, and no eligible candidate belongs to a different provider and family while `allowHeterogeneousDegradation` is `true`
- **THEN** `ModelRouter` selects an independent same-family candidate, sets `heterogeneousDegraded: true` and `fallbackUsed: true`, includes `heterogeneous_degraded` in `reason` and `[Routing]` output, and logs `bot.routing.fallback`

#### Scenario: Heterogeneous review blocks when degradation is disabled

- **WHEN** `heterogeneous === true`, no eligible heterogeneous candidate exists, and `allowHeterogeneousDegradation` is `false`
- **THEN** `ModelRouter` returns `{ ok: false, reason: "heterogeneous_unavailable" }` and `bot_dispatch_agent(action="create")` returns `isError: true`

### Requirement: ProviderParamAdapter Compatibility

`ProviderParamAdapter` SHALL normalize `provider/model` specs, omit `modeId` for providers exposing `modes: []` (such as `pi`), validate `thinkingOptionId` against target model `thinkingOptions` (falling back to `defaultThinkingOptionId` or omitting it when unsupported), and preserve `evaluateUnattendedChildModeGuard` (`coerce`, `warn`, `block`) semantics.

#### Scenario: Dispatching to pi omits modeId and invalid thinkingOptionId

- **WHEN** `bot_dispatch_agent(action="create")` routes to provider `pi` with `modes: []` and an unsupported `thinkingOptionId`
- **THEN** `agents.create` receives neither `modeId` nor the unsupported `thinkingOptionId`

### Requirement: Scheme B Leaf Isolation and LAZY_TOOL_CONFIG Sanitization

Dispatched children SHALL default to `leaf: true` across presets unless explicitly overridden (`leaf: false`). Leaf children SHALL receive `TEAM_COLLAB_DISPATCH_LEAF=1`, have nested dispatch tools stripped in `agent.open.before`, and be blocked from calling `bot_dispatch_agent`, logging `bot.dispatch.leaf_blocked`. `LAZY_TOOL_CONFIG` SHALL accept only safe relative paths without `..`, absolute prefixes, control chars, or shell metacharacters.

#### Scenario: Leaf child cannot spawn nested dispatches

- **WHEN** a child session marked `leaf === true` opens or attempts to invoke `bot_dispatch_agent`
- **THEN** nested dispatch tools are stripped during `agent.open.before`, `bot_dispatch_agent` returns `isError: true`, and `bot.dispatch.leaf_blocked` is recorded in `audit_events`

### Requirement: Strictly Ordered Read-Only Dispatch Guard

In `agent.permission.before`, guards SHALL run in order `AttributionGuard -> ReadonlyDispatchGuard -> Plan Gate`. `ReadonlyDispatchGuard` SHALL unconditionally return `undefined` for `kind === "plan"`. For `readonly` children, it SHALL deny write/edit tools and non-allowlisted or mutating shell commands, emitting redacted `bot.dispatch.readonly_blocked` and skipping Plan Gate.

#### Scenario: Read-only child blocks mutating shell command before Plan Gate

- **WHEN** a `readonly === true` child requests a shell command such as `git diff --output=/tmp/x`, `sed -i`, `echo hi > a.txt`, or `rm foo`
- **THEN** `ReadonlyDispatchGuard` denies the request, records `bot.dispatch.readonly_blocked` with `redactSecrets` applied, and skips Plan Gate

#### Scenario: Plan requests always pass ReadonlyDispatchGuard

- **WHEN** a `readonly === true` child submits a permission request with `kind === "plan"`
- **THEN** `ReadonlyDispatchGuard` returns `undefined` so Plan Gate continues normally

### Requirement: Circuit Breaker and Cross-Provider Rollover Relay (PR-2)

The runtime SHALL maintain per-provider circuit breaker state (`failureThreshold`, `cooldownSec`, `quotaMaxCooldownSec`) and trigger failover on `firstByteTimeoutSec` timeouts. When relaying across providers on either human or automated primary threads with `autoRolloverPrimaryThreads` enabled, the runtime SHALL preserve the original thread history and create a rollover continuation session whose first message starts with `[Routing] 原计划 X -> 实际 Y`.

#### Scenario: Automated primary thread rolls over on provider failure

- **WHEN** a primary thread's provider exceeds `failureThreshold` or `firstByteTimeoutSec` and a healthy fallback candidate exists
- **THEN** the runtime creates a continuation session without mutating the original thread history and prefixes the first continuation message with `[Routing] 原计划 <planned> -> 实际 <actual>`

### Requirement: Explicit Switching, Plan Step-Down, and Stuck Auto-Escalation (PR-3)

The runtime SHALL allow explicit `profile` or `provider` switching, support automatic step-down after Plan Gate approval via `stepDownOnPlanApprove`, and enforce bounded stuck auto-escalation (`maxAutoStepsPerTask`). By default, `loop:*` conditions SHALL open a read-only `advisor` diagnosis session, while consecutive outer-loop failures reaching `failureStreakThreshold` SHALL stop the old session first and open a writable `takeover` session.

#### Scenario: Stuck loop and outer-loop failures use distinct escalation modes

- **WHEN** a task hits `loop:*` versus consecutive outer-loop failures reaching `failureStreakThreshold`
- **THEN** `loop:*` launches a read-only `advisor` session and consecutive outer-loop failures stop the previous session before launching a writable `takeover` session

### Requirement: UI Configuration and Documentation Delivery (PR-4)

PR-4 SHALL expose host `modelRouting` and bot `routingPolicy` settings and routing badges in `client/`, verify desktop/narrow Dark/Light layouts with `npm run preview:verify`, update `docs/guide.md` and `docs/guide.zh-CN.md`, and archive the OpenSpec change.

#### Scenario: Settings and guide document routing behavior

- **WHEN** PR-4 is delivered
- **THEN** operators can inspect and edit routing settings in the UI with zero console errors during `npm run preview:verify`, and user guides match runtime behavior

### Requirement: Reserved Phase 2 BudgetRoutingAdvisor Interface

`shared/model-routing.ts` SHALL export `BudgetRoutingAdvisorContext`, `BudgetRoutingAdvisorDecision`, `BudgetRoutingAdvisor`, and `NOOP_BUDGET_ROUTING_ADVISOR`. `ModelRouter` SHALL accept an optional `BudgetRoutingAdvisor` (defaulting to `NOOP_BUDGET_ROUTING_ADVISOR`) and apply `downgradeToTier` when returned.

#### Scenario: Custom BudgetRoutingAdvisor downgrades requested tier

- **WHEN** a custom `BudgetRoutingAdvisor` returns `{ downgradeToTier: "fast", forbidEscalation: true }`
- **THEN** `ModelRouter` resolves candidates against tier `fast` while the default `NOOP_BUDGET_ROUTING_ADVISOR` leaves the requested tier unchanged
