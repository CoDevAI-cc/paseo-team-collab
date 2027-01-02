# 实施任务清单：telemetry-offload-phase2

> D1–D5 已于 `2027-01-02 12:57` 由 `@jerry` 批准；当前推进 **Wave 2B**（暂不 archive，Wave 2A/2C/S1 待完成）。

## Wave 2A：CoDevAI-Hub 后端存储与上报 API（Track L）

- [ ] 2A.0 批准 Gitea 租约并同步 `codevai-hub` 至最新 `main`（含 `beta.57` PR `#690`），核对 `schema-parity-contract.test.ts` 既有基线状态（独立小 PR 追踪，不混入 2A）
- [ ] 2A.1 在 `src/storage/schema/config-schema.ts` 与 `src/storage/db/types.ts` 新增 `agent_usage_events`、`agent_usage_daily_rollups`、`agent_audit_events` 三表与常规索引（SQLite + PG 对等、零外键、零 partial index）
- [ ] 2A.2 实现 `telemetry-repository.ts`（幂等 insert/duplicate、`inserted` 时同事务原子累加 `daily_rollups`、SQL `GROUP BY` 汇总查询、keyset 分页检索、分批 TTL 删除任务）
- [ ] 2A.3 实现 `telemetry-sanitizer.ts`（复用 `expert-recipe-score-sanitizer.ts` 与 `source-sanitizer.ts` 的脱敏/路径/记忆/凭据硬拒逻辑）与 `telemetry-rate-limit.ts`（60 RPM / 1000 items/min 双维 Redis Lua + 内存降级）
- [ ] 2A.4 注册 `POST /api/agent-hub/env-daemon/team-bots/telemetry/usage-ingest`、`audit-ingest` 与管理端查询接口（复用 `authenticateDaemonEnv`、`resolveTeamBotMemberForEnvAsync`、`shared_group_id` 隔离）
- [ ] 2A.5 补齐单测/集成测试（`.strict()` 拒收自由文本与 `env_id`、敏感词拦截、重放幂等与 rollup 不双计、429 限流、跨 `shared_group_id` 越权 403、新增 3 表双库 parity）并过 `gemini-4-neon` 首轮独立双轴复审

## Wave 2B：paseo-team-collab 上报器、按流 ACK 门禁与游标修复

- [x] 2B.1 改造 `shared/settings.ts` 与 `server/usage-ledger.ts`：引入按流 `requireHubAckStreams`（兼容旧布尔），明确豁免 4 张辅助表（`budget_alert_events` / `cross_host_transfers` / `handoff_annotations` / `handoff_events`），输出 `ackBlockedSkipped` 观测计数
- [x] 2B.2 修复 `server/bot-memory.ts` `compareSyncCursors`（`(epochMs, subMsFrac9, dispatchId)` 三元组 + 写侧规范 `YYYY-MM-DDTHH:mm:ss.sssZ`）及 SQLite 扫表混合精度问题，补端到端翻页与 mixed-precision 单测
- [x] 2B.3 实现 `server/hub-telemetry-reporter.ts`（复用 `hub-recipe-runs-reporter.ts` 退避/超时/限流/`allSettledSoFar` 骨架），接入 `usage_events`、`audit_events`、`task_events`、`delegation_transitions` 四流异步批上报与 ACK 回写
- [x] 2B.4 补齐 Standalone 零干扰、断网 24h 追平、partial reject 不卡死后续合法批次、4 辅助表正常裁剪不锁死等测试，跑通 `npm run check:agent`（展开限并发）

## Wave 2C：Hub 跨节点看板、视觉验收与 7 天对账

- [ ] 2C.1 实现懒加载 `TeamUsageEfficiencyView`（基于 `G2Chart` + `agent_usage_daily_rollups` 零截断）与 `TeamAuditTrailView`（keyset 分页、结构化状态流转详情、四层与 `shared_group_id` 筛选）
- [ ] 2C.2 构建脱敏真实规模样本夹具（3 节点 / 2 团队 / 8 成员 / 15 Bot / 90d 汇总 / 200+ 审计事件），执行 `playwright-cli` 全断点暗亮双主题实拍与 `visual-verdict >= 85`（涉对外展示同步 CMO 单向只读评审）
- [ ] 2C.3 `m4` 灰度上线开启上报与 7 天对账（核验 `dup=0`、脱敏 0 命中、无 `ackBlockedSkipped` 异常堆积、`usage` 汇总误差为 0），达标后另开 Phase 3 提案开启默认 `30d` 裁剪与本地 UI 联邦回查

## 独立伴随项（不混入 Phase 2 主 PR）

- [ ] S1 对齐 `codevai-hub` `beta.57` 后单开 PR 核查并修复 `tests/storage/schema-parity-contract.test.ts` 中 `team_topology_snapshots` 既有 6 项漂移
