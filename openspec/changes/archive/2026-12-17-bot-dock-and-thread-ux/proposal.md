# 提案：Sidebar BotDock 排序可见性与 Bot 多话题治理

## 1. 背景与现状问题

结合源码核验与 PM / CTO / 用户三方对齐，当前 Team Bots 在侧栏入口与工作台话题管理上存在以下具体问题：

### 1.1 Sidebar BotDock 排序与可见性问题

- **置顶组内移动失效**：[bot-dock.tsx](../../../client/bot-dock.tsx) 中的 `handleMoveBot` 只修改 `botOrder`，没有同步更新 `pinnedBotKeys`；而 `sortBotsForDock`（[bots.ts](../../../shared/bots.ts)）优先按 `pinnedBotKeys` 下标排序，导致两个置顶 Bot 互相左右移动、或非置顶项跨置顶边界上移时实际无效。
- **操作入口不可发现**：Web 桌面端既没有拖拽排序，也没有显式卡片操作按钮，只能长按卡片唤出菜单。
- **溢出不可见与提醒混杂**：横滑卡片宽度为 56px，超过 4–5 个 Bot 后溢出项被挤出视口；`pendingEvolutionCount` 已被计入 `unreadCount`（[bot-runtime.ts](../../../server/bot-runtime.ts)），导致待审进化提案与普通未读混成一个红点，无法区分待审批、待回复、报错与普通消息。
- **状态与位置断层**：`scopeFilter`（`all | team | mine`）仅存在组件局部 `useState` 中，切换界面即重置，折叠态也看不到当前过滤状态；打开某 Bot 工作台后，Dock 上没有高亮当前选中态。

### 1.2 Bot 工作台多话题与生命周期问题

- **顶栏与右侧配置栏主次倒置**：桌面端把所有话题放进顶栏右侧 `maxWidth: 320` 的横向滚动条（单标签 `maxWidth: 140` 截断），右侧低频 Inspector（SOUL / Memory / MCP / Skills / Triggers）反而默认展开占掉 340px。
- **三类话题混排且未读污染**：人工对话、`Delegate · ...` 委派话题与 `Auto · ...` 定时话题同级混排，且缺少按来源类型的筛选、搜索、置顶与批量清理；后台委派或定时任务完成也会触发主未读计数。
- **委派话题生命周期缺位**：`bot_threads` 缺少话题类型（`kind`）、调用方引用（`source_agent_ref`）与委派结算时间字段；已结算的委派话题长期堆积，既淹没人工对话，又线性增加每次状态评估时调用 `paseo.agents.ref()` 的开销。
- **发现与命名缺口**：空白新建人工话题默认命名为 `Bot名 · #N`；委派话题标题仅带调用方名称、看不出任务内容；Agent 调用未挂载的可见 Bot 时，工具侧缺少显式挂载引导。

---

## 2. 已确认决策（Q1–Q9 与 CTO D1–D7）

1. **BotDock 稳定排序与可见性（Q1 / D1–D5）**：维持「置顶 > 手动顺序 > 创建时间 > 名称」的稳定顺序，不做按活跃度自动跳位；修通 `botOrder ⊇ pinnedBotKeys` 统一重排模型；补齐卡片可见 `⋯` 按钮与 Web 端横向拖拽；持久化 `botDockScopeFilter` 并在折叠态显示；Dock 高亮当前选中 Bot；顶栏显示拆色聚合告警徽标与尾部 `+N` 入口。
2. **零 Token 实时聚合收件箱（Q6–Q7 / CTO D1）**：新增按需调用的 `team_collab.bots.inbox.request` RPC（剥离 `proposedMarkdown` 大字段），点击告警徽标或 `+N` 打开全量 `BotInboxSheet`：上半区「待我处理」（待审批/待回复/报错 + 待审进化提案，一键直达对应话题或 Inspector Tab），中间「全部 Bots（按紧急度排序，附最近/待处理话题直达）」，下半区「近 24 小时动态」（汇总委派与定时执行记录）。
3. **移动端紧凑形态（Q5）**：`isCompactOrTouch` 下默认收为 1 行紧凑条（聚合告警徽标 + 前几个 Bot 胶囊 + `+N` / 全量 Sheet 入口），通过菜单调序、不做触控拖拽。
4. **工作台布局收敛（Q2）**：顶栏只留「当前话题按钮」与 `<= 4` 个 Bot 级按钮；Inspector 改为默认收起抽屉并持久化开关状态，`< 1100px` 采用浮层覆盖；话题选择器抽离为与外层容器解耦的 `ThreadPicker` 组件（桌面下拉浮层、移动端全高 Sheet），支持搜索、分组、置顶、单条操作与多选批量归档。
5. **话题分组、归档与未读收紧（Q3–Q4 / CTO D2–D3）**：`bot_threads` 增量新增 `kind`（`human | delegation | schedule`）、`source_agent_ref`（`hostId:agentId`）、`pinned_at`、`title_source`（`user | auto | default`）与 `delegation_settled_at`；`ThreadPicker` 采用单列表分组（人工优先置顶展开；委派默认折叠显计数、有运行中/待审批自动展开；定时平时折叠、有异常或未读才浮出）；委派标题直接拼接任务前 40 字；已结算委派闲置 7 天且无待审批权限时自动归档（`archivedReason = "auto_stale"`），同调用方再委派时自动复活复用；人工对话绝不自动归档；未读计数仅统计人工对话或需人工介入状态。
6. **自动命名与 `@Bot` 发现（Q6、Q8 / CTO D4）**：因 `@getpaseo/plugin` 宿主暂未暴露 `naming-manager` 与输入框 `@` 自动补全 API，M3 对空白新建非主人工话题在首条消息后执行零 Token 确定性清洗截断（<= 24 字，`title_source = "auto"`），若宿主异步命名则采纳宿主标题，手动重命名即锁定为 `"user"`；同时强化 `team_bot_list` 列出未挂载可见 Bot、`team_bot_delegate` 对未挂载目标返回显式 `attach_required` 引导。

---

## 3. 分期里程碑

| 里程碑                                     | 交付范围                                                                                                                                                                                                                             | 验收标准                                                                                                                                                    |
| :----------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1：BotDock 排序、可见性与聚合收件箱**   | 修复置顶/移动双数组 Bug、卡片 `⋯` 与 Web 拖拽、`botDockScopeFilter` 持久化、Dock 选中态、拆色告警徽标、移动端 1 行紧凑条、`team_collab.bots.inbox.request` RPC 与 `BotInboxSheet`（待我处理 + 紧急度全量列表 + 话题直达 + 24h 动态） | 置顶组内及跨边界移动/拖拽顺序与持久态一致；`+N` 与告警徽标可直达待处理话题与进化 Tab；`npm run check` 全绿并通过 CTO `review_changes`                       |
| **M2：ThreadPicker 与话题生命周期治理**    | `bot_threads` 增量列与历史回填、`auto_stale` 归档与复用复活、`team_collab.bots.threads_batch_archive.request` 与 `pinned` 支持、未读口径收紧、委派标题带任务前 40 字、顶栏收敛与 Inspector 默认收起抽屉、解耦 `ThreadPicker` 组件    | 委派与定时话题不再淹没人工对话与红点；7 天自动归档/复活/批量清理单测通过；桌面与移动端布局无挤压与样式违规；`npm run check` 全绿并通过 CTO `review_changes` |
| **M3：空白话题自动命名与 `@Bot` 发现增强** | 空白新建非主人工话题首轮确定性 ≤24 字命名与手动锁、采纳宿主标题同步、`team_bot_list` / `team_bot_delegate` 未挂载可见 Bot 与 `attach_required` 指引、输出 Paseo 宿主能力需求备忘                                                     | 空白人工话题首条消息后自动获得可读标题且手改锁定；未挂载委派返回明确挂载提示；`npm run check` 全绿并通过 CTO `review_changes`                               |

---

## 4. 不做清单

- 宽屏（`>= 1280px`）左侧固定常驻话题栏（放二期，M2 保持 `ThreadPicker` 与容器解耦即可平滑扩展）。
- 定时 AI 晨报 / 日报模型推送（本期仅做零 Token 实时聚合视图）。
- 聊天输入框原生 `@` 光标自动补全与插件直调 LLM 轻量命名（依赖 Paseo 宿主接口，单列需求备忘提报宿主）。
- 跨主机远程委派执行与单话题独立 ACL（仅在 `source_agent_ref` 预留 `hostId:agentId` 格式，话题权限继承 Bot 可见性）。
- `bots.list` 5 秒轮询载荷瘦身（按 CTO D7 另开独立 issue，不混入本次范围）。
- 委派深度硬限与单 Bot 日预算护栏（[bot-delegation.ts](../../../server/bot-delegation.ts) 已实现 `max depth = 1` 与 `dailyBudgetUsd` 校验，不重复实现）。
