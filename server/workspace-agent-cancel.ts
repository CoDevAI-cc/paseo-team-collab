import {
  WORKSPACE_AGENT_CANCEL_DIRTY_PREVIEW_LIMIT,
  WORKSPACE_AGENT_CANCEL_REASON_MAX_CHARS,
  type TeamCollabWorkspacesAgentCancelInput,
  type TeamCollabWorkspacesAgentCancelOutput,
} from "../shared/bot-contracts.js";
import { canMemberEditBot, isInternalBotAgentRecord } from "../shared/bots.js";
import {
  parseWorkspaceOwnerMetadata,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_BOT_ID_META_KEY,
} from "../shared/contracts.js";
import { redactSecrets, sanitizeTextPreview } from "../shared/turn-classifier.js";
import type { BotStore } from "./bot-store.js";
import { BoundedIdempotencyCache, CommandCenterError } from "./command-center-writes.js";
import {
  inspectWorkspaceGitWorkingTree,
  type HandoffGitWorkingTreeState,
} from "./handoff-executor.js";
import type { UsageLedger } from "./usage-ledger.js";

const CANCEL_RPC_NAME = "team_collab.workspaces.agent.cancel";
const REMOTE_CLIENT_TIMEOUT_MS = 5_000;
const REFRESH_OP_TIMEOUT_MS = 5_000;
const CANCEL_OP_TIMEOUT_MS = 10_000;
const DIRTY_FILE_PATH_MAX_CHARS = 120;
const AUDIT_DETAIL_MAX_CHARS = 1_500;

interface AgentRefLike {
  refresh?(): Promise<{ agent?: Record<string, unknown> | null } | Record<string, unknown> | null>;
  current?(): Record<string, unknown> | null;
  cancel?(): Promise<unknown>;
}

interface WorkspaceRefLike {
  refresh?(): Promise<Record<string, unknown> | null>;
  current?(): Record<string, unknown> | null;
}

export interface WorkspaceAgentCancelPaseoLike {
  hosts?: {
    list?(): Promise<{
      self?: { serverId?: string | null } | null;
      hosts?: ReadonlyArray<{ serverId?: string | null; status?: string | null }> | null;
    } | null>;
    client?(serverId: string): Promise<WorkspaceAgentCancelPaseoLike | null | undefined>;
  } | null;
  agents?: {
    ref?(agentId: string): AgentRefLike | null | undefined;
  } | null;
  workspaces?: {
    ref?(workspaceId: string): WorkspaceRefLike | null | undefined;
  } | null;
}

export interface WorkspaceAgentCancelDeps {
  botStore: Pick<BotStore, "getBot">;
  usageLedger?: Pick<UsageLedger, "recordAuditEvent"> | null;
  getSelfHostId?: () => string | null;
  idempotencyCache?: BoundedIdempotencyCache;
  inspectGitWorkingTree?: (
    workspaceDir: string | null | undefined,
  ) => Promise<HandoffGitWorkingTreeState>;
  onCancelSuccess?: () => void;
}

function sanitizeOptionalReason(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return sanitizeTextPreview(trimmed, WORKSPACE_AGENT_CANCEL_REASON_MAX_CHARS) ?? null;
}

function sanitizeDirtyFileEntry(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Strip any leading absolute prefix (1+ dirs or drive/root slash) to keep audit and UI payloads relative-only.
  const withoutAbsPrefix = trimmed
    .replace(/^(?:[A-Za-z]:)?(?:[\\/][^\\/]+)+[\\/]/, (match) => {
      const parts = match
        .split(/[\\/]/)
        .filter(Boolean)
        .filter((part) => !/^[A-Za-z]:$/.test(part));
      return parts.length > 0 ? `.../${parts[parts.length - 1]}/` : "";
    })
    .replace(/^[A-Za-z]:[\\/]/, "")
    .replace(/^[\\/]+/, "");
  // eslint-disable-next-line no-control-regex
  const redacted = redactSecrets(withoutAbsPrefix).replace(/[\u0000-\u001f\u007f]/g, " ");
  if (redacted.length <= DIRTY_FILE_PATH_MAX_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, DIRTY_FILE_PATH_MAX_CHARS - 3)}...`;
}

function normalizeDirtyFiles(files: readonly string[]): string[] {
  const result: string[] = [];
  for (const file of files) {
    if (result.length >= WORKSPACE_AGENT_CANCEL_DIRTY_PREVIEW_LIMIT) break;
    const sanitized = sanitizeDirtyFileEntry(file);
    if (sanitized) result.push(sanitized);
  }
  return result;
}

function extractAgentRecord(
  refreshed: { agent?: Record<string, unknown> | null } | Record<string, unknown> | null,
  fallback: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (refreshed && typeof refreshed === "object") {
    const nested = (refreshed as { agent?: unknown }).agent;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      return nested as Record<string, unknown>;
    }
    if (typeof (refreshed as { id?: unknown }).id === "string") {
      return refreshed;
    }
  }
  return fallback && typeof fallback === "object" ? fallback : null;
}

function extractActiveTurnId(agent: Record<string, unknown> | null): string | null {
  if (!agent) return null;
  const activeTurn = agent.activeTurn;
  if (activeTurn && typeof activeTurn === "object" && !Array.isArray(activeTurn)) {
    const rec = activeTurn as { id?: unknown; turnId?: unknown };
    if (typeof rec.id === "string" && rec.id.trim()) return rec.id.trim();
    if (typeof rec.turnId === "string" && rec.turnId.trim()) return rec.turnId.trim();
  }
  if (typeof agent.activeTurnId === "string" && agent.activeTurnId.trim()) {
    return agent.activeTurnId.trim();
  }
  return null;
}

function isAgentRunningStatus(agent: Record<string, unknown> | null): boolean {
  if (!agent) return false;
  const status = typeof agent.status === "string" ? agent.status.trim().toLowerCase() : "";
  return status === "running" || status === "initializing" || status === "busy";
}

function extractWorkspaceDir(wsSnap: Record<string, unknown> | null): string | null {
  if (!wsSnap) return null;
  for (const key of ["workspaceDirectory", "cwd", "projectRootPath"]) {
    const val = wsSnap[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

function extractCachedIsDirty(wsSnap: Record<string, unknown> | null): boolean | null {
  if (!wsSnap) return null;
  if (typeof wsSnap.isDirty === "boolean") return wsSnap.isDirty;
  const gitRuntime = wsSnap.gitRuntime;
  if (gitRuntime && typeof gitRuntime === "object" && !Array.isArray(gitRuntime)) {
    const dirty = (gitRuntime as { isDirty?: unknown }).isDirty;
    if (typeof dirty === "boolean") return dirty;
  }
  return null;
}

function normalizeHostStatus(
  raw: unknown,
): "online" | "offline" | "error" | "connecting" | "unknown" {
  if (typeof raw !== "string") return "unknown";
  const norm = raw.trim().toLowerCase();
  if (norm === "online" || norm === "offline" || norm === "error" || norm === "connecting") {
    return norm;
  }
  return "unknown";
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isNetworkOrTimeoutError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("ehostunreach") ||
    msg.includes("enetunreach") ||
    msg.includes("socket hang up") ||
    msg.includes("offline") ||
    msg.includes("disconnected") ||
    msg.includes("unreachable") ||
    msg.includes("abort")
  );
}

function buildAuditDetail(payload: Record<string, unknown>): string {
  const raw = JSON.stringify(payload);
  return redactSecrets(raw).slice(0, AUDIT_DETAIL_MAX_CHARS);
}

function recordCancelAudit(
  deps: WorkspaceAgentCancelDeps,
  params: {
    actorMemberId: string;
    workspaceId: string;
    agentId: string;
    serverId: string | null;
    outcome: string;
    code: TeamCollabWorkspacesAgentCancelOutput["code"];
    expectedTurnId: string;
    currentTurnId?: string | null;
    confirmDirty: boolean;
    isDirty?: boolean | null;
    dirtyUnknown?: boolean;
    dirtyFileCount?: number | null;
    reason: string | null;
    ownerId?: string | null;
    ownerName?: string | null;
  },
): void {
  deps.usageLedger?.recordAuditEvent({
    category: "agent",
    action: "workspace.agent_cancel",
    riskLevel: "high",
    actorSource: "plugin_rpc",
    actorId: params.actorMemberId,
    targetOwnerId: params.ownerId ?? null,
    targetOwnerName: params.ownerName ?? null,
    workspaceId: params.workspaceId,
    agentId: params.agentId,
    summary: sanitizeTextPreview(
      `workspace.agent_cancel:${params.outcome} (${params.code}) ws=${params.workspaceId} ag=${params.agentId}`,
      240,
    )!,
    detail: buildAuditDetail({
      outcome: params.outcome,
      code: params.code,
      serverId: params.serverId,
      expectedTurnId: params.expectedTurnId,
      currentTurnId: params.currentTurnId ?? null,
      confirmDirty: params.confirmDirty,
      isDirty: params.isDirty ?? null,
      dirtyUnknown: params.dirtyUnknown ?? false,
      dirtyFileCount: params.dirtyFileCount ?? null,
      reason: params.reason,
    }),
  });
}

function makeFailure(
  input: TeamCollabWorkspacesAgentCancelInput,
  code: Exclude<TeamCollabWorkspacesAgentCancelOutput["code"], "ok">,
  message: string,
  resolvedServerId?: string | null,
  extra?: Partial<TeamCollabWorkspacesAgentCancelOutput>,
): TeamCollabWorkspacesAgentCancelOutput {
  return {
    ok: false,
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    serverId: resolvedServerId !== undefined ? resolvedServerId : input.serverId?.trim() || null,
    cancelledTurnId: "",
    replayed: false,
    code,
    message: sanitizeTextPreview(message, 240) ?? code,
    ...extra,
  };
}

export function checkWorkspaceEditAuthorization(params: {
  wsSnap: Record<string, unknown> | null;
  actorMemberId: string;
  botStore: Pick<BotStore, "getBot">;
}): {
  allowed: boolean;
  ownerId: string | null;
  ownerName: string | null;
  denyMessage?: string;
} {
  const { wsSnap, actorMemberId, botStore } = params;
  if (!wsSnap) {
    return {
      allowed: false,
      ownerId: null,
      ownerName: null,
      denyMessage: "Cannot verify workspace ownership.",
    };
  }
  const actor = actorMemberId.trim().toLowerCase();
  if (!actor) {
    return {
      allowed: false,
      ownerId: null,
      ownerName: null,
      denyMessage: "Missing actor member identity.",
    };
  }
  if (wsSnap.canMemberEdit === false) {
    const owner = parseWorkspaceOwnerMetadata(wsSnap.metadata);
    return {
      allowed: false,
      ownerId: owner?.id ?? null,
      ownerName: owner?.name ?? null,
      denyMessage: "Member does not have edit permission for this workspace.",
    };
  }
  const meta =
    wsSnap.metadata && typeof wsSnap.metadata === "object" && !Array.isArray(wsSnap.metadata)
      ? (wsSnap.metadata as Record<string, unknown>)
      : null;
  if (meta && meta.canMemberEdit === false) {
    const owner = parseWorkspaceOwnerMetadata(wsSnap.metadata);
    return {
      allowed: false,
      ownerId: owner?.id ?? null,
      ownerName: owner?.name ?? null,
      denyMessage: "Member does not have edit permission for this workspace.",
    };
  }

  const owner = parseWorkspaceOwnerMetadata(wsSnap.metadata);
  if (!owner) {
    return {
      allowed: false,
      ownerId: null,
      ownerName: null,
      denyMessage: "Workspace owner metadata is missing; refusing cancel (fail-closed).",
    };
  }

  if (owner.kind === "bot" || owner.id === SYSTEM_BOT_MEMBER_ID) {
    const metaBotId =
      meta && typeof meta[TEAM_COLLAB_BOT_ID_META_KEY] === "string"
        ? (meta[TEAM_COLLAB_BOT_ID_META_KEY] as string).trim()
        : "";
    let fallbackBotId = "";
    if (owner.id.startsWith("bot:")) {
      fallbackBotId = owner.id.slice(4);
    } else if (owner.id !== SYSTEM_BOT_MEMBER_ID) {
      fallbackBotId = owner.id;
    }
    const botId = metaBotId || fallbackBotId;
    const bot = botId ? botStore.getBot(botId) : null;
    if (!bot || !canMemberEditBot(bot, actorMemberId)) {
      return {
        allowed: false,
        ownerId: owner.id,
        ownerName: owner.name ?? null,
        denyMessage: "Member cannot manage the bot owning this workspace.",
      };
    }
    return { allowed: true, ownerId: owner.id, ownerName: owner.name ?? null };
  }

  if (owner.id.trim().toLowerCase() !== actor) {
    return {
      allowed: false,
      ownerId: owner.id,
      ownerName: owner.name ?? null,
      denyMessage: "Only the workspace owner can interrupt its active turn.",
    };
  }

  return { allowed: true, ownerId: owner.id, ownerName: owner.name ?? null };
}

export async function executeWorkspaceAgentCancel(
  input: TeamCollabWorkspacesAgentCancelInput,
  requestPaseo: WorkspaceAgentCancelPaseoLike | null | undefined,
  deps: WorkspaceAgentCancelDeps,
): Promise<TeamCollabWorkspacesAgentCancelOutput> {
  const sanitizedReason = sanitizeOptionalReason(input.reason);
  const requestedServerId = input.serverId?.trim() || null;
  const confirmDirty = input.confirmDirty === true;
  const cache = deps.idempotencyCache;
  const inspectGit = deps.inspectGitWorkingTree ?? inspectWorkspaceGitWorkingTree;

  // 1. Strict request-scoped context requirement (never fall back to background server.paseo).
  if (!requestPaseo || typeof requestPaseo !== "object") {
    recordCancelAudit(deps, {
      actorMemberId: input.actorMemberId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      serverId: requestedServerId,
      outcome: "denied_missing_context",
      code: "permission_denied",
      expectedTurnId: input.expectedTurnId,
      confirmDirty,
      reason: sanitizedReason,
    });
    return makeFailure(
      input,
      "permission_denied",
      "Request-scoped host context is unavailable (fail-closed).",
      requestedServerId,
    );
  }

  // 2. Single-hop cross-host resolution & offline rejection.
  let targetPaseo: WorkspaceAgentCancelPaseoLike = requestPaseo;
  let resolvedServerId: string | null = requestedServerId;
  let isRemote = false;
  let selfHostId = deps.getSelfHostId?.()?.trim() || null;
  if (requestedServerId) {
    let remoteStatus: "online" | "offline" | "error" | "connecting" | "unknown" | null = null;
    if (typeof requestPaseo.hosts?.list === "function") {
      try {
        const hostDir = await withTimeout(requestPaseo.hosts.list(), REMOTE_CLIENT_TIMEOUT_MS);
        const dirSelf = hostDir?.self?.serverId?.trim();
        if (dirSelf) selfHostId = dirSelf;
        if (dirSelf && requestedServerId === dirSelf) {
          resolvedServerId = dirSelf;
        } else {
          const match = hostDir?.hosts?.find((h) => h?.serverId?.trim() === requestedServerId);
          remoteStatus = match ? normalizeHostStatus(match.status) : "offline";
        }
      } catch {
        remoteStatus = "unknown";
      }
    }
    isRemote = !selfHostId || requestedServerId !== selfHostId;
    if (isRemote) {
      if (remoteStatus && remoteStatus !== "online") {
        recordCancelAudit(deps, {
          actorMemberId: input.actorMemberId,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          serverId: requestedServerId,
          outcome: "denied_host_offline",
          code: "host_offline",
          expectedTurnId: input.expectedTurnId,
          confirmDirty,
          reason: sanitizedReason,
        });
        return makeFailure(
          input,
          "host_offline",
          `Target host '${requestedServerId}' is offline (${remoteStatus}).`,
          requestedServerId,
        );
      }
      if (typeof requestPaseo.hosts?.client !== "function") {
        recordCancelAudit(deps, {
          actorMemberId: input.actorMemberId,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          serverId: requestedServerId,
          outcome: "denied_host_offline",
          code: "host_offline",
          expectedTurnId: input.expectedTurnId,
          confirmDirty,
          reason: sanitizedReason,
        });
        return makeFailure(
          input,
          "host_offline",
          `Remote host client is unavailable for '${requestedServerId}'.`,
          requestedServerId,
        );
      }
      try {
        const client = await withTimeout(
          Promise.resolve().then(() => requestPaseo.hosts!.client!(requestedServerId)),
          REMOTE_CLIENT_TIMEOUT_MS,
        );
        if (!client) {
          recordCancelAudit(deps, {
            actorMemberId: input.actorMemberId,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            serverId: requestedServerId,
            outcome: "denied_host_offline",
            code: "host_offline",
            expectedTurnId: input.expectedTurnId,
            confirmDirty,
            reason: sanitizedReason,
          });
          return makeFailure(
            input,
            "host_offline",
            `Remote host '${requestedServerId}' returned no client handle.`,
            requestedServerId,
          );
        }
        targetPaseo = client;
      } catch {
        recordCancelAudit(deps, {
          actorMemberId: input.actorMemberId,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          serverId: requestedServerId,
          outcome: "denied_host_offline",
          code: "host_offline",
          expectedTurnId: input.expectedTurnId,
          confirmDirty,
          reason: sanitizedReason,
        });
        return makeFailure(
          input,
          "host_offline",
          `Remote host '${requestedServerId}' is unreachable.`,
          requestedServerId,
        );
      }
    }
  } else {
    resolvedServerId = selfHostId;
  }

  if (typeof targetPaseo.agents?.ref !== "function") {
    recordCancelAudit(deps, {
      actorMemberId: input.actorMemberId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      serverId: resolvedServerId,
      outcome: "denied_missing_agents_api",
      code: "permission_denied",
      expectedTurnId: input.expectedTurnId,
      confirmDirty,
      reason: sanitizedReason,
    });
    return makeFailure(
      input,
      "permission_denied",
      "Request-scoped agents API is unavailable (fail-closed).",
      resolvedServerId,
    );
  }

  // 3. Fail-closed workspace ownership / canMemberEdit check BEFORE querying target agentId
  //    so unauthorized callers cannot enumerate agents or internal Team Bots.
  let wsSnap: Record<string, unknown> | null = null;
  if (typeof targetPaseo.workspaces?.ref === "function") {
    const wsRef = targetPaseo.workspaces.ref(input.workspaceId);
    if (wsRef) {
      if (typeof wsRef.refresh === "function") {
        try {
          const refreshedWs = await withTimeout(
            Promise.resolve().then(() => wsRef.refresh!()),
            REFRESH_OP_TIMEOUT_MS,
          );
          wsSnap = refreshedWs ?? wsRef.current?.() ?? null;
        } catch (err) {
          if (isNetworkOrTimeoutError(err)) {
            recordCancelAudit(deps, {
              actorMemberId: input.actorMemberId,
              workspaceId: input.workspaceId,
              agentId: input.agentId,
              serverId: resolvedServerId,
              outcome: "failed_workspace_refresh_offline",
              code: "host_offline",
              expectedTurnId: input.expectedTurnId,
              confirmDirty,
              reason: sanitizedReason,
            });
            return makeFailure(
              input,
              "host_offline",
              "Failed to reach host while verifying workspace ownership.",
              resolvedServerId,
            );
          }
          recordCancelAudit(deps, {
            actorMemberId: input.actorMemberId,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            serverId: resolvedServerId,
            outcome: "failed_workspace_refresh",
            code: "cancel_failed",
            expectedTurnId: input.expectedTurnId,
            confirmDirty,
            reason: sanitizedReason,
          });
          return makeFailure(
            input,
            "cancel_failed",
            err instanceof Error ? err.message : "Failed to refresh workspace snapshot.",
            resolvedServerId,
          );
        }
      } else {
        wsSnap = wsRef.current?.() ?? null;
      }
    }
  }
  const auth = checkWorkspaceEditAuthorization({
    wsSnap,
    actorMemberId: input.actorMemberId,
    botStore: deps.botStore,
  });
  if (!auth.allowed) {
    recordCancelAudit(deps, {
      actorMemberId: input.actorMemberId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      serverId: resolvedServerId,
      outcome: "denied_permission",
      code: "permission_denied",
      expectedTurnId: input.expectedTurnId,
      confirmDirty,
      reason: sanitizedReason,
      ownerId: auth.ownerId,
      ownerName: auth.ownerName,
    });
    return makeFailure(
      input,
      "permission_denied",
      auth.denyMessage ?? "Permission denied.",
      resolvedServerId,
    );
  }

  // 4. Load target agent snapshot after workspace authorization (fail-closed).
  const agentRef = targetPaseo.agents.ref(input.agentId);
  if (!agentRef) {
    recordCancelAudit(deps, {
      actorMemberId: input.actorMemberId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      serverId: resolvedServerId,
      outcome: "rejected_not_found",
      code: "not_found",
      expectedTurnId: input.expectedTurnId,
      confirmDirty,
      reason: sanitizedReason,
      ownerId: auth.ownerId,
      ownerName: auth.ownerName,
    });
    return makeFailure(input, "not_found", "Target agent handle not found.", resolvedServerId);
  }
  let refreshedAgentRaw:
    | { agent?: Record<string, unknown> | null }
    | Record<string, unknown>
    | null = null;
  if (typeof agentRef.refresh === "function") {
    try {
      refreshedAgentRaw = await withTimeout(
        Promise.resolve().then(() => agentRef.refresh!()),
        REFRESH_OP_TIMEOUT_MS,
      );
    } catch (err) {
      if (isNetworkOrTimeoutError(err)) {
        recordCancelAudit(deps, {
          actorMemberId: input.actorMemberId,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          serverId: resolvedServerId,
          outcome: "failed_agent_refresh_offline",
          code: "host_offline",
          expectedTurnId: input.expectedTurnId,
          confirmDirty,
          reason: sanitizedReason,
          ownerId: auth.ownerId,
          ownerName: auth.ownerName,
        });
        return makeFailure(
          input,
          "host_offline",
          "Failed to reach host while loading target agent state.",
          resolvedServerId,
        );
      }
      recordCancelAudit(deps, {
        actorMemberId: input.actorMemberId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        serverId: resolvedServerId,
        outcome: "failed_agent_refresh",
        code: "cancel_failed",
        expectedTurnId: input.expectedTurnId,
        confirmDirty,
        reason: sanitizedReason,
        ownerId: auth.ownerId,
        ownerName: auth.ownerName,
      });
      return makeFailure(
        input,
        "cancel_failed",
        err instanceof Error ? err.message : "Failed to refresh target agent state.",
        resolvedServerId,
      );
    }
  }
  const currentAgentRaw = agentRef.current?.() ?? null;
  const agent = extractAgentRecord(refreshedAgentRaw ?? null, currentAgentRaw);
  if (!agent) {
    recordCancelAudit(deps, {
      actorMemberId: input.actorMemberId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      serverId: resolvedServerId,
      outcome: "rejected_not_found",
      code: "not_found",
      expectedTurnId: input.expectedTurnId,
      confirmDirty,
      reason: sanitizedReason,
      ownerId: auth.ownerId,
      ownerName: auth.ownerName,
    });
    return makeFailure(input, "not_found", "Target agent not found.", resolvedServerId);
  }

  const agentWorkspaceId =
    typeof agent.workspaceId === "string" && agent.workspaceId.trim()
      ? agent.workspaceId.trim()
      : null;
  if (!agentWorkspaceId || agentWorkspaceId !== input.workspaceId) {
    recordCancelAudit(deps, {
      actorMemberId: input.actorMemberId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      serverId: resolvedServerId,
      outcome: "denied_workspace_mismatch",
      code: "permission_denied",
      expectedTurnId: input.expectedTurnId,
      confirmDirty,
      reason: sanitizedReason,
      ownerId: auth.ownerId,
      ownerName: auth.ownerName,
    });
    return makeFailure(
      input,
      "permission_denied",
      "Target agent does not belong to the specified workspace.",
      resolvedServerId,
    );
  }

  // 5. Protect internal managed Team Bots (same guard as server/bot-tools.ts).
  if (isInternalBotAgentRecord(agent as Parameters<typeof isInternalBotAgentRecord>[0])) {
    recordCancelAudit(deps, {
      actorMemberId: input.actorMemberId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      serverId: resolvedServerId,
      outcome: "denied_internal_bot",
      code: "internal_bot_protected",
      expectedTurnId: input.expectedTurnId,
      confirmDirty,
      reason: sanitizedReason,
      ownerId: auth.ownerId,
      ownerName: auth.ownerName,
    });
    return makeFailure(
      input,
      "internal_bot_protected",
      "Refused: cannot interrupt an internal managed Team Bot.",
      resolvedServerId,
    );
  }

  // 6. Post-auth idempotency lookup/dedup (unauthorized callers cannot probe cached results).
  const runBody = async (): Promise<TeamCollabWorkspacesAgentCancelOutput> => {
    // 7. Active turn + optimistic lock check.
    if (!isAgentRunningStatus(agent)) {
      recordCancelAudit(deps, {
        actorMemberId: input.actorMemberId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        serverId: resolvedServerId,
        outcome: "rejected_not_running",
        code: "not_running",
        expectedTurnId: input.expectedTurnId,
        confirmDirty,
        reason: sanitizedReason,
        ownerId: auth.ownerId,
        ownerName: auth.ownerName,
      });
      return makeFailure(
        input,
        "not_running",
        "Target agent is not currently running.",
        resolvedServerId,
      );
    }
    const currentTurnId = extractActiveTurnId(agent);
    if (!currentTurnId || currentTurnId !== input.expectedTurnId) {
      recordCancelAudit(deps, {
        actorMemberId: input.actorMemberId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        serverId: resolvedServerId,
        outcome: "rejected_turn_conflict",
        code: "turn_conflict",
        expectedTurnId: input.expectedTurnId,
        currentTurnId,
        confirmDirty,
        reason: sanitizedReason,
        ownerId: auth.ownerId,
        ownerName: auth.ownerName,
      });
      return makeFailure(
        input,
        "turn_conflict",
        "Active turn changed before cancel could run. Refresh and retry.",
        resolvedServerId,
        { currentTurnId },
      );
    }

    // 8. Git working-tree dirty & unknown fail-safe check.
    // Never probe local filesystem git when targeting a remote host.
    const workspaceDir = extractWorkspaceDir(wsSnap);
    const cachedIsDirty = extractCachedIsDirty(wsSnap);
    let dirtyState: {
      isDirty: boolean | null;
      dirtyUnknown: boolean;
      dirtyFileCount: number | null;
      dirtyFiles: string[];
      dirtyReason: string | null;
    };
    if (isRemote) {
      if (cachedIsDirty === true) {
        dirtyState = {
          isDirty: true,
          dirtyUnknown: false,
          dirtyFileCount: null,
          dirtyFiles: [],
          dirtyReason: "cached_dirty",
        };
      } else if (cachedIsDirty === false) {
        dirtyState = {
          isDirty: false,
          dirtyUnknown: false,
          dirtyFileCount: 0,
          dirtyFiles: [],
          dirtyReason: null,
        };
      } else {
        dirtyState = {
          isDirty: null,
          dirtyUnknown: true,
          dirtyFileCount: null,
          dirtyFiles: [],
          dirtyReason: "remote_probe_unavailable",
        };
      }
    } else if (!workspaceDir) {
      if (cachedIsDirty === true) {
        dirtyState = {
          isDirty: true,
          dirtyUnknown: false,
          dirtyFileCount: null,
          dirtyFiles: [],
          dirtyReason: "cached_dirty",
        };
      } else if (cachedIsDirty === false) {
        dirtyState = {
          isDirty: false,
          dirtyUnknown: false,
          dirtyFileCount: 0,
          dirtyFiles: [],
          dirtyReason: null,
        };
      } else {
        dirtyState = {
          isDirty: null,
          dirtyUnknown: true,
          dirtyFileCount: null,
          dirtyFiles: [],
          dirtyReason: "workspace_dir_unavailable",
        };
      }
    } else {
      const probed = await inspectGit(workspaceDir);
      if (probed.isDirty === true) {
        dirtyState = {
          isDirty: true,
          dirtyUnknown: false,
          dirtyFileCount: probed.dirtyFileCount,
          dirtyFiles: normalizeDirtyFiles(probed.changedFiles),
          dirtyReason: null,
        };
      } else if (probed.isDirty === null) {
        if (cachedIsDirty === true) {
          dirtyState = {
            isDirty: true,
            dirtyUnknown: false,
            dirtyFileCount: null,
            dirtyFiles: [],
            dirtyReason: "cached_dirty_probe_failed",
          };
        } else {
          dirtyState = {
            isDirty: null,
            dirtyUnknown: true,
            dirtyFileCount: null,
            dirtyFiles: [],
            dirtyReason: "probe_timeout_or_unavailable",
          };
        }
      } else if (cachedIsDirty === true) {
        dirtyState = {
          isDirty: true,
          dirtyUnknown: false,
          dirtyFileCount: null,
          dirtyFiles: [],
          dirtyReason: "cached_dirty",
        };
      } else {
        dirtyState = {
          isDirty: false,
          dirtyUnknown: false,
          dirtyFileCount: 0,
          dirtyFiles: [],
          dirtyReason: null,
        };
      }
    }

    if ((dirtyState.isDirty === true || dirtyState.dirtyUnknown) && !confirmDirty) {
      recordCancelAudit(deps, {
        actorMemberId: input.actorMemberId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        serverId: resolvedServerId,
        outcome: dirtyState.dirtyUnknown ? "blocked_dirty_unknown" : "blocked_dirty",
        code: "dirty_confirmation_required",
        expectedTurnId: input.expectedTurnId,
        currentTurnId,
        confirmDirty: false,
        isDirty: dirtyState.isDirty,
        dirtyUnknown: dirtyState.dirtyUnknown,
        dirtyFileCount: dirtyState.dirtyFileCount,
        reason: sanitizedReason,
        ownerId: auth.ownerId,
        ownerName: auth.ownerName,
      });
      return makeFailure(
        input,
        "dirty_confirmation_required",
        dirtyState.dirtyUnknown
          ? "Unable to verify whether the working tree is clean. Explicit confirmation is required."
          : "Workspace has uncommitted changes. Explicit confirmation is required.",
        resolvedServerId,
        {
          isDirty: dirtyState.isDirty,
          dirtyUnknown: dirtyState.dirtyUnknown,
          dirtyFileCount: dirtyState.dirtyFileCount,
          dirtyFiles: dirtyState.dirtyFiles,
          dirtyReason: dirtyState.dirtyReason,
          currentTurnId,
        },
      );
    }

    // 9. Strictly cancel() only — never stop/delete/archive/kill.
    if (typeof agentRef.cancel !== "function") {
      recordCancelAudit(deps, {
        actorMemberId: input.actorMemberId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        serverId: resolvedServerId,
        outcome: "rejected_cancel_unsupported",
        code: "cancel_unsupported",
        expectedTurnId: input.expectedTurnId,
        currentTurnId,
        confirmDirty,
        isDirty: dirtyState.isDirty,
        dirtyUnknown: dirtyState.dirtyUnknown,
        dirtyFileCount: dirtyState.dirtyFileCount,
        reason: sanitizedReason,
        ownerId: auth.ownerId,
        ownerName: auth.ownerName,
      });
      return makeFailure(
        input,
        "cancel_unsupported",
        "Host agents API does not support cancel for this agent.",
        resolvedServerId,
        { currentTurnId },
      );
    }

    try {
      await withTimeout(
        Promise.resolve().then(() => agentRef.cancel!()),
        CANCEL_OP_TIMEOUT_MS,
      );
    } catch (err) {
      const offline = isNetworkOrTimeoutError(err);
      const errCode = offline ? "host_offline" : "cancel_failed";
      let errMessage = "Failed to cancel active turn.";
      if (offline) {
        errMessage = "Target host timed out or disconnected while cancelling turn.";
      } else if (err instanceof Error) {
        errMessage = err.message;
      }
      recordCancelAudit(deps, {
        actorMemberId: input.actorMemberId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        serverId: resolvedServerId,
        outcome: offline ? "failed_cancel_offline" : "failed_cancel",
        code: errCode,
        expectedTurnId: input.expectedTurnId,
        currentTurnId,
        confirmDirty,
        isDirty: dirtyState.isDirty,
        dirtyUnknown: dirtyState.dirtyUnknown,
        dirtyFileCount: dirtyState.dirtyFileCount,
        reason: sanitizedReason,
        ownerId: auth.ownerId,
        ownerName: auth.ownerName,
      });
      return makeFailure(input, errCode, errMessage, resolvedServerId, { currentTurnId });
    }
    deps.onCancelSuccess?.();

    recordCancelAudit(deps, {
      actorMemberId: input.actorMemberId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      serverId: resolvedServerId,
      outcome: "cancelled",
      code: "ok",
      expectedTurnId: input.expectedTurnId,
      currentTurnId,
      confirmDirty,
      isDirty: dirtyState.isDirty,
      dirtyUnknown: dirtyState.dirtyUnknown,
      dirtyFileCount: dirtyState.dirtyFileCount,
      reason: sanitizedReason,
      ownerId: auth.ownerId,
      ownerName: auth.ownerName,
    });

    return {
      ok: true,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      serverId: resolvedServerId,
      cancelledTurnId: currentTurnId,
      replayed: false,
      code: "ok",
      message: null,
      isDirty: dirtyState.isDirty,
      dirtyUnknown: dirtyState.dirtyUnknown,
      dirtyFileCount: dirtyState.dirtyFileCount,
      dirtyFiles: dirtyState.dirtyFiles,
      dirtyReason: dirtyState.dirtyReason,
      currentTurnId,
    };
  };

  if (!cache) {
    return runBody();
  }

  try {
    const execution = await cache.run({
      actorMemberId: input.actorMemberId,
      rpcName: CANCEL_RPC_NAME,
      idempotencyKey: input.idempotencyKey,
      payload: {
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        expectedTurnId: input.expectedTurnId,
        serverId: resolvedServerId,
        confirmDirty,
        reason: sanitizedReason,
      },
      shouldCache: (result) => result.ok === true,
      execute: runBody,
    });
    return execution;
  } catch (err) {
    if (err instanceof CommandCenterError && err.code === "CONFLICT_IDEMPOTENCY_MISMATCH") {
      recordCancelAudit(deps, {
        actorMemberId: input.actorMemberId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        serverId: resolvedServerId,
        outcome: "rejected_idempotency_mismatch",
        code: "cancel_failed",
        expectedTurnId: input.expectedTurnId,
        confirmDirty,
        reason: sanitizedReason,
        ownerId: auth.ownerId,
        ownerName: auth.ownerName,
      });
      return makeFailure(
        input,
        "cancel_failed",
        "Idempotency key was already used with a different request payload.",
        resolvedServerId,
      );
    }
    throw err;
  }
}
