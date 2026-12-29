# 提案：Wave 1 Group 1 — 宿主分页快照收拢与读路径慢请求治理

> **归档状态（2026-12-29）**：代码主体已随 `#143`、`#145`、`#147`、`#148` 合入 `main` 并包含于 `v0.8.0`（`#160`）；未完成小项（`server/attribution-guard.ts` 迁移、线上 24h 慢请求观测采集）详见 [tasks.md](./tasks.md)。

## 1. 背景与目标

Wave 0（`#138`、`#139`、`#140`）上线后，在真实宿主机连续运行 3 小时的观测中，暴露出两类同源的读路径结构问题：

1. **宿主列表翻页与实时快照割裂（C4）**：`index.server.ts` 与 8 个 `server/` 模块共存在多处手写 `paseo.workspaces.list` / `paseo.agents.list` 翻页循环与未翻页单页调用。各处对 `pageInfo` 字段（`hasMore`/`nextCursor` 与 `hasNextPage`/`endCursor`）解析不一致，多处缺少 `seenCursors` 游标防环；`BotRuntime` 无缓存重复全量拉取 `agents.list`，`BotGraphService` 则穿透调用 `BotTaskService` 私有实时缓存。
2. **两个高频读 RPC 持续慢请求（已校准 Wave 0 全量基线）**：
   - Wave 0 全量基线（自 `2026-12-28T06:44:00Z` 起，含轮转日志 `20261228-1558-01-daemon.log`）：`tasks_list` 累计 **495 次**（p50 `979ms` / p95 `2,444ms` / max `4,270ms`，峰值 `07:41Z` 116 次，relay 286 + direct 209，均值并发 `inflightRequests=23`）；`brain_read` 累计 **221 次**（p50 `1,141ms` / p95 `2,326ms` / max `2,860ms`，峰值 `07:48Z` 38 次，集中桌面端直连 + 外网 relay 重连突发）。最新重载后稳态窗口（`09:18Z–09:44Z`）两者均为 `0` 次，说明主要风险集中在重连与多端并发突发窗口。
   - `team_collab.bots.tasks_list.request`（早期 3h 抽样 18 次；全量 495 次）：虽然 Wave 0 `#139` 加了 `2s` 外层 `RpcReadCache`，但高频生命周期钩子大面积清空 `ALL_READ_CACHE_BUCKETS`，且 13 维入参导致多入口缓存键碎片化；每次未命中时 `BotTaskService.listTasksForMember` 无条件执行 3 次水合（含全量活跃任务与全量出站候选）并夹带 N+1 SQLite 查询与重复 `structuredClone`。
   - `team_collab.bots.brain_read.request`（早期 3h 抽样 13 次；全量 221 次）：未接入读缓存；`BotTasksScreen` 打开或线程变更时会并发对全部可见 Bot 扇出 `readBotBrain`；每次调用都先跑无缓存 `reconcileArchivedThreads`（触发 N 份并发 `agents.list` 全量翻页及对失联线程的串行 `agents.ref().refresh()` RPC），随后在事件循环内同步扫盘读取全部归档记忆、知识库与宿主 Skills 文件。

**目标**：建立统一的 `HostSnapshotService` 收拢全部 Paseo 宿主分页与 `2s` TTL + single-flight 实时快照，消除 `BotGraphService` 缓存穿透，并在不改动客户端协议与 `bots.sqlite` 表结构的前提下，打掉 `tasks_list` 与 `brain_read` 的重复拉取、全量重水合与同步扫盘热点。

## 2. 覆盖范围

| 模块 / 热点                | 治理内容                                                                                                                                                                                                                                                                                                                   |
| :------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **C4 宿主分页与快照**      | 新增 `server/host-snapshot-service.ts`，收拢 9+ 处 `workspaces.list` / `agents.list` 翻页与单页调用，统一 `limit <= 200`、双字段 `pageInfo` 规范化、`seenCursors` 防环、共享 `2s` TTL + single-flight 快照；移除 `BotGraphService` 对 `BotTaskService` 实时缓存的穿透。                                                    |
| **`brain_read` 慢请求**    | `reconcileArchivedThreads` 切到共享实时快照，将缺失 Agent 的 `ref().refresh()` 兜底探活从同步读路径解耦为按 `botId` 节流（`30s` 冷却）的有界后台探测；给宿主 Skills、归档记忆与知识库目录扫描补 mtime/stat 级缓存；给 `bots.brain_read` 接入按 `(botId, actorMemberId)` 分桶的 `2s` 读缓存与精准失效。                     |
| **`tasks_list` 慢请求**    | `listTasksForMember` 共享单次请求内 `hydrationCtx`（复用 `treeProgressCache`、注册表快照与已水合记录），消除无条件 3 次水合与重复出站收集；`BotMemoryStore` 补 `getBotDispatchesByIds` / `getDelegationsByIds` 批量查询与 2 个幂等部分索引（维持 `user_version = 16`）；为派生 `counts` 增加作用域缓存并收窄钩子失效范围。 |
| **Wave 0 `#139` 过渡替换** | 分阶段将 `server/rpc-read-cache.ts` 的重型外层兜底替换为精准底层快照缓存与窄分桶失效，避免一次性大爆炸切换。                                                                                                                                                                                                               |

## 3. 依赖与合入顺序

- **前置基线**：依赖 `main @ edde358`（含 Wave 0 `#138`、`#139`、`#140` 与 `#141`；`bots.sqlite` 当前 `user_version = 16`）。
- **与 Wave 0 `#139` 的关系**：PR-1 期间保留 `server/rpc-read-cache.ts` 共存；PR-2 与 PR-3 落地底层快照/stat/counts 缓存后收窄其失效粒度；PR-4 确认线上慢请求指标达标后再将 `rpc-read-cache.ts` 收敛为轻量复合 RPC 合并层或移除冗余 `bots.tasks_list` 外层桶。
- **与 Wave 1 Group 2 / Group 3 的排期关系**：
  - Group 1 的 PR-1（`HostSnapshotService`）应**最先合入**，作为全仓统一宿主读基座，减少后续改动对 `index.server.ts` 与 `bot-task-service.ts` 的二次改造。
  - PR-1 至 PR-3 触及热点文件 `index.server.ts`、`server/bot-task-service.ts`、`server/bot-runtime.ts`、`server/bot-tools.ts`，需与 Group 2 / Group 3 串行合入或在 PR 边界明确rebase，避免并发改同一批文件引发冲突（详见 `design.md` §5）。

## 4. 不做清单

- **不改客户端协议与 UI 代码**：不修改 `client/`、`index.client.tsx`、`shared/bot-contracts.ts` 的 RPC 名称、入参、出参结构，不新增客户端 UI 贡献点。
- **不改 `bots.sqlite` 表结构与版本号**：不新增表或列，不升级 `BOT_MEMORY_SCHEMA_VERSION`（保持 `16`）；只允许在 PR-3 按需追加幂等 `CREATE INDEX IF NOT EXISTS` 二级索引。
- **不触碰 Provider 快照路径**：不读取或封装 `providers.snapshot().entries`，继续完全由 `shared/bot-model-picker.ts` 的 `readProviderCatalogFromApi` / `extractProviderSnapshotEntries` 处理。
- **不做跨宿主机联邦缓存或持久化磁盘缓存**：`HostSnapshotService` 与读路径缓存仅限单宿主机进程内内存，daemon 重启自然清空。
- **不修改 `package.json` 版本号、宿主机配置或线上 `bots.sqlite`**。
- **不改 `bot_trigger_runs` 只写审计语义**（OPS 核查备注，非真卡死）：当前 38 条 `queued/NULL` 实为 `recordTriggerAudit()`（`server/bot-delegation.ts:684-704`）固定写 `status="queued"` 的只写触发审计（31 条 `delegation` + 7 条 `task_reconcile`/`dispatch` 事件）；2 条 `ci-watch` `queued/queued` 为同 `dedicated` Agent 重叠触发 FIFO 滞后。后续可另立轻量任务区分「只写审计行」与「需结算运行态」避免看板误报，本组不扩编码范围。
