import type { PluginHookContext } from "@getpaseo/plugin/server";
import { BotTaskIdSchema, TEAM_COLLAB_TASK_ID_META_KEY } from "../shared/bot-tasks.js";
import { isInternalBotAgentRecord } from "../shared/bots.js";
import {
  buildTriagePermissionSummary,
  type PermissionRequestLike,
  type TriagePermissionSummary,
} from "../shared/permission-view.js";

export interface HostAgentsListPaseoApi {
  agents?: {
    list?(input?: never): Promise<unknown>;
  } | null;
}

export interface HostWorkspacesListPaseoApi {
  workspaces?: {
    list?(input?: never): Promise<unknown>;
  } | null;
}

export type HostListPaseoApi = HostAgentsListPaseoApi & HostWorkspacesListPaseoApi;

type AgentsPaseoApi = HostAgentsListPaseoApi | PluginHookContext["paseo"];
type WorkspacesPaseoApi = HostWorkspacesListPaseoApi | PluginHookContext["paseo"];

export const HOST_LIST_MAX_PAGE_LIMIT = 200;
export const DEFAULT_HOST_SNAPSHOT_TTL_MS = 2_000;
export const DEFAULT_HOST_LIST_MAX_PAGES = 20;
export const MAX_HOST_LIST_MAX_PAGES = 50;

export type HostPaginationTruncatedReason = "none" | "max_pages" | "cursor_cycle" | "early_stop";

export interface NormalizedHostPageInfo {
  hasMore: boolean;
  nextCursor: string | null;
}

export interface HostPaginatedResult<TEntry> {
  entries: TEntry[];
  complete: boolean;
  pagesFetched: number;
  truncatedReason: HostPaginationTruncatedReason;
}

export interface HostPageLike<TEntry> {
  entries?: readonly TEntry[] | null;
  pageInfo?: {
    hasMore?: boolean;
    nextCursor?: string | null;
    hasNextPage?: boolean;
    endCursor?: string | null;
  } | null;
}

export interface PaginateHostListOptions<TEntry> {
  fetchPage: (page: {
    limit: number;
    cursor?: string;
  }) => Promise<HostPageLike<TEntry> | null | undefined>;
  pageLimit?: number;
  maxPages?: number;
  getKey?: (entry: TEntry) => string | null;
  dedupePolicy?: "last_wins" | "first_wins" | "none";
  earlyStop?: (collected: readonly TEntry[]) => boolean;
}

export function normalizeHostPageInfo(pageInfo: unknown): NormalizedHostPageInfo {
  if (!pageInfo || typeof pageInfo !== "object") {
    return { hasMore: false, nextCursor: null };
  }
  const rec = pageInfo as {
    hasMore?: unknown;
    nextCursor?: unknown;
    hasNextPage?: unknown;
    endCursor?: unknown;
  };
  const rawHasMore = rec.hasMore === true || rec.hasNextPage === true;
  const nextCursor = pickNonEmptyString(rec.nextCursor, rec.endCursor);
  return {
    hasMore: rawHasMore && nextCursor !== null,
    nextCursor,
  };
}

function clampPageLimit(pageLimit: number | undefined): number {
  if (typeof pageLimit !== "number" || !Number.isFinite(pageLimit)) {
    return HOST_LIST_MAX_PAGE_LIMIT;
  }
  return Math.max(1, Math.min(HOST_LIST_MAX_PAGE_LIMIT, Math.floor(pageLimit)));
}

function clampMaxPages(maxPages: number | undefined): number {
  if (typeof maxPages !== "number" || !Number.isFinite(maxPages)) {
    return DEFAULT_HOST_LIST_MAX_PAGES;
  }
  return Math.max(1, Math.min(MAX_HOST_LIST_MAX_PAGES, Math.floor(maxPages)));
}

export async function paginateHostList<TEntry>(
  options: PaginateHostListOptions<TEntry>,
): Promise<HostPaginatedResult<TEntry>> {
  const limit = clampPageLimit(options.pageLimit);
  const maxPages = clampMaxPages(options.maxPages);
  const getKey = options.getKey;
  const dedupePolicy = options.dedupePolicy ?? (getKey ? "last_wins" : "none");

  const entries: TEntry[] = [];
  const indexByKey = new Map<string, number>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pagesFetched = 0;
  let complete = true;
  let truncatedReason: HostPaginationTruncatedReason = "none";

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = cursor ? { limit, cursor } : { limit };
    const result = await options.fetchPage(page);
    pagesFetched += 1;

    const rawEntries = Array.isArray(result?.entries) ? result.entries : [];
    for (const entry of rawEntries) {
      if (dedupePolicy === "none" || !getKey) {
        entries.push(entry);
        continue;
      }
      const key = getKey(entry);
      if (key === null) {
        entries.push(entry);
        continue;
      }
      const existingIndex = indexByKey.get(key);
      if (existingIndex === undefined) {
        indexByKey.set(key, entries.length);
        entries.push(entry);
      } else if (dedupePolicy === "last_wins") {
        entries[existingIndex] = entry;
      }
    }

    if (options.earlyStop?.(entries)) {
      complete = false;
      truncatedReason = "early_stop";
      break;
    }

    const pageInfo = normalizeHostPageInfo(result?.pageInfo);
    if (!pageInfo.hasMore || !pageInfo.nextCursor) {
      break;
    }
    if (pageInfo.nextCursor === cursor || seenCursors.has(pageInfo.nextCursor)) {
      complete = false;
      truncatedReason = "cursor_cycle";
      break;
    }
    if (pageIndex === maxPages - 1) {
      complete = false;
      truncatedReason = "max_pages";
      break;
    }
    seenCursors.add(pageInfo.nextCursor);
    cursor = pageInfo.nextCursor;
  }

  return {
    entries,
    complete,
    pagesFetched,
    truncatedReason,
  };
}

export interface NormalizedHostAgent {
  id: string;
  title: string | null;
  rawTitle: string | null;
  status: string | null;
  archivedAt: string | null;
  background: boolean;
  workspaceId: string | null;
  cwd: string | null;
  parentAgentId: string | null;
  provider: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  currentModeId: string | null;
  availableModeIds: readonly string[] | null;
  metadata: Record<string, unknown> | null;
  labels: Readonly<Record<string, unknown>> | null;
  lastActivityAt: string | null;
  updatedAt: string | null;
  lastUserMessageAt: string | null;
  error: boolean;
  requiresAttention: boolean;
  attentionReason: string | null;
  pendingPermissions: number;
  pendingPermissionSummaries: readonly TriagePermissionSummary[];
  waitingOn: number;
  localWaitingOn: number;
  backgroundWorkCount: number;
  activeTurn: { id?: string | null; turnId?: string | null; startedAt?: string | null } | null;
  lastUsage: { cachedInputTokens?: number | null } | null;
  runtimeInfo: {
    sessionId?: string | null;
    model?: string | null;
    provider?: string | null;
    thinkingOptionId?: string | null;
    effectiveThinkingOptionId?: string | null;
    modeId?: string | null;
  } | null;
  rawPendingPermissions: readonly PermissionRequestLike[] | null;
  metadataTaskId: string | null;
}

export interface HostAgentsSnapshot {
  byId: ReadonlyMap<string, NormalizedHostAgent>;
  entries: readonly NormalizedHostAgent[];
  complete: boolean;
  truncatedReason: HostPaginationTruncatedReason;
  fetchedAtMs: number;
  version: number;
}

export interface RawWorkspaceSnapshot {
  id: string;
  projectId?: string | null;
  projectKind?: string | null;
  workspaceKind?: string | null;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  projectName?: string | null;
  projectDisplayName?: string | null;
  name?: string | null;
  title?: string | null;
  branch?: string | null;
  archivingAt?: string | null;
  background?: boolean;
  metadata?: unknown;
  [key: string]: unknown;
}

export interface HostWorkspacesSnapshot<TWorkspace extends { id: string } = RawWorkspaceSnapshot> {
  byId: ReadonlyMap<string, TWorkspace>;
  entries: readonly TWorkspace[];
  complete: boolean;
  truncatedReason: HostPaginationTruncatedReason;
  fetchedAtMs: number;
  version: number;
}

export interface HostSnapshotServiceOptions {
  ttlMs?: number;
  now?: () => number;
}

export interface HostSnapshotRequestOptions {
  forceRefresh?: boolean;
  maxPages?: number;
  throwOnError?: boolean;
  nowMs?: number;
}

export interface HostAgentsRequestOptions extends HostSnapshotRequestOptions {
  includeArchived?: boolean;
}

function pickNonEmptyString(...values: unknown[]): string | null {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
}

function toNonNegCount(val: unknown): number {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

function parseValidTaskId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = BotTaskIdSchema.safeParse(trimmed);
  return parsed.success ? parsed.data : null;
}

function pickMetadataTaskId(metadata: unknown, labels: unknown): string | null {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const parsedMeta = parseValidTaskId(
      (metadata as Record<string, unknown>)[TEAM_COLLAB_TASK_ID_META_KEY],
    );
    if (parsedMeta) {
      return parsedMeta;
    }
  }
  if (labels && typeof labels === "object" && !Array.isArray(labels)) {
    const labelRec = labels as Record<string, unknown>;
    const parsedExact = parseValidTaskId(labelRec[TEAM_COLLAB_TASK_ID_META_KEY]);
    if (parsedExact) {
      return parsedExact;
    }
    for (const [rawKey, rawVal] of Object.entries(labelRec)) {
      const normalizedKey = rawKey
        .trim()
        .replace(/^["']+|["']+$/g, "")
        .trim();
      if (normalizedKey === TEAM_COLLAB_TASK_ID_META_KEY) {
        const parsedQuoted = parseValidTaskId(rawVal);
        if (parsedQuoted) {
          return parsedQuoted;
        }
      }
    }
  }
  return null;
}

function extractAvailableModeIds(entry: Record<string, unknown>): readonly string[] | null {
  let raw: unknown[] | null = null;
  if (Array.isArray(entry.availableModes)) {
    raw = entry.availableModes;
  } else if (Array.isArray(entry.modes)) {
    raw = entry.modes;
  }
  if (!raw) {
    return null;
  }
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed.length > 0) ids.push(trimmed);
    } else if (item && typeof item === "object") {
      const id = pickNonEmptyString((item as { id?: unknown }).id);
      if (id) ids.push(id);
    }
  }
  return ids;
}

function buildPermissionSummary(rawPerm: unknown): TriagePermissionSummary | null {
  if (!rawPerm || typeof rawPerm !== "object") return null;
  const permRec = rawPerm as Record<string, unknown>;
  const permLike: PermissionRequestLike = {
    id: pickNonEmptyString(permRec.id) ?? "perm",
    kind: typeof permRec.kind === "string" ? permRec.kind : "other",
    name: pickNonEmptyString(permRec.name) ?? "permission",
    title: typeof permRec.title === "string" ? permRec.title : null,
    description: typeof permRec.description === "string" ? permRec.description : null,
    input:
      permRec.input && (typeof permRec.input === "object" || typeof permRec.input === "string")
        ? (permRec.input as Record<string, unknown> | string)
        : null,
    detail:
      permRec.detail && typeof permRec.detail === "object"
        ? (permRec.detail as Record<string, unknown>)
        : null,
    suggestions: Array.isArray(permRec.suggestions)
      ? (permRec.suggestions as Array<Record<string, unknown>>)
      : null,
    actions: Array.isArray(permRec.actions)
      ? (permRec.actions as PermissionRequestLike["actions"])
      : null,
  };
  return buildTriagePermissionSummary(permLike);
}

export function normalizeHostAgentEntry(raw: unknown): NormalizedHostAgent | null {
  if (!raw || typeof raw !== "object") return null;
  const unwrapped = (raw as { agent?: unknown }).agent;
  const candidate = unwrapped && typeof unwrapped === "object" ? unwrapped : raw;
  const ag = candidate as Record<string, unknown>;
  const id = pickNonEmptyString(ag.id);
  if (!id) return null;

  const labels =
    ag.labels && typeof ag.labels === "object" && !Array.isArray(ag.labels)
      ? (ag.labels as Record<string, unknown>)
      : null;
  const metadata =
    ag.metadata && typeof ag.metadata === "object" && !Array.isArray(ag.metadata)
      ? (ag.metadata as Record<string, unknown>)
      : null;
  const runtimeInfo =
    ag.runtimeInfo && typeof ag.runtimeInfo === "object" && !Array.isArray(ag.runtimeInfo)
      ? (ag.runtimeInfo as {
          sessionId?: unknown;
          model?: unknown;
          provider?: unknown;
          thinkingOptionId?: unknown;
          effectiveThinkingOptionId?: unknown;
          modeId?: unknown;
        })
      : null;

  const rawPerms = Array.isArray(ag.pendingPermissions) ? ag.pendingPermissions : null;
  const pendingPermissions = rawPerms ? rawPerms.length : toNonNegCount(ag.pendingPermissions);
  const pendingPermissionSummaries: TriagePermissionSummary[] = [];
  if (rawPerms) {
    for (const rawPerm of rawPerms) {
      const summary = buildPermissionSummary(rawPerm);
      if (summary) {
        pendingPermissionSummaries.push(summary);
      }
    }
  }

  const lastActivityAt = pickNonEmptyString(ag.lastActivityAt);
  const updatedAt = pickNonEmptyString(ag.updatedAt);
  const parentAgentId = pickNonEmptyString(ag.parentAgentId, labels?.["paseo.parent-agent-id"]);
  const backgroundWorkCount =
    ag.backgroundWork && typeof ag.backgroundWork === "object"
      ? toNonNegCount((ag.backgroundWork as { count?: unknown }).count)
      : 0;
  const activeTurn =
    ag.activeTurn && typeof ag.activeTurn === "object" && !Array.isArray(ag.activeTurn)
      ? (ag.activeTurn as { id?: string | null; turnId?: string | null; startedAt?: string | null })
      : null;
  const lastUsage =
    ag.lastUsage && typeof ag.lastUsage === "object" && !Array.isArray(ag.lastUsage)
      ? (ag.lastUsage as { cachedInputTokens?: number | null })
      : null;

  return {
    id,
    title: pickNonEmptyString(ag.title),
    rawTitle: typeof ag.title === "string" ? ag.title : null,
    status: typeof ag.status === "string" ? ag.status : null,
    archivedAt: pickNonEmptyString(ag.archivedAt),
    background: ag.background === true,
    workspaceId: pickNonEmptyString(ag.workspaceId),
    cwd: pickNonEmptyString(ag.cwd),
    parentAgentId,
    provider: pickNonEmptyString(ag.provider, runtimeInfo?.provider),
    model: pickNonEmptyString(ag.model, runtimeInfo?.model),
    thinkingOptionId: pickNonEmptyString(
      ag.thinkingOptionId,
      ag.effectiveThinkingOptionId,
      runtimeInfo?.thinkingOptionId,
      runtimeInfo?.effectiveThinkingOptionId,
    ),
    currentModeId: pickNonEmptyString(ag.currentModeId, runtimeInfo?.modeId),
    availableModeIds: extractAvailableModeIds(ag),
    metadata,
    labels,
    lastActivityAt,
    updatedAt,
    lastUserMessageAt: pickNonEmptyString(ag.lastUserMessageAt),
    error: Boolean(ag.lastError) || ag.status === "error",
    requiresAttention: ag.requiresAttention === true,
    attentionReason:
      typeof ag.attentionReason === "string" ? ag.attentionReason.trim().toLowerCase() : null,
    pendingPermissions,
    pendingPermissionSummaries,
    waitingOn: toNonNegCount(ag.waitingOn),
    localWaitingOn: toNonNegCount(ag.localWaitingOn),
    backgroundWorkCount,
    activeTurn,
    lastUsage,
    runtimeInfo: runtimeInfo
      ? {
          sessionId: typeof runtimeInfo.sessionId === "string" ? runtimeInfo.sessionId : null,
          model: typeof runtimeInfo.model === "string" ? runtimeInfo.model : null,
          provider: typeof runtimeInfo.provider === "string" ? runtimeInfo.provider : null,
          thinkingOptionId:
            typeof runtimeInfo.thinkingOptionId === "string" ? runtimeInfo.thinkingOptionId : null,
          effectiveThinkingOptionId:
            typeof runtimeInfo.effectiveThinkingOptionId === "string"
              ? runtimeInfo.effectiveThinkingOptionId
              : null,
          modeId: typeof runtimeInfo.modeId === "string" ? runtimeInfo.modeId : null,
        }
      : null,
    rawPendingPermissions: rawPerms ? (rawPerms as PermissionRequestLike[]) : null,
    metadataTaskId: pickMetadataTaskId(metadata, labels),
  };
}

export function extractStringLabels(
  labels: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!labels) return out;
  for (const [k, v] of Object.entries(labels)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

export interface LiveAgentMetaProjection {
  id: string;
  title: string | null;
  status: string | null;
  archivedAt: string | null;
  workspaceId: string | null;
  cwd: string | null;
  metadata: Record<string, unknown> | null;
  labels: Record<string, unknown> | null;
  lastActivityAt: string | null;
  error: boolean;
  requiresAttention: boolean;
  attentionReason: string | null;
  pendingPermissions: number;
  pendingPermissionSummaries: TriagePermissionSummary[];
  waitingOn: number;
  localWaitingOn: number;
  backgroundWorkCount?: number;
  parentAgentId: string | null;
  metadataTaskId: string | null;
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  activeTurnStartedAt?: string | null;
  activeTurnId?: string | null;
  isInternalBot?: boolean;
}

const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;

export function normalizeActiveTurnStartedAt(raw: unknown): string | null {
  let ms = Number.NaN;
  if (typeof raw === "number") {
    ms = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    ms = Date.parse(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_VALID_EPOCH_MS) {
    return null;
  }
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

export function toLiveAgentMeta(agent: NormalizedHostAgent): LiveAgentMetaProjection {
  return {
    id: agent.id,
    title: agent.title,
    status: agent.status,
    archivedAt: agent.archivedAt,
    workspaceId: agent.workspaceId,
    cwd: agent.cwd,
    metadata: agent.metadata,
    labels: agent.labels ? { ...agent.labels } : null,
    lastActivityAt: agent.updatedAt ?? agent.lastActivityAt,
    error: agent.error,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    pendingPermissions: agent.pendingPermissions,
    pendingPermissionSummaries: [...agent.pendingPermissionSummaries],
    waitingOn: agent.waitingOn,
    localWaitingOn: agent.localWaitingOn,
    backgroundWorkCount: agent.backgroundWorkCount,
    parentAgentId: agent.parentAgentId,
    metadataTaskId: agent.metadataTaskId,
    provider: agent.provider,
    model: agent.model,
    thinkingOptionId: agent.thinkingOptionId,
    activeTurnStartedAt: normalizeActiveTurnStartedAt(agent.activeTurn?.startedAt),
    activeTurnId: pickNonEmptyString(agent.activeTurn?.id, agent.activeTurn?.turnId),
    isInternalBot: isInternalBotAgentRecord(agent),
  };
}

export interface LiveAgentStateProjection {
  title?: string | null;
  status?: string;
  pendingPermissions?: number;
  error?: boolean;
  archivedAt?: string | null;
  workspaceId?: string | null;
  parentAgentId?: string | null;
  cwd?: string | null;
  background?: boolean;
  waitingOn?: number;
  localWaitingOn?: number;
  backgroundWorkCount?: number;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  currentModeId?: string | null;
  availableModeIds?: readonly string[] | null;
}

export function toLiveAgentState(agent: NormalizedHostAgent): LiveAgentStateProjection {
  return {
    title: agent.title,
    status: agent.status ?? undefined,
    pendingPermissions: agent.pendingPermissions,
    error: agent.error,
    archivedAt: agent.archivedAt,
    workspaceId: agent.workspaceId,
    parentAgentId: agent.parentAgentId,
    cwd: agent.cwd,
    background: agent.background,
    waitingOn: agent.waitingOn,
    localWaitingOn: agent.localWaitingOn,
    backgroundWorkCount: agent.backgroundWorkCount,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    provider: agent.provider,
    model: agent.model,
    thinkingOptionId: agent.thinkingOptionId,
    currentModeId: agent.currentModeId,
    availableModeIds: agent.availableModeIds,
  };
}

export interface SweepLiveAgentInfoProjection {
  id: string;
  parentAgentId: string | null;
  status: string;
  archivedAt: string | null;
  lastActivityAt: string | null;
  pendingPermissions: number;
  waitingOn: number;
  localWaitingOn: number;
}

export function toSweepLiveAgentInfo(agent: NormalizedHostAgent): SweepLiveAgentInfoProjection {
  return {
    id: agent.id,
    parentAgentId: agent.parentAgentId,
    status: agent.status ? agent.status.toLowerCase() : "unknown",
    archivedAt: agent.archivedAt,
    lastActivityAt: agent.lastActivityAt,
    pendingPermissions: agent.pendingPermissions,
    waitingOn: agent.waitingOn,
    localWaitingOn: agent.localWaitingOn,
  };
}

export interface ActiveAgentSnapshotProjection {
  id: string;
  workspaceId: string | null;
  cwd: string | null;
  title: string | null;
  status: string | null;
  provider: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  currentModeId: string | null;
  lastActivityAt: string | null;
  parentAgentId: string | null;
  labels: Record<string, string>;
  metadata: unknown;
  activeTurn: unknown;
  pendingPermissions: readonly unknown[] | null;
}

export function toActiveAgentSnapshot(agent: NormalizedHostAgent): ActiveAgentSnapshotProjection {
  return {
    id: agent.id,
    workspaceId: agent.workspaceId,
    cwd: agent.cwd,
    title: agent.rawTitle,
    status: agent.status,
    provider: agent.provider,
    model: agent.model,
    thinkingOptionId: agent.thinkingOptionId,
    currentModeId: agent.currentModeId,
    lastActivityAt: agent.lastActivityAt ?? agent.updatedAt,
    parentAgentId: agent.parentAgentId,
    labels: extractStringLabels(agent.labels),
    metadata: agent.metadata,
    activeTurn: agent.activeTurn,
    pendingPermissions: agent.rawPendingPermissions,
  };
}

type FetchOutcome<TSnapshot> = { ok: true; snapshot: TSnapshot } | { ok: false; error: unknown };

interface SnapshotCacheSlot<TSnapshot> {
  nextRequestSeq: number;
  lastCachedSeq: number;
  cached: {
    paseo: object;
    maxPages: number;
    snapshot: TSnapshot;
  } | null;
  inFlight: {
    paseo: object;
    gen: number;
    reqSeq: number;
    maxPages: number;
    promise: Promise<FetchOutcome<TSnapshot>>;
  } | null;
}

export class HostSnapshotService {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private disposed = false;

  private agentsGen = 0;
  private agentsVersion = 0;
  private readonly activeAgentsSlot: SnapshotCacheSlot<HostAgentsSnapshot> = {
    nextRequestSeq: 0,
    lastCachedSeq: 0,
    cached: null,
    inFlight: null,
  };
  private readonly archivedAgentsSlot: SnapshotCacheSlot<HostAgentsSnapshot> = {
    nextRequestSeq: 0,
    lastCachedSeq: 0,
    cached: null,
    inFlight: null,
  };

  private workspacesGen = 0;
  private workspacesVersion = 0;
  private readonly workspacesSlot: SnapshotCacheSlot<HostWorkspacesSnapshot> = {
    nextRequestSeq: 0,
    lastCachedSeq: 0,
    cached: null,
    inFlight: null,
  };

  constructor(options?: HostSnapshotServiceOptions) {
    this.ttlMs =
      typeof options?.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
        ? options.ttlMs
        : DEFAULT_HOST_SNAPSHOT_TTL_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  async getLiveAgentsSnapshot(
    paseo: AgentsPaseoApi | null | undefined,
    options?: HostAgentsRequestOptions,
  ): Promise<HostAgentsSnapshot | null> {
    if (this.disposed) {
      return null;
    }
    const agentsApi = paseo?.agents;
    const listFn = agentsApi?.list;
    if (!agentsApi || typeof listFn !== "function") {
      if (options?.throwOnError) {
        throw new Error("Paseo agents.list is unavailable");
      }
      return null;
    }

    const includeArchived = options?.includeArchived === true;
    const slot = includeArchived ? this.archivedAgentsSlot : this.activeAgentsSlot;
    const maxPages = clampMaxPages(options?.maxPages);
    const nowMs = options?.nowMs ?? this.now();
    const forceRefresh = options?.forceRefresh === true;

    if (
      !forceRefresh &&
      slot.cached &&
      slot.cached.paseo === paseo &&
      (slot.cached.snapshot.complete || slot.cached.maxPages >= maxPages) &&
      nowMs - slot.cached.snapshot.fetchedAtMs < this.ttlMs
    ) {
      return slot.cached.snapshot;
    }

    if (
      !forceRefresh &&
      slot.inFlight &&
      slot.inFlight.paseo === paseo &&
      slot.inFlight.gen === this.agentsGen &&
      slot.inFlight.maxPages >= maxPages
    ) {
      const outcome = await slot.inFlight.promise;
      if (outcome.ok) return outcome.snapshot;
      if (options?.throwOnError) throw outcome.error;
      return null;
    }

    const genAtStart = this.agentsGen;
    const reqSeq = (slot.nextRequestSeq += 1);
    if (forceRefresh && slot.inFlight && slot.inFlight.reqSeq < reqSeq) {
      slot.inFlight = null;
    }
    const loadPromise = (async (): Promise<FetchOutcome<HostAgentsSnapshot>> => {
      try {
        const paginated = await paginateHostList<unknown>({
          pageLimit: HOST_LIST_MAX_PAGE_LIMIT,
          maxPages,
          dedupePolicy: "last_wins",
          getKey: (raw) => {
            if (!raw || typeof raw !== "object") return null;
            const unwrapped = (raw as { agent?: unknown }).agent;
            const rec = (unwrapped && typeof unwrapped === "object" ? unwrapped : raw) as {
              id?: unknown;
            };
            return pickNonEmptyString(rec.id);
          },
          fetchPage: async (page) => {
            const req: Record<string, unknown> = {
              includeBackground: true,
              page,
            };
            if (includeArchived) {
              req.includeArchived = true;
            }
            return (await (listFn as (input?: unknown) => Promise<unknown>).call(
              agentsApi,
              req,
            )) as HostPageLike<unknown>;
          },
        });

        const byId = new Map<string, NormalizedHostAgent>();
        const entries: NormalizedHostAgent[] = [];
        for (const raw of paginated.entries) {
          const normalized = normalizeHostAgentEntry(raw);
          if (!normalized) continue;
          byId.set(normalized.id, normalized);
          entries.push(normalized);
        }

        const shouldCommit =
          !this.disposed && this.agentsGen === genAtStart && reqSeq > slot.lastCachedSeq;
        if (shouldCommit) {
          this.agentsVersion += 1;
        }
        const snapshot: HostAgentsSnapshot = {
          byId,
          entries,
          complete: paginated.complete,
          truncatedReason: paginated.truncatedReason,
          fetchedAtMs: nowMs,
          version: this.agentsVersion,
        };

        if (shouldCommit) {
          slot.lastCachedSeq = reqSeq;
          slot.cached = {
            paseo,
            maxPages,
            snapshot,
          };
          if (slot.inFlight && slot.inFlight.reqSeq < reqSeq) {
            slot.inFlight = null;
          }
        }

        return { ok: true, snapshot };
      } catch (error) {
        return { ok: false, error };
      }
    })();

    const flight = {
      paseo,
      gen: genAtStart,
      reqSeq,
      maxPages,
      promise: loadPromise,
    };
    if (!forceRefresh) {
      slot.inFlight = flight;
    }

    try {
      const outcome = await loadPromise;
      if (outcome.ok) return outcome.snapshot;
      if (options?.throwOnError) throw outcome.error;
      return null;
    } finally {
      if (slot.inFlight?.promise === loadPromise) {
        slot.inFlight = null;
      }
    }
  }

  async getWorkspacesSnapshot(
    paseo: WorkspacesPaseoApi | null | undefined,
    options?: HostSnapshotRequestOptions,
  ): Promise<HostWorkspacesSnapshot | null> {
    if (this.disposed) {
      return null;
    }
    const workspacesApi = paseo?.workspaces;
    const listFn = workspacesApi?.list;
    if (!workspacesApi || typeof listFn !== "function") {
      if (options?.throwOnError) {
        throw new Error("Paseo workspaces.list is unavailable");
      }
      return null;
    }

    const slot = this.workspacesSlot;
    const maxPages = clampMaxPages(options?.maxPages);
    const nowMs = options?.nowMs ?? this.now();
    const forceRefresh = options?.forceRefresh === true;

    if (
      !forceRefresh &&
      slot.cached &&
      slot.cached.paseo === paseo &&
      (slot.cached.snapshot.complete || slot.cached.maxPages >= maxPages) &&
      nowMs - slot.cached.snapshot.fetchedAtMs < this.ttlMs
    ) {
      return slot.cached.snapshot;
    }

    if (
      !forceRefresh &&
      slot.inFlight &&
      slot.inFlight.paseo === paseo &&
      slot.inFlight.gen === this.workspacesGen &&
      slot.inFlight.maxPages >= maxPages
    ) {
      const outcome = await slot.inFlight.promise;
      if (outcome.ok) return outcome.snapshot;
      if (options?.throwOnError) throw outcome.error;
      return null;
    }

    const genAtStart = this.workspacesGen;
    const reqSeq = (slot.nextRequestSeq += 1);
    if (forceRefresh && slot.inFlight && slot.inFlight.reqSeq < reqSeq) {
      slot.inFlight = null;
    }
    const loadPromise = (async (): Promise<FetchOutcome<HostWorkspacesSnapshot>> => {
      try {
        const paginated = await paginateHostList<unknown>({
          pageLimit: HOST_LIST_MAX_PAGE_LIMIT,
          maxPages,
          dedupePolicy: "last_wins",
          getKey: (raw) => {
            if (!raw || typeof raw !== "object") return null;
            return pickNonEmptyString((raw as { id?: unknown }).id);
          },
          fetchPage: async (page) =>
            (await (listFn as (input?: unknown) => Promise<unknown>).call(workspacesApi, {
              page,
            })) as HostPageLike<unknown>,
        });

        const byId = new Map<string, RawWorkspaceSnapshot>();
        const entries: RawWorkspaceSnapshot[] = [];
        for (const raw of paginated.entries) {
          if (!raw || typeof raw !== "object") continue;
          const rec = raw as Record<string, unknown>;
          const id = pickNonEmptyString(rec.id);
          if (!id) continue;
          const normalized: RawWorkspaceSnapshot = {
            ...(rec as RawWorkspaceSnapshot),
            id,
          };
          byId.set(id, normalized);
          entries.push(normalized);
        }

        const shouldCommit =
          !this.disposed && this.workspacesGen === genAtStart && reqSeq > slot.lastCachedSeq;
        if (shouldCommit) {
          this.workspacesVersion += 1;
        }
        const snapshot: HostWorkspacesSnapshot = {
          byId,
          entries,
          complete: paginated.complete,
          truncatedReason: paginated.truncatedReason,
          fetchedAtMs: nowMs,
          version: this.workspacesVersion,
        };

        if (shouldCommit) {
          slot.lastCachedSeq = reqSeq;
          slot.cached = {
            paseo,
            maxPages,
            snapshot,
          };
          if (slot.inFlight && slot.inFlight.reqSeq < reqSeq) {
            slot.inFlight = null;
          }
        }

        return { ok: true, snapshot };
      } catch (error) {
        return { ok: false, error };
      }
    })();

    const flight = {
      paseo,
      gen: genAtStart,
      reqSeq,
      maxPages,
      promise: loadPromise,
    };
    if (!forceRefresh) {
      slot.inFlight = flight;
    }

    try {
      const outcome = await loadPromise;
      if (outcome.ok) return outcome.snapshot;
      if (options?.throwOnError) throw outcome.error;
      return null;
    } finally {
      if (slot.inFlight?.promise === loadPromise) {
        slot.inFlight = null;
      }
    }
  }

  invalidateAgents(): void {
    this.agentsGen += 1;
    this.activeAgentsSlot.cached = null;
    this.activeAgentsSlot.inFlight = null;
    this.archivedAgentsSlot.cached = null;
    this.archivedAgentsSlot.inFlight = null;
  }

  invalidateWorkspaces(): void {
    this.workspacesGen += 1;
    this.workspacesSlot.cached = null;
    this.workspacesSlot.inFlight = null;
  }

  invalidateAll(): void {
    this.invalidateAgents();
    this.invalidateWorkspaces();
  }

  dispose(): void {
    this.disposed = true;
    this.invalidateAll();
  }
}
