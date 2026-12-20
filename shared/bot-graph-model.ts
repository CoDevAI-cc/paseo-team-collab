import { z } from "zod";
import {
  BotAvatarSchema,
  BotIdSchema,
  BotRuntimeStatusSchema,
  BotScopeSchema,
  BotTaskThreadBriefSchema,
  BotTaskThreadLifecycleStateSchema,
  BotThreadKindSchema,
  DEFAULT_BOT_AVATAR,
} from "./bots.js";
import {
  BotTaskDeliverableSchema,
  BotTaskDriftReasonSchema,
  BotTaskDriftStateSchema,
  BotTaskExecutionSummarySchema,
  BotTaskIdSchema,
  BotTaskLinkRuntimeStatusSchema,
  BotTaskLinkSchema,
  BotTaskPrioritySchema,
  BotTaskStatusSchema,
  BotTaskUnmetDependencySchema,
} from "./bot-tasks.js";
import { TriagePermissionSummarySchema } from "./permission-view.js";

export const BOT_GRAPH_HISTORY_WINDOW_DAYS = 30 as const;
export const BOT_GRAPH_BOT_THREAD_SUMMARY_LIMIT = 5 as const;

export const BotGraphSeveritySchema = z.enum(["normal", "warning", "danger"]);
export type BotGraphSeverity = z.infer<typeof BotGraphSeveritySchema>;

export const BotGraphViewModeSchema = z.enum(["topology", "task_flow"]);
export type BotGraphViewMode = z.infer<typeof BotGraphViewModeSchema>;

export const BotGraphTaskFlowLayoutModeSchema = z.enum(["swimlane", "tree"]);
export type BotGraphTaskFlowLayoutMode = z.infer<typeof BotGraphTaskFlowLayoutModeSchema>;

export const BotGraphMemberLifecycleSummarySchema = z.object({
  totalBots: z.number().int().nonnegative().default(0),
  runningBots: z.number().int().nonnegative().default(0),
  needsReplyBots: z.number().int().nonnegative().default(0),
  waitingPermissionBots: z.number().int().nonnegative().default(0),
  errorBots: z.number().int().nonnegative().default(0),
  pausedBots: z.number().int().nonnegative().default(0),
  idleBots: z.number().int().nonnegative().default(0),
});
export type BotGraphMemberLifecycleSummary = z.infer<typeof BotGraphMemberLifecycleSummarySchema>;

export function createEmptyMemberLifecycleSummary(): BotGraphMemberLifecycleSummary {
  return {
    totalBots: 0,
    runningBots: 0,
    needsReplyBots: 0,
    waitingPermissionBots: 0,
    errorBots: 0,
    pausedBots: 0,
    idleBots: 0,
  };
}

export function summarizeMemberBotLifecycle(
  bots: ReadonlyArray<Pick<BotGraphTopologyBotNode, "status">>,
): BotGraphMemberLifecycleSummary {
  let runningBots = 0;
  let needsReplyBots = 0;
  let waitingPermissionBots = 0;
  let errorBots = 0;
  let pausedBots = 0;
  let idleBots = 0;
  for (const bot of bots) {
    if (bot.status === "running") runningBots += 1;
    else if (bot.status === "needs_input") needsReplyBots += 1;
    else if (bot.status === "waiting_permission") waitingPermissionBots += 1;
    else if (bot.status === "error") errorBots += 1;
    else if (bot.status === "paused") pausedBots += 1;
    else idleBots += 1;
  }
  return {
    totalBots: bots.length,
    runningBots,
    needsReplyBots,
    waitingPermissionBots,
    errorBots,
    pausedBots,
    idleBots,
  };
}

export const BotGraphTopologyMemberNodeSchema = z.object({
  nodeKey: z.string().min(1),
  memberId: z.string().min(1),
  name: z.string().min(1),
  activeBotCount: z.number().int().nonnegative().default(0),
  lifecycleSummary: BotGraphMemberLifecycleSummarySchema.catch(
    createEmptyMemberLifecycleSummary,
  ).default(createEmptyMemberLifecycleSummary),
});
export type BotGraphTopologyMemberNode = z.infer<typeof BotGraphTopologyMemberNodeSchema>;

export const BotGraphTopologyTriggerNodeSchema = z.object({
  nodeKey: z.string().min(1),
  kind: z.enum(["schedule", "event"]),
  label: z.string().min(1),
  activeTaskCount: z.number().int().nonnegative().default(0),
  recentRunCount: z.number().int().nonnegative().default(0),
});
export type BotGraphTopologyTriggerNode = z.infer<typeof BotGraphTopologyTriggerNodeSchema>;

export const BotGraphTopologyAgentSummarySchema = z.object({
  nodeKey: z.string().min(1),
  agentId: z.string().min(1),
  title: z.string().min(1),
  workspaceId: z.string().nullable().default(null),
  ownerBotId: z.string().nullable().default(null),
  runtimeStatus: BotTaskLinkRuntimeStatusSchema.catch("unknown").default("unknown"),
  isArchived: z.boolean().default(false),
  pendingPermissions: z.array(TriagePermissionSummarySchema).default([]),
  relatedTaskIds: z.array(z.string()).default([]),
  lastActivityAt: z.string().nullable().default(null),
});
export type BotGraphTopologyAgentSummary = z.infer<typeof BotGraphTopologyAgentSummarySchema>;

export const BotGraphPendingPermissionEntrySchema = z.object({
  agentId: z.string().min(1),
  permission: TriagePermissionSummarySchema,
});
export type BotGraphPendingPermissionEntry = z.infer<typeof BotGraphPendingPermissionEntrySchema>;

export const BotGraphBotThreadSummarySchema = z.object({
  threadId: z.string().min(1),
  botId: z.string().min(1),
  agentId: z.string().min(1),
  title: z.string().min(1),
  kind: BotThreadKindSchema.catch("human").default("human"),
  lifecycleState: BotTaskThreadLifecycleStateSchema.catch("active").default("active"),
  runtimeStatus: BotRuntimeStatusSchema.catch("idle").default("idle"),
  isPrimary: z.boolean().default(false),
  needsReply: z.boolean().default(false),
  waitingSince: z.string().nullable().default(null),
  waitingDurationMs: z.number().nonnegative().nullable().default(null),
  lastActivityAt: z.string().min(1),
});
export type BotGraphBotThreadSummary = z.infer<typeof BotGraphBotThreadSummarySchema>;

function threadSummaryPriorityRank(thread: BotGraphBotThreadSummary): number {
  if (thread.runtimeStatus === "waiting_permission") return 0;
  if (thread.needsReply || thread.runtimeStatus === "needs_input") return 1;
  if (thread.runtimeStatus === "error") return 2;
  if (thread.runtimeStatus === "running") return 3;
  if (thread.lifecycleState === "ready_to_archive") return 5;
  return 4;
}

export function sortBotGraphThreadSummaries(
  threads: readonly BotGraphBotThreadSummary[],
): BotGraphBotThreadSummary[] {
  return [...threads].sort((a, b) => {
    const rankA = threadSummaryPriorityRank(a);
    const rankB = threadSummaryPriorityRank(b);
    if (rankA !== rankB) return rankA - rankB;

    if (rankA <= 1) {
      const waitA = a.waitingSince ? Date.parse(a.waitingSince) : Number.NaN;
      const waitB = b.waitingSince ? Date.parse(b.waitingSince) : Number.NaN;
      const validA = Number.isFinite(waitA);
      const validB = Number.isFinite(waitB);
      if (validA && validB && waitA !== waitB) {
        return waitA - waitB;
      }
      if (validA !== validB) {
        return validA ? -1 : 1;
      }
      const actCmp = b.lastActivityAt.localeCompare(a.lastActivityAt);
      if (actCmp !== 0) return actCmp;
      return a.threadId.localeCompare(b.threadId);
    }

    const actCmp = b.lastActivityAt.localeCompare(a.lastActivityAt);
    if (actCmp !== 0) return actCmp;
    if (a.isPrimary !== b.isPrimary) {
      return a.isPrimary ? -1 : 1;
    }
    return a.threadId.localeCompare(b.threadId);
  });
}

export function resolveThreadWaitingDurationMs(
  thread: Pick<BotGraphBotThreadSummary, "waitingSince" | "waitingDurationMs">,
  referenceIso?: string | null,
): number | null {
  if (
    typeof thread.waitingDurationMs === "number" &&
    Number.isFinite(thread.waitingDurationMs) &&
    thread.waitingDurationMs >= 0
  ) {
    return thread.waitingDurationMs;
  }
  if (!thread.waitingSince) return null;
  const startMs = Date.parse(thread.waitingSince);
  if (!Number.isFinite(startMs)) return null;
  const refMs = referenceIso ? Date.parse(referenceIso) : Date.now();
  if (!Number.isFinite(refMs)) return null;
  return Math.max(0, refMs - startMs);
}

export const BotGraphTopologyBotNodeSchema = z.object({
  nodeKey: z.string().min(1),
  botId: BotIdSchema,
  name: z.string().min(1),
  shortName: z.string().nullable().default(null),
  scope: BotScopeSchema.catch("personal").default("personal"),
  hidden: z.boolean().catch(false).default(false),
  teamSlug: z.string().nullable().default(null),
  avatar: BotAvatarSchema.catch(() => ({ ...DEFAULT_BOT_AVATAR })).default(() => ({
    ...DEFAULT_BOT_AVATAR,
  })),
  avatarDataUri: z.string().nullable().default(null),
  status: BotRuntimeStatusSchema.catch("idle").default("idle"),
  activeTaskCount: z.number().int().nonnegative().default(0),
  driftAlertTaskCount: z.number().int().nonnegative().default(0),
  pendingConfirmTaskCount: z.number().int().nonnegative().catch(0).optional(),
  waitingPermissionCount: z.number().int().nonnegative().default(0),
  activeThreadCount: z.number().int().nonnegative().catch(0).default(0),
  needsReplyThreadCount: z.number().int().nonnegative().catch(0).default(0),
  threadSummaries: z
    .array(BotGraphBotThreadSummarySchema)
    .max(BOT_GRAPH_BOT_THREAD_SUMMARY_LIMIT)
    .catch([])
    .default([]),
  extraThreads: z.array(BotGraphBotThreadSummarySchema).catch([]).default([]),
  primaryThreadId: z.string().nullable().default(null),
  primaryAgentId: z.string().nullable().default(null),
  pendingPermissions: z.array(TriagePermissionSummarySchema).default([]),
  pendingPermissionEntries: z.array(BotGraphPendingPermissionEntrySchema).default([]),
  relatedTaskIds: z.array(z.string()).default([]),
});
export type BotGraphTopologyBotNode = z.infer<typeof BotGraphTopologyBotNodeSchema>;

export const BotGraphTopologyWorkspaceGroupSchema = z.object({
  nodeKey: z.string().min(1),
  workspaceId: z.string().nullable().default(null),
  name: z.string().min(1),
  branch: z.string().nullable().default(null),
  ownerId: z.string().nullable().default(null),
  ownerName: z.string().nullable().default(null),
  activeAgents: z.array(BotGraphTopologyAgentSummarySchema).default([]),
  archivedAgents: z.array(BotGraphTopologyAgentSummarySchema).default([]),
  archivedCount: z.number().int().nonnegative().default(0),
});
export type BotGraphTopologyWorkspaceGroup = z.infer<typeof BotGraphTopologyWorkspaceGroupSchema>;

export const BotGraphEdgeKindSchema = z.enum([
  "member_bot",
  "trigger_bot",
  "bot_bot_active",
  "bot_bot_history_30d",
  "bot_workspace",
  "bot_agent",
]);
export type BotGraphEdgeKind = z.infer<typeof BotGraphEdgeKindSchema>;

export const BotGraphEdgeItemSummarySchema = z.object({
  kind: z.enum(["task", "delegation", "event", "handoff"]),
  id: z.string().min(1),
  title: z.string(),
  status: z.string(),
  rootTaskId: z.string().nullable().default(null),
  createdAt: z.string(),
});
export type BotGraphEdgeItemSummary = z.infer<typeof BotGraphEdgeItemSummarySchema>;

export const BotGraphTopologyEdgeSchema = z.object({
  edgeKey: z.string().min(1),
  kind: BotGraphEdgeKindSchema,
  fromNodeKey: z.string().min(1),
  toNodeKey: z.string().min(1),
  count: z.number().int().positive().default(1),
  severity: BotGraphSeveritySchema.catch("normal").default("normal"),
  rootTaskIds: z.array(z.string()).default([]),
  items: z.array(BotGraphEdgeItemSummarySchema).default([]),
});
export type BotGraphTopologyEdge = z.infer<typeof BotGraphTopologyEdgeSchema>;

export const BotGraphRootTaskChoiceSchema = z.object({
  rootTaskId: BotTaskIdSchema,
  title: z.string(),
  status: BotTaskStatusSchema,
  priority: BotTaskPrioritySchema,
  ownerBotId: z.string(),
  ownerBotName: z.string(),
  totalTasks: z.number().int().nonnegative().default(0),
  activeTasks: z.number().int().nonnegative().default(0),
  blockedTasks: z.number().int().nonnegative().default(0),
  driftAlertTasks: z.number().int().nonnegative().default(0),
  pendingConfirmTasks: z.number().int().nonnegative().catch(0).optional(),
  updatedAt: z.string(),
});
export type BotGraphRootTaskChoice = z.infer<typeof BotGraphRootTaskChoiceSchema>;

export const BotGraphTopologyPayloadSchema = z.object({
  hostId: z.string(),
  generatedAt: z.string(),
  members: z.array(BotGraphTopologyMemberNodeSchema).default([]),
  triggers: z.array(BotGraphTopologyTriggerNodeSchema).default([]),
  bots: z.array(BotGraphTopologyBotNodeSchema).default([]),
  workspaceGroups: z.array(BotGraphTopologyWorkspaceGroupSchema).default([]),
  edges: z.array(BotGraphTopologyEdgeSchema).default([]),
  rootTaskChoices: z.array(BotGraphRootTaskChoiceSchema).default([]),
});
export type BotGraphTopologyPayload = z.infer<typeof BotGraphTopologyPayloadSchema>;

export const BotGraphTaskFlowLaneSchema = z.object({
  botId: z.string().min(1),
  botName: z.string().min(1),
  avatar: BotAvatarSchema.optional(),
  avatarDataUri: z.string().nullable().optional(),
  scope: BotScopeSchema.optional(),
  laneIndex: z.number().int().nonnegative(),
});
export type BotGraphTaskFlowLane = z.infer<typeof BotGraphTaskFlowLaneSchema>;

export const BotGraphTaskFlowNodeSchema = z.object({
  taskId: BotTaskIdSchema,
  rootTaskId: BotTaskIdSchema,
  parentTaskId: BotTaskIdSchema.nullable().default(null),
  title: z.string(),
  summary: z.string().default(""),
  status: BotTaskStatusSchema,
  priority: BotTaskPrioritySchema,
  ownerBotId: z.string(),
  ownerBotName: z.string(),
  driftState: BotTaskDriftStateSchema.catch("none").default("none"),
  driftReason: BotTaskDriftReasonSchema.nullable().default(null),
  blockedReason: z.string().nullable().default(null),
  unmetDependencies: z.array(BotTaskUnmetDependencySchema).default([]),
  links: z.array(BotTaskLinkSchema).default([]),
  deliverables: z.array(BotTaskDeliverableSchema).default([]),
  executionSummary: BotTaskExecutionSummarySchema.default({
    activeCount: 0,
    terminalCount: 0,
    failedCount: 0,
    lastTerminalAt: null,
    links: [],
  }),
  startedAt: z.string().nullable().default(null),
  completedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  durationMs: z.number().nonnegative().nullable().default(null),
  columnIndex: z.number().int().nonnegative().default(0),
  laneIndex: z.number().int().nonnegative().default(0),
  treeRowIndex: z.number().int().nonnegative().default(0),
  mountedAgents: z.array(BotGraphTopologyAgentSummarySchema).default([]),
  sourceThreadId: z.string().trim().max(128).nullable().optional(),
  linkedThreads: z.array(BotTaskThreadBriefSchema).optional(),
});
export type BotGraphTaskFlowNode = z.infer<typeof BotGraphTaskFlowNodeSchema>;

export const BotGraphTaskFlowEdgeKindSchema = z.enum(["parent", "depends_on", "handoff"]);
export type BotGraphTaskFlowEdgeKind = z.infer<typeof BotGraphTaskFlowEdgeKindSchema>;

export const BotGraphTaskFlowEdgeSchema = z.object({
  edgeKey: z.string().min(1),
  kind: BotGraphTaskFlowEdgeKindSchema,
  fromTaskId: BotTaskIdSchema,
  toTaskId: BotTaskIdSchema,
  satisfied: z.boolean().optional(),
  crossBot: z.boolean().default(false),
});
export type BotGraphTaskFlowEdge = z.infer<typeof BotGraphTaskFlowEdgeSchema>;

export const BotGraphTaskFlowPayloadSchema = z.object({
  hostId: z.string(),
  generatedAt: z.string(),
  rootTaskId: BotTaskIdSchema,
  rootTask: BotGraphTaskFlowNodeSchema.nullable().default(null),
  tasks: z.array(BotGraphTaskFlowNodeSchema).default([]),
  edges: z.array(BotGraphTaskFlowEdgeSchema).default([]),
  lanes: z.array(BotGraphTaskFlowLaneSchema).default([]),
});
export type BotGraphTaskFlowPayload = z.infer<typeof BotGraphTaskFlowPayloadSchema>;

// ======================== Pure Folding & Aggregation ========================

export interface WorkspaceMetadataLike {
  readonly workspaceId: string;
  readonly name: string;
  readonly branch?: string | null;
  readonly ownerId?: string | null;
  readonly ownerName?: string | null;
}

function isArchivedAgentStatus(agent: BotGraphTopologyAgentSummary): boolean {
  return agent.isArchived || agent.runtimeStatus === "closed" || agent.runtimeStatus === "archived";
}

export function foldArchivedAgentsByWorkspace(params: {
  agents: readonly BotGraphTopologyAgentSummary[];
  workspacesById: ReadonlyMap<string, WorkspaceMetadataLike>;
  referencedWorkspaceIds?: ReadonlySet<string>;
  directGroupLabel?: string;
}): BotGraphTopologyWorkspaceGroup[] {
  const buckets = new Map<
    string,
    {
      workspaceId: string | null;
      name: string;
      branch: string | null;
      ownerId: string | null;
      ownerName: string | null;
      activeAgents: BotGraphTopologyAgentSummary[];
      archivedAgents: BotGraphTopologyAgentSummary[];
    }
  >();

  const ensureBucket = (wsId: string | null) => {
    const nodeKey = wsId ? `ws:${wsId}` : "ws:__direct__";
    const existing = buckets.get(nodeKey);
    if (existing) return existing;
    const meta = wsId ? params.workspacesById.get(wsId) : undefined;
    let fallbackName = params.directGroupLabel ?? "Direct / Subagents";
    if (wsId) {
      fallbackName = meta?.name || wsId;
    }
    const created = {
      workspaceId: wsId,
      name: fallbackName,
      branch: meta?.branch ?? null,
      ownerId: meta?.ownerId ?? null,
      ownerName: meta?.ownerName ?? null,
      activeAgents: [] as BotGraphTopologyAgentSummary[],
      archivedAgents: [] as BotGraphTopologyAgentSummary[],
    };
    buckets.set(nodeKey, created);
    return created;
  };

  if (params.referencedWorkspaceIds) {
    for (const wsId of params.referencedWorkspaceIds) {
      if (wsId.trim()) {
        ensureBucket(wsId.trim());
      }
    }
  }

  for (const agent of params.agents) {
    const wsId = agent.workspaceId?.trim() || null;
    const bucket = ensureBucket(wsId);
    const archived = isArchivedAgentStatus(agent);
    const normalized: BotGraphTopologyAgentSummary = {
      ...agent,
      isArchived: archived,
    };
    if (archived) {
      bucket.archivedAgents.push(normalized);
    } else {
      bucket.activeAgents.push(normalized);
    }
  }

  const groups: BotGraphTopologyWorkspaceGroup[] = [];
  for (const [nodeKey, bucket] of buckets.entries()) {
    bucket.activeAgents.sort((a, b) => {
      const permDiff = b.pendingPermissions.length - a.pendingPermissions.length;
      if (permDiff !== 0) return permDiff;
      const titleCmp = a.title.localeCompare(b.title);
      if (titleCmp !== 0) return titleCmp;
      return a.agentId.localeCompare(b.agentId);
    });
    bucket.archivedAgents.sort((a, b) => {
      const atA = a.lastActivityAt ?? "";
      const atB = b.lastActivityAt ?? "";
      const cmp = atB.localeCompare(atA);
      if (cmp !== 0) return cmp;
      return a.agentId.localeCompare(b.agentId);
    });
    groups.push({
      nodeKey,
      workspaceId: bucket.workspaceId,
      name: bucket.name,
      branch: bucket.branch,
      ownerId: bucket.ownerId,
      ownerName: bucket.ownerName,
      activeAgents: bucket.activeAgents,
      archivedAgents: bucket.archivedAgents,
      archivedCount: bucket.archivedAgents.length,
    });
  }

  groups.sort((a, b) => {
    if (a.workspaceId === null && b.workspaceId !== null) return 1;
    if (a.workspaceId !== null && b.workspaceId === null) return -1;
    const activeDiff = b.activeAgents.length - a.activeAgents.length;
    if (activeDiff !== 0) return activeDiff;
    return a.name.localeCompare(b.name);
  });
  return groups;
}

export interface BotToBotEdgeSignal {
  readonly fromBotId: string;
  readonly toBotId: string;
  readonly layer: "active" | "history_30d";
  readonly severity: BotGraphSeverity;
  readonly item: BotGraphEdgeItemSummary;
}

function severityRank(s: BotGraphSeverity): number {
  if (s === "danger") return 2;
  if (s === "warning") return 1;
  return 0;
}

export function mergeDynamicBotToBotEdges(
  signals: readonly BotToBotEdgeSignal[],
): BotGraphTopologyEdge[] {
  const buckets = new Map<
    string,
    {
      kind: "bot_bot_active" | "bot_bot_history_30d";
      fromNodeKey: string;
      toNodeKey: string;
      severity: BotGraphSeverity;
      rootTaskIds: Set<string>;
      itemsByKey: Map<string, BotGraphEdgeItemSummary>;
    }
  >();

  for (const sig of signals) {
    if (!sig.fromBotId || !sig.toBotId || sig.fromBotId === sig.toBotId) {
      continue;
    }
    const kind = sig.layer === "active" ? "bot_bot_active" : "bot_bot_history_30d";
    const edgeKey = `${kind}:${sig.fromBotId}->${sig.toBotId}`;
    let bucket = buckets.get(edgeKey);
    if (!bucket) {
      bucket = {
        kind,
        fromNodeKey: `bot:${sig.fromBotId}`,
        toNodeKey: `bot:${sig.toBotId}`,
        severity: kind === "bot_bot_active" ? sig.severity : "normal",
        rootTaskIds: new Set<string>(),
        itemsByKey: new Map<string, BotGraphEdgeItemSummary>(),
      };
      buckets.set(edgeKey, bucket);
    }
    if (kind === "bot_bot_active" && severityRank(sig.severity) > severityRank(bucket.severity)) {
      bucket.severity = sig.severity;
    }
    if (sig.item.rootTaskId) {
      bucket.rootTaskIds.add(sig.item.rootTaskId);
    }
    const itemKey = `${sig.item.kind}:${sig.item.id}`;
    if (!bucket.itemsByKey.has(itemKey)) {
      bucket.itemsByKey.set(itemKey, sig.item);
    }
  }

  const edges: BotGraphTopologyEdge[] = [];
  for (const [edgeKey, bucket] of buckets.entries()) {
    const items = Array.from(bucket.itemsByKey.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    if (items.length === 0) continue;
    edges.push({
      edgeKey,
      kind: bucket.kind,
      fromNodeKey: bucket.fromNodeKey,
      toNodeKey: bucket.toNodeKey,
      count: items.length,
      severity: bucket.severity,
      rootTaskIds: Array.from(bucket.rootTaskIds),
      items,
    });
  }

  edges.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "bot_bot_active" ? -1 : 1;
    }
    return a.edgeKey.localeCompare(b.edgeKey);
  });
  return edges;
}

export function filterTopologyEdgesByHistoryToggle(
  edges: readonly BotGraphTopologyEdge[],
  showHistory30d: boolean,
): BotGraphTopologyEdge[] {
  if (showHistory30d) {
    return [...edges];
  }
  return edges.filter((e) => e.kind !== "bot_bot_history_30d");
}

export interface TopologyHighlightResult {
  readonly active: boolean;
  readonly highlightedNodeKeys: ReadonlySet<string>;
  readonly highlightedEdgeKeys: ReadonlySet<string>;
}

export function computeTopologyHighlightSubgraph(
  payload: BotGraphTopologyPayload,
  params: { focusRootTaskId?: string | null; focusNodeKey?: string | null },
): TopologyHighlightResult {
  const focusRoot = params.focusRootTaskId?.trim() || null;
  const focusNode = params.focusNodeKey?.trim() || null;
  if (!focusRoot && !focusNode) {
    return {
      active: false,
      highlightedNodeKeys: new Set<string>(),
      highlightedEdgeKeys: new Set<string>(),
    };
  }

  const nodeKeys = new Set<string>();
  const edgeKeys = new Set<string>();

  if (focusNode) {
    nodeKeys.add(focusNode);
    for (const edge of payload.edges) {
      if (edge.fromNodeKey === focusNode || edge.toNodeKey === focusNode) {
        edgeKeys.add(edge.edgeKey);
        nodeKeys.add(edge.fromNodeKey);
        nodeKeys.add(edge.toNodeKey);
      }
    }
  }

  if (focusRoot) {
    for (const edge of payload.edges) {
      if (edge.rootTaskIds.includes(focusRoot)) {
        edgeKeys.add(edge.edgeKey);
        nodeKeys.add(edge.fromNodeKey);
        nodeKeys.add(edge.toNodeKey);
      }
    }
    const visibleBotKeySet = new Set(payload.bots.map((b) => b.nodeKey));
    for (const bot of payload.bots) {
      if (bot.relatedTaskIds.includes(focusRoot)) {
        nodeKeys.add(bot.nodeKey);
      }
    }
    for (const choice of payload.rootTaskChoices) {
      if (choice.rootTaskId === focusRoot) {
        const botKey = `bot:${choice.ownerBotId}`;
        if (visibleBotKeySet.has(botKey)) {
          nodeKeys.add(botKey);
        }
      }
    }
    for (const wg of payload.workspaceGroups) {
      for (const ag of wg.activeAgents) {
        if (ag.relatedTaskIds.includes(focusRoot)) {
          nodeKeys.add(ag.nodeKey);
        }
      }
      for (const ag of wg.archivedAgents) {
        if (ag.relatedTaskIds.includes(focusRoot)) {
          nodeKeys.add(wg.nodeKey);
        }
      }
    }
  }

  return {
    active: nodeKeys.size > 0 || edgeKeys.size > 0,
    highlightedNodeKeys: nodeKeys,
    highlightedEdgeKeys: edgeKeys,
  };
}

// ======================== Topology 3-Tier Deterministic Layout ========================

export interface TopologyNodeRect {
  readonly nodeKey: string;
  readonly tier: 0 | 1 | 2;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TopologyGroupLayout {
  readonly workspaceGroup: BotGraphTopologyWorkspaceGroup;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly agentRects: readonly TopologyNodeRect[];
}

export interface TopologyCanvasEdgePath {
  readonly edge: BotGraphTopologyEdge;
  readonly d: string;
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
  readonly midX: number;
  readonly midY: number;
  readonly arrowPoints: string;
  readonly isDashed: boolean;
}

export interface TopologyCanvasLayout {
  readonly width: number;
  readonly height: number;
  readonly tierHeaders: ReadonlyArray<{ tier: 0 | 1 | 2; x: number; width: number }>;
  readonly memberRects: readonly TopologyNodeRect[];
  readonly triggerRects: readonly TopologyNodeRect[];
  readonly botRects: readonly TopologyNodeRect[];
  readonly workspaceLayouts: readonly TopologyGroupLayout[];
  readonly edgePaths: readonly TopologyCanvasEdgePath[];
}

function buildArrowPoints(tipX: number, tipY: number, fromX: number, fromY: number): string {
  const dx = tipX - fromX;
  const dy = tipY - fromY;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const size = 7;
  const wing = 4;
  const baseX = tipX - ux * size;
  const baseY = tipY - uy * size;
  const leftX = baseX - uy * wing;
  const leftY = baseY + ux * wing;
  const rightX = baseX + uy * wing;
  const rightY = baseY - ux * wing;
  return `${tipX.toFixed(1)},${tipY.toFixed(1)} ${leftX.toFixed(1)},${leftY.toFixed(1)} ${rightX.toFixed(1)},${rightY.toFixed(1)}`;
}

export const BOT_GRAPH_TOPOLOGY_BOT_CARD_COLLAPSED_HEIGHT = 94 as const;

export function computeTopologyCanvasLayout(
  payload: BotGraphTopologyPayload,
  options: {
    width?: number;
    showHistory30d: boolean;
    expandedBotKeys?: ReadonlySet<string>;
  },
): TopologyCanvasLayout {
  const totalWidth = Math.max(920, Math.round(options.width ?? 1040));
  const padX = 18;
  const topY = 44;
  const gap01 = 100;
  const gap12 = 176;
  const usable = totalWidth - padX * 2 - gap01 - gap12;
  const tier0W = Math.max(196, Math.round(usable * 0.26));
  const tier1W = Math.max(224, Math.round(usable * 0.34));
  const tier2W = Math.max(236, usable - tier0W - tier1W);

  const tier0X = padX;
  const tier1X = tier0X + tier0W + gap01;
  const tier2X = tier1X + tier1W + gap12;

  const rectByKey = new Map<string, TopologyNodeRect>();
  const memberRects: TopologyNodeRect[] = [];
  const triggerRects: TopologyNodeRect[] = [];
  const botRects: TopologyNodeRect[] = [];
  const workspaceLayouts: TopologyGroupLayout[] = [];

  // Tier 0: Members + Triggers
  let y0 = topY;
  for (const m of payload.members) {
    const rect: TopologyNodeRect = {
      nodeKey: m.nodeKey,
      tier: 0,
      x: tier0X,
      y: y0,
      width: tier0W,
      height: 62,
    };
    memberRects.push(rect);
    rectByKey.set(rect.nodeKey, rect);
    y0 += rect.height + 12;
  }
  if (payload.triggers.length > 0 && payload.members.length > 0) {
    y0 += 6;
  }
  for (const tr of payload.triggers) {
    const rect: TopologyNodeRect = {
      nodeKey: tr.nodeKey,
      tier: 0,
      x: tier0X,
      y: y0,
      width: tier0W,
      height: 54,
    };
    triggerRects.push(rect);
    rectByKey.set(rect.nodeKey, rect);
    y0 += rect.height + 12;
  }

  // Tier 1: Bots
  let y1 = topY;
  for (const bot of payload.bots) {
    const visibleThreads = bot.threadSummaries ?? [];
    const extraThreads = bot.extraThreads ?? [];
    const totalThreads = Math.max(
      bot.activeThreadCount ?? 0,
      visibleThreads.length + extraThreads.length,
    );
    const overflowCount = Math.max(0, totalThreads - visibleThreads.length);
    const isExpanded =
      Boolean(options.expandedBotKeys?.has(bot.nodeKey)) && visibleThreads.length > 0;
    const height = isExpanded
      ? BOT_GRAPH_TOPOLOGY_BOT_CARD_COLLAPSED_HEIGHT +
        10 +
        visibleThreads.length * 44 +
        (overflowCount > 0 ? 30 : 0)
      : BOT_GRAPH_TOPOLOGY_BOT_CARD_COLLAPSED_HEIGHT;
    const rect: TopologyNodeRect = {
      nodeKey: bot.nodeKey,
      tier: 1,
      x: tier1X,
      y: y1,
      width: tier1W,
      height,
    };
    botRects.push(rect);
    rectByKey.set(rect.nodeKey, rect);
    y1 += rect.height + 16;
  }

  // Tier 2: Workspace Groups & nested active agents + folded archived footer
  let y2 = topY;
  const wsHeaderH = 44;
  const agentRowH = 46;
  const agentGap = 8;
  const archivedFooterH = 30;
  for (const ws of payload.workspaceGroups) {
    const agentRects: TopologyNodeRect[] = [];
    let innerY = y2 + wsHeaderH;
    for (const ag of ws.activeAgents) {
      const agRect: TopologyNodeRect = {
        nodeKey: ag.nodeKey,
        tier: 2,
        x: tier2X + 10,
        y: innerY,
        width: tier2W - 20,
        height: agentRowH,
      };
      agentRects.push(agRect);
      rectByKey.set(agRect.nodeKey, agRect);
      innerY += agentRowH + agentGap;
    }
    if (ws.archivedCount > 0) {
      innerY += archivedFooterH;
    }
    const groupHeight = Math.max(66, innerY - y2 + 10);
    const wsGroupRect: TopologyNodeRect = {
      nodeKey: ws.nodeKey,
      tier: 2,
      x: tier2X,
      y: y2,
      width: tier2W,
      height: groupHeight,
    };
    rectByKey.set(ws.nodeKey, wsGroupRect);
    workspaceLayouts.push({
      workspaceGroup: ws,
      x: tier2X,
      y: y2,
      width: tier2W,
      height: groupHeight,
      agentRects,
    });
    y2 += groupHeight + 16;
  }

  // Edges
  const visibleEdges = filterTopologyEdgesByHistoryToggle(payload.edges, options.showHistory30d);
  const edgePaths: TopologyCanvasEdgePath[] = [];
  let botArcIndex = 0;

  const getAnchorY = (rect: TopologyNodeRect): number =>
    rect.tier === 1
      ? rect.y + Math.min(rect.height / 2, BOT_GRAPH_TOPOLOGY_BOT_CARD_COLLAPSED_HEIGHT / 2)
      : rect.y + rect.height / 2;

  for (const edge of visibleEdges) {
    const fromRect = rectByKey.get(edge.fromNodeKey);
    const toRect = rectByKey.get(edge.toNodeKey);
    if (!fromRect || !toRect) continue;

    const isBotToBot = edge.kind === "bot_bot_active" || edge.kind === "bot_bot_history_30d";
    const isDashed = edge.kind === "bot_bot_history_30d";

    if (isBotToBot) {
      const slot = botArcIndex;
      botArcIndex += 1;
      const laneOffset = 34 + (slot % 4) * 26;
      const startX = fromRect.x + fromRect.width;
      const startY = getAnchorY(fromRect) + (edge.kind === "bot_bot_history_30d" ? 8 : -8);
      const endX = toRect.x + toRect.width;
      const endY = getAnchorY(toRect) + (edge.kind === "bot_bot_history_30d" ? 8 : -8);
      const ctrlX = Math.max(startX, endX) + laneOffset;
      const d = `M ${startX} ${startY} C ${ctrlX} ${startY}, ${ctrlX} ${endY}, ${endX} ${endY}`;
      const midX = 0.125 * startX + 0.75 * ctrlX + 0.125 * endX;
      const midY = (startY + endY) / 2 + (isDashed ? 11 : -11);
      edgePaths.push({
        edge,
        d,
        startX,
        startY,
        endX,
        endY,
        midX,
        midY,
        arrowPoints: buildArrowPoints(endX, endY, ctrlX, endY),
        isDashed,
      });
      continue;
    }

    const startX = fromRect.x + fromRect.width;
    const startY = getAnchorY(fromRect);
    const endX = toRect.x;
    const endY = getAnchorY(toRect);
    const dx = Math.abs(endX - startX);
    let c1x = startX + Math.max(36, dx * 0.45);
    let c2x = endX - Math.max(36, dx * 0.45);
    let midX = (startX + endX) / 2;
    let midY = (startY + endY) / 2;
    if (toRect.tier === 2) {
      c1x = startX + Math.max(54, dx * 0.56);
      c2x = endX - Math.max(32, dx * 0.28);
      midX = startX + (endX - startX) * 0.78;
      midY = startY + (endY - startY) * 0.78;
    }
    const d = `M ${startX} ${startY} C ${c1x} ${startY}, ${c2x} ${endY}, ${endX} ${endY}`;
    edgePaths.push({
      edge,
      d,
      startX,
      startY,
      endX,
      endY,
      midX,
      midY,
      arrowPoints: buildArrowPoints(endX, endY, c2x, endY),
      isDashed,
    });
  }

  const maxY = Math.max(y0, y1, y2, topY + 120);
  return {
    width: totalWidth,
    height: maxY + 24,
    tierHeaders: [
      { tier: 0, x: tier0X, width: tier0W },
      { tier: 1, x: tier1X, width: tier1W },
      { tier: 2, x: tier2X, width: tier2W },
    ],
    memberRects,
    triggerRects,
    botRects,
    workspaceLayouts,
    edgePaths,
  };
}

// ======================== Task Flow DAG Layering & Layout ========================

export interface DagLayeredNodeResult {
  readonly columnByTaskId: ReadonlyMap<string, number>;
  readonly treeRowByTaskId: ReadonlyMap<string, number>;
}

export function computeTaskFlowDagLayers(
  tasks: ReadonlyArray<{
    readonly taskId: string;
    readonly parentTaskId: string | null;
    readonly createdAt: string;
    readonly title: string;
  }>,
  edges: ReadonlyArray<{
    readonly kind: BotGraphTaskFlowEdgeKind;
    readonly fromTaskId: string;
    readonly toTaskId: string;
  }>,
): DagLayeredNodeResult {
  const byId = new Map(tasks.map((t) => [t.taskId, t]));
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const preds = new Map<string, string[]>();

  for (const t of tasks) {
    inDegree.set(t.taskId, 0);
    adj.set(t.taskId, []);
    preds.set(t.taskId, []);
  }

  const seenEdge = new Set<string>();
  for (const e of edges) {
    if (e.kind !== "parent" && e.kind !== "depends_on") {
      continue;
    }
    if (!byId.has(e.fromTaskId) || !byId.has(e.toTaskId) || e.fromTaskId === e.toTaskId) {
      continue;
    }
    const key = `${e.fromTaskId}->${e.toTaskId}`;
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    adj.get(e.fromTaskId)!.push(e.toTaskId);
    preds.get(e.toTaskId)!.push(e.fromTaskId);
    inDegree.set(e.toTaskId, (inDegree.get(e.toTaskId) ?? 0) + 1);
  }

  const sortIds = (ids: string[]) =>
    ids.sort((a, b) => {
      const ta = byId.get(a);
      const tb = byId.get(b);
      const cCmp = (ta?.createdAt ?? "").localeCompare(tb?.createdAt ?? "");
      if (cCmp !== 0) return cCmp;
      return a.localeCompare(b);
    });

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  sortIds(queue);

  const columnByTaskId = new Map<string, number>();
  const remaining = new Set(tasks.map((t) => t.taskId));
  const order: string[] = [];

  while (remaining.size > 0) {
    if (queue.length === 0) {
      const fallback = sortIds(Array.from(remaining))[0]!;
      queue.push(fallback);
    }
    const curr = queue.shift()!;
    if (!remaining.has(curr)) continue;
    remaining.delete(curr);
    order.push(curr);

    let maxPredCol = -1;
    for (const p of preds.get(curr) ?? []) {
      const pCol = columnByTaskId.get(p);
      if (pCol !== undefined && pCol > maxPredCol) {
        maxPredCol = pCol;
      }
    }
    columnByTaskId.set(curr, maxPredCol + 1);

    for (const nxt of adj.get(curr) ?? []) {
      if (!remaining.has(nxt)) continue;
      const nextDeg = Math.max(0, (inDegree.get(nxt) ?? 1) - 1);
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) {
        queue.push(nxt);
        sortIds(queue);
      }
    }
  }

  // Compute deterministic parent-child DFS treeRowIndex
  const childrenByParent = new Map<string, string[]>();
  const roots: string[] = [];
  for (const t of tasks) {
    if (t.parentTaskId && byId.has(t.parentTaskId) && t.parentTaskId !== t.taskId) {
      const list = childrenByParent.get(t.parentTaskId) ?? [];
      list.push(t.taskId);
      childrenByParent.set(t.parentTaskId, list);
    } else {
      roots.push(t.taskId);
    }
  }
  sortIds(roots);
  for (const list of childrenByParent.values()) {
    sortIds(list);
  }

  const treeRowByTaskId = new Map<string, number>();
  let nextRow = 0;
  const visitedTree = new Set<string>();
  const dfsTree = (taskId: string) => {
    if (visitedTree.has(taskId)) return;
    visitedTree.add(taskId);
    treeRowByTaskId.set(taskId, nextRow);
    nextRow += 1;
    for (const childId of childrenByParent.get(taskId) ?? []) {
      dfsTree(childId);
    }
  };
  for (const r of roots) {
    dfsTree(r);
  }
  for (const id of order) {
    dfsTree(id);
  }

  return { columnByTaskId, treeRowByTaskId };
}

export interface TaskFlowNodeRect {
  readonly node: BotGraphTaskFlowNode;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TaskFlowSwimlaneBand {
  readonly lane: BotGraphTaskFlowLane;
  readonly y: number;
  readonly height: number;
}

export interface TaskFlowEdgePath {
  readonly edge: BotGraphTaskFlowEdge;
  readonly d: string;
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
  readonly midX: number;
  readonly midY: number;
  readonly arrowPoints: string;
  readonly isDashed: boolean;
}

export interface TaskFlowCanvasLayout {
  readonly width: number;
  readonly height: number;
  readonly mode: BotGraphTaskFlowLayoutMode;
  readonly laneHeaderWidth: number;
  readonly columnCount: number;
  readonly swimlanes: readonly TaskFlowSwimlaneBand[];
  readonly nodeRects: readonly TaskFlowNodeRect[];
  readonly edgePaths: readonly TaskFlowEdgePath[];
}

export function computeTaskFlowCanvasLayout(
  payload: BotGraphTaskFlowPayload,
  options: { mode: BotGraphTaskFlowLayoutMode },
): TaskFlowCanvasLayout {
  const mode = options.mode;
  const cardW = 248;
  const cardH = 140;
  const colGap = 64;
  const rowGap = 20;
  const lanePadY = 16;
  const topPad = 18;
  const laneHeaderWidth = mode === "swimlane" ? 168 : 20;
  const startX = laneHeaderWidth + 24;

  let maxCol = 0;
  for (const task of payload.tasks) {
    if (task.columnIndex > maxCol) {
      maxCol = task.columnIndex;
    }
  }
  const columnCount = payload.tasks.length > 0 ? maxCol + 1 : 1;

  const nodeRects: TaskFlowNodeRect[] = [];
  const swimlanes: TaskFlowSwimlaneBand[] = [];
  const rectByTaskId = new Map<string, TaskFlowNodeRect>();

  let curY = topPad;
  if (mode === "swimlane") {
    const laneTasksByIndex = new Map<number, BotGraphTaskFlowNode[]>();
    for (const t of payload.tasks) {
      const list = laneTasksByIndex.get(t.laneIndex) ?? [];
      list.push(t);
      laneTasksByIndex.set(t.laneIndex, list);
    }

    for (const lane of payload.lanes) {
      const tasksInLane = [...(laneTasksByIndex.get(lane.laneIndex) ?? [])].sort((a, b) => {
        if (a.columnIndex !== b.columnIndex) return a.columnIndex - b.columnIndex;
        return a.treeRowIndex - b.treeRowIndex;
      });
      const colSlotCount = new Map<number, number>();
      let maxSlotsInLane = 1;
      for (const task of tasksInLane) {
        const slot = colSlotCount.get(task.columnIndex) ?? 0;
        colSlotCount.set(task.columnIndex, slot + 1);
        if (slot + 1 > maxSlotsInLane) {
          maxSlotsInLane = slot + 1;
        }
        const x = startX + task.columnIndex * (cardW + colGap);
        const y = curY + lanePadY + slot * (cardH + rowGap);
        const rect: TaskFlowNodeRect = { node: task, x, y, width: cardW, height: cardH };
        nodeRects.push(rect);
        rectByTaskId.set(task.taskId, rect);
      }
      const laneHeight = lanePadY * 2 + maxSlotsInLane * cardH + (maxSlotsInLane - 1) * rowGap;
      swimlanes.push({ lane, y: curY, height: laneHeight });
      curY += laneHeight + 14;
    }
  } else {
    const ordered = [...payload.tasks].sort((a, b) => a.treeRowIndex - b.treeRowIndex);
    for (let idx = 0; idx < ordered.length; idx += 1) {
      const task = ordered[idx]!;
      const x = startX + task.columnIndex * (cardW + colGap);
      const y = topPad + idx * (cardH + rowGap);
      const rect: TaskFlowNodeRect = { node: task, x, y, width: cardW, height: cardH };
      nodeRects.push(rect);
      rectByTaskId.set(task.taskId, rect);
      curY = Math.max(curY, y + cardH + rowGap);
    }
  }

  const edgePaths: TaskFlowEdgePath[] = [];
  for (const edge of payload.edges) {
    const fromRect = rectByTaskId.get(edge.fromTaskId);
    const toRect = rectByTaskId.get(edge.toTaskId);
    if (!fromRect || !toRect) continue;

    const isDashed = edge.kind === "depends_on" && edge.satisfied !== true;
    let verticalOffset = 0;
    if (edge.kind === "depends_on") {
      verticalOffset = -10;
    } else if (edge.kind === "handoff") {
      verticalOffset = 10;
    }

    if (fromRect.x < toRect.x) {
      const sx = fromRect.x + fromRect.width;
      const sy = fromRect.y + fromRect.height / 2 + verticalOffset;
      const ex = toRect.x;
      const ey = toRect.y + toRect.height / 2 + verticalOffset;
      const dx = Math.max(28, (ex - sx) * 0.48);
      const c1x = sx + dx;
      const c2x = ex - dx;
      edgePaths.push({
        edge,
        d: `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${ey}, ${ex} ${ey}`,
        startX: sx,
        startY: sy,
        endX: ex,
        endY: ey,
        midX: (sx + ex) / 2,
        midY: (sy + ey) / 2,
        arrowPoints: buildArrowPoints(ex, ey, c2x, ey),
        isDashed,
      });
    } else {
      const sx = fromRect.x + fromRect.width / 2;
      const sy = fromRect.y < toRect.y ? fromRect.y + fromRect.height : fromRect.y;
      const ex = toRect.x + toRect.width / 2;
      const ey = fromRect.y < toRect.y ? toRect.y : toRect.y + toRect.height;
      const ctrlX = Math.max(sx, ex) + 32;
      const d = `M ${sx} ${sy} C ${ctrlX} ${sy}, ${ctrlX} ${ey}, ${ex} ${ey}`;
      edgePaths.push({
        edge,
        d,
        startX: sx,
        startY: sy,
        endX: ex,
        endY: ey,
        midX: 0.125 * sx + 0.75 * ctrlX + 0.125 * ex,
        midY: (sy + ey) / 2,
        arrowPoints: buildArrowPoints(ex, ey, ctrlX, ey),
        isDashed,
      });
    }
  }

  const width = Math.max(
    640,
    startX + columnCount * cardW + Math.max(0, columnCount - 1) * colGap + 48,
  );
  const height = Math.max(220, curY + 18);
  return {
    width,
    height,
    mode,
    laneHeaderWidth,
    columnCount,
    swimlanes,
    nodeRects,
    edgePaths,
  };
}

export function formatTaskDurationCompact(durationMs: number | null | undefined): string {
  if (
    durationMs === null ||
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return "--";
  }
  const totalSec = Math.floor(durationMs / 1000);
  if (totalSec < 60) {
    return `${Math.max(1, totalSec)}s`;
  }
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) {
    return `${totalMin}m`;
  }
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}
