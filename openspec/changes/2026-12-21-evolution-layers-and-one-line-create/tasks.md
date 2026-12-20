# 任务清单：七层进化分界、`user_override` / `knowledge` 打通与一句话建 Bot MVP

- [x] **Group 0**：在 worktree 执行 `npm ci` 安装依赖。
- [ ] **Group 1（文档与 OpenSpec）**：创建 `openspec/changes/2026-12-21-evolution-layers-and-one-line-create/`（不归档），更新 `docs/team-bots-2026-architecture.md` 七层分界表与 v4 进化机制。
- [ ] **Group 2（`user_override` 进化目标）**：扩展 `BotEvolutionTargetSchema`，全量改造 `parseEvolutionTarget`、`bot_propose_evolution`、`resolveEvolutionProposal`、`resolveEvolutionInspectorTab`、Inbox、提案卡片、`BotWorkbenchScreen` 计数、`BotInspectorPanels` `profile` 子 tab 与 zh/en i18n，补齐单测与 UI 测试。
- [ ] **Group 3（`knowledge` 触发 + prompt v4 + 护栏口径）**：更新护栏文案与默认 `AGENTS.md` 提示，升级 `BOT_LEARNING_PROMPT_VERSION = 4` 与 `isLegacyDefaultLearningPrompt`（覆盖 v1/v2/v3），更新 learning i18n 文案，补齐调度保留与升级回归测试。
- [ ] **Group 4（`periodic-learning` 根因核查）**：已确认系人工停用与 opt-in 默认值，无代码缺陷；仅在最终回报中给出证据与建议。
- [ ] **Group 5（一句话建 Bot MVP）**：在 `BotEditorModal` 创建模式实现并发生成 `SOUL.md` / `AGENTS.md` 草稿、「AI 草稿」徽标、竞态取消、部分失败 toast 与 zh/en i18n，补齐 `tests/bots-editor-ui.test.tsx` 测试。
- [ ] **Group 6（双语用户指南）**：更新 `docs/guide.zh-CN.md` 与 `docs/guide.md`，增加七层分界表、v4 / 5 目标进化说明与一句话建 Bot 用法。
- [ ] **最终门禁**：通过 `typecheck`、`lint`、`format:check`、相关 Vitest 套、`test:fast` 与 `check:agent`，确认 `git status` 干净且未推送/未改版本/未归档。
