import { z } from "zod";
import {
  BotDelegationCallbackRetryabilitySchema,
  BotDelegationRecordSchema,
  BotIdSchema,
  BotReviewVerdictSchema,
  BotTaskThreadBriefSchema,
} from "./bots.js";
import { BotTaskAutoDecisionSummarySchema, BotTaskDecisionSchema } from "./decision-proxy.js";
import { redactSecrets } from "./turn-classifier.js";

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
export const BOT_TASK_PROGRESS_MAX_BLOCKED_REASONS = 5 as const;
export const BOT_TASK_PROGRESS_MAX_TREE_ROWS = 500 as const;

export const BotTaskAcceptanceCriterionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  text: z.string().trim().min(1).max(300),
  done: z.boolean().catch(false).default(false),
  doneAt: z.string().nullable().catch(null).default(null),
  doneBy: z.string().nullable().catch(null).default(null),
});
export type BotTaskAcceptanceCriterion = z.infer<typeof BotTaskAcceptanceCriterionSchema>;

export const BotTaskAcceptanceCriterionInputSchema = z.union([
  z.string().trim().min(1).max(300),
  z.object({
    id: z.string().trim().min(1).max(64).optional(),
    text: z.string().trim().min(1).max(300),
    done: z.boolean().optional(),
    doneAt: z.string().nullable().optional(),
    doneBy: z.string().nullable().optional(),
  }),
]);
export type BotTaskAcceptanceCriterionInput = z.infer<typeof BotTaskAcceptanceCriterionInputSchema>;

/**
 * Normalizes legacy string[] or structured object[] acceptance criteria into deduplicated
 * `BotTaskAcceptanceCriterion[]` objects (capped at `BOT_TASK_MAX_ACCEPTANCE_CRITERIA`).
 * Preserves existing `id`/`doneAt`/`doneBy` when updating an existing criterion by ID.
 */
export function normalizeAcceptanceCriteria(
  raw: readonly BotTaskAcceptanceCriterionInput[] | null | undefined,
  options?: {
    existing?: readonly BotTaskAcceptanceCriterion[];
    actorId?: string | null;
    nowIso?: string;
  },
): BotTaskAcceptanceCriterion[] {
  if (!raw || raw.length === 0) {
    return [];
  }
  const existingById = new Map<string, BotTaskAcceptanceCriterion>();
  if (options?.existing) {
    for (let i = 0; i < options.existing.length; i += 1) {
      const item = options.existing[i]!;
      existingById.set(item.id, item);
    }
  }
  const usedIds = new Set<string>();
  const out: BotTaskAcceptanceCriterion[] = [];
  const actorId = options?.actorId?.trim() || null;
  const nowIso = options?.nowIso?.trim() || null;

  for (let i = 0; i < raw.length && out.length < BOT_TASK_MAX_ACCEPTANCE_CRITERIA; i += 1) {
    const entry = raw[i];
    if (typeof entry === "string") {
      const text = entry.trim().slice(0, 300);
      if (!text) continue;
      let id = `ac_${i}`;
      let suffix = 1;
      while (usedIds.has(id)) {
        id = `ac_${i}_${suffix}`;
        suffix += 1;
      }
      usedIds.add(id);
      out.push({
        id,
        text,
        done: false,
        doneAt: null,
        doneBy: null,
      });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const text = typeof entry.text === "string" ? entry.text.trim().slice(0, 300) : "";
    if (!text) continue;
    const requestedId =
      typeof entry.id === "string" && entry.id.trim() ? entry.id.trim().slice(0, 64) : "";
    let id = requestedId || `ac_${i}`;
    let suffix = 1;
    while (usedIds.has(id)) {
      id = `${requestedId || `ac_${i}`}_${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);

    const prev = requestedId ? existingById.get(requestedId) : undefined;
    const done = typeof entry.done === "boolean" ? entry.done : Boolean(prev?.done);
    let doneAt: string | null = null;
    let doneBy: string | null = null;
    if (done) {
      if (entry.doneAt !== undefined) {
        doneAt = typeof entry.doneAt === "string" && entry.doneAt.trim() ? entry.doneAt : null;
      } else if (prev?.done && prev.doneAt) {
        doneAt = prev.doneAt;
      } else {
        doneAt = nowIso;
      }
      if (entry.doneBy !== undefined) {
        doneBy = typeof entry.doneBy === "string" && entry.doneBy.trim() ? entry.doneBy : null;
      } else if (prev?.done && prev.doneBy) {
        doneBy = prev.doneBy;
      } else {
        doneBy = actorId;
      }
    }
    out.push({
      id,
      text,
      done,
      doneAt,
      doneBy,
    });
  }
  return out;
}

/**
 * Formats acceptance criteria (structured objects or legacy strings) for prompt injection
 * using markdown checkboxes (`- [x] <text>` / `- [ ] <text>`), never emitting `[object Object]`.
 */
export function formatAcceptanceCriteriaForPrompt(
  criteria: readonly BotTaskAcceptanceCriterionInput[] | null | undefined,
): string {
  if (!criteria || criteria.length === 0) {
    return "";
  }
  const lines: string[] = [];
  for (let i = 0; i < criteria.length; i += 1) {
    const item = criteria[i];
    if (typeof item === "string") {
      const text = item.trim();
      if (text) {
        lines.push(`- [ ] ${text}`);
      }
    } else if (item && typeof item === "object") {
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (text) {
        lines.push(`${item.done === true ? "- [x]" : "- [ ]"} ${text}`);
      }
    }
  }
  return lines.join("\n");
}

export const BOT_TASK_ICON_KEYS = [
  "rocket",
  "bug",
  "shield",
  "layers",
  "cpu",
  "database",
  "message-square",
  "file-text",
  "compass",
  "sparkles",
] as const;

export const BotTaskIconKeySchema = z.enum(BOT_TASK_ICON_KEYS);
export type BotTaskIconKey = z.infer<typeof BotTaskIconKeySchema>;

const BOT_TASK_ICON_KEY_SET: ReadonlySet<string> = new Set(BOT_TASK_ICON_KEYS);

export function isBotTaskIconKey(raw: unknown): raw is BotTaskIconKey {
  return typeof raw === "string" && BOT_TASK_ICON_KEY_SET.has(raw);
}

/**
 * Normalizes a persisted `bot_tasks.icon_key` column value into a valid allowlisted
 * icon key or `null` for legacy/empty rows. Does NOT coerce arbitrary input strings;
 * write paths validate strictly against `BotTaskIconKeySchema`.
 */
export function normalizeBotTaskIconKey(raw: unknown): BotTaskIconKey | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return BOT_TASK_ICON_KEY_SET.has(trimmed) ? (trimmed as BotTaskIconKey) : null;
}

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
  superseded: z.boolean().optional(),
  failureReason: z.string().max(240).nullable().optional(),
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
  "progress_note",
  "decision_recorded",
  "decision_overridden",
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
  "subtree_finished_unconfirmed",
  "completed_review_delegation_missing_verdict",
]);
export type BotTaskDriftReason = z.infer<typeof BotTaskDriftReasonSchema>;

export const BotTaskProgressLastNoteSchema = z.object({
  at: z.string().min(1),
  by: z.string().nullable().default(null),
  text: z.string(),
});
export type BotTaskProgressLastNote = z.infer<typeof BotTaskProgressLastNoteSchema>;

export const BotTaskSelfProgressSchema = z.object({
  acceptanceTotal: z.number().int().nonnegative().default(0),
  acceptanceDone: z.number().int().nonnegative().default(0),
  lastNote: BotTaskProgressLastNoteSchema.nullable().default(null),
});
export type BotTaskSelfProgress = z.infer<typeof BotTaskSelfProgressSchema>;

export const BotTaskBlockedReasonSummarySchema = z.object({
  taskId: BotTaskIdSchema,
  title: z.string(),
  ownerBotName: z.string(),
  reason: z.string(),
});
export type BotTaskBlockedReasonSummary = z.infer<typeof BotTaskBlockedReasonSummarySchema>;

export const BotTaskSubtreeProgressSchema = z.object({
  total: z.number().int().nonnegative().default(0),
  pending: z.number().int().nonnegative().default(0),
  inProgress: z.number().int().nonnegative().default(0),
  waiting: z.number().int().nonnegative().default(0),
  blocked: z.number().int().nonnegative().default(0),
  done: z.number().int().nonnegative().default(0),
  cancelled: z.number().int().nonnegative().default(0),
  failed: z.number().int().nonnegative().default(0),
  effectiveTotal: z.number().int().nonnegative().default(0),
  blockedReasons: z
    .array(BotTaskBlockedReasonSummarySchema)
    .max(BOT_TASK_PROGRESS_MAX_BLOCKED_REASONS)
    .default([]),
  settled: z.boolean().default(false),
  stuck: z.boolean().default(false),
  truncated: z.boolean().optional(),
});
export type BotTaskSubtreeProgress = z.infer<typeof BotTaskSubtreeProgressSchema>;

export const BotTaskExecutionProgressSchema = z.object({
  agentActive: z.number().int().nonnegative().default(0),
  agentTerminal: z.number().int().nonnegative().default(0),
  agentFailed: z.number().int().nonnegative().default(0),
  delegationActive: z.number().int().nonnegative().default(0),
  delegationSettled: z.number().int().nonnegative().default(0),
  delegationFailed: z.number().int().nonnegative().default(0),
  handoffActive: z.number().int().nonnegative().default(0),
  handoffSettled: z.number().int().nonnegative().default(0),
  pendingPermissions: z.number().int().nonnegative().default(0),
});
export type BotTaskExecutionProgress = z.infer<typeof BotTaskExecutionProgressSchema>;

export const BotTaskProgressSchema = z.object({
  self: BotTaskSelfProgressSchema,
  subtree: BotTaskSubtreeProgressSchema.optional(),
  execution: BotTaskExecutionProgressSchema,
});
export type BotTaskProgress = z.infer<typeof BotTaskProgressSchema>;

export const BotTaskCompletedItemSourceSchema = z.enum(["deliverable", "delegation", "openspec"]);
export type BotTaskCompletedItemSource = z.infer<typeof BotTaskCompletedItemSourceSchema>;

export const BotTaskCompletedItemSchema = z.object({
  id: z.string().min(1),
  source: BotTaskCompletedItemSourceSchema,
  kind: z.string().min(1),
  label: z.string(),
  ref: z.string(),
  taskId: BotTaskIdSchema,
  workspaceId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  createdAt: z.string().min(1),
  isPriorAttempt: z.boolean().optional(),
});
export type BotTaskCompletedItem = z.infer<typeof BotTaskCompletedItemSchema>;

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
  createdAt: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  lastActivityAt: z.string().nullable().optional(),
  lastTerminalAt: z.string().nullable().optional(),
  failureReason: z.string().max(240).nullable().optional(),
  superseded: z.boolean().optional(),
  callbackDelivered: z.boolean().optional(),
  callbackDeliveredAt: z.string().nullable().catch(null).optional(),
  callbackAttempts: z.number().int().min(0).catch(0).optional(),
  callbackLastError: z.string().nullable().catch(null).optional(),
  callbackRetryability: BotDelegationCallbackRetryabilitySchema.nullable().catch(null).optional(),
  callbackNextRetryAt: z.string().nullable().catch(null).optional(),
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
  iconKey: BotTaskIconKeySchema.nullable().optional(),
  acceptanceCriteria: z
    .array(BotTaskAcceptanceCriterionInputSchema)
    .max(BOT_TASK_MAX_ACCEPTANCE_CRITERIA)
    .default([])
    .transform((items) => normalizeAcceptanceCriteria(items)),
  autoCreated: z.boolean().default(false),
  autoCreateSource: BotTaskAutoCreateSourceSchema.nullable().default(null),
  startedAt: z.string().nullable().default(null),
  completedAt: z.string().nullable().default(null),
  nextRunAt: z.string().nullable().optional(),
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
  progress: BotTaskProgressSchema.optional(),
  autoDecisionSummary: BotTaskAutoDecisionSummarySchema.optional(),
});
export type BotTaskRecord = z.infer<typeof BotTaskRecordSchema>;

export const BotTaskSiblingSummarySchema = z.object({
  taskId: BotTaskIdSchema,
  title: z.string(),
  status: BotTaskStatusSchema,
  ownerBotId: z.string(),
  driftState: BotTaskDriftStateSchema.catch("none").optional(),
  createdAt: z.string().optional(),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
  updatedAt: z.string().optional(),
  nextRunAt: z.string().nullable().optional(),
  failedCount: z.number().int().nonnegative().optional(),
  failureReason: z.string().max(240).nullable().optional(),
});
export type BotTaskSiblingSummary = z.infer<typeof BotTaskSiblingSummarySchema>;

export const BotTaskDetailSchema = z.object({
  task: BotTaskRecordSchema,
  events: z.array(BotTaskEventSchema).default([]),
  parentTask: BotTaskSiblingSummarySchema.nullable().default(null),
  childTasks: z.array(BotTaskSiblingSummarySchema).default([]),
  delegations: z.array(BotTaskDelegationRunSchema).optional(),
  outboundDelegations: z.array(BotTaskDelegationRunSchema).optional(),
  completedItems: z.array(BotTaskCompletedItemSchema).optional(),
  decisions: z.array(BotTaskDecisionSchema).default([]).optional(),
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
  "progress_note",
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
export interface ComputeTaskProgressNodeInput {
  readonly taskId: string;
  readonly parentTaskId: string | null;
  readonly title: string;
  readonly status: BotTaskStatus;
  readonly ownerBotId: string;
  readonly ownerBotName?: string;
  readonly blockedReason?: string | null;
  readonly driftState?: BotTaskDriftState;
  readonly executionSummary?: {
    readonly failedCount?: number;
  } | null;
}

export interface ComputeTaskProgressParams {
  readonly task: {
    readonly taskId: string;
    readonly status: BotTaskStatus;
    readonly acceptanceCriteria?: readonly BotTaskAcceptanceCriterionInput[] | null;
    readonly links?: ReadonlyArray<
      Pick<BotTaskLink, "kind" | "relation" | "targetId" | "runtimeStatus" | "pendingPermissions">
    >;
    readonly executionSummary?: {
      readonly links?: ReadonlyArray<
        Pick<
          BotTaskExecutionLinkSummary,
          "kind" | "relation" | "targetId" | "runtimeStatus" | "pendingPermissions" | "superseded"
        >
      >;
    } | null;
  };
  readonly lastNote?: BotTaskProgressLastNote | null;
  readonly treeTasks?: readonly ComputeTaskProgressNodeInput[];
  readonly treeTruncated?: boolean;
  readonly includeSubtree?: boolean;
  readonly maxDepth?: number;
  readonly maxTreeRows?: number;
  readonly isNodeVisible?: (node: ComputeTaskProgressNodeInput) => boolean;
}

/**
 * Pure zero-IO three-part progress rollup:
 * - `self`: normalized acceptance checklist counts + latest `progress_note`.
 * - `execution`: dual-lane execution link counts split by agent / delegation / handoff (never merged into task counts).
 * - `subtree`: strict `parentTaskId`-only descendant rollup with cycle, depth (<= 6), and 500-row cap guards;
 *   `cancelled` tasks are excluded from `effectiveTotal`, and `blockedReasons` are fail-closed filtered by `isNodeVisible`.
 */
export function computeTaskProgress(params: ComputeTaskProgressParams): BotTaskProgress {
  const normalizedCriteria = normalizeAcceptanceCriteria(params.task.acceptanceCriteria);
  let acceptanceDone = 0;
  for (let i = 0; i < normalizedCriteria.length; i += 1) {
    if (normalizedCriteria[i]!.done) {
      acceptanceDone += 1;
    }
  }
  const self: BotTaskSelfProgress = {
    acceptanceTotal: normalizedCriteria.length,
    acceptanceDone,
    lastNote: params.lastNote ?? null,
  };

  let agentActive = 0;
  let agentTerminal = 0;
  let agentFailed = 0;
  let delegationActive = 0;
  let delegationSettled = 0;
  let delegationFailed = 0;
  let handoffActive = 0;
  let handoffSettled = 0;
  let pendingPermissions = 0;

  const taskIsTerminal = isBotTaskTerminalStatus(params.task.status);
  const seenExecKeys = new Set<string>();
  const execLinks = params.task.executionSummary?.links ?? [];
  for (let i = 0; i < execLinks.length; i += 1) {
    const link = execLinks[i]!;
    const dedupKey = `${link.kind}:${link.targetId}`;
    if (seenExecKeys.has(dedupKey)) continue;
    seenExecKeys.add(dedupKey);
    const rt = link.runtimeStatus;
    if (!taskIsTerminal) {
      pendingPermissions += Math.max(0, link.pendingPermissions ?? 0);
    }
    const countAsActiveFailure =
      !taskIsTerminal && !link.superseded && isBotTaskLinkFailureRuntimeStatus(rt);
    if (link.kind === "delegation") {
      if (isBotTaskLinkActiveRuntimeStatus(rt)) {
        delegationActive += 1;
      } else if (isBotTaskLinkTerminalRuntimeStatus(rt)) {
        delegationSettled += 1;
        if (countAsActiveFailure) {
          delegationFailed += 1;
        }
      }
    } else if (link.kind === "agent" || link.kind === "dispatch") {
      if (isBotTaskLinkActiveRuntimeStatus(rt)) {
        agentActive += 1;
      } else if (isBotTaskLinkTerminalRuntimeStatus(rt)) {
        agentTerminal += 1;
        if (countAsActiveFailure) {
          agentFailed += 1;
        }
      }
    }
  }

  const rawLinks = params.task.links ?? [];
  for (let i = 0; i < rawLinks.length; i += 1) {
    const link = rawLinks[i]!;
    if (link.relation !== "hands_off" && link.kind !== "handoff") continue;
    if (link.kind !== "handoff" && link.kind !== "workspace") continue;
    const dedupKey = `handoff:${link.kind}:${link.targetId}`;
    if (seenExecKeys.has(dedupKey)) continue;
    seenExecKeys.add(dedupKey);
    const rt = link.runtimeStatus ?? "unknown";
    if (isBotTaskLinkTerminalRuntimeStatus(rt)) {
      handoffSettled += 1;
    } else {
      handoffActive += 1;
    }
  }

  const execution: BotTaskExecutionProgress = {
    agentActive,
    agentTerminal,
    agentFailed,
    delegationActive,
    delegationSettled,
    delegationFailed,
    handoffActive,
    handoffSettled,
    pendingPermissions,
  };

  if (params.includeSubtree === false || !params.treeTasks) {
    return { self, execution };
  }

  const maxDepth = params.maxDepth ?? BOT_TASK_MAX_TREE_DEPTH;
  const maxTreeRows = params.maxTreeRows ?? BOT_TASK_PROGRESS_MAX_TREE_ROWS;
  const childrenByParent = new Map<string, ComputeTaskProgressNodeInput[]>();
  let truncated = Boolean(params.treeTruncated) || params.treeTasks.length >= maxTreeRows;

  for (let i = 0; i < params.treeTasks.length; i += 1) {
    const node = params.treeTasks[i]!;
    const parentId = node.parentTaskId?.trim();
    if (!parentId || parentId === node.taskId) continue;
    let list = childrenByParent.get(parentId);
    if (!list) {
      list = [];
      childrenByParent.set(parentId, list);
    }
    list.push(node);
  }

  let total = 0;
  let pending = 0;
  let inProgress = 0;
  let waiting = 0;
  let blocked = 0;
  let done = 0;
  let cancelled = 0;
  let failed = 0;
  const blockedReasons: BotTaskBlockedReasonSummary[] = [];

  const visited = new Set<string>([params.task.taskId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: params.task.taskId, depth: 0 }];
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i]!;
    const children = childrenByParent.get(current.id);
    if (!children || children.length === 0) continue;
    if (current.depth >= maxDepth) {
      truncated = true;
      continue;
    }
    for (let j = 0; j < children.length; j += 1) {
      const child = children[j]!;
      if (visited.has(child.taskId)) continue;
      if (visited.size >= maxTreeRows) {
        truncated = true;
        break;
      }
      visited.add(child.taskId);
      queue.push({ id: child.taskId, depth: current.depth + 1 });

      total += 1;
      if (child.status === "pending") pending += 1;
      else if (child.status === "in_progress") inProgress += 1;
      else if (child.status === "waiting") waiting += 1;
      else if (child.status === "blocked") blocked += 1;
      else if (child.status === "done") done += 1;
      else if (child.status === "cancelled") cancelled += 1;

      if (
        !isBotTaskTerminalStatus(child.status) &&
        ((child.executionSummary?.failedCount ?? 0) > 0 || child.driftState === "needs_review")
      ) {
        failed += 1;
      }
      if (
        child.status === "blocked" &&
        blockedReasons.length < BOT_TASK_PROGRESS_MAX_BLOCKED_REASONS &&
        (!params.isNodeVisible || params.isNodeVisible(child))
      ) {
        blockedReasons.push({
          taskId: child.taskId,
          title: child.title,
          ownerBotName: child.ownerBotName ?? child.ownerBotId,
          reason: child.blockedReason?.trim() || "Blocked",
        });
      }
    }
  }

  const effectiveTotal = Math.max(0, total - cancelled);
  const settled = total > 0 && pending + inProgress + waiting + blocked === 0;
  const stuck = blocked > 0 || failed > 0;
  const subtree: BotTaskSubtreeProgress = {
    total,
    pending,
    inProgress,
    waiting,
    blocked,
    done,
    cancelled,
    failed,
    effectiveTotal,
    blockedReasons,
    settled,
    stuck,
    ...(truncated ? { truncated: true } : {}),
  };

  return { self, subtree, execution };
}

export function validateTaskParentReparenting(params: {
  taskId: string;
  newParentTaskId: string | null;
  getParentId: (id: string) => string | null | undefined;
  getChildIds: (id: string) => readonly string[];
  maxDepth?: number;
  maxVisited?: number;
}): ValidateTaskReparentResult {
  const { taskId, newParentTaskId, getParentId, getChildIds } = params;
  const maxDepth = params.maxDepth ?? BOT_TASK_MAX_TREE_DEPTH;
  const maxVisited = params.maxVisited ?? 1000;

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
        if (seenSubtree.size >= maxVisited) {
          return {
            ok: false,
            error: `Task subtree size exceeds traversal limit (${maxVisited})`,
          };
        }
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
        ? `...(+${remaining} more active tasks; call bot_task_list(scope="mine") for full list)`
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
        rem1 > 0
          ? `...(+${rem1} more active tasks; call bot_task_list(scope="mine") for full list)`
          : null;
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
    const footer = `...(+${remaining} more active tasks; call bot_task_list(scope="mine") for full list)`;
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

function isDirectTaskThreadMatch(task: BotTaskRecord, targetThreadId: string): boolean {
  if (task.sourceThreadId === targetThreadId || task.sourceThread?.threadId === targetThreadId) {
    return true;
  }
  if ((task.linkedThreads ?? []).some((thr) => thr.threadId === targetThreadId)) {
    return true;
  }
  return (task.links ?? []).some(
    (link) => link.kind === "thread" && link.targetId === targetThreadId,
  );
}

/**
 * Filter a BotTaskRecord list to tasks belonging to `threadId` or sharing a
 * `rootTaskId` / parent-child tree with any directly linked task (mirroring `scope="thread"`).
 */
export function filterBotTasksForThread(
  tasks: readonly BotTaskRecord[],
  threadId: string | null | undefined,
): BotTaskRecord[] {
  const target = threadId?.trim();
  if (!target) {
    return [...tasks];
  }
  const directTaskIds = new Set<string>();
  const matchedRootIds = new Set<string>();
  tasks.forEach((task) => {
    if (isDirectTaskThreadMatch(task, target)) {
      directTaskIds.add(task.taskId);
      if (task.rootTaskId) {
        matchedRootIds.add(task.rootTaskId);
      }
    }
  });
  if (directTaskIds.size === 0) {
    return [];
  }
  return tasks.filter(
    (task) =>
      directTaskIds.has(task.taskId) ||
      (Boolean(task.rootTaskId) && matchedRootIds.has(task.rootTaskId)) ||
      (task.parentTaskId !== null && directTaskIds.has(task.parentTaskId)),
  );
}

/**
 * Filter legacy unlinked delegations to runs originating from or targeting `threadId`.
 */
export function filterLegacyDelegationsForThread(
  runs: readonly BotTaskDelegationRun[],
  threadId: string | null | undefined,
): BotTaskDelegationRun[] {
  const target = threadId?.trim();
  if (!target) {
    return [...runs];
  }
  return runs.filter((run) => run.callerThreadId === target || run.botThreadId === target);
}

/**
 * Redacts secrets, drops stack trace frames, collapses whitespace, and truncates a
 * failure reason so it is safe and concise for UI display.
 */
export function compactBotTaskFailureReason(
  raw: string | null | undefined,
  maxLen = 140,
): string | null {
  if (!raw) return null;
  const redacted = redactSecrets(String(raw));
  const lines = redacted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^at\s+\S+/.test(line));
  if (lines.length === 0) return null;
  const first = lines[0]!.replace(/\s+/g, " ").trim();
  if (!first) return null;
  return first.length > maxLen ? `${first.slice(0, maxLen - 1)}…` : first;
}

export interface BotTaskExecLinkSupersedeInput {
  readonly kind: BotTaskLinkKind;
  readonly targetBotId?: string | null;
  readonly targetId?: string | null;
  readonly runtimeStatus: BotTaskLinkRuntimeStatus;
  readonly timestampMs?: number | null;
}

function resolveExecLinkScopeKey(link: BotTaskExecLinkSupersedeInput): string {
  const cleanTargetBotId = link.targetBotId?.trim() || "";
  if (cleanTargetBotId) return `bot:${cleanTargetBotId}`;
  const cleanTargetId = link.targetId?.trim() || "";
  if (cleanTargetId) return `target:${link.kind}:${cleanTargetId}`;
  return `kind:${link.kind}`;
}

function parseOptionalIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function resolveExecLinkTimestampMs(input: {
  lastTerminalAt?: string | null;
  completedAt?: string | null;
  lastActivityAt?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}): number | null {
  return (
    parseOptionalIsoMs(input.lastTerminalAt) ??
    parseOptionalIsoMs(input.completedAt) ??
    parseOptionalIsoMs(input.lastActivityAt) ??
    parseOptionalIsoMs(input.updatedAt) ??
    parseOptionalIsoMs(input.createdAt)
  );
}

/**
 * Returns indices of failed execution links superseded by a later `completed` link
 * for the same task and matching scope (`targetBotId` -> `targetId` -> `kind`).
 * When either timestamp is absent, conservatively keeps the failure active.
 */
export function computeSupersededFailedLinkIndices(
  links: readonly BotTaskExecLinkSupersedeInput[],
): Set<number> {
  const superseded = new Set<number>();
  const latestSuccessByScope = new Map<string, { ms: number | null; index: number }>();

  links.forEach((link, index) => {
    if (link.runtimeStatus !== "completed") return;
    const scopeKey = resolveExecLinkScopeKey(link);
    const ms =
      typeof link.timestampMs === "number" && Number.isFinite(link.timestampMs)
        ? link.timestampMs
        : null;
    const prev = latestSuccessByScope.get(scopeKey);
    if (
      !prev ||
      (ms !== null && (prev.ms === null || ms > prev.ms || (ms === prev.ms && index > prev.index)))
    ) {
      latestSuccessByScope.set(scopeKey, { ms, index });
    }
  });

  links.forEach((link, index) => {
    if (!isBotTaskLinkFailureRuntimeStatus(link.runtimeStatus)) return;
    const scopeKey = resolveExecLinkScopeKey(link);
    const bestSuccess = latestSuccessByScope.get(scopeKey);
    if (!bestSuccess) return;
    const failMs =
      typeof link.timestampMs === "number" && Number.isFinite(link.timestampMs)
        ? link.timestampMs
        : null;
    if (bestSuccess.ms === null || failMs === null) {
      return;
    }
    if (bestSuccess.ms > failMs || (bestSuccess.ms === failMs && bestSuccess.index > index)) {
      superseded.add(index);
    }
  });

  return superseded;
}

/**
 * Marks superseded failed delegation runs within a list belonging to the same task.
 * Matches within the same `botId` target; requires a later `completed` run.
 */
export function markSupersededFailedDelegationRuns(
  runs: readonly BotTaskDelegationRun[],
): BotTaskDelegationRun[] {
  const supersedeInputs: BotTaskExecLinkSupersedeInput[] = runs.map((run) => ({
    kind: "delegation",
    targetBotId: run.botId,
    targetId: run.botAgentId,
    runtimeStatus: run.status,
    timestampMs: resolveExecLinkTimestampMs({
      completedAt: run.completedAt,
      updatedAt: run.updatedAt,
      createdAt: run.createdAt,
    }),
  }));
  const supersededIdx = computeSupersededFailedLinkIndices(supersedeInputs);
  return runs.map((run, idx) => {
    const isFailed = isBotTaskLinkFailureRuntimeStatus(run.status);
    const failureReason = isFailed
      ? compactBotTaskFailureReason(run.callbackLastError ?? run.resultSummary)
      : null;
    return {
      ...run,
      ...(supersededIdx.has(idx) ? { superseded: true } : {}),
      ...(failureReason ? { failureReason } : {}),
    };
  });
}

/**
 * Deduplicates completed items for a root task detail view:
 * drops redundant delegation summary items that already belong to a listed child task
 * or share a task+agent (or explicit reference) with a concrete deliverable.
 */
export function deduplicateBotTaskCompletedItems(
  items: readonly BotTaskCompletedItem[],
  options: {
    readonly childTaskIds?: ReadonlySet<string>;
    readonly deliverableAgentKeys?: ReadonlySet<string>;
    readonly deliverableRefsText?: ReadonlyMap<string, string>;
    readonly tasksWithNonOpenspecDeliverable?: ReadonlySet<string>;
    readonly delegationVerdictById?: ReadonlyMap<string, string | null>;
  },
): BotTaskCompletedItem[] {
  const seenKeys = new Set<string>();
  const out: BotTaskCompletedItem[] = [];
  items.forEach((item) => {
    const dedupKey = `${item.source}:${item.taskId}:${item.ref}`;
    if (seenKeys.has(dedupKey)) return;

    if (item.source === "delegation") {
      const refText = options.deliverableRefsText?.get(item.taskId) ?? "";
      if (item.ref && refText.includes(item.ref)) {
        return;
      }
      const verdict = options.delegationVerdictById?.get(item.ref) ?? null;
      if (!verdict) {
        if (options.childTaskIds?.has(item.taskId)) {
          return;
        }
        if (item.agentId && options.deliverableAgentKeys?.has(`${item.taskId}:${item.agentId}`)) {
          return;
        }
        if (options.tasksWithNonOpenspecDeliverable?.has(item.taskId)) {
          return;
        }
      }
    }

    seenKeys.add(dedupKey);
    out.push(item);
  });
  return out;
}

export const BotTaskSortModeSchema = z.enum(["default", "updated", "created", "priority"]);
export type BotTaskSortMode = z.infer<typeof BotTaskSortModeSchema>;

const BOT_TASK_SORT_PRIORITY_RANK: Readonly<Record<BotTaskPriority, number>> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

export interface BotTaskSortableInput {
  readonly taskId: string;
  readonly status: BotTaskStatus;
  readonly priority: BotTaskPriority;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly driftState?: BotTaskDriftState;
  readonly executionSummary: {
    readonly failedCount?: number;
    readonly links?: ReadonlyArray<Pick<BotTaskExecutionLinkSummary, "pendingPermissions">>;
  };
  readonly progress?: {
    readonly subtree?: {
      readonly failed?: number;
    };
  };
}

function compareIsoDesc(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  return b.localeCompare(a);
}

function compareIsoAsc(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  return a.localeCompare(b);
}

/**
 * Default sort bucket:
 * 0 = Needs action (pending permission, blocked, waiting, or pending_confirm rollup)
 * 1 = In progress (healthy active work)
 * 2 = Active failure (non-terminal task with needs_review, active failedCount, or subtree failure)
 * 3 = Pending (not yet started)
 * 4 = Terminal (done / cancelled)
 */
export function getBotTaskDefaultSortBucket(task: BotTaskSortableInput): number {
  if (isBotTaskTerminalStatus(task.status)) {
    return 4;
  }
  const hasPerm = hasBotTaskPendingPermission({
    status: task.status,
    executionSummary: {
      activeCount: 0,
      terminalCount: 0,
      failedCount: task.executionSummary.failedCount ?? 0,
      lastTerminalAt: null,
      links: (task.executionSummary.links ?? []).map((link) => ({
        linkId: "",
        kind: "agent" as const,
        targetId: "",
        relation: "executes" as const,
        targetBotId: null,
        workspaceId: null,
        label: null,
        runtimeStatus: "unknown" as const,
        pendingPermissions: link.pendingPermissions ?? 0,
      })),
    },
  });
  if (
    hasPerm ||
    task.status === "blocked" ||
    task.status === "waiting" ||
    task.driftState === "pending_confirm"
  ) {
    return 0;
  }
  const hasActiveFailure =
    task.driftState === "needs_review" ||
    (task.executionSummary.failedCount ?? 0) > 0 ||
    (task.progress?.subtree?.failed ?? 0) > 0;
  if (hasActiveFailure) {
    return 2;
  }
  if (task.status === "in_progress") {
    return 1;
  }
  return 3;
}

export function compareBotTasksBySortMode(
  a: BotTaskSortableInput,
  b: BotTaskSortableInput,
  mode: BotTaskSortMode = "default",
): number {
  if (mode === "updated") {
    const uDiff = compareIsoDesc(a.updatedAt, b.updatedAt);
    if (uDiff !== 0) return uDiff;
    return a.taskId.localeCompare(b.taskId);
  }
  if (mode === "created") {
    const cDiff = compareIsoDesc(a.createdAt, b.createdAt);
    if (cDiff !== 0) return cDiff;
    return a.taskId.localeCompare(b.taskId);
  }
  if (mode === "priority") {
    const pDiff = BOT_TASK_SORT_PRIORITY_RANK[a.priority] - BOT_TASK_SORT_PRIORITY_RANK[b.priority];
    if (pDiff !== 0) return pDiff;
    const uDiff = compareIsoDesc(a.updatedAt, b.updatedAt);
    if (uDiff !== 0) return uDiff;
    return a.taskId.localeCompare(b.taskId);
  }
  const bucketDiff = getBotTaskDefaultSortBucket(a) - getBotTaskDefaultSortBucket(b);
  if (bucketDiff !== 0) return bucketDiff;
  if (getBotTaskDefaultSortBucket(a) !== 1) {
    const pDiff = BOT_TASK_SORT_PRIORITY_RANK[a.priority] - BOT_TASK_SORT_PRIORITY_RANK[b.priority];
    if (pDiff !== 0) return pDiff;
  }
  const uDiff = compareIsoDesc(a.updatedAt, b.updatedAt);
  if (uDiff !== 0) return uDiff;
  const cDiff = compareIsoDesc(a.createdAt, b.createdAt);
  if (cDiff !== 0) return cDiff;
  return a.taskId.localeCompare(b.taskId);
}

/**
 * Stable child task ordering: creation order ascending, tie-broken by `taskId`.
 */
export function compareChildTasksStable(
  a: { readonly taskId: string; readonly createdAt?: string | null },
  b: { readonly taskId: string; readonly createdAt?: string | null },
): number {
  const aCreated = a.createdAt?.trim() ?? "";
  const bCreated = b.createdAt?.trim() ?? "";
  if (aCreated && bCreated) {
    const diff = compareIsoAsc(aCreated, bCreated);
    if (diff !== 0) return diff;
  } else if (aCreated !== bCreated) {
    return aCreated ? -1 : 1;
  }
  return a.taskId.localeCompare(b.taskId);
}

/**
 * Formats an ISO timestamp as `HH:mm` when on the same local calendar day as `nowMs`,
 * or `MM-DD HH:mm` when across days.
 */
export function formatBotTaskShortTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const target = new Date(ms);
  const now = new Date(nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  const hh = String(target.getHours()).padStart(2, "0");
  const mm = String(target.getMinutes()).padStart(2, "0");
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const mo = String(target.getMonth() + 1).padStart(2, "0");
  const da = String(target.getDate()).padStart(2, "0");
  return `${mo}-${da} ${hh}:${mm}`;
}

/**
 * Formats elapsed duration compactly for task headers and child rows:
 * `<1m`, `Xm`, `Xh`, or `Xh YYm`.
 */
export function formatBotTaskDurationCompact(durationMs: number | null | undefined): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  const totalMinutes = Math.floor(durationMs / 60_000);
  if (totalMinutes < 1) {
    return "<1m";
  }
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (mins === 0) {
    return `${hours}h`;
  }
  return `${hours}h ${String(mins).padStart(2, "0")}m`;
}
