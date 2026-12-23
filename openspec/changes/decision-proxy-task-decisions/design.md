# 技术设计：代理决策层与任务自动决策关联

## 1. 存储与审计边界

- **单一业务库 `bots/bots.sqlite`**（`BOT_MEMORY_SCHEMA_VERSION` 13 -> 14）：
  - `bot_task_decisions`：保存每次升级评估结果、风险档位、状态、执行人、选项、置信度、命中先例与规则、`commit_after` 和推翻记录。建立 4 条索引：`(task_id, created_at DESC)`、`(status, commit_after)`、`(delegation_id)`、`(bot_id, status, overridden_at DESC)`。
  - `decision_precedents`：保存成员级决策先例、`domain`、匹配模式、`preferred_choice`、`risk_floor`、来源、权重、推翻计数与状态。建立索引：`(owner_member_id, status, domain)`。
  - 写入带 `task_id` 的决策时，在同一 `BEGIN IMMEDIATE ... COMMIT` 事务内向 `bot_task_events` 追加 `decision_recorded` 事件。禁止写入 `bot_task_links` 和 `bot_task_deliverables`。
- **审计库 `usage.sqlite`**：`AuditCategorySchema` 新增 `"decision_proxy"`。每次写入 `audit_events` 的 `detail` 由 `buildCompactDecisionAuditDetail` 生成紧凑合法 JSON，Unicode 码点上限控制在 480（严格低于 `usage-ledger.ts` 的 500 截断线），始终保留 `decidedBy`、`decisionId`、`taskId`、`riskTier`、`proxyMode` 5 个字段。
- **策略设置**：`shared/settings.ts` 保持 `version: 1`，新增 `decisionProxy` 对象并紧跟 `dailyWorkspaceBudgetUsd` 放置，每字段配置 `.catch(...).default(...)`。切换 `mode` 离开 `shadow` 时，`policy.update` 审计风险记为 `high`。

## 2. 零委派深度占用与内部隔离

- 复用 `server/bot-text-optimizer.ts` 的临时单轮无工具调用模式：`cwd = bots/_decision-proxy`、`background: true`、`autoArchive: true`、`labels` 与 `metadata` 写入 `TEAM_COLLAB_INTERNAL_META_KEY = "decision-proxy"`。
- 该调用不走 `bot_delegations`，不消耗 `MAX_BOT_DELEGATION_DEPTH`。
- 评估调用使用 `extractProviderSnapshotEntries` 解析 provider（禁止直读 raw `.entries`），硬超时 `15_000ms`，并发上限 2，在 `finally` 中清理定时器并归档临时 agent 与 workspace。
- `shared/bots.ts` 新增 `isInternalDecisionProxyAgentRecord` 并纳入 `isInternalBotAgentRecord` 和 `isInternalBotWorkspaceRecord`，`index.server.ts` 8 处钩子守卫全部跳过该内部 agent，不修改 `isInternalOptimizerAgentRecord` 原语义。

## 3. 三色硬判、物理不可降级与 fail-closed 回退

1. **规则短路 `L3 -> L2 -> L1`**：仅使用安全小写子串与词元匹配，禁止把用户输入或先例 `scenario_pattern` 编译为 `RegExp`（防 ReDoS）。
   - L3 红区：强推/重置/删库/发版/合入主干、Secret/凭据/权限变更、外部付费/法务/对外发布、破坏性 Schema 迁移、护栏越界或 `rollbackCost === "irreversible"`。
   - L2 黄区：跨模块公共接口、新增依赖、多端交互改版、任务优先级调整、同 Owner 同域 30 天内存在推翻记录。
   - L1 绿区：未命中 L3/L2。
2. **先例底线**：先例 `riskFloor` 与规则结果取 `maxDecisionRiskTier` 得 `ruleRisk`。
3. **短路回退**：`ruleRisk === "L3"`、无匹配先例（`fallback.no_precedent`）或最高权重层存在不同 `preferredChoice`（`fallback.precedent_conflict`）时，绝不调用评估模型，直接记 `status = "escalated_human"`、`decidedBy = "human"`。
4. **评估校验与物理不可降级**：
   - 超时（`fallback.eval_timeout`）、JSON/Schema 解析失败（`fallback.eval_parse_error`）或执行异常（`fallback.eval_error`）一律 fail-closed 回退真人。
   - `finalRisk = maxDecisionRiskTier(ruleRisk, model.riskTier)`；`irreversible` 强制 `L3`；`L1` 且置信度 < 0.85 升档（>= 0.75 为 `L2`，< 0.75 为 `L3`）；`L1` 且 `rollbackCost` 非 `trivial|low` 升为 `L2`。
   - PR-1 Shadow Mode 下：`finalRisk === "L3"` 或置信度 < 0.75 记 `escalated_human`，其余记 `shadow`；`decidedBy` 固定为 `"human"`，`passThroughToHuman` 固定为 `true`。

## 4. Unicode 字数硬上限与脱敏

所有入库文本先经 `sanitizeDecisionText`（复用 `redactSecrets` + 空白折叠 + `trim` + `truncateCodePoints`），再过 `BotTaskDecisionSchema` 的码点 `.refine` 校验：

| 字段              | 码点上限           |
| :---------------- | :----------------- |
| `topic`           | 24                 |
| `conclusion`      | 30                 |
| `rationale`       | 40                 |
| `override_choice` | 30                 |
| `override_note`   | 120                |
| `options`         | 最多 4 项，每项 40 |

## 5. L2 静默顺延、Owner 共享先例与熔断

- **L2 冷静期与 `quietHours` 顺延**：`computeDelayedCommitAfterIso` 复用 `shared/bots.js` 的 `isWithinQuietHours`。默认冷静期 15 分钟；逐分钟推进（带 7 天步数上限），位于静默时段内时暂停扣减剩余分钟数；倒计时归零若仍处静默时段，继续顺延至首个非静默分钟。
- **Owner 先例共享**：`owner_member_id` 统一小写归一化。默认 `precedentScope = "owner"`，同 Owner 多 Bot 共享 `active` 先例，跨 Owner 完全隔离。推翻产生的先例默认权重 `3.0`（普通先例 `1.0`）。
- **熔断（PR-2 接入运行时）**：通过 `countDailyOverridesForBot(botId, dayStartIso)` 统计单日单 Bot 推翻次数；达到阈值（默认 `>= 2`）时将决策策略降级回 `shadow`。

## 6. 主挂点、任务投影与后续前端约束

- `BotDelegationCoordinator.handleBotTurnAfterInner` 在 `parseBotReviewVerdict` 和 `isManagedByPlanGate` 之后、`sendInAppNotification` / `syncWaiters` / `deliverTerminalDelegationCallback` 之前，当 `nextStatus === "completed" && !isManagedByPlanGate && (verdict === "escalate_to_user" || (del.intent === "decision" && verdict === null))` 时在 `try/catch` 内调用 `evaluateDelegationEscalation`，原样透传全部升级信号。
- `BotTaskService.hydrateTaskRecords` 单次批量调用 `getTaskAutoDecisionSummaries(taskIds)`，仅在 `total > 0` 时挂载 `autoDecisionSummary`；`getTaskForMember` 与 `getTaskForBotTool` 均返回 `decisions`（默认上限 20）；写入决策后调用 `notifyDecisionUpdated` 复用 `team_collab.bots.tasks.events` 推送更新。
- **PR-2 前端 Hermes 兼容约束**：PR-2 新增列表渲染与状态汇总不得依赖 Hermes 上缺失或行为不一致的 ES2023+ 数组方法，统一使用 `.map()` / `.filter()` 与常规循环。
