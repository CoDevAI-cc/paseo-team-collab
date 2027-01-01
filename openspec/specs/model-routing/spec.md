# model-routing Specification

## Purpose

Eliminate hardcoded vendor model defaults from open-source routing code, add a dynamic many-to-many host model pool with zero-config cold-start recommendations, enforce exact `provider/model` soft/hard concurrency-aware stage routing, redesign the routing settings UI with dry-run preview, and retain the two generic fixes from paused PR #111.

## Requirements

### Requirement: Zero Hardcoded Vendor Model Defaults

`shared/model-routing.ts`, `server/`, and `client/` SHALL NOT hardcode concrete vendor model identifiers or `LEGACY_REVIEW_*` rewrite tables as built-in defaults, fallbacks, or UI placeholders. Built-in presets SHALL define only the five abstract tiers and eight vendor-neutral stage skeletons (`coordinator`, `scout`, `scheduled`, `impl`, `plan`, `architect`, `review`, `peak`), and `DEFAULT_PROVIDER_CONCURRENCY_LIMITS` SHALL default to `{}`.

#### Scenario: Clean host defaults contain eight stage skeletons and zero model names

- **WHEN** `HostModelRoutingSettingsSchema.parse({})` or `cloneDefaultHostModelRoutingSettings()` runs on a clean host
- **THEN** `presets` contains `coordinator`, `scout`, `scheduled`, `impl`, `plan`, `architect`, `review`, and `peak` with empty model preferences and fallbacks, `providerConcurrencyLimits` defaults to `{}`, and `ModelRouter` has no `orchestrator-neon` special-casing or `"claude"` fallback fabrication

#### Scenario: Legacy persisted model names are preserved without silent rewrite

- **WHEN** an existing `team-collab.json` contains user-saved `preferredModels`, `fallbackChain`, `disallowedFallbacks`, or `providerConcurrencyLimits` (such as `{ pi: 2 }`)
- **THEN** schema parsing preserves those values verbatim without vendor rewrite patches, and unavailable entries are skipped during availability preflight

### Requirement: Many-to-Many Dynamic Model Pool Schema at v1

`RoutingCatalogEntrySchema` SHALL support multi-tier `tiers`, expanded `caps` (adding optional `coding`, `computerUse`, `chineseCopy`), concurrency limits, `excludePresets`, `thinkingOptionId`, and read-only legacy `tier` compatibility. `HostModelRoutingSettingsSchema` SHALL add optional `scenarios`, `providerReadonlySupport`, and `readonlyGuardMode` (default `"strict"`), keeping `version = 1` with zero DDL changes and omitting legacy `catalog.tier` on new writes.

#### Scenario: Built-in skeletons follow Decision 1B while legacy presets stay priority

- **WHEN** `cloneDefaultRoutingPresets()` creates fresh presets vs `RoutingPresetSchema` parses a legacy persisted preset without `loadBalanceMode`
- **THEN** fresh `scout` and `scheduled` default to `"least_loaded"`, `impl` and `review` default to `"overflow"`, `coordinator`/`plan`/`architect`/`peak` default to `"priority"`, and the legacy persisted preset without `loadBalanceMode` parses as `"priority"`

#### Scenario: Multi-tier and legacy single-tier catalog entries parse cleanly under v1

- **WHEN** `HostModelRoutingSettingsSchema` parses a legacy entry `{ family: "x", tier: "plan", caps: {} }` alongside a new entry `{ enabled: true, family: "y", tiers: ["standard", "plan", "review"], softConcurrencyLimit: 2, hardConcurrencyLimit: 4, excludePresets: ["scout"], thinkingOptionId: "high", source: "manual" }`
- **THEN** `teamCollabSettings.version` stays `1`, `z.toJSONSchema(teamCollabSettings.schema)` succeeds, the legacy entry resolves to `["plan"]`, the new entry participates in all three tiers, and `tierModels` preserves explicit per-tier priority order

#### Scenario: Expanded capabilities and L3 scenarios parse cleanly under v1 alongside legacy configs

- **WHEN** `HostModelRoutingSettingsSchema` parses a legacy config without `scenarios` or `readonlyGuardMode` alongside a config with `caps: { coding: true, computerUse: true, chineseCopy: true }`, `scenarios`, and `providerReadonlySupport`
- **THEN** `teamCollabSettings.version` stays `1`, `z.toJSONSchema(teamCollabSettings.schema)` succeeds, missing `scenarios` defaults to `{}`, and missing `readonlyGuardMode` defaults to `"strict"`

#### Scenario: UI and recommender persist tiers array without regenerating legacy catalog.tier

- **WHEN** an admin edits a catalog entry's tier membership in the pool editor or runs pool recommendation
- **THEN** the persisted catalog entry writes `tiers: [...]` without emitting a duplicate legacy `tier` field

### Requirement: Vendor-Agnostic Dynamic Cold-Start Recommendation

When host `catalog` and `tierModels` are empty, the runtime SHALL synthesize a recommended model pool and ordered tier queues from live `paseo.providers.snapshot()` data (decoded via `shared/bot-model-picker.ts`) and `ModelsDevPricingService` metadata (`supportsTools`, `supportsVision`, `supportsReasoning`, `family`) using vendor-agnostic heuristics without mutating persisted settings or overwriting `manual` entries.

#### Scenario: Zero-config host resolves all stages with or without pricing cache

- **WHEN** `hostSettings.catalog` and `hostSettings.tierModels` are empty and the host snapshot exposes selectable models (both when `models.dev` cache is warm and when it is offline or disabled)
- **THEN** the recommender produces non-empty ordered candidates for `fast`, `standard`, `plan`, `review`, and `max` without calling `providers.refresh()` on the routing hot path, prioritizes cross-family ordering for `review` when multiple families exist, and leaves persisted settings unchanged until saved

### Requirement: Dual-Layer Concurrency Accounting

`RoutingFailoverManager` SHALL preserve provider-level hard ceilings (`providerConcurrencyLimits`) and track exact `provider/model` active counts against `softConcurrencyLimit` and `hardConcurrencyLimit` across acquire, transfer, turn lifecycle, and release. Soft limits SHALL NEVER block slot acquisition.

#### Scenario: Provider hard limit and model hard limit both gate acquisition while soft limit does not

- **WHEN** a candidate has `softConcurrencyLimit: 2`, `hardConcurrencyLimit: 4`, and its provider has `providerConcurrencyLimits: 5`
- **THEN** slot acquisition succeeds when model active count is `2` or `3` (`softSaturated: true`, `hardLimited: false`), fails once model active count reaches `4` or provider active count reaches `5`, and releases both counts atomically on turn end or agent archive

### Requirement: Four-Stage Concurrency-Aware Routing Pipeline

`ModelRouter.resolve()` SHALL order candidates as `explicitProvider` -> L3 `scenario` -> `preset.primary` head -> `preset.preferredModels` & L2 `tierModels` -> `fallbackChain` -> `default` without skipping `tierModels` when `preset.primary` is set. Stages 1–4 SHALL filter constraints, read-only support, availability/hard limits, cross-family heterogeneity, and same-tier `loadBalanceMode`. Thinking precedence SHALL be `explicit > scenario > fallback > catalog > preset > snapshotDefault`.

#### Scenario: Soft saturation never downgrades across tiers to tier_down or default

- **WHEN** a preset uses `loadBalanceMode: "overflow"` or `"least_loaded"` with same-tier candidates `A` (`soft=2, hard=4, active=3`) and `B` (`soft=2, hard=4, active=2`) plus a `tier_down` / `default` candidate `C` (`active=0`)
- **THEN** `ModelRouter` selects same-tier `B` (lowest occupancy) and does NOT downgrade to `C`; `C` is eligible ONLY if both `A` and `B` are eliminated by Stage 2 hard filtering (unavailable, circuit open, excluded, or hard-limited)

#### Scenario: Overflow spills past soft-saturated primary and falls back without false circuit_open

- **WHEN** a preset uses `loadBalanceMode: "overflow"` with candidates `A` (`soft=2, hard=4`) and `B` (`soft=2, hard=4`)
- **THEN** when `A` has `active=2` and `B` has `active=0`, `ModelRouter` selects `B` with `concurrency_overflow:A->B` in `reason`; when `A` has `active=3` and `B` has `active=2` (all soft-saturated, none at hard limit), `ModelRouter` selects `B` (lowest occupancy ratio), records a saturation `concurrency_overflow` tag in `reason`, and does NOT return `circuit_open`

#### Scenario: Least-loaded picks lowest occupancy and respects earlier filter stages

- **WHEN** a `review` preset uses `heterogeneous: true` and `loadBalanceMode: "least_loaded"` with producer family `"alpha"`, candidate `A` (family `"beta"`, `excludePresets: ["review"]`), candidate `B` (family `"alpha"`, `active=0/4`), candidate `C` (family `"beta"`, `active=4/4` hard-limited), and candidate `D` (family `"beta"`, `active=1/4`)
- **THEN** stage 1 drops `A`, stage 2 drops `C`, stage 3 drops same-family `B`, and stage 4 selects `D` with an auditable `least_loaded:` entry in `decision.reason`

#### Scenario: Non-empty preset.primary no longer skips L2 tierModels fallback

- **WHEN** a preset defines `primary: "prov-a/m1"` and `tierModels.standard` contains `["prov-a/m1", "prov-b/m2"]`, and `"prov-a/m1"` is eliminated by Stage 2 circuit breaker or hard concurrency limit
- **THEN** `ModelRouter` selects same-tier `"prov-b/m2"` from `tierModels.standard` instead of dropping straight to `fallbackChain` or `default`

#### Scenario: Model-level catalog thinkingOptionId takes precedence over preset default

- **WHEN** a preset sets `thinkingOptionId: "high"`, the selected model catalog entry sets `thinkingOptionId: "medium"`, and neither explicit nor scenario `thinkingOptionId` is provided
- **THEN** `ModelRouter` requests `"medium"` (validated by `adaptProviderParams`) instead of overwriting the model-level setting with `"high"`

### Requirement: Read-Only Pool Inspection and Dry-Run Preview RPCs

The plugin SHALL expose `team_collab.model_routing.pool.inspect.request` and `team_collab.model_routing.preview.request` via `definePermittedRpc` (`daemon.read`) with bounded provider timeouts. Dry-run preview SHALL evaluate unsaved draft settings against live concurrency and circuit states without mutating runtime state or writing audit events.

#### Scenario: Dry-run preview evaluates unsaved draft with zero side effects

- **WHEN** a client calls `team_collab.model_routing.preview.request` with unsaved `draftSettings`, `presetId: "review"`, and `producerProvider`
- **THEN** the RPC returns the resolved candidate, auditable `reason`, and per-candidate filter trace for the draft while leaving persisted settings, active concurrency counts, circuit breakers, and `audit_events` untouched

### Requirement: Productized Model Routing Settings UI

`client/model-routing-settings-section.tsx` and `client/model-routing-preview-bar.tsx` SHALL provide three responsive blocks across Web, Desktop, and Mobile, omit empty `fallbackChain: []` on save when unconfigured, surface explicit validation errors when preview draft parsing fails instead of falling back to persisted settings, and align `escalationTarget` helper copy with its accepted formats.

#### Scenario: Settings section renders three blocks cleanly in desktop and narrow layouts

- **WHEN** an admin opens the model routing section in Desktop, Web, or narrow Mobile layouts (`npm run preview:verify`)
- **THEN** the UI renders the pool editor, tier/stage orchestrator, and live preview bar with zero console errors, preserves manual edits on re-detect, and validates `softConcurrencyLimit <= hardConcurrencyLimit` before saving

#### Scenario: Preview bar reports invalid draft instead of silently previewing persisted settings

- **WHEN** `HostModelRoutingSettingsSchema.safeParse(draft)` fails in `ModelRoutingPreviewBar`
- **THEN** the preview bar does NOT invoke `team_collab.model_routing.preview.request` with `draftSettings: undefined`, and instead displays an explicit inline schema validation error indicating the offending field

#### Scenario: Saving presets without fallback rules omits empty fallbackChain arrays

- **WHEN** an admin saves routing settings where a preset has no fallback candidates configured
- **THEN** the serialized preset payload omits `fallbackChain` rather than materializing `fallbackChain: []` across every preset

### Requirement: Leaf Native Subagent Guard and Explicit Bot Model Precedence

`server/dispatch-guards.ts` SHALL strip Antigravity native subagent tools (`invoke_subagent`, `define_subagent`, `swarm`, `run_workflow`) on leaf sessions and append `[Leaf Dispatch Guard]`. `server/bot-runtime.ts` SHALL honor an explicit bot `provider`/`model` on `hop === 0` for `manual` and `delegation` threads when `routingPolicy.defaultPresetId` is omitted, while keeping `hop > 0` failover and `scheduled`/`background` routing intact.

#### Scenario: Leaf sessions block native subagents and explicit bot models survive hop 0

- **WHEN** a leaf child opens with native subagent tools in `request.tools`, or a bot with explicit `provider`/`model` and no `defaultPresetId` starts a `manual` thread on `hop === 0`
- **THEN** `applyDispatchOpenBeforeGuard` strips the four native subagent tools and appends `[Leaf Dispatch Guard]`, and `createManagedThreadAgent` routes `hop === 0` to the bot's explicit model while still failing over on `hop > 0`

### Requirement: Deterministic Business Scenario Routing Layer (L3)

`ModelRouter.resolve()` and `bot_dispatch_agent` SHALL support deterministic L3 scenario matching via `explicit scenario > exact recipeId (matchRecipes) > labels/tag (matchTags)` without ML or LLM classifiers. A matched enabled scenario SHALL union `requiredCaps`, preserve stricter `readonly: true`, prepend `preferredModels` ahead of L2 `tierModels`, and append `scenario:<id>` to `decision.reason`.

#### Scenario: Recipe dispatch deterministically matches L3 scenario and enforces caps

- **WHEN** `bot_dispatch_agent` creates a child session with `recipe: "cto-ui-visual-qa@v2"` and host settings define an enabled scenario `ui-visual-qa` with `matchRecipes: ["cto-ui-visual-qa"]`, `requiredCaps: ["vision", "tools"]`, and `preferredModels: ["prov-a/vision-fast"]`
- **THEN** `ModelRouter` matches `ui-visual-qa`, filters out candidates lacking `vision` or `tools`, prioritizes `"prov-a/vision-fast"` ahead of `tierModels`, and includes `scenario:ui-visual-qa` in `decision.reason`

#### Scenario: Explicit scenario overrides recipe match and unknown scenario falls back cleanly

- **WHEN** a dispatch supplies both `scenario: "high-risk-review"` and `recipe: "cto-frontend-impl@v2"`, or supplies an unconfigured scenario ID
- **THEN** the explicit configured scenario wins when present, and an unconfigured scenario ID records a non-fatal fallback tag and resolves through the standard L2 `tierModels` pipeline without throwing

### Requirement: Prompt Cache Session Stickiness and Switch Allowlist

Active sessions SHALL retain their initially resolved `(provider, model, thinkingOptionId)` across follow-up `action: "send"` calls and multi-turn loops to preserve Prompt Cache prefixes. Model switching SHALL occur ONLY on allowlisted boundaries: create/first-byte failover relay (`hop > 0`), Plan Gate `stepDownOnPlanApprove`, `RoutingEscalationService`, explicit `bot_switch_model_tier`, or `autoRolloverPrimaryThreads`.

#### Scenario: Follow-up send preserves active model despite L3 preference or soft saturation

- **WHEN** an active child agent is running on `prov-a/m1` and the parent bot sends a follow-up prompt via `bot_dispatch_agent(action="send")` while `prov-a/m1` is soft-saturated or L3 scenario ordering has changed
- **THEN** `DispatchExecutor.executeSend` delivers the prompt to the existing agent without invoking `ModelRouter` or switching its model

### Requirement: Provider Read-Only Capability Matrix and Hard Guard

When `readonly === true`, `ModelRouter` SHALL resolve each provider's read-only level (`native_readonly_mode`, `tool_strip_enforced`, `prompt_only`) from `providerReadonlySupport` or snapshot modes. Under `readonlyGuardMode: "strict"`, Stage 1 SHALL reject `prompt_only` candidates (`readonly_unsupported`), `adaptProviderParams` SHALL preserve native read-only modes without writable coercion, and `applyDispatchOpenBeforeGuard` SHALL strip write tools.

#### Scenario: Codex without native read-only mode is rejected from readonly routing under strict guard

- **WHEN** `ModelRouter.resolve()` runs with `readonly: true`, `readonlyGuardMode: "strict"`, and candidate `codex/gpt-6.2-sol` whose provider snapshot exposes only `["auto", "auto-review", "full-access"]` alongside `antigravity/gemini-4-neon` (which supports read-only enforcement)
- **THEN** Stage 1 eliminates `codex/gpt-6.2-sol` with `reason: "readonly_unsupported"` and routes to `antigravity/gemini-4-neon`; if only `prompt_only` candidates exist, `resolve()` returns `{ ok: false, reason: "readonly_unsupported" }`

#### Scenario: Provider with native unattended read-only mode is selected without writable coercion

- **WHEN** a provider snapshot exposes `{ id: "read-only", isUnattended: true, isReadonly: true }` (or equivalent host capability) and `ModelRouter.resolve()` runs with `readonly: true`
- **THEN** Stage 1 admits the provider, `adaptProviderParams` selects `modeId: "read-only"`, and `evaluateUnattendedChildModeGuard` does NOT coerce it to `"auto"` or `"full-access"`

#### Scenario: Read-only open-before guard strips write tools from request.tools

- **WHEN** `applyDispatchOpenBeforeGuard` runs for a dispatched child marked `readonly: true` with `request.tools` containing both read tools and write tools (`write_file`, `edit_file`)
- **THEN** write tools are stripped from `request.tools` in addition to appending `[Read-Only Dispatch Guard]`

### Requirement: Legacy Field Decoupling and Escalation Target Contract Consistency

`RoutingEscalationService` SHALL resolve catalog tiers via `resolveCatalogEntryTiers()` instead of reading only the deprecated single-value `catalog[spec].tier` field, and SHALL resolve `preset.escalationTarget` consistently whether configured as a preset ID (matching `hostSettings.presets`) or as a `provider/model` spec.

#### Scenario: Escalation resolves tier from multi-tier catalog entries and handles preset ID targets

- **WHEN** `RoutingEscalationService` escalates a task with `escalationTarget: "peak"` or `escalationTarget: "prov-a/heavy"` where `catalog["prov-a/heavy"]` defines `tiers: ["max", "plan"]` without a legacy `tier` field
- **THEN** `"peak"` resolves via `hostSettings.presets.peak` (`tier: "max"`) instead of being passed as `explicitProvider: "peak"`, and `"prov-a/heavy"` resolves its tier as `"max"` via `resolveCatalogEntryTiers()`

### Requirement: Post-Execution Working Tree Dirty Guard (Scheme C) and Bypass Closure

All read-only create paths (`executeCreate`, `executeUnroutedCreate`, `armFirstByteWatch` relay, and `executeRemoteCreate`) SHALL enforce `readonlyGuardMode` (default `"strict"`). Local `readonly: true` dispatches SHALL capture `readonlyBaseline` into `metadata["team-collab.routing"]` via `inspectWorkingTreeDigest` (skipping non-Git/bare/empty repos with `warn`), refresh on `executeSend`, and emit `bot.dispatch.readonly_violation` plus `[READONLY_VIOLATION -> NO_APPROVE]` on digest drift.

#### Scenario: Local readonly create, relay, and send capture or refresh baseline without blocking non-Git dirs

- **WHEN** `DispatchExecutor` runs `executeCreate`, `armFirstByteWatch` relay create, or `executeSend` for a `readonly: true` session in a valid Git repo vs a non-Git, bare, or empty repo
- **THEN** valid Git repos persist `readonlyBaseline` (`workingTreeDigest`, `sourceHeadSha`, `sourceBranch`, `isDirty`, `dirtyFileCount`, `capturedAt`) in `metadata["team-collab.routing"]` (without storing file contents or calling `ModelRouter` on `executeSend`), while non-Git/bare/empty repos log a warning, skip dirty checks, and succeed

#### Scenario: Turn settlement reports readonly violation on new dirty changes and stays silent when clean

- **WHEN** `handleAgentTurnAfter` runs for a `readonly: true` session with `readonlyBaseline` whose working tree digest changed vs stayed unchanged
- **THEN** changed digests emit exactly one `bot.dispatch.readonly_violation` audit event (`policy_guard`, redacted, no file plaintext) and inject `[READONLY_VIOLATION -> NO_APPROVE]` into the result summary, while unchanged digests emit no violation event and keep the summary untouched

#### Scenario: Close hook verifies working tree before cleanup and deduplicates with turn-after

- **WHEN** `agent.close.after` fires for a `readonly: true` session with `readonlyBaseline` and dirty changes (either before or after `agent.turn.after`)
- **THEN** the hook reads `readonlyBaseline` and inspects the working tree BEFORE clearing runtime/routing state, emitting `bot.dispatch.readonly_violation` at most once for the same `(agentId, baselineDigest, currentDigest)` pair

#### Scenario: Remote and unrouted create paths cannot bypass strict readonly capability guard

- **WHEN** `executeRemoteCreate` or `executeUnroutedCreate` runs with `readonly: true` under `readonlyGuardMode: "strict"` and a `prompt_only` provider
- **THEN** both paths reject creation with `errorCode: "readonly_unsupported"` and record a `policy_guard` `bot.dispatch.readonly_blocked` audit event; when the provider exposes a native read-only mode, both preserve it instead of coercing to an unattended writable mode
