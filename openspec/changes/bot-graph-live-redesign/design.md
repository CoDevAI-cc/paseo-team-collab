# 技术设计：协作图实时态势重构与数字办公室演进

## 1. 契约兼容性与权限边界

- `team_collab.bots.topology.request` 继续使用 `definePermittedRpc` 且保持 `permissions: ["workspace.read"]`。
- 新增可选输入参数：
  - `mode?: "live" | "full" | "triggers" | "archived" | "history_30d"`：省略时默认为 `"full"`，保持旧调用方与测试向后兼容。
  - `includeHidden?: boolean`：省略时默认为 `false`，过滤 `bot.hidden === true` 的 Bot，且仍将 hidden Bot 放入 `collectInvisibleAgentIds` 的排除集，防止其私有线程、子 Agent、工作区或关联边泄漏。
- 不改变 `canMemberViewBotRecord` 与 `canViewTopologyTask` 任何规则。二/三期预留字段（`ownerMemberId`、`isPrimaryPersonalBot`、`allowedDelegateBotIds`、`hostName`、`roomKey`）仅针对通过可见性过滤的 Bot 节点返回；其中 `allowedDelegateBotIds` 额外按 `visibleBotIdSet` 过滤，严禁暴露不可见的私有目标 Bot ID。

## 2. 查询模式裁剪策略（`server/bot-graph-service.ts`）

| 模式           | `includeHistory30d` 生效值 | 任务/流水/触发器裁剪规则                                                                                                                                                                                                                                                                                                                                                                                                                       |
| :------------- | :------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `full`（默认） | 跟随入参                   | 保留既有全量查询与构图行为                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `live`         | 强制 `false`               | 仅保留活跃任务（`pending`/`in_progress`/`waiting`/`blocked`）与待确认/待复核漂移任务；**跳过 30d `trigger_runs` 明细扫描并返回 `triggers: []`**（改用轻量聚合统计 `hiddenSummary.omittedTriggers`）；跳过 `taskEvents` SQL 查询与纯归档 Agent 节点；仅保留 `running` 派发；**`workspaceGroups` 仅保留有活跃/等待/阻塞/待收口代理或命中聚焦根任务且具备有效元数据的项，丢弃空工作区与裸 `wks_*`，并同步清理所有悬空 `workspace` 与 `agent` 边** |
| `triggers`     | 跟随入参（默认 `false`）   | 保留全部 `schedule` 与 `eventSubscription`（含停用与 0 运行项，如实透出 `enabled`）及有近期运行记录的触发器和关联任务/线程；跳过 `taskEvents` 查询与归档 Agent 分组                                                                                                                                                                                                                                                                            |
| `archived`     | 强制 `true`                | 聚焦已归档 Agent 分组与非活跃/终态历史任务；过滤 `0 runs` 且无活跃任务的静态触发器定义                                                                                                                                                                                                                                                                                                                                                         |
| `history_30d`  | 强制 `true`                | 保留 30 天窗口内完整历史边与流水                                                                                                                                                                                                                                                                                                                                                                                                               |

所有模式下，`memberNodes`、`botNodes` 与 `rootTaskChoices` 均只从当前模式与权限过滤后的可见集合聚合，避免数据越权或前后口径不一致。

## 2.1 纠偏 PR-A：终稿红线与四向角标元数据

- **P0–P4 分级与 5 业务阶段**：前端（PR-B）按 P0（待我处理）→ P1（根任务进展）→ P2（协作与执行）→ P3（定时与触发 Tab）→ P4（历史与归档 Tab）展示；任务统一映射为`待确认` / `进行中` / `待验收` / `已阻塞` / `已完成`，不再将 `Runs 24/24` 混作任务完成度。
- **四向角标向后兼容字段**（均为可选，零破坏 `client/`）：
  - Bot 节点 `upcomingSchedules?: Array<{ id, label, nextRunAt, scheduleSummary }>`（左上角标）：仅包含 `enabled === true`、`kind` 为 `cron` 或 `interval`、且可通过 `computeScheduleNextRunAt` 算出未来 `nextRunAt`（`> nowMs`）的定时任务；排除已删除、禁用、`task_reconcile`、`guardrail:*`、无时间事件及无法算出未来时间的项；过滤 `id` / `label` / `scheduleSummary` 命中 `/^sch [0-9a-f]{6,}|^task_reconcile|^guardrail:/` 的裸 ID；按 `nextRunAt` 升序排列。
  - Bot / Workspace 节点 `outgoingSummary?: { label?, workspaceCount?, agentCount?, blockedCount? }`（右下角标）：仅基于当前 viewer 可见的保留工作区、活跃代理与活跃阻塞任务聚合。
  - Payload `hiddenSummary?: { omittedTriggers: number; omittedEmptyWorkspaces: number; omittedIdleBots: number }`：
    - `omittedTriggers`：在 `mode === "live"` 下通过轻量 SQL `DISTINCT` 聚合（不扫 30d 明细行）叠加可见 Bot 已启用 `schedules` / `eventSubscriptions` 与可见任务关联的 `sourceScheduleId` 去重计数，并严格过滤不可见 Bot 与关联不可见任务的运行记录；非 `live` 模式为 `0`。
    - `omittedEmptyWorkspaces`：在 `mode === "live"` 下被裁剪掉的可见空工作区与裸 `wks_*` 分组数量（不含不可见 Bot 归属工作区）；非 `live` 模式为 `0`。
    - `omittedIdleBots`：在当前可见 `bots[]` 中满足 `status === "idle"`、`needsReplyThreadCount === 0`、`waitingPermissionCount === 0`、`activeTaskCount === 0` 且在保留的 `workspaceGroups` 中无任何归属代理的“完全静默” Bot 数量；PR-A 不改变 `bots[]` 返回可见性契约，供 PR-B 底栏默认折叠展示。
- **隐私与权限硬隔离**：`upcomingSchedules`、`outgoingSummary`、`hiddenSummary` 三个计数与明细均仅基于当前 viewer 有权查看的 Bot / 触发器 / 工作区 / 任务计算，不得通过内容或计数差值泄露他人私有 Bot。
- **可机验红线（`mode: "live"`）**：
  - `triggers.length === 0`
  - 空工作区与裸 `wks_*` `=== 0`（无悬空 `workspace` / `agent` 边）
  - 裸 ID 正则 `/^sch [0-9a-f]{6,}|^task_reconcile|^guardrail:/` 命中 `=== 0`
  - PR-B 交付红线：顶栏 `<= 2` 行，且须对照真实快照图并排复核。
- **PR-A / PR-B / PR-C 边界**：PR-A 不改 `client/` 布局与 UI 组件、不改 SQLite schema；PR-B 落地 UI 与视觉复核；PR-C 执行 `trigger_name` 快照迁表。

## 3. 待回复双口径

- 保留 `BotGraphMemberLifecycleSummary.needsReplyBots`（口径不变：`bot.status === "needs_input"` 的 Bot 数量）。
- 在 `BotGraphMemberLifecycleSummary` 与 `BotGraphTopologyPayload` 顶层新增可选字段：
  - `needsReplyBotCount`：待回复 Bot 数量，与 `needsReplyBots` 口径完全一致（同一 Bot 多条待回复线程仅计 1）。
  - `needsReplyThreadCount`：可见活跃线程中 `needsReply === true` 的线程总数（同一 Bot 存在 2 条待回复线程时计 2，且即便该 Bot 因另一线程 `running` 而整体状态为 `running` 也会计入）。

## 4. 截断上限与准确探测

| 查询项        | PR 1 业务上限                                         | SQL 探测方式                                                                                                                                   |
| :------------ | :---------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks`       | `500`                                                 | 拉取 `500` 条；若刚好返回 `500` 条，执行轻量 `EXISTS (... LIMIT 1 OFFSET 500)` 探测 `truncated.tasks`                                          |
| `dispatches`  | `200`                                                 | 传 `limit + 1`（`201`）并切片至 `200`                                                                                                          |
| `delegations` | `200`                                                 | 传 `limit + 1`（`201`）并切片至 `200`                                                                                                          |
| `triggerRuns` | `500`（原 `150` 且被 `bot-memory.ts` 硬钳制至 `100`） | 放宽 `listRecentTriggerRunsForBots` 上限至 `500`；若刚好返回 `500` 条，执行轻量 `EXISTS (... LIMIT 1 OFFSET 500)` 探测 `truncated.triggerRuns` |
| `taskEvents`  | `300`                                                 | 传 `limit + 1`（`301`）并切片至 `300`                                                                                                          |

- `mode: "live"` 与 `mode: "triggers"` 跳过 `taskEvents` 查询时，`truncated.taskEvents` 如实为 `false`。
- 其余模式下所有 `truncated.*` 字段如实反映数据库是否还有超出上限的记录，避免谎报未截断。

## 5. 工作区可读标签与触发器结构化

- 工作区节点新增可选 `projectName: string | null`（优先 `projectDisplayName`，其次 `path.basename(projectRootPath)`）与 `displayLabel: string`：
  - 同时有 `projectName`（或 `name`）和 `branch` 时生成 `<repo> / <branch>`；
  - 缺 `branch` 时退化为 `<repo>`，缺 `projectName` 时退化为 `name` 或 `workspaceId`；
  - 当不同 `workspaceId` 的基础 `displayLabel` 撞名时，统一追加短 ID（如 ` · <shortId>`）确保可读且可区分。
- 触发器节点保留兼容 `label`，新增可选结构化字段：
  - `triggerId`、`botId`、`botName`、`sourceKind`（`"schedule" | "event" | "task_reconcile"`）、`name`、`schedule`（如 cron 表达式或 `every <N>m` 紧凑表达）、`enabled`、`status`（`"active" | "idle" | "warning" | "paused"`）、`lastRunAt`、`lastRunStatus`、`runs`（与 `recentRunCount` 一致）。
  - 避免后续前端依赖 `(${botTag})` 或英文硬编码前缀拼接做解析。

## 6. 预留字段与隐私占位边界（二/三期）

- `deriveBotRoomKey(bot)` 确定性派生规则：
  - 若 `teamSlug` 非空 -> `team:<slug.toLowerCase()>`
  - 否则若 `ownerMemberId` 非空 -> `member:<id.toLowerCase()>`
  - 否则 -> `scope === "team" ? "team:default" : "member:unknown"`
- `BotGraphTopologyPayload` 新增可选 `hostName` 与 `viewMode?: "indicator" | "office"`（预留枚举，不影响现有 `BotGraphViewModeSchema = "topology" | "task_flow"`）。
- `BotGraphOfficePresenceSummarySchema` 仅在契约层定义 `{ roomKey, memberDisplayName, activeCount, blockedCount, hasPendingReply }`，用于三期同 Host/Env 默认开启（`office.sharePresenceSummary` 默认 `true`，支持管理员关闭）的`闭门办公 / Private Room`磨砂占位汇总；开关文案固定为`共享忙碌状态 / Share busy status`；跨 Host/Env 不透出，前端不可点进抽屉。PR 1 运行时不生成或下发他人私有 Bot 的占位汇总。
- 三期将 `office.sharePresenceSummary`（默认 `true`）挂载在 `TeamBotsSettingsSchema`（`shared/bots.ts`），避开 `shared/settings.ts`，并同期设计落地数字办公室配置入口（`officeRoom`、`roleLabel`、`office.sharePresenceSummary`）。

## 6.1 二期 PR 2-1：纯数据驱动组织形态推断与整链追踪（`shared/bot-graph-archetype.ts`）

- **零循环依赖与零硬编码**：使用最小结构化输入接口（兼容 `BotGraphTopologyBotNode` 与 `BotGraphTopologyEdge`），由 `shared/bot-graph-model.ts` 仅做轻量重导出；严禁在代码与注释中出现真实成员名、主机名、Bot ID 或旧硬编码角色名正则。
- **4 类组织形态推断（`inferOrgArchetype`）**：
  - 底层枚举 `"single" | "flat" | "hub_spoke" | "hybrid"`，对应文案 `独立助手 / Solo`、`扁平直管 / Flat`、`星型总管 / Hub`、`混合团队 / Hybrid`。
  - 忽略隐藏 Bot（`hidden === true`）、自环边（`fromNodeKey === toNodeKey`）、非活跃历史层边（`layer === "history_30d"`）及非 bot→bot 协作边（仅保留 `delegation`、`cross_bot_task`、`bot_bot_active`）。
  - 判定顺序：可见非隐藏 Bot `<= 1` → `"single"`；混合 `personal`+`team`（或多 scope）、多 `ownerMemberId`、多 `teamSlug` → `"hybrid"`；无 bot→bot 协作边 → `"flat"`；唯一中心节点（优先取 `isPrimaryPersonalBot === true`，无主个人 Bot 时按真实 `delegation` 出度 `>= 1` 推断；若存在额外 `delegation` 中心则视为多中心）且无横向边/环 → `"hub_spoke"`；其余多中心、无中心横向协作、横向边或有向环 → `"hybrid"`。
- **结构化中心候选判断（`isStructuredCoordinatorCandidate`）**：仅依据 `isPrimaryPersonalBot === true` 或向其他可见 Bot 存在活跃 `delegation` / `cross_bot_task` / `bot_bot_active` 出边。`client/bot-graph-live-model.ts` 移除旧名称正则并直接复用此函数。
- **有界双向 BFS 整链追踪（`traceConnectedChain`）**：支持从 `nodeKey` 或 `edgeKey` / `edgeId` 启动，沿反向边（上游）与正向边（下游）同时做带 `visited` 防环的 FIFO 层序 BFS；忽略自环、重复边与悬空边，支持 `allowedEdgeKinds`；默认 `maxDepth = 16`、`maxNodes = 200` 并返回 `truncated: boolean`；全部输出节点/边数组按代码单元字典序确定性排序。

## 6.2 二期 PR 2-2 与三期分工

- **PR 2-2（`指示图 / Flow Graph`）**：在 `client/` 接入 `inferOrgArchetype` 与 `traceConnectedChain`，提供节点/边整链高亮、组织形态标识与 `viewMode: "indicator"` 子视图切换，并补齐预览快照复核。
- **三期（`数字办公室 / Virtual Office`）**：Web-only 2.5D 视图（`viewMode: "office"`），基于 4 类组织形态做参数化布局与 `>6` 溢出折叠；在 `TeamBotsSettingsSchema`（`shared/bots.ts`）落地 `office.sharePresenceSummary`（默认 `true`，`.catch(true).default(true)`，不升 settings `version`，不改 `shared/settings.ts`），并渲染`闭门办公 / Private Room`占位与`共享忙碌状态 / Share busy status`开关。

## 7. 头像进程内缓存（`server/bot-store.ts`）

- 维护 `Map<string, { filePath: string | null; mtimeMs: number; size: number; dataUri: string | null }>`，键为 `botId`，容量上限 `256`（超限淘汰最旧插入项）。
- 每次调用先用轻量 `fs.statSync` 探测 `AVATAR_EXT_CANDIDATES` 命中的 `filePath`、`mtimeMs` 与 `size`：
  - 若缓存命中且三者完全一致，直接返回 `dataUri`（包含文件不存在时的 `null` 负缓存）；
  - 若 `filePath`、`mtimeMs` 或 `size` 任一变化，重新读盘校验并更新缓存。
- `saveAvatarDataUri`（写入/清除）与 `deleteBotDir` 同步执行 `avatarDataUriCache.delete(botId)`，确保无陈旧脏数据。

## 8. 分段耗时日志

- `getTopology` 采集 4 个非负整数毫秒字段：`hostSnapshotMs`、`sqlMs`、`hydrateMs`、`layoutMs`。
- 日志走仓内现有 `console.debug` 前缀风格（`[TeamCollab][BotGraph] topology ...`），只记录 `hostId`、`mode`、`includeHidden`、`bots`、`edges` 与 4 段耗时，不输出任务标题、Prompt 或成员私密内容。
- `BotGraphServiceOptions` 支持可选 `onTiming?: (timing: BotGraphTopologyTiming) => void` 回调供单测与 PR 4 基准采集直接读取。
