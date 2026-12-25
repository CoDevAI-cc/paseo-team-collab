# 提案：消息与结算链路架构收拢（PR-A ~ PR-G）

> 在 `paseo-team-collab` 插件内把散落的消息结算、回调、投递和持久化链路收拢为边界清晰的深模块，不改 `paseo` 宿主。本 PR-A 为 Wave 1 首包，零 SQLite schema 变更。

## 1. 背景与问题

基线只读统计（详见 [baseline.md](./baseline.md)，窗口 `2026-12-18 07:05:03+08:00` ~ `2026-12-25 07:05:03+08:00`）暴露了两个直接影响交付质量的问题：

1. **派发回传被 240 字符硬截断并剥离 Markdown**：`index.server.ts` 在 `handleDispatchedAgentTurnAfter` 与 `handleOuterTaskTurnOutcome` 中把 `artifacts.resultSummary || artifacts.assistantText` 传在前面，而 `artifacts.resultSummary` 是面向 `usage.sqlite` 的 240 字符纯文本预览。结果近 7 日 448 条 `bot_dispatches` 的 `result_summary` 最大长度全部卡在 `240`；3,525 条非空 `turn_events` 中有 2,371 条（67.3%）恰好停在 `240`。
2. **结果结算逻辑散落在 5 个文件，4 套字段优先级与 5 个裸数字并存**：`shared/turn-classifier.ts`（`240`）、`index.server.ts`（混用 `assistantText || resultSummary` 与 `resultSummary || assistantText`）、`server/bot-runtime.ts`（`1200` / `240` / `400`）、`server/bot-delegation.ts`（`6000` / `140` / `1200`）、`server/bot-memory.ts`（`2000` 且缺少脱敏）。近 7 日 296 条 `bot_delegations` 中有 29 条（9.8%）末尾直接变成 `...[truncated]`，全文永久丢失。

## 2. 目标与 PR-A ~ PR-G 路线

全部改动限定在 `paseo-team-collab` 仓库内，不修改 `paseo` 宿主源码。

| PR   | 模块编号与主题                                             | schema 变更     | 门禁与风险说明                                                       |
| :--- | :--------------------------------------------------------- | :-------------- | :------------------------------------------------------------------- |
| PR-A | `#1` Result-settlement pipeline 收拢                       | 无（保持 v15）  | Wave 1 已交付；修 240 截断 bug、全量脱敏、`>6000` 溢出落盘           |
| PR-B | `#5` 离散委派状态替换字符串前缀协议 + 观测列一次性升 `v16` | **v15 -> v16**  | **高危实库迁移节点：合入前停下请示人工确认并备份实库**               |
| PR-C | `#2` Callback delivery outbox / `claim*` 与独立退避定时器  | 复用 v16 观测列 | 仅在 v16 离散状态与观测列就位后搬迁 `claim*` 与退避调度              |
| PR-D | `#3` Turn ownership 与并发归属收拢、`#4` Wake-up 统一      | 无              | 消除重载后 `oldestActive` 兜底窗口并统一派发唤醒与回调重试           |
| PR-E | Delegation / task 终态联动去重 + 遗留 `.slice` 收拢        | 无              | 收敛终态里程碑重复触发，并收拢 `bot-scheduler` / `bot-notifier` 截断 |
| PR-F | `#6` Thread / caller 上下文与溢出回读工具                  | 无              | 为 Bot/调用方补齐溢出正文按指针分段回读                              |
| PR-G | `#7` 可观测指标、回归护栏与 OpenSpec 归档                  | 无              | 对照 `baseline.md` 复测并归档                                        |

### PR-A 核心目标

1. 在 `shared/result-settlement.ts` 收拢唯一字段优先级、命名长度上限和溢出指针编解码（纯函数、无 Node `fs`、Hermes 安全）。
2. 在 `server/result-overflow-store.ts` 提供脱敏后 `> 6000` 字符的原子溢出落盘（目录 `0o700`、文件 `0o600`、防路径穿越）与指针回读；写盘失败时降级为安全截断提示，不阻塞结算。
3. 修复 `index.server.ts` 反向优先级，保留完整 Markdown，保证 `bot_dispatches` 写库前同样执行 `redactSecrets`。
4. 保持 `bots.sqlite` 版本 `15` 与表结构零改动。

## 3. 不做清单

- 不修改 `paseo` 宿主源码或 `@getpaseo/plugin` 契约。
- PR-A 不改动任何 SQLite 表结构，不升级 `bots.sqlite` 版本（保持 `v15`）。
- 以下事项留到二期单独讨论，不纳入 PR-A ~ PR-G：
  - `auto` 模式默认等待阈值分流策略。
  - `reuse_caller` 会话复用语义。
  - `SOUL.md` 字符上限调整。
  - 宿主 `watcher_error` 问题（在宿主仓单开 Issue 跟踪）。
- 不修改 `usage.sqlite` 中 `turn_events.result_summary` 的 240 字符纯文本预览语义（统计报表与列表依赖该紧凑字段）。

## 4. 验收标准

1. `shared/result-settlement.ts` 导出统一优先级解析与命名上限，5 处调用点全部复用。
2. `bot_dispatch_agent` 与 `handleOuterTaskTurnOutcome` 结算不再被 `artifacts.resultSummary` 截断到 240 字符或剥离 Markdown。
3. 所有正文在截断和溢出落盘前完成 `redactSecrets` 脱敏，包括超出 6000 字符尾部的秘密。
4. 脱敏后长度 `> 6000` 的委派结果安全落盘，`result_summary` 总长 `<= 6000` 且尾部指针可往返读回全文；路径穿越被拒绝，写盘失败不抛异常。
5. 超长评审结论（`> 6000` 字符）末尾的 `VERDICT:` 行仍能被准确解析。
6. `bots.sqlite` `user_version` 仍为 `15`，无新增表或列；`openspec validate messaging-architecture-deepening --strict --no-interactive` 通过；全量验证门禁通过。
