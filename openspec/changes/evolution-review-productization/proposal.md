# 提案：Bot 进化统一批复产品化（PR-3a～PR-3c）

> 在 `paseo-team-collab` 中将 Bot 进化提案审批从基础单选队列升级为可审计、可防冲突覆盖、可跨 Bot 批量决策与可安全回滚的产品化工作流，分 PR-3a（服务端基线与契约）、PR-3b（前端批复与历史界面）与 PR-3c（文档与回归归档）三阶段交付。

## 1. 背景与目标

- 现有 `bot_evolution_proposals` 表缺少基线 SHA-256、来源链路与写盘前快照，审批写入时无法识别磁盘文件已被并发或手工修改，也无法对误批提案安全回滚。
- 现有批量操作仅支持单 Bot 内 `knowledge` 批量同意，缺少跨 Bot 统一批复（含高风险二次确认门禁、跨 Bot 批量拒绝同步写 `memory/anti-preferences.md`、标为 `superseded` 放弃）与已批复历史查询能力。
- Bot 自身缺少只读工具查看自己历史提案与当前处理状态，容易重复提交或无法确认上次提案结果。
- 交付划分：
  - **PR-3a（本 PR）**：OpenSpec 立项、SQLite `v14 -> v15` 迁移、基线冲突检测与 CAS 写入拦截、跨 Bot 批量决策/拒绝/放弃 RPC、已批复历史查询与 SQLite 快照 CAS 回滚 RPC、只读 MCP `bot_evolution_list` 与完整单测。
  - **PR-3b（后续前端 PR）**：Workbench / 学习提案 Tab / 历史与回滚抽屉、冲突 diff 手动合并交互、批量决策确认弹窗、`client/locales/*`、`preview/showcase.ts` 与 `preview:verify`。
  - **PR-3c（后续收尾 PR）**：用户文档 `docs/guide*.md` 更新、全链路联调回归以及执行 `openspec archive evolution-review-productization`。

## 2. 核心规则

1. **基线冲突检测与 CAS 阻断**：`bot_propose_evolution` 落库时记录 `base_existed`（`0/1`）、`base_content_sha256`（存在时计算 UTF-8 SHA-256 hex，不存在时写 `""`）及来源链路 `source_thread_id` / `source_task_id` / `source_agent_id`；历史旧行（`NULL` 基线）统一标为 `conflictState: "unverified"`，不阻断升级与展示。存在基线且与磁盘最新状态不一致时标为 `conflicted`，未显式手动合并校验前阻断静默覆盖并返回结构化冲突信息。
2. **跨 Bot 批量批复与风险门禁**：`knowledge`（低风险）支持跨 Bot 多选批量同意；只要批量同意包含任何 `private_skill` / `user_override` / `agents` / `soul`，服务端强制校验 `confirmHighRisk: true`。批量拒绝统一写 `decisionNote` 并幂等追加至各自 Bot 的 `memory/anti-preferences.md`；支持将待审提案标为 `superseded`。
3. **写盘前快照与 CAS 回滚**：`accept` 与 `batchAccept` 写盘前保存 `pre_apply_markdown` / `pre_apply_existed` 到 SQLite，写盘后记录 `applied_content_sha256`。回滚仅允许 `status === "accepted"` 且含快照的记录；回滚前 CAS 校验磁盘现值是否仍等于 `applied_content_sha256`，一致则还原或安全删文件并标记 `rolled_back` 写 `bot.evolution.rollback` 审计，否则拒绝静默覆盖并返回磁盘当前内容。
4. **权限收敛**：所有写操作锁定 `daemon.manage` + `assertCanEdit`；`target === "knowledge"` 且落点为 `member` 作用域的提案，批复（同意/拒绝/放弃）与回滚均仅限 `personal` Bot 的 `ownerMemberId` 本人。
5. **只读 MCP 隔离**：新增 `bot_evolution_list` 仅读取调用方 Bot 自身提案状态与冲突标记，严禁跨 Bot 查询，严禁暴露任何批复、修改、放弃或回滚写工具。

## 3. 不做清单

- PR-3a 不修改 `client/` 与 `preview/` 文件，不执行 `openspec archive`，不修改 `package.json` 版本号。
- 不为历史已决记录（`pre_apply_existed IS NULL`）伪造回滚快照；无快照记录明确拒绝回滚。
- 不向 Bot 暴露任何审批、覆盖或回滚写能力。
