import { z } from "zod";
import {
  BotAvatarSchema,
  BotIdSchema,
  BotReviewVerdictSchema,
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
  BotTaskExecutorKindSchema,
  BotTaskIconKeySchema,
  BotTaskIdSchema,
  BotTaskLinkRuntimeStatusSchema,
  BotTaskLinkSchema,
  BotTaskPrioritySchema,
  BotTaskProgressSchema,
  BotTaskStatusSchema,
  BotTaskUnmetDependencySchema,
} from "./bot-tasks.js";
import { TriagePermissionSummarySchema } from "./permission-view.js";
import { redactSecrets, truncateCodePoints } from "./turn-classifier.js";

export const BOT_GRAPH_HISTORY_WINDOW_DAYS = 30 as const;
export const BOT_GRAPH_BOT_THREAD_SUMMARY_LIMIT = 5 as const;
export const BOT_GRAPH_RECENT_DISPATCHES_LIMIT = 10 as const;
export const BOT_GRAPH_LIVE_WS_MAX_DIRECT_DISPATCH_ROWS = 3 as const;
export const BOT_GRAPH_THREAD_REPLY_SNIPPET_MAX_CHARS = 140 as const;

export const BOT_GRAPH_TOPOLOGY_MAX_THREADS_PER_BOT = 3 as const;
export const BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_THREADS = 24 as const;
export const BOT_GRAPH_TOPOLOGY_MAX_TASKS_PER_THREAD = 3 as const;
export const BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_TASKS = 40 as const;
export const BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_EDGES = 120 as const;

export const BOT_GRAPH_TASK_FLOW_MAX_ROOTS = 6 as const;
export const BOT_GRAPH_TASK_FLOW_MAX_NODES = 180 as const;
export const BOT_GRAPH_TASK_FLOW_DEFAULT_ROOTS = 3 as const;

export const BotGraphSeveritySchema = z.enum(["normal", "warning", "danger"]);
export type BotGraphSeverity = z.infer<typeof BotGraphSeveritySchema>;

export const BotGraphViewModeSchema = z.enum(["topology", "task_flow"]);
export type BotGraphViewMode = z.infer<typeof BotGraphViewModeSchema>;

export const BotGraphTopologyModeSchema = z.enum([
  "live",
  "full",
  "triggers",
  "archived",
  "history_30d",
]);
export type BotGraphTopologyMode = z.infer<typeof BotGraphTopologyModeSchema>;

export const BotGraphFutureViewModeSchema = z.enum(["indicator", "eco", "flow", "office"]);
export type BotGraphFutureViewMode = z.infer<typeof BotGraphFutureViewModeSchema>;

export const BotGraphTopologyTruncatedSchema = z.object({
  tasks: z.boolean().default(false),
  dispatches: z.boolean().default(false),
  delegations: z.boolean().default(false),
  triggerRuns: z.boolean().default(false),
  taskEvents: z.boolean().default(false),
});
export type BotGraphTopologyTruncated = z.infer<typeof BotGraphTopologyTruncatedSchema>;

export const BotGraphTopologyDroppedCountsSchema = z.object({
  tasks: z.number().int().nonnegative().default(0),
  dispatches: z.number().int().nonnegative().default(0),
  delegations: z.number().int().nonnegative().default(0),
  triggerRuns: z.number().int().nonnegative().default(0),
  taskEvents: z.number().int().nonnegative().default(0),
  taskFlowTasks: z.number().int().nonnegative().optional(),
});
export type BotGraphTopologyDroppedCounts = z.infer<typeof BotGraphTopologyDroppedCountsSchema>;

export const BotGraphTriggerRunFallbackReasonSchema = z.object({
  reason: z.string().min(1),
  count: z.number().int().positive(),
});
export type BotGraphTriggerRunFallbackReason = z.infer<
  typeof BotGraphTriggerRunFallbackReasonSchema
>;

export const BotGraphTriggerRunSummarySchema = z.object({
  total: z.number().int().nonnegative().default(0),
  succeeded: z.number().int().nonnegative().default(0),
  failed: z.number().int().nonnegative().default(0),
  unsettled: z.number().int().nonnegative().default(0),
  fallbackCount: z.number().int().nonnegative().default(0),
  topFallbackReasons: z.array(BotGraphTriggerRunFallbackReasonSchema).default([]),
});
export type BotGraphTriggerRunSummary = z.infer<typeof BotGraphTriggerRunSummarySchema>;

export const BotGraphCommandCenterThreadStatsSchema = z.object({
  total: z.number().int().nonnegative().default(0),
  settled: z.number().int().nonnegative().default(0),
  active: z.number().int().nonnegative().default(0),
  needsReply: z.number().int().nonnegative().default(0),
});
export type BotGraphCommandCenterThreadStats = z.infer<
  typeof BotGraphCommandCenterThreadStatsSchema
>;

export const BotGraphCommandCenterTaskStatsSchema = z.object({
  total: z.number().int().nonnegative().default(0),
  done: z.number().int().nonnegative().default(0),
  inProgress: z.number().int().nonnegative().default(0),
  pendingConfirm: z.number().int().nonnegative().default(0),
  blocked: z.number().int().nonnegative().default(0),
  cancelled: z.number().int().nonnegative().default(0),
});
export type BotGraphCommandCenterTaskStats = z.infer<typeof BotGraphCommandCenterTaskStatsSchema>;

export const BotGraphCommandCenterCrossBotOwnershipSchema = z.object({
  ownerBotId: z.string().min(1),
  totalSubtasks: z.number().int().nonnegative().default(0),
  done: z.number().int().nonnegative().default(0),
  inProgress: z.number().int().nonnegative().default(0),
  pendingConfirm: z.number().int().nonnegative().default(0),
  blocked: z.number().int().nonnegative().default(0),
});
export type BotGraphCommandCenterCrossBotOwnership = z.infer<
  typeof BotGraphCommandCenterCrossBotOwnershipSchema
>;

export const BotGraphCommandCenterSummarySchema = z.object({
  rootThreads: BotGraphCommandCenterThreadStatsSchema,
  rootTasks: BotGraphCommandCenterTaskStatsSchema,
  subtasks: BotGraphCommandCenterTaskStatsSchema,
  crossBotOwnership: z.array(BotGraphCommandCenterCrossBotOwnershipSchema).default([]),
});
export type BotGraphCommandCenterSummary = z.infer<typeof BotGraphCommandCenterSummarySchema>;

export const BotGraphOfficePresenceSummarySchema = z
  .object({
    roomKey: z.string().min(1),
    memberDisplayName: z.string().min(1),
    activeCount: z.number().int().nonnegative().default(0),
    blockedCount: z.number().int().nonnegative().default(0),
    hasPendingReply: z.boolean().default(false),
  })
  .strict();
export type BotGraphOfficePresenceSummary = z.infer<typeof BotGraphOfficePresenceSummarySchema>;

export const OfficeRoomPresenceSchema = BotGraphOfficePresenceSummarySchema;
export type OfficeRoomPresence = BotGraphOfficePresenceSummary;

export function deriveBotRoomKey(bot: {
  teamSlug?: string | null;
  ownerMemberId?: string | null;
  scope?: string | null;
}): string {
  const team = bot.teamSlug?.trim().toLowerCase();
  if (team) return `team:${team}`;
  const owner = bot.ownerMemberId?.trim().toLowerCase();
  if (owner) return `member:${owner}`;
  return bot.scope === "team" ? "team:default" : "member:unknown";
}

export const BotGraphTaskFlowLayoutModeSchema = z.enum(["swimlane", "tree"]);
export type BotGraphTaskFlowLayoutMode = z.infer<typeof BotGraphTaskFlowLayoutModeSchema>;

export const BotGraphMemberLifecycleSummarySchema = z.object({
  totalBots: z.number().int().nonnegative().default(0),
  runningBots: z.number().int().nonnegative().default(0),
  needsReplyBots: z.number().int().nonnegative().default(0),
  needsReplyBotCount: z.number().int().nonnegative().optional(),
  needsReplyThreadCount: z.number().int().nonnegative().optional(),
  waitingPermissionBots: z.number().int().nonnegative().default(0),
  errorBots: z.number().int().nonnegative().default(0),
  unreadBots: z.number().int().nonnegative().catch(0).optional(),
  delegationWaitingBots: z.number().int().nonnegative().catch(0).optional(),
  pausedBots: z.number().int().nonnegative().default(0),
  idleBots: z.number().int().nonnegative().default(0),
});
export type BotGraphMemberLifecycleSummary = z.infer<typeof BotGraphMemberLifecycleSummarySchema>;

export function createEmptyMemberLifecycleSummary(): BotGraphMemberLifecycleSummary {
  return {
    totalBots: 0,
    runningBots: 0,
    needsReplyBots: 0,
    needsReplyBotCount: 0,
    needsReplyThreadCount: 0,
    waitingPermissionBots: 0,
    errorBots: 0,
    unreadBots: 0,
    delegationWaitingBots: 0,
    pausedBots: 0,
    idleBots: 0,
  };
}

export function summarizeMemberBotLifecycle(
  bots: ReadonlyArray<
    Pick<BotGraphTopologyBotNode, "status"> &
      Partial<Pick<BotGraphTopologyBotNode, "needsReplyThreadCount">>
  >,
): BotGraphMemberLifecycleSummary {
  let runningBots = 0;
  let needsReplyBots = 0;
  let needsReplyThreadCount = 0;
  let waitingPermissionBots = 0;
  let errorBots = 0;
  let unreadBots = 0;
  let delegationWaitingBots = 0;
  let pausedBots = 0;
  let idleBots = 0;
  for (const bot of bots) {
    if (bot.status === "running") runningBots += 1;
    else if (bot.status === "needs_input") needsReplyBots += 1;
    else if (bot.status === "waiting_permission") waitingPermissionBots += 1;
    else if (bot.status === "error") errorBots += 1;
    else if (bot.status === "delegation_waiting") delegationWaitingBots += 1;
    else if (bot.status === "unread") unreadBots += 1;
    else if (bot.status === "paused") pausedBots += 1;
    else idleBots += 1;
    if (
      typeof bot.needsReplyThreadCount === "number" &&
      Number.isFinite(bot.needsReplyThreadCount)
    ) {
      needsReplyThreadCount += Math.max(0, Math.floor(bot.needsReplyThreadCount));
    }
  }
  const needsReplyBotCount = bots.filter(
    (bot) =>
      bot.status === "needs_input" ||
      (typeof bot.needsReplyThreadCount === "number" &&
        Number.isFinite(bot.needsReplyThreadCount) &&
        Math.floor(bot.needsReplyThreadCount) > 0),
  ).length;
  return {
    totalBots: bots.length,
    runningBots,
    needsReplyBots,
    needsReplyBotCount,
    needsReplyThreadCount,
    waitingPermissionBots,
    errorBots,
    unreadBots,
    delegationWaitingBots,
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

export const BotGraphTopologyTriggerSourceKindSchema = z.enum([
  "schedule",
  "event",
  "task_reconcile",
]);
export type BotGraphTopologyTriggerSourceKind = z.infer<
  typeof BotGraphTopologyTriggerSourceKindSchema
>;

export const BotGraphTopologyTriggerStatusSchema = z.enum(["active", "idle", "warning", "paused"]);
export type BotGraphTopologyTriggerStatus = z.infer<typeof BotGraphTopologyTriggerStatusSchema>;

export const BotGraphTopologyTriggerNodeSchema = z.object({
  nodeKey: z.string().min(1),
  kind: z.enum(["schedule", "event"]),
  label: z.string().min(1),
  activeTaskCount: z.number().int().nonnegative().default(0),
  recentRunCount: z.number().int().nonnegative().default(0),
  triggerId: z.string().min(1).optional(),
  botId: z.string().min(1).optional(),
  botName: z.string().min(1).optional(),
  sourceKind: BotGraphTopologyTriggerSourceKindSchema.optional(),
  name: z.string().min(1).optional(),
  schedule: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
  status: BotGraphTopologyTriggerStatusSchema.optional(),
  lastRunAt: z.string().nullable().optional(),
  lastRunStatus: z.string().nullable().optional(),
  lastRunId: z.string().min(1).nullable().optional(),
  lastRunSource: z.string().min(1).nullable().optional(),
  isSchedule: z.boolean().optional(),
  cooldownUntil: z.string().min(1).nullable().optional(),
  runs: z.number().int().nonnegative().optional(),
});
export type BotGraphTopologyTriggerNode = z.infer<typeof BotGraphTopologyTriggerNodeSchema>;

export const BotGraphHostStatusSchema = z.enum([
  "online",
  "offline",
  "error",
  "connecting",
  "unknown",
]);
export type BotGraphHostStatus = z.infer<typeof BotGraphHostStatusSchema>;

export const BotGraphWorkspacePrStateSchema = z.enum(["open", "draft", "merged", "closed"]);
export type BotGraphWorkspacePrState = z.infer<typeof BotGraphWorkspacePrStateSchema>;

export const BotGraphWorkspaceConcurrencySchema = z.object({
  running: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  globalRunning: z.number().int().nonnegative().optional(),
});
export type BotGraphWorkspaceConcurrency = z.infer<typeof BotGraphWorkspaceConcurrencySchema>;

export const BotGraphAgentCancelDisabledReasonSchema = z.enum([
  "not_running",
  "host_offline",
  "permission_denied",
  "internal_bot_protected",
  "missing_turn_id",
]);
export type BotGraphAgentCancelDisabledReason = z.infer<
  typeof BotGraphAgentCancelDisabledReasonSchema
>;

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
  provider: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  thinkingOptionId: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  activeTurnId: z.string().nullable().optional(),
  canCancel: z.boolean().optional(),
  cancelDisabledReason: BotGraphAgentCancelDisabledReasonSchema.nullable().optional(),
  isInternalBot: z.boolean().optional(),
  serverId: z.string().nullable().optional(),
  callerBotId: z.string().nullable().optional(),
  requester: z.string().nullable().optional(),
  sourceThreadId: z.string().nullable().optional(),
  originServerId: z.string().nullable().optional(),
  taskTitle: z.string().nullable().optional(),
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
  originMemberId: z.string().nullable().optional(),
  originBotId: z.string().nullable().optional(),
  edgeKey: z.string().nullable().optional(),
  waitingOnLabel: z.string().nullable().optional(),
  lastReplySnippet: z.string().nullable().optional(),
  relatedPrUrl: z.string().nullable().optional(),
});
export type BotGraphBotThreadSummary = z.infer<typeof BotGraphBotThreadSummarySchema>;

export function formatLiveTopologyEdgeKey(
  fromNodeKey: string,
  toNodeKey: string,
  isHistory = false,
): string {
  return `${fromNodeKey}->${toNodeKey}:${isHistory ? "h" : "a"}`;
}

const EXTRA_AWS_KEY_RE = /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/g;
const EXTRA_SECRET_ASSIGNMENT_RE =
  /(\b(?:x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|aws[_-]?secret[_-]?access[_-]?key|token|secret|password|passwd)\s*[:=：]\s*(?:["'`]?))(?!\[REDACTED(?:_[A-Z_]+)?\])([^\s"',;`\x7d\x7b]{3,})(["'`]?)/gi;
const EXTRA_SK_SHORT_RE = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g;
const EXTRA_GHP_SHORT_RE = /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g;
const TRAILING_PARTIAL_REDACTED_RE =
  /\[(?:R(?:E(?:D(?:A(?:C(?:T(?:E(?:D(?:_[A-Z_]*)?)?)?)?)?)?)?)?)?$/;
const TRAILING_SENSITIVE_PREFIX_RE =
  /(?:\s|^)(?:Bearer|sk-|gh[pousr]_|glpat-|github_pat_|AKIA|ASIA|(?:x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|aws[_-]?secret[_-]?access[_-]?key|token|secret|password|passwd)\s*[:=：]\s*["'`]?)$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function sanitizeThreadReplySnippet(
  raw: string | null | undefined,
  maxChars: number = BOT_GRAPH_THREAD_REPLY_SNIPPET_MAX_CHARS,
): string | null {
  if (typeof raw !== "string") return null;
  if (!raw.trim()) return null;
  const boundedMax = Math.max(16, Math.floor(maxChars));

  // Redact on the full raw text first so multiline PEM blocks and assignments never leave partial secrets.
  let redacted = redactSecrets(raw)
    .replace(EXTRA_AWS_KEY_RE, "[REDACTED_KEY]")
    .replace(EXTRA_SK_SHORT_RE, "[REDACTED_KEY]")
    .replace(EXTRA_GHP_SHORT_RE, "[REDACTED_TOKEN]")
    .replace(EXTRA_SECRET_ASSIGNMENT_RE, "$1[REDACTED]$3");

  const collapsed = redacted.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;

  const chars = Array.from(collapsed);
  if (chars.length <= boundedMax) {
    return collapsed;
  }

  let cut = truncateCodePoints(collapsed, Math.max(1, boundedMax - 1));
  if (TRAILING_PARTIAL_REDACTED_RE.test(cut)) {
    cut = cut.replace(TRAILING_PARTIAL_REDACTED_RE, "");
  }
  cut = cut.trimEnd();
  if (TRAILING_SENSITIVE_PREFIX_RE.test(cut)) {
    cut = cut.replace(TRAILING_SENSITIVE_PREFIX_RE, "").trimEnd();
  }
  if (!cut) return null;
  return `${cut}…`;
}

export function sanitizeRelatedPrUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (CONTROL_CHAR_RE.test(trimmed)) return null;
  if (trimmed.startsWith("//")) return null;
  if (/\s/.test(trimmed)) return null;

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (!schemeMatch) return null;
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme !== "http" && scheme !== "https") return null;

  // Reject any userinfo marker (@) in the raw authority even when username/password are empty.
  const afterScheme = trimmed.slice(schemeMatch[0].length);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
  if (!rawAuthority || rawAuthority.includes("@")) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function threadSummaryPriorityRank(thread: BotGraphBotThreadSummary): number {
  if (thread.runtimeStatus === "waiting_permission") return 0;
  if (thread.needsReply || thread.runtimeStatus === "needs_input") return 1;
  if (thread.runtimeStatus === "error") return 2;
  if (thread.runtimeStatus === "delegation_waiting") return 3;
  if (thread.runtimeStatus === "running") return 4;
  if (thread.runtimeStatus === "unread") return 5;
  if (thread.lifecycleState === "ready_to_archive") return 7;
  return 6;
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

export const BARE_TOPOLOGY_ID_REGEX = /^sch [0-9a-f]{6,}|^task_reconcile|^guardrail:/;
export const BARE_WORKSPACE_ID_REGEX = /^wks_[0-9a-zA-Z]+$/;

export function isBareTopologyId(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  return BARE_TOPOLOGY_ID_REGEX.test(value.trim());
}

export function isBareWorkspaceId(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  return BARE_WORKSPACE_ID_REGEX.test(value.trim());
}

export const BotGraphUpcomingScheduleSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  nextRunAt: z.string().min(1),
  scheduleSummary: z.string().min(1),
});
export type BotGraphUpcomingSchedule = z.infer<typeof BotGraphUpcomingScheduleSchema>;

export const BotGraphOutgoingSummarySchema = z.object({
  label: z.string().min(1).optional(),
  workspaceCount: z.number().int().nonnegative().optional(),
  agentCount: z.number().int().nonnegative().optional(),
  blockedCount: z.number().int().nonnegative().optional(),
  activeTaskCount: z.number().int().nonnegative().optional(),
});
export type BotGraphOutgoingSummary = z.infer<typeof BotGraphOutgoingSummarySchema>;

export const BotGraphHiddenSummarySchema = z.object({
  omittedTriggers: z.number().int().nonnegative(),
  omittedEmptyWorkspaces: z.number().int().nonnegative(),
  omittedIdleBots: z.number().int().nonnegative(),
});
export type BotGraphHiddenSummary = z.infer<typeof BotGraphHiddenSummarySchema>;

export const BotGraphRecentDispatchActionSchema = z.enum(["send", "create"]);
export type BotGraphRecentDispatchAction = z.infer<typeof BotGraphRecentDispatchActionSchema>;

export const BotGraphRecentDispatchStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "aborted",
  "closed",
]);
export type BotGraphRecentDispatchStatus = z.infer<typeof BotGraphRecentDispatchStatusSchema>;

export const BotGraphRecentDispatchSchema = z.object({
  dispatchId: z.string().min(1),
  targetAgentId: z.string().min(1),
  action: BotGraphRecentDispatchActionSchema.catch("send").default("send"),
  status: BotGraphRecentDispatchStatusSchema.catch("closed").default("closed"),
  workspaceId: z.string().nullable().default(null),
  taskId: z.string().nullable().default(null),
  taskTitle: z.string().nullable().optional(),
  agentTitle: z.string().nullable().optional(),
  recipeId: z.string().nullable().optional(),
  modelTier: z.string().nullable().optional(),
  createdAt: z.string().min(1),
  completedAt: z.string().nullable().optional(),
});
export type BotGraphRecentDispatch = z.infer<typeof BotGraphRecentDispatchSchema>;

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
  delegationWaitingCount: z.number().int().nonnegative().catch(0).optional(),
  blockedByCalleeCount: z.number().int().nonnegative().catch(0).optional(),
  unreadThreadCount: z.number().int().nonnegative().catch(0).optional(),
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
  ownerMemberId: z.string().min(1).optional(),
  isPrimaryPersonalBot: z.boolean().optional(),
  allowedDelegateBotIds: z.array(BotIdSchema).optional(),
  hostName: z.string().nullable().optional(),
  roomKey: z.string().min(1).optional(),
  officeRoom: z.string().nullable().optional(),
  roleLabel: z.string().nullable().optional(),
  upcomingSchedules: z.array(BotGraphUpcomingScheduleSchema).optional(),
  outgoingSummary: BotGraphOutgoingSummarySchema.optional(),
  recentDispatches: z.array(BotGraphRecentDispatchSchema).optional(),
  recentDispatchesTotal: z.number().int().nonnegative().optional(),
  runningDispatchCount: z.number().int().nonnegative().optional(),
  canEdit: z.boolean().optional(),
  updatedAt: z.string().min(1).nullable().optional(),
});
export type BotGraphTopologyBotNode = z.infer<typeof BotGraphTopologyBotNodeSchema>;

export const BotGraphTopologyWorkspaceGroupSchema = z.object({
  nodeKey: z.string().min(1),
  workspaceId: z.string().nullable().default(null),
  name: z.string().min(1),
  projectName: z.string().nullable().optional(),
  displayLabel: z.string().optional(),
  branch: z.string().nullable().default(null),
  ownerId: z.string().nullable().default(null),
  ownerName: z.string().nullable().default(null),
  activeAgents: z.array(BotGraphTopologyAgentSummarySchema).default([]),
  archivedAgents: z.array(BotGraphTopologyAgentSummarySchema).default([]),
  archivedCount: z.number().int().nonnegative().default(0),
  outgoingSummary: BotGraphOutgoingSummarySchema.optional(),
  hostId: z.string().nullable().optional(),
  hostStatus: BotGraphHostStatusSchema.nullable().optional(),
  callerBotId: z.string().nullable().optional(),
  requester: z.string().nullable().optional(),
  sourceThreadId: z.string().nullable().optional(),
  originServerId: z.string().nullable().optional(),
  activeTaskTitle: z.string().nullable().optional(),
  activeTurnStartedAt: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  thinkingOptionId: z.string().nullable().optional(),
  concurrency: BotGraphWorkspaceConcurrencySchema.nullable().optional(),
  relatedPrUrl: z.string().nullable().optional(),
  prState: BotGraphWorkspacePrStateSchema.nullable().optional(),
  isDirty: z.boolean().nullable().optional(),
});
export type BotGraphTopologyWorkspaceGroup = z.infer<typeof BotGraphTopologyWorkspaceGroupSchema>;

export const BotGraphEdgeKindSchema = z.enum([
  "member_thread",
  "trigger_thread",
  "thread_task",
  "delegation",
  "cross_bot_task",
  "task_event",
  "agent_dispatch",
  "workspace_link",
  "handoff",
  "member_bot",
  "trigger_bot",
  "bot_bot_active",
  "bot_bot_history_30d",
  "bot_workspace",
  "bot_agent",
]);
export type BotGraphEdgeKind = z.infer<typeof BotGraphEdgeKindSchema>;

export const BotGraphEdgeLayerSchema = z.enum(["active", "history_30d"]);
export type BotGraphEdgeLayer = z.infer<typeof BotGraphEdgeLayerSchema>;

export const BotGraphTopologyEdgeFilterSchema = z.enum([
  "all",
  "delegation",
  "cross_bot_task",
  "agent_dispatch",
  "handoff",
  "trigger",
  "task_event",
]);
export type BotGraphTopologyEdgeFilter = z.infer<typeof BotGraphTopologyEdgeFilterSchema>;

export const BotGraphTopologyThreadTriggerSourceSchema = z.enum([
  "member",
  "delegation",
  "schedule",
  "event",
  "system",
]);
export type BotGraphTopologyThreadTriggerSource = z.infer<
  typeof BotGraphTopologyThreadTriggerSourceSchema
>;

export const BotGraphTopologyThreadNodeSchema = z.object({
  nodeKey: z.string().min(1),
  threadId: z.string().min(1),
  botId: z.string().min(1),
  agentId: z.string().min(1),
  title: z.string().min(1),
  kind: BotThreadKindSchema.catch("human").default("human"),
  triggerSource: BotGraphTopologyThreadTriggerSourceSchema.catch("member").default("member"),
  lifecycleState: BotTaskThreadLifecycleStateSchema.catch("active").default("active"),
  runtimeStatus: BotRuntimeStatusSchema.catch("idle").default("idle"),
  isPrimary: z.boolean().default(false),
  needsReply: z.boolean().default(false),
  waitingSince: z.string().nullable().default(null),
  waitingDurationMs: z.number().nonnegative().nullable().default(null),
  lastActivityAt: z.string().min(1),
  taskCount: z.number().int().nonnegative().default(0),
  outboundCount: z.number().int().nonnegative().default(0),
  foldedTaskCount: z.number().int().nonnegative().default(0),
  isExpanded: z.boolean().default(true),
  relatedRootTaskIds: z.array(z.string()).default([]),
});
export type BotGraphTopologyThreadNode = z.infer<typeof BotGraphTopologyThreadNodeSchema>;

export const BotGraphTopologyTaskNodeSchema = z.object({
  nodeKey: z.string().min(1),
  taskId: BotTaskIdSchema,
  rootTaskId: BotTaskIdSchema,
  threadId: z.string().nullable().default(null),
  ownerBotId: z.string().min(1),
  title: z.string().min(1),
  status: BotTaskStatusSchema,
  driftState: BotTaskDriftStateSchema.catch("none").default("none"),
  driftReason: BotTaskDriftReasonSchema.nullable().catch(null).optional(),
  executorKind: BotTaskExecutorKindSchema.catch("self").default("self"),
  executorKinds: z.array(BotTaskExecutorKindSchema).optional(),
  delegationDepth: z.number().int().min(0).max(8).catch(0).default(0),
  delegationDepthLimitReached: z.boolean().catch(false).default(false),
  delegationRunCount: z.number().int().nonnegative().catch(0).default(0),
  reopenCount: z.number().int().nonnegative().catch(0).default(0),
  blockedReason: z.string().nullable().optional(),
  iconKey: BotTaskIconKeySchema.nullable().optional(),
  parentTaskCompleted: z.boolean().optional(),
  isExpanded: z.boolean().default(true),
});
export type BotGraphTopologyTaskNode = z.infer<typeof BotGraphTopologyTaskNodeSchema>;

export const BotGraphTopologyHandoffTargetNodeSchema = z.object({
  nodeKey: z.string().min(1),
  targetKind: z.enum(["member", "team"]),
  targetId: z.string().min(1),
  label: z.string().min(1),
  activeCount: z.number().int().nonnegative().default(0),
  relatedTaskIds: z.array(z.string()).default([]),
  relatedRootTaskIds: z.array(z.string()).default([]),
});
export type BotGraphTopologyHandoffTargetNode = z.infer<
  typeof BotGraphTopologyHandoffTargetNodeSchema
>;

function topologyThreadUrgencyRank(thread: BotGraphTopologyThreadNode): number {
  if (thread.runtimeStatus === "waiting_permission") return 0;
  if (thread.needsReply || thread.runtimeStatus === "needs_input") return 1;
  if (thread.runtimeStatus === "error") return 2;
  if (thread.runtimeStatus === "delegation_waiting") return 3;
  if (thread.outboundCount > 0) return 4;
  if (thread.runtimeStatus === "running") return 5;
  if (thread.runtimeStatus === "unread") return 6;
  if (thread.lifecycleState === "ready_to_archive") return 8;
  return 7;
}

export function sortBotGraphTopologyThreads(
  threads: readonly BotGraphTopologyThreadNode[],
): BotGraphTopologyThreadNode[] {
  return [...threads].sort((a, b) => {
    const rankA = topologyThreadUrgencyRank(a);
    const rankB = topologyThreadUrgencyRank(b);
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
  layer: BotGraphEdgeLayerSchema.catch("active").optional(),
  fromNodeKey: z.string().min(1),
  toNodeKey: z.string().min(1),
  count: z.number().int().positive().default(1),
  dedupedTaskCount: z.number().int().nonnegative().optional(),
  dedupedCount: z.number().int().nonnegative().optional(),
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
  subtreePendingRollupTasks: z.number().int().nonnegative().catch(0).optional(),
  updatedAt: z.string(),
  progress: BotTaskProgressSchema.optional(),
});
export type BotGraphRootTaskChoice = z.infer<typeof BotGraphRootTaskChoiceSchema>;

export const BotGraphTopologyPayloadSchema = z.object({
  hostId: z.string(),
  hostName: z.string().nullable().optional(),
  generatedAt: z.string(),
  mode: BotGraphTopologyModeSchema.optional(),
  includeHidden: z.boolean().optional(),
  viewMode: BotGraphFutureViewModeSchema.optional(),
  needsReplyBotCount: z.number().int().nonnegative().optional(),
  needsReplyThreadCount: z.number().int().nonnegative().optional(),
  truncated: BotGraphTopologyTruncatedSchema.optional(),
  droppedCounts: BotGraphTopologyDroppedCountsSchema.optional(),
  droppedActiveCount: z.number().int().nonnegative().optional(),
  triggerRunSummary: BotGraphTriggerRunSummarySchema.optional(),
  commandCenterSummary: BotGraphCommandCenterSummarySchema.optional(),
  members: z.array(BotGraphTopologyMemberNodeSchema).default([]),
  triggers: z.array(BotGraphTopologyTriggerNodeSchema).default([]),
  bots: z.array(BotGraphTopologyBotNodeSchema).default([]),
  workspaceGroups: z.array(BotGraphTopologyWorkspaceGroupSchema).default([]),
  edges: z.array(BotGraphTopologyEdgeSchema).default([]),
  rootTaskChoices: z.array(BotGraphRootTaskChoiceSchema).default([]),
  threads: z.array(BotGraphTopologyThreadNodeSchema).catch([]).optional(),
  tasks: z.array(BotGraphTopologyTaskNodeSchema).catch([]).optional(),
  handoffTargets: z.array(BotGraphTopologyHandoffTargetNodeSchema).catch([]).optional(),
  autoFolded: z.boolean().catch(false).optional(),
  hiddenHistoryEdgeCount: z.number().int().nonnegative().catch(0).optional(),
  foldedThreadCount: z.number().int().nonnegative().catch(0).optional(),
  foldedTaskCount: z.number().int().nonnegative().catch(0).optional(),
  hiddenSummary: BotGraphHiddenSummarySchema.optional(),
  roomPresence: z.array(OfficeRoomPresenceSchema).optional(),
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
  executorKind: BotTaskExecutorKindSchema.catch("self").optional(),
  executorKinds: z.array(BotTaskExecutorKindSchema).optional(),
  executorTargetLabel: z.string().trim().max(160).nullable().catch(null).optional(),
  delegationRunCount: z.number().int().nonnegative().catch(0).optional(),
  latestDelegationVerdict: BotReviewVerdictSchema.nullable().catch(null).optional(),
  delegationDepth: z.number().int().min(0).max(8).catch(0).optional(),
  delegationDepthLimitReached: z.boolean().catch(false).optional(),
  reopenCount: z.number().int().nonnegative().catch(0).optional(),
  progress: BotTaskProgressSchema.optional(),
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

export const BotGraphTaskFlowRootGroupSchema = z.object({
  rootTaskId: BotTaskIdSchema,
  rootTask: BotGraphTaskFlowNodeSchema.nullable().default(null),
  tasks: z.array(BotGraphTaskFlowNodeSchema).default([]),
  lanes: z.array(BotGraphTaskFlowLaneSchema).default([]),
  edges: z.array(BotGraphTaskFlowEdgeSchema).default([]),
});
export type BotGraphTaskFlowRootGroup = z.infer<typeof BotGraphTaskFlowRootGroupSchema>;

export const BotGraphTaskFlowPayloadSchema = z.object({
  hostId: z.string(),
  generatedAt: z.string(),
  rootTaskId: BotTaskIdSchema,
  rootTask: BotGraphTaskFlowNodeSchema.nullable().default(null),
  tasks: z.array(BotGraphTaskFlowNodeSchema).default([]),
  edges: z.array(BotGraphTaskFlowEdgeSchema).default([]),
  lanes: z.array(BotGraphTaskFlowLaneSchema).default([]),
  rootTaskIds: z.array(BotTaskIdSchema).catch([]).optional(),
  rootGroups: z.array(BotGraphTaskFlowRootGroupSchema).catch([]).optional(),
  crossRootEdges: z.array(BotGraphTaskFlowEdgeSchema).catch([]).optional(),
  truncatedTaskCount: z.number().int().nonnegative().catch(0).optional(),
});
export type BotGraphTaskFlowPayload = z.infer<typeof BotGraphTaskFlowPayloadSchema>;

// ======================== Pure Folding & Aggregation ========================

export interface WorkspaceMetadataLike {
  readonly workspaceId: string;
  readonly name: string;
  readonly projectName?: string | null;
  readonly branch?: string | null;
  readonly ownerId?: string | null;
  readonly ownerName?: string | null;
}

function shortWorkspaceId(workspaceId: string): string {
  const clean = workspaceId.trim();
  if (clean.length <= 6) return clean;
  return clean.slice(-6);
}

export function formatWorkspaceDisplayLabel(params: {
  projectName?: string | null;
  name: string;
  branch?: string | null;
  workspaceId?: string | null;
  includeShortId?: boolean;
}): string {
  const repo = params.projectName?.trim() || params.name.trim() || params.workspaceId?.trim() || "";
  const branch = params.branch?.trim() || "";
  const base = repo && branch ? `${repo} / ${branch}` : repo || branch || "workspace";
  if (params.includeShortId && params.workspaceId?.trim()) {
    return `${base} · ${shortWorkspaceId(params.workspaceId)}`;
  }
  return base;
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
      projectName: string | null;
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
      projectName: meta?.projectName?.trim() || null,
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

  const baseLabelCounts = new Map<string, number>();
  for (const bucket of buckets.values()) {
    const baseLabel = formatWorkspaceDisplayLabel({
      projectName: bucket.projectName,
      name: bucket.name,
      branch: bucket.branch,
      workspaceId: bucket.workspaceId,
    });
    baseLabelCounts.set(baseLabel, (baseLabelCounts.get(baseLabel) ?? 0) + 1);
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
    const baseLabel = formatWorkspaceDisplayLabel({
      projectName: bucket.projectName,
      name: bucket.name,
      branch: bucket.branch,
      workspaceId: bucket.workspaceId,
    });
    const isDuplicate = (baseLabelCounts.get(baseLabel) ?? 0) > 1;
    const displayLabel =
      isDuplicate && bucket.workspaceId
        ? formatWorkspaceDisplayLabel({
            projectName: bucket.projectName,
            name: bucket.name,
            branch: bucket.branch,
            workspaceId: bucket.workspaceId,
            includeShortId: true,
          })
        : baseLabel;
    groups.push({
      nodeKey,
      workspaceId: bucket.workspaceId,
      name: bucket.name,
      projectName: bucket.projectName,
      displayLabel,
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
      layer: bucket.kind === "bot_bot_history_30d" ? "history_30d" : "active",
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

export interface BotGraphSemanticEdgeSignal {
  readonly kind: BotGraphEdgeKind;
  readonly layer: BotGraphEdgeLayer;
  readonly fromNodeKey: string;
  readonly toNodeKey: string;
  readonly severity?: BotGraphSeverity;
  readonly rootTaskId?: string | null;
  readonly item?: BotGraphEdgeItemSummary;
}

export function buildSplitTopologyEdges(
  signals: readonly BotGraphSemanticEdgeSignal[],
): BotGraphTopologyEdge[] {
  const buckets = new Map<
    string,
    {
      kind: BotGraphEdgeKind;
      layer: BotGraphEdgeLayer;
      fromNodeKey: string;
      toNodeKey: string;
      severity: BotGraphSeverity;
      rootTaskIds: Set<string>;
      itemsByKey: Map<string, BotGraphEdgeItemSummary>;
    }
  >();

  for (let i = 0; i < signals.length; i += 1) {
    const sig = signals[i]!;
    if (!sig.fromNodeKey || !sig.toNodeKey || sig.fromNodeKey === sig.toNodeKey) {
      continue;
    }
    const layer: BotGraphEdgeLayer =
      sig.layer === "history_30d" || sig.kind === "bot_bot_history_30d" ? "history_30d" : "active";
    const edgeKey = `${sig.kind}:${layer}:${sig.fromNodeKey}->${sig.toNodeKey}`;
    let bucket = buckets.get(edgeKey);
    if (!bucket) {
      bucket = {
        kind: sig.kind,
        layer,
        fromNodeKey: sig.fromNodeKey,
        toNodeKey: sig.toNodeKey,
        severity: layer === "active" ? (sig.severity ?? "normal") : "normal",
        rootTaskIds: new Set<string>(),
        itemsByKey: new Map<string, BotGraphEdgeItemSummary>(),
      };
      buckets.set(edgeKey, bucket);
    }
    if (
      layer === "active" &&
      sig.severity &&
      severityRank(sig.severity) > severityRank(bucket.severity)
    ) {
      bucket.severity = sig.severity;
    }
    if (sig.rootTaskId) {
      bucket.rootTaskIds.add(sig.rootTaskId);
    }
    if (sig.item) {
      if (sig.item.rootTaskId) {
        bucket.rootTaskIds.add(sig.item.rootTaskId);
      }
      const itemKey = `${sig.item.kind}:${sig.item.id}`;
      if (!bucket.itemsByKey.has(itemKey)) {
        bucket.itemsByKey.set(itemKey, sig.item);
      }
    }
  }

  const edges: BotGraphTopologyEdge[] = [];
  for (const [edgeKey, bucket] of buckets.entries()) {
    const items = Array.from(bucket.itemsByKey.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    edges.push({
      edgeKey,
      kind: bucket.kind,
      layer: bucket.layer,
      fromNodeKey: bucket.fromNodeKey,
      toNodeKey: bucket.toNodeKey,
      count: Math.max(1, items.length),
      severity: bucket.severity,
      rootTaskIds: Array.from(bucket.rootTaskIds),
      items,
    });
  }

  edges.sort((a, b) => {
    const layerA = a.layer ?? (a.kind === "bot_bot_history_30d" ? "history_30d" : "active");
    const layerB = b.layer ?? (b.kind === "bot_bot_history_30d" ? "history_30d" : "active");
    if (layerA !== layerB) {
      return layerA === "active" ? -1 : 1;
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
  return edges.filter((e) => e.layer !== "history_30d" && e.kind !== "bot_bot_history_30d");
}

export function filterTopologyEdgesByKind(
  edges: readonly BotGraphTopologyEdge[],
  filter: BotGraphTopologyEdgeFilter,
): BotGraphTopologyEdge[] {
  if (filter === "all") {
    return [...edges];
  }
  if (filter === "trigger") {
    return edges.filter((e) => e.kind === "trigger_thread" || e.kind === "trigger_bot");
  }
  return edges.filter((e) => e.kind === filter);
}

export interface BotGraphCrossKindEdgeDedupeResult {
  readonly items: readonly BotGraphEdgeItemSummary[];
  readonly dedupedTaskIds: readonly string[];
  readonly dedupedTaskCount: number;
  readonly dedupedCount: number;
}

/**
 * Deduplicate edge items across multiple semantic edge kinds.
 *
 * Rules:
 * - Every `item.kind === "task"` contributes its `item.id` to `dedupedTaskIdSet` and `task:<id>` to `dedupedEntityKeySet`.
 * - Child task items (`rootTaskId !== item.id`) suppress their parent `rootTaskId` from being double-counted via `edge.rootTaskIds`.
 * - Non-`task` items (e.g. `delegation`) collapse to `task:<rootTaskId>` only when there is no child-task ambiguity
 *   and no second distinct non-`task` item of the same kind sharing that `rootTaskId`; otherwise they keep `<kind>:<id>`.
 */
export function dedupeCrossKindEdgeItems(
  edges: ReadonlyArray<Pick<BotGraphTopologyEdge, "items" | "rootTaskIds">>,
): BotGraphCrossKindEdgeDedupeResult {
  const dedupedTaskIdSet = new Set<string>();
  const childTaskRootIds = new Set<string>();
  const nonTaskIdsByKindAndRoot = new Map<string, Set<string>>();
  const itemByKey = new Map<string, BotGraphEdgeItemSummary>();

  for (const edge of edges) {
    for (const item of edge.items) {
      const itemKey = `${item.kind}:${item.id}`;
      if (!itemByKey.has(itemKey)) {
        itemByKey.set(itemKey, item);
      }
      const rootId = item.rootTaskId?.trim() || null;
      if (item.kind === "task") {
        dedupedTaskIdSet.add(item.id);
        if (rootId && rootId !== item.id) {
          childTaskRootIds.add(rootId);
        }
      } else if (rootId) {
        const groupKey = `${item.kind}\0${rootId}`;
        let idSet = nonTaskIdsByKindAndRoot.get(groupKey);
        if (!idSet) {
          idSet = new Set<string>();
          nonTaskIdsByKindAndRoot.set(groupKey, idSet);
        }
        idSet.add(item.id);
      }
    }
  }

  for (const edge of edges) {
    for (const rawRootId of edge.rootTaskIds) {
      const rootId = rawRootId?.trim();
      if (rootId && !childTaskRootIds.has(rootId)) {
        dedupedTaskIdSet.add(rootId);
      }
    }
  }

  const dedupedEntityKeySet = new Set<string>();
  for (const item of itemByKey.values()) {
    if (item.kind === "task") {
      dedupedEntityKeySet.add(`task:${item.id}`);
      continue;
    }
    const rootId = item.rootTaskId?.trim() || null;
    if (rootId) {
      const siblings = nonTaskIdsByKindAndRoot.get(`${item.kind}\0${rootId}`)?.size ?? 1;
      if (!childTaskRootIds.has(rootId) && siblings === 1) {
        dedupedEntityKeySet.add(`task:${rootId}`);
        continue;
      }
    }
    dedupedEntityKeySet.add(`${item.kind}:${item.id}`);
  }

  const items = Array.from(itemByKey.values()).sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  return {
    items,
    dedupedTaskIds: Array.from(dedupedTaskIdSet).sort(),
    dedupedTaskCount: dedupedTaskIdSet.size,
    dedupedCount: dedupedEntityKeySet.size,
  };
}

export interface BotGraphAggregatedTopologyEdge extends BotGraphTopologyEdge {
  readonly primaryKind: BotGraphEdgeKind;
  readonly sourceEdges: readonly BotGraphTopologyEdge[];
}

export function aggregateFoldedTopologyEdges(
  edges: readonly BotGraphTopologyEdge[],
  resolveVisibleNodeKey: (nodeKey: string) => string | undefined,
): BotGraphAggregatedTopologyEdge[] {
  const buckets = new Map<
    string,
    {
      sourceVisibleId: string;
      targetVisibleId: string;
      primaryKind: BotGraphEdgeKind;
      layer: BotGraphEdgeLayer;
      severity: BotGraphSeverity;
      count: number;
      rootTaskIds: Set<string>;
      itemsByKey: Map<string, BotGraphEdgeItemSummary>;
      sourceEdges: BotGraphTopologyEdge[];
    }
  >();

  for (const edge of edges) {
    const sourceVisibleId = resolveVisibleNodeKey(edge.fromNodeKey);
    const targetVisibleId = resolveVisibleNodeKey(edge.toNodeKey);
    if (!sourceVisibleId || !targetVisibleId || sourceVisibleId === targetVisibleId) {
      continue;
    }
    const primaryKind = edge.kind;
    const layer: BotGraphEdgeLayer =
      edge.layer === "history_30d" || edge.kind === "bot_bot_history_30d"
        ? "history_30d"
        : "active";
    const bucketKey = `${sourceVisibleId}->${targetVisibleId}:${primaryKind}:${layer}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        sourceVisibleId,
        targetVisibleId,
        primaryKind,
        layer,
        severity: layer === "active" ? edge.severity : "normal",
        count: 0,
        rootTaskIds: new Set<string>(),
        itemsByKey: new Map<string, BotGraphEdgeItemSummary>(),
        sourceEdges: [],
      };
      buckets.set(bucketKey, bucket);
    }
    bucket.count += Math.max(1, edge.count);
    bucket.sourceEdges.push(edge);
    if (layer === "active" && severityRank(edge.severity) > severityRank(bucket.severity)) {
      bucket.severity = edge.severity;
    }
    for (const rootId of edge.rootTaskIds) {
      if (rootId) bucket.rootTaskIds.add(rootId);
    }
    for (const item of edge.items) {
      const itemKey = `${item.kind}:${item.id}`;
      if (!bucket.itemsByKey.has(itemKey)) {
        bucket.itemsByKey.set(itemKey, item);
      }
    }
  }

  // Compatibility boundary: edges stay bucketed by `primaryKind` so semantic kinds remain distinct.
  // Use `dedupeCrossKindEdgeItems(edges)` directly when computing merged counts across different kinds.
  const out: BotGraphAggregatedTopologyEdge[] = [];
  for (const bucket of buckets.values()) {
    const deduped = dedupeCrossKindEdgeItems(bucket.sourceEdges);
    let dedupedCount = deduped.dedupedCount;
    if (dedupedCount === 0) {
      dedupedCount = deduped.dedupedTaskCount > 0 ? deduped.dedupedTaskCount : bucket.count;
    }
    if (bucket.sourceEdges.length === 1) {
      const only = bucket.sourceEdges[0]!;
      out.push({
        ...only,
        fromNodeKey: bucket.sourceVisibleId,
        toNodeKey: bucket.targetVisibleId,
        layer: bucket.layer,
        dedupedTaskCount: deduped.dedupedTaskCount,
        dedupedCount,
        primaryKind: bucket.primaryKind,
        sourceEdges: bucket.sourceEdges,
      });
      continue;
    }
    out.push({
      edgeKey: `agg:${bucket.primaryKind}:${bucket.layer}:${bucket.sourceVisibleId}->${bucket.targetVisibleId}`,
      kind: bucket.primaryKind,
      layer: bucket.layer,
      fromNodeKey: bucket.sourceVisibleId,
      toNodeKey: bucket.targetVisibleId,
      count: bucket.count,
      dedupedTaskCount: deduped.dedupedTaskCount,
      dedupedCount,
      severity: bucket.severity,
      rootTaskIds: Array.from(bucket.rootTaskIds),
      items: [...deduped.items],
      primaryKind: bucket.primaryKind,
      sourceEdges: bucket.sourceEdges,
    });
  }

  out.sort((a, b) => {
    const layerA = a.layer ?? "active";
    const layerB = b.layer ?? "active";
    if (layerA !== layerB) {
      return layerA === "active" ? -1 : 1;
    }
    return a.edgeKey.localeCompare(b.edgeKey);
  });
  return out;
}

export function formatCronHumanReadable(
  schedule: string | null | undefined,
  locale: "zh" | "en",
): string | null {
  const raw = schedule?.trim();
  if (!raw) return null;
  const isZh = locale === "zh";
  const pad2 = (n: number) => String(n).padStart(2, "0");

  // Simple interval label: "every 30m", "every 1440m"
  const everyMinMatch = /^every\s+(\d+)m$/i.exec(raw);
  if (everyMinMatch) {
    const totalMin = Number(everyMinMatch[1]);
    if (Number.isInteger(totalMin) && totalMin > 0) {
      if (totalMin >= 60 && totalMin % 60 === 0) {
        const hours = totalMin / 60;
        return isZh ? `每 ${hours} 小时` : `Every ${hours} hr`;
      }
      return isZh ? `每 ${totalMin} 分钟` : `Every ${totalMin} min`;
    }
  }

  const parts = raw.split(/\s+/);
  if (parts.length !== 5) {
    return raw;
  }
  const [min, hour, dom, mon, dow] = parts;

  // Every N minutes: */N * * * * (N in 1..59, digits only)
  if (min!.startsWith("*/") && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    const stepRaw = min!.slice(2);
    if (/^\d+$/.test(stepRaw)) {
      const step = Number(stepRaw);
      if (step >= 1 && step <= 59) {
        return isZh ? `每 ${step} 分钟` : `Every ${step} min`;
      }
    }
  }
  // Hourly: 0 * * * *
  if (min === "0" && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return isZh ? "每小时" : "Hourly";
  }
  // Every N hours: 0 */N * * (*|1-5|0,6|6,0|6-7) (N in 1..23, digits only)
  if (min === "0" && hour!.startsWith("*/") && dom === "*" && mon === "*") {
    const stepRaw = hour!.slice(2);
    if (/^\d+$/.test(stepRaw)) {
      const step = Number(stepRaw);
      if (step >= 1 && step <= 23) {
        if (dow === "*") {
          return isZh ? `每 ${step} 小时` : `Every ${step} hr`;
        }
        if (dow === "1-5") {
          return isZh ? `工作日每 ${step} 小时` : `Weekdays every ${step} hr`;
        }
        if (dow === "0,6" || dow === "6,0" || dow === "6-7") {
          return isZh ? `周末每 ${step} 小时` : `Weekends every ${step} hr`;
        }
      }
    }
  }
  if (/^\d+$/.test(min!) && dom === "*" && mon === "*") {
    const m = Number(min);
    if (m >= 0 && m <= 59) {
      // Single hour or comma-separated hours (e.g. "9", "13,22")
      const hourTokens = /^\d+(,\d+)*$/.test(hour!) ? hour!.split(",").map(Number) : null;
      if (hourTokens && hourTokens.every((h) => Number.isInteger(h) && h >= 0 && h <= 23)) {
        const times = hourTokens.map((h) => `${pad2(h)}:${pad2(m)}`).join(isZh ? "、" : ", ");
        if (dow === "*") {
          return isZh ? `每天 ${times}` : `Daily ${times}`;
        }
        if (dow === "1-5") {
          return isZh ? `工作日 ${times}` : `Weekdays ${times}`;
        }
        if (dow === "0,6" || dow === "6,0" || dow === "6-7") {
          return isZh ? `周末 ${times}` : `Weekends ${times}`;
        }
        if (hourTokens.length === 1) {
          const singleDay = /^[0-7]$/.test(dow!) ? Number(dow) % 7 : -1;
          if (singleDay >= 0) {
            const zhDays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
            const enDays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
            return isZh ? `每${zhDays[singleDay]} ${times}` : `${enDays[singleDay]} ${times}`;
          }
        }
      }
    }
  }
  return raw;
}

export function computeTopologyNeedsReplySummary(
  topology: Pick<
    BotGraphTopologyPayload,
    "needsReplyBotCount" | "needsReplyThreadCount" | "members" | "bots"
  >,
): { botCount: number; threadCount: number } {
  let botNeedsInputCount = 0;
  let threadSum = 0;
  for (const b of topology.bots) {
    if (b.status === "needs_input" || (b.needsReplyThreadCount ?? 0) > 0) {
      botNeedsInputCount += 1;
    }
    threadSum += Math.max(0, b.needsReplyThreadCount ?? 0);
  }
  const payloadBotCount =
    typeof topology.needsReplyBotCount === "number" && Number.isFinite(topology.needsReplyBotCount)
      ? Math.max(0, Math.floor(topology.needsReplyBotCount))
      : botNeedsInputCount;
  const botCount = Math.max(payloadBotCount, botNeedsInputCount);
  const threadCount =
    typeof topology.needsReplyThreadCount === "number" &&
    Number.isFinite(topology.needsReplyThreadCount)
      ? Math.max(0, Math.floor(topology.needsReplyThreadCount))
      : threadSum;
  return { botCount, threadCount };
}

export function computeTopologyWaitingPermissionSummary(
  topology: Pick<BotGraphTopologyPayload, "bots">,
): { botCount: number; permissionCount: number } {
  let botCount = 0;
  let permissionCount = 0;
  for (const b of topology.bots) {
    const count = Math.max(0, b.waitingPermissionCount ?? 0);
    if (count > 0 || b.status === "waiting_permission") {
      botCount += 1;
      permissionCount += Math.max(1, count);
    }
  }
  return { botCount, permissionCount };
}

export type BotGraphTruncationKey = keyof BotGraphTopologyTruncated;

const BOT_GRAPH_TRUNCATION_KEYS: readonly BotGraphTruncationKey[] = [
  "tasks",
  "dispatches",
  "delegations",
  "triggerRuns",
  "taskEvents",
];

export function getActiveTopologyTruncationKeys(
  truncated: BotGraphTopologyTruncated | null | undefined,
): BotGraphTruncationKey[] {
  if (!truncated) return [];
  return BOT_GRAPH_TRUNCATION_KEYS.filter((key) => truncated[key] === true);
}

export function hasAnyTopologyTruncation(
  truncated: BotGraphTopologyTruncated | null | undefined,
): boolean {
  return getActiveTopologyTruncationKeys(truncated).length > 0;
}

export interface TopologyHighlightResult {
  readonly active: boolean;
  readonly highlightedNodeKeys: ReadonlySet<string>;
  readonly highlightedEdgeKeys: ReadonlySet<string>;
}

export function computeTopologyHighlightSubgraph(
  payload: BotGraphTopologyPayload,
  params: {
    focusRootTaskId?: string | null;
    focusRootTaskIds?: readonly string[] | null;
    focusNodeKey?: string | null;
  },
): TopologyHighlightResult {
  const focusRootSet = new Set<string>();
  const singleRoot = params.focusRootTaskId?.trim();
  if (singleRoot) {
    focusRootSet.add(singleRoot);
  }
  if (params.focusRootTaskIds) {
    for (let i = 0; i < params.focusRootTaskIds.length; i += 1) {
      const clean = params.focusRootTaskIds[i]?.trim();
      if (clean) focusRootSet.add(clean);
    }
  }
  const focusNode = params.focusNodeKey?.trim() || null;
  if (focusRootSet.size === 0 && !focusNode) {
    return {
      active: false,
      highlightedNodeKeys: new Set<string>(),
      highlightedEdgeKeys: new Set<string>(),
    };
  }

  const nodeKeys = new Set<string>();
  const edgeKeys = new Set<string>();
  const threadByKey = new Map<string, BotGraphTopologyThreadNode>();
  for (const thr of payload.threads ?? []) {
    threadByKey.set(thr.nodeKey, thr);
  }
  const taskByKey = new Map<string, BotGraphTopologyTaskNode>();
  for (const t of payload.tasks ?? []) {
    taskByKey.set(t.nodeKey, t);
  }

  const addNodeWithOwners = (key: string) => {
    nodeKeys.add(key);
    const thr = threadByKey.get(key);
    if (thr) {
      nodeKeys.add(`bot:${thr.botId}`);
    }
    const task = taskByKey.get(key);
    if (task) {
      nodeKeys.add(`bot:${task.ownerBotId}`);
      if (task.threadId) {
        nodeKeys.add(`thread:${task.threadId}`);
      }
    }
  };

  if (focusNode) {
    addNodeWithOwners(focusNode);
    for (const edge of payload.edges) {
      if (edge.fromNodeKey === focusNode || edge.toNodeKey === focusNode) {
        edgeKeys.add(edge.edgeKey);
        addNodeWithOwners(edge.fromNodeKey);
        addNodeWithOwners(edge.toNodeKey);
      }
    }
  }

  if (focusRootSet.size > 0) {
    for (const edge of payload.edges) {
      let matches = false;
      for (let i = 0; i < edge.rootTaskIds.length; i += 1) {
        if (focusRootSet.has(edge.rootTaskIds[i]!)) {
          matches = true;
          break;
        }
      }
      if (matches) {
        edgeKeys.add(edge.edgeKey);
        addNodeWithOwners(edge.fromNodeKey);
        addNodeWithOwners(edge.toNodeKey);
      }
    }
    const visibleBotKeySet = new Set(payload.bots.map((b) => b.nodeKey));
    for (const bot of payload.bots) {
      for (let i = 0; i < bot.relatedTaskIds.length; i += 1) {
        if (focusRootSet.has(bot.relatedTaskIds[i]!)) {
          nodeKeys.add(bot.nodeKey);
          break;
        }
      }
    }
    for (const choice of payload.rootTaskChoices) {
      if (focusRootSet.has(choice.rootTaskId)) {
        const botKey = `bot:${choice.ownerBotId}`;
        if (visibleBotKeySet.has(botKey)) {
          nodeKeys.add(botKey);
        }
      }
    }
    for (const thr of payload.threads ?? []) {
      for (let i = 0; i < thr.relatedRootTaskIds.length; i += 1) {
        if (focusRootSet.has(thr.relatedRootTaskIds[i]!)) {
          addNodeWithOwners(thr.nodeKey);
          break;
        }
      }
    }
    for (const task of payload.tasks ?? []) {
      if (focusRootSet.has(task.rootTaskId) || focusRootSet.has(task.taskId)) {
        addNodeWithOwners(task.nodeKey);
      }
    }
    for (const ht of payload.handoffTargets ?? []) {
      for (let i = 0; i < ht.relatedRootTaskIds.length; i += 1) {
        if (focusRootSet.has(ht.relatedRootTaskIds[i]!)) {
          nodeKeys.add(ht.nodeKey);
          break;
        }
      }
    }
    for (const wg of payload.workspaceGroups) {
      for (const ag of wg.activeAgents) {
        for (let i = 0; i < ag.relatedTaskIds.length; i += 1) {
          if (focusRootSet.has(ag.relatedTaskIds[i]!)) {
            nodeKeys.add(ag.nodeKey);
            break;
          }
        }
      }
      for (const ag of wg.archivedAgents) {
        for (let i = 0; i < ag.relatedTaskIds.length; i += 1) {
          if (focusRootSet.has(ag.relatedTaskIds[i]!)) {
            nodeKeys.add(wg.nodeKey);
            break;
          }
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

// ======================== Topology 3/4-Stage Deterministic Layout ========================

export interface TopologyNodeRect {
  readonly nodeKey: string;
  readonly tier: 0 | 1 | 2 | 3;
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
  readonly sourceEdges?: readonly BotGraphTopologyEdge[];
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
  readonly tierHeaders: ReadonlyArray<{ tier: 0 | 1 | 2 | 3; x: number; width: number }>;
  readonly memberRects: readonly TopologyNodeRect[];
  readonly triggerRects: readonly TopologyNodeRect[];
  readonly botRects: readonly TopologyNodeRect[];
  readonly threadRects: readonly TopologyNodeRect[];
  readonly taskRects: readonly TopologyNodeRect[];
  readonly handoffTargetRects: readonly TopologyNodeRect[];
  readonly workspaceLayouts: readonly TopologyGroupLayout[];
  readonly edgePaths: readonly TopologyCanvasEdgePath[];
  readonly autoFolded: boolean;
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
  const visibleEdges = filterTopologyEdgesByHistoryToggle(payload.edges, options.showHistory30d);
  const allThreads = payload.threads ?? [];
  const allTasks = payload.tasks ?? [];
  const allHandoffTargets = payload.handoffTargets ?? [];
  const expandedThreads = allThreads.filter((thr) => thr.isExpanded);
  const expandedTasks = allTasks.filter((t) => t.isExpanded);

  const autoFolded =
    Boolean(payload.autoFolded) ||
    expandedThreads.length > BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_THREADS ||
    expandedTasks.length > BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_TASKS ||
    visibleEdges.length > BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_EDGES;

  const useFourColumn = !autoFolded && expandedTasks.length > 0;
  const padX = 18;
  const topY = 44;

  let totalWidth: number;
  let tier0X: number;
  let tier0W: number;
  let tier1X: number;
  let tier1W: number;
  let taskX = 0;
  let taskW = 0;
  let targetX: number;
  let targetW: number;
  let targetTier: 2 | 3;

  if (useFourColumn) {
    totalWidth = Math.max(1180, Math.round(options.width ?? 1280));
    const gap01 = 68;
    const gap12 = 72;
    const gap23 = 96;
    const usable = totalWidth - padX * 2 - gap01 - gap12 - gap23;
    tier0W = Math.max(180, Math.round(usable * 0.2));
    tier1W = Math.max(228, Math.round(usable * 0.28));
    taskW = Math.max(216, Math.round(usable * 0.25));
    targetW = Math.max(220, usable - tier0W - tier1W - taskW);
    tier0X = padX;
    tier1X = tier0X + tier0W + gap01;
    taskX = tier1X + tier1W + gap12;
    targetX = taskX + taskW + gap23;
    targetTier = 3;
  } else {
    totalWidth = Math.max(920, Math.round(options.width ?? 1040));
    const gap01 = 100;
    const gap12 = 176;
    const usable = totalWidth - padX * 2 - gap01 - gap12;
    tier0W = Math.max(196, Math.round(usable * 0.26));
    tier1W = Math.max(224, Math.round(usable * 0.34));
    targetW = Math.max(236, usable - tier0W - tier1W);
    tier0X = padX;
    tier1X = tier0X + tier0W + gap01;
    targetX = tier1X + tier1W + gap12;
    targetTier = 2;
  }

  const rectByKey = new Map<string, TopologyNodeRect>();
  const ownerBotKeyByNodeKey = new Map<string, string>();
  const memberRects: TopologyNodeRect[] = [];
  const triggerRects: TopologyNodeRect[] = [];
  const botRects: TopologyNodeRect[] = [];
  const threadRects: TopologyNodeRect[] = [];
  const taskRects: TopologyNodeRect[] = [];
  const handoffTargetRects: TopologyNodeRect[] = [];
  const workspaceLayouts: TopologyGroupLayout[] = [];

  for (const thr of allThreads) {
    ownerBotKeyByNodeKey.set(thr.nodeKey, `bot:${thr.botId}`);
  }
  for (const task of allTasks) {
    ownerBotKeyByNodeKey.set(task.nodeKey, `bot:${task.ownerBotId}`);
  }
  for (const bot of payload.bots) {
    for (const s of bot.threadSummaries ?? []) {
      ownerBotKeyByNodeKey.set(`thread:${s.threadId}`, bot.nodeKey);
    }
    for (const s of bot.extraThreads ?? []) {
      ownerBotKeyByNodeKey.set(`thread:${s.threadId}`, bot.nodeKey);
    }
  }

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
      height: 64,
    };
    triggerRects.push(rect);
    rectByKey.set(rect.nodeKey, rect);
    y0 += rect.height + 12;
  }

  // Tier 1: Bots (and nested expanded first-class Thread nodes)
  const expandedThreadsByBot = new Map<string, BotGraphTopologyThreadNode[]>();
  if (!autoFolded) {
    for (const thr of expandedThreads) {
      const list = expandedThreadsByBot.get(thr.botId) ?? [];
      list.push(thr);
      expandedThreadsByBot.set(thr.botId, list);
    }
  }

  let y1 = topY;
  const threadRowH = 44;
  const threadRowGap = 6;
  for (const bot of payload.bots) {
    const botFirstClassThreads = expandedThreadsByBot.get(bot.botId) ?? [];
    const shouldExpandFirstClass =
      !autoFolded &&
      botFirstClassThreads.length > 0 &&
      (useFourColumn || Boolean(options.expandedBotKeys?.has(bot.nodeKey)));

    const visibleThreads = bot.threadSummaries ?? [];
    const extraThreads = bot.extraThreads ?? [];
    const totalThreads = Math.max(
      bot.activeThreadCount ?? 0,
      visibleThreads.length + extraThreads.length,
    );
    const overflowCount = Math.max(0, totalThreads - visibleThreads.length);
    const legacyExpanded =
      !shouldExpandFirstClass &&
      Boolean(options.expandedBotKeys?.has(bot.nodeKey)) &&
      visibleThreads.length > 0;

    let height: number = BOT_GRAPH_TOPOLOGY_BOT_CARD_COLLAPSED_HEIGHT;
    if (shouldExpandFirstClass) {
      const foldedExtra = Math.max(
        0,
        allThreads.filter((t) => t.botId === bot.botId && !t.isExpanded).length,
      );
      height =
        BOT_GRAPH_TOPOLOGY_BOT_CARD_COLLAPSED_HEIGHT +
        10 +
        botFirstClassThreads.length * (threadRowH + threadRowGap) +
        (foldedExtra > 0 ? 28 : 4);
    } else if (legacyExpanded) {
      height =
        BOT_GRAPH_TOPOLOGY_BOT_CARD_COLLAPSED_HEIGHT +
        10 +
        visibleThreads.length * 44 +
        (overflowCount > 0 ? 30 : 0);
    }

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

    if (shouldExpandFirstClass) {
      let thrY = y1 + BOT_GRAPH_TOPOLOGY_BOT_CARD_COLLAPSED_HEIGHT + 4;
      for (const thr of botFirstClassThreads) {
        const thrRect: TopologyNodeRect = {
          nodeKey: thr.nodeKey,
          tier: 1,
          x: tier1X + 10,
          y: thrY,
          width: tier1W - 20,
          height: threadRowH,
        };
        threadRects.push(thrRect);
        rectByKey.set(thrRect.nodeKey, thrRect);
        thrY += threadRowH + threadRowGap;
      }
    }

    y1 += rect.height + 16;
  }

  // Tier 2 (4-column mode only): First-class Task nodes aligned near owning Thread/Bot
  let yTask = topY;
  if (useFourColumn) {
    const taskCardH = 58;
    const taskGap = 10;
    const orderedTasks = [...expandedTasks].sort((a, b) => {
      const aAnchor =
        (a.threadId ? rectByKey.get(`thread:${a.threadId}`)?.y : undefined) ??
        rectByKey.get(`bot:${a.ownerBotId}`)?.y ??
        0;
      const bAnchor =
        (b.threadId ? rectByKey.get(`thread:${b.threadId}`)?.y : undefined) ??
        rectByKey.get(`bot:${b.ownerBotId}`)?.y ??
        0;
      if (aAnchor !== bAnchor) return aAnchor - bAnchor;
      return a.taskId.localeCompare(b.taskId);
    });
    for (const task of orderedTasks) {
      const anchorRect =
        (task.threadId ? rectByKey.get(`thread:${task.threadId}`) : undefined) ??
        rectByKey.get(`bot:${task.ownerBotId}`);
      const desiredY = anchorRect ? anchorRect.y : yTask;
      const nextY = Math.max(yTask, desiredY);
      const tRect: TopologyNodeRect = {
        nodeKey: task.nodeKey,
        tier: 2,
        x: taskX,
        y: nextY,
        width: taskW,
        height: taskCardH,
      };
      taskRects.push(tRect);
      rectByKey.set(tRect.nodeKey, tRect);
      yTask = nextY + taskCardH + taskGap;
    }
  }

  // Outbound Target Column (tier 2 in 3-col mode, tier 3 in 4-col mode): Workspace Groups + Handoff Targets
  let yTarget = topY;
  const wsHeaderH = 44;
  const agentRowH = 46;
  const agentGap = 8;
  const archivedFooterH = 30;
  for (const ws of payload.workspaceGroups) {
    const agentRects: TopologyNodeRect[] = [];
    let innerY = yTarget + wsHeaderH;
    for (const ag of ws.activeAgents) {
      const agRect: TopologyNodeRect = {
        nodeKey: ag.nodeKey,
        tier: targetTier,
        x: targetX + 10,
        y: innerY,
        width: targetW - 20,
        height: agentRowH,
      };
      agentRects.push(agRect);
      rectByKey.set(agRect.nodeKey, agRect);
      innerY += agentRowH + agentGap;
    }
    if (ws.archivedCount > 0) {
      innerY += archivedFooterH;
    }
    const groupHeight = Math.max(66, innerY - yTarget + 10);
    const wsGroupRect: TopologyNodeRect = {
      nodeKey: ws.nodeKey,
      tier: targetTier,
      x: targetX,
      y: yTarget,
      width: targetW,
      height: groupHeight,
    };
    rectByKey.set(ws.nodeKey, wsGroupRect);
    workspaceLayouts.push({
      workspaceGroup: ws,
      x: targetX,
      y: yTarget,
      width: targetW,
      height: groupHeight,
      agentRects,
    });
    yTarget += groupHeight + 16;
  }

  for (const ht of allHandoffTargets) {
    const htRect: TopologyNodeRect = {
      nodeKey: ht.nodeKey,
      tier: targetTier,
      x: targetX,
      y: yTarget,
      width: targetW,
      height: 54,
    };
    handoffTargetRects.push(htRect);
    rectByKey.set(htRect.nodeKey, htRect);
    yTarget += htRect.height + 12;
  }

  // Edges (with clean anchor fallback from folded thread/task nodes to owning bot card)
  const resolveRectWithFallback = (nodeKey: string): TopologyNodeRect | undefined => {
    const direct = rectByKey.get(nodeKey);
    if (direct) return direct;
    const ownerBotKey = ownerBotKeyByNodeKey.get(nodeKey);
    if (ownerBotKey) {
      return rectByKey.get(ownerBotKey);
    }
    return undefined;
  };

  const aggregatedEdges = aggregateFoldedTopologyEdges(
    visibleEdges,
    (nodeKey) => resolveRectWithFallback(nodeKey)?.nodeKey,
  );

  const edgePaths: TopologyCanvasEdgePath[] = [];

  // Deterministic spread offset when multiple primaryKind edges share (fromNodeKey, toNodeKey, layer)
  const parallelGroupCounts = new Map<string, number>();
  const parallelGroupSeen = new Map<string, number>();
  for (const edge of aggregatedEdges) {
    const layer =
      edge.layer === "history_30d" || edge.kind === "bot_bot_history_30d"
        ? "history_30d"
        : "active";
    const groupKey = `${edge.fromNodeKey}->${edge.toNodeKey}:${layer}`;
    parallelGroupCounts.set(groupKey, (parallelGroupCounts.get(groupKey) ?? 0) + 1);
  }

  const getAnchorY = (rect: TopologyNodeRect): number =>
    rect.tier === 1 && rect.nodeKey.startsWith("bot:")
      ? rect.y + Math.min(rect.height / 2, BOT_GRAPH_TOPOLOGY_BOT_CARD_COLLAPSED_HEIGHT / 2)
      : rect.y + rect.height / 2;

  for (const edge of aggregatedEdges) {
    const fromRect = rectByKey.get(edge.fromNodeKey);
    const toRect = rectByKey.get(edge.toNodeKey);
    if (!fromRect || !toRect || fromRect.nodeKey === toRect.nodeKey) continue;

    const isDashed = edge.layer === "history_30d" || edge.kind === "bot_bot_history_30d";
    const layerKey = isDashed ? "history_30d" : "active";
    const pairKey = `${edge.fromNodeKey}->${edge.toNodeKey}:${layerKey}`;
    const groupTotal = parallelGroupCounts.get(pairKey) ?? 1;
    const groupIndex = parallelGroupSeen.get(pairKey) ?? 0;
    parallelGroupSeen.set(pairKey, groupIndex + 1);
    const kindSpreadOffset = groupTotal > 1 ? (groupIndex - (groupTotal - 1) / 2) * 18 : 0;
    const isSameTierArc =
      fromRect.tier === toRect.tier ||
      edge.kind === "bot_bot_active" ||
      edge.kind === "bot_bot_history_30d";

    if (isSameTierArc) {
      const startX = fromRect.x + fromRect.width;
      const startY = getAnchorY(fromRect) + (isDashed ? 10 : -10) + kindSpreadOffset * 0.4;
      const endX = toRect.x + toRect.width;
      const endY = getAnchorY(toRect) + (isDashed ? 10 : -10) + kindSpreadOffset * 0.4;
      const vertDist = Math.abs(endY - startY);
      const laneOffset =
        Math.min(86, 40 + vertDist * 0.2) + (isDashed ? 22 : 0) + Math.abs(kindSpreadOffset);
      const ctrlX = Math.max(startX, endX) + laneOffset;
      const d = `M ${startX} ${startY} C ${ctrlX} ${startY}, ${ctrlX} ${endY}, ${endX} ${endY}`;
      const midX = 0.125 * startX + 0.75 * ctrlX + 0.125 * endX;
      const midY = (startY + endY) / 2 + (isDashed ? 12 : -12);
      edgePaths.push({
        edge,
        sourceEdges: edge.sourceEdges,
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

    const forward = fromRect.x < toRect.x;
    const startX = forward ? fromRect.x + fromRect.width : fromRect.x;
    const startY = getAnchorY(fromRect) + kindSpreadOffset * 0.45;
    const endX = forward ? toRect.x : toRect.x + toRect.width;
    const endY = getAnchorY(toRect) + kindSpreadOffset * 0.45;
    const dx = Math.abs(endX - startX);
    const dir = forward ? 1 : -1;
    let c1x = startX + dir * Math.max(36, dx * 0.45);
    let c2x = endX - dir * Math.max(36, dx * 0.45);
    let midX = (startX + endX) / 2;
    let midY = (startY + endY) / 2 + kindSpreadOffset;
    if (toRect.tier === targetTier && forward) {
      c1x = startX + Math.max(54, dx * 0.56);
      c2x = endX - Math.max(32, dx * 0.28);
      midX = startX + (endX - startX) * 0.78;
      midY = startY + (endY - startY) * 0.78 + kindSpreadOffset * 0.6;
    }
    const d = `M ${startX} ${startY} C ${c1x} ${startY}, ${c2x} ${endY}, ${endX} ${endY}`;
    edgePaths.push({
      edge,
      sourceEdges: edge.sourceEdges,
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

  const maxY = Math.max(y0, y1, yTask, yTarget, topY + 120);
  const tierHeaders: Array<{ tier: 0 | 1 | 2 | 3; x: number; width: number }> = useFourColumn
    ? [
        { tier: 0, x: tier0X, width: tier0W },
        { tier: 1, x: tier1X, width: tier1W },
        { tier: 2, x: taskX, width: taskW },
        { tier: 3, x: targetX, width: targetW },
      ]
    : [
        { tier: 0, x: tier0X, width: tier0W },
        { tier: 1, x: tier1X, width: tier1W },
        { tier: 2, x: targetX, width: targetW },
      ];

  return {
    width: totalWidth,
    height: maxY + 24,
    tierHeaders,
    memberRects,
    triggerRects,
    botRects,
    threadRects,
    taskRects,
    handoffTargetRects,
    workspaceLayouts,
    edgePaths,
    autoFolded,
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

export interface TaskFlowRootBlockLayout {
  readonly rootTaskId: string;
  readonly rootTask: BotGraphTaskFlowNode | null;
  readonly y: number;
  readonly headerHeight: number;
  readonly height: number;
  readonly columnCount: number;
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
  readonly rootBlocks?: readonly TaskFlowRootBlockLayout[];
}

function buildTaskFlowEdgePath(
  edge: BotGraphTaskFlowEdge,
  fromRect: TaskFlowNodeRect,
  toRect: TaskFlowNodeRect,
): TaskFlowEdgePath {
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
    return {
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
    };
  }

  const sx = fromRect.x + fromRect.width / 2;
  const sy = fromRect.y < toRect.y ? fromRect.y + fromRect.height : fromRect.y;
  const ex = toRect.x + toRect.width / 2;
  const ey = fromRect.y < toRect.y ? toRect.y : toRect.y + toRect.height;
  const ctrlX = Math.max(sx, ex) + 32;
  return {
    edge,
    d: `M ${sx} ${sy} C ${ctrlX} ${sy}, ${ctrlX} ${ey}, ${ex} ${ey}`,
    startX: sx,
    startY: sy,
    endX: ex,
    endY: ey,
    midX: 0.125 * sx + 0.75 * ctrlX + 0.125 * ex,
    midY: (sy + ey) / 2,
    arrowPoints: buildArrowPoints(ex, ey, ctrlX, ey),
    isDashed,
  };
}

export function computeTaskFlowCanvasLayout(
  payload: BotGraphTaskFlowPayload,
  options: { mode: BotGraphTaskFlowLayoutMode },
): TaskFlowCanvasLayout {
  const mode = options.mode;
  const cardW = 272;
  const cardH = 124;
  const colGap = 56;
  const rowGap = 14;
  const lanePadY = 10;
  const topPad = 18;
  const laneHeaderWidth = mode === "swimlane" ? 168 : 20;
  const startX = laneHeaderWidth + 24;

  const isMultiRoot = Boolean(payload.rootGroups && payload.rootGroups.length > 1);
  const groups: BotGraphTaskFlowRootGroup[] = isMultiRoot
    ? payload.rootGroups!
    : [
        {
          rootTaskId: payload.rootTaskId,
          rootTask: payload.rootTask,
          tasks: payload.tasks,
          lanes: payload.lanes,
          edges: payload.edges,
        },
      ];

  const blockHeaderH = isMultiRoot ? 44 : 0;
  const blockGap = isMultiRoot ? 24 : 0;

  let maxCol = 0;
  const nodeRects: TaskFlowNodeRect[] = [];
  const swimlanes: TaskFlowSwimlaneBand[] = [];
  const edgePaths: TaskFlowEdgePath[] = [];
  const rootBlocks: TaskFlowRootBlockLayout[] = [];
  const rectByTaskId = new Map<string, TaskFlowNodeRect>();

  let curY = topPad;
  for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
    const group = groups[gIdx]!;
    const blockStartY = curY;
    let groupMaxCol = 0;
    for (const task of group.tasks) {
      if (task.columnIndex > groupMaxCol) {
        groupMaxCol = task.columnIndex;
      }
      if (task.columnIndex > maxCol) {
        maxCol = task.columnIndex;
      }
    }
    const groupColumnCount = group.tasks.length > 0 ? groupMaxCol + 1 : 1;

    if (blockHeaderH > 0) {
      curY += blockHeaderH;
    }

    if (mode === "swimlane") {
      const laneTasksByIndex = new Map<number, BotGraphTaskFlowNode[]>();
      for (const t of group.tasks) {
        const list = laneTasksByIndex.get(t.laneIndex) ?? [];
        list.push(t);
        laneTasksByIndex.set(t.laneIndex, list);
      }

      for (const lane of group.lanes) {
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
        curY += laneHeight + 10;
      }
    } else {
      const ordered = [...group.tasks].sort((a, b) => a.treeRowIndex - b.treeRowIndex);
      const treeStartY = curY;
      for (let idx = 0; idx < ordered.length; idx += 1) {
        const task = ordered[idx]!;
        const x = startX + task.columnIndex * (cardW + colGap);
        const y = treeStartY + idx * (cardH + rowGap);
        const rect: TaskFlowNodeRect = { node: task, x, y, width: cardW, height: cardH };
        nodeRects.push(rect);
        rectByTaskId.set(task.taskId, rect);
        curY = Math.max(curY, y + cardH + rowGap);
      }
      if (ordered.length === 0) {
        curY += 120;
      }
    }

    for (const edge of group.edges) {
      const fromRect = rectByTaskId.get(edge.fromTaskId);
      const toRect = rectByTaskId.get(edge.toTaskId);
      if (!fromRect || !toRect) continue;
      edgePaths.push(buildTaskFlowEdgePath(edge, fromRect, toRect));
    }

    rootBlocks.push({
      rootTaskId: group.rootTaskId,
      rootTask: group.rootTask,
      y: blockStartY,
      headerHeight: blockHeaderH,
      height: Math.max(blockHeaderH, curY - blockStartY),
      columnCount: groupColumnCount,
    });

    if (gIdx < groups.length - 1) {
      curY += blockGap;
    }
  }

  for (const edge of payload.crossRootEdges ?? []) {
    const fromRect = rectByTaskId.get(edge.fromTaskId);
    const toRect = rectByTaskId.get(edge.toTaskId);
    if (!fromRect || !toRect) continue;
    edgePaths.push(buildTaskFlowEdgePath(edge, fromRect, toRect));
  }

  const columnCount = payload.tasks.length > 0 ? maxCol + 1 : 1;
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
    rootBlocks,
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

export {
  BOT_GRAPH_ARCHETYPE_COLLAB_EDGE_KINDS,
  DEFAULT_CHAIN_TRACE_MAX_DEPTH,
  DEFAULT_CHAIN_TRACE_MAX_NODES,
  inferOrgArchetype,
  isBotToBotCollabEdgeKind,
  isStructuredCoordinatorCandidate,
  traceConnectedChain,
  type BotGraphArchetypeBotInput,
  type BotGraphArchetypeCollabEdgeKind,
  type BotGraphArchetypeEdgeInput,
  type BotGraphArchetypeInferenceResult,
  type BotGraphArchetypeNodeResolver,
  type BotGraphArchetypeTaskOwnerInput,
  type BotGraphArchetypeThreadOwnerInput,
  type BotGraphChainEdgeInput,
  type BotGraphChainNodeInput,
  type BotGraphChainTraceInput,
  type BotGraphChainTraceResult,
  type BotGraphOrgArchetype,
} from "./bot-graph-archetype.js";
export {
  OFFICE_GROUP_BY_OPTIONS,
  OFFICE_MAX_PRIVATE_ROOMS_PER_ROW,
  OFFICE_MAX_VISIBLE_BOTS_PER_ZONE,
  OFFICE_MAX_VISIBLE_SUBAGENTS_PER_ROOM,
  OFFICE_PROJECTION_DEFAULTS,
  computeOfficeLayout,
  type OfficeBotAvatarInput,
  type OfficeBotInput,
  type OfficeCorridorRect,
  type OfficeDeskKind,
  type OfficeDeskSlot,
  type OfficeDoorwaySegment,
  type OfficeGroupBy,
  type OfficeGroupByMetadata,
  type OfficeLayoutInput,
  type OfficeLayoutResult,
  type OfficeLayoutTotals,
  type OfficePartitionSegment,
  type OfficePresenceInput,
  type OfficeRect,
  type OfficeRoomKind,
  type OfficeRoomLayout,
  type OfficeSubagentInput,
  type OfficeViewBox,
  type OfficeWallSide,
  type OfficeWorkspaceGroupInput,
  type OfficeZoneKind,
  type OfficeZoneSummary,
} from "./bot-office-layout.js";
