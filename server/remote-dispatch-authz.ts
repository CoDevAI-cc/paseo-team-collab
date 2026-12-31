import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import {
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  isManagedBotDirectory,
  isManagedBotMetadata,
  normalizeTeamSlug,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  SYSTEM_BOT_MEMBER_ID,
  type RemoteDispatchAuthzSource,
  type TeamCollabDispatchRemoteAuthzProbeInput,
  type TeamCollabDispatchRemoteAuthzProbeOutput,
  type TeamMemberProfile,
} from "../shared/contracts.js";

type PaseoApi = PluginHookContext["paseo"];

export interface RemoteDispatchAuthzProbeDeps {
  getRosterMembers: () => readonly TeamMemberProfile[];
  /**
   * Resolves the remote host's own trusted Hub `shared_group_id` (for example from
   * local `teamMetadata[teamSlug].hubGroupId` or a verified local Hub cache).
   * Must NEVER read from the incoming probe request.
   */
  getTrustedRemoteSharedGroupId: (params: {
    teamSlug: string | null;
    workspaceId: string | null;
  }) => number | null | undefined;
}

interface RefLike {
  refresh?: () => Promise<unknown>;
  current?: () => Record<string, unknown> | null | undefined;
}

function unwrapRefResult(raw: unknown, key: "agent" | "workspace"): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const nested = (raw as Record<string, unknown>)[key];
  if (nested && typeof nested === "object") {
    return nested as Record<string, unknown>;
  }
  return raw as Record<string, unknown>;
}

async function fetchSnapshot(
  ref: RefLike | null | undefined,
  key: "agent" | "workspace",
): Promise<Record<string, unknown> | null> {
  if (!ref) return null;
  let snap: Record<string, unknown> | null = null;
  if (typeof ref.refresh === "function") {
    try {
      snap = unwrapRefResult(await ref.refresh(), key);
    } catch {
      snap = null;
    }
  }
  if (!snap && typeof ref.current === "function") {
    try {
      const current = ref.current();
      if (current && typeof current === "object") {
        snap = current;
      }
    } catch {
      snap = null;
    }
  }
  return snap;
}

function extractWorkspaceDir(ws: Record<string, unknown>): string | null {
  for (const field of ["workspaceDirectory", "projectRootPath", "cwd"] as const) {
    const val = ws[field];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function collectProjectCandidates(ws: Record<string, unknown>): string[] {
  const dir = extractWorkspaceDir(ws);
  const raw = [
    ws.id,
    ws.projectId,
    ws.projectName,
    ws.projectDisplayName,
    dir,
    dir ? path.basename(dir) : null,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim() && !seen.has(entry.trim())) {
      seen.add(entry.trim());
      out.push(entry.trim());
    }
  }
  return out;
}

function toPositiveSafeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function readTeamList(member: TeamMemberProfile): Set<string> {
  const out = new Set<string>();
  for (const t of member.teams ?? []) {
    const normalized = normalizeTeamSlug(t);
    if (normalized) out.add(normalized);
  }
  return out;
}

export async function handleRemoteDispatchAuthzProbe(
  input: TeamCollabDispatchRemoteAuthzProbeInput,
  paseo: PaseoApi | null | undefined,
  deps: RemoteDispatchAuthzProbeDeps,
): Promise<TeamCollabDispatchRemoteAuthzProbeOutput> {
  const originMemberId = input.originMemberId?.trim() ?? "";
  if (
    !originMemberId ||
    originMemberId.toLowerCase() === "unknown" ||
    originMemberId === SYSTEM_BOT_MEMBER_ID
  ) {
    return {
      ok: false,
      authorized: false,
      authzSource: null,
      errorCode: "remote_authz_denied",
      message: "Valid non-system originMemberId is required for remote dispatch authorization.",
      workspaceId: input.workspaceId ?? null,
      projectCandidates: [],
      isManagedBot: false,
      workspaceOwnerId: null,
      remoteSharedGroupId: null,
    };
  }

  const requestedWorkspaceId = input.workspaceId?.trim() || null;
  let resolvedWorkspaceId: string | null = requestedWorkspaceId;

  if (input.action === "send") {
    const agentId = input.agentId?.trim();
    if (!agentId) {
      return {
        ok: false,
        authorized: false,
        authzSource: null,
        errorCode: "remote_agent_not_found",
        message: "agentId is required when action='send'.",
        workspaceId: resolvedWorkspaceId,
        projectCandidates: [],
        isManagedBot: false,
        workspaceOwnerId: null,
        remoteSharedGroupId: null,
      };
    }
    const agentSnap = await fetchSnapshot(
      paseo?.agents?.ref?.(agentId) as unknown as RefLike | undefined,
      "agent",
    );
    if (!agentSnap) {
      return {
        ok: false,
        authorized: false,
        authzSource: null,
        errorCode: "remote_agent_not_found",
        message: `Remote agent '${agentId}' was not found.`,
        workspaceId: resolvedWorkspaceId,
        projectCandidates: [],
        isManagedBot: false,
        workspaceOwnerId: null,
        remoteSharedGroupId: null,
      };
    }
    if (typeof agentSnap.archivedAt === "string" && agentSnap.archivedAt.trim()) {
      return {
        ok: false,
        authorized: false,
        authzSource: null,
        errorCode: "remote_agent_not_found",
        message: `Remote agent '${agentId}' is archived.`,
        workspaceId:
          typeof agentSnap.workspaceId === "string" ? agentSnap.workspaceId : resolvedWorkspaceId,
        projectCandidates: [],
        isManagedBot: false,
        workspaceOwnerId: null,
        remoteSharedGroupId: null,
      };
    }
    if (
      isInternalBotAgentRecord(agentSnap as Parameters<typeof isInternalBotAgentRecord>[0]) ||
      isManagedBotMetadata(agentSnap.metadata)
    ) {
      return {
        ok: false,
        authorized: false,
        authzSource: null,
        errorCode: "remote_managed_bot_forbidden",
        message: "Refused: cannot dispatch into a remote managed Team Bot agent.",
        workspaceId:
          typeof agentSnap.workspaceId === "string" ? agentSnap.workspaceId : resolvedWorkspaceId,
        projectCandidates: [],
        isManagedBot: true,
        workspaceOwnerId: null,
        remoteSharedGroupId: null,
      };
    }
    const agentWorkspaceId =
      typeof agentSnap.workspaceId === "string" && agentSnap.workspaceId.trim()
        ? agentSnap.workspaceId.trim()
        : null;
    if (!agentWorkspaceId) {
      return {
        ok: false,
        authorized: false,
        authzSource: null,
        errorCode: "remote_authz_denied",
        message: `Remote agent '${agentId}' has no verifiable workspaceId.`,
        workspaceId: null,
        projectCandidates: [],
        isManagedBot: false,
        workspaceOwnerId: null,
        remoteSharedGroupId: null,
      };
    }
    if (requestedWorkspaceId && requestedWorkspaceId !== agentWorkspaceId) {
      return {
        ok: false,
        authorized: false,
        authzSource: null,
        errorCode: "remote_authz_denied",
        message: `Refused: requested workspaceId '${requestedWorkspaceId}' does not match agent '${agentId}' workspaceId.`,
        workspaceId: agentWorkspaceId,
        projectCandidates: [],
        isManagedBot: false,
        workspaceOwnerId: null,
        remoteSharedGroupId: null,
      };
    }
    resolvedWorkspaceId = agentWorkspaceId;
  }

  if (!resolvedWorkspaceId) {
    return {
      ok: false,
      authorized: false,
      authzSource: null,
      errorCode: "remote_workspace_not_found",
      message: "Target workspaceId could not be resolved on the remote host.",
      workspaceId: null,
      projectCandidates: [],
      isManagedBot: false,
      workspaceOwnerId: null,
      remoteSharedGroupId: null,
    };
  }

  const wsSnap = await fetchSnapshot(
    paseo?.workspaces?.ref?.(resolvedWorkspaceId) as unknown as RefLike | undefined,
    "workspace",
  );
  if (!wsSnap) {
    return {
      ok: false,
      authorized: false,
      authzSource: null,
      errorCode: "remote_workspace_not_found",
      message: `Remote workspace '${resolvedWorkspaceId}' was not found.`,
      workspaceId: resolvedWorkspaceId,
      projectCandidates: [],
      isManagedBot: false,
      workspaceOwnerId: null,
      remoteSharedGroupId: null,
    };
  }
  if (typeof wsSnap.archivedAt === "string" && wsSnap.archivedAt.trim()) {
    return {
      ok: false,
      authorized: false,
      authzSource: null,
      errorCode: "remote_workspace_not_found",
      message: `Remote workspace '${resolvedWorkspaceId}' is archived.`,
      workspaceId: resolvedWorkspaceId,
      projectCandidates: [],
      isManagedBot: false,
      workspaceOwnerId: null,
      remoteSharedGroupId: null,
    };
  }

  const dir = extractWorkspaceDir(wsSnap);
  const projectCandidates = collectProjectCandidates(wsSnap);
  if (
    isManagedBotMetadata(wsSnap.metadata) ||
    isManagedBotDirectory(dir) ||
    isInternalBotWorkspaceRecord(wsSnap as Parameters<typeof isInternalBotWorkspaceRecord>[0])
  ) {
    return {
      ok: false,
      authorized: false,
      authzSource: null,
      errorCode: "remote_managed_bot_forbidden",
      message: "Refused: cannot operate on a remote managed Team Bot workspace.",
      workspaceId: resolvedWorkspaceId,
      projectCandidates,
      isManagedBot: true,
      workspaceOwnerId: null,
      remoteSharedGroupId: null,
    };
  }

  const ownerMeta = parseWorkspaceOwnerMetadata(wsSnap.metadata);
  const workspaceOwnerId = ownerMeta?.id ?? null;
  const pendingTeamMeta = parseWorkspacePendingTeamMetadata(wsSnap.metadata);
  const workspaceTeamSlug = normalizeTeamSlug(pendingTeamMeta?.teamId ?? null);
  const originTeamSlug = normalizeTeamSlug(input.originTeamSlug ?? null);

  // Path B trusted remote group id comes strictly from remote host state, never from request input.
  const trustedRemoteSharedGroupId = toPositiveSafeInt(
    deps.getTrustedRemoteSharedGroupId({
      teamSlug: workspaceTeamSlug ?? originTeamSlug,
      workspaceId: resolvedWorkspaceId,
    }),
  );

  // Path A: Explicit remote roster.json mapping (never borrow workspaceOwnerId).
  const roster = deps.getRosterMembers();
  const matchedMember = roster.find((m) => m.id === originMemberId && m.enabled !== false) ?? null;
  let ownerMismatch = false;
  let authzSource: RemoteDispatchAuthzSource | null = null;

  if (matchedMember) {
    if (!workspaceOwnerId || workspaceOwnerId === originMemberId) {
      authzSource = "roster_member";
    } else if (workspaceTeamSlug) {
      const memberTeams = readTeamList(matchedMember);
      const teamAllowed =
        memberTeams.has(workspaceTeamSlug) &&
        (!originTeamSlug || originTeamSlug === workspaceTeamSlug);
      if (teamAllowed) {
        authzSource = "roster_team";
      } else {
        ownerMismatch = true;
      }
    } else {
      ownerMismatch = true;
    }
  }

  // Path B: Verified identical Hub shared_group_id (fail-closed when remote state is absent).
  if (!authzSource) {
    const originSharedGroupId = toPositiveSafeInt(input.originSharedGroupId);
    if (
      originSharedGroupId !== null &&
      trustedRemoteSharedGroupId !== null &&
      originSharedGroupId === trustedRemoteSharedGroupId
    ) {
      if (!workspaceOwnerId || workspaceOwnerId === originMemberId) {
        authzSource = "hub_shared_group";
      } else if (workspaceTeamSlug) {
        const workspaceTeamGroupId = toPositiveSafeInt(
          deps.getTrustedRemoteSharedGroupId({
            teamSlug: workspaceTeamSlug,
            workspaceId: resolvedWorkspaceId,
          }),
        );
        if (workspaceTeamGroupId === trustedRemoteSharedGroupId) {
          authzSource = "hub_shared_group";
        } else {
          ownerMismatch = true;
        }
      } else {
        ownerMismatch = true;
      }
    }
  }

  if (!authzSource) {
    return {
      ok: false,
      authorized: false,
      authzSource: null,
      errorCode: ownerMismatch ? "remote_owner_mismatch" : "remote_authz_denied",
      message: ownerMismatch
        ? `Refused: remote workspace '${resolvedWorkspaceId}' belongs to another member without explicit team/group sharing.`
        : `Refused: caller '${originMemberId}' is not authorized on remote host.`,
      workspaceId: resolvedWorkspaceId,
      projectCandidates,
      isManagedBot: false,
      workspaceOwnerId,
      remoteSharedGroupId: trustedRemoteSharedGroupId,
    };
  }

  return {
    ok: true,
    authorized: true,
    authzSource,
    errorCode: null,
    message: null,
    workspaceId: resolvedWorkspaceId,
    projectCandidates,
    isManagedBot: false,
    workspaceOwnerId,
    remoteSharedGroupId: trustedRemoteSharedGroupId,
  };
}
