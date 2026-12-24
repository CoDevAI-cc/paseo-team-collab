import { execFile } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  normalizeTeamSlug,
  parseWorkspaceLineageId,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  type AuditActorSource,
  type HandoffActionKind,
  type HandoffAnnotation,
  type HandoffAnnotationAnchorType,
  type HandoffAnnotationKind,
  type HandoffChecklistItem,
  type HandoffEvent,
  type HandoffTargetKind,
  type PendingTeamHandoffStatus,
  type PendingTeamMetadata,
  type TeamCollabHandoffCreateOutput,
  type TeamMemberProfile,
  type WorkspaceHandoffBrief,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import type { AttributionGuard } from "./attribution-guard.js";
import { collectBranchChangedFiles } from "./cross-host-git.js";
import { HANDOFF_MIRROR_RELATIVE_PATH, syncHandoffFileMirror } from "./handoff-file-mirror.js";
import type { NamingManager } from "./naming-manager.js";
import type { TriageMonitor } from "./triage-monitor.js";
import type { UsageLedger } from "./usage-ledger.js";

const execFileAsync = promisify(execFile);

export type HandoffPaseoApi = PluginHandlerContext["paseo"];

export interface HandoffGitWorkingTreeState {
  gitBranch: string | null;
  isDirty: boolean | null;
  dirtyFileCount: number | null;
  changedFiles: string[];
}

export interface HandoffActorBot {
  id: string;
  name: string;
}

export interface HandoffWorkspaceSnapshot {
  id: string;
  name?: string | null;
  title?: string | null;
  branch?: string | null;
  labels?: string[];
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  projectDisplayName?: string | null;
  metadata?: Record<string, unknown>;
}

export interface HandoffExecutorDeps {
  paseo: HandoffPaseoApi;
  attributionGuard: AttributionGuard;
  usageLedger: UsageLedger;
  triageMonitor: TriageMonitor;
  namingManager?: NamingManager | null;
  getRosterMembers: () => readonly TeamMemberProfile[];
  hostId?: string | null;
  hostLabel?: string | null;
  resolveHostIdentity?: (paseo: HandoffPaseoApi) => Promise<{ hostId: string; hostLabel: string }>;
  onWorkspaceSnapshot?: (snap: HandoffWorkspaceSnapshot) => void;
  onWorkspaceMutated?: (workspaceId: string, paseo: HandoffPaseoApi) => void;
}

export interface ExecuteWorkspaceHandoffInput {
  workspaceId: string;
  targetKind: HandoffTargetKind;
  targetMemberId?: string | null;
  targetTeamId?: string | null;
  actionKind?: HandoffActionKind;
  note?: string | null;
  checklist?: readonly HandoffChecklistItem[];
  actorMemberId?: string | null;
  actorTeamId?: string | null;
  handoffFromMemberId?: string | null;
  confirmed?: boolean;
  actorBot?: HandoffActorBot | null;
  expectedHandoffId?: string | null;
  interruptRunning?: boolean;
  auditActorSource?: AuditActorSource;
}

export interface AddWorkspaceHandoffAnnotationInput {
  workspaceId: string;
  handoffId?: string | null;
  anchorType: HandoffAnnotationAnchorType;
  anchorKey: string;
  kind?: HandoffAnnotationKind;
  body: string;
  authorId: string;
  authorName?: string | null;
  authorTeamId?: string | null;
  actorBot?: HandoffActorBot | null;
  auditActorSource?: AuditActorSource;
}

export interface AddWorkspaceHandoffAnnotationOutput {
  workspaceId: string;
  annotation: HandoffAnnotation;
  openAnnotationCount: number;
  openActionRequiredCount: number;
  mirrorSynced: boolean;
}

function normalizePorcelainPath(rawLine: string): string | null {
  const pathPart = rawLine.slice(3).trim();
  if (!pathPart) return null;
  const target = pathPart.includes(" -> ") ? (pathPart.split(" -> ").pop() ?? pathPart) : pathPart;
  const unquoted = target.trim().replace(/^"(.*)"$/, "$1");
  return unquoted || null;
}

export async function inspectWorkspaceGitWorkingTree(
  workspaceDir: string | null | undefined,
): Promise<HandoffGitWorkingTreeState> {
  const dir = typeof workspaceDir === "string" ? workspaceDir.trim() : "";
  if (!dir) {
    return { gitBranch: null, isDirty: null, dirtyFileCount: null, changedFiles: [] };
  }

  let gitBranch: string | null = null;
  try {
    const branchRes = await execFileAsync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], {
      timeout: 1_500,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const branch = branchRes.stdout.trim();
    if (branch && branch !== "HEAD") {
      gitBranch = branch;
    }
  } catch {
    return { gitBranch: null, isDirty: null, dirtyFileCount: null, changedFiles: [] };
  }

  try {
    const statusRes = await execFileAsync("git", ["-C", dir, "status", "--porcelain"], {
      timeout: 1_500,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const dirtyFiles: string[] = [];
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const rel = normalizePorcelainPath(line);
      if (!rel) continue;
      if (
        rel === HANDOFF_MIRROR_RELATIVE_PATH ||
        rel.endsWith(`/${HANDOFF_MIRROR_RELATIVE_PATH}`)
      ) {
        continue;
      }
      dirtyFiles.push(rel);
    }
    return {
      gitBranch,
      isDirty: dirtyFiles.length > 0,
      dirtyFileCount: dirtyFiles.length,
      changedFiles: Array.from(new Set(dirtyFiles)),
    };
  } catch {
    return { gitBranch, isDirty: null, dirtyFileCount: null, changedFiles: [] };
  }
}

async function fetchWorkspaceSnapshotSafe(
  workspaceId: string,
  paseo: HandoffPaseoApi | null | undefined,
  onWorkspaceSnapshot?: (snap: HandoffWorkspaceSnapshot) => void,
): Promise<HandoffWorkspaceSnapshot | null> {
  try {
    const handle = paseo?.workspaces?.ref?.(workspaceId);
    if (!handle) return null;
    const snap = (await handle.refresh?.().catch(() => null)) ?? handle.current?.() ?? null;
    if (!snap) return null;
    const raw = snap as unknown as Record<string, unknown>;
    const projectRootPath = typeof snap.projectRootPath === "string" ? snap.projectRootPath : null;
    const projectDisplayName =
      typeof snap.projectDisplayName === "string" ? snap.projectDisplayName : null;
    const projectName =
      projectDisplayName?.trim() ||
      (projectRootPath?.trim() ? path.basename(projectRootPath.trim()) : null);
    const labels = Array.isArray(raw.labels)
      ? raw.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
      : [];
    const normalized: HandoffWorkspaceSnapshot = {
      id: snap.id,
      name: typeof raw.name === "string" ? raw.name : null,
      title: typeof raw.title === "string" ? raw.title : null,
      branch:
        typeof raw.branch === "string" ? raw.branch : (snap.gitRuntime?.currentBranch ?? null),
      labels,
      workspaceDirectory: snap.workspaceDirectory ?? null,
      projectRootPath,
      projectId: snap.projectId ?? null,
      projectName,
      projectDisplayName,
      metadata:
        snap.metadata && typeof snap.metadata === "object" && !Array.isArray(snap.metadata)
          ? { ...(snap.metadata as Record<string, unknown>) }
          : undefined,
    };
    onWorkspaceSnapshot?.(normalized);
    return normalized;
  } catch {
    return null;
  }
}

export async function syncWorkspaceHandoffMirror(params: {
  workspaceId: string;
  workspaceDir?: string | null;
  paseo?: HandoffPaseoApi | null;
  usageLedger: UsageLedger;
  triageMonitor: TriageMonitor;
  ownerOverride?: WorkspaceOwnerMetadata | null;
  pendingTeamOverride?: PendingTeamMetadata | null;
  generatedAt?: string;
  onWorkspaceSnapshot?: (snap: HandoffWorkspaceSnapshot) => void;
}): Promise<{
  synced: boolean;
  mirrorPath: string | null;
  brief: WorkspaceHandoffBrief | null;
  wsSnap: HandoffWorkspaceSnapshot | null;
}> {
  const wsSnap = await fetchWorkspaceSnapshotSafe(
    params.workspaceId,
    params.paseo,
    params.onWorkspaceSnapshot,
  );
  const effectiveDir =
    params.workspaceDir ?? wsSnap?.workspaceDirectory ?? wsSnap?.projectRootPath ?? null;
  let effectiveMetadata: Record<string, unknown> | undefined;
  if (wsSnap?.metadata) {
    effectiveMetadata = { ...wsSnap.metadata };
  } else if (params.ownerOverride !== undefined || params.pendingTeamOverride !== undefined) {
    effectiveMetadata = {};
  }
  if (effectiveMetadata) {
    if (params.ownerOverride !== undefined) {
      if (params.ownerOverride) {
        effectiveMetadata[TEAM_COLLAB_OWNER_META_KEY] = params.ownerOverride;
      } else {
        delete effectiveMetadata[TEAM_COLLAB_OWNER_META_KEY];
      }
    }
    if (params.pendingTeamOverride !== undefined) {
      if (params.pendingTeamOverride) {
        effectiveMetadata[TEAM_COLLAB_PENDING_TEAM_META_KEY] = params.pendingTeamOverride;
      } else {
        delete effectiveMetadata[TEAM_COLLAB_PENDING_TEAM_META_KEY];
      }
    }
  }

  const briefRecord = wsSnap
    ? { ...wsSnap, metadata: effectiveMetadata ?? wsSnap.metadata }
    : {
        id: params.workspaceId,
        workspaceDirectory: effectiveDir,
        metadata: effectiveMetadata,
      };
  const briefs = await params.triageMonitor
    .buildWorkspaceHandoffBriefs([briefRecord])
    .catch(() => [] as WorkspaceHandoffBrief[]);
  const brief = briefs[0] ?? null;

  const owner =
    params.ownerOverride !== undefined
      ? params.ownerOverride
      : parseWorkspaceOwnerMetadata(effectiveMetadata);
  const pendingTeam =
    params.pendingTeamOverride !== undefined
      ? params.pendingTeamOverride
      : parseWorkspacePendingTeamMetadata(effectiveMetadata);
  const events = params.usageLedger.listWorkspaceHandoffEvents(params.workspaceId, { limit: 20 });
  const annotations = params.usageLedger.listWorkspaceAnnotations(params.workspaceId);
  const mirrorRes = await syncHandoffFileMirror({
    workspaceId: params.workspaceId,
    workspaceDir: effectiveDir,
    owner,
    pendingTeam,
    brief,
    events,
    annotations,
    generatedAt: params.generatedAt,
  });
  return {
    synced: mirrorRes.synced,
    mirrorPath: mirrorRes.mirrorPath,
    brief,
    wsSnap,
  };
}

function resolveHumanAttributionFromState(params: {
  rosterMembers: readonly TeamMemberProfile[];
  actorMemberId?: string | null;
  actorTeamId?: string | null;
  owner: WorkspaceOwnerMetadata | null;
  pendingTeam: PendingTeamMetadata | null;
}): {
  fromOwnerId: string | null;
  fromOwnerName: string | null;
  fromTeamId: string | null;
} {
  const explicitMemberId = params.actorMemberId?.trim() || null;
  const explicitMember = explicitMemberId
    ? (params.rosterMembers.find((m) => m.id === explicitMemberId) ?? null)
    : null;
  const ownerId = params.owner?.id && !params.owner.id.startsWith("bot:") ? params.owner.id : null;
  const ownerName = ownerId ? (params.owner?.name ?? ownerId) : null;
  const pendingOwnerId =
    params.pendingTeam?.fromOwnerId && !params.pendingTeam.fromOwnerId.startsWith("bot:")
      ? params.pendingTeam.fromOwnerId
      : null;
  const pendingOwnerName = pendingOwnerId
    ? (params.pendingTeam?.fromOwnerName ?? pendingOwnerId)
    : null;

  const fromOwnerId = explicitMember?.id ?? explicitMemberId ?? ownerId ?? pendingOwnerId;
  const rosterMemberForOwner =
    explicitMember ??
    (fromOwnerId ? (params.rosterMembers.find((m) => m.id === fromOwnerId) ?? null) : null);
  const fromOwnerName =
    explicitMember?.name ??
    rosterMemberForOwner?.name ??
    (fromOwnerId === ownerId ? ownerName : null) ??
    (fromOwnerId === pendingOwnerId ? pendingOwnerName : null) ??
    fromOwnerId;

  const fromTeamId =
    normalizeTeamSlug(params.actorTeamId) ??
    normalizeTeamSlug(explicitMember?.teams?.[0]) ??
    normalizeTeamSlug(params.pendingTeam?.teamId) ??
    normalizeTeamSlug(params.pendingTeam?.fromTeamId) ??
    normalizeTeamSlug(rosterMemberForOwner?.teams?.[0]) ??
    null;

  return {
    fromOwnerId,
    fromOwnerName,
    fromTeamId,
  };
}

export async function executeWorkspaceHandoff(
  input: ExecuteWorkspaceHandoffInput,
  deps: HandoffExecutorDeps,
): Promise<TeamCollabHandoffCreateOutput> {
  const runBody = async (): Promise<TeamCollabHandoffCreateOutput> => {
    const rosterMembers = deps.getRosterMembers();
    const preSnap = await fetchWorkspaceSnapshotSafe(
      input.workspaceId,
      deps.paseo,
      deps.onWorkspaceSnapshot,
    );
    const preOwner = parseWorkspaceOwnerMetadata(preSnap?.metadata);
    const prePendingTeam = parseWorkspacePendingTeamMetadata(preSnap?.metadata);
    const latestBefore = deps.usageLedger.getLatestHandoffEvent?.(input.workspaceId) ?? null;

    const initialAttribution = resolveHumanAttributionFromState({
      rosterMembers,
      actorMemberId: input.actorMemberId,
      actorTeamId: input.actorTeamId,
      owner: preOwner,
      pendingTeam: prePendingTeam,
    });

    const annCounts = deps.usageLedger
      .getAnnotationCountsByWorkspaceIds([input.workspaceId])
      .get(input.workspaceId) ?? {
      openAnnotationCount: 0,
      openActionRequiredCount: 0,
    };
    const effectiveActionKind: HandoffActionKind =
      input.actionKind === "return_changes" || annCounts.openActionRequiredCount > 0
        ? "return_changes"
        : "handoff";
    const handoffStatus: PendingTeamHandoffStatus =
      effectiveActionKind === "return_changes" ? "changes_requested" : "handed_off";
    const handoffId = `hof_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const assignedAt = new Date().toISOString();

    const guardInput = {
      workspaceId: input.workspaceId,
      targetKind: input.targetKind,
      targetMemberId: input.targetKind === "member" ? (input.targetMemberId ?? null) : null,
      targetTeamId: input.targetKind === "team" ? normalizeTeamSlug(input.targetTeamId) : null,
      status: handoffStatus,
      handoffId,
      fromOwnerId: initialAttribution.fromOwnerId,
      fromOwnerName: initialAttribution.fromOwnerName,
      fromTeamId: initialAttribution.fromTeamId,
      actorMemberId: input.actorMemberId ?? null,
      handoffFromMemberId: input.handoffFromMemberId ?? null,
      confirmed: input.confirmed,
      expectedHandoffId: input.expectedHandoffId ?? null,
      currentHandoffId: prePendingTeam?.handoffId ?? latestBefore?.handoffId ?? null,
      interruptRunning: input.interruptRunning ?? false,
      assignedAt,
    };

    const guardResult =
      typeof deps.attributionGuard.handoffWorkspaceUnlocked === "function"
        ? await deps.attributionGuard.handoffWorkspaceUnlocked(guardInput, deps.paseo)
        : await deps.attributionGuard.handoffWorkspace(guardInput, deps.paseo);

    if (!guardResult.ok) {
      return {
        workspaceId: input.workspaceId,
        ok: false,
        event: null,
        owner: guardResult.owner,
        pendingTeam: guardResult.pendingTeam,
        brief: null,
        gitConfigured: false,
        isWorktree: guardResult.isWorktree,
        mirrorSynced: false,
        mirrorPath: null,
        blockedByRunningAgents: guardResult.blockedByRunningAgents,
        conflict: guardResult.conflict,
      };
    }

    const finalAttribution = resolveHumanAttributionFromState({
      rosterMembers,
      actorMemberId: input.actorMemberId ?? initialAttribution.fromOwnerId,
      actorTeamId: input.actorTeamId ?? initialAttribution.fromTeamId,
      owner: preOwner ?? guardResult.previousOwner,
      pendingTeam: prePendingTeam ?? guardResult.previousPendingTeam,
    });

    const [gitState, branchFiles] = await Promise.all([
      inspectWorkspaceGitWorkingTree(guardResult.workspaceCwd),
      collectBranchChangedFiles(guardResult.workspaceCwd).catch(() => [] as string[]),
    ]);
    const latestTurn =
      deps.usageLedger.getLatestTurnByWorkspaceIds([input.workspaceId]).get(input.workspaceId) ??
      null;
    const changedFiles = Array.from(
      new Set([
        ...gitState.changedFiles,
        ...branchFiles,
        ...(latestTurn?.changedFiles?.files ?? []),
      ]),
    );

    const toMemberId =
      input.targetKind === "member"
        ? (guardResult.owner?.id ?? input.targetMemberId ?? null)
        : null;
    const targetMember =
      input.targetKind === "member" && toMemberId
        ? (rosterMembers.find((m) => m.id === toMemberId) ?? null)
        : null;
    const toMemberName =
      input.targetKind === "member"
        ? (guardResult.owner?.name ?? targetMember?.name ?? toMemberId ?? null)
        : null;
    const toTeamId =
      input.targetKind === "team"
        ? normalizeTeamSlug(input.targetTeamId)
        : normalizeTeamSlug(targetMember?.teams?.[0]);

    const hostIdentity = deps.resolveHostIdentity
      ? await deps.resolveHostIdentity(deps.paseo).catch(() => ({
          hostId: deps.hostId ?? "local",
          hostLabel: deps.hostLabel ?? deps.hostId ?? "local",
        }))
      : {
          hostId: deps.hostId ?? "local",
          hostLabel: deps.hostLabel ?? deps.hostId ?? "local",
        };

    const event: HandoffEvent = deps.usageLedger.appendHandoffEvent({
      handoffId,
      workspaceId: input.workspaceId,
      actionKind: effectiveActionKind,
      status: handoffStatus,
      fromOwnerId: finalAttribution.fromOwnerId,
      fromOwnerName: finalAttribution.fromOwnerName,
      fromTeamId: finalAttribution.fromTeamId,
      toTargetKind: input.targetKind,
      toMemberId,
      toMemberName,
      toTeamId,
      note: input.note ?? null,
      checklist: input.checklist ?? [],
      gitBranch: gitState.gitBranch ?? preSnap?.branch ?? latestTurn?.branch ?? null,
      isDirty: gitState.isDirty,
      dirtyFileCount: gitState.dirtyFileCount,
      prUrl: latestTurn?.prUrl ?? null,
      resultSummarySnapshot: latestTurn?.resultSummary ?? null,
      changedFiles,
      createdAt: assignedAt,
      lineageId: parseWorkspaceLineageId(preSnap?.metadata) ?? null,
      sourceHostId: hostIdentity.hostId,
    });

    const targetLabel =
      input.targetKind === "team"
        ? `@team:${toTeamId ?? input.targetTeamId ?? ""}`
        : `@${toMemberId ?? ""}`;
    let handoffAuditAction = "handoff.create";
    if (input.actorBot) {
      handoffAuditAction = "bot.handoff_workspace";
    } else if (effectiveActionKind === "return_changes") {
      handoffAuditAction = "handoff.return_changes";
    }
    const prevMemberOwnerId =
      (preOwner ?? guardResult.previousOwner)?.kind === "member"
        ? (preOwner ?? guardResult.previousOwner)!.id
        : null;
    const nextMemberOwnerId = guardResult.owner?.kind === "member" ? guardResult.owner.id : null;
    const explicitHandoffFrom = input.handoffFromMemberId?.trim() || null;
    const isExplicitConfirmedHandoff = Boolean(
      prevMemberOwnerId &&
      prevMemberOwnerId !== nextMemberOwnerId &&
      explicitHandoffFrom === prevMemberOwnerId &&
      input.confirmed === true,
    );
    const handoffAuditSuffix = isExplicitConfirmedHandoff
      ? ` (confirmed handoff from @${explicitHandoffFrom})`
      : "";
    const noteText = input.note?.trim() || "";
    const auditDetail = isExplicitConfirmedHandoff
      ? [noteText, `handoffFromMemberId=${explicitHandoffFrom}`].filter(Boolean).join(" | ")
      : noteText || null;

    try {
      deps.usageLedger.recordAuditEvent({
        category: "handoff",
        action: handoffAuditAction,
        riskLevel: input.interruptRunning || isExplicitConfirmedHandoff ? "medium" : "info",
        actorSource: input.auditActorSource ?? (input.actorBot ? "system" : "plugin_rpc"),
        actorId: input.actorBot ? `bot:${input.actorBot.id}` : finalAttribution.fromOwnerId,
        actorName: input.actorBot ? input.actorBot.name : finalAttribution.fromOwnerName,
        targetOwnerId: input.targetKind === "member" ? toMemberId : null,
        targetOwnerName: input.targetKind === "member" ? toMemberName : null,
        workspaceId: input.workspaceId,
        summary: input.actorBot
          ? `Bot '${input.actorBot.id}' handed off workspace ${input.workspaceId} to ${targetLabel}${handoffAuditSuffix}`
          : `${effectiveActionKind === "return_changes" ? "Returned" : "Handed off"} workspace ${input.workspaceId} to ${targetLabel}${handoffAuditSuffix}`,
        detail: auditDetail,
      });
    } catch {
      // Ignore audit persistence failure
    }

    const mirrorRes = await syncWorkspaceHandoffMirror({
      workspaceId: input.workspaceId,
      workspaceDir: guardResult.workspaceCwd,
      paseo: deps.paseo,
      usageLedger: deps.usageLedger,
      triageMonitor: deps.triageMonitor,
      ownerOverride: guardResult.owner,
      pendingTeamOverride: guardResult.pendingTeam,
      generatedAt: event.createdAt,
      onWorkspaceSnapshot: deps.onWorkspaceSnapshot,
    });

    const postSnap = mirrorRes.wsSnap;
    let effectiveMetadata: Record<string, unknown> = {};
    if (postSnap?.metadata) {
      effectiveMetadata = { ...postSnap.metadata };
    } else if (preSnap?.metadata) {
      effectiveMetadata = { ...preSnap.metadata };
    }
    if (guardResult.owner) {
      effectiveMetadata[TEAM_COLLAB_OWNER_META_KEY] = guardResult.owner;
    } else {
      delete effectiveMetadata[TEAM_COLLAB_OWNER_META_KEY];
    }
    if (guardResult.pendingTeam) {
      effectiveMetadata[TEAM_COLLAB_PENDING_TEAM_META_KEY] = guardResult.pendingTeam;
    } else {
      delete effectiveMetadata[TEAM_COLLAB_PENDING_TEAM_META_KEY];
    }

    deps.triageMonitor.notifyHandoffEvent({
      workspaceId: input.workspaceId,
      workspaceTitle:
        postSnap?.name ??
        preSnap?.name ??
        postSnap?.title ??
        preSnap?.title ??
        postSnap?.branch ??
        preSnap?.branch ??
        input.workspaceId,
      event,
      openActionRequiredCount: annCounts.openActionRequiredCount,
      hostId: hostIdentity.hostId,
      hostLabel: hostIdentity.hostLabel,
      workspaceMetadata: effectiveMetadata,
      originBotId: input.actorBot?.id ?? null,
    });
    deps.triageMonitor.bumpRevision();
    deps.onWorkspaceMutated?.(input.workspaceId, deps.paseo);
    await deps.namingManager
      ?.syncWorkspaceOwnershipTitle(input.workspaceId, deps.paseo)
      .catch(() => false);

    return {
      workspaceId: input.workspaceId,
      ok: true,
      event,
      owner: guardResult.owner,
      pendingTeam: guardResult.pendingTeam,
      brief: mirrorRes.brief,
      gitConfigured: guardResult.gitConfigured,
      isWorktree: guardResult.isWorktree,
      mirrorSynced: mirrorRes.synced,
      mirrorPath: mirrorRes.mirrorPath,
      blockedByRunningAgents: [],
      conflict: null,
    };
  };

  if (
    typeof deps.attributionGuard.runWorkspaceMutation === "function" &&
    typeof deps.attributionGuard.handoffWorkspaceUnlocked === "function"
  ) {
    return deps.attributionGuard.runWorkspaceMutation(input.workspaceId, runBody);
  }
  return runBody();
}

export async function addWorkspaceHandoffAnnotation(
  input: AddWorkspaceHandoffAnnotationInput,
  deps: Pick<
    HandoffExecutorDeps,
    | "paseo"
    | "usageLedger"
    | "triageMonitor"
    | "getRosterMembers"
    | "onWorkspaceSnapshot"
    | "onWorkspaceMutated"
  > & { attributionGuard?: AttributionGuard },
): Promise<AddWorkspaceHandoffAnnotationOutput> {
  const runBody = async (): Promise<AddWorkspaceHandoffAnnotationOutput> => {
    const roster = deps.getRosterMembers();
    const authorMember = roster.find((m) => m.id === input.authorId) ?? null;
    const authorName =
      input.authorName?.trim() || authorMember?.name || input.actorBot?.name || input.authorId;
    const authorTeamId =
      normalizeTeamSlug(input.authorTeamId) ?? normalizeTeamSlug(authorMember?.teams?.[0]);
    const handoffId =
      input.handoffId?.trim() ||
      deps.usageLedger.getLatestHandoffEvent?.(input.workspaceId)?.handoffId ||
      null;

    const annotation = deps.usageLedger.addHandoffAnnotation({
      workspaceId: input.workspaceId,
      handoffId,
      anchorType: input.anchorType,
      anchorKey: input.anchorKey,
      kind: input.kind ?? "note",
      authorId: input.authorId,
      authorName,
      authorTeamId,
      body: input.body,
    });

    const counts = deps.usageLedger
      .getAnnotationCountsByWorkspaceIds([input.workspaceId])
      .get(input.workspaceId) ?? {
      openAnnotationCount: 0,
      openActionRequiredCount: 0,
    };

    try {
      deps.usageLedger.recordAuditEvent({
        category: "handoff",
        action: input.actorBot ? "bot.handoff_annotate" : "handoff.annotate",
        riskLevel: "info",
        actorSource: input.auditActorSource ?? (input.actorBot ? "system" : "plugin_rpc"),
        actorId: input.actorBot ? `bot:${input.actorBot.id}` : input.authorId,
        actorName: input.actorBot ? input.actorBot.name : authorName,
        workspaceId: input.workspaceId,
        summary: `Added ${annotation.kind} handoff annotation on ${annotation.anchorType}:${annotation.anchorKey}`,
        detail: annotation.body,
      });
    } catch {
      // Ignore audit persistence failure
    }

    const mirrorRes = await syncWorkspaceHandoffMirror({
      workspaceId: input.workspaceId,
      paseo: deps.paseo,
      usageLedger: deps.usageLedger,
      triageMonitor: deps.triageMonitor,
      onWorkspaceSnapshot: deps.onWorkspaceSnapshot,
    });
    deps.triageMonitor.bumpRevision();
    deps.onWorkspaceMutated?.(input.workspaceId, deps.paseo);

    return {
      workspaceId: input.workspaceId,
      annotation,
      openAnnotationCount: counts.openAnnotationCount,
      openActionRequiredCount: counts.openActionRequiredCount,
      mirrorSynced: mirrorRes.synced,
    };
  };

  if (typeof deps.attributionGuard?.runWorkspaceMutation === "function") {
    return deps.attributionGuard.runWorkspaceMutation(input.workspaceId, runBody);
  }
  return runBody();
}
