# 技术设计：学习提案 Tab、创建定时学习开关与自动刷新审计

## 1. ② `createBot` 定时学习开关

- **契约（`shared/bot-contracts.ts`）**：抽出 `TeamCollabBotsCreateInputSchema` 并新增 `enablePeriodicLearning: z.boolean().optional()`；`teamCollabBotsUpdateRpc.input` 不加该字段。
- **服务端（`server/bot-runtime.ts`）**：`createBot(input, paseo, locale?)` 在生成 `botId` 并检查重名后计算：
  - `enablePeriodicLearning` 为 `true` 时：`[buildDefaultLearningSchedule({ id: botId, name: input.name, scope: input.scope }, locale)]`。
  - 否则：`input.schedules ?? []`。
  - 校验时传入计算后的 `resolvedSchedules`。
- **客户端（`client/bot-editor-modal.tsx`）**：仅创建模式（`!isEditing`）在「记忆策略」区块下渲染复选框（`accessibilityRole="checkbox"`，默认 `false`），文案 `bots.enablePeriodicLearningCheckbox`（zh-CN/en 同步）；勾选时在 `createBot` 载荷中传 `enablePeriodicLearning: true`。

## 2. ③ 顶级「学习提案」Tab（方案 A）

### 契约与纯函数（`shared/bots.ts`、`shared/bot-contracts.ts`）

- 常量：`TEAM_BOT_LEARNING_SCREEN_ID = "team-collab.bots.learning"`（同时从 `client/messages.ts` 导出）。
- 风险映射：`resolveEvolutionRiskTier(target)` 使用穷举 `switch`：
  - `knowledge` -> `low`（rank 0）
  - `private_skill` -> `medium`（rank 1）
  - `user_override` / `agents` / `soul` -> `high`（rank 2）
- 摘要结构 `BotEvolutionPendingItemSchema`：含 `proposalId`、`botId`、`botName`、`target`、`skillId`、`targetPath`、`relPath`、`title`、`rationale`、`createdAt`、`riskTier`、`currentMarkdown`、`proposedMarkdown`、`canEdit`。
- 排序函数 `sortPendingEvolutionItems`：`riskTier` 升序 -> `createdAt` 降序 -> `proposalId` 升序。
- 文本 diff：`computeProposalLineDiff(currentMarkdown, proposedMarkdown)`，统一 `\r\n` 为 `\n`；`currentMarkdown === ""` 时全标 `add`；规模 `<= 120_000` 用 DP LCS，否则线性前/后缀裁剪；连续超过 4 行 `context` 折叠为前 2 行 + `ellipsis` + 后 2 行。
- 新增 RPC：
  - `team_collab.bots.evolution_list_pending.request`：输入 `{ actorMemberId?, target? }`，输出 `{ hostId, items }`。
  - `team_collab.bots.evolution_batch_accept.request`：输入 `{ botId, proposalIds, actorMemberId, decisionNote? }`，输出 `{ ok, accepted, proposals }`。
  - 既有 `team_collab.bots.evolution_resolve.request` 语义保持不变。

### 服务端（`server/bot-memory.ts`、`server/bot-runtime.ts`、`index.server.ts`）

- `BotMemoryStore.listPendingEvolutionProposalsForBots(botIds, { target?, limit? })` 返回完整提案行（上限 500）。
- `BotRuntime.listPendingEvolutionProposals` 按 `canMemberViewBot` 过滤可见 Bot，通过 `readCurrentEvolutionMarkdown` 现读磁盘内容（文件不存在时返回 `""`，`AGENTS.md` 缺失也不回退默认模板），附上 `relPath`、`riskTier`、`canEdit` 并排序。
- `BotRuntime.batchAcceptEvolutionProposals` 先执行 `assertCanEdit`，再对去重后的全部 `proposalIds` 做原子预检（归属、pending 状态、`target === "knowledge"`、`normalizeKnowledgeRelPath` 路径合法性）；任一条失败则整批抛出明确错误且不做任何文件或数据库写入；全部通过后逐条落盘、`resolveEvolutionProposal` 并记 `bot.evolution.accept` 审计（`detail` 标 `batch: true`）。

### 客户端（`client/bot-evolution-hooks.ts`、`client/bot-evolution-proposals.tsx`、`client/bot-learning-tab.tsx`、`client/bot-inbox-sheet.tsx`、`client/host-registry.ts`、`index.client.tsx`）

- `fetchAcrossTeamCollabHosts` 隔离单 host 异常；`useCrossHostPendingEvolutions` 参照 `BotInboxSheet` 的逐 host 拉取合并模式（含 `fetchSeqRef` 竞态防护、`mountedRef` 与 `deepJsonEqual`），订阅 `subscribeTeamBotsChanged`。
- `EvolutionProposalItem` 从 `bot-evolution-proposals.tsx` 抽出供 Inspector 与 `BotLearningTab` 共用；支持 `showRiskBadge`、`requireDiffBeforeAccept`（未展开过 diff 时禁用同意按钮并在 `onPress` 内二次拦截，驳回按钮不受影响）与 `expandLabelKey`（Inspector 保留 `bots.evolutionExpandAction` 兼容既有测试，`BotLearningTab` 用 `bots.evolutionExpandDiffAction`）。
- `BotLearningTab` 顶部展示总待审数角标（跨全部 target）与刷新按钮、target 筛选条、空态提示（中文含「下次定时学习 23:00」）；正文按 `hostId:botId` 分组，组内风险升序；仅 `knowledge` 子组提供「全部同意」，`private_skill` 与高风险层级无批量入口且要求先展开 diff。
- `index.client.tsx` 注册 `team-collab.bots.learning` screen 与命令中心项 `team-collab-open-bot-learning`（中英文 keywords）。
- `BotInboxSheet` 复用 `fetchAcrossTeamCollabHosts`，进化区标题右侧增加「查看全部」跳转并关闭弹窗，其余不变。

## 3. 审计补强

- `shared/bots.ts` 导出 `detectLegacyLearningPromptVersion(prompt)`：匹配 `periodic learning cycle (vN)` 返回 `vN`，否则返回 `v1`。
- `server/bot-runtime.ts` `refreshLegacyLearningSchedules` 与 `server/bot-scheduler.ts` `resolveUpToDateSchedule` 仅在 `refreshed === true` 时写 1 条审计记录：
  - `category: "policy_change"`、`action: "bot.schedule.auto_refresh"`、`riskLevel: "info"`
  - `actorSource: "system"`、`actorId: "system"`、`targetOwnerId: bot.ownerMemberId`
  - `summary`: `Auto-refreshed periodic-learning schedule for bot '<botId>' (<from> -> <to>)`
  - `detail`: `{ botId, scheduleId, fromVersion, toVersion }`
  - 未改写时不写审计记录。
