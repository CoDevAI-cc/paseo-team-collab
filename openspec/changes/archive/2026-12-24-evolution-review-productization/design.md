# 技术设计：Bot 进化统一批复产品化（PR-3a～PR-3c）

## 1. 数据模型与 SQLite 迁移（`BOT_MEMORY_SCHEMA_VERSION`: 14 → 15）

在 `server/bot-memory.ts` 升级 `BOT_MEMORY_SCHEMA_VERSION = 15`，为 `bot_evolution_proposals` 增加以下列（建表语句同步包含，老库通过 `PRAGMA table_info(bot_evolution_proposals)` 幂等补齐）：

| 列名                       | 类型      | 说明                                                                 |
| :------------------------- | :-------- | :------------------------------------------------------------------- |
| `base_content_sha256`      | `TEXT`    | 提案创建时目标文件 UTF-8 SHA-256 hex；文件不存在写 `""`；旧行 `NULL` |
| `base_existed`             | `INTEGER` | 提案创建时目标文件是否存在（`1`/`0`）；旧行 `NULL`                   |
| `source_thread_id`         | `TEXT`    | 提交提案的来源对话线程 ID                                            |
| `source_task_id`           | `TEXT`    | 提交提案关联的来源任务 ID                                            |
| `source_agent_id`          | `TEXT`    | 提交提案时的 Paseo Agent ID                                          |
| `pre_apply_markdown`       | `TEXT`    | 批复写盘前目标文件原始内容（不存在时 `NULL`）                        |
| `pre_apply_existed`        | `INTEGER` | 批复写盘前目标文件是否存在（`1`/`0`）                                |
| `applied_content_sha256`   | `TEXT`    | 批复落盘后最终写入内容的 UTF-8 SHA-256 hex                           |
| `rolled_back_at`           | `TEXT`    | 回滚时间戳（ISO 8601）                                               |
| `rolled_back_by_member_id` | `TEXT`    | 执行回滚的成员 ID                                                    |

新增索引：

```sql
CREATE INDEX IF NOT EXISTS idx_bot_evolution_status_decided
  ON bot_evolution_proposals(status, decided_at DESC, created_at DESC);
```

## 2. 冲突状态与 CAS 协议

1. **状态判定**（统一由 `server/bot-evolution-targets.ts` 计算）：
   - `base_content_sha256 === null || base_existed === null` → `conflictState: "unverified"`
   - `Boolean(base_existed) !== currentExisted` → `conflictState: "conflicted"`
   - `currentExisted && base_content_sha256 !== currentSha256` → `conflictState: "conflicted"`
   - 其余 → `conflictState: "clean"`
2. **写入 CAS 拦截**：
   - 调用单条 `evolution_resolve`（`decision: "accept"`）时，若传入 `expectedCurrentSha256` 与最新磁盘 `currentSha256` 不一致，或 `conflictState === "conflicted"` 且未通过 `forceConflicted: true` / 手动合并（`editedMarkdown` + 匹配的 `expectedCurrentSha256`）显式确认，则服务端拒绝写入磁盘与更新状态，返回 `{ ok: false, conflict: { proposalId, botId, relPath, reason: "baseline_mismatch", ... } }`。
   - 批量操作 `evolution_batch_decide` 采用全量前置校验（atomic pre-flight）且**不提供 `forceConflicted` 旁路**：任一项权限失败、风险门禁未确认或存在 `conflicted` 冲突时整批中止（冲突项计入 `conflicts`），由用户转单条 `evolution_resolve` 手动合并或标为 `superseded`，确保零部分静默覆盖。
3. **回滚 CAS 拦截**：
   - 仅 `status === "accepted"` 且 `pre_apply_existed !== null && applied_content_sha256 !== null`（若 `pre_apply_existed === 1` 还需 `pre_apply_markdown !== null`）允许回滚。
   - 回滚前校验磁盘最新状态必须满足 `currentExisted === true && currentSha256 === applied_content_sha256`；否则阻断并返回 `{ ok: false, conflict: { reason: "rollback_modified_after_apply", currentExisted, currentSha256, currentMarkdown, appliedContentSha256 } }`。
   - CAS 通过后：若 `pre_apply_existed === 0` 则安全删除目标文件；若 `pre_apply_existed === 1` 则原子写回 `pre_apply_markdown`（`0o600`）。SQLite 更新 `status = 'rolled_back'`、`rolled_back_at`、`rolled_back_by_member_id`（`WHERE proposal_id = ? AND status = 'accepted'`），并写入 `bot.evolution.rollback` 审计事件。

## 3. 契约与 RPC 规划

- `shared/bots.ts`：
  - `BotEvolutionStatusSchema` 扩展为 `["pending", "accepted", "rejected", "superseded", "rolled_back"]`（向后兼容旧默认值）。
  - 新增 `BotEvolutionConflictStateSchema`、`BotEvolutionConflictDetailSchema`、`BotEvolutionHistoryItemSchema`。
  - `BotEvolutionProposalSchema` 与 `BotEvolutionPendingItemSchema` 仅以可选字段形式扩展基线、来源、冲突状态与快照摘要，保持 `client/` 与 `preview/` 现有静态类型兼容。
- `shared/bot-contracts.ts` 与 `index.server.ts`：
  - `team_collab.bots.evolution_resolve.request`：`decision` 支持 `"accept" | "reject" | "supersede"`，输入补充 `expectedCurrentSha256` / `forceConflicted`，输出补充 `conflict`。
  - `team_collab.bots.evolution_list_pending.request`：补充可选 `botId` / `riskTier` 过滤并返回 `conflictState`、`baseContentSha256`、`baseExisted`、`currentContentSha256`、`currentExisted` 及来源链路。
  - `team_collab.bots.evolution_batch_decide.request`（`daemon.manage`）：跨 Bot 批量同意/拒绝/放弃；高风险目标强制 `confirmHighRisk: true`；拒绝幂等写各自 `memory/anti-preferences.md`。
  - `team_collab.bots.evolution_list_history.request`（`workspace.read`）：跨 Bot / 单 Bot 历史已决列表，按 `status` / `botId` / `target` / `risk` / `from` / `to` 筛选，下发 `hasRollbackSnapshot` 与 `canRollback`。
  - `team_collab.bots.evolution_rollback.request`（`daemon.manage`）：快照 CAS 回滚。

## 4. 只读 MCP 工具

- 在 `server/bot-tools.ts` 新增 `bot_evolution_list`：
  - 仅接收 `status`、`target`、`limit` 参数，强制绑定 `getLiveBot().id`，严禁传入或查询其他 Bot。
  - 对 `pending` 项计算实时 `conflictState`，返回摘要与决定元信息，不暴露其他 Bot 数据及任何批复/修改/放弃/回滚写工具。

## 5. PR-3b / PR-3c 后续衔接

- **PR-3b**：前端 `BotDock` / Workbench / Inspector 与 `BotLearningTab` 接入 `evolution_batch_decide` 与冲突手动合并视图、三端待审角标及单/全 Bot 双视角互跳，补充 i18n 文案与 `preview/showcase.ts` 截图校验。
- **PR-3c**：接入 `evolution_list_history` 与 `evolution_rollback` 历史筛选及一键回滚 UI，更新 `docs/guide.md` 与 `docs/guide.zh-CN.md`，跑通全量验证并执行 `openspec archive evolution-review-productization`。
