# Tasks: Offline Memory Dreaming Consolidation (PR-M2)

- [x] Author OpenSpec proposal, design, tasks, and spec delta under `openspec/changes/memory-dreaming-consolidation/`.
- [x] Extend `BotMemoryPolicySchema` in `shared/bots.ts` with `dreamingEnabled`, `dreamingMode`, and `dreamingCooldownHours` (backward-compatible `.catch().default()`).
- [x] Harden `classifyMemoryRelPath` in `shared/bots.ts` with case-insensitive `memory/private/` matching.
- [x] Clarify responsibility split between `periodic-learning` and offline dreaming in `buildDefaultLearningSchedule` without bumping `BOT_LEARNING_PROMPT_VERSION`.
- [x] Implement `server/bot-memory-dreamer.ts` with fingerprinting, cooldown, quiet hours, budget guardrail, concurrency lock, prompt injection guards, writable allowlist, `redactSecrets`, `.dream-proposals/` store, PR-M1 snapshot integration, FTS sync, and 5 observability metrics.
- [x] Add 3 RPC contracts (`team-collab.bots.memory-dream.run`, `.proposals`, `.apply`) in `shared/bot-contracts.ts` and wire handlers + `BotScheduler.onTick` in `index.server.ts`.
- [x] Add unit tests in `tests/bot-memory-dreamer.test.ts` covering all 6 acceptance criteria and boundary security cases.
- [x] Validate OpenSpec and run full verification gate chain (`typecheck`, `lint`, `format:check`, `test:agent`, preview build, `pack:check`).
