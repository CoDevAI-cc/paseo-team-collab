# Tasks: Bot Task Hygiene and Guardrails

## Batch 0: OpenSpec

- [x] Create `proposal.md`, `design.md`, `tasks.md`, and delta specs under `openspec/changes/bot-task-hygiene-and-guardrails/`.
- [x] Pass `openspec validate bot-task-hygiene-and-guardrails --strict`.

## Batch 1: Tiered Drift Alerts (Mechanism 1 + CTO Refinement #1)

- [x] Extend `shared/bot-tasks.ts`, `shared/bots.ts`, `shared/bot-contracts.ts`, `shared/bot-graph-model.ts`.
- [x] Update `server/bot-memory.ts`, `server/bot-task-service.ts`, `server/bot-runtime.ts`, `server/bot-task-tools.ts`, `server/bot-graph-service.ts`.
- [x] Update `client/locales/{en,zh-CN}.json`, `client/bot-tasks-panel.tsx`, `client/bot-workbench-screen.tsx`, `client/bot-task-flow-view.tsx`, `client/bot-graph-detail-drawer.tsx`, and `preview/host.tsx`.
- [x] Update and add unit/UI tests across task, graph, dock, workbench, and runtime suites.

## Batch 2: 10m Idle Auto-Reconciliation Nudge (Mechanism 2 + CTO Refinement #2)

- [x] Add guardrail fields and `isBotWithinQuietHours` helper in `shared/bots.ts` and constants in `shared/bot-tasks.ts`.
- [x] Migrate `bots.sqlite` `v6 -> v7` in `server/bot-memory.ts` with `last_reconcile_fingerprint`, `last_reconcile_nudged_at`, and `last_terminal_at`.
- [x] Persist `last_terminal_at`, add `backgroundWorkCount` to `LiveAgentMeta`, and implement strict trusted-timestamp candidate collection in `server/bot-task-service.ts`.
- [x] Implement batched atomic claim-before-send reconciliation in `server/bot-scheduler.ts` and wire in `index.server.ts` (plus preserve new guardrail fields in `client/bot-skills-triggers-panels.tsx`).
- [x] Add migration, restart-idempotency, quietHours, paused, asks_user, archived-thread, and untrusted-timestamp tests.

## Batch 3: Unattended Child `modeId` Guardrail (Mechanism 3 + CTO Refinement #3)

- [x] Add `extractProviderModeCapabilities` (supporting `isUnattended`) in `shared/bot-model-picker.ts`.
- [x] Add `unattendedChildModeGuard`, extended `getBotModePermissivenessRank`, `resolveUnattendedChildModeCandidates`, and `evaluateUnattendedChildModeGuard` in `shared/bots.ts`.
- [x] Fix `bot_dispatch_agent(action="create")` in `server/bot-tools.ts`, add operating guideline sentence in `server/bot-memory.ts`, and wire `agent.create.before` / `agent.create.after` in `index.server.ts`.
- [x] Add tests covering `antigravity` `isUnattended`, fallback providers, `pi` (`modes: []`), `confirm`, `block`, escape hatch, and human foreground pass-through.

## Batch 4: Terminal Lingering Sub-Agents & Host Real-Payload Contract Tests (Mechanisms 4 + 5)

- [x] Add `BotTaskLingeringAgentSchema`, `archiveLingeringAgents` input, and `lingeringAgents` output in `shared/bot-tasks.ts` and `shared/bot-contracts.ts`.
- [x] Implement `inspectAndHandleLingeringAgentsOnTerminal` with 4 protection boundaries in `server/bot-task-service.ts` and expose in `server/bot-task-tools.ts`.
- [x] Add dismissible lingering banner and opt-in archive action in `client/bot-tasks-panel.tsx` and locales.
- [x] Add `tests/host-payload-contracts.test.ts` validating strict `PluginHookAgent` and `PluginHookPayload` contracts.

## Batch 5: Docs, Preview Showcase, Screenshots & Final Verification

- [x] Update `preview/showcase.ts`, `docs/host-runtime-deltas.md`, `docs/team-bots-2026-architecture.md`, `docs/guide*.md`, `README*.md`, and `OVERVIEW*.md`.
- [x] Run `npm run preview:verify` and refresh sanitized screenshots via `npm run screenshots` if needed.
- [x] Run `openspec validate bot-task-hygiene-and-guardrails --strict`, `npm run check:agent`, and `npm run preview:verify`.

## Review & Archive

- [x] Resolve Round 1 Tier 2 review findings (3 HIGH, 2 MEDIUM, 2 LOW) with regression tests (commit `1a1768e`).
- [x] Pass Round 2 independent dual-axis review (`b3484b2b`): **APPROVE** (0 CRITICAL/HIGH/MEDIUM/LOW).
- [x] Archive OpenSpec change into living specs (`openspec archive bot-task-hygiene-and-guardrails -y`).
