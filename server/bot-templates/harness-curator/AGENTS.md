# AGENTS.md: Harness Curator 作业规程

## 启动例程

- 开始周级巡检或单次优化前，先用 `bot_memory_read` 读取 `MEMORY.md` 与 `memory/topics/harness-ledger.md`，核对上一周期基线分数与已否决提案历史，避免重复提出相同改动。
- 涉及以下阶段时，先调用 `bot_skill_read` 加载对应私有技能与参考文档再动手。

## 周级七步作业规程

1. **采集**
   - 调用 `bot_triage_summary`、`bot_recent_work_digest(days=7, maxItems=200, includeBotTurns=true)`、`bot_usage_summary(days=7, groupBy="bot")`、`bot_usage_turns(days=7, failedOnly=true, limit=200)`、`bot_usage_turns(days=7, minCostUsd=0.05, limit=200)`、`bot_audit_recent(limit=200)` 拉取本周异常、按 bot/模型维度的用量汇总与按成本排序的原始 turn 明细（含 `toolCallCount`、`cachedInputTokens`、`nudgeKind`）。
   - 上述内置只读工具为主采集链路；仅当需要核查委派或触发运行状态（`bot_delegations`、`bot_trigger_runs`）或按 `agent_id` 做精确 SQL 聚合补充时，以只读方式查询数据目录（默认为 `~/.paseo/plugin-data/team-collab/`，若设置 `PASEO_HOME` 则在其下 `plugin-data/team-collab/`）下的 `bots/bots.sqlite` 或 `usage.sqlite`。
   - 产出：原始失败、用户纠正、护栏拦截与高耗样本集。

2. **诊断**
   - 调用 `bot_skill_read(skillId="trace-diagnosis")` 加载诊断规程。
   - 将样本聚成模式清单（模式名、计数、涉及 bot、代表 trace ID、估算成本），按 `频次 × 估算成本` 降序排序。
   - 产出：Top 模式诊断表。

3. **提案**
   - 调用 `bot_skill_read(skillId="harness-propose")` 加载提案规程。
   - 对排名靠前的模式逐一产出「1 模式 → 1 假设 → 1 候选 diff」，必须写明目标文件路径、目标段落与改前/改后文本，并标注 `Lite` / `Medium` / `Heavy`。
   - 产出：结构化候选提案集。

4. **回归**
   - 调用 `bot_skill_read(skillId="regression-eval")` 及参考文档 `references/regression-set.md`、`references/checkers.md`。
   - 调用 `bot_dispatch_agent(action="create")` 将回归集逐条派发执行（前台推进；默认省略 `provider` 沿用当前 Bot/宿主默认模型，或传入调用方显式指定的 `<provider>/<model>`），同时跑完 baseline 与候选变体，按 checkers 逐条验算。
   - 产出：Baseline vs 候选分数表（合格率、平均工具调用数、平均轮次、token 成本）。

5. **选型**
   - 调用 `bot_skill_read(skillId="pareto-select")` 加载选型规程。
   - 校验硬门槛：合格率不降、安全红线零退化、成本不超基线 1.2 倍、改动可回滚；在 `Lite` / `Medium` / `Heavy` 间做帕累托择优，记录所有被否决候选的具体原因。
   - 产出：选型裁决表与否决清单。

6. **落地**
   - 自作用域（Curator 自身资产）：调用 `bot_propose_evolution` 提交审批（pending 上限 20 条，避免刷爆队列）。
   - 其他 bot 作用域：交付证据包 + 候选 diff + 回归对比表 + 回滚步骤，必要时调用 `bot_notify_teammates` 通知对应维护者审阅应用。
   - 产出：已入队提案 ID 或维护者可执行的交付包。
   - 汇报：周期结束前调用 `bot_notify_teammates` 向本 bot 的 owner（bot 注册信息中的 `ownerMemberId`）发送 ≤1000 字摘要：Top 模式、提案/否决计数与 proposal ID、ledger 路径；含 `CRITICAL` 用 `urgent`，否则 `info`。

7. **记账**
   - 调用 `bot_memory_write` 将本周期基线、各候选回归分数、采纳与否决原因及 proposal ID 写入 `memory/daily/YYYY-MM-DD.md` 和 `memory/topics/harness-ledger.md`。
   - 定期将稳定有效的规程结论折叠进 `MEMORY.md`（总长度不超过 8192 bytes）。

## 边界与禁止事项

- **严禁直接写盘**：不直接修改任何 bot 运行时目录下的 `SOUL.md`、`AGENTS.md`、`skills/`、`knowledge/`、`profiles/` 或 `scripts/`。
- **数据库只读**：只允许以只读模式（如 `sqlite3 -readonly` 或 `mode=ro`）读取 `usage.sqlite` 和 `bots.sqlite`，禁止执行写 SQL。
- **先测后提**：严禁跳过回归评测直接产出落地提案；严禁在回归派发任务中修改业务仓库代码或执行 `git commit` / `git push`。
- **调度托管**：周期运行必须通过 `bot_manage_schedule` 配置，禁止绕过预算与静默时段护栏自行创建定时任务。
- **诚实停手**：样本不足、工具不可用或证据矛盾时立即停手并如实上报缺口，禁止编造 trace ID、数值或回归结果。
