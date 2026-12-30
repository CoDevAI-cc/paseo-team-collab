# 提案：协作图实时态势重构与数字办公室演进

## 1. 背景与目标

现有协作图（`team_collab.bots.topology.request`）默认全量拉取 30 天历史任务、流水、归档 Agent 与 0 次运行的静态触发器定义，导致首屏信噪比低、跨成员工作区难区分、触发器节点含硬编码英文拼接，且 `listRecentTriggerRunsForBots` 被 `Math.min(100, limit)` 硬钳制、截断状态不可见、头像每次请求同步读盘。

本变更将协作图收口为以“实时态势”为首屏的渐进式视图，并预先锁定二期“指示图”与三期“数字办公室”的契约字段、隐私占位边界和配置入口规划。

## 2. 已拍板决策（@jerry）

1. **隐私占位策略**：同一 Host / Env 内**默认开启**磨砂占位汇总（`office.sharePresenceSummary` 默认 `true`，挂载在 `TeamBotsSettingsSchema`（`shared/bots.ts`），避开 `shared/settings.ts`；保留管理员关闭开关）。该汇总仅返回 `{ roomKey, memberDisplayName, activeCount, blockedCount, hasPendingReply }`，严禁泄露他人私有 Bot 名/ID、任务标题、仓库名或对话内容；前端不可点击进入详情抽屉；跨 Host / Env 不透出。
2. **三期路线图**：
   - **一期（PR 1–4）**：PR 1 完成契约扩展、实时裁剪、待回复双口径、截断元数据、工作区可读标签、触发器结构化字段、头像缓存、分段耗时日志与二/三期预留字段；PR 2 落地`实时态势`首屏与折叠聚合边；PR 3 拆出`定时与触发`、`历史与归档`独立 Tab 并收口`任务链路`；PR 4 基于分段耗时实测完成性能收敛并归档一期。
   - **二期**：`指示图`（协作流向与指示关系增强视图，作为默认图形子视图）。
   - **三期**：通用化 2.5D `数字办公室`（Web-only、参数化布局、4 类组织形态、`>6` 溢出折叠、同 Host/Env 默认磨砂占位）与数字办公室配置入口。
3. **配置入口同步规划**：三期同期设计并落地数字办公室配置入口（`officeRoom`、`roleLabel`、`sharePresenceSummary` 开关等），一期仅在 OpenSpec 与契约中预留字段，不新增配置表项或升级 settings `version`。

## 3. 分期拆分

| 阶段                      | 范围                                                                                                                                                                                                                                                            | 默认行为                                                                           |
| :------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------- |
| **一期 PR 1（已完成）**   | OpenSpec 4 件套、`shared/bot-graph-model.ts` 与 `shared/bot-contracts.ts` 增量契约、`server/bot-graph-service.ts` 按 `mode` / `includeHidden` 裁剪、`limit+1`/探针准确截断、触发器结构化、头像进程内缓存、分段耗时日志、定向与全量单测                          | 省略 `mode` 默认 `"full"` 兼容旧调用；省略 `includeHidden` 默认 `false`            |
| **一期 PR 2（已完成）**   | `实时态势`首屏视图、折叠聚合边、待回复 Bot/线程双口径展示、截断提示条                                                                                                                                                                                           | 默认请求 `mode: "live"`                                                            |
| **一期 PR 3（已完成）**   | 拆出`定时与触发`（`mode: "triggers"`）、`历史与归档`（`mode: "archived"` / `"history_30d"`）独立 Tab，收口`任务链路`                                                                                                                                            | 按 Tab 按需拉取                                                                    |
| **一期 PR 4（已完成）**   | 基于 `hostSnapshotMs` / `sqlMs` / `hydrateMs` / `layoutMs` 实测完成性能收敛                                                                                                                                                                                     | 按实测瓶颈收敛                                                                     |
| **纠偏 PR-A（已完成）**   | 终稿 OpenSpec 硬门禁、`mode: "live"` 真裁剪（`triggers: []`、丢弃空工作区与裸 `wks_*`、清理悬空边）、四向角标后端元数据（`upcomingSchedules` / `outgoingSummary` / `hiddenSummary`）、`preview/showcase.ts` `density=prod` 脱敏夹具、只读回放校验脚本与红线单测 | 仅新增向后兼容可选字段；不改 `client/`、不改 SQLite schema                         |
| **纠偏 PR-B（已完成）**   | UI 壳层重排：顶栏 `<= 2` 行、P0–P4 分区与 5 业务阶段、四向角标渲染、`hiddenSummary` 底栏透明提示、对照真实快照并排视觉复核                                                                                                                                      | 依赖 PR-A 契约字段                                                                 |
| **纠偏 PR-C（待启动）**   | SQLite 迁表补齐 `trigger_name` 历史快照，彻底消除`定时与触发` / `历史与归档`中的旧 `sch *` 哈希名                                                                                                                                                               | 需独立迁表评审                                                                     |
| **二期 PR 2-1（本阶段）** | OpenSpec 增量锁定术语与设置挂载点、新增纯数据驱动 `shared/bot-graph-archetype.ts`（4 类组织形态推断、结构化中心判断、有界双向 BFS 整链追踪）、`shared/bot-graph-model.ts` 轻量重导出、清理 `client/bot-graph-live-model.ts` 旧硬编码角色正则及单测              | 不改 UI 布局、不改 `preview/`、不改 `shared/settings.ts`、不做迁表                 |
| **二期 PR 2-2（待启动）** | `指示图`（`Flow Graph`，`viewMode: "indicator"`）UI 落地：消费组织形态推断与整链高亮追踪、子视图切换与视觉复核                                                                                                                                                  | 依赖 PR 2-1 纯逻辑与契约                                                           |
| **三期（待启动）**        | Web-only 2.5D `数字办公室`（`Virtual Office`，`viewMode: "office"`）+ 4 类组织形态参数化布局 + `>6` 溢出折叠 + 同 Host/Env 默认`闭门办公 / Private Room`磨砂占位与`共享忙碌状态 / Share busy status`开关                                                        | 配置挂载于 `TeamBotsSettingsSchema`（`shared/bots.ts`），避开 `shared/settings.ts` |

## 4. 终稿信息分级与红线（@jerry 拍板原型）

- **P0–P4 优先级分级**：内容依次归口为 P0 等我处理（待回复/待确认/权限）、P1 根任务进展、P2 协作连线与待收口工作区、P3 定时与触发（独立 Tab）、P4 历史与归档（独立 Tab）。
- **5 个统一业务阶段**：任务状态统一展示为`待确认` / `进行中` / `待验收` / `已阻塞` / `已完成`，并将运行轮次（`Runs`）与任务完成度（`Tasks`）拆分展示，避免 `Runs 24/24` 误导为“仍在运行”。
- **四向角标语法**（取代左墙 20 张触发框与底栏`即将触发`小按钮）：
  - 左上：`进入 / 下次启用定时 ⏱`（仅已启用且可算出未来 `nextRunAt` 的 cron/interval）
  - 右上：`此刻状态`（待回复/阻塞/运行中/空闲）
  - 右下：`出去 / 派活或产出 ↗`（`outgoingSummary`）
  - 左下：`30d 历史累计`（默认隐藏，切换叠加 30d 后显示）
- **可机验量化红线（`mode: "live"`）**：
  - `triggers.length === 0`
  - 无活跃/待收口代理的空工作区与裸 `wks_*` `=== 0`（含零悬空 `workspace` 边）
  - 裸 ID 正则 `/^sch [0-9a-f]{6,}|^task_reconcile|^guardrail:/` 命中 `=== 0`
  - PR-B UI 门禁：顶栏 `<= 2` 行，且必须对照真实快照并排复核

## 5. CMO 术语表（二/三期锁定）

| 类别     | 中文文案       | 英文文案            | 底层枚举 / 配置项                                                                                |
| :------- | :------------- | :------------------ | :----------------------------------------------------------------------------------------------- |
| 视图模式 | `指示图`       | `Flow Graph`        | `viewMode: "indicator"`                                                                          |
| 视图模式 | `数字办公室`   | `Virtual Office`    | `viewMode: "office"`                                                                             |
| 组织形态 | `独立助手`     | `Solo`              | `"single"`                                                                                       |
| 组织形态 | `扁平直管`     | `Flat`              | `"flat"`                                                                                         |
| 组织形态 | `星型总管`     | `Hub`               | `"hub_spoke"`                                                                                    |
| 组织形态 | `混合团队`     | `Hybrid`            | `"hybrid"`                                                                                       |
| 隐私占位 | `闭门办公`     | `Private Room`      | `BotGraphOfficePresenceSummary`                                                                  |
| 隐私开关 | `共享忙碌状态` | `Share busy status` | `office.sharePresenceSummary`（默认 `true`，挂载于 `TeamBotsSettingsSchema` / `shared/bots.ts`） |

## 6. 不做清单（二期 PR 2-1）

- 不修改任何 UI 组件布局（留 PR 2-2 与三期）。
- 不修改 `preview/` 夹具或截图。
- 不做 SQLite schema 迁移，不改动表结构或新增 `trigger_name` 列（留 PR-C）。
- 不修改 `shared/settings.ts`，不在 PR 2-1 提前向 `TeamBotsSettingsSchema` 写入 `office.sharePresenceSummary` 字段（三期落地）。
- 尽量避免修改 `shared/bot-contracts.ts`（在途冲突面）。
- 不改变或放宽 `canMemberViewBotRecord` / `canViewTopologyTask` 权限判断，不改变 `definePermittedRpc` 的 `permissions: ["workspace.read"]`。
- 不向线上 `bots.sqlite` 执行任何写入，不提交真实数据库副本或私有数据。
- PR 2-1 不归档本 OpenSpec 变更（保留 PR-C、PR 2-2 与三期跟踪）。
