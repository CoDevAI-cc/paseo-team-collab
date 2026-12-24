# 设计文档：Gitea 短期租约与身份归属防篡改（L1+L2）

## 1. 总体架构与 5-PR 契约

```text
[成员设备 / Paseo UI / Bot]
        │
        ├─ PR-1 (TC L1):
        │   ├─ Member Profile: hubUserId (v1 向后兼容)
        │   ├─ Ownership Anti-Tamper: /iam, workspace.assign RPC, assignWorkspaceOwner, bot_assign_workspace
        │   ├─ agent.permission.before: 移除 managed bot 绕过，托管 Bot 必经 AttributionGuard
        │   ├─ Option A: team Bot & 定时任务仅取 triggeredByMemberId，禁回落 ownerMemberId
        │   └─ Gitea (git.ezcloud.cc) 三方强校验 + PR-4 giteaLeaseVerifier seam
        │
        ├─ PR-2 / PR-3 (Hub):
        │   ├─ gitea_workspace_leases 表 (member_user_id, workspace_key, expires_at = +4h, revoked_at)
        │   ├─ 本人 JWT 激活 4h 短期租约 & 签发短期 Gitea HTTPS Token
        │   └─ 租约查询 / 吊销 / 校验 API + Hub Web UI
        │
        ├─ PR-4 (TC L2):
        │   ├─ 本地 UDS git-credential-helper (零明文长效 Token 落盘)
        │   ├─ gt / tea shim 消费 Hub 短期 Token
        │   └─ 实现并挂载 AttributionGuard.giteaLeaseVerifier -> 实时校验 lease.member_user_id
        │
        └─ PR-5 (收口):
            └─ 清理共享主机存量明文 Gitea 凭据 + 全链路回归 + openspec archive
```

## 2. PR-1 核心模块设计

### 2.1 `hubUserId` 字段与 Schema 向后兼容

- 在 `shared/settings.ts` 的 `TeamMemberProfileSchema` 新增：
  - `hubUserId: z.number().int().positive().optional().catch(undefined)`
- `StoredTeamMemberProfileSchema` 与 `RosterMemberStatusSchema` 均基于 `TeamMemberProfileSchema` 扩展，自动继承向后兼容行为；`teamCollabSettings.version` 维持 `1`。
- `client/settings-screen.tsx` 成员编辑表单支持查看、填写与清空 `hubUserId`（非空时校验为正整数，空值清除字段），编辑既有成员其他字段时不丢失已存 `hubUserId`。

### 2.2 `/iam` 与归属防篡改

- `teamCollabWorkspaceAssignRpc.input` 与 `AttributionGuard.assignWorkspaceOwner` 新增可选参数：
  - `actorMemberId?: string | null`
  - `handoffFromMemberId?: string | null`
  - `confirmed?: boolean`
- 当目标工作区已有 `previousOwner?.kind === "member"` 且 `input.memberId !== previousOwner.id`（含跨人改绑或释放为 `null`）时：
  - 允许条件：`actorMemberId === previousOwner.id`（本人释放/移交），或 `handoffFromMemberId === previousOwner.id && confirmed === true`（显式确认移交）。
  - 其余情况拒绝并抛出明确错误，不修改工作区元数据与 Git 配置。
  - 合法变更由 `index.server.ts` 写入 `recordWorkspaceHandoff` 与 `workspace.assign` / `workspace.release` 审计（显式移交标注 `handoffFromMemberId` 与 `riskLevel: "medium"`）。
- `bot_assign_workspace`（`server/bot-tools.ts`）：
  - 校验调用上下文中的 `options.triggeredByMemberId`。
  - 当目标工作区已被 `member` 认领且 `previousOwner.id !== input.memberId` 时，仅允许 `triggeredByMemberId === previousOwner.id` 执行变更；禁止无触发人或第三人触发的 Bot 将他人已认领工作区改绑给第三人或释放（即使工具入参携带 `confirmed: true` 或 `handoffFromMemberId`）。
- `/iam`（`index.client.tsx`）：仅在当前设备未设置 `defaultMemberId` 或目标成员即当前 `defaultMemberId` 时更新本地默认成员，避免将自己的工作区移交他人后本地身份被静默切换。

### 2.3 托管 Bot 权限守卫绕过修复

- `index.server.ts` 的 `agent.permission.before`：
  - 对 `isManagedBotMetadata(payload.agent?.metadata) || isManagedBotDirectory(payload.agent?.cwd)` 保留 `botDelegation.handleBotPermissionRequested` 与 `botRuntime.handleScheduledRunPermissionRequested` 回调。
  - **不再直接 `return` 跳过守卫**，也不被 `payload.agent?.background` 提前短路；托管 Bot 必须调用 `attributionGuard.handleAgentPermissionBefore(payload, { ...ctx, paseo: effectivePaseo }, { blockingDecision: supportsBlockingPermissionHook })`。
  - 当 `supportsBlockingPermissionHook && guardDecision` 时直接返回 `guardDecision` 阻断；非 blocking 模式由 `AttributionGuard` 调用 `respondToPermission({ behavior: "deny" })` 阻断；托管 Bot 仍不污染 `triageMonitor`、`pendingPermissionMetaByRequestId`、`soundAlertHub` 与 `handleCallerPermissionBefore`。

### 2.4 `team` Bot 与定时任务选项 A

- 在 `server/bot-runtime.ts` 统一定义 `resolveEffectiveTriggeredByMemberId(bot, sourceThread, agentId)`：
  - 若线程为无人值守定时/事件线程（`resolveBotThreadKind(thread) === "schedule"` 或处于活跃定时运行中），返回 `null`。
  - 若 `bot.scope === "team"`，仅返回 `sourceThread?.createdByMemberId`（去除首尾空白且排除 `SYSTEM_BOT_MEMBER_ID`），**严禁回落 `bot.ownerMemberId`**。
  - 若 `bot.scope === "personal"` 且非无人值守定时运行，返回 `sourceThread?.createdByMemberId || bot.ownerMemberId`。
- `handleAgentOpenBefore` 中 `hubLeaseBroker` 的 `leaseMemberId` 直接消费上述结果：为空时不再回落 `bot.ownerMemberId`，直接跳过租约签发并向系统提示追加明确阻断/降级说明（`MISSING_TRIGGERED_BY_MEMBER`）。
- 向 `AttributionGuard` 注入 `resolveManagedBotActor`，使 `agent.permission.before` 可实时获取托管 Bot 的 `botScope`、`ownerMemberId`、`triggeredByMemberId` 与 `isScheduledRun`。

### 2.5 Gitea（`git.ezcloud.cc`）三方一致强校验与 PR-4 接缝

- 保护命令集合覆盖 `git commit`、`git push` 以及 `gt`/`tea` 写操作（`pr create/new/merge/close/reopen/edit/comment/review/approve/reject/request-changes`、`issue create/close/reopen/edit/comment`、`release create/delete/edit`、`repo create/delete/fork`、`tea comment`、`gt api` 写方法等），保持 `git status` / `git diff` / `gt pr list` / `tea pr list` / `gh pr view` 等只读命令不误拦。
- 严格目标判定（`isGiteaStrict`）：
  - 默认严格域名集合 `DEFAULT_GITEA_STRICT_HOSTS = ["git.ezcloud.cc"]`（可通过 `AttributionGuardOptions.giteaStrictHosts` 覆写便于单测）。
  - 命中以下任一条件则进入 Gitea 强校验：命令解析出的目标目录（支持 `cd <dir>` 与 `git -C <dir>`）或工作区任意 `remote.*.url` / `remote.*.pushurl` 主机命中严格域名；命令显式参数（如 `git push https://git.ezcloud.cc/...`、`gt --host https://git.ezcloud.cc`）命中严格域名；或命令为 `gt`/`tea` 写操作且未指向非严格域名。
  - GitHub-only 仓库（如仅 `github.com` 远程的 `git commit` / `git push` / `gh pr create`）不进入 Gitea 强校验，保持现有边界不变。
- Gitea 强校验顺序（任一项失败即 fail-closed）：
  1. 选项 A 触发人门禁：托管 Bot 无人值守定时运行或 `team` Bot 缺失 `triggeredByMemberId` -> 阻断（`gitea_missing_trigger`），提示需触发人授权。
  2. 禁止 `SYSTEM_BOT` 与无人值守工作流代提 -> 阻断（`gitea_system_bot_forbidden`）。
  3. 工作区归属与执行者一致：`workspaceOwner?.kind === "member"` 且 `actorMemberId === workspaceOwner.id` -> 否则阻断（`unclaimed` / `gitea_actor_owner_mismatch`）。
  4. 成员档案与 `hubUserId` 绑定：成员在 roster 中存在且启用，且 `member.hubUserId` 为正整数 -> 否则阻断（`gitea_identity_missing` / `gitea_hub_user_unbound`）。
  5. Git 作者与提交者一致（`=== gitAuthorAndCommitter`）：
     - 检查命令内联覆写（`GIT_AUTHOR_NAME/EMAIL`、`GIT_COMMITTER_NAME/EMAIL`、`git -c user.name/email=...`、`git commit --author=...`），发现不一致立即阻断。
     - 通过 `GitConfigurator.readWorktreeIdentity(effectiveCwd)` 校验 `extensions.worktreeConfig=true`、`--worktree user.name/email` 与生效 `user.name/email` 均匹配成员 `name`/`email`，不一致或未配置即阻断（`gitea_git_identity_mismatch`）。
  6. PR-4 实时租约校验接缝（`giteaLeaseVerifier`）：
     - 若配置了 `giteaLeaseVerifier`，传入 `{ actorMemberId, workspaceOwnerId, hubUserId, workspaceId, cwd, targetHost, command, agentId }`。
     - 返回 `!ok`、抛出异常、或返回的 `leaseMemberUserId !== member.hubUserId` 一律 fail-closed（`gitea_lease_invalid` / `gitea_lease_user_mismatch`）。
     - PR-1 默认未挂载网络校验器，仅执行本地 L1 校验，零 Hub 网络强依赖。

## 3. 风险与权衡

- **存量测试与既有工作流兼容性**：直接调用 `assignWorkspaceOwner` 或 `teamCollabWorkspaceAssignRpc` 进行跨人改绑的存量测试需补充合法 `actorMemberId` 或 `handoffFromMemberId + confirmed: true`；真实用户需通过本人操作、`/handoff` 或显式确认移交。
- **性能**：`readWorktreeIdentity` 仅在命中 `git commit`/`git push`/`gt`/`tea` 写操作且目标为 Gitea（`git.ezcloud.cc`）时执行，对普通只读命令和 GitHub 仓库零额外开销。
