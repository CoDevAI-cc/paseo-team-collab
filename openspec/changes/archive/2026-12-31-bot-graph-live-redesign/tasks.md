# 任务清单

## 一期 PR 1：契约、实时裁剪、截断、缓存与预留字段（已完成）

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

## 一期 PR 4：性能收敛与一期收口

- [x] 汇总 `hostSnapshotMs` / `sqlMs` / `hydrateMs` / `layoutMs` 与 `daemon.log` 实测数据，收敛真实瓶颈（消除 `hydrateTaskRecords`/`hydrateProgressForTree`/`BotGraphService` N+1 查询，补齐 `getTopology` 权限隔离 inflight 去重；未改动 UI 与 SQLite schema）。
- [x] 完成一期验收并记录 `EXPLAIN QUERY PLAN` 索引建议；因二期/三期任务与规格仍在同一 change 目录，暂缓执行 `openspec archive`，待二/三期拆出或收口后统一归档。

## 纠偏 PR-A：终稿硬门禁、`live` 真裁剪与角标元数据（已完成）

- [x] 更新 `openspec/changes/bot-graph-live-redesign/` 终稿规范（P0–P4 分级、5 业务阶段、四向角标语法、可机验红线与 PR-B/PR-C 边界；不归档）。
- [x] 在 `shared/bot-graph-model.ts` 新增向后兼容可选字段：`upcomingSchedules`、`outgoingSummary`、`hiddenSummary` 及裸 ID / 裸工作区正则常量。
- [x] 在 `server/bot-memory.ts` 新增轻量只读触发键聚合查询（不扫 30d `trigger_runs` 明细行），在 `server/bot-graph-service.ts` 实现 `mode === "live"` 下 `triggers: []`、空工作区与裸 `wks_*` 丢弃、悬空边清理及隐私安全的角标元数据与 `hiddenSummary`。
- [x] 在 `preview/showcase.ts` 新增脱敏 `density=prod` 生产密度夹具（5 Bot / 20 触发器 / 13 工作区 / `Runs 24/24` vs `Tasks 12/15`）。
- [x] 新增只读回放校验脚本 `scripts/verify-bot-graph-live-replay.mjs`（仅复制临时目录只读校验，退出自动清理）。
- [x] 补齐红线与私有隔离负例单测，通过 `openspec validate` 与全量门禁链。

## 纠偏 PR-B：UI 壳层重排与真实快照并排复核（独立 PR）

- [x] 顶栏严格收口 `<= 2` 行，按 P0–P4 分区与 5 业务阶段重排视图，区分 `Runs` 与 `Tasks`。
- [x] 渲染四向角标（左上定时、右上状态、右下派活/产出、左下 30d 历史默认隐藏）及底栏 `hiddenSummary` 透明提示。
- [x] 使用 `density=prod` 与真实快照并排视觉复核通过（`visual-verdict` 95/100 PASS，DOM 硬红线全过，390×844 无根溢出）。

## 纠偏 PR-C：SQLite `trigger_name` 快照迁表（独立可选后续未做项，不影响本次归档）

- [ ] （独立可选后续未做项，不影响本次归档）为 `bot_trigger_runs` 新增 `trigger_name` 快照列与迁表逻辑，解决`定时与触发` / `历史与归档`中的历史 `sch *` 哈希名。 — 说明：未在本轮实施，保留为独立可选后续未做项，不阻断 `bot-graph-live-redesign` 归档（PR #196/#197/#198/#199/#200 均不含此迁表）。

## 二期 PR 2-1：组织形态推断、整链追踪与角色正则清理（已完成，PR #196）

- [x] 更新 `openspec/changes/bot-graph-live-redesign/` 4 件套，锁定二期 PR 2-1/2-2、三期细则、CMO 术语表（`Flow Graph / Virtual Office`、`Solo / Flat / Hub / Hybrid`、`Private Room`、`Share busy status`）及 `office.sharePresenceSummary` 挂载于 `TeamBotsSettingsSchema`（`shared/bots.ts`）。
- [x] 新增 `shared/bot-graph-archetype.ts`（`inferOrgArchetype`、`isStructuredCoordinatorCandidate`、`traceConnectedChain`），零硬编码名称/角色正则，并在 `shared/bot-graph-model.ts` 轻量重导出。
- [x] 清理 `client/bot-graph-live-model.ts` 中 `isCoordinatorBotCandidate` 的旧硬编码角色正则，改用 `isStructuredCoordinatorCandidate`。
- [x] 新增 `tests/bot-graph-archetype.test.ts` 覆盖 4 类形态、有环/自环、多跳整链追踪、截断、悬空边、旧正则回归与源码零硬编码扫描，通过相关单测与校验门禁。

## 二期 PR 2-2：`指示图 / Flow Graph` 视图（已完成，PR #197）

- [x] 在 `client/` 接入 `inferOrgArchetype` 与 `traceConnectedChain`，实现协作流向、整链高亮与 `viewMode: "indicator"` 子视图切换。
- [x] 完成 `preview/` 夹具补充与深浅色/窄宽视图视觉复核。

## 三期：2.5D `数字办公室 / Virtual Office` 与配置入口（已完成 PR 3-1 #198 / PR 3-2 #199 / PR 3-3 #200）

- [x] 实现 Web-only 通用化 2.5D 数字办公室（参数化布局、4 类组织形态 `独立助手 / Solo`、`扁平直管 / Flat`、`星型总管 / Hub`、`混合团队 / Hybrid`、`>6` 溢出折叠）。
- [x] 在 `TeamBotsSettingsSchema`（`shared/bots.ts`，避开 `shared/settings.ts`）落地 `office.sharePresenceSummary`（默认 `true`，管理员可关闭，开关文案`共享忙碌状态 / Share busy status`）。
- [x] 落地同 Host/Env 默认开启的`闭门办公 / Private Room`磨砂占位汇总（前端不可点进抽屉；跨 Host/Env 不透出）与配置入口（`officeRoom`、`roleLabel`）。
