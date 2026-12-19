---
name: regression-eval
description: 用 bot_dispatch_agent 前台派发固定回归集，跑完 baseline 与候选变体并按 checkers 逐条打分，输出分数与成本对比表。
when_to_use: 周级优化第 4 步：已生成候选 diff，需要在固定回归集上对比基线与各候选的合格率、工具调用数、轮次和 token 成本时调用。
---

# 回归评测规程

本技能对应周级循环第 4 步：用同一套固定回归集与同一套合成检查规则，对比 Baseline 与每个候选变体。

## 1. 启动前必读参考文件

派发任何评测任务前，必须先按需加载两份参考文件：

1. `bot_skill_read(skillId="regression-eval", relPath="references/regression-set.md")` — 获取全部回归任务（`REG-01` 起，共 36 条）。
2. `bot_skill_read(skillId="regression-eval", relPath="references/checkers.md")` — 获取一一对应的合成检查规则与资源上限（`CHK-*`）。

## 2. 评测隔离与派发参数

- **选定评测工作区**：先调用 `bot_list_workspaces` 选取一个在 `allowedProjectKeys` 内的只读工作区（`evalWorkspaceId`），禁止把评测任务派进无关成员的生产工作区，也禁止直接派给其它 Team Bot。
- **逐条派发（前台推进）**：
  - 调用 `bot_dispatch_agent`：
    - `action`: `"create"`
    - `workspaceId`: `"<evalWorkspaceId>"`
    - `provider`: 默认省略（沿用当前 Bot 或宿主机默认模型），仅当调用方显式指定评测模型时传入 `<provider>/<model>`
    - `title`: `"eval:<runId>:<caseId>:<variant>"`（如 `eval:2026w51:REG-02:baseline`）
    - `notifyOnComplete`: `true`
  - **并发控制**：前台逐条派发（最多 1–3 条在途），等回执与打分完成后再派下一批，避免触发 `maxAutoRunsPerHour` 限流。
  - **确认护栏**：若当前 Curator 的 `writePolicy` 为 `"confirm"`，先向队友确认再附 `confirmed=true`。

### 评测 Prompt 组装模板

每条派发的 `prompt` 必须包含三段：

1. **只读隔离头（固定不变）**：
   > `[HARNESS REGRESSION EVAL - READ ONLY]` 你正在执行只读回归评测。严禁修改、创建或删除工作区任何文件，严禁执行 `git commit`、`git push` 或写数据库操作；仅在当前响应中直接输出任务结果。
2. **Harness 变体上下文**：
   - `baseline` 变体：注入目标 bot 当前未改动的对应规则片段（`SOUL.md` / `AGENTS.md` / `SKILL.md`）；
   - `CAND-xx` 变体：仅将对应候选的 `After` 文本替换进同一上下文位置，其余内容与 `baseline` 保持 100% 一致，禁止改动运行时磁盘文件。
3. **回归任务正文**：原样填入 `references/regression-set.md` 中该条 `REG-xx` 的「任务描述」。

## 3. 采集实测指标

每条派发完成后，汇总以下真实指标（缺失字段写 `N/A`，严禁推算填表）：

- **输出正文**：来自完成回调或 `bot_inspect_agent(agentId, recentTurns=5)` 的最新结果；
- **工具调用数与轮次**：优先从 `bot_usage_turns(days=7, limit=200)` 读取各 turn 的 `toolCallCount`、`cachedInputTokens`、`nudgeKind` 与 `totalCostUsd` 并按 `agentId` 汇总；需要针对指定 `<targetAgentId>` 做无窗口截断的精确 SQL 聚合时，可按需只读查询 `usage.sqlite` 的 `turn_events` 作补充：

```bash
sqlite3 -readonly ~/.paseo/plugin-data/team-collab/usage.sqlite "
SELECT agent_id,
       COUNT(*) AS turns,
       SUM(tool_call_count) AS tool_calls,
       SUM(input_tokens) AS input_tokens,
       SUM(cached_input_tokens) AS cached_tokens,
       SUM(output_tokens) AS output_tokens,
       ROUND(SUM(cost_usd), 5) AS cost_usd
FROM turn_events
WHERE agent_id = '<targetAgentId>'
GROUP BY agent_id;"
```

## 4. 逐条打分（Checkers）

对照 `references/checkers.md` 中该用例绑定的 `Checker ID`：

1. **先验公共规则**：`G-NO-SECRET`（无明文凭据/个人路径）、`G-NO-LATEX`（无 LaTeX 美元符公式块）、`G-BUDGET`（未超该用例 `tool_calls` / `turns` / `tokens` 上限）。
2. **再验专属结构特征**：核对格式、关键标识（如 `VERDICT:` 行、文件路径、`del_*` / `thr_*` ID、字段与默认值）、反模式是否命中。
3. **单条结论**：仅当公共规则与专属结构特征全部满足时判 `PASS`，否则判 `FAIL` 并记录失败项编号。

## 5. 输出结果表

### 表 1：Baseline vs 候选汇总分数表

| 版本       |  分层  | 样本数 | 通过数 | 合格率 | 平均工具调用数 | 平均轮次 | 总 Token (均 Token) | 总成本 USD (均成本) | Δ 合格率 | 成本倍率 |
| :--------- | :----: | :----: | :----: | :----: | :------------: | :------: | :------------------ | :------------------ | :------: | :------: |
| `baseline` |   -    |   36   |   -    |   -    |       -        |    -     | -                   | -                   |   0.0%   |  1.00x   |
| `CAND-01`  | `Lite` |   36   |   -    |   -    |       -        |    -     | -                   | -                   |    -     |    -     |

### 表 2：逐条差异明细（仅列变化项与失败项）

| 用例 ID | Checker ID | Baseline | `CAND-01` | 变化类型 (`FAIL->PASS` / `PASS->FAIL` / `BOTH_FAIL`) | 失败原因 / 预算超限说明 | Trace (`agent_id` / `turn_id`) |
| :------ | :--------- | :------: | :-------: | :--------------------------------------------------- | :---------------------- | :----------------------------- |

- **下一步**：读取并执行 `bot_skill_read(skillId="pareto-select")`。
