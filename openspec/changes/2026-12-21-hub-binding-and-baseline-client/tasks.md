# 任务清单

- [x] 在 `shared/bots.ts` 新增 `normalizeHubBaseUrl`、`BotHubBindingStateSchema`、`BotHubBindingSchema` 及 `BotDefinitionSchema.hubBinding`（optional）。
- [x] 在 `server/bot-store.ts` 新增 `patchBot` 并在 `server/hub-credentials.ts` 实现惰性凭据读取与校验（含 `tests/hub-credentials.test.ts`）。
- [x] 在 `server/hub-baseline-client.ts` 实现 `fetchTeamBotsBaseline` 与 `syncBaselineForBot`（含 `tests/hub-baseline-client.test.ts`）。
- [x] 在 `server/bot-tools.ts` 新增 `bot_hub_status`、`bot_hub_attach`、`bot_hub_detach`、`bot_sync_baseline` 并同步 `server/bot-memory.ts` 提示词约定（含 `tests/bots-hub-binding.test.ts`）。
- [x] 更新 `docs/team-bots-2026-architecture.md` §12.2 与新增 §12.4，创建并校验 OpenSpec change（暂不归档）。
