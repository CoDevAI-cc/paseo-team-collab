# 任务清单

- [x] 扩展 `BotHubBindingSchema`（`lastSyncedDetailDigest`、`lastSyncedAt`）并在 `bot_hub_attach` 绑定/重绑时重置为 `null`。
- [x] 在 `server/bot-store.ts` 实现 `readHubBaselineSnapshot` / `writeHubBaselineSnapshot`（`0o600` 原子写、防 symlink、Zod 校验）。
- [x] 新增纯函数 `shared/hub-three-way-merge.ts`（diff3、冲突保护、预算兜底、冲突标记检测）及单测。
- [x] 在 `server/hub-baseline-client.ts` 新增 `fetchTeamBotBlueprintDetail`，在 `server/hub-blueprint-sync.ts` 实现 `previewBlueprintForBot` / `applyBlueprintForBot` 及测试。
- [x] 新增纯函数 `shared/hub-skill-preflight.ts` 与 `server/hub-skill-promoter.ts`（受控来源、先预检后网络、PR-only、零原文泄露）及测试。
- [x] 新增 3 个 RPC（`shared/bot-contracts.ts`、`index.server.ts`、`server/bot-runtime.ts`）、3 个 Bot 工具（`server/bot-tools.ts`）与 `triggeredByMemberId` 透传，并更新提示词约定与架构文档。
- [x] 完成 `tests/bots-hub-binding.test.ts` 回归扩展与全套校验命令（typecheck、lint、format、vitest、preview build、openspec validate）。
