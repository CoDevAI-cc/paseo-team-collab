# Tasks: Expert Recipes Phase 3-1

- [x] Bump `BOT_MEMORY_SCHEMA_VERSION` to `18`, add WAL-safe `VACUUM INTO` pre-migration backup (`pre-v18-*.bak`), and add 8 nullable columns + 2 sparse indexes to `bot_dispatches` (dual path).
- [x] Add nullable `dispatch_id` + sparse index to `usage.sqlite` `turn_events` (dual path), optional `dispatchId` on `recordTurnEnd`, and exact-only `lookupTurnEventsForDispatches`.
- [x] Implement pure `shared/recipe-score.ts` parser, normalizers, bounds checks, and secret/path/`MEMORY.md` redaction.
- [x] Add `BotMemoryStore` scoring/query helpers (`recordDispatchScore`, `applyScoreLineToDispatch`, `listDispatchesByRecipe`, `listPendingHubReportDispatches`, `findDispatchIdForAgentTurn`) and `joinDispatchesWithTurnUsage`.
- [x] Wire minimal metadata pass-through in `server/bot-tools.ts`, `server/dispatch-executor.ts`, and `server/agent-turn-after.ts`.
- [x] Add unit tests for `SCORE:` parsing/redaction, `v17 → v18` migration & trigram preservation, `turn_events.dispatch_id` linkage/joins, and `bot_dispatch_agent` wiring.
- [x] Run targeted tests, `typecheck`, `lint`, `format:check`, `test:fast`, `pack:check`, and `openspec validate`.
