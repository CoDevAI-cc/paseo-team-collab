# Tasks: Collab Graph PR-E2 Schedule Toggle & Rerun

- [x] Verify `bot_trigger_runs.cooldown_key` and `idx_bot_trigger_runs_cooldown` exist with no DB schema upgrade needed.
- [x] Add `proposal.md`, `design.md`, `tasks.md`, and `specs/schedule-toggle/spec.md` and validate with `openspec validate`.
- [x] Extend `shared/bot-graph-model.ts` and `shared/bot-contracts.ts` with toggle/rerun RPCs and minimal topology fields.
- [x] Add `BotMemoryStore` read helper for latest cooldown timestamp and batch cooldown lookup.
- [x] Implement `BotScheduler.toggleSchedule`, `BotScheduler.rerunFailedSchedule`, and `triggerManualRun` cooldown/source propagation.
- [x] Wire `BotGraphService` topology fields (`canEdit`, `updatedAt`, `lastRunId`, `lastRunSource`, `isSchedule`, `cooldownUntil`) and register RPCs in `index.server.ts`.
- [x] Expose client RPC wrappers in `client/host-registry.ts`, `index.client.tsx`, and `preview/host.tsx`.
- [x] Update drawer `定时` tab (`client/bot-graph-detail-drawer.tsx`), `client/bot-graph-screen.tsx`, and `client/locales/{zh-CN,en}.json`.
- [x] Update `preview/showcase.ts` with realistic schedule states (enabled, paused, failed rerunnable, 30s cooldown, non-schedule failed, `!canEdit`).
- [x] Add unit and UI tests for auth fail-closed, optimistic lock conflict, concurrent toggles, non-schedule rerun rejection, 30s cooldown, idempotency, audit logging, and drawer UI copy/states.
- [x] Run targeted tests, full verification gate chain, `openspec validate`, and `npm run preview:verify`.
- [x] Address Round 2 review, visual QA, and CMO copy findings in an atomic follow-up commit.
