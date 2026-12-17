# 提案：Team Bots 编排架构升级与跨端同步

## 1. 背景与现状问题

结合日常多项目并发开发场景，核验现行 `team-collab` 实现后，确认存在 4 个核心缺口：

1. **桌面与手机的 Bot 排序及置顶不同步**：`pinnedBotKeys`、`botOrder` 与 Workspace 置顶/手动排序均存在 `sidebarDevicePreferencesSettings`（`scope: "device"`）里，由客户端各自本地持久化。电脑排好顺序并置顶后，手机端完全看不到，必须重新操作。
2. **Bot 之间通信被四层硬拦截**：工具层（[bot-tools.ts](../../../server/bot-tools.ts)）、委派层（[bot-delegation.ts](../../../server/bot-delegation.ts)）与事件路由层（[bot-scheduler.ts](../../../server/bot-scheduler.ts)）一律禁止 Bot 调用或查看其他受管 Bot。成员缺少统一门面，也无法组成“主调度 Bot + 专职 Bot”协作链路。
3. **Agent 停顿缺乏统一托管与反问代答**：目前仅 `plan` 审批由 `approver` Bot 自动拦截；当后台并行 Agent 运行中反问需求细节（`stopKind === "asks_user"`）时，没有托管开关和自动代答路由，仍需人工逐个点进会话回复；同时前台交互会话需要防抢答保护。
4. **并发多项目缺少全局运行全貌与接线图**：现有 [usage-screen.tsx](../../../client/usage-screen.tsx) 只展示 Workspace 与交接维度，缺少声明式 Bot 协作拓扑图与“项目 → Agent → 关联 Bot → 阻塞/升级队列”的全局实时运行视图，他人接手时难直观理解当前运行方式。

---

## 2. 已确认设计决策

1. **总体架构：结构化运行全貌看板 + 分工 Bot 协作**
   - 用结构化看板承接“全貌与接手可读性”事实层，用分工 Bot 承接“消息流转、常规审批与异常处理”，避免多 Bot 聊天窗口碎片化替代看板。
2. **个人主 Bot（大秘书）**：
   - 每个团队成员在单台主宿主机上默认拥有 1 个可自定义名字的个人主 Bot，承担对外（桌面/手机/IM）统一交互、任务分发与兜底。
   - 新成员首次进入时惰性创建；老成员可将已有个人 Bot（如 `小J`、`COO`）一键设为个人主 Bot。
   - 主 Bot 保持轻量（门户 + 调度 + 兜底），重型专精 MCP 留在专业 Bot（`CTO`、`OPS` 等）上；每个成员在多宿主机拓扑中仅认领 1 台主宿主机承载个人主 Bot，避免长出多个割裂分身。
3. **Agent → Bot 自动接管边界与防抢答**：
   - 接管范围：`plan` 审批 + 反问（`asks_user`）+ `turn.failed` / `turn.pr_created`；普通 Shell / 文件写权限弹窗留给人类确认，仅做超时提醒。
   - 通过 **Session 级「托管」开关**防抢答：Bot 派发的后台 Session 默认开启托管（立即由 `approver` Bot 代答 `asks_user`），人手动开启的 Session 默认直连不抢答，输入框旁支持一键切换托管状态。
4. **Bot ↔ Bot 受控通信**：
   - 复用 `team_bot_delegate` + 每个 Bot 显式配置的下游白名单（`allowedDelegateBotIds`）；继续禁止 `bot_dispatch_agent`、`bot_stop_agent`、`bot_inspect_agent` 直接越过协议操作其他 Bot 线程。
   - 一期仅开放**同宿主机** Bot 互通（主 Bot 调度远端项目先走 Paseo 原生 `serverId` 调度远端 Agent，跨宿主机 Bot-to-Bot 留到后续独立版本）。
   - 硬护栏：最大调用深度 `maxDepth = 2`、环路检测（拒绝 `A -> B -> A`）、禁止团队 Bot 调用他人 `personal` Bot、下游权限等待或 `ESCALATE_TO_USER` 向上穿透至调用方主 Bot 与全局升级队列、各 Bot 独立计入预算与熔断账本。
5. **全局运行全貌看板**：
   - 整合进现有团队总台（[usage-screen.tsx](../../../client/usage-screen.tsx)）作为「运行总览」主 Tab：顶部可折叠/展开声明式「Bot 协作拓扑与事件路由图」，下方按项目聚合活跃 Agent、托管状态、进行中的 Bot 委派/CI 监控以及待人拍板的升级队列。
6. **成员级跨端排序与置顶同步**：
   - 将 **Bot 置顶与排序**（`pinnedBotKeys`、`botOrder`）与 **Workspace 置顶与手动排序**（`pinnedKeys`、`pinnedOrder`、`workspaceOrder`、`sectionOrder`）按 `memberId` 改为服务端持久化并在在线宿主机间同步；折叠态、字号密度、声音开关保留在各自设备本地（`scope: "device"`）。
7. **外部 IM 通道（飞书 / 企微 / 钉钉 / 微信）**：
   - 一期（随本规格 Phase 4）在个人主 Bot 上定义标准双向网关契约 + 发起人白名单 + 高危操作确认门禁，复用外发 Webhook 与现有本地飞书/企微 Bridge；二期再按需在插件内集成飞书/企微/钉钉原生双向长连接，微信长期由外部 Bridge 承接。

---

## 3. 四阶段交付路线

| 阶段                                             | 范围                                                                                                                                                               | 核心验收                                                                                                                                                                     |
| :----------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1：成员级跨端排序同步**（本次实施）      | 新增 `<dataDir>/member-prefs.json` 与 `MemberPrefsStore`；`Bot Dock` 与 `Workspace` 排序分域 LWW 同步；离线切成员防丢保护与首次迁移；多机广播协调与 stale 响应防护 | 电脑排好 Bot 或 Workspace 后手机自动生效；双端并发改不同域互不覆盖；空清空可正确传播；切换成员无旧数据泄漏或离线丢失；`npm run check:agent` 与 `npm run preview:verify` 通过 |
| **Phase 2：个人主 Bot 与同机 Bot 间通信**        | 成员默认主 Bot 标识/认领与单主宿主机约束；开放 `team_bot_delegate` 同机 Bot-to-Bot 白名单调用、跳数/防环硬守卫与审计                                               | 主 Bot 可委派 `CTO`/`OPS`，`maxDepth > 2`、环路及团队 Bot 调个人 Bot 全部被服务端拦截；下游阻塞与升级结论可冒泡回主 Bot                                                      |
| **Phase 3：Session 托管模式与反问代答**          | Session 级 `managed` 元数据与输入框开关；托管会话 `asks_user` 自动转交 `approver` Bot 代答续推；无法决策时入升级队列并通知主 Bot                                   | 后台派发会话默认托管自动推进；人工前台会话默认不抢答且可一键切换托管；普通权限等待不越权放行                                                                                 |
| **Phase 4：「运行总览」主 Tab 与主 Bot IM 网关** | 团队总台新增「运行总览」Tab（声明式 Bot 拓扑图 + 跨项目任务全貌 + 待人拍板队列）；主 Bot 标准双向 IM 入站/出站网关 RPC 与发起人白名单                              | 换人接手可在 1 屏内看清 Bot 分工与全部阻塞点；授权外部 Bridge 可安全向本人主 Bot 收发指令                                                                                    |

---

## 4. 不做清单

- Phase 1 不改变折叠态（`botDockCollapsed`）、视图筛选（`botDockScopeFilter`）、字号密度与声音偏好（`soundPrefs`）的设备本地作用域。
- Phase 2 不实现跨宿主机 Bot-to-Bot 插件间直接转发（跨机先走 Paseo 原生 `serverId` Agent 调度）。
- 不允许 Bot 自动放行非 `plan` 类的破坏性 Shell/文件修改权限请求。
- 本轮不内置飞书/企微/钉钉原生双向长连接 SDK，微信长期不内置。
