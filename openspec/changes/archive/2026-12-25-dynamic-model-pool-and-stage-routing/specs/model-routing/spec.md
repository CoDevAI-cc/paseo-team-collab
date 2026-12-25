# Spec Delta: model-routing

## Purpose

Eliminate hardcoded vendor model defaults from open-source routing code, add a dynamic many-to-many host model pool with zero-config cold-start recommendations, enforce exact `provider/model` soft/hard concurrency-aware stage routing, redesign the routing settings UI with dry-run preview, and retain the two generic fixes from paused PR #111.

## ADDED Requirements

### Requirement: Zero Hardcoded Vendor Model Defaults

`shared/model-routing.ts`, `server/`, and `client/` SHALL NOT hardcode concrete vendor model identifiers or `LEGACY_REVIEW_*` rewrite tables as built-in defaults, fallbacks, or UI placeholders. Built-in presets SHALL define only the five abstract tiers and eight vendor-neutral stage skeletons (`coordinator`, `scout`, `scheduled`, `impl`, `plan`, `architect`, `review`, `peak`), and `DEFAULT_PROVIDER_CONCURRENCY_LIMITS` SHALL default to `{}`.

#### Scenario: Clean host defaults contain eight stage skeletons and zero model names

- **WHEN** `HostModelRoutingSettingsSchema.parse({})` or `cloneDefaultHostModelRoutingSettings()` runs on a clean host
- **THEN** `presets` contains `coordinator`, `scout`, `scheduled`, `impl`, `plan`, `architect`, `review`, and `peak` with empty model preferences and fallbacks, `providerConcurrencyLimits` defaults to `{}`, and `ModelRouter` has no `orchestrator-neon` special-casing or `"claude"` fallback fabrication

#### Scenario: Legacy persisted model names are preserved without silent rewrite

- **WHEN** an existing `team-collab.json` contains user-saved `preferredModels`, `fallbackChain`, `disallowedFallbacks`, or `providerConcurrencyLimits` (such as `{ pi: 2 }`)
- **THEN** schema parsing preserves those values verbatim without vendor rewrite patches, and unavailable entries are skipped during availability preflight

### Requirement: Many-to-Many Dynamic Model Pool Schema at v1

`RoutingCatalogEntrySchema` SHALL support multi-tier `tiers`, `enabled`, `family`, `caps`, soft/hard concurrency limits, `excludePresets`, `thinkingOptionId`, and `source`, while staying compatible with legacy `tier`. `HostModelRoutingSettingsSchema` SHALL add ordered `tierModels`. `RoutingPresetSchema` SHALL default missing `loadBalanceMode` to `"priority"`, while `cloneDefaultRoutingPresets()` follows Decision 1B (`teamCollabSettings.version` stays `1`, zero SQLite DDL changes).

#### Scenario: Built-in skeletons follow Decision 1B while legacy presets stay priority

- **WHEN** `cloneDefaultRoutingPresets()` creates fresh presets vs `RoutingPresetSchema` parses a legacy persisted preset without `loadBalanceMode`
- **THEN** fresh `scout` and `scheduled` default to `"least_loaded"`, `impl` and `review` default to `"overflow"`, `coordinator`/`plan`/`architect`/`peak` default to `"priority"`, and the legacy persisted preset without `loadBalanceMode` parses as `"priority"`

#### Scenario: Multi-tier and legacy single-tier catalog entries parse cleanly under v1

- **WHEN** `HostModelRoutingSettingsSchema` parses a legacy entry `{ family: "x", tier: "plan", caps: {} }` alongside a new entry `{ enabled: true, family: "y", tiers: ["standard", "plan", "review"], softConcurrencyLimit: 2, hardConcurrencyLimit: 4, excludePresets: ["scout"], thinkingOptionId: "high", source: "manual" }`
- **THEN** `teamCollabSettings.version` stays `1`, `z.toJSONSchema(teamCollabSettings.schema)` succeeds, the legacy entry resolves to `["plan"]`, the new entry participates in all three tiers, and `tierModels` preserves explicit per-tier priority order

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

`ModelRouter.resolve()` SHALL filter candidates in strict order: (1) `excludePresets`, `disallowedFallbacks`, `requiredCaps`, (2) availability, hard limits, circuit breaker, `excludeProviders`, (3) heterogeneous cross-family exclusion, and (4) `loadBalanceMode` (`priority`, `overflow`, `least_loaded`) with auditable `reason` tags. `overflow` and `least_loaded` SHALL distribute only within the same-tier pool; soft saturation SHALL NEVER downgrade to `tier_down` or `default`.

#### Scenario: Soft saturation never downgrades across tiers to tier_down or default

- **WHEN** a preset uses `loadBalanceMode: "overflow"` or `"least_loaded"` with same-tier candidates `A` (`soft=2, hard=4, active=3`) and `B` (`soft=2, hard=4, active=2`) plus a `tier_down` / `default` candidate `C` (`active=0`)
- **THEN** `ModelRouter` selects same-tier `B` (lowest occupancy) and does NOT downgrade to `C`; `C` is eligible ONLY if both `A` and `B` are eliminated by Stage 2 hard filtering (unavailable, circuit open, excluded, or hard-limited)

#### Scenario: Overflow spills past soft-saturated primary and falls back without false circuit_open

- **WHEN** a preset uses `loadBalanceMode: "overflow"` with candidates `A` (`soft=2, hard=4`) and `B` (`soft=2, hard=4`)
- **THEN** when `A` has `active=2` and `B` has `active=0`, `ModelRouter` selects `B` with `concurrency_overflow:A->B` in `reason`; when `A` has `active=3` and `B` has `active=2` (all soft-saturated, none at hard limit), `ModelRouter` selects `B` (lowest occupancy ratio), records a saturation `concurrency_overflow` tag in `reason`, and does NOT return `circuit_open`

#### Scenario: Least-loaded picks lowest occupancy and respects earlier filter stages

- **WHEN** a `review` preset uses `heterogeneous: true` and `loadBalanceMode: "least_loaded"` with producer family `"alpha"`, candidate `A` (family `"beta"`, `excludePresets: ["review"]`), candidate `B` (family `"alpha"`, `active=0/4`), candidate `C` (family `"beta"`, `active=4/4` hard-limited), and candidate `D` (family `"beta"`, `active=1/4`)
- **THEN** stage 1 drops `A`, stage 2 drops `C`, stage 3 drops same-family `B`, and stage 4 selects `D` with an auditable `least_loaded:` entry in `decision.reason`

### Requirement: Read-Only Pool Inspection and Dry-Run Preview RPCs

The plugin SHALL expose `team_collab.model_routing.pool.inspect.request` and `team_collab.model_routing.preview.request` via `definePermittedRpc` (`daemon.read`) with bounded provider timeouts. Dry-run preview SHALL evaluate unsaved draft settings against live concurrency and circuit states without mutating runtime state or writing audit events.

#### Scenario: Dry-run preview evaluates unsaved draft with zero side effects

- **WHEN** a client calls `team_collab.model_routing.preview.request` with unsaved `draftSettings`, `presetId: "review"`, and `producerProvider`
- **THEN** the RPC returns the resolved candidate, auditable `reason`, and per-candidate filter trace for the draft while leaving persisted settings, active concurrency counts, circuit breakers, and `audit_events` untouched

### Requirement: Productized Model Routing Settings UI

`client/model-routing-settings-section.tsx` SHALL provide three responsive blocks across Web, Desktop, and Mobile: dynamic host model pool management, tier queue and stage preset orchestration, and a live dry-run routing preview bar using monotonic request guards and zero CSS-only native styles.

#### Scenario: Settings section renders three blocks cleanly in desktop and narrow layouts

- **WHEN** an admin opens the model routing section in Desktop, Web, or narrow Mobile layouts (`npm run preview:verify`)
- **THEN** the UI renders the pool editor, tier/stage orchestrator, and live preview bar with zero console errors, preserves manual edits on re-detect, and validates `softConcurrencyLimit <= hardConcurrencyLimit` before saving

### Requirement: Leaf Native Subagent Guard and Explicit Bot Model Precedence

`server/dispatch-guards.ts` SHALL strip Antigravity native subagent tools (`invoke_subagent`, `define_subagent`, `swarm`, `run_workflow`) on leaf sessions and append `[Leaf Dispatch Guard]`. `server/bot-runtime.ts` SHALL honor an explicit bot `provider`/`model` on `hop === 0` for `manual` and `delegation` threads when `routingPolicy.defaultPresetId` is omitted, while keeping `hop > 0` failover and `scheduled`/`background` routing intact.

#### Scenario: Leaf sessions block native subagents and explicit bot models survive hop 0

- **WHEN** a leaf child opens with native subagent tools in `request.tools`, or a bot with explicit `provider`/`model` and no `defaultPresetId` starts a `manual` thread on `hop === 0`
- **THEN** `applyDispatchOpenBeforeGuard` strips the four native subagent tools and appends `[Leaf Dispatch Guard]`, and `createManagedThreadAgent` routes `hop === 0` to the bot's explicit model while still failing over on `hop > 0`
