import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PluginHandlerContext, PluginNotifications } from "@getpaseo/plugin/server";
import {
  parseWorkspaceOwnerMetadata,
  resolveReaderKey,
  type BudgetLevel,
  type BudgetStatusEntry,
  type CacheWarmthEntry,
  type LiveIssue,
  type TeamCollabPolicies,
  type TeamCollabTriageMarkReadInput,
  type TeamCollabTriageMarkReadOutput,
  type TeamCollabTriageSnapshotInput,
  type TeamCollabTriageSnapshotOutput,
  type TodoProgress,
  type TriageAgentStatus,
  type TriageCounts,
  type TriageItem,
  type TriageStage,
  type WorkspaceHandoffBrief,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import { detectLiveIssue, extractTodoProgress } from "../shared/live-issue.js";
import {
  buildTriagePermissionSummary,
  type PermissionRequestLike,
} from "../shared/permission-view.js";
import {
  buildStopIssueKey,
  compareIsoTimestamps,
  parseIsoTimestampMs,
} from "../shared/turn-classifier.js";
import type { CacheWarmthInspector } from "./cache-warmth.js";
import type { UsageLedger } from "./usage-ledger.js";

const execFileAsync = promisify(execFile);

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_IDLE_HIBERNATE_MS = 10 * 60_000;
const MAX_AGENTS_PER_POLL = 8;
const LIVE_TIMELINE_TAIL_LIMIT = 80;
const USER_INTERRUPT_GRACE_MS = 10_000;
const GIT_DIRTY_CACHE_TTL_MS = 15_000;
const MAX_GIT_DIRTY_CACHE = 500;
const WORKSPACE_LIST_PAGE_LIMIT = 200;
const MAX_WORKSPACE_LIST_PAGES = 20;

type PaseoApiType = PluginHandlerContext["paseo"];

interface LiveInspectionCacheEntry {
  liveIssue: LiveIssue | null;
  todoProgress: TodoProgress | null;
  inspectedAtMs: number;
}

interface RawWorkspaceRecord {
  id: string;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  branch?: string | null;
  archivingAt?: string | null;
  background?: boolean;
  metadata?: unknown;
}

interface RawAgentRecord {
  id: string;
  workspaceId?: string | null;
  parentAgentId?: string | null;
  labels?: Record<string, string> | null;
  provider?: string;
  model?: string | null;
  status?: string;
  title?: string | null;
  cwd?: string | null;
  background?: boolean;
  archivedAt?: string | null;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  lastActivityAt?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  activeTurn?: { id?: string | null; turnId?: string | null; startedAt?: string | null } | null;
  lastUsage?: { cachedInputTokens?: number | null } | null;
  runtimeInfo?: { sessionId?: string | null; model?: string | null } | null;
  pendingPermissions?: readonly PermissionRequestLike[] | null;
  metadata?: unknown;
}

export interface TriageMonitorOptions {
  usageLedger: UsageLedger;
  cacheWarmth: CacheWarmthInspector;
  getPolicies: () => TeamCollabPolicies;
  notifications?: PluginNotifications;
  now?: () => number;
  pollIntervalMs?: number;
  idleHibernateMs?: number;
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

function resolveParentAgentId(ag: RawAgentRecord): string | null {
  const direct = typeof ag.parentAgentId === "string" ? ag.parentAgentId.trim() : "";
  if (direct) {
    return direct;
  }
  const fromLabel =
    ag.labels && typeof ag.labels["paseo.parent-agent-id"] === "string"
      ? ag.labels["paseo.parent-agent-id"].trim()
      : "";
  return fromLabel || null;
}

function stagePriority(stage: TriageStage): number {
  switch (stage) {
    case "permission":
      return 10;
    case "question":
      return 20;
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

function computeBudgetLevel(ratio: number): BudgetLevel {
  if (ratio >= 1) {
    return "limit_100";
  }
  if (ratio >= 0.8) {
    return "warn_80";
  }
  return "ok";
}

function roundUsd(val: number): number {
  if (!Number.isFinite(val) || val <= 0) {
    return 0;
  }
  return Number(val.toFixed(8));
}

export class TriageMonitor {
  private readonly usageLedger: UsageLedger;
  private readonly cacheWarmth: CacheWarmthInspector;
  private readonly getPolicies: () => TeamCollabPolicies;
  private readonly notifications?: PluginNotifications;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly idleHibernateMs: number;

  private readonly liveAgentIds = new Set<string>();
  private readonly permissionDenyInterruptAt = new Map<string, number>();
  private readonly liveInspectionByAgent = new Map<string, LiveInspectionCacheEntry>();
  private readonly gitDirtyCache = new Map<
    string,
    {
      expiresAt: number;
      branch: string | null;
      isDirty: boolean | null;
      dirtyFileCount: number | null;
    }
  >();

  private revisionCounter = 1;
  private lastReaderActivityMs: number | null = null;
  private lastFullComputeAtMs: number | null = null;
  private readonly earliestPendingSnoozeMsByReader = new Map<string, number>();
  private lastPaseoRef: PaseoApiType | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private disposed = false;

  constructor(options: TriageMonitorOptions) {
    this.usageLedger = options.usageLedger;
    this.cacheWarmth = options.cacheWarmth;
    this.getPolicies = options.getPolicies;
    this.notifications = options.notifications;
    this.now = options.now ?? (() => Date.now());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.idleHibernateMs = options.idleHibernateMs ?? DEFAULT_IDLE_HIBERNATE_MS;
  }

  getRevision(): string {
    return `rev_${this.revisionCounter}`;
  }

  bumpRevision(): string {
    this.revisionCounter += 1;
    return this.getRevision();
  }

  isMonitorActive(): boolean {
    return this.pollTimer !== null;
  }

  isAgentLive(agentId: string): boolean {
    return this.liveAgentIds.has(agentId);
  }

  markAgentLive(agentId: string): void {
    if (!agentId) return;
    this.liveAgentIds.add(agentId);
    this.bumpRevision();
  }

  markAgentGone(agentId: string): void {
    if (!agentId) return;
    this.liveAgentIds.delete(agentId);
    this.liveInspectionByAgent.delete(agentId);
    this.permissionDenyInterruptAt.delete(agentId);
    this.bumpRevision();
  }

  clearLiveIssueForAgent(agentId: string): void {
    if (!agentId) return;
    this.liveInspectionByAgent.delete(agentId);
  }

  recordPermissionAfter(
    agentId: string,
    resolution: { behavior?: string; interrupt?: boolean } | null | undefined,
  ): void {
    if (!agentId) return;
    this.liveAgentIds.add(agentId);
    if (resolution?.behavior === "deny" && resolution?.interrupt === true) {
      this.permissionDenyInterruptAt.set(agentId, this.now());
    }
    this.bumpRevision();
  }

  consumeRecentUserInterrupt(agentId: string): boolean {
    const ts = this.permissionDenyInterruptAt.get(agentId);
    if (ts === undefined) {
      return false;
    }
    this.permissionDenyInterruptAt.delete(agentId);
    return this.now() - ts <= USER_INTERRUPT_GRACE_MS;
  }

  private touchReader(paseo: PaseoApiType | null | undefined): void {
    if (this.disposed) {
      return;
    }
    this.lastReaderActivityMs = this.now();
    if (paseo) {
      this.lastPaseoRef = paseo;
    }
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.lastPaseoRef) {
          void this.runInspectionPass(this.lastPaseoRef).catch(() => {});
        }
      }, this.pollIntervalMs);
      if (typeof this.pollTimer.unref === "function") {
        this.pollTimer.unref();
      }
    }
  }

  private hibernate(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.liveInspectionByAgent.clear();
  }

  private async listActiveWorkspaces(paseo: PaseoApiType): Promise<RawWorkspaceRecord[]> {
    const listFn = paseo?.workspaces?.list;
    if (typeof listFn !== "function") {
      return [];
    }
    const merged: RawWorkspaceRecord[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let pageIndex = 0; pageIndex < MAX_WORKSPACE_LIST_PAGES; pageIndex += 1) {
      const page = cursor
        ? { limit: WORKSPACE_LIST_PAGE_LIMIT, cursor }
        : { limit: WORKSPACE_LIST_PAGE_LIMIT };
      const result = (await listFn.call(paseo.workspaces, { page }).catch(() => null)) as {
        entries?: RawWorkspaceRecord[];
        pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
      } | null;
      for (const ws of result?.entries ?? []) {
        if (!ws || typeof ws.id !== "string" || seenIds.has(ws.id)) continue;
        if (ws.archivingAt || ws.background) continue;
        seenIds.add(ws.id);
        merged.push(ws);
      }
      const hasMore = result?.pageInfo?.hasMore === true;
      const nextCursor =
        typeof result?.pageInfo?.nextCursor === "string" && result.pageInfo.nextCursor.length > 0
          ? result.pageInfo.nextCursor
          : undefined;
      if (!hasMore || !nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return merged;
  }

  private async listActiveAgents(paseo: PaseoApiType): Promise<RawAgentRecord[]> {
    const listFn = paseo?.agents?.list;
    if (typeof listFn !== "function") {
      return [];
    }
    const res = (await listFn.call(paseo.agents).catch(() => null)) as {
      entries?: Array<{ agent?: RawAgentRecord } | RawAgentRecord>;
    } | null;
    const agents: RawAgentRecord[] = [];
    for (const rawEntry of res?.entries ?? []) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const agent =
        "agent" in rawEntry && rawEntry.agent ? rawEntry.agent : (rawEntry as RawAgentRecord);
      if (!agent || typeof agent.id !== "string") continue;
      if (agent.archivedAt || agent.background) continue;
      agents.push(agent);
    }
    return agents;
  }

  async runInspectionPass(paseo: PaseoApiType): Promise<void> {
    if (this.disposed || this.pollInFlight) {
      return;
    }
    const nowMs = this.now();
    if (
      this.lastReaderActivityMs === null ||
      nowMs - this.lastReaderActivityMs > this.idleHibernateMs
    ) {
      this.hibernate();
      return;
    }

    if (!paseo?.agents?.ref) {
      return;
    }

    this.pollInFlight = true;
    try {
      const agents = await this.listActiveAgents(paseo);
      const activeChildCounts = this.computeActiveChildCounts(agents);

      // Strictly inspect ONLY running agents witnessed live in this process; NEVER touch closed or unseen agents
      const candidates = agents
        .filter((ag) => ag.status === "running" && this.liveAgentIds.has(ag.id))
        .slice(0, MAX_AGENTS_PER_POLL);

      let changed = false;

      for (const ag of candidates) {
        if (this.disposed) break;
        const handle = paseo.agents.ref(ag.id);
        if (!handle?.timeline?.refetch) continue;
        try {
          const page = await handle.timeline.refetch({
            direction: "tail",
            limit: LIVE_TIMELINE_TAIL_LIMIT,
          });
          const entries = Array.isArray(page?.entries) ? page.entries : [];
          const lastActivityMs = ag.lastActivityAt ? Date.parse(ag.lastActivityAt) : Number.NaN;
          const turnStartedMs = ag.activeTurn?.startedAt
            ? Date.parse(ag.activeTurn.startedAt)
            : Number.NaN;

          const liveIssue = detectLiveIssue({
            entries,
            nowMs: this.now(),
            lastActivityAtMs: Number.isNaN(lastActivityMs) ? null : lastActivityMs,
            turnStartedAtMs: Number.isNaN(turnStartedMs) ? null : turnStartedMs,
            activeChildCount: activeChildCounts.get(ag.id) ?? 0,
            hasPendingPermission:
              Array.isArray(ag.pendingPermissions) && ag.pendingPermissions.length > 0,
          });
          const todoProgress = extractTodoProgress(entries);

          const prev = this.liveInspectionByAgent.get(ag.id);
          if (
            prev?.liveIssue?.key !== liveIssue?.key ||
            prev?.todoProgress?.completed !== todoProgress?.completed ||
            prev?.todoProgress?.total !== todoProgress?.total
          ) {
            changed = true;
          }
          this.liveInspectionByAgent.set(ag.id, {
            liveIssue,
            todoProgress,
            inspectedAtMs: this.now(),
          });
        } catch {
          // Ignore individual live timeline refetch errors
        }
      }

      // Drop stale inspection cache for agents no longer running
      const runningIds = new Set(agents.filter((a) => a.status === "running").map((a) => a.id));
      for (const cachedId of this.liveInspectionByAgent.keys()) {
        if (!runningIds.has(cachedId)) {
          this.liveInspectionByAgent.delete(cachedId);
          changed = true;
        }
      }

      if (changed) {
        this.bumpRevision();
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  private computeActiveChildCounts(agents: readonly RawAgentRecord[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const ag of agents) {
      const parentId = resolveParentAgentId(ag);
      if (!parentId) continue;
      const isActiveChild =
        ag.status === "running" ||
        ag.status === "initializing" ||
        (Array.isArray(ag.pendingPermissions) && ag.pendingPermissions.length > 0);
      if (isActiveChild) {
        counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
      }
    }
    return counts;
  }

  private rememberGitDirtyCache(
    cwd: string,
    entry: {
      expiresAt: number;
      branch: string | null;
      isDirty: boolean | null;
      dirtyFileCount: number | null;
    },
    nowMs: number,
  ): void {
    if (this.gitDirtyCache.size >= MAX_GIT_DIRTY_CACHE && !this.gitDirtyCache.has(cwd)) {
      for (const [key, val] of this.gitDirtyCache.entries()) {
        if (val.expiresAt <= nowMs) {
          this.gitDirtyCache.delete(key);
        }
      }
      while (this.gitDirtyCache.size >= MAX_GIT_DIRTY_CACHE) {
        const oldestKey = this.gitDirtyCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.gitDirtyCache.delete(oldestKey);
      }
    }
    this.gitDirtyCache.set(cwd, entry);
  }

  private async inspectGitDirtyState(cwd: string | null | undefined): Promise<{
    branch: string | null;
    isDirty: boolean | null;
    dirtyFileCount: number | null;
  }> {
    if (!cwd) {
      return { branch: null, isDirty: null, dirtyFileCount: null };
    }
    const nowMs = this.now();
    const cached = this.gitDirtyCache.get(cwd);
    if (cached && cached.expiresAt > nowMs) {
      return {
        branch: cached.branch,
        isDirty: cached.isDirty,
        dirtyFileCount: cached.dirtyFileCount,
      };
    }

    try {
      const [statusRes, branchRes] = await Promise.all([
        execFileAsync("git", ["status", "--porcelain"], {
          cwd,
          timeout: 1_000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        }),
        execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          cwd,
          timeout: 1_000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        }).catch(() => ({ stdout: "" })),
      ]);
      const lines = statusRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const branch = branchRes.stdout.trim() || null;
      const entry = {
        expiresAt: nowMs + GIT_DIRTY_CACHE_TTL_MS,
        branch: branch === "HEAD" ? null : branch,
        isDirty: lines.length > 0,
        dirtyFileCount: lines.length,
      };
      this.rememberGitDirtyCache(cwd, entry, nowMs);
      return { branch: entry.branch, isDirty: entry.isDirty, dirtyFileCount: entry.dirtyFileCount };
    } catch {
      const entry = {
        expiresAt: nowMs + GIT_DIRTY_CACHE_TTL_MS,
        branch: null,
        isDirty: null,
        dirtyFileCount: null,
      };
      this.rememberGitDirtyCache(cwd, entry, nowMs);
      return { branch: null, isDirty: null, dirtyFileCount: null };
    }
  }

  computeBudgetStatuses(referenceNowMs?: number): BudgetStatusEntry[] {
    const policies = this.getPolicies();
    const memberLimit = Number(policies.dailyMemberBudgetUsd ?? 0);
    const workspaceLimit = Number(policies.dailyWorkspaceBudgetUsd ?? 0);
    if (memberLimit <= 0 && workspaceLimit <= 0) {
      return [];
    }

    const spend = this.usageLedger.queryTodayBudgetSpend(referenceNowMs ?? this.now());
    const entries: BudgetStatusEntry[] = [];

    if (memberLimit > 0) {
      for (const [ownerId, spentUsd] of spend.byMember.entries()) {
        if (spentUsd <= 0) continue;
        const ratio = Number((spentUsd / memberLimit).toFixed(4));
        entries.push({
          scopeKind: "member",
          scopeId: ownerId,
          date: spend.date,
          spentUsd: roundUsd(spentUsd),
          limitUsd: roundUsd(memberLimit),
          ratio,
          level: computeBudgetLevel(ratio),
        });
      }
    }

    if (workspaceLimit > 0) {
      for (const [workspaceId, spentUsd] of spend.byWorkspace.entries()) {
        if (spentUsd <= 0) continue;
        const ratio = Number((spentUsd / workspaceLimit).toFixed(4));
        entries.push({
          scopeKind: "workspace",
          scopeId: workspaceId,
          date: spend.date,
          spentUsd: roundUsd(spentUsd),
          limitUsd: roundUsd(workspaceLimit),
          ratio,
          level: computeBudgetLevel(ratio),
        });
      }
    }

    entries.sort((a, b) => b.ratio - a.ratio || a.scopeId.localeCompare(b.scopeId));
    return entries;
  }

  evaluateAndNotifyBudgets(params: {
    ownerId: string | null;
    ownerName?: string | null;
    workspaceId: string | null;
    referenceNowMs?: number;
  }): void {
    const policies = this.getPolicies();
    const memberLimit = Number(policies.dailyMemberBudgetUsd ?? 0);
    const workspaceLimit = Number(policies.dailyWorkspaceBudgetUsd ?? 0);
    if (memberLimit <= 0 && workspaceLimit <= 0) {
      return;
    }

    const nowMs = params.referenceNowMs ?? this.now();
    const nowIso = new Date(nowMs).toISOString();
    const spend = this.usageLedger.queryTodayBudgetSpend(nowMs);

    // 1. Workspace 100% daily budget alert
    if (workspaceLimit > 0 && params.workspaceId) {
      const wsSpent = spend.byWorkspace.get(params.workspaceId) ?? 0;
      if (wsSpent >= workspaceLimit) {
        const claimed = this.usageLedger.claimBudgetAlertOnce({
          date: spend.date,
          scopeKind: "workspace",
          scopeId: params.workspaceId,
          level: "limit_100",
          spentUsd: wsSpent,
          limitUsd: workspaceLimit,
          triggeredAt: nowIso,
        });
        if (claimed && this.notifications?.send) {
          void this.notifications
            .send({
              title: "工作区日预算超限",
              body: `工作区今日累计费用 $${wsSpent.toFixed(2)} 已超过日预算上限 $${workspaceLimit.toFixed(2)}。`,
              key: `team-collab:budget:workspace:${params.workspaceId}:${spend.date}:limit_100`,
              open: { type: "workspace", workspaceId: params.workspaceId },
            })
            .catch(() => {});
        }
      }
    }

    // 2. Member 100% daily budget alert
    if (memberLimit > 0 && params.ownerId && params.ownerId !== "unclaimed") {
      const memberSpent = spend.byMember.get(params.ownerId) ?? 0;
      if (memberSpent >= memberLimit) {
        const claimed = this.usageLedger.claimBudgetAlertOnce({
          date: spend.date,
          scopeKind: "member",
          scopeId: params.ownerId,
          level: "limit_100",
          spentUsd: memberSpent,
          limitUsd: memberLimit,
          triggeredAt: nowIso,
        });
        if (claimed && this.notifications?.send) {
          const displayName = params.ownerName?.trim() || `@${params.ownerId}`;
          void this.notifications
            .send({
              title: "成员日预算超限",
              body: `${displayName} 今日累计费用 $${memberSpent.toFixed(2)} 已超过日预算上限 $${memberLimit.toFixed(2)}。`,
              key: `team-collab:budget:member:${params.ownerId}:${spend.date}:limit_100`,
              open: {
                type: "screen",
                screenId: "team-usage",
                params: { memberId: params.ownerId, tab: "ledger" },
              },
            })
            .catch(() => {});
        }
      }
    }
  }

  async buildWorkspaceHandoffBriefs(
    workspaces: readonly RawWorkspaceRecord[],
    blockingByWorkspace?: ReadonlyMap<string, string>,
  ): Promise<WorkspaceHandoffBrief[]> {
    const wsIds = workspaces.map((w) => w.id);
    if (wsIds.length === 0) {
      return [];
    }
    const handoffRows = this.usageLedger.listWorkspaceHandoffs(wsIds);
    const latestTurnByWs = this.usageLedger.getLatestTurnByWorkspaceIds(wsIds);

    const briefs = await Promise.all(
      workspaces.map(async (ws): Promise<WorkspaceHandoffBrief | null> => {
        const handoff = handoffRows.get(ws.id) ?? null;
        const latestTurn = latestTurnByWs.get(ws.id) ?? null;
        const blocking = blockingByWorkspace?.get(ws.id) ?? null;
        if (!handoff && !latestTurn && !blocking) {
          return null;
        }
        const owner = parseWorkspaceOwnerMetadata(ws.metadata);
        const dir = ws.workspaceDirectory ?? ws.projectRootPath ?? null;
        const gitState = await this.inspectGitDirtyState(dir);

        return {
          workspaceId: ws.id,
          previousOwnerId: handoff?.previousOwnerId ?? null,
          previousOwnerName: handoff?.previousOwnerName ?? null,
          currentOwnerId: owner?.id ?? handoff?.currentOwnerId ?? null,
          currentOwnerName: owner?.name ?? handoff?.currentOwnerName ?? null,
          assignedAt: owner?.assignedAt ?? handoff?.assignedAt ?? null,
          branch: ws.branch ?? gitState.branch ?? latestTurn?.branch ?? null,
          isDirty: gitState.isDirty,
          dirtyFileCount: gitState.dirtyFileCount,
          lastTurnAt: latestTurn?.timestamp ?? null,
          lastTurnOwnerName: latestTurn?.ownerName ?? null,
          promptPreview: latestTurn?.promptPreview ?? null,
          resultSummary: latestTurn?.resultSummary ?? null,
          changedFiles: latestTurn?.changedFiles ?? null,
          toolCallCount: latestTurn?.toolCallCount ?? 0,
          prUrl: latestTurn?.prUrl ?? null,
          stopKind: latestTurn?.stopKind ?? null,
          asksUser: latestTurn?.asksUser ?? false,
          blockingSummary: blocking,
        };
      }),
    );

    return briefs.filter((b): b is WorkspaceHandoffBrief => b !== null);
  }

  async getSnapshot(
    input: TeamCollabTriageSnapshotInput,
    paseo: PaseoApiType,
    hostId: string,
  ): Promise<TeamCollabTriageSnapshotOutput> {
    this.touchReader(paseo);

    const readerKey = resolveReaderKey(input);
    let currentRevision = this.getRevision();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const earliestReaderSnoozeMs = this.earliestPendingSnoozeMsByReader.get(readerKey) ?? null;
    const hasDueSnooze = earliestReaderSnoozeMs !== null && earliestReaderSnoozeMs <= nowMs;
    const isFullComputeStale =
      this.lastFullComputeAtMs === null ||
      nowMs - this.lastFullComputeAtMs >= GIT_DIRTY_CACHE_TTL_MS;

    if (
      input.sinceRevision &&
      input.sinceRevision === currentRevision &&
      !hasDueSnooze &&
      !isFullComputeStale
    ) {
      return {
        hostId,
        revision: currentRevision,
        unchanged: true,
        generatedAt: nowIso,
        readerKey,
        monitorActive: this.isMonitorActive(),
        items: [],
        handoffs: [],
        cacheWarmth: [],
        budgetStatuses: [],
        counts: {
          permission: 0,
          question: 0,
          error: 0,
          liveIssue: 0,
          unread: 0,
          running: 0,
          delegatedRunning: 0,
          totalActionable: 0,
        },
      };
    }

    if (input.sinceRevision && input.sinceRevision === currentRevision) {
      currentRevision = this.bumpRevision();
    }

    const filterWsSet =
      Array.isArray(input.workspaceIds) && input.workspaceIds.length > 0
        ? new Set(input.workspaceIds)
        : null;

    const [allWorkspaces, allAgents] = await Promise.all([
      this.listActiveWorkspaces(paseo),
      this.listActiveAgents(paseo),
    ]);

    const workspaceById = new Map<string, RawWorkspaceRecord>();
    const filteredWorkspaces: RawWorkspaceRecord[] = [];
    for (const ws of allWorkspaces) {
      workspaceById.set(ws.id, ws);
      if (!filterWsSet || filterWsSet.has(ws.id)) {
        filteredWorkspaces.push(ws);
      }
    }

    const scopedAgents = filterWsSet
      ? allAgents.filter((ag) => ag.workspaceId && filterWsSet.has(ag.workspaceId))
      : allAgents;

    const activeChildCounts = this.computeActiveChildCounts(allAgents);
    const activeChildrenByParent = new Map<string, RawAgentRecord[]>();
    for (const candidate of allAgents) {
      const pId = resolveParentAgentId(candidate);
      if (!pId) continue;
      const isActiveChild =
        candidate.status === "running" ||
        candidate.status === "initializing" ||
        (Array.isArray(candidate.pendingPermissions) && candidate.pendingPermissions.length > 0);
      if (isActiveChild) {
        let list = activeChildrenByParent.get(pId);
        if (!list) {
          list = [];
          activeChildrenByParent.set(pId, list);
        }
        list.push(candidate);
      }
    }
    const receipts = this.usageLedger.getReadReceiptsForReader(readerKey);
    let nextEarliestSnoozeMs: number | null = null;
    for (const r of receipts.values()) {
      const snoozeMs = parseIsoTimestampMs(r.snoozeUntil);
      if (snoozeMs !== null && snoozeMs > nowMs) {
        if (nextEarliestSnoozeMs === null || snoozeMs < nextEarliestSnoozeMs) {
          nextEarliestSnoozeMs = snoozeMs;
        }
      }
    }
    if (nextEarliestSnoozeMs !== null) {
      this.earliestPendingSnoozeMsByReader.set(readerKey, nextEarliestSnoozeMs);
    } else {
      this.earliestPendingSnoozeMsByReader.delete(readerKey);
    }

    const latestTurnByAgent = this.usageLedger.getLatestTurnByAgentIds(
      scopedAgents.map((a) => a.id),
    );

    const items: TriageItem[] = [];
    const cacheWarmthList: CacheWarmthEntry[] = [];
    const blockingByWorkspace = new Map<string, string>();
    const counts: TriageCounts = {
      permission: 0,
      question: 0,
      error: 0,
      liveIssue: 0,
      unread: 0,
      running: 0,
      delegatedRunning: 0,
      totalActionable: 0,
    };

    for (const ag of scopedAgents) {
      const ws = ag.workspaceId ? (workspaceById.get(ag.workspaceId) ?? null) : null;
      const owner: WorkspaceOwnerMetadata | null =
        parseWorkspaceOwnerMetadata(ws?.metadata) ?? parseWorkspaceOwnerMetadata(ag.metadata);
      const status = normalizeAgentStatus(ag.status);
      const attentionReason = normalizeAttentionReason(ag.attentionReason);
      const parentAgentId = resolveParentAgentId(ag);
      const latestTurn = latestTurnByAgent.get(ag.id) ?? null;
      const receipt = receipts.get(ag.id) ?? null;
      const liveCache = this.liveInspectionByAgent.get(ag.id) ?? null;
      const activeChildCount = activeChildCounts.get(ag.id) ?? 0;

      const pendingPermissions = Array.isArray(ag.pendingPermissions)
        ? ag.pendingPermissions.map((req) => buildTriagePermissionSummary(req))
        : [];
      const hasQuestionPermission = pendingPermissions.some((p) => p.kind === "question");
      const hasNonQuestionPermission = pendingPermissions.some((p) => p.kind !== "question");

      const completionAt = latestTurn?.timestamp ?? ag.lastActivityAt ?? ag.updatedAt ?? null;
      const isRead = Boolean(
        receipt?.readAt &&
        (!completionAt || compareIsoTimestamps(receipt.readAt, completionAt) >= 0),
      );
      const snoozeUntilMs = parseIsoTimestampMs(receipt?.snoozeUntil);
      const isSnoozed = snoozeUntilMs !== null && snoozeUntilMs > nowMs;

      const activeTurnId = ag.activeTurn?.turnId ?? ag.activeTurn?.id ?? null;
      let activeTurnStartedAt =
        typeof ag.activeTurn?.startedAt === "string" && ag.activeTurn.startedAt.trim().length > 0
          ? ag.activeTurn.startedAt
          : null;
      let resolvedTodoProgress: TodoProgress | null =
        status === "running" || status === "initializing"
          ? (liveCache?.todoProgress ?? null)
          : null;
      if (status === "idle" && activeChildCount > 0) {
        const activeChildren = activeChildrenByParent.get(ag.id) ?? [];
        for (const child of activeChildren) {
          if (!activeTurnStartedAt && typeof child.activeTurn?.startedAt === "string") {
            const trimmed = child.activeTurn.startedAt.trim();
            if (trimmed) {
              activeTurnStartedAt = trimmed;
            }
          }
          if (!resolvedTodoProgress && child.status === "running") {
            const childTodo = this.liveInspectionByAgent.get(child.id)?.todoProgress ?? null;
            if (childTodo) {
              resolvedTodoProgress = childTodo;
            }
          }
        }
      }
      const rawLiveIssue = status === "running" ? (liveCache?.liveIssue ?? null) : null;
      const issueFingerprint = rawLiveIssue
        ? `${activeTurnId ?? "live"}:${rawLiveIssue.key}`
        : null;
      const isIssueAcknowledged = Boolean(
        issueFingerprint && receipt?.acknowledgedIssueKey === issueFingerprint,
      );
      const effectiveLiveIssue = isIssueAcknowledged ? null : rawLiveIssue;

      const stopKind = latestTurn?.stopKind ?? null;
      const asksUser = Boolean(latestTurn?.asksUser);
      const stopIssueKey =
        stopKind &&
        (stopKind === "failed" ||
          stopKind === "quota" ||
          stopKind === "unfinished" ||
          stopKind === "silent")
          ? buildStopIssueKey(latestTurn?.turnId, completionAt, stopKind)
          : null;
      const isStopAcknowledged =
        isRead || Boolean(stopIssueKey && receipt?.acknowledgedIssueKey === stopIssueKey);

      let stage: TriageStage = "idle";
      if (hasNonQuestionPermission) {
        stage = "permission";
        counts.permission += 1;
      } else if (
        hasQuestionPermission ||
        (asksUser && ag.requiresAttention === true && status !== "running" && !isRead && !isSnoozed)
      ) {
        stage = "question";
        counts.question += 1;
      } else if (
        ag.requiresAttention === true &&
        (status === "error" ||
          attentionReason === "error" ||
          (stopIssueKey !== null && status !== "running")) &&
        !isStopAcknowledged &&
        !isSnoozed
      ) {
        stage = "error";
        counts.error += 1;
      } else if (effectiveLiveIssue !== null) {
        stage = "live_issue";
        counts.liveIssue += 1;
      } else if (status === "running" || status === "initializing") {
        stage = "running";
        counts.running += 1;
      } else if (status === "idle" && activeChildCount > 0) {
        stage = "delegated_running";
        counts.delegatedRunning += 1;
      } else if (
        (status === "idle" || status === "closed") &&
        ag.requiresAttention === true &&
        (attentionReason === "finished" || attentionReason === null) &&
        !parentAgentId &&
        !isRead &&
        !isSnoozed &&
        !(stopIssueKey !== null && isStopAcknowledged)
      ) {
        stage = "unread";
        counts.unread += 1;
      }

      if (
        stage === "permission" ||
        stage === "question" ||
        stage === "error" ||
        stage === "live_issue" ||
        stage === "unread"
      ) {
        counts.totalActionable += 1;
      }

      // Track highest-priority blocking summary per workspace for handoff brief
      if (ag.workspaceId && !blockingByWorkspace.has(ag.workspaceId)) {
        if (stage === "permission") {
          const firstPerm = pendingPermissions[0];
          blockingByWorkspace.set(
            ag.workspaceId,
            `待审批: ${firstPerm?.title || firstPerm?.name || "permission"}`,
          );
        } else if (stage === "question") {
          blockingByWorkspace.set(
            ag.workspaceId,
            latestTurn?.nudgeQuote ? `等待回复: ${latestTurn.nudgeQuote}` : "等待用户回答提问",
          );
        } else if (stage === "error") {
          blockingByWorkspace.set(
            ag.workspaceId,
            stopKind === "quota" ? "额度或速率受限" : `异常停止 (${stopKind ?? "error"})`,
          );
        } else if (stage === "live_issue" && effectiveLiveIssue) {
          blockingByWorkspace.set(ag.workspaceId, effectiveLiveIssue.summary);
        }
      }

      const rawWarmth = this.cacheWarmth.inspectAgent({
        agentId: ag.id,
        provider: ag.provider ?? latestTurn?.provider ?? "unknown",
        sessionId: ag.runtimeInfo?.sessionId ?? null,
        cwd: ag.cwd ?? ws?.workspaceDirectory ?? null,
        lastActivityAt: ag.lastActivityAt ?? ag.updatedAt ?? null,
        lastTurnEndedAt: latestTurn?.timestamp ?? null,
        cachedInputTokens: ag.lastUsage?.cachedInputTokens ?? latestTurn?.cachedInputTokens ?? 0,
        archivedAt: ag.archivedAt ?? null,
      });
      const warmth: CacheWarmthEntry | null = rawWarmth
        ? { ...rawWarmth, workspaceId: ag.workspaceId ?? null }
        : null;
      if (warmth) {
        cacheWarmthList.push(warmth);
      }

      if (stage === "idle" && !input.includeIdle) {
        continue;
      }

      items.push({
        agentId: ag.id,
        workspaceId: ag.workspaceId ?? null,
        parentAgentId,
        isSubagent: Boolean(parentAgentId),
        activeChildCount,
        title: ag.title ?? null,
        provider: ag.provider ?? latestTurn?.provider ?? "unknown",
        model: ag.model ?? ag.runtimeInfo?.model ?? latestTurn?.model ?? null,
        branch: ws?.branch ?? latestTurn?.branch ?? null,
        status,
        owner,
        stage,
        priority: stagePriority(stage),
        attentionReason,
        requiresAttention: Boolean(ag.requiresAttention),
        stopKind,
        asksUser,
        nudgeKind: latestTurn?.nudgeKind ?? null,
        nudgeQuote: latestTurn?.nudgeQuote ?? null,
        quotaResetAt: latestTurn?.quotaResetAt ?? null,
        liveIssue: effectiveLiveIssue
          ? { ...effectiveLiveIssue, key: issueFingerprint ?? effectiveLiveIssue.key }
          : null,
        todoProgress: resolvedTodoProgress,
        pendingPermissions,
        promptPreview: latestTurn?.promptPreview ?? null,
        resultSummary: latestTurn?.resultSummary ?? null,
        changedFiles: latestTurn?.changedFiles ?? null,
        toolCallCount: latestTurn?.toolCallCount ?? 0,
        prUrl: latestTurn?.prUrl ?? null,
        cacheWarmth: warmth,
        lastActivityAt: ag.lastActivityAt ?? ag.updatedAt ?? null,
        lastTurnEndedAt: latestTurn?.timestamp ?? null,
        lastUserMessageAt: ag.lastUserMessageAt ?? null,
        latestTurnId: latestTurn?.turnId ?? null,
        activeTurnId,
        activeTurnStartedAt,
        isRead,
        isSnoozed,
        snoozeUntil: isSnoozed ? (receipt?.snoozeUntil ?? null) : null,
        acknowledgedIssueKey: receipt?.acknowledgedIssueKey ?? null,
      });
    }

    items.sort((a, b) => {
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      const aTime = a.lastActivityAt ?? a.lastTurnEndedAt ?? null;
      const bTime = b.lastActivityAt ?? b.lastTurnEndedAt ?? null;
      return compareIsoTimestamps(bTime, aTime) || a.agentId.localeCompare(b.agentId);
    });

    const handoffs = await this.buildWorkspaceHandoffBriefs(
      filteredWorkspaces,
      blockingByWorkspace,
    );
    const budgetStatuses = this.computeBudgetStatuses(nowMs);
    this.lastFullComputeAtMs = nowMs;

    return {
      hostId,
      revision: currentRevision,
      unchanged: false,
      generatedAt: nowIso,
      readerKey,
      monitorActive: this.isMonitorActive(),
      items,
      handoffs,
      cacheWarmth: cacheWarmthList,
      budgetStatuses,
      counts,
    };
  }

  async markRead(
    input: TeamCollabTriageMarkReadInput,
    paseo: PaseoApiType,
  ): Promise<TeamCollabTriageMarkReadOutput> {
    const readerKey = resolveReaderKey(input);
    let workspaceId = input.workspaceId ?? null;
    let completionAt = input.completionAt ?? null;

    // Read-only metadata verification via refresh() — NEVER call timeline.refetch() or wake closed sessions
    if ((!workspaceId || !completionAt) && paseo?.agents?.ref) {
      try {
        const handle = paseo.agents.ref(input.agentId);
        const snap =
          handle.current?.() ??
          (typeof handle.refresh === "function"
            ? (await handle.refresh().catch(() => null))?.agent
            : null);
        if (snap) {
          workspaceId = workspaceId ?? snap.workspaceId ?? null;
          completionAt =
            completionAt ??
            (snap as { lastActivityAt?: string | null; updatedAt?: string | null })
              .lastActivityAt ??
            (snap as { updatedAt?: string | null }).updatedAt ??
            null;
        }
      } catch {
        // Ignore read-only refresh error
      }
    }

    const receipt = this.usageLedger.markReadReceipt({
      readerKey,
      agentId: input.agentId,
      workspaceId,
      action: input.action,
      ackIssueKey: input.ackIssueKey ?? null,
      completionAt,
      nowMs: this.now(),
    });

    const snoozeMs = parseIsoTimestampMs(receipt.snoozeUntil);
    if (snoozeMs !== null) {
      const prevEarliest = this.earliestPendingSnoozeMsByReader.get(readerKey);
      if (prevEarliest === undefined || snoozeMs < prevEarliest) {
        this.earliestPendingSnoozeMsByReader.set(readerKey, snoozeMs);
      }
    }

    const revision = this.bumpRevision();
    return {
      readerKey: receipt.readerKey,
      agentId: receipt.agentId,
      action: input.action,
      readAt: receipt.readAt,
      snoozeUntil: receipt.snoozeUntil,
      acknowledgedIssueKey: receipt.acknowledgedIssueKey,
      revision,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.hibernate();
    this.liveAgentIds.clear();
    this.permissionDenyInterruptAt.clear();
    this.gitDirtyCache.clear();
    this.earliestPendingSnoozeMsByReader.clear();
    this.lastFullComputeAtMs = null;
    this.lastPaseoRef = null;
  }
}
