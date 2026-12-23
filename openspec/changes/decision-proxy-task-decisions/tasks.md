# 任务清单

## PR-1：Schema、硬判引擎、Shadow Mode 主挂点与任务投影

- [x] 新增 `shared/decision-proxy.ts`，定义字数上限、脱敏截断工具、枚举 Schema、策略默认值与决策/先例/摘要 Schema。
- [x] 增量更新 `shared/bots.ts`、`shared/settings.ts`、`shared/contracts.ts` 与 `shared/bot-tasks.ts`（保持 settings `version: 1` 及 PR #82 防冲突锚点）。
- [x] 迁移 `server/bot-memory.ts`（v13 -> v14）：新增 `bot_task_decisions` 与 `decision_precedents` 两表及索引、事务事件写入、批量聚合摘要与 Owner 先例读写方法；禁止写入 `bot_task_links` 与 `bot_task_deliverables`。
- [x] 在 `server/usage-ledger.ts` 放行 `"decision_proxy"` 审计分类。
- [x] 实现 `server/decision-proxy.ts`：三色 `L3 -> L2 -> L1` 安全关键词短路、无 RegExp 先例匹配与冲突检测、L2 `quietHours` 暂停顺延算法、`<= 480` 码点紧凑审计 JSON、15s 超时临时无工具评估与物理不可降级。
- [x] 在 `server/bot-task-service.ts`、`server/bot-delegation.ts` 与 `index.server.ts` 完成任务投影、Shadow Mode 主挂点、策略差异审计与 8 处内部 agent 钩子守卫。
- [x] 新增 `tests/decision-proxy.test.ts` 并更新 `tests/settings-schema.test.ts`，通过 `openspec validate`、`npm run format:changed` 与 `npm run check:agent`。

## PR-2：极简任务 UI、人工推翻/确认与熔断（待实施）

- [ ] 新增决策列表/摘要只读与 Confirm / Override RPC（遵守 `definePermittedRpc` 与 permissions 白名单）。
- [ ] 在任务板与详情抽屉增加极简自动决策区（遵守 Hermes `.map()` 约束、图标预览白名单、`fontSize >= 10`）。
- [ ] 接入单日单 Bot 推翻 >= 2 次自动熔断降级回 `shadow`，并补齐 RNW 与视觉回归测试。

## PR-3：自动生效、延迟提交与演化（待实施）

- [ ] 开放 `auto_l1` 与 `auto_l2_delayed` 运行模式与权限/审计提示。
- [ ] 在 Scheduler 接入 L2 到期自动提交（结合 `quietHours` 顺延时间 `commit_after`）。
- [ ] 在 Plan Gate 接入 L1 分流，在 Curator 接入推翻先例聚合提案，并归档本 OpenSpec 变更。
