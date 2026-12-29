import path from "node:path";
import {
  isProjectAllowedByGuardrails,
  type BotGuardrails,
  type BotHubBinding,
} from "../shared/bots.js";
import { SYSTEM_BOT_MEMBER_ID, type TeamMemberProfile } from "../shared/contracts.js";
import { formatGiteaLeaseAuthPrompt } from "./gitea-lease-prompt.js";
import type { GitConfigurator, MemberShimPaths } from "./git-configurator.js";
import type { GiteaUdsSessionInput } from "./gitea-uds-server.js";
import {
  DEFAULT_GIT_LEASE_PURPOSE,
  DEFAULT_GIT_LEASE_TTL_SEC,
  MAX_GIT_LEASE_REPO_SLUGS,
  normalizeAndValidateRepoSlug,
  type GitLeaseResult,
  type HubLeaseBroker,
} from "./hub-lease-broker.js";
import type { MemberSecretRecord } from "./secret-store.js";

export type GiteaUdsSessionMode = "workspace_strict" | "bot_main_scoped";

export const OPS_MAIN_GIT_LEASE_TTL_SEC = 1_800;
export const MAX_SCOPED_GIT_LEASE_TTL_SEC = 3_600;
export const DEFAULT_BOT_MAIN_SCOPED_LEASE_PURPOSE = "Bot 主会话受控操作申请 Gitea 短期租约";

export interface GiteaLeaseHumanMetadata {
  botName?: string;
  workspaceName?: string;
  taskTitle?: string;
}

export interface GiteaSessionBootstrapUdsLike {
  readonly socketPath: string | null;
  start(): Promise<string>;
  registerSession(input: GiteaUdsSessionInput): { ipcToken: string; socketPath: string | null };
}

export interface GiteaSessionBootstrapDeps {
  dataDir: string;
  giteaStrictHosts: ReadonlySet<string>;
  getRoster: () => readonly TeamMemberProfile[];
  gitConfigurator?: Pick<GitConfigurator, "ensureMemberShims">;
  getMemberSecrets: (memberId: string) => MemberSecretRecord | null;
  giteaUdsServer?: GiteaSessionBootstrapUdsLike;
  hubLeaseBroker?: Pick<
    HubLeaseBroker,
    "resolveGitLease" | "getActiveGitLease" | "getLatestGitLeaseStatus"
  >;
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
  workspaceOwnerKind?: "member" | "bot" | null;
  workspaceOwnerFound?: boolean;
  targetHost: string;
  repoSlugs: readonly string[];
  leaseTtlSec?: number;
  leasePurpose?: string;
  metadata: GiteaLeaseHumanMetadata;
  /** `workspace_strict` prewarms on open (1500ms race); `bot_main_scoped` stays false (on-demand). */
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

export interface OwnedWorkspaceRepoCandidate {
  workspaceId: string;
  cwd: string;
  name?: string | null;
  owner: { kind: "member" | "bot"; id: string } | null;
}

export function clampScopedGitLeaseTtlSec(rawTtlSec: number | undefined): number {
  const candidate = rawTtlSec ?? OPS_MAIN_GIT_LEASE_TTL_SEC;
  if (!Number.isFinite(candidate) || candidate <= 0) {
    return OPS_MAIN_GIT_LEASE_TTL_SEC;
  }
  return Math.min(MAX_SCOPED_GIT_LEASE_TTL_SEC, Math.max(1, Math.floor(candidate)));
}

export async function awaitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export function mapLatestGitLeaseStatusCode(
  latest: { status?: string; code?: string } | null | undefined,
): string {
  if (!latest) {
    return "LEASE_MISSING";
  }
  if (latest.status === "pending_approval") {
    return "LEASE_PENDING_APPROVAL";
  }
  if (latest.status === "expired") {
    return "LEASE_EXPIRED";
  }
  if (latest.status === "revoked") {
    return "LEASE_REVOKED";
  }
  return latest.code ?? "LEASE_MISSING";
}

export function formatGitLeaseResultAuthPrompt(params: {
  result: GitLeaseResult;
  memberId: string;
  workspaceOwnerId: string | null;
  repoSlug: string | null;
  targetHost: string;
  hubUrlFallback: string | null;
  nowMs?: number;
}): string | null {
  const { result, memberId, workspaceOwnerId, repoSlug, targetHost, hubUrlFallback, nowMs } =
    params;
  if (result.status === "active") {
    return null;
  }
  if (result.status === "pending_approval") {
    return formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId,
      workspaceOwnerId,
      repoSlug,
      targetHost,
      hubUrl: result.hubUrl ?? hubUrlFallback,
      approvalId: result.approvalId,
      approvalExpiresAt: result.approvalExpiresAt,
      expiresAt: result.expiresAt,
      ttlSec: result.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
      ...(nowMs !== undefined ? { nowMs } : {}),
    }).message;
  }
  if (result.status === "expired") {
    return formatGiteaLeaseAuthPrompt({
      code: result.code === "APPROVAL_EXPIRED" ? "APPROVAL_EXPIRED" : "LEASE_EXPIRED",
      memberId,
      workspaceOwnerId,
      repoSlug,
      targetHost,
      hubUrl: result.hubUrl ?? hubUrlFallback,
      ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
      ...(nowMs !== undefined ? { nowMs } : {}),
      detail: result.message,
    }).message;
  }
  if (result.status === "revoked") {
    return formatGiteaLeaseAuthPrompt({
      code: "LEASE_REVOKED",
      memberId,
      workspaceOwnerId,
      repoSlug,
      targetHost,
      hubUrl: result.hubUrl ?? hubUrlFallback,
      ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
      ...(nowMs !== undefined ? { nowMs } : {}),
      detail: result.message,
    }).message;
  }
  if (result.status === "standalone") {
    return formatGiteaLeaseAuthPrompt({
      code: "LEASE_MISSING",
      memberId,
      workspaceOwnerId,
      repoSlug,
      targetHost,
      hubUrl: hubUrlFallback,
      ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
      ...(nowMs !== undefined ? { nowMs } : {}),
      detail: result.reason,
    }).message;
  }
  if (result.status === "cluster_mode_required") {
    return formatGiteaLeaseAuthPrompt({
      code: result.code,
      memberId,
      workspaceOwnerId,
      repoSlug,
      targetHost,
      hubUrl: hubUrlFallback,
      ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
      ...(nowMs !== undefined ? { nowMs } : {}),
    }).message;
  }
  return formatGiteaLeaseAuthPrompt({
    code: result.code ?? "LEASE_MISSING",
    memberId,
    workspaceOwnerId,
    repoSlug,
    targetHost,
    hubUrl: result.hubUrl ?? hubUrlFallback,
    approvalId: result.approvalId,
    ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
    ...(nowMs !== undefined ? { nowMs } : {}),
    detail: result.message,
  }).message;
}

function isPathInsideDirSimple(candidate: string, parentDir: string): boolean {
  const rawParent = path.resolve(parentDir);
  const resolved = path.resolve(candidate);
  const normParent = rawParent.toLowerCase();
  const normResolved = resolved.toLowerCase();
  return (
    resolved === rawParent ||
    resolved.startsWith(rawParent + path.sep) ||
    normResolved === normParent ||
    normResolved.startsWith(normParent + path.sep)
  );
}

export function applyGiteaShimToEnv(
  env: Record<string, string>,
  dataDir: string,
  shimDir: string | null | undefined,
  zdotdir?: string | null,
): void {
  if (!shimDir) {
    return;
  }
  const resolvedShimDir = path.resolve(shimDir);
  const basePath = env.PATH || process.env.PATH || "";
  const parts = basePath.split(path.delimiter).filter(Boolean);
  env.PATH = [resolvedShimDir, ...parts.filter((p) => path.resolve(p) !== resolvedShimDir)].join(
    path.delimiter,
  );
  env.TEAM_COLLAB_SHIM_DIR = resolvedShimDir;
  if (zdotdir) {
    const resolvedWrapper = path.resolve(zdotdir);
    const managedRoot = path.resolve(dataDir, "zdotdir");
    const existingZdotdir = env.ZDOTDIR ?? process.env.ZDOTDIR;
    if (
      typeof existingZdotdir === "string" &&
      existingZdotdir.trim() &&
      !isPathInsideDirSimple(existingZdotdir, managedRoot) &&
      !isPathInsideDirSimple(existingZdotdir, resolvedWrapper)
    ) {
      env.TEAM_COLLAB_ORIG_ZDOTDIR = existingZdotdir;
    }
    env.ZDOTDIR = resolvedWrapper;
  }
}

function normalizeAndCapRepoSlugs(rawSlugs: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of rawSlugs) {
    const valid = normalizeAndValidateRepoSlug(raw);
    if (valid) {
      unique.add(valid);
    }
  }
  return Array.from(unique)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_GIT_LEASE_REPO_SLUGS);
}

/**
 * Computes the sorted, deduplicated strict Gitea repoSlug allowlist for a
 * `bot_main_scoped` session:
 *   workspaces owned by `triggeredByMemberId` ∩ `bot.guardrails.allowedProjectKeys` (when non-empty).
 *
 * Returns an empty array (fail-closed) when no eligible workspace repo matches.
 */
export async function computeScopedGiteaRepoSlugs(params: {
  workspaces: readonly OwnedWorkspaceRepoCandidate[];
  triggeredByMemberId: string;
  guardrails: Pick<BotGuardrails, "allowedProjectKeys">;
  giteaStrictHosts: ReadonlySet<string>;
  listRemoteUrls: (cwd: string) => Promise<string[]>;
  extractHostnameFromRemoteUrl: (remoteUrl: string) => string | null;
  parseRepoSlugFromRemoteUrl: (remoteUrl: string, expectedHost?: string | null) => string | null;
}): Promise<{ repoSlugs: string[]; targetHost: string | null }> {
  const cleanMemberId = params.triggeredByMemberId.trim();
  if (!cleanMemberId || cleanMemberId === SYSTEM_BOT_MEMBER_ID) {
    return { repoSlugs: [], targetHost: null };
  }

  const slugs = new Set<string>();
  let targetHost: string | null = null;

  for (const ws of params.workspaces) {
    if (!ws.owner || ws.owner.kind !== "member" || ws.owner.id !== cleanMemberId) {
      continue;
    }
    const cleanCwd = ws.cwd?.trim();
    if (!cleanCwd) {
      continue;
    }
    const dirBase = path.basename(cleanCwd);
    const candidates = [ws.workspaceId, ws.name ?? null, cleanCwd, dirBase];
    if (!isProjectAllowedByGuardrails(params.guardrails, candidates)) {
      continue;
    }

    let remoteUrls: string[] = [];
    try {
      remoteUrls = await params.listRemoteUrls(cleanCwd);
    } catch {
      continue;
    }
    for (const remoteUrl of remoteUrls) {
      const host = params.extractHostnameFromRemoteUrl(remoteUrl);
      const bare = host ? host.trim().toLowerCase().replace(/:\d+$/, "") : null;
      if (!bare || !params.giteaStrictHosts.has(bare)) {
        continue;
      }
      const slug = params.parseRepoSlugFromRemoteUrl(remoteUrl, bare);
      const valid = slug ? normalizeAndValidateRepoSlug(slug) : null;
      if (!valid) {
        continue;
      }
      if (!targetHost) {
        targetHost = bare;
      }
      slugs.add(valid);
    }
  }

  const sorted = Array.from(slugs)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_GIT_LEASE_REPO_SLUGS);
  return { repoSlugs: sorted, targetHost: sorted.length > 0 ? targetHost : null };
}

/**
 * Unified Gitea session bootstrap used by both human workspaces (`AttributionGuard`)
 * and managed Bot sessions (`BotRuntime`).
 *
 * - Enforces Option A & 3-way identity agreement before registering UDS IPC or injecting shims.
 * - Preserves PR #141 human-readable lease metadata (`botName`, `workspaceName`, `taskTitle`).
 * - Supports `workspace_strict` (prewarm race) and `bot_main_scoped` (on-demand, short TTL, no open popup).
 */
export async function bootstrapGiteaSession(
  deps: GiteaSessionBootstrapDeps,
  input: BootstrapGiteaSessionInput,
): Promise<BootstrapGiteaSessionResult> {
  if (input.purpose === "history" || input.isInternalRequest) {
    return { registered: false, sessionMode: null, authNotice: null };
  }

  const actorMemberId = input.actorMemberId?.trim() || null;
  const workspaceOwnerId = input.workspaceOwnerId?.trim() || null;
  const normalizedRepoSlugs = normalizeAndCapRepoSlugs(input.repoSlugs);
  const primaryRepoSlug = normalizedRepoSlugs[0] ?? null;

  if (input.mode === "bot_main_scoped") {
    // Hard fail-closed gates: NEVER fall back to `botOwnerMemberId`, NEVER inject IPC on empty repo set.
    if (
      input.isScheduledRun ||
      !actorMemberId ||
      actorMemberId === SYSTEM_BOT_MEMBER_ID ||
      normalizedRepoSlugs.length === 0
    ) {
      return { registered: false, sessionMode: null, authNotice: null };
    }
    const member = deps.getRoster().find((m) => m.id === actorMemberId) ?? null;
    if (
      !member ||
      member.enabled === false ||
      typeof member.hubUserId !== "number" ||
      !Number.isSafeInteger(member.hubUserId) ||
      member.hubUserId <= 0
    ) {
      return { registered: false, sessionMode: null, authNotice: null };
    }

    const shims: MemberShimPaths | undefined = deps.gitConfigurator?.ensureMemberShims(
      member,
      deps.getMemberSecrets(member.id),
    );
    const shimDir = shims?.cliShimDir ?? shims?.teaShimDir;
    applyGiteaShimToEnv(input.nextEnv, deps.dataDir, shimDir, shims?.zdotdir);
    input.nextEnv.TEAM_COLLAB_GITEA_STRICT_HOSTS = Array.from(deps.giteaStrictHosts).join(",");

    let registered = false;
    const maxTtlSec = clampScopedGitLeaseTtlSec(input.leaseTtlSec);
    if (deps.giteaUdsServer && input.agentId) {
      const sockPath =
        deps.giteaUdsServer.socketPath ?? (await deps.giteaUdsServer.start().catch(() => null));
      const reg = deps.giteaUdsServer.registerSession({
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        workspaceOwnerId: member.id,
        actorMemberId: member.id,
        botId: input.botId,
        ...(input.metadata.botName ? { botName: input.metadata.botName } : {}),
        botScope: input.botScope,
        ownerMemberId: input.botOwnerMemberId?.trim() || null,
        ...(input.metadata.workspaceName ? { workspaceName: input.metadata.workspaceName } : {}),
        ...(input.metadata.taskTitle ? { taskTitle: input.metadata.taskTitle } : {}),
        isScheduledRun: false,
        sessionMode: "bot_main_scoped",
        maxTtlSec,
        repoSlugs: normalizedRepoSlugs,
        cwd: input.cwd,
      });
      const boundSock = reg.socketPath ?? sockPath;
      if (boundSock) {
        input.nextEnv.TEAM_COLLAB_CRED_SOCK = boundSock;
        input.nextEnv.TEAM_COLLAB_CRED_IPC_TOKEN = reg.ipcToken;
        registered = true;
      }
    }

    // `bot_main_scoped` strictly skips open-time prewarm so no bulk Hub approvals pop up on open.
    return {
      registered,
      sessionMode: registered ? "bot_main_scoped" : null,
      authNotice: null,
    };
  }

  // `workspace_strict` mode
  if (input.isScheduledRun || !actorMemberId || actorMemberId === SYSTEM_BOT_MEMBER_ID) {
    return {
      registered: false,
      sessionMode: null,
      authNotice: formatGiteaLeaseAuthPrompt({
        code: "MISSING_TRIGGERED_BY_MEMBER",
        memberId: null,
        workspaceOwnerId: input.workspaceOwnerKind === "member" ? workspaceOwnerId : null,
        repoSlug: primaryRepoSlug,
        targetHost: input.targetHost,
        hubUrl: input.hubUrlFallback,
      }).message,
    };
  }

  const member = deps.getRoster().find((m) => m.id === actorMemberId) ?? null;
  if (!member || member.enabled === false) {
    return {
      registered: false,
      sessionMode: null,
      authNotice: formatGiteaLeaseAuthPrompt({
        code: "MEMBER_INACTIVE",
        memberId: actorMemberId,
        workspaceOwnerId: input.workspaceOwnerKind === "member" ? workspaceOwnerId : null,
        repoSlug: primaryRepoSlug,
        targetHost: input.targetHost,
        hubUrl: input.hubUrlFallback,
      }).message,
    };
  }

  if (
    input.workspaceOwnerFound === false ||
    !workspaceOwnerId ||
    input.workspaceOwnerKind !== "member"
  ) {
    return {
      registered: false,
      sessionMode: null,
      authNotice: formatGiteaLeaseAuthPrompt({
        code: input.workspaceOwnerKind === "bot" ? "SYSTEM_BOT_FORBIDDEN" : "WORKSPACE_UNCLAIMED",
        memberId: member.id,
        workspaceOwnerId,
        repoSlug: primaryRepoSlug,
        targetHost: input.targetHost,
        hubUrl: input.hubUrlFallback,
        detail:
          input.workspaceOwnerFound === false ? "未匹配到工作区归属记录" : "工作区尚未认领成员身份",
      }).message,
    };
  }

  if (workspaceOwnerId !== member.id) {
    return {
      registered: false,
      sessionMode: null,
      authNotice: formatGiteaLeaseAuthPrompt({
        code: "ACTOR_OWNER_MISMATCH",
        memberId: member.id,
        workspaceOwnerId,
        repoSlug: primaryRepoSlug,
        targetHost: input.targetHost,
        hubUrl: input.hubUrlFallback,
      }).message,
    };
  }

  const shims: MemberShimPaths | undefined = deps.gitConfigurator?.ensureMemberShims(
    member,
    deps.getMemberSecrets(member.id),
  );
  const shimDir = shims?.cliShimDir ?? shims?.teaShimDir;
  applyGiteaShimToEnv(input.nextEnv, deps.dataDir, shimDir, shims?.zdotdir);
  input.nextEnv.TEAM_COLLAB_GITEA_STRICT_HOSTS = Array.from(deps.giteaStrictHosts).join(",");

  let registered = false;
  if (deps.giteaUdsServer && input.agentId) {
    const sockPath =
      deps.giteaUdsServer.socketPath ?? (await deps.giteaUdsServer.start().catch(() => null));
    const reg = deps.giteaUdsServer.registerSession({
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      workspaceOwnerId,
      actorMemberId: member.id,
      botId: input.botId,
      ...(input.metadata.botName ? { botName: input.metadata.botName } : {}),
      botScope: input.botScope,
      ownerMemberId: input.botOwnerMemberId?.trim() || null,
      ...(input.metadata.workspaceName ? { workspaceName: input.metadata.workspaceName } : {}),
      ...(input.metadata.taskTitle ? { taskTitle: input.metadata.taskTitle } : {}),
      isScheduledRun: false,
      sessionMode: "workspace_strict",
      ...(normalizedRepoSlugs.length > 0 ? { repoSlugs: normalizedRepoSlugs } : {}),
      cwd: input.cwd,
    });
    const boundSock = reg.socketPath ?? sockPath;
    if (boundSock) {
      input.nextEnv.TEAM_COLLAB_CRED_SOCK = boundSock;
      input.nextEnv.TEAM_COLLAB_CRED_IPC_TOKEN = reg.ipcToken;
      registered = true;
    }
  }

  if (
    typeof member.hubUserId !== "number" ||
    !Number.isSafeInteger(member.hubUserId) ||
    member.hubUserId <= 0
  ) {
    return {
      registered,
      sessionMode: registered ? "workspace_strict" : null,
      authNotice: formatGiteaLeaseAuthPrompt({
        code: "HUB_USER_UNBOUND",
        memberId: member.id,
        workspaceOwnerId,
        repoSlug: primaryRepoSlug,
        targetHost: input.targetHost,
        hubUrl: input.hubUrlFallback,
      }).message,
    };
  }

  if (!input.prewarmLeaseOnOpen || !deps.hubLeaseBroker || normalizedRepoSlugs.length === 0) {
    return {
      registered,
      sessionMode: registered ? "workspace_strict" : null,
      authNotice: null,
    };
  }

  let leaseBotId = input.botId?.trim() || "";
  if (!leaseBotId && input.workspaceId?.trim()) {
    leaseBotId = `workspace:${input.workspaceId.trim()}`;
  } else if (!leaseBotId && input.agentId?.trim()) {
    leaseBotId = `agent:${input.agentId.trim()}`;
  }
  const resolvePromise = deps.hubLeaseBroker
    .resolveGitLease({
      ...(input.hubBinding?.state === "attached" ? { hubBinding: input.hubBinding } : {}),
      botId: leaseBotId,
      memberUserId: member.hubUserId,
      hostId: input.hostId,
      repoSlugs: normalizedRepoSlugs,
      ...(input.leaseTtlSec !== undefined ? { ttlSec: input.leaseTtlSec } : {}),
      purpose: input.leasePurpose ?? DEFAULT_GIT_LEASE_PURPOSE,
      ...(input.metadata.botName ? { botName: input.metadata.botName } : {}),
      ...(input.metadata.workspaceName ? { workspaceName: input.metadata.workspaceName } : {}),
      ...(input.metadata.taskTitle ? { taskTitle: input.metadata.taskTitle } : {}),
    })
    .catch(
      (): GitLeaseResult => ({
        status: "error",
        code: "LEASE_RESOLVE_EXCEPTION",
      }),
    );

  const raced = await awaitWithTimeout(resolvePromise, input.openTimeoutMs);
  let authNotice: string | null = null;
  if (!raced.timedOut) {
    authNotice = formatGitLeaseResultAuthPrompt({
      result: raced.value,
      memberId: member.id,
      workspaceOwnerId,
      repoSlug: primaryRepoSlug,
      targetHost: input.targetHost,
      hubUrlFallback: input.hubUrlFallback,
    });
  } else {
    const active = deps.hubLeaseBroker.getActiveGitLease({
      memberUserId: member.hubUserId,
      ...(primaryRepoSlug ? { repoSlug: primaryRepoSlug } : {}),
    });
    if (!active) {
      const latest = deps.hubLeaseBroker.getLatestGitLeaseStatus({
        memberUserId: member.hubUserId,
        ...(primaryRepoSlug ? { repoSlug: primaryRepoSlug } : {}),
      });
      authNotice = formatGiteaLeaseAuthPrompt({
        code: mapLatestGitLeaseStatusCode(latest),
        memberId: member.id,
        workspaceOwnerId,
        repoSlug: primaryRepoSlug,
        targetHost: input.targetHost,
        hubUrl: latest?.hubUrl ?? input.hubUrlFallback,
        approvalId: latest?.approvalId,
        approvalExpiresAt: latest?.approvalExpiresAt,
        expiresAt: latest?.expiresAt,
        ttlSec: latest?.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
        detail: latest?.message,
      }).message;
    }
  }

  return {
    registered,
    sessionMode: registered ? "workspace_strict" : null,
    authNotice,
  };
}

export interface HandleScopedLeaseMissingDeps {
  hubLeaseBroker: Pick<
    HubLeaseBroker,
    "resolveGitLease" | "getActiveGitLease" | "getLatestGitLeaseStatus"
  >;
  trackScopedHandle: (agentId: string, leaseOrApprovalId: string) => void;
  getHostId: () => string;
  openTimeoutMs?: number;
}

export interface HandleScopedLeaseMissingInput {
  session: {
    agentId: string;
    botId: string | null;
    botName: string | null;
    workspaceName: string | null;
    taskTitle: string | null;
    maxTtlSec?: number;
  };
  memberId: string;
  memberUserId: number;
  repoSlug: string;
  targetHost: string;
  hubUrlFallback: string | null;
  replacesLeaseId?: string;
}

/**
 * Controlled single-repo lease request for `bot_main_scoped` L1 permission checks.
 * Bounded by a short timeout (default 1500ms), tracks pending approvals for revocation,
 * and surfaces real failure codes/messages instead of swallowing errors.
 */
export async function handleScopedLeaseMissing(
  deps: HandleScopedLeaseMissingDeps,
  input: HandleScopedLeaseMissingInput,
): Promise<
  | { ok: true; leaseId: string; leaseMemberUserId: number }
  | { ok: false; code: string; message: string }
> {
  const ttlSec = clampScopedGitLeaseTtlSec(input.session.maxTtlSec ?? OPS_MAIN_GIT_LEASE_TTL_SEC);
  const botId = input.session.botId?.trim() || `agent:${input.session.agentId}`;
  const timeoutMs = Math.max(50, deps.openTimeoutMs ?? 1_500);

  const resolvePromise = deps.hubLeaseBroker
    .resolveGitLease({
      botId,
      memberUserId: input.memberUserId,
      hostId: deps.getHostId(),
      repoSlugs: [input.repoSlug],
      ttlSec,
      disableCrossSessionReuse: true,
      purpose: DEFAULT_BOT_MAIN_SCOPED_LEASE_PURPOSE,
      ...(input.session.botName ? { botName: input.session.botName } : {}),
      ...(input.session.workspaceName ? { workspaceName: input.session.workspaceName } : {}),
      ...(input.session.taskTitle ? { taskTitle: input.session.taskTitle } : {}),
      ...(input.replacesLeaseId ? { replacesLeaseId: input.replacesLeaseId } : {}),
    })
    .catch(
      (err): GitLeaseResult => ({
        status: "error",
        code: "LEASE_RESOLVE_EXCEPTION",
        message: err instanceof Error ? err.message : String(err),
      }),
    );

  const raced = await awaitWithTimeout(resolvePromise, timeoutMs);
  if (raced.timedOut) {
    const active = deps.hubLeaseBroker.getActiveGitLease({
      memberUserId: input.memberUserId,
      repoSlug: input.repoSlug,
      botId,
    });
    if (
      active &&
      active.repoScopes.length === 1 &&
      typeof active.ttlSec === "number" &&
      active.ttlSec <= ttlSec
    ) {
      deps.trackScopedHandle(input.session.agentId, active.leaseId);
      return {
        ok: true,
        leaseId: active.leaseId,
        leaseMemberUserId: active.memberUserId,
      };
    }
    // Always observe late settlement so pending/active handles are tracked or immediately revoked.
    void resolvePromise.then((lateResult) => {
      if (lateResult.status === "pending_approval") {
        deps.trackScopedHandle(input.session.agentId, lateResult.approvalId);
        if (lateResult.leaseId) {
          deps.trackScopedHandle(input.session.agentId, lateResult.leaseId);
        }
        return;
      }
      if (
        lateResult.status === "active" &&
        lateResult.botId === botId &&
        lateResult.repoScopes.length === 1 &&
        typeof lateResult.ttlSec === "number" &&
        lateResult.ttlSec <= ttlSec
      ) {
        deps.trackScopedHandle(input.session.agentId, lateResult.leaseId);
      }
    });
    const latest = deps.hubLeaseBroker.getLatestGitLeaseStatus({
      memberUserId: input.memberUserId,
      repoSlug: input.repoSlug,
      botId,
    });
    if (latest?.approvalId && latest.status === "pending_approval") {
      deps.trackScopedHandle(input.session.agentId, latest.approvalId);
    }
    if (latest?.leaseId && latest.status === "pending_approval") {
      deps.trackScopedHandle(input.session.agentId, latest.leaseId);
    }
    const code = mapLatestGitLeaseStatusCode(latest);
    const prompt = formatGiteaLeaseAuthPrompt({
      code: latest ? code : "LEASE_RESOLVE_TIMEOUT",
      memberId: input.memberId,
      workspaceOwnerId: input.memberId,
      repoSlug: input.repoSlug,
      targetHost: input.targetHost,
      hubUrl: latest?.hubUrl ?? input.hubUrlFallback,
      approvalId: latest?.approvalId,
      approvalExpiresAt: latest?.approvalExpiresAt,
      expiresAt: latest?.expiresAt,
      ttlSec: latest?.ttlSec ?? ttlSec,
      detail: latest?.message ?? `申请 Gitea 短期租约超时（>${timeoutMs}ms），请稍后重试`,
    });
    return { ok: false, code: prompt.code, message: prompt.message };
  }

  const result = raced.value;
  if (result.status === "active") {
    if (
      result.botId === botId &&
      result.repoScopes.length === 1 &&
      typeof result.ttlSec === "number" &&
      result.ttlSec <= ttlSec
    ) {
      deps.trackScopedHandle(input.session.agentId, result.leaseId);
      return {
        ok: true,
        leaseId: result.leaseId,
        leaseMemberUserId: result.memberUserId,
      };
    }
    const prompt = formatGiteaLeaseAuthPrompt({
      code: "REPO_SCOPE_DENIED",
      memberId: input.memberId,
      workspaceOwnerId: input.memberId,
      repoSlug: input.repoSlug,
      allowedRepoSlugs: result.repoScopes,
      targetHost: input.targetHost,
      hubUrl: result.hubUrl ?? input.hubUrlFallback,
      ttlSec,
      detail: "返回的租约不符合 bot_main_scoped 单仓短 TTL 约束",
    });
    return { ok: false, code: prompt.code, message: prompt.message };
  }

  if (result.status === "pending_approval") {
    deps.trackScopedHandle(input.session.agentId, result.approvalId);
    if (result.leaseId) {
      deps.trackScopedHandle(input.session.agentId, result.leaseId);
    }
    const prompt = formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId: input.memberId,
      workspaceOwnerId: input.memberId,
      repoSlug: input.repoSlug,
      targetHost: input.targetHost,
      hubUrl: result.hubUrl ?? input.hubUrlFallback,
      approvalId: result.approvalId,
      approvalExpiresAt: result.approvalExpiresAt,
      expiresAt: result.expiresAt,
      ttlSec: result.ttlSec ?? ttlSec,
    });
    return { ok: false, code: prompt.code, message: prompt.message };
  }

  const message =
    formatGitLeaseResultAuthPrompt({
      result,
      memberId: input.memberId,
      workspaceOwnerId: input.memberId,
      repoSlug: input.repoSlug,
      targetHost: input.targetHost,
      hubUrlFallback: input.hubUrlFallback,
    }) ??
    formatGiteaLeaseAuthPrompt({
      code: result.status === "cluster_mode_required" ? result.code : "LEASE_MISSING",
      memberId: input.memberId,
      workspaceOwnerId: input.memberId,
      repoSlug: input.repoSlug,
      targetHost: input.targetHost,
      hubUrl: input.hubUrlFallback,
      ttlSec,
    }).message;
  let errorCode = "LEASE_MISSING";
  if (result.status === "cluster_mode_required") {
    errorCode = result.code;
  } else if (result.status === "expired") {
    errorCode = result.code === "APPROVAL_EXPIRED" ? "APPROVAL_EXPIRED" : "LEASE_EXPIRED";
  } else if (result.status === "revoked") {
    errorCode = "LEASE_REVOKED";
  } else if (result.status !== "standalone" && result.code) {
    errorCode = result.code;
  }
  return { ok: false, code: errorCode, message };
}
