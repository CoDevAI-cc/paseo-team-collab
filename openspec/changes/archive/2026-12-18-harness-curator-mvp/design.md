# 技术设计：Harness Curator MVP 与工具链增强

本文档记录 `feat/harness-curator-mvp` 分支的代码契约、作用域边界与可观测增强实现细节。

---

## 一、Harness Curator 种子模板与闭环规程

- **模板目录**：`server/bot-templates/harness-curator/`
  - `SOUL.md`：定义评审官兼提案者定位、证据绑定原则、自作用域走 `bot_propose_evolution`、跨 Bot 只交付证据包与可回滚 diff。
  - `AGENTS.md`：定义周级七步闭环（采集 → 诊断 → 提案 → 回归 → 选型 → 落地 → 记账）；第 1 步「采集」改为调用 `bot_triage_summary`、`bot_recent_work_digest`、`bot_usage_summary(groupBy="bot")`、`bot_usage_turns`、`bot_audit_recent`，移除对 `usage.sqlite` 的直接读取。
  - `skills/`：
    - `trace-diagnosis/SKILL.md`：按 `频次 × 估算成本` 聚类 4 类根因模式。
    - `harness-propose/SKILL.md`：1 模式 → 1 假设 → 1 最小 diff，标定 `Lite` / `Medium` / `Heavy`，校验 `AGENTS.md` 8192 bytes 上限。
    - `regression-eval/SKILL.md` + `references/regression-set.md`（36 题）+ `references/checkers.md`：通过 `bot_dispatch_agent(action="create")` 前台对比 Baseline 与候选变体。
    - `pareto-select/SKILL.md`：校验合格率不降、安全红线零退化、成本不超过基线 1.2 倍、可回滚 4 条硬门槛。

---

## 二、Curator 级可观测与审计工具增强

### 2.1 `UsageLedger`（`server/usage-ledger.ts`）

- **`WorkDigestRow` 与 `queryWorkDigest`**：
  - `SELECT` 补齐 `turn_id`，在 `row.turn_id` 非空时透传 `turnId`。
  - 扫描上限由 `Math.min(100, ...)` 放宽至 `Math.min(MAX_EXPORT_ROWS, ...)`，消除大窗口截断。
- **`queryUsageTurns`**：
  - 过滤条件：`timestamp >= sinceIso`、可选 `owner_id = ?`、`workspace_id IN (...)`（空数组短路返回 `{ total: 0, turns: [] }`）、可选 `failedOnly`（`(outcome = 'failed' OR stop_kind = 'failed')`）、可选 `minCostUsd`（`cost_usd >= ?`）。
  - 返回 `total`（`SELECT COUNT(*) FROM turn_events WHERE ...`，不受 `limit` 截断）与按 `cost_usd DESC, timestamp DESC, id DESC` 排序并受 `limit`（1–200）限制的 `turns` 数组，每项含 `{ turnId, workspaceId, agentId, model, outcome, stopKind, inputTokens, outputTokens, totalCostUsd, startedAt }`（`startedAt` 映射 `turn_events.timestamp`）。

### 2.2 Bot 内置工具（`server/bot-tools.ts`）

- **`bot_usage_turns`**（注册于 `ops` 工具组）：
  - 入参：`days`（1–30，默认 7）、`limit`（1–200，默认 50）、`minCostUsd?`、`failedOnly?`。
  - 作用域与 `bot_usage_summary` 一致：`personal` Bot 固定 `memberId = liveBot.ownerMemberId`；配置 `allowedProjectKeys` 时经 `collectWorkspaceCandidatesById` 解析允许的 `workspaceIds`。
- **`bot_usage_summary`**：
  - 新增 `groupBy: z.enum(["member", "bot", "model"]).default("member")`。
  - `groupBy === "bot"` 从 `byWorkspace` 按 `bot:` 前缀抽取 `botId`（非 `bot:` 或无后缀统一归 `"non-bot"`）聚合生成 `byBot`。
  - 修复多允许工作区合并路径，同步合并 `byModel`；保持既有 `personal` 与 `workspaceId` 守卫不变。
- **`bot_audit_recent` 与 `bot_recent_work_digest`**：
  - `bot_audit_recent` `limit` 上限与 scoped `fetchLimit` 从 `50` / `200` 均提升至 `500`。
  - `bot_recent_work_digest` `maxItems` 上限从 `50` 提升至 `500`，扫描参数改为 `limit: maxItems * 2`。

---

## 三、调度时区与 `nextRunAt` 计算

- **Schema（`shared/bots.ts`）**：`BotScheduleSchema` 新增 `timezone: z.string().trim().max(64).optional()`；不在 Zod 内抛时区异常。
- **Cron 分量提取与格式化（`shared/bots.ts`、`server/bot-scheduler.ts`）**：
  - 抽出 `matchesSimpleCronParts(expr, { minute, hour, dom, month, dow })`，保持导出 `matchesSimpleCron(expr, date)` 并通过本地分量转发。
  - `getCronDatePartsInTimeZone(date, timeZone?)` 在指定时区时调用 `Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" }).formatToParts(date)`。
  - `BotScheduler.isScheduleDue` 在存在 `schedule.timezone` 时按指定时区分量求值（捕获非法时区返回 `false` 避免阻塞 `tick`），否则沿用本地时区；`formatMinuteKey` 统一用 UTC 分钟串做同分钟去重。
  - `computeScheduleNextRunAt`：`cron` 从下一整分钟起最多步进 `10080` 分钟匹配（未命中返回 `null`）；`interval` 计算 `lastTriggerAt + intervalMinutes * 60_000`（无记录返回 `null`）；输出使用 `formatIsoWithOffsetInTimeZone` 生成带偏移的 ISO 8601 字符串。
- **工具层（`server/bot-tools.ts` `bot_manage_schedule`）**：
  - 入参支持可选 `timezone`，`upsert` 时通过 `isValidIanaTimeZone`（内部使用 `Intl.DateTimeFormat`）校验，非法时区返回 `isError: true`。
  - `list` 与 `upsert` 返回 `effectiveTimezone`（`schedule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone`）与 `nextRunAt`。

---

## 四、派发前台可见性约束与文档对齐

- `bot_dispatch_agent(action="create")` 在 `server/bot-tools.ts` 调用 `resolvedWs.wsRef.agents.create` 时显式传入 `background: false`。
- 同步更新 `docs/team-bots-2026-architecture.md`、`docs/guide.md`、`docs/guide.zh-CN.md`、`README.md`、`README.zh-CN.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`。
