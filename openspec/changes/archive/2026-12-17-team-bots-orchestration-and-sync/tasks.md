# 任务清单：Team Bots 编排架构升级与跨端同步

按四阶段推进实施。**Phase 1** 为成员级跨端排序与置顶同步，本轮完成编码与全量验收；**Phase 2–4** 留待后续独立评审迭代实施。

---

## Phase 1：成员级跨端排序与置顶同步（本轮实施）

- [x] **P1.1 共享契约、纯合并函数与 Schema 兼容增量**
  - 新建 `shared/member-prefs.ts`：定义 `MemberSyncedPreferencesSchema`（双独立时间戳 `botDockUpdatedAt` / `workspaceOrderUpdatedAt`）、`OfflineMemberPrefsStashEntrySchema` / `OfflineMemberPrefsStashSchema`、纯函数 `mergeMemberSyncedPreferences`（严格 `>` 胜出，相等保留 `base`，`null` 败给非 `null`，显式空数组清空生效）、`mergeMemberSyncedPreferencesAcrossHosts`、`upsertOfflineMemberPrefsStash`（上限 16、按 `stashedAt` LRU 淘汰且绝不驱逐受保护活跃成员）；严禁反向导入 `shared/settings.ts`。
  - 扩展 `shared/settings.ts`（保持 `version: 1`）：`SidebarDevicePreferencesSchema` 与 `DEFAULT_SIDEBAR_DEVICE_PREFERENCES` 增量加入 `botDockUpdatedAt`、`workspaceOrderUpdatedAt`、`syncedPrefsMemberId`、`offlineMemberPrefsStash`（均带 `.catch().default()`）。
  - 扩展 `shared/contracts.ts`：重导出 `shared/member-prefs.ts`；在 `teamCollabSidebarSnapshotRpc.output` 及 `TeamCollabSidebarSnapshotOutput` 中加入 `memberPrefs`（不改动 `snapshot.input`）；定义 `teamCollabSidebarMemberPrefsSetRpc`（`team_collab.sidebar.member_prefs.set.request`）。

- [x] **P1.2 服务端存储与实时快照读取**
  - 新建 `server/member-prefs-store.ts`：实现 `MemberPrefsStore`（`<dataDir>/member-prefs.json`，`0o600` 原子写，`mtimeMs`+`size` 缓存，按规范化小写 `memberId` 分域 LWW 合并，上限 200 成员，按 `memberId` 排序返回）。
  - 更新 `index.server.ts`：初始化 `memberPrefsStore`；在 `teamCollabSidebarSnapshotRpc` 的缓存命中与未命中路径均实时读取 `memberPrefsStore.list()`；注册 `teamCollabSidebarMemberPrefsSetRpc` 处理器。

- [x] **P1.3 客户端状态镜像、宿主通道与同步引擎**
  - 更新 `client/web.ts`：导出 `normalizeMemberId` 与 `isSidebarDevicePreferencesReady()`；将新增 4 字段完整镜像到 `SidebarPreferences`、`DEFAULT_SIDEBAR_PREFERENCES`、`cloneSidebarPreferences`、`normalizeSidebarPreferences`、`sidebarPreferencesEqual`、`mergeSidebarPreferencesPatch`、`diffSidebarPreferences`、`mergePendingLocalPatch`；实现基于初步 `diff` 的预差异打标（切换 `defaultMemberId` 绝不打标，且时间戳随 `pendingLocalPatch` 抗 CAS 重试）；新增 `skipAutoStamp` 专用写入助手 `applyRemoteMemberSyncedPrefs` 与 `subscribeLocalMemberPrefsEdit`。
  - 更新 `client/host-registry.ts`、`index.client.tsx`、`preview/host.tsx`：在 `TeamCollabHostEntry`、`RegisterTeamCollabHostInput`、**`freezeHostEntry` 白名单**、`registerTeamCollabHost`（回包后刷新 `latestSnapshot.memberPrefs`）中补齐 `saveMemberPrefs`；在 `mergePartialSnapshot` 中显式保留 `memberPrefs`；补齐 `preview/host.tsx` 的 stub 与 `team_collab.sidebar.member_prefs.set.request` 分支。
  - 新建 `client/member-prefs-sync.ts` 并接入 `client/remote-workspaces.ts`：实现防离线丢配置的成员切换前置暂存/恢复、每成员 150ms 防抖广播（从 `getSidebarPreferences()` 或对应 `offlineMemberPrefsStash` 读取）、`latestSeqByMember + actingMemberId` 双重陈旧响应防护、首次旧桌面迁出、离线补传与滞后宿主机补推追平。

- [x] **P1.4 Phase 1 测试覆盖与回归校验**
  - 新建 `tests/member-prefs-sync.test.ts`：覆盖双域独立合并、相等时间戳 tiebreak、`null` vs 非 `null`、显式空数组清空跨端传播、LRU 16 条上限不驱逐活跃成员、`MemberPrefsStore` 原子写与缓存即时生效、首次桌面迁移 vs 新手机拉取、设备本地偏好（折叠态/筛选/密度/声音）不被覆盖、切换成员不打标与离线暂存恢复（R1）、快速 `A->B->A` 双重防陈旧护栏（R4）、`freezeHostEntry` 与 `mergePartialSnapshot` 透传（R5）、多宿主机部分失败降级。
  - 更新 `tests/settings-schema.test.ts` 兼容期望并验证 `version: 1` 解析默认值。
  - 运行 `npm run format:changed`、`npm run check:agent` 与 `npm run preview:verify` 全绿通过。

---

## Phase 2：个人主 Bot 与同机 Bot 间受控通信（已完成）

- [x] **P2.1 个人主 Bot 全局唯一认领、跨端同步收敛与惰性初始化**
  - 在 `BotDefinitionSchema` 新增 `isPrimaryPersonalBot`，并在 `MemberSyncedPreferences` / `SidebarDevicePreferencesSchema` 增加第 3 独立 LWW 域（`primaryBotKey` + `primaryBotUpdatedAt`），结合服务端 `clearPrimaryPersonalBotForMember` / `reconcilePrimaryPersonalBotFromPrefs`（静默重算、防旧机空值误覆盖、真实 `hostId` 就绪后收敛）硬性保障每位成员全局仅有 1 个个人主 Bot，离线宿主机重连后自动自愈。
  - 提供 `team_collab.bots.ensure_primary.request` RPC 与 `upsertBotWithPrimaryExclusivity` 同机同步互斥写入（切换为 `team` 作用域时强制清除），支持认领已有个人 Bot 或在当前宿主机惰性创建轻量 `conductor` 主 Bot。
- [x] **P2.2 同机 `team_bot_delegate` 主 Bot 默认全可见、白名单收窄与安全护卫**
  - `BotDefinitionSchema` 与创建/更新 RPC 新增 `allowedDelegateBotIds`；个人主 Bot 在 `allowedDelegateBotIds` 为空时默认具备本机成员可见全下游 Bot 委派能力（勾选则为显式收窄白名单），非主 Bot 保持严格显式白名单（空数组零注入）。
  - `BotDelegationRecordSchema` 与 SQLite v4 升级新增 `callerBotId` / `depth` / `delegationChain`。在 `server/bot-delegation.ts` 开放受控 Bot 间委派，执行范围与成员/团队隔离、`nextDepth <= 2`、防环、`bot_busy` 并发防护、父子延迟结算、暂停状态传播与失败级联取消；保持 `bot_dispatch_agent`/`bot_stop_agent`/`bot_inspect_agent` 禁止受管 Bot 线程。
- [x] **P2.3 UI 配置与单元测试**：Dock 强制将唯一主 Bot 锚定首位并展示 `Sparkles` 徽标（屏蔽主 Bot 置顶/移动，隔离非主 Bot 排序索引）、提供一键设为/创建与严格唯一文案；编辑器增加主 Bot 开关与下游委派白名单（含主 Bot 默认全可见提示）；补充强化单测与 UI 测试并完成 `check:agent` + `preview:verify` + Tier 1 审查。
- [x] **P2.4 去固定 3 类物种与起手包重构（Step 1）**：在保持 `version: 1` 兼容前提下新增 `BOT_CREATE_STARTER_PRESETS`（空白 `custom` 默认、`reviewer` 审批把关、`ops`、`conductor`，创建态下架 `messenger`），编辑态移除 3 模板分类 bar，将 3 个机器人 SVG 图标解耦至头像选择区，并在 `cross-repo-requests.md` 补齐 Hub/Paseo 边界表与 `blueprints/:blueprintId` 详情端点契约。

---

## Phase 3：Session 托管模式与 `asks_user` 自动代答（待实施）

- [ ] **P3.1 Session 托管开关与后台默认托管**
  - 定义 `team-collab.session-managed` 元数据；`bot_dispatch_agent` 等后台派发默认开启，人工新建会话默认关闭并在 Composer 旁增加托管切换开关。
- [ ] **P3.2 `asks_user` 自动代答与升级队列**
  - 在 `agent.turn.after` 拦截托管会话的 `asks_user` 停顿并转交 `approver` / 主 Bot 续推；无法决断或超轮次后写入升级队列并通知成员。
- [ ] **P3.3 权限拆分、团队转让与 Hub 蓝图本地三方同步**
  - 拆分 `orchestration` 工具组并补齐 `writePolicy: "read-only"`；支持共享 Bot 团队转让与主 Bot 删除接任引导；接入 Hub `blueprints/:blueprintId` + `capabilityIntent` 适配器 + `hubBinding` 本地三方 diff 合入（权限层零自动下发）。
- [ ] **P3.4 验证测试**：覆盖前后台抢答隔离、自动续推、升级队列流转、工具组拆分权限边界与 Hub 蓝图本地三方合并。

---

## Phase 4：「运行总览」主 Tab 与主 Bot IM 网关契约（待实施）

- [ ] **P4.1 团队总台「运行总览」主 Tab（`client/usage-screen.tsx`）**
  - 新增顶部可折叠声明式 Bot 拓扑与事件路由图、跨项目实时运行全貌（Agent + 托管 + Bot 委派 + CI 监测）以及待人拍板升级队列。
- [ ] **P4.2 主 Bot 双向 IM 网关契约**
  - 定义标准入站/出站网关 RPC、发送者白名单校验与高危操作二次确认门禁，兼容本地飞书/企微 Bridge 复用。
- [ ] **P4.3 端到端回归与视觉验收**：`npm run check:agent` 与 `npm run preview:verify` 全绿通过。
