# 任务清单

## PR-3a：服务端基线、v14→v15 迁移、批量/历史/回滚 RPC 与只读 MCP

- [x] 创建 `openspec/changes/evolution-review-productization/`（`proposal.md`、`design.md`、`tasks.md`、`specs/evolution-review-productization/spec.md`）并通过 `--strict` 校验（暂不归档）。
- [x] 在 `server/bot-memory.ts` 升级 `BOT_MEMORY_SCHEMA_VERSION = 15`，完成 `bot_evolution_proposals` 建表/幂等 `ALTER TABLE` 迁移、索引 `idx_bot_evolution_status_decided` 及历史 `NULL` 基线 `conflictState: "unverified"` 映射。
- [x] 抽取 `server/bot-evolution-targets.ts` 与 `BotStore` 文件元信息/删除辅助方法，打通 `bot_propose_evolution` 基线采集（`baseExisted`、`baseContentSha256`、`sourceThreadId`、`sourceTaskId`、`sourceAgentId`）与写入 CAS 冲突拦截及手动合并校验。
- [x] 在 `shared/bots.ts`、`shared/bot-contracts.ts`、`server/bot-runtime.ts` 与 `index.server.ts` 实现 `evolution_batch_decide`、`evolution_list_history`、`evolution_rollback` 及 `evolution_resolve`（含 `supersede`、CAS 冲突、快照保存与 `member` owner 权限护栏）。
- [x] 在 `server/bot-tools.ts` 新增只读 MCP `bot_evolution_list`（严格限定当前 Bot 自身且不暴露写工具）。
- [x] 补充 8 大核心场景单测并跑通 OpenSpec、`typecheck`、`lint`、`format:check`、全量 Vitest、`preview` build 与 `pack:check`。

## PR-3b：前端统一批复、冲突合并与历史回滚 UI（后续 PR）

- [ ] 在 `client/` Workbench 与 Learning Tab 接入批量决策（含高风险二次确认）、冲突 diff 手动合并、历史筛选与一键回滚交互。
- [ ] 更新 `client/locales/*` 与 `preview/showcase.ts`，通过 `npm run preview:verify`。

## PR-3c：文档与归档（后续 PR）

- [ ] 更新 `docs/guide.md` 与 `docs/guide.zh-CN.md`。
- [ ] 完成全链路回归并执行 `openspec archive evolution-review-productization`。
