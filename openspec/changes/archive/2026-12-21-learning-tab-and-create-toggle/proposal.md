# 提案：顶级「学习提案」Tab、`createBot` 定时学习开关与自动刷新审计

> 本变更在 `paseo-team-collab` 中补齐三项能力：创建 Bot 时可勾选启用定时复盘学习（默认不勾选）、新增跨 Bot 顶级「学习提案」页面与 `knowledge` 批量同意 RPC，以及为 `refreshLegacyLearningSchedules` 实际改写行为补充系统审计记录。

## 1. 背景与目标

- PR-A（`dfcdf41`）已打通 `user_override` 进化目标、prompt v4 七层路由与一句话创建 MVP，但创建 Bot 时缺少显式开启定时学习的选项。
- 现有进化提案只能逐个 Bot 打开 Workbench Inspector 处理，缺乏跨 Bot 汇总视图、风险分层排序与 diff 审阅保护。
- `refreshLegacyLearningSchedules` 自动改写旧版 `periodic-learning` 提示词时未写审计日志，排查自动迁移时缺少记录。

## 2. 范围

- **② `createBot` 定时学习开关**：`TeamCollabBotsCreateInputSchema` 新增可选布尔字段 `enablePeriodicLearning`（update schema 不加）；`createBot` 在生成 `botId` 后复用 `buildDefaultLearningSchedule`；`BotEditorModal` 仅在创建模式的「记忆策略」区块下提供默认未勾选的复选框。
- **③ 顶级「学习提案」Tab（方案 A）**：
  - 新增 `BotEvolutionRiskTierSchema`（`knowledge` = `low`，`private_skill` = `medium`，`user_override` / `agents` / `soul` = `high`）与待审提案摘要 `BotEvolutionPendingItemSchema`。
  - 新增 RPC `team_collab.bots.evolution_list_pending.request`（跨 Bot、可按 `target` 过滤、现读 `currentMarkdown`、按 `riskTier` 升序与 `createdAt` 降序排序）。
  - 新增 RPC `team_collab.bots.evolution_batch_accept.request`（仅允许 `knowledge` 整批原子校验后写入；单条 `evolution_resolve` 语义保持不变）。
  - 从 `client/bot-evolution-proposals.tsx` 抽出共用 `EvolutionProposalItem`（支持展开 diff、`requireDiffBeforeAccept` 护栏与风险标签）。
  - 抽出可复用多 host 拉取工具与 hook（`client/bot-evolution-hooks.ts`），供 `BotLearningTab` 与 `BotInboxSheet` 共用。
  - 新增 `client/bot-learning-tab.tsx` 并注册 screen `team-collab.bots.learning` 与命令中心入口；`BotInboxSheet` 进化区标题右侧增加「查看全部」跳转入口。
- **审计补强**：`refreshLegacyLearningSchedules`（及 `bot-scheduler.ts` 的惰性刷新路径）仅在实际改写某 Bot 的 `periodic-learning` 时写入 1 条 `bot.schedule.auto_refresh` 审计记录（`actorSource: "system"`，`actorId: "system"`，`summary` 含 `botId` 与 `from -> to` 版本）。

## 3. 不做清单

- 不强行开启用户已停用或未开启的 `periodic-learning`。
- 不允许对非 `knowledge` 层级（`private_skill`、`user_override`、`agents`、`soul`）执行批量同意。
- 不修改 `tests/cross-host-handoff.test.ts`，不升级 `package.json` 版本号，不归档本 OpenSpec 变更。
