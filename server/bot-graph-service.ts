import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { HostSnapshotService, toLiveAgentMeta } from "./host-snapshot-service.js";
import { checkWorkspaceEditAuthorization } from "./workspace-agent-cancel.js";
import {
  BOT_GRAPH_BOT_THREAD_SUMMARY_LIMIT,
  BOT_GRAPH_RECENT_DISPATCHES_LIMIT,
  BOT_GRAPH_HISTORY_WINDOW_DAYS,
  BOT_GRAPH_TASK_FLOW_MAX_NODES,
  BOT_GRAPH_TASK_FLOW_MAX_ROOTS,
  BOT_GRAPH_TOPOLOGY_MAX_TASKS_PER_THREAD,
  BOT_GRAPH_TOPOLOGY_MAX_THREADS_PER_BOT,
  BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_EDGES,
  BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_TASKS,
  BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_THREADS,
  buildSplitTopologyEdges,
  canMemberEditBot,
  computeScheduleNextRunAt,
  computeTaskFlowDagLayers,
  deriveBotRoomKey,
  deriveBotTaskThreadLifecycleState,
  filterTopologyEdgesByHistoryToggle,
  foldArchivedAgentsByWorkspace,
  formatLiveTopologyEdgeKey,
  hasBotTaskPendingPermission,
  isBareTopologyId,
  isBareWorkspaceId,
  isBotTaskActiveStatus,
  isBotTaskLinkActiveRuntimeStatus,
  isBotTaskLinkFailureRuntimeStatus,
  isBotTaskLinkTerminalRuntimeStatus,
  OfficeRoomPresenceSchema,
  pickLaterIsoTimestamp,
  resolveBotThreadKind,
  sanitizeRelatedPrUrl,
  sanitizeThreadReplySnippet,
  SCHEDULE_RERUN_COOLDOWN_MS,
  sortBotGraphThreadSummaries,
  sortBotGraphTopologyThreads,
  summarizeMemberBotLifecycle,
  type BotDefinition,
  type BotGraphBotThreadSummary,
  type BotGraphCommandCenterCrossBotOwnership,
  type BotGraphCommandCenterSummary,
  type BotGraphCommandCenterTaskStats,
  type BotGraphHiddenSummary,
  type BotGraphHostStatus,
  type BotGraphOutgoingSummary,
  type BotGraphPendingPermissionEntry,
  type BotGraphRecentDispatch,
  type BotGraphRootTaskChoice,
  type BotGraphSemanticEdgeSignal,
  type BotGraphSeverity,
  type BotGraphTaskFlowEdge,
  type BotGraphTaskFlowLane,
  type BotGraphTaskFlowNode,
  type BotGraphTaskFlowPayload,
  type BotGraphTaskFlowRootGroup,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyDroppedCounts,
  type BotGraphTopologyHandoffTargetNode,
  type BotGraphTopologyMemberNode,
  type BotGraphTopologyMode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyTaskNode,
  type BotGraphTopologyThreadNode,
  type BotGraphTopologyThreadTriggerSource,
  type BotGraphTopologyTriggerNode,
  type BotGraphTopologyTriggerSourceKind,
  type BotGraphTopologyTriggerStatus,
  type BotGraphTopologyTruncated,
  type BotGraphTopologyWorkspaceGroup,
  type BotGraphTriggerRunSummary,
  type BotGraphUpcomingSchedule,
  type BotGraphWorkspacePrState,
  type BotRuntimeStatus,
  type BotTaskLink,
  type BotTaskRecord,
  type BotThreadSummary,
  type OfficeRoomPresence,
  type TriagePermissionSummary,
  type WorkspaceMetadataLike,
} from "../shared/contracts.js";
import {
  aggregateBotRuntimeStatus,
  deriveBotThreadRuntimeStatus,
  resolveBotReaderKey,
} from "../shared/bot-status.js";
import { fnv1aHash } from "../shared/identity-palette.js";
import {
  parseWorkspaceOwnerMetadata,
  type TeamMemberProfile,
  type WorkspaceOwnerKind,
} from "../shared/settings.js";
import { sanitizeTextPreview, truncateCodePoints } from "../shared/turn-classifier.js";
import {
  BotMemoryStore,
  type BotDispatchRecord,
  type BotRecentDispatchesPerBotEntry,
  type BotTaskDbRow,
  type WorkspaceTaskSummaryRow,
} from "./bot-memory.js";
import { BotStore } from "./bot-store.js";
import { BotTaskService, type LiveAgentMeta } from "./bot-task-service.js";
import type { UsageLedger } from "./usage-ledger.js";

type PaseoHostDirLike = {
  self?: { serverId?: string | null; label?: string | null } | null;
  hosts?: Array<{ serverId?: string | null; label?: string | null; status?: string | null }> | null;
} | null;

type PaseoApi =
  | PluginHookContext["paseo"]
  | {
      agents?: {
        list?: (input?: unknown) => Promise<unknown>;
        ref?: (agentId: string) => unknown;
      };
      hosts?: {
        list?: () => Promise<PaseoHostDirLike | undefined>;
      };
      workspaces?: {
        list?: (input?: { page?: { limit?: number; cursor?: string } }) => Promise<{
          entries?: unknown[];
          pageInfo?: {
            hasMore?: boolean;
            nextCursor?: string | null;
            hasNextPage?: boolean;
            endCursor?: string | null;
          };
        }>;
      };
    };

export interface GraphWorkspaceSnapshot {
  id: string;
  name?: string | null;
  title?: string | null;
  projectDisplayName?: string | null;
  projectRootPath?: string | null;
  branch?: string | null;
  metadata?: unknown;
  hostId?: string | null;
  serverId?: string | null;
  canMemberEdit?: boolean | null;
  isDirty?: boolean | null;
  prState?: string | null;
  prUrl?: string | null;
  relatedPrUrl?: string | null;
  changeRequest?: {
    state?: string | null;
    url?: string | null;
  } | null;
}

interface ResolvedWorkspaceInfo extends WorkspaceMetadataLike {
  metadata?: unknown;
  canMemberEdit?: boolean | null;
  ownerKind: WorkspaceOwnerKind | null;
  hostId: string | null;
  isDirty: boolean | null;
  prState: BotGraphWorkspacePrState | null;
  relatedPrUrl: string | null;
}

const WORKSPACE_ACTIVE_TASK_TITLE_MAX_CHARS = 120;

function normalizeWorkspacePrState(raw: unknown): BotGraphWorkspacePrState | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "open" || norm === "draft" || norm === "merged" || norm === "closed") {
    return norm;
  }
  return null;
}

function normalizeHostStatus(raw: unknown): BotGraphHostStatus {
  if (typeof raw !== "string") return "unknown";
  const norm = raw.trim().toLowerCase();
  if (norm === "online" || norm === "offline" || norm === "error" || norm === "connecting") {
    return norm;
  }
  return "unknown";
}

function truncateWorkspaceTaskTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (Array.from(collapsed).length <= WORKSPACE_ACTIVE_TASK_TITLE_MAX_CHARS) {
    return collapsed;
  }
  return `${truncateCodePoints(collapsed, WORKSPACE_ACTIVE_TASK_TITLE_MAX_CHARS - 1).trimEnd()}…`;
}

const TOPOLOGY_TASKS_LIMIT = 500;
const TOPOLOGY_DISPATCHES_LIMIT = 200;
const TOPOLOGY_DELEGATIONS_LIMIT = 200;
const TOPOLOGY_TRIGGER_RUNS_LIMIT = 500;
const TOPOLOGY_TASK_EVENTS_LIMIT = 300;
const TOPOLOGY_BLOCKED_REASON_MAX_CHARS = 500;
const TOPOLOGY_FALLBACK_REASON_MAX_CHARS = 80;
const TOPOLOGY_TOP_FALLBACK_REASONS_LIMIT = 5;
export const DEFAULT_TOPOLOGY_CACHE_TTL_MS = 3_000;
const MAX_TOPOLOGY_CACHE_ENTRIES = 32;

function createEmptyCommandCenterTaskStats(): BotGraphCommandCenterTaskStats {
  return {
    total: 0,
    done: 0,
    inProgress: 0,
    pendingConfirm: 0,
    blocked: 0,
    cancelled: 0,
  };
}

function classifyCommandCenterTaskBucket(
  task: Pick<BotTaskRecord, "status" | "driftState">,
): "done" | "cancelled" | "blocked" | "pendingConfirm" | "inProgress" {
  if (task.status === "done") return "done";
  if (task.status === "cancelled") return "cancelled";
  if (task.status === "blocked" || task.driftState === "needs_review") return "blocked";
  if (task.status === "waiting" || task.driftState === "pending_confirm") return "pendingConfirm";
  return "inProgress";
}

function buildEmptyDroppedCounts(): BotGraphTopologyDroppedCounts {
  return {
    tasks: 0,
    dispatches: 0,
    delegations: 0,
    triggerRuns: 0,
    taskEvents: 0,
  };
}

function buildEmptyTriggerRunSummary(): BotGraphTriggerRunSummary {
  return {
    total: 0,
    succeeded: 0,
    failed: 0,
    unsettled: 0,
    fallbackCount: 0,
    topFallbackReasons: [],
  };
}

function buildEmptyCommandCenterSummary(): BotGraphCommandCenterSummary {
  return {
    rootThreads: { total: 0, settled: 0, active: 0, needsReply: 0 },
    rootTasks: createEmptyCommandCenterTaskStats(),
    subtasks: createEmptyCommandCenterTaskStats(),
    crossBotOwnership: [],
  };
}

function isTriggerRunUnsettled(run: {
  status: string;
  settlementStatus?: string | null;
  settledAt?: string | null;
}): boolean {
  return run.status === "queued" || (Boolean(run.settlementStatus) && !run.settledAt);
}

function isTriggerRunFailed(status: string): boolean {
  return (
    status === "failed" ||
    status === "blocked_budget" ||
    status === "blocked_rate_limit" ||
    status === "blocked_paused"
  );
}

export interface BotGraphTopologyTiming {
  hostId: string;
  mode: BotGraphTopologyMode;
  includeHidden: boolean;
  hostSnapshotMs: number;
  sqlMs: number;
  hydrateMs: number;
  layoutMs: number;
  botCount: number;
  edgeCount: number;
}

export interface BotGraphServiceOptions {
  botStore: BotStore;
  memoryStore: BotMemoryStore;
  taskService: BotTaskService;
  usageLedger?: UsageLedger | null;
  getHostId: () => string;
  getHostName?: () => string | null;
  getSharePresenceSummary?: () => boolean;
  getRosterMembers: () => readonly TeamMemberProfile[];
  getPaseo?: () => PaseoApi | null;
  listWorkspaces?: (paseo: PaseoApi | null | undefined) => Promise<GraphWorkspaceSnapshot[]>;
  canViewTask?: (row: BotTaskDbRow, actorMemberId: string | null | undefined) => boolean;
  hostSnapshotService?: HostSnapshotService;
  topologyCacheTtlMs?: number;
  onTiming?: (timing: BotGraphTopologyTiming) => void;
}

function extractWorkspaceBotOwnerId(
  ownerKind: WorkspaceOwnerKind | null | undefined,
  ownerId: string | null | undefined,
): string | null {
  if (ownerKind !== "bot" || !ownerId?.trim()) return null;
  const clean = ownerId.trim();
  return clean.startsWith("bot:") ? clean.slice(4) : clean;
}

function severityScore(severity: BotGraphSeverity): number {
  if (severity === "danger") return 2;
  if (severity === "warning") return 1;
  return 0;
}

function pickHigherSeverity(a: BotGraphSeverity, b: BotGraphSeverity): BotGraphSeverity {
  return severityScore(a) >= severityScore(b) ? a : b;
}

function computeTaskSeverity(task: BotTaskRecord): BotGraphSeverity {
  if (
    task.status === "blocked" ||
    task.driftState === "needs_review" ||
    task.executionSummary.links.some((link) => link.pendingPermissions > 0)
  ) {
    return "danger";
  }
  if (
    task.status === "waiting" ||
    task.unmetDependencies.length > 0 ||
    task.executionSummary.failedCount > 0
  ) {
    return "warning";
  }
  return "normal";
}

function computeTaskDurationMs(task: BotTaskRecord, nowMs: number): number | null {
  const startIso = task.startedAt ?? (task.status !== "pending" ? task.createdAt : null);
  if (!startIso) {
    return null;
  }
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) {
    return null;
  }
  const endMs = task.completedAt ? Date.parse(task.completedAt) : nowMs;
  if (!Number.isFinite(endMs)) {
    return null;
  }
  return Math.max(0, endMs - startMs);
}

function isDelegationActiveStatus(status: string): boolean {
  return status === "running" || status === "waiting_permission" || status === "needs_input";
}

function isTriggerKindSchedule(source: string): boolean {
  return source === "schedule";
}

function isDispatchCallbackTriggerRun(run: { source: string; triggerId?: string | null }): boolean {
  const trigId = (run.triggerId ?? "").trim();
  return trigId.startsWith("dispatch:") || run.source.trim().startsWith("dispatch:");
}

function extractBotIdFromRequester(requesterId: string | null | undefined): string | null {
  const trimmed = requesterId?.trim() ?? "";
  if (!trimmed) return null;
  if (trimmed.startsWith("bot:")) {
    const bare = trimmed.slice(4).trim();
    return bare.length > 0 ? bare : null;
  }
  return trimmed;
}

function pickWorkspaceProjectName(ws: GraphWorkspaceSnapshot): string | null {
  if (typeof ws.projectDisplayName === "string" && ws.projectDisplayName.trim()) {
    return ws.projectDisplayName.trim();
  }
  if (typeof ws.projectRootPath === "string" && ws.projectRootPath.trim()) {
    const base = path.basename(ws.projectRootPath.trim());
    return base || null;
  }
  return null;
}

function formatScheduleSpec(sch: {
  kind: string;
  intervalMinutes?: number;
  cronExpr?: string;
}): string | null {
  if (sch.kind === "cron" && sch.cronExpr?.trim()) {
    return sch.cronExpr.trim();
  }
  if (typeof sch.intervalMinutes === "number" && Number.isFinite(sch.intervalMinutes)) {
    return `every ${Math.floor(sch.intervalMinutes)}m`;
  }
  return null;
}

function isBareWorkspaceGroup(wsGroup: BotGraphTopologyWorkspaceGroup): boolean {
  if (wsGroup.workspaceId === null) return false;
  const hasMeta = Boolean(wsGroup.projectName?.trim() || wsGroup.branch?.trim());
  const label = (wsGroup.displayLabel ?? wsGroup.name).trim();
  if (!hasMeta && (isBareWorkspaceId(wsGroup.name) || isBareWorkspaceId(label))) {
    return true;
  }
  return isBareWorkspaceId(label);
}

function buildBotUpcomingSchedules(
  bot: BotDefinition,
  memoryStore: BotMemoryStore,
  nowMs: number,
): BotGraphUpcomingSchedule[] {
  const entries: Array<{ item: BotGraphUpcomingSchedule; nextMs: number }> = [];
  for (const sch of bot.schedules ?? []) {
    if (!sch.enabled) continue;
    if (sch.kind !== "cron" && sch.kind !== "interval") continue;
    const id = sch.id.trim();
    const label = sch.name?.trim() || "";
    const scheduleSummary = formatScheduleSpec(sch);
    if (!id || !label || !scheduleSummary) continue;
    if (isBareTopologyId(id) || isBareTopologyId(label) || isBareTopologyId(scheduleSummary)) {
      continue;
    }
    const lastTriggerAt =
      sch.kind === "interval" ? memoryStore.getLastTriggerRunAt(bot.id, sch.id) : null;
    const nextRunAt = computeScheduleNextRunAt(sch, { nowMs, lastTriggerAt });
    if (!nextRunAt) continue;
    const nextMs = Date.parse(nextRunAt);
    if (!Number.isFinite(nextMs) || nextMs <= nowMs) continue;
    entries.push({
      item: { id, label, nextRunAt, scheduleSummary },
      nextMs,
    });
  }
  entries.sort((a, b) => {
    if (a.nextMs !== b.nextMs) return a.nextMs - b.nextMs;
    return a.item.id.localeCompare(b.item.id);
  });
  return entries.map((entry) => entry.item);
}

function toSafePrivateRoomKey(bot: { ownerMemberId?: string | null }): string {
  const rawOwner = bot.ownerMemberId?.trim().toLowerCase() ?? "";
  if (rawOwner.includes("@")) {
    const digest = fnv1aHash(rawOwner).toString(16).padStart(8, "0");
    return `member:redacted-${digest}`;
  }
  return deriveBotRoomKey({
    ownerMemberId: bot.ownerMemberId,
    scope: "personal",
    teamSlug: null,
  });
}

function resolveSafeMemberDisplayName(
  ownerMemberId: string,
  rosterById: ReadonlyMap<string, TeamMemberProfile>,
): string {
  const key = ownerMemberId.trim();
  const member = rosterById.get(key) ?? rosterById.get(key.toLowerCase());
  const rawName = member?.name?.trim() ?? "";
  if (!rawName) return "Member";
  if (rawName.includes("@")) return "Member";
  if (rawName.toLowerCase() === key.toLowerCase()) return "Member";
  if (member?.email && rawName.toLowerCase() === member.email.trim().toLowerCase()) {
    return "Member";
  }
  return rawName;
}

function pickWorkspaceDisplayName(ws: GraphWorkspaceSnapshot): string {
  if (typeof ws.name === "string" && ws.name.trim()) return ws.name.trim();
  if (typeof ws.title === "string" && ws.title.trim()) return ws.title.trim();
  if (typeof ws.projectDisplayName === "string" && ws.projectDisplayName.trim()) {
    return ws.projectDisplayName.trim();
  }
  if (typeof ws.projectRootPath === "string" && ws.projectRootPath.trim()) {
    return path.basename(ws.projectRootPath.trim()) || ws.id;
  }
  return ws.id;
}

export class BotGraphService {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly taskService: BotTaskService;
  private readonly usageLedger: UsageLedger | null;
  private readonly getHostId: () => string;
  private readonly getHostName?: () => string | null;
  private readonly getSharePresenceSummary?: () => boolean;
  private readonly getRosterMembers: () => readonly TeamMemberProfile[];
  private readonly getPaseo?: () => PaseoApi | null;
  private readonly listWorkspacesFn?: (
    paseo: PaseoApi | null | undefined,
  ) => Promise<GraphWorkspaceSnapshot[]>;
  private readonly canViewTaskFn?: (
    row: BotTaskDbRow,
    actorMemberId: string | null | undefined,
  ) => boolean;
  private readonly hostSnapshotService: HostSnapshotService;
  private readonly onTiming?: (timing: BotGraphTopologyTiming) => void;
  private readonly topologyCacheTtlMs: number;
  private readonly topologyInFlight = new Map<string, Promise<BotGraphTopologyPayload>>();
  private readonly topologyCache = new Map<
    string,
    { value: BotGraphTopologyPayload; expiresAtMs: number; writeGen: number }
  >();
  private writeGeneration = 0;
  private readonly paseoInstanceIds = new WeakMap<object, number>();
  private nextPaseoInstanceId = 1;

  constructor(options: BotGraphServiceOptions) {
    this.botStore = options.botStore;
    this.memoryStore = options.memoryStore;
    this.taskService = options.taskService;
    this.usageLedger = options.usageLedger ?? null;
    this.getHostId = options.getHostId;
    this.getHostName = options.getHostName;
    this.getSharePresenceSummary = options.getSharePresenceSummary;
    this.getRosterMembers = options.getRosterMembers;
    this.getPaseo = options.getPaseo;
    this.listWorkspacesFn = options.listWorkspaces;
    this.canViewTaskFn = options.canViewTask;
    this.hostSnapshotService = options.hostSnapshotService ?? new HostSnapshotService();
    const rawTtl = options.topologyCacheTtlMs;
    this.topologyCacheTtlMs =
      typeof rawTtl === "number" && Number.isFinite(rawTtl)
        ? Math.max(0, Math.floor(rawTtl))
        : DEFAULT_TOPOLOGY_CACHE_TTL_MS;
    this.onTiming = options.onTiming;
  }

  getWriteGeneration(): number {
    return this.writeGeneration;
  }

  invalidateTopologyCache(): number {
    this.writeGeneration += 1;
    this.topologyCache.clear();
    return this.writeGeneration;
  }

  private getThreadsByBotMap(botIds: readonly string[]): Map<string, BotThreadSummary[]> {
    if (typeof this.memoryStore.listThreadsForBots === "function") {
      return this.memoryStore.listThreadsForBots(botIds);
    }
    const map = new Map<string, BotThreadSummary[]>();
    for (const botId of botIds) {
      map.set(botId, this.memoryStore.listThreads(botId));
    }
    return map;
  }

  private emitTiming(timing: BotGraphTopologyTiming): void {
    this.onTiming?.(timing);
    console.debug(
      `[TeamCollab][BotGraph] topology host=${timing.hostId} mode=${timing.mode} includeHidden=${timing.includeHidden} hostSnapshotMs=${timing.hostSnapshotMs} sqlMs=${timing.sqlMs} hydrateMs=${timing.hydrateMs} layoutMs=${timing.layoutMs} bots=${timing.botCount} edges=${timing.edgeCount}`,
    );
  }

  private async fetchLiveAgentsMap(
    paseo: PaseoApi | null | undefined,
    nowMs: number,
  ): Promise<Map<string, LiveAgentMeta> | null> {
    const snapshot = await this.hostSnapshotService.getLiveAgentsSnapshot(paseo, { nowMs });
    if (!snapshot) {
      return null;
    }
    const map = new Map<string, LiveAgentMeta>();
    for (const ag of snapshot.entries) {
      map.set(ag.id, toLiveAgentMeta(ag));
    }
    return map;
  }

  private async fetchHostStatusMap(
    paseo: PaseoApi | null | undefined,
    selfHostId: string,
  ): Promise<Map<string, BotGraphHostStatus>> {
    const map = new Map<string, BotGraphHostStatus>();
    const hostsListFn = (
      paseo as { hosts?: { list?: () => Promise<PaseoHostDirLike | undefined> } } | null | undefined
    )?.hosts?.list;
    if (typeof hostsListFn !== "function") {
      return map;
    }
    try {
      const hostDir = await hostsListFn();
      if (!hostDir) return map;
      const selfId =
        typeof hostDir.self?.serverId === "string" && hostDir.self.serverId.trim()
          ? hostDir.self.serverId.trim()
          : selfHostId.trim();
      if (selfId) {
        map.set(selfId, "online");
      }
      for (const h of hostDir.hosts ?? []) {
        const serverId = typeof h?.serverId === "string" ? h.serverId.trim() : "";
        if (!serverId) continue;
        map.set(serverId, normalizeHostStatus(h?.status));
      }
    } catch {
      // Gracefully degrade when host directory RPC is unavailable or fails.
    }
    return map;
  }

  private async fetchWorkspacesMap(
    paseo: PaseoApi | null | undefined,
  ): Promise<Map<string, ResolvedWorkspaceInfo>> {
    const map = new Map<string, ResolvedWorkspaceInfo>();
    let rawList: GraphWorkspaceSnapshot[] = [];
    if (this.listWorkspacesFn) {
      try {
        rawList = await this.listWorkspacesFn(paseo);
      } catch {
        rawList = [];
      }
    } else if (paseo?.workspaces?.list) {
      const snapshot = await this.hostSnapshotService.getWorkspacesSnapshot(paseo);
      if (snapshot) {
        rawList = snapshot.entries.map((rec) => {
          const rawChangeReq =
            rec.changeRequest &&
            typeof rec.changeRequest === "object" &&
            !Array.isArray(rec.changeRequest)
              ? (rec.changeRequest as { state?: unknown; url?: unknown })
              : null;
          return {
            id: rec.id,
            name: typeof rec.name === "string" ? rec.name : null,
            title: typeof rec.title === "string" ? rec.title : null,
            projectDisplayName:
              typeof rec.projectDisplayName === "string" ? rec.projectDisplayName : null,
            projectRootPath: typeof rec.projectRootPath === "string" ? rec.projectRootPath : null,
            branch: typeof rec.branch === "string" ? rec.branch : null,
            metadata: rec.metadata,
            canMemberEdit:
              typeof (rec as { canMemberEdit?: unknown }).canMemberEdit === "boolean"
                ? (rec as { canMemberEdit?: boolean }).canMemberEdit!
                : null,
            hostId: typeof rec.hostId === "string" ? rec.hostId : null,
            serverId: typeof rec.serverId === "string" ? rec.serverId : null,
            isDirty: typeof rec.isDirty === "boolean" ? rec.isDirty : null,
            prState: typeof rec.prState === "string" ? rec.prState : null,
            prUrl: typeof rec.prUrl === "string" ? rec.prUrl : null,
            relatedPrUrl: typeof rec.relatedPrUrl === "string" ? rec.relatedPrUrl : null,
            changeRequest: rawChangeReq
              ? {
                  state: typeof rawChangeReq.state === "string" ? rawChangeReq.state : null,
                  url: typeof rawChangeReq.url === "string" ? rawChangeReq.url : null,
                }
              : null,
          };
        });
      }
    }

    for (const ws of rawList) {
      if (!ws?.id) continue;
      const owner = parseWorkspaceOwnerMetadata(ws.metadata);
      const rawHostId =
        (typeof ws.hostId === "string" && ws.hostId.trim()) ||
        (typeof ws.serverId === "string" && ws.serverId.trim()) ||
        null;
      const rawPrUrl = ws.relatedPrUrl ?? ws.prUrl ?? ws.changeRequest?.url ?? null;
      const prState = normalizeWorkspacePrState(ws.prState ?? ws.changeRequest?.state);
      map.set(ws.id, {
        workspaceId: ws.id,
        name: pickWorkspaceDisplayName(ws),
        projectName: pickWorkspaceProjectName(ws),
        branch: typeof ws.branch === "string" && ws.branch.trim() ? ws.branch.trim() : null,
        metadata: ws.metadata,
        canMemberEdit: typeof ws.canMemberEdit === "boolean" ? ws.canMemberEdit : null,
        ownerId: owner?.id ?? null,
        ownerName: owner?.name ?? null,
        ownerKind: owner?.kind ?? null,
        hostId: rawHostId,
        isDirty: typeof ws.isDirty === "boolean" ? ws.isDirty : null,
        prState,
        relatedPrUrl: sanitizeRelatedPrUrl(rawPrUrl),
      });
    }
    return map;
  }

  private collectInvisibleAgentIds(params: {
    allBots: readonly BotDefinition[];
    visibleBotIdSet: ReadonlySet<string>;
    recentDelegations?: ReadonlyArray<{
      botId: string;
      callerBotId?: string | null;
      botAgentId: string;
    }>;
    liveMap: Map<string, LiveAgentMeta> | null;
    workspacesById?: ReadonlyMap<string, ResolvedWorkspaceInfo>;
  }): {
    threadAgentToBotId: Map<string, string>;
    invisibleAgentIds: Set<string>;
    threadsByVisibleBot: Map<string, BotThreadSummary[]>;
  } {
    const threadAgentToBotId = new Map<string, string>();
    const invisibleAgentIds = new Set<string>();
    const threadsByVisibleBot = new Map<string, BotThreadSummary[]>();

    const threadsByAllBotId = this.getThreadsByBotMap(params.allBots.map((b) => b.id));
    for (const bot of params.allBots) {
      const threads = threadsByAllBotId.get(bot.id) ?? [];
      const isVisible = params.visibleBotIdSet.has(bot.id);
      if (isVisible) {
        threadsByVisibleBot.set(bot.id, threads);
      }
      for (const thr of threads) {
        threadAgentToBotId.set(thr.agentId, bot.id);
        if (!isVisible) {
          invisibleAgentIds.add(thr.agentId);
        }
      }
    }

    for (const del of params.recentDelegations ?? []) {
      if (
        !params.visibleBotIdSet.has(del.botId) ||
        (del.callerBotId && !params.visibleBotIdSet.has(del.callerBotId))
      ) {
        invisibleAgentIds.add(del.botAgentId);
      }
    }

    if (params.liveMap) {
      if (params.workspacesById) {
        for (const [agentId, live] of params.liveMap.entries()) {
          if (live.workspaceId) {
            const ws = params.workspacesById.get(live.workspaceId);
            const ownerBotId = extractWorkspaceBotOwnerId(ws?.ownerKind, ws?.ownerId);
            if (ownerBotId && !params.visibleBotIdSet.has(ownerBotId)) {
              invisibleAgentIds.add(agentId);
            }
          }
        }
      }

      // Walk ancestor chains iteratively so multi-hop subagent trees are pruned regardless of map iteration order
      for (const agentId of params.liveMap.keys()) {
        if (invisibleAgentIds.has(agentId)) continue;
        const chain: string[] = [];
        const visited = new Set<string>();
        let cursor: string | null = agentId;
        let isHidden = false;
        while (cursor && chain.length < 32 && !visited.has(cursor)) {
          visited.add(cursor);
          chain.push(cursor);
          if (invisibleAgentIds.has(cursor)) {
            isHidden = true;
            break;
          }
          const threadBot = threadAgentToBotId.get(cursor);
          if (threadBot && !params.visibleBotIdSet.has(threadBot)) {
            isHidden = true;
            break;
          }
          cursor = params.liveMap.get(cursor)?.parentAgentId ?? null;
        }
        if (isHidden) {
          for (const id of chain) {
            invisibleAgentIds.add(id);
          }
        }
      }
    }

    return { threadAgentToBotId, invisibleAgentIds, threadsByVisibleBot };
  }

  private evaluateBotNodeStatus(params: {
    bot: BotDefinition;
    threads: readonly BotThreadSummary[];
    liveMap: Map<string, LiveAgentMeta> | null;
    readMap?: ReadonlyMap<string, string>;
  }): {
    status: BotRuntimeStatus;
    primaryThreadId: string | null;
    primaryAgentId: string | null;
    pendingPermissions: TriagePermissionSummary[];
    pendingPermissionEntries: BotGraphPendingPermissionEntry[];
    waitingPermissionCount: number;
    needsReplyThreadCount: number;
    delegationWaitingCount: number;
    unreadThreadCount: number;
  } {
    const activeThreads = params.threads.filter((t) => !t.archivedAt);
    const primaryThread =
      activeThreads.find((t) => t.isPrimary) ?? activeThreads[0] ?? params.threads[0] ?? null;

    if (params.bot.guardrails.pausedByGuardrail) {
      return {
        status: "paused",
        primaryThreadId: primaryThread?.threadId ?? null,
        primaryAgentId: primaryThread?.agentId ?? params.bot.primaryAgentId ?? null,
        pendingPermissions: [],
        pendingPermissionEntries: [],
        waitingPermissionCount: 0,
        needsReplyThreadCount: 0,
        delegationWaitingCount: 0,
        unreadThreadCount: 0,
      };
    }

    const readMap = params.readMap;
    const pendingPermissions: TriagePermissionSummary[] = [];
    const pendingPermissionEntries: BotGraphPendingPermissionEntry[] = [];
    let waitingPermissionCount = 0;
    let needsReplyThreadCount = 0;
    let delegationWaitingCount = 0;
    let unreadThreadCount = 0;
    let hasRunning = false;
    let hasNeedsInput = false;
    let hasError = false;
    let hasDelegationWaiting = false;
    let hasUnread = false;

    for (const thr of activeThreads) {
      const live = params.liveMap?.get(thr.agentId);
      const perms = live?.pendingPermissionSummaries ?? [];
      let threadPermCount = 0;
      if (perms.length > 0) {
        pendingPermissions.push(...perms);
        for (const perm of perms) {
          pendingPermissionEntries.push({ agentId: thr.agentId, permission: perm });
        }
        threadPermCount = perms.length;
        waitingPermissionCount += perms.length;
      } else if (live?.requiresAttention && live.attentionReason === "permission") {
        threadPermCount = 1;
        waitingPermissionCount += 1;
      }

      const isWaiting = Boolean(
        live && (live.status === "running" || live.waitingOn > 0 || live.localWaitingOn > 0),
      );
      const derived = deriveBotThreadRuntimeStatus({
        threadKind: resolveBotThreadKind(thr),
        pendingPermissions: threadPermCount,
        requiresAttention: live?.requiresAttention,
        attentionReason: live?.attentionReason,
        isLiveRunning: isWaiting,
        isLiveError: Boolean(live?.error || live?.status === "error"),
        lastTurnCompletedAt: thr.lastTurnCompletedAt,
        lastTurnStopKind: thr.lastTurnStopKind,
        lastTurnAsksUser: thr.lastTurnAsksUser,
        lastReadAt: readMap?.get(thr.threadId) ?? null,
      });

      if (derived.runtimeStatus === "running") {
        hasRunning = true;
      } else if (derived.runtimeStatus === "needs_input") {
        hasNeedsInput = true;
      } else if (derived.runtimeStatus === "error") {
        hasError = true;
      } else if (derived.runtimeStatus === "delegation_waiting") {
        hasDelegationWaiting = true;
        delegationWaitingCount += 1;
      } else if (derived.runtimeStatus === "unread") {
        hasUnread = true;
        unreadThreadCount += 1;
      }
      if (derived.needsReply) {
        needsReplyThreadCount += 1;
      }
    }

    const status = aggregateBotRuntimeStatus({
      hasPermission: waitingPermissionCount > 0,
      hasRunning,
      hasNeedsInput,
      hasError,
      hasDelegationWaiting,
      hasUnread,
      pausedByGuardrail: params.bot.guardrails.pausedByGuardrail,
      pausePrecedesActiveSignals: true,
    });

    return {
      status,
      primaryThreadId: primaryThread?.threadId ?? null,
      primaryAgentId: primaryThread?.agentId ?? params.bot.primaryAgentId ?? null,
      pendingPermissions,
      pendingPermissionEntries,
      waitingPermissionCount,
      needsReplyThreadCount,
      delegationWaitingCount,
      unreadThreadCount,
    };
  }

  private resolveAgentOwnerBotId(params: {
    agentId: string;
    live: LiveAgentMeta | undefined;
    threadAgentToBotId: ReadonlyMap<string, string>;
    visibleBotIdSet: ReadonlySet<string>;
    visibleAgentById: ReadonlyMap<string, BotGraphTopologyAgentSummary>;
    dispatchByTargetAgent: ReadonlyMap<string, BotDispatchRecord>;
    workspacesById: ReadonlyMap<string, ResolvedWorkspaceInfo>;
    linkedBotByAgentId: ReadonlyMap<string, string>;
    liveMap: Map<string, LiveAgentMeta> | null;
  }): string | null {
    const linked = params.linkedBotByAgentId.get(params.agentId);
    if (linked && params.visibleBotIdSet.has(linked)) return linked;

    const dispatch = params.dispatchByTargetAgent.get(params.agentId);
    if (dispatch && params.visibleBotIdSet.has(dispatch.sourceBotId)) {
      return dispatch.sourceBotId;
    }

    let cursorParent = params.live?.parentAgentId ?? null;
    const seen = new Set<string>();
    while (cursorParent && !seen.has(cursorParent)) {
      seen.add(cursorParent);
      const fromThread = params.threadAgentToBotId.get(cursorParent);
      if (fromThread) {
        return params.visibleBotIdSet.has(fromThread) ? fromThread : null;
      }
      const fromDispatch = params.dispatchByTargetAgent.get(cursorParent);
      if (fromDispatch && params.visibleBotIdSet.has(fromDispatch.sourceBotId)) {
        return fromDispatch.sourceBotId;
      }
      cursorParent = params.liveMap?.get(cursorParent)?.parentAgentId ?? null;
    }

    const existingOwner = params.visibleAgentById.get(params.agentId)?.ownerBotId;
    if (existingOwner && params.visibleBotIdSet.has(existingOwner)) {
      return existingOwner;
    }

    const wsId = params.live?.workspaceId;
    if (wsId) {
      const ws = params.workspacesById.get(wsId);
      const wsBotId = extractWorkspaceBotOwnerId(ws?.ownerKind, ws?.ownerId);
      if (wsBotId && params.visibleBotIdSet.has(wsBotId)) {
        return wsBotId;
      }
    }
    return null;
  }

  private getPaseoInstanceKey(paseo: PaseoApi | null | undefined): string {
    if (!paseo || typeof paseo !== "object") return "none";
    const existing = this.paseoInstanceIds.get(paseo);
    if (existing !== undefined) return String(existing);
    const id = this.nextPaseoInstanceId;
    this.nextPaseoInstanceId += 1;
    this.paseoInstanceIds.set(paseo, id);
    return String(id);
  }

  private collectPrivateRoomCandidates(params: {
    allBots: readonly BotDefinition[];
    visibleBotIdSet: ReadonlySet<string>;
    visibleRoomKeySet: ReadonlySet<string>;
    actorMemberId: string | null;
    hostId: string;
    viewerHostId: string | null;
    sharePresenceSummary: boolean;
  }): BotDefinition[] {
    if (!params.sharePresenceSummary) return [];
    const normalizedHostId = params.hostId.trim();
    if (!normalizedHostId) return [];
    const normalizedViewerHostId = params.viewerHostId?.trim() ?? "";
    if (!normalizedViewerHostId || normalizedViewerHostId !== normalizedHostId) {
      return [];
    }
    const actorKey = params.actorMemberId?.trim().toLowerCase() || null;
    return params.allBots.filter((bot) => {
      if (params.visibleBotIdSet.has(bot.id)) return false;
      if (bot.hidden) return false;
      if (bot.scope !== "personal") return false;
      if (actorKey && bot.ownerMemberId.trim().toLowerCase() === actorKey) return false;
      const roomKey = toSafePrivateRoomKey(bot);
      if (params.visibleRoomKeySet.has(roomKey)) return false;
      return true;
    });
  }

  private buildRoomPresenceSummaries(params: {
    candidates: readonly BotDefinition[];
    rosterById: ReadonlyMap<string, TeamMemberProfile>;
    liveMap: Map<string, LiveAgentMeta> | null;
    since30dIso: string;
  }): OfficeRoomPresence[] {
    if (params.candidates.length === 0) return [];
    const candidateBotIds = params.candidates.map((bot) => bot.id);
    const activeTaskCountByBot = new Map<string, number>();
    const blockedTaskCountByBot = new Map<string, number>();
    const recentTasks = this.memoryStore.listRecentTasksForBots(
      candidateBotIds,
      params.since30dIso,
      TOPOLOGY_TASKS_LIMIT,
    );
    for (const row of recentTasks) {
      if (!isBotTaskActiveStatus(row.status)) continue;
      activeTaskCountByBot.set(row.ownerBotId, (activeTaskCountByBot.get(row.ownerBotId) ?? 0) + 1);
      if (row.status === "blocked") {
        blockedTaskCountByBot.set(
          row.ownerBotId,
          (blockedTaskCountByBot.get(row.ownerBotId) ?? 0) + 1,
        );
      }
    }

    const byRoomKey = new Map<
      string,
      {
        roomKey: string;
        memberDisplayName: string;
        activeCount: number;
        blockedCount: number;
        hasPendingReply: boolean;
      }
    >();

    const threadsByCandidateBotId = this.getThreadsByBotMap(candidateBotIds);
    const threadIdsByOwnerKey = new Map<string, string[]>();
    for (const bot of params.candidates) {
      const ownerKey = bot.ownerMemberId.trim().toLowerCase();
      if (!ownerKey) continue;
      const activeIds = (threadsByCandidateBotId.get(bot.id) ?? [])
        .filter((t) => !t.archivedAt)
        .map((t) => t.threadId);
      if (activeIds.length === 0) continue;
      const bucket = threadIdsByOwnerKey.get(ownerKey) ?? [];
      bucket.push(...activeIds);
      threadIdsByOwnerKey.set(ownerKey, bucket);
    }
    const readMapByOwnerKey = new Map<string, Map<string, string>>();
    if (typeof this.memoryStore.getThreadReadMapForThreads === "function") {
      for (const [ownerKey, ids] of threadIdsByOwnerKey.entries()) {
        readMapByOwnerKey.set(ownerKey, this.memoryStore.getThreadReadMapForThreads(ids, ownerKey));
      }
    }

    for (const bot of params.candidates) {
      const roomKey = toSafePrivateRoomKey(bot);
      const memberDisplayName = resolveSafeMemberDisplayName(bot.ownerMemberId, params.rosterById);
      const threads = threadsByCandidateBotId.get(bot.id) ?? [];
      const ownerKey = bot.ownerMemberId.trim().toLowerCase();
      const evalState = this.evaluateBotNodeStatus({
        bot,
        threads,
        liveMap: params.liveMap,
        readMap: readMapByOwnerKey.get(ownerKey),
      });
      const isBotActive =
        evalState.status === "running" ||
        evalState.status === "waiting_permission" ||
        evalState.status === "needs_input";
      const isBotBlocked =
        evalState.status === "waiting_permission" || evalState.status === "error";
      const botPendingReply =
        evalState.status === "needs_input" || evalState.needsReplyThreadCount > 0;
      const botActiveTasks = activeTaskCountByBot.get(bot.id) ?? 0;
      const botBlockedTasks = blockedTaskCountByBot.get(bot.id) ?? 0;

      const existing = byRoomKey.get(roomKey);
      const deltaActive = Math.max(isBotActive ? 1 : 0, botActiveTasks);
      const deltaBlocked = Math.max(isBotBlocked ? 1 : 0, botBlockedTasks);
      if (existing) {
        existing.activeCount += deltaActive;
        existing.blockedCount += deltaBlocked;
        existing.hasPendingReply = existing.hasPendingReply || botPendingReply;
        if (existing.memberDisplayName === "Member" && memberDisplayName !== "Member") {
          existing.memberDisplayName = memberDisplayName;
        }
      } else {
        byRoomKey.set(roomKey, {
          roomKey,
          memberDisplayName,
          activeCount: deltaActive,
          blockedCount: deltaBlocked,
          hasPendingReply: botPendingReply,
        });
      }
    }

    return Array.from(byRoomKey.values())
      .sort((a, b) => a.roomKey.localeCompare(b.roomKey))
      .map((entry) =>
        OfficeRoomPresenceSchema.parse({
          roomKey: entry.roomKey,
          memberDisplayName: entry.memberDisplayName,
          activeCount: entry.activeCount,
          blockedCount: entry.blockedCount,
          hasPendingReply: entry.hasPendingReply,
        }),
      );
  }

  private buildTopologyFlightKey(params: {
    hostId: string;
    hostName: string | null;
    viewerHostId: string | null;
    sharePresenceSummary: boolean;
    actorMemberId: string | null;
    roster: readonly TeamMemberProfile[];
    allBots: readonly BotDefinition[];
    mode: BotGraphTopologyMode;
    includeHidden: boolean;
    includeHistory30d: boolean;
    focusRootIds: readonly string[];
    paseo: PaseoApi | null | undefined;
    taskWriteGen: number;
    graphWriteGen: number;
    explicitNowMs: number | undefined;
  }): string {
    const normalizeTeams = (teams: readonly string[] | undefined): string[] =>
      Array.isArray(teams)
        ? Array.from(new Set(teams.map((t) => t.trim().toLowerCase()).filter(Boolean))).sort()
        : [];
    const actorLower = params.actorMemberId?.trim().toLowerCase() || null;
    const actorProfile = actorLower
      ? (params.roster.find((m) => m.id.trim().toLowerCase() === actorLower) ?? null)
      : null;
    const actorTeams = normalizeTeams(actorProfile?.teams);
    const actorFingerprint = actorProfile
      ? `${actorProfile.enabled !== false ? "1" : "0"}:${actorTeams.join(",")}`
      : "none";
    const rosterFingerprint = params.roster
      .map((m) =>
        JSON.stringify([m.id, m.name ?? "", m.enabled !== false ? 1 : 0, normalizeTeams(m.teams)]),
      )
      .sort()
      .join("|");
    const botsFingerprint = params.allBots
      .map((bot) =>
        JSON.stringify([
          bot.id,
          bot.hidden ? 1 : 0,
          bot.scope,
          bot.ownerMemberId ?? "",
          bot.teamSlug ?? "",
          [...(bot.maintainerMemberIds ?? [])].sort(),
          bot.updatedAt ?? "",
          bot.name,
          bot.shortName ?? "",
          bot.officeRoom ?? "",
          bot.roleLabel ?? "",
          bot.allowedDelegateBotIds ?? [],
          (bot.schedules ?? []).map((s) => [
            s.id,
            s.enabled ? 1 : 0,
            s.kind,
            s.cronExpr ?? "",
            s.intervalMinutes ?? 0,
            s.name,
          ]),
          (bot.eventSubscriptions ?? []).map((e) => [e.id, e.enabled ? 1 : 0, e.eventKind]),
        ]),
      )
      .sort()
      .join("|");
    return JSON.stringify([
      params.hostId,
      params.hostName ?? "",
      params.viewerHostId ?? "",
      params.sharePresenceSummary ? 1 : 0,
      actorLower ?? "",
      actorFingerprint,
      rosterFingerprint,
      botsFingerprint,
      params.mode,
      params.includeHidden ? 1 : 0,
      params.includeHistory30d ? 1 : 0,
      params.focusRootIds,
      this.getPaseoInstanceKey(params.paseo),
      params.taskWriteGen,
      params.graphWriteGen,
      params.explicitNowMs !== undefined ? String(params.explicitNowMs) : "__live__",
    ]);
  }

  async getTopology(params: {
    actorMemberId?: string | null;
    viewerHostId?: string | null;
    includeHistory30d?: boolean;
    mode?: BotGraphTopologyMode;
    includeHidden?: boolean;
    focusRootTaskId?: string | null;
    focusRootTaskIds?: readonly string[] | null;
    paseo?: PaseoApi | null;
    nowMs?: number;
  }): Promise<BotGraphTopologyPayload> {
    const hostId = this.getHostId();
    const hostName = this.getHostName?.() ?? null;
    const viewerHostId = params.viewerHostId?.trim() || null;
    const sharePresenceSummary = this.getSharePresenceSummary
      ? this.getSharePresenceSummary() !== false
      : true;
    const mode: BotGraphTopologyMode = params.mode ?? "full";
    const includeHidden = params.includeHidden ?? false;
    const includeHistory30d = params.includeHistory30d === true;
    const activePaseo = params.paseo ?? this.getPaseo?.() ?? null;
    const actorMemberId = params.actorMemberId?.trim() || null;

    const focusRootSet = new Set<string>();
    if (params.focusRootTaskId?.trim()) {
      focusRootSet.add(params.focusRootTaskId.trim());
    }
    for (const rawId of params.focusRootTaskIds ?? []) {
      const clean = rawId.trim();
      if (clean) focusRootSet.add(clean);
    }
    const focusRootIds = Array.from(focusRootSet).sort();
    const roster = this.getRosterMembers();
    const allBots = this.botStore.listBots();
    const taskWriteGen =
      typeof this.memoryStore.getTaskWriteGeneration === "function"
        ? this.memoryStore.getTaskWriteGeneration()
        : 0;
    const graphWriteGen = this.writeGeneration;
    const flightKey = this.buildTopologyFlightKey({
      hostId,
      hostName,
      viewerHostId,
      sharePresenceSummary,
      actorMemberId,
      roster,
      allBots,
      mode,
      includeHidden,
      includeHistory30d,
      focusRootIds,
      paseo: activePaseo,
      taskWriteGen,
      graphWriteGen,
      explicitNowMs: params.nowMs,
    });
    const checkNowMs = params.nowMs ?? Date.now();
    if (this.topologyCacheTtlMs > 0) {
      const cached = this.topologyCache.get(flightKey);
      if (cached) {
        if (cached.writeGen === graphWriteGen && cached.expiresAtMs > checkNowMs) {
          return cached.value;
        }
        this.topologyCache.delete(flightKey);
      }
    }
    const existing = this.topologyInFlight.get(flightKey);
    if (existing) {
      return existing;
    }

    const promise = this.computeTopology({
      ...params,
      actorMemberId,
      viewerHostId,
      sharePresenceSummary,
      hostId,
      hostName,
      mode,
      includeHidden,
      activePaseo,
      focusRootSet,
      roster,
      allBots,
    })
      .then((payload) => {
        if (
          this.topologyCacheTtlMs > 0 &&
          this.writeGeneration === graphWriteGen &&
          (typeof this.memoryStore.getTaskWriteGeneration !== "function" ||
            this.memoryStore.getTaskWriteGeneration() === taskWriteGen)
        ) {
          if (this.topologyCache.size >= MAX_TOPOLOGY_CACHE_ENTRIES) {
            const oldestKey = this.topologyCache.keys().next().value;
            if (oldestKey !== undefined) {
              this.topologyCache.delete(oldestKey);
            }
          }
          const cacheNowMs = params.nowMs ?? Date.now();
          this.topologyCache.set(flightKey, {
            value: payload,
            expiresAtMs: cacheNowMs + this.topologyCacheTtlMs,
            writeGen: graphWriteGen,
          });
        }
        return payload;
      })
      .finally(() => {
        if (this.topologyInFlight.get(flightKey) === promise) {
          this.topologyInFlight.delete(flightKey);
        }
      });
    this.topologyInFlight.set(flightKey, promise);
    return promise;
  }

  private async computeTopology(params: {
    actorMemberId: string | null;
    viewerHostId: string | null;
    sharePresenceSummary: boolean;
    includeHistory30d?: boolean;
    mode: BotGraphTopologyMode;
    includeHidden: boolean;
    focusRootTaskId?: string | null;
    focusRootTaskIds?: readonly string[] | null;
    paseo?: PaseoApi | null;
    nowMs?: number;
    hostId: string;
    hostName: string | null;
    activePaseo: PaseoApi | null;
    focusRootSet: Set<string>;
    roster: readonly TeamMemberProfile[];
    allBots: readonly BotDefinition[];
  }): Promise<BotGraphTopologyPayload> {
    const nowMs = params.nowMs ?? Date.now();
    const {
      hostId,
      hostName,
      viewerHostId,
      sharePresenceSummary,
      mode,
      includeHidden,
      activePaseo,
      focusRootSet,
      roster,
      allBots,
    } = params;
    const since30dIso = new Date(
      nowMs - BOT_GRAPH_HISTORY_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();

    const allBotMap = new Map(allBots.map((b) => [b.id, b]));
    const authVisibleBots = allBots.filter((bot) =>
      this.taskService.canMemberViewBotRecord(bot, params.actorMemberId),
    );
    const visibleBots = includeHidden
      ? authVisibleBots
      : authVisibleBots.filter((bot) => !bot.hidden);
    const visibleBotIdSet = new Set(visibleBots.map((b) => b.id));
    const visibleBotIds = visibleBots.map((b) => b.id);
    const visibleBotMap = new Map(visibleBots.map((b) => [b.id, b]));

    const rosterNameById = new Map<string, string>();
    const rosterById = new Map<string, TeamMemberProfile>();
    for (const member of roster) {
      if (member.id) {
        rosterNameById.set(member.id, member.name || member.id);
        rosterById.set(member.id, member);
        rosterById.set(member.id.trim().toLowerCase(), member);
      }
    }

    const emptyTruncated: BotGraphTopologyTruncated = {
      tasks: false,
      dispatches: false,
      delegations: false,
      triggerRuns: false,
      taskEvents: false,
    };

    if (visibleBotIds.length === 0) {
      const privateCandidates = this.collectPrivateRoomCandidates({
        allBots,
        visibleBotIdSet,
        visibleRoomKeySet: new Set(),
        actorMemberId: params.actorMemberId,
        hostId,
        viewerHostId,
        sharePresenceSummary,
      });
      const snapshotStartMs = privateCandidates.length > 0 ? performance.now() : 0;
      const liveMap =
        privateCandidates.length > 0 ? await this.fetchLiveAgentsMap(activePaseo, nowMs) : null;
      const hostSnapshotMs =
        privateCandidates.length > 0
          ? Math.max(0, Math.round(performance.now() - snapshotStartMs))
          : 0;
      const sqlStartMs = privateCandidates.length > 0 ? performance.now() : 0;
      const roomPresence = this.buildRoomPresenceSummaries({
        candidates: privateCandidates,
        rosterById,
        liveMap,
        since30dIso,
      });
      const sqlMs =
        privateCandidates.length > 0 ? Math.max(0, Math.round(performance.now() - sqlStartMs)) : 0;
      this.emitTiming({
        hostId,
        mode,
        includeHidden,
        hostSnapshotMs,
        sqlMs,
        hydrateMs: 0,
        layoutMs: 0,
        botCount: 0,
        edgeCount: 0,
      });
      return {
        hostId,
        hostName,
        generatedAt: new Date(nowMs).toISOString(),
        mode,
        includeHidden,
        needsReplyBotCount: 0,
        needsReplyThreadCount: 0,
        truncated: emptyTruncated,
        droppedCounts: buildEmptyDroppedCounts(),
        droppedActiveCount: 0,
        ...(mode !== "live" ? { triggerRunSummary: buildEmptyTriggerRunSummary() } : {}),
        commandCenterSummary: buildEmptyCommandCenterSummary(),
        members: [],
        triggers: [],
        bots: [],
        workspaceGroups: [],
        edges: [],
        rootTaskChoices: [],
        threads: [],
        tasks: [],
        handoffTargets: [],
        autoFolded: false,
        hiddenHistoryEdgeCount: 0,
        foldedThreadCount: 0,
        foldedTaskCount: 0,
        hiddenSummary: {
          omittedTriggers: 0,
          omittedEmptyWorkspaces: 0,
          omittedIdleBots: 0,
        },
        roomPresence,
      };
    }

    const snapshotStartMs = performance.now();
    const [liveMap, workspacesById, hostStatusById] = await Promise.all([
      this.fetchLiveAgentsMap(activePaseo, nowMs),
      this.fetchWorkspacesMap(activePaseo),
      this.fetchHostStatusMap(activePaseo, hostId),
    ]);
    const hostSnapshotMs = Math.max(0, Math.round(performance.now() - snapshotStartMs));

    const canViewTopologyTask = (row: BotTaskDbRow) => {
      const ownerBot = allBotMap.get(row.ownerBotId) ?? null;
      if (!includeHidden && ownerBot?.hidden) {
        return false;
      }
      return (
        this.taskService.canMemberViewBotRecord(ownerBot, params.actorMemberId, row.requesterId) &&
        (this.canViewTaskFn ? this.canViewTaskFn(row, params.actorMemberId) : true)
      );
    };
    const baseCanViewThreadBot = this.taskService.createMemberThreadBotViewerForGraph(
      params.actorMemberId,
    );
    const canViewThreadBot = (botId: string) =>
      (includeHidden || visibleBotIdSet.has(botId)) && baseCanViewThreadBot(botId);

    const sqlStartMs = performance.now();
    const rawRecentTasks = this.memoryStore.listRecentTasksForBots(
      visibleBotIds,
      since30dIso,
      TOPOLOGY_TASKS_LIMIT,
    );
    const taskCounts =
      typeof this.memoryStore.countRecentTasksForBots === "function"
        ? this.memoryStore.countRecentTasksForBots(visibleBotIds, since30dIso)
        : null;
    const tasksDropped = taskCounts ? Math.max(0, taskCounts.total - rawRecentTasks.length) : 0;
    const tasksTruncated = taskCounts
      ? tasksDropped > 0
      : rawRecentTasks.length >= TOPOLOGY_TASKS_LIMIT &&
        this.memoryStore.hasMoreRecentTasksForBots(
          visibleBotIds,
          since30dIso,
          TOPOLOGY_TASKS_LIMIT,
        );
    const activeTasksReturned = rawRecentTasks.filter((r) =>
      isBotTaskActiveStatus(r.status),
    ).length;
    const droppedActiveTasks = taskCounts
      ? Math.max(0, taskCounts.active - activeTasksReturned)
      : 0;

    const rawDispatches = this.memoryStore.listRecentDispatchesForBots(
      visibleBotIds,
      since30dIso,
      TOPOLOGY_DISPATCHES_LIMIT + 1,
    );
    const recentDispatchesByBot: Map<string, BotRecentDispatchesPerBotEntry> =
      typeof this.memoryStore.listRecentDispatchesPerBot === "function"
        ? this.memoryStore.listRecentDispatchesPerBot(
            visibleBotIds,
            BOT_GRAPH_RECENT_DISPATCHES_LIMIT,
            since30dIso,
          )
        : new Map<string, BotRecentDispatchesPerBotEntry>();
    const dispatchesTruncated = rawDispatches.length > TOPOLOGY_DISPATCHES_LIMIT;
    const boundedDispatches = dispatchesTruncated
      ? rawDispatches.slice(0, TOPOLOGY_DISPATCHES_LIMIT)
      : rawDispatches;
    const dispatchCounts =
      typeof this.memoryStore.countRecentDispatchesForBots === "function"
        ? this.memoryStore.countRecentDispatchesForBots(visibleBotIds, since30dIso)
        : null;
    let dispatchesDropped = 0;
    if (dispatchCounts) {
      dispatchesDropped = Math.max(0, dispatchCounts.total - boundedDispatches.length);
    } else if (dispatchesTruncated) {
      dispatchesDropped = rawDispatches.length - boundedDispatches.length;
    }
    const activeDispatchesReturned = boundedDispatches.filter((d) => d.status === "running").length;
    const droppedActiveDispatches = dispatchCounts
      ? Math.max(0, dispatchCounts.active - activeDispatchesReturned)
      : 0;

    const rawDelegations = this.memoryStore.listRecentDelegationsForGraph(
      visibleBotIds,
      since30dIso,
      TOPOLOGY_DELEGATIONS_LIMIT + 1,
    );
    const delegationsTruncated = rawDelegations.length > TOPOLOGY_DELEGATIONS_LIMIT;
    const recentDelegations = delegationsTruncated
      ? rawDelegations.slice(0, TOPOLOGY_DELEGATIONS_LIMIT)
      : rawDelegations;
    const delegationCounts =
      typeof this.memoryStore.countRecentDelegationsForGraph === "function"
        ? this.memoryStore.countRecentDelegationsForGraph(visibleBotIds, since30dIso)
        : null;
    let delegationsDropped = 0;
    if (delegationCounts) {
      delegationsDropped = Math.max(0, delegationCounts.total - recentDelegations.length);
    } else if (delegationsTruncated) {
      delegationsDropped = rawDelegations.length - recentDelegations.length;
    }
    const activeDelegationsReturned = recentDelegations.filter((d) =>
      isDelegationActiveStatus(d.status),
    ).length;
    const droppedActiveDelegations = delegationCounts
      ? Math.max(0, delegationCounts.active - activeDelegationsReturned)
      : 0;

    const skipTriggerRuns = mode === "live";
    const rawTriggerRuns = skipTriggerRuns
      ? []
      : this.memoryStore.listRecentTriggerRunsForBots(
          visibleBotIds,
          since30dIso,
          TOPOLOGY_TRIGGER_RUNS_LIMIT,
          { includeUnsettled: true },
        );
    const triggerRunCounts =
      !skipTriggerRuns && typeof this.memoryStore.countRecentTriggerRunsForBots === "function"
        ? this.memoryStore.countRecentTriggerRunsForBots(visibleBotIds, since30dIso)
        : null;
    const triggerRunsDropped =
      !skipTriggerRuns && triggerRunCounts
        ? Math.max(0, triggerRunCounts.total - rawTriggerRuns.length)
        : 0;
    let triggerRunsTruncated = false;
    if (!skipTriggerRuns) {
      if (triggerRunCounts) {
        triggerRunsTruncated = triggerRunsDropped > 0;
      } else {
        triggerRunsTruncated =
          rawTriggerRuns.length >= TOPOLOGY_TRIGGER_RUNS_LIMIT &&
          this.memoryStore.hasMoreRecentTriggerRunsForBots(
            visibleBotIds,
            since30dIso,
            TOPOLOGY_TRIGGER_RUNS_LIMIT,
          );
      }
    }
    const useSqlTriggerRunSummary =
      !skipTriggerRuns &&
      !this.canViewTaskFn &&
      typeof this.memoryStore.summarizeTriggerRunsForBots === "function";
    const triggerRunSummaryRows =
      !skipTriggerRuns &&
      !useSqlTriggerRunSummary &&
      typeof this.memoryStore.listTriggerRunSummaryRowsForBots === "function"
        ? this.memoryStore.listTriggerRunSummaryRowsForBots(visibleBotIds, since30dIso, 2000)
        : [];
    const sqlTriggerRunSummary = useSqlTriggerRunSummary
      ? this.memoryStore.summarizeTriggerRunsForBots(visibleBotIds, since30dIso, 20)
      : null;
    const activeTriggerRunsReturned =
      triggerRunSummaryRows.length > 0
        ? triggerRunSummaryRows
            .slice(0, TOPOLOGY_TRIGGER_RUNS_LIMIT)
            .filter((r) => isTriggerRunUnsettled(r)).length
        : rawTriggerRuns.filter((r) => r.status === "queued").length;
    let droppedActiveTriggerRuns = 0;
    if (!skipTriggerRuns && triggerRunCounts) {
      if (useSqlTriggerRunSummary) {
        droppedActiveTriggerRuns = Math.max(
          0,
          triggerRunCounts.active - Math.min(triggerRunCounts.active, TOPOLOGY_TRIGGER_RUNS_LIMIT),
        );
      } else {
        droppedActiveTriggerRuns = Math.max(0, triggerRunCounts.active - activeTriggerRunsReturned);
      }
    }
    const recentTriggerRuns = rawTriggerRuns;
    const distinctTriggerKeysForHiddenSummary = skipTriggerRuns
      ? this.memoryStore.listDistinctTriggerKeysForBots(visibleBotIds, since30dIso)
      : [];

    const skipTaskEvents = mode === "live" || mode === "triggers";
    let rawTaskEventEntries: Array<{
      event: ReturnType<BotMemoryStore["listRecentTaskEventsForBots"]>[number];
      taskIsActive: boolean;
    }> = [];
    if (!skipTaskEvents) {
      if (typeof this.memoryStore.listRecentTaskEventsWithActivityForBots === "function") {
        rawTaskEventEntries = this.memoryStore.listRecentTaskEventsWithActivityForBots(
          visibleBotIds,
          since30dIso,
          TOPOLOGY_TASK_EVENTS_LIMIT + 1,
        );
      } else {
        const activeTaskIdFallback = new Set(
          rawRecentTasks.filter((t) => isBotTaskActiveStatus(t.status)).map((t) => t.taskId),
        );
        rawTaskEventEntries = this.memoryStore
          .listRecentTaskEventsForBots(visibleBotIds, since30dIso, TOPOLOGY_TASK_EVENTS_LIMIT + 1)
          .map((event) => ({
            event,
            taskIsActive: Boolean(event.taskId && activeTaskIdFallback.has(event.taskId)),
          }));
      }
    }
    const taskEventsTruncated =
      !skipTaskEvents && rawTaskEventEntries.length > TOPOLOGY_TASK_EVENTS_LIMIT;
    const recentTaskEventEntries = taskEventsTruncated
      ? rawTaskEventEntries.slice(0, TOPOLOGY_TASK_EVENTS_LIMIT)
      : rawTaskEventEntries;
    const recentTaskEvents = recentTaskEventEntries.map((entry) => entry.event);
    const taskEventCounts =
      !skipTaskEvents && typeof this.memoryStore.countRecentTaskEventsForBots === "function"
        ? this.memoryStore.countRecentTaskEventsForBots(visibleBotIds, since30dIso)
        : null;
    let taskEventsDropped = 0;
    if (!skipTaskEvents && taskEventCounts) {
      taskEventsDropped = Math.max(0, taskEventCounts.total - recentTaskEvents.length);
    } else if (taskEventsTruncated) {
      taskEventsDropped = rawTaskEventEntries.length - recentTaskEvents.length;
    }
    let droppedActiveTaskEvents = 0;
    if (!skipTaskEvents && taskEventCounts && taskEventsDropped > 0 && taskEventCounts.active > 0) {
      const activeEventsReturned = recentTaskEventEntries.filter(
        (entry) => entry.taskIsActive,
      ).length;
      droppedActiveTaskEvents = Math.min(
        taskEventsDropped,
        Math.max(0, taskEventCounts.active - activeEventsReturned),
      );
    }

    const droppedCounts: BotGraphTopologyDroppedCounts = {
      tasks: tasksDropped,
      dispatches: dispatchesDropped,
      delegations: delegationsDropped,
      triggerRuns: triggerRunsDropped,
      taskEvents: taskEventsDropped,
    };
    const droppedActiveCount =
      droppedActiveTasks +
      droppedActiveDispatches +
      droppedActiveDelegations +
      droppedActiveTriggerRuns +
      droppedActiveTaskEvents;

    const truncated: BotGraphTopologyTruncated = {
      tasks: tasksTruncated,
      dispatches: dispatchesTruncated,
      delegations: delegationsTruncated,
      triggerRuns: triggerRunsTruncated,
      taskEvents: taskEventsTruncated,
    };
    const sqlMs = Math.max(0, Math.round(performance.now() - sqlStartMs));

    const hydrateStartMs = performance.now();
    const treeProgressCache = this.taskService.createTreeProgressCacheForGraph();
    const taskVisibilityCache = new Map<
      string,
      { state: "visible"; row: BotTaskDbRow } | { state: "hidden" } | { state: "missing" }
    >();
    const visibleRecentTaskRows: BotTaskDbRow[] = [];
    for (const row of rawRecentTasks) {
      if (canViewTopologyTask(row)) {
        visibleRecentTaskRows.push(row);
        taskVisibilityCache.set(row.taskId, { state: "visible", row });
      } else {
        taskVisibilityCache.set(row.taskId, { state: "hidden" });
      }
    }
    // Every driftState alert ("needs_review" / "pending_confirm") is only assigned when status === "in_progress" (active).
    let rowsToHydrate = visibleRecentTaskRows;
    if (mode === "live") {
      rowsToHydrate = visibleRecentTaskRows.filter((row) => isBotTaskActiveStatus(row.status));
    } else if (mode === "archived") {
      rowsToHydrate = visibleRecentTaskRows.filter((row) => !isBotTaskActiveStatus(row.status));
    }
    const hydratedTasks = this.taskService.hydrateTasksForGraph({
      rows: rowsToHydrate,
      liveMap,
      nowMs,
      canViewTask: canViewTopologyTask,
      canViewThreadBot,
      treeProgressCache,
    });
    const renderedTaskNodeIdSet = new Set(hydratedTasks.map((t) => t.taskId));
    const hydratedTaskById = new Map(hydratedTasks.map((t) => [t.taskId, t]));

    const prefetchTaskVisibility = (taskIds: Iterable<string | null | undefined>): void => {
      const missingIds: string[] = [];
      for (const rawId of taskIds) {
        const clean = rawId?.trim();
        if (!clean || taskVisibilityCache.has(clean)) continue;
        missingIds.push(clean);
      }
      if (missingIds.length === 0) return;
      const uniqueMissing = Array.from(new Set(missingIds));
      const fetched = this.memoryStore.getTasksByIds(uniqueMissing);
      const foundIds = new Set<string>();
      for (const row of fetched) {
        foundIds.add(row.taskId);
        if (canViewTopologyTask(row)) {
          taskVisibilityCache.set(row.taskId, { state: "visible", row });
        } else {
          taskVisibilityCache.set(row.taskId, { state: "hidden" });
        }
      }
      for (const id of uniqueMissing) {
        if (!foundIds.has(id)) {
          taskVisibilityCache.set(id, { state: "missing" });
        }
      }
    };

    const getTaskVisibility = (
      taskId: string | null | undefined,
    ): { state: "visible"; row: BotTaskDbRow } | { state: "hidden" } | { state: "missing" } => {
      const clean = taskId?.trim();
      if (!clean) return { state: "missing" };
      const cached = taskVisibilityCache.get(clean);
      if (cached) return cached;
      const loaded = this.memoryStore.getTask(clean);
      if (!loaded) {
        const entry = { state: "missing" as const };
        taskVisibilityCache.set(clean, entry);
        return entry;
      }
      if (!canViewTopologyTask(loaded)) {
        const entry = { state: "hidden" as const };
        taskVisibilityCache.set(clean, entry);
        return entry;
      }
      const entry = { state: "visible" as const, row: loaded };
      taskVisibilityCache.set(clean, entry);
      return entry;
    };

    const getVisibleTaskRow = (taskId: string | null | undefined): BotTaskDbRow | null => {
      const vis = getTaskVisibility(taskId);
      return vis.state === "visible" ? vis.row : null;
    };

    // Ensure root tasks referenced by active/recent child tasks are loaded if visible
    const referencedRootIds = Array.from(
      new Set(
        hydratedTasks
          .map((t) => t.rootTaskId)
          .filter((rootId) => rootId && !hydratedTaskById.has(rootId)),
      ),
    );
    if (referencedRootIds.length > 0) {
      const extraRows = this.memoryStore
        .getTasksByIds(referencedRootIds)
        .filter((row) => canViewTopologyTask(row));
      const extraHydrated = this.taskService.hydrateTasksForGraph({
        rows: extraRows,
        liveMap,
        nowMs,
        canViewTask: canViewTopologyTask,
        canViewThreadBot,
        treeProgressCache,
      });
      for (const row of extraRows) {
        taskVisibilityCache.set(row.taskId, { state: "visible", row });
      }
      for (const task of extraHydrated) {
        hydratedTaskById.set(task.taskId, task);
      }
    }

    // Batch-prefetch all task IDs referenced by triggers, delegations, task events, parent links, and dependencies.
    const referencedTaskIds = new Set<string>();
    for (const run of recentTriggerRuns) {
      if (run.taskId) referencedTaskIds.add(run.taskId);
    }
    for (const run of triggerRunSummaryRows) {
      if (run.taskId) referencedTaskIds.add(run.taskId);
    }
    for (const entry of distinctTriggerKeysForHiddenSummary) {
      for (const tid of entry.taskIdsNeedingCheck) {
        referencedTaskIds.add(tid);
      }
    }
    for (const del of recentDelegations) {
      if (del.taskId) referencedTaskIds.add(del.taskId);
      if (del.callerTaskId) referencedTaskIds.add(del.callerTaskId);
    }
    for (const ev of recentTaskEvents) {
      if (ev.taskId) referencedTaskIds.add(ev.taskId);
    }
    for (const task of hydratedTasks) {
      if (task.parentTaskId) referencedTaskIds.add(task.parentTaskId);
      for (const depId of task.dependsOn) referencedTaskIds.add(depId);
    }
    prefetchTaskVisibility(referencedTaskIds);

    // If a child subtree is visible while its true root task is invisible/private, alias the group to the visible top-level entry task so no private root ID is exposed
    const tasksByRawRoot = new Map<string, BotTaskRecord[]>();
    for (const task of hydratedTasks) {
      const list = tasksByRawRoot.get(task.rootTaskId) ?? [];
      list.push(task);
      tasksByRawRoot.set(task.rootTaskId, list);
    }
    const safeRootAliasByRootId = new Map<string, string>();
    for (const [rawRootId, groupTasks] of tasksByRawRoot.entries()) {
      if (!hydratedTaskById.has(rawRootId)) {
        const groupIdSet = new Set(groupTasks.map((t) => t.taskId));
        const entryTask =
          [...groupTasks]
            .filter((t) => !t.parentTaskId || !groupIdSet.has(t.parentTaskId))
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0] ?? groupTasks[0];
        if (entryTask) {
          safeRootAliasByRootId.set(rawRootId, entryTask.taskId);
        }
      }
    }
    const toSafeRootId = (rootId: string | null | undefined): string | null => {
      if (!rootId) return null;
      return safeRootAliasByRootId.get(rootId) ?? rootId;
    };

    const visibleDispatches =
      mode === "live" ? boundedDispatches.filter((d) => d.status === "running") : boundedDispatches;

    const { threadAgentToBotId, invisibleAgentIds, threadsByVisibleBot } =
      this.collectInvisibleAgentIds({
        allBots,
        visibleBotIdSet,
        recentDelegations,
        liveMap,
        workspacesById,
      });

    // Build Tier 1 Bot Nodes and First-Class Thread Nodes
    const allActiveVisibleThreadIds: string[] = [];
    const activeVisibleThreadIdSet = new Set<string>();
    const activeThreadById = new Map<string, BotThreadSummary>();
    for (const bot of visibleBots) {
      for (const thr of threadsByVisibleBot.get(bot.id) ?? []) {
        if (!thr.archivedAt) {
          allActiveVisibleThreadIds.push(thr.threadId);
          activeVisibleThreadIdSet.add(thr.threadId);
          activeThreadById.set(thr.threadId, thr);
        }
      }
    }
    const threadClosures =
      allActiveVisibleThreadIds.length > 0
        ? this.memoryStore.queryThreadTaskClosures(allActiveVisibleThreadIds)
        : new Map<string, { totalCount: number; allTasksTerminal: boolean }>();
    const hydrateMs = Math.max(0, Math.round(performance.now() - hydrateStartMs));
    const layoutStartMs = performance.now();

    const primaryActiveThreadIdByBot = new Map<string, string>();
    const tasksByVisibleThreadId = new Map<string, BotTaskRecord[]>();
    const threadIdByTaskId = new Map<string, string | null>();
    for (const task of hydratedTasks) {
      let resolvedThreadId: string | null = null;
      if (task.sourceThreadId && activeVisibleThreadIdSet.has(task.sourceThreadId)) {
        resolvedThreadId = task.sourceThreadId;
      } else {
        const linked = (task.linkedThreads ?? []).find((tb) =>
          activeVisibleThreadIdSet.has(tb.threadId),
        );
        if (linked) {
          resolvedThreadId = linked.threadId;
        }
      }
      threadIdByTaskId.set(task.taskId, resolvedThreadId);
      if (resolvedThreadId) {
        const list = tasksByVisibleThreadId.get(resolvedThreadId) ?? [];
        list.push(task);
        tasksByVisibleThreadId.set(resolvedThreadId, list);
      }
    }

    const botNodes: BotGraphTopologyBotNode[] = [];
    const rawThreadNodes: BotGraphTopologyThreadNode[] = [];
    const threadSummaryById = new Map<string, BotGraphBotThreadSummary>();

    const threadIdsByReaderKey = new Map<string, string[]>();
    for (const bot of visibleBots) {
      const readerKey = resolveBotReaderKey(bot, params.actorMemberId);
      const ids = (threadsByVisibleBot.get(bot.id) ?? [])
        .filter((thr) => !thr.archivedAt)
        .map((thr) => thr.threadId);
      if (ids.length === 0) continue;
      const bucket = threadIdsByReaderKey.get(readerKey) ?? [];
      bucket.push(...ids);
      threadIdsByReaderKey.set(readerKey, bucket);
    }
    const readMapByReaderKey = new Map<string, Map<string, string>>();
    if (typeof this.memoryStore.getThreadReadMapForThreads === "function") {
      for (const [readerKey, ids] of threadIdsByReaderKey.entries()) {
        readMapByReaderKey.set(
          readerKey,
          this.memoryStore.getThreadReadMapForThreads(ids, readerKey),
        );
      }
    }

    // Batched read-only enrichment for thread summaries (origin, edgeKey, waitingOn, snippet, PR URL).
    // Uses chunked IN (...) queries so 96+ threads never trigger N+1 SQL reads.
    const inboundDelegationsByThread = new Map<
      string,
      ReturnType<BotMemoryStore["listDelegationsForThreads"]>
    >();
    const outboundDelegationsByThread = new Map<
      string,
      ReturnType<BotMemoryStore["listDelegationsForThreads"]>
    >();
    if (
      allActiveVisibleThreadIds.length > 0 &&
      typeof this.memoryStore.listDelegationsForThreads === "function"
    ) {
      const threadDelegations =
        this.memoryStore.listDelegationsForThreads(allActiveVisibleThreadIds);
      for (const del of threadDelegations) {
        if (del.botThreadId && activeVisibleThreadIdSet.has(del.botThreadId)) {
          const list = inboundDelegationsByThread.get(del.botThreadId) ?? [];
          list.push(del);
          inboundDelegationsByThread.set(del.botThreadId, list);
        }
        if (del.callerThreadId && activeVisibleThreadIdSet.has(del.callerThreadId)) {
          const list = outboundDelegationsByThread.get(del.callerThreadId) ?? [];
          list.push(del);
          outboundDelegationsByThread.set(del.callerThreadId, list);
        }
      }
    }
    const allLinkedTaskIds: string[] = [];
    for (const list of tasksByVisibleThreadId.values()) {
      for (const task of list) {
        allLinkedTaskIds.push(task.taskId);
      }
    }
    const latestEventByTaskId =
      allLinkedTaskIds.length > 0 &&
      typeof this.memoryStore.listLatestTaskEventsForTasks === "function"
        ? this.memoryStore.listLatestTaskEventsForTasks(allLinkedTaskIds)
        : new Map();

    const getVisibleBotDisplayLabel = (targetBotId: string | null | undefined): string | null => {
      if (!targetBotId || !visibleBotIdSet.has(targetBotId)) return null;
      const def = visibleBotMap.get(targetBotId);
      if (!def) return null;
      return def.shortName?.trim() || def.name.trim() || def.id;
    };

    const recentDispatchTaskIds: string[] = [];
    for (const entry of recentDispatchesByBot.values()) {
      for (const d of entry.items) {
        if (d.taskId && !hydratedTaskById.has(d.taskId)) {
          recentDispatchTaskIds.push(d.taskId);
        }
      }
    }
    if (recentDispatchTaskIds.length > 0) {
      prefetchTaskVisibility(recentDispatchTaskIds);
    }

    for (const bot of visibleBots) {
      const threads = threadsByVisibleBot.get(bot.id) ?? [];
      const readerKey = resolveBotReaderKey(bot, params.actorMemberId);
      const botReadMap = readMapByReaderKey.get(readerKey);
      const evalState = this.evaluateBotNodeStatus({
        bot,
        threads,
        liveMap,
        readMap: botReadMap,
      });
      const activeTasks = hydratedTasks.filter(
        (t) => t.ownerBotId === bot.id && isBotTaskActiveStatus(t.status),
      );
      const driftAlertTaskCount = activeTasks.filter((t) => t.driftState === "needs_review").length;
      const pendingConfirmTaskCount = activeTasks.filter(
        (t) => t.driftState === "pending_confirm",
      ).length;
      const avatarDataUri =
        bot.avatar.kind === "image" ? this.botStore.readAvatarDataUri(bot.id) : null;

      const activeThreads = threads.filter((thr) => !thr.archivedAt);
      const rawThreadSummaries: BotGraphBotThreadSummary[] = activeThreads.map((thr) => {
        const kind = resolveBotThreadKind(thr);
        const closure = threadClosures.get(thr.threadId);
        const lifecycleState = deriveBotTaskThreadLifecycleState({
          thread: { ...thr, kind },
          allTasksTerminal: Boolean(closure && closure.totalCount > 0 && closure.allTasksTerminal),
        });
        const live = liveMap?.get(thr.agentId);
        const summaryPermCount = live?.pendingPermissionSummaries?.length ?? 0;
        let pendingPermCount = summaryPermCount;
        if (
          pendingPermCount === 0 &&
          live?.requiresAttention &&
          live.attentionReason === "permission"
        ) {
          pendingPermCount = 1;
        }
        const hasRunning = Boolean(
          live && (live.status === "running" || live.waitingOn > 0 || live.localWaitingOn > 0),
        );
        const derived = deriveBotThreadRuntimeStatus({
          threadKind: kind,
          pendingPermissions: pendingPermCount,
          requiresAttention: live?.requiresAttention,
          attentionReason: live?.attentionReason,
          isLiveRunning: hasRunning,
          isLiveError: Boolean(live?.error || live?.status === "error"),
          lastTurnCompletedAt: thr.lastTurnCompletedAt,
          lastTurnStopKind: thr.lastTurnStopKind,
          lastTurnAsksUser: thr.lastTurnAsksUser,
          lastReadAt: botReadMap?.get(thr.threadId) ?? null,
        });
        const runtimeStatus = derived.runtimeStatus;
        const needsReply = derived.needsReply;
        let waitingSince: string | null = null;
        if (runtimeStatus === "waiting_permission") {
          waitingSince =
            live?.lastActivityAt ?? thr.lastActivityAt ?? thr.lastTurnCompletedAt ?? null;
        } else if (runtimeStatus === "needs_input" || runtimeStatus === "delegation_waiting") {
          waitingSince = thr.lastTurnCompletedAt ?? live?.lastActivityAt ?? thr.lastActivityAt;
        }
        const parsedWaitingMs = waitingSince ? Date.parse(waitingSince) : Number.NaN;
        const waitingDurationMs = Number.isFinite(parsedWaitingMs)
          ? Math.max(0, nowMs - parsedWaitingMs)
          : null;
        const lastActivityAt =
          pickLaterIsoTimestamp(thr.lastActivityAt, live?.lastActivityAt) ?? thr.lastActivityAt;

        const thrTasks = tasksByVisibleThreadId.get(thr.threadId) ?? [];
        const inboundDels = inboundDelegationsByThread.get(thr.threadId) ?? [];
        const outboundDels = outboundDelegationsByThread.get(thr.threadId) ?? [];

        // Derive originBotId strictly from real caller columns (never expose hidden/self bot IDs).
        let originBotId: string | null = null;
        for (const del of inboundDels) {
          if (del.callerBotId && del.callerBotId !== thr.botId) {
            if (visibleBotIdSet.has(del.callerBotId)) {
              originBotId = del.callerBotId;
            }
            break;
          }
        }
        if (!originBotId && thr.sourceAgentRef) {
          const refBotId = threadAgentToBotId.get(thr.sourceAgentRef);
          if (refBotId && refBotId !== thr.botId && visibleBotIdSet.has(refBotId)) {
            originBotId = refBotId;
          }
        }
        if (!originBotId) {
          for (const task of thrTasks) {
            if (task.requesterKind === "bot") {
              const reqBotId = extractBotIdFromRequester(task.requesterId);
              if (reqBotId && reqBotId !== thr.botId && visibleBotIdSet.has(reqBotId)) {
                originBotId = reqBotId;
                break;
              }
            }
          }
        }

        // Derive originMemberId strictly from bot_threads.created_by_member_id, visible delegation actor, or task requester.
        let originMemberId: string | null = thr.createdByMemberId?.trim() || null;
        if (!originMemberId) {
          for (const del of inboundDels) {
            if (
              del.callerBotId &&
              del.callerBotId !== thr.botId &&
              !visibleBotIdSet.has(del.callerBotId)
            ) {
              continue;
            }
            if (del.actorMemberId?.trim()) {
              originMemberId = del.actorMemberId.trim();
              break;
            }
          }
        }
        if (!originMemberId) {
          for (const task of thrTasks) {
            if (task.requesterKind === "member" && task.requesterId?.trim()) {
              originMemberId = task.requesterId.trim();
              break;
            }
          }
        }

        // Reuse canonical live edge key format (`<from>-><to>:a`) shared with client/bot-graph-live-model.ts.
        let edgeKey: string | null = null;
        if (originBotId) {
          edgeKey = formatLiveTopologyEdgeKey(`bot:${originBotId}`, `bot:${thr.botId}`, false);
        } else if (originMemberId) {
          edgeKey = formatLiveTopologyEdgeKey(
            `member:${originMemberId}`,
            `bot:${thr.botId}`,
            false,
          );
        }

        // Derive waitingOnLabel only when a real waiting/blocked/upstream relationship exists.
        let waitingOnLabel: string | null = null;
        const activeOutboundDel = outboundDels.find((del) => isDelegationActiveStatus(del.status));
        if (activeOutboundDel) {
          waitingOnLabel =
            getVisibleBotDisplayLabel(activeOutboundDel.botId) ??
            (visibleBotIdSet.has(activeOutboundDel.botId)
              ? activeOutboundDel.botName?.trim() || null
              : null);
        } else if (runtimeStatus === "delegation_waiting") {
          waitingOnLabel = getVisibleBotDisplayLabel(originBotId);
        } else if (runtimeStatus === "waiting_permission") {
          const permMemberId = originMemberId || bot.ownerMemberId;
          waitingOnLabel = permMemberId ? (rosterNameById.get(permMemberId) ?? permMemberId) : null;
        } else if (needsReply || runtimeStatus === "needs_input") {
          waitingOnLabel =
            getVisibleBotDisplayLabel(originBotId) ??
            (originMemberId ? (rosterNameById.get(originMemberId) ?? originMemberId) : null);
        } else {
          const blockedTask = thrTasks.find((tk) => tk.status === "blocked");
          if (blockedTask) {
            const unmetBot = blockedTask.unmetDependencies
              .map((dep) => {
                const depRow = getVisibleTaskRow(dep.taskId);
                return depRow ? getVisibleBotDisplayLabel(depRow.ownerBotId) : null;
              })
              .find((lbl): lbl is string => Boolean(lbl));
            waitingOnLabel = unmetBot ?? getVisibleBotDisplayLabel(originBotId);
          }
        }

        // Derive lastReplySnippet from latest non-empty delegation result_summary, fallback to latest task event summary.
        let rawSnippet: string | null = null;
        for (const del of inboundDels) {
          if (del.resultSummary && del.resultSummary.trim()) {
            rawSnippet = del.resultSummary;
            break;
          }
        }
        if (!rawSnippet && thrTasks.length > 0) {
          let latestAt = "";
          for (const tk of thrTasks) {
            const ev = latestEventByTaskId.get(tk.taskId);
            if (ev?.summary?.trim() && (!latestAt || ev.createdAt > latestAt)) {
              latestAt = ev.createdAt;
              rawSnippet = ev.summary;
            }
          }
        }
        const lastReplySnippet = sanitizeThreadReplySnippet(rawSnippet);

        // Extract relatedPrUrl strictly from hydrated bot_task_deliverables with kind === "pr", validated as safe http/https URL.
        let relatedPrUrl: string | null = null;
        for (const tk of thrTasks) {
          const deliverables = tk.deliverables ?? [];
          for (const deliv of deliverables) {
            if (deliv.kind !== "pr") continue;
            const safeUrl = sanitizeRelatedPrUrl(deliv.ref);
            if (safeUrl) {
              relatedPrUrl = safeUrl;
              break;
            }
          }
          if (relatedPrUrl) break;
        }

        const summary: BotGraphBotThreadSummary = {
          threadId: thr.threadId,
          botId: thr.botId,
          agentId: thr.agentId,
          title: thr.title.trim() || thr.threadId,
          kind,
          lifecycleState,
          runtimeStatus,
          isPrimary: thr.isPrimary,
          needsReply,
          waitingSince,
          waitingDurationMs,
          lastActivityAt,
          ...(originMemberId ? { originMemberId } : {}),
          ...(originBotId ? { originBotId } : {}),
          ...(edgeKey ? { edgeKey } : {}),
          ...(waitingOnLabel ? { waitingOnLabel } : {}),
          ...(lastReplySnippet ? { lastReplySnippet } : {}),
          ...(relatedPrUrl ? { relatedPrUrl } : {}),
        };
        threadSummaryById.set(thr.threadId, summary);
        return summary;
      });
      const sortedThreads = sortBotGraphThreadSummaries(rawThreadSummaries);
      const bestPrimary = sortedThreads.find((t) => t.isPrimary) ?? sortedThreads[0] ?? null;
      if (bestPrimary) {
        primaryActiveThreadIdByBot.set(bot.id, bestPrimary.threadId);
      }

      for (const summary of sortedThreads) {
        const thrTasks = tasksByVisibleThreadId.get(summary.threadId) ?? [];
        const outboundCount = thrTasks.filter(
          (t) =>
            isBotTaskActiveStatus(t.status) &&
            (t.executorKind === "bot" || t.executorKind === "agent" || t.executorKind === "member"),
        ).length;
        const rootIds = Array.from(
          new Set(
            thrTasks
              .map((t) => toSafeRootId(t.rootTaskId))
              .filter((id): id is string => Boolean(id)),
          ),
        );
        let triggerSource: BotGraphTopologyThreadTriggerSource = "member";
        if (summary.kind === "schedule") {
          triggerSource = "schedule";
        } else if (summary.kind === "delegation") {
          triggerSource = "delegation";
        } else if (thrTasks.some((t) => t.requesterKind === "event")) {
          triggerSource = "event";
        }
        rawThreadNodes.push({
          nodeKey: `thread:${summary.threadId}`,
          threadId: summary.threadId,
          botId: summary.botId,
          agentId: summary.agentId,
          title: summary.title,
          kind: summary.kind,
          triggerSource,
          lifecycleState: summary.lifecycleState,
          runtimeStatus: summary.runtimeStatus,
          isPrimary: summary.isPrimary,
          needsReply: summary.needsReply,
          waitingSince: summary.waitingSince,
          waitingDurationMs: summary.waitingDurationMs,
          lastActivityAt: summary.lastActivityAt,
          taskCount: thrTasks.length,
          outboundCount,
          foldedTaskCount: 0,
          isExpanded: true,
          relatedRootTaskIds: rootIds,
        });
      }

      const perBotDispatches = recentDispatchesByBot.get(bot.id);
      let hiddenDispatchCount = 0;
      let hiddenRunningCount = 0;
      // Keep running and recent terminal direct dispatches regardless of mode="live",
      // while pruning invisible target agents / hidden workspace owners and redacting hidden taskIds.
      const recentDispatches: BotGraphRecentDispatch[] = [];
      if (perBotDispatches) {
        for (const d of perBotDispatches.items) {
          const wsInfo = d.workspaceId ? workspacesById.get(d.workspaceId) : undefined;
          const wsOwnerBotId = wsInfo
            ? extractWorkspaceBotOwnerId(wsInfo.ownerKind, wsInfo.ownerId)
            : null;
          const isHiddenWsOwner = Boolean(wsOwnerBotId && !visibleBotIdSet.has(wsOwnerBotId));
          if (invisibleAgentIds.has(d.targetAgentId) || isHiddenWsOwner) {
            hiddenDispatchCount += 1;
            if (d.status === "running") {
              hiddenRunningCount += 1;
            }
            continue;
          }
          const taskVis = d.taskId ? getTaskVisibility(d.taskId) : null;
          const safeTaskId = taskVis?.state === "hidden" ? null : d.taskId;
          const visibleTaskTitle =
            safeTaskId && taskVis?.state !== "hidden"
              ? truncateWorkspaceTaskTitle(
                  hydratedTaskById.get(safeTaskId)?.title ?? getVisibleTaskRow(safeTaskId)?.title,
                )
              : null;
          const liveAgentTitle = d.targetAgentId
            ? truncateWorkspaceTaskTitle(liveMap?.get(d.targetAgentId)?.title)
            : null;
          recentDispatches.push({
            dispatchId: d.dispatchId,
            targetAgentId: d.targetAgentId,
            action: d.action,
            status: d.status,
            workspaceId: d.workspaceId,
            taskId: safeTaskId,
            ...(visibleTaskTitle ? { taskTitle: visibleTaskTitle } : {}),
            ...(liveAgentTitle ? { agentTitle: liveAgentTitle } : {}),
            ...(d.recipeId ? { recipeId: d.recipeId } : {}),
            ...(d.modelTier ? { modelTier: d.modelTier } : {}),
            createdAt: d.createdAt,
            ...(d.completedAt ? { completedAt: d.completedAt } : {}),
          });
        }
      }
      const recentDispatchesTotal = perBotDispatches
        ? Math.max(recentDispatches.length, perBotDispatches.total - hiddenDispatchCount)
        : 0;
      const runningInVisible = recentDispatches.filter((d) => d.status === "running").length;
      const runningDispatchCount = perBotDispatches
        ? Math.max(runningInVisible, perBotDispatches.runningCount - hiddenRunningCount)
        : 0;

      botNodes.push({
        nodeKey: `bot:${bot.id}`,
        botId: bot.id,
        name: bot.name,
        shortName: bot.shortName ?? null,
        scope: bot.scope,
        hidden: Boolean(bot.hidden),
        teamSlug: bot.teamSlug ?? null,
        avatar: bot.avatar,
        avatarDataUri,
        status: evalState.status,
        activeTaskCount: activeTasks.length,
        driftAlertTaskCount,
        pendingConfirmTaskCount,
        waitingPermissionCount: evalState.waitingPermissionCount,
        activeThreadCount: sortedThreads.length,
        needsReplyThreadCount: sortedThreads.filter((item) => item.needsReply).length,
        delegationWaitingCount: sortedThreads.filter(
          (item) => item.runtimeStatus === "delegation_waiting",
        ).length,
        blockedByCalleeCount: 0,
        unreadThreadCount: sortedThreads.filter((item) => item.runtimeStatus === "unread").length,
        threadSummaries: sortedThreads.slice(0, BOT_GRAPH_BOT_THREAD_SUMMARY_LIMIT),
        extraThreads: sortedThreads.slice(
          BOT_GRAPH_BOT_THREAD_SUMMARY_LIMIT,
          BOT_GRAPH_BOT_THREAD_SUMMARY_LIMIT + 45,
        ),
        primaryThreadId: evalState.primaryThreadId,
        primaryAgentId: evalState.primaryAgentId,
        pendingPermissions: evalState.pendingPermissions,
        pendingPermissionEntries: evalState.pendingPermissionEntries,
        relatedTaskIds: activeTasks.slice(0, 50).map((t) => t.taskId),
        ownerMemberId: bot.ownerMemberId,
        isPrimaryPersonalBot: Boolean(bot.isPrimaryPersonalBot),
        allowedDelegateBotIds: (bot.allowedDelegateBotIds ?? []).filter((id) =>
          visibleBotIdSet.has(id),
        ),
        hostName,
        roomKey: deriveBotRoomKey(bot),
        ...(bot.officeRoom ? { officeRoom: bot.officeRoom } : {}),
        ...(bot.roleLabel ? { roleLabel: bot.roleLabel } : {}),
        upcomingSchedules: buildBotUpcomingSchedules(bot, this.memoryStore, nowMs),
        recentDispatches,
        recentDispatchesTotal,
        runningDispatchCount,
        canEdit: canMemberEditBot(bot, params.actorMemberId),
        updatedAt: bot.updatedAt,
      });
    }

    const blockedDelegationIdsByCallerBotId = new Map<string, Set<string>>();
    for (const del of recentDelegations) {
      if (!isDelegationActiveStatus(del.status)) continue;
      if (!del.callerBotId || del.callerBotId === del.botId) continue;
      const calleeThreadStatus = del.botThreadId
        ? threadSummaryById.get(del.botThreadId)?.runtimeStatus
        : undefined;
      const isBlocked =
        del.status === "waiting_permission" ||
        del.status === "needs_input" ||
        calleeThreadStatus === "waiting_permission" ||
        calleeThreadStatus === "delegation_waiting";
      if (!isBlocked) continue;
      let set = blockedDelegationIdsByCallerBotId.get(del.callerBotId);
      if (!set) {
        set = new Set<string>();
        blockedDelegationIdsByCallerBotId.set(del.callerBotId, set);
      }
      set.add(del.delegationId);
    }
    for (const botNode of botNodes) {
      botNode.blockedByCalleeCount =
        blockedDelegationIdsByCallerBotId.get(botNode.botId)?.size ?? 0;
    }

    const resolveThreadOrBotNodeKey = (
      botId: string,
      preferredThreadId?: string | null,
    ): string => {
      if (preferredThreadId && activeVisibleThreadIdSet.has(preferredThreadId)) {
        const thr = activeThreadById.get(preferredThreadId);
        if (thr && thr.botId === botId) {
          return `thread:${preferredThreadId}`;
        }
      }
      const primaryThreadId = primaryActiveThreadIdByBot.get(botId);
      if (primaryThreadId) {
        return `thread:${primaryThreadId}`;
      }
      return `bot:${botId}`;
    };

    // Split Semantic Edge Signals (NEVER merges delegation/cross_bot_task/task_event/handoff, NEVER reads allowedDelegateBotIds)
    const semanticSignals: BotGraphSemanticEdgeSignal[] = [];

    // Tier 0 Members & Triggers -> Thread (fallback Bot)
    const botNodeById = new Map(botNodes.map((b) => [b.botId, b]));
    const ownedBotNodesByMember = new Map<string, BotGraphTopologyBotNode[]>();
    const memberAccum = new Map<string, { memberId: string; activeBotIds: Set<string> }>();
    const ensureMember = (memberId: string) => {
      let entry = memberAccum.get(memberId);
      if (!entry) {
        entry = { memberId, activeBotIds: new Set() };
        memberAccum.set(memberId, entry);
      }
      return entry;
    };

    for (const bot of visibleBots) {
      const mem = ensureMember(bot.ownerMemberId);
      if (!bot.guardrails.pausedByGuardrail) {
        mem.activeBotIds.add(bot.id);
      }
      const botNode = botNodeById.get(bot.id);
      if (botNode) {
        const ownedList = ownedBotNodesByMember.get(bot.ownerMemberId) ?? [];
        ownedList.push(botNode);
        ownedBotNodesByMember.set(bot.ownerMemberId, ownedList);
      }
      semanticSignals.push({
        kind: "member_thread",
        layer: "active",
        fromNodeKey: `member:${bot.ownerMemberId}`,
        toNodeKey: resolveThreadOrBotNodeKey(bot.id),
        severity: "normal",
      });
    }

    for (const task of hydratedTasks) {
      if (task.requesterKind !== "member" || !task.requesterId) continue;
      const memberId = task.requesterId.trim();
      if (!memberId) continue;
      ensureMember(memberId);
      const isActive = isBotTaskActiveStatus(task.status);
      if (isActive || task.updatedAt >= since30dIso) {
        const safeRoot = toSafeRootId(task.rootTaskId);
        semanticSignals.push({
          kind: "member_thread",
          layer: isActive ? "active" : "history_30d",
          fromNodeKey: `member:${memberId}`,
          toNodeKey: resolveThreadOrBotNodeKey(task.ownerBotId, threadIdByTaskId.get(task.taskId)),
          severity: isActive ? computeTaskSeverity(task) : "normal",
          rootTaskId: safeRoot,
          item: {
            kind: "task",
            id: task.taskId,
            title: task.title,
            status: task.status,
            rootTaskId: safeRoot,
            createdAt: task.updatedAt,
          },
        });
      }
    }

    const memberNodes: BotGraphTopologyMemberNode[] = Array.from(memberAccum.values())
      .map((m) => ({
        nodeKey: `member:${m.memberId}`,
        memberId: m.memberId,
        name: rosterNameById.get(m.memberId) ?? m.memberId,
        activeBotCount: m.activeBotIds.size,
        lifecycleSummary: summarizeMemberBotLifecycle(ownedBotNodesByMember.get(m.memberId) ?? []),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    // Triggers
    const triggerAccum = new Map<
      string,
      {
        nodeKey: string;
        kind: "schedule" | "event";
        sourceKind: BotGraphTopologyTriggerSourceKind;
        triggerId: string;
        name: string;
        label: string;
        botId: string;
        botName: string;
        schedule: string | null;
        enabled: boolean;
        activeTaskIds: Set<string>;
        recentRunCount: number;
        lastRunAt: string | null;
        lastRunStatus: string | null;
        lastRunId: string | null;
        lastRunSource: string | null;
        isSchedule: boolean;
        cooldownUntil: string | null;
        severity: BotGraphSeverity;
      }
    >();
    const latestRerunByBotAndSchedule =
      mode === "live" ||
      typeof this.memoryStore.listLatestScheduleRerunTimestampsForBots !== "function"
        ? new Map<string, string>()
        : this.memoryStore.listLatestScheduleRerunTimestampsForBots(
            visibleBotIds,
            new Date(nowMs - SCHEDULE_RERUN_COOLDOWN_MS).toISOString(),
          );
    const resolveScheduleCooldownUntil = (botId: string, scheduleId: string): string | null => {
      const latestIso = latestRerunByBotAndSchedule.get(`${botId}\0${scheduleId}`);
      if (!latestIso) return null;
      const latestMs = Date.parse(latestIso);
      if (!Number.isFinite(latestMs)) return null;
      const untilMs = latestMs + SCHEDULE_RERUN_COOLDOWN_MS;
      return untilMs > nowMs ? new Date(untilMs).toISOString() : null;
    };
    const scheduleMetaByBotAndId = new Map<
      string,
      { name: string; schedule: string | null; enabled: boolean }
    >();
    const eventSubMetaByBotAndId = new Map<string, { name: string; enabled: boolean }>();
    const pruneZeroRunTriggers = mode === "live" || mode === "archived";
    let omittedTriggers = 0;

    if (mode === "live") {
      // Skip emitting trigger nodes and trigger_thread edges in live mode;
      // count distinct viewer-visible omitted triggers without scanning 30d run details.
      const omittedTriggerKeys = new Set<string>();
      for (const bot of visibleBots) {
        // Include paused schedules in live omitted count so pausing the last schedule
        // still backfills mode="triggers" and keeps the re-enable control visible in the drawer.
        for (const sch of bot.schedules) {
          omittedTriggerKeys.add(`trig:schedule:${bot.id}:${sch.id}`);
        }
        for (const sub of bot.eventSubscriptions) {
          if (sub.enabled) {
            omittedTriggerKeys.add(`trig:event:${bot.id}:${sub.id}`);
          }
        }
      }
      for (const entry of distinctTriggerKeysForHiddenSummary) {
        if (!visibleBotIdSet.has(entry.botId)) continue;
        if (entry.hasTasklessRun) {
          omittedTriggerKeys.add(`trig:${entry.kind}:${entry.botId}:${entry.triggerId}`);
          continue;
        }
        if (entry.taskIdsNeedingCheck.some((tid) => getTaskVisibility(tid).state === "visible")) {
          omittedTriggerKeys.add(`trig:${entry.kind}:${entry.botId}:${entry.triggerId}`);
        }
      }
      for (const task of hydratedTasks) {
        if (task.sourceScheduleId && visibleBotIdSet.has(task.ownerBotId)) {
          omittedTriggerKeys.add(`trig:schedule:${task.ownerBotId}:${task.sourceScheduleId}`);
        }
      }
      omittedTriggers = omittedTriggerKeys.size;
    } else {
      for (const bot of visibleBots) {
        const botTag = bot.shortName || bot.name;
        for (const sch of bot.schedules) {
          const schName = sch.name || sch.id;
          const schSpec = formatScheduleSpec(sch);
          scheduleMetaByBotAndId.set(`${bot.id}:${sch.id}`, {
            name: schName,
            schedule: schSpec,
            enabled: sch.enabled,
          });
          if (sch.enabled || mode === "triggers") {
            const nodeKey = `trig:schedule:${bot.id}:${sch.id}`;
            triggerAccum.set(nodeKey, {
              nodeKey,
              kind: "schedule",
              sourceKind: "schedule",
              triggerId: sch.id,
              name: schName,
              label: `${schName} (${botTag})`,
              botId: bot.id,
              botName: botTag,
              schedule: schSpec,
              enabled: sch.enabled,
              activeTaskIds: new Set(),
              recentRunCount: 0,
              lastRunAt: null,
              lastRunStatus: null,
              lastRunId: null,
              lastRunSource: null,
              isSchedule: true,
              cooldownUntil: resolveScheduleCooldownUntil(bot.id, sch.id),
              severity: "normal",
            });
          }
        }
        for (const sub of bot.eventSubscriptions) {
          const subName = sub.eventKind || sub.id;
          eventSubMetaByBotAndId.set(`${bot.id}:${sub.id}`, {
            name: subName,
            enabled: sub.enabled,
          });
          if (sub.enabled || mode === "triggers") {
            const nodeKey = `trig:event:${bot.id}:${sub.id}`;
            triggerAccum.set(nodeKey, {
              nodeKey,
              kind: "event",
              sourceKind: "event",
              triggerId: sub.id,
              name: subName,
              label: `${subName} (${botTag})`,
              botId: bot.id,
              botName: botTag,
              schedule: null,
              enabled: sub.enabled,
              activeTaskIds: new Set(),
              recentRunCount: 0,
              lastRunAt: null,
              lastRunStatus: null,
              lastRunId: null,
              lastRunSource: null,
              isSchedule: false,
              cooldownUntil: null,
              severity: "normal",
            });
          }
        }
      }

      for (const run of recentTriggerRuns) {
        if (!visibleBotIdSet.has(run.botId)) continue;
        if (isDispatchCallbackTriggerRun(run)) continue;
        const runTaskVis = run.taskId ? getTaskVisibility(run.taskId) : null;
        if (runTaskVis?.state === "hidden") {
          continue;
        }
        const runTaskRow = runTaskVis?.state === "visible" ? runTaskVis.row : null;
        const trigKind: "schedule" | "event" = isTriggerKindSchedule(run.source)
          ? "schedule"
          : "event";
        const rawTrigId = run.triggerId || run.source;
        const isTaskReconcile = run.triggerId?.startsWith("task_reconcile:") === true;
        const trigId = isTaskReconcile ? "task_reconcile" : rawTrigId;
        const sourceKind: BotGraphTopologyTriggerSourceKind = isTaskReconcile
          ? "task_reconcile"
          : trigKind;
        const nodeKey = `trig:${trigKind}:${run.botId}:${trigId}`;
        const bot = visibleBotMap.get(run.botId);
        const botTag = bot?.shortName || bot?.name || run.botId;
        const schMeta = scheduleMetaByBotAndId.get(`${run.botId}:${trigId}`);
        const evtMeta = eventSubMetaByBotAndId.get(`${run.botId}:${trigId}`);
        let acc = triggerAccum.get(nodeKey);
        if (!acc) {
          const rawName = isTaskReconcile
            ? "task_reconcile"
            : (schMeta?.name ?? evtMeta?.name ?? trigId);
          const label = isTaskReconcile
            ? `Task Reconciliation (${botTag})`
            : `${rawName} (${botTag})`;
          acc = {
            nodeKey,
            kind: trigKind,
            sourceKind,
            triggerId: trigId,
            name: rawName,
            label,
            botId: run.botId,
            botName: botTag,
            schedule: schMeta?.schedule ?? null,
            enabled: schMeta?.enabled ?? evtMeta?.enabled ?? true,
            activeTaskIds: new Set(),
            recentRunCount: 0,
            lastRunAt: null,
            lastRunStatus: null,
            lastRunId: null,
            lastRunSource: null,
            isSchedule: trigKind === "schedule" && Boolean(schMeta),
            cooldownUntil:
              trigKind === "schedule" && schMeta
                ? resolveScheduleCooldownUntil(run.botId, trigId)
                : null,
            severity: "normal",
          };
          triggerAccum.set(nodeKey, acc);
        }
        acc.recentRunCount += 1;
        if (!acc.lastRunAt || run.createdAt > acc.lastRunAt) {
          acc.lastRunAt = run.createdAt;
          acc.lastRunStatus = run.status;
          acc.lastRunId = run.runId;
          acc.lastRunSource = run.source;
        }
        if (
          run.status === "blocked_budget" ||
          run.status === "blocked_rate_limit" ||
          run.status === "blocked_paused"
        ) {
          acc.severity = pickHigherSeverity(acc.severity, "warning");
        }
        const triggerRootTaskId = runTaskRow
          ? toSafeRootId(runTaskRow.rootTaskId ?? runTaskRow.taskId)
          : null;
        semanticSignals.push({
          kind: "trigger_thread",
          layer: "active",
          fromNodeKey: nodeKey,
          toNodeKey: resolveThreadOrBotNodeKey(
            run.botId,
            runTaskRow ? threadIdByTaskId.get(runTaskRow.taskId) : null,
          ),
          severity: acc.severity,
          rootTaskId: triggerRootTaskId,
          item: {
            kind: "event",
            id: run.runId,
            title: run.summary || `${trigKind}:${rawTrigId}`,
            status: run.status,
            rootTaskId: triggerRootTaskId,
            createdAt: run.createdAt,
          },
        });
      }

      for (const task of hydratedTasks) {
        if (!task.sourceScheduleId) continue;
        const bot = visibleBotMap.get(task.ownerBotId);
        const botTag = bot?.shortName || bot?.name || task.ownerBotId;
        const nodeKey = `trig:schedule:${task.ownerBotId}:${task.sourceScheduleId}`;
        const schMeta = scheduleMetaByBotAndId.get(`${task.ownerBotId}:${task.sourceScheduleId}`);
        let acc = triggerAccum.get(nodeKey);
        if (!acc) {
          const rawName = schMeta?.name ?? task.sourceScheduleId;
          acc = {
            nodeKey,
            kind: "schedule",
            sourceKind: "schedule",
            triggerId: task.sourceScheduleId,
            name: rawName,
            label: `${rawName} (${botTag})`,
            botId: task.ownerBotId,
            botName: botTag,
            schedule: schMeta?.schedule ?? null,
            enabled: schMeta?.enabled ?? true,
            activeTaskIds: new Set(),
            recentRunCount: 0,
            lastRunAt: null,
            lastRunStatus: null,
            lastRunId: null,
            lastRunSource: null,
            isSchedule: Boolean(schMeta),
            cooldownUntil: schMeta
              ? resolveScheduleCooldownUntil(task.ownerBotId, task.sourceScheduleId)
              : null,
            severity: "normal",
          };
          triggerAccum.set(nodeKey, acc);
        }
        const isActive = isBotTaskActiveStatus(task.status);
        if (isActive) {
          acc.activeTaskIds.add(task.taskId);
          acc.severity = pickHigherSeverity(acc.severity, computeTaskSeverity(task));
        }
        const safeRoot = toSafeRootId(task.rootTaskId);
        semanticSignals.push({
          kind: "trigger_thread",
          layer: isActive ? "active" : "history_30d",
          fromNodeKey: nodeKey,
          toNodeKey: resolveThreadOrBotNodeKey(task.ownerBotId, threadIdByTaskId.get(task.taskId)),
          severity: isActive ? computeTaskSeverity(task) : "normal",
          rootTaskId: safeRoot,
          item: {
            kind: "task",
            id: task.taskId,
            title: task.title,
            status: task.status,
            rootTaskId: safeRoot,
            createdAt: task.updatedAt,
          },
        });
      }
    }

    const activeTriggerEntries =
      mode === "live"
        ? []
        : Array.from(triggerAccum.values()).filter((acc) => {
            if (!pruneZeroRunTriggers) return true;
            return acc.recentRunCount > 0 || acc.activeTaskIds.size > 0;
          });

    for (const acc of activeTriggerEntries) {
      semanticSignals.push({
        kind: "trigger_thread",
        layer: "active",
        fromNodeKey: acc.nodeKey,
        toNodeKey: resolveThreadOrBotNodeKey(acc.botId),
        severity: acc.severity,
      });
    }

    const triggerNodes: BotGraphTopologyTriggerNode[] = activeTriggerEntries
      .map((tr) => {
        let status: BotGraphTopologyTriggerStatus = "idle";
        if (!tr.enabled) {
          status = "paused";
        } else if (tr.severity === "warning" || tr.severity === "danger") {
          status = "warning";
        } else if (tr.activeTaskIds.size > 0 || tr.recentRunCount > 0) {
          status = "active";
        }
        return {
          nodeKey: tr.nodeKey,
          kind: tr.kind,
          label: tr.label,
          activeTaskCount: tr.activeTaskIds.size,
          recentRunCount: tr.recentRunCount,
          triggerId: tr.triggerId,
          botId: tr.botId,
          botName: tr.botName,
          sourceKind: tr.sourceKind,
          name: tr.name,
          schedule: tr.schedule,
          enabled: tr.enabled,
          status,
          lastRunAt: tr.lastRunAt,
          lastRunStatus: tr.lastRunStatus,
          lastRunId: tr.lastRunId,
          lastRunSource: tr.lastRunSource,
          isSchedule: tr.isSchedule,
          cooldownUntil: tr.cooldownUntil,
          runs: tr.recentRunCount,
        };
      })
      .sort((a, b) => a.label.localeCompare(b.label));

    // Thread -> Task edges (`thread_task`) & first-class Task nodes
    const rawTaskNodes: BotGraphTopologyTaskNode[] = [];
    for (const task of hydratedTasks) {
      const threadId = threadIdByTaskId.get(task.taskId) ?? null;
      const safeRoot = toSafeRootId(task.rootTaskId) ?? task.taskId;
      let parentTaskCompleted = false;
      if (task.parentTaskId && task.parentTaskId !== task.taskId) {
        const parentVis = taskVisibilityCache.get(task.parentTaskId);
        if (parentVis?.state === "visible" && parentVis.row.status === "done") {
          parentTaskCompleted = true;
        }
      }
      if (!parentTaskCompleted && task.rootTaskId && task.rootTaskId !== task.taskId) {
        const rootHydrated = hydratedTaskById.get(task.rootTaskId);
        if (rootHydrated && rootHydrated.status === "done") {
          parentTaskCompleted = true;
        } else {
          const rootVis = taskVisibilityCache.get(task.rootTaskId);
          if (rootVis?.state === "visible" && rootVis.row.status === "done") {
            parentTaskCompleted = true;
          }
        }
      }
      const blockedReason =
        task.status === "blocked"
          ? sanitizeTextPreview(task.blockedReason, TOPOLOGY_BLOCKED_REASON_MAX_CHARS)
          : undefined;
      rawTaskNodes.push({
        nodeKey: `task:${task.taskId}`,
        taskId: task.taskId,
        rootTaskId: safeRoot,
        threadId,
        ownerBotId: task.ownerBotId,
        title: task.title,
        status: task.status,
        driftState: task.driftState,
        driftReason: task.driftReason ?? null,
        executorKind: task.executorKind ?? "self",
        ...(task.executorKinds ? { executorKinds: task.executorKinds } : {}),
        delegationDepth: task.delegationDepth ?? 0,
        delegationDepthLimitReached: task.delegationDepthLimitReached ?? false,
        delegationRunCount: task.delegationRunCount ?? 0,
        reopenCount: task.reopenCount ?? 0,
        iconKey: task.iconKey ?? null,
        ...(task.status === "blocked" ? { blockedReason } : {}),
        ...(parentTaskCompleted ? { parentTaskCompleted: true } : {}),
        isExpanded: true,
      });

      const isActive = isBotTaskActiveStatus(task.status);
      semanticSignals.push({
        kind: "thread_task",
        layer: isActive ? "active" : "history_30d",
        fromNodeKey: resolveThreadOrBotNodeKey(task.ownerBotId, threadId),
        toNodeKey: `task:${task.taskId}`,
        severity: isActive ? computeTaskSeverity(task) : "normal",
        rootTaskId: safeRoot,
        item: {
          kind: "task",
          id: task.taskId,
          title: task.title,
          status: task.status,
          rootTaskId: safeRoot,
          createdAt: task.updatedAt,
        },
      });
    }

    // 1) Cross-bot Delegations (`delegation`)
    for (const del of recentDelegations) {
      if (!del.callerBotId || del.callerBotId === del.botId) continue;
      if (!visibleBotIdSet.has(del.callerBotId) || !visibleBotIdSet.has(del.botId)) {
        continue;
      }
      const linkedTaskVis = del.taskId ? getTaskVisibility(del.taskId) : null;
      if (linkedTaskVis?.state === "hidden") continue;
      const linkedTaskRow = linkedTaskVis?.state === "visible" ? linkedTaskVis.row : null;
      const callerTaskVis = del.callerTaskId ? getTaskVisibility(del.callerTaskId) : null;
      if (callerTaskVis?.state === "hidden") continue;
      const callerTaskRow = callerTaskVis?.state === "visible" ? callerTaskVis.row : null;
      const rootTaskId = toSafeRootId(
        linkedTaskRow?.rootTaskId ??
          callerTaskRow?.rootTaskId ??
          linkedTaskRow?.taskId ??
          callerTaskRow?.taskId ??
          null,
      );
      const fromKey =
        callerTaskRow && renderedTaskNodeIdSet.has(callerTaskRow.taskId)
          ? `task:${callerTaskRow.taskId}`
          : resolveThreadOrBotNodeKey(del.callerBotId, del.callerThreadId);
      const toKey = resolveThreadOrBotNodeKey(del.botId, del.botThreadId);

      if (isDelegationActiveStatus(del.status)) {
        let sev: BotGraphSeverity = "normal";
        if (del.status === "waiting_permission") {
          sev = "danger";
        } else if (del.status === "needs_input") {
          sev = "warning";
        }
        const liveBotAgent = liveMap?.get(del.botAgentId);
        if (liveBotAgent && liveBotAgent.pendingPermissions > 0) {
          sev = "danger";
        }
        semanticSignals.push({
          kind: "delegation",
          layer: "active",
          fromNodeKey: fromKey,
          toNodeKey: toKey,
          severity: sev,
          rootTaskId,
          item: {
            kind: "delegation",
            id: del.delegationId,
            title: del.taskSummary || del.callerTitle || `${del.botName} (${del.intent ?? "task"})`,
            status: del.status,
            rootTaskId,
            createdAt: del.createdAt,
          },
        });
      } else {
        const ts = del.completedAt ?? del.updatedAt ?? del.createdAt;
        if (ts >= since30dIso) {
          semanticSignals.push({
            kind: "delegation",
            layer: "history_30d",
            fromNodeKey: fromKey,
            toNodeKey: toKey,
            severity: "normal",
            rootTaskId,
            item: {
              kind: "delegation",
              id: del.delegationId,
              title:
                del.taskSummary || del.callerTitle || `${del.botName} (${del.intent ?? "task"})`,
              status: del.status,
              rootTaskId,
              createdAt: del.createdAt,
            },
          });
        }
      }
    }

    // 2) Cross-bot Tasks (`cross_bot_task`: requesterId, parentTaskId, dependsOn)
    for (const task of hydratedTasks) {
      const isTaskActive = isBotTaskActiveStatus(task.status);
      const sev = isTaskActive ? computeTaskSeverity(task) : "normal";
      const safeRoot = toSafeRootId(task.rootTaskId);

      if (task.requesterKind === "bot") {
        const fromBotId = extractBotIdFromRequester(task.requesterId);
        if (fromBotId && fromBotId !== task.ownerBotId && visibleBotIdSet.has(fromBotId)) {
          if (isTaskActive || task.updatedAt >= since30dIso) {
            semanticSignals.push({
              kind: "cross_bot_task",
              layer: isTaskActive ? "active" : "history_30d",
              fromNodeKey: resolveThreadOrBotNodeKey(fromBotId),
              toNodeKey: `task:${task.taskId}`,
              severity: sev,
              rootTaskId: safeRoot,
              item: {
                kind: "task",
                id: task.taskId,
                title: task.title,
                status: task.status,
                rootTaskId: safeRoot,
                createdAt: task.updatedAt,
              },
            });
          }
        }
      }

      if (task.parentTaskId) {
        const parent = getVisibleTaskRow(task.parentTaskId);
        if (
          parent &&
          parent.ownerBotId !== task.ownerBotId &&
          visibleBotIdSet.has(parent.ownerBotId)
        ) {
          if (isTaskActive || task.updatedAt >= since30dIso) {
            semanticSignals.push({
              kind: "cross_bot_task",
              layer: isTaskActive ? "active" : "history_30d",
              fromNodeKey: renderedTaskNodeIdSet.has(parent.taskId)
                ? `task:${parent.taskId}`
                : resolveThreadOrBotNodeKey(parent.ownerBotId),
              toNodeKey: `task:${task.taskId}`,
              severity: sev,
              rootTaskId: safeRoot,
              item: {
                kind: "task",
                id: task.taskId,
                title: task.title,
                status: task.status,
                rootTaskId: safeRoot,
                createdAt: task.updatedAt,
              },
            });
          }
        }
      }

      for (const depId of task.dependsOn) {
        const dep = getVisibleTaskRow(depId);
        if (!dep || dep.ownerBotId === task.ownerBotId || !visibleBotIdSet.has(dep.ownerBotId)) {
          continue;
        }
        const fromKey = renderedTaskNodeIdSet.has(dep.taskId)
          ? `task:${dep.taskId}`
          : resolveThreadOrBotNodeKey(dep.ownerBotId);
        if (isTaskActive && dep.status !== "done") {
          const depSev: BotGraphSeverity =
            dep.status === "blocked" || dep.status === "cancelled" || task.status === "blocked"
              ? "danger"
              : "warning";
          semanticSignals.push({
            kind: "cross_bot_task",
            layer: "active",
            fromNodeKey: fromKey,
            toNodeKey: `task:${task.taskId}`,
            severity: depSev,
            rootTaskId: safeRoot,
            item: {
              kind: "task",
              id: task.taskId,
              title: `${dep.title} -> ${task.title}`,
              status: task.status,
              rootTaskId: safeRoot,
              createdAt: task.updatedAt,
            },
          });
        } else if (task.updatedAt >= since30dIso || dep.updatedAt >= since30dIso) {
          semanticSignals.push({
            kind: "cross_bot_task",
            layer: "history_30d",
            fromNodeKey: fromKey,
            toNodeKey: `task:${task.taskId}`,
            severity: "normal",
            rootTaskId: safeRoot,
            item: {
              kind: "task",
              id: task.taskId,
              title: `${dep.title} -> ${task.title}`,
              status: task.status,
              rootTaskId: safeRoot,
              createdAt: task.updatedAt,
            },
          });
        }
      }
    }

    // 3) Cross-bot Task Events (`task_event`: reassigned / dispatched_to_bot) in 30d window
    for (const ev of recentTaskEvents) {
      if (ev.eventKind !== "reassigned" && ev.eventKind !== "dispatched_to_bot") continue;
      if (!ev.fromBotId || !ev.toBotId || ev.fromBotId === ev.toBotId) continue;
      if (!visibleBotIdSet.has(ev.fromBotId) || !visibleBotIdSet.has(ev.toBotId)) continue;
      const evTaskRow = getVisibleTaskRow(ev.taskId);
      if (!evTaskRow) continue;
      const evTaskHydrated = hydratedTaskById.get(ev.taskId);
      const isActiveTransfer = isBotTaskActiveStatus(evTaskRow.status);
      semanticSignals.push({
        kind: "task_event",
        layer: isActiveTransfer ? "active" : "history_30d",
        fromNodeKey: resolveThreadOrBotNodeKey(ev.fromBotId),
        toNodeKey: renderedTaskNodeIdSet.has(evTaskRow.taskId)
          ? `task:${evTaskRow.taskId}`
          : resolveThreadOrBotNodeKey(ev.toBotId),
        severity:
          evTaskHydrated && isActiveTransfer ? computeTaskSeverity(evTaskHydrated) : "normal",
        rootTaskId: toSafeRootId(evTaskRow.rootTaskId ?? evTaskRow.taskId),
        item: {
          kind: "event",
          id: ev.eventId,
          title: ev.summary || evTaskRow.title || ev.taskId,
          status: evTaskRow.status ?? ev.toStatus ?? ev.eventKind,
          rootTaskId: toSafeRootId(evTaskRow.rootTaskId ?? evTaskRow.taskId),
          createdAt: ev.createdAt,
        },
      });
    }

    // 4) Handoff Targets (`handoffTargets`) & Handoff Edges (`handoff`)
    const handoffTargetAccum = new Map<
      string,
      {
        nodeKey: string;
        targetKind: "member" | "team";
        targetId: string;
        label: string;
        activeCount: number;
        relatedTaskIds: Set<string>;
        relatedRootTaskIds: Set<string>;
      }
    >();
    const ensureHandoffTarget = (
      targetKind: "member" | "team",
      targetId: string,
      label?: string | null,
    ) => {
      const nodeKey =
        targetKind === "team" ? `handoff_team:${targetId}` : `handoff_member:${targetId}`;
      let acc = handoffTargetAccum.get(nodeKey);
      if (!acc) {
        acc = {
          nodeKey,
          targetKind,
          targetId,
          label:
            label?.trim() ||
            (targetKind === "member" ? (rosterNameById.get(targetId) ?? targetId) : targetId),
          activeCount: 0,
          relatedTaskIds: new Set(),
          relatedRootTaskIds: new Set(),
        };
        handoffTargetAccum.set(nodeKey, acc);
      }
      return acc;
    };

    for (const task of hydratedTasks) {
      const isTaskActive = isBotTaskActiveStatus(task.status);
      const safeRoot = toSafeRootId(task.rootTaskId);
      for (const link of task.links) {
        if (
          link.relation !== "hands_off" ||
          (link.kind !== "handoff" && link.kind !== "workspace")
        ) {
          continue;
        }
        const rawTarget = link.targetId.trim();
        if (!rawTarget) continue;
        const isTeam = rawTarget.startsWith("team:");
        let bareId = rawTarget;
        if (isTeam) {
          bareId = rawTarget.slice(5).trim();
        } else if (rawTarget.startsWith("member:")) {
          bareId = rawTarget.slice(7).trim();
        }
        if (!bareId) continue;
        const acc = ensureHandoffTarget(isTeam ? "team" : "member", bareId, link.label);
        if (isTaskActive) acc.activeCount += 1;
        acc.relatedTaskIds.add(task.taskId);
        if (safeRoot) acc.relatedRootTaskIds.add(safeRoot);
        semanticSignals.push({
          kind: "handoff",
          layer: isTaskActive ? "active" : "history_30d",
          fromNodeKey: `task:${task.taskId}`,
          toNodeKey: acc.nodeKey,
          severity: isTaskActive ? computeTaskSeverity(task) : "normal",
          rootTaskId: safeRoot,
          item: {
            kind: "handoff",
            id: link.linkId,
            title: link.label || acc.label,
            status: "handed_off",
            rootTaskId: safeRoot,
            createdAt: link.createdAt,
          },
        });
      }
    }

    let triggerRunSummary: BotGraphTriggerRunSummary | undefined;
    if (!skipTriggerRuns) {
      const summary = buildEmptyTriggerRunSummary();
      const reasonCounts = new Map<string, number>();
      if (sqlTriggerRunSummary) {
        summary.total = sqlTriggerRunSummary.total;
        summary.succeeded = sqlTriggerRunSummary.succeeded;
        summary.failed = sqlTriggerRunSummary.failed;
        summary.unsettled = sqlTriggerRunSummary.unsettled;
        summary.fallbackCount = sqlTriggerRunSummary.fallbackCount;
        for (const entry of sqlTriggerRunSummary.rawFallbackReasons) {
          const safeReason =
            sanitizeTextPreview(entry.reason, TOPOLOGY_FALLBACK_REASON_MAX_CHARS) || "redacted";
          reasonCounts.set(safeReason, (reasonCounts.get(safeReason) ?? 0) + entry.count);
        }
      } else {
        const sourceRows =
          triggerRunSummaryRows.length > 0
            ? triggerRunSummaryRows
            : recentTriggerRuns.map((r) => ({
                runId: r.runId,
                botId: r.botId,
                source: r.source,
                triggerId: r.triggerId ?? null,
                status: r.status,
                settlementStatus: null as string | null,
                settledAt: null as string | null,
                fallbackReason: r.fallbackReason ?? null,
                taskId: r.taskId ?? null,
              }));
        for (const run of sourceRows) {
          if (!visibleBotIdSet.has(run.botId)) continue;
          if (isDispatchCallbackTriggerRun(run)) continue;
          const runTaskVis = run.taskId ? getTaskVisibility(run.taskId) : null;
          if (runTaskVis?.state === "hidden") continue;
          summary.total += 1;
          if (run.status === "completed") {
            summary.succeeded += 1;
          } else if (isTriggerRunFailed(run.status)) {
            summary.failed += 1;
          }
          if (isTriggerRunUnsettled(run)) {
            summary.unsettled += 1;
          }
          const rawReason = run.fallbackReason?.trim();
          if (rawReason) {
            summary.fallbackCount += 1;
            const safeReason =
              sanitizeTextPreview(rawReason, TOPOLOGY_FALLBACK_REASON_MAX_CHARS) || "redacted";
            reasonCounts.set(safeReason, (reasonCounts.get(safeReason) ?? 0) + 1);
          }
        }
      }
      summary.topFallbackReasons = Array.from(reasonCounts.entries())
        .sort((a, b) => {
          if (b[1] !== a[1]) return b[1] - a[1];
          return a[0].localeCompare(b[0]);
        })
        .slice(0, TOPOLOGY_TOP_FALLBACK_REASONS_LIMIT)
        .map(([reason, count]) => ({ reason, count }));
      triggerRunSummary = summary;
    }

    if (this.usageLedger) {
      try {
        const actorMemberLower = params.actorMemberId?.trim().toLowerCase() || null;
        const actorTeams = new Set(
          actorMemberLower
            ? (rosterById.get(actorMemberLower)?.teams ?? [])
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean)
            : [],
        );
        const canViewMemberId = (memberId: string | null | undefined): boolean => {
          const clean = memberId?.trim().toLowerCase();
          if (!clean) return false;
          if (actorMemberLower === null || clean === actorMemberLower) {
            return true;
          }
          const memberProfile = rosterById.get(clean);
          return Boolean(memberProfile?.teams?.some((t) => actorTeams.has(t.trim().toLowerCase())));
        };
        const visibleTaskLinkedWorkspaceIds = new Set<string>();
        for (const task of hydratedTasks) {
          for (const link of task.links) {
            if (link.workspaceId) visibleTaskLinkedWorkspaceIds.add(link.workspaceId);
            if (link.kind === "workspace") visibleTaskLinkedWorkspaceIds.add(link.targetId);
          }
        }
        const visibleWorkspaceIdSet = new Set<string>();
        for (const [wsId, wsInfo] of workspacesById.entries()) {
          const wsBotId = extractWorkspaceBotOwnerId(wsInfo.ownerKind, wsInfo.ownerId);
          if (wsBotId) {
            if (visibleBotIdSet.has(wsBotId)) {
              visibleWorkspaceIdSet.add(wsId);
            }
            continue;
          }
          if (wsInfo.ownerKind === "member" && wsInfo.ownerId) {
            if (canViewMemberId(wsInfo.ownerId)) {
              visibleWorkspaceIdSet.add(wsId);
            }
            continue;
          }
          if (visibleTaskLinkedWorkspaceIds.has(wsId)) {
            visibleWorkspaceIdSet.add(wsId);
          }
        }
        const visibleWorkspaceIds = Array.from(visibleWorkspaceIdSet);
        const handoffs =
          visibleWorkspaceIds.length > 0
            ? this.usageLedger.listWorkspaceHandoffs(visibleWorkspaceIds)
            : new Map();
        for (const [wsId, rec] of handoffs.entries()) {
          if (!visibleWorkspaceIdSet.has(wsId)) continue;
          if (rec.assignedAt < since30dIso) continue;
          const prevBot = rec.previousOwnerId?.startsWith("bot:")
            ? extractBotIdFromRequester(rec.previousOwnerId)
            : null;
          if (!prevBot || !visibleBotIdSet.has(prevBot)) continue;
          const wsInfo = workspacesById.get(wsId);
          if (rec.currentOwnerId?.startsWith("bot:")) {
            const currBot = extractBotIdFromRequester(rec.currentOwnerId);
            if (!currBot || currBot === prevBot || !visibleBotIdSet.has(currBot)) continue;
            semanticSignals.push({
              kind: "handoff",
              layer: "history_30d",
              fromNodeKey: resolveThreadOrBotNodeKey(prevBot),
              toNodeKey: resolveThreadOrBotNodeKey(currBot),
              severity: "normal",
              rootTaskId: null,
              item: {
                kind: "handoff",
                id: wsId,
                title: wsInfo?.name ?? wsId,
                status: "handed_off",
                rootTaskId: null,
                createdAt: rec.assignedAt,
              },
            });
          } else if (rec.currentOwnerId?.trim()) {
            const memberId = rec.currentOwnerId.startsWith("member:")
              ? rec.currentOwnerId.slice(7).trim()
              : rec.currentOwnerId.trim();
            if (!memberId || !canViewMemberId(memberId)) continue;
            const acc = ensureHandoffTarget("member", memberId);
            semanticSignals.push({
              kind: "handoff",
              layer: "history_30d",
              fromNodeKey: resolveThreadOrBotNodeKey(prevBot),
              toNodeKey: acc.nodeKey,
              severity: "normal",
              rootTaskId: null,
              item: {
                kind: "handoff",
                id: wsId,
                title: wsInfo?.name ?? wsId,
                status: "handed_off",
                rootTaskId: null,
                createdAt: rec.assignedAt,
              },
            });
          }
        }
      } catch {
        // Ignore ledger lookup failures
      }
    }

    const handoffTargets: BotGraphTopologyHandoffTargetNode[] = Array.from(
      handoffTargetAccum.values(),
    )
      .map((acc) => ({
        nodeKey: acc.nodeKey,
        targetKind: acc.targetKind,
        targetId: acc.targetId,
        label: acc.label,
        activeCount: acc.activeCount,
        relatedTaskIds: Array.from(acc.relatedTaskIds),
        relatedRootTaskIds: Array.from(acc.relatedRootTaskIds),
      }))
      .sort((a, b) => a.label.localeCompare(b.label));

    // Tier 2 Agents & Workspace Grouping
    const dispatchByTargetAgent = new Map<string, BotDispatchRecord>();
    for (const d of visibleDispatches) {
      if (!dispatchByTargetAgent.has(d.targetAgentId)) {
        dispatchByTargetAgent.set(d.targetAgentId, d);
      }
    }
    const dispatchById = new Map(visibleDispatches.map((d) => [d.dispatchId, d]));
    const missingDispatchIds = new Set<string>();
    for (const task of hydratedTasks) {
      for (const link of task.links) {
        if (link.kind === "dispatch" && !dispatchById.has(link.targetId)) {
          missingDispatchIds.add(link.targetId);
        }
      }
    }
    if (missingDispatchIds.size > 0) {
      const fetchedDispatches = this.memoryStore.getBotDispatchesByIds(
        Array.from(missingDispatchIds),
      );
      for (const [id, d] of fetchedDispatches.entries()) {
        dispatchById.set(id, d);
      }
    }

    const linkedBotByAgentId = new Map<string, string>();
    const relatedTaskIdsByAgentId = new Map<string, Set<string>>();
    const taskLinksForWsEdge: Array<{ botId: string; wsId: string; task: BotTaskRecord }> = [];
    const referencedWorkspaceIds = new Set<string>();

    for (const [wsId, wsInfo] of workspacesById.entries()) {
      const wsBotId = extractWorkspaceBotOwnerId(wsInfo.ownerKind, wsInfo.ownerId);
      if (wsBotId && visibleBotIdSet.has(wsBotId)) {
        referencedWorkspaceIds.add(wsId);
      }
    }

    const recordAgentTaskRelation = (agentId: string, ownerBotId: string, taskId: string) => {
      if (!linkedBotByAgentId.has(agentId)) {
        linkedBotByAgentId.set(agentId, ownerBotId);
      }
      let set = relatedTaskIdsByAgentId.get(agentId);
      if (!set) {
        set = new Set<string>();
        relatedTaskIdsByAgentId.set(agentId, set);
      }
      set.add(taskId);
    };

    for (const task of hydratedTasks) {
      for (const link of task.links) {
        if (link.workspaceId) {
          referencedWorkspaceIds.add(link.workspaceId);
          taskLinksForWsEdge.push({
            botId: task.ownerBotId,
            wsId: link.workspaceId,
            task,
          });
        }
        if (link.kind === "workspace") {
          referencedWorkspaceIds.add(link.targetId);
          taskLinksForWsEdge.push({
            botId: task.ownerBotId,
            wsId: link.targetId,
            task,
          });
        } else if (link.kind === "agent" && !threadAgentToBotId.has(link.targetId)) {
          recordAgentTaskRelation(link.targetId, task.ownerBotId, task.taskId);
        } else if (link.kind === "dispatch") {
          const d = dispatchById.get(link.targetId) ?? null;
          if (d && visibleBotIdSet.has(d.sourceBotId)) {
            if (mode === "live" && d.status !== "running") {
              continue;
            }
            if (!dispatchByTargetAgent.has(d.targetAgentId)) {
              dispatchByTargetAgent.set(d.targetAgentId, d);
            }
            recordAgentTaskRelation(d.targetAgentId, task.ownerBotId, task.taskId);
          }
        }
      }
    }

    const agentMap = new Map<string, BotGraphTopologyAgentSummary>();
    const dropArchivedAgents = mode === "live" || mode === "triggers";
    const delegationByTargetAgent = new Map<string, (typeof recentDelegations)[number]>();
    for (const del of recentDelegations) {
      if (!del.botAgentId || delegationByTargetAgent.has(del.botAgentId)) continue;
      if (del.callerBotId && !visibleBotIdSet.has(del.callerBotId)) continue;
      delegationByTargetAgent.set(del.botAgentId, del);
    }
    const actorMemberLowerOuter = params.actorMemberId?.trim().toLowerCase() || null;
    const actorTeamsOuter = new Set(
      actorMemberLowerOuter
        ? (rosterById.get(actorMemberLowerOuter)?.teams ?? [])
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean)
        : [],
    );
    const canViewMemberId = (memberId: string | null | undefined): boolean => {
      const clean = memberId?.trim().toLowerCase();
      if (!clean) return false;
      if (actorMemberLowerOuter === null || clean === actorMemberLowerOuter) {
        return true;
      }
      const memberProfile = rosterById.get(clean);
      return Boolean(
        memberProfile?.teams?.some((t) => actorTeamsOuter.has(t.trim().toLowerCase())),
      );
    };
    const resolveRequesterDisplayLabel = (params: {
      callerBotId: string | null;
      requesterKind?: string | null;
      requesterId?: string | null;
    }): string | null => {
      if (params.callerBotId) {
        const botDef = visibleBotMap.get(params.callerBotId);
        if (botDef) return botDef.shortName?.trim() || botDef.name.trim() || botDef.id;
        return null;
      }
      const reqId = params.requesterId?.trim();
      if (!reqId) return null;
      if (params.requesterKind === "member" && canViewMemberId(reqId)) {
        return rosterNameById.get(reqId) ?? reqId;
      }
      return null;
    };
    const isTaskSourceThreadVisible = (
      task: {
        ownerBotId: string;
        requesterKind?: string | null;
        requesterId?: string | null;
        sourceThreadId?: string | null;
      } | null,
    ): boolean => {
      if (!task?.sourceThreadId) return false;
      if (!canViewThreadBot(task.ownerBotId)) return false;
      if (task.requesterKind === "bot") {
        const reqBotId = extractBotIdFromRequester(task.requesterId);
        if (reqBotId && !visibleBotIdSet.has(reqBotId)) return false;
      }
      return true;
    };
    const resolveAgentDispatchMeta = (agentId: string, relatedIds: readonly string[]) => {
      const dispatch = dispatchByTargetAgent.get(agentId) ?? null;
      const delegation = delegationByTargetAgent.get(agentId) ?? null;
      const visibleLinkedTask =
        relatedIds
          .map((tid) => hydratedTaskById.get(tid))
          .find((tk): tk is BotTaskRecord => Boolean(tk)) ?? null;
      const rawCallerBotId =
        dispatch?.sourceBotId ??
        delegation?.callerBotId ??
        (visibleLinkedTask?.requesterKind === "bot"
          ? extractBotIdFromRequester(visibleLinkedTask.requesterId)
          : null);
      const callerBotId =
        rawCallerBotId && visibleBotIdSet.has(rawCallerBotId) ? rawCallerBotId : null;
      const safeDelegationMemberId =
        delegation?.actorMemberId &&
        (!delegation.callerBotId || visibleBotIdSet.has(delegation.callerBotId)) &&
        canViewMemberId(delegation.actorMemberId)
          ? delegation.actorMemberId
          : null;
      const requester = resolveRequesterDisplayLabel({
        callerBotId,
        requesterKind:
          visibleLinkedTask?.requesterKind ?? (safeDelegationMemberId ? "member" : null),
        requesterId: visibleLinkedTask?.requesterId ?? safeDelegationMemberId,
      });
      const safeDelegationThreadId =
        delegation?.callerThreadId &&
        delegation.callerBotId &&
        visibleBotIdSet.has(delegation.callerBotId) &&
        canViewThreadBot(delegation.callerBotId)
          ? delegation.callerThreadId
          : null;
      const safeTaskThreadId = isTaskSourceThreadVisible(visibleLinkedTask)
        ? (visibleLinkedTask?.sourceThreadId ?? null)
        : null;
      const sourceThreadId =
        (dispatch && visibleBotIdSet.has(dispatch.sourceBotId) ? dispatch.sourceThreadId : null) ??
        safeDelegationThreadId ??
        safeTaskThreadId ??
        null;
      const originServerId =
        dispatch && visibleBotIdSet.has(dispatch.sourceBotId)
          ? dispatch.originServerId?.trim() || null
          : null;
      const taskTitle = truncateWorkspaceTaskTitle(visibleLinkedTask?.title);
      return { callerBotId, requester, sourceThreadId, originServerId, taskTitle };
    };

    // First collect from liveMap subagents/dispatched/workspace agents belonging to visible bots
    if (liveMap) {
      for (const live of liveMap.values()) {
        if (invisibleAgentIds.has(live.id) || threadAgentToBotId.has(live.id)) {
          continue;
        }
        const ownerBotId = this.resolveAgentOwnerBotId({
          agentId: live.id,
          live,
          threadAgentToBotId,
          visibleBotIdSet,
          visibleAgentById: agentMap,
          dispatchByTargetAgent,
          workspacesById,
          linkedBotByAgentId,
          liveMap,
        });
        if (!ownerBotId) continue;

        const dispatch = dispatchByTargetAgent.get(live.id);
        const runtimeStatus = this.taskService.mapRuntimeStatusFromLive(live);
        const isArchived =
          Boolean(live.archivedAt) || runtimeStatus === "archived" || runtimeStatus === "closed";
        const wsId = live.workspaceId ?? dispatch?.workspaceId ?? null;
        if (wsId && (!dropArchivedAgents || !isArchived)) {
          referencedWorkspaceIds.add(wsId);
        }
        const relatedIds = Array.from(relatedTaskIdsByAgentId.get(live.id) ?? []);
        const originMeta = resolveAgentDispatchMeta(live.id, relatedIds);

        agentMap.set(live.id, {
          nodeKey: `agent:${live.id}`,
          agentId: live.id,
          title: live.title || dispatch?.promptPreview?.slice(0, 48) || live.id,
          workspaceId: wsId,
          ownerBotId,
          runtimeStatus,
          isArchived,
          pendingPermissions: live.pendingPermissionSummaries,
          relatedTaskIds: relatedIds,
          lastActivityAt: live.lastActivityAt ?? dispatch?.updatedAt ?? null,
          ...(live.provider ? { provider: live.provider } : {}),
          ...(live.model ? { model: live.model } : {}),
          ...(live.thinkingOptionId ? { thinkingOptionId: live.thinkingOptionId } : {}),
          ...(live.activeTurnStartedAt ? { startedAt: live.activeTurnStartedAt } : {}),
          ...(live.activeTurnId ? { activeTurnId: live.activeTurnId } : {}),
          ...(typeof live.isInternalBot === "boolean" ? { isInternalBot: live.isInternalBot } : {}),
          ...(originMeta.callerBotId ? { callerBotId: originMeta.callerBotId } : {}),
          ...(originMeta.requester ? { requester: originMeta.requester } : {}),
          ...(originMeta.sourceThreadId ? { sourceThreadId: originMeta.sourceThreadId } : {}),
          ...(originMeta.originServerId ? { originServerId: originMeta.originServerId } : {}),
          ...(originMeta.taskTitle ? { taskTitle: originMeta.taskTitle } : {}),
        });
      }
    }

    // Add historical/closed agents from visible dispatches or task links not present in liveMap
    for (const [agentId, dispatch] of dispatchByTargetAgent.entries()) {
      if (
        invisibleAgentIds.has(agentId) ||
        threadAgentToBotId.has(agentId) ||
        agentMap.has(agentId)
      ) {
        continue;
      }
      if (!visibleBotIdSet.has(dispatch.sourceBotId)) continue;
      const isClosedOrArchived =
        liveMap !== null ||
        dispatch.status === "closed" ||
        dispatch.status === "completed" ||
        dispatch.status === "failed" ||
        dispatch.status === "aborted";
      if (dispatch.workspaceId && (!dropArchivedAgents || !isClosedOrArchived)) {
        referencedWorkspaceIds.add(dispatch.workspaceId);
      }
      const relatedIds = Array.from(
        new Set([
          ...(dispatch.taskId ? [dispatch.taskId] : []),
          ...(relatedTaskIdsByAgentId.get(agentId) ?? []),
        ]),
      );
      const originMeta = resolveAgentDispatchMeta(agentId, relatedIds);
      agentMap.set(agentId, {
        nodeKey: `agent:${agentId}`,
        agentId,
        title: dispatch.promptPreview?.slice(0, 48) || agentId,
        workspaceId: dispatch.workspaceId ?? null,
        ownerBotId: dispatch.sourceBotId,
        runtimeStatus: liveMap && dispatch.status === "running" ? "closed" : dispatch.status,
        isArchived: isClosedOrArchived,
        pendingPermissions: [],
        relatedTaskIds: relatedIds,
        lastActivityAt: dispatch.completedAt ?? dispatch.updatedAt ?? dispatch.createdAt,
        ...(originMeta.callerBotId ? { callerBotId: originMeta.callerBotId } : {}),
        ...(originMeta.requester ? { requester: originMeta.requester } : {}),
        ...(originMeta.sourceThreadId ? { sourceThreadId: originMeta.sourceThreadId } : {}),
        ...(originMeta.originServerId ? { originServerId: originMeta.originServerId } : {}),
        ...(originMeta.taskTitle ? { taskTitle: originMeta.taskTitle } : {}),
      });
    }

    for (const [agentId, ownerBotId] of linkedBotByAgentId.entries()) {
      if (
        invisibleAgentIds.has(agentId) ||
        threadAgentToBotId.has(agentId) ||
        agentMap.has(agentId)
      ) {
        continue;
      }
      agentMap.set(agentId, {
        nodeKey: `agent:${agentId}`,
        agentId,
        title: agentId,
        workspaceId: null,
        ownerBotId,
        runtimeStatus: liveMap ? "closed" : "unknown",
        isArchived: Boolean(liveMap),
        pendingPermissions: [],
        relatedTaskIds: Array.from(relatedTaskIdsByAgentId.get(agentId) ?? []),
        lastActivityAt: null,
      });
    }

    // Filter out any referencedWorkspaceIds that are owned by an invisible bot
    const filteredRefWsIds = new Set<string>();
    for (const wsId of referencedWorkspaceIds) {
      const ws = workspacesById.get(wsId);
      const wsBotId = extractWorkspaceBotOwnerId(ws?.ownerKind, ws?.ownerId);
      if (wsBotId && !visibleBotIdSet.has(wsBotId)) {
        continue;
      }
      filteredRefWsIds.add(wsId);
    }

    const agentsForGrouping = dropArchivedAgents
      ? Array.from(agentMap.values()).filter((ag) => !ag.isArchived)
      : Array.from(agentMap.values());
    const rawWorkspaceGroups = foldArchivedAgentsByWorkspace({
      agents: agentsForGrouping,
      workspacesById,
      referencedWorkspaceIds: filteredRefWsIds,
    });
    const agentRelatedTaskIds: string[] = [];
    for (const wsGroup of rawWorkspaceGroups) {
      for (const ag of wsGroup.activeAgents) {
        for (const tid of ag.relatedTaskIds) agentRelatedTaskIds.push(tid);
      }
      for (const arch of wsGroup.archivedAgents) {
        for (const tid of arch.relatedTaskIds) agentRelatedTaskIds.push(tid);
      }
    }
    prefetchTaskVisibility(agentRelatedTaskIds);

    const focusWorkspaceIdSet = new Set<string>();
    if (mode === "live" && focusRootSet.size > 0) {
      for (const ref of taskLinksForWsEdge) {
        const safeRoot = toSafeRootId(ref.task.rootTaskId) ?? ref.task.rootTaskId;
        if (focusRootSet.has(safeRoot) || focusRootSet.has(ref.task.taskId)) {
          focusWorkspaceIdSet.add(ref.wsId);
        }
      }
      for (const wsGroup of rawWorkspaceGroups) {
        if (!wsGroup.workspaceId) continue;
        for (const ag of wsGroup.activeAgents) {
          const hit = ag.relatedTaskIds.some((tid) => {
            const tr = getVisibleTaskRow(tid);
            if (!tr) return false;
            const safeRoot = toSafeRootId(tr.rootTaskId ?? tr.taskId) ?? tr.taskId;
            return focusRootSet.has(safeRoot) || focusRootSet.has(tr.taskId);
          });
          if (hit) {
            focusWorkspaceIdSet.add(wsGroup.workspaceId);
            break;
          }
        }
      }
    }

    let omittedEmptyWorkspaces = 0;
    const retainedWorkspaceGroups: BotGraphTopologyWorkspaceGroup[] = [];
    for (const wsGroup of rawWorkspaceGroups) {
      if (mode === "live") {
        const isBare = isBareWorkspaceGroup(wsGroup);
        const hasRetainedAgents = wsGroup.activeAgents.length > 0;
        const matchesFocus =
          wsGroup.workspaceId !== null && focusWorkspaceIdSet.has(wsGroup.workspaceId);
        const hasValidMeta =
          wsGroup.workspaceId !== null &&
          workspacesById.has(wsGroup.workspaceId) &&
          Boolean(
            wsGroup.projectName?.trim() ||
            wsGroup.branch?.trim() ||
            (wsGroup.name.trim() && wsGroup.name.trim() !== wsGroup.workspaceId),
          );
        if (isBare || (!hasRetainedAgents && !(matchesFocus && hasValidMeta))) {
          omittedEmptyWorkspaces += 1;
          continue;
        }
      }
      retainedWorkspaceGroups.push(wsGroup);
    }

    // Batch-enrich workspace cards (zero per-workspace N+1 queries, zero gh/gt calls).
    const retainedWorkspaceIds = retainedWorkspaceGroups
      .map((wg) => wg.workspaceId)
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    const workspaceTaskSummariesByWsId: Map<string, WorkspaceTaskSummaryRow[]> =
      retainedWorkspaceIds.length > 0 &&
      typeof this.memoryStore.listTaskSummariesByWorkspaceIds === "function"
        ? this.memoryStore.listTaskSummariesByWorkspaceIds(retainedWorkspaceIds, {
            perWorkspaceLimit: 10,
          })
        : new Map();
    const latestDispatchByWsId: Map<string, BotDispatchRecord> =
      retainedWorkspaceIds.length > 0 &&
      typeof this.memoryStore.listLatestDispatchesByWorkspaceIds === "function"
        ? this.memoryStore.listLatestDispatchesByWorkspaceIds(retainedWorkspaceIds)
        : new Map();
    const wsSummaryTaskIds: string[] = [];
    for (const rows of workspaceTaskSummariesByWsId.values()) {
      for (const r of rows) {
        if (r.taskId) wsSummaryTaskIds.push(r.taskId);
      }
    }
    if (wsSummaryTaskIds.length > 0) {
      prefetchTaskVisibility(wsSummaryTaskIds);
    }
    const visibleTasksByWsId = new Map<string, BotTaskRecord[]>();
    for (const ref of taskLinksForWsEdge) {
      if (!hydratedTaskById.has(ref.task.taskId)) continue;
      let list = visibleTasksByWsId.get(ref.wsId);
      if (!list) {
        list = [];
        visibleTasksByWsId.set(ref.wsId, list);
      }
      list.push(ref.task);
    }
    let globalRunningAgents = 0;
    for (const wg of retainedWorkspaceGroups) {
      for (const ag of wg.activeAgents) {
        if (invisibleAgentIds.has(ag.agentId)) continue;
        if (ag.ownerBotId && !visibleBotIdSet.has(ag.ownerBotId)) continue;
        if (ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing") {
          globalRunningAgents += 1;
        }
      }
    }

    const workspaceGroups: BotGraphTopologyWorkspaceGroup[] = retainedWorkspaceGroups.map(
      (wsGroup) => {
        const wsAgentCount = wsGroup.activeAgents.length;
        const wsBlockedCount = wsGroup.activeAgents.filter(
          (ag) =>
            ag.pendingPermissions.length > 0 ||
            ag.runtimeStatus === "waiting_permission" ||
            ag.runtimeStatus === "failed",
        ).length;
        const wsRunningAgents = wsGroup.activeAgents.filter(
          (ag) => ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing",
        );
        const wsHasRunning = wsRunningAgents.length > 0;
        let wsLabel: string | undefined;
        if (wsAgentCount > 0 && wsBlockedCount > 0) {
          wsLabel = `${wsAgentCount} 代理 · ${wsBlockedCount} 阻塞`;
        } else if (wsAgentCount > 0 && !wsHasRunning) {
          wsLabel = `${wsAgentCount} 代理 · 待收口`;
        } else if (wsAgentCount > 0) {
          wsLabel = `${wsAgentCount} 代理`;
        }
        const outgoingSummary: BotGraphOutgoingSummary = {
          ...(wsLabel ? { label: wsLabel } : {}),
          agentCount: wsAgentCount,
          blockedCount: wsBlockedCount,
        };

        const wsId = wsGroup.workspaceId;
        const wsInfo = wsId ? (workspacesById.get(wsId) ?? null) : null;
        const latestWsDispatch = wsId ? (latestDispatchByWsId.get(wsId) ?? null) : null;
        const safeWsDispatch =
          latestWsDispatch && visibleBotIdSet.has(latestWsDispatch.sourceBotId)
            ? latestWsDispatch
            : null;
        const wsTaskRows = wsId ? (workspaceTaskSummariesByWsId.get(wsId) ?? []) : [];
        const visibleWsTaskRow =
          wsTaskRows.find((row) => getVisibleTaskRow(row.taskId) !== null) ?? null;
        const primaryAgentWithOrigin =
          wsRunningAgents.find((ag) => ag.callerBotId || ag.requester || ag.sourceThreadId) ??
          wsGroup.activeAgents.find((ag) => ag.callerBotId || ag.requester || ag.sourceThreadId) ??
          null;
        const rawCallerBotId =
          primaryAgentWithOrigin?.callerBotId ??
          safeWsDispatch?.sourceBotId ??
          (visibleWsTaskRow?.requesterKind === "bot"
            ? extractBotIdFromRequester(visibleWsTaskRow.requesterId)
            : null);
        const callerBotId =
          rawCallerBotId && visibleBotIdSet.has(rawCallerBotId) ? rawCallerBotId : null;
        const requester =
          primaryAgentWithOrigin?.requester ??
          resolveRequesterDisplayLabel({
            callerBotId,
            requesterKind: visibleWsTaskRow?.requesterKind ?? null,
            requesterId: visibleWsTaskRow?.requesterId ?? null,
          });
        const safeWsTaskThreadId = isTaskSourceThreadVisible(visibleWsTaskRow)
          ? (visibleWsTaskRow?.sourceThreadId ?? null)
          : null;
        const sourceThreadId =
          primaryAgentWithOrigin?.sourceThreadId ??
          safeWsDispatch?.sourceThreadId ??
          safeWsTaskThreadId ??
          null;
        const originServerId =
          primaryAgentWithOrigin?.originServerId ?? safeWsDispatch?.originServerId?.trim() ?? null;
        const resolvedHostId = wsInfo?.hostId ?? safeWsDispatch?.targetServerId?.trim() ?? hostId;
        const hostStatus = resolvedHostId ? (hostStatusById.get(resolvedHostId) ?? null) : null;

        const activeTaskTitle = truncateWorkspaceTaskTitle(
          visibleWsTaskRow?.title ??
            primaryAgentWithOrigin?.taskTitle ??
            wsGroup.activeAgents.find((ag) => ag.taskTitle)?.taskTitle ??
            null,
        );

        let earliestStartedAtMs = Number.POSITIVE_INFINITY;
        let activeTurnStartedAt: string | null = null;
        for (const ag of wsRunningAgents) {
          if (!ag.startedAt) continue;
          const ms = Date.parse(ag.startedAt);
          if (Number.isFinite(ms) && ms < earliestStartedAtMs) {
            earliestStartedAtMs = ms;
            activeTurnStartedAt = ag.startedAt;
          }
        }

        const primaryModelAgent =
          wsRunningAgents.find((ag) => ag.model || ag.provider) ??
          wsGroup.activeAgents.find((ag) => ag.model || ag.provider) ??
          null;

        let relatedPrUrl: string | null = wsInfo?.relatedPrUrl ?? null;
        if (!relatedPrUrl && wsId) {
          const linkedHydrated = visibleTasksByWsId.get(wsId) ?? [];
          for (const tk of linkedHydrated) {
            for (const deliv of tk.deliverables ?? []) {
              if (deliv.kind !== "pr") continue;
              const safeUrl = sanitizeRelatedPrUrl(deliv.ref);
              if (safeUrl) {
                relatedPrUrl = safeUrl;
                break;
              }
            }
            if (relatedPrUrl) break;
          }
        }

        const concurrency =
          wsAgentCount > 0
            ? {
                running: wsRunningAgents.length,
                total: wsAgentCount,
                globalRunning: globalRunningAgents,
              }
            : null;

        const canMemberEditWs = checkWorkspaceEditAuthorization({
          wsSnap: wsInfo
            ? {
                metadata: wsInfo.metadata,
                ...(typeof wsInfo.canMemberEdit === "boolean"
                  ? { canMemberEdit: wsInfo.canMemberEdit }
                  : {}),
              }
            : null,
          actorMemberId: params.actorMemberId ?? "",
          botStore: {
            getBot: (botId) => allBotMap.get(botId) ?? this.botStore.getBot(botId) ?? null,
          },
        }).allowed;
        const projectedActiveAgents = wsGroup.activeAgents.map((ag) => {
          const isRunning = ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing";
          let cancelDisabledReason:
            | "not_running"
            | "host_offline"
            | "permission_denied"
            | "internal_bot_protected"
            | "missing_turn_id"
            | null = null;
          if (ag.isInternalBot === true) {
            cancelDisabledReason = "internal_bot_protected";
          } else if (!isRunning) {
            cancelDisabledReason = "not_running";
          } else if (hostStatus === "offline" || hostStatus === "error") {
            cancelDisabledReason = "host_offline";
          } else if (!canMemberEditWs) {
            cancelDisabledReason = "permission_denied";
          } else if (!ag.activeTurnId) {
            cancelDisabledReason = "missing_turn_id";
          }
          return {
            ...ag,
            ...(resolvedHostId ? { serverId: resolvedHostId } : {}),
            canCancel: cancelDisabledReason === null,
            cancelDisabledReason,
          };
        });

        return {
          ...wsGroup,
          activeAgents: projectedActiveAgents,
          outgoingSummary,
          ...(resolvedHostId ? { hostId: resolvedHostId } : {}),
          ...(hostStatus ? { hostStatus } : {}),
          ...(callerBotId ? { callerBotId } : {}),
          ...(requester ? { requester } : {}),
          ...(sourceThreadId ? { sourceThreadId } : {}),
          ...(originServerId ? { originServerId } : {}),
          ...(activeTaskTitle ? { activeTaskTitle } : {}),
          ...(activeTurnStartedAt ? { activeTurnStartedAt } : {}),
          ...(primaryModelAgent?.provider ? { provider: primaryModelAgent.provider } : {}),
          ...(primaryModelAgent?.model ? { model: primaryModelAgent.model } : {}),
          ...(primaryModelAgent?.thinkingOptionId
            ? { thinkingOptionId: primaryModelAgent.thinkingOptionId }
            : {}),
          ...(concurrency ? { concurrency } : {}),
          ...(relatedPrUrl ? { relatedPrUrl } : {}),
          ...(wsInfo?.prState ? { prState: wsInfo.prState } : {}),
          ...(typeof wsInfo?.isDirty === "boolean" ? { isDirty: wsInfo.isDirty } : {}),
        };
      },
    );

    const keptWorkspaceNodeKeySet = new Set(workspaceGroups.map((w) => w.nodeKey));
    const keptAgentNodeKeySet = new Set<string>();
    const activeWorkspaceNodeKeysByBot = new Map<string, Set<string>>();
    const activeAgentCountByBot = new Map<string, number>();
    for (const wsGroup of workspaceGroups) {
      for (const ag of wsGroup.activeAgents) {
        keptAgentNodeKeySet.add(ag.nodeKey);
        if (ag.ownerBotId && visibleBotIdSet.has(ag.ownerBotId)) {
          if (wsGroup.workspaceId !== null) {
            let wsSet = activeWorkspaceNodeKeysByBot.get(ag.ownerBotId);
            if (!wsSet) {
              wsSet = new Set<string>();
              activeWorkspaceNodeKeysByBot.set(ag.ownerBotId, wsSet);
            }
            wsSet.add(wsGroup.nodeKey);
          }
          activeAgentCountByBot.set(
            ag.ownerBotId,
            (activeAgentCountByBot.get(ag.ownerBotId) ?? 0) + 1,
          );
        }
      }
      for (const arch of wsGroup.archivedAgents) {
        keptAgentNodeKeySet.add(arch.nodeKey);
      }
    }

    const blockedTaskCountByBot = new Map<string, number>();
    for (const task of hydratedTasks) {
      if (task.status === "blocked") {
        blockedTaskCountByBot.set(
          task.ownerBotId,
          (blockedTaskCountByBot.get(task.ownerBotId) ?? 0) + 1,
        );
      }
    }
    for (const botNode of botNodes) {
      const workspaceCount = activeWorkspaceNodeKeysByBot.get(botNode.botId)?.size ?? 0;
      const agentCount = activeAgentCountByBot.get(botNode.botId) ?? 0;
      const blockedCount = blockedTaskCountByBot.get(botNode.botId) ?? 0;
      let label: string | undefined;
      if (workspaceCount > 0) {
        label = `${workspaceCount} 工作区 · ${agentCount} 代理${blockedCount > 0 ? ` · ${blockedCount} 阻塞` : ""}`;
      } else if (agentCount > 0) {
        label = `${agentCount} 代理${blockedCount > 0 ? ` · ${blockedCount} 阻塞` : ""}`;
      } else if (blockedCount > 0) {
        label = `${blockedCount} 阻塞任务`;
      } else if (botNode.activeTaskCount > 0) {
        label = `${botNode.activeTaskCount} 进行中任务`;
      }
      botNode.outgoingSummary = {
        ...(label ? { label } : {}),
        workspaceCount,
        agentCount,
        blockedCount,
        activeTaskCount: botNode.activeTaskCount,
      };
    }

    /**
     * `omittedIdleBots` counts viewer-visible bots that are completely quiet in live mode:
     * `status === "idle"`, zero pending-reply threads, zero waiting permissions, zero active tasks,
     * and zero retained live workspace agents. PR-A keeps them in `bots[]` for visibility
     * compatibility while exposing this count for PR-B's collapsible footer pill.
     */
    const omittedIdleBots =
      mode === "live"
        ? botNodes.filter(
            (b) =>
              b.status === "idle" &&
              b.needsReplyThreadCount === 0 &&
              b.waitingPermissionCount === 0 &&
              b.activeTaskCount === 0 &&
              (activeAgentCountByBot.get(b.botId) ?? 0) === 0,
          ).length
        : 0;
    const hiddenSummary: BotGraphHiddenSummary = {
      omittedTriggers: mode === "live" ? omittedTriggers : 0,
      omittedEmptyWorkspaces: mode === "live" ? omittedEmptyWorkspaces : 0,
      omittedIdleBots,
    };

    // Connect Tasks/Bots -> Active Agents (`agent_dispatch`) and Tasks/Bots -> Workspaces (`workspace_link`)
    const botConnectedToWsViaActiveAgent = new Set<string>();
    const agentTaskMap = new Map<string, BotTaskRecord>();
    for (const task of hydratedTasks) {
      for (const link of task.links) {
        if (link.kind === "agent" && !agentTaskMap.has(link.targetId)) {
          agentTaskMap.set(link.targetId, task);
        } else if (link.kind === "dispatch") {
          const d = dispatchById.get(link.targetId) ?? null;
          if (
            d &&
            (mode !== "live" || d.status === "running") &&
            !agentTaskMap.has(d.targetAgentId)
          ) {
            agentTaskMap.set(d.targetAgentId, task);
          }
        }
      }
    }

    for (const wsGroup of workspaceGroups) {
      for (const ag of wsGroup.activeAgents) {
        if (!ag.ownerBotId || !visibleBotIdSet.has(ag.ownerBotId)) continue;
        if (wsGroup.workspaceId) {
          botConnectedToWsViaActiveAgent.add(`${ag.ownerBotId}:${wsGroup.workspaceId}`);
        }
        let agSeverity: BotGraphSeverity = "normal";
        if (ag.pendingPermissions.length > 0 || ag.runtimeStatus === "failed") {
          agSeverity = "danger";
        } else if (
          ag.runtimeStatus === "waiting_permission" ||
          ag.runtimeStatus === "needs_input"
        ) {
          agSeverity = "warning";
        }
        const rootIds = ag.relatedTaskIds
          .map((tid) => {
            const tr = getVisibleTaskRow(tid);
            return tr ? toSafeRootId(tr.rootTaskId ?? tr.taskId) : null;
          })
          .filter((id): id is string => Boolean(id));
        const primaryTask = agentTaskMap.get(ag.agentId);
        const fromKey = primaryTask
          ? `task:${primaryTask.taskId}`
          : resolveThreadOrBotNodeKey(ag.ownerBotId);
        semanticSignals.push({
          kind: "agent_dispatch",
          layer: "active",
          fromNodeKey: fromKey,
          toNodeKey: ag.nodeKey,
          severity: agSeverity,
          rootTaskId: rootIds[0] ?? null,
        });
        for (const rId of rootIds.slice(1)) {
          semanticSignals.push({
            kind: "agent_dispatch",
            layer: "active",
            fromNodeKey: fromKey,
            toNodeKey: ag.nodeKey,
            rootTaskId: rId,
          });
        }
      }

      if (wsGroup.workspaceId) {
        const wsInfo = workspacesById.get(wsGroup.workspaceId);
        const ownerBotId = extractWorkspaceBotOwnerId(wsInfo?.ownerKind, wsInfo?.ownerId);
        if (
          ownerBotId &&
          visibleBotIdSet.has(ownerBotId) &&
          (!botConnectedToWsViaActiveAgent.has(`${ownerBotId}:${wsGroup.workspaceId}`) ||
            wsGroup.archivedCount > 0)
        ) {
          semanticSignals.push({
            kind: "workspace_link",
            layer: "active",
            fromNodeKey: `bot:${ownerBotId}`,
            toNodeKey: wsGroup.nodeKey,
            severity: "normal",
          });
        }
        for (const arch of wsGroup.archivedAgents) {
          if (
            arch.ownerBotId &&
            visibleBotIdSet.has(arch.ownerBotId) &&
            !botConnectedToWsViaActiveAgent.has(`${arch.ownerBotId}:${wsGroup.workspaceId}`)
          ) {
            const archRootIds = Array.from(
              new Set(
                arch.relatedTaskIds
                  .map((tid) => {
                    const tr = getVisibleTaskRow(tid);
                    return tr ? toSafeRootId(tr.rootTaskId ?? tr.taskId) : null;
                  })
                  .filter((id): id is string => Boolean(id)),
              ),
            );
            if (archRootIds.length === 0) {
              semanticSignals.push({
                kind: "workspace_link",
                layer: "active",
                fromNodeKey: `bot:${arch.ownerBotId}`,
                toNodeKey: wsGroup.nodeKey,
                severity: "normal",
                rootTaskId: null,
              });
            } else {
              for (const rootId of archRootIds) {
                semanticSignals.push({
                  kind: "workspace_link",
                  layer: "active",
                  fromNodeKey: `bot:${arch.ownerBotId}`,
                  toNodeKey: wsGroup.nodeKey,
                  severity: "normal",
                  rootTaskId: rootId,
                });
              }
            }
          }
        }
      }
    }

    for (const ref of taskLinksForWsEdge) {
      if (!visibleBotIdSet.has(ref.botId)) continue;
      if (!filteredRefWsIds.has(ref.wsId)) continue;
      if (!botConnectedToWsViaActiveAgent.has(`${ref.botId}:${ref.wsId}`)) {
        const safeRoot = toSafeRootId(ref.task.rootTaskId);
        const isActive = isBotTaskActiveStatus(ref.task.status);
        semanticSignals.push({
          kind: "workspace_link",
          layer: isActive ? "active" : "history_30d",
          fromNodeKey: `task:${ref.task.taskId}`,
          toNodeKey: `ws:${ref.wsId}`,
          severity: isActive ? computeTaskSeverity(ref.task) : "normal",
          rootTaskId: safeRoot,
          item: {
            kind: "task",
            id: ref.task.taskId,
            title: ref.task.title,
            status: ref.task.status,
            rootTaskId: safeRoot,
            createdAt: ref.task.updatedAt,
          },
        });
      }
    }

    const activeTriggerNodeKeySet = new Set(triggerNodes.map((tr) => tr.nodeKey));
    const prunedSemanticSignals = semanticSignals.filter((sig) => {
      if (pruneZeroRunTriggers && sig.kind === "trigger_thread") {
        if (!activeTriggerNodeKeySet.has(sig.fromNodeKey)) return false;
      }
      if (mode === "live") {
        if (sig.kind === "workspace_link" || sig.kind === "bot_workspace") {
          if (sig.toNodeKey.startsWith("ws:") && !keptWorkspaceNodeKeySet.has(sig.toNodeKey)) {
            return false;
          }
          if (sig.fromNodeKey.startsWith("ws:") && !keptWorkspaceNodeKeySet.has(sig.fromNodeKey)) {
            return false;
          }
        }
        if (sig.kind === "agent_dispatch" || sig.kind === "bot_agent") {
          if (sig.toNodeKey.startsWith("agent:") && !keptAgentNodeKeySet.has(sig.toNodeKey)) {
            return false;
          }
          if (sig.fromNodeKey.startsWith("agent:") && !keptAgentNodeKeySet.has(sig.fromNodeKey)) {
            return false;
          }
        }
      }
      return true;
    });
    const allSplitEdges = buildSplitTopologyEdges(prunedSemanticSignals);
    let includeHistory30d = params.includeHistory30d === true;
    if (mode === "live") {
      includeHistory30d = false;
    } else if (mode === "archived" || mode === "history_30d") {
      includeHistory30d = true;
    }
    const visibleEdges = filterTopologyEdgesByHistoryToggle(allSplitEdges, includeHistory30d);
    const totalHistoryEdges = allSplitEdges.filter((e) => e.layer === "history_30d").length;
    const shownHistoryEdges = visibleEdges.filter((e) => e.layer === "history_30d").length;
    const hiddenHistoryEdgeCount = Math.max(0, totalHistoryEdges - shownHistoryEdges);

    // Sort threads deterministically & apply 5 scale cap constants
    const sortedAllThreadNodes = sortBotGraphTopologyThreads(rawThreadNodes);
    const autoFolded =
      sortedAllThreadNodes.length > BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_THREADS ||
      rawTaskNodes.length > BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_TASKS ||
      visibleEdges.length > BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_EDGES;

    const expandedThreadIdSet = new Set<string>();
    const expandedCountByBot = new Map<string, number>();
    let globalExpandedThreads = 0;

    if (focusRootSet.size > 0) {
      for (const thr of sortedAllThreadNodes) {
        const matchesFocus = thr.relatedRootTaskIds.some((rid) => focusRootSet.has(rid));
        if (matchesFocus) {
          expandedThreadIdSet.add(thr.threadId);
          globalExpandedThreads += 1;
        }
      }
    } else if (!autoFolded) {
      for (const thr of sortedAllThreadNodes) {
        if (globalExpandedThreads >= BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_THREADS) break;
        const botCount = expandedCountByBot.get(thr.botId) ?? 0;
        if (botCount >= BOT_GRAPH_TOPOLOGY_MAX_THREADS_PER_BOT) continue;
        expandedThreadIdSet.add(thr.threadId);
        expandedCountByBot.set(thr.botId, botCount + 1);
        globalExpandedThreads += 1;
      }
    }

    const expandedTaskIdSet = new Set<string>();
    const expandedTaskCountByThread = new Map<string, number>();
    let globalExpandedTasks = 0;
    const orderedTasksForFold = [...rawTaskNodes].sort((a, b) => {
      const aActive = isBotTaskActiveStatus(a.status) ? 0 : 1;
      const bActive = isBotTaskActiveStatus(b.status) ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return a.taskId.localeCompare(b.taskId);
    });
    if (focusRootSet.size > 0) {
      for (const t of orderedTasksForFold) {
        if (focusRootSet.has(t.rootTaskId) || focusRootSet.has(t.taskId)) {
          expandedTaskIdSet.add(t.taskId);
          globalExpandedTasks += 1;
        }
      }
    } else if (!autoFolded) {
      for (const t of orderedTasksForFold) {
        if (globalExpandedTasks >= BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_TASKS) break;
        if (t.threadId && !expandedThreadIdSet.has(t.threadId)) continue;
        const thrKey = t.threadId ?? `__bot:${t.ownerBotId}`;
        const thrCount = expandedTaskCountByThread.get(thrKey) ?? 0;
        if (thrCount >= BOT_GRAPH_TOPOLOGY_MAX_TASKS_PER_THREAD) continue;
        expandedTaskIdSet.add(t.taskId);
        expandedTaskCountByThread.set(thrKey, thrCount + 1);
        globalExpandedTasks += 1;
      }
    }

    const foldedTasksByThreadId = new Map<string, number>();
    const taskNodes: BotGraphTopologyTaskNode[] = rawTaskNodes.map((t) => {
      const isExpanded = expandedTaskIdSet.has(t.taskId);
      if (!isExpanded && t.threadId) {
        foldedTasksByThreadId.set(t.threadId, (foldedTasksByThreadId.get(t.threadId) ?? 0) + 1);
      }
      return {
        ...t,
        isExpanded,
      };
    });

    const threadNodes: BotGraphTopologyThreadNode[] = sortedAllThreadNodes.map((thr) => ({
      ...thr,
      foldedTaskCount: foldedTasksByThreadId.get(thr.threadId) ?? 0,
      isExpanded: expandedThreadIdSet.has(thr.threadId),
    }));

    const foldedThreadCount = threadNodes.filter((t) => !t.isExpanded).length;
    const foldedTaskCount = taskNodes.filter((t) => !t.isExpanded).length;

    // Root Task Choices for the Task Flow dropdown & focus selector (unified computeTaskProgress rollup)
    const tasksByRoot = new Map<string, BotTaskRecord[]>();
    for (const task of hydratedTaskById.values()) {
      const list = tasksByRoot.get(task.rootTaskId) ?? [];
      list.push(task);
      tasksByRoot.set(task.rootTaskId, list);
    }
    const rootTaskChoices: BotGraphRootTaskChoice[] = [];
    for (const [rootId, groupTasks] of tasksByRoot.entries()) {
      const actualRoot = groupTasks.find((t) => t.taskId === rootId) ?? null;
      const groupIdSet = new Set(groupTasks.map((t) => t.taskId));
      const root =
        actualRoot ??
        [...groupTasks]
          .filter((t) => !t.parentTaskId || !groupIdSet.has(t.parentTaskId))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0] ??
        groupTasks[0];
      if (!root) continue;
      const safeChoiceRootId = toSafeRootId(rootId) ?? root.taskId;
      const unified = this.taskService.computeRootChoiceProgressForGraph({
        rootTaskId: rootId,
        entryTask: root,
        liveMap,
        canViewTask: canViewTopologyTask,
        treeProgressCache,
      });
      let driftAlertTasks = 0;
      let pendingConfirmTasks = 0;
      let subtreePendingRollupTasks = 0;
      let latestUpdatedAt = root.updatedAt;
      for (const gt of groupTasks) {
        if (gt.driftState === "needs_review") driftAlertTasks += 1;
        else if (gt.driftState === "pending_confirm") pendingConfirmTasks += 1;
        if (
          gt.driftReason === "subtree_finished_unconfirmed" ||
          (gt.status !== "done" &&
            gt.status !== "cancelled" &&
            gt.driftState === "pending_confirm" &&
            Boolean(
              gt.progress?.subtree &&
              gt.progress.subtree.settled &&
              !gt.progress.subtree.stuck &&
              gt.progress.subtree.done > 0,
            ))
        ) {
          subtreePendingRollupTasks += 1;
        }
        if (gt.updatedAt > latestUpdatedAt) latestUpdatedAt = gt.updatedAt;
      }
      rootTaskChoices.push({
        rootTaskId: safeChoiceRootId,
        title: root.title,
        status: root.status,
        priority: root.priority,
        ownerBotId: root.ownerBotId,
        ownerBotName:
          root.ownerBotName ?? visibleBotMap.get(root.ownerBotId)?.name ?? root.ownerBotId,
        totalTasks: unified.totalTasks,
        activeTasks: unified.activeTasks,
        blockedTasks: unified.blockedTasks,
        driftAlertTasks,
        pendingConfirmTasks,
        subtreePendingRollupTasks,
        updatedAt: latestUpdatedAt,
        progress: unified.progress,
      });
    }
    rootTaskChoices.sort((a, b) => {
      const aActive = a.activeTasks > 0 ? 0 : 1;
      const bActive = b.activeTasks > 0 ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const commandCenterSummary = buildEmptyCommandCenterSummary();
    for (const thr of threadNodes) {
      if (thr.kind === "delegation") continue;
      commandCenterSummary.rootThreads.total += 1;
      if (thr.lifecycleState === "ready_to_archive") {
        commandCenterSummary.rootThreads.settled += 1;
      } else if (thr.needsReply || thr.runtimeStatus === "needs_input") {
        commandCenterSummary.rootThreads.needsReply += 1;
      } else {
        commandCenterSummary.rootThreads.active += 1;
      }
    }
    const crossBotSubtaskMap = new Map<string, BotGraphCommandCenterCrossBotOwnership>();
    for (const task of hydratedTaskById.values()) {
      const bucket = classifyCommandCenterTaskBucket(task);
      const isRootTask = !task.parentTaskId || task.taskId === task.rootTaskId;
      const targetStats = isRootTask
        ? commandCenterSummary.rootTasks
        : commandCenterSummary.subtasks;
      targetStats.total += 1;
      targetStats[bucket] += 1;
      if (!isRootTask) {
        let entry = crossBotSubtaskMap.get(task.ownerBotId);
        if (!entry) {
          entry = {
            ownerBotId: task.ownerBotId,
            totalSubtasks: 0,
            done: 0,
            inProgress: 0,
            pendingConfirm: 0,
            blocked: 0,
          };
          crossBotSubtaskMap.set(task.ownerBotId, entry);
        }
        entry.totalSubtasks += 1;
        if (bucket === "done") entry.done += 1;
        else if (bucket === "blocked") entry.blocked += 1;
        else if (bucket === "pendingConfirm") entry.pendingConfirm += 1;
        else if (bucket === "inProgress") entry.inProgress += 1;
      }
    }
    commandCenterSummary.crossBotOwnership = Array.from(crossBotSubtaskMap.values()).sort((a, b) =>
      a.ownerBotId.localeCompare(b.ownerBotId),
    );

    const needsReplyBotCount = botNodes.filter(
      (b) => b.needsReplyThreadCount > 0 || b.status === "needs_input",
    ).length;
    const needsReplyThreadCount = botNodes.reduce((sum, b) => sum + b.needsReplyThreadCount, 0);
    const visibleRoomKeySet = new Set<string>();
    for (const botNode of botNodes) {
      if (botNode.roomKey) visibleRoomKeySet.add(botNode.roomKey);
    }
    for (const bot of visibleBots) {
      if (bot.scope === "personal") {
        visibleRoomKeySet.add(toSafePrivateRoomKey(bot));
      }
    }
    const privateRoomCandidates = this.collectPrivateRoomCandidates({
      allBots,
      visibleBotIdSet,
      visibleRoomKeySet,
      actorMemberId: params.actorMemberId,
      hostId,
      viewerHostId,
      sharePresenceSummary,
    });
    const roomPresence = this.buildRoomPresenceSummaries({
      candidates: privateRoomCandidates,
      rosterById,
      liveMap,
      since30dIso,
    });
    const layoutMs = Math.max(0, Math.round(performance.now() - layoutStartMs));
    this.emitTiming({
      hostId,
      mode,
      includeHidden,
      hostSnapshotMs,
      sqlMs,
      hydrateMs,
      layoutMs,
      botCount: botNodes.length,
      edgeCount: visibleEdges.length,
    });

    return {
      hostId,
      hostName,
      generatedAt: new Date(nowMs).toISOString(),
      mode,
      includeHidden,
      needsReplyBotCount,
      needsReplyThreadCount,
      truncated,
      droppedCounts,
      droppedActiveCount,
      ...(triggerRunSummary ? { triggerRunSummary } : {}),
      commandCenterSummary,
      members: memberNodes,
      triggers: triggerNodes,
      bots: botNodes,
      workspaceGroups,
      edges: visibleEdges,
      rootTaskChoices: rootTaskChoices.slice(0, 50),
      threads: threadNodes,
      tasks: taskNodes,
      handoffTargets,
      autoFolded,
      hiddenHistoryEdgeCount,
      foldedThreadCount,
      foldedTaskCount,
      hiddenSummary,
      roomPresence,
    };
  }

  async getTaskFlow(params: {
    actorMemberId?: string | null;
    rootTaskId?: string | null;
    rootTaskIds?: readonly string[] | null;
    paseo?: PaseoApi | null;
    nowMs?: number;
  }): Promise<BotGraphTaskFlowPayload> {
    const nowMs = params.nowMs ?? Date.now();
    const activePaseo = params.paseo ?? this.getPaseo?.() ?? null;

    const requestedIds: string[] = [];
    const seenReq = new Set<string>();
    const pushReq = (raw: string | null | undefined) => {
      const clean = raw?.trim() ?? "";
      if (!clean || seenReq.has(clean) || requestedIds.length >= BOT_GRAPH_TASK_FLOW_MAX_ROOTS) {
        return;
      }
      seenReq.add(clean);
      requestedIds.push(clean);
    };
    for (const id of params.rootTaskIds ?? []) {
      pushReq(id);
    }
    pushReq(params.rootTaskId);

    const isSingleRequest = requestedIds.length <= 1;
    const primaryRequestedId = requestedIds[0] ?? "";
    if (requestedIds.length === 0) {
      return {
        hostId: this.getHostId(),
        generatedAt: new Date(nowMs).toISOString(),
        rootTaskId: "",
        rootTask: null,
        tasks: [],
        edges: [],
        lanes: [],
        rootTaskIds: [],
        rootGroups: [],
        crossRootEdges: [],
        truncatedTaskCount: 0,
      };
    }

    const canViewFlowTask = (row: BotTaskDbRow) =>
      this.taskService.canMemberViewBotRecord(
        this.botStore.getBot(row.ownerBotId),
        params.actorMemberId,
        row.requesterId,
      ) && (this.canViewTaskFn ? this.canViewTaskFn(row, params.actorMemberId) : true);

    const resolvedRoots: Array<{
      requestedId: string;
      effectiveRootId: string;
      visibleRows: BotTaskDbRow[];
      rootVisible: boolean;
    }> = [];
    const seenEffectiveRoots = new Set<string>();
    let deniedCount = 0;

    for (const reqId of requestedIds) {
      const maybeSingle = this.memoryStore.getTask(reqId);
      if (maybeSingle && !canViewFlowTask(maybeSingle)) {
        deniedCount += 1;
        if (isSingleRequest) {
          throw new Error(`Permission denied: cannot view task flow '${reqId}'.`);
        }
        continue;
      }
      const effectiveRootId = maybeSingle?.rootTaskId || reqId;
      if (seenEffectiveRoots.has(effectiveRootId)) {
        continue;
      }
      seenEffectiveRoots.add(effectiveRootId);
      const rawRows = this.memoryStore.listTasksByRootTaskId(effectiveRootId, 500);
      if (rawRows.length === 0) {
        continue;
      }
      const visibleRows = rawRows.filter(canViewFlowTask);
      if (visibleRows.length === 0) {
        deniedCount += 1;
        if (isSingleRequest) {
          throw new Error(`Permission denied: cannot view task flow '${reqId}'.`);
        }
        continue;
      }
      resolvedRoots.push({
        requestedId: reqId,
        effectiveRootId,
        visibleRows,
        rootVisible: visibleRows.some((r) => r.taskId === effectiveRootId),
      });
    }

    if (resolvedRoots.length === 0) {
      if (deniedCount > 0) {
        throw new Error(`Permission denied: cannot view task flow '${primaryRequestedId}'.`);
      }
      return {
        hostId: this.getHostId(),
        generatedAt: new Date(nowMs).toISOString(),
        rootTaskId: primaryRequestedId,
        rootTask: null,
        tasks: [],
        edges: [],
        lanes: [],
        rootTaskIds: [],
        rootGroups: [],
        crossRootEdges: [],
        truncatedTaskCount: 0,
      };
    }

    const allBots = this.botStore.listBots();
    const visibleBotIdSet = new Set(
      allBots
        .filter((bot) => this.taskService.canMemberViewBotRecord(bot, params.actorMemberId))
        .map((b) => b.id),
    );
    const invisibleBotIdSet = new Set(
      allBots.filter((bot) => !visibleBotIdSet.has(bot.id)).map((b) => b.id),
    );

    const [liveMap, workspacesById] = await Promise.all([
      this.fetchLiveAgentsMap(activePaseo, nowMs),
      this.fetchWorkspacesMap(activePaseo),
    ]);
    const recentDelegations = this.memoryStore.listRecentDelegationsForGraph(
      Array.from(visibleBotIdSet),
      new Date(nowMs - BOT_GRAPH_HISTORY_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString(),
      200,
    );
    const { invisibleAgentIds } = this.collectInvisibleAgentIds({
      allBots,
      visibleBotIdSet,
      recentDelegations,
      liveMap,
      workspacesById,
    });
    const canViewThreadBot = this.taskService.createMemberThreadBotViewerForGraph(
      params.actorMemberId,
    );

    const allVisibleRows: BotTaskDbRow[] = [];
    const seenAllRowIds = new Set<string>();
    const groupSafeRootIdByEffective = new Map<string, string>();
    const safeRootByTaskId = new Map<string, string>();

    for (const rootEntry of resolvedRoots) {
      const visibleIdSet = new Set(rootEntry.visibleRows.map((r) => r.taskId));
      const fallbackEntry = !rootEntry.rootVisible
        ? ([...rootEntry.visibleRows]
            .filter((t) => !t.parentTaskId || !visibleIdSet.has(t.parentTaskId))
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0] ??
          rootEntry.visibleRows.find((r) => r.taskId === rootEntry.requestedId) ??
          rootEntry.visibleRows[0] ??
          null)
        : null;
      const safeRootId = rootEntry.rootVisible
        ? rootEntry.effectiveRootId
        : (fallbackEntry?.taskId ?? rootEntry.requestedId);
      groupSafeRootIdByEffective.set(rootEntry.effectiveRootId, safeRootId);
      for (const row of rootEntry.visibleRows) {
        safeRootByTaskId.set(row.taskId, safeRootId);
        if (!seenAllRowIds.has(row.taskId)) {
          seenAllRowIds.add(row.taskId);
          allVisibleRows.push(row);
        }
      }
    }

    const hydratedAll = this.taskService.hydrateTasksForGraph({
      rows: allVisibleRows,
      liveMap,
      nowMs,
      canViewTask: canViewFlowTask,
      canViewThreadBot,
    });

    // Enforce 180-node cap: keep roots, active/blocked/needs_review/pending_confirm/permission tasks & ancestors first; truncate completed leaf nodes oldest-first
    let truncatedTaskCount = 0;
    let keptHydrated = hydratedAll;
    if (hydratedAll.length > BOT_GRAPH_TASK_FLOW_MAX_NODES) {
      const safeRootIdSet = new Set(groupSafeRootIdByEffective.values());
      const nonLeafParentIds = new Set<string>();
      for (const t of hydratedAll) {
        if (t.parentTaskId && seenAllRowIds.has(t.parentTaskId)) {
          nonLeafParentIds.add(t.parentTaskId);
        }
      }
      const retentionRank = (t: BotTaskRecord): number => {
        if (safeRootIdSet.has(t.taskId)) return 0;
        if (
          t.status === "blocked" ||
          t.driftState === "needs_review" ||
          hasBotTaskPendingPermission(t)
        ) {
          return 1;
        }
        if (t.driftState === "pending_confirm") return 2;
        if (isBotTaskActiveStatus(t.status)) return 3;
        if (nonLeafParentIds.has(t.taskId)) return 4;
        return 5;
      };
      const ranked = [...hydratedAll].sort((a, b) => {
        const rDiff = retentionRank(a) - retentionRank(b);
        if (rDiff !== 0) return rDiff;
        const uDiff = b.updatedAt.localeCompare(a.updatedAt);
        if (uDiff !== 0) return uDiff;
        return a.taskId.localeCompare(b.taskId);
      });
      const keptSet = new Set(ranked.slice(0, BOT_GRAPH_TASK_FLOW_MAX_NODES).map((t) => t.taskId));
      keptHydrated = hydratedAll.filter((t) => keptSet.has(t.taskId));
      truncatedTaskCount = hydratedAll.length - keptHydrated.length;
    }

    const keptById = new Map(keptHydrated.map((t) => [t.taskId, t]));
    const keptTaskIdSet = new Set(keptById.keys());

    // Batch-prefetch link targets (dispatches, delegations, threads) to avoid N+1 lookups
    const linkDispatchIds = new Set<string>();
    const linkDelegationIds = new Set<string>();
    const linkThreadIds = new Set<string>();
    for (const task of keptHydrated) {
      for (const link of task.links) {
        if (link.kind === "dispatch") linkDispatchIds.add(link.targetId);
        else if (link.kind === "delegation") linkDelegationIds.add(link.targetId);
        else if (link.kind === "thread") linkThreadIds.add(link.targetId);
      }
    }
    const prefetchedDispatches =
      linkDispatchIds.size > 0 && typeof this.memoryStore.getBotDispatchesByIds === "function"
        ? this.memoryStore.getBotDispatchesByIds(Array.from(linkDispatchIds))
        : new Map<string, BotDispatchRecord>();
    const prefetchedDelegations =
      linkDelegationIds.size > 0 && typeof this.memoryStore.getDelegationsByIds === "function"
        ? this.memoryStore.getDelegationsByIds(Array.from(linkDelegationIds))
        : null;
    const prefetchedThreads =
      linkThreadIds.size > 0 && typeof this.memoryStore.getThreadsByIds === "function"
        ? this.memoryStore.getThreadsByIds(Array.from(linkThreadIds))
        : null;

    const getPrefetchedDispatch = (id: string) => {
      if (prefetchedDispatches.has(id)) {
        return prefetchedDispatches.get(id) ?? null;
      }
      if (typeof this.memoryStore.getBotDispatchesByIds === "function") {
        return null;
      }
      return this.memoryStore.getBotDispatch(id);
    };
    const getPrefetchedDelegation = (id: string) =>
      prefetchedDelegations
        ? (prefetchedDelegations.get(id) ?? null)
        : this.memoryStore.getDelegation(id);
    const getPrefetchedThread = (id: string) =>
      prefetchedThreads ? (prefetchedThreads.get(id) ?? null) : this.memoryStore.getThread(id);

    const isFlowLinkVisible = (link: {
      kind: BotTaskLink["kind"];
      targetId: string;
      targetBotId?: string | null;
      workspaceId?: string | null;
    }): boolean => {
      if (link.targetBotId && !canViewThreadBot(link.targetBotId)) {
        return false;
      }
      if (link.kind === "agent" && invisibleAgentIds.has(link.targetId)) {
        return false;
      }
      if (link.kind === "dispatch") {
        const d = getPrefetchedDispatch(link.targetId);
        if (d && (invisibleBotIdSet.has(d.sourceBotId) || invisibleAgentIds.has(d.targetAgentId))) {
          return false;
        }
      } else if (link.kind === "delegation") {
        const del = getPrefetchedDelegation(link.targetId);
        if (
          del &&
          (invisibleBotIdSet.has(del.botId) ||
            (del.callerBotId && invisibleBotIdSet.has(del.callerBotId)) ||
            invisibleAgentIds.has(del.botAgentId))
        ) {
          return false;
        }
      } else if (link.kind === "thread") {
        const thr = getPrefetchedThread(link.targetId);
        const threadVisible = thr
          ? canViewThreadBot(thr.botId)
          : Boolean(link.targetBotId) && canViewThreadBot(link.targetBotId!);
        if (!threadVisible) {
          return false;
        }
      }
      const wsId = link.workspaceId ?? (link.kind === "workspace" ? link.targetId : null);
      if (wsId) {
        const ws = workspacesById.get(wsId);
        const wsBotId = extractWorkspaceBotOwnerId(ws?.ownerKind, ws?.ownerId);
        if (wsBotId && !canViewThreadBot(wsBotId)) {
          return false;
        }
      }
      return true;
    };

    const rootGroups: BotGraphTaskFlowRootGroup[] = [];
    const allFlowNodes: BotGraphTaskFlowNode[] = [];
    const allIntraEdges: BotGraphTaskFlowEdge[] = [];
    const allLanes: BotGraphTaskFlowLane[] = [];
    const seenTopLaneBots = new Set<string>();
    const rootTaskIds: string[] = [];

    for (const rootEntry of resolvedRoots) {
      const safeFlowRootId = groupSafeRootIdByEffective.get(rootEntry.effectiveRootId)!;
      const groupHydrated = rootEntry.visibleRows
        .map((r) => keptById.get(r.taskId))
        .filter((t): t is BotTaskRecord => Boolean(t));
      if (groupHydrated.length === 0) continue;

      const groupTaskIdSet = new Set(groupHydrated.map((t) => t.taskId));
      const groupById = new Map(groupHydrated.map((t) => [t.taskId, t]));
      const groupEdges: BotGraphTaskFlowEdge[] = [];
      const seenEdgeKeys = new Set<string>();

      for (const task of groupHydrated) {
        if (
          task.parentTaskId &&
          task.parentTaskId !== task.taskId &&
          groupTaskIdSet.has(task.parentTaskId)
        ) {
          const parent = groupById.get(task.parentTaskId)!;
          const edgeKey = `parent:${parent.taskId}->${task.taskId}`;
          if (!seenEdgeKeys.has(edgeKey)) {
            seenEdgeKeys.add(edgeKey);
            groupEdges.push({
              edgeKey,
              kind: "parent",
              fromTaskId: parent.taskId,
              toTaskId: task.taskId,
              crossBot: parent.ownerBotId !== task.ownerBotId,
            });
          }
        }

        for (const depId of task.dependsOn) {
          if (!groupTaskIdSet.has(depId) || depId === task.taskId) continue;
          const dep = groupById.get(depId)!;
          const edgeKey = `depends_on:${dep.taskId}->${task.taskId}`;
          if (!seenEdgeKeys.has(edgeKey)) {
            seenEdgeKeys.add(edgeKey);
            groupEdges.push({
              edgeKey,
              kind: "depends_on",
              fromTaskId: dep.taskId,
              toTaskId: task.taskId,
              satisfied: dep.status === "done",
              crossBot: dep.ownerBotId !== task.ownerBotId,
            });
          }
        }

        if (task.requesterKind === "bot") {
          const fromBotId = extractBotIdFromRequester(task.requesterId);
          if (fromBotId && fromBotId !== task.ownerBotId) {
            const parent = task.parentTaskId ? groupById.get(task.parentTaskId) : undefined;
            if (!parent || parent.ownerBotId !== fromBotId) {
              const candidateFrom = groupHydrated.find(
                (other) => other.taskId !== task.taskId && other.ownerBotId === fromBotId,
              );
              if (candidateFrom) {
                const edgeKey = `handoff:${candidateFrom.taskId}->${task.taskId}`;
                if (!seenEdgeKeys.has(edgeKey)) {
                  seenEdgeKeys.add(edgeKey);
                  groupEdges.push({
                    edgeKey,
                    kind: "handoff",
                    fromTaskId: candidateFrom.taskId,
                    toTaskId: task.taskId,
                    crossBot: true,
                  });
                }
              }
            }
          }
        }
      }

      const dagLayers = computeTaskFlowDagLayers(
        groupHydrated.map((t) => ({
          taskId: t.taskId,
          parentTaskId:
            t.parentTaskId && groupTaskIdSet.has(t.parentTaskId) ? t.parentTaskId : null,
          createdAt: t.createdAt,
          title: t.title,
        })),
        groupEdges,
      );

      const botMinCol = new Map<string, number>();
      for (const task of groupHydrated) {
        const col = dagLayers.columnByTaskId.get(task.taskId) ?? 0;
        const prev = botMinCol.get(task.ownerBotId);
        if (prev === undefined || col < prev) {
          botMinCol.set(task.ownerBotId, col);
        }
      }
      const rootHydrated = groupById.get(safeFlowRootId) ?? groupHydrated[0] ?? null;
      const distinctBotIds = Array.from(new Set(groupHydrated.map((t) => t.ownerBotId)));
      distinctBotIds.sort((a, b) => {
        if (rootHydrated) {
          if (a === rootHydrated.ownerBotId && b !== rootHydrated.ownerBotId) return -1;
          if (b === rootHydrated.ownerBotId && a !== rootHydrated.ownerBotId) return 1;
        }
        const colDiff = (botMinCol.get(a) ?? 0) - (botMinCol.get(b) ?? 0);
        if (colDiff !== 0) return colDiff;
        const nameA = this.botStore.getBot(a)?.name ?? a;
        const nameB = this.botStore.getBot(b)?.name ?? b;
        return nameA.localeCompare(nameB);
      });

      const groupLanes: BotGraphTaskFlowLane[] = distinctBotIds.map((botId, laneIndex) => {
        const bot = this.botStore.getBot(botId);
        const lane: BotGraphTaskFlowLane = {
          botId,
          botName:
            bot?.name ?? groupHydrated.find((t) => t.ownerBotId === botId)?.ownerBotName ?? botId,
          ...(bot ? { avatar: bot.avatar, scope: bot.scope } : {}),
          avatarDataUri:
            bot && bot.avatar.kind === "image" ? this.botStore.readAvatarDataUri(bot.id) : null,
          laneIndex,
        };
        if (!seenTopLaneBots.has(botId)) {
          seenTopLaneBots.add(botId);
          allLanes.push({ ...lane, laneIndex: allLanes.length });
        }
        return lane;
      });
      const laneIndexByBotId = new Map(groupLanes.map((l) => [l.botId, l.laneIndex]));

      const groupFlowNodes: BotGraphTaskFlowNode[] = groupHydrated.map((task) => {
        const safeLinks = task.links.filter(isFlowLinkVisible);
        const safeExecLinks = task.executionSummary.links.filter(isFlowLinkVisible);
        let safeExecSummary = task.executionSummary;
        if (safeExecLinks.length !== task.executionSummary.links.length) {
          let activeCount = 0;
          let terminalCount = 0;
          let failedCount = 0;
          for (const el of safeExecLinks) {
            if (isBotTaskLinkActiveRuntimeStatus(el.runtimeStatus)) {
              activeCount += 1;
            } else if (isBotTaskLinkTerminalRuntimeStatus(el.runtimeStatus)) {
              terminalCount += 1;
              if (isBotTaskLinkFailureRuntimeStatus(el.runtimeStatus)) {
                failedCount += 1;
              }
            }
          }
          safeExecSummary = {
            activeCount,
            terminalCount,
            failedCount,
            lastTerminalAt: terminalCount > 0 ? task.executionSummary.lastTerminalAt : null,
            links: safeExecLinks,
          };
        }

        const mountedById = new Map<string, BotGraphTopologyAgentSummary>();
        for (const link of safeLinks) {
          let agentId: string | null = null;
          let wsId = link.workspaceId ?? null;
          if (link.kind === "agent") {
            agentId = link.targetId;
          } else if (link.kind === "dispatch") {
            const d = getPrefetchedDispatch(link.targetId);
            if (d && !invisibleBotIdSet.has(d.sourceBotId)) {
              agentId = d.targetAgentId;
              wsId = wsId ?? d.workspaceId;
            }
          }
          if (!agentId || invisibleAgentIds.has(agentId) || mountedById.has(agentId)) continue;
          const live = liveMap?.get(agentId);
          const runtimeStatus = link.runtimeStatus ?? "unknown";
          mountedById.set(agentId, {
            nodeKey: `agent:${agentId}`,
            agentId,
            title: live?.title || link.label || agentId,
            workspaceId: live?.workspaceId ?? wsId ?? null,
            ownerBotId: task.ownerBotId,
            runtimeStatus,
            isArchived:
              Boolean(live?.archivedAt) ||
              runtimeStatus === "archived" ||
              runtimeStatus === "closed",
            pendingPermissions: live?.pendingPermissionSummaries ?? [],
            relatedTaskIds: [task.taskId],
            lastActivityAt: link.lastActivityAt ?? live?.lastActivityAt ?? null,
          });
        }

        const visibleUnmet = task.unmetDependencies.filter((u) => keptTaskIdSet.has(u.taskId));
        const safeParentId =
          task.parentTaskId && groupTaskIdSet.has(task.parentTaskId) ? task.parentTaskId : null;
        const safeThreadLinkIds = new Set(
          safeLinks.filter((l) => l.kind === "thread").map((l) => l.targetId.trim()),
        );
        const safeLinkedThreads = (task.linkedThreads ?? []).filter(
          (brief) => brief.relation === "source" || safeThreadLinkIds.has(brief.threadId),
        );

        return {
          taskId: task.taskId,
          rootTaskId: rootEntry.rootVisible ? task.rootTaskId : safeFlowRootId,
          parentTaskId: safeParentId,
          title: task.title,
          summary: task.summary,
          status: task.status,
          priority: task.priority,
          ownerBotId: task.ownerBotId,
          ownerBotName: task.ownerBotName ?? task.ownerBotId,
          driftState: task.driftState,
          driftReason: task.driftReason ?? null,
          blockedReason: task.blockedReason ?? null,
          unmetDependencies: visibleUnmet,
          links: safeLinks,
          deliverables: task.deliverables,
          executionSummary: safeExecSummary,
          startedAt: task.startedAt ?? null,
          completedAt: task.completedAt ?? null,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          durationMs: computeTaskDurationMs(task, nowMs),
          columnIndex: dagLayers.columnByTaskId.get(task.taskId) ?? 0,
          laneIndex: laneIndexByBotId.get(task.ownerBotId) ?? 0,
          treeRowIndex: dagLayers.treeRowByTaskId.get(task.taskId) ?? 0,
          mountedAgents: Array.from(mountedById.values()),
          sourceThreadId: task.sourceThread?.threadId ?? null,
          linkedThreads: safeLinkedThreads,
          executorKind: task.executorKind,
          ...(task.executorKinds ? { executorKinds: task.executorKinds } : {}),
          executorTargetLabel: task.executorTargetLabel,
          delegationRunCount: task.delegationRunCount,
          latestDelegationVerdict: task.latestDelegationVerdict,
          delegationDepth: task.delegationDepth,
          delegationDepthLimitReached: task.delegationDepthLimitReached,
          reopenCount: task.reopenCount,
          progress: task.progress,
        };
      });

      const rootFlowNode =
        groupFlowNodes.find((n) => n.taskId === safeFlowRootId) ??
        groupFlowNodes.find((n) => n.taskId === rootEntry.requestedId) ??
        groupFlowNodes[0] ??
        null;

      rootTaskIds.push(safeFlowRootId);
      rootGroups.push({
        rootTaskId: safeFlowRootId,
        rootTask: rootFlowNode,
        tasks: groupFlowNodes,
        lanes: groupLanes,
        edges: groupEdges,
      });
      allFlowNodes.push(...groupFlowNodes);
      allIntraEdges.push(...groupEdges);
    }

    // Build cross-root depends_on edges between kept tasks in different root groups
    const crossRootEdges: BotGraphTaskFlowEdge[] = [];
    const seenCrossKeys = new Set<string>();
    for (const task of keptHydrated) {
      const toRoot = safeRootByTaskId.get(task.taskId);
      if (!toRoot) continue;
      for (const depId of task.dependsOn) {
        if (!keptTaskIdSet.has(depId) || depId === task.taskId) continue;
        const fromRoot = safeRootByTaskId.get(depId);
        if (!fromRoot || fromRoot === toRoot) continue;
        const dep = keptById.get(depId)!;
        const edgeKey = `depends_on:${dep.taskId}->${task.taskId}`;
        if (!seenCrossKeys.has(edgeKey)) {
          seenCrossKeys.add(edgeKey);
          crossRootEdges.push({
            edgeKey,
            kind: "depends_on",
            fromTaskId: dep.taskId,
            toTaskId: task.taskId,
            satisfied: dep.status === "done",
            crossBot: dep.ownerBotId !== task.ownerBotId,
          });
        }
      }
    }

    const firstGroup = rootGroups[0] ?? null;
    return {
      hostId: this.getHostId(),
      generatedAt: new Date(nowMs).toISOString(),
      rootTaskId: firstGroup?.rootTaskId ?? primaryRequestedId,
      rootTask: firstGroup?.rootTask ?? null,
      tasks: allFlowNodes,
      edges: [...allIntraEdges, ...crossRootEdges],
      lanes: rootGroups.length <= 1 ? (firstGroup?.lanes ?? []) : allLanes,
      rootTaskIds,
      rootGroups,
      crossRootEdges,
      truncatedTaskCount,
    };
  }
}
