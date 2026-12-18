# 任务清单：Harness Curator MVP 与工具链增强

按模板资产、工具修复与文档归档分步推进，全部任务已实施并验收通过。

---

- [x] **T1：Harness Curator 种子模板、技能包与 36 题回归集**
  - 新增 `server/bot-templates/harness-curator/SOUL.md` 与 `AGENTS.md`。
  - 新增 4 个渐进式技能包：`trace-diagnosis`、`harness-propose`、`regression-eval`、`pareto-select`。
  - 新增 36 题固定回归集（`skills/regression-eval/references/regression-set.md`）与一一对应的合成检查器（`references/checkers.md`）。

- [x] **T2：C-1 前台派发修复（`fix(bots): force background=false on bot_dispatch_agent create`）**
  - 在 `server/bot-tools.ts` `bot_dispatch_agent(action="create")` 调用 `wsRef.agents.create` 时显式传入 `background: false`。
  - 在 `tests/bots-phase2-primary-and-delegation.test.ts` 补齐 dispatch create 单测并断言 `background === false`。

- [x] **T3：C-2 调度 IANA 时区与 `nextRunAt`（`feat(bots): schedule timezone and nextRunAt`）**
  - 在 `shared/bots.ts` `BotScheduleSchema` 增加可选 `timezone`；抽出 `matchesSimpleCronParts` 并保留导出 `matchesSimpleCron`；新增时区校验、分量提取、`nextRunAt` 计算与带偏移 ISO 8601 格式化函数。
  - 更新 `server/bot-scheduler.ts` `isScheduleDue` 按 `schedule.timezone` 使用 `Intl.DateTimeFormat(..., { hourCycle: "h23" }).formatToParts` 求值，默认保持本地时区。
  - 更新 `server/bot-tools.ts` `bot_manage_schedule` 支持 `timezone` 写入与校验，`list` / `upsert` 返回 `effectiveTimezone` 与 `nextRunAt`。
  - 在 `tests/bots-phase3-scheduler-guardrails.test.ts` 补齐跨进程 `TZ` 匹配、非法时区报错、`nextRunAt`/`effectiveTimezone` 一致性及默认时区回归测试。

- [x] **T4：C-3 Curator 级用量与审计采集（`feat(bots): curator-grade usage and audit collection`）**
  - 在 `server/usage-ledger.ts` 解除 `queryWorkDigest` 的 `100` 行截断并透传 `turnId`，新增 `queryUsageTurns`。
  - 在 `server/bot-tools.ts` 放宽 `bot_recent_work_digest` 与 `bot_audit_recent` 上限至 `500`；为 `bot_usage_summary` 新增 `groupBy`（含 `byBot` 聚合）；新增并注册只读工具 `bot_usage_turns`。
  - 对齐 `server/bot-templates/harness-curator/AGENTS.md` 第 1 步「采集」为调用内置工具链，移除对 `usage.sqlite` 的直接读取。
  - 在 `tests/bots-phase2-tools-skills.test.ts` 补齐 `groupBy="bot"`、`bot_usage_turns` 过滤/隔离、`bot_audit_recent` 扩容与 `bot_recent_work_digest` 大窗口不截断及 `turnId` 校验测试，全量 `npm test` 63/529 全绿。

- [x] **T5：C-4 双语文档对齐与 OpenSpec 归档**
  - 更新 `docs/team-bots-2026-architecture.md`、`docs/guide.md`、`docs/guide.zh-CN.md`、`README.md`、`README.zh-CN.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`。
  - 归档 `openspec/changes/harness-curator-mvp/` 并完成 `npm run typecheck` 与 `npm run lint` 验收。
