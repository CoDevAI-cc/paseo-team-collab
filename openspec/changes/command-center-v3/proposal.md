# 提案：协作指挥台 v3（command-center-v3）

## 1. 背景与目标

现有「协作态势」存在 5 类影响日常指挥的问题：

- 历史记录到达 SQL LIMIT 后可能挤掉活跃或阻塞项，界面只写「已截断 3 项」而无真实丢弃计数；
- 组织形态推断未把 `thread:` / `task:` 端点折叠为归属 `bot:`，导致真实协作关系被误判为 `flat`，跨 `kind` 合并边也会重复累加同一任务；
- `usageLedger.listWorkspaceHandoffs()` 调用未传入当前成员可见工作区集合，存在跨成员泄露工作区名称或交接边的风险；
- 缺少 `bot_trigger_runs`（含 `fallback_reason`）摘要聚合与保留保护，以及根会话 vs 子任务的统一进度汇总；
- `BotGraphService.getTopology()` 只有并发 in-flight 复用，缺少短 TTL 缓存与写代数即时失效，且存在多处逐条查表的 N+1 路径。

本变更（Track L）把「协作态势」升级为唯一的日常指挥入口，达成 4 个结果：

1. 一眼看全所有可见 Bot 状态、待回复与阻塞项；
2. 生态图、分层图、数字办公室三视图共享同一套真实数据与四色进度语义（绿=完成、蓝=进行中、琥珀=待验收/待回复、红=阻塞）；
3. 支持 `按状态 / 按项目` 双分组交叉分层，统一为分组 → 工作区 → Agent；
4. 在页内就地完成阻塞决策反馈派发、任务验收/关闭/转派与一键直派（含 10 个图标白名单）。

## 2. 已拍板设计约束

1. **PR-1 零 Schema 变更**：保持 `bots.sqlite` `user_version = 18`。`bot_trigger_runs.fallback_reason`、`bot_threads.last_turn_asks_user`、`bot_threads.delegation_settled_at` 均已存在。`bot_tasks.icon_key TEXT NULL` 统一放在 **PR-2** 做 `user_version = 19` 增量迁移。
2. **沿用插件现有 RPC 体系**：全部接口使用 `definePermittedRpc`（`shared/bot-contracts.ts`），不另起 REST 路由；PR-1 在 `team_collab.bots.topology.request` 上向后兼容地扩展字段。
3. **避开 PR #213 空边语义冲突**：`shared/bot-graph-archetype.ts` 只修有协作边时的 `thread:` / `task:` → `bot:` 折叠与去重，保留 `filteredEdges.length === 0` 提前返回分支语义。

## 3. 分批交付计划（Track L）

| 批次    | PR       | 范围与核心交付                                                                                                                                                                                                                                                                                                                      | 风险与合入边界                                    |
| :------ | :------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------ |
| Batch 1 | **PR-1** | 后端口径、权限、聚合与缓存：SQL 活跃/阻塞置顶 + `droppedCounts` / `droppedActiveCount`、`listWorkspaceHandoffs` 可见性收紧、`flat` 误判修复与跨 `kind` 边去重计数、`bot_trigger_runs` 保留保护与 `triggerRunSummary`、`commandCenterSummary`（根/子树进度与跨 Bot 子项归属）、coalescing + 短 TTL 缓存 + 写代数失效、批量查询消 N+1 | 高危（涉权限/核心接口）：绿灯就绪后待人工批准合入 |
| Batch 1 | **PR-2** | 后端写操作接口与 v19 `icon_key` 迁移：`bot_tasks.icon_key TEXT NULL`（`user_version = 19`）、`thread_reply_and_dispatch`、`task_action`（`accept / close / transfer`）、`direct_delegate`（含 10 图标白名单），严格写前鉴权、幂等键与并发保护                                                                                       | 高危（涉写操作、鉴权、迁移）：须人工批准后合入    |
| Batch 2 | **PR-3** | 前端底座、CSS 变量深/浅双主题（禁 `filter: invert()`）、真实 Bot 图标映射、全高常驻「任务清单」、Tab 徽标与空工作区抽屉、阻塞反馈抽屉、委派任务弹窗                                                                                                                                                                                 | 中危：独立审查 + 实拍验收                         |
| Batch 2 | **PR-4** | 生态图（星系圆簇、卫星 Agent、进度弧、流动光点 + 动态开关）与分层图（矩阵台账、正交折线、四色堆叠条）、双分组交叉分层、键盘/ARIA                                                                                                                                                                                                    | 中危：同上                                        |
| Batch 3 | **PR-5** | 三层暖色卡通数字办公室重构、统一文案去黑话、文档更新与 `openspec archive`                                                                                                                                                                                                                                                           | 中危：同上                                        |

## 4. 不做清单

- PR-1 不改动 SQLite `user_version`、不新增 REST 路由、不改动 `client/` 视图。
- 不在生态图恢复触发器节点或空工作区列表。
- 不在侧边抽屉内嵌完整多轮对话编辑器（只留摘要、决策输入、派发与直达线程按钮）。
- 不使用 `filter: invert()` 实现浅色主题，不引入外部 CDN 字体、图标或动画库。
- 不在未经批准前合入涉权限校验、写接口或表结构迁移的 PR。
- 不顺手做发版、打 Tag 或改动与指挥台无关的插件功能。

## 5. 回滚方案

- **PR-1**：纯增量向后兼容字段 + 查询/缓存优化。若发现异常，直接回滚 PR-1 提交即可恢复原拓扑查询行为，无数据回退风险。
- **PR-2**：`bot_tasks.icon_key` 为可空列（`NULL` 默认），旧代码读取时忽略该列；写入接口为新增 RPC，回滚代码即可停用入口，且迁移前自动生成 `bots.sqlite.pre-v19-*.bak`（保留最新 2 份）。
- **PR-3 ~ PR-5**：独立前端 PR，按 PR 粒度回滚不影响后端契约与已有数据。
