# 提案：Harness Curator MVP 与工具链增强

## 1. 背景与现状问题

Team Bots 落地后，各成员与团队 Bot 的 `SOUL.md`、`AGENTS.md` 与私有 `skills/` 依赖人工偶发微调，缺少可度量的周级自优化闭环；同时工具层存在 5 个采集与执行缺口：

1. **缺少标准自优化模板与固定回归集**：团队缺乏开箱即用的 Harness 评测模板、`trace-diagnosis → harness-propose → regression-eval → pareto-select` 规程及可复用回归题库与检查器。
2. **周级样本采集仍绕行直读 `usage.sqlite`**：`bot_usage_summary` 缺少按 `bot:<id>` 聚合与明细轮次查询接口，导致诊断模板只能指导 Agent 直接读取底层 `usage.sqlite`，绕开插件作用域与护栏。
3. **摘要与审计窗口截断过紧**：`bot_audit_recent` 与 `bot_recent_work_digest` 上限均为 `50`，`UsageLedger.queryWorkDigest` 内部又强制 `100` 行截断且未透传 `turnId`，大窗口巡检无法溯源单轮成本与上下文。
4. **定时调度缺少显式 IANA 时区与下次执行时间回显**：`BotScheduleSchema` 与 `BotScheduler.isScheduleDue` 仅按宿主机进程本地时区求值，`bot_manage_schedule` 不返回 `effectiveTimezone` 与 `nextRunAt`，跨时区团队难以确认触发时间。
5. **派发新建 Agent 未强制前台可见**：`bot_dispatch_agent(action="create")` 调用 `wsRef.agents.create` 时未显式传递 `background: false`，在后台 Bot 上下文中可能继承后台隐藏属性。

---

## 2. 已确认设计决策

1. **Curator 种子模板与闭环规程（`server/bot-templates/harness-curator/`）**：
   - 提供 `SOUL.md`、`AGENTS.md`、4 个私有技能包（`trace-diagnosis`、`harness-propose`、`regression-eval`、`pareto-select`）及 36 题固定回归集与合成检查器（`references/regression-set.md`、`references/checkers.md`）。
   - 自作用域通过 `bot_propose_evolution` 走人工审批；跨 Bot 仅交付证据包、最小 diff 与回滚步骤，严禁越权写盘。
2. **工具化只读采集链路（替代直读 `usage.sqlite`）**：
   - 新增 `bot_usage_turns` 只读工具，支持 `days`、`limit`（1–200）、`minCostUsd`、`failedOnly`，返回过滤后总数 `total` 与按 `cost_usd DESC` 排序的明细，并复用 `bot_usage_summary` 的 `personal` / `allowedProjectKeys` 作用域规则。
   - `bot_usage_summary` 新增 `groupBy: z.enum(["member", "bot", "model"]).default("member")`，`"bot"` 维度按 `workspace_id` 的 `bot:` 前缀聚合为 `byBot`（非 Bot 工作区归 `"non-bot"`）。
   - `bot_audit_recent` 上限与 scoped 拉取上限提升至 `500`；`bot_recent_work_digest` `maxItems` 升至 `500`、解除 `queryWorkDigest` 内部 `100` 行截断、并在源行存在 `turn_id` 时携带 `turnId`。
   - 对齐 `server/bot-templates/harness-curator/AGENTS.md` 第 1 步「采集」，改为调用内置工具链而非直接读取 `usage.sqlite`。
3. **调度 IANA 时区与 `nextRunAt`**：
   - `BotScheduleSchema` 新增可选 `timezone`（工具层通过 `Intl.DateTimeFormat` 校验非法值并报错，Schema 层不抛异常）。
   - `shared/bots.ts` 抽出 `matchesSimpleCronParts` 并保留导出 `matchesSimpleCron`；`BotScheduler.isScheduleDue` 在存在 `timezone` 时用 `Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", ... }).formatToParts` 求值，否则保持进程本地时区语义。
   - `bot_manage_schedule` 的 `list` 与 `upsert` 返回 `effectiveTimezone` 与带偏移 ISO 8601 `nextRunAt`。
4. **前台派发强制声明**：
   - `bot_dispatch_agent(action="create")` 调用 `wsRef.agents.create` 时显式传入 `background: false`。

---

## 3. 交付范围

| 模块 / 资产                                      | 交付内容                                                                                                                                        |
| :----------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/bot-templates/harness-curator/`          | `SOUL.md`、`AGENTS.md`、4 个技能包与 36 题回归集/检查器；`AGENTS.md` 第 1 步对齐内置工具采集                                                    |
| `shared/bots.ts` & `server/bot-scheduler.ts`     | `BotScheduleSchema.timezone`、`matchesSimpleCronParts`、`computeScheduleNextRunAt`、按时区求值调度                                              |
| `server/usage-ledger.ts` & `server/bot-tools.ts` | `bot_dispatch_agent` `background: false`、`bot_manage_schedule` 时区/回显、`bot_usage_turns`、`bot_usage_summary(groupBy)`、500 上限与 `turnId` |
| `tests/`                                         | 覆盖 dispatch 前台约束、时区与 `nextRunAt`、`groupBy="bot"`、`bot_usage_turns` 过滤/隔离、digest 大窗口不截断                                   |
| `docs/`、`README*.md`、`OVERVIEW*.md`            | 英中双语文档与架构文档同步补齐                                                                                                                  |

---

## 4. 不做清单

- 本阶段不自动将 `harness-curator` 注册为内置 `BOT_CREATE_STARTER_PRESETS` 枚举项或改动 `bots-registry` schema 版本。
- 不修改 `client/` 界面布局，不新增截图资源。
- 不为 `bots/bots.sqlite` 的 `bot_delegations` / `bot_trigger_runs` 新增独立内置查询工具（仍仅在核查委派或触发历史时以只读方式查阅）。
