# 技术设计：统一派发与动态模型路由（Phase 1）

## 1. 三层配置架构（零表结构变更）

1. **宿主机层（`shared/settings.ts`，保持 `version: 1`）**
   - 在 `TeamCollabSettingsSchema` 与 `DEFAULT_TEAM_COLLAB_SETTINGS` 新增 `modelRouting`（`HostModelRoutingSettingsSchema`），所有字段均附带防御性 `.catch(...)` 与 `.default(...)`，兼容旧配置与未来未知枚举值。
   - 不使用 `.transform()` 或 `z.preprocess()`，保证 `z.toJSONSchema(teamCollabSettings.schema)` 正常工作。
2. **Bot 层（`shared/bots.ts`、`shared/bot-contracts.ts`、`server/bot-store.ts`）**
   - 在 `BotDefinitionSchema` 新增 `routingPolicy: BotRoutingPolicySchema.optional().catch(undefined)`，`presetOverrides` 中单条损坏配置单独捕获为 `undefined`，绝不导致整条 Bot 从 `bots-registry.json` 丢弃。
   - `BotStore.upsertBot` / `patchBot`、`teamCollabBotsUpdateRpc.input` 和 `BotRuntime.updateBot` 支持显式 `null` 清除 `routingPolicy`（删除字段而非保留旧值）。
3. **仓库层（`<repo>/.paseo/team-collab.json`）**
   - Schema 为 `RepoTeamCollabConfigSchema`：`{ reviewGateMode?, docsFocus?, highRiskPaths? }`。
   - `RepoTeamCollabConfigLoader` 从 `cwd` 向上最多 32 层定位 `.git`（文件或目录），读取 `<repoRoot>/.paseo/team-collab.json`；按归一化 `cwd + mtimeMs` 缓存在上限 200 的 `Map` 中；拒绝符号链接与非普通文件；缺失或损坏 JSON 静默返回 `null`；`matchesHighRiskPaths` 拒绝 `..` 与 `\0`。

## 2. `ModelRouter` 与 `ProviderParamAdapter`

- **快照读取约束**：仅复用 `shared/bot-model-picker.ts` 的 `extractProviderSnapshotEntries`、`mapProviderSnapshotToCatalog`、`extractProviderModeCapabilities`、`findProviderModelOption`；内置 30s TTL、`2000ms` 超时单次缓存，不缓存失败/超时/空响应，禁止直接访问 `providers.snapshot().entries` 或调用 `providers.refresh()`。
- **路由优先级与风险升档**：
  - 预设优先级：显式 `profile` > `triggerSource`（`scheduled` / `background`）> `bot.routingPolicy?.defaultPresetId` > `impl`。
  - 合并顺序：宿主机预设 <- Bot `presetOverrides[presetId]` <- 单次派发显式参数（`readonly` / `leaf` / `lazyToolConfig` / `requiredCaps`）。
  - 风险升档：当 `risk === "high"` 或 `targetPaths` 命中仓库 `highRiskPaths` 且 `triggerRules.highRiskBumpOneTier === true` 时，将 `effectiveTier` 上升 1 档（`fast -> standard -> plan -> max`，`review -> max`，封顶 `max`）。
  - 预算顾问：调用 `budgetAdvisor.evaluate(...)`（默认 `NOOP_BUDGET_ROUTING_ADVISOR`）；若返回 `downgradeToTier` 则应用降档。
- **候选过滤与异构审查**：
  - 候选顺序：`explicitProvider` ->（升/降档时匹配 `effectiveTier` 的预设/catalog 项）-> `mergedPreset.primary`（缺省时匹配 tier 的 catalog 项或默认回退 provider）-> `fallbackChain`（`peer_first` 先于 `tier_down`）。
  - 能力硬过滤：`requiredCaps`（`vision` / `tools` / `longContext`）对照宿主机 `catalog`，显式不满足或已收录但未标记 `true` 的候选直接剔除；全部被剔除时返回 `capability_unavailable`。
  - 实时可用性预检：非空快照中跳过 `available === false` 的候选；空快照回退至已配置候选。
  - 异构审查（`heterogeneous === true` 且已知 `producerProvider` 或 `producerFamily`）：优先筛选 `provider` 与 `family` 均不同的候选；若无合格候选且 `allowHeterogeneousDegradation !== false`，降级到首个可用候选并标记 `heterogeneousDegraded: true`、`fallbackUsed: true`、`reason` 含 `heterogeneous_degraded`；否则返回 `heterogeneous_unavailable`。
- **`ProviderParamAdapter`**：
  - 使用 `splitBotProviderSpec` 拆分 `provider/model`。
  - 当 provider `modes: []`（如 `pi`）时剥离 `modeId`（传 `undefined`）。
  - 对照目标模型 `thinkingOptions` 校验 `thinkingOptionId`：支持则保留，不支持则回退 `defaultThinkingOptionId` 或剥离为 `undefined`；快照未返回该模型选项时保留原值避免误删。
  - 保留 `evaluateUnattendedChildModeGuard` 的 `coerce` / `warn` / `block` 语义与重试候选链。
- **`LAZY_TOOL_CONFIG` 净化**：拒绝空串、超长（`> 128`）、`..`、前导 `/` 或 `\`、`\0`、控制字符与 shell 元字符，仅允许安全相对路径或名称（如 `review.yaml`、`profiles/review.yaml`）。
- **活跃路由内存表**：`Map<agentId, AgentRoutingMetadata>` 上限 500 条（FIFO 淘汰），在 `agent.archive.after` 时调用 `forgetActiveRouting`，插件销毁时清空。

## 3. Scheme B 运行时守卫

### 3.1 `agent.open.before`（`applyDispatchOpenBeforeGuard`）

- 跳过 `purpose === "history"`、`internal === true`、托管 Bot 会话与目录。
- 仅对派发子代理生效（存在 `team-collab.routing` 元数据、活跃路由表记录、`team-collab.dispatched-bot`、叶节点/只读标签或 `TEAM_COLLAB_DISPATCH_LEAF === "1"`）。
- `leaf === true` 时设置 `env.TEAM_COLLAB_DISPATCH_LEAF = "1"`，剥离嵌套派发工具（`bot_dispatch_agent`、`team_bot_delegate`、`bot_create_workspace`、`bot_handoff_workspace`、`bot_assign_workspace`、`create_agent`），若有剥离则记录 `bot.dispatch.leaf_blocked` 审计。
- 将净化通过的 `lazyToolConfig` 注入 `env.LAZY_TOOL_CONFIG`。
- 当允许追加提示词时，追加简短的 `[Repo Team Collab Guidance]`（`reviewGateMode`、`docsFocus`、`highRiskPaths`）以及（`readonly === true` 时）`[Read-Only Dispatch Guard]`。

### 3.2 `agent.permission.before`（严格顺序）

执行顺序固定为：**`AttributionGuard` -> `ReadonlyDispatchGuard` -> `Plan Gate`**。

- `ReadonlyDispatchGuard` 首行无条件放行 `payload.request?.kind === "plan"`，绝不阻断 Plan Gate。
- 仅在 `readonly === true`（元数据、活跃路由表或标签 `team-collab.dispatch-readonly === "true"`）时激活。
- 拦截写入/编辑/补丁/删除/创建/notebook 编辑工具以及 `detail.type` 为 `edit` / `write` / `delete` / `patch` 的请求。
- 对 shell 请求先做引号感知词法校验，拒绝输出重定向、命令替换（`$(`、反引号、`${`、`<(`, `>(`）、后台 `&` 与非白名单/写操作命令（`tee`、`eval`、`sed -i`、`perl -i`、`git commit/push/reset/clean/checkout/merge/rebase/add`、`git branch -d/-D/-m/-M`、`git diff --output`、`rg --pre`、`vitest run --update`、`vitest run --coverage/--cache`、`tsc --incremental/--generateTrace`、`file -C`、`find -delete/-exec`、`rm/mv/cp/mkdir/touch/chmod/chown/npm install` 等）；仅当每个管道/`&&`/`||`/`;` 分段均命中只读白名单时放行。
- 已知取舍：`npm run <typecheck|lint|format:check>`、`npx vitest run` 与 `npx tsc --noEmit` 会执行仓库受控脚本与配置，作为受信任工作区内的可接受权衡保留在只读白名单中。
- 拦截后删除 `pendingPermissionMetaByRequestId`、置 `blockedByGuard = true`（阻止进入 Plan Gate），记录经 `redactSecrets` 脱敏的 `bot.dispatch.readonly_blocked` 审计事件；支持阻塞返回时返回 `{ type: "deny", message }`，旧宿主回退 `respondToPermission({ behavior: "deny", message })`。

## 4. 零 DDL 数据落点映射

| 数据                         | 落点                                                                                                                           | 脱敏/生命周期                                          |
| :--------------------------- | :----------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------- |
| 会话生效路由决策             | `agent.metadata["team-collab.routing"]`（JSON）+ 活跃内存 Map（`<= 500`）                                                      | 归档时清理内存表                                       |
| 叶节点 / 只读标签            | `labels["team-collab.dispatch-leaf"]`、`labels["team-collab.dispatch-readonly"]`                                               | 创建时写入                                             |
| 路由与守卫审计               | `audit_events`（`bot.routing.selected`、`bot.routing.fallback`、`bot.dispatch.leaf_blocked`、`bot.dispatch.readonly_blocked`） | 复用 `usageLedger.recordAuditEvent` 与 `redactSecrets` |
| PR-2 / PR-3 接力与升级时间线 | `bot_task_events`                                                                                                              | 复用既有任务事件表                                     |

## 5. PR-2 熔断与跨 Provider 接力设计

- 为每个 provider 维护内存熔断状态：`consecutiveFailures >= failureThreshold`（默认 2）进入冷却 `cooldownSec`（默认 300s），配额类错误按退避上限 `quotaMaxCooldownSec`（默认 1800s）。
- 派发或首回合超过 `firstByteTimeoutSec`（默认 60s）无首字节响应时，触发熔断计数并按 `fallbackChain`（`peer_first` 优先）切换到下一个可用候选。
- 跨 provider 接力时，无论是人工主线程还是自动化主线程，均遵循 `autoRolloverPrimaryThreads` 自动创建延续会话：原线程历史只读保留，延续会话首条消息写入 `[Routing] 原计划 X -> 实际 Y` 摘要与必要上下文。

## 6. PR-3 显式切换、Plan 降档与卡死自动升级设计

- 支持在任务/会话维度显式指定目标 `profile` 或 `provider`，覆盖默认预设并记录 `triggerSource: "manual"` 审计。
- 当 `plan` / `architect` 会话通过 Plan Gate 审批且预设配置了 `stepDownOnPlanApprove`（默认 `"impl"`）时，自动按目标预设切换或派发执行会话，避免高价规划模型持续执行常规实现。
- 自动升级受 `maxAutoStepsPerTask`（默认 1）约束：
  - `loop:*` 死循环命中 `loopDefaultMode: "advisor"`，启动只读诊断会话辅助定位。
  - 外层连续失败达 `failureStreakThreshold`（默认 2）命中 `outerFailureDefaultMode: "takeover"`，先停止旧会话再启动可写接管会话。

## 7. Phase 2 预留接口：`BudgetRoutingAdvisor`

在 `shared/model-routing.ts` 导出纯接口与空实现：

- `BudgetRoutingAdvisorContext`: `{ botId, triggerSource, dailySpentUsd, dailyBudgetUsd, requestedTier, isEscalation }`
- `BudgetRoutingAdvisorDecision`: `{ downgradeToTier?, forbidEscalation, reason? }`
- `BudgetRoutingAdvisor`: `{ evaluate(ctx): BudgetRoutingAdvisorDecision }`
- `NOOP_BUDGET_ROUTING_ADVISOR`: 默认返回 `{ forbidEscalation: false }`，供 PR-1 `ModelRouter` 注入与单测校验。
