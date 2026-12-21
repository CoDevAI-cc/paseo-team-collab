import {
  CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
  decodeCrossHostChunkFrame,
  sanitizeCrossHostCollaborationSummaryFields,
  type CrossHostArchiveManifest,
  type CrossHostBranchResolution,
  type CrossHostCollaborationPayload,
  type CrossHostErrorCode,
  type CrossHostImportResult,
  type CrossHostSourceDigest,
  type CrossHostTargetMode,
  type HandoffActionKind,
  type HandoffAnnotation,
  type HandoffBlockedRunningAgent,
  type HandoffChecklistItem,
  type HandoffEvent,
  type HandoffTargetKind,
  type MigratedToMetadata,
  type TeamCollabHandoffCrossHostJobStatusOutput,
  type TeamCollabHandoffCrossHostProbeOutput,
  type TeamCollabHandoffCrossHostUnlockOutput,
} from "../shared/contracts.js";
import {
  getTeamCollabHostEntry,
  isHandoffRpcUnsupportedError,
  probeHostCrossHost,
  refreshHostSnapshot,
  type TeamCollabHostEntry,
} from "./host-registry.js";
import {
  resolveEffectiveWorkspaceColor,
  resolveEffectiveWorkspaceIcon,
  resolveEffectiveWorkspaceNote,
  setOptimisticCrossHostMigratedTo,
  setOptimisticCrossHostOwner,
} from "./remote-workspaces.js";
import { getLiveWorkspaceRecord, setLiveWorkspaceOwner } from "./workspace-store.js";

export type CrossHostOrchestrationChannel = "daemon_direct" | "app_relay";

export type CrossHostOrchestrationPhase =
  | "probing"
  | "exporting"
  | "transferring_chunks"
  | "importing"
  | "reconciling"
  | "committing_source"
  | "refreshing"
  | "succeeded"
  | "failed";

export interface CrossHostOrchestrationProgress {
  readonly channel: CrossHostOrchestrationChannel;
  readonly phase: CrossHostOrchestrationPhase;
  readonly transferId: string | null;
  readonly progress: number | null;
  readonly chunkIndex?: number;
  readonly totalChunks?: number;
  readonly serverPhase?: string | null;
}

export interface ExecuteCrossHostHandoffInput {
  readonly sourceHostId: string;
  readonly targetHostId: string;
  readonly targetHostLabel?: string;
  readonly workspaceId: string;
  readonly targetMode: CrossHostTargetMode;
  readonly targetProjectId?: string | null;
  readonly newProjectPath?: string | null;
  readonly newProjectName?: string | null;
  readonly targetBranch?: string | null;
  readonly targetKnownBranchShas?: readonly string[];
  readonly targetHeadSha?: string | null;
  readonly targetKind: HandoffTargetKind;
  readonly targetMemberId?: string | null;
  readonly targetTeamId?: string | null;
  readonly note?: string | null;
  readonly checklist?: readonly HandoffChecklistItem[];
  readonly actorMemberId?: string | null;
  readonly actorMemberName?: string | null;
  readonly actorTeamId?: string | null;
  readonly archiveSource?: boolean;
  readonly interruptRunning?: boolean;
  readonly carryoverAgents?: boolean;
  readonly launchAgentPrompt?: string | null;
  readonly sourceProbe?: TeamCollabHandoffCrossHostProbeOutput | null;
  readonly targetSupportsBinaryPayloads?: boolean;
  readonly collaborationEvents?: readonly HandoffEvent[];
  readonly collaborationAnnotations?: readonly HandoffAnnotation[];
  readonly resultSummary?: string | null;
  readonly changedFiles?: readonly string[];
  readonly prUrl?: string | null;
  readonly blockingSummary?: string | null;
  readonly actionKind?: HandoffActionKind;
  readonly workspaceNote?: string | null;
  readonly workspaceIcon?: string | null;
  readonly workspaceColor?: string | null;
  readonly sourceWorkspaceTitle?: string | null;
  readonly sourceHostLabel?: string;
  readonly onProgress?: (progress: CrossHostOrchestrationProgress) => void;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
  readonly signal?: AbortSignal;
}

export type ExecuteCrossHostHandoffResult =
  | {
      readonly ok: true;
      readonly channel: CrossHostOrchestrationChannel;
      readonly transferId: string;
      readonly lineageId: string;
      readonly targetHostId: string;
      readonly targetHostLabel: string;
      readonly targetWorkspaceId: string;
      readonly targetBranch: string;
      readonly targetCommitSha: string;
      readonly branchResolution: CrossHostBranchResolution;
      readonly sourceCommitted: boolean;
      readonly sourceArchived: boolean;
      readonly archiveWarnings?: string[];
      readonly migratedTo: MigratedToMetadata | null;
      readonly launchedAgentId: string | null;
      readonly launchedAgentIds?: readonly string[];
      readonly reusedAgentIds?: readonly string[];
      readonly launchedAgentProvider?: string | null;
      readonly launchAgentWarning?: string | null;
      readonly reconciledAfterDisconnect: boolean;
    }
  | {
      readonly ok: false;
      readonly channel: CrossHostOrchestrationChannel;
      readonly transferId: string | null;
      readonly errorCode: CrossHostErrorCode | null;
      readonly message: string;
      readonly blockedByRunningAgents: readonly HandoffBlockedRunningAgent[];
    };

export interface CrossHostOrchestratorDeps {
  readonly getHostEntry?: (hostId: string) => TeamCollabHostEntry | null;
  readonly refreshHost?: (hostId: string, workspaceIds?: string[]) => Promise<unknown>;
  readonly setOptimisticMigratedTo?: (
    hostId: string,
    workspaceId: string,
    migratedTo: MigratedToMetadata | null,
    lineageId?: string | null,
  ) => void;
  readonly setOptimisticOwner?: typeof setOptimisticCrossHostOwner;
  readonly setLiveOwner?: typeof setLiveWorkspaceOwner;
}

const DEFAULT_POLL_INTERVAL_MS = 400;
const DEFAULT_MAX_POLL_ATTEMPTS = 450;
const DEFAULT_RECONCILE_POLL_ATTEMPTS = DEFAULT_MAX_POLL_ATTEMPTS;
const MAX_CONSECUTIVE_RECONCILE_ERRORS = 8;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Encodes a `Uint8Array` to RFC 4648 base64 without Node `Buffer` or DOM `btoa`. */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) {
    return "";
  }
  const chunks: string[] = [];
  const len = bytes.byteLength;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < len;
    const hasB2 = i + 2 < len;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    const c0 = BASE64_ALPHABET[(triple >> 18) & 0x3f]!;
    const c1 = BASE64_ALPHABET[(triple >> 12) & 0x3f]!;
    const c2 = hasB1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f]! : "=";
    const c3 = hasB2 ? BASE64_ALPHABET[triple & 0x3f]! : "=";
    chunks.push(c0 + c1 + c2 + c3);
  }
  return chunks.join("");
}

export function isUnknownOutcomeOrDisconnectError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return (
      typeof error === "string" &&
      /DAEMON_CONNECTION_LOST|DAEMON_REQUEST_TIMEOUT|outcome[=:\s]+"?unknown"?/i.test(error)
    );
  }
  const errObj = error as {
    code?: unknown;
    outcome?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (
    errObj.code === "DAEMON_CONNECTION_LOST" ||
    errObj.code === "DAEMON_REQUEST_TIMEOUT" ||
    errObj.outcome === "unknown"
  ) {
    return true;
  }
  const msg = typeof errObj.message === "string" ? errObj.message : "";
  if (/DAEMON_CONNECTION_LOST|DAEMON_REQUEST_TIMEOUT|outcome[=:\s]+"?unknown"?/i.test(msg)) {
    return true;
  }
  if (errObj.cause && errObj.cause !== error) {
    return isUnknownOutcomeOrDisconnectError(errObj.cause);
  }
  return false;
}

function isBinaryTransferUnsupportedError(error: unknown): boolean {
  if (isHandoffRpcUnsupportedError(error)) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /binary\s+payload|pluginBinaryPayloads|uint8array|unsupported\s+binary/i.test(msg);
}

function createTransferId(): string {
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 10);
  return `xfer_${timePart}_${randPart}`;
}

function createFallbackLineageId(): string {
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 10);
  return `lin_${timePart}_${randPart}`;
}

async function waitForPollInterval(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new Error("Transfer aborted");
  }
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Transfer aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function pollJobUntilDone(params: {
  entry: TeamCollabHostEntry;
  jobId: string;
  pollIntervalMs: number;
  maxPollAttempts: number;
  signal?: AbortSignal;
  onTick?: (status: TeamCollabHandoffCrossHostJobStatusOutput) => void;
}): Promise<TeamCollabHandoffCrossHostJobStatusOutput> {
  const { entry, jobId, pollIntervalMs, maxPollAttempts, signal, onTick } = params;
  if (!entry.getCrossHostJobStatus) {
    throw new Error(`Host ${entry.hostId ?? "unknown"} does not implement getCrossHostJobStatus`);
  }

  for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw new Error("Transfer aborted");
    }
    const status = await entry.getCrossHostJobStatus({ jobId });
    onTick?.(status);
    if (!status.found || !status.ok) {
      return status;
    }
    if (status.status === "succeeded" || status.status === "failed") {
      return status;
    }
    await waitForPollInterval(pollIntervalMs, signal);
  }

  throw Object.assign(new Error("Cross-host job polling timed out"), {
    code: "DAEMON_REQUEST_TIMEOUT",
    outcome: "unknown",
  });
}

function isTransientReconcileError(error: unknown): boolean {
  if (isHandoffRpcUnsupportedError(error)) {
    return false;
  }
  if (isUnknownOutcomeOrDisconnectError(error)) {
    return true;
  }
  let msg = "";
  if (error instanceof Error) {
    msg = error.message;
  } else if (typeof error === "string") {
    msg = error;
  } else {
    msg = String(error ?? "");
  }
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|socket\s+hang\s+up|network|fetch\s+failed|transport|not\s+connected|connection\s+(?:lost|closed|reset)/i.test(
    msg,
  );
}

async function reconcileTargetImportStatus(params: {
  targetEntry: TeamCollabHostEntry;
  transferId: string;
  pollIntervalMs: number;
  maxPollAttempts?: number;
  signal?: AbortSignal;
}): Promise<{
  readonly state: "succeeded" | "failed" | "not_found";
  readonly importResult: CrossHostImportResult | null;
  readonly errorCode: CrossHostErrorCode | null;
  readonly message: string | null;
}> {
  const { targetEntry, transferId, pollIntervalMs, maxPollAttempts, signal } = params;
  if (!targetEntry.getCrossHostStatus) {
    return {
      state: "not_found",
      importResult: null,
      errorCode: "unsupported_remote_plugin",
      message: "Target host does not support cross-host status reconciliation",
    };
  }

  const totalAttempts = Math.max(1, maxPollAttempts ?? DEFAULT_RECONCILE_POLL_ATTEMPTS);
  let consecutiveErrors = 0;

  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw new Error("Transfer aborted");
    }

    let status;
    try {
      status = await targetEntry.getCrossHostStatus({ transferId });
      consecutiveErrors = 0;
    } catch (error) {
      if (signal?.aborted) {
        throw new Error("Transfer aborted");
      }
      if (!isTransientReconcileError(error)) {
        const unsupported = isHandoffRpcUnsupportedError(error);
        return {
          state: unsupported ? "not_found" : "failed",
          importResult: null,
          errorCode: unsupported ? "unsupported_remote_plugin" : "transfer_failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_RECONCILE_ERRORS || attempt + 1 >= totalAttempts) {
        return {
          state: "failed",
          importResult: null,
          errorCode: "transfer_failed",
          message: error instanceof Error ? error.message : String(error),
        };
      }
      const backoffMs =
        pollIntervalMs <= 0
          ? 0
          : Math.min(5_000, pollIntervalMs * Math.min(8, 2 ** (consecutiveErrors - 1)));
      await waitForPollInterval(backoffMs, signal);
      continue;
    }

    if (!status.found) {
      return {
        state: "not_found",
        importResult: null,
        errorCode: status.errorCode ?? "transfer_not_found",
        message: status.message ?? "Transfer not found on target host",
      };
    }
    if (status.status === "succeeded" && status.importResult) {
      return {
        state: "succeeded",
        importResult: status.importResult,
        errorCode: null,
        message: null,
      };
    }
    if (status.status === "failed") {
      return {
        state: "failed",
        importResult: null,
        errorCode: status.errorCode ?? "transfer_failed",
        message: status.message ?? "Cross-host import failed on target host",
      };
    }
    await waitForPollInterval(pollIntervalMs, signal);
  }

  return {
    state: "failed",
    importResult: null,
    errorCode: "transfer_failed",
    message: "Target transfer remained pending during reconciliation",
  };
}

function isDaemonDirectUnavailableFailure(
  errorCode: CrossHostErrorCode | null | undefined,
  message: string | null | undefined,
): boolean {
  if (errorCode !== "unsupported_remote_plugin") {
    return false;
  }
  if (typeof message !== "string") {
    return false;
  }
  return /plugins\.invoke|daemon-direct/i.test(message);
}

export function selectCrossHostChannel(
  sourceProbe: TeamCollabHandoffCrossHostProbeOutput | null | undefined,
  sourceEntry: TeamCollabHostEntry | null,
  targetHostId: string,
): CrossHostOrchestrationChannel {
  if (sourceProbe?.supportsDaemonDirect === false) {
    return "app_relay";
  }
  const connected = sourceProbe?.connectedHostIds ?? [];
  if (
    connected.includes(targetHostId) &&
    typeof sourceEntry?.startCrossHostTransfer === "function" &&
    typeof sourceEntry?.getCrossHostJobStatus === "function"
  ) {
    return "daemon_direct";
  }
  return "app_relay";
}

/**
 * Adaptive dual-channel cross-host handoff orchestrator.
 * - Channel A: daemon-direct (`startCrossHostTransfer`) when `probe.connectedHostIds` includes `targetHostId`.
 * - Channel B: app-relayed chunked transfer (`startCrossHostExport` -> `<=2 MiB` `_bin`/Base64 chunks -> `startCrossHostImport`).
 * Automatically reconciles via target `getCrossHostStatus` on `DAEMON_CONNECTION_LOST` / `outcome: "unknown"`,
 * commits source state, updates optimistic caches, and refreshes both hosts' snapshots.
 */
export async function executeCrossHostHandoff(
  input: ExecuteCrossHostHandoffInput,
  deps: CrossHostOrchestratorDeps = {},
): Promise<ExecuteCrossHostHandoffResult> {
  const getHostEntry = deps.getHostEntry ?? getTeamCollabHostEntry;
  const refreshHost = deps.refreshHost ?? refreshHostSnapshot;
  const applyOptimisticMigratedTo =
    deps.setOptimisticMigratedTo ?? setOptimisticCrossHostMigratedTo;
  const applyOptimisticOwner = deps.setOptimisticOwner ?? setOptimisticCrossHostOwner;
  const applyLiveOwner = deps.setLiveOwner ?? setLiveWorkspaceOwner;

  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPollAttempts = input.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;

  const sourceEntry = getHostEntry(input.sourceHostId);
  const targetEntry = getHostEntry(input.targetHostId);

  if (!sourceEntry) {
    return {
      ok: false,
      channel: "app_relay",
      transferId: null,
      errorCode: "unsupported_remote_plugin",
      message: `Source host ${input.sourceHostId} is not connected`,
      blockedByRunningAgents: [],
    };
  }

  if (!targetEntry) {
    return {
      ok: false,
      channel: "app_relay",
      transferId: null,
      errorCode: "unsupported_remote_plugin",
      message: `Target host ${input.targetHostId} is not connected`,
      blockedByRunningAgents: [],
    };
  }

  if (input.sourceHostId === input.targetHostId) {
    return {
      ok: false,
      channel: "app_relay",
      transferId: null,
      errorCode: "transfer_failed",
      message: "Source and target host must be different",
      blockedByRunningAgents: [],
    };
  }

  const emitProgress = (progress: CrossHostOrchestrationProgress) => {
    input.onProgress?.(progress);
  };

  let sourceProbe = input.sourceProbe ?? null;
  if (!sourceProbe || !sourceProbe.sourceDigest || !sourceProbe.fingerprint) {
    emitProgress({
      channel: "app_relay",
      phase: "probing",
      transferId: null,
      progress: 0.02,
    });
    if (!sourceEntry.probeCrossHost) {
      return {
        ok: false,
        channel: "app_relay",
        transferId: null,
        errorCode: "unsupported_remote_plugin",
        message: "Source host does not support cross-host handoff",
        blockedByRunningAgents: [],
      };
    }
    sourceProbe = await sourceEntry.probeCrossHost({ workspaceId: input.workspaceId });
  }

  if (sourceProbe.eligible === false || sourceProbe.ok === false) {
    return {
      ok: false,
      channel: "app_relay",
      transferId: null,
      errorCode: sourceProbe.errorCode ?? "transfer_failed",
      message: sourceProbe.message ?? "Workspace is not eligible for cross-host handoff",
      blockedByRunningAgents: [],
    };
  }

  if (!sourceProbe.sourceDigest) {
    return {
      ok: false,
      channel: "app_relay",
      transferId: null,
      errorCode: "not_git_repository",
      message: sourceProbe.message ?? "Unable to capture source workspace Git digest",
      blockedByRunningAgents: [],
    };
  }

  let transferId = createTransferId();
  let channel: CrossHostOrchestrationChannel = selectCrossHostChannel(
    sourceProbe,
    sourceEntry,
    input.targetHostId,
  );
  const resolvedTargetHostLabel = input.targetHostLabel?.trim() || input.targetHostId;

  const finalizeOptimisticAndRefresh = async (params: {
    lineageId: string;
    migratedTo: MigratedToMetadata | null;
    sourceArchived: boolean;
  }) => {
    emitProgress({
      channel,
      phase: "refreshing",
      transferId,
      progress: 0.96,
    });
    if (!params.sourceArchived && params.migratedTo) {
      applyOptimisticMigratedTo(
        input.sourceHostId,
        input.workspaceId,
        params.migratedTo,
        params.lineageId,
      );
      applyOptimisticOwner(input.sourceHostId, input.workspaceId, null, undefined, null);
      applyLiveOwner(input.workspaceId, null, {
        pendingTeam: null,
        migratedTo: params.migratedTo,
      });
    }
    await Promise.allSettled([refreshHost(input.sourceHostId), refreshHost(input.targetHostId)]);
  };

  const commitSourceAfterImport = async (params: {
    importResult: CrossHostImportResult;
    expectedSourceDigest: CrossHostSourceDigest;
    reconciledAfterDisconnect: boolean;
    actionKind?: HandoffActionKind;
  }): Promise<ExecuteCrossHostHandoffResult> => {
    const { importResult, expectedSourceDigest, reconciledAfterDisconnect, actionKind } = params;
    if (!sourceEntry.commitCrossHostSource) {
      return {
        ok: false,
        channel,
        transferId,
        errorCode: "unsupported_remote_plugin",
        message: "Source host does not support commitCrossHostSource",
        blockedByRunningAgents: [],
      };
    }

    emitProgress({
      channel,
      phase: "committing_source",
      transferId,
      progress: 0.9,
    });

    const commitRes = await sourceEntry.commitCrossHostSource({
      workspaceId: input.workspaceId,
      transferId,
      lineageId: importResult.lineageId,
      expectedSourceDigest,
      targetHostId: importResult.targetHostId,
      targetHostLabel: importResult.targetHostLabel,
      targetWorkspaceId: importResult.targetWorkspaceId,
      targetBranch: importResult.targetBranch,
      targetCommitSha: importResult.targetCommitSha,
      archiveSource: Boolean(input.archiveSource),
      actorMemberId: input.actorMemberId ?? null,
      actorTeamId: input.actorTeamId ?? null,
      targetKind: input.targetKind,
      targetMemberId: input.targetKind === "member" ? (input.targetMemberId ?? null) : null,
      targetTeamId: input.targetKind === "team" ? (input.targetTeamId ?? null) : null,
      note: input.note ?? null,
      ...(actionKind !== undefined ? { actionKind } : {}),
    });

    if (!commitRes.ok) {
      // Idempotency recovery: if daemon direct already committed this transferId before disconnect
      if (commitRes.errorCode === "already_migrated" && sourceEntry.probeCrossHost) {
        try {
          const recheck = await sourceEntry.probeCrossHost({ workspaceId: input.workspaceId });
          if (recheck.migratedTo?.transferId === transferId) {
            await finalizeOptimisticAndRefresh({
              lineageId: importResult.lineageId,
              migratedTo: recheck.migratedTo,
              sourceArchived: false,
            });
            emitProgress({ channel, phase: "succeeded", transferId, progress: 1 });
            return {
              ok: true,
              channel,
              transferId,
              lineageId: importResult.lineageId,
              targetHostId: importResult.targetHostId,
              targetHostLabel: importResult.targetHostLabel,
              targetWorkspaceId: importResult.targetWorkspaceId,
              targetBranch: importResult.targetBranch,
              targetCommitSha: importResult.targetCommitSha,
              branchResolution: importResult.branchResolution,
              sourceCommitted: true,
              sourceArchived: false,
              migratedTo: recheck.migratedTo,
              launchedAgentId: importResult.launchedAgentId ?? null,
              ...(importResult.launchedAgentIds
                ? { launchedAgentIds: importResult.launchedAgentIds }
                : {}),
              ...(importResult.reusedAgentIds
                ? { reusedAgentIds: importResult.reusedAgentIds }
                : {}),
              ...(importResult.launchedAgentProvider !== undefined
                ? { launchedAgentProvider: importResult.launchedAgentProvider }
                : {}),
              ...(importResult.launchAgentWarning !== undefined
                ? { launchAgentWarning: importResult.launchAgentWarning }
                : {}),
              reconciledAfterDisconnect,
            };
          }
        } catch {
          // Fall through to structured error
        }
      }

      emitProgress({ channel, phase: "failed", transferId, progress: null });
      return {
        ok: false,
        channel,
        transferId,
        errorCode: commitRes.errorCode ?? "transfer_failed",
        message: commitRes.message ?? "Failed to finalize source workspace after target landing",
        blockedByRunningAgents: [],
      };
    }

    await finalizeOptimisticAndRefresh({
      lineageId: importResult.lineageId,
      migratedTo: commitRes.migratedTo ?? null,
      sourceArchived: commitRes.archived,
    });

    emitProgress({ channel, phase: "succeeded", transferId, progress: 1 });

    const archiveWarnings =
      commitRes.archiveWarnings && commitRes.archiveWarnings.length > 0
        ? commitRes.archiveWarnings
        : undefined;

    return {
      ok: true,
      channel,
      transferId,
      lineageId: importResult.lineageId,
      targetHostId: importResult.targetHostId,
      targetHostLabel: importResult.targetHostLabel,
      targetWorkspaceId: importResult.targetWorkspaceId,
      targetBranch: importResult.targetBranch,
      targetCommitSha: importResult.targetCommitSha,
      branchResolution: importResult.branchResolution,
      sourceCommitted: true,
      sourceArchived: commitRes.archived,
      ...(archiveWarnings ? { archiveWarnings } : {}),
      migratedTo: commitRes.migratedTo ?? null,
      launchedAgentId: importResult.launchedAgentId ?? null,
      ...(importResult.launchedAgentIds ? { launchedAgentIds: importResult.launchedAgentIds } : {}),
      ...(importResult.reusedAgentIds ? { reusedAgentIds: importResult.reusedAgentIds } : {}),
      ...(importResult.launchedAgentProvider !== undefined
        ? { launchedAgentProvider: importResult.launchedAgentProvider }
        : {}),
      ...(importResult.launchAgentWarning !== undefined
        ? { launchAgentWarning: importResult.launchAgentWarning }
        : {}),
      reconciledAfterDisconnect,
    };
  };

  // =========================================================================
  // Channel A: Daemon Direct Transfer (with unknown-outcome reconciliation)
  // =========================================================================
  if (channel === "daemon_direct") {
    emitProgress({
      channel: "daemon_direct",
      phase: "exporting",
      transferId,
      progress: 0.1,
    });

    let latestManifest = sourceProbe.sourceDigest
      ? ({ sourceDigest: sourceProbe.sourceDigest } as const)
      : null;

    let fallbackToAppRelay = false;

    try {
      const startRes = await sourceEntry.startCrossHostTransfer!({
        workspaceId: input.workspaceId,
        transferId,
        targetHostId: input.targetHostId,
        targetHostLabel: resolvedTargetHostLabel,
        targetMode: input.targetMode,
        targetProjectId: input.targetMode === "existing_project" ? input.targetProjectId : null,
        newProjectPath: input.targetMode === "new_project" ? input.newProjectPath : null,
        newProjectName: input.targetMode === "new_project" ? (input.newProjectName ?? null) : null,
        targetBranch: input.targetBranch ?? null,
        targetKind: input.targetKind,
        targetMemberId: input.targetKind === "member" ? (input.targetMemberId ?? null) : null,
        targetTeamId: input.targetKind === "team" ? (input.targetTeamId ?? null) : null,
        note: input.note ?? null,
        checklist: input.checklist ? [...input.checklist] : undefined,
        ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
        actorMemberId: input.actorMemberId ?? null,
        actorTeamId: input.actorTeamId ?? null,
        archiveSource: Boolean(input.archiveSource),
        interruptRunning: Boolean(input.interruptRunning),
        ...(input.carryoverAgents !== undefined ? { carryoverAgents: input.carryoverAgents } : {}),
        launchAgentPrompt: input.launchAgentPrompt ?? null,
      });

      if (startRes.transferId) {
        transferId = startRes.transferId;
      }

      if (!startRes.ok) {
        if (isDaemonDirectUnavailableFailure(startRes.errorCode, startRes.message)) {
          channel = "app_relay";
          fallbackToAppRelay = true;
        } else {
          emitProgress({ channel: "daemon_direct", phase: "failed", transferId, progress: null });
          return {
            ok: false,
            channel: "daemon_direct",
            transferId,
            errorCode: startRes.errorCode ?? "transfer_failed",
            message: startRes.message ?? "Cross-host transfer failed to start",
            blockedByRunningAgents: startRes.blockedByRunningAgents ?? [],
          };
        }
      }

      if (!fallbackToAppRelay) {
        const activeTransferId = transferId;
        if (!startRes.jobId) {
          emitProgress({
            channel: "daemon_direct",
            phase: "failed",
            transferId: activeTransferId,
            progress: null,
          });
          return {
            ok: false,
            channel: "daemon_direct",
            transferId: activeTransferId,
            errorCode: "transfer_failed",
            message: "Source host did not return a transfer jobId",
            blockedByRunningAgents: [],
          };
        }

        const jobStatus = await pollJobUntilDone({
          entry: sourceEntry,
          jobId: startRes.jobId,
          pollIntervalMs,
          maxPollAttempts,
          signal: input.signal,
          onTick: (st) => {
            if (st.manifest?.sourceDigest) {
              latestManifest = { sourceDigest: st.manifest.sourceDigest };
            }
            if (
              st.status === "failed" &&
              isDaemonDirectUnavailableFailure(st.errorCode, st.message)
            ) {
              return;
            }
            emitProgress({
              channel: "daemon_direct",
              phase: "importing",
              transferId: activeTransferId,
              progress: st.progress ?? 0.5,
              serverPhase: st.phase,
            });
          },
        });

        if (!jobStatus.ok || jobStatus.status !== "succeeded" || !jobStatus.transferResult) {
          if (isDaemonDirectUnavailableFailure(jobStatus.errorCode, jobStatus.message)) {
            channel = "app_relay";
            fallbackToAppRelay = true;
          } else {
            emitProgress({
              channel: "daemon_direct",
              phase: "failed",
              transferId: activeTransferId,
              progress: null,
            });
            return {
              ok: false,
              channel: "daemon_direct",
              transferId: activeTransferId,
              errorCode: jobStatus.errorCode ?? "transfer_failed",
              message: jobStatus.message ?? "Cross-host transfer failed",
              blockedByRunningAgents: [],
            };
          }
        }

        if (!fallbackToAppRelay && jobStatus.transferResult) {
          const tr = jobStatus.transferResult;
          await finalizeOptimisticAndRefresh({
            lineageId: tr.lineageId,
            migratedTo: tr.migratedTo ?? null,
            sourceArchived: tr.sourceArchived,
          });

          emitProgress({
            channel: "daemon_direct",
            phase: "succeeded",
            transferId: tr.transferId,
            progress: 1,
          });

          const launchedAgentIds =
            jobStatus.importResult?.launchedAgentIds ?? tr.launchedAgentIds ?? undefined;
          const reusedAgentIds =
            jobStatus.importResult?.reusedAgentIds ?? tr.reusedAgentIds ?? undefined;
          const launchedAgentProvider =
            jobStatus.importResult?.launchedAgentProvider ?? tr.launchedAgentProvider ?? undefined;
          const launchAgentWarning =
            jobStatus.importResult?.launchAgentWarning ?? tr.launchAgentWarning ?? undefined;
          const archiveWarnings =
            tr.archiveWarnings && tr.archiveWarnings.length > 0 ? tr.archiveWarnings : undefined;

          return {
            ok: true,
            channel: "daemon_direct",
            transferId: tr.transferId,
            lineageId: tr.lineageId,
            targetHostId: tr.targetHostId,
            targetHostLabel: tr.targetHostLabel,
            targetWorkspaceId: tr.targetWorkspaceId,
            targetBranch: tr.targetBranch,
            targetCommitSha: tr.targetCommitSha,
            branchResolution: tr.branchResolution,
            sourceCommitted: tr.sourceCommitted,
            sourceArchived: tr.sourceArchived,
            ...(archiveWarnings ? { archiveWarnings } : {}),
            migratedTo: tr.migratedTo ?? null,
            launchedAgentId:
              jobStatus.importResult?.launchedAgentId ??
              launchedAgentIds?.[0] ??
              reusedAgentIds?.[0] ??
              null,
            ...(launchedAgentIds ? { launchedAgentIds } : {}),
            ...(reusedAgentIds ? { reusedAgentIds } : {}),
            ...(launchedAgentProvider !== undefined ? { launchedAgentProvider } : {}),
            ...(launchAgentWarning !== undefined ? { launchAgentWarning } : {}),
            reconciledAfterDisconnect: false,
          };
        }
      }
    } catch (error) {
      if (!isUnknownOutcomeOrDisconnectError(error)) {
        let errorCode: CrossHostErrorCode = "transfer_failed";
        if (
          error &&
          typeof error === "object" &&
          (error as { errorCode?: unknown }).errorCode === "unsupported_remote_plugin"
        ) {
          errorCode = "unsupported_remote_plugin";
        } else if (isHandoffRpcUnsupportedError(error)) {
          errorCode = "unsupported_remote_plugin";
        }
        const message = error instanceof Error ? error.message : String(error);
        if (isDaemonDirectUnavailableFailure(errorCode, message)) {
          channel = "app_relay";
          fallbackToAppRelay = true;
        } else {
          emitProgress({ channel: "daemon_direct", phase: "failed", transferId, progress: null });
          return {
            ok: false,
            channel: "daemon_direct",
            transferId,
            errorCode,
            message,
            blockedByRunningAgents: [],
          };
        }
      }

      if (!fallbackToAppRelay) {
        // Unknown outcome / DAEMON_CONNECTION_LOST -> reconcile directly against target host
        emitProgress({
          channel: "daemon_direct",
          phase: "reconciling",
          transferId,
          progress: 0.85,
        });

        const reconciled = await reconcileTargetImportStatus({
          targetEntry,
          transferId,
          pollIntervalMs,
          maxPollAttempts,
          signal: input.signal,
        });

        if (reconciled.state !== "succeeded" || !reconciled.importResult) {
          emitProgress({ channel: "daemon_direct", phase: "failed", transferId, progress: null });
          return {
            ok: false,
            channel: "daemon_direct",
            transferId,
            errorCode: reconciled.errorCode ?? "transfer_failed",
            message:
              reconciled.message ?? "Connection lost and target host did not complete transfer",
            blockedByRunningAgents: [],
          };
        }

        return commitSourceAfterImport({
          importResult: reconciled.importResult,
          expectedSourceDigest: latestManifest?.sourceDigest ?? sourceProbe.sourceDigest,
          reconciledAfterDisconnect: true,
          actionKind: input.actionKind,
        });
      }
    }
  }

  // =========================================================================
  // Channel B: App-Client Chunked Relay
  // =========================================================================
  if (
    !sourceEntry.startCrossHostExport ||
    !sourceEntry.getCrossHostJobStatus ||
    !targetEntry.startCrossHostImport ||
    !targetEntry.getCrossHostJobStatus
  ) {
    return {
      ok: false,
      channel: "app_relay",
      transferId,
      errorCode: "unsupported_remote_plugin",
      message: "Source or target host does not support chunked cross-host relay RPCs",
      blockedByRunningAgents: [],
    };
  }

  emitProgress({
    channel: "app_relay",
    phase: "exporting",
    transferId,
    progress: 0.08,
  });

  const normalizedTargetKnownBranchShas = input.targetKnownBranchShas
    ? Array.from(
        new Set(
          input.targetKnownBranchShas.map((sha) => sha.trim()).filter((sha) => sha.length > 0),
        ),
      ).slice(0, 100)
    : undefined;
  let normalizedTargetHeadSha: string | null | undefined;
  if (typeof input.targetHeadSha === "string" && input.targetHeadSha.trim().length > 0) {
    normalizedTargetHeadSha = input.targetHeadSha.trim();
  } else if (input.targetHeadSha === null) {
    normalizedTargetHeadSha = null;
  }

  const exportStart = await sourceEntry.startCrossHostExport({
    workspaceId: input.workspaceId,
    transferId,
    targetMode: input.targetMode,
    ...(normalizedTargetKnownBranchShas !== undefined
      ? { targetKnownBranchShas: normalizedTargetKnownBranchShas }
      : {}),
    ...(normalizedTargetHeadSha !== undefined ? { targetHeadSha: normalizedTargetHeadSha } : {}),
    chunkSizeBytes: Math.min(
      CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
      sourceProbe.chunkSizeBytes || CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
    ),
    interruptRunning: Boolean(input.interruptRunning),
    ...(input.carryoverAgents !== undefined ? { carryoverAgents: input.carryoverAgents } : {}),
  });

  if (!exportStart.ok || !exportStart.jobId) {
    emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
    return {
      ok: false,
      channel: "app_relay",
      transferId: exportStart.transferId ?? transferId,
      errorCode: exportStart.errorCode ?? "transfer_failed",
      message: exportStart.message ?? "Failed to start cross-host export on source host",
      blockedByRunningAgents: exportStart.blockedByRunningAgents ?? [],
    };
  }

  const exportStatus = await pollJobUntilDone({
    entry: sourceEntry,
    jobId: exportStart.jobId,
    pollIntervalMs,
    maxPollAttempts,
    signal: input.signal,
    onTick: (st) => {
      emitProgress({
        channel: "app_relay",
        phase: "exporting",
        transferId,
        progress: st.progress !== null ? st.progress * 0.25 : 0.15,
        serverPhase: st.phase,
      });
    },
  });

  if (!exportStatus.ok || exportStatus.status !== "succeeded" || !exportStatus.manifest) {
    emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
    return {
      ok: false,
      channel: "app_relay",
      transferId,
      errorCode: exportStatus.errorCode ?? "transfer_failed",
      message: exportStatus.message ?? "Cross-host export failed on source host",
      blockedByRunningAgents: [],
    };
  }

  const manifest: CrossHostArchiveManifest = exportStatus.manifest;

  // Step 2: Transfer <= 2 MiB chunks (Binary PCH1 preferred, Base64 JSON fallback)
  if (manifest.totalChunks > 0) {
    let useBinary =
      sourceProbe.supportsBinaryPayloads !== false &&
      input.targetSupportsBinaryPayloads !== false &&
      typeof sourceEntry.pullCrossHostArchiveChunkBin === "function" &&
      typeof targetEntry.stageCrossHostArchiveChunkBin === "function";

    for (let chunkIndex = 0; chunkIndex < manifest.totalChunks; chunkIndex += 1) {
      if (input.signal?.aborted) {
        throw new Error("Transfer aborted");
      }

      emitProgress({
        channel: "app_relay",
        phase: "transferring_chunks",
        transferId,
        progress: 0.25 + (chunkIndex / manifest.totalChunks) * 0.45,
        chunkIndex,
        totalChunks: manifest.totalChunks,
      });

      let chunkStaged = false;

      if (useBinary) {
        try {
          const frame = await sourceEntry.pullCrossHostArchiveChunkBin!({
            exportId: manifest.exportId,
            transferId,
            chunkIndex,
          });
          try {
            const stageRes = await targetEntry.stageCrossHostArchiveChunkBin!(frame);
            if (!stageRes.ok) {
              emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
              return {
                ok: false,
                channel: "app_relay",
                transferId,
                errorCode: stageRes.errorCode ?? "transfer_failed",
                message: stageRes.message ?? `Failed to stage binary chunk ${chunkIndex}`,
                blockedByRunningAgents: [],
              };
            }
            chunkStaged = true;
          } catch (stageError) {
            if (!isBinaryTransferUnsupportedError(stageError)) {
              throw stageError;
            }
            // Downgrade smoothly to JSON Base64 using the already-pulled frame bytes
            useBinary = false;
            if (!targetEntry.stageCrossHostArchiveChunk) {
              throw stageError;
            }
            const decoded = decodeCrossHostChunkFrame(frame);
            const fallbackBase64 = uint8ArrayToBase64(decoded.chunkBytes);
            const stageFallbackRes = await targetEntry.stageCrossHostArchiveChunk({
              transferId,
              chunkIndex,
              totalChunks: manifest.totalChunks,
              chunkSha256: decoded.header.sha256,
              chunkBase64: fallbackBase64,
              expectedArchiveSha256: manifest.archiveSha256 ?? undefined,
              expectedArchiveSizeBytes: manifest.archiveSizeBytes,
            });
            if (!stageFallbackRes.ok) {
              emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
              return {
                ok: false,
                channel: "app_relay",
                transferId,
                errorCode: stageFallbackRes.errorCode ?? "transfer_failed",
                message: stageFallbackRes.message ?? `Failed to stage chunk ${chunkIndex}`,
                blockedByRunningAgents: [],
              };
            }
            chunkStaged = true;
          }
        } catch (pullError) {
          if (!isBinaryTransferUnsupportedError(pullError)) {
            throw pullError;
          }
          useBinary = false;
        }
      }

      if (!chunkStaged) {
        if (!sourceEntry.pullCrossHostArchiveChunk || !targetEntry.stageCrossHostArchiveChunk) {
          emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
          return {
            ok: false,
            channel: "app_relay",
            transferId,
            errorCode: "unsupported_remote_plugin",
            message: "Host does not support JSON base64 chunk fallback",
            blockedByRunningAgents: [],
          };
        }

        const pullRes = await sourceEntry.pullCrossHostArchiveChunk({
          exportId: manifest.exportId,
          chunkIndex,
          encoding: "base64",
        });

        if (!pullRes.ok || !pullRes.chunkBase64 || !pullRes.chunkSha256) {
          emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
          return {
            ok: false,
            channel: "app_relay",
            transferId,
            errorCode: pullRes.errorCode ?? "transfer_failed",
            message: pullRes.message ?? `Failed to pull archive chunk ${chunkIndex}`,
            blockedByRunningAgents: [],
          };
        }

        const stageRes = await targetEntry.stageCrossHostArchiveChunk({
          transferId,
          chunkIndex,
          totalChunks: manifest.totalChunks,
          chunkSha256: pullRes.chunkSha256,
          chunkBase64: pullRes.chunkBase64,
          expectedArchiveSha256: manifest.archiveSha256 ?? undefined,
          expectedArchiveSizeBytes: manifest.archiveSizeBytes,
        });

        if (!stageRes.ok) {
          emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
          return {
            ok: false,
            channel: "app_relay",
            transferId,
            errorCode: stageRes.errorCode ?? "transfer_failed",
            message: stageRes.message ?? `Failed to stage archive chunk ${chunkIndex}`,
            blockedByRunningAgents: [],
          };
        }
      }
    }
  }

  // Step 3: Collect collaboration payload and trigger asynchronous target import
  let events: HandoffEvent[] = input.collaborationEvents ? [...input.collaborationEvents] : [];
  let annotations: HandoffAnnotation[] = input.collaborationAnnotations
    ? [...input.collaborationAnnotations]
    : [];
  let checklist: HandoffChecklistItem[] = input.checklist ? [...input.checklist] : [];
  let resultSummary: string | null | undefined = input.resultSummary;
  let changedFiles: string[] | undefined = input.changedFiles ? [...input.changedFiles] : undefined;
  let prUrl: string | null | undefined = input.prUrl;
  let blockingSummary: string | null | undefined = input.blockingSummary;
  let actionKind: HandoffActionKind | undefined = input.actionKind;

  const needDetailFallback =
    input.collaborationEvents === undefined ||
    input.collaborationAnnotations === undefined ||
    input.checklist === undefined ||
    input.resultSummary === undefined ||
    input.changedFiles === undefined ||
    input.prUrl === undefined ||
    input.blockingSummary === undefined ||
    input.actionKind === undefined;

  if (needDetailFallback && sourceEntry.fetchHandoffDetail) {
    try {
      const detail = await sourceEntry.fetchHandoffDetail({
        workspaceId: input.workspaceId,
        actorMemberId: input.actorMemberId ?? null,
        limitEvents: 100,
      });
      const latestDetailEvent = [...detail.events].sort((a, b) => b.seq - a.seq)[0] ?? null;
      if (input.collaborationEvents === undefined) {
        events = detail.events;
      }
      if (input.collaborationAnnotations === undefined) {
        annotations = detail.annotations;
      }
      if (input.checklist === undefined && latestDetailEvent?.checklist) {
        checklist = [...latestDetailEvent.checklist];
      }
      if (resultSummary === undefined) {
        resultSummary =
          detail.brief?.resultSummary ?? latestDetailEvent?.resultSummarySnapshot ?? null;
      }
      if (changedFiles === undefined) {
        const mergedFiles = new Set<string>();
        for (const f of detail.changedFiles ?? []) {
          if (f.trim()) mergedFiles.add(f.trim());
        }
        for (const f of detail.brief?.changedFiles?.files ?? []) {
          if (f.trim()) mergedFiles.add(f.trim());
        }
        for (const f of latestDetailEvent?.changedFiles ?? []) {
          if (f.trim()) mergedFiles.add(f.trim());
        }
        for (const ann of detail.annotations ?? []) {
          if (ann.anchorType === "file" && ann.anchorKey.trim()) {
            mergedFiles.add(ann.anchorKey.trim());
          }
        }
        changedFiles = Array.from(mergedFiles);
      }
      if (prUrl === undefined) {
        prUrl = detail.brief?.prUrl ?? latestDetailEvent?.prUrl ?? null;
      }
      if (blockingSummary === undefined) {
        blockingSummary = detail.brief?.blockingSummary ?? null;
      }
      if (actionKind === undefined) {
        const hasOpenActionRequired =
          (detail.openActionRequiredCount ?? 0) > 0 ||
          detail.annotations.some((a) => a.status === "open" && a.kind === "action_required");
        actionKind = hasOpenActionRequired ? "return_changes" : "handoff";
      }
    } catch {
      // Non-blocking fallback when source detail RPC is unavailable
    }
  }

  const latestSourceEvent = [...events].sort((a, b) => b.seq - a.seq)[0] ?? null;
  if (resultSummary === undefined) {
    resultSummary = latestSourceEvent?.resultSummarySnapshot ?? null;
  }
  if (changedFiles === undefined) {
    const fallbackFiles = new Set<string>();
    for (const f of latestSourceEvent?.changedFiles ?? []) {
      if (f.trim()) fallbackFiles.add(f.trim());
    }
    for (const ann of annotations) {
      if (ann.anchorType === "file" && ann.anchorKey.trim()) {
        fallbackFiles.add(ann.anchorKey.trim());
      }
    }
    if (fallbackFiles.size > 0) {
      changedFiles = Array.from(fallbackFiles);
    }
  }
  if (prUrl === undefined) {
    prUrl = latestSourceEvent?.prUrl ?? null;
  }
  if (actionKind === undefined) {
    actionKind = annotations.some((a) => a.status === "open" && a.kind === "action_required")
      ? "return_changes"
      : "handoff";
  }

  const liveRecord = getLiveWorkspaceRecord(input.workspaceId);
  const resolvedNote =
    input.workspaceNote !== undefined
      ? input.workspaceNote
      : (resolveEffectiveWorkspaceNote(input.sourceHostId, input.workspaceId) ??
        liveRecord?.note ??
        null);
  const resolvedIcon =
    input.workspaceIcon !== undefined
      ? input.workspaceIcon
      : (resolveEffectiveWorkspaceIcon(input.sourceHostId, input.workspaceId) ??
        liveRecord?.icon ??
        null);
  const resolvedColor =
    input.workspaceColor !== undefined
      ? input.workspaceColor
      : (resolveEffectiveWorkspaceColor(input.sourceHostId, input.workspaceId) ??
        liveRecord?.color ??
        null);
  const sanitizedSummary = sanitizeCrossHostCollaborationSummaryFields({
    resultSummary,
    changedFiles,
    prUrl,
    blockingSummary,
  });

  const collaboration: CrossHostCollaborationPayload = {
    lineageId: manifest.lineageId || sourceProbe.lineageId || createFallbackLineageId(),
    sourceHostId: input.sourceHostId,
    sourceHostLabel: input.sourceHostLabel ?? sourceProbe.hostLabel ?? input.sourceHostId,
    sourceWorkspaceId: input.workspaceId,
    sourceWorkspaceTitle: input.sourceWorkspaceTitle ?? manifest.sourceWorkspaceTitle,
    note: resolvedNote,
    icon: resolvedIcon,
    color: resolvedColor,
    handoffNote: input.note ?? null,
    checklist,
    actorMemberId: input.actorMemberId ?? null,
    actorMemberName: input.actorMemberName ?? null,
    actorTeamId: input.actorTeamId ?? null,
    targetKind: input.targetKind,
    targetMemberId: input.targetKind === "member" ? (input.targetMemberId ?? null) : null,
    targetTeamId: input.targetKind === "team" ? (input.targetTeamId ?? null) : null,
    events,
    annotations,
    ...(sanitizedSummary.resultSummary !== undefined
      ? { resultSummary: sanitizedSummary.resultSummary }
      : {}),
    ...(sanitizedSummary.changedFiles !== undefined
      ? { changedFiles: sanitizedSummary.changedFiles }
      : {}),
    ...(sanitizedSummary.prUrl !== undefined ? { prUrl: sanitizedSummary.prUrl } : {}),
    ...(sanitizedSummary.blockingSummary !== undefined
      ? { blockingSummary: sanitizedSummary.blockingSummary }
      : {}),
    actionKind,
    ...(input.carryoverAgents !== false && exportStatus.agentCarryover
      ? { agentCarryover: exportStatus.agentCarryover }
      : {}),
  };

  emitProgress({
    channel: "app_relay",
    phase: "importing",
    transferId,
    progress: 0.72,
  });

  try {
    const importStart = await targetEntry.startCrossHostImport({
      transferId,
      manifest,
      targetMode: input.targetMode,
      targetProjectId: input.targetMode === "existing_project" ? input.targetProjectId : null,
      newProjectPath: input.targetMode === "new_project" ? input.newProjectPath : null,
      newProjectName: input.targetMode === "new_project" ? (input.newProjectName ?? null) : null,
      targetBranch: input.targetBranch ?? null,
      collaboration,
      ...(input.carryoverAgents !== undefined ? { carryoverAgents: input.carryoverAgents } : {}),
      launchAgentPrompt: input.launchAgentPrompt ?? null,
    });

    if (!importStart.ok || !importStart.jobId) {
      emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
      return {
        ok: false,
        channel: "app_relay",
        transferId,
        errorCode: importStart.errorCode ?? "transfer_failed",
        message: importStart.message ?? "Failed to start import on target host",
        blockedByRunningAgents: [],
      };
    }

    const importStatus = await pollJobUntilDone({
      entry: targetEntry,
      jobId: importStart.jobId,
      pollIntervalMs,
      maxPollAttempts,
      signal: input.signal,
      onTick: (st) => {
        emitProgress({
          channel: "app_relay",
          phase: "importing",
          transferId,
          progress: st.progress !== null ? 0.72 + st.progress * 0.16 : 0.8,
          serverPhase: st.phase,
        });
      },
    });

    if (!importStatus.ok || importStatus.status !== "succeeded" || !importStatus.importResult) {
      emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
      return {
        ok: false,
        channel: "app_relay",
        transferId,
        errorCode: importStatus.errorCode ?? "transfer_failed",
        message: importStatus.message ?? "Cross-host import failed on target host",
        blockedByRunningAgents: [],
      };
    }

    return commitSourceAfterImport({
      importResult: importStatus.importResult,
      expectedSourceDigest: manifest.sourceDigest,
      reconciledAfterDisconnect: false,
      actionKind,
    });
  } catch (error) {
    if (!isUnknownOutcomeOrDisconnectError(error)) {
      emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
      return {
        ok: false,
        channel: "app_relay",
        transferId,
        errorCode: "transfer_failed",
        message: error instanceof Error ? error.message : String(error),
        blockedByRunningAgents: [],
      };
    }

    emitProgress({
      channel: "app_relay",
      phase: "reconciling",
      transferId,
      progress: 0.86,
    });

    const reconciled = await reconcileTargetImportStatus({
      targetEntry,
      transferId,
      pollIntervalMs,
      maxPollAttempts,
      signal: input.signal,
    });

    if (reconciled.state !== "succeeded" || !reconciled.importResult) {
      emitProgress({ channel: "app_relay", phase: "failed", transferId, progress: null });
      return {
        ok: false,
        channel: "app_relay",
        transferId,
        errorCode: reconciled.errorCode ?? "transfer_failed",
        message: reconciled.message ?? "Connection lost and target host did not complete import",
        blockedByRunningAgents: [],
      };
    }

    return commitSourceAfterImport({
      importResult: reconciled.importResult,
      expectedSourceDigest: manifest.sourceDigest,
      reconciledAfterDisconnect: true,
      actionKind,
    });
  }
}

export async function unlockCrossHostWorkspaceOnHost(
  params: {
    readonly hostId: string;
    readonly workspaceId: string;
    readonly actorMemberId?: string | null;
    readonly reason?: string | null;
  },
  deps: CrossHostOrchestratorDeps = {},
): Promise<TeamCollabHandoffCrossHostUnlockOutput> {
  const getHostEntry = deps.getHostEntry ?? getTeamCollabHostEntry;
  const refreshHost = deps.refreshHost ?? refreshHostSnapshot;
  const applyOptimisticMigratedTo =
    deps.setOptimisticMigratedTo ?? setOptimisticCrossHostMigratedTo;
  const applyLiveOwner = deps.setLiveOwner ?? setLiveWorkspaceOwner;

  const entry = getHostEntry(params.hostId);
  if (!entry?.unlockCrossHostWorkspace) {
    return {
      ok: false,
      workspaceId: params.workspaceId,
      unlocked: false,
      previousMigratedTo: null,
      errorCode: "unsupported_remote_plugin",
      message: `Host ${params.hostId} does not support cross-host unlock`,
    };
  }

  const res = await entry.unlockCrossHostWorkspace({
    workspaceId: params.workspaceId,
    actorMemberId: params.actorMemberId ?? null,
    reason: params.reason ?? null,
  });

  if (res.ok && res.unlocked) {
    applyOptimisticMigratedTo(params.hostId, params.workspaceId, null);
    const prevLive = getLiveWorkspaceRecord(params.workspaceId);
    applyLiveOwner(params.workspaceId, prevLive?.owner ?? null, {
      pendingTeam: prevLive?.pendingTeam ?? null,
      migratedTo: null,
    });
    void refreshHost(params.hostId, [params.workspaceId]).catch(() => {});
  }

  return res;
}

export { probeHostCrossHost };
