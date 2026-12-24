# 提案：Gitea 短期租约与身份归属防篡改（L1+L2，5-PR 跨仓计划）

> 在共享 Paseo 主机场景下，将 Gitea（`git.ezcloud.cc`）的身份归属与写凭据从“静默共享/可跨人覆盖/本地明文长效 Token”升级为 **L1 强归属防篡改 + L2 Hub 短期租约凭据**，覆盖 `paseo-team-collab`（TC）与 `codevai-hub`（Hub）两仓共 5 个 PR，实现防误用与零本地长效 Gitea 凭据。

## 1. 背景与目标

- **现有风险**：
  1. `/iam`、`team_collab.workspace.assign.request`、`assignWorkspaceOwner` 与 `bot_assign_workspace` 允许任意调用方直接覆盖他人已认领工作区的归属，缺少本人授权或显式移交门禁。
  2. `index.server.ts` 的 `agent.permission.before` 对 `isManagedBotMetadata` / `isManagedBotDirectory` 直接 `return`，导致托管 Bot 的 `git commit` / `git push` / `gt` / `tea` 写操作完全绕过 `AttributionGuard`。
  3. `server/bot-runtime.ts` 中 `team` Bot 的 `leaseMemberId` 在缺少 `triggeredByMemberId` 时回落到 `bot.ownerMemberId`，且无人值守定时任务线程默认写入 `createdByMemberId = bot.ownerMemberId`，存在以 Bot 创建者身份代提代码的越权面。
  4. 共享主机仍依赖成员本地明文长效 Gitea Token，缺少与 Hub 用户（`hubUserId`）绑定的短期租约机制。
- **5-PR 跨仓契约**：
  - **PR-1（`paseo-team-collab`，本 PR）— TC L1 身份绑定与防篡改**：
    - `TeamMemberProfileSchema` 新增向后兼容的 `hubUserId`（`version = 1`）。
    - `/iam`、`assignWorkspaceOwner` 与 `bot_assign_workspace` 禁止静默跨人覆盖；仅允许本人释放/移交或显式 `handoffFromMemberId === owner.id` + `confirmed: true` 并留审计与 handoff 记录。
    - 修复 `index.server.ts` 托管 Bot 跳过 `AttributionGuard` 绕过；对 Gitea（`git.ezcloud.cc`）写操作强制校验三方一致（`actorMemberId === workspaceOwner.id === gitAuthorAndCommitter`）、禁止 `SYSTEM_BOT` 代提、缺失 `hubUserId` fail-closed、预留 PR-4 Hub 实时租约 `lease.member_user_id` 校验接缝；`team` Bot 与定时任务落地选项 A（仅取 `triggeredByMemberId`，严禁回落 `ownerMemberId`）；GitHub 维持现有边界。
  - **PR-2（`codevai-hub`）— Hub 租约数据层与 Token 签发**：落地 Gitea 工作区租约表与本人 JWT 激活 4h 短期 Gitea HTTPS Token 签发逻辑。
  - **PR-3（`codevai-hub`）— Hub 租约 API 与 Web UI**：提供本人租约激活、查询、吊销 API 及前端管理界面。
  - **PR-4（`paseo-team-collab`）— TC L2 UDS Helper、`gt`/`tea` Shim 与 Hub 租约接线**：接入本地 Unix Domain Socket credential helper、`gt`/`tea` 短期 Token shim 及 PR-1 预留的实时租约 `lease.member_user_id` 校验，替换本地长效 Gitea Token。
  - **PR-5（跨仓收口与运维清理）— 存量凭据清理与 OpenSpec 归档**：清理共享主机存量明文 Gitea 凭据、完成全链路端到端验收并执行 `openspec archive gitea-lease-and-attribution-l1-l2`。

## 2. 诚实安全边界（L1+L2）

- **L1+L2 解决的问题**：防止共享主机上的多人身份误绑、跨人静默强占、托管 Bot 绕过守卫、无人值守定时任务冒名提交，以及消除磁盘常驻长效 Gitea 凭据（L2 改为本人 JWT 激活的 4h 短期租约与内存态 UDS 分发）。
- **明确不承诺的边界（暂不上 L3）**：
  - 不实施 L3 级“一人一 OS 账号隔离”或独立 Git Push Proxy；在同一 OS 账号与同 UID 进程权限下，具有完整 shell 权限的恶意进程读内存或篡改宿主进程不在 L1+L2 防护承诺范围内。
  - 仅针对 Gitea（`git.ezcloud.cc`）启用 Hub 短期 HTTPS Token 与 L1/L2 强制 fail-closed；GitHub 维持现有原生 SSH / `gh auth` 与既有守卫边界，不因缺 `hubUserId` 阻断 GitHub-only 仓库。
  - `team` Bot 与无人值守定时任务统一采用**选项 A**：仅认显式 `triggeredByMemberId`，严禁回落 `ownerMemberId`，无触发人直接阻断并提示需触发人授权。

## 3. 不做清单

- PR-1 不修改 `codevai-hub` 代码，不实现 UDS credential helper、`gt`/`tea` 短期 Token shim 或存量凭据清理（留给 PR-4/PR-5）。
- PR-1 不强制连网请求 Hub（仅预留可选 `giteaLeaseVerifier` 接缝供 PR-4 接线）。
- PR-1 不执行 `openspec archive`，不修改 `package.json` 版本号。
