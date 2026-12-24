# 任务清单

## PR-3a：服务端基线、v14→v15 迁移、批量/历史/回滚 RPC 与只读 MCP

- [x] 创建 `openspec/changes/evolution-review-productization/`（`proposal.md`、`design.md`、`tasks.md`、`specs/evolution-review-productization/spec.md`）并通过 `--strict` 校验（暂不归档）。
- [x] 在 `server/bot-memory.ts` 升级 `BOT_MEMORY_SCHEMA_VERSION = 15`，完成 `bot_evolution_proposals` 建表/幂等 `ALTER TABLE` 迁移、索引 `idx_bot_evolution_status_decided` 及历史 `NULL` 基线 `conflictState: "unverified"` 映射。
- [x] 抽取 `server/bot-evolution-targets.ts` 与 `BotStore` 文件元信息/删除辅助方法，打通 `bot_propose_evolution` 基线采集（`baseExisted`、`baseContentSha256`、`sourceThreadId`、`sourceTaskId`、`sourceAgentId`）与写入 CAS 冲突拦截及手动合并校验。
- [x] 在 `shared/bots.ts`、`shared/bot-contracts.ts`、`server/bot-runtime.ts` 与 `index.server.ts` 实现 `evolution_batch_decide`、`evolution_list_history`、`evolution_rollback` 及 `evolution_resolve`（含 `supersede`、CAS 冲突、快照保存与 `member` owner 权限护栏）。
- [x] 在 `server/bot-tools.ts` 新增只读 MCP `bot_evolution_list`（严格限定当前 Bot 自身且不暴露写工具）。
- [x] 补充 8 大核心场景单测并跑通 OpenSpec、`typecheck`、`lint`、`format:check`、全量 Vitest、`preview` build 与 `pack:check`。

## PR-3b：前端统一批复中心、三端角标、双视角互跳与冲突合并 UI

- [x] 打通 `evolution_batch_decide` RPC 与 `openHostBotLearning` 单/全 Bot 路由参数（`client/host-registry.ts`、`index.client.tsx`），实现三端待审红点角标（`BotDock` 顶栏紧凑入口、Workbench 设置红点与 Inspector/设置页跳转）。
- [x] 在 `client/bot-learning-tab.tsx`、`client/bot-evolution-detail-pane.tsx` 与 `client/bot-evolution-hooks.ts` 实现去框化主从分栏 / 窄屏下钻队列、多维筛选、跨 Bot 批量同意/拒绝/标为过时（含中/高风险 Diff 门禁与二次确认弹窗、批量拒绝/标为过时确认弹窗）、行内编辑/实时 Diff、基线冲突查看/手动合并、来源线程/任务直跳与 Web 快捷键。
- [x] 更新 `client/locales/*`、`preview/showcase.ts`、`preview/host.tsx` 与 `scripts/capture-screenshots.mjs`，跑通 `npm run preview:verify`（含 280px 侧栏与 Dark/Light/窄屏截图）及 `tests/bots-learning-tab-ui.test.tsx`。

## PR-3c：历史筛选、一键回滚 UI、文档与归档（后续 PR）

- [x] 在 `client/` 接入 `evolution_list_history` 与 `evolution_rollback` 历史筛选抽屉与一键快照回滚 UI。
- [x] 更新 `docs/guide.md` 与 `docs/guide.zh-CN.md`。
- [x] 完成全链路回归并执行 `openspec archive evolution-review-productization`。
