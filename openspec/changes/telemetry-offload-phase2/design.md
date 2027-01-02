# 技术设计：team-collab 数据剥离到 CoDevAI-Hub · Phase 2

> 说明：引用行号基于已核验源码：`paseo-team-collab@ea7fb81`、`codevai-hub` `origin/main@fe637ca8`（`beta.56`）与本地 `feat/recipe-runs-all-dispatches@6058da37`。标记「待核」项须在租约批准对齐 `beta.57` 后实施前二次复核。

## 1. 两仓表结构设计与隔离边界

### 1.1 `codevai-hub` 新增 3 张表（`src/storage/schema/config-schema.ts` SSoT）

遵守 `config-schema.ts` 双库对等规范（对齐 `expert-recipes-phase3-2`）：SQLite 与 PG 列名/语义 1:1、零 DB 外键、零 partial index（仅用常规复合索引）、PG 使用 `p.big` / `p.tsz` / `boolean`。

| 表名                        | 幂等唯一键                                                       | 关键列                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 常规索引                                                                                                                                                                                                                                                                     | 留存 TTL（默认）                                                                             |
| :-------------------------- | :--------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------- |
| `agent_usage_events`        | `(env_id, turn_key)`                                             | `id`, `env_id`, `env_slug`, `owner_user_id`, `shared_group_id`, `team_slug`, `owner_member_id`, `bot_id`, `turn_key`, `turn_id`, `dispatch_id`, `workspace_id`, `branch_hash`(可空), `agent_id`, `provider`, `model`, `outcome`, `stop_kind`, `asks_user`, `nudge_kind`, `duration_ms`, `input_tokens`, `cached_input_tokens`, `output_tokens`, `cost_usd`, `cost_source`, `tool_call_count`, `event_date`(UTC `YYYY-MM-DD`), `occurred_at`, `ingested_at`                                                                                | `idx_aue_env_turn`(UNIQUE), `idx_aue_env_time(env_id, occurred_at)`, `idx_aue_group_time(shared_group_id, occurred_at)`, `idx_aue_owner_time(owner_user_id, occurred_at)`, `idx_aue_bot_time(bot_id, occurred_at)`, `idx_aue_date_provider(event_date, provider, model)`     | 原表 `180d`（定时每批 `1000` 行删除）；达 `5M` 行后切 PG 日/月分区                           |
| `agent_usage_daily_rollups` | `(env_id, event_date, owner_member_id, bot_id, provider, model)` | `id`, `env_id`, `owner_user_id`, `shared_group_id`, `team_slug`, `event_date`, `owner_member_id`, `bot_id`, `provider`, `model`, `turns`, `completed_turns`, `failed_turns`, `asks_user_count`, `input_tokens`, `cached_input_tokens`, `output_tokens`, `cost_usd`, `duration_ms`, `tool_call_count`, `updated_at`                                                                                                                                                                                                                        | `idx_audr_key`(UNIQUE), `idx_audr_group_date(shared_group_id, event_date)`, `idx_audr_owner_date(owner_user_id, event_date)`, `idx_audr_env_date(env_id, event_date)`                                                                                                        | **永久**（写入 `agent_usage_events` 为 `inserted` 时同事务原子累加，保证幂等重放不重复加总） |
| `agent_audit_events`        | `(env_id, source_kind, source_event_id)`                         | `id`, `env_id`, `env_slug`, `owner_user_id`, `shared_group_id`, `team_slug`, `source_kind`(`usage_audit`\|`task_event`\|`delegation_transition`), `source_event_id`, `category`, `action`, `risk_level`, `actor_kind`, `actor_id`, `target_owner_id`, `from_bot_id`, `to_bot_id`, `from_status`, `to_status`, `task_id`, `delegation_id`, `workspace_id`, `agent_id`, `request_id`, `depth`, `intent`, `mode`, `verdict`, `outcome_kind`, `is_cross_member`, `is_persistent`, `sync_fallback`, `event_date`, `occurred_at`, `ingested_at` | `idx_aae_env_src_id`(UNIQUE), `idx_aae_env_time(env_id, occurred_at)`, `idx_aae_group_time(shared_group_id, occurred_at)`, `idx_aae_owner_risk_time(owner_user_id, risk_level, occurred_at)`, `idx_aae_task_time(task_id, occurred_at)`, `idx_aae_delegation(delegation_id)` | `365d`（环境变量可调）                                                                       |

- 注：`branch_hash` 若上报 git 分支名须经脱敏正则或仅传哈希；若无需跨节点分支分析可首期省略以缩小暴露面。
- 注：`agent_usage_daily_rollups` 仅在 `agent_usage_events` 命中真实 `inserted`（而非 `duplicate`）时累加，彻底杜绝断网重放双计。

### 1.2 与 Hub 既有日志表的硬隔离边界

| 维度     | `api_logs`（Hub 既有）                                                  | `control_plane_audit_logs`（Hub 既有） | Phase 2 新表（`agent_usage_events` / `agent_audit_events`） |
| :------- | :---------------------------------------------------------------------- | :------------------------------------- | :---------------------------------------------------------- |
| 数据来源 | Hub LLM 代理网关流量                                                    | Hub 管理面 MCP / ChangePlan 变更       | `paseo-team-collab` 节点 `Env Daemon` 上报                  |
| 写入路径 | `postgres-log-driver.ts` / `sqlite-log-driver.ts`                       | 控制面路由 / 工具执行器                | 仅 `/env-daemon/team-bots/telemetry/*-ingest`               |
| 分区/TTL | PG 按日分区 `api_logs_pYYYYMMDD`（`postgres-log-partition-manager.ts`） | 控制面独立留存                         | 首期常规索引表 + 分批删除；`>5M` 行再复用分区器             |
| 查询鉴权 | 网关日志权限                                                            | 管理员控制面权限                       | `host`/`team`/`member`/`bot` + `shared_group_id` 四层隔离   |

**硬禁令**：`usage-ingest` 与 `audit-ingest` 绝不读写 `api_logs` 或 `control_plane_audit_logs`。

### 1.3 `paseo-team-collab` 本地变更

- `usage.sqlite`（现有 10 张表，`server/usage-ledger.ts:1194-1416`）：**不新增表**；保持已有 6 列 `hub_acked_at` 与 `turn_events` / `audit_events` 两个部分索引，不为 4 张豁免辅助表增加无用部分索引。
- `bots.sqlite`（当前 `BOT_MEMORY_SCHEMA_VERSION = 21`，`server/bot-memory.ts:980`）：复用现有 `hub_sync_state` 表（`bot-memory.ts:1489`），新增 4 个 `stream_key`：`usage_events`、`audit_events`、`task_events`、`delegation_transitions`；**无需破坏性迁表**（如需为 `bot_task_events`/`bot_delegations` 补 `hub_acked_at` 则升级 `v22` 加可空列，但推荐仅靠 `hub_sync_state` 跟踪，免去 `bots.sqlite` 热表锁与迁表风险——因为 `bots.sqlite` 的任务与委派表本来就不是 Phase 3 裁剪目标）。

## 2. 上报接口契约（Zod `.strict()` 白名单）

全部挂载在 `src/host/routes/expert-recipes-routes.ts` 或新建 `src/host/routes/team-telemetry-routes.ts` 的 `register*DaemonRoutes` 内，**不改 `src/host/app.ts` 鉴权白名单**（复用 `/env-daemon/team-bots/` 路径前缀）。

### 2.1 公共鉴权、限流与脱敏规范

- **鉴权**：`authenticateDaemonEnv(c)`（`Authorization: Bearer cdah_env_*`）→ 校验 `env.owner_user_id !== null || env.shared_group_id !== null`（否则 `403 ENV_OWNER_REQUIRED`）→ 若传 `memberId` / `triggeredBy`（body 或 query，拒冲突别名 `400`），走 `resolveTeamBotMemberForEnvAsync()`，拒绝 `viewer`（`403 FORBIDDEN`）。
- **服务端硬锁**：顶层与 item schema 均 `.strict()`，**直接拒收** `envId`、`env_id`、`ownerUserId`、`owner_user_id`、`hub_acked_at`、`hub_reported_at` 等越权/内部字段；归因由服务端强制写入 `env.id` / `env.slug` / `env.owner_user_id` / `env.shared_group_id`。
- **单批与限流**（复用 `expert-recipe-runs-rate-limit.ts` Redis Lua + 内存降级双模）：
  - `MAX_BATCH_SIZE = 100`，`MAX_BODY_BYTES = 262_144`（256KB），`60 RPM` & `1000 items/min` per `envId`（支持环境变量 `CODEVAI_TELEMETRY_USAGE_INGEST_*` / `CODEVAI_TELEMETRY_AUDIT_INGEST_*` 覆写）。
  - 超限返回 `429 RATE_LIMITED` + `Retry-After`；Redis 异常降级内存桶并 60s 限频告警（日志经 `sanitizeRedisErrorForLog` 脱敏）。
- **敏感拦截**：复用 `expert-recipe-score-sanitizer.ts`（`CONTROL_OR_BIDI_PATTERN`、`EXTRA_SECRET_PATTERNS`、`SENSITIVE_PATH_OR_MEMORY_PATTERNS`、`safeDecodeOnce` 两轮容错解码）+ `source-sanitizer.ts:containsSecretMaterial`。任一标识字段命中路径（`/Users/`、`/home/`、`~/.ssh`、`~/.paseo`）、记忆路径（`MEMORY.md`、`USER.md`、`profiles/`、`memory/daily/`）或密钥特征（`cdah_*`、`sk-*`、`ghp_*`、`glpat-*`、`eyJ*`、`Bearer`、`PRIVATE KEY`）时，该条返回 `status: "rejected", code: "SENSITIVE_CONTENT_FORBIDDEN"`，不落盘且错误消息不回显原文。

### 2.2 `POST /api/agent-hub/env-daemon/team-bots/telemetry/usage-ingest`

顶层 body（`.strict()`）：`{ memberId?, triggeredBy?, items: UsageEventIngestItem[1..100] }`

| 字段                                                                                  | 类型与约束                                                                            | 说明 / 拒绝项                                         |
| :------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------ | :---------------------------------------------------- |
| `turnKey`                                                                             | `string`（`^[A-Za-z0-9._:-]{1,128}$`，必填）                                          | 幂等键组成部分 `(env_id, turn_key)`                   |
| `turnId`                                                                              | `string \| null`（`<=128`）                                                           | 关联 turn 标识                                        |
| `dispatchId`                                                                          | `string \| null`（`DISPATCH_ID_PATTERN`）                                             | 可与 `agent_recipe_runs` 关联                         |
| `memberId`                                                                            | `string \| null`（`MEMBER_ID_PATTERN`）                                               | 须通过 `resolveTeamBotMemberForEnvAsync`              |
| `teamSlug`                                                                            | `string \| null`（`TEAM_SLUG_PATTERN`）                                               | 受控团队标识                                          |
| `botId`                                                                               | `string \| null`（`BOT_ID_PATTERN`）                                                  | 目标 Bot 标识                                         |
| `workspaceId`                                                                         | `string \| null`（`<=128`，过安全 token 检查）                                        | 禁传本地绝对路径                                      |
| `agentId`                                                                             | `string`（`<=128`，必填，过安全 token 检查）                                          | Agent 标识                                            |
| `provider` / `model`                                                                  | 受控枚举/正则（`<=64` / `<=128`）                                                     | 对齐 `PROVIDER_TOKEN_PATTERN` / `MODEL_TOKEN_PATTERN` |
| `outcome`                                                                             | `string`（受控枚举，如 `completed`/`failed`/`aborted`/`timeout`/`error`）             | 仅接受终态；非终态返回 `rejected`                     |
| `stopKind` / `nudgeKind`                                                              | `string \| null`（受控短标识 `<=48`）                                                 | **禁传 `nudge_quote`**                                |
| `asksUser`                                                                            | `boolean`（默认 `false`）                                                             | —                                                     |
| `durationMs` / `inputTokens` / `cachedInputTokens` / `outputTokens` / `toolCallCount` | 非负整数（`durationMs`/`tokens <= MAX_SAFE_INTEGER`，`toolCallCount <= PG_INT4_MAX`） | —                                                     |
| `costUsd`                                                                             | 非负有限数（`<= 100_000`），保留 8 位小数                                             | —                                                     |
| `costSource`                                                                          | `'reported' \| 'estimated' \| 'unknown'`                                              | —                                                     |
| `occurredAt`                                                                          | 规范 UTC ISO-8601（`YYYY-MM-DDTHH:mm:ss.sssZ`）                                       | 服务端按 UTC 推导 `event_date`                        |

**显式禁收字段（`.strict()` 拒收）**：`prompt_preview`、`result_summary`、`changed_files_json`、`pr_url`（暂不接收防泄露私有仓路径）、`nudge_quote`、`owner_email`、`owner_name`、`quota_reset_at`。

### 2.3 `POST /api/agent-hub/env-daemon/team-bots/telemetry/audit-ingest`

顶层 body（`.strict()`）：`{ memberId?, triggeredBy?, items: AuditEventIngestItem[1..100] }`

使用 `z.discriminatedUnion('sourceKind', [...])`，每分支均为 `.strict()`：

- **公共字段**：`sourceEventId`（`<=128` 必填）、`memberId?`、`teamSlug?`、`workspaceId?`、`agentId?`、`requestId?`、`taskId?`、`delegationId?`、`occurredAt`（规范 UTC ISO-8601）。
- **分支 `usage_audit`**（源自 `usage.sqlite:audit_events`）：`category`（受控枚举：`permission`/`policy_guard`/`member_admin`/`policy_change`/等）、`action`（受控短标识 `<=64`）、`riskLevel`（`low`/`medium`/`high`/`critical`）、`actorKind`、`actorId?`、`targetOwnerId?`、`isCrossMember`、`isPersistent`。**硬丢弃/拒收**：`summary`、`detail`、`actor_name`、`target_owner_name`、`device_reader_id`。
- **分支 `task_event`**（源自 `bots.sqlite:bot_task_events`）：`eventKind`（受控枚举：`auto_created`/`status_changed`/`linked`/`blocked`/`completed`/`cancelled` 等）、`actorKind`、`actorId?`、`fromStatus?`、`toStatus?`、`fromBotId?`、`toBotId?`。**硬丢弃/拒收**：`summary`、`detail_json`。
- **分支 `delegation_transition`**（源自 `bots.sqlite:bot_delegations`）：`depth`（`0..5`）、`intent`（受控枚举）、`mode`（受控枚举）、`status`（终态或阶段枚举）、`verdict?`（`APPROVE`/`REVISE`/`ESCALATE_TO_USER` 等）、`outcomeKind?`、`callerBotId?`、`toBotId`、`actorId?`、`syncFallback`（`boolean`）。**硬丢弃/拒收**：`task_summary`、`result_summary`、`callback_last_error`、`caller_title`、`delegation_chain`（若含任意自由文本）。

**响应格式**（两接口统一，对齐 `RunIngestBatchResponse`）：

```json
{
  "ok": true,
  "envId": 7,
  "envSlug": "m4",
  "summary": { "total": 100, "inserted": 95, "duplicate": 5, "conflict": 0, "rejected": 0 },
  "results": [
    { "index": 0, "key": "turn_xxx", "status": "inserted" },
    { "index": 1, "key": "turn_yyy", "status": "duplicate" },
    {
      "index": 2,
      "key": "turn_zzz",
      "status": "rejected",
      "code": "SENSITIVE_CONTENT_FORBIDDEN",
      "error": "..."
    }
  ]
}
```

注：仅 `inserted` 与 `duplicate` 视为 Hub 已落盘，TC 方可写入本地 `hub_acked_at` / `hub_sync_state.status = 'acked'`。`conflict` / `rejected` 记录至 `hub_sync_state` 并计入告警指标，不推进 `allSettledSoFar` 之前的未决水位线（防静默丢数）。

## 3. `team-collab` 异步上报、ACK 门禁改造与 `compareSyncCursors` 修复

### 3.1 异步批上报与断网 24h 追平

- 复用 `server/hub-recipe-runs-reporter.ts` 骨架新建 `server/hub-telemetry-reporter.ts`：
  - 定时周期 `60s`，单轮 `DEFAULT_MAX_BATCHES_PER_TICK = 5`，每批 `100` 条 / `<= 262_144` 字节，请求超时 `10s`。
  - 退避策略：`429` 服从 `Retry-After`（`1s..15m`）；网络/5xx 指数退避 `30s..15m`；401/403 指数退避 `5m..30m`；Standalone（`no_credentials` / `no_binding`）静默跳过零报错日志。
  - **24h 断网追平测算**：单机吞吐 `5 batch × 100 items / min = 500 items/min`（低于 Hub 默认 `1000 items/min` 限流），`30,000 items/hr`。典型重度节点 24h 积压 `5,000..20,000` 条可在断网恢复后 **10..40 分钟**内平滑追平；若开启追平加速模式（单轮 10 批）须仍受 `429 Retry-After` 约束。
  - 仅在 `results[i].status` 为 `inserted` 或 `duplicate` 时调用 `markTurnEventsHubAcked` / `markAuditEventsHubAcked`（`usage-ledger.ts:3849-3898`）及更新 `hub_sync_state`。

### 3.2 按表/按流 ACK 门禁改造与 4 张辅助表处置

- **配置向后兼容**（`shared/settings.ts:843/885/958`）：保留 `requireHubAckBeforePrune: boolean`（默认 `false`），新增可选对象：
  ```ts
  requireHubAckStreams?: {
    turnEvents?: boolean;          // 默认回落 requireHubAckBeforePrune
    auditEvents?: boolean;         // 默认回落 requireHubAckBeforePrune
    // 以下 4 张辅助表 Phase 2 不上云，显式恒为 false，即便旧开关为 true 也不阻塞裁剪
  }
  ```
- **裁剪函数改造**（`server/usage-ledger.ts:1131-1176` & `3910-3960`）：
  - `pruneTurnEvents(cutoffDate, ackGates.turnEvents)`：当 `attached && ackGates.turnEvents` 时附带 `AND hub_acked_at IS NOT NULL`。
  - `pruneAuditEvents(auditCutoffDate, ackGates.auditEvents)`：当 `attached && ackGates.auditEvents` 时附带 `AND hub_acked_at IS NOT NULL`。
  - `pruneAuxiliaryRetentionTables(cutoffDate, cutoffIso)`：**取消 `requireHubAck` 参数或固定按表豁免（`false`）**：

| 辅助表                 | Phase 2 是否上云 | ACK 门禁        | 裁剪规则（不变）                                 | 原因                                                                   |
| :--------------------- | :--------------- | :-------------- | :----------------------------------------------- | :--------------------------------------------------------------------- |
| `budget_alert_events`  | 否               | 豁免（`false`） | `date < cutoffDate`                              | 极小衍生表，告警可由 `turn_events` 重算                                |
| `cross_host_transfers` | 否               | 豁免（`false`） | `updated_at < cutoffIso` 且终态                  | 含 `import_result_json`/`message` 本地路径信息                         |
| `handoff_annotations`  | 否               | 豁免（`false`） | `status='resolved'` 且 `resolved_at < cutoffIso` | 含 `body`/`resolution_note` 自由文本                                   |
| `handoff_events`       | 否               | 豁免（`false`） | `created_at < cutoffIso` 且终态且 `< MAX(seq)`   | 含 `note`/`result_summary_snapshot` 自由文本；每工作区永久保留最新一条 |

- **可观测性**：`pruneExpiredRows()` 返回结果及监控日志新增 `ackBlockedSkipped` 计数（`turn_events` / `audit_events` 因 `hub_acked_at IS NULL` 被保留的过期行数），供 Phase 3 放量前巡检。

### 3.3 `compareSyncCursors` 同秒混合精度修复

- **已核实根因**：
  1. `server/bot-memory.ts:991-1019` 用 `Date.parse()` 比较毫秒整数，遇到 `2027-01-01T00:00:00.5001Z` vs `.5009Z` 会截断亚毫秒归零；
  2. SQLite keyset 查询（`server/bot-memory.ts:5541-5555`）使用原始 TEXT 比较 `ORDER BY created_at ASC, dispatch_id ASC`，因 ASCII `'Z'(90) > '.'(46)`，`.500Z` 排在 `Z` 前，造成「水位线先跳到 `.500Z` → 后续读到 `Z` 被 `compareSyncCursors` 判定更早拒绝推进」的保守停滞与反复重扫。
- **修复方案（最小无损变更）**：
  1. **写入归一化**：新增 `formatCanonicalSyncTimestamp(raw)`，所有新上报游标与 `hub_sync_state.watermark_cursor` 统一格式化为固定 24 字符 UTC 毫秒格式 `YYYY-MM-DDTHH:mm:ss.sssZ`（ASCII 字典序 === 时间序）。
  2. **`compareSyncCursors` 精度增强**：解析 `(epochMs, subMsFrac9, dispatchId)` 三元组比较；对 `.000Z` vs `Z` 视为相等，对 `.5001Z` vs `.5009Z` 按 9 位补零整数精确比较，对 `+08:00` 与 `Z` 正确换算 UTC 后比较。
  3. **SQLite 扫表对齐**：对于 Phase 2 新流（`usage_events`/`audit_events`/`task_events`/`delegation_transitions`），keyset 使用 `INTEGER` 自增 `id`（`turn_events.id`、`audit_events.id`）或规范化 `occurred_at` 游标；对既有 `bot_dispatches` 扫表改用 `julianday(created_at)` + 次级 `created_at`/`dispatch_id` 或小窗口重叠回扫 + `hub_sync_state` 去重（避免全表重写 `bot_dispatches.created_at`）。
  4. **单测护栏**：覆盖 `Z` vs `.000Z`、`Z` vs `.500Z`、`.500123Z` vs `.500999Z`、`+08:00` vs `Z`、SQLite `ORDER BY` + `advanceHubSyncWatermarkInner` 端到端连续翻页零漏零卡死。

## 4. Hub 跨节点审计检索页与效率分析看板 IA

- **路由与懒加载**：在 `web/src/App.tsx` 按既有 `lazy()` 规范新增两个视图（或「团队协同遥测」页下双 Tab）：
  1. **效率分析看板（`TeamUsageEfficiencyView`）**：
     - 顶部 `FilterToolbar`：时间范围（7d/30d/90d/自定义）、四层维度（`host` / `team` / `member` / `bot`）与 `shared_group_id` 权限自动裁剪。
     - `StatStrip`：总 Turn 数、Token 总量（Input/Cached/Output）、总费用、平均耗时、人工干预率（`asks_user`）。
     - 图表（统一使用 `G2Chart` 懒加载，**禁引 `BaseChart`/`echarts`/`zrender`**）：按日费用/Token 趋势图、Provider/Model 成本分布、Bot/Member 吞吐对比、与配方评分（`ExpertRecipeScoresView`）的 `dispatch_id` 跳转联动。
  2. **跨节点审计检索页（`TeamAuditTrailView`）**：
     - 筛选器：时间范围、`source_kind`（`usage_audit`/`task_event`/`delegation_transition`）、`risk_level`、`category`/`action`、`task_id`/`delegation_id`/`request_id`、`host`/`team`/`member`/`bot`。
     - 表格列：时间、节点/团队、来源流、风险徽章、动作、主体→客体、状态流转（`from_status → to_status`）、关联 ID（点击展开结构化 JSON 详情，无自由文本）。
     - 分页：严格 **keyset 游标分页**（`(occurred_at, id)`，禁用深 `OFFSET`）。
- **防 `MAX_SUMMARY_SCAN_ROWS` 截断策略**：
  - `expert-recipe-scores-service.ts:33` 的内存扫表上限（`5_000`）**不复制到新看板**。
  - 新效率看板 KPI 与趋势全部走 SQL `GROUP BY` 聚合查询 `agent_usage_daily_rollups`（单节点全年仅几千行），天然零截断。
  - 明细查询强制 `dateRange <= 90d` + keyset 分页（单页 `<= 100`）；导出接口若超硬上限（如 `10,000` 行）显式返回 `truncated: true` 与缩小区间提示。
- **脱敏真实规模视觉验收计划**（Wave 2C 合入前必过）：
  - 基于脱敏/虚构夹具构造：3 个节点（`m4` / `ez-dev1` / `ez-dev2`）、2 个 `shared_group_id`、8 名成员、15 个 Bot、90 天 `agent_usage_daily_rollups`（`> 1,500` 行）、`200+` 条含 `high`/`critical` 与长 ID 的审计事件、空态与跨团队权限受限态。
  - 使用 `playwright-cli` 多断点实拍（桌面 `1440×900`、窄屏 `1280×720`、暗/亮双主题）+ `visual-verdict` 评分 `>= 85`，涉对外展示或口径时由 CTO 直派 CMO 单向只读评审。

## 5. 与 Phase 3 的契约衔接

| 阶段                            | 本地热窗口                                                                                                         | `requireHubAckStreams`                                                                  | 本地 UI 历史查询                                                                                          |
| :------------------------------ | :----------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- |
| Phase 2 上线初期（观察期 ≥ 7d） | 维持 `90d`（安全不动）                                                                                             | 试点节点（`m4`）先开 `{ turnEvents: true, auditEvents: true }`；其余默认 `false`        | 仍查本地 SQLite                                                                                           |
| Phase 3 放量切换                | `attached` 默认 `30d`（可调 `7d`，`usage-ledger.ts:242-262` 已保护）；Standalone 维持 `90d` + `daily_rollups` 永久 | `attached` 节点默认全开 `{ turnEvents: true, auditEvents: true }`（4 辅助表恒 `false`） | 本地热窗口 + Hub 联邦回查（`GET /api/agent-hub/team-bots/telemetry/usage` 与 `/audit`，断网显示离线横幅） |

## 6. 分波实施建议与回滚策略

| 波次                                  | 范围（跨仓拆分）                                                                                                                                                                                                 | 风险                                                                                    | 预估工作量 | 回滚方式                                                                                                   |
| :------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- | :--------- | :--------------------------------------------------------------------------------------------------------- |
| **Wave 2A（Hub 后端与存储）**         | `codevai-hub` 新增 3 表（`config-schema.ts` + `db/types.ts` + repo）、双接口（`usage-ingest` / `audit-ingest`）、Zod `.strict()` + 脱敏 + 双维限流 + 定时 TTL 清理 + 聚合查询 API（不含 `web/**`）               | 中高（涉及跨库契约、多租户隔离与脱敏红线，走 Track L `gemini-4-neon` 首轮独立双轴复审） | 1.5–2.5d   | 代码回滚即停写停查，增量空表无破坏性 DDL，不影响 `api_logs`/`control_plane_audit_logs`/`agent_recipe_runs` |
| **Wave 2B（TC 上报与门禁改造）**      | `paseo-team-collab` 按流 ACK 门禁（4 辅助表豁免）+ `compareSyncCursors` 修复 + `hub-telemetry-reporter.ts`（`usage_events`/`audit_events`/`task_events`/`delegation_transitions`）+ `ackBlockedSkipped` 观测日志 | 中（需严保 Standalone 零干扰、离线重放不丢不重）                                        | 1.5–2d     | 置关闭上报开关 + `requireHubAckBeforePrune: false` 即退回本地 90d 模式；零破坏性迁表                       |
| **Wave 2C（Hub 看板与真实规模验收）** | `codevai-hub` `web/src/features/agent-hub/` 效率看板 + 跨节点审计检索页（`G2Chart` 懒加载、keyset 分页、`shared_group_id` 权限）+ 脱敏夹具视觉验收 + `m4` 7 天对账脚本                                           | 低中（重点防越权与首屏包膨胀）                                                          | 1.5–2d     | 仅回滚路由/组件，不影响后端采集与存量数据                                                                  |
| **独立伴随 PR（不混主 PR）**          | 对齐 `beta.57` 后单独排查并修复 `schema-parity-contract.test.ts` 既有 `team_topology_snapshots` 6 项漂移                                                                                                         | 低                                                                                      | 0.5d       | 独立 revert                                                                                                |
