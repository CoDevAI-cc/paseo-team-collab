# 技术设计：Team Bots 编排架构升级与跨端同步

本文档按四阶段给出可直接落地的代码级契约与防竞态护栏，其中 **Phase 1（成员级跨端排序同步）** 为当前实施基线，**Phase 2–4** 为后续迭代规格基线。

---

## 一、Phase 1：成员级跨端排序与置顶同步

### 1.1 为什么桌面与手机鍵值天然可同步

- Bot Dock 键名由 `makeBotDockKey(hostId, botId)`（[bots.ts](../../../shared/bots.ts)）生成，Workspace 键名由 `makeWorkspaceKey(hostId, workspaceId)`（[sidebar-model.ts](../../../shared/sidebar-model.ts)）生成；两者中的 `hostId` 均为宿主机永久 `serverId`，桌面端与移动端看到完全一致的键名。

### 1.2 共享数据模型（`shared/member-prefs.ts`、`shared/settings.ts`、`shared/contracts.ts`）

- **独立双域 LWW 模型（`MemberSyncedPreferencesSchema`）**：
  - `memberId`：规范化成员 ID（与 `TeamMemberIdSchema` 相同校验，存储键统一小写）。
  - **Bot Dock 域**：`pinnedBotKeys: string[]`、`botOrder: string[]`、`botDockUpdatedAt: string | null`。
  - **Workspace 排序域**：`pinnedKeys: string[]`、`pinnedOrder: string[]`、`workspaceOrder: Record<string, string[]>`、`sectionOrder: Record<string, string[]>`、`workspaceOrderUpdatedAt: string | null`。
  - `updatedAt: string`：取两个域非空时间戳的较大值。
- **循环依赖隔离**：`shared/settings.ts` 需引用 `OfflineMemberPrefsStashSchema`，因此 `shared/member-prefs.ts` 严禁反向导入 `shared/settings.ts`，仅导入 `zod` 与 [turn-classifier.ts](../../../shared/turn-classifier.ts) 的 `compareIsoTimestamps`。
- **LWW 合并语义与时钟偏差权衡**：
  - 所有时间戳统一使用 UTC ISO-8601 字符串。
  - `isIncomingTimestampStrictlyNewer(baseTs, incomingTs)`：`incomingTs === null` 恒返回 `false`；`baseTs === null` 且 `incomingTs !== null` 返回 `true`；否则仅当 `compareIsoTimestamps(incomingTs, baseTs) > 0`（严格大于）才覆盖，**时间戳相等时保留 `base`**。
  - 允许显式清空：当一端取消全部置顶使数组变为 `[]` 且附带更新的 `botDockUpdatedAt` / `workspaceOrderUpdatedAt` 时，必须完整覆盖旧数组，不得被误判为未初始化。
  - **已知权衡**：客户端打标依赖设备本地时钟；若桌面与手机系统时钟存在显著偏差，时钟超前的一端在并发修改同一域时胜出。对于个人排序/置顶偏好属于可接受权衡。
- **设备侧 Schema 增量（`shared/settings.ts`，保持 `version: 1`）**：
  - `SidebarDevicePreferencesSchema` 新增 4 个带 `.catch().default()` 的字段：
    - `botDockUpdatedAt: string | null`（默认 `null`）
    - `workspaceOrderUpdatedAt: string | null`（默认 `null`）
    - `syncedPrefsMemberId: string | null`（仅客户端持有，**绝不写入服务端下发载荷**，默认 `null`）
    - `offlineMemberPrefsStash: Record<string, OfflineMemberPrefsStashEntry>`（上限 16 条，按 `stashedAt` LRU 淘汰，**淘汰时绝不驱逐当前活跃成员或刚写入成员**）
- **RPC 契约（`shared/contracts.ts`）**：
  - `teamCollabSidebarSnapshotRpc.output` 新增 `memberPrefs: z.array(MemberSyncedPreferencesSchema).default([])`，保持对未升级旧宿主向后兼容（Phase 1 不在 `snapshot.input` 加 `memberId` 过滤参数，避免部分快照缓存键漂移）。
  - 新增 `teamCollabSidebarMemberPrefsSetRpc`（`team_collab.sidebar.member_prefs.set.request`，输入 `{ prefs }`，输出 `{ prefs }`）。

### 1.3 服务端持久化与快照新鲜度（`server/member-prefs-store.ts`、`index.server.ts`）

- `MemberPrefsStore` 沿用 [saved-views-store.ts](../../../server/saved-views-store.ts) 模式：
  - 持久化至 `<dataDir>/member-prefs.json`（`{ version: 1, byMember: Record<string, MemberSyncedPreferences> }`），`0o600` 原子写（临时文件 + `chmodSync` + `renameSync`），通过 `mtimeMs` + `size` 缓存并在外部变更时自动失效。
  - `save(incoming)` 先读取最新磁盘态，按 `mergeMemberSyncedPreferences` 分域 LWW 合并，限制最多 200 个成员（超限时按最旧 `updatedAt` 淘汰且不驱逐当前保存成员）。
  - `list()` 按 `memberId` 排序输出，保证服务端快照稳定，不触发客户端无效 `deepJsonEqual` 重绘。
- `index.server.ts` 在 `teamCollabSidebarSnapshotRpc` 的**缓存命中路径与缓存未命中路径**均实时读取 `memberPrefsStore.list()`（与 `savedViews` / `labelColors` 同级），并注册 `teamCollabSidebarMemberPrefsSetRpc`。

### 1.4 客户端状态、宿主通道与防竞态引擎

- **`client/web.ts` 8 处全量镜像与预差异打标**：
  - 将 `botDockUpdatedAt`、`workspaceOrderUpdatedAt`、`syncedPrefsMemberId`、`offlineMemberPrefsStash` 镜像到 `SidebarPreferences`、`DEFAULT_SIDEBAR_PREFERENCES`、`cloneSidebarPreferences`、`normalizeSidebarPreferences`、`sidebarPreferencesEqual`、`mergeSidebarPreferencesPatch`、`diffSidebarPreferences`、`mergePendingLocalPatch`；导出 `normalizeMemberId` 与 `isSidebarDevicePreferencesReady()`。
  - `updateSidebarPreferences(patchOrUpdater, options?)` 先计算初步 `prelimDiff`；若未传 `skipAutoStamp`，且 `prelimDiff` 含 Bot 域字段则写入 `botDockUpdatedAt = nowIso`，含 Workspace 域字段则写入 `workspaceOrderUpdatedAt = nowIso`（单独切换 `defaultMemberId` **绝不**打标），最后再计算最终 `diff`，确保时间戳进入 `pendingLocalPatch` 并在 CAS 重载重试中不丢失。
  - 远端拉取、成员切换回填、离线暂存与清理统一调用 `applyRemoteMemberSyncedPrefs`（自动附带 `{ skipAutoStamp: true, skipMemberSyncNotify: true }`），严禁用本地时钟覆盖服务端时间戳。
- **`client/host-registry.ts`、`index.client.tsx`、`preview/host.tsx` 全链路透传**：
  - `TeamCollabHostEntry`、`RegisterTeamCollabHostInput`、**`freezeHostEntry` 白名单**、`registerTeamCollabHost`（回包后按 `memberId` 更新 `entry.latestSnapshot.memberPrefs` 并触发订阅重算）均补齐 `saveMemberPrefs`。
  - `mergePartialSnapshot` 显式透传 `memberPrefs: incoming.memberPrefs ?? previous.memberPrefs`。
  - `preview/host.tsx` 同时补齐 Host Entry Stub 与 RPC Switch 分支。
- **独立同步模块 `client/member-prefs-sync.ts`（接入 [remote-workspaces.ts](../../../client/remote-workspaces.ts)）**：
  - **成员切换保护（防离线丢旧配置）**：切换 `prevMember -> nextMember` 前，先取消 `prevMember` 的防抖定时器；若当前本地域属于 `prevMember`（`syncedPrefsMemberId === null || syncedPrefsMemberId === prevMember`）且非空，先将非空零时间戳域补上时间戳写入 `offlineMemberPrefsStash[prevMember]` 并立即尝试上传，随后再从 `merge(stash[nextMember], remoteMerged[nextMember])` 装载新成员配置（不存在则清为空默认）并设 `syncedPrefsMemberId = nextMember`。
  - **双条件防陈旧响应护栏**：每成员维护单调递增请求序号 `latestSeqByMember`；写回本地活跃状态前同时校验 `seq === latestSeqByMember.get(memberKey)` 且 `normalizeMemberPrefsKey(getSidebarPreferences().defaultMemberId) === memberKey`（拦住快速 `A -> B -> A` 乱序回包）。
  - **防抖合并与滞后修复**：本地排序修改触发 150ms 按成员防抖广播（始终从 `getSidebarPreferences()` 或对应 `offlineMemberPrefsStash[memberKey]` 读取最新态）；设备就绪且存在在线宿主机时自动执行“首次旧桌面迁出”、“离线暂存补传”以及“单机落后时补推追平”。

---

## 二、Phase 2：个人主 Bot 与同机 Bot 间通信（当前实施）

- **个人主 Bot 模型（全球单成员唯一 + 多机同步收敛）**：
  - `BotDefinitionSchema` 新增 `isPrimaryPersonalBot: z.boolean().catch(false).default(false)` 与 `allowedDelegateBotIds: z.array(BotIdSchema).max(32).catch([]).default([])`；保持 `teamBotsSettings` `version: 1` 不变（IM 网关绑定等扩展顺延至 Phase 4 按需引入）。
  - 在 `MemberSyncedPreferences` 新增第 3 个独立 LWW 同步域 `primaryBotKey: string | null`（`${hostId}:${botId}`）与 `primaryBotUpdatedAt: string | null`，复用 Phase 1 跨端广播通道，并在设备侧 `SidebarDevicePreferencesSchema` 中同步镜像；硬性保障每位成员在全主机范围内**最多只有 1 个**个人主 Bot。
  - 同宿主机内通过 `botStore.upsertBotWithPrimaryExclusivity` 与 `clearPrimaryPersonalBotForMember` 在同一次同步写入中更新主标识（零 `await` 间隔，保证原子互斥）；当 Bot `scope` 切为 `"team"` 时强制清除 `isPrimaryPersonalBot = false`。
  - 服务端在 `team_collab.sidebar.member_prefs.set.request` 写入及首次解析到真实 `hostId` 后，通过 `BotRuntime.reconcilePrimaryPersonalBotFromPrefs`（静默重算、不反向重触偏好写入）自动按最新 `primaryBotKey` 升格本机对应个人 Bot 或清除旧主 Bot；离线主机上线重连并收到偏好同步后自动自愈，消除永久双主状态；多机显式切换时在线优先走 `saveMemberPrefs` 收敛，仅老主机离线/无新 RPC 时降级并给出非阻塞提示。
- **个人主 Bot 运行态与交互差异化**：
  - **默认本机全可见下游委派**：当个人主 Bot 的 `allowedDelegateBotIds` 为空时，默认可向本机所有当前成员可见的 Bot（个人 Bot 仅限本人、`teamSlug` 匹配的团队 Bot）发起受控 `team_bot_delegate`，并保留深度 `<= 2`、防环、`bot_busy` 及全部护栏限制；若勾选具体 Bot，则收窄为显式白名单子集（全部取消勾选则恢复默认全可见范围）。非主 Bot（普通个人 Bot 与团队 Bot）维持严格白名单机制（空数组即叶子 Bot，零工具注入）。
  - **Dock 固定首位与安全排序**：`resolvePreferredPrimaryBotKey` 按 `primaryBotUpdatedAt` 区分未迁移设备（`undefined`，回退确定性选主）与已显式清空/选主（`null` 或 `${hostId}:${botId}`）；`sortBotsForDock` / `sortBotsByUrgency` 将当前成员个人主 Bot 强制锚定在首位（索引 0，不受置顶/普通排序与 `+N` 溢出挤出），并在编辑器、菜单与 Inbox 面板屏蔽主 Bot 自身的置顶/移动，同时隔离非主 Bot 的置顶与重排索引对齐。
  - **取消固定 3 类物种、模板降级为一次性起手包（Step 1 UI 清理）**：保留 `BotTemplateIdSchema` / `BotAvatarPresetIdSchema` 做 `version: 1` 向后兼容，新增 `BOT_CREATE_STARTER_PRESETS`（`custom` 空白默认 + `reviewer` 审批把关 + `ops` 运维巡检 + `conductor` 项目协调，创建态下架 `messenger`）。审批把关起手包以 `templateId: "custom"` + 初始 `AGENTS.md` + `approver` + `ops, notify` 落盘，兼容旧宿主；编辑态彻底移除 3 模板切换 bar 与提示语，将 3 个内置机器人 SVG 造型解耦收归头像配置区。
- **Bot ↔ Bot 受控委派（`server/bot-delegation.ts`）**：
  - `BotDelegationRecordSchema` 与 SQLite `bot_delegations`（Schema v4）新增 `callerBotId`、`depth`、`delegationChain`；人工/定时/事件直连或普通 Session 路径显式写入 `callerBotId: null, depth: 1, delegationChain: [targetBot.id]`。
  - 在 `index.server.ts` 的 `agent.open.before` 中串接 `botDelegation.handleManagedBotOpenBefore`：当受管 Bot 未禁用工具且授权下游目标非空（显式白名单或个人主 Bot 存在本机可见下游 Bot）时注入 `team_bot_list` / `team_bot_delegate` / `team_bot_delegation_status`（叶子 Bot 零注入）。
  - 委派强制校验 `nextDepth <= 2`（`MAX_BOT_DELEGATION_DEPTH = 2`，即 人类/主会话 -> 主 Bot (depth 1) -> 子 Bot (depth 2) 允许，第 3 跳拒绝）、`!delegationChain.includes(targetBotId)` 防环、目标同 Bot 线程存在活跃 `running` 委托时拒绝并返回 `bot_busy`、团队 Bot 仅允许同 `teamSlug` 或调用成员具备可见权限的目标（禁止越权调他人 `personal` Bot）。
  - **父子延迟结算与阻塞冒泡**：父 Bot 轮次完成时若仍有 `running` 子委派则暂缓结算直至末个子结果回传合成；子委派进入 `waiting_permission` / `needs_input` 时同步持久化父委托暂停态并唤醒父级 `syncWaiter`；父 Bot 异常失败或取消时级联取消未完成的运行中子委派。
  - 保留 `bot_dispatch_agent` / `bot_stop_agent` / `bot_inspect_agent` / `bot_list_agents` 对受管 Bot 线程的严格禁止逻辑。

---

## 三、Phase 3：Session 托管模式与反问代答（规划基线）

- **Session 托管元数据**：
  - 在 Agent metadata 新增 `team-collab.session-managed`（boolean）；由 Bot `bot_dispatch_agent` 或主 Bot 派发的非交互后台会话默认写入 `true`，用户手动新建会话默认 `false`（客户端 Composer 区域紧邻 `+ Bot` 按钮提供一键切换开关）。
- **`asks_user` 自动代答与升级队列**：
  - `index.server.ts` 的 `agent.turn.after` 检测到 `asksUser || stopKind === "asks_user"` 且当前会话开启托管时，查找已挂载的 `approver` Bot（若无则回退至成员主 Bot），将问题文本 + 最近上下文摘要委派给该 Bot 决策。
  - Bot 输出可直接回答内容时自动通过 `ref.send(...)` 续推原开发 Agent；若返回 `VERDICT: ESCALATE_TO_USER` 或连续自动代答达到上限（如 3 次），则挂起并写入结构化 **人工升级队列（Escalation Queue）**，通过主 Bot 与站内高优通知触达人类。
- **权限细化、团队所有权交接与 Hub 蓝图三方同步**：
  - 拆分过重的 `orchestration` 内置工具组，为 `BotWritePolicySchema` 增加 `"read-only"` 档位；补齐共享 Bot `ownerMemberId` 团队转让与主 Bot 删除接任引导。
  - 接入 `codevai-hub` `AgentBlueprint` 与 `capabilityIntent` 版本化适配器：`hubBinding` 保留上次已应用基线 `digest` 与快照，认知资产走本地三方 diff 确认，执行权限永远不随基线更新自动放大或静默覆写。

---

## 四、Phase 4：「运行总览」主 Tab 与主 Bot IM 网关（规划基线）

- **团队总台「运行总览」主 Tab（`client/usage-screen.tsx`）**：
  - 新增 `overview` Tab 并支持一键直达：
    - **上区（可折叠）声明式协作拓扑与事件路由图**：基于各 Bot 的 `primaryBotId`、`allowedDelegateBotIds`、`eventSubscriptions`、`autoAttachToAgents`、`defaultAttachmentRole` 自动生成连线摘要，新人无需读配置即可理解职责分工。
    - **下区跨项目实时运行矩阵 + 人工升级队列**：按项目分组展示关联 Worktree、活跃 Agent、托管开关状态、进行中的 Bot 委派与 CI 监测状态，以及待人类拍板的升级事项（支持就地回复并续推）。
- **主 Bot 标准双向 IM 网关**：
  - 服务端暴露 `team_collab.bots.im.inbound.request`（带签名/本地密钥校验、外部平台发送者 ID 与 `memberId` 白名单映射、防重放幂等键）与统一出站投递适配器；破坏性命令与跨作用域调用在路由层强制降级为需确认事件，防止群聊或未授权用户误操作本机代码。
