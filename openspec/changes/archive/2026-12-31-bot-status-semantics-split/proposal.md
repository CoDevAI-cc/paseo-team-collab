# 提案：Bot 与侧栏状态语义拆分及文案统一（bot-status-semantics-split）

## 1. 背景与目标

当前插件的状态计算与文案在 Bot 运行态、协作图、委派链路和侧栏工作区之间存在 4 类语义混淆与 2 个已证实缺陷：

1. **人类待回复与委派阻塞混为一谈**：`server/bot-graph-service.ts` 与 `server/bot-runtime.ts` 未按 `thr.kind === "delegation"` 分流，导致下游被委派方（callee，如 CTO/OPS）的委派线程触发 `asks_user` 或 `attentionReason ∈ {question, asks_user, input}` 时，被错误计入面向用户的 `needsReplyThreadCount` / `needsInputCount`，在界面上亮「待回复」，用户点进去才发现是内部委派而非等自己回复。
2. **权限审批与等用户回复在侧栏混成「待确认」**：`client/remote-workspaces.ts` 将 `attentionReason === "permission"` 压扁成 `SidebarAgentStatus = "needs_input"`，`shared/sidebar-model.ts` 又将 `permissionCount` 与 `questionCount` 合并进单一 `SidebarStatusBucket = "needs_input"`，在分组、筛选和详情中统称「待确认 / 等待确认 / 输入」。
3. **5 套核心中文文案碎片化**：同一状态在不同视图分别写作「等待审批 / 待审批」「等你回复 / 待回复 / 等待回复 / 待确认 / 待办」「未读 / 待查阅 / 有未读」，增加扫描成本。
4. **2 个已证实后端 Bug**：
   - **Bug 1（`hasUnread` 死分支）**：`server/bot-graph-service.ts:711-713, 725-727` 在 `hasUnread` 分支硬写成 `status = "idle"`，且未读取 `bot_thread_reads` 已读游标，导致拓扑/生态图/数字办公室永远无法亮「待查看」；若直接改成 `"unread"` 而不接已读游标，又会导致任何曾完成过回合的 Bot 永久卡在「待查看」。
   - **Bug 2（`rootThreads` 统计污染）**：`server/bot-graph-service.ts:3558-3566` 遍历全部 `threadNodes` 统计 `commandCenterSummary.rootThreads`（`total / settled / needsReply / active`），未过滤 `thr.kind === "delegation"`，把内部委派线程算进根会话总数与待回复数。

本变更（Track L，已拍板 **方案 1 + 1a**）仅在插件侧实施（不动 Paseo 宿主、不动 SQLite schema），达成 3 个交付目标：

1. **拆分用户待回复与委派阻塞**：面向用户的 `needs_input`（**待你回复**）严格限定为非委派线程并遵守 **1a 规则**（仅显式 `asks_user` / 命中提问启发式 / 宿主显式 `attentionReason ∈ {question, asks_user, input}`）；普通答完未读亮 **待查看**（`unread`）；委派线程的输入等待分流为 `delegation_waiting`，不计入 callee 的 `needsReplyThreadCount`，转而在连线、委派卡和上游 caller 侧汇总为 `blockedByCalleeCount`（**下游待处理**），callee 侧显示 **等上游确认**。
2. **拆开侧栏审批与回复，并统一 5 套中英文文案**：侧栏 `SidebarAgentStatus` 与 `SidebarStatusBucket` 拆出 `waiting_permission`（**待审批**）与 `needs_input`（**待你回复**）；全插件同步 `zh-CN.json` / `en.json` 为统一 5 套状态词（`待审批`、`待你回复`、`待查看`、`下游待处理 / 等上游确认`、`等待中`）。
3. **无副作用修复 2 个已证实 Bug**：图服务接入已有 `bot_thread_reads` 已读游标与 `markRead` 缓存失效，`commandCenterSummary.rootThreads` 及周边统计彻底排除委派线程。

## 2. 已拍板约束与范围边界

- **零宿主改动**：不修改 Paseo 宿主仓库，不要求宿主新增 `attentionReason` 或 `indicator` 枚举值。
- **零 DB Schema 改动**：保持 `bots.sqlite` `user_version` 不变，直接复用现有 `bot_thread_reads` 表（`idx_bot_thread_reads_member` 索引）和 `bot_threads.kind` / `last_turn_*` 列。
- **向后兼容契约**：不新增 RPC 名称，不新增客户端 `add*` contribution ID；新增状态枚举与统计字段均挂 `.catch(...)` / `.optional()`，老客户端与历史 `SavedSidebarView` 可无损解析；`shared/settings.ts` 保持 `version: 1` 不升版本。
- **保留非状态「待确认」文案**：演进提案（`bots.evolutionSectionTitle`）与任务收口漂移（`pending_confirm`、`botGraph.pendingConfirmBadge`、`bots.tasksPendingConfirmTitle`）不属于本次 5 套运行状态文案，保持原语义不误改。

## 3. 分批交付建议（2 个串行 PR）

| 批次     | PR 标题建议                                                         | 范围与核心交付                                                                                                                                                                                                                                                                                                                                                                         | 风险与门禁                                                                                       |
| :------- | :------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------- |
| **PR-1** | `fix(bots): split user reply and delegation waiting semantics`      | `shared/bots.ts`、`shared/bot-graph-model.ts`、新增 `shared/bot-status.ts`、`server/bot-memory.ts`（批量读游标）、`server/bot-runtime.ts`、`server/bot-graph-service.ts`、`index.server.ts`（`markRead` 清拓扑缓存）、`client/bot-task-timeline-card.tsx`（最小穷举映射防编译断）、后端与共享层单测                                                                                    | 高危（涉状态机、权限可见性、多跳委派、缓存失效）：Tier 2 审查 + `npm run check:agent`            |
| **PR-2** | `feat(i18n): unify status labels and split sidebar approval badges` | `shared/sidebar-model.ts`、`shared/contracts.ts`、`shared/faceted-filters.ts`、`shared/workspace-detail-model.ts`、`client/remote-workspaces.ts`、BotDock / Workbench / Inbox / AgentBotsPanel / DelegationCard / Live / Topology / Office / Drawer / Sidebar 全部视图、`client/locales/{zh-CN,en}.json`、`preview/showcase.ts`、`scripts/capture-screenshots.mjs`、前端单测与实拍验收 | 中危（UI、筛选兼容与双语文案）：Tier 1/2 审查 + `npm run check:agent` + `npm run preview:verify` |

## 4. 不做清单

- 不修改 Paseo 宿主仓库、宿主协议或 `PluginAgentSnapshot` / `PluginWorkspaceSnapshot` 定义。
- 不修改 SQLite 表结构，不做 `user_version` 迁移，不新增持久化列。
- 不改变 1a 提问判定启发式本身（不把普通完成回合升格为「待你回复」）。
- 不修改与运行状态无关的「待确认」业务词（如任务 `pending_confirm` 收口验收、演进提案审批）。
- 不在本次变更中发版、改版本号或更新 Marketplace 截图集（仅更新 `preview/showcase.ts` 脱敏样本与 `preview:verify` 校验脚本）。

## 5. 回滚方案

- **PR-1**：纯增量状态值（`.catch("idle")` 兜底）与可选汇总字段，零表结构变更；回滚代码即可完全恢复原状态推导逻辑，不影响已存储的 `bot_thread_reads` 记录。
- **PR-2**：仅涉及前端状态映射、侧栏分组/筛选展示与 locale 文案；历史 `SavedSidebarView` 中已保存的 `statuses: ["needs_input"]` 未被改写，回滚 PR-2 后原有保存视图与界面行为完整恢复。
