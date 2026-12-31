# 任务清单：协作指挥台 v3

## Batch 1 — PR-1：后端口径、权限、快照聚合与缓存（`user_version = 18`，零迁移）

- [ ] 创建 `openspec/changes/command-center-v3/` 四件套（`proposal.md`、`design.md`、`tasks.md`、`specs/`）并通过 `openspec validate command-center-v3`。
- [ ] 在 `server/bot-memory.ts` 为 `tasks`、`dispatches`、`delegations`、`trigger_runs`、`task_events` 图查询增加活跃/阻塞置顶排序与丢弃计数方法（含 `droppedActiveCount`）。
- [ ] 在 `server/bot-memory.ts` 新增 `listThreadsForBots` 批量查询与 `pruneExpiredTriggerRuns` 保护性清理方法（不删活跃/未结算及近期失败/回退记录）。
- [ ] 在 `server/bot-graph-service.ts` 收紧 `usageLedger.listWorkspaceHandoffs(workspaceIds)` 跨成员可见性校验，并补 memberA / memberB 越权负向单测。
- [ ] 在 `shared/bot-graph-archetype.ts` 修复 `thread:` / `task:` 跨 Bot 边导致的 `flat` 误判（保留 PR #213 空边返回分支），在 `shared/bot-graph-model.ts` 增加跨 `kind` 边按任务 ID 去重计数与辅助函数。
- [ ] 在 `shared/bot-graph-model.ts` 与 `server/bot-graph-service.ts` 扩展拓扑快照可选字段：`droppedCounts`、`droppedActiveCount`、`triggerRunSummary`（含脱敏 Top `fallback_reason`）、`commandCenterSummary`（根会话/根任务 vs 子任务进度与跨 Bot 子任务归属）。
- [ ] 在 `server/bot-graph-service.ts` 与 `index.server.ts` 落地请求 coalescing + 短 TTL 缓存（按 viewer/memberId 隔离）+ 单调递增 `writeGeneration` 失效，并消除 `collectInvisibleAgentIds` / `buildRoomPresenceSummaries` / `getTaskFlow` N+1 查询。
- [ ] 补齐回归单测（置顶截断、越权负向、`flat` 修复与去重、`triggerRunSummary` 与清理保护、`commandCenterSummary`、并发单飞/TTL/写代数失效/跨成员缓存隔离）并通过完整门禁。

## Batch 1 — PR-2：后端写操作接口与 v19 `icon_key` 迁移（待实施）

- [ ] 在 `server/bot-memory.ts` 执行 `user_version = 18 -> 19` 增量迁移，新增 `bot_tasks.icon_key TEXT NULL` 及备份逻辑。
- [ ] 在 `shared/bot-tasks.ts` / `shared/bot-contracts.ts` 定义 10 图标 `BotTaskIconKeySchema` 与 `thread_reply_and_dispatch`、`task_action(accept|close|transfer)`、`direct_delegate` RPC 契约。
- [ ] 实现写前原子鉴权、乐观并发（`expectedUpdatedAt`）、幂等键（`idempotencyKey`）及事件日志写入，并触发 `notifyGraphSync` 失效缓存。
- [ ] 补齐越权负向、并发冲突、幂等重试与迁移回滚兼容测试，待人工批准后合入。

## Batch 2 — PR-3：前端底座、双主题与常驻任务清单（待实施）

- [ ] 实现 CSS 变量深/浅双主题（无 `filter: invert()`，对比度 >= 4.5:1）与真实 Bot 图标映射。
- [ ] 重构全高常驻「任务清单」（删除右下重复工作区面板、区分 `根会话 X/Y 已结束 · 子任务 A/B`）、修复 Tab 徽标与空工作区抽屉跳转。
- [ ] 接入阻塞反馈抽屉与「+ 委派任务」10 图标弹窗（快捷键 `N`，避开输入框与 IME 组合态）。
- [ ] 通过 `playwright-cli` + `visual-verdict` 实拍验收（深/浅双主题、三分辨率）与独立复核。

## Batch 2 — PR-4：生态图与分层图重构（待实施）

- [ ] 重构默认生态图（星系圆簇、卫星 Agent、进度弧、流动光点与动态开关，尊重 `prefers-reduced-motion`）。
- [ ] 在 `client/bot-graph-live-model.ts` 将 `topology.threads` / `topology.tasks`（或 `resolveNodeToBotKey`）接入 `inferOrgArchetype` 与 `isStructuredCoordinatorCandidate`，消除线上 `thread:` / `task:` 协作边误判为 `flat`。
- [ ] 重构分层图（矩阵台账、正交折线、四色堆叠进度条）、双分组交叉分层（`按状态 / 按项目`）与键盘/ARIA 焦点。
- [ ] 通过实拍验收与独立复核。

## Batch 3 — PR-5：卡通三层数字办公室与 OpenSpec 归档（待实施）

- [ ] 重构 1F/2F/3F 数字办公室（归档墙、磨砂闭门办公、拟人小员工状态与悬停提示）。
- [ ] 在 `client/bot-digital-office-view.tsx` 将 `topology.threads` / `topology.tasks` 透传给 `computeOfficeLayout` / `inferOrgArchetype`，与生态图口径保持一致。
- [ ] 统一文案去黑话，更新用户文档，跑完最终实拍与门禁后执行 `openspec archive command-center-v3`。
