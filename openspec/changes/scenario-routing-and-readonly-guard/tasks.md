# Tasks: L3 业务场景偏好层与 Codex Read-Only 硬护栏

> **执行边界**：本提案仅定义实施拆分；须经 `@jerry` 拍板 `design.md` §5 三个选项后再启动编码。每阶段末尾运行对应定向单测，全部收口前运行 `npm run check:agent`（含 UI 改动时加跑 `npm run preview:verify`）。

## Phase 1: P0 护栏、Bug 修复与配置解耦

- [ ] **只读能力矩阵与 Stage 1 硬拒（方案 A）**
  - 文件方向：`shared/model-routing.ts`、`shared/bot-model-picker.ts`、`shared/bots.ts`、`server/model-router.ts`、`server/dispatch-guards.ts`
  - 要点：新增 `RoutingReadonlyCapabilityLevel`、`providerReadonlySupport`、`readonlyGuardMode`（默认 `"strict"`）与失败码 `readonly_unsupported`；`ModelRouter` Stage 1 阻断 `prompt_only` provider 进入 `readonly: true` 队列；`adaptProviderParams` 与 `evaluateUnattendedChildModeGuard` 支持 `readonly: true` 豁免可写强改；`applyDispatchOpenBeforeGuard` 在 `readonly: true` 时同步裁剪 `request.tools` 中的写工具。
  - 验收：`npm run test:agent -- tests/model-routing-concurrency.test.ts tests/dispatch-guards.test.ts`
- [ ] **解耦 `preset.primary` 与 `tierModels` 互斥 & 调整 `thinkingOptionId` 优先级**
  - 文件方向：`server/model-router.ts`
  - 要点：`preset.primary` 改为同档队头加权项，不再跳过 `addTierMatchedCandidates()`；`thinkingOptionId` 默认优先级改为 `explicit > scenario > fallback > catalog > preset > snapshotDefault`。
  - 验收：`npm run test:agent -- tests/model-routing-concurrency.test.ts tests/model-routing-failover.test.ts`
- [ ] **修复 `lookupCatalogTier` 单值 bug 与 `escalationTarget` 契约错位**
  - 文件方向：`server/routing-escalation.ts`
  - 要点：`lookupCatalogTier` 改用 `resolveCatalogEntryTiers()`；`escalationTarget` 命中 `hostSettings.presets` 键名时按 `presetId` 解析，含 `/` 时按 `explicitProvider` 解析。
  - 验收：`npm run test:agent -- tests/model-routing-switch-escalation.test.ts`

## Phase 2: L3 `scenarios` 确定性偏好层、能力扩展与会话粘性

- [ ] **扩展 L1 业务 `caps` 与 L3 `scenarios` Schema**
  - 文件方向：`shared/model-routing.ts`、`shared/contracts.ts`
  - 要点：扩展 `RoutingCapabilityRequirementSchema`（新增可选 `coding`、`computerUse`、`chineseCopy`）；新增 `RoutingScenarioRuleSchema` 与 `HostModelRoutingSettingsSchema.scenarios`；保持 `teamCollabSettings.version = 1` 且 `z.toJSONSchema()` 通过。
  - 验收：`npm run test:agent -- tests/settings-schema.test.ts tests/server-entry.test.ts`
- [ ] **打通 `bot_dispatch_agent` -> `DispatchExecutor` -> `ModelRouter` 的 L3 确定性匹配**
  - 文件方向：`server/bot-tools.ts`、`server/dispatch-executor.ts`、`server/model-router.ts`、`server/model-pool-recommender.ts`
  - 要点：支持显式 `scenario` 参数与 `recipeId`（`matchRecipes`）/ `labels`（`matchTags`）确定性匹配；将 `scenario.preferredModels` 置于同档队头并合并 `requiredCaps`/`readonly`/`thinkingOptionId`；在 `decision.reason` 写入 `scenario:<id>`；补充回归用例验证 `executeSend` 会话粘性不重跑路由。
  - 验收：`npm run test:agent -- tests/dispatch-executor.test.ts tests/model-routing-concurrency.test.ts`
- [ ] **输出运维侧 `team-collab.json` L3 场景配置模板与 dry-run 核验脚本说明**
  - 文件方向：`docs/guide.md`、`docs/guide.zh-CN.md`（仅文档示例，不在代码内硬编码厂商模型名）
  - 要点：覆盖 7 类场景与 10 条专家配方映射示例，并记录下线 `gemini-pro-orchestrator*` 的运维步骤。
  - 验收：`npm run test:agent -- tests/model-routing-settings-ui.test.tsx`

## Phase 3: UI 收口、遗留清理与 `codex` 只读分期解阻断

- [ ] **Settings UI 与 Preview Bar 收口**
  - 文件方向：`client/model-routing-preview-bar.tsx`、`client/model-routing-settings-section.tsx`、`client/model-routing-pool-editor.tsx`、`client/messages.ts`
  - 要点：预览条 `safeParse(draft)` 失败时显式报错不回退旧配置；保存时省略空 `fallbackChain: []`（及空 `excludePresets`）；UI 与推荐器停止写入单值 `catalog.tier`；修正 `escalationTarget` 文案与 `stepDownOnPlanApprove` 说明；支持 `scenarios` 与 `readonly_unsupported` trace 展示。
  - 验收：`npm run test:agent -- tests/model-routing-settings-ui.test.tsx tests/sidebar-ui-i18n.test.ts` && `npm run preview:verify`
- [ ] **事后工作区脏检（方案 C）与 `codex` 宿主原生只读 mode 协同（方案 B）**
  - 文件方向：`server/dispatch-executor.ts`、`server/agent-turn-after.ts`、`server/dispatch-guards.ts`（以及独立 Paseo 宿主协同 PR）
  - 要点：对 `readonly: true` 的 Git worktree 派发记录前后 `git status --porcelain` 指纹，发现写入立即写入 `bot.dispatch.readonly_violation` 审计并标定 `NO_APPROVE`；待 Paseo 宿主暴露 `codex` 非交互 `read-only` sandbox mode 后，通过真机验证并放行 `codex/gpt-6.2-sol` 进入 `review` 池。
  - 验收：`npm run check:agent`
