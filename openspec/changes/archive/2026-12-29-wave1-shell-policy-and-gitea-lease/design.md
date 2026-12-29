# 技术设计：Shell 词法与 Git 命令策略（C2）→ Gitea 会话租约引导、四级裁决与 OPS 受控短期租约（C1）

## 1. 基线现状核验清单（`main @ edde358`）

### 1.1 C2 现状：3 处 Shell/Git 命令解析与双词法器漂移

| 位置                                   | 规模与核心函数                                                                                                                                                                                                                                                | 当前职责                                                                                                                                                       | 核验出的差异与缺陷                                                                                                                                                                                                                                                |
| :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | --- | -------------------------------------------------------------------------------------------- |
| `server/attribution-guard.ts:240–1557` | 约 1,318 行；`tokenizeShell`（`L240–L356`）、`readBalancedSubshell`（`L358–L372`）、`unwrapCommandPrefix`（`L465–L664`）、`inspectGitConfigMutation`（`L831–L911`）、`recordEnvAssignment`（`L940–L969`）、`inspectProtectedGitWriteCommand`（`L1118–L1553`） | 识别受保护写命令（`git commit/push/config`、`gt`/`tea` 写操作、`gh pr create`）、内联作者覆盖、环境变量/配置注入、目标目录与显式主机                           | 1）未解析 ANSI-C 引用 `$'...'` 与 locale 引用 `$"..."`（如 `git $'push'` 会把 `$` 拼进词元变成 `$push` 漏检）；2）不记录连接符类型（`&&`/`                                                                                                                        |     | `/` | `/`&`/`;`），无法直接复用给只读白名单；3）不向外部输出已解析的 `--repo`/`-R` 参数供 UDS 复用 |
| `server/dispatch-guards.ts:755–1170`   | 约 415 行；`tokenizeReadonlyShellSegments`（`L763–L918`）、`isAllowedGitSegment`（`L920–L1012`）、`isAllowedReadonlySegment`（`L1014–L1128`）、`isAllowedCdPrefixSegment`（`L1130–L1149`）、`isStrictlyReadonlyShellCommand`（`L1152–L1170`）                 | 严格只读白名单校验（亦被 `server/routing-failover.ts:26, 720` 调用）                                                                                           | 经过 3 轮逃逸修补（`d7c217c` 安全 `cd && git` 与只读标志加固、`c90122e` 拦截 `$'...'` / `$"..."` / `--rotate-to` / 大括号展开、`a3b7445` 收窄未加引号 `{...}` 为安全 git reflog/peel `@{...}` / `^{...}` 且禁 `..`），但修补成果没有同步回 `attribution-guard.ts` |
| `server/gitea-uds-server.ts:247–287`   | 41 行；`extractRepoSlugFromCommand`                                                                                                                                                                                                                           | 从原始命令文本用 3 条正则提取 URL、SCP、`--repo`/`-r`/`-R`                                                                                                     | 跳过词法分析直接扫原串，容易误把提交说明（如 `git commit -m "fix --repo a/b"`）或引号内文本当成目标仓库                                                                                                                                                           |
| `index.server.ts:3943–4080`            | 权限钩子串行调用点                                                                                                                                                                                                                                            | 托管 Bot 走 `L3974`；非托管会话先走 `L4026`（`attributionGuard.handleAgentPermissionBefore`），放行后再走 `L4057`（`evaluateReadonlyDispatchPermissionGuard`） | 同一条命令在单次权限回调中被两套词法器各扫一遍，语义不共享                                                                                                                                                                                                        |

### 1.2 C1 现状：双份引导、双份 UDS 脚本模板、双份四级裁决与 PR #141 衔接点

| 位置                                                                           | 规模与核心逻辑                                                                                                                                                                                                                             | 核验出的重复与问题                                                                                                                                                                                                                                                                                                                                                                          |
| :----------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `server/attribution-guard.ts:4222–4436` vs `server/bot-runtime.ts:11649–11936` | 人类工作区（215 行）与托管 Bot（288 行）两套 Gitea 会话引导                                                                                                                                                                                | 重复实现 remote 扫描、strict host 筛选、`ensureMemberShims` + `applyGiteaShimToEnv`、`giteaUdsServer.registerSession`、`hubLeaseBroker.resolveGitLease` + `gitLeaseOpenTimeoutMs`（1500ms）超时竞速与降级文案拼装；`bot-runtime.ts:11867` 还手写了第二份 `Promise.race` 定时器                                                                                                              |
| `server/git-configurator.ts:353–498` vs `L500–L995`                            | `GIT_CRED_UDS_MJS_SOURCE`（146 行）与 `GITEA_CLI_UDS_MJS_SOURCE`（496 行）                                                                                                                                                                 | 两份内嵌脚本各自复制了 UDS 连接、10s 超时、`chunks` 换行帧解析、JSON 错误兜底与 `MISSING_SESSION_IPC` 文案；后者还内嵌了第 3 份 `parseRemoteUrl` / `readGitRemote` / strict-host 匹配逻辑                                                                                                                                                                                                   |
| `server/gitea-uds-server.ts:1114–1294` vs `L1627–L1759`                        | `GiteaUdsServer.handleRequest` 第 5 步 vs `createGiteaLeaseVerifier`                                                                                                                                                                       | 双份四级多仓查找（1. 目标仓 active → 2. 目标仓 pending → 3. 目标仓 latestStatus → 4. 其他仓 active 提示 / `LEASE_MISSING`）及重复的 `memberUserId`、`repoScopes`、过期校验；修 `d545694` 多仓遮蔽时需同步改两处                                                                                                                                                                             |
| PR #141（`edde358`）衔接点                                                     | `hub-lease-broker.ts:37–44, 823–921`、`attribution-guard.ts:1939, 2319, 2468, 2543, 4323, 4348, 4388`、`bot-runtime.ts:11698–11725, 11815, 11855, 11978`、`gitea-uds-server.ts:62–93, 471–479, 687–696, 1176, 1285, 1338, 1383, 1400–1404` | 已落地 `botName`、`workspaceName`、`taskTitle`、`replacesLeaseId` 与双遍脱敏。C1 重构必须原样通过统一结构透传，禁止回退                                                                                                                                                                                                                                                                     |
| OPS 主会话阻塞点                                                               | `bot-runtime.ts:11649–11664, 11738` 与 `gitea-uds-server.ts:1150–1205`                                                                                                                                                                     | OPS 主会话（如 `bot-1d4ae3`）工作目录是 Bot 数据目录而非 Git checkout，导致 `remoteUrls = []` → `isGiteaStrictWorkspace = false` → 不注册 UDS 会话、不注入 `TEAM_COLLAB_CRED_SOCK` / `TEAM_COLLAB_CRED_IPC_TOKEN` 和 shim；即使后续 `git -C <worktree> push` 通过了 L1 归属检查，仍因缺少 UDS IPC 报 `MISSING_SESSION_IPC`，且 `GiteaUdsServer` 对 `LEASE_MISSING` 不会主动发起受控短期申请 |

---

## 2. 模块 Seam 与最小 TypeScript 接口草案

### 2.1 C2 深模块：`server/shell-git-policy.ts`（纯计算、零 I/O）

硬约束：**禁止导入 `node:fs`、`node:child_process`、`node:net`、`node:os` 或任何异步 I/O**；仅允许 `node:path`（`path.posix.basename` 与纯字符串路径拼接）和纯共享工具。

```ts
// server/shell-git-policy.ts

export type ShellConnector = "&&" | "||" | "|" | "&" | ";" | "\n" | null;

export interface ShellParseFlags {
  hasUnclosedQuote: boolean;
  hasRedirection: boolean;
  hasBackgroundAmpersand: boolean;
  hasSubshell: boolean;
  hasParameterExpansion: boolean;
  hasAnsiCOrLocaleQuote: boolean;
  hasUnsafeBraceExpansion: boolean;
}

export interface ParsedShellSegment {
  tokens: readonly string[];
  nextConnector: ShellConnector;
  /** 仅当词法扫描该段遇到 ANSI-C / locale 引用或非安全展开时标记 */
  hasSuspiciousQuoting: boolean;
}

export interface ParsedShellCommand {
  raw: string;
  segments: readonly ParsedShellSegment[];
  subshells: readonly string[];
  flags: ShellParseFlags;
}

export interface ReadonlyShellVerdict {
  allowed: boolean;
  reason?:
    | "empty"
    | "unsafe_syntax"
    | "unallowed_cd_prefix"
    | "unallowed_segment"
    | "unallowed_git_flag";
}

export interface ExtractedGitTargets {
  repoSlugs: readonly string[];
  explicitHosts: readonly string[];
  targetDirs: readonly string[];
}

export interface ShellCommandPolicyAnalysis {
  parsed: ParsedShellCommand;
  protectedWrite: ProtectedGitWriteInspection;
  readonlyVerdict: ReadonlyShellVerdict;
  extractTargetsForHost(targetHost: string): ExtractedGitTargets;
}

/** 单一词法入口：全项目只保留这一套 POSIX 风格 Shell 分词器 */
export function parseShellCommand(rawCommand: string): ParsedShellCommand;

/** 一次解析、产出 3 个判定视图 */
export function analyzeShellCommand(
  rawCommand: string,
  options?: { baseCwd?: string | null; maxDepth?: number },
): ShellCommandPolicyAnalysis;

/** 视图 1：兼容 AttributionGuard 现有契约（含对 ANSI-C/locale 绕过向量的保守拦截） */
export function inspectProtectedGitWriteCommand(
  rawCommand: string,
  baseCwd?: string | null,
  depth?: number,
): ProtectedGitWriteInspection;

export function isProtectedGitWriteCommand(rawCommand: string, depth?: number): boolean;

/** 视图 2：兼容 dispatch-guards / routing-failover 严格只读白名单契约 */
export function evaluateReadonlyShellCommand(rawCommand: string): ReadonlyShellVerdict;
export function isStrictlyReadonlyShellCommand(rawCommand: string): boolean;

/** 视图 3：替代 gitea-uds-server 正则提取，基于词法段抽取目标 Gitea repoSlug */
export function extractGitTargetRepoFromCommand(
  rawCommand: string,
  targetHost: string,
  normalizeRepoSlug: (raw: string) => string | null,
): string | null;
```

**词法安全收口关键点**：

1. **ANSI-C `$'...'` 与 locale `$"..."` 双视图一致处理**：
   - 在只读视图（`evaluateReadonlyShellCommand`）：按 `c90122e` 保持 fail-closed，直接返回 `allowed: false`（`unsafe_syntax`）。
   - 在写命令检查视图（`inspectProtectedGitWriteCommand`）：解出 `$'...'` / `$"..."` 基础转义文本参与命令名/子命令识别（拦截 `git $'push'`、`$'git' commit`、`git $'\x70ush'`），若出现无法确定静态还原的十六进制/Unicode 逃逸且同一段命中 `git`/`gt`/`tea`/`gh`，将其记入 `inlineOverrides.forbiddenConfigOverrides` 并标记 `isProtected = true`，按 fail-closed 拦截。
2. **大括号展开 `{...}` 规则统一**：仅允许紧跟 `@` 或 `^` 的安全 git reflog/peel 语法（`/^[a-zA-Z0-9._/:~+-]*$/` 且不含 `..`，沿用 `a3b7445`），其余未加引号 `{` 置 `hasUnsafeBraceExpansion = true`（只读视图直接拒绝）。
3. **视图 3 消除提交说明误匹配**：`extractGitTargetRepoFromCommand` 仅扫描每个词法段中 `git push` 的非选项 remote URL 参数、`gt`/`tea` 的 `--repo`/`-R`/`-r` 参数以及 `GITEA_CLI_REPO` 赋值，不扫 `git commit -m "..."` 的消息体，避免提交信息误伤目标仓判定。
4. **单次解析复用**：`index.server.ts` 或 `AttributionGuard` 可将单次 `parseShellCommand` / `analyzeShellCommand` 结果透传给只读守卫（或通过薄缓存/参数复用），消除 `agent.permission.before` 对同一条命令的二次词法解析。
5. **向后兼容**：`server/attribution-guard.ts`、`server/dispatch-guards.ts`、`server/gitea-uds-server.ts` 保留现有导出函数名作为薄转发，避免破坏既有测试和 `server/routing-failover.ts` 导入。

---

### 2.2 C1 深模块群：会话引导 + UDS 脚本协议模板 + 单一四级多仓裁决器 + OPS 受控短期租约

#### (A) 单一四级多仓裁决器：`server/gitea-lease-decision.ts`（纯内存态，不导入 `node:fs`）

收口 `GiteaUdsServer.handleRequest`（`L1114–L1294`）与 `createGiteaLeaseVerifier`（`L1627–L1759`）的双份裁决逻辑：

```ts
// server/gitea-lease-decision.ts

export type GiteaLeaseDecision =
  | {
      kind: "active";
      lease: ActiveGitLeaseInfo;
    }
  | {
      kind: "needs_reopen";
      reason: "latest_expired" | "active_expired" | "scoped_session_missing";
      replacesLeaseId?: string;
      otherActiveLease: ActiveGitLeaseInfo | null;
      fallbackPrompt: FormattedGiteaLeasePrompt;
    }
  | {
      kind: "deny";
      prompt: FormattedGiteaLeasePrompt;
    };

export interface EvaluateGiteaMultiRepoLeaseInput {
  broker: Pick<
    HubLeaseBroker,
    "getActiveGitLease" | "getPendingGitApproval" | "getLatestGitLeaseStatus"
  >;
  memberId: string;
  memberUserId: number;
  repoSlug: string;
  normalizedHost: string;
  hubUrlFallback: string | null;
  sessionAllowedRepoSlugs?: readonly string[];
  allowAutoReopenOnExpired: boolean;
  /** 仅受控 Bot 主会话（bot_main_scoped）且通过仓库白名单校验时为 true */
  allowScopedOnDemandRequest?: boolean;
  nowMs: number;
}

/**
 * 单一四级多仓裁决器：
 * 1) 目标 repoSlug 的 activeLease（校验 memberUserId、repoScopes、未过期）
 * 2) 目标 repoSlug 的 pendingApproval
 * 3) 目标 repoSlug 的 latestStatus（若 expired 且允许 reopen，返回 needs_reopen + replacesLeaseId）
 * 4) 其他仓 activeLease 窄范围提示（REPO_SCOPE_DENIED）或 LEASE_MISSING（若 bot_main_scoped 允许按需发起，返回 needs_reopen）
 */
export function evaluateGiteaMultiRepoLease(
  input: EvaluateGiteaMultiRepoLeaseInput,
): GiteaLeaseDecision;
```

- `GiteaUdsServer.handleRequest` 调用 `evaluateGiteaMultiRepoLease({ ..., allowAutoReopenOnExpired: true, allowScopedOnDemandRequest: session.sessionMode === "bot_main_scoped" })`：
  - `active` → 执行单次 `/redeem`（若 Hub 返回 `LEASE_EXPIRED` 再触发一次 reopen）；
  - `needs_reopen` → 调用 `tryReopenOrRequestGitLease`（携带 PR #141 `botName`/`workspaceName`/`taskTitle`/`replacesLeaseId` 及受控 TTL）；
  - `deny` → 直接返回格式化错误。
- `createGiteaLeaseVerifier` 调用同一个 `evaluateGiteaMultiRepoLease({ ..., allowAutoReopenOnExpired: false, allowScopedOnDemandRequest: false })`，零逻辑复制、零 `/redeem` 网络调用。

#### (B) 单一 Gitea 会话引导器：`server/gitea-session-bootstrap.ts`

收口 `server/attribution-guard.ts:4222–4436` 与 `server/bot-runtime.ts:11649–11936` 两份引导逻辑：

```ts
// server/gitea-session-bootstrap.ts

export type GiteaUdsSessionMode = "workspace_strict" | "bot_main_scoped";

export interface GiteaLeaseHumanMetadata {
  botName?: string;
  workspaceName?: string;
  taskTitle?: string;
}

export interface BootstrapGiteaSessionInput {
  mode: GiteaUdsSessionMode;
  agentId: string | null;
  workspaceId: string | null;
  cwd: string | null;
  purpose: string | undefined;
  isInternalRequest: boolean;
  isScheduledRun: boolean;
  botId: string | null;
  botScope: "personal" | "team" | null;
  botOwnerMemberId: string | null;
  actorMemberId: string | null;
  workspaceOwnerId: string | null;
  targetHost: string;
  repoSlugs: readonly string[];
  leaseTtlSec?: number;
  leasePurpose?: string;
  metadata: GiteaLeaseHumanMetadata;
  /** workspace_strict 启动期预热（1500ms 竞速）；bot_main_scoped 为 false（按需发起，不启动即弹窗） */
  prewarmLeaseOnOpen: boolean;
  openTimeoutMs: number;
  hostId: string;
  hubUrlFallback: string | null;
  hubBinding?: BotHubBinding;
  nextEnv: Record<string, string>;
}

export interface BootstrapGiteaSessionResult {
  registered: boolean;
  sessionMode: GiteaUdsSessionMode | null;
  authNotice: string | null;
}

export async function bootstrapGiteaSession(
  deps: GiteaSessionBootstrapDeps,
  input: BootstrapGiteaSessionInput,
): Promise<BootstrapGiteaSessionResult>;
```

- 统一负责：Option A 与三方身份预检 → `ensureMemberShims` + `applyGiteaShimToEnv` → 写入 `TEAM_COLLAB_GITEA_STRICT_HOSTS` → `giteaUdsServer.registerSession`（含 `sessionMode`、`repoSlugs`、PR #141 `botName`/`workspaceName`/`taskTitle`、`maxTtlSec`）→ 注入 `TEAM_COLLAB_CRED_SOCK` / `TEAM_COLLAB_CRED_IPC_TOKEN` → 按 `prewarmLeaseOnOpen` 决定是否执行 1500ms `awaitWithTimeout` 租约预热与提示拼装。
- `AttributionGuard.handleAgentOpenBefore` 与 `BotRuntime.handleAgentOpenBefore` 各自只负责收集上下文并委托给 `bootstrapGiteaSession`，消除双份 200+ 行重复代码。

#### (C) 共享 UDS 脚本协议模板：`server/gitea-uds-script-templates.ts`

从 `server/git-configurator.ts:353–995` 抽出，统一 `git-cred-uds.mjs` 与 `gitea-cli-uds.mjs` 的公共 UDS 客户端传输层片段：

```ts
// server/gitea-uds-script-templates.ts

export interface GiteaUdsScriptTemplateOptions {
  requestTimeoutMs?: number; // 默认 10_000
}

/** 渲染 git credential helper 脚本（共用 UDS 帧传输、超时、错误格式化与 MISSING_SESSION_IPC 契约） */
export function buildGitCredUdsScript(options?: GiteaUdsScriptTemplateOptions): string;

/** 渲染 gt/tea CLI shim 脚本（复用同一 UDS 帧传输片段与统一 remote 解析辅助片段） */
export function buildGiteaCliUdsScript(options?: GiteaUdsScriptTemplateOptions): string;
```

- 两个生成的 `.mjs` 脚本共享同一段 UDS 客户端传输模板（`MISSING_SESSION_IPC` 检查、10s 超时、换行帧缓冲、JSON 解析、`failWithPrompt`），消除脚本协议双份维护。
- 与宿主 `goodideal/paseo#13` 的边界：`MISSING_SESSION_IPC` 错误码、stderr 前缀 `[team-collab/git-cred-uds]` / `[team-collab/gitea-cli-uds]`、非 `get` 操作与 GitHub 域名 `exit 0` 行为保持完全兼容，不抢改宿主侧后台 `git fetch` 降噪逻辑。

---

### 2.3 OPS 主会话受控短期租约路径（核心安全设计）

#### 适用范围与前置门禁（全部满足才开放，任一不满足保持 fail-closed）

1. **会话身份门禁（Option A）**：必须是交互式托管 Bot 会话（`purpose !== "history"` 且 `!isInternalRequest`）、非定时/非事件自动运行（`!isScheduledRun`）、存在明确的真实触发成员 `triggeredByMemberId`（非空且 `!== SYSTEM_BOT_MEMBER_ID`，绝不回落 `bot.ownerMemberId`）、成员在 roster 中启用且已绑定正整数 `hubUserId`。
2. **多仓白名单收口（禁止通配符）**：当 Bot 主会话启动于非 Git Bot 数据目录（`isGiteaStrictWorkspace === false`）时，系统计算受控允许仓库集合 `scopedRepoSlugs`：
   - 扫描本机已缓存/已知的 Paseo 工作区，仅纳入同时满足以下 3 条的工作区所指向的 strict Gitea remote 仓库：
     1. 工作区归属人 `owner.kind === "member" && owner.id === triggeredByMemberId`；
     2. 若 `bot.guardrails.allowedProjectKeys.length > 0`，工作区项目命中该白名单；
     3. remote 域名命中 `giteaStrictHosts`，经 `normalizeAndValidateRepoSlug` 校验合法。
   - 结果去重排序且硬上限 `<= MAX_GIT_LEASE_REPO_SLUGS`（16）。**若集合为空，不注册 UDS 会话、不注入任何 IPC 变量**（完全维持现有 fail-closed 行为）。
3. **短 TTL 上限与单仓隔离**：
   - 会话注册标记 `sessionMode: "bot_main_scoped"`、`leaseTtlSec: OPS_MAIN_GIT_LEASE_TTL_SEC`（默认 `1800` 秒 = 30 分钟，可由选项收紧但硬上限 `<= 3600` 秒 = 1 小时，短于普通工作区默认 4 小时）。
   - 启动期 `prewarmLeaseOnOpen: false`：不批量为所有允许仓库弹 Hub 审批，仅注入 shim 与 UDS IPC 凭据通道。
   - **实际执行目标仓操作时才单仓申请**：例如 OPS 执行 `git -C <worktree> push` 或 `gt release create --repo owner/repo`，向 Hub 申请的 `repoSlugs` 严格仅为 `[resolvedRepoSlug]`（单仓），并附带 PR #141 脱敏元数据（`botName`、目标 `workspaceName`、当前活跃 `taskTitle`、明确 `purpose: "Bot 主会话受控操作申请 Gitea 短期租约"`）。
4. **权限钩子 L1 防线不降级**：
   - 在 `AttributionGuard.handleAgentPermissionBefore` 中，OPS 发起的跨目录 `git -C <ws> push` / `gt` / `tea` 仍必须通过全部 L1 检查：目标工作区归属人 `=== triggeredByMemberId`、非 shared main checkout、无内联 config/env 注入、worktree `user.name`/`user.email` 一致、`resolvedRepoSlug ∈ session.repoSlugs`。
   - **关键衔接**：当 `createGiteaLeaseVerifier` 在权限前检查发现 `bot_main_scoped` 会话目标仓处于 `LEASE_MISSING` 时，允许通过受控回调触发一次非阻塞单仓 `resolveGitLease`（带短超时），若返回 `pending_approval` 则在拒绝消息中直接给出 Hub 审批链接（`approvalUrl`），真人点击审批后 OPS 即可重放命令并经 UDS 单次 `/redeem` 放行，**全程无需借壳 CTO**。

#### 时序与状态流转

```mermaid
sequenceDiagram
    participant Human as 真人成员(已绑 hubUserId)
    participant OPS as OPS 主会话(Bot 数据目录)
    participant Runtime as BotRuntime + GiteaSessionBootstrap
    participant Guard as AttributionGuard + ShellGitPolicy
    participant UDS as GiteaUdsServer + MultiRepoDecision
    participant Broker as HubLeaseBroker(纯内存)
    participant Hub as CoDevAI-Hub

    Human->>OPS: 发起交互任务（推仓/打标）
    OPS->>Runtime: agent.open.before (cwd=bots/bot-1d4ae3)
    Runtime->>Runtime: Option A 校验 triggeredByMemberId + 计算 scopedRepoSlugs(归属本人 ∩ allowedProjectKeys)
    Runtime->>UDS: registerSession(mode="bot_main_scoped", repoSlugs=scopedRepoSlugs, maxTtlSec=1800, PR#141 metadata)
    Runtime-->>OPS: 注入 shim + TEAM_COLLAB_CRED_SOCK/IPC_TOKEN（零明文 PAT，不批量弹审批）

    OPS->>Guard: agent.permission.before (git -C /ws/repo push)
    Guard->>Guard: C2 单一词法解析 targetDir + repoSlug + L1 三方归属/署名/防注入校验
    Guard->>UDS: 实时内存租约核验(四级多仓裁决)
    alt 无有效租约 (LEASE_MISSING)
        UDS->>Broker: resolveGitLease(repoSlugs=[targetRepo], ttlSec=1800, botName/workspaceName/taskTitle)
        Broker->>Hub: POST /ephemeral-keys (脱敏元数据)
        Hub-->>Broker: 202 approval_pending + approvalUrl
        Broker-->>Guard: 返回待审批提示与 approvalUrl
        Guard-->>OPS: 拦截并展示本人 Hub 审批链接
        Human->>Hub: 本人 JWT 审批确认
        Broker->>Hub: 后台长轮询结算 -> 写入纯内存 gitActiveLeases
        OPS->>Guard: 重试 git -C /ws/repo push
        Guard-->>OPS: L1 + 内存租约校验通过
    end
    OPS->>UDS: git-cred-uds / gitea-cli-uds 请求凭据
    UDS->>Broker: redeemGitCredential(leaseId, targetRepo)
    Broker->>Hub: 单次换取短时 token
    Broker-->>UDS: 返回短时 token（用完即丢，零落盘）
    UDS-->>OPS: 注入当次 git/gt 子进程完成推送

    Note over OPS,Broker: 会话关闭/归档、工作区移交、成员停用或插件重载 -> forgetAgent + revokeGitLease(best-effort)
```

#### 吊销与失效收口

| 事件                                                               | 处理动作                                                                                                                                                              |
| :----------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.close.after` / `agent.archive.after`                        | `giteaUdsServer.forgetAgent(agentId)`；若为 `bot_main_scoped` 会话，追踪该会话签发的专属短期 `leaseId` 并调用 `hubLeaseBroker.revokeGitLease(leaseId)`（best-effort） |
| 工作区移交 / 重分配（`assignWorkspaceOwner` / `handoffWorkspace`） | 通知 `giteaUdsServer.invalidateScopedSessionsForMember(previousOwnerId)` 或收缩其 `repoSlugs`，防止旧主会话保留已移交仓库的访问窗口                                   |
| Bot 删除 / 脱离 Hub / 成员禁用或变更 `hubUserId`                   | `hubLeaseBroker.revokeBotLeases(botId)` + 清理关联 UDS 会话                                                                                                           |
| 插件热重载 / Daemon 重启                                           | `giteaUdsServer.dispose()` + `hubLeaseBroker.dispose()`，内存租约按 §12.6 预期清空，新会话需重新建立                                                                  |

---

## 3. `bots.sqlite` Schema 变更评估

**结论：零 Schema 变更。**

- `bots/bots.sqlite` 维持 `BOT_MEMORY_SCHEMA_VERSION = 16`，不新增表、不加列、不写迁移。
- `shared/settings.ts` 维持 `version: 1`，不新增破坏性配置项。
- 审计事件复用 `usage.sqlite` 现有 `AuditCategory = "policy_guard"` 和 `HubLeaseBroker` 的脱敏内存审计回调（`maskLeaseIdForLog`，仅记 `event`、`leaseKind`、`maskedLeaseId`、`botId`、`actorMemberId`、`repoSlug`、`ttlSec`、`sessionMode`、`code`）。

---

## 4. 安全与不变量核对清单

1. **§12.6 纯内存态硬禁令**：`server/hub-lease-broker.ts`、`server/gitea-lease-decision.ts`、`server/shell-git-policy.ts` 均**禁止导入 `node:fs`**，不写 `secrets.json`、`bots-registry.json`、`bots.sqlite`、临时文件或明文日志。测试通过静态源码检查守卫（类似 `tests/host-modules.test.ts`）。
2. **L2 凭据隔离不被击穿**：Agent 环境变量永不注入 `GITEA_TOKEN`、`GITEA_CLI_TOKEN`、`TEA_TOKEN`、`GITEA_CLI_CONFIG_DIR`；`bot_main_scoped` 仅注入 UDS socket 路径、随机 `ipcToken` 和隔离 shim，单次 `/redeem` 凭据只在子进程内存存续。
3. **PR #141 Human Metadata 脱敏不降级**：所有新旧路径发起 `resolveGitLease` 统一经 `HubLeaseBroker` 内 `applyLeaseHumanMetadata`（`sanitizeLeaseMetadataField` + `sanitizeLeaseIdMetadata`）清洗，脱敏凭据/JWT/PAT/绝对路径，超长安全截断，空值省略字段键名。
4. **防词法逃逸表驱动测试向量（C2 必测）**：
   - ANSI-C / locale 引用绕过：`git $'push' origin main`、`$'git' commit -m x`、`git $'\x70ush'`、`$"git" push`；
   - 反斜杠与引号拼接绕过：`g\it p"us"h`、`""git'' commit -m x`、`env -S "git push"`、`command -p gt pr create`；
   - 配置/环境变量注入绕过：`GIT_CONFIG_COUNT=1 git commit`、`git -c core.sshCommand=evil push`、`git config user.email x@y && git commit`、`gt --config /tmp/a pr create`；
   - 只读白名单逃逸回归：`git diff --output=/tmp/p`、`git log --rotate-to=x`、`git branch -D main`、`echo {a,b}`、`git status > /tmp/out`、`git status $(id)`，以及合法放行用例 `cd /repo && git log @{1}..HEAD`、`git show HEAD^{tree}`；
   - 提交说明误匹配回归：`git commit -m "fix --repo evil/repo"` 不得把 `evil/repo` 抽成目标仓。
5. **热重载预期失效边界**：文档与错误提示明确告知，Daemon 重启或 `paseo plugin reload team-collab` 会释放纯内存态 UDS 会话表与活跃租约；既有会话需重启/新开以重新获取 IPC 凭据（触发 `MISSING_SESSION_IPC` 或 `INVALID_IPC_TOKEN` 是预期 fail-closed 行为）。

---

## 5. PR 拆分粒度、合入顺序与冲突隔离

| 顺序                   | PR 标识与标题建议                                                                                | 改动文件边界                                                                                                                                                                                                                                                                                                                                                                                                      | 依赖与冲突隔离                                                                                                                      |
| :--------------------- | :----------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- |
| **第 1 个 PR（先合）** | `refactor(guards): unify shell lexer and git command policy`（**C2**）                           | 新增 `server/shell-git-policy.ts`、`tests/shell-git-policy.test.ts`；精简 `server/attribution-guard.ts`（删除 `L240–L1557` 改为薄转发）、`server/dispatch-guards.ts`（删除 `L755–L1170` 改为薄转发）、`server/gitea-uds-server.ts`（替换 `extractRepoSlugFromCommand`）；`index.server.ts` 权限钩子消除重复解析                                                                                                   | 零 I/O，不碰 `server/bot-runtime.ts`，不碰 `server/hub-lease-broker.ts`；必须先合入 `main`                                          |
| **第 2 个 PR（后合）** | `refactor(gitea): unify session lease bootstrap and scoped bot-main leases`（**C1 + OPS 路径**） | 新增 `server/gitea-lease-decision.ts`、`server/gitea-session-bootstrap.ts`、`server/gitea-uds-script-templates.ts`；收口 `server/attribution-guard.ts`（`L4222–L4436`）、`server/bot-runtime.ts`（仅尾部 `L11649–L11936` 替换为薄委托）、`server/gitea-uds-server.ts`（接四级裁决器 + `bot_main_scoped`）、`server/git-configurator.ts`（接统一脚本模板）、`index.server.ts`（关闭/归档吊销挂点）；补充单测与 E2E | 严格等待 C2 合入后从 `main` 切分支，确保 `attribution-guard.ts` 串行；`bot-runtime.ts` 只改尾部 ~30 行，避开 C5/C6 在前中段的改动面 |

---

## 6. 回滚方式与量化验收指标

### 6.1 回滚方式

- **C2 回滚**：直接 `git revert` C2 PR commit；因对外导出的函数签名和行为契约不变、无 schema 变更，可秒级回退。
- **C1 回滚**：直接 `git revert` C1 PR commit 并重启/重载插件；因无数据库迁移、无磁盘状态变更、纯内存态租约随重载自动清空，不存在脏数据残留。

### 6.2 量化验收指标

| 指标                                 | 基线（`edde358`）                        | 目标                                                                                                                                               |
| :----------------------------------- | :--------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/attribution-guard.ts` 行数   | 5,241 行                                 | `<= 3,850` 行（C2 净减约 1,200 行，C1 再减约 180 行）                                                                                              |
| 仓库内 Shell 词法器实现数量          | 2 套全量词法器 + 1 套正则抽取            | 仅 1 套（`server/shell-git-policy.ts`），零双份                                                                                                    |
| UDS 客户端脚本传输与四级多仓裁决份数 | 各 2 份                                  | 各 1 份（`gitea-uds-script-templates.ts`、`gitea-lease-decision.ts`）                                                                              |
| 词法逃逸表驱动测试向量               | 分散在 2 个测试文件                      | `tests/shell-git-policy.test.ts` 覆盖 `>= 25` 组跨视图逃逸与合法放行向量                                                                           |
| OPS 主会话推 Gitea 能力              | 触发 `MISSING_SESSION_IPC`，必须借壳 CTO | 经真人触发 + 本人 Hub 审批后，在主会话内以 `<= 30m`（硬上限 `<= 1h`）单仓短期租约直接完成 `git push`/`tag`/`gt` 操作，无需借壳 CTO，会话关闭即吊销 |
| PR #141 回归与全量门禁               | 基线全绿                                 | `tests/hub-lease-broker.test.ts`、`tests/gitea-uds-server.test.ts`、`tests/gitea-l2-uds-e2e.test.ts` 与 `npm run check:agent` 100% 全绿，0 警告    |
