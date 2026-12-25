import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
  CROSS_HOST_DEFAULT_MAX_ARCHIVE_BYTES,
  CROSS_HOST_LOCAL_REPO_MAX_ARCHIVE_BYTES,
  CROSS_HOST_PROTOCOL_VERSION,
  CrossHostErrorCodeSchema,
  TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_KIND,
  TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_VERSION,
  TEAM_COLLAB_COLOR_META_KEY,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_ICON_META_KEY,
  TEAM_COLLAB_LINEAGE_ID_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  TEAM_COLLAB_NOTE_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  decodeCrossHostChunkFrame,
  encodeCrossHostChunkFrame,
  normalizeTeamSlug,
  parseWorkspaceDispatchedBotMetadata,
  parseWorkspaceLineageId,
  parseWorkspaceMigratedToMetadata,
  sanitizeCrossHostCollaborationSummaryFields,
  sanitizeLineageId,
  sanitizeWorkspaceColorInput,
  sanitizeWorkspaceIconInput,
  sanitizeWorkspaceNoteInput,
  type CrossHostAgentCarryoverItem,
  type CrossHostAgentCarryoverPayload,
  type CrossHostAgentCarryoverTimelineData,
  type CrossHostAgentTimelineTailItem,
  type CrossHostArchiveManifest,
  type CrossHostBranchPlan,
  type CrossHostErrorCode,
  type CrossHostGitFingerprint,
  type CrossHostImportResult,
  type CrossHostJobKind,
  type CrossHostJobStatus,
  type CrossHostTransferResult,
  type HandoffActionKind,
  type HandoffAnnotation,
  type HandoffBlockedRunningAgent,
  type HandoffEvent,
  type MigratedToMetadata,
  type PendingTeamMetadata,
  type TeamCollabHandoffCrossHostArchiveChunkPullBinInput,
  type TeamCollabHandoffCrossHostArchiveChunkPullInput,
  type TeamCollabHandoffCrossHostArchiveChunkPullOutput,
  type TeamCollabHandoffCrossHostArchiveChunkStageInput,
  type TeamCollabHandoffCrossHostArchiveChunkStageOutput,
  type TeamCollabHandoffCrossHostCommitSourceInput,
  type TeamCollabHandoffCrossHostCommitSourceOutput,
  type TeamCollabHandoffCrossHostExportStartInput,
  type TeamCollabHandoffCrossHostExportStartOutput,
  type TeamCollabHandoffCrossHostImportStartInput,
  type TeamCollabHandoffCrossHostImportStartOutput,
  type TeamCollabHandoffCrossHostJobStatusInput,
  type TeamCollabHandoffCrossHostJobStatusOutput,
  type TeamCollabHandoffCrossHostPreflightInput,
  type TeamCollabHandoffCrossHostPreflightOutput,
  type TeamCollabHandoffCrossHostProbeInput,
  type TeamCollabHandoffCrossHostProbeOutput,
  type TeamCollabHandoffCrossHostStatusInput,
  type TeamCollabHandoffCrossHostStatusOutput,
  type TeamCollabHandoffCrossHostTransferStartInput,
  type TeamCollabHandoffCrossHostTransferStartOutput,
  type TeamCollabHandoffCrossHostUnlockInput,
  type TeamCollabHandoffCrossHostUnlockOutput,
  type TeamCollabPolicies,
  type TeamMemberProfile,
  type WorkspaceHandoffBrief,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import {
  archiveWorkspaceWithOptions,
  verifyWorkspaceArchiveResult,
} from "../shared/batch-archive.js";
import { extractAgentHarnessSnapshot } from "../shared/flow-board-model.js";
import {
  extractMessageText,
  readTimelineEntries,
  redactSecrets,
  unwrapTimelineItem,
} from "../shared/turn-classifier.js";
import type { AttributionGuard } from "./attribution-guard.js";
import {
  applyGitPackageToWorktree,
  captureWorktreeRollbackBaseline,
  cloneAndPrepareTargetRepo,
  collectBranchChangedFiles,
  collectTargetRepoRefs,
  exportGitPackageToDir,
  importBundleRefsToRepo,
  inspectGitEligibilityAndFingerprint,
  inspectWorkingTreeDigest,
  matchTargetProjects,
  planTargetBranchLanding,
  resolveProjectLockKey,
  rollbackGitLanding,
  rollbackReusedWorktree,
  safeRealpath,
  type CandidateWorkspaceForLanding,
} from "./cross-host-git.js";
import { syncHandoffFileMirror } from "./handoff-file-mirror.js";
import { ensurePrivateDir, type SecretStore } from "./secret-store.js";
import type { TriageMonitor } from "./triage-monitor.js";
import type { LatestTurnSummaryRecord, UsageLedger } from "./usage-ledger.js";
import {
  inspectWorkspaceSnapshotById,
  type WorkspaceSnapshotLookupResult,
} from "./workspace-snapshot.js";

type PaseoApiType = PluginHandlerContext["paseo"];

type PluginRpcInvoker = (pluginId: string, method: string, payload?: unknown) => Promise<unknown>;

const DAEMON_DIRECT_UNSUPPORTED_MESSAGE =
  "Target host client does not expose plugins.invoke; daemon-direct transfer is unavailable on this Paseo host.";

/**
 * Runtime duck-type check for `api.plugins.invoke` so the plugin compiles and runs
 * cleanly against standard upstream Paseo (where `PaseoApi` does not expose `plugins.invoke`).
 */
export function getPluginRpcInvoker(api: unknown): PluginRpcInvoker | null {
  if (!api || typeof api !== "object") {
    return null;
  }
  const plugins = (api as { plugins?: unknown }).plugins;
  if (!plugins || typeof plugins !== "object") {
    return null;
  }
  const invoke = (plugins as { invoke?: unknown }).invoke;
  if (typeof invoke !== "function") {
    return null;
  }
  return (pluginId: string, method: string, payload?: unknown) =>
    (invoke as PluginRpcInvoker).call(plugins, pluginId, method, payload);
}

const DEFAULT_TMP_TTL_MS = 10 * 60_000;
const TMP_CLEANUP_THROTTLE_MS = 60_000;
const DEFAULT_JOB_POLL_INTERVAL_MS = 100;
const MAX_IN_MEMORY_JOBS = 200;
const MAX_TRANSFER_POLL_ATTEMPTS = 1200;
const MAX_RECONCILE_POLL_ATTEMPTS = 600;
const MAX_TRANSIENT_RECONCILE_ERRORS = 5;
const MAX_CARRYOVER_AGENTS = 6;
const MAX_CARRYOVER_TURNS_PER_AGENT = 4;
const MAX_TIMELINE_TAIL_ITEMS = 8;
const MAX_TIMELINE_TEXT_CHARS = 800;
const TIMELINE_REFETCH_TIMEOUT_MS = 2_000;
const PROVIDER_READY_TIMEOUT_MS = 2_000;
const MAX_TIMELINE_CARD_DATA_BYTES = 56 * 1024;
const AGENT_LIST_PAGE_LIMIT = 200;
const MAX_AGENT_LIST_PAGES = 20;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

interface ActiveAgentSnapshot {
  id: string;
  workspaceId?: string | null;
  cwd?: string | null;
  title?: string | null;
  status?: string | null;
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  currentModeId?: string | null;
  lastActivityAt?: string | null;
  parentAgentId?: string | null;
  labels?: Record<string, string>;
  metadata?: unknown;
  activeTurn?: unknown;
  pendingPermissions?: readonly unknown[] | null;
}

interface JobRecord {
  jobId: string;
  kind: CrossHostJobKind;
  status: CrossHostJobStatus;
  phase: string | null;
  progress: number | null;
  transferId: string | null;
  exportId: string | null;
  manifest: CrossHostArchiveManifest | null;
  agentCarryover?: CrossHostAgentCarryoverPayload;
  importResult: CrossHostImportResult | null;
  transferResult: CrossHostTransferResult | null;
  errorCode: CrossHostErrorCode | null;
  message: string | null;
  updatedAt: string;
}

interface ExportArchiveRecord {
  exportId: string;
  transferId: string;
  exportDir: string;
  archivePath: string | null;
  manifest: CrossHostArchiveManifest;
  agentCarryover?: CrossHostAgentCarryoverPayload;
  createdAtMs: number;
}

interface StagedTransferRecord {
  transferId: string;
  dir: string;
  chunksDir: string;
  totalChunks: number;
  receivedIndices: Set<number>;
  expectedArchiveSha256: string | null;
  expectedArchiveSizeBytes: number | null;
  updatedAtMs: number;
}

export interface CrossHostIdentity {
  hostId: string;
  hostLabel: string;
  connectedHostIds: string[];
}

export interface CrossHostHandoffCoordinatorOptions {
  secretStore: SecretStore;
  usageLedger: UsageLedger;
  attributionGuard: AttributionGuard;
  triageMonitor: TriageMonitor;
  getPolicies: () => TeamCollabPolicies;
  getRosterMembers: () => readonly TeamMemberProfile[];
  resolveHostIdentity: (paseo?: PaseoApiType | null) => Promise<CrossHostIdentity>;
  onWorkspaceMutated?: () => void;
  pluginId?: string;
  tmpTtlMs?: number;
  jobPollIntervalMs?: number;
  now?: () => number;
}

interface RawWorkspaceSnapshot {
  id: string;
  projectId?: string | null;
  projectKind?: string | null;
  workspaceKind?: string | null;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  name?: string | null;
  title?: string | null;
  branch?: string | null;
  archivingAt?: string | null;
  background?: boolean;
  metadata?: unknown;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isAmbiguousConnectionError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const rec = err as {
    name?: unknown;
    code?: unknown;
    outcome?: unknown;
    message?: unknown;
  };
  if (rec.code === "DAEMON_CONNECTION_LOST" || rec.code === "DAEMON_REQUEST_TIMEOUT") {
    return true;
  }
  if (rec.name === "DaemonConnectionError") {
    return true;
  }
  if (rec.outcome === "unknown") {
    return true;
  }
  if (
    typeof rec.message === "string" &&
    /DAEMON_CONNECTION_LOST|connection lost/i.test(rec.message)
  ) {
    return true;
  }
  return false;
}

function isBinaryUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const msg = String((err as { message?: unknown }).message ?? "");
  return /unknown rpc|not found|binary|Uint8Array|unsupported/i.test(msg);
}

function deriveRepoSlugFromFingerprint(fp: CrossHostGitFingerprint): string {
  const firstRemote = fp.normalizedRemoteUrls[0] ?? "";
  if (firstRemote) {
    const seg = firstRemote.split("/").filter(Boolean).pop();
    if (seg) {
      const sanitized = seg.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
      if (sanitized) return sanitized;
    }
  }
  return "handoff-repo";
}

function computeCommonParentDir(paths: readonly string[]): string {
  if (paths.length === 0) {
    return path.join(os.homedir(), "projects");
  }
  const counts = new Map<string, number>();
  for (const raw of paths) {
    const parent = path.dirname(path.resolve(raw));
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best = path.dirname(path.resolve(paths[0]));
  let bestCount = -1;
  for (const [dir, count] of counts.entries()) {
    if (count > bestCount) {
      best = dir;
      bestCount = count;
    }
  }
  return best;
}

function hasPathConflict(candidatePath: string): boolean {
  if (!fs.existsSync(candidatePath)) {
    return false;
  }
  try {
    const stat = fs.statSync(candidatePath);
    if (!stat.isDirectory()) {
      return true;
    }
    return fs.readdirSync(candidatePath).length > 0;
  } catch {
    return true;
  }
}

function readChunkSlice(filePath: string, offset: number, length: number): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const readBytes = fs.readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
      if (readBytes <= 0) break;
      totalRead += readBytes;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    fs.closeSync(fd);
  }
}

/** Coordinates cross-host workspace export, chunk staging, target landing, reconciliation, and unlock flows. */
export class CrossHostHandoffCoordinator {
  private readonly secretStore: SecretStore;
  private readonly usageLedger: UsageLedger;
  private readonly attributionGuard: AttributionGuard;
  private readonly triageMonitor: TriageMonitor;
  private readonly getPolicies: () => TeamCollabPolicies;
  private readonly getRosterMembers: () => readonly TeamMemberProfile[];
  private readonly resolveHostIdentity: (paseo?: PaseoApiType | null) => Promise<CrossHostIdentity>;
  private readonly onWorkspaceMutated?: () => void;
  private readonly pluginId: string;
  private readonly tmpTtlMs: number;
  private readonly jobPollIntervalMs: number;
  private readonly now: () => number;

  readonly tmpRoot: string;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly activeImportJobByTransferId = new Map<string, string>();
  private readonly exportsById = new Map<string, ExportArchiveRecord>();
  private readonly stagedTransfers = new Map<string, StagedTransferRecord>();
  private lastTmpCleanupAtMs = 0;

  constructor(options: CrossHostHandoffCoordinatorOptions) {
    this.secretStore = options.secretStore;
    this.usageLedger = options.usageLedger;
    this.attributionGuard = options.attributionGuard;
    this.triageMonitor = options.triageMonitor;
    this.getPolicies = options.getPolicies;
    this.getRosterMembers = options.getRosterMembers;
    this.resolveHostIdentity = options.resolveHostIdentity;
    this.onWorkspaceMutated = options.onWorkspaceMutated;
    this.pluginId = options.pluginId ?? "team-collab";
    this.tmpTtlMs = options.tmpTtlMs ?? DEFAULT_TMP_TTL_MS;
    this.jobPollIntervalMs = options.jobPollIntervalMs ?? DEFAULT_JOB_POLL_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());

    this.tmpRoot = path.join(this.secretStore.dataDir, "tmp");
    ensurePrivateDir(this.tmpRoot);
    this.cleanupExpiredTmpEntries();
  }

  private cleanupExpiredTmpEntriesIfNeeded(): void {
    const nowMs = this.now();
    const throttleMs = Math.min(TMP_CLEANUP_THROTTLE_MS, Math.max(0, this.tmpTtlMs));
    if (nowMs - this.lastTmpCleanupAtMs < throttleMs) {
      return;
    }
    this.cleanupExpiredTmpEntries();
  }

  /** Removes expired temp directories/files older than `tmpTtlMs` (default 10 minutes) and evicts in-memory records. */
  cleanupExpiredTmpEntries(): void {
    const nowMs = this.now();
    this.lastTmpCleanupAtMs = nowMs;
    const cutoffMs = nowMs - this.tmpTtlMs;
    const sweepDir = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        try {
          const stat = fs.lstatSync(fullPath);
          if (stat.isDirectory() && (entry.name === "exports" || entry.name === "transfers")) {
            sweepDir(fullPath);
            continue;
          }
          if (stat.mtimeMs < cutoffMs) {
            const isActiveTransferDir =
              path.basename(dir) === "transfers" &&
              (this.activeImportJobByTransferId.has(entry.name) ||
                (this.stagedTransfers.get(entry.name)?.updatedAtMs ?? 0) >= cutoffMs);
            if (!isActiveTransferDir) {
              fs.rmSync(fullPath, { recursive: true, force: true });
            }
          }
        } catch {
          // Ignore individual cleanup errors
        }
      }
    };
    sweepDir(this.tmpRoot);

    for (const [exportId, rec] of this.exportsById.entries()) {
      if (rec.createdAtMs < cutoffMs) {
        fs.rmSync(rec.exportDir, { recursive: true, force: true });
        this.exportsById.delete(exportId);
      }
    }
    for (const [transferId, staged] of this.stagedTransfers.entries()) {
      if (staged.updatedAtMs < cutoffMs && !this.activeImportJobByTransferId.has(transferId)) {
        fs.rmSync(staged.dir, { recursive: true, force: true });
        this.stagedTransfers.delete(transferId);
      }
    }
  }

  private createJob(params: {
    kind: CrossHostJobKind;
    transferId?: string | null;
    exportId?: string | null;
    phase?: string | null;
  }): JobRecord {
    if (this.jobs.size >= MAX_IN_MEMORY_JOBS) {
      for (const [key, val] of this.jobs.entries()) {
        if (val.status === "succeeded" || val.status === "failed") {
          this.jobs.delete(key);
          if (this.jobs.size < MAX_IN_MEMORY_JOBS) break;
        }
      }
    }
    const jobId = `job_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const record: JobRecord = {
      jobId,
      kind: params.kind,
      status: "queued",
      phase: params.phase ?? "queued",
      progress: 0,
      transferId: params.transferId ?? null,
      exportId: params.exportId ?? null,
      manifest: null,
      importResult: null,
      transferResult: null,
      errorCode: null,
      message: null,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.jobs.set(jobId, record);
    return record;
  }

  private updateJob(jobId: string, patch: Partial<Omit<JobRecord, "jobId" | "kind">>): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    Object.assign(job, patch, { updatedAt: new Date(this.now()).toISOString() });
  }

  private inspectWorkspaceSnapshot(
    workspaceId: string,
    paseo: PaseoApiType | null | undefined,
  ): Promise<WorkspaceSnapshotLookupResult<RawWorkspaceSnapshot>> {
    return inspectWorkspaceSnapshotById<RawWorkspaceSnapshot>(
      workspaceId,
      paseo as Parameters<typeof inspectWorkspaceSnapshotById<RawWorkspaceSnapshot>>[1],
    );
  }

  private async fetchWorkspaceSnapshot(
    workspaceId: string,
    paseo: PaseoApiType | null | undefined,
  ): Promise<RawWorkspaceSnapshot | null> {
    const lookup = await this.inspectWorkspaceSnapshot(workspaceId, paseo);
    return lookup.status === "found" ? lookup.snapshot : null;
  }

  private async listAllWorkspaces(
    paseo: PaseoApiType | null | undefined,
  ): Promise<RawWorkspaceSnapshot[]> {
    const workspacesApi = paseo?.workspaces;
    const listFn = workspacesApi?.list;
    if (!workspacesApi || typeof listFn !== "function") {
      return [];
    }
    const merged: RawWorkspaceSnapshot[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      const res = (await listFn
        .call(workspacesApi, { page: cursor ? { limit: 200, cursor } : { limit: 200 } })
        .catch(() => null)) as {
        entries?: RawWorkspaceSnapshot[];
        pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
      } | null;
      for (const ws of res?.entries ?? []) {
        if (!ws || typeof ws.id !== "string" || seenIds.has(ws.id)) continue;
        seenIds.add(ws.id);
        merged.push(ws);
      }
      const hasMore = res?.pageInfo?.hasMore === true;
      const nextCursor =
        typeof res?.pageInfo?.nextCursor === "string" && res.pageInfo.nextCursor.length > 0
          ? res.pageInfo.nextCursor
          : undefined;
      if (!hasMore || !nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return merged;
  }

  private async listActiveAgents(
    paseo: PaseoApiType | null | undefined,
  ): Promise<ActiveAgentSnapshot[]> {
    if (!paseo?.agents?.list) {
      return [];
    }
    const listAgents = paseo.agents.list as unknown as (opts?: {
      limit?: number;
      cursor?: string;
    }) => Promise<{
      entries?: Array<{ agent?: Record<string, unknown> } | Record<string, unknown>>;
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null } | null;
    } | null>;
    const out: ActiveAgentSnapshot[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_AGENT_LIST_PAGES; page += 1) {
      const res = await listAgents(
        cursor ? { limit: AGENT_LIST_PAGE_LIMIT, cursor } : { limit: AGENT_LIST_PAGE_LIMIT },
      ).catch(() => null);
      if (!res) break;
      for (const rawEntry of res.entries ?? []) {
        if (!rawEntry || typeof rawEntry !== "object") continue;
        const ag =
          "agent" in rawEntry && rawEntry.agent
            ? (rawEntry.agent as Record<string, unknown>)
            : (rawEntry as Record<string, unknown>);
        if (!ag || typeof ag.id !== "string" || ag.archivedAt || ag.background) continue;
        const runtimeInfo =
          ag.runtimeInfo && typeof ag.runtimeInfo === "object"
            ? (ag.runtimeInfo as Record<string, unknown>)
            : null;
        const rawLabels =
          ag.labels && typeof ag.labels === "object" && !Array.isArray(ag.labels)
            ? (ag.labels as Record<string, unknown>)
            : null;
        const labels: Record<string, string> = {};
        if (rawLabels) {
          for (const [k, v] of Object.entries(rawLabels)) {
            if (typeof v === "string") labels[k] = v;
          }
        }
        const parentFromField = typeof ag.parentAgentId === "string" ? ag.parentAgentId.trim() : "";
        const parentFromLabel = labels["paseo.parent-agent-id"]?.trim() ?? "";
        const pickStr = (primary: unknown, fallback: unknown): string | null => {
          if (typeof primary === "string") return primary;
          if (typeof fallback === "string") return fallback;
          return null;
        };
        out.push({
          id: ag.id,
          workspaceId: typeof ag.workspaceId === "string" ? ag.workspaceId : null,
          cwd: typeof ag.cwd === "string" ? ag.cwd : null,
          title: typeof ag.title === "string" ? ag.title : null,
          status: typeof ag.status === "string" ? ag.status : null,
          provider: pickStr(ag.provider, runtimeInfo?.provider),
          model: pickStr(ag.model, runtimeInfo?.model),
          thinkingOptionId: pickStr(ag.thinkingOptionId, runtimeInfo?.thinkingOptionId),
          currentModeId: pickStr(ag.currentModeId, runtimeInfo?.modeId),
          lastActivityAt: pickStr(ag.lastActivityAt, ag.updatedAt),
          parentAgentId: parentFromField || parentFromLabel || null,
          labels,
          metadata: ag.metadata,
          activeTurn: ag.activeTurn ?? null,
          pendingPermissions: Array.isArray(ag.pendingPermissions) ? ag.pendingPermissions : null,
        });
      }
      const hasMore = Boolean(res.pageInfo?.hasMore);
      const nextCursor =
        typeof res.pageInfo?.nextCursor === "string" && res.pageInfo.nextCursor.length > 0
          ? res.pageInfo.nextCursor
          : undefined;
      if (!hasMore || !nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return out;
  }

  private sanitizeCarryoverLabels(labels?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    if (!labels) return out;
    for (const [key, value] of Object.entries(labels)) {
      if (
        key.startsWith("paseo.open-agent-tab.") ||
        key === "paseo.parent-agent-id" ||
        key === "paseo.harness-leaf"
      ) {
        continue;
      }
      out[key] = value;
    }
    return out;
  }

  private async extractLiveTimelineTail(
    agentId: string,
    status: string | null | undefined,
    paseo: PaseoApiType | null | undefined,
  ): Promise<CrossHostAgentTimelineTailItem[]> {
    // Critical invariant: NEVER call timeline.refetch on closed agents (would wake provider session).
    if (!status || status === "closed" || !paseo?.agents?.ref) {
      return [];
    }
    try {
      const handle = paseo.agents.ref(agentId) as unknown as {
        timeline?: {
          refetch?: (opts: {
            direction: "tail";
            limit: number;
            wholeTurns: boolean;
          }) => Promise<unknown>;
        };
      };
      if (typeof handle?.timeline?.refetch !== "function") {
        return [];
      }
      const page = await withTimeout(
        handle.timeline.refetch({ direction: "tail", limit: 12, wholeTurns: true }),
        TIMELINE_REFETCH_TIMEOUT_MS,
        null,
      );
      const rawEntries = readTimelineEntries(page);
      const collected: CrossHostAgentTimelineTailItem[] = [];
      for (const entry of rawEntries) {
        const item = unwrapTimelineItem(entry);
        const type = item.type;
        let role: "user" | "assistant" | "system" | null = null;
        if (type === "user_message") role = "user";
        else if (type === "assistant_message") role = "assistant";
        else if (type === "system_message") role = "system";
        if (!role) continue;
        const rawText = extractMessageText(item);
        if (!rawText) continue;
        const redacted = redactSecrets(rawText).replace(/\s+/g, " ").trim();
        if (!redacted) continue;
        const chars = Array.from(redacted);
        const text =
          chars.length <= MAX_TIMELINE_TEXT_CHARS
            ? redacted
            : `${chars.slice(0, MAX_TIMELINE_TEXT_CHARS).join("")}…`;
        let ts: string | undefined;
        if (typeof entry.timestamp === "string") {
          ts = entry.timestamp;
        } else if (typeof item.timestamp === "string") {
          ts = item.timestamp;
        }
        collected.push({
          role,
          text,
          ...(ts ? { timestamp: ts } : {}),
        });
      }
      return collected.slice(-MAX_TIMELINE_TAIL_ITEMS);
    } catch {
      return [];
    }
  }

  private async buildWorkspaceAgentCarryover(params: {
    workspaceId: string;
    workspaceDir: string;
    paseo: PaseoApiType | null | undefined;
    includeHistory: boolean;
    preloadedAgents?: readonly ActiveAgentSnapshot[];
  }): Promise<CrossHostAgentCarryoverPayload> {
    const allAgents = params.preloadedAgents ?? (await this.listActiveAgents(params.paseo));
    const normWsDir = params.workspaceDir ? safeRealpath(params.workspaceDir) : "";
    const wsAgents = allAgents.filter(
      (ag) =>
        ag.workspaceId === params.workspaceId ||
        (!ag.workspaceId && normWsDir && ag.cwd && safeRealpath(ag.cwd) === normWsDir),
    );
    const topLevel = wsAgents.filter((ag) => !ag.parentAgentId);
    const selected = (topLevel.length > 0 ? topLevel : wsAgents)
      .filter((ag) => typeof ag.provider === "string" && ag.provider.trim().length > 0)
      .sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""))
      .slice(0, MAX_CARRYOVER_AGENTS);

    if (selected.length === 0) {
      return { primaryAgentId: null, agents: [] };
    }

    const turnsByAgent = params.includeHistory
      ? this.usageLedger.listRecentTurnsByAgentIds(
          selected.map((ag) => ag.id),
          MAX_CARRYOVER_TURNS_PER_AGENT,
        )
      : new Map();

    const items: CrossHostAgentCarryoverItem[] = await Promise.all(
      selected.map(async (ag) => {
        const harness = extractAgentHarnessSnapshot({ metadata: ag.metadata });
        const labels = this.sanitizeCarryoverLabels(ag.labels);
        if (harness?.role && !labels.role) {
          labels.role = harness.role;
        }
        const turns = (turnsByAgent.get(ag.id) ?? []).map((t: LatestTurnSummaryRecord) => ({
          timestamp: t.timestamp,
          promptPreview: t.promptPreview ? redactSecrets(t.promptPreview) : null,
          resultSummary: t.resultSummary ? redactSecrets(t.resultSummary) : null,
          changedFiles: Array.isArray(t.changedFiles?.files) ? [...t.changedFiles.files] : [],
          stopKind: t.stopKind ?? null,
          toolCallCount: t.toolCallCount ?? 0,
          prUrl: t.prUrl ?? null,
        }));
        const timelineTail = params.includeHistory
          ? await this.extractLiveTimelineTail(ag.id, ag.status, params.paseo)
          : [];

        return {
          sourceAgentId: ag.id,
          provider: ag.provider!.trim(),
          model: ag.model ?? null,
          thinkingOptionId: ag.thinkingOptionId ?? null,
          modeId: ag.currentModeId ?? null,
          title: ag.title ?? null,
          status: ag.status ?? null,
          lastActivityAt: ag.lastActivityAt ?? null,
          parentAgentId: ag.parentAgentId ?? null,
          labels,
          agentHarness: harness
            ? {
                role: harness.role,
                phase: harness.phase,
                currentTier: harness.currentTier,
              }
            : null,
          recentTurns: turns,
          timelineTail,
        };
      }),
    );

    return {
      primaryAgentId: items[0]?.sourceAgentId ?? null,
      agents: items,
    };
  }

  private async listGitProjects(
    paseo: PaseoApiType | null | undefined,
  ): Promise<
    Array<{ projectId: string; projectName: string; rootPath: string; projectKind: string }>
  > {
    if (!paseo?.projects?.list) {
      return [];
    }
    const res = (await paseo.projects.list().catch(() => null)) as {
      projects?: Array<{
        projectId?: string;
        projectDisplayName?: string;
        projectCustomName?: string | null;
        projectRootPath?: string;
        projectKind?: string;
      }>;
      entries?: Array<{
        projectId?: string;
        projectDisplayName?: string;
        projectCustomName?: string | null;
        projectRootPath?: string;
        projectKind?: string;
      }>;
    } | null;
    const rawList = res?.projects ?? res?.entries ?? [];
    const out: Array<{
      projectId: string;
      projectName: string;
      rootPath: string;
      projectKind: string;
    }> = [];
    for (const item of rawList) {
      if (!item || typeof item.projectId !== "string" || typeof item.projectRootPath !== "string") {
        continue;
      }
      if (item.projectKind !== "git") {
        continue;
      }
      out.push({
        projectId: item.projectId,
        projectName: item.projectCustomName?.trim() || item.projectDisplayName || item.projectId,
        rootPath: item.projectRootPath,
        projectKind: item.projectKind,
      });
    }
    return out;
  }

  private async listWorkspaceTerminals(
    paseo: PaseoApiType | null | undefined,
    workspaceId?: string,
  ): Promise<Array<{ id: string; workspaceId: string }>> {
    if (!paseo?.terminals?.list) {
      return [];
    }
    const res = (await paseo.terminals
      .list(workspaceId ? { workspaceId } : undefined)
      .catch(() => null)) as {
      entries?: Array<{ id?: string; workspaceId?: string }>;
    } | null;
    return (res?.entries ?? []).filter((t): t is { id: string; workspaceId: string } =>
      Boolean(t && typeof t.id === "string" && typeof t.workspaceId === "string"),
    );
  }

  private async buildLandingCandidates(
    paseo: PaseoApiType | null | undefined,
  ): Promise<CandidateWorkspaceForLanding[]> {
    const [workspaces, agents, terminals] = await Promise.all([
      this.listAllWorkspaces(paseo),
      this.listActiveAgents(paseo),
      this.listWorkspaceTerminals(paseo),
    ]);
    const activeAgentWsIds = new Set<string>();
    for (const ag of agents) {
      const isBlocking =
        ag.status === "running" ||
        ag.status === "error" ||
        Boolean(ag.activeTurn) ||
        (Array.isArray(ag.pendingPermissions) && ag.pendingPermissions.length > 0);
      if (isBlocking && ag.workspaceId) {
        activeAgentWsIds.add(ag.workspaceId);
      }
    }
    const terminalWsIds = new Set(terminals.map((t) => t.workspaceId));

    return workspaces.map((ws) => ({
      workspaceId: ws.id,
      workspaceDirectory: ws.workspaceDirectory ?? ws.projectRootPath ?? null,
      branch: ws.branch ?? null,
      archivingAt: ws.archivingAt ?? null,
      metadata: ws.metadata,
      hasActiveAgents: activeAgentWsIds.has(ws.id),
      hasActiveTerminals: terminalWsIds.has(ws.id),
    }));
  }

  private findRunningAgentsForWorkspace(
    workspaceId: string,
    workspaceDir: string,
    agents: Awaited<ReturnType<CrossHostHandoffCoordinator["listActiveAgents"]>>,
  ): HandoffBlockedRunningAgent[] {
    const normWsDir = workspaceDir ? safeRealpath(workspaceDir) : "";
    const out: HandoffBlockedRunningAgent[] = [];
    for (const ag of agents) {
      const isSameWs =
        ag.workspaceId === workspaceId ||
        (!ag.workspaceId && normWsDir && ag.cwd && safeRealpath(ag.cwd) === normWsDir);
      if (!isSameWs) continue;
      if (ag.status === "running" || Boolean(ag.activeTurn)) {
        out.push({ agentId: ag.id, title: ag.title ?? null });
      }
    }
    return out;
  }

  /** Collects the latest source workspace outcome, changed files, PR URL, and blocker state for cross-host mirror fidelity. */
  private async collectWorkspaceSummarySnapshot(params: {
    workspaceId: string;
    workspaceDir: string | null | undefined;
    snap: RawWorkspaceSnapshot | null;
    events: readonly HandoffEvent[];
    annotations: readonly HandoffAnnotation[];
    dirtyFiles?: readonly string[];
  }): Promise<{
    brief: WorkspaceHandoffBrief | null;
    resultSummary: string | null;
    changedFiles: string[];
    prUrl: string | null;
    blockingSummary: string | null;
    openActionRequiredCount: number;
  }> {
    const { workspaceId, workspaceDir, snap, events, annotations } = params;
    const latestEvent = events[0] ?? null;

    let brief: WorkspaceHandoffBrief | null = null;
    if (typeof this.triageMonitor?.buildWorkspaceHandoffBriefs === "function") {
      try {
        const record = snap
          ? {
              id: snap.id,
              workspaceDirectory: snap.workspaceDirectory ?? workspaceDir ?? null,
              projectRootPath: snap.projectRootPath ?? workspaceDir ?? null,
              branch: snap.branch ?? null,
              metadata: snap.metadata,
            }
          : {
              id: workspaceId,
              workspaceDirectory: workspaceDir ?? null,
              projectRootPath: workspaceDir ?? null,
              metadata: undefined,
            };
        const briefs = await this.triageMonitor.buildWorkspaceHandoffBriefs([record]);
        brief = briefs[0] ?? null;
      } catch {
        brief = null;
      }
    }

    const latestTurn =
      typeof this.usageLedger?.getLatestTurnByWorkspaceIds === "function"
        ? (this.usageLedger.getLatestTurnByWorkspaceIds([workspaceId]).get(workspaceId) ?? null)
        : null;

    let dirtyFiles = params.dirtyFiles ? [...params.dirtyFiles] : [];
    if (!params.dirtyFiles && workspaceDir) {
      const digest = await inspectWorkingTreeDigest(workspaceDir).catch(() => null);
      if (digest?.ok) {
        dirtyFiles = digest.dirtyFiles;
      }
    }

    const branchChangedFiles = workspaceDir
      ? await collectBranchChangedFiles(workspaceDir).catch(() => [] as string[])
      : [];

    const changedFileSet = new Set<string>();
    for (const f of dirtyFiles) {
      if (f.trim()) changedFileSet.add(f.trim());
    }
    for (const f of branchChangedFiles) {
      if (f.trim()) changedFileSet.add(f.trim());
    }
    for (const f of latestTurn?.changedFiles?.files ?? []) {
      if (f.trim()) changedFileSet.add(f.trim());
    }
    for (const f of brief?.changedFiles?.files ?? []) {
      if (f.trim()) changedFileSet.add(f.trim());
    }
    for (const f of latestEvent?.changedFiles ?? []) {
      if (f.trim()) changedFileSet.add(f.trim());
    }
    for (const ann of annotations) {
      if (ann.anchorType === "file" && ann.anchorKey.trim()) {
        changedFileSet.add(ann.anchorKey.trim());
      }
    }

    const openActionRequiredCount = annotations.filter(
      (a) => a.status === "open" && a.kind === "action_required",
    ).length;

    const sanitized = sanitizeCrossHostCollaborationSummaryFields({
      resultSummary:
        brief?.resultSummary ??
        latestTurn?.resultSummary ??
        latestEvent?.resultSummarySnapshot ??
        null,
      changedFiles: Array.from(changedFileSet),
      prUrl: brief?.prUrl ?? latestTurn?.prUrl ?? latestEvent?.prUrl ?? null,
      blockingSummary: brief?.blockingSummary ?? null,
    });

    return {
      brief,
      resultSummary: sanitized.resultSummary ?? null,
      changedFiles: sanitized.changedFiles ?? [],
      prUrl: sanitized.prUrl ?? null,
      blockingSummary: sanitized.blockingSummary ?? null,
      openActionRequiredCount,
    };
  }

  private async interruptWorkspaceAgents(
    runningAgents: readonly HandoffBlockedRunningAgent[],
    paseo: PaseoApiType,
  ): Promise<void> {
    if (runningAgents.length === 0 || !paseo?.agents?.ref) return;
    await Promise.allSettled(
      runningAgents.map(async ({ agentId }) => {
        const ref = paseo.agents.ref(agentId) as unknown as {
          stop?: () => Promise<unknown>;
          cancel?: () => Promise<unknown>;
        };
        if (typeof ref.stop === "function") await ref.stop();
        else if (typeof ref.cancel === "function") await ref.cancel();
      }),
    );
    const deadline = Date.now() + 5_000;
    const pending = new Set(runningAgents.map((a) => a.agentId));
    while (pending.size > 0 && Date.now() < deadline) {
      for (const id of Array.from(pending)) {
        const ref = paseo.agents.ref(id) as unknown as {
          refresh?: () => Promise<{ agent?: { status?: string; activeTurn?: unknown } } | null>;
          current?: () => { status?: string; activeTurn?: unknown } | null;
        };
        const snap = (await ref.refresh?.().catch(() => null))?.agent ?? ref.current?.() ?? null;
        if (!snap || (snap.status !== "running" && !snap.activeTurn)) {
          pending.delete(id);
        }
      }
      if (pending.size > 0) await sleep(50);
    }
  }

  // -------------------------------------------------------------------------
  // RPC 1: Probe
  // -------------------------------------------------------------------------
  async probe(
    input: TeamCollabHandoffCrossHostProbeInput,
    paseo: PaseoApiType,
  ): Promise<TeamCollabHandoffCrossHostProbeOutput> {
    const identity = await this.resolveHostIdentity(paseo);
    const supportsDaemonDirect =
      typeof paseo?.hosts?.client === "function" && getPluginRpcInvoker(paseo) !== null;
    const base: TeamCollabHandoffCrossHostProbeOutput = {
      ok: true,
      supported: true,
      protocolVersion: CROSS_HOST_PROTOCOL_VERSION,
      hostId: identity.hostId,
      hostLabel: identity.hostLabel,
      maxArchiveBytes: CROSS_HOST_DEFAULT_MAX_ARCHIVE_BYTES,
      maxLocalRepoArchiveBytes: CROSS_HOST_LOCAL_REPO_MAX_ARCHIVE_BYTES,
      chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
      supportsBinaryPayloads: true,
      supportsDaemonDirect,
      connectedHostIds: identity.connectedHostIds,
    };

    if (!input?.workspaceId) {
      return base;
    }

    const lookup = await this.inspectWorkspaceSnapshot(input.workspaceId, paseo);
    if (lookup.status !== "found") {
      return {
        ...base,
        ok: false,
        workspaceId: input.workspaceId,
        eligible: false,
        errorCode: lookup.status === "not_found" ? "workspace_not_found" : "transfer_failed",
        message:
          lookup.status === "not_found"
            ? `Workspace not found: ${input.workspaceId}`
            : lookup.message,
      };
    }
    const snap = lookup.snapshot;

    const lineageId = parseWorkspaceLineageId(snap.metadata);
    const migratedTo = parseWorkspaceMigratedToMetadata(snap.metadata);

    if (snap.projectKind && snap.projectKind !== "git") {
      return {
        ...base,
        ok: false,
        workspaceId: snap.id,
        eligible: false,
        isMainCheckout: snap.workspaceKind !== "worktree",
        errorCode: "not_git_repository",
        message: "Only Git projects are eligible for cross-host workspace handoff.",
        lineageId,
        migratedTo,
      };
    }

    const workspaceDir = snap.workspaceDirectory ?? snap.projectRootPath ?? null;
    const gitCheck = await inspectGitEligibilityAndFingerprint(workspaceDir);
    if (!gitCheck.ok) {
      return {
        ...base,
        ok: false,
        workspaceId: snap.id,
        eligible: false,
        isMainCheckout: snap.workspaceKind !== "worktree",
        errorCode: gitCheck.errorCode,
        message: gitCheck.message,
        lineageId,
        migratedTo,
      };
    }

    const digest = await inspectWorkingTreeDigest(workspaceDir!);
    const isMainCheckout =
      !gitCheck.isWorktree || (Boolean(snap.workspaceKind) && snap.workspaceKind !== "worktree");
    const carryover = await this.buildWorkspaceAgentCarryover({
      workspaceId: snap.id,
      workspaceDir: workspaceDir!,
      paseo,
      includeHistory: false,
    });
    const workspaceAgents = carryover.agents.map(
      ({ recentTurns: _turns, timelineTail: _tail, ...summary }) => summary,
    );

    return {
      ...base,
      ok: true,
      workspaceId: snap.id,
      eligible: true,
      isMainCheckout,
      errorCode: null,
      message: null,
      fingerprint: gitCheck.fingerprint,
      sourceDigest: digest.ok
        ? {
            sourceHeadSha: digest.sourceHeadSha,
            sourceBranch: digest.sourceBranch,
            workingTreeDigest: digest.workingTreeDigest,
            isDirty: digest.isDirty,
            dirtyFileCount: digest.dirtyFileCount,
            capturedAt: new Date(this.now()).toISOString(),
          }
        : null,
      lineageId,
      migratedTo,
      ...(workspaceAgents.length > 0 ? { workspaceAgents } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // RPC 2: Preflight
  // -------------------------------------------------------------------------
  async preflight(
    input: TeamCollabHandoffCrossHostPreflightInput,
    paseo: PaseoApiType,
  ): Promise<TeamCollabHandoffCrossHostPreflightOutput> {
    const gitProjects = await this.listGitProjects(paseo);
    const matchedProjects = await matchTargetProjects(input.sourceFingerprint, gitProjects);

    const roster = this.getRosterMembers()
      .filter((m) => m.enabled !== false)
      .map((m) => ({ ...m, teams: m.teams ?? [] }));
    const suggestedTargetMemberId =
      input.sourceMemberId && roster.some((m) => m.id === input.sourceMemberId)
        ? input.sourceMemberId
        : null;
    const teamSet = new Set<string>();
    for (const m of roster) {
      for (const rawTeam of m.teams ?? []) {
        const slug = normalizeTeamSlug(rawTeam);
        if (slug) teamSet.add(slug);
      }
    }
    const targetTeams = Array.from(teamSet).sort();

    const repoSlug = deriveRepoSlugFromFingerprint(input.sourceFingerprint);
    const suggestedParent =
      input.newProjectParentDir?.trim() ||
      computeCommonParentDir(gitProjects.map((p) => p.rootPath));
    const suggestedNewProjectPath = path.join(suggestedParent, repoSlug);
    const checkNewPath = input.newProjectPath?.trim() || suggestedNewProjectPath;
    const newProjectPathConflict = hasPathConflict(checkNewPath);

    if (input.targetProjectId) {
      const explicitMatch = matchedProjects.find((p) => p.projectId === input.targetProjectId);
      if (!explicitMatch) {
        return {
          ok: false,
          errorCode: "repo_mismatch",
          message: `Selected target project '${input.targetProjectId}' does not match source repository fingerprint.`,
          matchedProjects,
          recommendedProjectId: matchedProjects[0]?.projectId ?? null,
          suggestedNewProjectPath,
          newProjectPathConflict,
          branchPlan: null,
          targetKnownBranchShas: [],
          targetHeadSha: null,
          targetMembers: roster,
          suggestedTargetMemberId,
          targetTeams,
        };
      }
    }

    const recommendedProjectId = input.targetProjectId ?? matchedProjects[0]?.projectId ?? null;
    const selectedProject =
      !input.newProjectPath && recommendedProjectId
        ? (gitProjects.find((p) => p.projectId === recommendedProjectId) ?? null)
        : null;

    const requestedBranch =
      input.targetBranch?.trim() || input.sourceFingerprint.currentBranch || "handoff";

    let branchPlan: CrossHostBranchPlan | null = null;
    let targetKnownBranchShas: string[] = [];
    let targetHeadSha: string | null = null;
    if (selectedProject) {
      const candidates = await this.buildLandingCandidates(paseo);
      branchPlan = await planTargetBranchLanding({
        targetProjectRoot: selectedProject.rootPath,
        requestedBranch,
        sourceHeadSha: input.sourceFingerprint.headSha,
        lineageId: input.lineageId ?? null,
        transferId: `preflight_${this.now().toString(16)}`,
        existingWorkspaces: candidates,
      });
      const refsInfo = await collectTargetRepoRefs(selectedProject.rootPath, [
        input.sourceFingerprint.currentBranch,
        input.targetBranch?.trim(),
        branchPlan?.resolvedBranch,
      ]);
      targetKnownBranchShas = refsInfo.targetKnownBranchShas;
      targetHeadSha = refsInfo.targetHeadSha;
    } else if (input.newProjectPath) {
      branchPlan = await planTargetBranchLanding({
        targetProjectRoot: null,
        requestedBranch,
        sourceHeadSha: input.sourceFingerprint.headSha,
        lineageId: input.lineageId ?? null,
        transferId: `preflight_${this.now().toString(16)}`,
        existingWorkspaces: [],
      });
    }

    return {
      ok: true,
      errorCode: null,
      message: null,
      matchedProjects,
      recommendedProjectId,
      suggestedNewProjectPath,
      newProjectPathConflict,
      branchPlan,
      targetKnownBranchShas,
      targetHeadSha,
      targetMembers: roster,
      suggestedTargetMemberId,
      targetTeams,
    };
  }

  // -------------------------------------------------------------------------
  // RPC 3: Export Start (Async Job)
  // -------------------------------------------------------------------------
  async startExport(
    input: TeamCollabHandoffCrossHostExportStartInput,
    paseo: PaseoApiType,
  ): Promise<TeamCollabHandoffCrossHostExportStartOutput> {
    this.cleanupExpiredTmpEntriesIfNeeded();
    const transferId =
      input.transferId?.trim() || `xfr_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const lookup = await this.inspectWorkspaceSnapshot(input.workspaceId, paseo);
    if (lookup.status !== "found") {
      return {
        ok: false,
        jobId: null,
        exportId: null,
        transferId,
        errorCode: lookup.status === "not_found" ? "workspace_not_found" : "transfer_failed",
        message:
          lookup.status === "not_found"
            ? `Workspace not found: ${input.workspaceId}`
            : lookup.message,
        blockedByRunningAgents: [],
      };
    }
    const snap = lookup.snapshot;

    if (parseWorkspaceMigratedToMetadata(snap.metadata)) {
      return {
        ok: false,
        jobId: null,
        exportId: null,
        transferId,
        errorCode: "already_migrated",
        message: "Workspace has already been migrated to another host; unlock locally first.",
        blockedByRunningAgents: [],
      };
    }

    if (snap.projectKind && snap.projectKind !== "git") {
      return {
        ok: false,
        jobId: null,
        exportId: null,
        transferId,
        errorCode: "not_git_repository",
        message: "Only Git projects are eligible for cross-host handoff.",
        blockedByRunningAgents: [],
      };
    }

    const workspaceDir = snap.workspaceDirectory ?? snap.projectRootPath ?? "";
    const eligibility = await inspectGitEligibilityAndFingerprint(workspaceDir);
    if (!eligibility.ok) {
      return {
        ok: false,
        jobId: null,
        exportId: null,
        transferId,
        errorCode: eligibility.errorCode,
        message: eligibility.message,
        blockedByRunningAgents: [],
      };
    }

    const agents = await this.listActiveAgents(paseo);
    const runningAgents = this.findRunningAgentsForWorkspace(
      input.workspaceId,
      workspaceDir,
      agents,
    );
    if (runningAgents.length > 0 && !input.interruptRunning) {
      return {
        ok: false,
        jobId: null,
        exportId: null,
        transferId,
        errorCode: "running_agents_blocked",
        message: "Running agent session(s) must be stopped before exporting workspace.",
        blockedByRunningAgents: runningAgents,
      };
    }

    const exportId = `exp_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const lineageId =
      parseWorkspaceLineageId(snap.metadata) ??
      `lin_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const job = this.createJob({
      kind: "export",
      transferId,
      exportId,
      phase: "exporting",
    });

    const projectLockKey = resolveProjectLockKey({ gitCommonDir: eligibility.gitCommonDir });
    const identity = await this.resolveHostIdentity(paseo);

    void this.runExportJob({
      jobId: job.jobId,
      exportId,
      transferId,
      lineageId,
      projectLockKey,
      workspaceDir,
      snap,
      identity,
      runningAgents,
      input,
      paseo,
    });

    return {
      ok: true,
      jobId: job.jobId,
      exportId,
      transferId,
      errorCode: null,
      message: null,
      blockedByRunningAgents: [],
    };
  }

  private async runExportJob(params: {
    jobId: string;
    exportId: string;
    transferId: string;
    lineageId: string;
    projectLockKey: string;
    workspaceDir: string;
    snap: RawWorkspaceSnapshot;
    identity: CrossHostIdentity;
    runningAgents: readonly HandoffBlockedRunningAgent[];
    input: TeamCollabHandoffCrossHostExportStartInput;
    paseo: PaseoApiType;
  }): Promise<void> {
    this.updateJob(params.jobId, { status: "running", phase: "packing", progress: 0.1 });
    try {
      await this.attributionGuard.runProjectAndWorkspaceMutation(
        params.projectLockKey,
        params.input.workspaceId,
        async () => {
          if (params.runningAgents.length > 0 && params.input.interruptRunning) {
            await this.interruptWorkspaceAgents(params.runningAgents, params.paseo);
          }
          const exportDir = path.join(this.tmpRoot, "exports", params.exportId);
          ensurePrivateDir(path.dirname(exportDir));
          const res = await exportGitPackageToDir({
            workspaceDir: params.workspaceDir,
            exportDir,
            transferId: params.transferId,
            exportId: params.exportId,
            lineageId: params.lineageId,
            sourceHostId: params.identity.hostId,
            sourceHostLabel: params.identity.hostLabel,
            sourceWorkspaceId: params.input.workspaceId,
            sourceWorkspaceTitle: params.snap.title ?? params.snap.name ?? undefined,
            sourceWorkspaceKind: params.snap.workspaceKind ?? undefined,
            targetMode: params.input.targetMode,
            targetKnownBranchShas: params.input.targetKnownBranchShas,
            targetHeadSha: params.input.targetHeadSha ?? null,
            maxArchiveBytes: params.input.maxArchiveBytes,
            chunkSizeBytes: params.input.chunkSizeBytes,
          });

          if (!res.ok) {
            fs.rmSync(exportDir, { recursive: true, force: true });
            this.updateJob(params.jobId, {
              status: "failed",
              phase: "failed",
              progress: 1,
              errorCode: res.errorCode,
              message: res.message,
            });
            return;
          }

          const agentCarryover =
            params.input.carryoverAgents === false
              ? { primaryAgentId: null, agents: [] }
              : await this.buildWorkspaceAgentCarryover({
                  workspaceId: params.input.workspaceId,
                  workspaceDir: params.workspaceDir,
                  paseo: params.paseo,
                  includeHistory: true,
                });

          this.exportsById.set(params.exportId, {
            exportId: params.exportId,
            transferId: params.transferId,
            exportDir,
            archivePath: res.archivePath,
            manifest: res.manifest,
            ...(agentCarryover.agents.length > 0 ? { agentCarryover } : {}),
            createdAtMs: this.now(),
          });

          this.updateJob(params.jobId, {
            status: "succeeded",
            phase: "completed",
            progress: 1,
            manifest: res.manifest,
            ...(agentCarryover.agents.length > 0 ? { agentCarryover } : {}),
            errorCode: null,
            message: null,
          });
        },
      );
    } catch (err) {
      this.updateJob(params.jobId, {
        status: "failed",
        phase: "failed",
        progress: 1,
        errorCode: "transfer_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // -------------------------------------------------------------------------
  // RPC 4 & 5: Pull Archive Chunk (Base64 & Binary PCH1)
  // -------------------------------------------------------------------------
  async pullArchiveChunk(
    input: TeamCollabHandoffCrossHostArchiveChunkPullInput,
  ): Promise<TeamCollabHandoffCrossHostArchiveChunkPullOutput> {
    const rec = this.exportsById.get(input.exportId);
    if (!rec || !rec.archivePath || !fs.existsSync(rec.archivePath)) {
      return {
        ok: false,
        exportId: input.exportId,
        chunkIndex: input.chunkIndex,
        totalChunks: 0,
        chunkSizeBytes: 0,
        chunkSha256: null,
        chunkBase64: null,
        errorCode: "transfer_not_found",
        message: `Export archive not found: ${input.exportId}`,
      };
    }

    const { totalChunks, chunkSizeBytes, archiveSizeBytes } = rec.manifest;
    if (input.chunkIndex < 0 || input.chunkIndex >= totalChunks) {
      return {
        ok: false,
        exportId: input.exportId,
        chunkIndex: input.chunkIndex,
        totalChunks,
        chunkSizeBytes: 0,
        chunkSha256: null,
        chunkBase64: null,
        errorCode: "transfer_failed",
        message: `Chunk index ${input.chunkIndex} out of range (0..${totalChunks - 1}).`,
      };
    }

    const offset = input.chunkIndex * chunkSizeBytes;
    const len = Math.min(chunkSizeBytes, archiveSizeBytes - offset);
    const chunkBuf = readChunkSlice(rec.archivePath, offset, len);
    const chunkSha256 = crypto.createHash("sha256").update(chunkBuf).digest("hex");

    return {
      ok: true,
      exportId: input.exportId,
      chunkIndex: input.chunkIndex,
      totalChunks,
      chunkSizeBytes: chunkBuf.length,
      chunkSha256,
      chunkBase64: chunkBuf.toString("base64"),
      errorCode: null,
      message: null,
    };
  }

  async pullArchiveChunkBin(
    input: TeamCollabHandoffCrossHostArchiveChunkPullBinInput,
  ): Promise<Uint8Array> {
    const rec = this.exportsById.get(input.exportId);
    if (!rec || !rec.archivePath || !fs.existsSync(rec.archivePath)) {
      throw new Error(`Export archive not found: ${input.exportId}`);
    }
    const { totalChunks, chunkSizeBytes, archiveSizeBytes, archiveSha256 } = rec.manifest;
    if (input.chunkIndex < 0 || input.chunkIndex >= totalChunks) {
      throw new Error(`Chunk index ${input.chunkIndex} out of range (0..${totalChunks - 1}).`);
    }
    const offset = input.chunkIndex * chunkSizeBytes;
    const len = Math.min(chunkSizeBytes, archiveSizeBytes - offset);
    const chunkBuf = readChunkSlice(rec.archivePath, offset, len);
    const sha256 = crypto.createHash("sha256").update(chunkBuf).digest("hex");

    return encodeCrossHostChunkFrame(
      {
        transferId: input.transferId?.trim() || rec.transferId,
        exportId: rec.exportId,
        chunkIndex: input.chunkIndex,
        totalChunks,
        sha256,
        ...(archiveSha256 ? { expectedArchiveSha256: archiveSha256 } : {}),
        expectedArchiveSizeBytes: archiveSizeBytes,
      },
      chunkBuf,
    );
  }

  // -------------------------------------------------------------------------
  // RPC 6 & 7: Stage Archive Chunk (Base64 & Binary PCH1)
  // -------------------------------------------------------------------------
  private stageChunkBytes(params: {
    transferId: string;
    chunkIndex: number;
    totalChunks: number;
    chunkSha256: string;
    chunkBytes: Uint8Array;
    expectedArchiveSha256?: string;
    expectedArchiveSizeBytes?: number;
  }): TeamCollabHandoffCrossHostArchiveChunkStageOutput {
    this.cleanupExpiredTmpEntriesIfNeeded();
    if (params.chunkBytes.byteLength > CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES) {
      return {
        ok: false,
        transferId: params.transferId,
        chunkIndex: params.chunkIndex,
        receivedChunks: 0,
        totalChunks: params.totalChunks,
        complete: false,
        errorCode: "archive_size_exceeded",
        message: `Chunk byte length ${params.chunkBytes.byteLength} exceeds ${CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES} limit.`,
      };
    }

    if (params.chunkIndex < 0 || params.chunkIndex >= params.totalChunks) {
      return {
        ok: false,
        transferId: params.transferId,
        chunkIndex: params.chunkIndex,
        receivedChunks: 0,
        totalChunks: params.totalChunks,
        complete: false,
        errorCode: "transfer_failed",
        message: `Chunk index ${params.chunkIndex} out of range (0..${params.totalChunks - 1}).`,
      };
    }

    const actualSha = crypto.createHash("sha256").update(params.chunkBytes).digest("hex");
    if (actualSha !== params.chunkSha256) {
      return {
        ok: false,
        transferId: params.transferId,
        chunkIndex: params.chunkIndex,
        receivedChunks: 0,
        totalChunks: params.totalChunks,
        complete: false,
        errorCode: "transfer_failed",
        message: `Chunk ${params.chunkIndex} SHA-256 mismatch.`,
      };
    }

    let staged = this.stagedTransfers.get(params.transferId);
    if (!staged) {
      const safeTransfer = params.transferId.replace(/[^a-zA-Z0-9._-]/g, "_");
      const dir = path.join(this.tmpRoot, "transfers", safeTransfer);
      const chunksDir = path.join(dir, "chunks");
      ensurePrivateDir(dir);
      ensurePrivateDir(chunksDir);
      staged = {
        transferId: params.transferId,
        dir,
        chunksDir,
        totalChunks: params.totalChunks,
        receivedIndices: new Set<number>(),
        expectedArchiveSha256: params.expectedArchiveSha256 ?? null,
        expectedArchiveSizeBytes: params.expectedArchiveSizeBytes ?? null,
        updatedAtMs: this.now(),
      };
      this.stagedTransfers.set(params.transferId, staged);
    }

    staged.totalChunks = params.totalChunks;
    if (params.expectedArchiveSha256) {
      staged.expectedArchiveSha256 = params.expectedArchiveSha256;
    }
    if (params.expectedArchiveSizeBytes !== undefined) {
      staged.expectedArchiveSizeBytes = params.expectedArchiveSizeBytes;
    }
    staged.updatedAtMs = this.now();

    const chunkPath = path.join(staged.chunksDir, `${params.chunkIndex}.part`);
    fs.writeFileSync(chunkPath, params.chunkBytes, { mode: 0o600 });
    try {
      const nowSec = staged.updatedAtMs / 1000;
      fs.utimesSync(staged.dir, nowSec, nowSec);
    } catch {
      // Ignore utimes error on restricted filesystems
    }
    staged.receivedIndices.add(params.chunkIndex);

    return {
      ok: true,
      transferId: params.transferId,
      chunkIndex: params.chunkIndex,
      receivedChunks: staged.receivedIndices.size,
      totalChunks: staged.totalChunks,
      complete: staged.receivedIndices.size === staged.totalChunks,
      errorCode: null,
      message: null,
    };
  }

  async stageArchiveChunk(
    input: TeamCollabHandoffCrossHostArchiveChunkStageInput,
  ): Promise<TeamCollabHandoffCrossHostArchiveChunkStageOutput> {
    const bytes = Buffer.from(input.chunkBase64, "base64");
    return this.stageChunkBytes({
      transferId: input.transferId,
      chunkIndex: input.chunkIndex,
      totalChunks: input.totalChunks,
      chunkSha256: input.chunkSha256,
      chunkBytes: bytes,
      expectedArchiveSha256: input.expectedArchiveSha256,
      expectedArchiveSizeBytes: input.expectedArchiveSizeBytes,
    });
  }

  async stageArchiveChunkBin(
    frame: Uint8Array,
  ): Promise<TeamCollabHandoffCrossHostArchiveChunkStageOutput> {
    const { header, chunkBytes } = decodeCrossHostChunkFrame(frame);
    return this.stageChunkBytes({
      transferId: header.transferId,
      chunkIndex: header.chunkIndex,
      totalChunks: header.totalChunks ?? 1,
      chunkSha256: header.sha256,
      chunkBytes,
      expectedArchiveSha256: header.expectedArchiveSha256,
      expectedArchiveSizeBytes: header.expectedArchiveSizeBytes,
    });
  }

  private assembleStagedArchive(
    transferId: string,
    manifest: CrossHostArchiveManifest,
  ):
    | { ok: true; archivePath: string }
    | { ok: false; errorCode: CrossHostErrorCode; message: string } {
    const staged = this.stagedTransfers.get(transferId);
    if (!staged) {
      return {
        ok: false,
        errorCode: "transfer_not_found",
        message: `Staged transfer chunks not found for ${transferId}.`,
      };
    }
    if (staged.receivedIndices.size < manifest.totalChunks) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: `Incomplete chunks for ${transferId}: received ${staged.receivedIndices.size}/${manifest.totalChunks}.`,
      };
    }

    const archivePath = path.join(staged.dir, "package.tar.gz");
    const fd = fs.openSync(archivePath, "w", 0o600);
    const hash = crypto.createHash("sha256");
    let totalBytes = 0;
    try {
      for (let i = 0; i < manifest.totalChunks; i += 1) {
        const partPath = path.join(staged.chunksDir, `${i}.part`);
        if (!fs.existsSync(partPath)) {
          return {
            ok: false,
            errorCode: "transfer_failed",
            message: `Missing chunk ${i} for transfer ${transferId}.`,
          };
        }
        const chunkData = fs.readFileSync(partPath);
        totalBytes += chunkData.length;
        hash.update(chunkData);
        fs.writeSync(fd, chunkData);
      }
    } finally {
      fs.closeSync(fd);
    }

    const actualSha = hash.digest("hex");
    if (manifest.archiveSizeBytes && totalBytes !== manifest.archiveSizeBytes) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: `Assembled archive size mismatch: expected ${manifest.archiveSizeBytes}, got ${totalBytes}.`,
      };
    }
    if (manifest.archiveSha256 && actualSha !== manifest.archiveSha256) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: `Assembled archive SHA-256 mismatch.`,
      };
    }

    return { ok: true, archivePath };
  }

  // -------------------------------------------------------------------------
  // RPC 8: Import Start (Async Job + 5-Layer Conflict-Free Landing + Rollback)
  // -------------------------------------------------------------------------
  async startImport(
    input: TeamCollabHandoffCrossHostImportStartInput,
    paseo: PaseoApiType,
  ): Promise<TeamCollabHandoffCrossHostImportStartOutput> {
    this.cleanupExpiredTmpEntriesIfNeeded();
    const existingTransfer = this.usageLedger.getCrossHostTransfer(input.transferId);
    const activeJobId = this.activeImportJobByTransferId.get(input.transferId);
    if (activeJobId && this.jobs.has(activeJobId)) {
      return {
        ok: true,
        jobId: activeJobId,
        transferId: input.transferId,
        errorCode: null,
        message: null,
      };
    }

    if (existingTransfer?.status === "succeeded" && existingTransfer.importResult) {
      const doneJob = this.createJob({
        kind: "import",
        transferId: input.transferId,
        phase: "completed",
      });
      this.updateJob(doneJob.jobId, {
        status: "succeeded",
        phase: "completed",
        progress: 1,
        importResult: existingTransfer.importResult,
      });
      return {
        ok: true,
        jobId: doneJob.jobId,
        transferId: input.transferId,
        errorCode: null,
        message: null,
      };
    }

    this.usageLedger.upsertCrossHostTransfer({
      transferId: input.transferId,
      status: "importing",
      updatedAt: new Date(this.now()).toISOString(),
    });

    const job = this.createJob({
      kind: "import",
      transferId: input.transferId,
      exportId: input.manifest.exportId,
      phase: "importing",
    });
    this.activeImportJobByTransferId.set(input.transferId, job.jobId);

    void this.runImportJob(job.jobId, input, paseo);

    return {
      ok: true,
      jobId: job.jobId,
      transferId: input.transferId,
      errorCode: null,
      message: null,
    };
  }

  private resolveCollaborationActionAndStatus(
    collaboration: TeamCollabHandoffCrossHostImportStartInput["collaboration"],
  ): {
    actionKind: HandoffActionKind;
    status: "handed_off" | "changes_requested";
  } {
    const hasOpenActionRequired = collaboration.annotations.some(
      (ann) => ann.status === "open" && ann.kind === "action_required",
    );
    const actionKind: HandoffActionKind =
      collaboration.actionKind === "return_changes" || hasOpenActionRequired
        ? "return_changes"
        : "handoff";
    return {
      actionKind,
      status: actionKind === "return_changes" ? "changes_requested" : "handed_off",
    };
  }

  private resolveTargetRecipientMetadata(
    collaboration: TeamCollabHandoffCrossHostImportStartInput["collaboration"],
    assignedAt: string,
  ): {
    owner: WorkspaceOwnerMetadata | null;
    pendingTeam: PendingTeamMetadata | null;
    targetMember: TeamMemberProfile | null;
  } {
    const { status: pendingStatus } = this.resolveCollaborationActionAndStatus(collaboration);
    const roster = this.getRosterMembers()
      .filter((m) => m.enabled !== false)
      .map((m) => ({ ...m, teams: m.teams ?? [] }));
    if (collaboration.targetKind === "member" && collaboration.targetMemberId) {
      const member = roster.find((m) => m.id === collaboration.targetMemberId) ?? null;
      if (member) {
        return {
          owner: {
            id: member.id,
            name: member.name,
            email: member.email,
            kind: "member",
            assignedAt,
          },
          pendingTeam: null,
          targetMember: member,
        };
      }
      // Fallback to pending team if member is absent on target host and teamId is available
      const fallbackTeam =
        normalizeTeamSlug(collaboration.targetTeamId) ??
        normalizeTeamSlug(collaboration.actorTeamId);
      if (fallbackTeam) {
        return {
          owner: null,
          pendingTeam: {
            teamId: fallbackTeam,
            handoffId: `hof_imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
            status: pendingStatus,
            fromOwnerId: collaboration.actorMemberId ?? null,
            fromOwnerName: collaboration.actorMemberName ?? null,
            fromTeamId: normalizeTeamSlug(collaboration.actorTeamId),
            assignedAt,
          },
          targetMember: null,
        };
      }
      return { owner: null, pendingTeam: null, targetMember: null };
    }

    const targetTeam = normalizeTeamSlug(collaboration.targetTeamId);
    if (targetTeam) {
      return {
        owner: null,
        pendingTeam: {
          teamId: targetTeam,
          handoffId: `hof_imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
          status: pendingStatus,
          fromOwnerId: collaboration.actorMemberId ?? null,
          fromOwnerName: collaboration.actorMemberName ?? null,
          fromTeamId: normalizeTeamSlug(collaboration.actorTeamId),
          assignedAt,
        },
        targetMember: null,
      };
    }

    return { owner: null, pendingTeam: null, targetMember: null };
  }

  private async runImportJob(
    jobId: string,
    input: TeamCollabHandoffCrossHostImportStartInput,
    paseo: PaseoApiType,
  ): Promise<void> {
    const failTransfer = (errorCode: CrossHostErrorCode, message: string) => {
      this.usageLedger.upsertCrossHostTransfer({
        transferId: input.transferId,
        status: "failed",
        errorCode,
        message,
        updatedAt: new Date(this.now()).toISOString(),
      });
      this.updateJob(jobId, {
        status: "failed",
        phase: "failed",
        progress: 1,
        errorCode,
        message,
      });
      this.activeImportJobByTransferId.delete(input.transferId);
    };

    this.updateJob(jobId, { status: "running", phase: "preparing", progress: 0.15 });

    let archivePath: string | null = null;
    let extractDir: string | null = null;

    if (!input.manifest.fastPath && input.manifest.archiveSizeBytes > 0) {
      const assembled = this.assembleStagedArchive(input.transferId, input.manifest);
      if (!assembled.ok) {
        failTransfer(assembled.errorCode, assembled.message);
        return;
      }
      archivePath = assembled.archivePath;
      extractDir = path.join(path.dirname(archivePath), "extracted");
    }

    let rollbackRepoRoot: string | null = null;
    let rollbackWorktreePath: string | null = null;
    let rollbackCreatedBranch: string | null = null;
    let rollbackBranchName: string | null = null;
    let rollbackPrevBranchSha: string | null = null;
    let rollbackCloneDir: string | null = null;
    let createdWorkspaceId: string | null = null;

    try {
      const identity = await this.resolveHostIdentity(paseo);
      const lineageId =
        sanitizeLineageId(input.collaboration.lineageId) ??
        sanitizeLineageId(input.manifest.lineageId) ??
        input.manifest.lineageId;
      const requestedBranch =
        input.targetBranch?.trim() ||
        input.manifest.fingerprint.currentBranch ||
        input.manifest.sourceDigest.sourceBranch ||
        "handoff";

      let projectLockKey: string;
      let targetProjectRoot: string;
      let targetProjectId = input.targetProjectId?.trim() || "";
      let createdNewProject = false;

      if (input.targetMode === "existing_project") {
        const gitProjects = await this.listGitProjects(paseo);
        const targetProject = gitProjects.find((p) => p.projectId === targetProjectId) ?? null;
        if (!targetProject) {
          failTransfer("repo_mismatch", `Target Git project not found: ${targetProjectId}`);
          return;
        }
        const matched = await matchTargetProjects(input.manifest.fingerprint, [targetProject]);
        if (matched.length === 0) {
          failTransfer(
            "repo_mismatch",
            `Target project '${targetProject.projectName}' does not match source repository fingerprint.`,
          );
          return;
        }
        const targetElig = await inspectGitEligibilityAndFingerprint(targetProject.rootPath);
        if (!targetElig.ok) {
          failTransfer(targetElig.errorCode, targetElig.message);
          return;
        }
        targetProjectRoot = targetElig.gitTopLevel;
        projectLockKey = resolveProjectLockKey({ gitCommonDir: targetElig.gitCommonDir });
      } else {
        const cloneDir = path.resolve(input.newProjectPath!.trim());
        targetProjectRoot = cloneDir;
        projectLockKey = resolveProjectLockKey({ targetPath: cloneDir });
        createdNewProject = true;
      }

      const importResult = await this.attributionGuard.runProjectMutation(
        projectLockKey,
        async (): Promise<
          CrossHostImportResult | { errorCode: CrossHostErrorCode; message: string }
        > => {
          const assignedAt = new Date(this.now()).toISOString();
          const { owner, pendingTeam } = this.resolveTargetRecipientMetadata(
            input.collaboration,
            assignedAt,
          );
          const sanitizedNote = sanitizeWorkspaceNoteInput(input.collaboration.note);
          const sanitizedIcon = sanitizeWorkspaceIconInput(input.collaboration.icon);
          const sanitizedColor = sanitizeWorkspaceColorInput(input.collaboration.color);
          const sanitizedDispatchedBot = parseWorkspaceDispatchedBotMetadata(
            input.collaboration.dispatchedBot
              ? { [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: input.collaboration.dispatchedBot }
              : null,
          );

          let branchPlan: CrossHostBranchPlan;
          if (createdNewProject) {
            this.updateJob(jobId, { phase: "cloning", progress: 0.35 });
            const cloneRes = await cloneAndPrepareTargetRepo({
              archivePath,
              targetDir: targetProjectRoot,
            });
            if (!cloneRes.ok) {
              return { errorCode: cloneRes.errorCode, message: cloneRes.message };
            }
            targetProjectRoot = cloneRes.repoRoot;
            rollbackCloneDir = cloneRes.repoRoot;
            branchPlan = await planTargetBranchLanding({
              targetProjectRoot: null,
              requestedBranch,
              sourceHeadSha: input.manifest.sourceDigest.sourceHeadSha,
              lineageId,
              transferId: input.transferId,
              existingWorkspaces: [],
            });
          } else {
            const candidates = await this.buildLandingCandidates(paseo);
            branchPlan = await planTargetBranchLanding({
              targetProjectRoot,
              requestedBranch,
              sourceHeadSha: input.manifest.sourceDigest.sourceHeadSha,
              lineageId,
              transferId: input.transferId,
              existingWorkspaces: candidates,
            });
          }

          this.updateJob(jobId, { phase: "landing", progress: 0.6 });
          let targetWorkspaceId: string;
          let targetWorkspacePath: string;
          let reusedWorkspace = false;

          if (branchPlan.resolution === "reuse_lineage" && branchPlan.reusedWorkspaceId) {
            const reuseId = branchPlan.reusedWorkspaceId;
            return await this.attributionGuard.runWorkspaceMutation(reuseId, async () => {
              // Re-verify active terminals and agents inside workspace lock
              const [terminals, agents] = await Promise.all([
                this.listWorkspaceTerminals(paseo, reuseId),
                this.listActiveAgents(paseo),
              ]);
              const blockingAgent = agents.find(
                (ag) =>
                  ag.workspaceId === reuseId &&
                  (ag.status === "running" ||
                    ag.status === "error" ||
                    Boolean(ag.activeTurn) ||
                    (Array.isArray(ag.pendingPermissions) && ag.pendingPermissions.length > 0)),
              );
              if (terminals.length > 0 || blockingAgent) {
                return {
                  errorCode:
                    terminals.length > 0 ? "active_terminals_blocked" : "running_agents_blocked",
                  message:
                    terminals.length > 0
                      ? "Target workspace has active terminal sessions blocking reuse."
                      : "Target workspace has active agents blocking reuse.",
                };
              }

              const importRefs = await importBundleRefsToRepo({
                repoRoot: targetProjectRoot,
                archivePath,
                extractDir,
                resolvedBranch: branchPlan.resolvedBranch,
                sourceHeadSha: input.manifest.sourceDigest.sourceHeadSha,
                transferId: input.transferId,
              });
              if (!importRefs.ok) {
                return { errorCode: importRefs.errorCode, message: importRefs.message };
              }
              if (importRefs.extractDir) extractDir = importRefs.extractDir;

              targetWorkspaceId = reuseId;
              targetWorkspacePath = branchPlan.reusedWorkspacePath!;
              reusedWorkspace = true;

              const prevSnap = await this.fetchWorkspaceSnapshot(reuseId, paseo);
              const prevMigratedTo = parseWorkspaceMigratedToMetadata(prevSnap?.metadata);
              const prevLineageId = parseWorkspaceLineageId(prevSnap?.metadata) ?? lineageId;
              const baseline = await captureWorktreeRollbackBaseline(targetWorkspacePath);
              let metadataModified = false;

              const rollbackReuse = async () => {
                await rollbackReusedWorktree(targetWorkspacePath, baseline);
                if (metadataModified && prevSnap) {
                  if (prevMigratedTo) {
                    await this.attributionGuard
                      .lockWorkspaceForMigrationUnlocked(
                        {
                          workspaceId: reuseId,
                          lineageId: prevLineageId,
                          migratedTo: prevMigratedTo,
                        },
                        paseo,
                      )
                      .catch(() => {});
                  } else if (paseo?.workspaces?.ref) {
                    const prevMeta = (prevSnap.metadata ?? {}) as Record<string, unknown>;
                    const handle = paseo.workspaces.ref(reuseId);
                    await handle
                      .setMetadata({
                        [TEAM_COLLAB_MIGRATED_TO_META_KEY]:
                          prevMeta[TEAM_COLLAB_MIGRATED_TO_META_KEY] ?? null,
                        [TEAM_COLLAB_LINEAGE_ID_META_KEY]:
                          prevMeta[TEAM_COLLAB_LINEAGE_ID_META_KEY] ?? null,
                        [TEAM_COLLAB_OWNER_META_KEY]: prevMeta[TEAM_COLLAB_OWNER_META_KEY] ?? null,
                        [TEAM_COLLAB_PENDING_TEAM_META_KEY]:
                          prevMeta[TEAM_COLLAB_PENDING_TEAM_META_KEY] ?? null,
                        [TEAM_COLLAB_NOTE_META_KEY]: prevMeta[TEAM_COLLAB_NOTE_META_KEY] ?? null,
                        [TEAM_COLLAB_ICON_META_KEY]: prevMeta[TEAM_COLLAB_ICON_META_KEY] ?? null,
                        [TEAM_COLLAB_COLOR_META_KEY]: prevMeta[TEAM_COLLAB_COLOR_META_KEY] ?? null,
                        [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]:
                          prevMeta[TEAM_COLLAB_DISPATCHED_BOT_META_KEY] ?? null,
                      } as Parameters<typeof handle.setMetadata>[0])
                      .catch(() => {});
                  }
                }
              };

              try {
                const applyRes = await applyGitPackageToWorktree({
                  worktreePath: targetWorkspacePath,
                  extractDir,
                  manifest: input.manifest,
                  resolution: "reuse_lineage",
                });
                if (!applyRes.ok) {
                  await rollbackReuse();
                  return { errorCode: applyRes.errorCode, message: applyRes.message };
                }

                await this.attributionGuard.applyCrossHostLandingMetadataUnlocked(
                  {
                    workspaceId: targetWorkspaceId,
                    lineageId,
                    owner,
                    pendingTeam,
                    note: sanitizedNote,
                    icon: sanitizedIcon,
                    color: sanitizedColor,
                    ...(sanitizedDispatchedBot ? { dispatchedBot: sanitizedDispatchedBot } : {}),
                  },
                  paseo,
                );
                metadataModified = true;

                return await this.finalizeImportedWorkspace({
                  input,
                  identity,
                  lineageId,
                  targetProjectId: targetProjectId || "proj_reused",
                  targetWorkspaceId,
                  targetWorkspacePath,
                  resolvedBranch: branchPlan.resolvedBranch,
                  resolution: branchPlan.resolution,
                  reusedWorkspace,
                  createdNewProject,
                  owner,
                  pendingTeam,
                  paseo,
                });
              } catch (reuseErr) {
                await rollbackReuse();
                return {
                  errorCode: "transfer_failed",
                  message: reuseErr instanceof Error ? reuseErr.message : String(reuseErr),
                };
              }
            });
          }

          // New worktree creation path (`create` / `fast_forward` / `suffix`)
          rollbackRepoRoot = targetProjectRoot;
          const importRefs = await importBundleRefsToRepo({
            repoRoot: targetProjectRoot,
            archivePath,
            extractDir,
            resolvedBranch: branchPlan.resolvedBranch,
            sourceHeadSha: input.manifest.sourceDigest.sourceHeadSha,
            transferId: input.transferId,
          });
          if (!importRefs.ok) {
            return { errorCode: importRefs.errorCode, message: importRefs.message };
          }
          rollbackCreatedBranch = importRefs.createdBranch;
          rollbackBranchName = importRefs.previousBranchSha ? branchPlan.resolvedBranch : null;
          rollbackPrevBranchSha = importRefs.previousBranchSha;
          if (importRefs.extractDir) extractDir = importRefs.extractDir;

          type WorkspaceCreateMeta = NonNullable<
            Parameters<PaseoApiType["workspaces"]["create"]>[0]["metadata"]
          >;
          const metadata: WorkspaceCreateMeta = {
            [TEAM_COLLAB_LINEAGE_ID_META_KEY]: lineageId,
          };
          if (owner) metadata[TEAM_COLLAB_OWNER_META_KEY] = owner as WorkspaceCreateMeta[string];
          if (pendingTeam) {
            metadata[TEAM_COLLAB_PENDING_TEAM_META_KEY] =
              pendingTeam as WorkspaceCreateMeta[string];
          }
          if (sanitizedNote) metadata[TEAM_COLLAB_NOTE_META_KEY] = sanitizedNote;
          if (sanitizedIcon) metadata[TEAM_COLLAB_ICON_META_KEY] = sanitizedIcon;
          if (sanitizedColor) metadata[TEAM_COLLAB_COLOR_META_KEY] = sanitizedColor;
          if (sanitizedDispatchedBot) {
            metadata[TEAM_COLLAB_DISPATCHED_BOT_META_KEY] =
              sanitizedDispatchedBot as WorkspaceCreateMeta[string];
          }

          const createdHandle = await paseo.workspaces.create({
            source: {
              kind: "worktree",
              cwd: targetProjectRoot,
              ...(targetProjectId ? { projectId: targetProjectId } : {}),
              action: "checkout",
              refName: branchPlan.resolvedBranch,
            },
            ...(input.manifest.sourceWorkspaceTitle
              ? { title: input.manifest.sourceWorkspaceTitle }
              : {}),
            metadata,
          });

          createdWorkspaceId = createdHandle.id;
          const createdSnap =
            (await createdHandle.refresh?.().catch(() => null)) ??
            createdHandle.current?.() ??
            null;
          targetWorkspaceId = createdHandle.id;
          targetWorkspacePath =
            createdHandle.directory ??
            createdSnap?.workspaceDirectory ??
            createdSnap?.projectRootPath ??
            "";
          if (!targetProjectId) {
            targetProjectId =
              createdHandle.projectId ?? createdSnap?.projectId ?? `proj_${input.transferId}`;
          }
          if (!createdNewProject && targetWorkspacePath) {
            rollbackWorktreePath = targetWorkspacePath;
          }

          if (!targetWorkspacePath) {
            throw new Error(`Created workspace ${targetWorkspaceId} has no directory.`);
          }

          const applyRes = await applyGitPackageToWorktree({
            worktreePath: targetWorkspacePath,
            extractDir,
            manifest: input.manifest,
            resolution: branchPlan.resolution,
          });
          if (!applyRes.ok) {
            return { errorCode: applyRes.errorCode, message: applyRes.message };
          }

          return await this.attributionGuard.runWorkspaceMutation(targetWorkspaceId, () =>
            this.finalizeImportedWorkspace({
              input,
              identity,
              lineageId,
              targetProjectId,
              targetWorkspaceId,
              targetWorkspacePath,
              resolvedBranch: branchPlan.resolvedBranch,
              resolution: branchPlan.resolution,
              reusedWorkspace: false,
              createdNewProject,
              owner,
              pendingTeam,
              paseo,
            }),
          );
        },
      );

      if ("errorCode" in importResult) {
        await this.performRollback(paseo, {
          createdWorkspaceId,
          repoRoot: rollbackRepoRoot,
          createdWorktreePath: rollbackWorktreePath,
          createdBranch: rollbackCreatedBranch,
          rollbackBranchName,
          previousBranchSha: rollbackPrevBranchSha,
          createdCloneDir: rollbackCloneDir,
        });
        failTransfer(importResult.errorCode, importResult.message);
        return;
      }

      this.usageLedger.upsertCrossHostTransfer({
        transferId: input.transferId,
        status: "succeeded",
        importResult,
        updatedAt: new Date(this.now()).toISOString(),
      });
      this.updateJob(jobId, {
        status: "succeeded",
        phase: "completed",
        progress: 1,
        importResult,
        errorCode: null,
        message: null,
      });
      this.onWorkspaceMutated?.();
    } catch (err) {
      await this.performRollback(paseo, {
        createdWorkspaceId,
        repoRoot: rollbackRepoRoot,
        createdWorktreePath: rollbackWorktreePath,
        createdBranch: rollbackCreatedBranch,
        rollbackBranchName,
        previousBranchSha: rollbackPrevBranchSha,
        createdCloneDir: rollbackCloneDir,
      });
      failTransfer("transfer_failed", err instanceof Error ? err.message : String(err));
    } finally {
      this.activeImportJobByTransferId.delete(input.transferId);
      const staged = this.stagedTransfers.get(input.transferId);
      if (staged) {
        fs.rmSync(staged.dir, { recursive: true, force: true });
        this.stagedTransfers.delete(input.transferId);
      }
    }
  }

  private async performRollback(
    paseo: PaseoApiType,
    params: {
      createdWorkspaceId: string | null;
      repoRoot: string | null;
      createdWorktreePath: string | null;
      createdBranch: string | null;
      rollbackBranchName: string | null;
      previousBranchSha: string | null;
      createdCloneDir: string | null;
    },
  ): Promise<void> {
    if (params.createdWorkspaceId) {
      await archiveWorkspaceWithOptions(paseo?.workspaces, params.createdWorkspaceId, {
        force: true,
      }).catch(() => {});
    }
    await rollbackGitLanding({
      repoRoot: params.repoRoot,
      createdWorktreePath: params.createdWorktreePath,
      createdBranch: params.createdBranch,
      rollbackBranchName: params.rollbackBranchName,
      previousBranchSha: params.previousBranchSha,
      createdCloneDir: params.createdCloneDir,
    });
  }

  private async resolveTargetProviderForCarryover(params: {
    paseo: PaseoApiType | null | undefined;
    targetWorkspacePath: string;
    sourceProvider: string;
    sourceModel: string | null;
  }): Promise<{
    provider: string;
    model: string | null;
    preserveMode: boolean;
    preserveThinking: boolean;
    fallbackReason: string | null;
    skipReason: string | null;
  }> {
    const { paseo, targetWorkspacePath, sourceProvider, sourceModel } = params;
    type ModelDef = { id?: string; isDefault?: boolean };
    type SnapshotEntry = {
      provider?: string;
      status?: string;
      enabled?: boolean;
      models?: ModelDef[];
    };
    type ProviderEntry = {
      provider: string;
      ready: boolean;
      models: readonly string[];
      defaultModel: string | null;
    };

    const pickDefaultModel = (models: readonly ModelDef[] | undefined): string | null => {
      if (!Array.isArray(models) || models.length === 0) return null;
      const explicitDefault = models.find((m) => m?.isDefault && typeof m.id === "string" && m.id);
      if (explicitDefault?.id) return explicitDefault.id;
      const first = models.find((m) => typeof m?.id === "string" && m.id);
      return first?.id ?? null;
    };

    const parseSnapshotEntries = (
      rawEntries: readonly SnapshotEntry[] | undefined,
    ): ProviderEntry[] => {
      const parsed: ProviderEntry[] = [];
      for (const e of rawEntries ?? []) {
        if (!e || typeof e.provider !== "string") continue;
        const models = Array.isArray(e.models)
          ? e.models
              .map((m) => m.id)
              .filter((id): id is string => typeof id === "string" && id.length > 0)
          : [];
        parsed.push({
          provider: e.provider,
          ready: e.enabled !== false && e.status === "ready",
          models,
          defaultModel: pickDefaultModel(e.models),
        });
      }
      return parsed;
    };

    let entries: ProviderEntry[] = [];
    try {
      const providersApi = paseo?.providers as unknown as {
        snapshot?: (opts: { cwd: string }) => Promise<{ entries?: SnapshotEntry[] } | null>;
        waitForReady?: (opts: { cwd: string; timeoutMs?: number }) => Promise<{
          entries?: SnapshotEntry[];
        } | null>;
        listModels?: (
          provider: string,
          opts?: { cwd?: string },
        ) => Promise<{ models?: ModelDef[] } | null>;
        listAvailable?: () => Promise<{
          providers?: Array<{ provider?: string; available?: boolean }>;
        } | null>;
      } | null;

      let snap = await providersApi?.snapshot?.({ cwd: targetWorkspacePath }).catch(() => null);
      const hasLoading = Boolean(snap?.entries?.some((e) => e.status === "loading"));
      if (
        (!snap?.entries?.length || hasLoading) &&
        typeof providersApi?.waitForReady === "function"
      ) {
        const waited = await withTimeout(
          providersApi
            .waitForReady({ cwd: targetWorkspacePath, timeoutMs: PROVIDER_READY_TIMEOUT_MS })
            .catch(() => null),
          PROVIDER_READY_TIMEOUT_MS,
          null,
        );
        if (waited?.entries?.length) {
          snap = waited;
        }
      }
      entries = parseSnapshotEntries(snap?.entries);

      if (entries.length === 0 && typeof providersApi?.listAvailable === "function") {
        const avail = await providersApi.listAvailable().catch(() => null);
        for (const p of avail?.providers ?? []) {
          if (!p || typeof p.provider !== "string") continue;
          entries.push({
            provider: p.provider,
            ready: p.available === true,
            models: [],
            defaultModel: null,
          });
        }
      }

      const fetchFallbackModel = async (
        providerId: string,
      ): Promise<{
        models: readonly string[];
        defaultModel: string | null;
      }> => {
        if (typeof providersApi?.listModels !== "function") {
          return { models: [], defaultModel: null };
        }
        const res = await withTimeout(
          providersApi.listModels(providerId, { cwd: targetWorkspacePath }).catch(() => null),
          PROVIDER_READY_TIMEOUT_MS,
          null,
        );
        const defs = Array.isArray(res?.models) ? res.models : [];
        return {
          models: defs
            .map((m) => m.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
          defaultModel: pickDefaultModel(defs),
        };
      };

      const resolveModelForReadyProvider = async (
        entry: ProviderEntry,
        preferredModel: string | null,
      ): Promise<{ model: string | null; modelFallback: boolean }> => {
        let models = entry.models;
        let defaultModel = entry.defaultModel;
        if (models.length === 0 || !defaultModel) {
          const fetched = await fetchFallbackModel(entry.provider);
          if (fetched.models.length > 0) models = fetched.models;
          if (fetched.defaultModel) defaultModel = fetched.defaultModel;
        }
        if (preferredModel) {
          if (models.length === 0 || models.includes(preferredModel)) {
            return { model: preferredModel, modelFallback: false };
          }
          if (defaultModel) {
            return { model: defaultModel, modelFallback: true };
          }
        }
        return { model: defaultModel, modelFallback: false };
      };

      if (entries.length === 0) {
        const hasProviderDiscovery =
          typeof providersApi?.snapshot === "function" ||
          typeof providersApi?.listAvailable === "function";
        if (sourceModel) {
          return {
            provider: sourceProvider,
            model: sourceModel,
            preserveMode: !hasProviderDiscovery,
            preserveThinking: !hasProviderDiscovery,
            fallbackReason: hasProviderDiscovery
              ? `Target provider catalog for '${sourceProvider}' was empty or timed out; cleared optional mode/thinking settings.`
              : null,
            skipReason: null,
          };
        }
        return {
          provider: sourceProvider,
          model: null,
          preserveMode: false,
          preserveThinking: false,
          fallbackReason: null,
          skipReason: `Skipped agent creation: provider '${sourceProvider}' has no model information available on target host.`,
        };
      }

      const matched = entries.find((e) => e.provider === sourceProvider && e.ready);
      if (matched) {
        const modelRes = await resolveModelForReadyProvider(matched, sourceModel);
        if (modelRes.model) {
          const fallbackReason =
            modelRes.modelFallback && sourceModel
              ? `Model '${sourceModel}' is unavailable on target host for '${sourceProvider}'; using '${modelRes.model}'.`
              : null;
          return {
            provider: sourceProvider,
            model: modelRes.model,
            preserveMode: true,
            preserveThinking: !modelRes.modelFallback && modelRes.model === sourceModel,
            fallbackReason,
            skipReason: null,
          };
        }
      }

      const fallbackCandidates = [
        entries.find((e) => e.provider === "claude" && e.ready && e.provider !== sourceProvider),
        entries.find((e) => e.provider === "codex" && e.ready && e.provider !== sourceProvider),
        ...entries.filter((e) => e.ready && e.provider !== sourceProvider),
      ].filter((e): e is ProviderEntry => Boolean(e));

      const seenFallback = new Set<string>();
      for (const candidate of fallbackCandidates) {
        if (seenFallback.has(candidate.provider)) continue;
        seenFallback.add(candidate.provider);
        const modelRes = await resolveModelForReadyProvider(candidate, null);
        if (modelRes.model) {
          return {
            provider: candidate.provider,
            model: modelRes.model,
            preserveMode: false,
            preserveThinking: false,
            fallbackReason: matched
              ? `No model resolved for '${sourceProvider}' on target host; fell back to '${candidate.provider}/${modelRes.model}'.`
              : `Source provider '${sourceProvider}' is unavailable on target host; fell back to '${candidate.provider}/${modelRes.model}'.`,
            skipReason: null,
          };
        }
      }

      return {
        provider: sourceProvider,
        model: null,
        preserveMode: false,
        preserveThinking: false,
        fallbackReason: null,
        skipReason: `No ready provider with an available model on target host for '${sourceProvider}'.`,
      };
    } catch {
      if (sourceModel) {
        return {
          provider: sourceProvider,
          model: sourceModel,
          preserveMode: true,
          preserveThinking: true,
          fallbackReason: null,
          skipReason: null,
        };
      }
      return {
        provider: sourceProvider,
        model: null,
        preserveMode: false,
        preserveThinking: false,
        fallbackReason: null,
        skipReason: `Failed to resolve target provider/model for '${sourceProvider}'.`,
      };
    }
  }

  private buildCarryoverAutoPrompt(
    basePrompt: string,
    primaryAgent: CrossHostAgentCarryoverItem | null,
  ): string {
    const cleanBase = redactSecrets(basePrompt);
    if (!primaryAgent) return cleanBase;
    const contextLines: string[] = [];
    if (primaryAgent.recentTurns.length > 0) {
      contextLines.push("", "Previous agent recent turns:");
      for (const turn of primaryAgent.recentTurns) {
        const q = turn.promptPreview ? redactSecrets(turn.promptPreview).trim() : "";
        const a = turn.resultSummary ? redactSecrets(turn.resultSummary).trim() : "";
        const files =
          turn.changedFiles.length > 0
            ? ` (changed: ${turn.changedFiles.slice(0, 10).join(", ")})`
            : "";
        if (q || a) {
          contextLines.push(
            `- ${q ? `Task: ${q}` : ""}${q && a ? " -> " : ""}${a ? `Result: ${a}` : ""}${files}`,
          );
        }
      }
    }
    if (primaryAgent.timelineTail.length > 0) {
      contextLines.push("", "Previous agent recent messages:");
      for (const item of primaryAgent.timelineTail.slice(-6)) {
        contextLines.push(`- [${item.role}] ${redactSecrets(item.text)}`);
      }
    }
    return contextLines.length > 0
      ? redactSecrets(`${cleanBase}\n${contextLines.join("\n")}`)
      : cleanBase;
  }

  private fitCarryoverTimelineCardData(
    cardData: CrossHostAgentCarryoverTimelineData,
  ): CrossHostAgentCarryoverTimelineData {
    const fits = (candidate: CrossHostAgentCarryoverTimelineData) =>
      Buffer.byteLength(JSON.stringify(candidate), "utf8") <= MAX_TIMELINE_CARD_DATA_BYTES;
    if (fits(cardData)) return cardData;

    let current: CrossHostAgentCarryoverTimelineData = {
      ...cardData,
      timelineTail: [...cardData.timelineTail],
      recentTurns: [...cardData.recentTurns],
    };
    while (current.timelineTail.length > 0 && !fits(current)) {
      current.timelineTail.shift();
    }
    while (current.recentTurns.length > 0 && !fits(current)) {
      current.recentTurns.pop();
    }
    if (!fits(current) && current.handoffNote) {
      current = {
        ...current,
        handoffNote: `${Array.from(current.handoffNote).slice(0, 400).join("")}…`,
      };
    }
    return current;
  }

  private async appendCarryoverTimelineCard(params: {
    agentHandle: unknown;
    sourceHostId: string;
    sourceHostLabel: string;
    sourceWorkspaceId: string;
    carryover: CrossHostAgentCarryoverItem;
    effectiveProvider: string;
    effectiveModel: string | null;
    fallbackReason: string | null;
    handoffNote: string | null;
    openAnnotationCount: number;
    completedAt: string;
  }): Promise<string | null> {
    const timeline = (
      params.agentHandle as {
        timeline?: { append?: (item: unknown) => Promise<unknown> };
      } | null
    )?.timeline;
    if (typeof timeline?.append !== "function") {
      return null;
    }
    const rawNote = params.handoffNote?.trim() ? redactSecrets(params.handoffNote.trim()) : null;
    const cardData = this.fitCarryoverTimelineCardData({
      kind: TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_KIND,
      version: TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_VERSION,
      sourceHostId: params.sourceHostId,
      sourceHostLabel: params.sourceHostLabel,
      sourceWorkspaceId: params.sourceWorkspaceId,
      sourceAgentId: params.carryover.sourceAgentId,
      sourceProvider: params.carryover.provider,
      sourceModel: params.carryover.model ?? null,
      effectiveProvider: params.effectiveProvider,
      effectiveModel: params.effectiveModel,
      providerFallbackReason: params.fallbackReason,
      agentHarnessRole: params.carryover.agentHarness?.role ?? null,
      agentHarnessPhase: params.carryover.agentHarness?.phase ?? null,
      agentHarnessTier: params.carryover.agentHarness?.currentTier ?? null,
      handoffNote: rawNote,
      openAnnotationCount: params.openAnnotationCount,
      mirrorRelativePath: ".paseo/HANDOFF.md",
      recentTurns: params.carryover.recentTurns,
      timelineTail: params.carryover.timelineTail,
      landedAt: params.completedAt,
    });
    try {
      await timeline.append({
        type: "plugin",
        id: `carryover_${crypto.randomUUID()}`,
        kind: TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_KIND,
        version: TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_VERSION,
        data: cardData,
      });
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Failed to append carryover timeline card: ${msg}`;
    }
  }

  private async reconstructTargetAgents(params: {
    input: TeamCollabHandoffCrossHostImportStartInput;
    targetWorkspaceId: string;
    targetWorkspacePath: string;
    reusedWorkspace: boolean;
    openAnnotationCount: number;
    completedAt: string;
    paseo: PaseoApiType;
  }): Promise<{
    launchedAgentId: string | null;
    launchedAgentIds: string[];
    reusedAgentIds: string[];
    launchedAgentProvider: string | null;
    launchAgentWarning: string | null;
  }> {
    const { input, targetWorkspaceId, targetWorkspacePath, paseo } = params;
    const collab = input.collaboration;
    const carryoverPayload = collab.agentCarryover;
    const sourceAgents = carryoverPayload?.agents ?? [];
    const shouldCarryover = input.carryoverAgents !== false && sourceAgents.length > 0;
    const baseLaunchPrompt = input.launchAgentPrompt?.trim() ?? "";
    const hasAutoPrompt = baseLaunchPrompt.length > 0;

    if ((!shouldCarryover && !hasAutoPrompt) || !paseo?.workspaces?.ref) {
      return {
        launchedAgentId: null,
        launchedAgentIds: [],
        reusedAgentIds: [],
        launchedAgentProvider: null,
        launchAgentWarning: null,
      };
    }

    const orderedCarryover: CrossHostAgentCarryoverItem[] = shouldCarryover
      ? [
          ...sourceAgents.filter((a) => a.sourceAgentId === carryoverPayload?.primaryAgentId),
          ...sourceAgents.filter((a) => a.sourceAgentId !== carryoverPayload?.primaryAgentId),
        ].slice(0, MAX_CARRYOVER_AGENTS)
      : [];

    const warnings: string[] = [];

    // On A -> B -> A reuse, prefer existing top-level non-archived agents on target instead of
    // duplicating tabs (even when auto-prompt is requested).
    if (params.reusedWorkspace && (shouldCarryover || hasAutoPrompt)) {
      const normTargetPath = targetWorkspacePath ? safeRealpath(targetWorkspacePath) : "";
      const allExisting = await this.listActiveAgents(paseo);
      const matchingWs = allExisting.filter(
        (ag) =>
          ag.workspaceId === targetWorkspaceId ||
          (!ag.workspaceId && normTargetPath && ag.cwd && safeRealpath(ag.cwd) === normTargetPath),
      );
      const topLevelExisting = matchingWs.filter((ag) => !ag.parentAgentId);
      const existingOnTarget = (topLevelExisting.length > 0 ? topLevelExisting : matchingWs).sort(
        (a, b) => {
          const aLive = a.status && a.status !== "closed" ? 1 : 0;
          const bLive = b.status && b.status !== "closed" ? 1 : 0;
          if (aLive !== bLive) return bLive - aLive;
          return (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "");
        },
      );

      if (existingOnTarget.length > 0) {
        const primaryExisting = existingOnTarget[0]!;
        const primaryCarryover = orderedCarryover[0] ?? null;
        const primaryRef = paseo.agents?.ref ? paseo.agents.ref(primaryExisting.id) : null;
        let reuseSucceeded = true;

        if (hasAutoPrompt) {
          const sendPrompt = this.buildCarryoverAutoPrompt(baseLaunchPrompt, primaryCarryover);
          const sendFn = (primaryRef as { send?: (text: string) => Promise<unknown> } | null)?.send;
          if (typeof sendFn === "function") {
            try {
              await sendFn.call(primaryRef, sendPrompt);
              if (primaryCarryover && primaryRef) {
                const appendWarn = await this.appendCarryoverTimelineCard({
                  agentHandle: primaryRef,
                  sourceHostId: collab.sourceHostId,
                  sourceHostLabel: collab.sourceHostLabel ?? collab.sourceHostId,
                  sourceWorkspaceId: collab.sourceWorkspaceId,
                  carryover: primaryCarryover,
                  effectiveProvider: primaryExisting.provider ?? primaryCarryover.provider,
                  effectiveModel: primaryExisting.model ?? primaryCarryover.model ?? null,
                  fallbackReason: null,
                  handoffNote: collab.handoffNote ?? null,
                  openAnnotationCount: params.openAnnotationCount,
                  completedAt: params.completedAt,
                });
                if (appendWarn) warnings.push(appendWarn);
              }
            } catch (err) {
              reuseSucceeded = false;
              const errMsg = err instanceof Error ? err.message : String(err);
              warnings.push(
                `Failed to deliver prompt to reused agent '${primaryExisting.id}' (${errMsg}); creating a fresh agent instead.`,
              );
            }
          } else {
            reuseSucceeded = false;
            warnings.push(
              `Reused agent '${primaryExisting.id}' does not support direct prompt delivery; creating a fresh agent instead.`,
            );
          }
        } else if (primaryCarryover) {
          if (primaryExisting.status !== "closed" && primaryRef) {
            const appendWarn = await this.appendCarryoverTimelineCard({
              agentHandle: primaryRef,
              sourceHostId: collab.sourceHostId,
              sourceHostLabel: collab.sourceHostLabel ?? collab.sourceHostId,
              sourceWorkspaceId: collab.sourceWorkspaceId,
              carryover: primaryCarryover,
              effectiveProvider: primaryExisting.provider ?? primaryCarryover.provider,
              effectiveModel: primaryExisting.model ?? primaryCarryover.model ?? null,
              fallbackReason: null,
              handoffNote: collab.handoffNote ?? null,
              openAnnotationCount: params.openAnnotationCount,
              completedAt: params.completedAt,
            });
            if (appendWarn) warnings.push(appendWarn);
          } else {
            warnings.push(
              `Existing workspace agent(s) on target are closed; skipped timeline card injection to keep them unloaded. See .paseo/HANDOFF.md for carryover context.`,
            );
          }
        }

        if (reuseSucceeded) {
          return {
            launchedAgentId: primaryExisting.id,
            launchedAgentIds: [],
            reusedAgentIds: existingOnTarget.map((ag) => ag.id),
            launchedAgentProvider: primaryExisting.provider ?? null,
            launchAgentWarning: warnings.length > 0 ? warnings.join(" ") : null,
          };
        }
      }
    }

    const wsHandle = paseo.workspaces.ref(targetWorkspaceId);
    if (typeof wsHandle?.agents?.create !== "function") {
      return {
        launchedAgentId: null,
        launchedAgentIds: [],
        reusedAgentIds: [],
        launchedAgentProvider: null,
        launchAgentWarning: "Target workspace handle does not support creating agents.",
      };
    }

    const createdIds: string[] = [];
    let primaryEffectiveProvider: string | null = null;

    const targets: Array<{
      carryover: CrossHostAgentCarryoverItem | null;
      prompt?: string;
    }> =
      orderedCarryover.length > 0
        ? orderedCarryover.map((item, idx) => ({
            carryover: item,
            ...(idx === 0 && hasAutoPrompt
              ? { prompt: this.buildCarryoverAutoPrompt(baseLaunchPrompt, item) }
              : {}),
          }))
        : [{ carryover: null, prompt: this.buildCarryoverAutoPrompt(baseLaunchPrompt, null) }];

    for (let i = 0; i < targets.length; i += 1) {
      const entry = targets[i]!;
      const sourceItem = entry.carryover;
      const sourceProvider = sourceItem?.provider ?? "claude";
      const sourceModel = sourceItem?.model ?? null;
      const resolved = await this.resolveTargetProviderForCarryover({
        paseo,
        targetWorkspacePath,
        sourceProvider,
        sourceModel,
      });
      if (resolved.skipReason || !resolved.model) {
        warnings.push(
          resolved.skipReason ??
            `Skipped creating agent for '${sourceProvider}': no model available on target host.`,
        );
        continue;
      }
      if (resolved.fallbackReason) {
        warnings.push(resolved.fallbackReason);
      }

      const providerSpec = `${resolved.provider}/${resolved.model}`;
      const labels = sourceItem ? this.sanitizeCarryoverLabels(sourceItem.labels) : {};
      if (sourceItem?.agentHarness?.role && !labels.role) {
        labels.role = sourceItem.agentHarness.role;
      }

      try {
        const hasOptionalSettings = Boolean(
          (resolved.preserveMode && sourceItem?.modeId) ||
          (resolved.preserveThinking && sourceItem?.thinkingOptionId),
        );
        let created: Awaited<ReturnType<typeof wsHandle.agents.create>> | null = null;
        try {
          created = await wsHandle.agents.create({
            config: {
              provider: providerSpec,
              ...(resolved.preserveMode && sourceItem?.modeId ? { modeId: sourceItem.modeId } : {}),
              ...(resolved.preserveThinking && sourceItem?.thinkingOptionId
                ? { thinkingOptionId: sourceItem.thinkingOptionId }
                : {}),
            },
            ...(sourceItem?.title ? { title: sourceItem.title } : {}),
            ...(Object.keys(labels).length > 0 ? { labels } : {}),
            ...(entry.prompt ? { prompt: entry.prompt } : {}),
          });
        } catch (initialErr) {
          if (!hasOptionalSettings) {
            throw initialErr;
          }
          const initialMsg = initialErr instanceof Error ? initialErr.message : String(initialErr);
          warnings.push(
            `Retried creating agent (${providerSpec}) without optional mode/thinking settings after error: ${initialMsg}`,
          );
          created = await wsHandle.agents.create({
            config: { provider: providerSpec },
            ...(sourceItem?.title ? { title: sourceItem.title } : {}),
            ...(Object.keys(labels).length > 0 ? { labels } : {}),
            ...(entry.prompt ? { prompt: entry.prompt } : {}),
          });
        }
        const createdId = created?.id ?? null;
        if (createdId) {
          createdIds.push(createdId);
          if (i === 0) {
            primaryEffectiveProvider = providerSpec;
          }
          if (sourceItem) {
            const appendWarn = await this.appendCarryoverTimelineCard({
              agentHandle: created,
              sourceHostId: collab.sourceHostId,
              sourceHostLabel: collab.sourceHostLabel ?? collab.sourceHostId,
              sourceWorkspaceId: collab.sourceWorkspaceId,
              carryover: sourceItem,
              effectiveProvider: resolved.provider,
              effectiveModel: resolved.model,
              fallbackReason: resolved.fallbackReason,
              handoffNote: collab.handoffNote ?? null,
              openAnnotationCount: params.openAnnotationCount,
              completedAt: params.completedAt,
            });
            if (appendWarn) warnings.push(appendWarn);
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to create target agent (${providerSpec}): ${errMsg}`);
      }
    }

    return {
      launchedAgentId: createdIds[0] ?? null,
      launchedAgentIds: createdIds,
      reusedAgentIds: [],
      launchedAgentProvider: primaryEffectiveProvider,
      launchAgentWarning: warnings.length > 0 ? warnings.join(" ") : null,
    };
  }

  private async finalizeImportedWorkspace(params: {
    input: TeamCollabHandoffCrossHostImportStartInput;
    identity: CrossHostIdentity;
    lineageId: string;
    targetProjectId: string;
    targetWorkspaceId: string;
    targetWorkspacePath: string;
    resolvedBranch: string;
    resolution: CrossHostBranchPlan["resolution"];
    reusedWorkspace: boolean;
    createdNewProject: boolean;
    owner: WorkspaceOwnerMetadata | null;
    pendingTeam: PendingTeamMetadata | null;
    paseo: PaseoApiType;
  }): Promise<CrossHostImportResult> {
    const { input, identity, lineageId, targetWorkspaceId, targetWorkspacePath } = params;
    const completedAt = new Date(this.now()).toISOString();
    const collab = input.collaboration;

    const incomingHandoffId = `hof_xfr_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const toMemberId = params.owner ? params.owner.id : null;
    const toMemberName = params.owner ? params.owner.name : null;
    const toTeamId = params.pendingTeam
      ? params.pendingTeam.teamId
      : normalizeTeamSlug(collab.targetTeamId);

    const latestSourceEvent = [...collab.events].sort((a, b) => b.seq - a.seq)[0] ?? null;
    const { actionKind: effectiveActionKind, status: effectiveStatus } =
      this.resolveCollaborationActionAndStatus(collab);
    const effectiveResultSummary =
      collab.resultSummary ?? latestSourceEvent?.resultSummarySnapshot ?? null;
    const effectivePrUrl = collab.prUrl ?? latestSourceEvent?.prUrl ?? null;
    const effectiveChangedFiles = Array.from(
      new Set(
        [...(collab.changedFiles ?? []), ...(latestSourceEvent?.changedFiles ?? [])]
          .map((f) => f.trim())
          .filter(Boolean),
      ),
    ).slice(0, 100);
    const effectiveChecklist =
      collab.checklist.length > 0 ? collab.checklist : (latestSourceEvent?.checklist ?? []);

    this.usageLedger.mergeCrossHostHandoffContext({
      workspaceId: targetWorkspaceId,
      lineageId,
      events: collab.events,
      annotations: collab.annotations,
      incomingEvent: {
        handoffId: incomingHandoffId,
        workspaceId: targetWorkspaceId,
        actionKind: effectiveActionKind,
        status: effectiveStatus,
        fromOwnerId: collab.actorMemberId ?? null,
        fromOwnerName: collab.actorMemberName ?? null,
        fromTeamId: normalizeTeamSlug(collab.actorTeamId),
        toTargetKind: params.owner ? "member" : "team",
        toMemberId,
        toMemberName,
        toTeamId,
        note: collab.handoffNote ?? null,
        checklist: effectiveChecklist,
        gitBranch: params.resolvedBranch,
        isDirty: input.manifest.sourceDigest.isDirty ?? null,
        dirtyFileCount: input.manifest.sourceDigest.dirtyFileCount ?? null,
        prUrl: effectivePrUrl,
        resultSummarySnapshot: effectiveResultSummary,
        changedFiles: effectiveChangedFiles,
        createdAt: completedAt,
        lineageId,
        sourceHostId: collab.sourceHostId,
        targetHostId: identity.hostId,
        targetWorkspaceId,
      },
    });

    const events = this.usageLedger.listWorkspaceHandoffEvents(targetWorkspaceId, { limit: 20 });
    const annotations = this.usageLedger.listWorkspaceAnnotations(targetWorkspaceId);
    const briefs = await this.triageMonitor.buildWorkspaceHandoffBriefs([
      {
        id: targetWorkspaceId,
        workspaceDirectory: targetWorkspacePath,
        projectRootPath: targetWorkspacePath,
        branch: params.resolvedBranch,
        metadata: {
          [TEAM_COLLAB_LINEAGE_ID_META_KEY]: lineageId,
          ...(params.owner ? { [TEAM_COLLAB_OWNER_META_KEY]: params.owner } : {}),
          ...(params.pendingTeam
            ? { [TEAM_COLLAB_PENDING_TEAM_META_KEY]: params.pendingTeam }
            : {}),
        },
      },
    ]);
    const baseBrief = briefs[0] ?? null;
    const synthesizedChangedFiles =
      effectiveChangedFiles.length > 0
        ? {
            files: effectiveChangedFiles.slice(0, 8),
            totalFiles: effectiveChangedFiles.length,
            editCount: 0,
            shellCount: 0,
          }
        : null;
    let mirrorBrief: WorkspaceHandoffBrief | null = null;
    if (baseBrief) {
      mirrorBrief = {
        ...baseBrief,
        blockingSummary: baseBrief.blockingSummary ?? collab.blockingSummary ?? null,
        resultSummary: baseBrief.resultSummary ?? effectiveResultSummary,
        prUrl: baseBrief.prUrl ?? effectivePrUrl,
        changedFiles: baseBrief.changedFiles ?? synthesizedChangedFiles,
      };
    } else if (
      collab.blockingSummary ||
      effectiveResultSummary ||
      effectivePrUrl ||
      synthesizedChangedFiles
    ) {
      mirrorBrief = {
        workspaceId: targetWorkspaceId,
        previousOwnerId: collab.actorMemberId ?? null,
        previousOwnerName: collab.actorMemberName ?? null,
        currentOwnerId: params.owner?.id ?? null,
        currentOwnerName: params.owner?.name ?? null,
        assignedAt: completedAt,
        branch: params.resolvedBranch,
        isDirty: input.manifest.sourceDigest.isDirty ?? null,
        dirtyFileCount: input.manifest.sourceDigest.dirtyFileCount ?? null,
        lastTurnAt: null,
        lastTurnOwnerName: null,
        promptPreview: null,
        resultSummary: effectiveResultSummary,
        changedFiles: synthesizedChangedFiles,
        toolCallCount: 0,
        prUrl: effectivePrUrl,
        stopKind: null,
        asksUser: false,
        blockingSummary: collab.blockingSummary ?? null,
        handoffId: events[0]?.handoffId ?? incomingHandoffId,
        status: effectiveStatus,
        pendingTeamId: params.pendingTeam?.teamId ?? null,
        pendingTeamStatus: params.pendingTeam?.status ?? null,
        fromTeamId: normalizeTeamSlug(collab.actorTeamId),
        toTeamId,
        note: collab.handoffNote ?? null,
        openAnnotationCount: annotations.filter((a) => a.status === "open").length,
        openActionRequiredCount: annotations.filter(
          (a) => a.status === "open" && a.kind === "action_required",
        ).length,
        hopCount: events[0]?.seq ?? 1,
        lineageId,
      };
    }

    const mirrorRes = await syncHandoffFileMirror({
      workspaceId: targetWorkspaceId,
      workspaceDir: targetWorkspacePath,
      owner: params.owner,
      pendingTeam: params.pendingTeam,
      brief: mirrorBrief,
      events,
      annotations,
      agentCarryover: input.carryoverAgents !== false ? (collab.agentCarryover ?? null) : null,
      generatedAt: completedAt,
    });

    const annCounts = this.usageLedger
      .getAnnotationCountsByWorkspaceIds([targetWorkspaceId])
      .get(targetWorkspaceId);
    const latestEvent = events[0] ?? null;
    if (latestEvent) {
      let targetWsMetadata: Record<string, unknown> | undefined;
      try {
        const wsHandle = params.paseo?.workspaces?.ref?.(targetWorkspaceId);
        const snap =
          wsHandle?.current?.() ?? (await wsHandle?.refresh?.().catch(() => null)) ?? null;
        if (snap?.metadata && typeof snap.metadata === "object" && !Array.isArray(snap.metadata)) {
          targetWsMetadata = { ...(snap.metadata as Record<string, unknown>) };
        }
      } catch {
        // Ignore target workspace metadata lookup failures
      }
      if (params.owner) {
        targetWsMetadata = {
          ...targetWsMetadata,
          [TEAM_COLLAB_OWNER_META_KEY]: params.owner,
        };
      }
      this.triageMonitor.notifyHandoffEvent({
        workspaceId: targetWorkspaceId,
        workspaceTitle: input.manifest.sourceWorkspaceTitle ?? params.resolvedBranch,
        event: latestEvent,
        openActionRequiredCount: annCounts?.openActionRequiredCount ?? 0,
        hostId: identity.hostId,
        hostLabel: identity.hostLabel,
        workspaceMetadata: targetWsMetadata,
      });
    }

    const agentLaunch = await this.reconstructTargetAgents({
      input,
      targetWorkspaceId,
      targetWorkspacePath,
      reusedWorkspace: params.reusedWorkspace,
      openAnnotationCount:
        annCounts?.openAnnotationCount ?? annotations.filter((a) => a.status === "open").length,
      completedAt,
      paseo: params.paseo,
    });

    return {
      transferId: input.transferId,
      lineageId,
      targetHostId: identity.hostId,
      targetHostLabel: identity.hostLabel,
      targetProjectId: params.targetProjectId,
      targetWorkspaceId,
      targetWorkspacePath,
      targetBranch: params.resolvedBranch,
      targetCommitSha: input.manifest.sourceDigest.sourceHeadSha,
      branchResolution: params.resolution,
      reusedWorkspace: params.reusedWorkspace,
      createdNewProject: params.createdNewProject,
      mirrorSynced: mirrorRes.synced,
      launchedAgentId: agentLaunch.launchedAgentId,
      ...(agentLaunch.launchedAgentIds.length > 0
        ? { launchedAgentIds: agentLaunch.launchedAgentIds }
        : {}),
      ...(agentLaunch.reusedAgentIds.length > 0
        ? { reusedAgentIds: agentLaunch.reusedAgentIds }
        : {}),
      ...(agentLaunch.launchedAgentProvider
        ? { launchedAgentProvider: agentLaunch.launchedAgentProvider }
        : {}),
      ...(agentLaunch.launchAgentWarning
        ? { launchAgentWarning: agentLaunch.launchAgentWarning }
        : {}),
      completedAt,
    };
  }

  // -------------------------------------------------------------------------
  // RPC 9 & 10: Job Status & Idempotent Transfer Status
  // -------------------------------------------------------------------------
  async getJobStatus(
    input: TeamCollabHandoffCrossHostJobStatusInput,
  ): Promise<TeamCollabHandoffCrossHostJobStatusOutput> {
    const job = this.jobs.get(input.jobId);
    if (!job) {
      return {
        ok: true,
        found: false,
        jobId: input.jobId,
        kind: null,
        status: null,
        phase: null,
        progress: null,
        transferId: null,
        exportId: null,
        manifest: null,
        importResult: null,
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: null,
      };
    }
    return {
      ok: true,
      found: true,
      jobId: job.jobId,
      kind: job.kind,
      status: job.status,
      phase: job.phase,
      progress: job.progress,
      transferId: job.transferId,
      exportId: job.exportId,
      manifest: job.manifest,
      ...(job.agentCarryover ? { agentCarryover: job.agentCarryover } : {}),
      importResult: job.importResult,
      transferResult: job.transferResult,
      errorCode: job.errorCode,
      message: job.message,
      updatedAt: job.updatedAt,
    };
  }

  async getTransferStatus(
    input: TeamCollabHandoffCrossHostStatusInput,
  ): Promise<TeamCollabHandoffCrossHostStatusOutput> {
    const record = this.usageLedger.getCrossHostTransfer(input.transferId);
    if (record) {
      return {
        ok: true,
        found: true,
        transferId: record.transferId,
        status: record.status,
        importResult: record.importResult,
        errorCode: record.errorCode,
        message: record.message,
        updatedAt: record.updatedAt,
      };
    }

    const activeJobId = this.activeImportJobByTransferId.get(input.transferId);
    const activeJob = activeJobId ? this.jobs.get(activeJobId) : undefined;
    if (activeJob) {
      let transferStatus: "succeeded" | "failed" | "importing" = "importing";
      if (activeJob.status === "succeeded") {
        transferStatus = "succeeded";
      } else if (activeJob.status === "failed") {
        transferStatus = "failed";
      }
      return {
        ok: true,
        found: true,
        transferId: input.transferId,
        status: transferStatus,
        importResult: activeJob.importResult,
        errorCode: activeJob.errorCode,
        message: activeJob.message,
        updatedAt: activeJob.updatedAt,
      };
    }

    return {
      ok: true,
      found: false,
      transferId: input.transferId,
      status: null,
      importResult: null,
      errorCode: null,
      message: null,
      updatedAt: null,
    };
  }

  // -------------------------------------------------------------------------
  // RPC 11: Commit Source (Phase 2 TOCTOU Check + Lock + Optional Archive)
  // -------------------------------------------------------------------------
  async commitSource(
    input: TeamCollabHandoffCrossHostCommitSourceInput,
    paseo: PaseoApiType,
  ): Promise<TeamCollabHandoffCrossHostCommitSourceOutput> {
    const existingCommit = this.usageLedger.getCrossHostSourceCommit(input.transferId);
    if (existingCommit) {
      return {
        ok: true,
        workspaceId: existingCommit.workspaceId,
        transferId: existingCommit.transferId,
        archived: existingCommit.archived,
        archiveWarnings: [],
        migratedTo: existingCommit.migratedTo,
        event: existingCommit.event,
        errorCode: null,
        message: null,
      };
    }

    const lookup = await this.inspectWorkspaceSnapshot(input.workspaceId, paseo);
    if (lookup.status !== "found") {
      return {
        ok: false,
        workspaceId: input.workspaceId,
        transferId: input.transferId,
        archived: false,
        archiveWarnings: [],
        migratedTo: null,
        event: null,
        errorCode: lookup.status === "not_found" ? "workspace_not_found" : "transfer_failed",
        message:
          lookup.status === "not_found"
            ? `Workspace not found: ${input.workspaceId}`
            : lookup.message,
      };
    }
    const snap = lookup.snapshot;

    const existingMigratedTo = parseWorkspaceMigratedToMetadata(snap.metadata);
    if (existingMigratedTo && existingMigratedTo.transferId !== input.transferId) {
      return {
        ok: false,
        workspaceId: input.workspaceId,
        transferId: input.transferId,
        archived: false,
        archiveWarnings: [],
        migratedTo: existingMigratedTo,
        event: null,
        errorCode: "already_migrated",
        message: "Workspace has already been migrated to another transfer.",
      };
    }

    const workspaceDir = snap.workspaceDirectory ?? snap.projectRootPath ?? "";
    const eligibility = await inspectGitEligibilityAndFingerprint(workspaceDir);
    if (!eligibility.ok) {
      return {
        ok: false,
        workspaceId: input.workspaceId,
        transferId: input.transferId,
        archived: false,
        archiveWarnings: [],
        migratedTo: null,
        event: null,
        errorCode: eligibility.errorCode,
        message: eligibility.message,
      };
    }

    const projectLockKey = resolveProjectLockKey({ gitCommonDir: eligibility.gitCommonDir });
    const identity = await this.resolveHostIdentity(paseo);

    return this.attributionGuard.runProjectAndWorkspaceMutation(
      projectLockKey,
      input.workspaceId,
      async () => {
        const lockedExistingCommit = this.usageLedger.getCrossHostSourceCommit(input.transferId);
        if (lockedExistingCommit) {
          return {
            ok: true,
            workspaceId: lockedExistingCommit.workspaceId,
            transferId: lockedExistingCommit.transferId,
            archived: lockedExistingCommit.archived,
            archiveWarnings: [],
            migratedTo: lockedExistingCommit.migratedTo,
            event: lockedExistingCommit.event,
            errorCode: null,
            message: null,
          };
        }

        const latestLookup = await this.inspectWorkspaceSnapshot(input.workspaceId, paseo);
        if (latestLookup.status !== "found") {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            transferId: input.transferId,
            archived: false,
            archiveWarnings: [],
            migratedTo: null,
            event: null,
            errorCode:
              latestLookup.status === "not_found" ? "workspace_not_found" : "transfer_failed",
            message:
              latestLookup.status === "not_found"
                ? `Workspace not found: ${input.workspaceId}`
                : latestLookup.message,
          };
        }
        const latestSnap = latestLookup.snapshot;
        const latestMigratedTo = parseWorkspaceMigratedToMetadata(latestSnap?.metadata);
        if (latestMigratedTo && latestMigratedTo.transferId !== input.transferId) {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            transferId: input.transferId,
            archived: false,
            archiveWarnings: [],
            migratedTo: latestMigratedTo,
            event: null,
            errorCode: "already_migrated",
            message: "Workspace has already been migrated to another transfer.",
          };
        }

        const currentDigest = await inspectWorkingTreeDigest(workspaceDir);
        if (!currentDigest.ok) {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            transferId: input.transferId,
            archived: false,
            archiveWarnings: [],
            migratedTo: null,
            event: null,
            errorCode: currentDigest.errorCode,
            message: currentDigest.message,
          };
        }

        if (
          currentDigest.sourceHeadSha !== input.expectedSourceDigest.sourceHeadSha ||
          currentDigest.workingTreeDigest !== input.expectedSourceDigest.workingTreeDigest
        ) {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            transferId: input.transferId,
            archived: false,
            archiveWarnings: [],
            migratedTo: null,
            event: null,
            errorCode: "source_modified_during_transfer",
            message:
              "Source workspace was modified during cross-host transfer; aborted locking and archival to preserve local changes.",
          };
        }

        const migratedAt = new Date(this.now()).toISOString();
        const migratedTo: MigratedToMetadata = {
          targetHostId: input.targetHostId,
          targetHostLabel: input.targetHostLabel,
          targetWorkspaceId: input.targetWorkspaceId,
          targetBranch: input.targetBranch,
          targetCommitSha: input.targetCommitSha,
          lineageId: input.lineageId,
          transferId: input.transferId,
          migratedAt,
        };

        await this.attributionGuard.lockWorkspaceForMigrationUnlocked(
          {
            workspaceId: input.workspaceId,
            lineageId: input.lineageId,
            migratedTo,
          },
          paseo,
        );

        const roster = this.getRosterMembers();
        const actorMember = input.actorMemberId
          ? (roster.find((m) => m.id === input.actorMemberId) ?? null)
          : null;
        const targetMember =
          input.targetKind === "member" && input.targetMemberId
            ? (roster.find((m) => m.id === input.targetMemberId) ?? null)
            : null;

        const priorEvents = this.usageLedger.listWorkspaceHandoffEvents(input.workspaceId, {
          limit: 20,
        });
        const annotations = this.usageLedger.listWorkspaceAnnotations(input.workspaceId);
        const sourceSummary = await this.collectWorkspaceSummarySnapshot({
          workspaceId: input.workspaceId,
          workspaceDir,
          snap,
          events: priorEvents,
          annotations,
          dirtyFiles: currentDigest.dirtyFiles,
        });
        const commitActionKind: HandoffActionKind =
          input.actionKind === "return_changes" || sourceSummary.openActionRequiredCount > 0
            ? "return_changes"
            : "handoff";
        const commitStatus =
          commitActionKind === "return_changes" ? "changes_requested" : "handed_off";

        const event = this.usageLedger.appendHandoffEvent({
          handoffId: `hof_src_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
          workspaceId: input.workspaceId,
          actionKind: commitActionKind,
          status: commitStatus,
          fromOwnerId: actorMember?.id ?? input.actorMemberId ?? null,
          fromOwnerName: actorMember?.name ?? input.actorMemberId ?? null,
          fromTeamId: normalizeTeamSlug(input.actorTeamId),
          toTargetKind: input.targetKind ?? "team",
          toMemberId: input.targetKind === "member" ? (input.targetMemberId ?? null) : null,
          toMemberName:
            input.targetKind === "member"
              ? (targetMember?.name ?? input.targetMemberId ?? null)
              : null,
          toTeamId: normalizeTeamSlug(input.targetTeamId),
          note: input.note ?? null,
          checklist: priorEvents[0]?.checklist ?? [],
          gitBranch: currentDigest.sourceBranch,
          isDirty: currentDigest.isDirty,
          dirtyFileCount: currentDigest.dirtyFileCount,
          prUrl: sourceSummary.prUrl,
          resultSummarySnapshot: sourceSummary.resultSummary,
          changedFiles: sourceSummary.changedFiles,
          createdAt: migratedAt,
          lineageId: input.lineageId,
          sourceHostId: identity.hostId,
          targetHostId: input.targetHostId,
          targetWorkspaceId: input.targetWorkspaceId,
        });

        let previousOwnerSnapshot: { id: string; name: string } | null = null;
        if (actorMember) {
          previousOwnerSnapshot = { id: actorMember.id, name: actorMember.name };
        } else if (input.actorMemberId) {
          previousOwnerSnapshot = { id: input.actorMemberId, name: input.actorMemberId };
        }

        this.usageLedger.recordWorkspaceHandoff({
          workspaceId: input.workspaceId,
          previousOwner: previousOwnerSnapshot,
          currentOwner: null,
          assignedAt: migratedAt,
          lineageId: input.lineageId,
          migratedTo,
        });

        if (!input.archiveSource && workspaceDir) {
          const events = this.usageLedger.listWorkspaceHandoffEvents(input.workspaceId, {
            limit: 20,
          });
          await syncHandoffFileMirror({
            workspaceId: input.workspaceId,
            workspaceDir,
            owner: null,
            pendingTeam: null,
            brief: sourceSummary.brief,
            events,
            annotations,
            generatedAt: migratedAt,
          });
        }

        let archived = false;
        let archiveWarnings: string[] = [];
        if (input.archiveSource && typeof paseo?.workspaces?.archive === "function") {
          const archiveRes = await archiveWorkspaceWithOptions(paseo.workspaces, input.workspaceId);
          const verification = verifyWorkspaceArchiveResult(archiveRes);
          if (verification.ok) {
            archived = true;
          } else {
            archived = false;
            archiveWarnings = verification.warnings?.length
              ? verification.warnings
              : [verification.error];
          }
        }

        this.usageLedger.saveCrossHostSourceCommit({
          transferId: input.transferId,
          workspaceId: input.workspaceId,
          archived,
          migratedTo,
          event,
          committedAt: migratedAt,
        });

        this.onWorkspaceMutated?.();
        return {
          ok: true,
          workspaceId: input.workspaceId,
          transferId: input.transferId,
          archived,
          archiveWarnings,
          migratedTo,
          event,
          errorCode: null,
          message: null,
        };
      },
    );
  }

  // -------------------------------------------------------------------------
  // RPC 12: Manual Force Unlock Escape Hatch
  // -------------------------------------------------------------------------
  async unlock(
    input: TeamCollabHandoffCrossHostUnlockInput,
    paseo: PaseoApiType,
  ): Promise<TeamCollabHandoffCrossHostUnlockOutput> {
    const lookup = await this.inspectWorkspaceSnapshot(input.workspaceId, paseo);
    if (lookup.status !== "found") {
      return {
        ok: false,
        workspaceId: input.workspaceId,
        unlocked: false,
        previousMigratedTo: null,
        errorCode: lookup.status === "not_found" ? "workspace_not_found" : "transfer_failed",
        message:
          lookup.status === "not_found"
            ? `Workspace not found: ${input.workspaceId}`
            : lookup.message,
      };
    }
    const snap = lookup.snapshot;

    const res = await this.attributionGuard.runWorkspaceMutation(input.workspaceId, async () => {
      const unlockRes = await this.attributionGuard.unlockWorkspaceMigrationUnlocked(
        { workspaceId: input.workspaceId },
        paseo,
      );
      this.usageLedger.clearWorkspaceMigratedTo(input.workspaceId);
      const wsDir = snap.workspaceDirectory ?? snap.projectRootPath ?? null;
      if (unlockRes.unlocked && wsDir) {
        const events = this.usageLedger.listWorkspaceHandoffEvents(input.workspaceId, {
          limit: 20,
        });
        const annotations = this.usageLedger.listWorkspaceAnnotations(input.workspaceId);
        await syncHandoffFileMirror({
          workspaceId: input.workspaceId,
          workspaceDir: wsDir,
          owner: null,
          pendingTeam: null,
          brief: null,
          events,
          annotations,
        });
      }
      return unlockRes;
    });

    this.onWorkspaceMutated?.();
    return {
      ok: true,
      workspaceId: input.workspaceId,
      unlocked: res.unlocked,
      previousMigratedTo: res.previousMigratedTo,
      errorCode: null,
      message: null,
    };
  }

  // -------------------------------------------------------------------------
  // RPC 13: Direct Host-to-Host Orchestration (`paseo.hosts.client`)
  // -------------------------------------------------------------------------
  async startTransfer(
    input: TeamCollabHandoffCrossHostTransferStartInput,
    paseo: PaseoApiType,
  ): Promise<TeamCollabHandoffCrossHostTransferStartOutput> {
    const transferId =
      input.transferId?.trim() || `xfr_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

    const lookup = await this.inspectWorkspaceSnapshot(input.workspaceId, paseo);
    if (lookup.status !== "found") {
      return {
        ok: false,
        jobId: null,
        transferId,
        errorCode: lookup.status === "not_found" ? "workspace_not_found" : "transfer_failed",
        message:
          lookup.status === "not_found"
            ? `Workspace not found: ${input.workspaceId}`
            : lookup.message,
        blockedByRunningAgents: [],
      };
    }
    const snap = lookup.snapshot;

    if (parseWorkspaceMigratedToMetadata(snap.metadata)) {
      return {
        ok: false,
        jobId: null,
        transferId,
        errorCode: "already_migrated",
        message: "Workspace has already been migrated out.",
        blockedByRunningAgents: [],
      };
    }

    if (snap.projectKind && snap.projectKind !== "git") {
      return {
        ok: false,
        jobId: null,
        transferId,
        errorCode: "not_git_repository",
        message: "Only Git projects are eligible for cross-host handoff.",
        blockedByRunningAgents: [],
      };
    }

    const workspaceDir = snap.workspaceDirectory ?? snap.projectRootPath ?? "";
    const eligibility = await inspectGitEligibilityAndFingerprint(workspaceDir);
    if (!eligibility.ok) {
      return {
        ok: false,
        jobId: null,
        transferId,
        errorCode: eligibility.errorCode,
        message: eligibility.message,
        blockedByRunningAgents: [],
      };
    }

    const agents = await this.listActiveAgents(paseo);
    const runningAgents = this.findRunningAgentsForWorkspace(
      input.workspaceId,
      workspaceDir,
      agents,
    );
    if (runningAgents.length > 0 && !input.interruptRunning) {
      return {
        ok: false,
        jobId: null,
        transferId,
        errorCode: "running_agents_blocked",
        message: "Running agent session(s) must be stopped before transfer.",
        blockedByRunningAgents: runningAgents,
      };
    }

    if (typeof paseo?.hosts?.client !== "function") {
      return {
        ok: false,
        jobId: null,
        transferId,
        errorCode: "transfer_failed",
        message: "Connected hosts client API is unavailable on this host.",
        blockedByRunningAgents: [],
      };
    }

    const job = this.createJob({
      kind: "transfer",
      transferId,
      phase: "probing",
    });

    void this.runDirectTransferJob({
      jobId: job.jobId,
      transferId,
      input,
      snap,
      workspaceDir,
      fingerprint: eligibility.fingerprint,
      gitCommonDir: eligibility.gitCommonDir,
      runningAgents,
      paseo,
    });

    return {
      ok: true,
      jobId: job.jobId,
      transferId,
      errorCode: null,
      message: null,
      blockedByRunningAgents: [],
    };
  }

  private async runDirectTransferJob(params: {
    jobId: string;
    transferId: string;
    input: TeamCollabHandoffCrossHostTransferStartInput;
    snap: RawWorkspaceSnapshot;
    workspaceDir: string;
    fingerprint: CrossHostGitFingerprint;
    gitCommonDir: string;
    runningAgents: readonly HandoffBlockedRunningAgent[];
    paseo: PaseoApiType;
  }): Promise<void> {
    const { jobId, transferId, input, paseo } = params;
    let remoteClient: Awaited<ReturnType<PaseoApiType["hosts"]["client"]>> | null = null;
    const invokeRemote = async <TOut>(
      client: NonNullable<typeof remoteClient>,
      method: string,
      payload: unknown,
    ): Promise<TOut> => {
      const invoker = getPluginRpcInvoker(client);
      if (!invoker) {
        throw Object.assign(new Error(DAEMON_DIRECT_UNSUPPORTED_MESSAGE), {
          errorCode: "unsupported_remote_plugin" as CrossHostErrorCode,
        });
      }
      return (await invoker(this.pluginId, method, payload)) as TOut;
    };

    try {
      this.updateJob(jobId, { status: "running", phase: "probing", progress: 0.1 });
      remoteClient = await paseo.hosts.client(input.targetHostId);
      if (!getPluginRpcInvoker(remoteClient)) {
        this.updateJob(jobId, {
          status: "failed",
          phase: "failed",
          progress: 1,
          errorCode: "unsupported_remote_plugin",
          message: DAEMON_DIRECT_UNSUPPORTED_MESSAGE,
        });
        return;
      }

      // 1. Probe target plugin
      const probeRes = await invokeRemote<TeamCollabHandoffCrossHostProbeOutput>(
        remoteClient,
        "team_collab.handoff.cross_host_probe.request",
        {},
      ).catch(() => null);
      if (!probeRes?.supported) {
        this.updateJob(jobId, {
          status: "failed",
          phase: "failed",
          progress: 1,
          errorCode: "unsupported_remote_plugin",
          message: `Target host '${input.targetHostId}' does not support cross-host handoff.`,
        });
        return;
      }

      const lineageId =
        parseWorkspaceLineageId(params.snap.metadata) ??
        `lin_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

      // 2. Preflight target
      const preflightRes = await invokeRemote<TeamCollabHandoffCrossHostPreflightOutput>(
        remoteClient,
        "team_collab.handoff.cross_host_preflight.request",
        {
          sourceFingerprint: params.fingerprint,
          lineageId,
          targetProjectId: input.targetProjectId ?? null,
          newProjectPath: input.newProjectPath ?? null,
          targetBranch: input.targetBranch ?? null,
          sourceMemberId: input.actorMemberId ?? null,
        },
      );
      if (!preflightRes.ok) {
        this.updateJob(jobId, {
          status: "failed",
          phase: "failed",
          progress: 1,
          errorCode: preflightRes.errorCode ?? "transfer_failed",
          message: preflightRes.message ?? "Target preflight rejected cross-host handoff.",
        });
        return;
      }

      // 3. Export locally
      this.updateJob(jobId, { phase: "exporting", progress: 0.25 });
      const exportStart = await this.startExport(
        {
          workspaceId: input.workspaceId,
          transferId,
          targetMode: input.targetMode,
          targetKnownBranchShas: (preflightRes.targetKnownBranchShas ?? []).slice(0, 100),
          targetHeadSha: preflightRes.targetHeadSha ?? null,
          chunkSizeBytes: Math.min(
            CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
            probeRes.chunkSizeBytes || CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
          ),
          interruptRunning: input.interruptRunning,
          ...(input.carryoverAgents !== undefined
            ? { carryoverAgents: input.carryoverAgents }
            : {}),
        },
        paseo,
      );
      if (!exportStart.ok || !exportStart.jobId) {
        this.updateJob(jobId, {
          status: "failed",
          phase: "failed",
          progress: 1,
          errorCode: exportStart.errorCode ?? "transfer_failed",
          message: exportStart.message ?? "Failed to start local export.",
        });
        return;
      }

      let exportJob = await this.getJobStatus({ jobId: exportStart.jobId });
      for (let i = 0; i < MAX_TRANSFER_POLL_ATTEMPTS; i += 1) {
        if (exportJob.status === "succeeded" || exportJob.status === "failed") break;
        await sleep(this.jobPollIntervalMs);
        exportJob = await this.getJobStatus({ jobId: exportStart.jobId });
      }
      if (exportJob.status !== "succeeded" || !exportJob.manifest) {
        this.updateJob(jobId, {
          status: "failed",
          phase: "failed",
          progress: 1,
          errorCode: exportJob.errorCode ?? "transfer_failed",
          message: exportJob.message ?? "Local export failed.",
        });
        return;
      }

      const manifest = exportJob.manifest;
      this.updateJob(jobId, {
        exportId: manifest.exportId,
        manifest,
        phase: "uploading",
        progress: 0.45,
      });

      // 4. Stream chunks (prefer PCH1 Uint8Array, fallback to Base64)
      let useBinary = probeRes.supportsBinaryPayloads !== false;
      for (let idx = 0; idx < manifest.totalChunks; idx += 1) {
        if (useBinary) {
          try {
            const frame = await this.pullArchiveChunkBin({
              exportId: manifest.exportId,
              transferId,
              chunkIndex: idx,
            });
            const stageOut = await invokeRemote<TeamCollabHandoffCrossHostArchiveChunkStageOutput>(
              remoteClient,
              "team_collab.handoff.cross_host_archive_chunk_stage_bin.request",
              frame,
            );
            if (!stageOut.ok) {
              throw new Error(stageOut.message ?? "Binary chunk stage failed");
            }
            continue;
          } catch (err) {
            if (isBinaryUnsupportedError(err)) {
              useBinary = false;
            } else {
              throw err;
            }
          }
        }

        const pulled = await this.pullArchiveChunk({
          exportId: manifest.exportId,
          chunkIndex: idx,
          encoding: "base64",
        });
        if (!pulled.ok || !pulled.chunkBase64 || !pulled.chunkSha256) {
          throw new Error(pulled.message ?? "Failed to read export chunk");
        }
        const stageOut = await invokeRemote<TeamCollabHandoffCrossHostArchiveChunkStageOutput>(
          remoteClient,
          "team_collab.handoff.cross_host_archive_chunk_stage.request",
          {
            transferId,
            chunkIndex: idx,
            totalChunks: manifest.totalChunks,
            chunkSha256: pulled.chunkSha256,
            chunkBase64: pulled.chunkBase64,
            expectedArchiveSha256: manifest.archiveSha256 ?? undefined,
            expectedArchiveSizeBytes: manifest.archiveSizeBytes,
          },
        );
        if (!stageOut.ok) {
          throw new Error(stageOut.message ?? "Base64 chunk stage failed");
        }
      }

      // 5. Trigger remote import and poll status (with DAEMON_CONNECTION_LOST reconciliation)
      this.updateJob(jobId, { phase: "importing_remote", progress: 0.7 });
      const identity = await this.resolveHostIdentity(paseo);
      const roster = this.getRosterMembers();
      const actorMember = input.actorMemberId
        ? (roster.find((m) => m.id === input.actorMemberId) ?? null)
        : null;
      const events = this.usageLedger.listWorkspaceHandoffEvents(input.workspaceId, { limit: 100 });
      const annotations = this.usageLedger.listWorkspaceAnnotations(input.workspaceId);
      const sourceSummary = await this.collectWorkspaceSummarySnapshot({
        workspaceId: input.workspaceId,
        workspaceDir: params.workspaceDir,
        snap: params.snap,
        events,
        annotations,
      });
      const transferActionKind: HandoffActionKind =
        input.actionKind === "return_changes" || sourceSummary.openActionRequiredCount > 0
          ? "return_changes"
          : "handoff";

      const importPayload: TeamCollabHandoffCrossHostImportStartInput = {
        transferId,
        manifest,
        targetMode: input.targetMode,
        targetProjectId: input.targetProjectId ?? null,
        newProjectPath: input.newProjectPath ?? null,
        newProjectName: input.newProjectName ?? null,
        targetBranch: input.targetBranch ?? null,
        collaboration: {
          lineageId,
          sourceHostId: identity.hostId,
          sourceHostLabel: identity.hostLabel,
          sourceWorkspaceId: input.workspaceId,
          sourceWorkspaceTitle: params.snap.title ?? params.snap.name ?? undefined,
          note: sanitizeWorkspaceNoteInput(
            (params.snap.metadata as Record<string, unknown>)?.[TEAM_COLLAB_NOTE_META_KEY] as
              | string
              | undefined,
          ),
          icon: sanitizeWorkspaceIconInput(
            (params.snap.metadata as Record<string, unknown>)?.[TEAM_COLLAB_ICON_META_KEY] as
              | string
              | undefined,
          ),
          color: sanitizeWorkspaceColorInput(
            (params.snap.metadata as Record<string, unknown>)?.[TEAM_COLLAB_COLOR_META_KEY] as
              | string
              | undefined,
          ),
          dispatchedBot: parseWorkspaceDispatchedBotMetadata(params.snap.metadata),
          handoffNote: input.note ?? null,
          checklist: input.checklist !== undefined ? input.checklist : (events[0]?.checklist ?? []),
          actorMemberId: actorMember?.id ?? input.actorMemberId ?? null,
          actorMemberName: actorMember?.name ?? input.actorMemberId ?? null,
          actorTeamId: normalizeTeamSlug(input.actorTeamId),
          targetKind: input.targetKind,
          targetMemberId: input.targetMemberId ?? null,
          targetTeamId: normalizeTeamSlug(input.targetTeamId),
          events,
          annotations,
          resultSummary: sourceSummary.resultSummary,
          changedFiles: sourceSummary.changedFiles,
          prUrl: sourceSummary.prUrl,
          blockingSummary: sourceSummary.blockingSummary,
          actionKind: transferActionKind,
          ...(input.carryoverAgents !== false && exportJob.agentCarryover
            ? { agentCarryover: exportJob.agentCarryover }
            : {}),
        },
        ...(input.carryoverAgents !== undefined ? { carryoverAgents: input.carryoverAgents } : {}),
        launchAgentPrompt: input.launchAgentPrompt ?? null,
      };

      let importResult: CrossHostImportResult | null = null;
      let connectionUnknown = false;

      try {
        const importStart = await invokeRemote<TeamCollabHandoffCrossHostImportStartOutput>(
          remoteClient,
          "team_collab.handoff.cross_host_import_start.request",
          importPayload,
        );
        if (!importStart.ok || !importStart.jobId) {
          this.updateJob(jobId, {
            status: "failed",
            phase: "failed",
            progress: 1,
            errorCode: importStart.errorCode ?? "transfer_failed",
            message: importStart.message ?? "Remote import start rejected.",
          });
          return;
        }

        for (let i = 0; i < MAX_TRANSFER_POLL_ATTEMPTS; i += 1) {
          const remoteJob = await invokeRemote<TeamCollabHandoffCrossHostJobStatusOutput>(
            remoteClient,
            "team_collab.handoff.cross_host_job_status.request",
            { jobId: importStart.jobId },
          );
          if (remoteJob.status === "succeeded" && remoteJob.importResult) {
            importResult = remoteJob.importResult;
            break;
          }
          if (remoteJob.status === "failed") {
            this.updateJob(jobId, {
              status: "failed",
              phase: "failed",
              progress: 1,
              errorCode: remoteJob.errorCode ?? "transfer_failed",
              message: remoteJob.message ?? "Remote import failed.",
            });
            return;
          }
          await sleep(this.jobPollIntervalMs);
        }
      } catch (err) {
        if (isAmbiguousConnectionError(err)) {
          connectionUnknown = true;
        } else {
          throw err;
        }
      }

      if (!importResult && connectionUnknown) {
        this.updateJob(jobId, { phase: "reconciling", progress: 0.85 });
        let reconciledClient: NonNullable<typeof remoteClient> | null = null;
        let consecutiveErrors = 0;
        try {
          for (let i = 0; i < MAX_RECONCILE_POLL_ATTEMPTS; i += 1) {
            try {
              if (!reconciledClient) {
                reconciledClient = await paseo.hosts.client(input.targetHostId);
              }
              if (!getPluginRpcInvoker(reconciledClient)) {
                this.updateJob(jobId, {
                  status: "failed",
                  phase: "failed",
                  progress: 1,
                  errorCode: "unsupported_remote_plugin",
                  message: DAEMON_DIRECT_UNSUPPORTED_MESSAGE,
                });
                return;
              }
              const statusOut = await invokeRemote<TeamCollabHandoffCrossHostStatusOutput>(
                reconciledClient,
                "team_collab.handoff.cross_host_status.request",
                { transferId },
              );
              consecutiveErrors = 0;
              if (statusOut.found && statusOut.status === "succeeded" && statusOut.importResult) {
                importResult = statusOut.importResult;
                break;
              }
              if (statusOut.found && statusOut.status === "failed") {
                this.updateJob(jobId, {
                  status: "failed",
                  phase: "failed",
                  progress: 1,
                  errorCode: statusOut.errorCode ?? "transfer_failed",
                  message: statusOut.message ?? "Remote import failed during reconciliation.",
                });
                return;
              }
              if (!statusOut.found) {
                break;
              }
            } catch (reconcileErr) {
              if (!isAmbiguousConnectionError(reconcileErr)) {
                throw reconcileErr;
              }
              consecutiveErrors += 1;
              if (reconciledClient) {
                await reconciledClient.dispose().catch(() => {});
                reconciledClient = null;
              }
              if (consecutiveErrors > MAX_TRANSIENT_RECONCILE_ERRORS) {
                throw reconcileErr;
              }
              const backoffMs = Math.min(
                1_000,
                this.jobPollIntervalMs * Math.pow(2, consecutiveErrors - 1),
              );
              await sleep(backoffMs);
              continue;
            }
            await sleep(this.jobPollIntervalMs);
          }
        } finally {
          if (reconciledClient) {
            await reconciledClient.dispose().catch(() => {});
          }
        }
      }

      if (!importResult) {
        this.updateJob(jobId, {
          status: "failed",
          phase: "failed",
          progress: 1,
          errorCode: "transfer_failed",
          message: "Remote import did not settle in time.",
        });
        return;
      }

      // 6. Commit source workspace (TOCTOU guard + lock + optional archive)
      this.updateJob(jobId, { phase: "committing_source", progress: 0.9 });
      const commitRes = await this.commitSource(
        {
          workspaceId: input.workspaceId,
          transferId,
          lineageId,
          expectedSourceDigest: manifest.sourceDigest,
          targetHostId: importResult.targetHostId,
          targetHostLabel: input.targetHostLabel?.trim() || importResult.targetHostLabel,
          targetWorkspaceId: importResult.targetWorkspaceId,
          targetBranch: importResult.targetBranch,
          targetCommitSha: importResult.targetCommitSha,
          archiveSource: input.archiveSource,
          actorMemberId: input.actorMemberId ?? null,
          actorTeamId: normalizeTeamSlug(input.actorTeamId),
          targetKind: input.targetKind,
          targetMemberId: input.targetMemberId ?? null,
          targetTeamId: normalizeTeamSlug(input.targetTeamId),
          note: input.note ?? null,
          actionKind: transferActionKind,
        },
        paseo,
      );

      if (!commitRes.ok) {
        this.updateJob(jobId, {
          status: "failed",
          phase: "failed",
          progress: 1,
          errorCode: commitRes.errorCode ?? "transfer_failed",
          message: commitRes.message ?? "Source workspace commit failed.",
        });
        return;
      }

      const transferResult: CrossHostTransferResult = {
        transferId,
        lineageId,
        sourceWorkspaceId: input.workspaceId,
        targetHostId: importResult.targetHostId,
        targetHostLabel: importResult.targetHostLabel,
        targetWorkspaceId: importResult.targetWorkspaceId,
        targetBranch: importResult.targetBranch,
        targetCommitSha: importResult.targetCommitSha,
        branchResolution: importResult.branchResolution,
        sourceCommitted: true,
        sourceArchived: commitRes.archived,
        ...(commitRes.archiveWarnings.length > 0
          ? { archiveWarnings: commitRes.archiveWarnings }
          : {}),
        migratedTo: commitRes.migratedTo,
        ...(importResult.launchedAgentIds
          ? { launchedAgentIds: importResult.launchedAgentIds }
          : {}),
        ...(importResult.reusedAgentIds ? { reusedAgentIds: importResult.reusedAgentIds } : {}),
        ...(importResult.launchedAgentProvider
          ? { launchedAgentProvider: importResult.launchedAgentProvider }
          : {}),
        ...(importResult.launchAgentWarning
          ? { launchAgentWarning: importResult.launchAgentWarning }
          : {}),
        completedAt: new Date(this.now()).toISOString(),
      };

      this.updateJob(jobId, {
        status: "succeeded",
        phase: "completed",
        progress: 1,
        importResult,
        transferResult,
        errorCode: null,
        message: null,
      });
    } catch (err) {
      let errorCode: CrossHostErrorCode = "transfer_failed";
      if (err && typeof err === "object" && "errorCode" in err) {
        const parsedCode = CrossHostErrorCodeSchema.safeParse(
          (err as { errorCode?: unknown }).errorCode,
        );
        if (parsedCode.success) {
          errorCode = parsedCode.data;
        }
      }
      this.updateJob(jobId, {
        status: "failed",
        phase: "failed",
        progress: 1,
        errorCode,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (remoteClient) {
        await remoteClient.dispose().catch(() => {});
      }
      const exp = this.exportsById.get(this.jobs.get(jobId)?.exportId ?? "");
      if (exp) {
        fs.rmSync(exp.exportDir, { recursive: true, force: true });
        this.exportsById.delete(exp.exportId);
      }
    }
  }
}
