---
name: trace-diagnosis
description: 从 triage、工作摘要、用量台账与只读 SQLite trace 中采集失败与高耗样本，按「频次 × 估算成本」输出模式诊断清单。
when_to_use: 周级优化第 1–2 步：需要将近期失败 turn、用户纠正、护栏拦截与高 token 消耗聚成结构化问题模式时调用。
---

# Trace 诊断规程（采集与模式聚类）

本技能对应周级循环第 1–2 步：先拉全量可核验证据，再把零散异常聚成可排序的模式清单，禁止凭感觉猜测根因。

## 1. 五路内置工具采集（主链路）

按顺序调用以下内置只读工具（与 `AGENTS.md` 第 1 步保持一致），先建立当周全貌：

1. `bot_triage_summary(maxItems=100)` — 获取卡住的权限审批、死循环/卡滞告警（`live_issue`）、失败 turn 与阻塞交接。
2. `bot_recent_work_digest(days=7, maxItems=200, includeBotTurns=true)` — 获取近期 `correctionsAndFailures`（失败、`stopKind !== "completed"`、`nudgeKind` / `nudgeQuote`）、`recentHighlights`（最多 15 条）、`permissionPatterns`（最多 15 条）、`counts.turnsInWindow` 与 `truncated`。
3. `bot_usage_summary(days=7, groupBy="bot")` — 获取本周各 Bot 维度的 turns、失败数、token 与 USD 汇总（按需补充 `groupBy="model"` 或 `"member"`）。
4. `bot_usage_turns(days=7, failedOnly=true, limit=200)` 与 `bot_usage_turns(days=7, minCostUsd=0.05, limit=200)` — 获取按成本降序的原始 turn 明细（直接返回 `toolCallCount`、`cachedInputTokens`、`nudgeKind`、`totalCostUsd` 与未截断 `total`）。
5. `bot_audit_recent(limit=200)` — 获取当前作用域内的策略拦截、权限决策、预算告警与异常交接事件。

### 按需只读 SQLite 补充排查

内置工具已覆盖主采集需求（包括 `turn_events` 的 `toolCallCount`、`cachedInputTokens`、`nudgeKind`）。仅在以下场景，才以只读模式查询两座数据库作补充（默认根目录为 `~/.paseo/plugin-data/team-collab`，若环境变量 `PASEO_HOME` 已设置则以其为准）：

- 需要核查委派或触发运行状态（`bots/bots.sqlite` 的 `bot_delegations` / `bot_trigger_runs`，当前无对应内置汇总工具）；
- 需要在当前工具作用域之外做经授权的跨成员/跨字段精确 SQL 核验（`usage.sqlite` 的 `turn_events` / `audit_events`）。

字段参考：

- **`usage.sqlite`**
  - `turn_events` 核心字段：`turn_id`, `timestamp`, `owner_id`, `workspace_id`, `agent_id`, `provider`, `model`, `outcome`, `stop_kind`, `asks_user`, `nudge_kind`, `nudge_quote`, `tool_call_count`, `input_tokens`, `cached_input_tokens`, `output_tokens`, `cost_usd`, `duration_ms`, `result_summary`。
  - `audit_events` 核心字段：`audit_id`, `timestamp`, `category`, `action`, `risk_level`, `actor_id`, `workspace_id`, `agent_id`, `summary`。
- **`bots/bots.sqlite`**
  - `bot_delegations` 核心字段：`delegation_id`, `caller_agent_id`, `caller_bot_id`, `depth`, `bot_id`, `bot_thread_id`, `intent`, `status`, `verdict`, `callback_delivered`, `result_summary`。
  - `bot_trigger_runs` 核心字段：`run_id`, `bot_id`, `source`, `status`, `summary`, `created_at`。

只读查询示例（严禁省略 `-readonly`）：

```bash
sqlite3 -readonly ~/.paseo/plugin-data/team-collab/usage.sqlite "
SELECT turn_id, workspace_id, agent_id, model, outcome, stop_kind, nudge_kind,
       tool_call_count, input_tokens, output_tokens, ROUND(cost_usd, 4) AS cost_usd
FROM turn_events
WHERE timestamp >= datetime('now', '-7 days')
  AND (outcome != 'completed' OR stop_kind != 'completed' OR nudge_kind IS NOT NULL OR tool_call_count >= 15)
ORDER BY cost_usd DESC, tool_call_count DESC
LIMIT 50;"

sqlite3 -readonly ~/.paseo/plugin-data/team-collab/bots/bots.sqlite "
SELECT delegation_id, bot_id, intent, status, verdict, callback_delivered, substr(task_summary, 1, 80)
FROM bot_delegations
WHERE created_at >= datetime('now', '-7 days')
  AND (status != 'completed' OR callback_delivered = 0 OR verdict IS NULL)
ORDER BY created_at DESC
LIMIT 50;"
```

## 2. 聚成模式清单与根因分类

将采集到的异常按**可复现的行为缺陷**合并，归入以下四类根因之一（一条模式只归一个主根因）：

1. **规范漏守**：如 `REVISE` 未给具体文件路径、漏掉 `VERDICT` 独立末行、PATCH 清空字段未传 `null`、未检查 OpenSpec/文档门禁。
2. **委派与回传失配**：如 `bot_delegations` 缺 `Delegation ID` / `Thread ID`、阻塞态仍叠派、增量审查重跑全量测试。
3. **工具与轮次浪费**：如高频无效探测导致 `tool_call_count` 飙升、未分页读全量、超出字节预算被截断后反复重试。
4. **权限与护栏碰撞**：如 Unclaimed 状态下误触发提交指令、误改受保护目录、跨成员隐私泄漏、越界修改其他 bot 文件。

## 3. 成本估算与排序规则

- **单次浪费成本（USD）**：
  - 失败/无效 turn 或被用户纠正（`nudge_kind` 非空）的 turn：计整次 `cost_usd`；
  - 正常完成但工具调用显著冗余的 turn：计超出同类任务中位数部分的估算增量成本；
  - 若 `cost_usd` 为 0（本地上报缺失），按对应模型的公开参考单价由 `input_tokens`/`cached_input_tokens`/`output_tokens` 估算，并在数值后标注 `(estimated)`；
  - 若出现零成本但阻断主流程的硬故障（如安全门禁漏放、协议字段缺失导致回调丢弃），标记 `P0-Blocking` 置顶，不因 USD 为 0 被忽略。
- **排序公式**：`优先级得分 = 频次 × 单次平均估算浪费成本(USD)`，按降序排列，仅取证据充分的 Top 3–5 模式进入下一阶段。

## 4. 标准化输出格式

输出下表后再进入提案步骤；若本周无足够异常样本（如总失败 + 纠正 < 2 且无高耗异常），如实结论「本周无待优化模式」并停止，严禁硬凑问题：

| 模式ID   | 模式名                         | 计数 | 涉及 bot   | 代表 trace ID (`turn_id` / `delegation_id` / `audit_id`) | 估算浪费成本(USD) | 频次×成本 | 根因与目标资产层       |
| :------- | :----------------------------- | :--: | :--------- | :------------------------------------------------------- | :---------------: | :-------: | :--------------------- |
| `PAT-01` | 示例：计划 REVISE 缺少文件路径 |  4   | `reviewer` | `turn_xxx`, `del_xxx`                                    |       0.18        |   0.72    | 规范漏守 · `AGENTS.md` |

- **下一步**：读取并执行 `bot_skill_read(skillId="harness-propose")`。
