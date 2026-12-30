# 技术设计：协作图实时态势重构与数字办公室演进

## 1. 契约兼容性与权限边界

- `team_collab.bots.topology.request` 继续使用 `definePermittedRpc` 且保持 `permissions: ["workspace.read"]`。
- 新增可选输入参数：
  - `mode?: "live" | "full" | "triggers" | "archived" | "history_30d"`：省略时默认为 `"full"`，保持旧调用方与测试向后兼容。
  - `includeHidden?: boolean`：省略时默认为 `false`，过滤 `bot.hidden === true` 的 Bot，且仍将 hidden Bot 放入 `collectInvisibleAgentIds` 的排除集，防止其私有线程、子 Agent、工作区或关联边泄漏。
- 不改变 `canMemberViewBotRecord` 与 `canViewTopologyTask` 任何规则。二/三期预留字段（`ownerMemberId`、`isPrimaryPersonalBot`、`allowedDelegateBotIds`、`hostName`、`roomKey`）仅针对通过可见性过滤的 Bot 节点返回；其中 `allowedDelegateBotIds` 额外按 `visibleBotIdSet` 过滤，严禁暴露不可见的私有目标 Bot ID。

## 2. 查询模式裁剪策略（`server/bot-graph-service.ts`）

| 模式           | `includeHistory30d` 生效值 | 任务/流水/触发器裁剪规则                                                                                                                                                                           |
| :------------- | :------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `full`（默认） | 跟随入参                   | 保留既有全量查询与构图行为                                                                                                                                                                         |
| `live`         | 强制 `false`               | 仅保留活跃任务（`pending`/`in_progress`/`waiting`/`blocked`）与待确认/待复核漂移任务；过滤 `0 runs` 且无活跃任务的静态触发器；跳过 `taskEvents` SQL 查询与纯归档 Agent 节点；仅保留 `running` 派发 |
| `triggers`     | 跟随入参（默认 `false`）   | 保留全部启用或有近期运行记录的触发器及关联任务/线程；跳过 `taskEvents` 查询与归档 Agent 分组                                                                                                       |
| `archived`     | 强制 `true`                | 聚焦已归档 Agent 分组与非活跃/终态历史任务；过滤 `0 runs` 且无活跃任务的静态触发器定义                                                                                                             |
| `history_30d`  | 强制 `true`                | 保留 30 天窗口内完整历史边与流水                                                                                                                                                                   |

所有模式下，`memberNodes`、`botNodes` 与 `rootTaskChoices` 均只从当前模式与权限过滤后的可见集合聚合，避免数据越权或前后口径不一致。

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
- `BotGraphOfficePresenceSummarySchema` 仅在契约层定义 `{ roomKey, memberDisplayName, activeCount, blockedCount, hasPendingReply }`，用于三期同 Host/Env 默认开启（`office.sharePresenceSummary` 默认 `true`，支持管理员关闭）的磨砂占位汇总；跨 Host/Env 不透出，前端不可点进抽屉。PR 1 运行时不生成或下发他人私有 Bot 的占位汇总。
- 三期将同期设计并落地数字办公室配置入口：`officeRoom`、`roleLabel`、`office.sharePresenceSummary`。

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
