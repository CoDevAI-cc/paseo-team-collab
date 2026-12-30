# 任务清单

## 一期 PR 1：契约、实时裁剪、截断、缓存与预留字段（本阶段）

- [x] 新增 `openspec/changes/bot-graph-live-redesign/` 4 件套（`proposal.md`、`design.md`、`tasks.md`、`specs/bot-graph-live/spec.md`），锁定 `@jerry` 3 条拍板。
- [x] 在 `shared/bot-graph-model.ts` 与 `shared/bot-contracts.ts` 增量扩展 `mode`、`includeHidden`、`needsReplyBotCount`/`needsReplyThreadCount`、`truncated`、工作区 `projectName`/`displayLabel`、触发器结构化字段、二/三期预留字段及 `BotGraphOfficePresenceSummarySchema`（保持 `permissions: ["workspace.read"]` 不变）。
- [x] 在 `server/bot-memory.ts` 放宽 `listRecentTriggerRunsForBots` 上限至 `500`，并补齐 500 阈值轻量 `hasMore` 探测方法。
- [x] 在 `server/bot-store.ts` 为 `readAvatarDataUri` 增加校验 `filePath` + `mtimeMs` + `size` 的进程内缓存及写入/删除失效逻辑。
- [x] 在 `server/bot-graph-service.ts` 与 `index.server.ts` 实现 `mode`/`includeHidden` 裁剪、参数透传、准确 `truncated`、工作区标签与重名短 ID 兜底、触发器结构化、预留字段安全过滤及分段耗时日志。
- [x] 扩展 `tests/bot-graph-service.test.ts` 与 `tests/bot-graph-model.test.ts` 覆盖私有隔离负例、`live`/`full`/`triggers`/`archived`/`history_30d`、`includeHidden`、双口径计数、截断探针、工作区标签、触发器结构化、`roomKey` 派生、头像缓存失效与耗时日志。
- [x] 通过 `openspec validate bot-graph-live-redesign` 及全量门禁链。

## 一期 PR 2：`实时态势`首屏与折叠聚合边

- [x] 新增`实时态势`首屏布局，默认请求 `mode: "live"`。
- [x] 支持折叠聚合边、待回复 Bot/线程双口径展示与 `truncated` 提示条。
- [x] 完成 `npm run preview:verify` 窄侧栏与工作台深浅色视觉回归。

## 一期 PR 3：独立 Tab 拆分与`任务链路`收口

- [x] 拆出`定时与触发`（`mode: "triggers"`）与`历史与归档`（`mode: "archived"` / `"history_30d"`）独立 Tab。
- [x] 基于触发器结构化字段去除前端硬编码英文拼接，并收口`任务链路`入口。

## 一期 PR 4：性能收敛与一期收口（本阶段）

- [x] 汇总 `hostSnapshotMs` / `sqlMs` / `hydrateMs` / `layoutMs` 与 `daemon.log` 实测数据，收敛真实瓶颈（消除 `hydrateTaskRecords`/`hydrateProgressForTree`/`BotGraphService` N+1 查询，补齐 `getTopology` 权限隔离 inflight 去重；未改动 UI 与 SQLite schema）。
- [x] 完成一期验收并记录 `EXPLAIN QUERY PLAN` 索引建议；因二期/三期任务与规格仍在同一 change 目录，暂缓执行 `openspec archive`，待二/三期拆出或收口后统一归档。

## 二期：`指示图`视图（独立规划）

- [ ] 实现协作流向与指示关系增强视图（`viewMode: "indicator"`），作为默认图形子视图。

## 三期：2.5D `数字办公室`与配置入口（独立规划）

- [ ] 实现 Web-only 通用化 2.5D 数字办公室（参数化布局、4 类组织形态、`>6` 溢出折叠）。
- [ ] 落地同 Host/Env 默认开启的磨砂占位汇总（`office.sharePresenceSummary` 默认 `true`，保留管理员关闭开关；前端不可点进抽屉；跨 Host/Env 不透出）。
- [ ] 同期落地数字办公室配置入口（`officeRoom`、`roleLabel`、`sharePresenceSummary` 开关等）。
