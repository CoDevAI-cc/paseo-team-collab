# 变更提案：team-collab 数据剥离到 CoDevAI-Hub · Phase 2

- **Change ID**: `telemetry-offload-phase2`
- **Status**: Approved（D1–D5 已于 `2027-01-02 12:57` 拍板；Wave 2B 实施中，暂不 push / 不建 PR / 不启用 Phase 3 `30d/7d` 裁剪）
- **前置基线（已核验）**:
  - `paseo-team-collab` `origin/main@ea7fb81`（已含 PR `#243` `d99ad5e` 与 PR `#244` `ea7fb81`）
  - `codevai-hub` 线上 `v3.3.60-beta.57`（PR `#690`，PG `m4` 已实收 `2254` 条：`formal=247` / `adhoc=119` / `none=1888`，`dup=0`，脱敏 0 命中；本地可见 `origin/main@fe637ca8` `beta.56`，`feat/recipe-runs-all-dispatches@6058da37`；`git fetch` 阻塞于 Gitea 短期租约 `eka_831d41ca669b4d1884732192a7200cd8`）
- **已拍板约束**:
  - 本地热窗口：已绑 Hub 默认 `30d`（可手调 `7d`）；Standalone 维持 `90d` + `daily_rollups` 永久。
  - 脱敏红线：仅白名单结构化字段上云，零自由文本（禁 `detail`/`prompt_preview`/`result_summary`/`diff`/`summary`/`note`/`body`），`MEMORY.md` / `memory/daily/` / `USER.md` / `profiles/` 硬拒。
  - 鉴权：复用 `cdah_env_*` 机器凭据 + 成员身份（`memberId` / `triggeredBy`），不新造静态 Key。

## 1. 目标

在 Phase 0/1 跑通配方运行结果全量上报的基础上，将 `team-collab` 的结构化用量明细与审计状态流转可靠剥离至 `CoDevAI-Hub`，为 Phase 3 启用本地 `30d/7d` 热窗口裁剪打通前置条件：

1. **Hub 双库一致存储与严格隔离**：新增 `agent_usage_events`、`agent_audit_events`、`agent_usage_daily_rollups` 三张独立表（SQLite + PG 对等），与 Hub 自身 `api_logs`、`control_plane_audit_logs` 硬隔离。
2. **两个 `.strict()` 白名单上报端点**：新增 `POST /api/agent-hub/env-daemon/team-bots/telemetry/usage-ingest` 与 `audit-ingest`（覆盖 `usage.sqlite:audit_events`、`bots.sqlite:bot_task_events`、`bots.sqlite:bot_delegations` 结构化状态流转）。
3. **修复 Phase 0/1 遗留门禁与游标隐患**：将 `requireHubAckBeforePrune` 从全局布尔改造为按表/按流门禁，明确 4 张辅助表处置方案；修复 `compareSyncCursors` 与 SQLite 文本排序在同秒混合精度下的保守不推进问题。
4. **Hub 跨节点审计检索页与效率看板**：按 `host`/`team`/`member`/`bot` 四层与 `shared_group_id` 隔离，基于 `G2Chart`（AntV G2/G6 懒加载）与 SQL 聚合 / 日汇总表消除 `MAX_SUMMARY_SCAN_ROWS = 5_000` 截断风险。

## 2. 不做清单

- 本提案阶段不改任何业务源码、不建实施 PR、不 push、不动线上 SQLite 或生产 Hub。
- 不在 Phase 2 提前开启 `30d/7d` 激进裁剪或本地 UI 联邦回查（留给 Phase 3，须先满足 7 天对账零丢失）。
- 不上传 4 张含本地自由文本/非遥测语义的辅助表（`budget_alert_events`、`cross_host_transfers`、`handoff_annotations`、`handoff_events`）。
- 不将 `schema-parity-contract.test.ts` 中既有 `team_topology_snapshots` 漂移修复混入 Phase 2 主 PR（建议独立小 PR 处理）。
- 不引入第 5 层 `global` 作用域，不向 `api_logs` 或 `control_plane_audit_logs` 写入任何 `team-collab` 数据。

## 3. 核心风险与已核验基线差异

1. **`usage.sqlite` 实有 10 张表而非 6 张**（`server/usage-ledger.ts:1194-1416`）：6 张表已由 `migrateHubAckColumns()` 加上 `hub_acked_at`（含 `cross_host_transfers`），其余 4 张为 `daily_rollups`、`member_read_receipts`、`workspace_handoffs`、`cross_host_source_commits`；仅 `turn_events` 与 `audit_events` 建有 `WHERE hub_acked_at IS NULL` 部分索引及 `mark*HubAcked()` 方法。
2. **全局 ACK 开关会永久锁死 4 张辅助表**：现行 `pruneAuxiliaryRetentionTables()`（`usage-ledger.ts:1147-1176`）共用 `requireHubAckBeforePrune`，一旦开启但无上报器回写 ACK，4 张表永不裁剪。
3. **`compareSyncCursors` 与 SQLite 文本排序冲突**：JS 侧 `compareCursorTimestampPart()`（`server/bot-memory.ts:991-1000`）按 `Date.parse` 比较毫秒时间戳，但 SQLite 扫表（`bot-memory.ts:5541-5555`）按原始 TEXT `ORDER BY created_at ASC, dispatch_id ASC`；ASCII `'Z'(90) > '.'(46)` 导致同秒 `.500Z` 排在 `Z` 前，引发水位线拒绝推进与重复扫描。
4. **`team_topology_snapshots` 漂移评估**：本地 `origin/main@fe637ca8` 上 `20270101_001_team_topology_snapshots.ts` 与 `src/storage/schema/config-schema.ts:1802` 均使用 `text` 时间戳且未进 `migrations/config-schema.ts`；待 Gitea 租约批准对齐 `beta.57` 后，单开独立修复 PR 复现并清零 6 项漂移，不混入 Phase 2 主 PR。
5. **图表库已切换**：`codevai-hub` `origin/main@fe637ca8`（PR `2054314d` / `64f643c0`）已移除 `echarts`/`zrender`/`BaseChart`，`ExpertRecipeScoresView.tsx` 已切至 `G2Chart`；Phase 2 前端不得再引回旧组件。

## 4. 已拍板决策（@jerry 2027-01-02 12:57）

| #   | 议题                                  | 已批准决策                                                                                                                                                      | 备选与取舍                                                                                           |
| :-- | :------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- |
| D1  | 4 张辅助表处置                        | **已批准**：全部**不上云、免除 Hub ACK 门禁**，仅按本地 TTL 裁剪（`handoff_events` 仍保每工作区最新 `MAX(seq)`）                                                | 若要上云 `budget_alert_events` 结构化告警，增加 1 条低频流与 1 张小表，收益低、可在 Phase 3 后按需补 |
| D2  | Hub 表留存 TTL                        | **已批准**：`agent_usage_events` **180d**、`agent_usage_daily_rollups` **永久**、`agent_audit_events` **365d**（均支持环境变量调整）                            | 统一 365d 会让 PG `usage` 原表体积翻倍；90d 不够做季度效率对比                                       |
| D3  | PG 分区时机                           | **已批准**：Wave 2A 先建普通索引表 + 分批 TTL 删除任务；单表破 **500 万行**后再复用 `postgres-log-partition-manager.ts` 切日/月分区                             | 首期直接上分区会显著拉长 SQLite/PG parity 改造与回滚复杂度                                           |
| D4  | `agent_audit_events` 存储结构         | **已批准**：单表 `agent_audit_events`（`source_kind`: `usage_audit` / `task_event` / `delegation_transition`）+ 唯一键 `(env_id, source_kind, source_event_id)` | 拆 3 张表字段略干净，但跨流时间线检索需要 `UNION ALL` 且翻倍维护 3 套迁移/索引                       |
| D5  | `schema-parity-contract` 6 项历史漂移 | **已批准**：**独立小 PR** 在对齐 `beta.57` 后单独清零，Phase 2 主 PR 仅要求新增 3 表 100% 双库 parity 过检                                                      | 混入 Phase 2 主 PR 会扩大变更面、混淆迁移回滚边界                                                    |
