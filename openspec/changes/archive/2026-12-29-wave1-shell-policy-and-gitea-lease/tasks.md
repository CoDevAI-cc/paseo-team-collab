# 任务清单

> 严格串行门禁：**必须先完成并合入 PR-1（C2），再从最新 `main` 开分支实施 PR-2（C1 + OPS 受控短期租约）**，保证 `server/attribution-guard.ts` 零并行冲突且 `bots.sqlite` 保持 `user_version = 16`。

## PR-1（C2）：纯计算零 I/O Shell 词法器与 Git 命令策略收口

- [x] 新增 `server/shell-git-policy.ts`（严禁导入 `node:fs`、`node:child_process`、`node:net`），实现单一 POSIX 风格词法器 `parseShellCommand`、`analyzeShellCommand` 及 3 个判定视图：`inspectProtectedGitWriteCommand`、`evaluateReadonlyShellCommand` / `isStrictlyReadonlyShellCommand`、`extractGitTargetRepoFromCommand`。（`#144`）
- [x] 在 `server/shell-git-policy.ts` 统一吸收历史逃逸修补（`d7c217c` 安全 `cd && git` 与只读标志、`c90122e` 拦截 ANSI-C `$'...'` / locale `$"..."` / `--rotate-to` / 大括号展开、`a3b7445` 仅放行安全 git reflog/peel `@{...}` / `^{...}`），并补齐写命令视图对 ANSI-C/locale 绕过向量的保守拦截。（`#144`）
- [x] 重构 `server/attribution-guard.ts`：移除旧 `L240–L1557` 词法与命令解析实现，改为从 `./shell-git-policy.js` 薄转发导出，保持原有公共签名不变。（`#144`）
- [x] 重构 `server/dispatch-guards.ts`：移除旧 `L755–L1170` 只读词法与白名单实现，改为从 `./shell-git-policy.js` 薄转发导出，保持 `server/routing-failover.ts` 零改动兼容。（`#144`）
- [x] 重构 `server/gitea-uds-server.ts`：将 `extractRepoSlugFromCommand` 改为委托 `extractGitTargetRepoFromCommand`，消除提交说明中的 `--repo` 误匹配。（`#144`）
- [ ] 在 `index.server.ts` 的 `agent.permission.before` 链路中按需复用单次词法解析结果，避免同一条命令被重复分词。 — 说明：`#144` 未修改 `index.server.ts`，权限钩子仍分别调用 `attributionGuard.handleAgentPermissionBefore` 与 `evaluateReadonlyDispatchPermissionGuard` 各自解析命令，待后续按需优化。
- [x] 新增 `tests/shell-git-policy.test.ts`：覆盖 `>= 25` 组表驱动逃逸与合法放行向量（ANSI-C/locale、引号/反斜杠拆分、`env -S`、`command -p`、config/env 注入、只读 git 标志、reflog/peel、提交说明误匹配）以及「模块不导入 `node:fs`/`node:child_process`/`node:net`」静态不变量守卫。（`#144`）
- [x] PR-1 验证：运行定向测试 `npm run test:agent -- tests/shell-git-policy.test.ts tests/attribution-guard.test.ts tests/model-routing.test.ts tests/gitea-lease-attribution-l1.test.ts tests/gitea-uds-server.test.ts`，再跑 `npm run format:changed` 与全量门禁 `npm run check:agent`。（`#144`）

## PR-2（C1）：Gitea 会话租约引导、脚本模板、四级裁决收口与 OPS 主会话受控短期租约

- [x] 新增纯内存态 `server/gitea-lease-decision.ts`（禁止导入 `node:fs`），抽取单一四级多仓裁决器 `evaluateGiteaMultiRepoLease`；将 `server/gitea-uds-server.ts` 中的 `handleRequest` 与 `createGiteaLeaseVerifier` 均切换至该裁决器，消除双份裁决逻辑。（`#146`）
- [x] 新增 `server/gitea-uds-script-templates.ts`，抽出 `git-cred-uds.mjs` 与 `gitea-cli-uds.mjs` 共享的 UDS 帧传输、超时、错误格式化与 `MISSING_SESSION_IPC` 模板；更新 `server/git-configurator.ts` 引用该模块，保持与宿主 `goodideal/paseo#13` 正交兼容。（`#146`）
- [x] 新增 `server/gitea-session-bootstrap.ts`，统一封装 Option A 预检、shim 注入、UDS 会话注册（完整透传 PR #141 `botName`/`workspaceName`/`taskTitle`）、1500ms 租约预热竞速与提示拼装。（`#146`）
- [x] 收口 `server/attribution-guard.ts`（替换 `L4222–L4436`）与 `server/bot-runtime.ts`（仅替换尾部 `L11649–L11936` 为薄委托调用，避开与 C5/C6 在前中段的冲突面），验证 PR #141 元数据与 `replacesLeaseId` 零回退。（`#146`）
- [x] 实现 **OPS 主会话受控短期租约路径**（`sessionMode: "bot_main_scoped"`）：（`#146`）
  - [x] 在 `server/bot-runtime.ts` + `server/gitea-session-bootstrap.ts` 中，对满足 Option A（交互式、非定时、已绑正整数 `hubUserId` 的 `triggeredByMemberId`）且启动于 Bot 数据目录的主会话，按「归属 `triggeredByMemberId` 的 strict Gitea 工作区 ∩ `bot.guardrails.allowedProjectKeys`」计算 `scopedRepoSlugs`（上限 `<= 16`，禁通配符，空集 fail-closed 不注册）。（`#146`）
  - [x] 启动期设置 `prewarmLeaseOnOpen: false`（仅注入 UDS IPC 与 shim，不批量弹窗、不注入明文凭据）；首次写/推目标仓时按单仓 `[resolvedRepoSlug]` 发起短 TTL 申请（默认 `1800s`，硬上限 `<= 3600s`），携带 PR #141 脱敏元数据与明确 `purpose`，并返回 Hub `approvalUrl` 供真人审批。（`#146`）
  - [x] 在 `server/gitea-uds-server.ts`、`server/attribution-guard.ts` 与 `index.server.ts` 接入生命周期吊销：会话 `close`/`archive`、工作区归属变更/移交、Bot 删除/脱离 Hub 或插件重载时立即 `forgetAgent` 并 best-effort 吊销关联 `bot_main_scoped` 短期租约；所有审计复用 `usage.sqlite` `"policy_guard"` 分类与脱敏 `maskLeaseIdForLog`，严禁写入 `bots.sqlite` 或任何文件。（`#146`）
- [x] 补齐 C1 与 OPS 路径测试：扩展 `tests/gitea-uds-server.test.ts`、`tests/gitea-l2-uds-e2e.test.ts`、`tests/git-configurator.test.ts`、`tests/hub-lease-broker.test.ts`（含 PR #141 回归、四级裁决一致性、OPS 主会话审批→推仓→关闭吊销端到端测试、定时任务/跨成员/越权仓 fail-closed 拦截测试、§12.6 无 `node:fs` 静态守卫测试）。（`#146`）
- [x] PR-2 验证：运行定向测试 `npm run test:agent -- tests/gitea-uds-server.test.ts tests/gitea-l2-uds-e2e.test.ts tests/hub-lease-broker.test.ts tests/git-configurator.test.ts tests/gitea-lease-attribution-l1.test.ts tests/attribution-guard.test.ts`，再跑 `npm run format:changed` 与全量门禁 `npm run check:agent`。（`#146`）
