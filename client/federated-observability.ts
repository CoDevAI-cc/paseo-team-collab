import { getPaseoClient } from "@getpaseo/plugin/client";
import {
  escapeCsvCell,
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  resolveEffectiveAgentTitle,
  resolveReaderKey,
  type AuditEvent,
  type AuditRiskCounts,
  type BudgetStatusEntry,
  type CacheWarmthEntry,
  type DailyUsagePoint,
  type HourlyUsagePoint,
  type MemberModelUsage,
  type MemberUsageSummary,
  type ModelUsageDetail,
  type RecentTurnRecord,
  type SidebarBotCatalogEntry,
  type TeamCollabAuditExportInput,
  type TeamCollabAuditQueryInput,
  type TeamCollabTriageMarkReadInput,
  type TeamCollabTriageMarkReadOutput,
  type TeamCollabTriageSnapshotOutput,
  type TeamCollabUsageExportInput,
  type TeamCollabUsageQueryInput,
  type TriageAgentStatus,
  type TriageCounts,
  type TriageItem,
  type TriageStage,
  type UsageEfficiencySummary,
  type UsageExportFormat,
  type UsageExportScope,
  type UsageTotals,
  type WorkspaceBotSummaryBrief,
  type WorkspaceHandoffBrief,
  type WorkspaceInteractionBrief,
  type WorkspaceUsageDetail,
} from "../shared/contracts.js";
import { extractAgentHarnessSnapshot } from "../shared/flow-board-model.js";
import {
  buildTriagePermissionSummary,
  type PermissionRequestLike,
} from "../shared/permission-view.js";
import { compareIsoTimestamps } from "../shared/turn-classifier.js";
import { getTeamCollabHostEntry, type TeamCollabHostEntry } from "./host-registry.js";
import { getDeviceReaderId } from "./web.js";

export type FederatedHostMode = "full" | "basic" | "offline";

export interface FederatedHostStatus {
  hostId: string;
  hostLabel: string;
  mode: FederatedHostMode;
  monitorActive: boolean;
  revision: string | null;
  error: string | null;
}

export interface FederatedTriageItem extends TriageItem {
  hostId: string;
  hostLabel: string;
  basicMode: boolean;
}

export interface FederatedWorkspaceHandoff extends WorkspaceHandoffBrief {
  hostId: string;
  hostLabel: string;
}

export interface FederatedWorkspaceInteraction extends WorkspaceInteractionBrief {
  hostId: string;
  hostLabel: string;
}

export interface FederatedBudgetStatus extends BudgetStatusEntry {
  hostId: string;
  hostLabel: string;
}

export interface FederatedCacheWarmth extends CacheWarmthEntry {
  hostId: string;
  hostLabel: string;
}

export interface FederatedTriageResult {
  items: FederatedTriageItem[];
  handoffs: FederatedWorkspaceHandoff[];
  workspaceInteractions?: FederatedWorkspaceInteraction[];
  cacheWarmth: FederatedCacheWarmth[];
  budgetStatuses: FederatedBudgetStatus[];
  counts: TriageCounts;
  hostStatuses: FederatedHostStatus[];
  degradedHosts: FederatedHostStatus[];
  snapshotsByHost: Map<string, TeamCollabTriageSnapshotOutput>;
  workspaceBotsByHost?: Map<string, Map<string, WorkspaceBotSummaryBrief>>;
  botCatalogByHost?: Map<string, readonly SidebarBotCatalogEntry[]>;
  actorKey?: string;
  readerMemberId?: string | null;
}

export interface FederatedRecentTurnRecord extends RecentTurnRecord {
  hostId: string;
  hostLabel: string;
}

export interface FederatedWorkspaceUsageDetail extends WorkspaceUsageDetail {
  hostId: string;
  hostLabel: string;
}

export interface FederatedUsageResult {
  totals: UsageTotals;
  byMember: MemberUsageSummary[];
  dailySeries: DailyUsagePoint[];
  recentTurns: FederatedRecentTurnRecord[];
  byWorkspace: FederatedWorkspaceUsageDetail[];
  byModel: ModelUsageDetail[];
  hourlySeries?: HourlyUsagePoint[];
  efficiency: UsageEfficiencySummary;
  totalMatchingTurns: number;
  hasMoreTurns: boolean;
  budgetStatuses: FederatedBudgetStatus[];
  hostStatuses: FederatedHostStatus[];
  degradedHosts: FederatedHostStatus[];
}

export interface FederatedAuditEvent extends AuditEvent {
  hostId: string;
  hostLabel: string;
}

export interface FetchFederatedAuditOptions {
  hosts: readonly TeamCollabHostEntry[];
  hostLabels?: ReadonlyMap<string, string>;
  selectedHostId?: string | null;
  query?: Partial<TeamCollabAuditQueryInput>;
}

export interface FederatedAuditResult {
  events: FederatedAuditEvent[];
  totalCount: number;
  hasMore: boolean;
  countsByRisk: AuditRiskCounts;
  hostStatuses: FederatedHostStatus[];
  degradedHosts: FederatedHostStatus[];
}

export interface BasicFallbackHostClient {
  agents?: {
    list?: () => Promise<{
      entries?: ReadonlyArray<
        | {
            agent?: FallbackAgentRecord;
          }
        | FallbackAgentRecord
      >;
    }>;
  };
  workspaces?: {
    list?: (opts?: { page?: { limit: number } }) => Promise<{
      entries?: ReadonlyArray<FallbackWorkspaceRecord>;
    }>;
  };
}

interface FallbackWorkspaceRecord {
  id: string;
  branch?: string | null;
  gitRuntime?: { currentBranch?: string | null } | null;
  directory?: string | null;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  archivingAt?: string | null;
  background?: boolean;
  metadata?: unknown;
}

interface FallbackAgentRecord {
  id: string;
  workspaceId?: string | null;
  parentAgentId?: string | null;
  title?: string | null;
  provider?: string;
  model?: string | null;
  status?: string;
  cwd?: string | null;
  background?: boolean;
  archivedAt?: string | null;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  lastActivityAt?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  activeTurn?: { id?: string | null; turnId?: string | null } | null;
  pendingPermissions?: readonly PermissionRequestLike[] | null;
  metadata?: unknown;
}

export interface FetchFederatedTriageOptions {
  hosts: readonly TeamCollabHostEntry[];
  hostLabels?: ReadonlyMap<string, string>;
  selectedHostId?: string | null;
  memberId?: string | null;
  deviceReaderId?: string | null;
  includeIdle?: boolean;
  workspaceIds?: string[];
  previousByHost?: ReadonlyMap<string, TeamCollabTriageSnapshotOutput>;
  clientResolver?: (hostId: string) => BasicFallbackHostClient | null;
}

export interface FetchFederatedUsageOptions {
  hosts: readonly TeamCollabHostEntry[];
  hostLabels?: ReadonlyMap<string, string>;
  selectedHostId?: string | null;
  query?: Partial<TeamCollabUsageQueryInput>;
}

const UNSUPPORTED_RPC_PATTERNS: readonly RegExp[] = [
  /unknown\s+(?:plugin\s+)?rpc/i,
  /rpc\s+not\s+found/i,
  /no\s+handler/i,
  /not\s+registered/i,
  /unhandled\s+(?:rpc|method)/i,
  /method\s+not\s+found/i,
  /unsupported\s+(?:rpc|method)/i,
  /team_collab\.triage\.snapshot\.request/i,
  /team_collab\.handoff\./i,
  /team_collab\.audit\./i,
];

export function isUnsupportedRpcError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!message) {
    return false;
  }
  return UNSUPPORTED_RPC_PATTERNS.some((re) => re.test(message));
}

function emptyTriageCounts(): TriageCounts {
  return {
    permission: 0,
    question: 0,
    error: 0,
    liveIssue: 0,
    handoff: 0,
    unread: 0,
    running: 0,
    delegatedRunning: 0,
    totalActionable: 0,
  };
}

function emptyUsageTotals(): UsageTotals {
  return {
    turns: 0,
    completedTurns: 0,
    failedTurns: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
    durationMs: 0,
    commitCount: 0,
  };
}

function roundUsd(val: number): number {
  if (!Number.isFinite(val) || val <= 0) {
    return 0;
  }
  return Number(val.toFixed(8));
}

function readFallbackHarnessSnapshot(metadata: unknown): {
  role: string;
  phase: string | null;
  currentTier: string | null;
} | null {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const raw = (metadata as Record<string, unknown>).agentHarness;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      const role = typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : null;
      if (role) {
        return {
          role,
          phase: typeof rec.phase === "string" && rec.phase.trim() ? rec.phase.trim() : null,
          currentTier:
            typeof rec.currentTier === "string" && rec.currentTier.trim()
              ? rec.currentTier.trim()
              : null,
        };
      }
    }
  }
  return extractAgentHarnessSnapshot(metadata);
}

function normalizeAgentStatus(raw: string | undefined): TriageAgentStatus {
  if (
    raw === "initializing" ||
    raw === "idle" ||
    raw === "running" ||
    raw === "error" ||
    raw === "closed"
  ) {
    return raw;
  }
  return "idle";
}

function normalizeAttentionReason(
  raw: string | null | undefined,
): "finished" | "error" | "permission" | null {
  if (raw === "finished" || raw === "error" || raw === "permission") {
    return raw;
  }
  return null;
}

function priorityForStage(stage: TriageStage): number {
  switch (stage) {
    case "permission":
      return 10;
    case "question":
      return 20;
    case "handoff":
      return 25;
    case "error":
      return 30;
    case "live_issue":
      return 40;
    case "unread":
      return 50;
    case "delegated_running":
      return 55;
    case "running":
      return 60;
    case "idle":
      return 70;
  }
}

function resolveTargetHosts(
  hosts: readonly TeamCollabHostEntry[],
  selectedHostId: string | null | undefined,
): TeamCollabHostEntry[] {
  const deduped = new Map<string, TeamCollabHostEntry>();
  const anonymous: TeamCollabHostEntry[] = [];

  for (const entry of hosts) {
    if (entry.hostId) {
      deduped.set(entry.hostId, entry);
    } else {
      anonymous.push(entry);
    }
  }

  const list = deduped.size > 0 ? Array.from(deduped.values()) : anonymous;
  const trimmedSelected = selectedHostId?.trim();
  if (!trimmedSelected || trimmedSelected === "__all__") {
    return list;
  }
  return list.filter((h) => h.hostId === trimmedSelected);
}

function defaultClientResolver(hostId: string): BasicFallbackHostClient | null {
  try {
    return getPaseoClient(hostId) as unknown as BasicFallbackHostClient;
  } catch {
    return null;
  }
}

function addStageToCounts(counts: TriageCounts, stage: TriageStage): void {
  if (stage === "permission") {
    counts.permission += 1;
    counts.totalActionable += 1;
  } else if (stage === "question") {
    counts.question += 1;
    counts.totalActionable += 1;
  } else if (stage === "handoff") {
    counts.handoff = (counts.handoff ?? 0) + 1;
    counts.totalActionable += 1;
  } else if (stage === "error") {
    counts.error += 1;
    counts.totalActionable += 1;
  } else if (stage === "live_issue") {
    counts.liveIssue += 1;
    counts.totalActionable += 1;
  } else if (stage === "unread") {
    counts.unread += 1;
    counts.totalActionable += 1;
  } else if (stage === "delegated_running") {
    counts.delegatedRunning += 1;
  } else if (stage === "running") {
    counts.running += 1;
  }
}

async function buildBasicFallbackForHost(params: {
  entry: TeamCollabHostEntry;
  hostId: string;
  hostLabel: string;
  includeIdle: boolean;
  workspaceIds?: string[];
  clientResolver: (hostId: string) => BasicFallbackHostClient | null;
}): Promise<{
  items: FederatedTriageItem[];
  handoffs: FederatedWorkspaceHandoff[];
  workspaceInteractions: FederatedWorkspaceInteraction[];
  budgetStatuses: FederatedBudgetStatus[];
  counts: TriageCounts;
}> {
  const { entry, hostId, hostLabel, includeIdle, workspaceIds, clientResolver } = params;
  const counts = emptyTriageCounts();
  const items: FederatedTriageItem[] = [];
  const filterWsSet = workspaceIds && workspaceIds.length > 0 ? new Set(workspaceIds) : null;

  // Fallback handoffs, interactions & budget statuses from latest sidebar snapshot if available
  const handoffs: FederatedWorkspaceHandoff[] = (entry.latestSnapshot?.handoffs ?? [])
    .filter((h) => !filterWsSet || filterWsSet.has(h.workspaceId))
    .map((h) => ({ ...h, hostId, hostLabel }));

  const workspaceInteractions: FederatedWorkspaceInteraction[] = (
    entry.latestSnapshot?.workspaceInteractions ?? []
  )
    .filter((item) => !filterWsSet || filterWsSet.has(item.workspaceId))
    .map((item) => ({ ...item, hostId, hostLabel }));

  const budgetStatuses: FederatedBudgetStatus[] = (entry.latestSnapshot?.budgetStatuses ?? []).map(
    (b) => ({ ...b, hostId, hostLabel }),
  );

  const client = clientResolver(hostId);
  if (!client?.agents?.list) {
    return { items, handoffs, workspaceInteractions, budgetStatuses, counts };
  }

  const [agentsRes, wsRes] = await Promise.all([
    client.agents.list().catch(() => ({ entries: [] })),
    client.workspaces?.list
      ? client.workspaces.list({ page: { limit: 200 } }).catch(() => ({ entries: [] }))
      : Promise.resolve({ entries: [] }),
  ]);

  const wsById = new Map<string, FallbackWorkspaceRecord>();
  for (const ws of wsRes.entries ?? []) {
    if (ws && typeof ws.id === "string" && !ws.archivingAt && !isInternalBotWorkspaceRecord(ws)) {
      wsById.set(ws.id, ws);
    }
  }

  const rawAgents: FallbackAgentRecord[] = [];
  for (const raw of agentsRes.entries ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const ag = "agent" in raw && raw.agent ? raw.agent : (raw as FallbackAgentRecord);
    if (!ag || typeof ag.id !== "string" || ag.archivedAt || isInternalBotAgentRecord(ag)) {
      continue;
    }
    rawAgents.push(ag);
  }

  const activeChildCounts = new Map<string, number>();
  for (const ag of rawAgents) {
    if (!ag.parentAgentId) continue;
    const childActive =
      ag.status === "running" ||
      ag.status === "initializing" ||
      (Array.isArray(ag.pendingPermissions) && ag.pendingPermissions.length > 0);
    if (childActive) {
      activeChildCounts.set(ag.parentAgentId, (activeChildCounts.get(ag.parentAgentId) ?? 0) + 1);
    }
  }

  for (const ag of rawAgents) {
    if (filterWsSet && (!ag.workspaceId || !filterWsSet.has(ag.workspaceId))) {
      continue;
    }
    const ws = ag.workspaceId ? (wsById.get(ag.workspaceId) ?? null) : null;
    const status = normalizeAgentStatus(ag.status);
    const attentionReason = normalizeAttentionReason(ag.attentionReason);
    const activeChildCount = activeChildCounts.get(ag.id) ?? 0;

    const pendingPermissions = Array.isArray(ag.pendingPermissions)
      ? ag.pendingPermissions.map((req) => buildTriagePermissionSummary(req))
      : [];
    const hasQuestionPerm = pendingPermissions.some((p) => p.kind === "question");
    const hasOtherPerm = pendingPermissions.some((p) => p.kind !== "question");

    let stage: TriageStage = "idle";
    if (hasOtherPerm || attentionReason === "permission") {
      stage = "permission";
    } else if (hasQuestionPerm) {
      stage = "question";
    } else if (status === "error" || attentionReason === "error") {
      stage = "error";
    } else if (status === "running" || status === "initializing") {
      stage = "running";
    } else if (status === "idle" && activeChildCount > 0) {
      stage = "delegated_running";
    } else if (ag.requiresAttention === true) {
      stage = "unread";
    }

    addStageToCounts(counts, stage);
    if (stage === "idle" && !includeIdle) {
      continue;
    }

    const owner =
      parseWorkspaceOwnerMetadata(ws?.metadata) ?? parseWorkspaceOwnerMetadata(ag.metadata);
    const pendingTeam = parseWorkspacePendingTeamMetadata(ws?.metadata);
    const harness = readFallbackHarnessSnapshot(ag.metadata);
    const branch = ws?.gitRuntime?.currentBranch ?? ws?.branch ?? null;

    items.push({
      hostId,
      hostLabel,
      basicMode: true,
      agentId: ag.id,
      workspaceId: ag.workspaceId ?? null,
      parentAgentId: ag.parentAgentId ?? null,
      isSubagent: Boolean(ag.parentAgentId),
      activeChildCount,
      title: resolveEffectiveAgentTitle(ag.title, ag.metadata),
      provider: ag.provider ?? "unknown",
      model: ag.model ?? null,
      branch,
      status,
      owner,
      pendingTeam,
      stage,
      priority: priorityForStage(stage),
      attentionReason,
      requiresAttention: Boolean(ag.requiresAttention),
      stopKind: null,
      asksUser: false,
      nudgeKind: null,
      nudgeQuote: null,
      quotaResetAt: null,
      liveIssue: null,
      todoProgress: null,
      pendingPermissions,
      promptPreview: null,
      resultSummary: null,
      changedFiles: null,
      toolCallCount: 0,
      prUrl: null,
      cacheWarmth: null,
      lastActivityAt: ag.lastActivityAt ?? ag.updatedAt ?? null,
      lastTurnEndedAt: null,
      lastUserMessageAt: ag.lastUserMessageAt ?? null,
      activeTurnId: ag.activeTurn?.turnId ?? ag.activeTurn?.id ?? null,
      isRead: false,
      isSnoozed: false,
      snoozeUntil: null,
      acknowledgedIssueKey: null,
      handoffId: pendingTeam?.handoffId ?? null,
      handoffStatus: pendingTeam?.status ?? null,
      agentHarnessRole: harness?.role ?? null,
      agentHarnessPhase: harness?.phase ?? null,
      agentHarnessTier: harness?.currentTier ?? null,
    });
  }

  return { items, handoffs, workspaceInteractions, budgetStatuses, counts };
}

export async function fetchFederatedTriageSnapshot(
  options: FetchFederatedTriageOptions,
): Promise<FederatedTriageResult> {
  const targets = resolveTargetHosts(options.hosts, options.selectedHostId);
  const deviceReaderId = options.deviceReaderId ?? getDeviceReaderId();
  const memberId = options.memberId ?? null;
  const readerKey = resolveReaderKey({ memberId, deviceReaderId });
  const includeIdle = options.includeIdle ?? false;
  const clientResolver = options.clientResolver ?? defaultClientResolver;

  const allItems: FederatedTriageItem[] = [];
  const allHandoffs: FederatedWorkspaceHandoff[] = [];
  const allWorkspaceInteractions: FederatedWorkspaceInteraction[] = [];
  const allCacheWarmth: FederatedCacheWarmth[] = [];
  const allBudgetStatuses: FederatedBudgetStatus[] = [];
  const hostStatuses: FederatedHostStatus[] = [];
  const degradedHosts: FederatedHostStatus[] = [];
  const snapshotsByHost = new Map<string, TeamCollabTriageSnapshotOutput>();
  const workspaceBotsByHost = new Map<string, Map<string, WorkspaceBotSummaryBrief>>();
  const botCatalogByHost = new Map<string, readonly SidebarBotCatalogEntry[]>();
  const currentActorKey = (memberId ?? "").trim().toLowerCase();
  const totals = emptyTriageCounts();

  const tasks = targets.map(async (entry, idx) => {
    const fallbackHostId = entry.hostId ?? `host_${idx}`;
    const hostLabel = options.hostLabels?.get(fallbackHostId) ?? fallbackHostId;

    if (!entry.fetchTriageSnapshot) {
      const basic = await buildBasicFallbackForHost({
        entry,
        hostId: fallbackHostId,
        hostLabel,
        includeIdle,
        workspaceIds: options.workspaceIds,
        clientResolver,
      });
      return {
        status: {
          hostId: fallbackHostId,
          hostLabel,
          mode: "basic" as const,
          monitorActive: false,
          revision: null,
          error: null,
        },
        items: basic.items,
        handoffs: basic.handoffs,
        workspaceInteractions: basic.workspaceInteractions,
        cacheWarmth: [] as FederatedCacheWarmth[],
        budgetStatuses: basic.budgetStatuses,
        counts: basic.counts,
        snapshot: null as TeamCollabTriageSnapshotOutput | null,
      };
    }

    const previousSnap = options.previousByHost?.get(fallbackHostId) ?? null;
    const canUseSinceRevision =
      previousSnap !== null &&
      previousSnap.readerKey === readerKey &&
      (!options.workspaceIds || options.workspaceIds.length === 0);

    try {
      const rawSnap = await entry.fetchTriageSnapshot({
        readerKey,
        memberId,
        deviceReaderId,
        sinceRevision: canUseSinceRevision ? previousSnap.revision : undefined,
        workspaceIds: options.workspaceIds,
        includeIdle,
      });

      const resolvedHostId = rawSnap.hostId || fallbackHostId;
      const resolvedLabel = options.hostLabels?.get(resolvedHostId) ?? resolvedHostId;
      const effectiveSnap =
        rawSnap.unchanged && canUseSinceRevision && previousSnap
          ? {
              ...previousSnap,
              revision: rawSnap.revision,
              generatedAt: rawSnap.generatedAt,
              monitorActive: rawSnap.monitorActive,
            }
          : rawSnap;

      return {
        status: {
          hostId: resolvedHostId,
          hostLabel: resolvedLabel,
          mode: "full" as const,
          monitorActive: effectiveSnap.monitorActive,
          revision: effectiveSnap.revision,
          error: null,
        },
        items: effectiveSnap.items.map((item) => ({
          ...item,
          hostId: resolvedHostId,
          hostLabel: resolvedLabel,
          basicMode: false,
        })),
        handoffs: effectiveSnap.handoffs.map((h) => ({
          ...h,
          hostId: resolvedHostId,
          hostLabel: resolvedLabel,
        })),
        workspaceInteractions: (effectiveSnap.workspaceInteractions ?? []).map((item) => ({
          ...item,
          hostId: resolvedHostId,
          hostLabel: resolvedLabel,
        })),
        cacheWarmth: effectiveSnap.cacheWarmth.map((c) => ({
          ...c,
          hostId: resolvedHostId,
          hostLabel: resolvedLabel,
        })),
        budgetStatuses: effectiveSnap.budgetStatuses.map((b) => ({
          ...b,
          hostId: resolvedHostId,
          hostLabel: resolvedLabel,
        })),
        counts: effectiveSnap.counts,
        snapshot: effectiveSnap,
      };
    } catch (error) {
      if (isUnsupportedRpcError(error)) {
        const basic = await buildBasicFallbackForHost({
          entry,
          hostId: fallbackHostId,
          hostLabel,
          includeIdle,
          workspaceIds: options.workspaceIds,
          clientResolver,
        });
        return {
          status: {
            hostId: fallbackHostId,
            hostLabel,
            mode: "basic" as const,
            monitorActive: false,
            revision: null,
            error: null,
          },
          items: basic.items,
          handoffs: basic.handoffs,
          workspaceInteractions: basic.workspaceInteractions,
          cacheWarmth: [] as FederatedCacheWarmth[],
          budgetStatuses: basic.budgetStatuses,
          counts: basic.counts,
          snapshot: null as TeamCollabTriageSnapshotOutput | null,
        };
      }

      const message = error instanceof Error ? error.message : String(error);
      return {
        status: {
          hostId: fallbackHostId,
          hostLabel,
          mode: "offline" as const,
          monitorActive: false,
          revision: null,
          error: message,
        },
        items: [] as FederatedTriageItem[],
        handoffs: [] as FederatedWorkspaceHandoff[],
        workspaceInteractions: [] as FederatedWorkspaceInteraction[],
        cacheWarmth: [] as FederatedCacheWarmth[],
        budgetStatuses: [] as FederatedBudgetStatus[],
        counts: emptyTriageCounts(),
        snapshot: null as TeamCollabTriageSnapshotOutput | null,
      };
    }
  });

  const settled = await Promise.all(tasks);

  for (const res of settled) {
    hostStatuses.push(res.status);
    if (res.status.mode !== "full") {
      degradedHosts.push(res.status);
    }
    if (res.snapshot) {
      snapshotsByHost.set(res.status.hostId, res.snapshot);
      if (res.snapshot.workspaceBots !== undefined) {
        workspaceBotsByHost.set(
          res.status.hostId,
          new Map(res.snapshot.workspaceBots.map((b) => [b.workspaceId, b])),
        );
      }
      if (res.snapshot.botCatalog !== undefined) {
        botCatalogByHost.set(res.status.hostId, res.snapshot.botCatalog);
      }
    }
    allItems.push(...res.items);
    allHandoffs.push(...res.handoffs);
    allWorkspaceInteractions.push(...res.workspaceInteractions);
    allCacheWarmth.push(...res.cacheWarmth);
    allBudgetStatuses.push(...res.budgetStatuses);

    totals.permission += res.counts.permission;
    totals.question += res.counts.question;
    totals.error += res.counts.error;
    totals.liveIssue += res.counts.liveIssue;
    totals.handoff = (totals.handoff ?? 0) + (res.counts.handoff ?? 0);
    totals.unread += res.counts.unread;
    totals.running += res.counts.running;
    totals.delegatedRunning += res.counts.delegatedRunning;
    totals.totalActionable += res.counts.totalActionable;
  }

  allItems.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    const aTime = a.lastActivityAt ?? a.lastTurnEndedAt ?? null;
    const bTime = b.lastActivityAt ?? b.lastTurnEndedAt ?? null;
    const timeDiff = compareIsoTimestamps(bTime, aTime);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    if (a.hostId !== b.hostId) {
      return a.hostId.localeCompare(b.hostId);
    }
    return a.agentId.localeCompare(b.agentId);
  });

  allBudgetStatuses.sort((a, b) => b.ratio - a.ratio || a.scopeId.localeCompare(b.scopeId));

  return {
    items: allItems,
    handoffs: allHandoffs,
    workspaceInteractions: allWorkspaceInteractions,
    cacheWarmth: allCacheWarmth,
    budgetStatuses: allBudgetStatuses,
    counts: totals,
    hostStatuses,
    degradedHosts,
    snapshotsByHost,
    workspaceBotsByHost,
    botCatalogByHost,
    actorKey: currentActorKey,
    readerMemberId: currentActorKey || null,
  };
}

export async function markFederatedTriageRead(params: {
  hostId: string;
  input: TeamCollabTriageMarkReadInput;
  hostEntry?: TeamCollabHostEntry | null;
}): Promise<TeamCollabTriageMarkReadOutput> {
  const entry = params.hostEntry ?? getTeamCollabHostEntry(params.hostId);
  if (!entry?.markTriageRead) {
    throw new Error(`Host ${params.hostId} does not support triage read receipts`);
  }
  return entry.markTriageRead(params.input);
}

export async function fetchFederatedUsageLedger(
  options: FetchFederatedUsageOptions,
): Promise<FederatedUsageResult> {
  const targets = resolveTargetHosts(options.hosts, options.selectedHostId);
  const limitTurns = options.query?.limitTurns ?? 60;

  const totals = emptyUsageTotals();
  const memberMap = new Map<
    string,
    {
      summary: MemberUsageSummary;
      models: Map<string, MemberModelUsage>;
    }
  >();
  const dailyMap = new Map<string, DailyUsagePoint>();
  const workspaceMap = new Map<string, FederatedWorkspaceUsageDetail>();
  const modelMap = new Map<string, ModelUsageDetail>();
  let hourlyBuckets: HourlyUsagePoint[] | null = null;
  const efficiency: UsageEfficiencySummary = {
    failedCostUsd: 0,
    failedTurns: 0,
    canceledTurns: 0,
    zeroChangeHighCostTurns: 0,
    zeroChangeCostUsd: 0,
    cacheEligibleInputTokens: 0,
    cachedInputTokens: 0,
    cacheHitRatePct: 0,
  };
  let totalMatchingTurns = 0;
  let anyHostHasMore = false;
  const recentTurns: FederatedRecentTurnRecord[] = [];
  const budgetStatuses: FederatedBudgetStatus[] = [];
  const hostStatuses: FederatedHostStatus[] = [];
  const degradedHosts: FederatedHostStatus[] = [];

  const tasks = targets.map(async (entry, idx) => {
    const hostId = entry.hostId ?? `host_${idx}`;
    const hostLabel = options.hostLabels?.get(hostId) ?? hostId;

    if (!entry.fetchUsageLedger) {
      return {
        status: {
          hostId,
          hostLabel,
          mode: "basic" as const,
          monitorActive: false,
          revision: null,
          error: "Usage ledger RPC unavailable on host",
        },
        data: null,
      };
    }

    try {
      const data = await entry.fetchUsageLedger({
        ...options.query,
        offsetTurns: 0,
        limitTurns,
      });
      return {
        status: {
          hostId,
          hostLabel,
          mode: "full" as const,
          monitorActive: false,
          revision: null,
          error: null,
        },
        data,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        status: {
          hostId,
          hostLabel,
          mode: isUnsupportedRpcError(error) ? ("basic" as const) : ("offline" as const),
          monitorActive: false,
          revision: null,
          error: msg,
        },
        data: null,
      };
    }
  });

  const settled = await Promise.all(tasks);

  for (const res of settled) {
    hostStatuses.push(res.status);
    if (!res.data) {
      degradedHosts.push(res.status);
      continue;
    }

    const { hostId, hostLabel } = res.status;
    const { data } = res;

    totals.turns += data.totals.turns;
    totals.completedTurns += data.totals.completedTurns;
    totals.failedTurns += data.totals.failedTurns;
    totals.inputTokens += data.totals.inputTokens;
    totals.cachedInputTokens += data.totals.cachedInputTokens;
    totals.outputTokens += data.totals.outputTokens;
    totals.totalCostUsd = roundUsd(totals.totalCostUsd + data.totals.totalCostUsd);
    totals.durationMs += data.totals.durationMs;
    totals.commitCount += data.totals.commitCount;

    for (const row of data.byMember) {
      let bucket = memberMap.get(row.ownerId);
      if (!bucket) {
        bucket = {
          summary: {
            ownerId: row.ownerId,
            ownerName: row.ownerName,
            ownerEmail: row.ownerEmail,
            kind: row.kind,
            turns: 0,
            completedTurns: 0,
            failedTurns: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0,
            durationMs: 0,
            commitCount: 0,
            models: [],
          },
          models: new Map(),
        };
        memberMap.set(row.ownerId, bucket);
      }

      if (!bucket.summary.ownerName && row.ownerName) {
        bucket.summary.ownerName = row.ownerName;
      }
      if (!bucket.summary.ownerEmail && row.ownerEmail) {
        bucket.summary.ownerEmail = row.ownerEmail;
      }
      bucket.summary.turns += row.turns;
      bucket.summary.completedTurns += row.completedTurns;
      bucket.summary.failedTurns += row.failedTurns;
      bucket.summary.inputTokens += row.inputTokens;
      bucket.summary.cachedInputTokens += row.cachedInputTokens;
      bucket.summary.outputTokens += row.outputTokens;
      bucket.summary.totalCostUsd = roundUsd(bucket.summary.totalCostUsd + row.totalCostUsd);
      bucket.summary.durationMs += row.durationMs;
      bucket.summary.commitCount += row.commitCount;

      for (const m of row.models) {
        const modelKey = `${m.provider}\u0000${m.model}`;
        const existingModel = bucket.models.get(modelKey);
        if (!existingModel) {
          bucket.models.set(modelKey, { ...m });
        } else {
          existingModel.turns += m.turns;
          existingModel.inputTokens += m.inputTokens;
          existingModel.cachedInputTokens += m.cachedInputTokens;
          existingModel.outputTokens += m.outputTokens;
          existingModel.totalCostUsd = roundUsd(existingModel.totalCostUsd + m.totalCostUsd);
        }
      }
    }

    for (const pt of data.dailySeries) {
      const key = `${pt.date}\u0000${pt.ownerId}`;
      const existing = dailyMap.get(key);
      if (!existing) {
        dailyMap.set(key, { ...pt });
      } else {
        existing.turns += pt.turns;
        existing.completedTurns += pt.completedTurns;
        existing.failedTurns += pt.failedTurns;
        existing.inputTokens += pt.inputTokens;
        existing.cachedInputTokens += pt.cachedInputTokens;
        existing.outputTokens += pt.outputTokens;
        existing.totalCostUsd = roundUsd(existing.totalCostUsd + pt.totalCostUsd);
        existing.durationMs += pt.durationMs;
      }
    }

    for (const ws of data.byWorkspace ?? []) {
      const wsKey = `${hostId}\u0000${ws.workspaceId}`;
      const existing = workspaceMap.get(wsKey);
      if (!existing) {
        workspaceMap.set(wsKey, { ...ws, hostId, hostLabel });
      } else {
        existing.turns += ws.turns;
        existing.completedTurns += ws.completedTurns;
        existing.failedTurns += ws.failedTurns;
        existing.inputTokens += ws.inputTokens;
        existing.cachedInputTokens += ws.cachedInputTokens;
        existing.outputTokens += ws.outputTokens;
        existing.totalCostUsd = roundUsd(existing.totalCostUsd + ws.totalCostUsd);
        existing.durationMs += ws.durationMs;
        existing.zeroChangeTurns += ws.zeroChangeTurns;
      }
    }

    if (data.byModel && data.byModel.length > 0) {
      for (const gm of data.byModel) {
        const gmKey = `${gm.provider}\u0000${gm.model}`;
        const existing = modelMap.get(gmKey);
        if (!existing) {
          modelMap.set(gmKey, { ...gm });
        } else {
          existing.turns += gm.turns;
          existing.completedTurns += gm.completedTurns;
          existing.failedTurns += gm.failedTurns;
          existing.inputTokens += gm.inputTokens;
          existing.cachedInputTokens += gm.cachedInputTokens;
          existing.outputTokens += gm.outputTokens;
          existing.totalCostUsd = roundUsd(existing.totalCostUsd + gm.totalCostUsd);
          existing.durationMs += gm.durationMs;
        }
      }
    } else {
      for (const row of data.byMember) {
        for (const m of row.models) {
          const gmKey = `${m.provider}\u0000${m.model}`;
          const existing = modelMap.get(gmKey);
          if (!existing) {
            modelMap.set(gmKey, {
              provider: m.provider,
              model: m.model,
              turns: m.turns,
              completedTurns: m.turns,
              failedTurns: 0,
              inputTokens: m.inputTokens,
              cachedInputTokens: m.cachedInputTokens,
              outputTokens: m.outputTokens,
              totalCostUsd: m.totalCostUsd,
              durationMs: 0,
            });
          } else {
            existing.turns += m.turns;
            existing.completedTurns += m.turns;
            existing.inputTokens += m.inputTokens;
            existing.cachedInputTokens += m.cachedInputTokens;
            existing.outputTokens += m.outputTokens;
            existing.totalCostUsd = roundUsd(existing.totalCostUsd + m.totalCostUsd);
          }
        }
      }
    }

    if (data.hourlySeries && data.hourlySeries.length > 0) {
      if (!hourlyBuckets) {
        hourlyBuckets = Array.from({ length: 24 }, (_, hour) => ({
          hour,
          turns: 0,
          completedTurns: 0,
          failedTurns: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalCostUsd: 0,
          durationMs: 0,
        }));
      }
      for (const pt of data.hourlySeries) {
        const target = hourlyBuckets[pt.hour];
        if (!target) continue;
        target.turns += pt.turns;
        target.completedTurns += pt.completedTurns;
        target.failedTurns += pt.failedTurns;
        target.inputTokens += pt.inputTokens;
        target.cachedInputTokens += pt.cachedInputTokens;
        target.outputTokens += pt.outputTokens;
        target.totalCostUsd = roundUsd(target.totalCostUsd + pt.totalCostUsd);
        target.durationMs += pt.durationMs;
      }
    }

    if (data.efficiency) {
      efficiency.failedCostUsd = roundUsd(efficiency.failedCostUsd + data.efficiency.failedCostUsd);
      efficiency.failedTurns += data.efficiency.failedTurns;
      efficiency.canceledTurns += data.efficiency.canceledTurns;
      efficiency.zeroChangeHighCostTurns += data.efficiency.zeroChangeHighCostTurns;
      efficiency.zeroChangeCostUsd = roundUsd(
        efficiency.zeroChangeCostUsd + data.efficiency.zeroChangeCostUsd,
      );
      efficiency.cacheEligibleInputTokens += data.efficiency.cacheEligibleInputTokens;
      efficiency.cachedInputTokens += data.efficiency.cachedInputTokens;
    } else {
      efficiency.failedTurns += data.totals.failedTurns;
      efficiency.cacheEligibleInputTokens +=
        data.totals.inputTokens + data.totals.cachedInputTokens;
      efficiency.cachedInputTokens += data.totals.cachedInputTokens;
    }

    totalMatchingTurns += data.totalMatchingTurns ?? data.recentTurns.length;
    if (data.hasMoreTurns) {
      anyHostHasMore = true;
    }

    for (const turn of data.recentTurns) {
      recentTurns.push({
        ...turn,
        hostId,
        hostLabel,
      });
    }

    for (const budget of data.budgetStatuses ?? []) {
      budgetStatuses.push({
        ...budget,
        hostId,
        hostLabel,
      });
    }
  }

  efficiency.cacheHitRatePct =
    efficiency.cacheEligibleInputTokens > 0
      ? Math.round((efficiency.cachedInputTokens / efficiency.cacheEligibleInputTokens) * 1000) / 10
      : 0;

  const byMember: MemberUsageSummary[] = Array.from(memberMap.values()).map(
    ({ summary, models }) => ({
      ...summary,
      models: Array.from(models.values()).sort(
        (a, b) => b.totalCostUsd - a.totalCostUsd || b.turns - a.turns,
      ),
    }),
  );

  byMember.sort((a, b) => {
    if (b.totalCostUsd !== a.totalCostUsd) {
      return b.totalCostUsd - a.totalCostUsd;
    }
    if (b.turns !== a.turns) {
      return b.turns - a.turns;
    }
    return a.ownerId.localeCompare(b.ownerId);
  });

  const byWorkspace = Array.from(workspaceMap.values()).sort(
    (a, b) =>
      b.totalCostUsd - a.totalCostUsd ||
      b.turns - a.turns ||
      a.workspaceId.localeCompare(b.workspaceId),
  );
  const byModel = Array.from(modelMap.values()).sort(
    (a, b) =>
      b.totalCostUsd - a.totalCostUsd || b.turns - a.turns || a.model.localeCompare(b.model),
  );

  const dailySeries = Array.from(dailyMap.values()).sort(
    (a, b) => a.date.localeCompare(b.date) || a.ownerId.localeCompare(b.ownerId),
  );

  recentTurns.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const cappedRecentTurns = recentTurns.slice(0, limitTurns);
  const hasMoreTurns = anyHostHasMore || recentTurns.length > limitTurns;

  budgetStatuses.sort((a, b) => b.ratio - a.ratio || a.scopeId.localeCompare(b.scopeId));

  return {
    totals,
    byMember,
    dailySeries,
    recentTurns: cappedRecentTurns,
    byWorkspace,
    byModel,
    ...(hourlyBuckets ? { hourlySeries: hourlyBuckets } : {}),
    efficiency,
    totalMatchingTurns: Math.max(totalMatchingTurns, recentTurns.length),
    hasMoreTurns,
    budgetStatuses,
    hostStatuses,
    degradedHosts,
  };
}

export function formatFederatedUsageExport(
  usage: Pick<FederatedUsageResult, "totals" | "byMember" | "recentTurns" | "hostStatuses"> &
    Partial<FederatedUsageResult>,
  format: UsageExportFormat,
): { content: string; rowCount: number } {
  if (format === "json") {
    return {
      content: JSON.stringify(
        {
          totals: usage.totals,
          byMember: usage.byMember,
          recentTurns: usage.recentTurns,
          hostStatuses: usage.hostStatuses,
        },
        null,
        2,
      ),
      rowCount: usage.recentTurns.length,
    };
  }

  const header = [
    "hostId",
    "timestamp",
    "ownerId",
    "ownerName",
    "workspaceId",
    "branch",
    "provider",
    "model",
    "outcome",
    "stopKind",
    "inputTokens",
    "cachedInputTokens",
    "outputTokens",
    "costUsd",
    "durationMs",
    "prUrl",
    "promptPreview",
    "resultSummary",
  ].join(",");

  const lines = [header];
  for (const row of usage.recentTurns) {
    lines.push(
      [
        row.hostId,
        row.timestamp,
        row.ownerId,
        row.ownerName,
        row.workspaceId ?? "",
        row.branch ?? "",
        row.provider,
        row.model ?? "",
        row.outcome,
        row.stopKind ?? "",
        row.inputTokens,
        row.cachedInputTokens,
        row.outputTokens,
        row.costUsd,
        row.durationMs,
        row.prUrl ?? "",
        row.promptPreview ?? "",
        row.resultSummary ?? "",
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return {
    content: lines.join("\n"),
    rowCount: usage.recentTurns.length,
  };
}

const FEDERATED_EXPORT_LIMIT = 10_000;

export async function exportFederatedUsageLedger(options: {
  hosts: readonly TeamCollabHostEntry[];
  hostLabels?: ReadonlyMap<string, string>;
  selectedHostId?: string | null;
  query: Partial<TeamCollabUsageExportInput>;
  scope: UsageExportScope;
  format: UsageExportFormat;
}): Promise<{ content: string; rowCount: number; truncated: boolean }> {
  const targets = resolveTargetHosts(options.hosts, options.selectedHostId);
  if (targets.length === 1 && targets[0].exportUsageLedger) {
    const res = await targets[0].exportUsageLedger({
      ...options.query,
      scope: options.scope,
      format: options.format,
      limitRows: FEDERATED_EXPORT_LIMIT,
    });
    return {
      content: res.content,
      rowCount: res.rowCount,
      truncated: Boolean(res.truncated),
    };
  }

  const settled = await Promise.all(
    targets.map(async (entry, idx) => {
      const hostId = entry.hostId ?? `host_${idx}`;
      const hostLabel = options.hostLabels?.get(hostId) ?? hostId;
      if (!entry.exportUsageLedger) return null;
      try {
        const res = await entry.exportUsageLedger({
          ...options.query,
          scope: options.scope,
          format: "json",
          limitRows: FEDERATED_EXPORT_LIMIT,
        });
        const parsed = JSON.parse(res.content) as {
          truncated?: boolean;
          dailyRollups?: Array<{
            date: string;
            ownerId: string;
            ownerName: string;
            ownerEmail?: string;
            kind?: string;
            provider: string;
            model: string;
            turns: number;
            completedTurns: number;
            failedTurns: number;
            inputTokens: number;
            cachedInputTokens: number;
            outputTokens: number;
            costUsd: number;
            durationMs: number;
          }>;
          turns?: RecentTurnRecord[];
          recentTurns?: RecentTurnRecord[];
        };
        return { hostId, hostLabel, parsed };
      } catch {
        return null;
      }
    }),
  );

  let anyTruncated = false;
  if (options.scope === "turns") {
    const rows: FederatedRecentTurnRecord[] = [];
    for (const item of settled) {
      if (!item) continue;
      if (item.parsed.truncated) anyTruncated = true;
      const list = item.parsed.turns ?? item.parsed.recentTurns ?? [];
      for (const r of list) {
        rows.push({ ...r, hostId: item.hostId, hostLabel: item.hostLabel });
      }
    }
    rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    const capped = rows.slice(0, FEDERATED_EXPORT_LIMIT);
    const truncated = anyTruncated || rows.length > capped.length;

    if (options.format === "json") {
      return {
        content: `${JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            scope: "turns",
            truncated,
            turns: capped,
          },
          null,
          2,
        )}\n`,
        rowCount: capped.length,
        truncated,
      };
    }

    const headers = [
      "host_id",
      "timestamp",
      "owner_id",
      "owner_name",
      "workspace_id",
      "branch",
      "agent_id",
      "provider",
      "model",
      "outcome",
      "stop_kind",
      "input_tokens",
      "cached_input_tokens",
      "output_tokens",
      "cost_usd",
      "duration_ms",
      "tool_call_count",
      "pr_url",
      "prompt_preview",
      "result_summary",
    ];
    const lines = [headers.join(",")];
    for (const r of capped) {
      lines.push(
        [
          r.hostId,
          r.timestamp,
          r.ownerId,
          r.ownerName,
          r.workspaceId ?? "",
          r.branch ?? "",
          r.agentId,
          r.provider,
          r.model ?? "",
          r.outcome,
          r.stopKind ?? "",
          r.inputTokens,
          r.cachedInputTokens,
          r.outputTokens,
          r.costUsd,
          r.durationMs,
          r.toolCallCount ?? 0,
          r.prUrl ?? "",
          r.promptPreview ?? "",
          r.resultSummary ?? "",
        ]
          .map(escapeCsvCell)
          .join(","),
      );
    }
    return { content: `${lines.join("\n")}\n`, rowCount: capped.length, truncated };
  }

  // Scope: "rollups"
  type FederatedRollupRow = {
    hostId: string;
    date: string;
    ownerId: string;
    ownerName: string;
    ownerEmail: string;
    kind: string;
    provider: string;
    model: string;
    turns: number;
    completedTurns: number;
    failedTurns: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    costUsd: number;
    durationMs: number;
  };
  const rollupRows: FederatedRollupRow[] = [];
  for (const item of settled) {
    if (!item) continue;
    if (item.parsed.truncated) anyTruncated = true;
    for (const r of item.parsed.dailyRollups ?? []) {
      rollupRows.push({
        hostId: item.hostId,
        date: r.date,
        ownerId: r.ownerId,
        ownerName: r.ownerName,
        ownerEmail: r.ownerEmail ?? "",
        kind: r.kind ?? "member",
        provider: r.provider,
        model: r.model,
        turns: r.turns,
        completedTurns: r.completedTurns,
        failedTurns: r.failedTurns,
        inputTokens: r.inputTokens,
        cachedInputTokens: r.cachedInputTokens,
        outputTokens: r.outputTokens,
        costUsd: roundUsd(r.costUsd),
        durationMs: r.durationMs,
      });
    }
  }
  rollupRows.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.hostId.localeCompare(b.hostId) ||
      a.ownerId.localeCompare(b.ownerId),
  );
  const capped = rollupRows.slice(0, FEDERATED_EXPORT_LIMIT);
  const truncated = anyTruncated || rollupRows.length > capped.length;

  if (options.format === "json") {
    return {
      content: `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          scope: "rollups",
          truncated,
          dailyRollups: capped,
        },
        null,
        2,
      )}\n`,
      rowCount: capped.length,
      truncated,
    };
  }

  const headers = [
    "host_id",
    "date",
    "owner_id",
    "owner_name",
    "owner_email",
    "owner_kind",
    "provider",
    "model",
    "turns",
    "completed_turns",
    "failed_turns",
    "input_tokens",
    "cached_input_tokens",
    "output_tokens",
    "cost_usd",
    "duration_ms",
  ];
  const lines = [headers.join(",")];
  for (const r of capped) {
    lines.push(
      [
        r.hostId,
        r.date,
        r.ownerId,
        r.ownerName,
        r.ownerEmail,
        r.kind,
        r.provider,
        r.model,
        r.turns,
        r.completedTurns,
        r.failedTurns,
        r.inputTokens,
        r.cachedInputTokens,
        r.outputTokens,
        r.costUsd,
        r.durationMs,
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return { content: `${lines.join("\n")}\n`, rowCount: capped.length, truncated };
}

export async function fetchFederatedAuditEvents(
  options: FetchFederatedAuditOptions,
): Promise<FederatedAuditResult> {
  const targets = resolveTargetHosts(options.hosts, options.selectedHostId);
  const limit = options.query?.limit ?? 60;
  const events: FederatedAuditEvent[] = [];
  const countsByRisk: AuditRiskCounts = { high: 0, medium: 0, info: 0 };
  const hostStatuses: FederatedHostStatus[] = [];
  const degradedHosts: FederatedHostStatus[] = [];
  let totalCount = 0;
  let anyHostHasMore = false;

  const settled = await Promise.all(
    targets.map(async (entry, idx) => {
      const hostId = entry.hostId ?? `host_${idx}`;
      const hostLabel = options.hostLabels?.get(hostId) ?? hostId;
      if (!entry.fetchAuditEvents) {
        return {
          status: {
            hostId,
            hostLabel,
            mode: "basic" as const,
            monitorActive: false,
            revision: null,
            error: null,
          },
          data: null,
        };
      }
      try {
        const data = await entry.fetchAuditEvents({
          ...options.query,
          offset: 0,
          limit,
        });
        return {
          status: {
            hostId,
            hostLabel,
            mode: "full" as const,
            monitorActive: false,
            revision: null,
            error: null,
          },
          data,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          status: {
            hostId,
            hostLabel,
            mode: isUnsupportedRpcError(error) ? ("basic" as const) : ("offline" as const),
            monitorActive: false,
            revision: null,
            error: msg,
          },
          data: null,
        };
      }
    }),
  );

  for (const res of settled) {
    hostStatuses.push(res.status);
    if (!res.data) {
      degradedHosts.push(res.status);
      continue;
    }
    const { hostId, hostLabel } = res.status;
    totalCount += res.data.totalCount;
    if (res.data.hasMore) anyHostHasMore = true;
    countsByRisk.high += res.data.countsByRisk.high;
    countsByRisk.medium += res.data.countsByRisk.medium;
    countsByRisk.info += res.data.countsByRisk.info;
    for (const ev of res.data.events) {
      events.push({ ...ev, hostId, hostLabel });
    }
  }

  events.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const capped = events.slice(0, limit);
  const hasMore = anyHostHasMore || events.length > limit;

  return {
    events: capped,
    totalCount: Math.max(totalCount, events.length),
    hasMore,
    countsByRisk,
    hostStatuses,
    degradedHosts,
  };
}

export async function exportFederatedAuditEvents(options: {
  hosts: readonly TeamCollabHostEntry[];
  hostLabels?: ReadonlyMap<string, string>;
  selectedHostId?: string | null;
  query: Partial<TeamCollabAuditExportInput>;
  format: UsageExportFormat;
}): Promise<{ content: string; rowCount: number; truncated: boolean }> {
  const targets = resolveTargetHosts(options.hosts, options.selectedHostId);
  if (targets.length === 1 && targets[0].exportAuditEvents) {
    const res = await targets[0].exportAuditEvents({
      ...options.query,
      format: options.format,
      limitRows: FEDERATED_EXPORT_LIMIT,
    });
    return {
      content: res.content,
      rowCount: res.rowCount,
      truncated: Boolean(res.truncated),
    };
  }

  const settled = await Promise.all(
    targets.map(async (entry, idx) => {
      const hostId = entry.hostId ?? `host_${idx}`;
      const hostLabel = options.hostLabels?.get(hostId) ?? hostId;
      if (!entry.exportAuditEvents) return null;
      try {
        const res = await entry.exportAuditEvents({
          ...options.query,
          format: "json",
          limitRows: FEDERATED_EXPORT_LIMIT,
        });
        const parsed = JSON.parse(res.content) as {
          truncated?: boolean;
          events?: AuditEvent[];
        };
        return { hostId, hostLabel, parsed };
      } catch {
        return null;
      }
    }),
  );

  let anyTruncated = false;
  const rows: FederatedAuditEvent[] = [];
  for (const item of settled) {
    if (!item) continue;
    if (item.parsed.truncated) anyTruncated = true;
    for (const ev of item.parsed.events ?? []) {
      rows.push({ ...ev, hostId: item.hostId, hostLabel: item.hostLabel });
    }
  }
  rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const capped = rows.slice(0, FEDERATED_EXPORT_LIMIT);
  const truncated = anyTruncated || rows.length > capped.length;

  if (options.format === "json") {
    return {
      content: `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          truncated,
          events: capped,
        },
        null,
        2,
      )}\n`,
      rowCount: capped.length,
      truncated,
    };
  }

  const headers = [
    "host_id",
    "timestamp",
    "audit_id",
    "category",
    "action",
    "risk_level",
    "actor_source",
    "actor_id",
    "actor_name",
    "device_reader_id",
    "target_owner_id",
    "target_owner_name",
    "workspace_id",
    "agent_id",
    "request_id",
    "is_cross_member",
    "is_persistent",
    "summary",
    "detail",
  ];
  const lines = [headers.join(",")];
  for (const ev of capped) {
    lines.push(
      [
        ev.hostId,
        ev.timestamp,
        ev.auditId,
        ev.category,
        ev.action,
        ev.riskLevel,
        ev.actorSource,
        ev.actorId ?? "",
        ev.actorName ?? "",
        ev.deviceReaderId ?? "",
        ev.targetOwnerId ?? "",
        ev.targetOwnerName ?? "",
        ev.workspaceId ?? "",
        ev.agentId ?? "",
        ev.requestId ?? "",
        ev.isCrossMember ? "true" : "false",
        ev.isPersistent ? "true" : "false",
        ev.summary,
        ev.detail ?? "",
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return { content: `${lines.join("\n")}\n`, rowCount: capped.length, truncated };
}
