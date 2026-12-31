import {
  canMemberViewBot,
  formatTeamWorkspaceLabel,
  normalizeTeamSlug,
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  type BudgetStatusEntry,
  type CacheWarmthEntry,
  type EntityNamingMetadata,
  type HandoffStatus,
  type IdentityColorName,
  type LiveIssueKind,
  type MemberTodayBrief,
  type MigratedToMetadata,
  type PendingTeamMetadata,
  type SidebarBotCatalogEntry,
  type TeamMemberProfile,
  type TodoProgress,
  type TurnStopKind,
  type WorkspaceBotSummaryBrief,
  type WorkspaceDispatchedBotMetadata,
  type WorkspaceGuardState,
  type WorkspaceHandoffBrief,
  type WorkspaceOwnerMetadata,
  type WorkspaceUsageBrief,
} from "./contracts.js";
import {
  buildForgeSearchTokens,
  type WorkspaceChangeRequestSummary,
  type WorkspaceLinkedIssue,
  type WorkspaceServicePortSummary,
} from "./forge-links.js";
import {
  groupOfProject,
  parentOf,
  sortByProjectOrder,
  subgroupsOf,
  topLevelGroups,
  type Group,
  type GroupsSlice,
} from "./groups.js";

export type SidebarGroupBy =
  | "owner"
  | "bot"
  | "host"
  | "project"
  | "pr"
  | "status"
  | "label"
  | "none";

export const SIDEBAR_BOT_SYSTEM_KEY = "__system_bot__" as const;
export const SIDEBAR_BOT_MANUAL_KEY = "__manual__" as const;

export interface SidebarWorkspaceBotParticipant {
  botId: string;
  name: string;
  shortName?: string | null;
  color?: IdentityColorName | null;
  isInitial: boolean;
  hasActiveAgent: boolean;
  hasActiveTask: boolean;
  activeAtMs: number;
  firstSeenAtMs: number;
  lastActivityAtMs: number;
  isDeleted?: boolean;
}

export interface SidebarWorkspaceBotAttribution {
  primaryBotId: string | null;
  primaryBot: SidebarWorkspaceBotParticipant | null;
  otherBots: readonly SidebarWorkspaceBotParticipant[];
  allBots: readonly SidebarWorkspaceBotParticipant[];
  isSystemBotFallback: boolean;
}
export type SidebarSortBy = "recent" | "name" | "newest";
export type SidebarSortDirection = "asc" | "desc";
export type SidebarQuickFilter = "all" | "mine" | "unclaimed" | "attention" | "bot";
export type SidebarAgentStatus =
  | "running"
  | "waiting_permission"
  | "needs_input"
  | "error"
  | "idle";
export type SidebarStatusBucket =
  | "waiting_permission"
  | "needs_input"
  | "error"
  | "unread"
  | "running"
  | "idle";

export type SidebarUrgencyBadgeKind =
  | "permission"
  | "question"
  | "stop_error"
  | "live_issue"
  | "running"
  | "delegated_running"
  | "unread"
  | "cache_warmth";

export interface SidebarUrgencyBadge {
  kind: SidebarUrgencyBadgeKind;
  tone: "danger" | "warning" | "accent" | "neutral";
  stopKind?: TurnStopKind | null;
  liveIssueKind?: LiveIssueKind | null;
  cacheWarmth?: CacheWarmthEntry | null;
  count?: number;
}

export interface SidebarWorkspaceTriageSummary {
  permissionCount: number;
  questionCount: number;
  errorCount: number;
  liveIssueCount: number;
  unreadCount: number;
  runningCount?: number;
  delegatedRunningCount: number;
  stopKind?: TurnStopKind | null;
  liveIssueKind?: LiveIssueKind | null;
  totalActionableCount: number;
  topUrgencyBadge: SidebarUrgencyBadge | null;
  cacheWarmth: CacheWarmthEntry | null;
  handoff: WorkspaceHandoffBrief | null;
  budgetStatus: BudgetStatusEntry | null;
  todoProgress?: TodoProgress | null;
  activeTurnStartedAt?: string | null;
  resultSummary?: string | null;
  lastUserMessageAt?: string | null;
}

export interface SidebarWorkspaceItem {
  key: string;
  hostId: string;
  workspaceId: string;
  hostName?: string | null;
  teamCollabEnabledOnHost: boolean;
  title: string;
  projectId?: string | null;
  projectName?: string | null;
  branch?: string | null;
  cwd?: string | null;
  isWorktree: boolean;
  gitDirty?: boolean;
  gitAhead?: number;
  gitBehind?: number;
  owner: WorkspaceOwnerMetadata | null;
  guard?: WorkspaceGuardState | null;
  usage?: WorkspaceUsageBrief | null;
  triage?: SidebarWorkspaceTriageSummary | null;
  agentStatus: SidebarAgentStatus;
  runningAgentCount: number;
  runningMainCount?: number;
  runningSubagentCount?: number;
  runningAgentSummary?: string | null;
  agentLabel?: string | null;
  modelLabel?: string | null;
  thinkingLabel?: string | null;
  labels: readonly string[];
  createdAtMs: number;
  lastActivityAtMs: number;
  lastInteractionAtMs?: number;
  pinned: boolean;
  projectKind?: "git" | "non_git" | "directory";
  gitStateKnown?: boolean;
  diffStat?: { additions: number; deletions: number } | null;
  changeRequest?: WorkspaceChangeRequestSummary | null;
  linkedIssues?: readonly WorkspaceLinkedIssue[];
  servicePorts?: readonly WorkspaceServicePortSummary[];
  setupStatus?: "running" | "completed" | "failed" | "blocked" | null;
  backgroundWorkCount?: number;
  currentModeId?: string | null;
  todoProgress?: TodoProgress | null;
  runStartedAtMs?: number | null;
  note?: string | null;
  icon?: string | null;
  color?: IdentityColorName | null;
  pendingTeam?: PendingTeamMetadata | null;
  handoffStatus?: HandoffStatus | null;
  openAnnotationCount?: number;
  openActionRequiredCount?: number;
  lineageId?: string | null;
  migratedTo?: MigratedToMetadata | null;
  naming?: EntityNamingMetadata | null;
  botAttribution?: SidebarWorkspaceBotAttribution | null;
}

export interface SidebarWorkspaceHandoffSignal {
  pendingTeam: PendingTeamMetadata | null;
  pendingTeamId: string | null;
  handoffStatus: HandoffStatus | null;
  openAnnotationCount: number;
  openActionRequiredCount: number;
  hasChangesRequested: boolean;
  hasPendingHandoff: boolean;
}

export type SidebarFilterCounts = Record<SidebarQuickFilter, number>;

export interface SidebarMemberTriageCounts {
  actionableMine: number;
  unreadMine: number;
  actionableAll: number;
  unreadAll: number;
}

export type SidebarGroupKind =
  | "pinned"
  | "mine"
  | "team"
  | "unclaimed"
  | "member"
  | "bot"
  | "dispatched_bot"
  | "manual_no_bot"
  | "external_host"
  | "host"
  | "project"
  | "pr"
  | "status"
  | "label"
  | "flat";

export type SidebarPrGroupBucket = "open" | "draft" | "merged" | "closed" | "none";

export interface SidebarGroupSection {
  id: string;
  kind: SidebarGroupKind;
  title: string;
  ownerId?: string | null;
  teamId?: string | null;
  botId?: string | null;
  botColor?: IdentityColorName | null;
  botDeleted?: boolean;
  hostId?: string | null;
  prGroup?: SidebarPrGroupBucket;
  labelKey?: string | null;
  memberProfile?: TeamMemberProfile | null;
  runningCount: number;
  todayCostUsd?: number;
  todayTurns?: number;
  budgetStatus?: BudgetStatusEntry | null;
  actionableCount?: number;
  unreadCount?: number;
  items: SidebarWorkspaceItem[];
}

export interface GroupSidebarItemsParams {
  items: readonly SidebarWorkspaceItem[];
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  sortDirection?: SidebarSortDirection;
  actingMemberId: string | null;
  actingMemberTeams?: readonly string[] | null;
  includeEmptyMineGroup?: boolean;
  manualOrder?: boolean;
  pinnedOrder?: readonly string[];
  workspaceOrder?: Readonly<Record<string, readonly string[]>>;
  sectionOrder?: Readonly<Record<string, readonly string[]>>;
  membersByHost?: ReadonlyMap<string, readonly TeamMemberProfile[]>;
  memberTodayByHost?: ReadonlyMap<string, ReadonlyMap<string, MemberTodayBrief>>;
  memberBudgetByHost?: ReadonlyMap<string, ReadonlyMap<string, BudgetStatusEntry>>;
}

function roundUsd(val: number): number {
  if (!Number.isFinite(val) || val <= 0) {
    return 0;
  }
  return Number(val.toFixed(8));
}

export interface WorkspaceRunningState {
  isMainRunning: boolean;
  isDelegatedRunning: boolean;
  isRunning: boolean;
  runningCount: number;
  delegatedRunningCount: number;
}

export function resolveWorkspaceRunningState(item: SidebarWorkspaceItem): WorkspaceRunningState {
  let mainCount = 0;
  if (item.triage?.runningCount !== undefined) {
    mainCount = item.triage.runningCount;
  } else if (item.runningAgentCount > 0) {
    mainCount = item.runningAgentCount;
  } else if (item.agentStatus === "running") {
    mainCount = 1;
  }
  const isMainRunning = mainCount > 0;
  const delegatedRunningCount = isMainRunning ? 0 : (item.triage?.delegatedRunningCount ?? 0);
  const isDelegatedRunning = delegatedRunningCount > 0;
  return {
    isMainRunning,
    isDelegatedRunning,
    isRunning: isMainRunning || isDelegatedRunning,
    runningCount: mainCount,
    delegatedRunningCount,
  };
}

export function isWorkspaceRunning(item: SidebarWorkspaceItem): boolean {
  return resolveWorkspaceRunningState(item).isRunning;
}

/**
 * 统一解析工作区在状态分组与筛选中的唯一主状态桶：
 * 1. 待审批 (`waiting_permission`)：存在权限审批请求；
 * 2. 待你回复 (`needs_input`)：Agent 提问、待输入或初始化阻塞；
 * 3. 运行时故障 (`error`)：实时卡死/死循环、错误停止或初始化失败；
 * 4. 运行中 (`running`)：主/子代理活跃执行中或工作区初始化中（运行修复优先于静态交接打回及未读）；
 * 5. 空闲态协作打回 (`error`)：交接被退回或存在待处理批注；
 * 6. 待查看 (`unread`)：本轮已完成且尚未查看；
 * 7. 空闲 (`idle`)：其余默认状态。
 */
export function resolveWorkspaceStatusBucket(item: SidebarWorkspaceItem): SidebarStatusBucket {
  const triage = item.triage;
  if ((triage?.permissionCount ?? 0) > 0 || item.agentStatus === "waiting_permission") {
    return "waiting_permission";
  }

  if (
    (triage?.questionCount ?? 0) > 0 ||
    item.agentStatus === "needs_input" ||
    item.setupStatus === "blocked"
  ) {
    return "needs_input";
  }

  if (
    (triage?.liveIssueCount ?? 0) > 0 ||
    (triage?.errorCount ?? 0) > 0 ||
    item.agentStatus === "error" ||
    item.setupStatus === "failed"
  ) {
    return "error";
  }

  if (isWorkspaceRunning(item) || item.setupStatus === "running") {
    return "running";
  }

  const handoffSignal = resolveWorkspaceHandoffSignal(item);
  if (handoffSignal.hasChangesRequested || handoffSignal.openActionRequiredCount > 0) {
    return "error";
  }

  if ((triage?.unreadCount ?? 0) > 0) {
    return "unread";
  }

  return "idle";
}

function countRunningWorkspaces(items: readonly SidebarWorkspaceItem[]): number {
  let count = 0;
  for (const item of items) {
    if (resolveWorkspaceStatusBucket(item) === "running") {
      count += 1;
    }
  }
  return count;
}

function isBotOwner(owner: WorkspaceOwnerMetadata | null | undefined): boolean {
  if (!owner) return false;
  return owner.kind === "bot" || owner.id === SYSTEM_BOT_MEMBER_ID;
}

function parseIsoTimeMs(iso: string | null | undefined): number {
  if (typeof iso !== "string" || !iso.trim()) {
    return 0;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export function isMetaBotVisibleToActor(
  metaBot: WorkspaceDispatchedBotMetadata,
  actingMemberId: string | null | undefined,
  actingMemberTeams?: readonly string[] | ReadonlySet<string> | null,
): boolean {
  if (!metaBot.botScope) {
    return false;
  }
  const actor = typeof actingMemberId === "string" ? actingMemberId.trim().toLowerCase() : "";
  if (metaBot.botScope === "personal") {
    const owner =
      typeof metaBot.ownerMemberId === "string" ? metaBot.ownerMemberId.trim().toLowerCase() : "";
    return Boolean(actor && owner && owner === actor);
  }
  const teamsArray = actingMemberTeams ? Array.from(actingMemberTeams) : [];
  return canMemberViewBot(
    {
      scope: "team",
      ownerMemberId: metaBot.ownerMemberId ?? "",
      teamSlug: metaBot.teamSlug ?? null,
      maintainerMemberIds: [],
    },
    actingMemberId ?? null,
    teamsArray,
  );
}

export function resolveWorkspaceBotAttribution(params: {
  owner: WorkspaceOwnerMetadata | null | undefined;
  metadataBot?: WorkspaceDispatchedBotMetadata | null;
  serverBrief?: WorkspaceBotSummaryBrief | null;
  botCatalogById?: ReadonlyMap<string, SidebarBotCatalogEntry> | null;
  catalogKnown?: boolean;
  actingMemberId?: string | null;
  actingMemberTeams?: readonly string[] | ReadonlySet<string> | null;
}): SidebarWorkspaceBotAttribution | null {
  const {
    owner,
    metadataBot,
    serverBrief,
    botCatalogById,
    catalogKnown = false,
    actingMemberId,
    actingMemberTeams,
  } = params;

  const teamsArray = actingMemberTeams ? Array.from(actingMemberTeams) : [];
  const serverParticipants = (serverBrief?.participants ?? []).filter((p) => {
    const catalogEntry = botCatalogById?.get(p.botId);
    if (!catalogEntry) {
      return true;
    }
    return canMemberViewBot(
      {
        scope: catalogEntry.scope,
        ownerMemberId: catalogEntry.ownerMemberId,
        teamSlug: catalogEntry.teamSlug ?? null,
        maintainerMemberIds: catalogEntry.maintainerMemberIds ?? [],
      },
      actingMemberId ?? null,
      teamsArray,
    );
  });
  const serverBotIds = new Set(serverParticipants.map((p) => p.botId));

  let visibleMetaBot: WorkspaceDispatchedBotMetadata | null = null;
  if (metadataBot) {
    const catalogEntry = botCatalogById?.get(metadataBot.botId) ?? null;
    if (catalogKnown) {
      // Server catalog is authoritative: only accept metadataBot if it is currently visible
      // in botCatalog (live bot, including bot_create_workspace-only) or in serverBrief
      // (deleted bot already verified against bot_tombstones). Never fall back to stale metadata.
      if (catalogEntry) {
        if (
          canMemberViewBot(
            {
              scope: catalogEntry.scope,
              ownerMemberId: catalogEntry.ownerMemberId,
              teamSlug: catalogEntry.teamSlug ?? null,
              maintainerMemberIds: catalogEntry.maintainerMemberIds ?? [],
            },
            actingMemberId ?? null,
            teamsArray,
          )
        ) {
          visibleMetaBot = metadataBot;
        }
      } else if (serverBotIds.has(metadataBot.botId)) {
        visibleMetaBot = metadataBot;
      }
    } else if (serverBotIds.has(metadataBot.botId)) {
      visibleMetaBot = metadataBot;
    } else if (isMetaBotVisibleToActor(metadataBot, actingMemberId, teamsArray)) {
      visibleMetaBot = metadataBot;
    }
  }

  const mergedById = new Map<string, SidebarWorkspaceBotParticipant>();

  for (const p of serverParticipants) {
    const catalogEntry = botCatalogById?.get(p.botId) ?? null;
    const metaMatch = visibleMetaBot && visibleMetaBot.botId === p.botId ? visibleMetaBot : null;
    const name = catalogEntry?.name || p.botName || metaMatch?.botName || p.botId;
    const shortName = catalogEntry?.shortName ?? p.botShortName ?? metaMatch?.botShortName ?? null;
    const color = catalogEntry?.color ?? p.color ?? null;
    const activeAgentMs = p.hasActiveAgent ? parseIsoTimeMs(p.activeAgentLastActivityAt) : 0;
    const activeTaskMs = p.hasActiveTask ? parseIsoTimeMs(p.activeTaskUpdatedAt) : 0;
    let activeAtMs = 0;
    if (p.hasActiveAgent) {
      activeAtMs = activeAgentMs;
    } else if (p.hasActiveTask) {
      activeAtMs = activeTaskMs;
    }
    const firstSeenAtMs = parseIsoTimeMs(p.firstSeenAt);
    const lastActivityAtMs = Math.max(
      parseIsoTimeMs(p.lastActivityAt),
      activeAgentMs,
      activeTaskMs,
      firstSeenAtMs,
    );
    const isDeleted = Boolean(p.isDeleted || (!catalogEntry && catalogKnown));

    mergedById.set(p.botId, {
      botId: p.botId,
      name,
      shortName,
      color,
      isInitial: Boolean(metaMatch),
      hasActiveAgent: Boolean(p.hasActiveAgent),
      hasActiveTask: Boolean(p.hasActiveTask),
      activeAtMs,
      firstSeenAtMs,
      lastActivityAtMs,
      isDeleted,
    });
  }

  if (visibleMetaBot && !mergedById.has(visibleMetaBot.botId)) {
    const catalogEntry = botCatalogById?.get(visibleMetaBot.botId) ?? null;
    const metaMs = parseIsoTimeMs(visibleMetaBot.dispatchedAt);
    mergedById.set(visibleMetaBot.botId, {
      botId: visibleMetaBot.botId,
      name: catalogEntry?.name || visibleMetaBot.botName || visibleMetaBot.botId,
      shortName: catalogEntry?.shortName ?? visibleMetaBot.botShortName ?? null,
      color: catalogEntry?.color ?? null,
      isInitial: true,
      hasActiveAgent: false,
      hasActiveTask: false,
      activeAtMs: 0,
      firstSeenAtMs: metaMs,
      lastActivityAtMs: metaMs,
      isDeleted: Boolean(!catalogEntry && catalogKnown),
    });
  } else if (visibleMetaBot) {
    const existing = mergedById.get(visibleMetaBot.botId)!;
    const metaMs = parseIsoTimeMs(visibleMetaBot.dispatchedAt);
    if (metaMs > 0 && (existing.firstSeenAtMs === 0 || metaMs < existing.firstSeenAtMs)) {
      existing.firstSeenAtMs = metaMs;
    }
    if (metaMs > existing.lastActivityAtMs) {
      existing.lastActivityAtMs = metaMs;
    }
    existing.isInitial = true;
  }

  const allParticipants = Array.from(mergedById.values());
  if (allParticipants.length === 0) {
    if (isBotOwner(owner)) {
      return {
        primaryBotId: null,
        primaryBot: null,
        otherBots: [],
        allBots: [],
        isSystemBotFallback: true,
      };
    }
    return null;
  }

  // Legacy workspaces without visible metaBot: infer earliest seen Bot as initial.
  if (!visibleMetaBot) {
    const initialSorted = [...allParticipants].sort((a, b) => {
      const aHas = a.firstSeenAtMs > 0 ? 0 : 1;
      const bHas = b.firstSeenAtMs > 0 ? 0 : 1;
      if (aHas !== bHas) return aHas - bHas;
      if (a.firstSeenAtMs !== b.firstSeenAtMs) return a.firstSeenAtMs - b.firstSeenAtMs;
      if (b.lastActivityAtMs !== a.lastActivityAtMs) return b.lastActivityAtMs - a.lastActivityAtMs;
      return a.botId.localeCompare(b.botId);
    });
    if (initialSorted[0]) {
      initialSorted[0].isInitial = true;
    }
  }

  const compareActive = (
    a: SidebarWorkspaceBotParticipant,
    b: SidebarWorkspaceBotParticipant,
  ): number => {
    if (b.activeAtMs !== a.activeAtMs) return b.activeAtMs - a.activeAtMs;
    if (a.isInitial !== b.isInitial) return a.isInitial ? -1 : 1;
    const aHas = a.firstSeenAtMs > 0 ? 0 : 1;
    const bHas = b.firstSeenAtMs > 0 ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (a.firstSeenAtMs !== b.firstSeenAtMs) return a.firstSeenAtMs - b.firstSeenAtMs;
    return a.botId.localeCompare(b.botId);
  };

  const activeAgentBots = allParticipants.filter((p) => p.hasActiveAgent);
  const activeTaskBots = allParticipants.filter((p) => p.hasActiveTask);

  let primaryBot: SidebarWorkspaceBotParticipant;
  if (activeAgentBots.length > 0) {
    primaryBot = [...activeAgentBots].sort(compareActive)[0]!;
  } else if (activeTaskBots.length > 0) {
    primaryBot = [...activeTaskBots].sort(compareActive)[0]!;
  } else {
    primaryBot = [...allParticipants].sort((a, b) => {
      if (a.isInitial !== b.isInitial) return a.isInitial ? -1 : 1;
      const aHas = a.firstSeenAtMs > 0 ? 0 : 1;
      const bHas = b.firstSeenAtMs > 0 ? 0 : 1;
      if (aHas !== bHas) return aHas - bHas;
      if (a.firstSeenAtMs !== b.firstSeenAtMs) return a.firstSeenAtMs - b.firstSeenAtMs;
      if (b.lastActivityAtMs !== a.lastActivityAtMs) return b.lastActivityAtMs - a.lastActivityAtMs;
      return a.botId.localeCompare(b.botId);
    })[0]!;
  }

  const otherBots = allParticipants
    .filter((p) => p.botId !== primaryBot.botId)
    .sort((a, b) => {
      if (a.hasActiveAgent !== b.hasActiveAgent) return a.hasActiveAgent ? -1 : 1;
      if (a.hasActiveTask !== b.hasActiveTask) return a.hasActiveTask ? -1 : 1;
      if (b.lastActivityAtMs !== a.lastActivityAtMs) return b.lastActivityAtMs - a.lastActivityAtMs;
      return a.name.localeCompare(b.name) || a.botId.localeCompare(b.botId);
    });

  return {
    primaryBotId: primaryBot.botId,
    primaryBot,
    otherBots,
    allBots: [primaryBot, ...otherBots],
    isSystemBotFallback: false,
  };
}

export function makeWorkspaceKey(hostId: string, workspaceId: string): string {
  return JSON.stringify([hostId, workspaceId]);
}

export function parseWorkspaceKey(key: string): { hostId: string; workspaceId: string } | null {
  if (typeof key !== "string" || key.length < 4) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0
    ) {
      return {
        hostId: parsed[0],
        workspaceId: parsed[1],
      };
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeTeamSet(
  teams: readonly string[] | ReadonlySet<string> | null | undefined,
): Set<string> {
  const result = new Set<string>();
  if (!teams) {
    return result;
  }
  for (const raw of teams) {
    const slug = normalizeTeamSlug(raw);
    if (slug) {
      result.add(slug);
    }
  }
  return result;
}

export function resolveMemberTeams(
  memberId: string | null | undefined,
  membersSource?:
    | ReadonlyMap<string, readonly TeamMemberProfile[]>
    | readonly TeamMemberProfile[]
    | null,
): string[] {
  const normalizedId = memberId?.trim();
  if (!normalizedId || !membersSource) {
    return [];
  }
  const seen = new Set<string>();
  const collect = (roster: readonly TeamMemberProfile[]) => {
    for (const member of roster) {
      if (member.id !== normalizedId || !member.teams) {
        continue;
      }
      for (const rawTeam of member.teams) {
        const slug = normalizeTeamSlug(rawTeam);
        if (slug) {
          seen.add(slug);
        }
      }
    }
  };
  if (Array.isArray(membersSource)) {
    collect(membersSource);
  } else {
    for (const roster of (
      membersSource as ReadonlyMap<string, readonly TeamMemberProfile[]>
    ).values()) {
      collect(roster);
    }
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b));
}

export function isWorkspacePendingForMemberTeams(
  item: SidebarWorkspaceItem,
  actingMemberTeams?: readonly string[] | ReadonlySet<string> | null,
): boolean {
  const pendingTeamId = normalizeTeamSlug(
    item.pendingTeam?.teamId ?? item.triage?.handoff?.pendingTeamId,
  );
  if (!pendingTeamId || !actingMemberTeams) {
    return false;
  }
  const teamSet = normalizeTeamSet(actingMemberTeams);
  return teamSet.has(pendingTeamId);
}

export function resolveWorkspaceHandoffSignal(
  item: SidebarWorkspaceItem,
): SidebarWorkspaceHandoffSignal {
  const brief = item.triage?.handoff ?? null;
  const pendingTeam = item.pendingTeam ?? null;
  const pendingTeamId = normalizeTeamSlug(pendingTeam?.teamId ?? brief?.pendingTeamId);
  const handoffStatus =
    item.handoffStatus ?? pendingTeam?.status ?? brief?.status ?? brief?.pendingTeamStatus ?? null;
  const openAnnotationCount = Math.max(
    0,
    item.openAnnotationCount ?? brief?.openAnnotationCount ?? 0,
  );
  const openActionRequiredCount = Math.max(
    0,
    item.openActionRequiredCount ?? brief?.openActionRequiredCount ?? 0,
  );
  const hasChangesRequested =
    handoffStatus === "changes_requested" || pendingTeam?.status === "changes_requested";
  const hasPendingHandoff =
    pendingTeamId !== null ||
    handoffStatus === "handed_off" ||
    handoffStatus === "changes_requested";

  return {
    pendingTeam,
    pendingTeamId,
    handoffStatus,
    openAnnotationCount,
    openActionRequiredCount,
    hasChangesRequested,
    hasPendingHandoff,
  };
}

export function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepJsonEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) {
      return false;
    }
    if (!deepJsonEqual(objA[key], objB[key])) {
      return false;
    }
  }
  return true;
}

const searchCandidatesCache = new WeakMap<SidebarWorkspaceItem, readonly string[]>();

function getSidebarSearchCandidates(item: SidebarWorkspaceItem): readonly string[] {
  const cached = searchCandidatesCache.get(item);
  if (cached) {
    return cached;
  }

  const candidates: string[] = [];
  if (item.title) candidates.push(item.title.toLowerCase());
  if (item.projectName) candidates.push(item.projectName.toLowerCase());
  if (item.branch) candidates.push(item.branch.toLowerCase());
  if (item.cwd) candidates.push(item.cwd.toLowerCase());
  if (item.owner) {
    candidates.push(`@${item.owner.id.toLowerCase()}`);
    candidates.push(item.owner.id.toLowerCase());
    if (item.owner.name) {
      candidates.push(item.owner.name.toLowerCase());
    }
  }
  if (item.botAttribution && item.botAttribution.allBots.length > 0) {
    for (const bot of item.botAttribution.allBots) {
      candidates.push(`bot:${bot.botId.toLowerCase()}`);
      candidates.push(bot.botId.toLowerCase());
      if (bot.name) {
        candidates.push(bot.name.toLowerCase());
      }
      if (bot.shortName) {
        candidates.push(bot.shortName.toLowerCase());
      }
    }
  }
  const pendingTeamId = normalizeTeamSlug(
    item.pendingTeam?.teamId ?? item.triage?.handoff?.pendingTeamId,
  );
  if (pendingTeamId) {
    candidates.push(formatTeamWorkspaceLabel(pendingTeamId));
    candidates.push(`team:${pendingTeamId}`);
    candidates.push(pendingTeamId);
  }
  for (const label of item.labels) {
    if (label) {
      candidates.push(label.toLowerCase());
    }
  }
  if (item.note) {
    candidates.push(item.note.toLowerCase());
  }
  if (item.changeRequest || (item.linkedIssues && item.linkedIssues.length > 0)) {
    for (const forgeToken of buildForgeSearchTokens(item.changeRequest, item.linkedIssues)) {
      candidates.push(forgeToken);
    }
  }

  searchCandidatesCache.set(item, candidates);
  return candidates;
}

export function matchesSidebarSearch(item: SidebarWorkspaceItem, rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return true;
  }

  const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return true;
  }

  const candidates = getSidebarSearchCandidates(item);

  for (const token of tokens) {
    let matchedToken = false;
    for (const candidate of candidates) {
      if (candidate.includes(token)) {
        matchedToken = true;
        break;
      }
    }
    if (!matchedToken) {
      return false;
    }
  }

  return true;
}

export function resolveWorkspaceTopUrgencyBadge(input: {
  permissionCount: number;
  questionCount: number;
  errorCount: number;
  stopKind?: TurnStopKind | null;
  liveIssueCount: number;
  liveIssueKind?: LiveIssueKind | null;
  runningCount?: number;
  delegatedRunningCount?: number;
  unreadCount: number;
  cacheWarmth?: CacheWarmthEntry | null;
}): SidebarUrgencyBadge | null {
  if (input.permissionCount > 0) {
    return {
      kind: "permission",
      tone: "warning",
      count: input.permissionCount,
    };
  }
  if (input.questionCount > 0) {
    return {
      kind: "question",
      tone: "warning",
      count: input.questionCount,
    };
  }
  if (input.errorCount > 0) {
    return {
      kind: "stop_error",
      tone: "danger",
      stopKind: input.stopKind ?? null,
      count: input.errorCount,
    };
  }
  if (input.liveIssueCount > 0) {
    return {
      kind: "live_issue",
      tone: "danger",
      liveIssueKind: input.liveIssueKind ?? null,
      count: input.liveIssueCount,
    };
  }
  if ((input.runningCount ?? 0) > 0) {
    return {
      kind: "running",
      tone: "accent",
      count: input.runningCount,
    };
  }
  if ((input.delegatedRunningCount ?? 0) > 0) {
    return {
      kind: "delegated_running",
      tone: "accent",
      count: input.delegatedRunningCount,
    };
  }
  if (input.unreadCount > 0) {
    return {
      kind: "unread",
      tone: "accent",
      count: input.unreadCount,
    };
  }
  if (input.cacheWarmth && input.cacheWarmth.state !== "cold" && !input.cacheWarmth.compacted) {
    return {
      kind: "cache_warmth",
      tone: input.cacheWarmth.state === "expiring" ? "warning" : "neutral",
      cacheWarmth: input.cacheWarmth,
    };
  }
  return null;
}

export function resolveInitialSidebarQuickFilter(
  actingMemberId: string | null,
): SidebarQuickFilter {
  return actingMemberId ? "mine" : "all";
}

export function resolveQuickFilterOnPerspectiveChange(
  current: SidebarQuickFilter,
  nextMemberId: string | null,
  pendingMineAfterPick: boolean,
): SidebarQuickFilter {
  if (!nextMemberId) {
    return current === "mine" ? "all" : current;
  }
  if (pendingMineAfterPick || current === "all") {
    return "mine";
  }
  return current;
}

export function resolveQuickFilterOnMemberHydration(
  current: SidebarQuickFilter,
  prevMemberId: string | null,
  nextMemberId: string | null,
  userExplicitlyChanged: boolean,
): SidebarQuickFilter {
  if (!nextMemberId) {
    return current === "mine" ? "all" : current;
  }
  if (prevMemberId === null && !userExplicitlyChanged && current === "all") {
    return "mine";
  }
  return current;
}

/** 返回是否属于需要用户认领介入的 Commit/Push 拦截（排除策略性的共享主目录提示 `shared_main_checkout`）。 */
export function isActionableCommitBlock(guard?: WorkspaceGuardState | null): boolean {
  return Boolean(guard?.commitPushBlocked) && guard?.blockReason !== "shared_main_checkout";
}

export function matchesQuickFilter(
  item: SidebarWorkspaceItem,
  filter: SidebarQuickFilter,
  actingMemberId: string | null,
  actingMemberTeams?: readonly string[] | ReadonlySet<string> | null,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "mine":
      return (
        Boolean(actingMemberId) &&
        (item.owner?.id === actingMemberId ||
          isWorkspacePendingForMemberTeams(item, actingMemberTeams))
      );
    case "unclaimed":
      return item.teamCollabEnabledOnHost && item.owner === null;
    case "attention": {
      const handoffSignal = resolveWorkspaceHandoffSignal(item);
      return (
        item.agentStatus === "waiting_permission" ||
        item.agentStatus === "needs_input" ||
        item.agentStatus === "error" ||
        isActionableCommitBlock(item.guard) ||
        Boolean(item.triage && item.triage.totalActionableCount > 0) ||
        handoffSignal.hasChangesRequested ||
        handoffSignal.openActionRequiredCount > 0
      );
    }
    case "bot":
      return isBotOwner(item.owner) || (item.botAttribution?.allBots.length ?? 0) > 0;
  }
}

export function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface SidebarFilterSummaryResult {
  readonly filterCounts: SidebarFilterCounts;
  readonly memberTriageCounts: SidebarMemberTriageCounts;
  readonly secondaryAlertCount: number;
  readonly filteredItems: SidebarWorkspaceItem[];
}

function scanSidebarFilterSummary(input: {
  items: readonly SidebarWorkspaceItem[];
  searchQuery: string;
  quickFilter: SidebarQuickFilter;
  actingMemberId: string | null;
  actingMemberTeams?: readonly string[] | ReadonlySet<string> | null;
  matchesExtraFilter?: (item: SidebarWorkspaceItem) => boolean;
  collectFilteredItems: boolean;
}): SidebarFilterSummaryResult {
  const filterCounts: SidebarFilterCounts = {
    all: 0,
    mine: 0,
    unclaimed: 0,
    attention: 0,
    bot: 0,
  };
  let actionableMine = 0;
  let unreadMine = 0;
  let actionableAll = 0;
  let unreadAll = 0;
  let secondaryAlertCount = 0;
  const filteredItems: SidebarWorkspaceItem[] = [];

  for (const item of input.items) {
    if (!matchesSidebarSearch(item, input.searchQuery)) {
      continue;
    }

    filterCounts.all += 1;
    const isMine = matchesQuickFilter(item, "mine", input.actingMemberId, input.actingMemberTeams);
    const isUnclaimed = matchesQuickFilter(
      item,
      "unclaimed",
      input.actingMemberId,
      input.actingMemberTeams,
    );
    const isAttention = matchesQuickFilter(
      item,
      "attention",
      input.actingMemberId,
      input.actingMemberTeams,
    );
    const isBot = matchesQuickFilter(item, "bot", input.actingMemberId, input.actingMemberTeams);

    if (isMine) filterCounts.mine += 1;
    if (isUnclaimed) filterCounts.unclaimed += 1;
    if (isAttention) filterCounts.attention += 1;
    if (isBot) filterCounts.bot += 1;
    if (isUnclaimed || isAttention) {
      secondaryAlertCount += 1;
    }

    const triage = item.triage;
    if (triage) {
      actionableAll += triage.totalActionableCount;
      unreadAll += triage.unreadCount;
      if (
        input.actingMemberId &&
        (item.owner?.id === input.actingMemberId ||
          isWorkspacePendingForMemberTeams(item, input.actingMemberTeams))
      ) {
        actionableMine += triage.totalActionableCount;
        unreadMine += triage.unreadCount;
      }
    }

    if (input.collectFilteredItems) {
      const matchesSelectedQuick =
        input.quickFilter === "all" ||
        (input.quickFilter === "mine" && isMine) ||
        (input.quickFilter === "unclaimed" && isUnclaimed) ||
        (input.quickFilter === "attention" && isAttention) ||
        (input.quickFilter === "bot" && isBot);

      if (matchesSelectedQuick && (!input.matchesExtraFilter || input.matchesExtraFilter(item))) {
        filteredItems.push(item);
      }
    }
  }

  return {
    filterCounts,
    memberTriageCounts: {
      actionableMine,
      unreadMine,
      actionableAll,
      unreadAll,
    },
    secondaryAlertCount,
    filteredItems,
  };
}

export function computeSidebarFilterSummary(input: {
  items: readonly SidebarWorkspaceItem[];
  searchQuery: string;
  quickFilter: SidebarQuickFilter;
  actingMemberId: string | null;
  actingMemberTeams?: readonly string[] | ReadonlySet<string> | null;
  matchesExtraFilter?: (item: SidebarWorkspaceItem) => boolean;
}): SidebarFilterSummaryResult {
  return scanSidebarFilterSummary({
    ...input,
    collectFilteredItems: true,
  });
}

export function computeMemberTriageCounts(
  items: readonly SidebarWorkspaceItem[],
  searchQuery: string,
  actingMemberId: string | null,
  actingMemberTeams?: readonly string[] | ReadonlySet<string> | null,
): SidebarMemberTriageCounts {
  return scanSidebarFilterSummary({
    items,
    searchQuery,
    quickFilter: "all",
    actingMemberId,
    actingMemberTeams,
    collectFilteredItems: false,
  }).memberTriageCounts;
}

export function computeQuickFilterCounts(
  items: readonly SidebarWorkspaceItem[],
  searchQuery: string,
  actingMemberId: string | null,
  actingMemberTeams?: readonly string[] | ReadonlySet<string> | null,
): SidebarFilterCounts {
  return scanSidebarFilterSummary({
    items,
    searchQuery,
    quickFilter: "all",
    actingMemberId,
    actingMemberTeams,
    collectFilteredItems: false,
  }).filterCounts;
}

export function computeSecondaryAlertCount(
  items: readonly SidebarWorkspaceItem[],
  searchQuery: string,
  actingMemberId: string | null,
  actingMemberTeams?: readonly string[] | ReadonlySet<string> | null,
): number {
  return scanSidebarFilterSummary({
    items,
    searchQuery,
    quickFilter: "all",
    actingMemberId,
    actingMemberTeams,
    collectFilteredItems: false,
  }).secondaryAlertCount;
}

function compareWorkspaceKeys(aKey: string, bKey: string): number {
  if (aKey < bKey) {
    return -1;
  }
  if (aKey > bKey) {
    return 1;
  }
  return 0;
}

export function resolveWorkspaceInteractionAtMs(
  item: Pick<SidebarWorkspaceItem, "lastInteractionAtMs" | "lastActivityAtMs">,
): number {
  return typeof item.lastInteractionAtMs === "number" && Number.isFinite(item.lastInteractionAtMs)
    ? item.lastInteractionAtMs
    : item.lastActivityAtMs;
}

export function sortSidebarItems(
  items: readonly SidebarWorkspaceItem[],
  sortBy: SidebarSortBy,
  sortDirection: SidebarSortDirection = "asc",
): SidebarWorkspaceItem[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }

    let cmp = 0;
    if (sortBy === "recent") {
      const aInteraction = resolveWorkspaceInteractionAtMs(a);
      const bInteraction = resolveWorkspaceInteractionAtMs(b);
      if (bInteraction !== aInteraction) {
        cmp = bInteraction - aInteraction;
      }
    } else if (sortBy === "name") {
      const titleCmp = a.title.localeCompare(b.title);
      if (titleCmp !== 0) {
        cmp = titleCmp;
      }
    } else if (sortBy === "newest") {
      if (b.createdAtMs !== a.createdAtMs) {
        cmp = b.createdAtMs - a.createdAtMs;
      }
    }

    if (cmp === 0) {
      cmp = compareWorkspaceKeys(a.key, b.key);
    }
    if (cmp === 0) {
      return 0;
    }
    return sortDirection === "desc" ? -cmp : cmp;
  });
}

function dedupeNonEmptyKeys(keys: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/**
 * Reorder items according to `storedOrder` (ranked first in exact stored order),
 * while preserving the fallback order of `items` for any items not present in `storedOrder`.
 */
export function applyStoredOrder<T>(
  items: readonly T[],
  storedOrder: readonly string[],
  keyOf: (item: T) => string = (item) =>
    typeof item === "string" ? item : (item as { key: string }).key,
): T[] {
  if (items.length <= 1 || storedOrder.length === 0) {
    return [...items];
  }
  const rankMap = new Map<string, number>();
  for (const key of storedOrder) {
    if (key && !rankMap.has(key)) {
      rankMap.set(key, rankMap.size);
    }
  }
  if (rankMap.size === 0) {
    return [...items];
  }

  const ordered: Array<{ item: T; rank: number }> = [];
  const unordered: T[] = [];
  for (const item of items) {
    const rank = rankMap.get(keyOf(item));
    if (rank !== undefined) {
      ordered.push({ item, rank });
    } else {
      unordered.push(item);
    }
  }
  if (ordered.length === 0) {
    return [...items];
  }
  ordered.sort((a, b) => a.rank - b.rank);
  return [...ordered.map((entry) => entry.item), ...unordered];
}

/**
 * Move `fromKey` to `toKey` within a deduplicated key array.
 * When `position` is omitted, uses standard index-move semantics;
 * when `"before"` or `"after"` is supplied, places `fromKey` directly adjacent to `toKey`.
 */
export function moveKey(
  keys: readonly string[],
  fromKey: string,
  toKey: string,
  position?: "before" | "after",
): string[] {
  const unique = dedupeNonEmptyKeys(keys);
  if (!fromKey || !toKey || fromKey === toKey) {
    return unique;
  }
  const fromIdx = unique.indexOf(fromKey);
  const toIdx = unique.indexOf(toKey);
  if (fromIdx === -1 || toIdx === -1) {
    return unique;
  }
  const next = [...unique];
  next.splice(fromIdx, 1);
  const updatedToIdx = next.indexOf(toKey);
  if (updatedToIdx === -1) {
    return unique;
  }
  let insertIdx: number;
  if (position === "before") {
    insertIdx = updatedToIdx;
  } else if (position === "after") {
    insertIdx = updatedToIdx + 1;
  } else {
    insertIdx = fromIdx < toIdx ? updatedToIdx + 1 : updatedToIdx;
  }
  next.splice(insertIdx, 0, fromKey);
  return next;
}

/**
 * Merge a reordered slice of currently-visible keys back into `storedKeys`
 * so any items temporarily hidden by search/filters keep their relative slots.
 */
export function mergeVisibleOrder(
  storedKeys: readonly string[],
  visibleReorderedKeys: readonly string[],
): string[] {
  const cleanStored = dedupeNonEmptyKeys(storedKeys);
  const cleanVisible = dedupeNonEmptyKeys(visibleReorderedKeys);
  if (cleanVisible.length === 0) {
    return cleanStored;
  }
  if (cleanStored.length === 0) {
    return cleanVisible;
  }

  const storedSet = new Set(cleanStored);
  const visibleSet = new Set(cleanVisible);

  const leadingNew: string[] = [];
  const anchoredChunks: string[][] = [];
  let seenFirstStored = false;
  for (const key of cleanVisible) {
    if (storedSet.has(key)) {
      seenFirstStored = true;
      anchoredChunks.push([key]);
    } else if (!seenFirstStored) {
      leadingNew.push(key);
    } else {
      anchoredChunks[anchoredChunks.length - 1]!.push(key);
    }
  }

  if (anchoredChunks.length === 0) {
    return [...cleanStored, ...leadingNew];
  }

  const result: string[] = [];
  let chunkIdx = 0;
  for (const storedKey of cleanStored) {
    if (!visibleSet.has(storedKey)) {
      result.push(storedKey);
      continue;
    }
    if (chunkIdx === 0 && leadingNew.length > 0) {
      result.push(...leadingNew);
    }
    const chunk = anchoredChunks[chunkIdx];
    if (chunk) {
      result.push(...chunk);
    }
    chunkIdx += 1;
  }
  return result;
}

function resolveMemberProfileAcrossHosts(
  ownerId: string,
  membersByHost: ReadonlyMap<string, readonly TeamMemberProfile[]> | undefined,
  preferredHostIds?: Iterable<string>,
): TeamMemberProfile | null {
  if (!membersByHost) {
    return null;
  }
  if (preferredHostIds) {
    for (const hostId of preferredHostIds) {
      const roster = membersByHost.get(hostId);
      const found = roster?.find((m) => m.id === ownerId);
      if (found) return found;
    }
  }
  for (const roster of membersByHost.values()) {
    const found = roster.find((m) => m.id === ownerId);
    if (found) return found;
  }
  return null;
}

function computeOwnerTodayCostUsd(
  ownerIds: readonly string[],
  groupItems: readonly SidebarWorkspaceItem[],
  memberTodayByHost: ReadonlyMap<string, ReadonlyMap<string, MemberTodayBrief>> | undefined,
): number | undefined {
  if (memberTodayByHost) {
    let total = 0;
    const uniqueOwnerIds = new Set(ownerIds);
    for (const hostTodayMap of memberTodayByHost.values()) {
      for (const ownerId of uniqueOwnerIds) {
        const brief = hostTodayMap.get(ownerId);
        if (brief && Number.isFinite(brief.costTodayUsd) && brief.costTodayUsd > 0) {
          total += brief.costTodayUsd;
        }
      }
    }
    for (const item of groupItems) {
      if (!memberTodayByHost.has(item.hostId) && item.usage?.todayCostUsd) {
        total += item.usage.todayCostUsd;
      }
    }
    return roundUsd(total);
  }

  let hasUsage = false;
  let fallbackTotal = 0;
  for (const item of groupItems) {
    if (item.usage != null) {
      hasUsage = true;
      if (Number.isFinite(item.usage.todayCostUsd) && item.usage.todayCostUsd > 0) {
        fallbackTotal += item.usage.todayCostUsd;
      }
    }
  }
  return hasUsage ? roundUsd(fallbackTotal) : undefined;
}

function computeOwnerTodayTurns(
  ownerIds: readonly string[],
  memberTodayByHost: ReadonlyMap<string, ReadonlyMap<string, MemberTodayBrief>> | undefined,
): number | undefined {
  if (!memberTodayByHost) {
    return undefined;
  }
  let total = 0;
  const uniqueOwnerIds = new Set(ownerIds);
  for (const hostTodayMap of memberTodayByHost.values()) {
    for (const ownerId of uniqueOwnerIds) {
      const brief = hostTodayMap.get(ownerId);
      if (brief && Number.isFinite(brief.turnsToday) && brief.turnsToday > 0) {
        total += Math.floor(brief.turnsToday);
      }
    }
  }
  return total;
}

function budgetLevelRank(level: BudgetStatusEntry["level"]): number {
  if (level === "limit_100") return 2;
  if (level === "warn_80") return 1;
  return 0;
}

function resolveOwnerBudgetStatus(
  ownerIds: readonly string[],
  memberTodayByHost: ReadonlyMap<string, ReadonlyMap<string, MemberTodayBrief>> | undefined,
  memberBudgetByHost: ReadonlyMap<string, ReadonlyMap<string, BudgetStatusEntry>> | undefined,
): BudgetStatusEntry | null {
  const uniqueIds = new Set(ownerIds);
  let best: BudgetStatusEntry | null = null;

  const consider = (candidate: BudgetStatusEntry | null | undefined) => {
    if (!candidate) return;
    if (!best) {
      best = candidate;
      return;
    }
    const candRank = budgetLevelRank(candidate.level);
    const bestRank = budgetLevelRank(best.level);
    if (candRank > bestRank || (candRank === bestRank && candidate.ratio > best.ratio)) {
      best = candidate;
    }
  };

  if (memberTodayByHost) {
    for (const hostMap of memberTodayByHost.values()) {
      for (const ownerId of uniqueIds) {
        consider(hostMap.get(ownerId)?.budgetStatus);
      }
    }
  }
  if (memberBudgetByHost) {
    for (const hostMap of memberBudgetByHost.values()) {
      for (const ownerId of uniqueIds) {
        consider(hostMap.get(ownerId));
      }
    }
  }
  return best;
}

function sumSectionTriageCounts(items: readonly SidebarWorkspaceItem[]): {
  actionableCount: number;
  unreadCount: number;
} {
  let actionableCount = 0;
  let unreadCount = 0;
  for (const item of items) {
    if (item.triage) {
      actionableCount += item.triage.totalActionableCount;
      unreadCount += item.triage.unreadCount;
    }
  }
  return { actionableCount, unreadCount };
}

const STATUS_GROUP_ORDER: ReadonlyArray<{ status: SidebarStatusBucket; title: string }> = [
  { status: "waiting_permission", title: "Needs Approval" },
  { status: "needs_input", title: "Needs Input" },
  { status: "error", title: "Error" },
  { status: "unread", title: "Unread" },
  { status: "running", title: "Running" },
  { status: "idle", title: "Idle" },
];

const PR_GROUP_ORDER: ReadonlyArray<{ bucket: SidebarPrGroupBucket; title: string }> = [
  { bucket: "open", title: "Open PRs" },
  { bucket: "draft", title: "Draft PRs" },
  { bucket: "merged", title: "Merged PRs" },
  { bucket: "closed", title: "Closed PRs" },
  { bucket: "none", title: "No PR" },
];

function resolveItemPrGroupBucket(item: SidebarWorkspaceItem): SidebarPrGroupBucket {
  const st = item.changeRequest?.state;
  if (st === "open" || st === "draft" || st === "merged" || st === "closed") {
    return st;
  }
  return "none";
}

export function buildPinnedSection(
  allItems: readonly SidebarWorkspaceItem[],
  sortBy: SidebarSortBy,
  pinnedOrder?: readonly string[],
  sortDirection: SidebarSortDirection = "asc",
): {
  pinnedSection: SidebarGroupSection | null;
  unpinnedItems: SidebarWorkspaceItem[];
} {
  const pinnedItems: SidebarWorkspaceItem[] = [];
  const unpinnedItems: SidebarWorkspaceItem[] = [];
  for (const item of allItems) {
    if (item.pinned) {
      pinnedItems.push(item);
    } else {
      unpinnedItems.push(item);
    }
  }

  let pinnedSection: SidebarGroupSection | null = null;
  if (pinnedItems.length > 0) {
    const sortedPinned = sortSidebarItems(pinnedItems, sortBy, sortDirection);
    const orderedPinned = applyStoredOrder(sortedPinned, pinnedOrder ?? [], (i) => i.key);
    const triageStats = sumSectionTriageCounts(orderedPinned);
    pinnedSection = {
      id: "pinned",
      kind: "pinned",
      title: "Pinned",
      runningCount: countRunningWorkspaces(orderedPinned),
      ...(triageStats.actionableCount > 0 ? { actionableCount: triageStats.actionableCount } : {}),
      ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
      items: orderedPinned,
    };
  }

  return { pinnedSection, unpinnedItems };
}

export function groupSidebarItems(params: GroupSidebarItemsParams): SidebarGroupSection[] {
  const {
    items: allItems,
    groupBy,
    sortBy,
    sortDirection = "asc",
    actingMemberId,
    actingMemberTeams,
    includeEmptyMineGroup = false,
    manualOrder = false,
    pinnedOrder,
    workspaceOrder,
    sectionOrder,
    membersByHost,
    memberTodayByHost,
    memberBudgetByHost,
  } = params;

  const { pinnedSection, unpinnedItems: items } = buildPinnedSection(
    allItems,
    sortBy,
    pinnedOrder,
    sortDirection,
  );

  const finalizeSections = (grouped: SidebarGroupSection[]): SidebarGroupSection[] => {
    const storedSectionOrder = groupBy !== "none" ? sectionOrder?.[groupBy] : undefined;
    const sectionOrdered =
      storedSectionOrder && storedSectionOrder.length > 0 && grouped.length > 1
        ? applyStoredOrder(grouped, storedSectionOrder, (sec) => sec.id)
        : grouped;
    const orderedGroups = manualOrder
      ? sectionOrdered.map((sec) => {
          const stored = workspaceOrder?.[sec.id];
          if (!stored || stored.length === 0 || sec.items.length <= 1) {
            return sec;
          }
          return {
            ...sec,
            items: applyStoredOrder(sec.items, stored, (i) => i.key),
          };
        })
      : sectionOrdered;
    return pinnedSection ? [pinnedSection, ...orderedGroups] : orderedGroups;
  };

  if (groupBy === "none") {
    if (items.length === 0) {
      return finalizeSections([]);
    }
    const sorted = sortSidebarItems(items, sortBy, sortDirection);
    const triageStats = sumSectionTriageCounts(sorted);
    return finalizeSections([
      {
        id: "flat",
        kind: "flat",
        title: "Workspaces",
        runningCount: countRunningWorkspaces(sorted),
        ...(triageStats.actionableCount > 0
          ? { actionableCount: triageStats.actionableCount }
          : {}),
        ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
        items: sorted,
      },
    ]);
  }

  if (groupBy === "bot") {
    const botBuckets = new Map<
      string,
      {
        title: string;
        color: IdentityColorName | null;
        isDeleted: boolean;
        items: SidebarWorkspaceItem[];
      }
    >();
    const systemBotItems: SidebarWorkspaceItem[] = [];
    const manualItems: SidebarWorkspaceItem[] = [];

    for (const item of items) {
      const primary = item.botAttribution?.primaryBot ?? null;
      if (primary) {
        let bucket = botBuckets.get(primary.botId);
        if (!bucket) {
          bucket = {
            title: primary.name || primary.botId,
            color: primary.color ?? null,
            isDeleted: Boolean(primary.isDeleted),
            items: [],
          };
          botBuckets.set(primary.botId, bucket);
        } else {
          if (bucket.isDeleted && !primary.isDeleted) {
            bucket.isDeleted = false;
            bucket.title = primary.name || primary.botId;
          } else if (
            bucket.title === primary.botId &&
            primary.name &&
            primary.name !== primary.botId
          ) {
            bucket.title = primary.name;
          }
          if (!bucket.color && primary.color) {
            bucket.color = primary.color;
          }
        }
        bucket.items.push(item);
      } else if (item.botAttribution?.isSystemBotFallback || isBotOwner(item.owner)) {
        systemBotItems.push(item);
      } else {
        manualItems.push(item);
      }
    }

    const sortedBots = Array.from(botBuckets.entries()).sort(([idA, a], [idB, b]) => {
      if (a.isDeleted !== b.isDeleted) {
        return a.isDeleted ? 1 : -1;
      }
      return a.title.localeCompare(b.title) || idA.localeCompare(idB);
    });

    const sections: SidebarGroupSection[] = sortedBots.map(([botId, bucket]) => {
      const sortedItems = sortSidebarItems(bucket.items, sortBy, sortDirection);
      const triageStats = sumSectionTriageCounts(sortedItems);
      return {
        id: `bot:${botId}`,
        kind: "dispatched_bot",
        botId,
        botColor: bucket.color,
        botDeleted: bucket.isDeleted,
        title: bucket.title,
        runningCount: countRunningWorkspaces(sortedItems),
        ...(triageStats.actionableCount > 0
          ? { actionableCount: triageStats.actionableCount }
          : {}),
        ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
        items: sortedItems,
      };
    });

    if (systemBotItems.length > 0) {
      const sortedSys = sortSidebarItems(systemBotItems, sortBy, sortDirection);
      const triageStats = sumSectionTriageCounts(sortedSys);
      sections.push({
        id: `bot:${SIDEBAR_BOT_SYSTEM_KEY}`,
        kind: "dispatched_bot",
        botId: SIDEBAR_BOT_SYSTEM_KEY,
        title: sortedSys[0]?.owner?.name || SYSTEM_BOT_DEFAULT_NAME,
        ownerId: SYSTEM_BOT_MEMBER_ID,
        runningCount: countRunningWorkspaces(sortedSys),
        ...(triageStats.actionableCount > 0
          ? { actionableCount: triageStats.actionableCount }
          : {}),
        ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
        items: sortedSys,
      });
    }

    if (manualItems.length > 0) {
      const sortedManual = sortSidebarItems(manualItems, sortBy, sortDirection);
      const triageStats = sumSectionTriageCounts(sortedManual);
      sections.push({
        id: `bot:${SIDEBAR_BOT_MANUAL_KEY}`,
        kind: "manual_no_bot",
        title: "Manual / No Bot",
        runningCount: countRunningWorkspaces(sortedManual),
        ...(triageStats.actionableCount > 0
          ? { actionableCount: triageStats.actionableCount }
          : {}),
        ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
        items: sortedManual,
      });
    }

    return finalizeSections(sections);
  }

  if (groupBy === "host") {
    const buckets = new Map<string, { title: string; items: SidebarWorkspaceItem[] }>();
    for (const item of items) {
      const hostKey = item.hostId || "local";
      const displayName = item.hostName?.trim() || hostKey;
      let existing = buckets.get(hostKey);
      if (!existing) {
        existing = { title: displayName, items: [] };
        buckets.set(hostKey, existing);
      } else if (existing.title === hostKey && displayName !== hostKey) {
        existing.title = displayName;
      }
      existing.items.push(item);
    }

    const sortedHostEntries = Array.from(buckets.entries()).sort(
      ([idA, bucketA], [idB, bucketB]) =>
        bucketA.title.localeCompare(bucketB.title) || idA.localeCompare(idB),
    );

    return finalizeSections(
      sortedHostEntries.map(([hostId, bucket]) => {
        const sortedItems = sortSidebarItems(bucket.items, sortBy, sortDirection);
        const triageStats = sumSectionTriageCounts(sortedItems);
        return {
          id: `host:${hostId}`,
          kind: "host",
          hostId,
          title: bucket.title,
          runningCount: countRunningWorkspaces(sortedItems),
          ...(triageStats.actionableCount > 0
            ? { actionableCount: triageStats.actionableCount }
            : {}),
          ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
          items: sortedItems,
        };
      }),
    );
  }

  if (groupBy === "pr") {
    const buckets = new Map<SidebarPrGroupBucket, SidebarWorkspaceItem[]>();
    for (const item of items) {
      const bucketKey = resolveItemPrGroupBucket(item);
      let list = buckets.get(bucketKey);
      if (!list) {
        list = [];
        buckets.set(bucketKey, list);
      }
      list.push(item);
    }

    const sections: SidebarGroupSection[] = [];
    for (const { bucket, title } of PR_GROUP_ORDER) {
      const raw = buckets.get(bucket);
      if (!raw || raw.length === 0) continue;
      const sortedItems = sortSidebarItems(raw, sortBy, sortDirection);
      const triageStats = sumSectionTriageCounts(sortedItems);
      sections.push({
        id: `pr:${bucket}`,
        kind: "pr",
        prGroup: bucket,
        title,
        runningCount: countRunningWorkspaces(sortedItems),
        ...(triageStats.actionableCount > 0
          ? { actionableCount: triageStats.actionableCount }
          : {}),
        ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
        items: sortedItems,
      });
    }
    return finalizeSections(sections);
  }

  if (groupBy === "project") {
    const buckets = new Map<string, SidebarWorkspaceItem[]>();
    for (const item of items) {
      const name = item.projectName?.trim() ? item.projectName.trim() : "Uncategorized";
      let list = buckets.get(name);
      if (!list) {
        list = [];
        buckets.set(name, list);
      }
      list.push(item);
    }

    const sortedProjectNames = Array.from(buckets.keys()).sort((a, b) => {
      const aUncat = a === "Uncategorized";
      const bUncat = b === "Uncategorized";
      if (aUncat !== bUncat) {
        return aUncat ? 1 : -1;
      }
      return a.localeCompare(b);
    });

    return finalizeSections(
      sortedProjectNames.map((projectTitle) => {
        const sortedItems = sortSidebarItems(
          buckets.get(projectTitle) ?? [],
          sortBy,
          sortDirection,
        );
        const triageStats = sumSectionTriageCounts(sortedItems);
        return {
          id: `project:${projectTitle}`,
          kind: "project",
          title: projectTitle,
          runningCount: countRunningWorkspaces(sortedItems),
          ...(triageStats.actionableCount > 0
            ? { actionableCount: triageStats.actionableCount }
            : {}),
          ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
          items: sortedItems,
        };
      }),
    );
  }

  if (groupBy === "status") {
    const buckets = new Map<SidebarStatusBucket, SidebarWorkspaceItem[]>();
    for (const item of items) {
      const statusBucket = resolveWorkspaceStatusBucket(item);
      let list = buckets.get(statusBucket);
      if (!list) {
        list = [];
        buckets.set(statusBucket, list);
      }
      list.push(item);
    }

    const sections: SidebarGroupSection[] = [];
    for (const { status, title } of STATUS_GROUP_ORDER) {
      const raw = buckets.get(status);
      if (!raw || raw.length === 0) continue;
      const sortedItems = sortSidebarItems(raw, sortBy, sortDirection);
      const triageStats = sumSectionTriageCounts(sortedItems);
      sections.push({
        id: `status:${status}`,
        kind: "status",
        title,
        runningCount: countRunningWorkspaces(sortedItems),
        ...(triageStats.actionableCount > 0
          ? { actionableCount: triageStats.actionableCount }
          : {}),
        ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
        items: sortedItems,
      });
    }
    return finalizeSections(sections);
  }

  if (groupBy === "label") {
    const buckets = new Map<string, { title: string; items: SidebarWorkspaceItem[] }>();
    const unlabelledItems: SidebarWorkspaceItem[] = [];

    for (const item of items) {
      const seenKeys = new Set<string>();
      for (const rawLabel of item.labels) {
        const trimmed = rawLabel.replace(/\s+/g, " ").trim();
        if (!trimmed) continue;
        const normalized = trimmed.toLowerCase();
        if (seenKeys.has(normalized)) continue;
        seenKeys.add(normalized);

        let bucket = buckets.get(normalized);
        if (!bucket) {
          bucket = { title: trimmed, items: [] };
          buckets.set(normalized, bucket);
        }
        bucket.items.push(item);
      }

      if (seenKeys.size === 0) {
        unlabelledItems.push(item);
      }
    }

    const sortedLabels = Array.from(buckets.entries()).sort(([, a], [, b]) =>
      a.title.localeCompare(b.title),
    );

    const sections: SidebarGroupSection[] = sortedLabels.map(([normalized, bucket]) => {
      const sortedItems = sortSidebarItems(bucket.items, sortBy, sortDirection);
      const triageStats = sumSectionTriageCounts(sortedItems);
      return {
        id: `label:${normalized}`,
        kind: "label",
        labelKey: normalized,
        title: bucket.title,
        runningCount: countRunningWorkspaces(sortedItems),
        ...(triageStats.actionableCount > 0
          ? { actionableCount: triageStats.actionableCount }
          : {}),
        ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
        items: sortedItems,
      };
    });

    if (unlabelledItems.length > 0) {
      const sortedUnlabelled = sortSidebarItems(unlabelledItems, sortBy, sortDirection);
      const triageStats = sumSectionTriageCounts(sortedUnlabelled);
      sections.push({
        id: "label:__unlabelled__",
        kind: "label",
        labelKey: "__unlabelled__",
        title: "Unlabelled",
        runningCount: countRunningWorkspaces(sortedUnlabelled),
        ...(triageStats.actionableCount > 0
          ? { actionableCount: triageStats.actionableCount }
          : {}),
        ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
        items: sortedUnlabelled,
      });
    }

    return finalizeSections(sections);
  }

  // groupBy === "owner"
  const normalizedActingId = actingMemberId?.trim() ? actingMemberId.trim() : null;
  const resolvedActingTeams = normalizeTeamSet(
    actingMemberTeams ?? resolveMemberTeams(normalizedActingId, membersByHost),
  );

  const mineItems: SidebarWorkspaceItem[] = [];
  const teamBuckets = new Map<string, SidebarWorkspaceItem[]>();
  const unclaimedItems: SidebarWorkspaceItem[] = [];
  const memberBuckets = new Map<string, SidebarWorkspaceItem[]>();
  const botItems: SidebarWorkspaceItem[] = [];
  const externalHostItems: SidebarWorkspaceItem[] = [];

  for (const item of items) {
    if (normalizedActingId && item.owner?.id === normalizedActingId) {
      mineItems.push(item);
      continue;
    }

    if (item.owner === null) {
      if (item.teamCollabEnabledOnHost) {
        const pendingTeamId = normalizeTeamSlug(
          item.pendingTeam?.teamId ?? item.triage?.handoff?.pendingTeamId,
        );
        if (pendingTeamId) {
          let list = teamBuckets.get(pendingTeamId);
          if (!list) {
            list = [];
            teamBuckets.set(pendingTeamId, list);
          }
          list.push(item);
        } else {
          unclaimedItems.push(item);
        }
      } else {
        externalHostItems.push(item);
      }
      continue;
    }

    if (isBotOwner(item.owner)) {
      botItems.push(item);
      continue;
    }

    let list = memberBuckets.get(item.owner.id);
    if (!list) {
      list = [];
      memberBuckets.set(item.owner.id, list);
    }
    list.push(item);
  }

  const sections: SidebarGroupSection[] = [];

  // 1. mine
  if (mineItems.length > 0 || (includeEmptyMineGroup && normalizedActingId !== null)) {
    const ownerId = normalizedActingId!;
    const sortedMine = sortSidebarItems(mineItems, sortBy, sortDirection);
    const profile = resolveMemberProfileAcrossHosts(
      ownerId,
      membersByHost,
      sortedMine.map((i) => i.hostId),
    );
    const todayCostUsd = computeOwnerTodayCostUsd([ownerId], sortedMine, memberTodayByHost);
    const todayTurns = computeOwnerTodayTurns([ownerId], memberTodayByHost);
    const budgetStatus = resolveOwnerBudgetStatus([ownerId], memberTodayByHost, memberBudgetByHost);
    const triageStats = sumSectionTriageCounts(sortedMine);
    sections.push({
      id: `owner:mine:${ownerId}`,
      kind: "mine",
      title: profile?.name ?? sortedMine[0]?.owner?.name ?? ownerId,
      ownerId,
      memberProfile: profile,
      runningCount: countRunningWorkspaces(sortedMine),
      ...(todayCostUsd !== undefined ? { todayCostUsd } : {}),
      ...(todayTurns !== undefined ? { todayTurns } : {}),
      ...(budgetStatus ? { budgetStatus } : {}),
      ...(triageStats.actionableCount > 0 ? { actionableCount: triageStats.actionableCount } : {}),
      ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
      items: sortedMine,
    });
  }

  // 2. pending team pools (@team:<slug>, member's own teams ordered first)
  if (teamBuckets.size > 0) {
    const sortedTeamIds = Array.from(teamBuckets.keys()).sort((a, b) => {
      const aMine = resolvedActingTeams.has(a) ? 0 : 1;
      const bMine = resolvedActingTeams.has(b) ? 0 : 1;
      if (aMine !== bMine) {
        return aMine - bMine;
      }
      return a.localeCompare(b);
    });
    for (const teamId of sortedTeamIds) {
      const sortedTeamItems = sortSidebarItems(
        teamBuckets.get(teamId) ?? [],
        sortBy,
        sortDirection,
      );
      const triageStats = sumSectionTriageCounts(sortedTeamItems);
      sections.push({
        id: `owner:team:${teamId}`,
        kind: "team",
        title: formatTeamWorkspaceLabel(teamId),
        ownerId: null,
        teamId,
        memberProfile: null,
        runningCount: countRunningWorkspaces(sortedTeamItems),
        ...(triageStats.actionableCount > 0
          ? { actionableCount: triageStats.actionableCount }
          : {}),
        ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
        items: sortedTeamItems,
      });
    }
  }

  // 3. unclaimed
  if (unclaimedItems.length > 0) {
    const sortedUnclaimed = sortSidebarItems(unclaimedItems, sortBy, sortDirection);
    const triageStats = sumSectionTriageCounts(sortedUnclaimed);
    sections.push({
      id: "owner:unclaimed",
      kind: "unclaimed",
      title: "Unclaimed",
      ownerId: null,
      memberProfile: null,
      runningCount: countRunningWorkspaces(sortedUnclaimed),
      ...(triageStats.actionableCount > 0 ? { actionableCount: triageStats.actionableCount } : {}),
      ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
      items: sortedUnclaimed,
    });
  }

  // 3. other human members (stable order by display name, then ownerId)
  const memberSections: SidebarGroupSection[] = [];
  for (const [ownerId, memberItems] of memberBuckets.entries()) {
    const sortedMemberItems = sortSidebarItems(memberItems, sortBy, sortDirection);
    const profile = resolveMemberProfileAcrossHosts(
      ownerId,
      membersByHost,
      sortedMemberItems.map((i) => i.hostId),
    );
    const title = profile?.name || sortedMemberItems[0]?.owner?.name || ownerId;
    const todayCostUsd = computeOwnerTodayCostUsd([ownerId], sortedMemberItems, memberTodayByHost);
    const todayTurns = computeOwnerTodayTurns([ownerId], memberTodayByHost);
    const budgetStatus = resolveOwnerBudgetStatus([ownerId], memberTodayByHost, memberBudgetByHost);
    const triageStats = sumSectionTriageCounts(sortedMemberItems);
    memberSections.push({
      id: `owner:member:${ownerId}`,
      kind: "member",
      title,
      ownerId,
      memberProfile: profile,
      runningCount: countRunningWorkspaces(sortedMemberItems),
      ...(todayCostUsd !== undefined ? { todayCostUsd } : {}),
      ...(todayTurns !== undefined ? { todayTurns } : {}),
      ...(budgetStatus ? { budgetStatus } : {}),
      ...(triageStats.actionableCount > 0 ? { actionableCount: triageStats.actionableCount } : {}),
      ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
      items: sortedMemberItems,
    });
  }
  memberSections.sort(
    (a, b) => a.title.localeCompare(b.title) || (a.ownerId ?? "").localeCompare(b.ownerId ?? ""),
  );
  sections.push(...memberSections);

  // 4. bot
  if (botItems.length > 0) {
    const sortedBot = sortSidebarItems(botItems, sortBy, sortDirection);
    const botOwnerIds = Array.from(
      new Set([
        SYSTEM_BOT_MEMBER_ID,
        ...sortedBot.map((i) => i.owner?.id).filter((id): id is string => Boolean(id)),
      ]),
    );
    const todayCostUsd = computeOwnerTodayCostUsd(botOwnerIds, sortedBot, memberTodayByHost);
    const todayTurns = computeOwnerTodayTurns(botOwnerIds, memberTodayByHost);
    const budgetStatus = resolveOwnerBudgetStatus(
      botOwnerIds,
      memberTodayByHost,
      memberBudgetByHost,
    );
    const triageStats = sumSectionTriageCounts(sortedBot);
    sections.push({
      id: "owner:bot",
      kind: "bot",
      title: sortedBot[0]?.owner?.name || SYSTEM_BOT_DEFAULT_NAME,
      ownerId: SYSTEM_BOT_MEMBER_ID,
      memberProfile: null,
      runningCount: countRunningWorkspaces(sortedBot),
      ...(todayCostUsd !== undefined ? { todayCostUsd } : {}),
      ...(todayTurns !== undefined ? { todayTurns } : {}),
      ...(budgetStatus ? { budgetStatus } : {}),
      ...(triageStats.actionableCount > 0 ? { actionableCount: triageStats.actionableCount } : {}),
      ...(triageStats.unreadCount > 0 ? { unreadCount: triageStats.unreadCount } : {}),
      items: sortedBot,
    });
  }

  // 5. external_host
  if (externalHostItems.length > 0) {
    const sortedExt = sortSidebarItems(externalHostItems, sortBy, sortDirection);
    sections.push({
      id: "owner:external_host",
      kind: "external_host",
      title: "External Host",
      ownerId: null,
      memberProfile: null,
      runningCount: countRunningWorkspaces(sortedExt),
      items: sortedExt,
    });
  }

  return finalizeSections(sections);
}

export type SidebarSectionUrgency =
  | "waiting_permission"
  | "needs_input"
  | "error"
  | "unread"
  | "running";

/**
 * Resolves the highest-priority urgency state across a section's items for collapsed
 * section dot indicators (`waiting_permission` > `needs_input` > `error` > `unread` > `running`, or `null` when all idle).
 */
export function resolveSectionUrgency(
  items: readonly SidebarWorkspaceItem[],
): SidebarSectionUrgency | null {
  let hasNeedsInput = false;
  let hasError = false;
  let hasUnread = false;
  let hasRunning = false;

  for (const item of items) {
    const bucket = resolveWorkspaceStatusBucket(item);
    if (bucket === "waiting_permission") {
      return "waiting_permission";
    }
    if (bucket === "needs_input") {
      hasNeedsInput = true;
    } else if (bucket === "error") {
      hasError = true;
    } else if (bucket === "unread") {
      hasUnread = true;
    } else if (bucket === "running") {
      hasRunning = true;
    }
  }

  if (hasNeedsInput) return "needs_input";
  if (hasError) return "error";
  if (hasUnread) return "unread";
  if (hasRunning) return "running";
  return null;
}

export function requiresTeammateRunningConfirmation(params: {
  item: SidebarWorkspaceItem;
  actingMemberId: string | null;
  action: "transfer" | "release" | "archive";
}): boolean {
  const { item, actingMemberId } = params;
  if (!item.owner || item.owner.kind !== "member" || item.owner.id === SYSTEM_BOT_MEMBER_ID) {
    return false;
  }
  if (!isWorkspaceRunning(item)) {
    return false;
  }
  return actingMemberId === null || item.owner.id !== actingMemberId;
}

/**
 * Resolves the effective set of collapsed section IDs. When `collapsedByDefault` is enabled,
 * `storedGroupIds` holds manually expanded section IDs instead of collapsed ones.
 */
export function resolveCollapsedSectionSet(
  sectionIds: readonly string[],
  storedGroupIds: readonly string[],
  collapsedByDefault: boolean,
): Set<string> {
  const storedSet = new Set(storedGroupIds);
  if (!collapsedByDefault) {
    return storedSet;
  }
  const collapsed = new Set<string>();
  for (const id of sectionIds) {
    if (!storedSet.has(id)) {
      collapsed.add(id);
    }
  }
  return collapsed;
}

export function setSectionIdsCollapsed(params: {
  sectionIds: readonly string[];
  storedGroupIds: readonly string[];
  collapsedByDefault: boolean;
  shouldCollapse: boolean;
}): string[] {
  const { sectionIds, storedGroupIds, collapsedByDefault, shouldCollapse } = params;
  const shouldBeStored = collapsedByDefault ? !shouldCollapse : shouldCollapse;
  if (shouldBeStored) {
    return Array.from(new Set([...storedGroupIds, ...sectionIds]));
  }
  const targetSet = new Set(sectionIds);
  return storedGroupIds.filter((id) => !targetSet.has(id));
}

/**
 * Computes the next persisted `collapsedGroups` list when collapsing or expanding all
 * visible sections, respecting normal and `collapsedByDefault`-inverted storage semantics.
 */
export function computeToggleAllSectionsStoredIds(params: {
  sectionIds: readonly string[];
  storedGroupIds: readonly string[];
  collapsedByDefault: boolean;
  collapseAll: boolean;
}): string[] {
  return setSectionIdsCollapsed({
    sectionIds: params.sectionIds,
    storedGroupIds: params.storedGroupIds,
    collapsedByDefault: params.collapsedByDefault,
    shouldCollapse: params.collapseAll,
  });
}

/**
 * Returns the top workspace of a project section when single-click header navigation is active.
 */
export function resolveSectionTopWorkspace(
  section: SidebarGroupSection,
): SidebarWorkspaceItem | null {
  if (section.kind !== "project") {
    return null;
  }
  return section.items[0] ?? null;
}

export const UNCATEGORIZED_PROJECT_KEY = "__uncategorized__" as const;

export interface SidebarProjectBucket {
  projectKey: string;
  projectId: string | null;
  hostId: string;
  hostName: string | null;
  title: string;
  groupId: string | null;
  runningCount: number;
  actionableCount: number;
  unreadCount: number;
  items: SidebarWorkspaceItem[];
}

export interface SidebarProjectSubgroupNode {
  group: Group;
  projects: SidebarProjectBucket[];
  workspaceCount: number;
  runningCount: number;
  actionableCount: number;
  unreadCount: number;
  allItems: SidebarWorkspaceItem[];
}

export interface SidebarProjectGroupNode {
  group: Group;
  directProjects: SidebarProjectBucket[];
  subgroups: SidebarProjectSubgroupNode[];
  workspaceCount: number;
  runningCount: number;
  actionableCount: number;
  unreadCount: number;
  allItems: SidebarWorkspaceItem[];
}

export interface SidebarProjectTree {
  topGroups: SidebarProjectGroupNode[];
  ungroupedProjects: SidebarProjectBucket[];
}

export function groupCollapseId(groupId: string): string {
  return `grp:${groupId}`;
}

export function projectCollapseId(projectKey: string): string {
  return `proj:${projectKey}`;
}

/** Resolves the stable host-qualified project key for grouping and appearance lookup. */
export function resolveWorkspaceProjectKey(item: SidebarWorkspaceItem): string {
  const projectName = item.projectName?.trim();
  const projectId = item.projectId?.trim();
  if (!projectName) {
    return UNCATEGORIZED_PROJECT_KEY;
  }
  if (projectId) {
    return makeWorkspaceKey(item.hostId, projectId);
  }
  return `name:${item.hostId}:${projectName}`;
}

function compareProjectBucketsAlphabetical(
  a: SidebarProjectBucket,
  b: SidebarProjectBucket,
): number {
  const aUncat = a.projectKey === UNCATEGORIZED_PROJECT_KEY;
  const bUncat = b.projectKey === UNCATEGORIZED_PROJECT_KEY;
  if (aUncat !== bUncat) {
    return aUncat ? 1 : -1;
  }
  return a.title.localeCompare(b.title) || a.projectKey.localeCompare(b.projectKey);
}

/**
 * Builds a 2-tier (top-level group -> 1-level subgroup) project hierarchy from filtered workspaces
 * and host-scoped `groupsDoc`, preserving `projectOrder` and natural alphabetical order.
 */
export function buildProjectGroupTree(params: {
  items: readonly SidebarWorkspaceItem[];
  groupsDoc: GroupsSlice;
  sortBy: SidebarSortBy;
  sortDirection?: SidebarSortDirection;
  hideEmptyGroups?: boolean;
  manualOrder?: boolean;
  workspaceOrder?: Readonly<Record<string, readonly string[]>>;
}): SidebarProjectTree {
  const {
    items,
    groupsDoc,
    sortBy,
    sortDirection = "asc",
    hideEmptyGroups = false,
    manualOrder = false,
    workspaceOrder,
  } = params;

  const bucketMap = new Map<
    string,
    {
      projectId: string | null;
      hostId: string;
      hostName: string | null;
      title: string;
      items: SidebarWorkspaceItem[];
    }
  >();

  for (const item of items) {
    const projectKey = resolveWorkspaceProjectKey(item);
    const title = item.projectName?.trim() || "Uncategorized";
    let existing = bucketMap.get(projectKey);
    if (!existing) {
      existing = {
        projectId: item.projectId?.trim() || null,
        hostId: item.hostId,
        hostName: item.hostName ?? null,
        title,
        items: [],
      };
      bucketMap.set(projectKey, existing);
    }
    existing.items.push(item);
  }

  const allBuckets: SidebarProjectBucket[] = [];
  for (const [projectKey, raw] of bucketMap.entries()) {
    const sortedItems = sortSidebarItems(raw.items, sortBy, sortDirection);
    const orderedItems = manualOrder
      ? applyStoredOrder(
          sortedItems,
          workspaceOrder?.[projectCollapseId(projectKey)] ?? [],
          (i) => i.key,
        )
      : sortedItems;
    const triageStats = sumSectionTriageCounts(orderedItems);
    const assignedGroup = groupOfProject(groupsDoc, projectKey);
    allBuckets.push({
      projectKey,
      projectId: raw.projectId,
      hostId: raw.hostId,
      hostName: raw.hostName,
      title: raw.title,
      groupId: assignedGroup?.id ?? null,
      runningCount: countRunningWorkspaces(orderedItems),
      actionableCount: triageStats.actionableCount,
      unreadCount: triageStats.unreadCount,
      items: orderedItems,
    });
  }

  allBuckets.sort(compareProjectBucketsAlphabetical);
  const orderedBuckets = sortByProjectOrder(
    allBuckets,
    groupsDoc.projectOrder,
    (b) => b.projectKey,
  );

  const projectsByGroupId = new Map<string, SidebarProjectBucket[]>();
  const ungroupedProjects: SidebarProjectBucket[] = [];

  for (const bucket of orderedBuckets) {
    if (!bucket.groupId) {
      ungroupedProjects.push(bucket);
      continue;
    }
    let list = projectsByGroupId.get(bucket.groupId);
    if (!list) {
      list = [];
      projectsByGroupId.set(bucket.groupId, list);
    }
    list.push(bucket);
  }

  const topGroups: SidebarProjectGroupNode[] = [];
  for (const topGroup of topLevelGroups(groupsDoc)) {
    const directProjects = projectsByGroupId.get(topGroup.id) ?? [];
    const subgroupNodes: SidebarProjectSubgroupNode[] = [];

    for (const sub of subgroupsOf(groupsDoc, topGroup.id)) {
      const subProjects = projectsByGroupId.get(sub.id) ?? [];
      const subItems = subProjects.flatMap((p) => p.items);
      if (hideEmptyGroups && subItems.length === 0) {
        continue;
      }
      const subTriage = sumSectionTriageCounts(subItems);
      subgroupNodes.push({
        group: sub,
        projects: subProjects,
        workspaceCount: subItems.length,
        runningCount: countRunningWorkspaces(subItems),
        actionableCount: subTriage.actionableCount,
        unreadCount: subTriage.unreadCount,
        allItems: subItems,
      });
    }

    const directItems = directProjects.flatMap((p) => p.items);
    const allItems = [...directItems, ...subgroupNodes.flatMap((s) => s.allItems)];
    if (hideEmptyGroups && allItems.length === 0) {
      continue;
    }
    const topTriage = sumSectionTriageCounts(allItems);
    topGroups.push({
      group: topGroup,
      directProjects,
      subgroups: subgroupNodes,
      workspaceCount: allItems.length,
      runningCount: countRunningWorkspaces(allItems),
      actionableCount: topTriage.actionableCount,
      unreadCount: topTriage.unreadCount,
      allItems,
    });
  }

  return {
    topGroups,
    ungroupedProjects,
  };
}

/** Collects all collapsible group, subgroup, and project section IDs in display order. */
export function collectProjectTreeCollapseIds(tree: SidebarProjectTree): string[] {
  const ids: string[] = [];
  for (const top of tree.topGroups) {
    ids.push(groupCollapseId(top.group.id));
    for (const proj of top.directProjects) {
      ids.push(projectCollapseId(proj.projectKey));
    }
    for (const sub of top.subgroups) {
      ids.push(groupCollapseId(sub.group.id));
      for (const proj of sub.projects) {
        ids.push(projectCollapseId(proj.projectKey));
      }
    }
  }
  for (const proj of tree.ungroupedProjects) {
    ids.push(projectCollapseId(proj.projectKey));
  }
  return ids;
}

/** Returns all collapse IDs (top group, optional subgroup, and project) enclosing `workspaceKey`. */
export function resolveWorkspaceAncestorCollapseIds(
  tree: SidebarProjectTree,
  workspaceKey: string | null | undefined,
): string[] {
  if (!workspaceKey) {
    return [];
  }
  for (const top of tree.topGroups) {
    for (const proj of top.directProjects) {
      if (proj.items.some((item) => item.key === workspaceKey)) {
        return [groupCollapseId(top.group.id), projectCollapseId(proj.projectKey)];
      }
    }
    for (const sub of top.subgroups) {
      for (const proj of sub.projects) {
        if (proj.items.some((item) => item.key === workspaceKey)) {
          return [
            groupCollapseId(top.group.id),
            groupCollapseId(sub.group.id),
            projectCollapseId(proj.projectKey),
          ];
        }
      }
    }
  }
  for (const proj of tree.ungroupedProjects) {
    if (proj.items.some((item) => item.key === workspaceKey)) {
      return [projectCollapseId(proj.projectKey)];
    }
  }
  return [];
}

/** Re-export parentOf for callers verifying 1-level subgroup depth alongside tree utilities. */
export { parentOf };
