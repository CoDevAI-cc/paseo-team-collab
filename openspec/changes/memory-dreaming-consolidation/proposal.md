# Change: Offline Memory Dreaming Consolidation (PR-M2)

## Why

Bot memory accumulates duplicate entries, stale facts, and contradictions against read-only `knowledge/` docs over time. Existing `periodic-learning` focuses on 7-day work digests and `bot_propose_evolution`, which is too expensive and noisy for routine memory cleanup. PR-M2 adds an opt-in, low-cost offline dreaming pass that detects contradictions and either saves structured `str_replace` proposals under `.dream-proposals/` or safely applies them with PR-M1 pre-overwrite snapshots.

## What Changes

- **`shared/bots.ts`**:
  - Add 3 backward-compatible fields to `BotMemoryPolicySchema` (`dreamingEnabled: false`, `dreamingMode: "proposal"`, `dreamingCooldownHours: 24` in range `6..168`) using `.catch().default()`, without bumping settings `version: 1` or modifying `client/` / `preview/`.
  - Harden `classifyMemoryRelPath` with case-insensitive (`/i`) matching for `memory/private/<id>/...` so macOS case variants like `memory/Private/alice/prefs.md` stay isolated as `private`.
  - Add a minimal responsibility-split note in `buildDefaultLearningSchedule` step 4 so `periodic-learning` defers cross-file conflict resolution and knowledge-contradiction cleanup to offline dreaming (keeping `BOT_LEARNING_PROMPT_VERSION = 4`).
- **`server/bot-memory-dreamer.ts`**:
  - Stateless background agent runner following `BotTextOptimizer` (`background: true`, `autoArchive: true`, isolated `_dreamer` cwd, internal metadata tag) using `ModelRouter.resolve({ profile: "scheduled", triggerSource: "scheduled", readonly: true, leaf: true })` (fast tier), with injectable runner for zero-LLM unit tests.
  - Scans `MEMORY.md`, recent `memory/daily/*.md`, `memory/topics/*.md`, `memory/learned-*.md`, `memory/anti-preferences.md`, and read-only `knowledge/` (authoritative reference only). Hard-excludes `memory/private/**` (case-insensitive), `SOUL.md`, `AGENTS.md`, `USER.md`, `profiles/**`, `.memory-snapshots/**`, and `.dream-proposals/**`.
  - Enforces 0-token SHA-256 content fingerprinting (`_state.json`), per-bot cooldown (`bot_trigger_runs`, `trigger_id="memory:dream"`), global concurrency = 1 lock, quiet hours, daily budget guardrail, prompt-injection delimiters, strict Zod output validation, writable path allowlist, and bidirectional `redactSecrets`.
  - Stores proposals in `<botDir>/.dream-proposals/<proposalId>.json` (`0o700`/`0o600`, atomic write, rolling cap of 20, excluded from FTS and `bot_evolution_proposals`).
  - Applies ops safely with `expectedSha256` optimistic concurrency check, `coreMemoryMaxBytes` enforcement, PR-M1 `saveMemorySnapshot` (fail-closed), `applyExactLiteralReplace`, and `indexMemoryDoc` FTS refresh.
  - Emits 5 observability metrics through `UsageLedger.recordAuditEvent` and `bot_trigger_runs` (zero new tables).
- **`shared/bot-contracts.ts` & `index.server.ts`**:
  - Add 3 RPC contracts conforming to `^[a-z][a-z0-9.-]*$`: `team-collab.bots.memory-dream.run`, `team-collab.bots.memory-dream.proposals`, and `team-collab.bots.memory-dream.apply`.
  - Wire `BotMemoryDreamer.runForAllEligibleBots` into `BotScheduler.onTick` after `foldExpiredDailyMemoriesForAllBots`.

## Out of Scope (Non-Goals)

- Any `bots.sqlite` or `usage.sqlite` schema change (`BOT_MEMORY_SCHEMA_VERSION` stays `18`).
- Any `client/` or `preview/` UI configuration screen.
- Any edits to `shared/recipe-score.ts`, `shared/live-issue.ts`, or `server/routing-escalation.ts`.
- Writing to or modifying `knowledge/`, `memory/private/`, `memory/daily/`, `SOUL.md`, `AGENTS.md`, `USER.md`, or `profiles/`.
