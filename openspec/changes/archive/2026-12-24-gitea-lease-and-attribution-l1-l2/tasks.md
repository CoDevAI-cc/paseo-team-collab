# 任务清单

## PR-1（`paseo-team-collab`）：TC L1 身份绑定与防篡改

- [x] 创建 `openspec/changes/gitea-lease-and-attribution-l1-l2/`（`proposal.md`、`design.md`、`tasks.md`、`specs/gitea-lease-and-attribution/spec.md`）并固化 5-PR 跨仓契约与 L1+L2 诚实边界（暂不归档）。
- [x] 在 `shared/settings.ts` 的 `TeamMemberProfileSchema` 新增向后兼容 `hubUserId` 字段（保持 `version = 1`），并在 `client/settings-screen.tsx` 与 `client/locales/*` 最小透出编辑与正整数校验。
- [x] 收紧 `team_collab.workspace.assign.request`、`assignWorkspaceOwner`、`/iam` 与 `bot_assign_workspace`：默认拒绝跨人覆盖，仅本人或显式 `handoffFromMemberId === owner.id` + `confirmed: true` 放行并留审计/handoff 记录；`bot_assign_workspace` 校验 `triggeredByMemberId` 禁止改绑他人已认领工作区给第三人。
- [x] 修复 `index.server.ts` 托管 Bot 跳过 `AttributionGuard` 绕过；在 `server/bot-runtime.ts`、`server/git-configurator.ts` 与 `server/attribution-guard.ts` 落地 Gitea（`git.ezcloud.cc`）三方一致强校验、禁止 `SYSTEM_BOT` 代提、缺失 `hubUserId` fail-closed、`team` Bot 与定时任务选项 A（禁回落 `ownerMemberId`）及 PR-4 租约校验接缝，同时保持 GitHub 边界不受影响。
- [x] 同步更新 `README.md`、`README.zh-CN.md`、`docs/guide.md`、`docs/guide.zh-CN.md`、`docs/team-bots-design.md`，补齐定向单测并跑通完整门禁校验套。

## PR-2（`codevai-hub`）：Hub 租约表与 Token 签发（已于 `codevai-hub` `#633` 合入 `74fa073a`）

- [x] 新增 Gitea 工作区租约表（`member_user_id`、工作区标识、4h TTL、吊销状态）与本人 JWT 激活 4h 短期 Gitea HTTPS Token 签发服务。

## PR-3（`codevai-hub`）：Hub 租约 API 与 Web UI（已于 `codevai-hub` `#634` 合入 `74fa073a`）

- [x] 实现租约激活、列表、单条校验与吊销 HTTP API，并上线前端租约管理界面。

## PR-4（`paseo-team-collab`）：TC L2 UDS Helper、`gt`/`tea` Shim 与 Hub 租约接线

- [x] 实现本地 UDS git-credential-helper 与 `gt`/`tea` 短期 Token shim，替代本地长效 Gitea Token。
- [x] 接入 PR-1 预留的 `giteaLeaseVerifier` 接缝，实时核验 Hub `lease.member_user_id === member.hubUserId`。

## PR-5（收口）：存量凭据清理与 OpenSpec 归档

- [x] 清理共享主机存量明文 Gitea 凭据与旧配置，完成全链路验收回归。
- [x] 执行 `openspec archive gitea-lease-and-attribution-l1-l2`。
