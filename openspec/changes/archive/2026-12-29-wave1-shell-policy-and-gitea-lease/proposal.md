# 提案：Wave 1 Group 2 — Shell 词法与 Git 命令策略收口（C2）→ Gitea 会话租约引导、四级裁决收口与 OPS 主会话受控短期租约（C1）

> **归档状态（2026-12-29）**：代码主体已随 `#144`、`#146` 合入 `main` 并包含于 `v0.8.0`（`#160`）；未完成小项（`index.server.ts` `agent.permission.before` 单次词法解析复用）详见 [tasks.md](./tasks.md)。

## 1. 背景与目标

当前基线（`main @ edde358`，含 PR #141 `feat/ephemeral-lease-human-metadata`，`bots.sqlite user_version = 16`）下，Shell 命令解析与 Gitea L2 租约链路存在四类结构性重复和一处运行态阻塞：

1. **Shell 词法解析与 Git 命令判定分裂成 3 套实现**：`server/attribution-guard.ts`（`L240–L1557`）维护受保护写命令词法器与规则，`server/dispatch-guards.ts`（`L755–L1170`）另写了一套只读白名单词法器与逃逸修补，`server/gitea-uds-server.ts`（`L247–L287`）又用正则粗扫命令提取 `repoSlug`。同一条命令在 `index.server.ts` 权限钩子里会被两套词法器连续解析两次，且 `attribution-guard.ts` 词法器未覆盖 `dispatch-guards.ts` 已修补的 ANSI-C/locale 引用等逃逸手法。
2. **Gitea 会话租约引导逻辑双份复制**：人类工作区路径（`server/attribution-guard.ts:4222–4436`）与托管 Bot 路径（`server/bot-runtime.ts:11649–11936`）各自重写了 remote 扫描、shim 注入、UDS 会话注册、`resolveGitLease` 1500ms 超时竞速和降级提示拼装。
3. **UDS 客户端脚本模板与四级多仓裁决双份复制**：`server/git-configurator.ts` 中 `GIT_CRED_UDS_MJS_SOURCE` 与 `GITEA_CLI_UDS_MJS_SOURCE` 各自复制了 UDS 连接、超时、换行解析与错误文案；`server/gitea-uds-server.ts` 中 `handleRequest` 与 `createGiteaLeaseVerifier` 各自复制了一遍四级多仓查找与校验逻辑。
4. **OPS 等 Bot 主会话无法推 Gitea 仓库**：Bot 主会话的 `cwd` 是 Bot 数据目录（无 `.git` 和 Gitea remote），`server/bot-runtime.ts:11649–11664, 11738` 判定 `isGiteaStrictWorkspace === false` 后跳过 UDS 会话注册和 shim 注入。OPS 主会话执行 `git -C <worktree> push`、`git -C <worktree> tag` 或 `gt release create` 时必然撞上 `MISSING_SESSION_IPC`，被迫借壳委派 CTO 或子代理代操作。

本变更通过 **C2 → C1 严格串行**的两阶段重构解决上述问题：

- **C2（先合）**：抽出纯计算、零 I/O 的 `server/shell-git-policy.ts`，用单一词法器同时产出「受保护写命令检查」「严格只读白名单判定」「目标仓库抽取」3 个视图，给 `server/attribution-guard.ts` 减重约 1,200 行并封堵词法漂移。
- **C1（后合）**：抽出单一的 Gitea 会话引导器、共享 UDS 脚本协议模板和单一四级多仓裁决器，并在严守 `docs/team-bots-2026-architecture.md` §12.6 纯内存态与 L2 凭据隔离前提下，为 OPS 等交互式 Bot 主会话补齐受控短期租约路径。

## 2. 为什么必须 C2 → C1 串行

1. **同一热文件独占顺序**：`server/attribution-guard.ts`（5,241 行）同时承载 C2 的词法/命令策略代码（`L240–L1557`）和 C1 的会话引导/权限校验代码（`L4222–L4436`、`L4659–L5130`）。并行改动必然产生大面积冲突且难以审核语义回归。
2. **C1 依赖 C2 的结构化抽取结果**：C1 权限阶段校验与 OPS 主会话跨目录操作（如 `git -C <dir> push`、`gt --repo owner/repo release create`）依赖 C2 输出的词法级目标目录与仓库提取结果，替代 `server/gitea-uds-server.ts:247` 的脆弱正则扫描。
3. **验证面递进**：C2 是零 I/O 纯函数重构，可以先独立用表驱动逃逸测试验证零回归并合入 `main`；C1 再基于干净基线聚焦 UDS、Broker、PR #141 元数据衔接和 OPS 受控租约验证。

## 3. 对齐 PR #141（`edde358`）基线说明

`edde358` 已合入 `feat/ephemeral-lease-human-metadata`，在以下位置新增了人工可读审批元数据与脱敏逻辑：

- `server/hub-lease-broker.ts`：`DEFAULT_GIT_LEASE_PURPOSE`、`sanitizeLeaseMetadataField`、`sanitizeLeaseIdMetadata`、`applyLeaseHumanMetadata`（`bot_name`、`workspace_name`、`task_title`、`replaces_lease_id`，空值省略以兼容 Hub Zod `.strict()`）。
- `server/attribution-guard.ts`：`CachedWorkspaceEntry.name` 缓存，以及在 `registerSession` / `resolveGitLease` 中传入 `workspaceName` 和 `DEFAULT_GIT_LEASE_PURPOSE`。
- `server/bot-runtime.ts`：提取 `leaseBotName`、`leaseWorkspaceName`、`leaseTaskTitle` 并透传给 `registerSession`、`resolveGitLease`、`resolveLease`。
- `server/gitea-uds-server.ts`：在 session 快照中持久化保存上述 3 个字段，并在 `tryReopenExpiredGitLease` 中与 `replacesLeaseId` 一并透传。

**硬性约束**：C1 抽取统一会话引导器与四级裁决器时，必须把 PR #141 全部元数据字段、`replacesLeaseId` 透传链和脱敏规则原样纳入统一接口，禁止丢失、覆盖或绕过 `sanitizeLeaseMetadataField` / `sanitizeLeaseIdMetadata`，且 PR #141 新增测试（`tests/hub-lease-broker.test.ts`、`tests/gitea-uds-server.test.ts`、`tests/gitea-l2-uds-e2e.test.ts`）必须全绿。

## 4. 与其他分组及外部 PR 的依赖关系

| 关联项                                                          | 关系与边界                                                                                                                                                                                                                                                                       |
| :-------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Wave 1 Group 1 / Group 3（含 C5/C6）**                        | C2 不碰 `server/bot-runtime.ts`，可随时先合；C1 对 `server/bot-runtime.ts` 的修改仅限尾部 `handleAgentOpenBefore` 的 Gitea 租约段落（`L11649–L11936` 替换为薄委托调用），将新逻辑放进独立文件 `server/gitea-session-bootstrap.ts`，避免与 C5/C6 在 `bot-runtime.ts` 前中段冲突。 |
| **C10（`HubLeaseBroker` 双内核泛化）**                          | 本变更不提前重构 `HubLeaseBroker` 内部双状态机，仅消费其现有公开方法（`resolveGitLease`、`getActiveGitLease`、`getPendingGitApproval`、`getLatestGitLeaseStatus`、`redeemGitCredential`、`revokeGitLease`）。                                                                    |
| **宿主 `goodideal/paseo#13`（W0-E UDS 后台 `git fetch` 降噪）** | 不修改宿主仓库代码；插件侧 UDS 脚本模板保留 `MISSING_SESSION_IPC` 错误码与 fail-closed 行为，不向无会话上下文的后台进程放行凭据，与宿主降噪方案正交兼容。                                                                                                                        |

## 5. 不做清单

- **不修改数据库与设置 Schema**：`bots/bots.sqlite` 保持 `user_version = 16`，`shared/settings.ts` 保持 `version: 1`，不新增持久化租约表或字段。
- **不落地任何凭据或租约状态**：严守 `docs/team-bots-2026-architecture.md` §12.6，不向 `secrets.json`、`bots-registry.json`、`bots.sqlite`、临时文件或日志写入任何租约 token、IPC token 或明文 PAT；`HubLeaseBroker` 与 C2 模块均禁止导入 `node:fs`。
- **不放宽 Option A 与 L1 三方一致防线**：不给定时任务、无人值守运行、`SYSTEM_BOT` 或缺少 `triggeredByMemberId` 的 `team` Bot 开放短期租约，严禁回落 `bot.ownerMemberId`。
- **不提前做 C10 泛化、不改宿主 PR #13、不改前端 UI 或发版版本号**。
