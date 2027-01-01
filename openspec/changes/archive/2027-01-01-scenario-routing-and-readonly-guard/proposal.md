# Change: L3 业务场景偏好层与 Codex Read-Only 硬护栏

## Why

当前 `model-routing` 已完成 L1 动态模型池（`catalog`）与 L2 档位有序队列（`tierModels`），但在 3 厂商池（`antigravity`、`glm-acp-agent`、`codex`）与 10 条专家配方并行落地后，暴露出四类高优先级缺口：

1. **缺少业务场景偏好层（L3）**：同处 `standard` 档位的模型定位差异明显（如 `gemini-helium` 适合日常全栈/文案、`gpt-6.1-terra` 适合视觉/桌面操作、`gpt-6.2-sol` 适合编码与异构复审），仅靠 `tierModels` 无法按业务场景或配方确定性偏好选模。
2. **现存路由配置互斥与覆盖冲突**：`preset.primary` 非空时会跳过 `tierModels`（`server/model-router.ts:1614-1635`）；`preset.thinkingOptionId` 优先级高于 `catalog[spec].thinkingOptionId`（`server/model-router.ts:2249-2263`），导致 `claude-sonnet-5-5`、`gemini-4-carbon` 等模型级思考档位被预设覆盖。
3. **无原生只读 mode 的 provider 存在静默写穿透风险**：`codex` 无原生只读 `modeId`（仅 `auto` / `auto-review` / `full-access`），当前 `adaptProviderParams` 不消费 `readonly` 标记（`server/model-router.ts:424-520`），且 `evaluateUnattendedChildModeGuard` 会把低权限 mode 强改为无人值守模式（`shared/bots.ts:4754-4859`）。宿主不发 `agent.permission.before` 时，`readonly: true` 退化为纯 prompt 软约束，目前只能靠在 live 配置里给 4 个 `codex/*` 手工加 `excludePresets: ["scout", "review"]` 临时兜底。
4. **遗留字段与 UI 缺陷造成误导与隐性 bug**：`lookupCatalogTier` 仍只读单值 `catalog.tier`（`server/routing-escalation.ts:259-266`），在仅写 `tiers[]` 的线上配置下恒返回 `null`；`escalationTarget` 后端按 `provider/model` 消费而 UI 提示填 `"peak"`（`client/model-routing-settings-section.tsx:2035`）；预览条在草稿 schema 校验失败时静默回退到已保存配置（`client/model-routing-preview-bar.tsx:139-145`）；UI 保存仍强制物化 `fallbackChain: []`。

## What Changes

- **L1–L4 分层路由与 L3 `scenarios` 确定性偏好层**：
  - L1 `catalog` 保留 `tiers[]`，新增可选轻量业务能力标签（`computerUse`、`coding`、`chineseCopy`）与 provider/模型级只读能力元数据。
  - 新增 L3 `scenarios` 规则集（按 `scenario` / `recipeId` / 标签确定性匹配），覆盖 7 类核心业务场景并映射现行 10 条专家配方。
  - 明确合并与回退序：`explicitProvider -> L3 scenario -> L2 tierModels -> preset fallbackChain -> default`；解耦 `preset.primary` 与 `tierModels` 互斥，调整 `thinkingOptionId` 默认优先级使模型级配置生效。
  - 固化 Prompt Cache 会话粘性规则与 5 类允许换模白名单事件。
- **Provider 只读能力矩阵与 `readonly: true` 硬护栏**：
  - 对比方案 A（路由层能力矩阵硬拒）、B（宿主透传原生只读沙箱 mode）与 C（派发前后 `git status` 脏检告警），确立「Phase 1 落 A + 写工具裁剪、Phase 2 协同宿主落 B + C 解锁 `codex/gpt-6.2-sol` 进 `review`」的分期路线。
- **遗留清理与 UI 收口**：
  - 修复 `lookupCatalogTier` 改用 `resolveCatalogEntryTiers`、停止 UI/推荐器双写单值 `catalog.tier`；
  - 修复 `escalationTarget` 契约错位（明确按 preset ID 或 `provider/model` 双解析并对齐 UI 提示）；
  - 预览条草稿校验失败显式报错不静默回退；
  - 停止保存时强制物化空 `fallbackChain: []`；
  - 给出 `gemini-pro-orchestrator` / `gemini-pro-orchestrator-neon` 下线清理建议（仅影响 live 配置与历史测试）。

## Out of Scope (Non-Goals)

- 不引入 ML / LLM 语义分类器或动态意图路由，L3 仅做确定性键匹配。
- 本提案阶段不修改任何业务源码、测试文件、CI workflow 或 `~/.paseo/plugin-settings/team-collab/team-collab.json`。
- 不新增或变更 SQLite 表结构（零 DDL 变更），`teamCollabSettings.version` 保持 `1`。
- 不在本插件仓库内直接修改 Paseo 宿主 daemon 源码（方案 B 的宿主只读 mode 透传作为独立宿主协同前置依赖标明）。
- 不重做 `ModelRouter` 并发账本或熔断器核心算法（沿用现有 Stage 1–4 管线扩展）。

## Compatibility & Risk

- **向后兼容**：`teamCollabSettings.version` 维持 `1`。所有新增 schema 字段（`scenarios`、扩展 `caps`、`readonlyModeSupport`）均采用 `.optional().catch(undefined)` 或默认空集合，现有 `team-collab.json`（含旧 `catalog.tier`、`fallbackChain: []`、`excludePresets`）无损解析。
- **行为变化风险与缓解**：
  - 启用 `readonly` 路由硬拒后，若某宿主仅配置了无原生只读 mode 的 provider 且未开启降级，`readonly: true` 派发将显式失败（`readonly_unsupported`）而非静默放行——这正是预期安全止损；同时保留显式 `readonlyGuardMode: "strict" | "warn"` 开关便于极端单 provider 宿主回滚。
  - 调整 `thinkingOptionId` 优先级（`catalog` 高于 `preset`）后，现有 live 配置中同时写了 `preset.thinkingOptionId` 与 `catalog.thinkingOptionId` 的条目将以模型级配置为准，上线前需通过 dry-run 预览核对 8 个 preset 的实际解析结果。
- **回滚路径**：L3 `scenarios` 为空时完全退化回现有 L2 `tierModels` 路径；`readonly` 硬护栏可通过设置项回退到兼容告警模式（并恢复 `excludePresets` 手工兜底）。
