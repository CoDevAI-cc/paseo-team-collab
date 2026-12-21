import { z } from "zod";
import {
  BotDelegationRecordSchema,
  BotIdSchema,
  BotReviewVerdictSchema,
  BotTaskThreadBriefSchema,
} from "./bots.js";

export const TEAM_COLLAB_TASK_ID_META_KEY = "team-collab.task-id" as const;
export const TEAM_COLLAB_BOT_TASK_TIMELINE_KIND = "team-collab-bot-task-card" as const;
export const TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION = 1 as const;

export const BOT_TASK_MAX_TREE_DEPTH = 6 as const;
export const BOT_TASK_MAX_ACCEPTANCE_CRITERIA = 20 as const;
export const BOT_TASK_MAX_DEPENDS_ON = 20 as const;
export const BOT_TASK_PROMPT_MAX_ITEMS = 12 as const;
export const BOT_TASK_PROMPT_MAX_BYTES = 2048 as const;
export const BOT_TASK_PROMPT_LINE_MAX_BYTES = 160 as const;
export const BOT_TASK_DRIFT_IDLE_GRACE_MS = 15_000 as const;
export const BOT_TASK_DRIFT_RUNNING_GRACE_MS = 60_000 as const;
export const BOT_TASK_RECONCILE_DEFAULT_GRACE_MINUTES = 10 as const;
export const BOT_TASK_RECONCILE_MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;
export const BOT_TASK_RECONCILE_MAX_TASKS_PER_MESSAGE = 5 as const;
export const BOT_TASK_RECONCILE_MAX_THREADS_PER_BOT_PER_TICK = 3 as const;

export const BotTaskIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/);

export const BotTaskStatusSchema = z.enum([
  "pending",
  "in_progress",
  "waiting",
  "blocked",
  "done",
  "cancelled",
]);
export type BotTaskStatus = z.infer<typeof BotTaskStatusSchema>;

export const BotTaskPrioritySchema = z.enum(["urgent", "high", "normal", "low"]);
export type BotTaskPriority = z.infer<typeof BotTaskPrioritySchema>;

export const BotTaskRequesterKindSchema = z.enum(["member", "bot", "schedule", "event", "system"]);
export type BotTaskRequesterKind = z.infer<typeof BotTaskRequesterKindSchema>;

export const BotTaskAutoCreateSourceSchema = z.enum([
  "dispatch",
  "delegation",
  "delegation_caller_backfill",
  "handoff",
  "native_create_agent_hook",
  "schedule",
]);
export type BotTaskAutoCreateSource = z.infer<typeof BotTaskAutoCreateSourceSchema>;

export const BotTaskExecutorKindSchema = z.enum(["self", "bot", "agent", "member"]);
export type BotTaskExecutorKind = z.infer<typeof BotTaskExecutorKindSchema>;

export const BotTaskOutboundGroupKindSchema = z.enum(["root", "unattached_legacy"]);
export type BotTaskOutboundGroupKind = z.infer<typeof BotTaskOutboundGroupKindSchema>;

export const BotTaskListDirectionSchema = z.enum(["received", "outbound", "all"]);
export type BotTaskListDirection = z.infer<typeof BotTaskListDirectionSchema>;

export const BotTaskDelegationRunSchema = BotDelegationRecordSchema.extend({
  attemptIndex: z.number().int().positive(),
  durationMs: z.number().nonnegative().nullable().catch(null).default(null),
});
export type BotTaskDelegationRun = z.infer<typeof BotTaskDelegationRunSchema>;

export const BotTaskLinkKindSchema = z.enum([
  "agent",
  "workspace",
  "delegation",
  "dispatch",
  "handoff",
  "thread",
]);
export type BotTaskLinkKind = z.infer<typeof BotTaskLinkKindSchema>;

export const BotTaskLinkRelationSchema = z.enum([
  "executes",
  "delegates",
  "hands_off",
  "observes",
  "origin",
]);
export type BotTaskLinkRelation = z.infer<typeof BotTaskLinkRelationSchema>;

export const BotTaskLinkRuntimeStatusSchema = z.enum([
  "initializing",
  "running",
  "waiting_permission",
  "needs_input",
  "idle",
  "completed",
  "failed",
  "aborted",
  "canceled",
  "closed",
  "archived",
  "unknown",
]);
export type BotTaskLinkRuntimeStatus = z.infer<typeof BotTaskLinkRuntimeStatusSchema>;

export const BotTaskDeliverableKindSchema = z.enum([
  "pr",
  "commit",
  "file",
  "openspec",
  "url",
  "artifact",
  "note",
]);
export type BotTaskDeliverableKind = z.infer<typeof BotTaskDeliverableKindSchema>;

export const BotTaskDeliverableInputSchema = z.object({
  kind: BotTaskDeliverableKindSchema,
  label: z.string().trim().min(1).max(160),
  ref: z.string().trim().min(1).max(500),
  workspaceId: z.string().trim().min(1).max(128).nullable().optional(),
  agentId: z.string().trim().min(1).max(128).nullable().optional(),
});
export type BotTaskDeliverableInput = z.infer<typeof BotTaskDeliverableInputSchema>;

export const BotTaskDeliverableSchema = BotTaskDeliverableInputSchema.extend({
  deliverableId: z.string().trim().min(1).max(64),
  taskId: BotTaskIdSchema,
  createdBy: z.string().trim().max(128).nullable().default(null),
  createdAt: z.string().min(1),
});
export type BotTaskDeliverable = z.infer<typeof BotTaskDeliverableSchema>;

export const BotTaskLinkSchema = z.object({
  linkId: z.string().trim().min(1).max(64),
  taskId: BotTaskIdSchema,
  kind: BotTaskLinkKindSchema,
  targetId: z.string().trim().min(1).max(200),
  hostId: z.string().trim().max(128).nullable().default(null),
  workspaceId: z.string().trim().max(128).nullable().default(null),
  targetBotId: z.string().trim().max(64).nullable().default(null),
  relation: BotTaskLinkRelationSchema.catch("executes").default("executes"),
  label: z.string().trim().max(160).nullable().default(null),
  createdAt: z.string().min(1),
  runtimeStatus: BotTaskLinkRuntimeStatusSchema.optional(),
  lastActivityAt: z.string().nullable().optional(),
  lastTerminalAt: z.string().nullable().optional(),
  pendingPermissions: z.number().int().nonnegative().optional(),
});
export type BotTaskLink = z.infer<typeof BotTaskLinkSchema>;

export const BotTaskEventKindSchema = z.enum([
  "created",
  "auto_created",
  "status_changed",
  "reassigned",
  "linked",
  "deliverable_added",
  "dispatched_to_bot",
  "updated",
]);
export type BotTaskEventKind = z.infer<typeof BotTaskEventKindSchema>;

export const BotTaskActorKindSchema = z.enum(["member", "bot", "system", "hook"]);
export type BotTaskActorKind = z.infer<typeof BotTaskActorKindSchema>;

export const BotTaskEventSchema = z.object({
  eventId: z.string().trim().min(1).max(64),
  taskId: BotTaskIdSchema,
  eventKind: BotTaskEventKindSchema,
  actorKind: BotTaskActorKindSchema,
  actorId: z.string().trim().max(128).nullable().default(null),
  fromStatus: BotTaskStatusSchema.nullable().default(null),
  toStatus: BotTaskStatusSchema.nullable().default(null),
  fromBotId: z.string().trim().max(64).nullable().default(null),
  toBotId: z.string().trim().max(64).nullable().default(null),
  summary: z.string().max(500),
  detailJson: z.string().nullable().default(null),
  createdAt: z.string().min(1),
});
export type BotTaskEvent = z.infer<typeof BotTaskEventSchema>;

export const BotTaskDriftStateSchema = z.enum([
  "none",
  "settling",
  "pending_confirm",
  "needs_review",
]);
export type BotTaskDriftState = z.infer<typeof BotTaskDriftStateSchema>;

export const BotTaskDriftReasonSchema = z.enum([
  "execution_finished_unconfirmed",
  "execution_failed_or_closed",
]);
export type BotTaskDriftReason = z.infer<typeof BotTaskDriftReasonSchema>;

export const BotTaskExecutionLinkSummarySchema = z.object({
  linkId: z.string(),
  kind: BotTaskLinkKindSchema,
  targetId: z.string(),
  relation: BotTaskLinkRelationSchema,
  targetBotId: z.string().nullable().default(null),
  workspaceId: z.string().nullable().default(null),
  label: z.string().nullable().default(null),
  runtimeStatus: BotTaskLinkRuntimeStatusSchema,
  pendingPermissions: z.number().int().nonnegative().default(0),
});
export type BotTaskExecutionLinkSummary = z.infer<typeof BotTaskExecutionLinkSummarySchema>;

export const BotTaskExecutionSummarySchema = z.object({
  activeCount: z.number().int().nonnegative().default(0),
  terminalCount: z.number().int().nonnegative().default(0),
  failedCount: z.number().int().nonnegative().default(0),
  lastTerminalAt: z.string().nullable().default(null),
  links: z.array(BotTaskExecutionLinkSummarySchema).default([]),
});
export type BotTaskExecutionSummary = z.infer<typeof BotTaskExecutionSummarySchema>;

export const BotTaskUnmetDependencySchema = z.object({
  taskId: BotTaskIdSchema,
  title: z.string(),
  status: BotTaskStatusSchema,
  ownerBotId: z.string(),
});
export type BotTaskUnmetDependency = z.infer<typeof BotTaskUnmetDependencySchema>;

export const BotTaskRecordSchema = z.object({
  taskId: BotTaskIdSchema,
  rootTaskId: BotTaskIdSchema,
  parentTaskId: BotTaskIdSchema.nullable().default(null),
  title: z.string().trim().min(1).max(160),
  summary: z.string().max(4000).default(""),
  status: BotTaskStatusSchema.catch("pending").default("pending"),
  priority: BotTaskPrioritySchema.catch("normal").default("normal"),
  ownerBotId: BotIdSchema,
  ownerBotName: z.string().trim().max(120).optional(),
  requesterKind: BotTaskRequesterKindSchema.catch("member").default("member"),
  requesterId: z.string().trim().max(128).nullable().default(null),
  sourceThreadId: z.string().trim().max(128).nullable().default(null),
  sourceAgentId: z.string().trim().max(128).nullable().default(null),
  sourceScheduleId: z.string().trim().max(128).nullable().default(null),
  sourceTriggerRunId: z.string().trim().max(128).nullable().default(null),
  openspecRef: z.string().trim().max(240).nullable().default(null),
  blockedReason: z.string().trim().max(500).nullable().default(null),
  acceptanceCriteria: z
    .array(z.string().trim().min(1).max(300))
    .max(BOT_TASK_MAX_ACCEPTANCE_CRITERIA)
    .default([]),
  autoCreated: z.boolean().default(false),
  autoCreateSource: BotTaskAutoCreateSourceSchema.nullable().default(null),
  startedAt: z.string().nullable().default(null),
  completedAt: z.string().nullable().default(null),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  dependsOn: z.array(BotTaskIdSchema).max(BOT_TASK_MAX_DEPENDS_ON).default([]),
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
  driftState: BotTaskDriftStateSchema.catch("none").default("none"),
  driftReason: BotTaskDriftReasonSchema.nullable().default(null),
  sourceThread: BotTaskThreadBriefSchema.nullable().optional(),
  linkedThreads: z.array(BotTaskThreadBriefSchema).optional(),
  executorKind: BotTaskExecutorKindSchema.catch("self").optional(),
  executorKinds: z.array(BotTaskExecutorKindSchema).optional(),
  executorTargetLabel: z.string().trim().max(160).nullable().catch(null).optional(),
  delegationRunCount: z.number().int().nonnegative().catch(0).optional(),
  latestDelegationVerdict: BotReviewVerdictSchema.nullable().catch(null).optional(),
  delegationDepth: z.number().int().min(0).max(8).catch(0).optional(),
  delegationDepthLimitReached: z.boolean().catch(false).optional(),
  reopenCount: z.number().int().nonnegative().catch(0).optional(),
  outboundGroupKind: BotTaskOutboundGroupKindSchema.catch("root").optional(),
  rootTaskTitle: z.string().trim().max(160).nullable().catch(null).optional(),
});
export type BotTaskRecord = z.infer<typeof BotTaskRecordSchema>;

export const BotTaskSiblingSummarySchema = z.object({
  taskId: BotTaskIdSchema,
  title: z.string(),
  status: BotTaskStatusSchema,
  ownerBotId: z.string(),
  driftState: BotTaskDriftStateSchema.catch("none").optional(),
});
export type BotTaskSiblingSummary = z.infer<typeof BotTaskSiblingSummarySchema>;

export const BotTaskDetailSchema = z.object({
  task: BotTaskRecordSchema,
  events: z.array(BotTaskEventSchema).default([]),
  parentTask: BotTaskSiblingSummarySchema.nullable().default(null),
  childTasks: z.array(BotTaskSiblingSummarySchema).default([]),
  delegations: z.array(BotTaskDelegationRunSchema).optional(),
  outboundDelegations: z.array(BotTaskDelegationRunSchema).optional(),
});
export type BotTaskDetail = z.infer<typeof BotTaskDetailSchema>;

export const BotTaskListCountsSchema = z.object({
  total: z.number().int().nonnegative().default(0),
  active: z.number().int().nonnegative().default(0),
  pending: z.number().int().nonnegative().default(0),
  inProgress: z.number().int().nonnegative().default(0),
  waiting: z.number().int().nonnegative().default(0),
  blocked: z.number().int().nonnegative().default(0),
  done: z.number().int().nonnegative().default(0),
  cancelled: z.number().int().nonnegative().default(0),
  driftAlert: z.number().int().nonnegative().default(0),
  pendingConfirm: z.number().int().nonnegative().catch(0).default(0),
  waitingPermission: z.number().int().nonnegative().catch(0).default(0),
  receivedActive: z.number().int().nonnegative().catch(0).optional(),
  outboundActive: z.number().int().nonnegative().catch(0).optional(),
});
export type BotTaskListCounts = z.infer<typeof BotTaskListCountsSchema>;

export const BotTaskLingeringProtectedReasonSchema = z.enum([
  "managed_bot_thread",
  "shared_with_active_task",
  "self_agent",
  "policy_denied",
  "live_unavailable",
]);
export type BotTaskLingeringProtectedReason = z.infer<typeof BotTaskLingeringProtectedReasonSchema>;

export const BotTaskLingeringAgentSchema = z.object({
  agentId: z.string().min(1),
  title: z.string().nullable(),
  workspaceId: z.string().nullable(),
  runtimeStatus: BotTaskLinkRuntimeStatusSchema,
  linkKind: z.enum(["agent", "dispatch", "delegation"]),
  taskId: BotTaskIdSchema,
  archived: z.boolean(),
  protectedReason: BotTaskLingeringProtectedReasonSchema.nullable(),
  error: z.string().nullable().optional(),
});
export type BotTaskLingeringAgent = z.infer<typeof BotTaskLingeringAgentSchema>;

export const BotTaskTimelineCardActionSchema = z.enum([
  "created",
  "auto_created",
  "status_changed",
  "reassigned",
  "deliverable_added",
  "dispatched_to_bot",
]);
export type BotTaskTimelineCardAction = z.infer<typeof BotTaskTimelineCardActionSchema>;

export const BotTaskTimelineDeliverablePreviewSchema = z.object({
  kind: BotTaskDeliverableKindSchema,
  label: z.string(),
  ref: z.string(),
});
export type BotTaskTimelineDeliverablePreview = z.infer<
  typeof BotTaskTimelineDeliverablePreviewSchema
>;

export const BotTaskTimelineCardDataSchema = z.object({
  taskId: BotTaskIdSchema,
  rootTaskId: BotTaskIdSchema,
  botId: z.string().min(1),
  title: z.string().min(1),
  action: BotTaskTimelineCardActionSchema,
  status: BotTaskStatusSchema,
  previousStatus: BotTaskStatusSchema.nullable().optional(),
  priority: BotTaskPrioritySchema.catch("normal").default("normal"),
  autoCreated: z.boolean().default(false),
  summarySnippet: z.string().max(280).nullable().optional(),
  blockedReason: z.string().max(280).nullable().optional(),
  deliverablesPreview: z.array(BotTaskTimelineDeliverablePreviewSchema).max(3).default([]),
  eventAt: z.string().min(1),
});
export type BotTaskTimelineCardData = z.infer<typeof BotTaskTimelineCardDataSchema>;

export const BotTaskChangeEventSchema = z.object({
  revision: z.number().int().nonnegative(),
  hostId: z.string(),
  botIds: z.array(z.string()).default([]),
  taskId: BotTaskIdSchema.nullable().default(null),
  eventKind: BotTaskEventKindSchema.or(z.literal("sync")).default("updated"),
  updatedAt: z.string().min(1),
});
export type BotTaskChangeEvent = z.infer<typeof BotTaskChangeEventSchema>;

export function isBotTaskTerminalStatus(status: BotTaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

export function isBotTaskActiveStatus(status: BotTaskStatus): boolean {
  return (
    status === "pending" || status === "in_progress" || status === "waiting" || status === "blocked"
  );
}

export function isBotTaskLinkActiveRuntimeStatus(status: BotTaskLinkRuntimeStatus): boolean {
  return (
    status === "initializing" ||
    status === "running" ||
    status === "waiting_permission" ||
    status === "needs_input"
  );
}

export function isBotTaskLinkTerminalRuntimeStatus(status: BotTaskLinkRuntimeStatus): boolean {
  return (
    status === "idle" ||
    status === "completed" ||
    status === "failed" ||
    status === "aborted" ||
    status === "canceled" ||
    status === "closed" ||
    status === "archived"
  );
}

export function isBotTaskLinkFailureRuntimeStatus(status: BotTaskLinkRuntimeStatus): boolean {
  return status === "failed" || status === "aborted" || status === "canceled";
}

export function countBotTaskPendingPermissions(
  task: Pick<BotTaskRecord, "status" | "executionSummary">,
): number {
  if (!isBotTaskActiveStatus(task.status)) {
    return 0;
  }
  let total = 0;
  for (const link of task.executionSummary.links) {
    total += Math.max(0, link.pendingPermissions ?? 0);
  }
  return total;
}

export function hasBotTaskPendingPermission(
  task: Pick<BotTaskRecord, "status" | "executionSummary">,
): boolean {
  return countBotTaskPendingPermissions(task) > 0;
}

export interface DeriveBotTaskExecutorKindTaskInput {
  readonly ownerBotId: string;
  readonly links?: ReadonlyArray<
    Pick<BotTaskLink, "kind" | "relation" | "targetId" | "targetBotId">
  >;
  readonly executionSummary?: {
    readonly links?: ReadonlyArray<
      Pick<BotTaskExecutionLinkSummary, "kind" | "relation" | "targetId" | "targetBotId">
    >;
  } | null;
}

export interface DeriveBotTaskExecutorKindContext {
  readonly childTasks?: ReadonlyArray<{ readonly ownerBotId: string }>;
  readonly ownerBotManagedAgentIds?: ReadonlySet<string> | readonly string[];
}

export interface DeriveBotTaskExecutorKindResult {
  readonly executorKind: BotTaskExecutorKind;
  readonly executorKinds: BotTaskExecutorKind[];
}

/**
 * Derives the primary and composite executor kinds for a task strictly from its outbound
 * links and direct child tasks (`member > bot > agent > self`), orthogonal to `requesterKind`.
 * Inbound delegations (`targetBotId === ownerBotId`) and the owner bot's own managed thread
 * agents do not count as outbound delegation or dispatched agents.
 */
export function deriveBotTaskExecutorKind(
  task: DeriveBotTaskExecutorKindTaskInput,
  ctx?: DeriveBotTaskExecutorKindContext,
): DeriveBotTaskExecutorKindResult {
  const cleanOwnerBotId = task.ownerBotId.trim();
  const managedAgentIdSet = new Set<string>();
  if (ctx?.ownerBotManagedAgentIds) {
    for (const agentId of ctx.ownerBotManagedAgentIds) {
      const cleanId = agentId.trim();
      if (cleanId) managedAgentIdSet.add(cleanId);
    }
  }

  let hasMember = false;
  let hasBot = false;
  let hasAgent = false;

  const linkLists: Array<
    ReadonlyArray<Pick<BotTaskLink, "kind" | "relation" | "targetId" | "targetBotId">>
  > = [];
  if (task.links && task.links.length > 0) {
    linkLists.push(task.links);
  }
  if (task.executionSummary?.links && task.executionSummary.links.length > 0) {
    linkLists.push(task.executionSummary.links);
  }

  for (let listIdx = 0; listIdx < linkLists.length; listIdx += 1) {
    const list = linkLists[listIdx]!;
    for (let i = 0; i < list.length; i += 1) {
      const link = list[i]!;
      if (link.relation === "hands_off" && (link.kind === "handoff" || link.kind === "workspace")) {
        hasMember = true;
      } else if (link.kind === "delegation" && link.relation === "delegates") {
        const cleanTargetBotId =
          typeof link.targetBotId === "string" ? link.targetBotId.trim() : "";
        if (cleanTargetBotId !== "" && cleanTargetBotId !== cleanOwnerBotId) {
          hasBot = true;
        }
      } else if (link.relation === "executes") {
        if (link.kind === "dispatch") {
          hasAgent = true;
        } else if (link.kind === "agent") {
          const cleanTargetId = link.targetId.trim();
          if (cleanTargetId !== "" && !managedAgentIdSet.has(cleanTargetId)) {
            hasAgent = true;
          }
        }
      }
    }
  }

  if (!hasBot && ctx?.childTasks) {
    for (let i = 0; i < ctx.childTasks.length; i += 1) {
      const childOwnerBotId = ctx.childTasks[i]!.ownerBotId.trim();
      if (childOwnerBotId !== "" && childOwnerBotId !== cleanOwnerBotId) {
        hasBot = true;
        break;
      }
    }
  }

  const executorKinds: BotTaskExecutorKind[] = [];
  if (hasMember) executorKinds.push("member");
  if (hasBot) executorKinds.push("bot");
  if (hasAgent) executorKinds.push("agent");

  if (executorKinds.length === 0) {
    return { executorKind: "self", executorKinds: ["self"] };
  }
  return { executorKind: executorKinds[0]!, executorKinds };
}

/**
 * Checks whether setting `taskId`'s dependencies to `nextDependsOnIds` creates a self-loop
 * or transitive cycle. Returns the offending cycle path when cyclic, or `null` when acyclic.
 */
export function detectTaskDependencyCycle(
  taskId: string,
  nextDependsOnIds: readonly string[],
  getDependsOnIds: (id: string) => readonly string[],
): string[] | null {
  const uniqueNext = Array.from(
    new Set(nextDependsOnIds.map((id) => id.trim()).filter((id) => id.length > 0)),
  );
  for (const depId of uniqueNext) {
    if (depId === taskId) {
      return [taskId, taskId];
    }
  }

  const visited = new Set<string>();
  const dfs = (currentId: string, trail: string[]): string[] | null => {
    if (visited.has(currentId)) {
      return null;
    }
    visited.add(currentId);
    const upstream = getDependsOnIds(currentId);
    for (const nextId of upstream) {
      if (nextId === taskId) {
        return [...trail, nextId];
      }
      if (!visited.has(nextId)) {
        const hit = dfs(nextId, [...trail, nextId]);
        if (hit) return hit;
      }
    }
    return null;
  };

  for (const depId of uniqueNext) {
    const cycle = dfs(depId, [taskId, depId]);
    if (cycle) {
      return cycle;
    }
  }
  return null;
}

export interface ValidateTaskReparentResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly newRootTaskId?: string;
  readonly ancestorDepth?: number;
  readonly subtreeHeight?: number;
}

/**
 * Collects `rootNodeId` and all descendant IDs in BFS order with cycle protection.
 */
export function collectTaskSubtreeIds(
  rootNodeId: string,
  getChildIds: (id: string) => readonly string[],
  maxVisited = 2000,
): string[] {
  const visited = new Set<string>([rootNodeId]);
  const queue: string[] = [rootNodeId];
  for (let i = 0; i < queue.length && visited.size < maxVisited; i += 1) {
    const cur = queue[i]!;
    for (const childId of getChildIds(cur)) {
      if (!visited.has(childId)) {
        visited.add(childId);
        queue.push(childId);
        if (visited.size >= maxVisited) break;
      }
    }
  }
  return queue;
}

/**
 * Validates reparenting `taskId` under `newParentTaskId` (or `null` to split into an independent root).
 * Prevents self-loops, parent-child cycles, and exceeding `maxDepth`, and computes the new `root_task_id`.
 */
export function validateTaskParentReparenting(params: {
  taskId: string;
  newParentTaskId: string | null;
  getParentId: (id: string) => string | null | undefined;
  getChildIds: (id: string) => readonly string[];
  maxDepth?: number;
}): ValidateTaskReparentResult {
  const { taskId, newParentTaskId, getParentId, getChildIds } = params;
  const maxDepth = params.maxDepth ?? BOT_TASK_MAX_TREE_DEPTH;

  // Measure height of `taskId`'s subtree (`taskId` alone has height 1).
  let subtreeHeight = 0;
  const seenSubtree = new Set<string>([taskId]);
  const bfs: Array<{ id: string; depth: number }> = [{ id: taskId, depth: 1 }];
  for (let i = 0; i < bfs.length; i += 1) {
    const entry = bfs[i]!;
    if (entry.depth > subtreeHeight) {
      subtreeHeight = entry.depth;
    }
    for (const childId of getChildIds(entry.id)) {
      if (!seenSubtree.has(childId)) {
        seenSubtree.add(childId);
        bfs.push({ id: childId, depth: entry.depth + 1 });
      }
    }
  }

  if (newParentTaskId === null) {
    if (subtreeHeight > maxDepth) {
      return {
        ok: false,
        error: `Task subtree depth ${subtreeHeight} exceeds limit ${maxDepth}`,
      };
    }
    return {
      ok: true,
      newRootTaskId: taskId,
      ancestorDepth: 0,
      subtreeHeight,
    };
  }

  if (newParentTaskId === taskId) {
    return {
      ok: false,
      error: `Task '${taskId}' cannot be its own parent`,
    };
  }

  if (seenSubtree.has(newParentTaskId)) {
    return {
      ok: false,
      error: `Reparenting '${taskId}' under descendant '${newParentTaskId}' creates a parent-child cycle`,
    };
  }

  let ancestorDepth = 0;
  let cursor: string | null = newParentTaskId;
  let topAncestor = newParentTaskId;
  const seenAncestors = new Set<string>();
  while (cursor) {
    if (cursor === taskId) {
      return {
        ok: false,
        error: `Reparenting '${taskId}' under '${newParentTaskId}' creates a parent-child cycle`,
      };
    }
    if (seenAncestors.has(cursor)) {
      return {
        ok: false,
        error: `Existing cycle detected in ancestor chain above '${cursor}'`,
      };
    }
    seenAncestors.add(cursor);
    topAncestor = cursor;
    ancestorDepth += 1;
    if (ancestorDepth + subtreeHeight > maxDepth) {
      return {
        ok: false,
        error: `Task hierarchy depth (${ancestorDepth + subtreeHeight}) exceeds max allowed depth of ${maxDepth}`,
      };
    }
    const nextParent = getParentId(cursor);
    cursor = typeof nextParent === "string" && nextParent.trim() ? nextParent.trim() : null;
  }

  return {
    ok: true,
    newRootTaskId: topAncestor,
    ancestorDepth,
    subtreeHeight,
  };
}

export function computeUtf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // Surrogate pair (4 UTF-8 bytes)
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function truncateUtf8ToBytes(text: string, maxBytes: number, ellipsis = "…"): string {
  if (maxBytes <= 0) return "";
  if (computeUtf8ByteLength(text) <= maxBytes) {
    return text;
  }
  const ellipsisBytes = ellipsis ? computeUtf8ByteLength(ellipsis) : 0;
  const budget = Math.max(0, maxBytes - ellipsisBytes);
  let used = 0;
  let endIdx = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let charBytes = 3;
    let step = 1;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      charBytes = 4;
      step = 2;
    }
    if (used + charBytes > budget) {
      break;
    }
    used += charBytes;
    endIdx = i + step;
    if (step === 2) {
      i += 1;
    }
  }
  const sliced = text.slice(0, endIdx).trimEnd();
  if (!ellipsis) return sliced;
  return computeUtf8ByteLength(sliced + ellipsis) <= maxBytes ? `${sliced}${ellipsis}` : sliced;
}

const PRIORITY_WEIGHT: Record<BotTaskPriority, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

function resolvePromptSortBucket(task: BotTaskRecord, currentThreadId: string | null): number {
  if (currentThreadId && task.sourceThreadId === currentThreadId) {
    if (task.status === "in_progress" && task.driftState === "needs_review") return 0;
    if (task.status === "in_progress" && task.driftState === "pending_confirm") return 1;
    if (task.status === "in_progress") return 2;
    if (task.status === "blocked" || task.status === "waiting") return 3;
    return 4;
  }
  if (task.status === "in_progress" && task.driftState === "needs_review") return 5;
  if (task.status === "in_progress" && task.driftState === "pending_confirm") return 6;
  if (task.status === "in_progress") return 7;
  if (task.status === "blocked" || task.status === "waiting") return 8;
  return 9;
}

export function sortActiveTasksForPrompt(
  tasks: readonly BotTaskRecord[],
  currentThreadId: string | null = null,
): BotTaskRecord[] {
  return tasks
    .filter((task) => isBotTaskActiveStatus(task.status))
    .sort((a, b) => {
      const bucketDiff =
        resolvePromptSortBucket(a, currentThreadId) - resolvePromptSortBucket(b, currentThreadId);
      if (bucketDiff !== 0) return bucketDiff;

      const prioDiff = PRIORITY_WEIGHT[a.priority] - PRIORITY_WEIGHT[b.priority];
      if (prioDiff !== 0) return prioDiff;

      if (a.status === "pending" && b.status === "pending") {
        const createdCmp = a.createdAt.localeCompare(b.createdAt);
        if (createdCmp !== 0) return createdCmp;
      } else {
        const updatedCmp = b.updatedAt.localeCompare(a.updatedAt);
        if (updatedCmp !== 0) return updatedCmp;
      }
      return a.taskId.localeCompare(b.taskId);
    });
}

function formatSinglePromptTaskLine(
  task: BotTaskRecord,
  currentThreadId: string | null,
  lineMaxBytes: number,
): string {
  const cleanTitle = task.title.replace(/\s+/g, " ").trim();
  const flags: string[] = [];
  if (currentThreadId && task.sourceThreadId === currentThreadId) {
    flags.push("current_thread");
  }
  if (task.driftState === "needs_review") {
    flags.push("NEEDS_REVIEW");
  } else if (task.driftState === "pending_confirm") {
    flags.push("PENDING_CONFIRM");
  }
  const pendingPerms = countBotTaskPendingPermissions(task);
  if (pendingPerms > 0) {
    flags.push(`pending_permissions=${pendingPerms}`);
  }
  if (task.priority === "urgent" || task.priority === "high") {
    flags.push(task.priority);
  }
  if (task.executionSummary.activeCount > 0) {
    flags.push(`active_links=${task.executionSummary.activeCount}`);
  }
  if (task.unmetDependencies.length > 0) {
    flags.push(`deps=${task.unmetDependencies.length}`);
  }
  if (task.blockedReason && (task.status === "blocked" || task.status === "waiting")) {
    const cleanReason = task.blockedReason.replace(/\s+/g, " ").trim();
    if (cleanReason) {
      flags.push(`reason:${truncateUtf8ToBytes(cleanReason, 44)}`);
    }
  }
  const flagPart = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
  const prefix = `- ${task.taskId} (${task.status})${flagPart} `;
  const prefixBytes = computeUtf8ByteLength(prefix);
  const titleBudget = Math.max(24, lineMaxBytes - prefixBytes);
  const fittedTitle = truncateUtf8ToBytes(cleanTitle, titleBudget);
  return truncateUtf8ToBytes(`${prefix}${fittedTitle}`, lineMaxBytes, "…");
}

/**
 * Formats the `[Active Bot Tasks]` prompt injection block for `agent.open.before`.
 * Returns `null` when there are zero active tasks. Strictly bounded to `<= 12` items
 * and `<= 2048` UTF-8 bytes.
 */
export function formatActiveBotTasksPromptBlock(
  tasks: readonly BotTaskRecord[],
  currentThreadId: string | null = null,
  options?: { maxItems?: number; maxBytes?: number; lineMaxBytes?: number },
): string | null {
  const sorted = sortActiveTasksForPrompt(tasks, currentThreadId);
  if (sorted.length === 0) {
    return null;
  }
  const maxItems = Math.max(
    1,
    Math.min(BOT_TASK_PROMPT_MAX_ITEMS, options?.maxItems ?? BOT_TASK_PROMPT_MAX_ITEMS),
  );
  const maxBytes = Math.max(256, options?.maxBytes ?? BOT_TASK_PROMPT_MAX_BYTES);
  const lineMaxBytes = Math.max(64, options?.lineMaxBytes ?? BOT_TASK_PROMPT_LINE_MAX_BYTES);

  const header = "[Active Bot Tasks]";
  const lines: string[] = [];
  const cap = Math.min(sorted.length, maxItems);

  for (let i = 0; i < cap; i += 1) {
    const candidateLine = formatSinglePromptTaskLine(sorted[i]!, currentThreadId, lineMaxBytes);
    const nextLines = [...lines, candidateLine];
    const remaining = sorted.length - nextLines.length;
    const footer =
      remaining > 0
        ? `...(+${remaining} more active tasks; call bot_task_list for full list)`
        : null;
    const candidateText = [header, ...nextLines, ...(footer ? [footer] : [])].join("\n");
    if (computeUtf8ByteLength(candidateText) <= maxBytes) {
      lines.push(candidateLine);
      continue;
    }
    // If even the first line plus footer overflows (very tight maxBytes), truncate the first line to fit.
    if (lines.length === 0) {
      const rem1 = sorted.length - 1;
      const footer1 =
        rem1 > 0 ? `...(+${rem1} more active tasks; call bot_task_list for full list)` : null;
      const reserved = computeUtf8ByteLength(
        [header, "", ...(footer1 ? [footer1] : [])].join("\n"),
      );
      const shrunk = truncateUtf8ToBytes(candidateLine, Math.max(32, maxBytes - reserved));
      lines.push(shrunk);
    }
    break;
  }

  const remaining = sorted.length - lines.length;
  const finalParts = [header, ...lines];
  if (remaining > 0) {
    const footer = `...(+${remaining} more active tasks; call bot_task_list for full list)`;
    const candidate = [...finalParts, footer].join("\n");
    if (computeUtf8ByteLength(candidate) <= maxBytes) {
      finalParts.push(footer);
    }
  }

  const block = finalParts.join("\n");
  if (computeUtf8ByteLength(block) > maxBytes) {
    return truncateUtf8ToBytes(block, maxBytes, "");
  }
  return block;
}
