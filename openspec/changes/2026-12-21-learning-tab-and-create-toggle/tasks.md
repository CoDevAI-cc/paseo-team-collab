# 任务清单：学习提案 Tab、创建定时学习开关与自动刷新审计

- [x] **Group 0（环境与 OpenSpec）**：在 worktree 执行 `npm ci`，创建 `openspec/changes/2026-12-21-learning-tab-and-create-toggle/`（不归档）。
- [x] **Group 1（② `createBot` 定时学习开关）**：扩展 `TeamCollabBotsCreateInputSchema`、改造 `createBot` 复用 `buildDefaultLearningSchedule`、在 `BotEditorModal` 创建模式增加默认未勾复选框与 zh-CN/en 词条，并补齐 runtime + UI 测试。
- [x] **Group 2（③ 顶级「学习提案」Tab）**：新增 `BotEvolutionRiskTierSchema` / `BotEvolutionPendingItemSchema` / 排序与 diff 工具、`evolution_list_pending` 与 `evolution_batch_accept` RPC、可复用跨 host hook、共用 `EvolutionProposalItem`、`BotLearningTab`、`index.client.tsx` screen 与命令注册、`BotInboxSheet`「查看全部」跳转及 preview mock，补齐 runtime / UI / entry 测试。
- [ ] **Group 3（审计补强）**：`refreshLegacyLearningSchedules`（及 scheduler 惰性刷新）仅在实际改写时记录 `bot.schedule.auto_refresh` 系统审计事件，补齐回归测试。
- [ ] **最终门禁**：通过 `npm run check`（`typecheck` / `lint` / `format:check` / 全量 `vitest` / `vite build` / `pack:check`）与 `npm run preview:verify`（如环境可用），保持工作区干净且不 push、不改版本、不归档。
