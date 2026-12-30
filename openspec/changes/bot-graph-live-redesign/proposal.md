# 提案：协作图实时态势重构与数字办公室演进

## 1. 背景与目标

现有协作图（`team_collab.bots.topology.request`）默认全量拉取 30 天历史任务、流水、归档 Agent 与 0 次运行的静态触发器定义，导致首屏信噪比低、跨成员工作区难区分、触发器节点含硬编码英文拼接，且 `listRecentTriggerRunsForBots` 被 `Math.min(100, limit)` 硬钳制、截断状态不可见、头像每次请求同步读盘。

本变更将协作图收口为以“实时态势”为首屏的渐进式视图，并预先锁定二期“指示图”与三期“数字办公室”的契约字段、隐私占位边界和配置入口规划。

## 2. 已拍板决策（@jerry）

1. **隐私占位策略**：同一 Host / Env 内**默认开启**磨砂占位汇总（`office.sharePresenceSummary` 默认 `true`，保留管理员关闭开关）。该汇总仅返回 `{ roomKey, memberDisplayName, activeCount, blockedCount, hasPendingReply }`，严禁泄露他人私有 Bot 名/ID、任务标题、仓库名或对话内容；前端不可点击进入详情抽屉；跨 Host / Env 不透出。
2. **三期路线图**：
   - **一期（PR 1–4）**：PR 1 完成契约扩展、实时裁剪、待回复双口径、截断元数据、工作区可读标签、触发器结构化字段、头像缓存、分段耗时日志与二/三期预留字段；PR 2 落地`实时态势`首屏与折叠聚合边；PR 3 拆出`定时与触发`、`历史与归档`独立 Tab 并收口`任务链路`；PR 4 基于分段耗时实测完成性能收敛并归档一期。
   - **二期**：`指示图`（协作流向与指示关系增强视图，作为默认图形子视图）。
   - **三期**：通用化 2.5D `数字办公室`（Web-only、参数化布局、4 类组织形态、`>6` 溢出折叠、同 Host/Env 默认磨砂占位）与数字办公室配置入口。
3. **配置入口同步规划**：三期同期设计并落地数字办公室配置入口（`officeRoom`、`roleLabel`、`sharePresenceSummary` 开关等），一期仅在 OpenSpec 与契约中预留字段，不新增配置表项或升级 settings `version`。

## 3. 分期拆分

| 阶段                    | 范围                                                                                                                                                                                                                                   | 默认行为                                                                |
| :---------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------- |
| **一期 PR 1（本阶段）** | OpenSpec 4 件套、`shared/bot-graph-model.ts` 与 `shared/bot-contracts.ts` 增量契约、`server/bot-graph-service.ts` 按 `mode` / `includeHidden` 裁剪、`limit+1`/探针准确截断、触发器结构化、头像进程内缓存、分段耗时日志、定向与全量单测 | 省略 `mode` 默认 `"full"` 兼容旧调用；省略 `includeHidden` 默认 `false` |
| **一期 PR 2**           | `实时态势`首屏视图、折叠聚合边、待回复 Bot/线程双口径展示、截断提示条                                                                                                                                                                  | 默认请求 `mode: "live"`                                                 |
| **一期 PR 3**           | 拆出`定时与触发`（`mode: "triggers"`）、`历史与归档`（`mode: "archived"` / `"history_30d"`）独立 Tab，收口`任务链路`                                                                                                                   | 按 Tab 按需拉取                                                         |
| **一期 PR 4**           | 基于 `hostSnapshotMs` / `sqlMs` / `hydrateMs` / `layoutMs` 实测完成性能收敛，归档本变更一期                                                                                                                                            | 按实测瓶颈收敛                                                          |
| **二期**                | `指示图`（`viewMode: "indicator"`）作为默认图形子视图                                                                                                                                                                                  | 独立变更推进                                                            |
| **三期**                | Web-only 2.5D `数字办公室`（`viewMode: "office"`）+ `officeRoom` / `roleLabel` / `sharePresenceSummary` 配置入口                                                                                                                       | 同 Host/Env 默认磨砂占位                                                |

## 4. 不做清单（PR 1）

- 不修改任何 `client/` UI 组件或 `index.client.tsx`。
- 不做 SQLite schema 迁移，不改动表结构、`PRAGMA user_version` 或新建表。
- 不修改 `shared/settings.ts` 的 `version`，不提前落盘 `office.*` 设置字段。
- 不改变或放宽 `canMemberViewBotRecord` / `canViewTopologyTask` 权限判断，不改变 `definePermittedRpc` 的 `permissions: ["workspace.read"]`。
- PR 1 不向非本人透出任何私有 Bot 的磨砂占位汇总或元数据（仅在契约与规范中定义结构）。
- PR 1 不归档本 OpenSpec 变更（待 PR 4 完成后归档）。
