# 技术设计：七层进化分界、`user_override` 提案、学习模板 v4 与一句话建 Bot MVP

## 1. `user_override` 进化目标与全链路穷举分支

- **契约与枚举（`shared/bots.ts`）**：`BotEvolutionTargetSchema` 增加 `"user_override"`，维持 settings `version: 1`。`resolveEvolutionInspectorTab` 显式将 `"soul"` / `"agents"` / `"user_override"` 映射至 `"setup"`，`"private_skill"` 映射至 `"capabilities"`，`"knowledge"` 映射至 `"knowledge"`。
- **SQLite 反序列化（`server/bot-memory.ts`）**：`parseEvolutionTarget` 改为穷举 `switch`，显式保留 `"user_override"`（避免回退为 `"soul"`）。
- **工具层（`server/bot-tools.ts`）**：
  - `bot_propose_evolution` 保留 `scripts/`、`profiles/`、`..`、`\0` 路径硬拒正则。
  - 更新 `title`、`description`、`target` 与 `rationale` 描述，说明 5 个可提案目标层与共享画像禁改规则；`rationale` 对 `user_override` 提示说明为何不属于共享画像且不重复已有事实（描述引导，不做硬校验）。
  - `currentContent` 读取改为穷举 `switch (input.target)`，`case "user_override"` 调用 `botStore.readUserOverride(liveBot.id)`；复用既有 no-op、dedupe、20 条 pending 上限与审计日志逻辑。
- **执行层（`server/bot-runtime.ts`）**：
  - `resolveEvolutionProposal` 的 `accept` 分支改为穷举 `switch (existing.target)`，`case "user_override"` 调用 `this.botStore.writeUserOverride(bot.id, finalMarkdown)`，默认分支以 `never` 做编译期校验。
  - `reject` 分支复用现有 `memory/anti-preferences.md` 追加逻辑，记录 `Avoid user_override proposal "..."`。
- **客户端与 i18n**：
  - `client/bot-evolution-proposals.tsx` 与 `client/bot-inbox-sheet.tsx` 改用穷举 `switch`，新增 `bots.evolutionTargetUserOverride` 与 `bots.inboxEvolutionTagUserOverride`（zh/en 同步）。
  - `client/bot-workbench-screen.tsx` 的 `pendingSetupCount` 计入 `user_override`。
  - `client/bot-inspector-panels.tsx` 计算 `pendingUserOverrideProposals`，在 `setup` -> `profile` 分段按钮显示待审计数并在顶部渲染 `BotEvolutionProposalsCard`。

## 2. 护栏口径、Prompt v4 与旧模板刷新

- **护栏文本（`server/bot-memory.ts`）**：
  `NEVER directly modify SOUL.md, AGENTS.md, private USER.md, shared profiles/, knowledge/, skill scripts/; submit soul / agents / user_override / private_skill / knowledge via bot_propose_evolution. Shared profiles (profiles/members|teams) are human-owned — never propose them.`
- **默认 `AGENTS.md` 提示（`shared/bots.ts`）**：`CUSTOM_DEFAULT_AGENTS_MD` 与 `CUSTOM_DEFAULT_AGENTS_MD_ZH` 同步补齐 `user_override`、`knowledge` 与共享画像禁提案说明。
- **学习模板 v4（`shared/bots.ts`）**：
  - `BOT_LEARNING_PROMPT_VERSION` 从 `3` 升至 `4`。
  - `buildDefaultLearningSchedule` 第 2 步补充 `[User / Team Profile]` / `USER.md`，第 5 步依次写入 7 步路由判定顺序、7 层一行定义（保留 `target='agents' (AGENTS.md)` 字面量）和 3 条 `knowledge` 正向触发规则。
  - `isLegacyDefaultLearningPrompt` 按版本号匹配未修改的 v1/v2/v3 默认模板并返回 `true`，对 v4+ 及自定义 prompt 返回 `false`（含保留 v3 标题但改写第 5 步的自定义模板）。
- **i18n 文案**：更新 `learningScheduleEnabled`、`learningLegacyPromptHint`、`toastLearningRefreshed`，反映 v4 七层路由与 `USER.md` 确认流程。

## 3. `periodic-learning` 停用根因结论

只读核查结论（无代码缺陷）：

- `bots-registry.json.bak.20261216` 与 `_backup-20261220/bots-registry.json`（2026-12-20 22:29 CST）均显示 `bot-1d4ae3`、`conductor-a9c51e`、`cto-91cc85`、`lark-c8a5d3` 的 `periodic-learning` 原为 `enabled: true`，且 `bot_trigger_runs` 留有 2026-12-15 至 2026-12-18 的 13 条执行记录（其中 `2026-12-15` 至 `2026-12-18` 为周二至周五 23:00 CST）。
- 2026-12-20 22:32 CST「方案 X」Bot 阵列重组时人工将这 4 个 Bot 的 `periodic-learning` 设为 `enabled: false`（见 `cto-91cc85/memory/topics/cross-bot-mapping.md:18`「各 Bot 每日 periodic-learning 已停用」）。
- `ez-ea7876` 与 `harness-curator-822567` 无 `periodic-learning`，原因是 `createBot` 默认将 `schedules` 初始化为 `[]`（按需手动开启）；后者配置了独立的 `weekly-harness-cycle`。
- 处理策略：不改动生产代码去自动开启或强行补建 `periodic-learning`；仅补回归测试验证 `refreshLegacyLearningSchedules` 与 `updateBot`（省略 `schedules`）完整保留用户的 `enabled` 与日程集合。

## 4. 一句话建 Bot MVP（`client/bot-editor-modal.tsx`）

- **可见性**：仅在创建模式（`!isEditing`）且 `targetHostEntry?.optimizeText` 存在时渲染，位于 `SOUL.md` 的 `AgentTextAssist` 上方。
- **并发与竞态控制**：
  - 使用 `Promise.allSettled` 并发调用两次 `targetHostEntry.optimizeText`：`fieldKind: "bot_soul"` 与 `fieldKind: "bot_agents"`，`currentText: ""`，`instruction` 为用户输入的一句话，`locale`、`actorMemberId`、`contextHints: { botName, templateId, scope }`。
  - 维护单调递增 `oneLineReqSeqRef`，在弹窗关闭/初始化、切换宿主机、切换模板预设时递增并重置 `oneLineGenerating`，防止过期响应覆盖当前草稿或触发错位 toast。
  - 仅在 `status === "fulfilled" && value.ok && value.optimizedText.trim().length > 0` 时写入对应 Markdown 并点亮「AI 草稿」徽标（复用 `styles.inlineTag`）；`AGENTS.md` 写入成功时自动展开 `showAgentsEditor`。
  - 任一调用失败则保留对应原内容并聚合 `toast.error`。不修改其他字段，不自动提交创建。
- **Web/Native 安全**：IME `onCompositionStart` / `onCompositionEnd` 限定 `Platform.OS === "web"`，全部样式符合 RN 移动端安全约束。
- **i18n**：在 `client/locales/en.json` 与 `client/locales/zh-CN.json` 新增 7 个 `oneLine*` key。
