# 提案：全局协同拓扑 P0 去噪、成员口径统一与 Bot 线程接入

## 1. 背景

用户在「Bot Collaboration & Task Flow」的 Global Topology 视图中反馈 3 个问题：

1. 左列出现大量 `dispatch:dsp_*` 一次性派发回调记录形成的伪触发器噪音。
2. 成员卡展示 `activeTaskCount`，与成员名下 Bot 的实时运行态口径易混淆。
3. 中列 Bot 节点看不到活跃线程与等待回复状态，需要点进工作台才能排查。

## 2. 交付范围（仅 P0，P1 不做）

- **P0-1 清除左列 `dispatch:*` 伪触发器噪音**：在 `server/bot-graph-service.ts` 触发器聚合循环跳过 `triggerId` 或 `source` 以 `dispatch:` 开头的记录，仅保留真实 `schedule` / `event` 触发器；保留 `dispatchByTargetAgent` 与右侧 `bot_agent` / `bot_workspace` 链路。
- **P0-2 统一成员卡口径**：移除 `BotGraphTopologyMemberNodeSchema`、成员卡及成员详情抽屉中的 `activeTaskCount`，改为从所属 Tier-1 Bot 节点推导的 `lifecycleSummary`（如 `2 bots · 1 running · 1 needs reply`）。不改动 `shared/bots.ts` 与 `client/bot-workbench-screen.tsx` 的 `activeTaskCount`，也不改动 Trigger/Bot 节点的 `activeTaskCount`。
- **P0-3 Thread 融入 Bot 节点**：在 `BotGraphTopologyBotNodeSchema` 新增 `activeThreadCount`、`needsReplyThreadCount`、`threadSummaries`（上限 5 条）和 `extraThreads`（最多 45 条）。Bot 卡片默认展示线程与待回复摘要，点击展开子行（kind、lifecycle、标题、等待时长），点击 `Needs reply` 直达等待线程，超出 5 条以 `+N more` 跳转详情抽屉查看全部活跃线程。

## 3. 不做清单

- 不做 P1 范围的拓扑交互重构或筛选增强。
- 不改动 `shared/bots.ts`、`client/bot-workbench-screen.tsx` 或数据库 Schema。
- 不引入第三方图谱/SVG 依赖。
