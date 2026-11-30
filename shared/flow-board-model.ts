import {
  formatTeamWorkspaceLabel,
  normalizeTeamSlug,
  type HandoffStatus,
  type MigratedToMetadata,
  type PendingTeamMetadata,
  type TeamMemberProfile,
  type WorkspaceOwnerMetadata,
} from "./contracts.js";

export type FlowBoardColumnMode = "stage" | "team";

export type FlowBoardStageId = "pool" | "active" | "in_review" | "changes_requested" | "pr_ready";

export const FLOW_BOARD_STAGE_ORDER: readonly FlowBoardStageId[] = [
  "pool",
  "active",
  "in_review",
  "changes_requested",
  "pr_ready",
] as const;

export const MAX_AGENT_ROLE_TRACK_NODES = 4 as const;

const STAGE_DEFAULT_TITLES: Readonly<Record<FlowBoardStageId, string>> = {
  pool: "Pending Pool",
  active: "Active",
  in_review: "In Review",
  changes_requested: "Changes Requested",
  pr_ready: "PR Ready",
};

export interface AgentHarnessSnapshot {
  role: string;
  phase: string | null;
  currentTier: string | null;
}

export type AgentRoleNodeStatus = "running" | "error" | "done" | "idle";

export interface AgentRoleTrackNode {
  role: string;
  phase: string | null;
  currentTier: string | null;
  status: AgentRoleNodeStatus;
  agentIds: string[];
  activeSubagentCount: number;
  totalSubagentCount: number;
  latestActivityAtMs: number;
}

export interface WorkspaceAgentRoleTrack {
  hasHarnessMetadata: boolean;
  nodes: AgentRoleTrackNode[];
  totalNodeCount: number;
  overflowCount: number;
  activeSubagentCount: number;
  totalSubagentCount: number;
  runningAgentCount: number;
  errorAgentCount: number;
  totalAgentCount: number;
  fallbackStatus: "running" | "error" | "idle";
}

export interface FlowBoardAgentInput {
  agentId: string;
  status?: string | null;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, unknown>> | null;
  metadata?: unknown;
  createdAt?: string | number | null;
  lastActivityAt?: string | number | null;
  activeChildCount?: number | null;
  agentHarnessRole?: string | null;
  agentHarnessPhase?: string | null;
  agentHarnessTier?: string | null;
}

export interface DeriveWorkspaceFlowStageInput {
  owner: WorkspaceOwnerMetadata | null;
  pendingTeam?: PendingTeamMetadata | null;
  migratedTo?: MigratedToMetadata | null;
  handoffStatus?: HandoffStatus | null;
  handoffAssignedAt?: string | null;
  lastTurnAt?: string | null;
  lastTurnOwnerId?: string | null;
  openAnnotationCount?: number;
  openActionRequiredCount?: number;
  isRunning?: boolean;
  prState?: "open" | "draft" | "merged" | "closed" | null;
  prCiFailing?: boolean;
  prHasConflicts?: boolean;
}

export interface FlowBoardCard extends DeriveWorkspaceFlowStageInput {
  key: string;
  hostId: string;
  workspaceId: string;
  title: string;
  hostName?: string | null;
  projectName?: string | null;
  branch?: string | null;
  handoffId?: string | null;
  handoffNote?: string | null;
  fromTeamId?: string | null;
  toTeamId?: string | null;
  hopCount?: number;
  lastActivityAtMs?: number;
  prUrl?: string | null;
  stage?: FlowBoardStageId;
  roleTrack?: WorkspaceAgentRoleTrack | null;
  lineageId?: string | null;
  migratedTo?: MigratedToMetadata | null;
}

export interface FlowBoardColumn {
  id: string;
  mode: FlowBoardColumnMode;
  stageId?: FlowBoardStageId;
  teamId?: string | null;
  title: string;
  cards: FlowBoardCard[];
  count: number;
  runningCount: number;
  openAnnotationCount: number;
  openActionRequiredCount: number;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseTimestampMs(value: string | number | null | undefined): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function resolveAgentParentId(agent: FlowBoardAgentInput): string | null {
  const direct = asNonEmptyString(agent.parentAgentId);
  if (direct) {
    return direct;
  }
  if (agent.labels && typeof agent.labels === "object") {
    const fromLabel = asNonEmptyString(agent.labels["paseo.parent-agent-id"]);
    if (fromLabel) {
      return fromLabel;
    }
  }
  return null;
}

function normalizeAgentStatus(
  raw: string | null | undefined,
): "running" | "initializing" | "error" | "closed" | "idle" {
  if (raw === "running" || raw === "initializing" || raw === "error" || raw === "closed") {
    return raw;
  }
  return "idle";
}

function isActiveAgentStatus(
  status: "running" | "initializing" | "error" | "closed" | "idle",
): boolean {
  return status === "running" || status === "initializing";
}

function parseAgentHarnessEntry(entry: unknown): AgentHarnessSnapshot | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const record = entry as Record<string, unknown>;
  const role = asNonEmptyString(record.role);
  if (!role) {
    return null;
  }
  return {
    role,
    phase: asNonEmptyString(record.phase),
    currentTier: asNonEmptyString(record.currentTier),
  };
}

/**
 * Duck-typed read-only extractor for `agent.metadata.agentHarness`
 * (with fallback to legacy `agent.metadata["agent-harness"]`).
 * Never imports from `plugin-custom/agent-harness`.
 */
export function extractAgentHarnessSnapshot(metadata: unknown): AgentHarnessSnapshot | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  const record = metadata as Record<string, unknown>;
  const primary = parseAgentHarnessEntry(record.agentHarness);
  if (primary) {
    return primary;
  }
  return parseAgentHarnessEntry(record["agent-harness"]);
}

function resolveAgentHarnessSnapshot(agent: FlowBoardAgentInput): AgentHarnessSnapshot | null {
  const fromMetadata = extractAgentHarnessSnapshot(agent.metadata);
  if (fromMetadata) {
    return fromMetadata;
  }
  const fallbackRole = asNonEmptyString(agent.agentHarnessRole);
  if (!fallbackRole) {
    return null;
  }
  return {
    role: fallbackRole,
    phase: asNonEmptyString(agent.agentHarnessPhase),
    currentTier: asNonEmptyString(agent.agentHarnessTier),
  };
}

export function buildWorkspaceAgentRoleTrack(
  agents: readonly FlowBoardAgentInput[],
): WorkspaceAgentRoleTrack {
  let runningAgentCount = 0;
  let errorAgentCount = 0;
  let activeSubagentCount = 0;
  let totalSubagentCount = 0;

  const subagentStatsByParent = new Map<string, { active: number; total: number }>();

  interface NormalizedMainAgent {
    agent: FlowBoardAgentInput;
    status: "running" | "initializing" | "error" | "closed" | "idle";
    createdAtMs: number;
    lastActivityAtMs: number;
    harness: AgentHarnessSnapshot | null;
  }

  const mainAgents: NormalizedMainAgent[] = [];

  for (const agent of agents) {
    const status = normalizeAgentStatus(agent.status);
    const active = isActiveAgentStatus(status);
    if (active) {
      runningAgentCount += 1;
    } else if (status === "error") {
      errorAgentCount += 1;
    }

    const parentId = resolveAgentParentId(agent);
    if (parentId) {
      totalSubagentCount += 1;
      if (active) {
        activeSubagentCount += 1;
      }
      const existing = subagentStatsByParent.get(parentId) ?? { active: 0, total: 0 };
      existing.total += 1;
      if (active) {
        existing.active += 1;
      }
      subagentStatsByParent.set(parentId, existing);
      continue;
    }

    const createdAtMs =
      parseTimestampMs(agent.createdAt) ?? parseTimestampMs(agent.lastActivityAt) ?? 0;
    const lastActivityAtMs = parseTimestampMs(agent.lastActivityAt) ?? createdAtMs;

    mainAgents.push({
      agent,
      status,
      createdAtMs,
      lastActivityAtMs,
      harness: resolveAgentHarnessSnapshot(agent),
    });
  }

  let fallbackStatus: "running" | "error" | "idle" = "idle";
  if (runningAgentCount > 0) {
    fallbackStatus = "running";
  } else if (errorAgentCount > 0) {
    fallbackStatus = "error";
  }

  const harnessMains = mainAgents
    .filter((entry): entry is NormalizedMainAgent & { harness: AgentHarnessSnapshot } => {
      return entry.harness !== null;
    })
    .sort((a, b) => {
      if (a.createdAtMs !== b.createdAtMs) {
        return a.createdAtMs - b.createdAtMs;
      }
      if (a.lastActivityAtMs !== b.lastActivityAtMs) {
        return a.lastActivityAtMs - b.lastActivityAtMs;
      }
      return a.agent.agentId.localeCompare(b.agent.agentId);
    });

  if (harnessMains.length === 0) {
    return {
      hasHarnessMetadata: false,
      nodes: [],
      totalNodeCount: 0,
      overflowCount: 0,
      activeSubagentCount,
      totalSubagentCount,
      runningAgentCount,
      errorAgentCount,
      totalAgentCount: agents.length,
      fallbackStatus,
    };
  }

  interface MutableTrackNode extends AgentRoleTrackNode {
    normalizedRole: string;
    hasRunning: boolean;
    hasError: boolean;
    hasClosedOnly: boolean;
  }

  const merged: MutableTrackNode[] = [];

  for (const entry of harnessMains) {
    const normalizedRole = entry.harness.role.toLowerCase();
    const childStats = subagentStatsByParent.get(entry.agent.agentId);
    const declaredActiveChildren =
      typeof entry.agent.activeChildCount === "number" &&
      Number.isFinite(entry.agent.activeChildCount) &&
      entry.agent.activeChildCount > 0
        ? Math.floor(entry.agent.activeChildCount)
        : 0;
    const nodeActiveChildren = Math.max(childStats?.active ?? 0, declaredActiveChildren);
    const nodeTotalChildren = Math.max(childStats?.total ?? 0, nodeActiveChildren);
    const entryIsRunning = isActiveAgentStatus(entry.status) || nodeActiveChildren > 0;
    const entryIsError = entry.status === "error";

    const prev = merged[merged.length - 1];
    if (prev && prev.normalizedRole === normalizedRole) {
      prev.role = entry.harness.role;
      prev.phase = entry.harness.phase ?? prev.phase;
      prev.currentTier = entry.harness.currentTier ?? prev.currentTier;
      prev.agentIds.push(entry.agent.agentId);
      prev.activeSubagentCount += nodeActiveChildren;
      prev.totalSubagentCount += nodeTotalChildren;
      prev.latestActivityAtMs = Math.max(prev.latestActivityAtMs, entry.lastActivityAtMs);
      prev.hasRunning = prev.hasRunning || entryIsRunning;
      prev.hasError = prev.hasError || entryIsError;
      prev.hasClosedOnly = prev.hasClosedOnly && entry.status === "closed";
    } else {
      merged.push({
        normalizedRole,
        role: entry.harness.role,
        phase: entry.harness.phase,
        currentTier: entry.harness.currentTier,
        status: "idle",
        agentIds: [entry.agent.agentId],
        activeSubagentCount: nodeActiveChildren,
        totalSubagentCount: nodeTotalChildren,
        latestActivityAtMs: entry.lastActivityAtMs,
        hasRunning: entryIsRunning,
        hasError: entryIsError,
        hasClosedOnly: entry.status === "closed",
      });
    }
  }

  const finalized: AgentRoleTrackNode[] = merged.map((node, index) => {
    const isLast = index === merged.length - 1;
    let status: AgentRoleNodeStatus;
    if (node.hasRunning) {
      status = "running";
    } else if (node.hasError) {
      status = "error";
    } else if (!isLast || node.hasClosedOnly) {
      status = "done";
    } else {
      status = "idle";
    }
    return {
      role: node.role,
      phase: node.phase,
      currentTier: node.currentTier,
      status,
      agentIds: node.agentIds,
      activeSubagentCount: node.activeSubagentCount,
      totalSubagentCount: node.totalSubagentCount,
      latestActivityAtMs: node.latestActivityAtMs,
    };
  });

  const totalNodeCount = finalized.length;
  const overflowCount = Math.max(0, totalNodeCount - MAX_AGENT_ROLE_TRACK_NODES);
  const visibleNodes = overflowCount > 0 ? finalized.slice(-MAX_AGENT_ROLE_TRACK_NODES) : finalized;

  return {
    hasHarnessMetadata: true,
    nodes: visibleNodes,
    totalNodeCount,
    overflowCount,
    activeSubagentCount,
    totalSubagentCount,
    runningAgentCount,
    errorAgentCount,
    totalAgentCount: agents.length,
    fallbackStatus,
  };
}

/**
 * Derives the Flow Board stage column for a workspace following strict precedence:
 * changes_requested > pool > in_review > pr_ready > active.
 */
export function deriveWorkspaceFlowStage(input: DeriveWorkspaceFlowStageInput): FlowBoardStageId {
  const isRunning = Boolean(input.isRunning);
  const pendingTeam = input.pendingTeam ?? null;
  const pendingStatus = pendingTeam?.status ?? null;
  const effectiveHandoffStatus = input.handoffStatus ?? pendingStatus ?? null;
  const openActionRequiredCount = Math.max(0, input.openActionRequiredCount ?? 0);

  // 1. changes_requested
  if (pendingStatus === "changes_requested") {
    return "changes_requested";
  }
  if (effectiveHandoffStatus === "changes_requested") {
    if (input.owner !== null && !pendingTeam && isRunning) {
      return "active";
    }
    return "changes_requested";
  }

  // 2. pool (active pending-team waiting to be claimed)
  if (pendingTeam !== null) {
    return "pool";
  }

  // 3. in_review (directly handed off to a named member who has not yet run a new turn)
  if (input.owner !== null && !isRunning && effectiveHandoffStatus === "handed_off") {
    const handoffAssignedMs = parseTimestampMs(input.handoffAssignedAt);
    const lastTurnMs = parseTimestampMs(input.lastTurnAt);
    const recipientCompletedNewTurn =
      handoffAssignedMs !== null &&
      lastTurnMs !== null &&
      lastTurnMs > handoffAssignedMs &&
      (!input.lastTurnOwnerId || input.lastTurnOwnerId === input.owner.id);
    if (!recipientCompletedNewTurn) {
      return "in_review";
    }
  }

  // 4. pr_ready
  if (openActionRequiredCount === 0 && !isRunning) {
    if (input.prState === "merged") {
      return "pr_ready";
    }
    if (input.prState === "open" && !input.prCiFailing && !input.prHasConflicts) {
      return "pr_ready";
    }
  }

  // 5. Fallback: migrated-out workspaces stay out of pending pool; unclaimed idle sit in pool
  if (input.owner === null && !isRunning && !input.migratedTo) {
    return "pool";
  }
  return "active";
}

function compareFlowBoardCards(a: FlowBoardCard, b: FlowBoardCard): number {
  const aUrgent = a.stage === "changes_requested" || (a.openActionRequiredCount ?? 0) > 0 ? 1 : 0;
  const bUrgent = b.stage === "changes_requested" || (b.openActionRequiredCount ?? 0) > 0 ? 1 : 0;
  if (aUrgent !== bUrgent) {
    return bUrgent - aUrgent;
  }
  const aAct = a.lastActivityAtMs ?? 0;
  const bAct = b.lastActivityAtMs ?? 0;
  if (aAct !== bAct) {
    return bAct - aAct;
  }
  return a.key.localeCompare(b.key);
}

function summarizeColumn(
  base: Pick<FlowBoardColumn, "id" | "mode" | "stageId" | "teamId" | "title">,
  cards: FlowBoardCard[],
): FlowBoardColumn {
  const sorted = [...cards].sort(compareFlowBoardCards);
  let runningCount = 0;
  let openAnnotationCount = 0;
  let openActionRequiredCount = 0;
  for (const card of sorted) {
    if (card.isRunning) {
      runningCount += 1;
    }
    openAnnotationCount += Math.max(0, card.openAnnotationCount ?? 0);
    openActionRequiredCount += Math.max(0, card.openActionRequiredCount ?? 0);
  }
  return {
    ...base,
    cards: sorted,
    count: sorted.length,
    runningCount,
    openAnnotationCount,
    openActionRequiredCount,
  };
}

function resolveMemberNormalizedTeams(member: TeamMemberProfile | undefined): string[] {
  if (!member?.teams || member.teams.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawTeam of member.teams) {
    const slug = normalizeTeamSlug(rawTeam);
    if (slug && !seen.has(slug)) {
      seen.add(slug);
      result.push(slug);
    }
  }
  return result;
}

export function buildFlowBoardColumns(
  cards: readonly FlowBoardCard[],
  mode: FlowBoardColumnMode,
  rosterMembers: readonly TeamMemberProfile[] = [],
): FlowBoardColumn[] {
  const projectedCards: FlowBoardCard[] = cards.map((card) => ({
    ...card,
    stage: card.stage ?? deriveWorkspaceFlowStage(card),
  }));

  if (mode === "stage") {
    const buckets = new Map<FlowBoardStageId, FlowBoardCard[]>();
    for (const stageId of FLOW_BOARD_STAGE_ORDER) {
      buckets.set(stageId, []);
    }
    for (const card of projectedCards) {
      const stageId = card.stage ?? "active";
      buckets.get(stageId)?.push(card);
    }
    return FLOW_BOARD_STAGE_ORDER.map((stageId) =>
      summarizeColumn(
        {
          id: `stage:${stageId}`,
          mode: "stage",
          stageId,
          title: STAGE_DEFAULT_TITLES[stageId],
        },
        buckets.get(stageId) ?? [],
      ),
    );
  }

  // mode === "team"
  const memberById = new Map<string, TeamMemberProfile>();
  const teamBuckets = new Map<string, FlowBoardCard[]>();

  for (const member of rosterMembers) {
    memberById.set(member.id, member);
    for (const slug of resolveMemberNormalizedTeams(member)) {
      if (!teamBuckets.has(slug)) {
        teamBuckets.set(slug, []);
      }
    }
  }

  const unclaimedCards: FlowBoardCard[] = [];
  const otherCards: FlowBoardCard[] = [];

  for (const card of projectedCards) {
    const pendingSlug = normalizeTeamSlug(card.pendingTeam?.teamId);
    if (pendingSlug) {
      let bucket = teamBuckets.get(pendingSlug);
      if (!bucket) {
        bucket = [];
        teamBuckets.set(pendingSlug, bucket);
      }
      bucket.push(card);
      continue;
    }

    if (card.owner === null) {
      if (card.migratedTo) {
        const migratedTeam = normalizeTeamSlug(card.toTeamId) ?? normalizeTeamSlug(card.fromTeamId);
        if (migratedTeam) {
          let bucket = teamBuckets.get(migratedTeam);
          if (!bucket) {
            bucket = [];
            teamBuckets.set(migratedTeam, bucket);
          }
          bucket.push(card);
        } else {
          otherCards.push(card);
        }
        continue;
      }
      unclaimedCards.push(card);
      continue;
    }

    const memberTeams = resolveMemberNormalizedTeams(memberById.get(card.owner.id));
    const hintedTeam = normalizeTeamSlug(card.toTeamId);
    let assignedTeam: string | null = null;
    if (hintedTeam && (memberTeams.length === 0 || memberTeams.includes(hintedTeam))) {
      assignedTeam = hintedTeam;
    } else if (memberTeams.length > 0) {
      assignedTeam = memberTeams[0];
    }

    if (assignedTeam) {
      let bucket = teamBuckets.get(assignedTeam);
      if (!bucket) {
        bucket = [];
        teamBuckets.set(assignedTeam, bucket);
      }
      bucket.push(card);
    } else {
      otherCards.push(card);
    }
  }

  const columns: FlowBoardColumn[] = [];

  if (unclaimedCards.length > 0) {
    columns.push(
      summarizeColumn(
        {
          id: "team:unclaimed",
          mode: "team",
          teamId: null,
          title: "Unclaimed",
        },
        unclaimedCards,
      ),
    );
  }

  const sortedTeamIds = Array.from(teamBuckets.keys()).sort((a, b) => a.localeCompare(b));
  for (const teamId of sortedTeamIds) {
    columns.push(
      summarizeColumn(
        {
          id: `team:${teamId}`,
          mode: "team",
          teamId,
          title: formatTeamWorkspaceLabel(teamId),
        },
        teamBuckets.get(teamId) ?? [],
      ),
    );
  }

  if (otherCards.length > 0) {
    columns.push(
      summarizeColumn(
        {
          id: "team:other",
          mode: "team",
          teamId: null,
          title: "Unassigned Team",
        },
        otherCards,
      ),
    );
  }

  return columns;
}
