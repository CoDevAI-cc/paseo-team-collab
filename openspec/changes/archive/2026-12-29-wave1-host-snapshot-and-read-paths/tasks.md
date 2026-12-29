# 任务清单：Wave 1 Group 1（C4 宿主快照 + 慢请求热点）

## PR-1（推荐首个编码 PR）：`HostSnapshotService` 与全仓 C4 翻页收拢

- [x] 新增 `server/host-snapshot-service.ts`：实现 `normalizeHostPageInfo`、`paginateHostList`（`limit <= 200`、双字段规范化、`seenCursors` 防环、`complete`/`truncatedReason`）、`HostSnapshotService`（`2s` TTL + single-flight + generation 守卫 + 失败不负缓存）及域投影函数（`toLiveAgentMeta`、`toLiveAgentState`、`toSweepLiveAgentInfo`、`toActiveAgentSnapshot`）；严禁触碰 `providers.snapshot()`。（`#143`）
- [x] 在 `index.server.ts` 实例化并注入单一 `hostSnapshotService`：替换 `listAllWorkspaces`（`338-371`），在宿主 `agent.*` / `workspace.*` 生命周期钩子中按资源粒度调用 `invalidateAgents()` / `invalidateWorkspaces()`，在插件销毁时 `dispose()`。（`#143`）
- [x] 将 `BotTaskService`（`server/bot-task-service.ts:2046-2235`）、`BotRuntime`（`server/bot-runtime.ts:2595-2750`）与 `BotGraphService`（`server/bot-graph-service.ts:230-289, 602, 2250`）切到 `hostSnapshotService`，删除 `BotTaskService` 私有 `liveAgentCache` 字段及 `fetchLiveAgentsSnapshotForGraph` 穿透方法。（`#143`）
- [ ] 将剩余宿主翻页与单页漏扫点迁入 `hostSnapshotService` / `paginateHostList`：`server/cross-host-handoff.ts`（`532-652`，修复扁平传参）、`server/triage-monitor.ts`（`363-419`，修复 `listActiveAgents` 单页截断）、`server/naming-manager.ts`（`816-829, 2297-2348`）、`server/bot-tools.ts`（`1696-1744, 1779-1827, 3794-3836`）、`server/bot-delegation.ts`（`4651-4709`）、`server/bot-sweep-helpers.ts`（`94-141`）及 `server/attribution-guard.ts`（`2456, 2905`）。 — 说明：除 `server/attribution-guard.ts` 外其余 6 个模块均已在 `#143` 迁移；`server/attribution-guard.ts:1442` 仍直接调用 `paseo.agents.list()`（`tests/host-snapshot-service.test.ts:669` 保留临时 allowlist），待后续独立 PR 收口。
- [x] 新增 `tests/host-snapshot-service.test.ts`（覆盖双字段分页、自环与多步游标环、`limit > 200` 钳制、`maxPages` fail-closed、`2s` TTL + single-flight、失效竞态、异常不负缓存、全仓无残留手写翻页循环守卫），并运行 `npm run test:agent -- tests/host-snapshot-service.test.ts tests/bot-graph.test.ts tests/server-entry.test.ts tests/paseo-runtime-invariants.test.ts` 与 `npm run check:agent`。（`#143`；静态守卫暂保留 `server/attribution-guard.ts` allowlist）

## PR-2：`team_collab.bots.brain_read.request` 慢请求治理

- [x] 改造 `server/bot-runtime.ts` 的 `reconcileArchivedThreads`：支持 `mode?: "sync" | "throttled_background"`（默认 `"sync"` 兼容既有单测），`index.server.ts` 的 `teamCollabBotsBrainReadRpc` 传入 `"throttled_background"`——同步阶段仅检查共享 `HostAgentsSnapshot` 的 `archivedAt`，失联线程 `agents.ref().refresh()` 下沉为按 `botId` 节流（`30s` 冷却 + single-flight + 每批 `<= 5` + 并发 `<= 3` + 单探 `3s` 超时）的后台探测，并在发生状态翻转时精准失效大脑缓存。（`#145`）
- [x] 在 `server/bot-skills.ts` 为 `discoverHostSkills` 增加 `10s` TTL + 根目录 `mtimeMs` 缓存与 `invalidateHostSkillsCache()` 导出；在 `server/bot-store.ts` 为 `listArchiveMemories` 与 `listKnowledgeInDir` 增加按路径 `(mtimeMs, size)` 校验的摘要缓存，未变更文件跳过 `fs.readFileSync`。（`#145`）
- [x] 在 `server/rpc-read-cache.ts` 与 `index.server.ts` 增加 `"bots.brain_read"` 桶（`2s` TTL + single-flight，键为 `{ botId, actorMemberId }`），仅在 bot/brain/memory/knowledge/skill/evolution/thread 写操作时失效。（`#145`）
- [x] 补齐回归单测（`tests/bots-runtime.test.ts`、`tests/rpc-read-cache.test.ts` 及新增磁盘 stat 缓存单测：验证 N-bot 并发 `brain_read` 仅触发 `1` 次 `agents.list`、模拟桌面端直连 + relay 重连并发突发扇出无雪崩、读路径不阻塞 `ref().refresh()`、未变更文件二次读取 `0` 次 `readFileSync`），运行 `npm run check:agent`。（`#145`，含 `tests/brain-read-cache.test.ts`）

## PR-3：`team_collab.bots.tasks_list.request` 慢请求治理

- [x] 在 `server/bot-memory.ts` 新增批量查询 `getBotDispatchesByIds`、`getDelegationsByIds`、`listTasks` 的 `requesterIds` 数组过滤与精简跨 Bot 委派任务 ID 查询，并在初始化路径幂等追加 `idx_bot_task_links_exec_task` 与 `idx_bot_task_events_progress_note`（保持 `BOT_MEMORY_SCHEMA_VERSION = 16`）。（`#147` 合入时保持 `16`；后续 `#149` 因 `bot_dispatches` 回调重试列升至 `17`）
- [x] 在 `server/bot-task-service.ts` 引入请求级 `TaskHydrationContext`（共享 `treeProgressCache`、单次 `botStore.listBots()`、复用已水合记录），消除 `listTasksForMember` 无条件 3 次水合与重复出站收集，并用批量查询替换 `hydrateTaskRecords` / `hydrateProgressForTree` 中的 N+1 循环。（`#147`）
- [x] 在 `server/bot-task-service.ts` 为派生 `BotTaskListCounts` 增加 `(sortedVisibleBotIds, liveSnapshotVersion, taskWriteGen)` 作用域缓存（`2s` TTL + single-flight）；在 `index.server.ts` 将 `"bots.tasks_list"` 从无关生命周期钩子（`bots.mark_read`、未关联任务的普通 Agent 事件）的 `ALL_READ_CACHE_BUCKETS` 清空名单中移除。（`#147`、`#148`）
- [x] 补齐回归单测（验证翻页/切筛选复用派生 `counts` 与快照、23+ 并发混合入参突发场景无重复全量水合、50 任务多链路水合无 N+1、索引幂等创建且 `PRAGMA user_version === 16`、客户端契约零变更），运行 `npm run check:agent`。（`#147`、`#148`，含 `tests/tasks-list-hardening.test.ts`）

## PR-4（按线上 24h 观测决定）：收敛 Wave 0 `#139` `rpc-read-cache.ts`

- [ ] 采集 PR-1~PR-3 重载上线后 24h（含轮转日志）的 `tasks_list` / `brain_read` 慢请求次数与 P95 耗时，对照 Wave 0 全量基线（`tasks_list` 495 次 / p95 `2,444ms` / 峰值 116 次/min；`brain_read` 221 次 / p95 `2,326ms` / 峰值 38 次/min；稳态窗口 `09:18Z–09:44Z` 为 `0` 次）核对验收目标（稳态保持 `0` 次；24h 累计 `tasks_list <= 5` 次且无单分钟 `> 5` 次尖峰、`brain_read <= 3` 次且无单分钟 `> 3` 次尖峰）。 — 说明：本归档 PR 仅基于仓库提交与源码核验，未采集或附带线上 24h 轮转日志观测报告，待运维观测补齐。
- [x] 若内层 `HostSnapshotService` + `counts` 缓存已达标，收敛 `server/rpc-read-cache.ts` 移除冗余 `bots.tasks_list` 外层桶与粗粒度 `ALL_READ_CACHE_BUCKETS` 全清，更新 `tests/rpc-read-cache.test.ts` 并运行 `npm run check:agent`。（`#148`）

## 后续观测备注（不扩本组编码范围）

- `bot_trigger_runs` 中 38 条 `queued/NULL` 实为 `recordTriggerAudit()`（`server/bot-delegation.ts:684-704`）固定写入 `status="queued"` 的只写审计行（31 条 `delegation` + 7 条 `task_reconcile`/`dispatch` 事件），2 条 `ci-watch` `queued/queued` 为同 `dedicated` Agent 重叠触发 FIFO 滞后，均非真卡死；后续可另立小任务区分「只写审计行」与「需结算运行态」避免看板误报。
