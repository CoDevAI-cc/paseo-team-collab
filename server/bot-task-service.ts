import crypto from "node:crypto";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import {
  BOT_TASK_DRIFT_IDLE_GRACE_MS,
  BOT_TASK_DRIFT_RUNNING_GRACE_MS,
  BOT_TASK_MAX_TREE_DEPTH,
  BOT_TASK_PROGRESS_MAX_TREE_ROWS,
  BOT_TASK_RECONCILE_DEFAULT_GRACE_MINUTES,
  BOT_TASK_RECONCILE_MAX_LOOKBACK_MS,
  BOT_TASK_RECONCILE_MAX_TASKS_PER_MESSAGE,
  BOT_TASK_RECONCILE_MAX_THREADS_PER_BOT_PER_TICK,
  BotTaskIdSchema,
  DECISION_PROXY_LIMITS,
  DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  MAX_BOT_DELEGATION_DEPTH,
  TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
  TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  canBotDelegateToTarget,
  canMemberViewBot,
  compactBotTaskFailureReason,
  compareBotTasksBySortMode,
  compareChildTasksStable,
  computeScheduleNextRunAt,
  computeSupersededFailedLinkIndices,
  computeTaskProgress,
  computeThreadAutoArchiveAt,
  countBotTaskPendingPermissions,
  deduplicateBotTaskCompletedItems,
  deriveBotTaskExecutorKind,
  deriveBotTaskThreadLifecycleState,
  deriveConciseDelegationTitle,
  formatAcceptanceCriteriaForPrompt,
  formatActiveBotTasksPromptBlock,
  hasBotTaskPendingPermission,
  isBotTaskActiveStatus,
  isBotTaskLinkActiveRuntimeStatus,
  isBotTaskLinkFailureRuntimeStatus,
  isBotTaskLinkTerminalRuntimeStatus,
  isBotTaskTerminalStatus,
  isBotThreadPlaceholderTitle,
  isBotWithinQuietHours,
  isDelegationTimeoutOutcome,
  isInternalBotAgentRecord,
  isManagedBotMetadata,
  isProjectAllowedByGuardrails,
  markSupersededFailedDelegationRuns,
  normalizeDelegationTitle,
  parseAttachedBotRolesMetadata,
  parseWorkspaceDispatchedBotMetadata,
  pickLaterIsoTimestamp,
  resolveBotDefaultAttachmentRole,
  resolveBotThreadKind,
  resolveEffectiveTaskAutoArchiveHours,
  resolveExecLinkTimestampMs,
  type BotDefinition,
  type BotDelegationIntent,
  type BotDelegationRecord,
  type BotDelegationTargetRejectionCode,
  type BotReviewVerdict,
  type BotTaskAcceptanceCriterionInput,
  type BotTaskChangeEvent,
  type BotTaskCompletedItem,
  type BotTaskDelegationRun,
  type BotTaskDeliverable,
  type BotTaskDeliverableInput,
  type BotTaskDetail,
  type BotTaskDriftReason,
  type BotTaskDriftState,
  type BotTaskEvent,
  type BotTaskEventKind,
  type BotTaskExecutionLinkSummary,
  type BotTaskIconKey,
  type BotTaskLink,
  type BotTaskLinkKind,
  type BotTaskLinkRelation,
  type BotTaskLinkRuntimeStatus,
  type BotTaskLingeringAgent,
  type BotTaskLingeringProtectedReason,
  type BotTaskListCounts,
  type BotTaskListDirection,
  type BotTaskPriority,
  type BotTaskProgress,
  type BotTaskRecord,
  type BotTaskRequesterKind,
  type BotTaskStatus,
  type BotTaskThreadBrief,
  type BotTaskTimelineCardAction,
  type BotTaskTimelineCardData,
  type BotTaskUnmetDependency,
  type BotThreadArchivedReason,
  type BotThreadSummary,
  type ComputeTaskProgressNodeInput,
  type SidebarBotCatalogEntry,
  type WorkspaceBotParticipantBrief,
  type WorkspaceBotSummaryBrief,
  type WorkspaceDispatchedBotMetadata,
  type WorkspaceDispatchedBotSource,
} from "../shared/contracts.js";
import {
  extractRemoteRepoIdentity,
  isPlaceholderPrUrl,
  matchesWorkspaceGitRemote,
  parseCanonicalPrUrl,
  type CanonicalPrUrl,
} from "../shared/forge-links.js";
export { isPlaceholderPrUrl };
import type { TriagePermissionSummary } from "../shared/permission-view.js";
import { parseWorkspaceOwnerMetadata, type TeamMemberProfile } from "../shared/settings.js";
import {
  BotMemoryStore,
  DELEGATION_TASK_SETTLED_TERMINAL_REASON,
  type BotDispatchRecord,
  type BotTaskDbRow,
  type SettledStaleDelegationEntry,
} from "./bot-memory.js";
import { BotStore } from "./bot-store.js";
import {
  authorizeBotTaskListAllScope,
  canMemberViewBotRecord as canMemberViewBotRecordShared,
  canMemberWriteBot as canMemberWriteBotShared,
  resolveAuthorizedTaskListAllOwnerBotIds,
  resolveMemberTeams as resolveMemberTeamsShared,
} from "./bot-task-auth.js";
import { HostSnapshotService, toLiveAgentMeta } from "./host-snapshot-service.js";
import {
  createPrActivityProber,
  createPrStateProber,
  type PrActivityEventKind,
  type PrActivityProbeFn,
  type PrActivityProbeResult,
  type PrMergeProbeResult,
  type PrStateProbeFn,
} from "./pr-state-prober.js";
import { PR_WATCH_FINGERPRINT_PREFIX } from "./delivery-gate.js";
import { buildCanonicalRpcCacheKey } from "./rpc-read-cache.js";
import type { UsageLedger } from "./usage-ledger.js";

export function generateBotTaskId(): string {
  return `tsk_${crypto.randomBytes(8).toString("hex")}`;
}

export const BOT_TASK_DELEGATION_ORPHAN_AUTO_DONE_MS = 60 * 60 * 1000;

const ORPHAN_DELEGATION_LIVE_MAP_REFRESH_AFTER_AWAIT_MS = 5_000;

const PR_URL_CANDIDATE_RE = /https?:\/\/[^\s<>()[\]{}"'`\u3000-\u303f\uff00-\uffef]+/gi;

export type CallerTaskResolution =
  | "explicit_parent"
  | "explicit_task_parent"
  | "reuse_target_task"
  | "matched_current_turn"
  | "matched_single_active"
  | "auto_backfilled_empty"
  | "auto_backfilled_ambiguous";

export type DelegationTaskRefErrorCode = BotDelegationTargetRejectionCode | "permission_denied";

export class DelegationTaskRefError extends Error {
  readonly errorCode: DelegationTaskRefErrorCode;
  readonly currentDepth?: number;
  readonly delegationChain?: string[];

  constructor(
    message: string,
    errorCode: DelegationTaskRefErrorCode,
    currentDepth?: number,
    delegationChain?: string[],
  ) {
    super(message);
    this.name = "DelegationTaskRefError";
    this.errorCode = errorCode;
    this.currentDepth = currentDepth;
    this.delegationChain = delegationChain;
  }
}

export type BotTaskToolListScope = "thread" | "mine" | "related" | "all";

export interface ListTasksForBotToolParams {
  bot: BotDefinition;
  statuses?: readonly BotTaskStatus[];
  includeClosed?: boolean;
  scope?: BotTaskToolListScope;
  threadId?: string | null;
  callerThreadId?: string | null;
  callerAgentId?: string | null;
  limit?: number;
  paseo?: PaseoApi | null;
}

export interface ListTasksForBotToolResult {
  tasks: BotTaskRecord[];
  scope: BotTaskToolListScope;
  threadId: string | null;
}

const BOT_TASK_ROW_STATUS_ORDER: Readonly<Record<BotTaskStatus, number>> = {
  in_progress: 0,
  blocked: 1,
  waiting: 2,
  pending: 3,
  done: 4,
  cancelled: 5,
};

const BOT_TASK_ROW_PRIORITY_ORDER: Readonly<Record<BotTaskPriority, number>> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

function compareBotTaskDbRows(a: BotTaskDbRow, b: BotTaskDbRow): number {
  const stDiff = BOT_TASK_ROW_STATUS_ORDER[a.status] - BOT_TASK_ROW_STATUS_ORDER[b.status];
  if (stDiff !== 0) return stDiff;
  const prioDiff =
    BOT_TASK_ROW_PRIORITY_ORDER[a.priority] - BOT_TASK_ROW_PRIORITY_ORDER[b.priority];
  if (prioDiff !== 0) return prioDiff;
  const updDiff = b.updatedAt.localeCompare(a.updatedAt);
  if (updDiff !== 0) return updDiff;
  return b.createdAt.localeCompare(a.createdAt);
}

function isDelegationActiveStatus(status: BotDelegationRecord["status"]): boolean {
  return status === "running" || status === "waiting_permission" || status === "needs_input";
}

function pickLatestSettledDelegation(
  runs: readonly BotDelegationRecord[],
): BotDelegationRecord | null {
  let latest: BotDelegationRecord | null = null;
  let latestTs = -Infinity;
  for (const run of runs) {
    if (run.status !== "completed" && run.status !== "failed" && run.status !== "canceled") {
      continue;
    }
    const rawTs = run.completedAt?.trim() || run.updatedAt?.trim() || run.createdAt?.trim() || "";
    const parsed = rawTs ? Date.parse(rawTs) : NaN;
    const ts = Number.isFinite(parsed) ? parsed : 0;
    if (latest === null || ts >= latestTs) {
      latest = run;
      latestTs = ts;
    }
  }
  return latest;
}

function collectCoveredDispatchAgentIds(
  links: ReadonlyArray<Pick<BotTaskLink, "kind" | "relation" | "targetId">>,
  dispatchById: ReadonlyMap<string, Pick<BotDispatchRecord, "targetAgentId">>,
): Set<string> {
  const covered = new Set<string>();
  for (const link of links) {
    if (link.kind !== "dispatch") continue;
    if (link.relation !== "executes" && link.relation !== "delegates") continue;
    const targetAgentId = dispatchById.get(link.targetId)?.targetAgentId?.trim();
    if (targetAgentId) {
      covered.add(targetAgentId);
    }
  }
  return covered;
}

export interface CachedTreeProgressEntry {
  rows: BotTaskDbRow[];
  rawById: Map<string, BotTaskDbRow>;
  truncated: boolean;
  parentIdSet: Set<string>;
  nodes: ComputeTaskProgressNodeInput[];
  doneCompletedAtByTaskId: Map<string, string>;
  failedByTaskId: Map<string, boolean>;
}

interface HydratedTaskCacheEntry {
  direction: BotTaskListDirection;
  unattachedLegacy: boolean;
  record: BotTaskRecord;
}

interface TaskHydrationContext {
  treeProgressCache: Map<string, CachedTreeProgressEntry>;
  botById: Map<string, BotDefinition>;
  botNameById: Map<string, string>;
  memberNameById: Map<string, string>;
  threadsByBotId: Map<string, BotThreadSummary[]>;
  threadById: Map<string, BotThreadSummary | null>;
  managedAgentIdsByBot: Map<string, Set<string>>;
  parentRowCache: Map<string, BotTaskDbRow | null>;
  scheduleNextRunCache: Map<string, string | null>;
  dispatchById: Map<string, BotDispatchRecord>;
  delegationById: Map<string, BotDelegationRecord>;
  missingDispatchIds: Set<string>;
  missingDelegationIds: Set<string>;
  latestDispatchByAgent: Map<string, BotDispatchRecord>;
  latestDelegationByAgent: Map<string, BotDelegationRecord>;
  missingDispatchAgentIds: Set<string>;
  missingDelegationAgentIds: Set<string>;
  hydratedById: Map<string, HydratedTaskCacheEntry>;
}

const DEFAULT_TASK_COUNTS_CACHE_TTL_MS = 2_000;
const MAX_TASK_COUNTS_CACHE_ENTRIES = 128;

const DEFAULT_CALLER_THREAD_TITLES = new Set([
  "general",
  "primary",
  "main",
  "default",
  "new thread",
  "新线程",
  "新对话",
]);

type PaseoApi =
  | PluginHookContext["paseo"]
  | {
      agents?: {
        list?: (input?: unknown) => Promise<unknown>;
        ref?: (agentId: string) => unknown;
      };
      workspaces?: {
        ref?: (workspaceId: string) =>
          | {
              refresh?: () => Promise<{
                id?: string;
                projectId?: string | null;
                projectName?: string | null;
                projectDisplayName?: string | null;
                workspaceDirectory?: string | null;
                projectRootPath?: string | null;
                cwd?: string | null;
                metadata?: unknown;
              } | null>;
              current?: () => {
                id?: string;
                projectId?: string | null;
                projectName?: string | null;
                projectDisplayName?: string | null;
                workspaceDirectory?: string | null;
                projectRootPath?: string | null;
                cwd?: string | null;
                metadata?: unknown;
              } | null;
              setMetadata?: (meta: Record<string, unknown>) => Promise<unknown>;
            }
          | null
          | undefined;
      };
    };

export interface LiveAgentMeta {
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

export interface IdleReconcileTaskItem {
  readonly taskId: string;
  readonly title: string;
  readonly driftState: "pending_confirm" | "needs_review";
  readonly lastTerminalAt: string;
  readonly terminalFingerprint: string;
  readonly linkSummaries: readonly string[];
}

export interface IdleReconcileBatch {
  readonly bot: BotDefinition;
  readonly targetThreadId: string;
  readonly tasks: readonly IdleReconcileTaskItem[];
}

type SubscriberEntry = {
  push: (event: BotTaskChangeEvent) => void;
  botId?: string;
};

export type TaskDispatchSender = (params: {
  botId: string;
  threadId?: string | null;
  actorMemberId: string;
  message: string;
  paseo?: unknown;
  forceNewThread?: boolean;
  allowArchivedFallback?: boolean;
  fallbackThreadTitle?: string;
}) => Promise<{ ok: boolean; threadId: string; agentId: string }>;

export type TaskThreadReopener = (params: {
  threadIds: readonly string[];
  expectedBotId?: string;
  allowedReasons: readonly BotThreadArchivedReason[];
  mode: "explicit" | "system";
  probeOnly?: boolean;
  skipProbe?: boolean;
  paseo?: PaseoApi | null;
}) => Promise<{
  reopenedThreadIds: string[];
  reopenedBotIds: string[];
  paseoArchivedThreadIds: string[];
}>;

function parseValidBotTaskId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = BotTaskIdSchema.safeParse(trimmed);
  return parsed.success ? parsed.data : null;
}

export function pickTaskIdFromMetaAndLabels(metadata: unknown, labels: unknown): string | null {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const parsedMeta = parseValidBotTaskId(
      (metadata as Record<string, unknown>)[TEAM_COLLAB_TASK_ID_META_KEY],
    );
    if (parsedMeta) {
      return parsedMeta;
    }
  }
  if (labels && typeof labels === "object" && !Array.isArray(labels)) {
    const labelRec = labels as Record<string, unknown>;
    const parsedExact = parseValidBotTaskId(labelRec[TEAM_COLLAB_TASK_ID_META_KEY]);
    if (parsedExact) {
      return parsedExact;
    }
    for (const [rawKey, rawVal] of Object.entries(labelRec)) {
      const normalizedKey = rawKey
        .trim()
        .replace(/^["']+|["']+$/g, "")
        .trim();
      if (normalizedKey === TEAM_COLLAB_TASK_ID_META_KEY) {
        const parsedQuoted = parseValidBotTaskId(rawVal);
        if (parsedQuoted) {
          return parsedQuoted;
        }
      }
    }
  }
  return null;
}

function buildCompactSummarySnippet(raw: string | null | undefined): string | null {
  const clean = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length > 240 ? `${clean.slice(0, 239)}…` : clean;
}

const READONLY_OR_SUBAGENT_ROLE_KEYS = new Set([
  "role",
  "paseo.role",
  "team-collab.role",
  "agent.role",
  "subagent.role",
  "paseo.agent-role",
]);

const READONLY_OR_SUBAGENT_ROLES = new Set([
  "review",
  "reviewer",
  "code-reviewer",
  "code_reviewer",
  "readonly",
  "read-only",
  "read_only",
  "audit",
  "auditor",
  "subagent",
  "qa",
  "verifier",
  "qa-verifier",
  "critic",
  "spec-critic",
  "scout",
  "research",
  "researcher",
]);

const READONLY_OR_SUBAGENT_FLAG_KEYS = new Set([
  "readonly",
  "read-only",
  "read_only",
  "subagent",
  "issubagent",
  "paseo.readonly",
  "paseo.subagent",
  "team-collab.readonly",
]);

const READONLY_OR_SUBAGENT_TITLE_EN_RE =
  /\b(code[- ]?review(?:er)?|read[- ]?only|audit|spec[- ]?critic|qa[- ]?verif(?:y|ier)|subagent)\b/i;
const READONLY_OR_SUBAGENT_TITLE_ZH_RE = /(?:只读|独立)?复审|代码审查|只读审[查核]|子代理/;

function isSubagentOrReadOnlyReviewDerivative(params: {
  agent: {
    title?: string | null;
    metadata?: Record<string, unknown> | null;
    labels?: Record<string, unknown> | null;
  };
  fallbackLabels: Record<string, unknown> | null;
  parentThread: BotThreadSummary | null;
  hasParentAgentTask: boolean;
}): boolean {
  if (!params.parentThread && params.hasParentAgentTask) {
    return true;
  }
  const sources = [params.agent.labels, params.fallbackLabels, params.agent.metadata];
  for (const source of sources) {
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      continue;
    }
    for (const [rawKey, rawVal] of Object.entries(source)) {
      const normalizedKey = rawKey
        .trim()
        .replace(/^["']+|["']+$/g, "")
        .toLowerCase();
      if (READONLY_OR_SUBAGENT_ROLE_KEYS.has(normalizedKey) && typeof rawVal === "string") {
        if (READONLY_OR_SUBAGENT_ROLES.has(rawVal.trim().toLowerCase())) {
          return true;
        }
      }
      if (READONLY_OR_SUBAGENT_FLAG_KEYS.has(normalizedKey)) {
        if (
          rawVal === true ||
          (typeof rawVal === "string" && rawVal.trim().toLowerCase() === "true")
        ) {
          return true;
        }
      }
    }
  }
  const title = params.agent.title?.trim() || "";
  if (
    title &&
    (READONLY_OR_SUBAGENT_TITLE_EN_RE.test(title) || READONLY_OR_SUBAGENT_TITLE_ZH_RE.test(title))
  ) {
    return true;
  }
  return false;
}

function matchesRemoteUrlsConservatively(
  prUrl: string | CanonicalPrUrl,
  remoteUrls: readonly string[] | null | undefined,
): boolean {
  if (!Array.isArray(remoteUrls) || remoteUrls.length === 0) return true;
  if (!remoteUrls.some((remoteUrl) => extractRemoteRepoIdentity(remoteUrl) !== null)) {
    return true;
  }
  const parsedPr = typeof prUrl === "string" ? parseCanonicalPrUrl(prUrl) : prUrl;
  if (!parsedPr) return true;
  return matchesWorkspaceGitRemote(parsedPr, remoteUrls);
}

function isIgnorableHookPlaceholderPrDeliverable(deliverable: BotTaskDeliverable): boolean {
  if (typeof deliverable.createdBy !== "string" || !deliverable.createdBy.startsWith("hook:")) {
    return false;
  }
  return isPlaceholderPrUrl(deliverable.ref);
}

export function extractCanonicalPrUrlsFromTexts(
  texts: readonly (string | null | undefined)[],
): CanonicalPrUrl[] {
  const byKey = new Map<string, CanonicalPrUrl>();
  for (const raw of texts) {
    if (!raw) continue;
    for (const match of raw.matchAll(PR_URL_CANDIDATE_RE)) {
      const cleaned = match[0].replace(/[.,;:!?]+$/, "");
      const parsed = parseCanonicalPrUrl(cleaned);
      if (
        !parsed ||
        (parsed.forgeKind !== "github" && parsed.forgeKind !== "gitea") ||
        isPlaceholderPrUrl(parsed.canonicalWebUrl)
      ) {
        continue;
      }
      if (!byKey.has(parsed.canonicalKey)) {
        byKey.set(parsed.canonicalKey, parsed);
      }
    }
  }
  return Array.from(byKey.values());
}

function collectTaskCanonicalPrs(
  deliverables: readonly BotTaskDeliverable[],
): Map<string, CanonicalPrUrl> {
  const byKey = new Map<string, CanonicalPrUrl>();
  for (const deliverable of deliverables) {
    if (deliverable.kind !== "pr") continue;
    const parsed = parseCanonicalPrUrl(deliverable.ref);
    if (
      !parsed ||
      (parsed.forgeKind !== "github" && parsed.forgeKind !== "gitea") ||
      isPlaceholderPrUrl(parsed.canonicalWebUrl)
    ) {
      continue;
    }
    if (!byKey.has(parsed.canonicalKey)) {
      byKey.set(parsed.canonicalKey, parsed);
    }
  }
  return byKey;
}

function formatPrDeliverablesAddSnippet(prs: readonly CanonicalPrUrl[]): string {
  return JSON.stringify(
    prs.slice(0, 5).map((pr) => ({
      kind: "pr",
      label: `${pr.repoPath}#${pr.number}`,
      ref: pr.canonicalWebUrl,
    })),
  );
}

function isLiveAgentMetaActive(live: LiveAgentMeta | undefined | null): boolean {
  if (!live || live.archivedAt || live.status === "closed") {
    return false;
  }
  return (
    live.status === "running" ||
    live.status === "initializing" ||
    live.waitingOn > 0 ||
    live.localWaitingOn > 0 ||
    live.pendingPermissions > 0
  );
}

function classifyPrDeliverablesForReconcile(deliverables: readonly BotTaskDeliverable[]): {
  canonicalPrs: CanonicalPrUrl[];
  hasUnverifiable: boolean;
} {
  const canonicalByKey = new Map<string, CanonicalPrUrl>();
  let hasUnverifiable = false;
  let hasUnsupportedForge = false;
  for (const deliverable of deliverables) {
    if (deliverable.kind !== "pr") {
      continue;
    }
    const parsed = parseCanonicalPrUrl(deliverable.ref);
    if (parsed !== null) {
      if (parsed.forgeKind !== "github" && parsed.forgeKind !== "gitea") {
        hasUnsupportedForge = true;
      } else {
        canonicalByKey.set(parsed.canonicalKey, parsed);
      }
      continue;
    }
    if (isIgnorableHookPlaceholderPrDeliverable(deliverable)) {
      continue;
    }
    hasUnverifiable = true;
  }
  return {
    canonicalPrs: Array.from(canonicalByKey.values()),
    hasUnverifiable: hasUnverifiable || hasUnsupportedForge,
  };
}

function comparePrReconcileCursor(
  a: { updatedAt: string; taskId: string },
  b: { updatedAt: string; taskId: string },
): number {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt < b.updatedAt ? -1 : 1;
  }
  if (a.taskId === b.taskId) return 0;
  return a.taskId < b.taskId ? -1 : 1;
}

function compareOrphanReconcileCursor(
  a: { completedAt: string; taskId: string },
  b: { completedAt: string; taskId: string },
): number {
  if (a.completedAt !== b.completedAt) {
    return a.completedAt < b.completedAt ? -1 : 1;
  }
  if (a.taskId === b.taskId) return 0;
  return a.taskId < b.taskId ? -1 : 1;
}

export interface EnsureTaskForDispatchParams {
  bot: BotDefinition;
  dispatchId: string;
  /** Full prompt text (up to 1000 chars); `bot_dispatches.prompt_preview` is truncated to 240 chars. */
  promptPreview: string;
  requestedTitle?: string | null;
  /** Target host ID when dispatching to a remote host; stamps agent/workspace link `host_id`. */
  targetHostId?: string | null;
  paseo?: PaseoApi | null;
}

export interface EnsureTaskForDelegationParams {
  delegationId: string;
  targetBot: BotDefinition;
  taskContent?: {
    rawTask?: string | null;
    title?: string | null;
  };
  taskRef?: {
    requestedTaskId?: string | null;
    requestedParentTaskId?: string | null;
    preallocatedTaskId?: string | null;
    reuseTargetTaskId?: string | null;
  };
  callerBackfill?: {
    enabled: boolean;
    resolution?: CallerTaskResolution;
    ambiguousCandidateTaskIds?: readonly string[];
    parentDelegationCallerBotId?: string | null;
  };
  paseo?: PaseoApi | null;
}

export interface EnsureTaskForHandoffParams {
  bot: BotDefinition;
  sourceThreadId: string | null;
  handoff: {
    workspaceId: string;
    handoffId?: string | null;
    targetLabel?: string | null;
    summary: string;
  };
  requestedTaskId?: string | null;
  paseo?: PaseoApi | null;
}

export interface PrActivityWatchPrSummary {
  canonicalKey: string;
  canonicalWebUrl: string;
  activityKind: PrActivityEventKind;
  activityEvents: PrActivityEventKind[];
  digest: string;
  failedChecks: string[];
  reviewDecision: string | null;
  commentCount: number;
  reviewCount: number;
  latestActivityAt: string | null;
  summary: string;
}

export interface PrActivityWatchWakeupParams {
  bot: BotDefinition;
  task: BotTaskDbRow;
  targetThreadId: string;
  digest: string;
  fingerprint: string;
  activityEvents: PrActivityEventKind[];
  prSummaries: PrActivityWatchPrSummary[];
  prompt: string;
  paseo: PaseoApi;
  nowMs: number;
  nowIso: string;
}

export type PrActivityWatchWakeupOutcome =
  | { status: "woken"; runId?: string }
  | {
      status:
        | "skipped_quiet_hours"
        | "blocked_paused"
        | "blocked_budget"
        | "blocked_rate_limit"
        | "skipped_duplicate"
        | "failed";
      reason?: string;
    };

export type PrActivityWatchHandler = (
  params: PrActivityWatchWakeupParams,
) => Promise<PrActivityWatchWakeupOutcome>;

function buildPrActivityWatchPrompt(params: {
  taskId: string;
  taskTitle: string;
  prSummaries: PrActivityWatchPrSummary[];
}): string {
  const lines = [
    "[PR Activity Watch]",
    `Task ${params.taskId}: ${params.taskTitle} (status=waiting)`,
    "Detected new actionable activity on linked open pull request(s):",
    ...params.prSummaries.map((pr) => {
      const tags = pr.activityEvents.join(",");
      const extras: string[] = [];
      if (pr.failedChecks.length > 0) {
        extras.push(`failedChecks=[${pr.failedChecks.join(", ")}]`);
      }
      if (pr.reviewDecision) {
        extras.push(`reviewDecision=${pr.reviewDecision}`);
      }
      if (pr.commentCount > 0 || pr.reviewCount > 0) {
        extras.push(`comments=${pr.commentCount} reviews=${pr.reviewCount}`);
      }
      if (pr.latestActivityAt) {
        extras.push(`latestAt=${pr.latestActivityAt}`);
      }
      const extraText = extras.length > 0 ? ` | ${extras.join(" | ")}` : "";
      return `- [${tags}] ${pr.canonicalWebUrl}${extraText}`;
    }),
    "",
    "Hard constraints:",
    "- For routine review comments or code fixes, cite exact `file:line` references in your reply.",
    "- Escalate open design disagreements and any merge approval request to a human reviewer/owner.",
    "- Never auto-approve or auto-merge any PR.",
    "- After handling or escalating, update the task with bot_task_update if its status or blocker changed.",
  ];
  return lines.join("\n");
}

function computeCombinedPrWatchDigest(prSummaries: readonly PrActivityWatchPrSummary[]): string {
  const sorted = [...prSummaries].sort((a, b) => {
    if (a.canonicalKey === b.canonicalKey) return 0;
    return a.canonicalKey < b.canonicalKey ? -1 : 1;
  });
  if (sorted.length === 1) {
    return sorted[0]!.digest;
  }
  const payload = sorted.map((item) => `${item.canonicalKey}:${item.digest}`).join("|");
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export class BotTaskService {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly getHostId: () => string;
  private readonly getRosterMembers: () => ReadonlyArray<
    Pick<TeamMemberProfile, "id" | "teams"> & { name?: string | null }
  >;
  private readonly getPaseo?: () => PaseoApi | null | undefined;
  private readonly getHostTaskAutoArchiveHours?: () => number;
  private readonly getRemoteUrlsForCwd?: (cwd: string) => Promise<string[]>;
  private readonly getPrActivityWatchEnabled?: () => boolean;
  private readonly excludeDataDir?: string;
  private readonly defaultPrStateProber: PrStateProbeFn;
  private readonly defaultPrActivityProber: PrActivityProbeFn;
  private usageLedger: UsageLedger | null = null;
  private dispatchSender: TaskDispatchSender | null = null;
  private threadReopener: TaskThreadReopener | null = null;
  private prActivityWatchHandler: PrActivityWatchHandler | null = null;

  private readonly hostSnapshotService: HostSnapshotService;
  private readonly taskCountsCache = new Map<
    string,
    { counts: BotTaskListCounts; cachedAtMs: number; expiresAtMs: number }
  >();
  private readonly taskCountsInFlight = new Map<
    string,
    { invalidationGen: number; writeGen: number; promise: Promise<BotTaskListCounts> }
  >();
  private taskCountsInvalidationGen = 0;
  private prReconcileCursor: { updatedAt: string; taskId: string } | null = null;
  private orphanDelegationReconcileCursor: { completedAt: string; taskId: string } | null = null;
  private orphanBackfillReconcileCursor: { latestCompletedAt: string; taskId: string } | null =
    null;
  private readonly terminalAtByTargetId = new Map<string, string>();
  private readonly pendingPluginDispatchWorkspaces = new Map<string, number>();
  private readonly subscribers = new Set<SubscriberEntry>();
  private onTaskChange: ((event: BotTaskChangeEvent) => void) | null = null;
  private botTaskTurnMutatedHook: ((agentId: string, taskId: string) => void) | null = null;
  private delegationTaskTransitionHook:
    | ((params: {
        task: BotTaskRecord;
        previousStatus: BotTaskStatus;
        actorKind: "bot" | "member";
        actorId: string;
        paseo?: PaseoApi | null;
      }) => Promise<void> | void)
    | null = null;
  private revision = 0;

  constructor(deps: {
    botStore: BotStore;
    memoryStore: BotMemoryStore;
    getHostId: () => string;
    getRosterMembers: () => ReadonlyArray<
      Pick<TeamMemberProfile, "id" | "teams"> & { name?: string | null }
    >;
    getPaseo?: () => PaseoApi | null | undefined;
    getHostTaskAutoArchiveHours?: () => number;
    getRemoteUrlsForCwd?: (cwd: string) => Promise<string[]>;
    getPrActivityWatchEnabled?: () => boolean;
    prStateProber?: PrStateProbeFn | null;
    prActivityProber?: PrActivityProbeFn | null;
    excludeDataDir?: string;
    hostSnapshotService?: HostSnapshotService;
  }) {
    this.botStore = deps.botStore;
    this.memoryStore = deps.memoryStore;
    this.getHostId = deps.getHostId;
    this.getRosterMembers = deps.getRosterMembers;
    this.getPaseo = deps.getPaseo;
    this.getHostTaskAutoArchiveHours = deps.getHostTaskAutoArchiveHours;
    this.getRemoteUrlsForCwd = deps.getRemoteUrlsForCwd;
    this.getPrActivityWatchEnabled = deps.getPrActivityWatchEnabled;
    this.excludeDataDir = deps.excludeDataDir;
    this.hostSnapshotService = deps.hostSnapshotService ?? new HostSnapshotService();
    this.defaultPrStateProber =
      deps.prStateProber ?? createPrStateProber({ excludeDataDir: this.excludeDataDir });
    this.defaultPrActivityProber =
      deps.prActivityProber ?? createPrActivityProber({ excludeDataDir: this.excludeDataDir });
  }

  setUsageLedger(usageLedger: UsageLedger | null): void {
    this.usageLedger = usageLedger;
  }

  setDispatchSender(sender: TaskDispatchSender): void {
    this.dispatchSender = sender;
  }

  setThreadReopener(reopener: TaskThreadReopener | null): void {
    this.threadReopener = reopener;
  }

  setPrActivityWatchHandler(handler: PrActivityWatchHandler | null): void {
    this.prActivityWatchHandler = handler;
  }

  setDelegationTaskTransitionHook(
    hook:
      | ((params: {
          task: BotTaskRecord;
          previousStatus: BotTaskStatus;
          actorKind: "bot" | "member";
          actorId: string;
          paseo?: PaseoApi | null;
        }) => Promise<void> | void)
      | null,
  ): void {
    this.delegationTaskTransitionHook = hook;
  }

  private async notifyDelegationTaskTransitionIfNeeded(params: {
    task: BotTaskRecord;
    previousStatus: BotTaskStatus;
    statusChanged: boolean;
    actorKind: "bot" | "member";
    actorId: string;
    paseo?: PaseoApi | null;
  }): Promise<void> {
    if (
      !params.statusChanged ||
      (params.task.status !== "waiting" &&
        params.task.status !== "blocked" &&
        params.task.status !== "done")
    ) {
      return;
    }
    try {
      await this.delegationTaskTransitionHook?.({
        task: params.task,
        previousStatus: params.previousStatus,
        actorKind: params.actorKind,
        actorId: params.actorId,
        paseo: params.paseo,
      });
    } catch (err) {
      console.warn(
        `[TeamCollab] Delegation task milestone hook failed (taskId=${params.task.taskId}, status=${params.task.status}):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private getEffectiveHostTaskAutoArchiveHours(): number {
    const raw = this.getHostTaskAutoArchiveHours?.();
    return typeof raw === "number" && Number.isFinite(raw)
      ? Math.max(0, Math.min(720, Math.trunc(raw)))
      : DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS;
  }

  private redactTaskEventsForViewer(
    taskId: string,
    events: readonly BotTaskEvent[],
    canViewThreadBot: (botId: string) => boolean,
  ): BotTaskEvent[] {
    if (events.length === 0) return [];
    const linkedThreadPattern = /^(Linked thread:)([^\s,;]+)/;
    const updatedThreadPattern = /\b(thread -> )([^\s,;]+)/g;
    const referencedIds = new Set<string>();
    for (const ev of events) {
      if (ev.eventKind === "linked") {
        const match = linkedThreadPattern.exec(ev.summary);
        const tid = match?.[2];
        if (tid && tid !== "none") {
          referencedIds.add(tid);
        }
      } else if (ev.summary.startsWith("Updated task: ")) {
        for (const match of ev.summary.matchAll(updatedThreadPattern)) {
          const tid = match[2];
          if (tid && tid !== "none") {
            referencedIds.add(tid);
          }
        }
      }
    }
    if (referencedIds.size === 0) {
      return [...events];
    }
    const threadsById = this.memoryStore.getThreadsByIds(Array.from(referencedIds));
    const linkBotByThreadId = new Map<string, string>();
    for (const link of this.memoryStore.listTaskLinksForTasks([taskId]).get(taskId) ?? []) {
      if (link.kind === "thread" && link.targetBotId) {
        linkBotByThreadId.set(link.targetId.trim(), link.targetBotId);
      }
    }
    const isThreadIdVisible = (tid: string): boolean => {
      const thr = threadsById.get(tid);
      if (thr) {
        return canViewThreadBot(thr.botId);
      }
      const linkedBotId = linkBotByThreadId.get(tid);
      return Boolean(linkedBotId) && canViewThreadBot(linkedBotId!);
    };
    return events.map((ev) => {
      let nextSummary = ev.summary;
      if (ev.eventKind === "linked") {
        nextSummary = ev.summary.replace(linkedThreadPattern, (full, prefix: string, tid: string) =>
          tid === "none" || isThreadIdVisible(tid) ? full : `${prefix}[hidden]`,
        );
      } else if (ev.summary.startsWith("Updated task: ")) {
        nextSummary = ev.summary.replace(
          updatedThreadPattern,
          (full, prefix: string, tid: string) =>
            tid === "none" || isThreadIdVisible(tid) ? full : `${prefix}[hidden]`,
        );
      }
      return nextSummary === ev.summary ? ev : { ...ev, summary: nextSummary };
    });
  }

  private resolveThreadBriefsForTasks(params: {
    rows: readonly BotTaskDbRow[];
    linksMap: ReadonlyMap<string, readonly BotTaskLink[]>;
    canViewThreadBot: (botId: string) => boolean;
    threadsById?: ReadonlyMap<string, BotThreadSummary>;
    botById?: ReadonlyMap<string, BotDefinition>;
  }): Map<
    string,
    { sourceThread: BotTaskThreadBrief | null; linkedThreads: BotTaskThreadBrief[] }
  > {
    const out = new Map<
      string,
      { sourceThread: BotTaskThreadBrief | null; linkedThreads: BotTaskThreadBrief[] }
    >();
    const allThreadIds = new Set<string>();
    for (const row of params.rows) {
      const srcId = row.sourceThreadId?.trim();
      if (srcId) {
        allThreadIds.add(srcId);
      }
      const links = params.linksMap.get(row.taskId) ?? [];
      for (const link of links) {
        if (link.kind === "thread" && link.targetId.trim()) {
          allThreadIds.add(link.targetId.trim());
        }
      }
    }
    if (allThreadIds.size === 0) {
      return out;
    }

    const threadIdList = Array.from(allThreadIds);
    const threadsById = params.threadsById ?? this.memoryStore.getThreadsByIds(threadIdList);
    const closures = this.memoryStore.queryThreadTaskClosures(threadIdList);
    const botById = params.botById ?? new Map(this.botStore.listBots().map((b) => [b.id, b]));
    const hostDefaultHours = this.getEffectiveHostTaskAutoArchiveHours();

    const buildBrief = (
      thread: BotThreadSummary,
      relation: "source" | "link",
    ): BotTaskThreadBrief => {
      const closure = closures.get(thread.threadId);
      const allTasksTerminal = Boolean(closure?.allTasksTerminal);
      const lifecycleState = deriveBotTaskThreadLifecycleState({
        thread,
        allTasksTerminal,
      });
      const bot = botById.get(thread.botId);
      const cooldownHours = resolveEffectiveTaskAutoArchiveHours(bot?.guardrails, hostDefaultHours);
      const cooldownBaseAt = allTasksTerminal
        ? pickLaterIsoTimestamp(closure?.lastTaskActivityAt, thread.lastActivityAt)
        : null;
      const autoArchiveAt =
        lifecycleState === "ready_to_archive"
          ? computeThreadAutoArchiveAt(cooldownBaseAt, cooldownHours)
          : null;
      return {
        threadId: thread.threadId,
        botId: thread.botId,
        title: thread.title,
        kind: resolveBotThreadKind(thread),
        isPrimary: thread.isPrimary,
        pinned: Boolean(thread.pinnedAt),
        lifecycleState,
        archivedAt: thread.archivedAt ?? null,
        archivedReason: thread.archivedReason ?? null,
        autoArchiveAt,
        relation,
      };
    };

    for (const row of params.rows) {
      let sourceThread: BotTaskThreadBrief | null = null;
      const byThreadId = new Map<string, BotTaskThreadBrief>();

      const srcId = row.sourceThreadId?.trim();
      if (srcId) {
        const src = threadsById.get(srcId);
        if (src && params.canViewThreadBot(src.botId)) {
          const brief = buildBrief(src, "source");
          sourceThread = brief;
          byThreadId.set(brief.threadId, brief);
        }
      }
      const links = params.linksMap.get(row.taskId) ?? [];
      for (const link of links) {
        if (link.kind !== "thread") continue;
        const tid = link.targetId.trim();
        if (!tid || byThreadId.has(tid)) continue;
        const thr = threadsById.get(tid);
        if (!thr || !params.canViewThreadBot(thr.botId)) continue;
        byThreadId.set(tid, buildBrief(thr, "link"));
      }
      out.set(row.taskId, {
        sourceThread,
        linkedThreads: Array.from(byThreadId.values()),
      });
    }
    return out;
  }

  private makeMemberThreadBotViewer(
    actorMemberId?: string | null,
    preloadedBotById?: ReadonlyMap<string, BotDefinition>,
  ): (botId: string) => boolean {
    const botById = preloadedBotById ?? new Map(this.botStore.listBots().map((b) => [b.id, b]));
    const tombstones = this.memoryStore.listBotTombstones();
    const actor = actorMemberId ?? null;
    const actorTeams = this.resolveMemberTeams(actor);
    return (botId: string) => {
      const bot = botById.get(botId);
      if (bot) {
        return canMemberViewBot(bot, actor, actorTeams);
      }
      const tombstone = tombstones.get(botId);
      if (!tombstone) {
        return false;
      }
      return canMemberViewBot(
        {
          scope: tombstone.scope,
          ownerMemberId: tombstone.ownerMemberId,
          teamSlug: tombstone.teamSlug,
          maintainerMemberIds: tombstone.maintainerMemberIds,
        },
        actor,
        actorTeams,
      );
    };
  }

  private makeBotThreadBotViewer(callerBot: BotDefinition): (botId: string) => boolean {
    const botById = new Map(this.botStore.listBots().map((b) => [b.id, b]));
    return (botId: string) => {
      const target = botById.get(botId);
      if (!target) {
        return false;
      }
      return this.canBotAccessTargetBot(callerBot, target);
    };
  }

  createMemberThreadBotViewerForGraph(actorMemberId?: string | null): (botId: string) => boolean {
    return this.makeMemberThreadBotViewer(actorMemberId);
  }

  private async validateSourceThreadBindingBeforeWrite(params: {
    threadId: string;
    expectedBotId: string;
    isTaskActive: boolean;
    paseo?: PaseoApi | null;
  }): Promise<{ thread: BotThreadSummary; needsReopen: boolean }> {
    const cleanId = params.threadId.trim();
    const thread = this.memoryStore.getThread(cleanId);
    if (!thread) {
      throw new Error(`Thread '${cleanId}' not found.`);
    }
    if (thread.botId !== params.expectedBotId) {
      throw new Error(
        `Thread '${cleanId}' belongs to bot '${thread.botId}', not '${params.expectedBotId}'.`,
      );
    }
    if (thread.archivedReason === "paseo_archived") {
      throw new Error(
        `Cannot bind task to thread '${cleanId}' because its underlying Paseo agent was archived; open a new thread instead.`,
      );
    }
    const needsReopen = Boolean(params.isTaskActive && thread.archivedAt);
    if (needsReopen && this.threadReopener) {
      await this.threadReopener({
        threadIds: [thread.threadId],
        expectedBotId: params.expectedBotId,
        allowedReasons: ["tasks_completed", "user", "auto_stale"],
        mode: "explicit",
        probeOnly: true,
        paseo: params.paseo,
      });
    }
    return { thread: this.memoryStore.getThread(thread.threadId) ?? thread, needsReopen };
  }

  private async resolveBestEffortThreadBindingBeforeWrite(params: {
    thread: BotThreadSummary;
    expectedBotId: string;
    isTaskActive: boolean;
    paseo?: PaseoApi | null;
  }): Promise<{ thread: BotThreadSummary; needsReopen: boolean } | null> {
    if (
      params.thread.botId !== params.expectedBotId ||
      params.thread.archivedReason === "paseo_archived"
    ) {
      return null;
    }
    try {
      const bindRes = await this.validateSourceThreadBindingBeforeWrite({
        threadId: params.thread.threadId,
        expectedBotId: params.expectedBotId,
        isTaskActive: params.isTaskActive,
        paseo: params.paseo,
      });
      if (
        bindRes.thread.botId !== params.expectedBotId ||
        bindRes.thread.archivedReason === "paseo_archived"
      ) {
        return null;
      }
      return bindRes;
    } catch (err) {
      console.warn(
        `[TeamCollab] Best-effort source thread binding skipped (threadId=${params.thread.threadId}, botId=${params.expectedBotId}):`,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  private async resolveImplicitSourceThreadByAgentId(params: {
    sourceAgentId?: string | null;
    expectedBotId: string;
    isTaskActive: boolean;
    paseo?: PaseoApi | null;
  }): Promise<{ thread: BotThreadSummary; needsReopen: boolean } | null> {
    const cleanAgentId = params.sourceAgentId?.trim();
    if (!cleanAgentId) return null;
    const candidate = this.memoryStore.getUniqueThreadByAgentId(cleanAgentId);
    if (!candidate) return null;
    return this.resolveBestEffortThreadBindingBeforeWrite({
      thread: candidate,
      expectedBotId: params.expectedBotId,
      isTaskActive: params.isTaskActive,
      paseo: params.paseo,
    });
  }

  private async validateThreadLinkBeforeWrite(params: {
    threadId: string;
    isTaskActive: boolean;
    actorMemberId?: string | null;
    callerBot?: BotDefinition | null;
    paseo?: PaseoApi | null;
  }): Promise<{ thread: BotThreadSummary; needsReopen: boolean }> {
    const cleanId = params.threadId.trim();
    const thread = this.memoryStore.getThread(cleanId);
    if (!thread) {
      throw new Error(`Thread '${cleanId}' not found.`);
    }
    const threadBot = this.botStore.getBot(thread.botId);
    if (!threadBot) {
      throw new Error(
        `Permission denied: owning bot '${thread.botId}' for thread '${cleanId}' not found.`,
      );
    }
    if (params.callerBot) {
      if (!this.canBotAccessTargetBot(params.callerBot, threadBot)) {
        throw new Error(
          `Permission denied: bot '${params.callerBot.id}' cannot link thread '${cleanId}' owned by '${thread.botId}'.`,
        );
      }
    } else {
      const actor = params.actorMemberId?.trim() ?? "";
      const actorTeams = this.resolveMemberTeams(actor);
      if (
        !actor ||
        !canMemberViewBot(threadBot, actor, actorTeams) ||
        !this.canMemberWriteBot(threadBot, actor)
      ) {
        throw new Error(
          `Permission denied: cannot link thread '${cleanId}' owned by bot '${thread.botId}'.`,
        );
      }
    }
    if (params.isTaskActive && thread.archivedReason === "paseo_archived") {
      throw new Error(
        `Cannot link active task to thread '${cleanId}' because its underlying Paseo agent was archived; open a new thread instead.`,
      );
    }
    const needsReopen = Boolean(params.isTaskActive && thread.archivedAt);
    if (needsReopen && this.threadReopener) {
      await this.threadReopener({
        threadIds: [thread.threadId],
        expectedBotId: thread.botId,
        allowedReasons: ["tasks_completed", "user", "auto_stale"],
        mode: "explicit",
        probeOnly: true,
        paseo: params.paseo,
      });
    }
    return { thread: this.memoryStore.getThread(thread.threadId) ?? thread, needsReopen };
  }

  private async commitExplicitThreadReopenAfterWrite(params: {
    threadId: string;
    expectedBotId: string;
    paseo?: PaseoApi | null;
  }): Promise<string[]> {
    if (!this.threadReopener) {
      return [];
    }
    const res = await this.threadReopener({
      threadIds: [params.threadId],
      expectedBotId: params.expectedBotId,
      allowedReasons: ["tasks_completed", "user", "auto_stale"],
      mode: "explicit",
      skipProbe: true,
      paseo: params.paseo,
    });
    return res.reopenedBotIds;
  }

  private async commitBestEffortThreadReopenAfterWrite(params: {
    threadId: string;
    expectedBotId: string;
    paseo?: PaseoApi | null;
  }): Promise<string[]> {
    try {
      return await this.commitExplicitThreadReopenAfterWrite(params);
    } catch (err) {
      console.warn(
        `[TeamCollab] Best-effort thread reopen after task write failed (threadId=${params.threadId}, botId=${params.expectedBotId}):`,
        err instanceof Error ? err.message : String(err),
      );
      return [];
    }
  }

  private async reopenTasksCompletedThreadsForTaskTree(
    taskIds: readonly string[],
    paseo?: PaseoApi | null,
  ): Promise<string[]> {
    if (!this.threadReopener || taskIds.length === 0) {
      return [];
    }
    const allIds = new Set<string>();
    for (const rawId of taskIds) {
      const id = rawId.trim();
      if (!id) continue;
      allIds.add(id);
      for (const ancId of this.memoryStore.listAncestorTaskIds(id, BOT_TASK_MAX_TREE_DEPTH)) {
        allIds.add(ancId);
      }
    }
    if (allIds.size === 0) {
      return [];
    }
    const linkedThreadIds = this.memoryStore.findThreadIdsLinkedToTasks(Array.from(allIds));
    if (linkedThreadIds.length === 0) {
      return [];
    }
    const threadsById = this.memoryStore.getThreadsByIds(linkedThreadIds);
    const eligibleThreadIds = linkedThreadIds.filter((tid) => {
      const thr = threadsById.get(tid);
      return Boolean(thr?.archivedAt && thr.archivedReason === "tasks_completed");
    });
    if (eligibleThreadIds.length === 0) {
      return [];
    }
    // System-level consistency reopen: never block ancestor reopen on child actor permissions.
    const res = await this.threadReopener({
      threadIds: eligibleThreadIds,
      allowedReasons: ["tasks_completed"],
      mode: "system",
      paseo,
    });
    return res.reopenedBotIds;
  }

  setOnTaskChange(cb: ((event: BotTaskChangeEvent) => void) | null): void {
    this.onTaskChange = cb;
  }

  setBotTaskTurnMutatedHook(cb: ((agentId: string, taskId: string) => void) | null): void {
    this.botTaskTurnMutatedHook = cb;
  }

  /**
   * Lists active tasks strictly owned by `ownerBotId` and linked to `threadId`
   * (via `source_thread_id` or `bot_task_links(kind='thread')`).
   * Enforces owner filtering after merging so other bots' task IDs can never leak.
   */
  listActiveTasksForBotThread(ownerBotId: string, threadId: string): BotTaskDbRow[] {
    const cleanBotId = ownerBotId.trim();
    const cleanThreadId = threadId.trim();
    if (!cleanBotId || !cleanThreadId) return [];
    const bySource = this.memoryStore.listTasks({
      ownerBotIds: [cleanBotId],
      sourceThreadId: cleanThreadId,
      includeClosed: false,
      limit: 200,
    }).rows;
    const linkedIds = this.memoryStore.findTaskIdsByLink("thread", cleanThreadId);
    const byLink = linkedIds.length > 0 ? this.memoryStore.getTasksByIds(linkedIds) : [];
    const merged = new Map<string, BotTaskDbRow>();
    for (const row of bySource) {
      if (row.ownerBotId === cleanBotId && isBotTaskActiveStatus(row.status)) {
        merged.set(row.taskId, row);
      }
    }
    for (const row of byLink) {
      if (row.ownerBotId === cleanBotId && isBotTaskActiveStatus(row.status)) {
        merged.set(row.taskId, row);
      }
    }
    return Array.from(merged.values()).sort((a, b) => {
      const upd = b.updatedAt.localeCompare(a.updatedAt);
      if (upd !== 0) return upd;
      const crt = b.createdAt.localeCompare(a.createdAt);
      if (crt !== 0) return crt;
      return a.taskId.localeCompare(b.taskId);
    });
  }

  /**
   * Read-only lookup for a recent (<= 60s) matching delegation task so retries without
   * `taskId` can reuse the existing row downstream of `bot_busy` without duplicating tasks.
   */
  findRecentDuplicateDelegationTask(params: {
    effectiveParentTaskId: string | null;
    targetBotId: string;
    normalizedTaskSummary: string;
    intent: BotDelegationIntent;
    nowMs?: number;
  }): BotTaskDbRow | null {
    const cleanTargetBotId = params.targetBotId.trim();
    const cleanSummary = params.normalizedTaskSummary.trim();
    if (!cleanTargetBotId || !cleanSummary) return null;
    const cleanParentId = params.effectiveParentTaskId?.trim() || null;
    const cutoffMs = (params.nowMs ?? Date.now()) - 60_000;

    const candidates = cleanParentId
      ? this.memoryStore
          .listChildTasks(cleanParentId)
          .filter((row) => row.ownerBotId === cleanTargetBotId)
      : this.memoryStore
          .listTasks({ ownerBotIds: [cleanTargetBotId], includeClosed: true, limit: 50 })
          .rows.filter((row) => row.parentTaskId === null);

    if (candidates.length === 0) return null;
    const delegationsByTask = this.memoryStore.listDelegationsByTaskIds(
      candidates.map((row) => row.taskId),
    );
    let bestRow: BotTaskDbRow | null = null;
    let bestCreatedMs = -1;
    for (const row of candidates) {
      const dels = delegationsByTask.get(row.taskId) ?? [];
      for (const del of dels) {
        if (del.botId !== cleanTargetBotId) continue;
        if ((del.intent ?? "task") !== params.intent) continue;
        const delSummary = del.taskSummary.replace(/\s+/g, " ").trim().toLowerCase();
        if (delSummary !== cleanSummary) continue;
        const createdMs = Date.parse(del.createdAt);
        if (!Number.isFinite(createdMs) || createdMs < cutoffMs) continue;
        if (createdMs >= bestCreatedMs) {
          bestCreatedMs = createdMs;
          bestRow = row;
        }
      }
    }
    return bestRow;
  }

  beginPluginDispatchCreate(workspaceId: string): void {
    const key = workspaceId.trim();
    if (!key) return;
    this.pendingPluginDispatchWorkspaces.set(
      key,
      (this.pendingPluginDispatchWorkspaces.get(key) ?? 0) + 1,
    );
  }

  endPluginDispatchCreate(workspaceId: string): void {
    const key = workspaceId.trim();
    if (!key) return;
    const prev = this.pendingPluginDispatchWorkspaces.get(key) ?? 0;
    if (prev <= 1) {
      this.pendingPluginDispatchWorkspaces.delete(key);
    } else {
      this.pendingPluginDispatchWorkspaces.set(key, prev - 1);
    }
  }

  assertBotCanBindTask(callerBot: BotDefinition, taskId: string): void {
    const found = this.memoryStore.getTask(taskId.trim());
    if (!found) {
      throw new Error(`Task '${taskId}' not found.`);
    }
    this.assertBotCanMutateTask(callerBot, found);
  }

  validateDelegationTaskRefs(params: {
    callerBot?: BotDefinition | null;
    actorMemberId?: string | null;
    targetBotId?: string | null;
    requestedTaskId?: string | null;
    requestedParentTaskId?: string | null;
    callerCurrentDepth?: number;
    callerCurrentChain?: readonly string[];
    actorTeams?: readonly string[];
    isCallerInDelegationThread?: boolean;
  }): {
    spawnsChild: boolean;
    existingTaskId: string | null;
    nextDepth?: number;
    nextChain?: string[];
  } {
    const cleanTaskId = params.requestedTaskId?.trim() || null;
    const cleanParentId = params.requestedParentTaskId?.trim() || null;
    const cleanTargetBotId = params.targetBotId?.trim() || null;
    let spawnsChild = false;
    let existingTaskId: string | null = null;

    if (cleanTaskId) {
      const found = this.memoryStore.getTask(cleanTaskId);
      if (!found) {
        throw new Error(`Task '${params.requestedTaskId}' not found.`);
      }
      existingTaskId = found.taskId;
      spawnsChild = Boolean(
        cleanTargetBotId && found.ownerBotId !== cleanTargetBotId && !cleanParentId,
      );
      if (spawnsChild) {
        if (params.callerBot) {
          if (!this.canBotViewTask(params.callerBot, found)) {
            throw new Error(`Permission denied: cannot access task '${params.requestedTaskId}'.`);
          }
        } else if (!this.isTaskVisibleToMember(found, params.actorMemberId)) {
          throw new Error(`Permission denied: cannot access task '${params.requestedTaskId}'.`);
        }
        if (this.memoryStore.getTaskDepth(found.taskId) >= BOT_TASK_MAX_TREE_DEPTH) {
          throw new Error(`Task tree depth exceeds maximum of ${BOT_TASK_MAX_TREE_DEPTH}`);
        }
      } else if (params.callerBot) {
        this.assertBotCanMutateTask(params.callerBot, found);
      } else {
        const actor = params.actorMemberId?.trim() || "";
        const foundBot = this.botStore.getBot(found.ownerBotId);
        if (!actor || !foundBot || !this.canMemberWriteBot(foundBot, actor)) {
          throw new Error(
            `Permission denied: cannot modify task '${params.requestedTaskId}' owned by '${found.ownerBotId}'.`,
          );
        }
      }
    }

    if (cleanParentId) {
      const parent = this.memoryStore.getTask(cleanParentId);
      if (!parent) {
        throw new Error(`Parent task '${params.requestedParentTaskId}' not found.`);
      }
      if (params.callerBot) {
        if (!this.canBotViewTask(params.callerBot, parent)) {
          throw new Error(
            `Permission denied: cannot link parent task '${params.requestedParentTaskId}'.`,
          );
        }
      } else if (!this.isTaskVisibleToMember(parent, params.actorMemberId)) {
        throw new Error(
          `Permission denied: cannot link parent task '${params.requestedParentTaskId}'.`,
        );
      }
      if (this.memoryStore.getTaskDepth(parent.taskId) >= BOT_TASK_MAX_TREE_DEPTH) {
        throw new Error(`Task tree depth exceeds maximum of ${BOT_TASK_MAX_TREE_DEPTH}`);
      }
    }

    const effectiveParentTaskId = cleanParentId ?? (spawnsChild ? cleanTaskId : null);
    let nextDepth: number | undefined;
    let nextChain: string[] | undefined;

    if (effectiveParentTaskId && cleanTargetBotId) {
      let effectiveParentRow: BotTaskDbRow | null = null;
      const rawOwners: string[] = [];
      const visited = new Set<string>();
      let cursor: string | null = effectiveParentTaskId;
      while (cursor && visited.size <= BOT_TASK_MAX_TREE_DEPTH + 4) {
        if (visited.has(cursor)) {
          break;
        }
        visited.add(cursor);
        const row = this.memoryStore.getTask(cursor);
        if (!row) break;
        if (effectiveParentRow === null) {
          effectiveParentRow = row;
        }
        rawOwners.push(row.ownerBotId);
        cursor = row.parentTaskId?.trim() || null;
      }
      rawOwners.reverse();
      const taskOwnerChain: string[] = [];
      for (const ownerId of rawOwners) {
        if (taskOwnerChain[taskOwnerChain.length - 1] !== ownerId) {
          taskOwnerChain.push(ownerId);
        }
      }
      const taskCrossBotDepth = Math.max(0, taskOwnerChain.length - 1);

      if (params.callerBot) {
        const targetBot = this.botStore.getBot(cleanTargetBotId);
        if (targetBot) {
          const shouldMergeTaskAncestry =
            params.isCallerInDelegationThread === true ||
            !effectiveParentRow ||
            effectiveParentRow.ownerBotId === params.callerBot.id ||
            effectiveParentRow.requesterId !== `bot:${params.callerBot.id}`;
          const mergedSet = new Set<string>();
          if (shouldMergeTaskAncestry) {
            for (const id of taskOwnerChain) {
              if (id) mergedSet.add(id);
            }
          }
          for (const id of params.callerCurrentChain ?? []) {
            if (id) mergedSet.add(id);
          }
          mergedSet.add(params.callerBot.id);
          const mergedChain = Array.from(mergedSet);
          const mergedDepth = shouldMergeTaskAncestry
            ? Math.max(
                params.callerCurrentDepth ?? 0,
                taskCrossBotDepth,
                Math.max(0, mergedChain.length - 1),
              )
            : Math.max(params.callerCurrentDepth ?? 0, Math.max(0, mergedChain.length - 1));
          const check = canBotDelegateToTarget({
            callerBot: params.callerBot,
            targetBot,
            actorMemberId: params.actorMemberId ?? null,
            actorTeams: params.actorTeams ?? [],
            currentDepth: mergedDepth,
            delegationChain: mergedChain,
          });
          if (!check.ok) {
            throw new DelegationTaskRefError(
              check.reason,
              check.errorCode,
              mergedDepth,
              mergedChain,
            );
          }
          nextDepth = check.nextDepth;
          nextChain = check.nextChain;
        }
      } else {
        if (taskOwnerChain.length >= 2 && taskOwnerChain.includes(cleanTargetBotId)) {
          throw new DelegationTaskRefError(
            `Delegation cycle detected across parent task ancestry (${taskOwnerChain.join(" -> ")} -> ${cleanTargetBotId}).`,
            "cycle_detected",
            taskCrossBotDepth,
            taskOwnerChain,
          );
        }
        const hopDelta = taskOwnerChain[taskOwnerChain.length - 1] !== cleanTargetBotId ? 1 : 0;
        const projectedDepth = taskCrossBotDepth + hopDelta;
        if (projectedDepth > MAX_BOT_DELEGATION_DEPTH) {
          throw new DelegationTaskRefError(
            `Bot delegation depth ${projectedDepth} exceeds MAX_BOT_DELEGATION_DEPTH (${MAX_BOT_DELEGATION_DEPTH}).`,
            "depth_limit_exceeded",
            taskCrossBotDepth,
            taskOwnerChain,
          );
        }
      }
    }

    return {
      spawnsChild,
      existingTaskId,
      ...(nextDepth !== undefined ? { nextDepth } : {}),
      ...(nextChain !== undefined ? { nextChain } : {}),
    };
  }

  notifyDelegationUpdated(
    delegation: {
      delegationId: string;
      botId: string;
      callerBotId?: string | null;
      botAgentId: string;
      taskId?: string | null;
      status: string;
    },
    nowIso: string = new Date().toISOString(),
  ): void {
    this.invalidateLiveAgentCache();
    this.invalidateTaskCountsCache();
    if (
      delegation.status === "completed" ||
      delegation.status === "failed" ||
      delegation.status === "canceled"
    ) {
      this.terminalAtByTargetId.set(delegation.delegationId, nowIso);
      this.terminalAtByTargetId.set(delegation.botAgentId, nowIso);
      this.memoryStore.markTaskLinksTerminalAt("delegation", delegation.delegationId, nowIso);
      this.memoryStore.markTaskLinksTerminalAt("agent", delegation.botAgentId, nowIso);
    }
    const taskId =
      delegation.taskId?.trim() ||
      this.memoryStore.findTaskIdsByLink("delegation", delegation.delegationId)[0] ||
      null;
    const task = taskId ? this.memoryStore.getTask(taskId) : null;
    const botIds = [
      delegation.botId,
      ...(delegation.callerBotId ? [delegation.callerBotId] : []),
      ...(task ? [task.ownerBotId] : []),
    ];
    this.emitTaskChange({
      botIds,
      taskId,
      eventKind: taskId ? "updated" : "sync",
      updatedAt: nowIso,
    });
  }

  notifyGraphSync(params?: {
    botIds?: readonly string[];
    taskId?: string | null;
    eventKind?: BotTaskEventKind | "sync";
    updatedAt?: string;
  }): void {
    this.emitTaskChange({
      botIds: params?.botIds ?? [],
      taskId: params?.taskId ?? null,
      eventKind: params?.eventKind ?? "sync",
      updatedAt: params?.updatedAt,
    });
  }

  private notifySanitizedGraphSyncForBots(
    botIds: readonly (string | null | undefined)[],
    options?: {
      eventKind?: BotTaskEventKind | "sync";
      updatedAt?: string;
      knownBotScopes?: ReadonlyMap<string, BotDefinition["scope"]>;
    },
  ): void {
    const unique = Array.from(
      new Set(botIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean)),
    );
    const resolveScope = (id: string): BotDefinition["scope"] | null =>
      this.botStore.getBot(id)?.scope ?? options?.knownBotScopes?.get(id) ?? null;
    const allTeam = unique.length > 0 && unique.every((id) => resolveScope(id) === "team");
    // Only emit surviving team bot IDs so deleted bot IDs never leak while live team
    // subscribers still receive targeted refreshes.
    const liveTeamBotIds = allTeam
      ? unique.filter((id) => this.botStore.getBot(id)?.scope === "team")
      : [];
    this.notifyGraphSync({
      botIds: liveTeamBotIds,
      taskId: null,
      eventKind: options?.eventKind ?? "sync",
      updatedAt: options?.updatedAt,
    });
  }

  handleSettledStaleDelegations(
    settled: readonly SettledStaleDelegationEntry[],
    nowIso: string = new Date().toISOString(),
    actorId: string = "delegation-terminal-settler",
    knownBotScopes?: ReadonlyMap<string, BotDefinition["scope"]>,
  ): void {
    if (settled.length === 0) return;
    this.invalidateLiveAgentCache();
    this.invalidateTaskCountsCache();
    const involvedBotIds: string[] = [];
    for (const entry of settled) {
      involvedBotIds.push(entry.botId);
      if (entry.callerBotId) {
        involvedBotIds.push(entry.callerBotId);
      }
      const taskRow = this.memoryStore.getTask(entry.taskId);
      if (taskRow?.ownerBotId) {
        involvedBotIds.push(taskRow.ownerBotId);
      }
      try {
        this.usageLedger?.recordAuditEvent({
          category: "workspace_lifecycle",
          action: "bot.delegation.task_settled_terminal",
          riskLevel: "info",
          actorSource: "system",
          actorId,
          targetOwnerId: `bot:${entry.botId}`,
          summary: `Auto-settled stale needs_input delegation ${entry.delegationId} as canceled (task ${entry.taskId} is ${entry.taskStatus})`,
          detail: JSON.stringify({
            reason: DELEGATION_TASK_SETTLED_TERMINAL_REASON,
            delegationId: entry.delegationId,
            taskId: entry.taskId,
            taskStatus: entry.taskStatus,
            botId: entry.botId,
            callerBotId: entry.callerBotId,
            previousStatus: entry.previousStatus,
            nextStatus: entry.nextStatus,
          }),
          timestamp: nowIso,
        });
      } catch {
        // Ignore audit persistence failure
      }
    }
    this.notifySanitizedGraphSyncForBots(involvedBotIds, {
      eventKind: "sync",
      updatedAt: nowIso,
      knownBotScopes,
    });
  }

  settleStaleNeedsInputDelegationsForTask(
    taskId: string,
    options?: {
      actorKind?: "member" | "bot" | "system" | "hook";
      actorId?: string | null;
      nowIso?: string;
    },
  ): SettledStaleDelegationEntry[] {
    const nowIso = options?.nowIso?.trim() || new Date().toISOString();
    const settled = this.memoryStore.settleStaleNeedsInputDelegationsForTask(taskId, {
      ...options,
      nowIso,
    });
    if (settled.length > 0) {
      this.handleSettledStaleDelegations(
        settled,
        nowIso,
        options?.actorId ?? "delegation-terminal-settler",
      );
    }
    return settled;
  }

  settleStaleNeedsInputDelegationsForTerminalTasks(options?: {
    limit?: number;
    actorKind?: "member" | "bot" | "system" | "hook";
    actorId?: string | null;
    nowIso?: string;
  }): SettledStaleDelegationEntry[] {
    const nowIso = options?.nowIso?.trim() || new Date().toISOString();
    const settled = this.memoryStore.settleStaleNeedsInputDelegationsForTerminalTasks({
      ...options,
      nowIso,
    });
    if (settled.length > 0) {
      this.handleSettledStaleDelegations(
        settled,
        nowIso,
        options?.actorId ?? "delegation-terminal-settler",
      );
    }
    return settled;
  }

  notifyTaskUpdated(
    taskId: string,
    botId: string,
    updatedAt: string = new Date().toISOString(),
  ): void {
    const cleanTaskId = taskId.trim();
    if (!cleanTaskId) return;
    const task = this.memoryStore.getTask(cleanTaskId);
    const botIds = [botId.trim(), ...(task ? [task.ownerBotId] : [])].filter(Boolean);
    this.emitTaskChange({
      botIds,
      taskId: cleanTaskId,
      eventKind: "status_changed",
      updatedAt,
    });
  }

  notifyDecisionUpdated(
    taskId: string,
    botId: string,
    eventKind: "decision_recorded" | "decision_overridden" = "decision_recorded",
    updatedAt: string = new Date().toISOString(),
  ): void {
    const cleanTaskId = taskId.trim();
    if (!cleanTaskId) return;
    const task = this.memoryStore.getTask(cleanTaskId);
    const botIds = [botId.trim(), ...(task ? [task.ownerBotId] : [])].filter(Boolean);
    this.emitTaskChange({
      botIds,
      taskId: cleanTaskId,
      eventKind,
      updatedAt,
    });
  }

  async appendDecisionOverrideTimelineCard(params: {
    taskId: string;
    sourceThreadId: string;
    summaryOverride: string;
    paseo?: PaseoApi | null;
  }): Promise<void> {
    const raw = this.memoryStore.getTask(params.taskId.trim());
    if (!raw) return;
    const [hydrated] = this.hydrateTaskRecords({
      rows: [raw],
      liveMap: null,
      nowMs: Date.now(),
    });
    if (!hydrated) return;
    await this.appendTimelineCardSafe({
      threadId: params.sourceThreadId,
      task: hydrated,
      action: "progress_note",
      summaryOverride: params.summaryOverride,
      paseo: params.paseo,
    });
  }

  canMemberViewBotRecord(
    bot: BotDefinition | null,
    actorMemberId: string | null | undefined,
    taskRequesterId?: string | null,
  ): boolean {
    return this.assertMemberCanViewBot(bot, actorMemberId, taskRequesterId);
  }

  isTaskVisibleToMemberForGraph(row: BotTaskDbRow, actorMemberId?: string | null): boolean {
    return this.isTaskVisibleToMember(row, actorMemberId);
  }

  hydrateTasksForGraph(params: {
    rows: readonly BotTaskDbRow[];
    liveMap: Map<string, LiveAgentMeta> | null;
    nowMs: number;
    canViewTask?: (row: BotTaskDbRow) => boolean;
    canViewThreadBot?: (botId: string) => boolean;
    direction?: BotTaskListDirection;
    unattachedLegacyTaskIds?: ReadonlySet<string>;
    forceSubtreeProgress?: boolean;
    treeProgressCache?: Map<string, CachedTreeProgressEntry>;
  }): BotTaskRecord[] {
    return this.hydrateTaskRecords(params);
  }

  computeRootChoiceProgressForGraph(params: {
    rootTaskId: string;
    entryTask: BotTaskRecord;
    liveMap: Map<string, LiveAgentMeta> | null;
    canViewTask: (row: BotTaskDbRow) => boolean;
    treeProgressCache: Map<string, CachedTreeProgressEntry>;
  }): {
    progress: BotTaskProgress;
    totalTasks: number;
    activeTasks: number;
    blockedTasks: number;
  } {
    const cache = params.treeProgressCache;
    this.hydrateProgressForTree({
      rootIds: [params.rootTaskId],
      liveMap: params.liveMap,
      cache,
    });
    const entry = cache.get(params.rootTaskId);
    const progress = computeTaskProgress({
      task: params.entryTask,
      lastNote: params.entryTask.progress?.self.lastNote ?? null,
      treeTasks: entry?.nodes ?? [],
      treeTruncated: entry?.truncated ?? false,
      includeSubtree: true,
      isNodeVisible: (node) => {
        const raw = entry?.rawById.get(node.taskId);
        return raw ? params.canViewTask(raw) : false;
      },
    });
    const sub = progress.subtree;
    const totalTasks = 1 + (sub?.total ?? 0);
    const activeTasks =
      (isBotTaskActiveStatus(params.entryTask.status) ? 1 : 0) +
      (sub ? sub.pending + sub.inProgress + sub.waiting + sub.blocked : 0);
    const blockedTasks = (params.entryTask.status === "blocked" ? 1 : 0) + (sub?.blocked ?? 0);
    return { progress, totalTasks, activeTasks, blockedTasks };
  }

  createTreeProgressCacheForGraph(): Map<string, CachedTreeProgressEntry> {
    return new Map<string, CachedTreeProgressEntry>();
  }

  mapRuntimeStatusFromLive(live: LiveAgentMeta): BotTaskLinkRuntimeStatus {
    return this.mapLiveAgentToRuntimeStatus(live);
  }

  dispose(): void {
    this.subscribers.clear();
    this.terminalAtByTargetId.clear();
    this.pendingPluginDispatchWorkspaces.clear();
    this.invalidateTaskCountsCache();
  }

  invalidateLiveAgentCache(): void {
    this.hostSnapshotService.invalidateAgents();
  }

  invalidateTaskCountsCache(): void {
    this.taskCountsInvalidationGen += 1;
    this.taskCountsCache.clear();
    this.taskCountsInFlight.clear();
  }

  private createTaskHydrationContext(
    allBots?: readonly BotDefinition[],
    treeProgressCache?: Map<string, CachedTreeProgressEntry>,
  ): TaskHydrationContext {
    const botList = allBots ?? this.botStore.listBots();
    const botById = new Map<string, BotDefinition>();
    const botNameById = new Map<string, string>();
    for (const bot of botList) {
      botById.set(bot.id, bot);
      botNameById.set(bot.id, bot.name);
    }
    const memberNameById = new Map<string, string>();
    for (const member of this.getRosterMembers()) {
      if (member.id) {
        memberNameById.set(member.id, member.name || member.id);
      }
    }
    return {
      treeProgressCache: treeProgressCache ?? new Map<string, CachedTreeProgressEntry>(),
      botById,
      botNameById,
      memberNameById,
      threadsByBotId: new Map<string, BotThreadSummary[]>(),
      threadById: new Map<string, BotThreadSummary | null>(),
      managedAgentIdsByBot: new Map<string, Set<string>>(),
      parentRowCache: new Map<string, BotTaskDbRow | null>(),
      scheduleNextRunCache: new Map<string, string | null>(),
      dispatchById: new Map<string, BotDispatchRecord>(),
      delegationById: new Map<string, BotDelegationRecord>(),
      missingDispatchIds: new Set<string>(),
      missingDelegationIds: new Set<string>(),
      latestDispatchByAgent: new Map<string, BotDispatchRecord>(),
      latestDelegationByAgent: new Map<string, BotDelegationRecord>(),
      missingDispatchAgentIds: new Set<string>(),
      missingDelegationAgentIds: new Set<string>(),
      hydratedById: new Map<string, HydratedTaskCacheEntry>(),
    };
  }

  private getCachedThreadsForBot(ctx: TaskHydrationContext, botId: string): BotThreadSummary[] {
    const cached = ctx.threadsByBotId.get(botId);
    if (cached) return cached;
    const loaded = this.memoryStore.listThreads(botId);
    ctx.threadsByBotId.set(botId, loaded);
    for (const thr of loaded) {
      ctx.threadById.set(thr.threadId, thr);
    }
    return loaded;
  }

  private getCachedThreadById(
    ctx: TaskHydrationContext,
    threadId: string,
  ): BotThreadSummary | null {
    const cleanId = threadId.trim();
    if (!cleanId) return null;
    if (ctx.threadById.has(cleanId)) {
      return ctx.threadById.get(cleanId) ?? null;
    }
    const loaded = this.memoryStore.getThread(cleanId);
    ctx.threadById.set(cleanId, loaded);
    return loaded;
  }

  private getOrComputeDerivedTaskCounts(
    cacheKey: string,
    nowMs: number,
    loader: () => Promise<BotTaskListCounts> | BotTaskListCounts,
  ): Promise<BotTaskListCounts> {
    const cached = this.taskCountsCache.get(cacheKey);
    if (cached) {
      if (nowMs >= cached.cachedAtMs && cached.expiresAtMs > nowMs) {
        this.taskCountsCache.delete(cacheKey);
        this.taskCountsCache.set(cacheKey, cached);
        return Promise.resolve({ ...cached.counts });
      }
      this.taskCountsCache.delete(cacheKey);
    }
    const activeFlight = this.taskCountsInFlight.get(cacheKey);
    if (activeFlight) {
      return activeFlight.promise.then((counts) => ({ ...counts }));
    }
    const invalidationGenAtStart = this.taskCountsInvalidationGen;
    const writeGenAtStart = this.memoryStore.getTaskWriteGeneration();
    let rawPromise: Promise<BotTaskListCounts>;
    try {
      rawPromise = Promise.resolve(loader());
    } catch (error) {
      return Promise.reject(error);
    }
    let tracked!: {
      invalidationGen: number;
      writeGen: number;
      promise: Promise<BotTaskListCounts>;
    };
    const promise = rawPromise.then(
      (counts) => {
        if (this.taskCountsInFlight.get(cacheKey) === tracked) {
          this.taskCountsInFlight.delete(cacheKey);
        }
        if (
          this.taskCountsInvalidationGen === invalidationGenAtStart &&
          this.memoryStore.getTaskWriteGeneration() === writeGenAtStart
        ) {
          if (this.taskCountsCache.has(cacheKey)) {
            this.taskCountsCache.delete(cacheKey);
          } else if (this.taskCountsCache.size >= MAX_TASK_COUNTS_CACHE_ENTRIES) {
            for (const [k, v] of this.taskCountsCache) {
              if (v.expiresAtMs <= nowMs || nowMs < v.cachedAtMs) {
                this.taskCountsCache.delete(k);
              }
            }
            while (this.taskCountsCache.size >= MAX_TASK_COUNTS_CACHE_ENTRIES) {
              const oldest = this.taskCountsCache.keys().next().value;
              if (oldest === undefined) break;
              this.taskCountsCache.delete(oldest);
            }
          }
          this.taskCountsCache.set(cacheKey, {
            counts: { ...counts },
            cachedAtMs: nowMs,
            expiresAtMs: nowMs + DEFAULT_TASK_COUNTS_CACHE_TTL_MS,
          });
        }
        return { ...counts };
      },
      (error) => {
        if (this.taskCountsInFlight.get(cacheKey) === tracked) {
          this.taskCountsInFlight.delete(cacheKey);
        }
        throw error;
      },
    );
    tracked = { invalidationGen: invalidationGenAtStart, writeGen: writeGenAtStart, promise };
    this.taskCountsInFlight.set(cacheKey, tracked);
    return promise;
  }

  addSubscriber(
    push: (event: BotTaskChangeEvent) => void,
    signal: AbortSignal,
    filterBotId?: string,
  ): void {
    if (signal.aborted) return;
    const entry: SubscriberEntry = { push, botId: filterBotId };
    this.subscribers.add(entry);
    signal.addEventListener(
      "abort",
      () => {
        this.subscribers.delete(entry);
      },
      { once: true },
    );
  }

  private emitTaskChange(params: {
    botIds: readonly string[];
    taskId?: string | null;
    eventKind?: BotTaskEventKind | "sync";
    updatedAt?: string;
  }): void {
    this.invalidateTaskCountsCache();
    this.revision += 1;
    const event: BotTaskChangeEvent = {
      revision: this.revision,
      hostId: this.getHostId(),
      botIds: Array.from(new Set(params.botIds.filter(Boolean))),
      taskId: params.taskId ?? null,
      eventKind: params.eventKind ?? "updated",
      updatedAt: params.updatedAt ?? new Date().toISOString(),
    };
    for (const sub of this.subscribers) {
      if (sub.botId && !event.botIds.includes(sub.botId)) {
        continue;
      }
      try {
        sub.push(event);
      } catch {
        this.subscribers.delete(sub);
      }
    }
    try {
      this.onTaskChange?.(event);
    } catch {
      // Non-fatal listener failure
    }
  }

  private resolveMemberTeams(memberId: string | null | undefined): string[] {
    return resolveMemberTeamsShared(memberId, this.getRosterMembers());
  }

  private assertMemberCanViewBot(
    bot: BotDefinition | null,
    actorMemberId: string | null | undefined,
    taskRequesterId?: string | null,
  ): boolean {
    return canMemberViewBotRecordShared(
      bot,
      actorMemberId,
      this.getRosterMembers(),
      taskRequesterId,
    );
  }

  private canMemberWriteBot(bot: BotDefinition, actorMemberId: string | null | undefined): boolean {
    return canMemberWriteBotShared(bot, actorMemberId, this.getRosterMembers());
  }

  private canBotAccessTargetBot(callerBot: BotDefinition, targetBot: BotDefinition): boolean {
    if (callerBot.id === targetBot.id) {
      return true;
    }
    const ownerTeams = this.resolveMemberTeams(callerBot.ownerMemberId);
    const delCheck = canBotDelegateToTarget({
      callerBot,
      targetBot,
      actorMemberId: callerBot.ownerMemberId,
      actorTeams: ownerTeams,
    });
    if (delCheck.ok) {
      return true;
    }
    if (targetBot.scope === "team") {
      return canMemberViewBot(targetBot, callerBot.ownerMemberId, ownerTeams);
    }
    return (
      callerBot.scope === "personal" &&
      targetBot.scope === "personal" &&
      callerBot.ownerMemberId.trim().toLowerCase() === targetBot.ownerMemberId.trim().toLowerCase()
    );
  }

  private canBotViewTask(callerBot: BotDefinition, task: BotTaskDbRow): boolean {
    if (task.ownerBotId === callerBot.id) {
      return true;
    }
    if (task.requesterId === `bot:${callerBot.id}`) {
      return true;
    }
    const targetBot = this.botStore.getBot(task.ownerBotId);
    if (!targetBot) {
      return false;
    }
    return this.canBotAccessTargetBot(callerBot, targetBot);
  }

  private pickPreferredActiveParentTask(
    tasks: readonly BotTaskDbRow[],
    ownerBot: BotDefinition,
    options: { allowMultiHeuristic: boolean },
  ): BotTaskDbRow | null {
    const seen = new Set<string>();
    const eligible: BotTaskDbRow[] = [];
    for (const task of tasks) {
      if (seen.has(task.taskId)) continue;
      seen.add(task.taskId);
      if (task.ownerBotId !== ownerBot.id || !isBotTaskActiveStatus(task.status)) {
        continue;
      }
      try {
        this.assertBotCanMutateTask(ownerBot, task);
      } catch {
        continue;
      }
      eligible.push(task);
    }
    if (eligible.length === 0) {
      return null;
    }
    const manualActive = eligible.filter((t) => !t.autoCreated);
    if (manualActive.length === 1) {
      return manualActive[0]!;
    }
    if (manualActive.length === 0 && eligible.length === 1) {
      return eligible[0]!;
    }
    if (!options.allowMultiHeuristic) {
      return null;
    }
    const ranked = [...eligible].sort((a, b) => {
      const aInProgress = a.status === "in_progress" ? 0 : 1;
      const bInProgress = b.status === "in_progress" ? 0 : 1;
      if (aInProgress !== bInProgress) return aInProgress - bInProgress;
      const aHook = a.autoCreateSource === "native_create_agent_hook" ? 1 : 0;
      const bHook = b.autoCreateSource === "native_create_agent_hook" ? 1 : 0;
      if (aHook !== bHook) return aHook - bHook;
      const updCmp = b.updatedAt.localeCompare(a.updatedAt);
      if (updCmp !== 0) return updCmp;
      const creCmp = b.createdAt.localeCompare(a.createdAt);
      if (creCmp !== 0) return creCmp;
      return a.taskId.localeCompare(b.taskId);
    });
    return ranked[0] ?? null;
  }

  private assertBotCanMutateTask(callerBot: BotDefinition, task: BotTaskDbRow): void {
    if (task.ownerBotId === callerBot.id) {
      return;
    }
    if (task.requesterId === `bot:${callerBot.id}`) {
      const targetBot = this.botStore.getBot(task.ownerBotId);
      if (targetBot && this.canBotAccessTargetBot(callerBot, targetBot)) {
        return;
      }
    }
    throw new Error(
      `Permission denied: bot '${callerBot.id}' cannot modify task '${task.taskId}' owned by '${task.ownerBotId}'.`,
    );
  }

  private isTaskVisibleToMember(
    row: BotTaskDbRow,
    actorMemberId: string | null | undefined,
    preloadedBotById?: ReadonlyMap<string, BotDefinition>,
  ): boolean {
    const ownerBot = preloadedBotById
      ? (preloadedBotById.get(row.ownerBotId) ?? null)
      : this.botStore.getBot(row.ownerBotId);
    return this.assertMemberCanViewBot(ownerBot, actorMemberId, row.requesterId);
  }

  private assertMemberCanReferenceTasks(
    actorMemberId: string,
    parentTaskId: string | null | undefined,
    dependsOn: readonly string[] | undefined,
  ): void {
    const cleanParent = typeof parentTaskId === "string" ? parentTaskId.trim() : "";
    if (cleanParent) {
      const parent = this.memoryStore.getTask(cleanParent);
      if (!parent) {
        throw new Error(`Parent task '${cleanParent}' not found.`);
      }
      if (!this.isTaskVisibleToMember(parent, actorMemberId)) {
        throw new Error(`Permission denied: cannot link parent task '${cleanParent}'.`);
      }
    }
    for (const rawDepId of dependsOn ?? []) {
      const depId = rawDepId.trim();
      if (!depId) continue;
      const dep = this.memoryStore.getTask(depId);
      if (!dep) {
        throw new Error(`Dependency task '${depId}' not found.`);
      }
      if (!this.isTaskVisibleToMember(dep, actorMemberId)) {
        throw new Error(`Permission denied: cannot depend on task '${depId}'.`);
      }
    }
  }

  private assertBotCanReferenceTasks(
    callerBot: BotDefinition,
    parentTaskId: string | null | undefined,
    dependsOn: readonly string[] | undefined,
  ): void {
    const cleanParent = typeof parentTaskId === "string" ? parentTaskId.trim() : "";
    if (cleanParent) {
      const parent = this.memoryStore.getTask(cleanParent);
      if (!parent) {
        throw new Error(`Parent task '${cleanParent}' not found.`);
      }
      if (!this.canBotViewTask(callerBot, parent)) {
        throw new Error(`Permission denied: cannot link parent task '${cleanParent}'.`);
      }
    }
    for (const rawDepId of dependsOn ?? []) {
      const depId = rawDepId.trim();
      if (!depId) continue;
      const dep = this.memoryStore.getTask(depId);
      if (!dep) {
        throw new Error(`Dependency task '${depId}' not found.`);
      }
      if (!this.canBotViewTask(callerBot, dep)) {
        throw new Error(`Permission denied: cannot depend on task '${depId}'.`);
      }
    }
  }

  private async fetchLiveAgentsMetaWithVersion(
    paseo: PaseoApi | null | undefined,
    nowMs = Date.now(),
    options?: { forceRefresh?: boolean },
  ): Promise<{ map: Map<string, LiveAgentMeta> | null; version: number }> {
    const activePaseo = paseo ?? this.getPaseo?.();
    const snapshot = await this.hostSnapshotService.getLiveAgentsSnapshot(activePaseo, {
      nowMs,
      forceRefresh: options?.forceRefresh,
    });
    if (!snapshot) {
      return { map: null, version: 0 };
    }
    const map = new Map<string, LiveAgentMeta>();
    for (const ag of snapshot.entries) {
      map.set(ag.id, toLiveAgentMeta(ag));
    }
    return { map, version: snapshot.version };
  }

  private async fetchLiveAgentMetaMap(
    paseo: PaseoApi | null | undefined,
    nowMs = Date.now(),
    options?: { forceRefresh?: boolean },
  ): Promise<Map<string, LiveAgentMeta> | null> {
    const { map } = await this.fetchLiveAgentsMetaWithVersion(paseo, nowMs, options);
    return map;
  }

  private mapLiveAgentToRuntimeStatus(live: LiveAgentMeta): BotTaskLinkRuntimeStatus {
    if (live.archivedAt) return "archived";
    if (live.status === "closed") return "closed";
    if (live.pendingPermissions > 0) return "waiting_permission";
    if (
      live.error ||
      live.status === "error" ||
      (live.requiresAttention && live.attentionReason === "error")
    ) {
      return "failed";
    }
    if (live.status === "initializing") return "initializing";
    if (live.status === "running" || live.waitingOn > 0 || live.localWaitingOn > 0) {
      return "running";
    }
    if (live.status === "idle") return "idle";
    return "unknown";
  }

  private toVisibleDelegationRuns(
    records: readonly BotDelegationRecord[],
    canViewBot?: (botId: string) => boolean,
  ): BotTaskDelegationRun[] {
    const dedup = new Map<string, BotDelegationRecord>();
    for (const rec of records) {
      if (canViewBot) {
        if (!canViewBot(rec.botId)) continue;
        if (rec.callerBotId && !canViewBot(rec.callerBotId)) continue;
      }
      if (!dedup.has(rec.delegationId)) {
        dedup.set(rec.delegationId, rec);
      }
    }
    const sorted = Array.from(dedup.values()).sort((a, b) => {
      const cmp = a.createdAt.localeCompare(b.createdAt);
      if (cmp !== 0) return cmp;
      return a.delegationId.localeCompare(b.delegationId);
    });
    const rawRuns: BotTaskDelegationRun[] = sorted.map((rec, idx) => {
      let durationMs: number | null = null;
      if (rec.completedAt) {
        const startMs = Date.parse(rec.createdAt);
        const endMs = Date.parse(rec.completedAt);
        if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
          durationMs = Math.max(0, endMs - startMs);
        }
      }
      return {
        ...rec,
        attemptIndex: idx + 1,
        durationMs,
      };
    });
    const byTaskId = new Map<string, BotTaskDelegationRun[]>();
    for (const run of rawRuns) {
      const bucketKey = run.taskId?.trim() || `__no_task__:${run.delegationId}`;
      let list = byTaskId.get(bucketKey);
      if (!list) {
        list = [];
        byTaskId.set(bucketKey, list);
      }
      list.push(run);
    }
    const annotatedById = new Map<string, BotTaskDelegationRun>();
    for (const list of byTaskId.values()) {
      for (const annotated of markSupersededFailedDelegationRuns(list)) {
        annotatedById.set(annotated.delegationId, annotated);
      }
    }
    return rawRuns.map((run) => annotatedById.get(run.delegationId) ?? run);
  }

  private hydrateProgressForTree(params: {
    rootIds: readonly string[];
    liveMap: Map<string, LiveAgentMeta> | null;
    cache: Map<string, CachedTreeProgressEntry>;
    hydrationCtx?: TaskHydrationContext;
  }): void {
    const missingRootIds = Array.from(
      new Set(params.rootIds.map((id) => id.trim()).filter((id) => id && !params.cache.has(id))),
    );
    if (missingRootIds.length === 0) return;

    const botNameById =
      params.hydrationCtx?.botNameById ??
      new Map<string, string>(this.botStore.listBots().map((b) => [b.id, b.name]));
    const dispatchById = params.hydrationCtx?.dispatchById ?? new Map<string, BotDispatchRecord>();
    const delegationById =
      params.hydrationCtx?.delegationById ?? new Map<string, BotDelegationRecord>();
    const missingDispatchIds = params.hydrationCtx?.missingDispatchIds ?? new Set<string>();
    const missingDelegationIds = params.hydrationCtx?.missingDelegationIds ?? new Set<string>();

    const preloadedTrees: Array<{
      rootId: string;
      rows: BotTaskDbRow[];
      truncated: boolean;
      linksMap: Map<string, BotTaskLink[]>;
    }> = [];
    const dispatchIdsToFetch = new Set<string>();
    const delegationIdsToFetch = new Set<string>();
    const rowsByRoot = this.memoryStore.listTasksByRootTaskIds(
      missingRootIds,
      BOT_TASK_PROGRESS_MAX_TREE_ROWS,
    );
    const allTreeTaskIds: string[] = [];
    for (const rootId of missingRootIds) {
      const rows = rowsByRoot.get(rootId) ?? [];
      for (const r of rows) {
        allTreeTaskIds.push(r.taskId);
      }
    }
    const allLinksMap = this.memoryStore.listTaskLinksForTasks(allTreeTaskIds);
    for (const rootId of missingRootIds) {
      const rows = rowsByRoot.get(rootId) ?? [];
      const truncated = rows.length >= BOT_TASK_PROGRESS_MAX_TREE_ROWS;
      const linksMap = new Map<string, BotTaskLink[]>();
      for (const r of rows) {
        const links = allLinksMap.get(r.taskId);
        if (links) {
          linksMap.set(r.taskId, links);
          for (const link of links) {
            if (
              link.kind === "dispatch" &&
              !dispatchById.has(link.targetId) &&
              !missingDispatchIds.has(link.targetId)
            ) {
              dispatchIdsToFetch.add(link.targetId);
            } else if (
              link.kind === "delegation" &&
              !delegationById.has(link.targetId) &&
              !missingDelegationIds.has(link.targetId)
            ) {
              delegationIdsToFetch.add(link.targetId);
            }
          }
        }
      }
      preloadedTrees.push({ rootId, rows, truncated, linksMap });
    }

    if (dispatchIdsToFetch.size > 0) {
      const fetchedDispatches = this.memoryStore.getBotDispatchesByIds(
        Array.from(dispatchIdsToFetch),
      );
      for (const id of dispatchIdsToFetch) {
        const d = fetchedDispatches.get(id);
        if (d) {
          dispatchById.set(id, d);
        } else {
          missingDispatchIds.add(id);
        }
      }
    }
    if (delegationIdsToFetch.size > 0) {
      const fetchedDelegations = this.memoryStore.getDelegationsByIds(
        Array.from(delegationIdsToFetch),
      );
      for (const id of delegationIdsToFetch) {
        const del = fetchedDelegations.get(id);
        if (del) {
          delegationById.set(id, del);
        } else {
          missingDelegationIds.add(id);
        }
      }
    }

    const latestDispatchByAgent =
      params.hydrationCtx?.latestDispatchByAgent ?? new Map<string, BotDispatchRecord>();
    const latestDelegationByAgent =
      params.hydrationCtx?.latestDelegationByAgent ?? new Map<string, BotDelegationRecord>();
    const missingDispatchAgentIds =
      params.hydrationCtx?.missingDispatchAgentIds ?? new Set<string>();
    const missingDelegationAgentIds =
      params.hydrationCtx?.missingDelegationAgentIds ?? new Set<string>();

    const allAgentTargets = new Set<string>();
    for (const { linksMap } of preloadedTrees) {
      for (const links of linksMap.values()) {
        for (const link of links) {
          if (link.kind === "agent") {
            allAgentTargets.add(link.targetId.trim());
          } else if (link.kind === "dispatch") {
            const d = dispatchById.get(link.targetId);
            if (d?.targetAgentId) {
              allAgentTargets.add(d.targetAgentId.trim());
            }
          } else if (link.kind === "delegation") {
            const del = delegationById.get(link.targetId);
            if (del?.botAgentId) {
              allAgentTargets.add(del.botAgentId.trim());
            }
          }
        }
      }
    }
    const dispatchAgentsToFetch: string[] = [];
    const delegationAgentsToFetch: string[] = [];
    for (const rawId of allAgentTargets) {
      if (!rawId) continue;
      if (!latestDispatchByAgent.has(rawId) && !missingDispatchAgentIds.has(rawId)) {
        dispatchAgentsToFetch.push(rawId);
      }
      if (!latestDelegationByAgent.has(rawId) && !missingDelegationAgentIds.has(rawId)) {
        delegationAgentsToFetch.push(rawId);
      }
    }
    if (dispatchAgentsToFetch.length > 0) {
      const fetched = this.memoryStore.listLatestDispatchesByTargetAgentIds(dispatchAgentsToFetch);
      for (const id of dispatchAgentsToFetch) {
        const d = fetched.get(id);
        if (d) latestDispatchByAgent.set(id, d);
        else missingDispatchAgentIds.add(id);
      }
    }
    if (delegationAgentsToFetch.length > 0) {
      const fetched = this.memoryStore.getLatestDelegationsByBotAgentIds(delegationAgentsToFetch);
      for (const id of delegationAgentsToFetch) {
        const del = fetched.get(id);
        if (del) latestDelegationByAgent.set(id, del);
        else missingDelegationAgentIds.add(id);
      }
    }

    for (const { rootId, rows, truncated, linksMap } of preloadedTrees) {
      const parentIdSet = new Set<string>();
      const doneCompletedAtByTaskId = new Map<string, string>();
      const failedByTaskId = new Map<string, boolean>();
      const nodes: ComputeTaskProgressNodeInput[] = [];

      for (const row of rows) {
        if (row.parentTaskId && row.parentTaskId !== row.taskId) {
          parentIdSet.add(row.parentTaskId);
        }
        if (row.status === "done" && row.completedAt?.trim()) {
          doneCompletedAtByTaskId.set(row.taskId, row.completedAt.trim());
        }

        const rowLinks = linksMap.get(row.taskId) ?? [];
        const coveredDispatchAgentIds = collectCoveredDispatchAgentIds(rowLinks, dispatchById);
        const rowIsTerminal = isBotTaskTerminalStatus(row.status);
        let activeCount = 0;
        const execCandidates: Array<{
          kind: BotTaskLink["kind"];
          targetBotId: string | null;
          targetId: string;
          runtimeStatus: BotTaskLinkRuntimeStatus;
          timestampMs: number | null;
        }> = [];
        for (const link of rowLinks) {
          if (link.relation !== "executes" && link.relation !== "delegates") continue;
          if (link.kind !== "agent" && link.kind !== "dispatch" && link.kind !== "delegation") {
            continue;
          }
          if (link.kind === "agent" && coveredDispatchAgentIds.has(link.targetId.trim())) {
            continue;
          }
          let rt: BotTaskLinkRuntimeStatus = "unknown";
          let linkTargetBotId: string | null = link.targetBotId ?? null;
          let linkTerminalIso: string | null = link.lastTerminalAt ?? null;
          if (link.kind === "agent") {
            const live = params.liveMap?.get(link.targetId) ?? null;
            const dispatch = latestDispatchByAgent.get(link.targetId) ?? null;
            const delegation = latestDelegationByAgent.get(link.targetId) ?? null;
            if (!linkTargetBotId && delegation?.botId) linkTargetBotId = delegation.botId;
            if (live) {
              rt = this.mapLiveAgentToRuntimeStatus(live);
              if (rt === "idle") {
                if (dispatch && dispatch.status !== "running") rt = dispatch.status;
                else if (
                  delegation &&
                  (delegation.status === "completed" ||
                    delegation.status === "failed" ||
                    delegation.status === "canceled")
                ) {
                  rt = delegation.status;
                }
              }
            } else if (dispatch) {
              rt = dispatch.status;
              if (dispatch.status === "running") {
                rt = params.liveMap ? "closed" : "running";
              }
            } else if (delegation) {
              rt = delegation.status;
              if (
                delegation.status === "running" ||
                delegation.status === "waiting_permission" ||
                delegation.status === "needs_input"
              ) {
                rt = params.liveMap ? "closed" : delegation.status;
              }
            } else if (params.liveMap) {
              rt = "closed";
            }
            linkTerminalIso =
              link.lastTerminalAt ??
              dispatch?.completedAt ??
              dispatch?.updatedAt ??
              delegation?.completedAt ??
              delegation?.updatedAt ??
              live?.lastActivityAt ??
              null;
          } else if (link.kind === "dispatch") {
            const dispatch = dispatchById.get(link.targetId);
            if (dispatch) {
              if (dispatch.status === "running") {
                const live = params.liveMap?.get(dispatch.targetAgentId);
                if (live) {
                  rt = this.mapLiveAgentToRuntimeStatus(live);
                } else {
                  rt = params.liveMap ? "closed" : "running";
                }
              } else {
                rt = dispatch.status;
              }
              linkTerminalIso = dispatch.completedAt ?? dispatch.updatedAt ?? link.lastTerminalAt;
            }
          } else if (link.kind === "delegation") {
            const del = delegationById.get(link.targetId);
            if (del) {
              if (!linkTargetBotId && del.botId) linkTargetBotId = del.botId;
              if (
                del.status === "running" ||
                del.status === "waiting_permission" ||
                del.status === "needs_input"
              ) {
                const live = params.liveMap?.get(del.botAgentId);
                if (live) {
                  const liveSt = this.mapLiveAgentToRuntimeStatus(live);
                  rt = liveSt === "idle" ? del.status : liveSt;
                } else {
                  rt = params.liveMap ? "closed" : del.status;
                }
              } else {
                rt = del.status;
              }
              linkTerminalIso = del.completedAt ?? del.updatedAt ?? link.lastTerminalAt;
            }
          }
          if (isBotTaskLinkActiveRuntimeStatus(rt)) {
            activeCount += 1;
          }
          execCandidates.push({
            kind: link.kind,
            targetBotId: linkTargetBotId,
            targetId: link.targetId,
            runtimeStatus: rt,
            timestampMs: resolveExecLinkTimestampMs({
              lastTerminalAt: linkTerminalIso,
              createdAt: link.createdAt,
            }),
          });
        }
        const supersededIndices = computeSupersededFailedLinkIndices(execCandidates);
        let failedCount = 0;
        if (!rowIsTerminal) {
          execCandidates.forEach((candidate, idx) => {
            if (
              !supersededIndices.has(idx) &&
              isBotTaskLinkFailureRuntimeStatus(candidate.runtimeStatus)
            ) {
              failedCount += 1;
            }
          });
        }
        const isFailed = row.status === "in_progress" && activeCount === 0 && failedCount > 0;
        if (isFailed) {
          failedByTaskId.set(row.taskId, true);
        }
        nodes.push({
          taskId: row.taskId,
          parentTaskId: row.parentTaskId,
          title: row.title,
          status: row.status,
          ownerBotId: row.ownerBotId,
          ownerBotName: botNameById.get(row.ownerBotId) ?? row.ownerBotId,
          blockedReason: row.blockedReason,
          driftState: isFailed ? "needs_review" : "none",
          executionSummary: { failedCount: isFailed ? failedCount : 0 },
        });
      }

      const rawById = new Map<string, BotTaskDbRow>();
      for (const r of rows) {
        rawById.set(r.taskId, r);
      }
      params.cache.set(rootId, {
        rows,
        rawById,
        truncated,
        parentIdSet,
        nodes,
        doneCompletedAtByTaskId,
        failedByTaskId,
      });
    }
  }

  private collectStrictDescendantIds(
    rootTaskId: string,
    treeEntry: CachedTreeProgressEntry,
  ): string[] {
    const childrenByParent = new Map<string, string[]>();
    for (const r of treeEntry.rows) {
      const pid = r.parentTaskId?.trim();
      if (!pid || pid === r.taskId) continue;
      let list = childrenByParent.get(pid);
      if (!list) {
        list = [];
        childrenByParent.set(pid, list);
      }
      list.push(r.taskId);
    }
    const out: string[] = [];
    const visited = new Set<string>([rootTaskId]);
    const queue: Array<{ id: string; depth: number }> = [{ id: rootTaskId, depth: 0 }];
    for (let i = 0; i < queue.length; i += 1) {
      const cur = queue[i]!;
      if (cur.depth >= BOT_TASK_MAX_TREE_DEPTH) continue;
      for (const cid of childrenByParent.get(cur.id) ?? []) {
        if (visited.has(cid)) continue;
        visited.add(cid);
        out.push(cid);
        queue.push({ id: cid, depth: cur.depth + 1 });
      }
    }
    return out;
  }

  private buildCompletedItemsForTask(params: {
    rootTask: BotTaskDbRow;
    canViewTask: (row: BotTaskDbRow) => boolean;
    canViewBot: (botId: string) => boolean;
  }): BotTaskCompletedItem[] {
    const treeRows = this.memoryStore.listTasksByRootTaskId(
      params.rootTask.rootTaskId,
      BOT_TASK_PROGRESS_MAX_TREE_ROWS,
    );
    const childrenByParent = new Map<string, BotTaskDbRow[]>();
    for (const r of treeRows) {
      const pid = r.parentTaskId?.trim();
      if (!pid || pid === r.taskId) continue;
      let list = childrenByParent.get(pid);
      if (!list) {
        list = [];
        childrenByParent.set(pid, list);
      }
      list.push(r);
    }

    const subtreeRows: BotTaskDbRow[] = [];
    const visited = new Set<string>([params.rootTask.taskId]);
    const queue: Array<{ row: BotTaskDbRow; depth: number }> = [{ row: params.rootTask, depth: 0 }];
    for (let i = 0; i < queue.length; i += 1) {
      const cur = queue[i]!;
      if (params.canViewTask(cur.row)) {
        subtreeRows.push(cur.row);
      }
      if (cur.depth >= BOT_TASK_MAX_TREE_DEPTH) continue;
      for (const child of childrenByParent.get(cur.row.taskId) ?? []) {
        if (visited.has(child.taskId)) continue;
        visited.add(child.taskId);
        queue.push({ row: child, depth: cur.depth + 1 });
      }
    }

    const subtreeTaskIds = subtreeRows.map((r) => r.taskId);
    const deliverablesMap = this.memoryStore.listTaskDeliverablesForTasks(subtreeTaskIds);
    const delegationsMap = this.memoryStore.listDelegationsByTaskIds(subtreeTaskIds);
    const latestReopenAt =
      this.memoryStore
        .listLatestReopenAtForTasks([params.rootTask.taskId])
        .get(params.rootTask.taskId) ?? null;
    const latestReopenMs = latestReopenAt ? Date.parse(latestReopenAt) : Number.NaN;
    const isPrior = (iso: string): boolean => {
      if (!Number.isFinite(latestReopenMs)) return false;
      const ms = Date.parse(iso);
      return Number.isFinite(ms) && ms < latestReopenMs;
    };

    const botNameById = new Map<string, string>();
    for (const b of this.botStore.listBots()) {
      botNameById.set(b.id, b.name);
    }

    const items: BotTaskCompletedItem[] = [];
    const seenOpenspecKeys = new Set<string>();
    const childTaskIds = new Set<string>();
    for (const row of subtreeRows) {
      if (row.parentTaskId === params.rootTask.taskId) {
        childTaskIds.add(row.taskId);
      }
    }
    const deliverableAgentKeys = new Set<string>();
    const deliverableRefsText = new Map<string, string>();
    const tasksWithNonOpenspecDeliverable = new Set<string>();
    const delegationVerdictById = new Map<string, string | null>();

    for (const row of subtreeRows) {
      const refParts: string[] = [];
      for (const d of deliverablesMap.get(row.taskId) ?? []) {
        if (d.kind === "openspec") {
          seenOpenspecKeys.add(`${row.taskId}:${d.ref}`);
          seenOpenspecKeys.add(d.ref);
        } else {
          tasksWithNonOpenspecDeliverable.add(row.taskId);
        }
        if (d.agentId) {
          deliverableAgentKeys.add(`${row.taskId}:${d.agentId}`);
        }
        if (d.ref) refParts.push(d.ref);
        if (d.label) refParts.push(d.label);
        items.push({
          id: `deliv:${d.deliverableId}`,
          source: "deliverable",
          kind: d.kind,
          label: d.label,
          ref: d.ref,
          taskId: d.taskId,
          workspaceId: d.workspaceId ?? null,
          agentId: d.agentId ?? null,
          createdAt: d.createdAt,
          ...(isPrior(d.createdAt) ? { isPriorAttempt: true } : {}),
        });
      }
      if (refParts.length > 0) {
        deliverableRefsText.set(row.taskId, refParts.join(" "));
      }
    }

    for (const row of subtreeRows) {
      for (const del of delegationsMap.get(row.taskId) ?? []) {
        if (del.status !== "completed") continue;
        if (!params.canViewBot(del.botId)) continue;
        if (del.callerBotId && !params.canViewBot(del.callerBotId)) continue;
        const targetName = botNameById.get(del.botId) ?? del.botName ?? del.botId;
        const createdAt = del.completedAt ?? del.updatedAt ?? del.createdAt;
        delegationVerdictById.set(del.delegationId, del.verdict ?? null);
        items.push({
          id: `del:${del.delegationId}`,
          source: "delegation",
          kind: "delegation",
          label: `${targetName} · ${del.verdict ?? del.status}`,
          ref: del.delegationId,
          taskId: row.taskId,
          agentId: del.botAgentId ?? null,
          createdAt,
          ...(isPrior(createdAt) ? { isPriorAttempt: true } : {}),
        });
      }
    }

    for (const row of subtreeRows) {
      const ref = row.openspecRef?.trim();
      if (!ref) continue;
      if (seenOpenspecKeys.has(`${row.taskId}:${ref}`) || seenOpenspecKeys.has(ref)) continue;
      seenOpenspecKeys.add(ref);
      const createdAt = row.completedAt ?? row.updatedAt ?? row.createdAt;
      items.push({
        id: `openspec:${row.taskId}:${ref}`,
        source: "openspec",
        kind: "openspec",
        label: ref,
        ref,
        taskId: row.taskId,
        createdAt,
        ...(isPrior(createdAt) ? { isPriorAttempt: true } : {}),
      });
    }

    const deduped = deduplicateBotTaskCompletedItems(items, {
      childTaskIds,
      deliverableAgentKeys,
      deliverableRefsText,
      tasksWithNonOpenspecDeliverable,
      delegationVerdictById,
    });
    deduped.sort((a, b) => {
      const cmp = b.createdAt.localeCompare(a.createdAt);
      if (cmp !== 0) return cmp;
      return a.id.localeCompare(b.id);
    });
    return deduped;
  }

  private hydrateTaskRecords(params: {
    rows: readonly BotTaskDbRow[];
    liveMap: Map<string, LiveAgentMeta> | null;
    nowMs: number;
    paseo?: PaseoApi | null;
    canViewTask?: (row: BotTaskDbRow) => boolean;
    canViewThreadBot?: (botId: string) => boolean;
    direction?: BotTaskListDirection;
    unattachedLegacyTaskIds?: ReadonlySet<string>;
    forceSubtreeProgress?: boolean;
    treeProgressCache?: Map<string, CachedTreeProgressEntry>;
    hydrationCtx?: TaskHydrationContext;
  }): BotTaskRecord[] {
    const { liveMap, nowMs } = params;
    if (params.rows.length === 0) return [];
    const activePaseo = params.paseo ?? this.getPaseo?.() ?? null;

    const effectiveDirection: BotTaskListDirection = params.direction ?? "received";
    const hydrationCtx =
      params.hydrationCtx ?? this.createTaskHydrationContext(undefined, params.treeProgressCache);
    const treeProgressCache = params.treeProgressCache ?? hydrationCtx.treeProgressCache;
    const canReuseCached = !params.forceSubtreeProgress && Boolean(params.hydrationCtx);

    const rows: BotTaskDbRow[] = [];
    const seenMissingTaskIds = new Set<string>();
    if (canReuseCached) {
      for (const r of params.rows) {
        const isUnattached = Boolean(params.unattachedLegacyTaskIds?.has(r.taskId));
        const cached = hydrationCtx.hydratedById.get(r.taskId);
        if (
          cached &&
          cached.direction === effectiveDirection &&
          cached.unattachedLegacy === isUnattached
        ) {
          continue;
        }
        if (!seenMissingTaskIds.has(r.taskId)) {
          seenMissingTaskIds.add(r.taskId);
          rows.push(r);
        }
      }
      if (rows.length === 0) {
        return params.rows.map((r) => hydrationCtx.hydratedById.get(r.taskId)!.record);
      }
    } else {
      rows.push(...params.rows);
    }

    const taskIds = rows.map((r) => r.taskId);
    const depsMap = this.memoryStore.listTaskDependenciesForTasks(taskIds);
    const linksMap = this.memoryStore.listTaskLinksForTasks(taskIds);
    const deliverablesMap = this.memoryStore.listTaskDeliverablesForTasks(taskIds);
    const inboundDelegationsByTaskId = this.memoryStore.listDelegationsByTaskIds(taskIds);
    const outboundDelegationsByCallerTaskId =
      this.memoryStore.listDelegationsByCallerTaskIds(taskIds);
    const lastNotesByTaskId = this.memoryStore.listLatestProgressNotesForTasks(taskIds);
    const autoDecisionSummariesByTaskId = this.memoryStore.getTaskAutoDecisionSummaries(taskIds);
    this.hydrateProgressForTree({
      rootIds: rows.map((r) => r.rootTaskId),
      liveMap,
      cache: treeProgressCache,
      hydrationCtx,
    });

    // Collect referenced dependency and root tasks in one query.
    const allDepIds = Array.from(new Set(Array.from(depsMap.values()).flat()));
    const depRowsById = new Map<string, BotTaskDbRow>();
    for (const r of rows) {
      depRowsById.set(r.taskId, r);
      hydrationCtx.parentRowCache.set(r.taskId, r);
    }
    const missingExtraIds = new Set<string>();
    for (const id of allDepIds) {
      if (!depRowsById.has(id)) {
        const cachedParent = hydrationCtx.parentRowCache.get(id);
        if (cachedParent) {
          depRowsById.set(id, cachedParent);
        } else if (!hydrationCtx.parentRowCache.has(id)) {
          missingExtraIds.add(id);
        }
      }
    }
    for (const r of rows) {
      if (r.rootTaskId && r.rootTaskId !== r.taskId && !depRowsById.has(r.rootTaskId)) {
        const cachedRoot = hydrationCtx.parentRowCache.get(r.rootTaskId);
        if (cachedRoot) {
          depRowsById.set(r.rootTaskId, cachedRoot);
        } else if (!hydrationCtx.parentRowCache.has(r.rootTaskId)) {
          missingExtraIds.add(r.rootTaskId);
        }
      }
    }
    if (missingExtraIds.size > 0) {
      const fetchedExtras = this.memoryStore.getTasksByIds(Array.from(missingExtraIds));
      const fetchedIds = new Set<string>();
      for (const extraRow of fetchedExtras) {
        depRowsById.set(extraRow.taskId, extraRow);
        hydrationCtx.parentRowCache.set(extraRow.taskId, extraRow);
        fetchedIds.add(extraRow.taskId);
      }
      for (const id of missingExtraIds) {
        if (!fetchedIds.has(id)) {
          hydrationCtx.parentRowCache.set(id, null);
        }
      }
    }

    // Collect referenced dispatch & delegation targets via batched IN (...) lookups.
    const dispatchById = hydrationCtx.dispatchById;
    const delegationById = hydrationCtx.delegationById;
    const dispatchIdsToFetch = new Set<string>();
    const delegationIdsToFetch = new Set<string>();
    for (const links of linksMap.values()) {
      for (const link of links) {
        if (
          link.kind === "dispatch" &&
          !dispatchById.has(link.targetId) &&
          !hydrationCtx.missingDispatchIds.has(link.targetId)
        ) {
          dispatchIdsToFetch.add(link.targetId);
        } else if (
          link.kind === "delegation" &&
          !delegationById.has(link.targetId) &&
          !hydrationCtx.missingDelegationIds.has(link.targetId)
        ) {
          delegationIdsToFetch.add(link.targetId);
        }
      }
    }
    if (dispatchIdsToFetch.size > 0) {
      const fetchedDispatches = this.memoryStore.getBotDispatchesByIds(
        Array.from(dispatchIdsToFetch),
      );
      for (const id of dispatchIdsToFetch) {
        const d = fetchedDispatches.get(id);
        if (d) {
          dispatchById.set(id, d);
        } else {
          hydrationCtx.missingDispatchIds.add(id);
        }
      }
    }
    if (delegationIdsToFetch.size > 0) {
      const fetchedDelegations = this.memoryStore.getDelegationsByIds(
        Array.from(delegationIdsToFetch),
      );
      for (const id of delegationIdsToFetch) {
        const del = fetchedDelegations.get(id);
        if (del) {
          delegationById.set(id, del);
        } else {
          hydrationCtx.missingDelegationIds.add(id);
        }
      }
    }
    const agentTargets = new Set<string>();
    for (const links of linksMap.values()) {
      for (const link of links) {
        if (link.kind === "agent") {
          agentTargets.add(link.targetId.trim());
        } else if (link.kind === "dispatch") {
          const d = dispatchById.get(link.targetId);
          if (d?.targetAgentId) {
            agentTargets.add(d.targetAgentId.trim());
          }
        } else if (link.kind === "delegation") {
          const del = delegationById.get(link.targetId);
          if (del?.botAgentId) {
            agentTargets.add(del.botAgentId.trim());
          }
        }
      }
    }
    const latestDispatchByAgent = hydrationCtx.latestDispatchByAgent;
    const latestDelegationByAgent = hydrationCtx.latestDelegationByAgent;
    const dispatchAgentsToFetch: string[] = [];
    const delegationAgentsToFetch: string[] = [];
    for (const rawId of agentTargets) {
      if (!rawId) continue;
      if (!latestDispatchByAgent.has(rawId) && !hydrationCtx.missingDispatchAgentIds.has(rawId)) {
        dispatchAgentsToFetch.push(rawId);
      }
      if (
        !latestDelegationByAgent.has(rawId) &&
        !hydrationCtx.missingDelegationAgentIds.has(rawId)
      ) {
        delegationAgentsToFetch.push(rawId);
      }
    }
    if (dispatchAgentsToFetch.length > 0) {
      const fetched = this.memoryStore.listLatestDispatchesByTargetAgentIds(dispatchAgentsToFetch);
      for (const id of dispatchAgentsToFetch) {
        const d = fetched.get(id);
        if (d) latestDispatchByAgent.set(id, d);
        else hydrationCtx.missingDispatchAgentIds.add(id);
      }
    }
    if (delegationAgentsToFetch.length > 0) {
      const fetched = this.memoryStore.getLatestDelegationsByBotAgentIds(delegationAgentsToFetch);
      for (const id of delegationAgentsToFetch) {
        const del = fetched.get(id);
        if (del) latestDelegationByAgent.set(id, del);
        else hydrationCtx.missingDelegationAgentIds.add(id);
      }
    }
    const childTasksByParentId = this.memoryStore.listChildTasksForParents(taskIds);
    const reopenCountsByTaskId = this.memoryStore.countReopensForTasks(taskIds, 200);

    const botById = hydrationCtx.botById;
    const botNameById = hydrationCtx.botNameById;
    const memberNameById = hydrationCtx.memberNameById;
    const managedAgentIdsByBot = hydrationCtx.managedAgentIdsByBot;
    const getOwnerManagedAgentIds = (botId: string): Set<string> => {
      let cached = managedAgentIdsByBot.get(botId);
      if (cached) return cached;
      cached = new Set<string>();
      const botDef = botById.get(botId);
      if (botDef?.primaryAgentId?.trim()) {
        cached.add(botDef.primaryAgentId.trim());
      }
      for (const thr of this.getCachedThreadsForBot(hydrationCtx, botId)) {
        if (thr.agentId?.trim()) {
          cached.add(thr.agentId.trim());
        }
      }
      managedAgentIdsByBot.set(botId, cached);
      return cached;
    };

    const parentRowCache = hydrationCtx.parentRowCache;
    const getParentRowCached = (taskId: string): BotTaskDbRow | null => {
      const inDepMap = depRowsById.get(taskId);
      if (inDepMap) return inDepMap;
      if (parentRowCache.has(taskId)) return parentRowCache.get(taskId) ?? null;
      const loaded = this.memoryStore.getTask(taskId);
      parentRowCache.set(taskId, loaded);
      return loaded;
    };
    let threadsById: Map<string, BotThreadSummary> | null = null;
    if (params.canViewThreadBot) {
      const allThreadIds = new Set<string>();
      const resolvedThreads = new Map<string, BotThreadSummary>();
      for (const r of rows) {
        const srcId = r.sourceThreadId?.trim();
        if (srcId) allThreadIds.add(srcId);
      }
      for (const links of linksMap.values()) {
        for (const link of links) {
          if (link.kind === "thread" && link.targetId.trim()) {
            allThreadIds.add(link.targetId.trim());
          }
        }
      }
      const uncachedThreadIds: string[] = [];
      for (const tid of allThreadIds) {
        if (hydrationCtx.threadById.has(tid)) {
          const hit = hydrationCtx.threadById.get(tid);
          if (hit) resolvedThreads.set(tid, hit);
        } else {
          uncachedThreadIds.push(tid);
        }
      }
      if (uncachedThreadIds.length > 0) {
        const fetchedThreads = this.memoryStore.getThreadsByIds(uncachedThreadIds);
        for (const tid of uncachedThreadIds) {
          const thr = fetchedThreads.get(tid) ?? null;
          hydrationCtx.threadById.set(tid, thr);
          if (thr) resolvedThreads.set(tid, thr);
        }
      }
      threadsById = resolvedThreads;
    }
    const threadBriefsByTaskId = params.canViewThreadBot
      ? this.resolveThreadBriefsForTasks({
          rows,
          linksMap,
          canViewThreadBot: params.canViewThreadBot,
          threadsById: threadsById ?? undefined,
          botById: hydrationCtx.botById,
        })
      : null;

    const scheduleNextRunCache = hydrationCtx.scheduleNextRunCache;
    const resolveScheduleNextRunAtForRow = (row: BotTaskDbRow): string | null => {
      const scheduleId = row.sourceScheduleId?.trim();
      if (!scheduleId) return null;
      const cacheKey = `${row.ownerBotId}:${scheduleId}`;
      if (scheduleNextRunCache.has(cacheKey)) {
        return scheduleNextRunCache.get(cacheKey) ?? null;
      }
      const bot = botById.get(row.ownerBotId);
      const schedule = bot?.schedules.find((s) => s.id === scheduleId) ?? null;
      let nextRunAt: string | null = null;
      if (schedule && schedule.enabled) {
        try {
          nextRunAt = computeScheduleNextRunAt(schedule, { nowMs });
        } catch {
          nextRunAt = null;
        }
      }
      scheduleNextRunCache.set(cacheKey, nextRunAt);
      return nextRunAt;
    };

    const hydratedRecords: BotTaskRecord[] = rows.map((row) => {
      const dependsOn = depsMap.get(row.taskId) ?? [];
      const unmetDependencies: BotTaskUnmetDependency[] = [];
      for (const depId of dependsOn) {
        const dep = depRowsById.get(depId);
        if (!dep) continue;
        if (params.canViewTask && !params.canViewTask(dep)) {
          continue;
        }
        if (dep.status !== "done") {
          unmetDependencies.push({
            taskId: dep.taskId,
            title: dep.title,
            status: dep.status,
            ownerBotId: dep.ownerBotId,
          });
        }
      }

      const rawLinks = linksMap.get(row.taskId) ?? [];
      const visibleRawLinks = params.canViewThreadBot
        ? rawLinks.filter((link) => {
            if (link.targetBotId && !params.canViewThreadBot!(link.targetBotId)) {
              return false;
            }
            if (link.kind !== "thread") return true;
            const tid = link.targetId.trim();
            const thr = tid ? threadsById?.get(tid) : undefined;
            if (thr) {
              return params.canViewThreadBot!(thr.botId);
            }
            return Boolean(link.targetBotId) && params.canViewThreadBot!(link.targetBotId!);
          })
        : rawLinks;
      const deliverables = deliverablesMap.get(row.taskId) ?? [];
      const execLinkSummaries: BotTaskExecutionLinkSummary[] = [];
      const rowIsTerminal = isBotTaskTerminalStatus(row.status);
      let activeCount = 0;
      let terminalCount = 0;
      let latestTerminalMs = 0;

      const coveredDispatchAgentIds = collectCoveredDispatchAgentIds(visibleRawLinks, dispatchById);

      const hydratedLinks: BotTaskLink[] = visibleRawLinks.map((link) => {
        let runtimeStatus: BotTaskLinkRuntimeStatus = "unknown";
        let pendingPermissions = 0;
        let terminalAtIso: string | null = null;
        let startedAtIso: string | null = null;
        let lastActivityIso: string | null = null;
        let linkTargetBotId: string | null = link.targetBotId ?? null;
        let rawFailureReason: string | null = null;
        let execDispatch: BotDispatchRecord | null = null;
        const canExposeDispatchCallback = (
          d: BotDispatchRecord | null | undefined,
        ): d is BotDispatchRecord => {
          if (!d) return false;
          if (params.canViewThreadBot && !params.canViewThreadBot(d.sourceBotId)) {
            return false;
          }
          return !d.taskId || d.taskId === row.taskId;
        };

        if (link.kind === "agent") {
          const live = liveMap?.get(link.targetId) ?? null;
          const dispatch = latestDispatchByAgent.get(link.targetId) ?? null;
          if (canExposeDispatchCallback(dispatch)) {
            execDispatch = dispatch;
          }
          const delegation = latestDelegationByAgent.get(link.targetId) ?? null;
          const cachedTermAt = this.terminalAtByTargetId.get(link.targetId) ?? null;
          if (!linkTargetBotId && delegation?.botId) linkTargetBotId = delegation.botId;
          startedAtIso = dispatch?.createdAt ?? delegation?.createdAt ?? link.createdAt;
          lastActivityIso =
            live?.lastActivityAt ?? dispatch?.updatedAt ?? delegation?.updatedAt ?? null;
          rawFailureReason =
            delegation?.callbackLastError ??
            delegation?.resultSummary ??
            dispatch?.resultSummary ??
            null;

          if (live) {
            runtimeStatus = this.mapLiveAgentToRuntimeStatus(live);
            pendingPermissions = live.pendingPermissions;
            if (runtimeStatus === "idle") {
              if (dispatch && dispatch.status !== "running") {
                runtimeStatus = dispatch.status;
              } else if (
                delegation &&
                (delegation.status === "completed" ||
                  delegation.status === "failed" ||
                  delegation.status === "canceled")
              ) {
                runtimeStatus = delegation.status;
              }
            }
          } else if (dispatch) {
            if (dispatch.status === "running") {
              runtimeStatus = liveMap ? "closed" : "running";
            } else {
              runtimeStatus = dispatch.status;
            }
          } else if (delegation) {
            if (
              delegation.status === "running" ||
              delegation.status === "waiting_permission" ||
              delegation.status === "needs_input"
            ) {
              runtimeStatus = liveMap ? "closed" : delegation.status;
            } else {
              runtimeStatus = delegation.status;
            }
          } else if (liveMap) {
            runtimeStatus = "closed";
          }

          terminalAtIso =
            cachedTermAt ??
            link.lastTerminalAt ??
            dispatch?.completedAt ??
            (dispatch && dispatch.status !== "running" ? dispatch.updatedAt : null) ??
            delegation?.completedAt ??
            (delegation &&
            delegation.status !== "running" &&
            delegation.status !== "waiting_permission" &&
            delegation.status !== "needs_input"
              ? delegation.updatedAt
              : null) ??
            (isBotTaskLinkTerminalRuntimeStatus(runtimeStatus)
              ? (live?.lastActivityAt ?? null)
              : null);
        } else if (link.kind === "dispatch") {
          const dispatch = dispatchById.get(link.targetId);
          if (canExposeDispatchCallback(dispatch)) {
            execDispatch = dispatch;
          }
          if (dispatch) {
            startedAtIso = dispatch.createdAt;
            lastActivityIso = dispatch.updatedAt;
            rawFailureReason = dispatch.resultSummary ?? null;
            if (dispatch.status === "running") {
              const live = liveMap?.get(dispatch.targetAgentId);
              if (live) {
                runtimeStatus = this.mapLiveAgentToRuntimeStatus(live);
                pendingPermissions = live.pendingPermissions;
                if (live.lastActivityAt) lastActivityIso = live.lastActivityAt;
                if (isBotTaskLinkTerminalRuntimeStatus(runtimeStatus)) {
                  terminalAtIso =
                    this.terminalAtByTargetId.get(dispatch.targetAgentId) ??
                    link.lastTerminalAt ??
                    live.lastActivityAt ??
                    null;
                }
              } else {
                runtimeStatus = liveMap ? "closed" : "running";
                if (liveMap) {
                  terminalAtIso =
                    this.terminalAtByTargetId.get(dispatch.targetAgentId) ??
                    link.lastTerminalAt ??
                    null;
                }
              }
            } else {
              runtimeStatus = dispatch.status;
              terminalAtIso = dispatch.completedAt ?? dispatch.updatedAt;
            }
          } else if (liveMap) {
            runtimeStatus = "unknown";
          }
        } else if (link.kind === "delegation") {
          const del = delegationById.get(link.targetId);
          if (del) {
            if (!linkTargetBotId && del.botId) linkTargetBotId = del.botId;
            startedAtIso = del.createdAt;
            lastActivityIso = del.updatedAt;
            rawFailureReason = del.callbackLastError ?? del.resultSummary ?? null;
            if (
              del.status === "running" ||
              del.status === "waiting_permission" ||
              del.status === "needs_input"
            ) {
              const live = liveMap?.get(del.botAgentId);
              if (live) {
                const liveSt = this.mapLiveAgentToRuntimeStatus(live);
                runtimeStatus = liveSt === "idle" ? del.status : liveSt;
                pendingPermissions = live.pendingPermissions;
                if (live.lastActivityAt) lastActivityIso = live.lastActivityAt;
                if (isBotTaskLinkTerminalRuntimeStatus(runtimeStatus)) {
                  terminalAtIso =
                    this.terminalAtByTargetId.get(del.botAgentId) ??
                    this.terminalAtByTargetId.get(del.delegationId) ??
                    link.lastTerminalAt ??
                    live.lastActivityAt ??
                    null;
                }
              } else {
                runtimeStatus = liveMap ? "closed" : del.status;
                if (liveMap) {
                  terminalAtIso =
                    this.terminalAtByTargetId.get(del.botAgentId) ??
                    this.terminalAtByTargetId.get(del.delegationId) ??
                    link.lastTerminalAt ??
                    null;
                }
              }
            } else {
              runtimeStatus = del.status;
              terminalAtIso = del.completedAt ?? del.updatedAt;
            }
          }
        } else if (link.kind === "thread") {
          const thr = threadsById
            ? threadsById.get(link.targetId.trim())
            : this.getCachedThreadById(hydrationCtx, link.targetId);
          const live = thr ? liveMap?.get(thr.agentId) : undefined;
          if (live) {
            runtimeStatus = this.mapLiveAgentToRuntimeStatus(live);
            pendingPermissions = live.pendingPermissions;
          } else if (thr?.archivedAt) {
            runtimeStatus = "archived";
            terminalAtIso = thr.archivedAt;
          }
        }

        const isExecRelation = link.relation === "executes" || link.relation === "delegates";
        const isShadowedByDispatch =
          link.kind === "agent" && coveredDispatchAgentIds.has(link.targetId.trim());
        if (
          isExecRelation &&
          !isShadowedByDispatch &&
          (link.kind === "agent" || link.kind === "dispatch" || link.kind === "delegation")
        ) {
          if (isBotTaskLinkActiveRuntimeStatus(runtimeStatus)) {
            activeCount += 1;
          } else if (isBotTaskLinkTerminalRuntimeStatus(runtimeStatus)) {
            terminalCount += 1;
            const parsedMs = terminalAtIso ? Date.parse(terminalAtIso) : Date.parse(link.createdAt);
            if (Number.isFinite(parsedMs) && parsedMs > latestTerminalMs) {
              latestTerminalMs = parsedMs;
            }
          }
          const failureReason = isBotTaskLinkFailureRuntimeStatus(runtimeStatus)
            ? compactBotTaskFailureReason(rawFailureReason)
            : null;
          execLinkSummaries.push({
            linkId: link.linkId,
            kind: link.kind,
            targetId: link.targetId,
            relation: link.relation,
            targetBotId: linkTargetBotId,
            workspaceId: link.workspaceId ?? null,
            label: link.label ?? null,
            runtimeStatus,
            pendingPermissions,
            createdAt: link.createdAt,
            ...(startedAtIso ? { startedAt: startedAtIso } : {}),
            ...(lastActivityIso || terminalAtIso
              ? { lastActivityAt: terminalAtIso ?? lastActivityIso }
              : {}),
            ...(terminalAtIso ? { lastTerminalAt: terminalAtIso } : {}),
            ...(failureReason ? { failureReason } : {}),
            ...(execDispatch?.notifyOnComplete
              ? {
                  callbackDelivered: execDispatch.callbackDelivered,
                  callbackDeliveredAt: execDispatch.callbackDeliveredAt ?? null,
                  callbackAttempts: execDispatch.callbackAttempts ?? 0,
                  callbackLastError: execDispatch.callbackLastError
                    ? compactBotTaskFailureReason(execDispatch.callbackLastError, 500)
                    : null,
                  callbackRetryability: execDispatch.callbackRetryability ?? null,
                  callbackNextRetryAt: execDispatch.callbackNextRetryAt ?? null,
                }
              : {}),
          });
        }

        return {
          ...link,
          runtimeStatus,
          ...(terminalAtIso ? { lastActivityAt: terminalAtIso } : {}),
          ...(pendingPermissions > 0 ? { pendingPermissions } : {}),
        };
      });

      const supersededExecIndices = computeSupersededFailedLinkIndices(
        execLinkSummaries.map((item) => ({
          kind: item.kind,
          targetBotId: item.targetBotId,
          targetId: item.targetId,
          runtimeStatus: item.runtimeStatus,
          timestampMs: resolveExecLinkTimestampMs({
            lastTerminalAt: item.lastTerminalAt,
            lastActivityAt: item.lastActivityAt,
            createdAt: item.createdAt,
          }),
        })),
      );
      let failedCount = 0;
      execLinkSummaries.forEach((item, idx) => {
        if (supersededExecIndices.has(idx)) {
          item.superseded = true;
        } else if (!rowIsTerminal && isBotTaskLinkFailureRuntimeStatus(item.runtimeStatus)) {
          failedCount += 1;
        }
      });

      const lastTerminalAt = latestTerminalMs > 0 ? new Date(latestTerminalMs).toISOString() : null;
      const nextRunAt = resolveScheduleNextRunAtForRow(row);

      // Drift alert evaluation (only when business status === 'in_progress')
      let driftState: BotTaskDriftState = "none";
      let driftReason: BotTaskDriftReason | null = null;
      if (
        row.status === "in_progress" &&
        execLinkSummaries.length > 0 &&
        activeCount === 0 &&
        terminalCount > 0
      ) {
        const sourceThread = row.sourceThreadId
          ? this.getCachedThreadById(hydrationCtx, row.sourceThreadId)
          : null;
        const botThreads = sourceThread
          ? [sourceThread]
          : this.getCachedThreadsForBot(hydrationCtx, row.ownerBotId);
        const primaryBotThread = botThreads.find((t) => t.isPrimary) ?? botThreads[0] ?? null;
        const botLive = primaryBotThread ? liveMap?.get(primaryBotThread.agentId) : undefined;
        const isBotThreadRunning = Boolean(
          botLive &&
          (botLive.status === "running" || botLive.waitingOn > 0 || botLive.localWaitingOn > 0),
        );

        const effectiveTerminalMs =
          latestTerminalMs > 0 ? latestTerminalMs : Date.parse(row.updatedAt) || nowMs;
        const elapsedMs = Math.max(0, nowMs - effectiveTerminalMs);

        if (failedCount > 0 && !isBotThreadRunning) {
          driftState = "needs_review";
          driftReason = "execution_failed_or_closed";
        } else {
          const graceMs = isBotThreadRunning
            ? BOT_TASK_DRIFT_RUNNING_GRACE_MS
            : BOT_TASK_DRIFT_IDLE_GRACE_MS;
          if (elapsedMs <= graceMs) {
            driftState = "settling";
          } else if (failedCount > 0) {
            driftState = "needs_review";
            driftReason = "execution_failed_or_closed";
          } else {
            driftState = "pending_confirm";
            driftReason = "execution_finished_unconfirmed";
          }
        }
      }

      const threadBriefInfo = threadBriefsByTaskId?.get(row.taskId);
      let safeSourceThreadId = row.sourceThreadId;
      if (params.canViewThreadBot && !threadBriefInfo?.sourceThread) {
        safeSourceThreadId = null;
      }

      const visibleChildRows = (childTasksByParentId.get(row.taskId) ?? []).filter((child) =>
        !params.canViewTask ? true : params.canViewTask(child),
      );
      const ownerManagedAgentIds = getOwnerManagedAgentIds(row.ownerBotId);
      const { executorKind, executorKinds } = deriveBotTaskExecutorKind(
        {
          ownerBotId: row.ownerBotId,
          links: visibleRawLinks,
          executionSummary: { links: execLinkSummaries },
        },
        {
          childTasks: visibleChildRows,
          ownerBotManagedAgentIds: ownerManagedAgentIds,
        },
      );

      let executorTargetLabel: string | null = null;
      if (executorKind === "member") {
        const handoffLink = visibleRawLinks.find(
          (l) => l.relation === "hands_off" && (l.kind === "handoff" || l.kind === "workspace"),
        );
        if (handoffLink) {
          const cleanTarget = handoffLink.targetId.trim();
          const bareMemberId = cleanTarget.startsWith("member:")
            ? cleanTarget.slice(7).trim()
            : cleanTarget;
          executorTargetLabel =
            handoffLink.label?.trim() || memberNameById.get(bareMemberId) || cleanTarget || null;
        }
      } else if (executorKind === "bot") {
        const targetNames: string[] = [];
        const seenBots = new Set<string>();
        const pushBotLabel = (botId: string | null | undefined) => {
          const clean = botId?.trim();
          if (!clean || clean === row.ownerBotId || seenBots.has(clean)) return;
          if (params.canViewThreadBot && !params.canViewThreadBot(clean)) return;
          seenBots.add(clean);
          targetNames.push(botNameById.get(clean) ?? clean);
        };
        for (const link of visibleRawLinks) {
          if (link.kind === "delegation" && link.relation === "delegates") {
            pushBotLabel(link.targetBotId);
          }
        }
        for (const child of visibleChildRows) {
          pushBotLabel(child.ownerBotId);
        }
        if (targetNames.length === 1) {
          executorTargetLabel = targetNames[0]!;
        } else if (targetNames.length === 2) {
          executorTargetLabel = `${targetNames[0]}, ${targetNames[1]}`;
        } else if (targetNames.length > 2) {
          executorTargetLabel = `${targetNames[0]} +${targetNames.length - 1}`;
        }
      } else if (executorKind === "agent") {
        const agentLink = visibleRawLinks.find(
          (l) =>
            l.relation === "executes" &&
            (l.kind === "dispatch" ||
              (l.kind === "agent" && !ownerManagedAgentIds.has(l.targetId.trim()))),
        );
        if (agentLink) {
          if (agentLink.kind === "dispatch") {
            const disp = dispatchById.get(agentLink.targetId);
            const live = disp ? liveMap?.get(disp.targetAgentId) : undefined;
            executorTargetLabel =
              live?.title ||
              agentLink.label?.trim() ||
              disp?.promptPreview?.slice(0, 64) ||
              disp?.targetAgentId ||
              agentLink.targetId;
          } else {
            const live = liveMap?.get(agentLink.targetId);
            executorTargetLabel = live?.title || agentLink.label?.trim() || agentLink.targetId;
          }
        }
      }
      if (executorTargetLabel && executorTargetLabel.length > 160) {
        executorTargetLabel = executorTargetLabel.slice(0, 160);
      }

      const inboundRawRuns = inboundDelegationsByTaskId.get(row.taskId) ?? [];
      const outboundLinkedRawRuns: BotDelegationRecord[] = [];
      for (const del of outboundDelegationsByCallerTaskId.get(row.taskId) ?? []) {
        outboundLinkedRawRuns.push(del);
      }
      for (const link of visibleRawLinks) {
        if (link.kind === "delegation" && link.relation === "delegates") {
          const linkedDel = delegationById.get(link.targetId);
          if (linkedDel && linkedDel.botId !== row.ownerBotId) {
            outboundLinkedRawRuns.push(linkedDel);
          }
        }
      }
      const inboundRuns = this.toVisibleDelegationRuns(inboundRawRuns, params.canViewThreadBot);
      const outboundRuns = this.toVisibleDelegationRuns(
        outboundLinkedRawRuns,
        params.canViewThreadBot,
      );
      let relevantRuns = inboundRuns.length > 0 ? inboundRuns : outboundRuns;
      if (params.direction === "outbound") {
        relevantRuns = outboundRuns.length > 0 ? outboundRuns : inboundRuns;
      }
      const delegationRunCount = relevantRuns.length;
      let latestDelegationVerdict: BotTaskRecord["latestDelegationVerdict"] = null;
      for (let i = relevantRuns.length - 1; i >= 0; i -= 1) {
        if (relevantRuns[i]!.verdict) {
          latestDelegationVerdict = relevantRuns[i]!.verdict;
          break;
        }
      }

      let maxRunDepth = 0;
      for (const run of inboundRuns) {
        const d = run.depth ?? 0;
        if (d > maxRunDepth) maxRunDepth = d;
      }
      let crossBotAncestorHops = 0;
      const visitedAnc = new Set<string>([row.taskId]);
      let currOwner = row.ownerBotId;
      let ancId = row.parentTaskId;
      for (let hop = 0; hop < 8 && ancId && !visitedAnc.has(ancId); hop += 1) {
        visitedAnc.add(ancId);
        const anc = getParentRowCached(ancId);
        if (!anc) break;
        if (params.canViewTask && !params.canViewTask(anc)) break;
        if (anc.ownerBotId !== currOwner) {
          crossBotAncestorHops += 1;
          currOwner = anc.ownerBotId;
        }
        ancId = anc.parentTaskId;
      }
      const delegationDepth = Math.max(0, Math.min(8, Math.max(maxRunDepth, crossBotAncestorHops)));
      const delegationDepthLimitReached = delegationDepth >= MAX_BOT_DELEGATION_DEPTH;

      const reopenCount = reopenCountsByTaskId.get(row.taskId) ?? 0;

      const outboundGroupKind = params.unattachedLegacyTaskIds?.has(row.taskId)
        ? "unattached_legacy"
        : "root";
      const rootRow =
        row.rootTaskId === row.taskId ? row : (depRowsById.get(row.rootTaskId) ?? null);
      const rootTaskTitle =
        rootRow && (!params.canViewTask || params.canViewTask(rootRow)) ? rootRow.title : null;

      const treeEntry = treeProgressCache.get(row.rootTaskId);
      const hasDescendants = Boolean(treeEntry?.parentIdSet.has(row.taskId));
      const shouldComputeSubtree = Boolean(
        params.forceSubtreeProgress ||
        row.taskId === row.rootTaskId ||
        row.parentTaskId === null ||
        hasDescendants,
      );
      const progress = computeTaskProgress({
        task: {
          taskId: row.taskId,
          status: row.status,
          acceptanceCriteria: row.acceptanceCriteria,
          links: visibleRawLinks.map((l) => ({
            ...l,
            runtimeStatus:
              hydratedLinks.find((hl) => hl.linkId === l.linkId)?.runtimeStatus ?? "unknown",
            pendingPermissions:
              hydratedLinks.find((hl) => hl.linkId === l.linkId)?.pendingPermissions ?? 0,
          })),
          executionSummary: { links: execLinkSummaries },
        },
        lastNote: lastNotesByTaskId.get(row.taskId) ?? null,
        ...(shouldComputeSubtree && treeEntry
          ? {
              treeTasks: treeEntry.nodes,
              treeTruncated: treeEntry.truncated,
              includeSubtree: true,
              isNodeVisible: (node: ComputeTaskProgressNodeInput) => {
                if (!params.canViewTask) return true;
                const rawDesc = treeEntry.rawById.get(node.taskId);
                return rawDesc ? params.canViewTask(rawDesc) : false;
              },
            }
          : { includeSubtree: false }),
      });

      if (
        row.status === "in_progress" &&
        activeCount === 0 &&
        progress.subtree &&
        progress.subtree.total > 0 &&
        treeEntry
      ) {
        const sourceThread = row.sourceThreadId
          ? this.getCachedThreadById(hydrationCtx, row.sourceThreadId)
          : null;
        const botThreads = sourceThread
          ? [sourceThread]
          : this.getCachedThreadsForBot(hydrationCtx, row.ownerBotId);
        const primaryBotThread = botThreads.find((t) => t.isPrimary) ?? botThreads[0] ?? null;
        const botLive = primaryBotThread ? liveMap?.get(primaryBotThread.agentId) : undefined;
        const isBotThreadRunning = Boolean(
          botLive &&
          (botLive.status === "running" || botLive.waitingOn > 0 || botLive.localWaitingOn > 0),
        );

        if (progress.subtree.failed > 0 && driftState !== "needs_review") {
          if (!isBotThreadRunning) {
            driftState = "needs_review";
            driftReason = "execution_failed_or_closed";
          } else {
            const fallbackMs = Date.parse(row.updatedAt) || nowMs;
            if (Math.max(0, nowMs - fallbackMs) <= BOT_TASK_DRIFT_RUNNING_GRACE_MS) {
              driftState = "settling";
              driftReason = null;
            } else {
              driftState = "needs_review";
              driftReason = "execution_failed_or_closed";
            }
          }
        } else if (
          driftState === "none" &&
          progress.subtree.settled &&
          !progress.subtree.stuck &&
          progress.subtree.done > 0
        ) {
          let maxSubtreeDoneMs = 0;
          const descIds = this.collectStrictDescendantIds(row.taskId, treeEntry);
          for (const descId of descIds) {
            const iso = treeEntry.doneCompletedAtByTaskId.get(descId);
            if (!iso) continue;
            const ms = Date.parse(iso);
            if (Number.isFinite(ms) && ms > maxSubtreeDoneMs) {
              maxSubtreeDoneMs = ms;
            }
          }
          const effectiveDoneMs =
            maxSubtreeDoneMs > 0 ? maxSubtreeDoneMs : Date.parse(row.updatedAt) || nowMs;
          const elapsedMs = Math.max(0, nowMs - effectiveDoneMs);
          const graceMs = isBotThreadRunning
            ? BOT_TASK_DRIFT_RUNNING_GRACE_MS
            : BOT_TASK_DRIFT_IDLE_GRACE_MS;
          if (elapsedMs <= graceMs) {
            driftState = "settling";
            driftReason = null;
          } else {
            driftState = "pending_confirm";
            driftReason = "subtree_finished_unconfirmed";
          }
        }
      }

      if (
        row.status === "in_progress" &&
        row.autoCreated &&
        row.autoCreateSource === "delegation" &&
        activeCount === 0 &&
        driftState !== "needs_review"
      ) {
        const ownerInboundRuns = inboundRawRuns.filter((d) => d.botId === row.ownerBotId);
        const hasActiveInboundDelegation = ownerInboundRuns.some((d) =>
          isDelegationActiveStatus(d.status),
        );
        if (!hasActiveInboundDelegation) {
          const latestSettled = pickLatestSettledDelegation(ownerInboundRuns);
          if (
            latestSettled &&
            latestSettled.status === "completed" &&
            !isDelegationTimeoutOutcome(latestSettled) &&
            (latestSettled.verdict ?? null) === null &&
            this.resolveDelegationRequiresVerdict(latestSettled, activePaseo, botById)
          ) {
            driftState = "needs_review";
            driftReason = "completed_review_delegation_missing_verdict";
          }
        }
      }

      const autoDecisionSummary = autoDecisionSummariesByTaskId.get(row.taskId);
      return {
        ...row,
        sourceThreadId: safeSourceThreadId,
        ownerBotName: botNameById.get(row.ownerBotId) ?? row.ownerBotId,
        ...(nextRunAt ? { nextRunAt } : {}),
        dependsOn,
        unmetDependencies,
        links: hydratedLinks,
        deliverables,
        executionSummary: {
          activeCount,
          terminalCount,
          failedCount,
          lastTerminalAt,
          links: execLinkSummaries,
        },
        driftState,
        driftReason,
        executorKind,
        executorKinds,
        executorTargetLabel,
        delegationRunCount,
        latestDelegationVerdict,
        delegationDepth,
        delegationDepthLimitReached,
        reopenCount,
        outboundGroupKind,
        rootTaskTitle,
        progress,
        ...(autoDecisionSummary && autoDecisionSummary.total > 0 ? { autoDecisionSummary } : {}),
        ...(threadBriefInfo
          ? {
              sourceThread: threadBriefInfo.sourceThread,
              linkedThreads: threadBriefInfo.linkedThreads,
            }
          : {}),
      };
    });

    if (!canReuseCached) {
      return hydratedRecords;
    }
    for (const record of hydratedRecords) {
      hydrationCtx.hydratedById.set(record.taskId, {
        direction: effectiveDirection,
        unattachedLegacy: Boolean(params.unattachedLegacyTaskIds?.has(record.taskId)),
        record,
      });
    }
    return params.rows.map((r) => hydrationCtx.hydratedById.get(r.taskId)!.record);
  }

  private async appendTimelineCardSafe(params: {
    threadId: string | null | undefined;
    task: BotTaskRecord;
    action: BotTaskTimelineCardAction;
    previousStatus?: BotTaskStatus | null;
    summaryOverride?: string | null;
    paseo?: PaseoApi | null;
  }): Promise<void> {
    const threadId = params.threadId?.trim();
    if (!threadId) return;
    const thread = this.memoryStore.getThread(threadId);
    if (!thread || thread.archivedAt) return;
    const activePaseo = params.paseo ?? this.getPaseo?.();
    if (!activePaseo?.agents?.ref) return;

    try {
      const handle = activePaseo.agents.ref(thread.agentId) as
        | {
            current?: () => { status?: unknown; archivedAt?: unknown } | null | undefined;
            timeline?: { append?: (item: unknown) => Promise<unknown> };
          }
        | null
        | undefined;
      const snap = handle?.current?.();
      if (snap && (snap.status === "closed" || snap.archivedAt)) {
        return;
      }
      const timeline = handle?.timeline;
      if (typeof timeline?.append !== "function") {
        return;
      }

      const data: BotTaskTimelineCardData = {
        taskId: params.task.taskId,
        rootTaskId: params.task.rootTaskId,
        botId: params.task.ownerBotId,
        title: params.task.title,
        action: params.action,
        status: params.task.status,
        ...(params.previousStatus ? { previousStatus: params.previousStatus } : {}),
        priority: params.task.priority,
        autoCreated: params.task.autoCreated,
        summarySnippet: buildCompactSummarySnippet(params.summaryOverride ?? params.task.summary),
        blockedReason: params.task.blockedReason ?? null,
        deliverablesPreview: params.task.deliverables.slice(0, 3).map((d) => ({
          kind: d.kind,
          label: d.label,
          ref: d.ref,
        })),
        eventAt: params.task.updatedAt,
      };

      await timeline.append({
        type: "plugin",
        id: `tcard_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
        kind: TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
        version: TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
        data,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[TeamCollab] Failed to append bot task timeline card (${params.task.taskId}): ${msg}`,
      );
    }
  }

  private listAllActiveTasksWithExecLinksForBots(ownerBotIds: readonly string[]): BotTaskDbRow[] {
    if (ownerBotIds.length === 0) return [];
    const all: BotTaskDbRow[] = [];
    let offset = 0;
    for (let page = 0; page < 50; page += 1) {
      const batch = this.memoryStore.listActiveTasksWithExecLinksForBots(ownerBotIds, 200, offset);
      all.push(...batch.rows);
      if (!batch.hasMore || batch.rows.length === 0) {
        break;
      }
      offset += batch.rows.length;
    }
    return all;
  }

  private listAllInProgressTasksForBots(ownerBotIds: readonly string[]): BotTaskDbRow[] {
    if (ownerBotIds.length === 0) return [];
    const all: BotTaskDbRow[] = [];
    let offset = 0;
    for (let page = 0; page < 50; page += 1) {
      const batch = this.memoryStore.listTasks({
        ownerBotIds,
        statuses: ["in_progress"],
        limit: 200,
        offset,
      });
      all.push(...batch.rows);
      if (!batch.hasMore || batch.rows.length === 0) {
        break;
      }
      offset += batch.rows.length;
    }
    return all;
  }

  private cascadeTerminalToAutoCreatedDescendants(params: {
    parent: BotTaskDbRow;
    targetStatus: "done" | "cancelled";
    liveMap: Map<string, LiveAgentMeta> | null;
    nowMs: number;
    actorId: string | null;
  }): string[] {
    const { parent, targetStatus, liveMap, nowMs, actorId } = params;
    const visited = new Set<string>([parent.taskId]);
    const cascadedIds: string[] = [];
    const queue: Array<{ taskId: string; depth: number }> = [{ taskId: parent.taskId, depth: 0 }];

    for (let i = 0; i < queue.length; i += 1) {
      const current = queue[i]!;
      if (current.depth >= BOT_TASK_MAX_TREE_DEPTH) {
        continue;
      }
      const children = this.memoryStore.listChildTasks(current.taskId);
      const nextQueueIds: string[] = [];
      const activeAutoCandidates: BotTaskDbRow[] = [];

      for (const child of children) {
        if (visited.has(child.taskId)) continue;
        visited.add(child.taskId);
        if (child.ownerBotId !== parent.ownerBotId) {
          continue;
        }
        if (isBotTaskTerminalStatus(child.status)) {
          nextQueueIds.push(child.taskId);
          continue;
        }
        if (!child.autoCreated) {
          continue;
        }
        if (isBotTaskActiveStatus(child.status)) {
          activeAutoCandidates.push(child);
        }
      }

      if (activeAutoCandidates.length > 0) {
        const hydratedCandidates = this.hydrateTaskRecords({
          rows: activeAutoCandidates,
          liveMap,
          nowMs,
        });
        for (const candidate of hydratedCandidates) {
          const execLinks = candidate.executionSummary.links;
          if (
            execLinks.length > 0 &&
            (liveMap === null ||
              execLinks.some((l) => !isBotTaskLinkTerminalRuntimeStatus(l.runtimeStatus)))
          ) {
            continue;
          }
          const cascaded = this.memoryStore.updateTask(candidate.taskId, {
            status: targetStatus,
            eventActorKind: "system",
            eventActorId: actorId,
            eventSummary: `Cascaded ${targetStatus} from parent task ${parent.taskId}`,
          });
          if (cascaded.settledDelegations.length > 0) {
            this.handleSettledStaleDelegations(
              cascaded.settledDelegations,
              cascaded.task.updatedAt,
              actorId ?? undefined,
            );
          }
          this.emitTaskChange({
            botIds: [cascaded.task.ownerBotId],
            taskId: cascaded.task.taskId,
            eventKind: "status_changed",
            updatedAt: cascaded.task.updatedAt,
          });
          nextQueueIds.push(candidate.taskId);
          cascadedIds.push(candidate.taskId);
        }
      }

      for (const nextId of nextQueueIds) {
        queue.push({ taskId: nextId, depth: current.depth + 1 });
      }
    }
    return cascadedIds;
  }

  private async inspectAndHandleLingeringAgentsOnTerminal(params: {
    taskIds: readonly string[];
    actorKind: "member" | "bot";
    actorId: string;
    callerBot?: BotDefinition | null;
    callerAgentId?: string | null;
    archiveLingeringAgents: boolean;
    liveMap: Map<string, LiveAgentMeta> | null;
    paseo?: PaseoApi | null;
    nowIso: string;
  }): Promise<BotTaskLingeringAgent[]> {
    const { taskIds, liveMap, archiveLingeringAgents, callerAgentId, callerBot, actorKind } =
      params;
    if (taskIds.length === 0) {
      return [];
    }
    const targetTaskIdSet = new Set(taskIds);
    const linksMap = this.memoryStore.listTaskLinksForTasks(taskIds);

    // Fail closed with explicit live_unavailable rows when live agent state cannot be queried.
    if (!liveMap) {
      if (!archiveLingeringAgents) {
        return [];
      }
      const fallbackByAgent = new Map<string, BotTaskLingeringAgent>();
      for (const [taskId, links] of linksMap.entries()) {
        for (const link of links) {
          if (link.relation !== "executes" && link.relation !== "delegates") {
            continue;
          }
          let agentId: string | null = null;
          let workspaceId: string | null = link.workspaceId ?? null;
          if (link.kind === "agent") {
            agentId = link.targetId;
          } else if (link.kind === "dispatch") {
            const dispatch = this.memoryStore.getBotDispatch(link.targetId);
            agentId = dispatch?.targetAgentId ?? null;
            workspaceId = workspaceId ?? dispatch?.workspaceId ?? null;
          } else if (link.kind === "delegation") {
            const delegation = this.memoryStore.getDelegation(link.targetId);
            agentId = delegation?.botAgentId ?? null;
          } else {
            continue;
          }
          if (!agentId || fallbackByAgent.has(agentId)) {
            continue;
          }
          fallbackByAgent.set(agentId, {
            agentId,
            title: link.label ?? null,
            workspaceId,
            runtimeStatus: "unknown",
            linkKind: link.kind,
            taskId,
            archived: false,
            protectedReason: "live_unavailable",
          });
        }
      }
      return Array.from(fallbackByAgent.values()).sort((a, b) =>
        a.agentId.localeCompare(b.agentId),
      );
    }
    const candidatesByAgent = new Map<
      string,
      {
        agentId: string;
        taskId: string;
        linkKind: "agent" | "dispatch" | "delegation";
        live: LiveAgentMeta;
        runtimeStatus: BotTaskLinkRuntimeStatus;
      }
    >();

    for (const [taskId, links] of linksMap.entries()) {
      for (const link of links) {
        if (link.relation !== "executes" && link.relation !== "delegates") {
          continue;
        }
        let agentId: string | null = null;
        if (link.kind === "agent") {
          agentId = link.targetId;
        } else if (link.kind === "dispatch") {
          const dispatch = this.memoryStore.getBotDispatch(link.targetId);
          agentId = dispatch?.targetAgentId ?? null;
        } else if (link.kind === "delegation") {
          const delegation = this.memoryStore.getDelegation(link.targetId);
          agentId = delegation?.botAgentId ?? null;
        } else {
          // Strictly exclude thread / origin / workspace / handoff links
          continue;
        }
        if (!agentId || candidatesByAgent.has(agentId)) {
          continue;
        }
        const live = liveMap.get(agentId);
        if (!live || live.archivedAt) {
          continue;
        }
        const rt = this.mapLiveAgentToRuntimeStatus(live);
        if (
          rt !== "initializing" &&
          rt !== "running" &&
          rt !== "waiting_permission" &&
          rt !== "needs_input"
        ) {
          continue;
        }
        candidatesByAgent.set(agentId, {
          agentId,
          taskId,
          linkKind: link.kind,
          live,
          runtimeStatus: rt,
        });
      }
    }

    if (candidatesByAgent.size === 0) {
      return [];
    }

    const sortedCandidates = Array.from(candidatesByAgent.values()).sort((a, b) => {
      const aPerm = a.runtimeStatus === "waiting_permission" ? 0 : 1;
      const bPerm = b.runtimeStatus === "waiting_permission" ? 0 : 1;
      if (aPerm !== bPerm) return aPerm - bPerm;
      return a.agentId.localeCompare(b.agentId);
    });

    const primaryAgentIds = new Set(
      this.botStore
        .listBots()
        .map((b) => b.primaryAgentId?.trim() || "")
        .filter(Boolean),
    );
    const activePaseo = params.paseo ?? this.getPaseo?.() ?? null;

    // Collect other active tasks sharing any candidate agent (via agent, dispatch, or delegation links).
    const sharedAgentIds = new Set<string>();
    const activeOtherRows = this.listAllActiveTasksWithExecLinksForBots(
      this.botStore.listBots().map((b) => b.id),
    ).filter((r) => !targetTaskIdSet.has(r.taskId));
    if (activeOtherRows.length > 0) {
      const otherLinksMap = this.memoryStore.listTaskLinksForTasks(
        activeOtherRows.map((r) => r.taskId),
      );
      for (const otherLinks of otherLinksMap.values()) {
        for (const l of otherLinks) {
          if (l.relation !== "executes" && l.relation !== "delegates") continue;
          if (l.kind === "agent" && candidatesByAgent.has(l.targetId)) {
            sharedAgentIds.add(l.targetId);
          } else if (l.kind === "dispatch") {
            const d = this.memoryStore.getBotDispatch(l.targetId);
            if (d && candidatesByAgent.has(d.targetAgentId)) {
              sharedAgentIds.add(d.targetAgentId);
            }
          } else if (l.kind === "delegation") {
            const del = this.memoryStore.getDelegation(l.targetId);
            if (del && candidatesByAgent.has(del.botAgentId)) {
              sharedAgentIds.add(del.botAgentId);
            }
          }
        }
      }
    }

    const wsSnapCache = new Map<
      string,
      {
        id?: string;
        projectId?: string | null;
        projectName?: string | null;
        projectDisplayName?: string | null;
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
        cwd?: string | null;
        metadata?: unknown;
      } | null
    >();
    const getWorkspaceSnap = async (workspaceId: string | null | undefined) => {
      const cleanId = workspaceId?.trim() || "";
      if (!cleanId || !activePaseo?.workspaces?.ref) {
        return null;
      }
      if (wsSnapCache.has(cleanId)) {
        return wsSnapCache.get(cleanId) ?? null;
      }
      try {
        const wsRef = activePaseo.workspaces.ref(cleanId);
        const snap = (await wsRef?.refresh?.().catch(() => null)) ?? wsRef?.current?.() ?? null;
        wsSnapCache.set(cleanId, snap);
        return snap;
      } catch {
        wsSnapCache.set(cleanId, null);
        return null;
      }
    };

    const botByPrimaryAgentId = new Map<string, string>();
    for (const b of this.botStore.listBots()) {
      const pId = b.primaryAgentId?.trim();
      if (pId) {
        botByPrimaryAgentId.set(pId, b.id);
      }
    }

    const isSpawnedByBot = (
      agentId: string,
      targetBotId: string,
      mergedMetadata: Record<string, unknown> | null,
    ): boolean => {
      const dispatchedBy = mergedMetadata?.[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY];
      if (typeof dispatchedBy === "string" && dispatchedBy.trim() === targetBotId) {
        return true;
      }
      const latestDispatch = this.memoryStore
        .listLatestDispatchesByTargetAgentIds([agentId])
        .get(agentId);
      if (latestDispatch?.sourceBotId === targetBotId) {
        return true;
      }
      let cursorParent = liveMap.get(agentId)?.parentAgentId ?? null;
      if (!cursorParent) {
        const refSnap = activePaseo?.agents?.ref?.(agentId) as
          | { current?: () => { parentAgentId?: unknown } | null }
          | null
          | undefined;
        const rawParent =
          typeof refSnap?.current === "function" ? refSnap.current()?.parentAgentId : null;
        cursorParent = typeof rawParent === "string" && rawParent.trim() ? rawParent.trim() : null;
      }
      const visited = new Set<string>([agentId]);
      for (let hop = 0; hop < 4 && cursorParent; hop += 1) {
        if (visited.has(cursorParent)) break;
        visited.add(cursorParent);
        const thr = this.memoryStore.getThreadByAgentId(cursorParent);
        if (thr?.botId === targetBotId) {
          return true;
        }
        if (botByPrimaryAgentId.get(cursorParent) === targetBotId) {
          return true;
        }
        const hopDispatch = this.memoryStore
          .listLatestDispatchesByTargetAgentIds([cursorParent])
          .get(cursorParent);
        if (hopDispatch?.sourceBotId === targetBotId) {
          return true;
        }
        let nextParent = liveMap.get(cursorParent)?.parentAgentId ?? null;
        if (!nextParent) {
          const hopRef = activePaseo?.agents?.ref?.(cursorParent) as
            | { current?: () => { parentAgentId?: unknown } | null }
            | null
            | undefined;
          const rawNext =
            typeof hopRef?.current === "function" ? hopRef.current()?.parentAgentId : null;
          nextParent = typeof rawNext === "string" && rawNext.trim() ? rawNext.trim() : null;
        }
        cursorParent = nextParent;
      }
      return false;
    };

    const normalizeOwnerBotId = (rawId: string): string => {
      const trimmed = rawId.trim();
      return trimmed.startsWith("bot:") ? trimmed.slice(4) : trimmed;
    };

    const results: BotTaskLingeringAgent[] = [];
    let archivedAny = false;
    for (const cand of sortedCandidates) {
      let protectedReason: BotTaskLingeringProtectedReason | null = null;
      const agentHandle = activePaseo?.agents?.ref?.(cand.agentId) as
        | {
            current?: () => {
              cwd?: string | null;
              parentAgentId?: string | null;
              metadata?: Record<string, unknown> | null;
              labels?: Record<string, unknown> | null;
            } | null;
            archive?: () => Promise<unknown>;
          }
        | null
        | undefined;
      const snap =
        typeof agentHandle?.current === "function" ? (agentHandle.current() ?? null) : null;
      const mergedMetadata: Record<string, unknown> | null =
        cand.live.metadata || snap?.metadata ? { ...snap?.metadata, ...cand.live.metadata } : null;
      const mergedLabels: Record<string, unknown> | null =
        cand.live.labels || snap?.labels ? { ...snap?.labels, ...cand.live.labels } : null;
      const mergedCwd =
        cand.live.cwd ??
        (typeof snap?.cwd === "string" && snap.cwd.trim() ? snap.cwd.trim() : null);

      if (
        this.memoryStore.getThreadByAgentId(cand.agentId) ||
        primaryAgentIds.has(cand.agentId) ||
        isInternalBotAgentRecord({ metadata: mergedMetadata, labels: mergedLabels }) ||
        isManagedBotMetadata(mergedMetadata)
      ) {
        protectedReason = "managed_bot_thread";
      } else if (callerAgentId && cand.agentId === callerAgentId) {
        protectedReason = "self_agent";
      } else if (sharedAgentIds.has(cand.agentId)) {
        protectedReason = "shared_with_active_task";
      } else {
        const agentOwner = parseWorkspaceOwnerMetadata(mergedMetadata);
        const wsSnap = await getWorkspaceSnap(cand.live.workspaceId);
        const wsOwner = parseWorkspaceOwnerMetadata(wsSnap?.metadata);
        const effectiveOwner = agentOwner ?? wsOwner;

        if (actorKind === "member") {
          const taskOwnerBotId = this.memoryStore.getTask(cand.taskId)?.ownerBotId ?? null;
          const spawnedByTaskBot = Boolean(
            taskOwnerBotId && isSpawnedByBot(cand.agentId, taskOwnerBotId, mergedMetadata),
          );
          const isOtherMemberPrivate =
            agentOwner?.kind === "member" && agentOwner.id.trim() !== params.actorId;
          const ownedByMember =
            effectiveOwner?.kind === "member" && effectiveOwner.id.trim() === params.actorId;
          const ownedByEditableBot = (() => {
            if (effectiveOwner?.kind !== "bot") return false;
            const targetBot = this.botStore.getBot(normalizeOwnerBotId(effectiveOwner.id));
            return Boolean(targetBot && this.canMemberWriteBot(targetBot, params.actorId));
          })();
          if (
            isOtherMemberPrivate ||
            (!spawnedByTaskBot && !ownedByMember && !ownedByEditableBot)
          ) {
            protectedReason = "policy_denied";
          }
        } else if (actorKind === "bot" && callerBot) {
          const spawnedByCallerBot = isSpawnedByBot(cand.agentId, callerBot.id, mergedMetadata);
          const ownedByCallerBot =
            effectiveOwner?.kind === "bot" &&
            normalizeOwnerBotId(effectiveOwner.id) === callerBot.id;
          const wsLike = wsSnap as {
            projectId?: string | null;
            projectName?: string | null;
            projectDisplayName?: string | null;
            workspaceDirectory?: string | null;
            projectRootPath?: string | null;
            cwd?: string | null;
          } | null;
          const wsDir =
            wsLike?.workspaceDirectory ?? wsLike?.projectRootPath ?? wsLike?.cwd ?? null;
          const projectCandidates = [
            cand.live.workspaceId,
            wsLike?.projectId ?? null,
            wsLike?.projectName ?? null,
            wsLike?.projectDisplayName ?? null,
            wsDir,
            wsDir ? path.basename(wsDir) : null,
            mergedCwd,
            mergedCwd ? path.basename(mergedCwd) : null,
          ];
          if (
            callerBot.guardrails.writePolicy === "confirm" ||
            (!spawnedByCallerBot && !ownedByCallerBot) ||
            (callerBot.guardrails.allowedProjectKeys.length > 0 &&
              !isProjectAllowedByGuardrails(callerBot.guardrails, projectCandidates))
          ) {
            protectedReason = "policy_denied";
          }
        }

        if (
          protectedReason === null &&
          archiveLingeringAgents &&
          typeof agentHandle?.archive !== "function"
        ) {
          protectedReason = "live_unavailable";
        }
      }

      if (!archiveLingeringAgents || protectedReason !== null) {
        results.push({
          agentId: cand.agentId,
          title: cand.live.title,
          workspaceId: cand.live.workspaceId,
          runtimeStatus: cand.runtimeStatus,
          linkKind: cand.linkKind,
          taskId: cand.taskId,
          archived: false,
          protectedReason,
        });
        continue;
      }

      try {
        await agentHandle!.archive!();
        archivedAny = true;
        this.memoryStore.appendTaskEvent({
          taskId: cand.taskId,
          eventKind: "updated",
          actorKind: "system",
          actorId: params.actorId,
          summary: `Archived lingering sub-agent ${cand.agentId}`,
          detailJson: JSON.stringify({
            agentId: cand.agentId,
            previousStatus: cand.runtimeStatus,
            linkKind: cand.linkKind,
          }),
          createdAt: params.nowIso,
        });
        results.push({
          agentId: cand.agentId,
          title: cand.live.title,
          workspaceId: cand.live.workspaceId,
          runtimeStatus: cand.runtimeStatus,
          linkKind: cand.linkKind,
          taskId: cand.taskId,
          archived: true,
          protectedReason: null,
        });
      } catch (err) {
        results.push({
          agentId: cand.agentId,
          title: cand.live.title,
          workspaceId: cand.live.workspaceId,
          runtimeStatus: cand.runtimeStatus,
          linkKind: cand.linkKind,
          taskId: cand.taskId,
          archived: false,
          protectedReason: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (!archiveLingeringAgents && results.length > 0) {
      console.warn(
        `[TeamCollab] Task(s) ${taskIds.join(",")} entered terminal state with ${results.length} active lingering sub-agent(s): ${results.map((r) => `${r.agentId}(${r.runtimeStatus})`).join(", ")}`,
      );
    }
    if (archivedAny) {
      this.invalidateLiveAgentCache();
      const affectedBots = new Set<string>();
      for (const id of taskIds) {
        const row = this.memoryStore.getTask(id);
        if (row) affectedBots.add(row.ownerBotId);
      }
      if (affectedBots.size > 0) {
        this.emitTaskChange({
          botIds: Array.from(affectedBots),
          taskId: taskIds[0] ?? null,
          eventKind: "updated",
          updatedAt: params.nowIso,
        });
      }
    }

    return results;
  }

  private listAllTasksMatching(filters: {
    ownerBotIds?: readonly string[];
    requesterId?: string;
    requesterIds?: readonly string[];
    statuses?: readonly BotTaskStatus[];
    rootTaskId?: string;
    sourceThreadId?: string;
    search?: string;
    includeClosed?: boolean;
  }): BotTaskDbRow[] {
    const out: BotTaskDbRow[] = [];
    let offset = 0;
    for (let page = 0; page < 10; page += 1) {
      const batch = this.memoryStore.listTasks({
        ...filters,
        limit: 200,
        offset,
      });
      out.push(...batch.rows);
      if (!batch.hasMore || batch.rows.length === 0) {
        break;
      }
      offset += batch.rows.length;
    }
    return out;
  }

  private collectOutboundCandidates(params: {
    visibleBotIds: readonly string[];
    visibleBotIdSet: ReadonlySet<string>;
    statuses?: readonly BotTaskStatus[];
    rootTaskId?: string;
    sourceThreadId?: string;
    search?: string;
    includeClosed?: boolean;
    canViewMemberTask: (row: BotTaskDbRow) => boolean;
  }): { candidateRows: BotTaskDbRow[]; unattachedLegacyTaskIds: Set<string> } {
    const byId = new Map<string, BotTaskDbRow>();
    const unattachedLegacyTaskIds = new Set<string>();
    const statusFilter =
      params.statuses && params.statuses.length > 0 ? new Set(params.statuses) : null;
    const searchNeedle = params.search?.trim().toLowerCase() || "";
    const matchesRowFilters = (row: BotTaskDbRow): boolean => {
      if (!params.canViewMemberTask(row)) return false;
      if (statusFilter) {
        if (!statusFilter.has(row.status)) return false;
      } else if (!params.includeClosed && !isBotTaskActiveStatus(row.status)) {
        return false;
      }
      if (params.rootTaskId && row.rootTaskId !== params.rootTaskId) return false;
      if (params.sourceThreadId && row.sourceThreadId !== params.sourceThreadId) return false;
      if (searchNeedle) {
        const hit =
          row.title.toLowerCase().includes(searchNeedle) ||
          row.summary.toLowerCase().includes(searchNeedle) ||
          row.taskId.toLowerCase().includes(searchNeedle);
        if (!hit) return false;
      }
      return true;
    };

    const ownedRows = this.listAllTasksMatching({
      ownerBotIds: params.visibleBotIds,
      statuses: params.statuses,
      rootTaskId: params.rootTaskId,
      sourceThreadId: params.sourceThreadId,
      search: params.search,
      includeClosed: params.includeClosed,
    });
    for (const row of ownedRows) {
      if (params.canViewMemberTask(row)) {
        byId.set(row.taskId, row);
      }
    }

    const requesterIds = params.visibleBotIds.map((botId) => `bot:${botId}`);
    for (let offset = 0; offset < requesterIds.length; offset += 400) {
      const chunk = requesterIds.slice(offset, offset + 400);
      const requestedRows = this.listAllTasksMatching({
        requesterIds: chunk,
        statuses: params.statuses,
        rootTaskId: params.rootTaskId,
        sourceThreadId: params.sourceThreadId,
        search: params.search,
        includeClosed: params.includeClosed,
      });
      for (const row of requestedRows) {
        const reqBotId = row.requesterId?.startsWith("bot:") ? row.requesterId.slice(4) : null;
        if (
          row.parentTaskId === null &&
          reqBotId &&
          params.visibleBotIdSet.has(reqBotId) &&
          row.ownerBotId !== reqBotId &&
          matchesRowFilters(row)
        ) {
          byId.set(row.taskId, row);
          unattachedLegacyTaskIds.add(row.taskId);
        }
      }
    }

    const callerBotsByTaskId = this.memoryStore.listCrossBotDelegationTaskIds(
      params.visibleBotIds,
      {
        activeOnly: !params.includeClosed && !statusFilter,
        limit: 500,
      },
    );
    if (callerBotsByTaskId.size > 0) {
      for (const row of this.memoryStore.getTasksByIds(Array.from(callerBotsByTaskId.keys()))) {
        if (row.parentTaskId !== null) continue;
        const callers = callerBotsByTaskId.get(row.taskId);
        if (!callers) continue;
        let isCrossBot = false;
        for (const callerId of callers) {
          if (callerId !== row.ownerBotId) {
            isCrossBot = true;
            break;
          }
        }
        if (isCrossBot && matchesRowFilters(row)) {
          byId.set(row.taskId, row);
          unattachedLegacyTaskIds.add(row.taskId);
        }
      }
    }

    return {
      candidateRows: Array.from(byId.values()),
      unattachedLegacyTaskIds,
    };
  }

  private sortTaskRecordsForList(tasks: BotTaskRecord[]): BotTaskRecord[] {
    return [...tasks].sort((a, b) => compareBotTasksBySortMode(a, b, "default"));
  }

  // ======================== Member RPC Operations ========================

  async listTasksForMember(params: {
    actorMemberId?: string | null;
    botId?: string;
    direction?: BotTaskListDirection;
    statuses?: readonly BotTaskStatus[];
    onlyDriftAlert?: boolean;
    driftStates?: readonly ("pending_confirm" | "needs_review")[];
    includeWaitingPermission?: boolean;
    rootTaskId?: string;
    sourceThreadId?: string;
    search?: string;
    includeClosed?: boolean;
    limit?: number;
    cursor?: string;
    paseo?: PaseoApi | null;
    nowMs?: number;
  }): Promise<{
    hostId: string;
    tasks: BotTaskRecord[];
    counts: BotTaskListCounts;
    legacyUnlinkedDelegations: BotTaskDelegationRun[];
    nextCursor: string | null;
  }> {
    const nowMs = params.nowMs ?? Date.now();
    const direction: BotTaskListDirection = params.direction ?? "received";
    const allBots = this.botStore.listBots();
    const hydrationCtx = this.createTaskHydrationContext(allBots);
    const botsById = hydrationCtx.botById;
    const visibleBotIds: string[] = [];

    if (params.botId) {
      const targetBot = botsById.get(params.botId) ?? null;
      if (!targetBot) {
        throw new Error(`Bot '${params.botId}' not found.`);
      }
      if (!this.assertMemberCanViewBot(targetBot, params.actorMemberId)) {
        throw new Error(`Permission denied: cannot view tasks for bot '${params.botId}'.`);
      }
      visibleBotIds.push(targetBot.id);
    } else {
      for (const bot of allBots) {
        if (this.assertMemberCanViewBot(bot, params.actorMemberId)) {
          visibleBotIds.push(bot.id);
        }
      }
    }
    const visibleBotIdSet = new Set(visibleBotIds);
    const sortedVisibleBotIds = Array.from(visibleBotIdSet).sort();

    const offset = params.cursor ? Math.max(0, Number.parseInt(params.cursor, 10) || 0) : 0;
    const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 50)));
    const { map: liveMap, version: liveSnapshotVersion } =
      await this.fetchLiveAgentsMetaWithVersion(params.paseo, nowMs);

    const canViewMemberTask = (row: BotTaskDbRow) =>
      this.isTaskVisibleToMember(row, params.actorMemberId, hydrationCtx.botById);
    const canViewThreadBot = this.makeMemberThreadBotViewer(
      params.actorMemberId,
      hydrationCtx.botById,
    );
    const loadActiveLinked = (knownActiveCount?: number) => {
      const baseCounts =
        knownActiveCount === undefined
          ? this.memoryStore.getTaskCountsForBots(visibleBotIds)
          : null;
      const activeCount = knownActiveCount ?? baseCounts!.active;
      const activeCandidateMap = new Map<string, BotTaskDbRow>();
      if (activeCount > 0) {
        for (const r of this.listAllActiveTasksWithExecLinksForBots(visibleBotIds)) {
          activeCandidateMap.set(r.taskId, r);
        }
        for (const r of this.listAllInProgressTasksForBots(visibleBotIds)) {
          if (!activeCandidateMap.has(r.taskId)) {
            activeCandidateMap.set(r.taskId, r);
          }
        }
      }
      const activeLinkedRows = Array.from(activeCandidateMap.values());
      const hydrated = this.hydrateTaskRecords({
        rows: activeLinkedRows,
        liveMap,
        nowMs,
        paseo: params.paseo,
        canViewTask: canViewMemberTask,
        canViewThreadBot,
        direction,
        hydrationCtx,
      });
      return { baseCounts, hydrated };
    };

    let hydratedActiveLinked: BotTaskRecord[] | null = null;
    let activeOutboundCandidates: {
      candidateRows: BotTaskDbRow[];
      unattachedLegacyTaskIds: Set<string>;
    } | null = null;

    const countsCacheKey = buildCanonicalRpcCacheKey({
      actorMemberId: params.actorMemberId?.trim().toLowerCase() ?? null,
      visibleBotIds: sortedVisibleBotIds,
      liveVersion: liveSnapshotVersion,
      writeGen: this.memoryStore.getTaskWriteGeneration(),
      invalidationGen: this.taskCountsInvalidationGen,
    });
    const counts = await this.getOrComputeDerivedTaskCounts(countsCacheKey, nowMs, () => {
      const { baseCounts, hydrated } = loadActiveLinked();
      hydratedActiveLinked = hydrated;

      const driftTaskIds = new Set<string>();
      const pendingConfirmTaskIds = new Set<string>();
      const waitingPermissionTaskIds = new Set<string>();
      for (const t of hydrated) {
        if (t.driftState === "needs_review") {
          driftTaskIds.add(t.taskId);
        } else if (t.driftState === "pending_confirm") {
          pendingConfirmTaskIds.add(t.taskId);
        }
        if (hasBotTaskPendingPermission(t)) {
          waitingPermissionTaskIds.add(t.taskId);
        }
      }

      const outboundCandidates = this.collectOutboundCandidates({
        visibleBotIds,
        visibleBotIdSet,
        includeClosed: false,
        canViewMemberTask,
      });
      activeOutboundCandidates = outboundCandidates;

      const activeOutboundTaskIds = new Set<string>();
      const ownedNeedingHydration: BotTaskDbRow[] = [];
      for (const row of outboundCandidates.candidateRows) {
        if (outboundCandidates.unattachedLegacyTaskIds.has(row.taskId)) {
          activeOutboundTaskIds.add(row.taskId);
          continue;
        }
        const alreadyHydrated = hydrationCtx.hydratedById.get(row.taskId);
        if (alreadyHydrated && !alreadyHydrated.unattachedLegacy) {
          if (
            visibleBotIdSet.has(alreadyHydrated.record.ownerBotId) &&
            alreadyHydrated.record.executorKind !== "self"
          ) {
            activeOutboundTaskIds.add(row.taskId);
          }
          continue;
        }
        ownedNeedingHydration.push(row);
      }
      if (ownedNeedingHydration.length > 0) {
        const hydratedOwned = this.hydrateTaskRecords({
          rows: ownedNeedingHydration,
          liveMap,
          nowMs,
          canViewTask: canViewMemberTask,
          canViewThreadBot,
          direction: direction === "all" ? "all" : "outbound",
          unattachedLegacyTaskIds: outboundCandidates.unattachedLegacyTaskIds,
          hydrationCtx,
        });
        for (const t of hydratedOwned) {
          if (visibleBotIdSet.has(t.ownerBotId) && t.executorKind !== "self") {
            activeOutboundTaskIds.add(t.taskId);
          }
        }
      }

      return {
        ...baseCounts!,
        driftAlert: driftTaskIds.size,
        pendingConfirm: pendingConfirmTaskIds.size,
        waitingPermission: waitingPermissionTaskIds.size,
        receivedActive: baseCounts!.active,
        outboundActive: activeOutboundTaskIds.size,
      };
    });

    const legacyUnlinkedDelegations: BotTaskDelegationRun[] = [];
    if (direction === "outbound" || direction === "all") {
      const orphanRawById = new Map<string, BotDelegationRecord>();
      for (const botId of visibleBotIds) {
        for (const orphan of this.memoryStore.listOrphanDelegationsByCallerBotId(botId, 100)) {
          if (!orphanRawById.has(orphan.delegationId)) {
            orphanRawById.set(orphan.delegationId, orphan);
          }
        }
      }
      const runs = this.toVisibleDelegationRuns(
        Array.from(orphanRawById.values()),
        canViewThreadBot,
      );
      runs.sort((a, b) => {
        const cmp = b.createdAt.localeCompare(a.createdAt);
        if (cmp !== 0) return cmp;
        return b.delegationId.localeCompare(a.delegationId);
      });
      legacyUnlinkedDelegations.push(...runs);
    }

    const hasDriftStatesFilter = (params.driftStates?.length ?? 0) > 0;
    const includeWaitingPermission = params.includeWaitingPermission === true;
    const allowedDriftStates = new Set<BotTaskDriftState>(
      params.onlyDriftAlert ? ["needs_review"] : (params.driftStates ?? []),
    );
    const matchesDriftAndPerm = (t: BotTaskRecord): boolean => {
      const matchesDrift = allowedDriftStates.has(t.driftState);
      const matchesPerm = includeWaitingPermission && hasBotTaskPendingPermission(t);
      return matchesDrift || matchesPerm;
    };

    if (direction === "outbound" || direction === "all") {
      const hasOutboundFilters =
        Boolean(params.includeClosed) ||
        Boolean(params.statuses && params.statuses.length > 0) ||
        Boolean(params.rootTaskId) ||
        Boolean(params.sourceThreadId) ||
        Boolean(params.search?.trim());
      const collected =
        !hasOutboundFilters && activeOutboundCandidates
          ? activeOutboundCandidates
          : this.collectOutboundCandidates({
              visibleBotIds,
              visibleBotIdSet,
              statuses: params.statuses,
              rootTaskId: params.rootTaskId,
              sourceThreadId: params.sourceThreadId,
              search: params.search,
              includeClosed: params.includeClosed,
              canViewMemberTask,
            });
      const hydratedAll = this.hydrateTaskRecords({
        rows: collected.candidateRows,
        liveMap,
        nowMs,
        canViewTask: canViewMemberTask,
        canViewThreadBot,
        direction,
        unattachedLegacyTaskIds: collected.unattachedLegacyTaskIds,
        hydrationCtx,
      });
      let filtered = hydratedAll.filter((t) => {
        if (direction === "outbound") {
          const isOutbound =
            (visibleBotIdSet.has(t.ownerBotId) && t.executorKind !== "self") ||
            collected.unattachedLegacyTaskIds.has(t.taskId);
          if (!isOutbound) return false;
        }
        if (params.onlyDriftAlert || hasDriftStatesFilter || includeWaitingPermission) {
          return matchesDriftAndPerm(t);
        }
        return true;
      });
      filtered = this.sortTaskRecordsForList(filtered);
      const slice = filtered.slice(offset, offset + limit);
      const nextCursor =
        offset + slice.length < filtered.length ? String(offset + slice.length) : null;
      return {
        hostId: this.getHostId(),
        tasks: slice,
        counts,
        legacyUnlinkedDelegations,
        nextCursor,
      };
    }

    if (params.onlyDriftAlert || hasDriftStatesFilter || includeWaitingPermission) {
      const prioRank: Readonly<Record<BotTaskPriority, number>> = {
        urgent: 0,
        high: 1,
        normal: 2,
        low: 3,
      };
      const tierRank = (t: BotTaskRecord): number => {
        if (hasBotTaskPendingPermission(t)) return 0;
        if (t.driftState === "needs_review") return 1;
        if (t.driftState === "pending_confirm") return 2;
        return 3;
      };
      const activeLinkedForFilter =
        hydratedActiveLinked ?? loadActiveLinked(counts.active).hydrated;
      const filtered = activeLinkedForFilter
        .filter((t) => {
          if (!matchesDriftAndPerm(t)) return false;
          if (params.rootTaskId && t.rootTaskId !== params.rootTaskId) return false;
          if (params.sourceThreadId && t.sourceThreadId !== params.sourceThreadId) return false;
          if (params.search?.trim()) {
            const needle = params.search.trim().toLowerCase();
            return (
              t.title.toLowerCase().includes(needle) ||
              t.summary.toLowerCase().includes(needle) ||
              t.taskId.toLowerCase().includes(needle)
            );
          }
          return true;
        })
        .sort((a, b) => {
          const tierDiff = tierRank(a) - tierRank(b);
          if (tierDiff !== 0) return tierDiff;
          if (tierRank(a) === 0) {
            const permDiff = countBotTaskPendingPermissions(b) - countBotTaskPendingPermissions(a);
            if (permDiff !== 0) return permDiff;
          }
          const prioDiff = prioRank[a.priority] - prioRank[b.priority];
          if (prioDiff !== 0) return prioDiff;
          const updDiff = b.updatedAt.localeCompare(a.updatedAt);
          if (updDiff !== 0) return updDiff;
          return a.taskId.localeCompare(b.taskId);
        });
      const slice = filtered.slice(offset, offset + limit);
      const nextCursor =
        offset + slice.length < filtered.length ? String(offset + slice.length) : null;
      return {
        hostId: this.getHostId(),
        tasks: slice,
        counts,
        legacyUnlinkedDelegations,
        nextCursor,
      };
    }

    const queried = this.memoryStore.listTasks({
      ownerBotIds: visibleBotIds,
      statuses: params.statuses,
      rootTaskId: params.rootTaskId,
      sourceThreadId: params.sourceThreadId,
      search: params.search,
      includeClosed: params.includeClosed,
      limit,
      offset,
    });

    const hydrated = this.hydrateTaskRecords({
      rows: queried.rows,
      liveMap,
      nowMs,
      paseo: params.paseo,
      canViewTask: canViewMemberTask,
      canViewThreadBot,
      direction,
      hydrationCtx,
    });

    return {
      hostId: this.getHostId(),
      tasks: hydrated,
      counts,
      legacyUnlinkedDelegations,
      nextCursor: queried.hasMore ? String(offset + queried.rows.length) : null,
    };
  }

  async getTaskForMember(params: {
    actorMemberId?: string | null;
    taskId: string;
    paseo?: PaseoApi | null;
    nowMs?: number;
  }): Promise<{ found: boolean; detail: BotTaskDetail | null; canEdit: boolean }> {
    const raw = this.memoryStore.getTask(params.taskId);
    if (!raw) {
      return { found: false, detail: null, canEdit: false };
    }
    const ownerBot = this.botStore.getBot(raw.ownerBotId);
    if (!this.assertMemberCanViewBot(ownerBot, params.actorMemberId, raw.requesterId)) {
      throw new Error(`Permission denied: cannot view task '${params.taskId}'.`);
    }
    const canEdit = ownerBot ? this.canMemberWriteBot(ownerBot, params.actorMemberId) : false;
    const nowMs = params.nowMs ?? Date.now();
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo, nowMs);
    const canViewMemberTask = (row: BotTaskDbRow) =>
      this.isTaskVisibleToMember(row, params.actorMemberId);
    const canViewThreadBot = this.makeMemberThreadBotViewer(params.actorMemberId);
    const [task] = this.hydrateTaskRecords({
      rows: [raw],
      liveMap,
      nowMs,
      paseo: params.paseo,
      canViewTask: canViewMemberTask,
      canViewThreadBot,
      forceSubtreeProgress: true,
    });
    if (!task) {
      return { found: false, detail: null, canEdit: false };
    }

    const events = this.redactTaskEventsForViewer(
      raw.taskId,
      this.memoryStore.listTaskEvents(raw.taskId, 50),
      canViewThreadBot,
    );
    const inboundDelegations = this.toVisibleDelegationRuns(
      this.memoryStore.listDelegationsByTaskId(raw.taskId),
      canViewThreadBot,
    );
    const outboundRaw: BotDelegationRecord[] = [
      ...this.memoryStore.listDelegationsByCallerTaskId(raw.taskId),
    ];
    for (const link of task.links) {
      if (link.kind === "delegation" && link.relation === "delegates") {
        const del = this.memoryStore.getDelegation(link.targetId);
        if (del && del.botId !== raw.ownerBotId) {
          outboundRaw.push(del);
        }
      }
    }
    const outboundDelegations = this.toVisibleDelegationRuns(outboundRaw, canViewThreadBot);
    const parentRaw = raw.parentTaskId ? this.memoryStore.getTask(raw.parentTaskId) : null;
    const parentVisible =
      parentRaw &&
      this.assertMemberCanViewBot(
        this.botStore.getBot(parentRaw.ownerBotId),
        params.actorMemberId,
        parentRaw.requesterId,
      )
        ? parentRaw
        : null;

    const childRaws = this.memoryStore
      .listChildTasks(raw.taskId)
      .filter((child) =>
        this.assertMemberCanViewBot(
          this.botStore.getBot(child.ownerBotId),
          params.actorMemberId,
          child.requesterId,
        ),
      );
    const childHydrated = this.hydrateTaskRecords({
      rows: childRaws,
      liveMap,
      nowMs,
      canViewTask: canViewMemberTask,
      canViewThreadBot,
    });

    const completedItems = this.buildCompletedItemsForTask({
      rootTask: raw,
      canViewTask: canViewMemberTask,
      canViewBot: canViewThreadBot,
    });

    return {
      found: true,
      canEdit,
      detail: {
        task,
        events,
        parentTask: parentVisible
          ? {
              taskId: parentVisible.taskId,
              title: parentVisible.title,
              status: parentVisible.status,
              ownerBotId: parentVisible.ownerBotId,
            }
          : null,
        childTasks: [...childHydrated].sort(compareChildTasksStable).map((c) => {
          const activeFailLink =
            c.executionSummary.failedCount > 0
              ? c.executionSummary.links.find(
                  (l) =>
                    !l.superseded &&
                    isBotTaskLinkFailureRuntimeStatus(l.runtimeStatus) &&
                    Boolean(l.failureReason),
                )
              : undefined;
          return {
            taskId: c.taskId,
            title: c.title,
            status: c.status,
            ownerBotId: c.ownerBotId,
            driftState: c.driftState,
            createdAt: c.createdAt,
            startedAt: c.startedAt,
            completedAt: c.completedAt,
            updatedAt: c.updatedAt,
            ...(c.nextRunAt ? { nextRunAt: c.nextRunAt } : {}),
            failedCount: c.executionSummary.failedCount,
            ...(activeFailLink?.failureReason
              ? { failureReason: activeFailLink.failureReason }
              : {}),
          };
        }),
        delegations: inboundDelegations,
        outboundDelegations,
        completedItems,
        decisions: this.memoryStore.listTaskDecisions(
          raw.taskId,
          DECISION_PROXY_LIMITS.DETAIL_DECISIONS_DEFAULT_LIMIT,
        ),
      },
    };
  }

  async createTaskForMember(params: {
    actorMemberId: string;
    ownerBotId: string;
    title: string;
    summary?: string;
    status?: BotTaskStatus;
    priority?: BotTaskPriority;
    parentTaskId?: string | null;
    dependsOn?: readonly string[];
    openspecRef?: string | null;
    blockedReason?: string | null;
    iconKey?: BotTaskIconKey | null;
    acceptanceCriteria?: readonly BotTaskAcceptanceCriterionInput[];
    sourceThreadId?: string | null;
    sourceAgentId?: string | null;
    paseo?: PaseoApi | null;
  }): Promise<{ ok: boolean; task: BotTaskRecord }> {
    const actor = params.actorMemberId.trim();
    if (!actor) {
      throw new Error("Permission denied: actorMemberId is required to create a task.");
    }
    const ownerBot = this.botStore.getBot(params.ownerBotId);
    if (!ownerBot) {
      throw new Error(`Target bot '${params.ownerBotId}' not found.`);
    }
    if (!this.canMemberWriteBot(ownerBot, actor)) {
      throw new Error(`Permission denied: cannot create tasks for bot '${params.ownerBotId}'.`);
    }
    this.assertMemberCanReferenceTasks(actor, params.parentTaskId, params.dependsOn);
    const nextStatus: BotTaskStatus = params.status ?? "pending";
    const isTaskActive = isBotTaskActiveStatus(nextStatus);
    let boundThread: BotThreadSummary | null = null;
    let boundThreadNeedsReopen = false;
    let boundThreadIsBestEffort = false;
    const reopenedBotIds: string[] = [];
    if (params.sourceThreadId?.trim()) {
      const bindRes = await this.validateSourceThreadBindingBeforeWrite({
        threadId: params.sourceThreadId,
        expectedBotId: ownerBot.id,
        isTaskActive,
        paseo: params.paseo,
      });
      boundThread = bindRes.thread;
      boundThreadNeedsReopen = bindRes.needsReopen;
      boundThreadIsBestEffort = false;
    } else if (params.sourceAgentId?.trim()) {
      const bindRes = await this.resolveImplicitSourceThreadByAgentId({
        sourceAgentId: params.sourceAgentId,
        expectedBotId: ownerBot.id,
        isTaskActive,
        paseo: params.paseo,
      });
      if (bindRes) {
        boundThread = bindRes.thread;
        boundThreadNeedsReopen = bindRes.needsReopen;
        boundThreadIsBestEffort = true;
      }
    }

    const created = this.memoryStore.createTask({
      parentTaskId: params.parentTaskId ?? null,
      title: params.title,
      summary: params.summary ?? "",
      status: nextStatus,
      priority: params.priority ?? "normal",
      ownerBotId: ownerBot.id,
      requesterKind: "member",
      requesterId: actor,
      sourceThreadId: boundThread?.threadId ?? null,
      sourceAgentId: params.sourceAgentId ?? null,
      openspecRef: params.openspecRef ?? null,
      blockedReason: params.blockedReason ?? null,
      iconKey: params.iconKey ?? null,
      acceptanceCriteria: params.acceptanceCriteria,
      autoCreated: false,
      autoCreateSource: null,
      dependsOn: params.dependsOn,
      initialLinks: boundThread
        ? [
            {
              kind: "thread",
              targetId: boundThread.threadId,
              hostId: this.getHostId(),
              targetBotId: ownerBot.id,
              relation: "origin",
              label: boundThread.title,
            },
          ]
        : undefined,
      eventActorKind: "member",
      eventActorId: actor,
    });

    if (boundThread && boundThreadNeedsReopen) {
      reopenedBotIds.push(
        ...(boundThreadIsBestEffort
          ? await this.commitBestEffortThreadReopenAfterWrite({
              threadId: boundThread.threadId,
              expectedBotId: ownerBot.id,
              paseo: params.paseo,
            })
          : await this.commitExplicitThreadReopenAfterWrite({
              threadId: boundThread.threadId,
              expectedBotId: ownerBot.id,
              paseo: params.paseo,
            })),
      );
    }

    if (isTaskActive && params.parentTaskId?.trim()) {
      reopenedBotIds.push(
        ...(await this.reopenTasksCompletedThreadsForTaskTree([created.taskId], params.paseo)),
      );
    }

    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const [task] = this.hydrateTaskRecords({
      rows: [created],
      liveMap,
      nowMs: Date.now(),
      canViewTask: (row) => this.isTaskVisibleToMember(row, actor),
      canViewThreadBot: this.makeMemberThreadBotViewer(actor),
    });
    if (task!.sourceThreadId) {
      await this.appendTimelineCardSafe({
        threadId: task!.sourceThreadId,
        task: task!,
        action: task!.autoCreated ? "auto_created" : "created",
        paseo: params.paseo,
      });
    }
    this.emitTaskChange({
      botIds: [ownerBot.id, ...reopenedBotIds],
      taskId: task!.taskId,
      eventKind: task!.autoCreated ? "auto_created" : "created",
      updatedAt: task!.updatedAt,
    });
    // NOTE: Manually creating a `pending` task MUST NOT reload/interrupt open idle bot sessions (Preserves Prompt Cache).
    return { ok: true, task: task! };
  }

  async updateTaskForMember(params: {
    actorMemberId: string;
    taskId: string;
    title?: string;
    summary?: string;
    status?: BotTaskStatus;
    priority?: BotTaskPriority;
    ownerBotId?: string;
    parentTaskId?: string | null;
    sourceThreadId?: string | null;
    dependsOn?: readonly string[];
    blockedReason?: string | null;
    openspecRef?: string | null;
    iconKey?: BotTaskIconKey | null;
    acceptanceCriteria?: readonly BotTaskAcceptanceCriterionInput[];
    progressNote?: string;
    deliverablesAdd?: readonly BotTaskDeliverableInput[];
    deliverablesRemoveIds?: readonly string[];
    archiveLingeringAgents?: boolean;
    expectedUpdatedAt?: string | null;
    eventKind?: BotTaskEventKind;
    eventSummary?: string;
    eventDetailJson?: string | null;
    paseo?: PaseoApi | null;
  }): Promise<{
    ok: boolean;
    task: BotTaskRecord;
    lingeringAgents?: BotTaskLingeringAgent[];
    eventId?: string | null;
  }> {
    const actor = params.actorMemberId.trim();
    if (!actor) {
      throw new Error("Permission denied: actorMemberId is required to update a task.");
    }
    const existing = this.memoryStore.getTask(params.taskId);
    if (!existing) {
      throw new Error(`Task '${params.taskId}' not found.`);
    }
    const currentBot = this.botStore.getBot(existing.ownerBotId);
    if (!currentBot || !this.canMemberWriteBot(currentBot, actor)) {
      throw new Error(`Permission denied: cannot update tasks for bot '${existing.ownerBotId}'.`);
    }
    let nextOwnerBot: BotDefinition | null = null;
    if (params.ownerBotId && params.ownerBotId !== existing.ownerBotId) {
      nextOwnerBot = this.botStore.getBot(params.ownerBotId);
      if (!nextOwnerBot) {
        throw new Error(`Target bot '${params.ownerBotId}' not found.`);
      }
      if (!this.canMemberWriteBot(nextOwnerBot, actor)) {
        throw new Error(`Permission denied: cannot reassign task to bot '${params.ownerBotId}'.`);
      }
    }
    let normalizedParentTaskId: string | null | undefined;
    if (params.parentTaskId !== undefined) {
      normalizedParentTaskId =
        params.parentTaskId === null ? null : params.parentTaskId.trim() || null;
    }
    const parentToValidate =
      normalizedParentTaskId !== undefined && normalizedParentTaskId !== existing.parentTaskId
        ? normalizedParentTaskId
        : undefined;
    this.assertMemberCanReferenceTasks(actor, parentToValidate, params.dependsOn);
    if (parentToValidate !== undefined) {
      const reparentCheck = this.memoryStore.validateTaskReparent(params.taskId, parentToValidate);
      if (!reparentCheck.ok) {
        throw new Error(reparentCheck.error || "Invalid parentTaskId reparenting");
      }
    }

    const effectiveOwnerBotId = nextOwnerBot?.id ?? existing.ownerBotId;
    const effectiveStatus = params.status ?? existing.status;
    const isTaskActive = isBotTaskActiveStatus(effectiveStatus);
    const reopenedBotIds: string[] = [];
    let resolvedSourceThreadId: string | null | undefined;
    let resolvedSourceThreadLabel: string | null = null;
    let boundThreadNeedsReopen = false;
    if (params.sourceThreadId !== undefined && params.sourceThreadId !== null) {
      const trimmedSourceThreadId = params.sourceThreadId.trim();
      const sourceThreadUnchanged =
        trimmedSourceThreadId === (existing.sourceThreadId ?? "") &&
        effectiveOwnerBotId === existing.ownerBotId;
      if (!sourceThreadUnchanged) {
        const bindRes = await this.validateSourceThreadBindingBeforeWrite({
          threadId: trimmedSourceThreadId,
          expectedBotId: effectiveOwnerBotId,
          isTaskActive,
          paseo: params.paseo,
        });
        resolvedSourceThreadId = bindRes.thread.threadId;
        resolvedSourceThreadLabel = bindRes.thread.title;
        boundThreadNeedsReopen = bindRes.needsReopen;
      }
    } else if (params.sourceThreadId === null) {
      resolvedSourceThreadId = null;
    }

    const updated = this.memoryStore.updateTask(params.taskId, {
      title: params.title,
      summary: params.summary,
      status: params.status,
      priority: params.priority,
      ownerBotId: params.ownerBotId,
      parentTaskId: normalizedParentTaskId,
      ...(resolvedSourceThreadId !== undefined
        ? {
            sourceThreadId: resolvedSourceThreadId,
            sourceThreadHostId: this.getHostId(),
            sourceThreadLabel: resolvedSourceThreadLabel,
          }
        : {}),
      dependsOn: params.dependsOn,
      blockedReason: params.blockedReason,
      openspecRef: params.openspecRef,
      iconKey: params.iconKey,
      acceptanceCriteria: params.acceptanceCriteria,
      progressNote: params.progressNote,
      deliverablesAdd: params.deliverablesAdd?.map((d) => ({ ...d, createdBy: `member:${actor}` })),
      deliverablesRemoveIds: params.deliverablesRemoveIds,
      eventKind: params.eventKind,
      eventSummary: params.eventSummary,
      eventDetailJson: params.eventDetailJson,
      expectedUpdatedAt: params.expectedUpdatedAt,
      eventActorKind: "member",
      eventActorId: actor,
    });

    if (resolvedSourceThreadId && boundThreadNeedsReopen) {
      reopenedBotIds.push(
        ...(await this.commitExplicitThreadReopenAfterWrite({
          threadId: resolvedSourceThreadId,
          expectedBotId: effectiveOwnerBotId,
          paseo: params.paseo,
        })),
      );
    }

    const reopenedFromTerminal =
      isBotTaskTerminalStatus(updated.previousStatus) && isBotTaskActiveStatus(updated.task.status);
    const reparentedWithActiveWork =
      normalizedParentTaskId !== undefined &&
      normalizedParentTaskId !== existing.parentTaskId &&
      Boolean(updated.task.parentTaskId) &&
      (isBotTaskActiveStatus(updated.task.status) ||
        this.memoryStore.hasActiveTaskInSubtree(updated.task.taskId, BOT_TASK_MAX_TREE_DEPTH));
    if (reopenedFromTerminal || reparentedWithActiveWork) {
      reopenedBotIds.push(
        ...(await this.reopenTasksCompletedThreadsForTaskTree([updated.task.taskId], params.paseo)),
      );
    }

    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const nowMs = Date.now();
    const [task] = this.hydrateTaskRecords({
      rows: [updated.task],
      liveMap,
      nowMs,
      canViewTask: (row) => this.isTaskVisibleToMember(row, actor),
      canViewThreadBot: this.makeMemberThreadBotViewer(actor),
    });
    const cleanProgressNote =
      typeof params.progressNote === "string" && params.progressNote.trim()
        ? params.progressNote.trim().slice(0, 2000)
        : null;
    if (
      (updated.statusChanged ||
        updated.reassigned ||
        (params.deliverablesAdd?.length ?? 0) > 0 ||
        Boolean(cleanProgressNote)) &&
      task!.sourceThreadId
    ) {
      let cardAction: BotTaskTimelineCardAction = "deliverable_added";
      if (updated.reassigned) {
        cardAction = "reassigned";
      } else if (updated.statusChanged) {
        cardAction = "status_changed";
      } else if (cleanProgressNote && (params.deliverablesAdd?.length ?? 0) === 0) {
        cardAction = "progress_note";
      }
      await this.appendTimelineCardSafe({
        threadId: task!.sourceThreadId,
        task: task!,
        action: cardAction,
        previousStatus: updated.previousStatus,
        summaryOverride: cardAction === "progress_note" ? cleanProgressNote : undefined,
        paseo: params.paseo,
      });
    }
    let eventKind: BotTaskEventKind = "updated";
    if (updated.reassigned) {
      eventKind = "reassigned";
    } else if (updated.statusChanged) {
      eventKind = "status_changed";
    } else if (cleanProgressNote) {
      eventKind = "progress_note";
    }
    this.emitTaskChange({
      botIds: [updated.previousOwnerBotId, updated.task.ownerBotId, ...reopenedBotIds],
      taskId: task!.taskId,
      eventKind,
      updatedAt: task!.updatedAt,
    });
    if (updated.settledDelegations.length > 0) {
      this.handleSettledStaleDelegations(updated.settledDelegations, updated.task.updatedAt, actor);
    }
    await this.notifyDelegationTaskTransitionIfNeeded({
      task: task!,
      previousStatus: updated.previousStatus,
      statusChanged: updated.statusChanged,
      actorKind: "member",
      actorId: actor,
      paseo: params.paseo,
    });
    const enteredTerminal =
      !isBotTaskTerminalStatus(updated.previousStatus) &&
      (updated.task.status === "done" || updated.task.status === "cancelled");
    let cascadedIds: string[] = [];
    if (enteredTerminal) {
      cascadedIds = this.cascadeTerminalToAutoCreatedDescendants({
        parent: updated.task,
        targetStatus: updated.task.status as "done" | "cancelled",
        liveMap,
        nowMs,
        actorId: actor,
      });
    }
    let lingeringAgents: BotTaskLingeringAgent[] = [];
    if (
      enteredTerminal ||
      (isBotTaskTerminalStatus(updated.task.status) && params.archiveLingeringAgents === true)
    ) {
      lingeringAgents = await this.inspectAndHandleLingeringAgentsOnTerminal({
        taskIds: [updated.task.taskId, ...cascadedIds],
        actorKind: "member",
        actorId: actor,
        archiveLingeringAgents: params.archiveLingeringAgents === true,
        liveMap,
        paseo: params.paseo,
        nowIso: new Date(nowMs).toISOString(),
      });
    }
    return {
      ok: true,
      task: task!,
      eventId: updated.eventId ?? null,
      ...(lingeringAgents.length > 0 ? { lingeringAgents } : {}),
    };
  }

  async linkTaskForMember(params: {
    actorMemberId: string;
    taskId: string;
    kind: BotTaskLinkKind;
    targetId: string;
    hostId?: string | null;
    workspaceId?: string | null;
    targetBotId?: string | null;
    relation?: BotTaskLinkRelation;
    label?: string | null;
    deliverable?: BotTaskDeliverableInput;
    paseo?: PaseoApi | null;
  }): Promise<{ ok: boolean; task: BotTaskRecord; deduplicated: boolean }> {
    const actor = params.actorMemberId.trim();
    if (!actor) {
      throw new Error("Permission denied: actorMemberId is required to link a task.");
    }
    const existing = this.memoryStore.getTask(params.taskId);
    if (!existing) {
      throw new Error(`Task '${params.taskId}' not found.`);
    }
    const ownerBot = this.botStore.getBot(existing.ownerBotId);
    if (!ownerBot || !this.canMemberWriteBot(ownerBot, actor)) {
      throw new Error(
        `Permission denied: cannot link entities to task for bot '${existing.ownerBotId}'.`,
      );
    }

    const reopenedBotIds: string[] = [];
    let resolvedLabel = params.label ?? null;
    let resolvedTargetBotId = params.targetBotId ?? null;
    let linkedThread: BotThreadSummary | null = null;
    let linkedThreadNeedsReopen = false;
    if (params.kind === "thread") {
      const bindRes = await this.validateThreadLinkBeforeWrite({
        threadId: params.targetId,
        isTaskActive: isBotTaskActiveStatus(existing.status),
        actorMemberId: actor,
        paseo: params.paseo,
      });
      linkedThread = bindRes.thread;
      linkedThreadNeedsReopen = bindRes.needsReopen;
      resolvedLabel = resolvedLabel ?? bindRes.thread.title;
      // Never allow caller-supplied targetBotId to spoof the thread's real owning bot.
      resolvedTargetBotId = bindRes.thread.botId;
    }

    const res = this.memoryStore.addTaskLink({
      taskId: params.taskId,
      kind: params.kind,
      targetId: params.targetId,
      hostId: params.hostId ?? this.getHostId(),
      workspaceId: params.workspaceId ?? null,
      targetBotId: resolvedTargetBotId,
      relation: params.relation ?? "executes",
      label: resolvedLabel,
      deliverable: params.deliverable
        ? { ...params.deliverable, createdBy: `member:${actor}` }
        : null,
      actorKind: "member",
      actorId: actor,
    });

    if (linkedThread && linkedThreadNeedsReopen) {
      reopenedBotIds.push(
        ...(await this.commitExplicitThreadReopenAfterWrite({
          threadId: linkedThread.threadId,
          expectedBotId: linkedThread.botId,
          paseo: params.paseo,
        })),
      );
    }

    const refreshed = this.memoryStore.getTask(params.taskId)!;
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const [task] = this.hydrateTaskRecords({
      rows: [refreshed],
      liveMap,
      nowMs: Date.now(),
      canViewTask: (row) => this.isTaskVisibleToMember(row, actor),
      canViewThreadBot: this.makeMemberThreadBotViewer(actor),
    });
    if (!res.deduplicated || res.deliverableAdded || reopenedBotIds.length > 0) {
      this.emitTaskChange({
        botIds: [task!.ownerBotId, ...reopenedBotIds],
        taskId: task!.taskId,
        eventKind: res.deliverableAdded ? "deliverable_added" : "linked",
        updatedAt: task!.updatedAt,
      });
    }
    return { ok: true, task: task!, deduplicated: res.deduplicated };
  }

  async dispatchTaskToBot(params: {
    actorMemberId: string;
    taskId: string;
    threadId?: string | null;
    promptNote?: string | null;
    ignoreDependencies?: boolean;
    paseo?: PaseoApi | null;
  }): Promise<{ ok: boolean; task: BotTaskRecord; threadId: string; agentId: string }> {
    const actor = params.actorMemberId.trim();
    if (!actor) {
      throw new Error("Permission denied: actorMemberId is required to dispatch a task.");
    }
    const existing = this.memoryStore.getTask(params.taskId);
    if (!existing) {
      throw new Error(`Task '${params.taskId}' not found.`);
    }
    const ownerBot = this.botStore.getBot(existing.ownerBotId);
    if (!ownerBot || !this.canMemberWriteBot(ownerBot, actor)) {
      throw new Error(`Permission denied: cannot dispatch tasks for bot '${existing.ownerBotId}'.`);
    }
    if (isBotTaskTerminalStatus(existing.status)) {
      throw new Error(
        `Cannot dispatch task '${existing.taskId}' because its status is '${existing.status}'.`,
      );
    }

    const depIds = this.memoryStore.listTaskDependencies(existing.taskId);
    if (depIds.length > 0 && !params.ignoreDependencies) {
      const depTasks = this.memoryStore.getTasksByIds(depIds);
      const unmet = depTasks.filter((d) => d.status !== "done");
      if (unmet.length > 0) {
        const names = unmet
          .map((u) => {
            const label = this.isTaskVisibleToMember(u, actor) ? u.title : "[private task]";
            return `${u.taskId} (${label}: ${u.status})`;
          })
          .join(", ");
        throw new Error(`Task '${existing.taskId}' is waiting on unmet dependencies: ${names}`);
      }
    }

    if (!this.dispatchSender) {
      throw new Error("Bot runtime dispatcher is not initialized.");
    }

    const lines = [
      `[Task Assigned: ${existing.taskId}] ${existing.title}`,
      ...(existing.summary.trim() ? [`Summary: ${existing.summary.trim()}`] : []),
      ...(existing.acceptanceCriteria.length > 0
        ? [
            `Acceptance Criteria:\n${formatAcceptanceCriteriaForPrompt(existing.acceptanceCriteria)}`,
          ]
        : []),
      ...(existing.openspecRef ? [`OpenSpec: ${existing.openspecRef}`] : []),
      ...(params.promptNote?.trim() ? [`Note: ${params.promptNote.trim()}`] : []),
      `Keep this task updated with bot_task_update(taskId="${existing.taskId}", ...) as you execute and complete it.`,
    ];

    const hasExplicitThread = Boolean(params.threadId?.trim());
    const targetThreadId = params.threadId?.trim() || existing.sourceThreadId || null;
    if (hasExplicitThread && targetThreadId) {
      const explicitThread = this.memoryStore.getThread(targetThreadId);
      if (!explicitThread) {
        throw new Error(`Thread '${targetThreadId}' not found.`);
      }
      if (explicitThread.botId !== ownerBot.id) {
        throw new Error(
          `Thread '${targetThreadId}' belongs to bot '${explicitThread.botId}', not '${ownerBot.id}'.`,
        );
      }
      if (explicitThread.archivedReason === "paseo_archived") {
        throw new Error(
          `Cannot dispatch task to thread '${targetThreadId}' because its underlying Paseo agent was archived; open a new thread instead.`,
        );
      }
    }

    const sendRes = await this.dispatchSender({
      botId: ownerBot.id,
      threadId: targetThreadId,
      actorMemberId: actor,
      message: lines.join("\n"),
      paseo: params.paseo,
      allowArchivedFallback: !hasExplicitThread,
      ...(!hasExplicitThread && existing.title.trim()
        ? { fallbackThreadTitle: existing.title.trim() }
        : {}),
    });
    if (!sendRes?.ok || !sendRes.threadId) {
      throw new Error(`Failed to dispatch task '${existing.taskId}' to bot '${ownerBot.id}'.`);
    }

    const shouldSyncSourceThread =
      Boolean(sendRes.threadId) &&
      (!existing.sourceThreadId ||
        (!hasExplicitThread && existing.sourceThreadId !== sendRes.threadId));
    const sentThread = this.memoryStore.getThread(sendRes.threadId);
    const updated = this.memoryStore.updateTask(existing.taskId, {
      status: "in_progress",
      blockedReason: null,
      ...(shouldSyncSourceThread
        ? {
            sourceThreadId: sendRes.threadId,
            sourceThreadHostId: this.getHostId(),
            sourceThreadLabel: sentThread?.title ?? ownerBot.name,
          }
        : {}),
      eventKind: "dispatched_to_bot",
      eventActorKind: "member",
      eventActorId: actor,
      eventSummary: `Dispatched task to bot '${ownerBot.id}'`,
    });

    this.memoryStore.addTaskLink({
      taskId: existing.taskId,
      kind: "thread",
      targetId: sendRes.threadId,
      hostId: this.getHostId(),
      targetBotId: ownerBot.id,
      relation: "origin",
      label: sentThread?.title ?? ownerBot.name,
      actorKind: "member",
      actorId: actor,
    });

    const reopenedBotIds = await this.reopenTasksCompletedThreadsForTaskTree(
      [existing.taskId],
      params.paseo,
    );

    const finalRaw = this.memoryStore.getTask(existing.taskId) ?? updated.task;
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const [task] = this.hydrateTaskRecords({
      rows: [finalRaw],
      liveMap,
      nowMs: Date.now(),
      canViewTask: (row) => this.isTaskVisibleToMember(row, actor),
      canViewThreadBot: this.makeMemberThreadBotViewer(actor),
    });
    await this.appendTimelineCardSafe({
      threadId: sendRes.threadId,
      task: task!,
      action: "dispatched_to_bot",
      previousStatus: updated.previousStatus,
      paseo: params.paseo,
    });
    this.emitTaskChange({
      botIds: [ownerBot.id, ...reopenedBotIds],
      taskId: task!.taskId,
      eventKind: "dispatched_to_bot",
      updatedAt: task!.updatedAt,
    });

    return {
      ok: true,
      task: task!,
      threadId: sendRes.threadId,
      agentId: sendRes.agentId,
    };
  }

  // ======================== Bot Tool Operations ========================

  async listTasksForBotToolWithMeta(
    params: ListTasksForBotToolParams,
  ): Promise<ListTasksForBotToolResult> {
    const explicitThreadId = params.threadId?.trim() || null;
    const callerAgentId = params.callerAgentId?.trim() || null;
    const resolvedCallerThreadId =
      params.callerThreadId?.trim() ||
      (callerAgentId
        ? (this.memoryStore.getThreadByAgentId(callerAgentId)?.threadId ?? null)
        : null);

    let effectiveScope: BotTaskToolListScope;
    let effectiveThreadId: string | null;
    if (params.scope === "all") {
      const callerBotId = typeof params.bot?.id === "string" ? params.bot.id.trim() : "";
      const liveCallerBot = callerBotId ? this.botStore.getBot(callerBotId) : null;
      const auth = authorizeBotTaskListAllScope(liveCallerBot, callerBotId);
      if (!auth.ok) {
        throw new Error(auth.error);
      }
      if (explicitThreadId) {
        throw new Error(
          `threadId is only supported when scope is "thread" (got scope="${params.scope}").`,
        );
      }
      const limit = Number.isFinite(params.limit)
        ? Math.max(1, Math.min(50, Math.floor(params.limit!)))
        : 20;
      const ownerBotIds = resolveAuthorizedTaskListAllOwnerBotIds(
        auth.bot,
        this.botStore.listBots(),
        this.getRosterMembers(),
      );
      if (ownerBotIds.length === 0) {
        return { tasks: [], scope: "all", threadId: null };
      }
      const authorizedOwnerBotIdSet = new Set(ownerBotIds);
      const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
      const queried = this.memoryStore.listTasks({
        ownerBotIds,
        statuses: params.statuses,
        includeClosed: params.includeClosed ?? false,
        limit,
      });
      const tasks = this.hydrateTaskRecords({
        rows: queried.rows,
        liveMap,
        nowMs: Date.now(),
        canViewTask: (row) => authorizedOwnerBotIdSet.has(row.ownerBotId),
        canViewThreadBot: (botId) => authorizedOwnerBotIdSet.has(botId),
      });
      return { tasks, scope: "all", threadId: null };
    } else if (params.scope === "mine" || params.scope === "related") {
      if (explicitThreadId) {
        throw new Error(
          `threadId is only supported when scope is "thread" (got scope="${params.scope}").`,
        );
      }
      effectiveScope = params.scope;
      effectiveThreadId = null;
    } else if (params.scope === "thread") {
      effectiveThreadId = explicitThreadId ?? resolvedCallerThreadId;
      if (!effectiveThreadId) {
        throw new Error(
          'scope="thread" requires an active thread context or an explicit threadId.',
        );
      }
      effectiveScope = "thread";
    } else {
      effectiveThreadId = explicitThreadId ?? resolvedCallerThreadId;
      effectiveScope = effectiveThreadId ? "thread" : "mine";
    }

    const limit = Number.isFinite(params.limit)
      ? Math.max(1, Math.min(50, Math.floor(params.limit!)))
      : 20;

    if (effectiveScope === "thread") {
      const targetThreadId = effectiveThreadId!;
      const targetThread = this.memoryStore.getThread(targetThreadId);
      if (!targetThread) {
        return { tasks: [], scope: "thread", threadId: targetThreadId };
      }
      const threadOwnerBot = this.botStore.getBot(targetThread.botId);
      if (!threadOwnerBot || !this.canBotAccessTargetBot(params.bot, threadOwnerBot)) {
        return { tasks: [], scope: "thread", threadId: targetThreadId };
      }

      let effectiveActorMemberId: string | null = null;
      if (params.bot.scope === "team") {
        const callerThread = resolvedCallerThreadId
          ? this.memoryStore.getThread(resolvedCallerThreadId)
          : null;
        effectiveActorMemberId =
          callerThread?.createdByMemberId?.trim() || targetThread.createdByMemberId?.trim() || null;
        if (
          effectiveActorMemberId &&
          !canMemberViewBot(
            threadOwnerBot,
            effectiveActorMemberId,
            this.resolveMemberTeams(effectiveActorMemberId),
          )
        ) {
          return { tasks: [], scope: "thread", threadId: targetThreadId };
        }
      }

      const canViewRow = (row: BotTaskDbRow) =>
        this.canBotViewTask(params.bot, row) &&
        (!effectiveActorMemberId || this.isTaskVisibleToMember(row, effectiveActorMemberId));
      const baseBotThreadViewer = this.makeBotThreadBotViewer(params.bot);
      const memberThreadViewer = effectiveActorMemberId
        ? this.makeMemberThreadBotViewer(effectiveActorMemberId)
        : null;
      const canViewThreadBot = memberThreadViewer
        ? (botId: string) => baseBotThreadViewer(botId) && memberThreadViewer(botId)
        : baseBotThreadViewer;

      const closureRows = this.memoryStore.listThreadScopedTasks(
        targetThreadId,
        BOT_TASK_MAX_TREE_DEPTH,
      );
      const filtered = closureRows
        .filter((r) => {
          if (!canViewRow(r)) return false;
          if (params.statuses && params.statuses.length > 0) {
            return params.statuses.includes(r.status);
          }
          return Boolean(params.includeClosed) || isBotTaskActiveStatus(r.status);
        })
        .sort(compareBotTaskDbRows)
        .slice(0, limit);

      if (filtered.length === 0) {
        return { tasks: [], scope: "thread", threadId: targetThreadId };
      }
      const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
      const hydrated = this.hydrateTaskRecords({
        rows: filtered,
        liveMap,
        nowMs: Date.now(),
        canViewTask: canViewRow,
        canViewThreadBot,
      });
      return { tasks: hydrated, scope: "thread", threadId: targetThreadId };
    }

    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);

    if (effectiveScope === "mine") {
      const queried = this.memoryStore.listTasks({
        ownerBotIds: [params.bot.id],
        statuses: params.statuses,
        includeClosed: params.includeClosed ?? false,
        limit,
      });
      const tasks = this.hydrateTaskRecords({
        rows: queried.rows,
        liveMap,
        nowMs: Date.now(),
        canViewTask: (row) => this.canBotViewTask(params.bot, row),
        canViewThreadBot: this.makeBotThreadBotViewer(params.bot),
      });
      return { tasks, scope: "mine", threadId: null };
    }

    // "related": tasks owned by bot OR requested by bot OR sharing a rootTaskId with its tasks, filtered by bot access.
    const ownRows = this.memoryStore.listTasks({
      ownerBotIds: [params.bot.id],
      includeClosed: true,
      limit: 100,
    }).rows;
    const requestedRows = this.memoryStore.listTasks({
      requesterId: `bot:${params.bot.id}`,
      statuses: params.statuses,
      includeClosed: params.includeClosed ?? false,
      limit: 100,
    }).rows;
    const rootIds = new Set<string>();
    for (const r of ownRows) {
      rootIds.add(r.rootTaskId);
    }
    for (const r of requestedRows) {
      rootIds.add(r.rootTaskId);
    }
    const collected = new Map<string, BotTaskDbRow>();
    for (const rootId of rootIds) {
      const treeRows = this.memoryStore.listTasks({
        rootTaskId: rootId,
        statuses: params.statuses,
        includeClosed: params.includeClosed ?? false,
        limit: 100,
      }).rows;
      for (const r of treeRows) {
        if (this.canBotViewTask(params.bot, r)) {
          collected.set(r.taskId, r);
        }
      }
    }
    for (const r of requestedRows) {
      if (this.canBotViewTask(params.bot, r)) {
        collected.set(r.taskId, r);
      }
    }
    for (const r of ownRows) {
      if (!params.statuses || params.statuses.includes(r.status)) {
        if (params.includeClosed || isBotTaskActiveStatus(r.status)) {
          collected.set(r.taskId, r);
        }
      }
    }
    const merged = Array.from(collected.values()).sort(compareBotTaskDbRows).slice(0, limit);
    const tasks = this.hydrateTaskRecords({
      rows: merged,
      liveMap,
      nowMs: Date.now(),
      canViewTask: (row) => this.canBotViewTask(params.bot, row),
      canViewThreadBot: this.makeBotThreadBotViewer(params.bot),
    });
    return { tasks, scope: "related", threadId: null };
  }

  async listTasksForBotTool(params: ListTasksForBotToolParams): Promise<BotTaskRecord[]> {
    const res = await this.listTasksForBotToolWithMeta(params);
    return res.tasks;
  }

  async getTaskForBotTool(params: {
    bot: BotDefinition;
    taskId: string;
    paseo?: PaseoApi | null;
  }): Promise<BotTaskDetail> {
    const raw = this.memoryStore.getTask(params.taskId);
    if (!raw) {
      throw new Error(`Task '${params.taskId}' not found.`);
    }
    if (!this.canBotViewTask(params.bot, raw)) {
      throw new Error(
        `Permission denied: bot '${params.bot.id}' cannot access task '${params.taskId}'.`,
      );
    }
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const canViewBotTask = (row: BotTaskDbRow) => this.canBotViewTask(params.bot, row);
    const canViewThreadBot = this.makeBotThreadBotViewer(params.bot);
    const [task] = this.hydrateTaskRecords({
      rows: [raw],
      liveMap,
      nowMs: Date.now(),
      canViewTask: canViewBotTask,
      canViewThreadBot,
      forceSubtreeProgress: true,
    });
    const completedItems = this.buildCompletedItemsForTask({
      rootTask: raw,
      canViewTask: canViewBotTask,
      canViewBot: canViewThreadBot,
    });
    const events = this.redactTaskEventsForViewer(
      raw.taskId,
      this.memoryStore.listTaskEvents(raw.taskId, 20),
      canViewThreadBot,
    );
    const parentRaw = raw.parentTaskId ? this.memoryStore.getTask(raw.parentTaskId) : null;
    const childRaws = this.memoryStore
      .listChildTasks(raw.taskId)
      .filter((c) => this.canBotViewTask(params.bot, c));
    const childHydrated = this.hydrateTaskRecords({
      rows: childRaws,
      liveMap,
      nowMs: Date.now(),
      canViewTask: canViewBotTask,
      canViewThreadBot,
    });

    return {
      task: task!,
      events,
      parentTask:
        parentRaw && this.canBotViewTask(params.bot, parentRaw)
          ? {
              taskId: parentRaw.taskId,
              title: parentRaw.title,
              status: parentRaw.status,
              ownerBotId: parentRaw.ownerBotId,
            }
          : null,
      childTasks: [...childHydrated].sort(compareChildTasksStable).map((c) => {
        const activeFailLink =
          c.executionSummary.failedCount > 0
            ? c.executionSummary.links.find(
                (l) =>
                  !l.superseded &&
                  isBotTaskLinkFailureRuntimeStatus(l.runtimeStatus) &&
                  Boolean(l.failureReason),
              )
            : undefined;
        return {
          taskId: c.taskId,
          title: c.title,
          status: c.status,
          ownerBotId: c.ownerBotId,
          driftState: c.driftState,
          createdAt: c.createdAt,
          startedAt: c.startedAt,
          completedAt: c.completedAt,
          updatedAt: c.updatedAt,
          ...(c.nextRunAt ? { nextRunAt: c.nextRunAt } : {}),
          failedCount: c.executionSummary.failedCount,
          ...(activeFailLink?.failureReason ? { failureReason: activeFailLink.failureReason } : {}),
        };
      }),
      completedItems,
      decisions: this.memoryStore.listTaskDecisions(
        raw.taskId,
        DECISION_PROXY_LIMITS.DETAIL_DECISIONS_DEFAULT_LIMIT,
      ),
    };
  }

  async createTaskForBotTool(params: {
    callerBot: BotDefinition;
    title: string;
    summary?: string;
    status?: BotTaskStatus;
    priority?: BotTaskPriority;
    ownerBotId?: string;
    parentTaskId?: string | null;
    dependsOn?: readonly string[];
    openspecRef?: string | null;
    blockedReason?: string | null;
    iconKey?: BotTaskIconKey | null;
    acceptanceCriteria?: readonly BotTaskAcceptanceCriterionInput[];
    sourceThreadId?: string | null;
    sourceAgentId?: string | null;
    paseo?: PaseoApi | null;
  }): Promise<BotTaskRecord> {
    const targetBotId = params.ownerBotId?.trim() || params.callerBot.id;
    const targetBot = this.botStore.getBot(targetBotId);
    if (!targetBot) {
      throw new Error(`Target bot '${targetBotId}' not found.`);
    }
    if (!this.canBotAccessTargetBot(params.callerBot, targetBot)) {
      throw new Error(
        `Permission denied: bot '${params.callerBot.id}' cannot create tasks owned by '${targetBotId}'.`,
      );
    }
    this.assertBotCanReferenceTasks(params.callerBot, params.parentTaskId, params.dependsOn);

    const isCrossBot = targetBot.id !== params.callerBot.id;
    const nextStatus: BotTaskStatus = params.status ?? "pending";
    const isTaskActive = isBotTaskActiveStatus(nextStatus);
    const reopenedBotIds: string[] = [];
    let resolvedSourceThread: BotThreadSummary | null = null;
    let boundThreadNeedsReopen = false;
    let boundThreadIsBestEffort = false;
    let callerOriginThread: BotThreadSummary | null = null;
    let callerOriginNeedsReopen = false;
    if (!isCrossBot) {
      if (params.sourceThreadId?.trim()) {
        const bindRes = await this.validateSourceThreadBindingBeforeWrite({
          threadId: params.sourceThreadId,
          expectedBotId: targetBot.id,
          isTaskActive,
          paseo: params.paseo,
        });
        resolvedSourceThread = bindRes.thread;
        boundThreadNeedsReopen = bindRes.needsReopen;
        boundThreadIsBestEffort = false;
      } else if (params.sourceAgentId?.trim()) {
        const bindRes = await this.resolveImplicitSourceThreadByAgentId({
          sourceAgentId: params.sourceAgentId,
          expectedBotId: targetBot.id,
          isTaskActive,
          paseo: params.paseo,
        });
        if (bindRes) {
          resolvedSourceThread = bindRes.thread;
          boundThreadNeedsReopen = bindRes.needsReopen;
          boundThreadIsBestEffort = true;
        }
      }
    } else if (params.sourceThreadId?.trim()) {
      const explicit = this.memoryStore.getThread(params.sourceThreadId.trim());
      if (explicit) {
        const bindRes = await this.resolveBestEffortThreadBindingBeforeWrite({
          thread: explicit,
          expectedBotId: params.callerBot.id,
          isTaskActive,
          paseo: params.paseo,
        });
        if (bindRes) {
          callerOriginThread = bindRes.thread;
          callerOriginNeedsReopen = bindRes.needsReopen;
        }
      }
    } else if (params.sourceAgentId?.trim()) {
      const bindRes = await this.resolveImplicitSourceThreadByAgentId({
        sourceAgentId: params.sourceAgentId,
        expectedBotId: params.callerBot.id,
        isTaskActive,
        paseo: params.paseo,
      });
      if (bindRes) {
        callerOriginThread = bindRes.thread;
        callerOriginNeedsReopen = bindRes.needsReopen;
      }
    }

    const originThread = resolvedSourceThread ?? callerOriginThread;
    const created = this.memoryStore.createTask({
      parentTaskId: params.parentTaskId ?? null,
      title: params.title,
      summary: params.summary ?? "",
      status: nextStatus,
      priority: params.priority ?? "normal",
      ownerBotId: targetBot.id,
      requesterKind: "bot",
      requesterId: `bot:${params.callerBot.id}`,
      sourceThreadId: resolvedSourceThread?.threadId ?? null,
      sourceAgentId: params.sourceAgentId ?? null,
      openspecRef: params.openspecRef ?? null,
      blockedReason: params.blockedReason ?? null,
      iconKey: params.iconKey ?? null,
      acceptanceCriteria: params.acceptanceCriteria,
      dependsOn: params.dependsOn,
      initialLinks: originThread
        ? [
            {
              kind: "thread",
              targetId: originThread.threadId,
              hostId: this.getHostId(),
              targetBotId: originThread.botId,
              relation: "origin",
              label: originThread.title,
            },
          ]
        : undefined,
      eventActorKind: "bot",
      eventActorId: params.callerBot.id,
    });
    if (params.sourceAgentId?.trim()) {
      this.botTaskTurnMutatedHook?.(params.sourceAgentId.trim(), created.taskId);
    }

    if (resolvedSourceThread && boundThreadNeedsReopen) {
      reopenedBotIds.push(
        ...(boundThreadIsBestEffort
          ? await this.commitBestEffortThreadReopenAfterWrite({
              threadId: resolvedSourceThread.threadId,
              expectedBotId: targetBot.id,
              paseo: params.paseo,
            })
          : await this.commitExplicitThreadReopenAfterWrite({
              threadId: resolvedSourceThread.threadId,
              expectedBotId: targetBot.id,
              paseo: params.paseo,
            })),
      );
    } else if (callerOriginThread && callerOriginNeedsReopen) {
      reopenedBotIds.push(
        ...(await this.commitBestEffortThreadReopenAfterWrite({
          threadId: callerOriginThread.threadId,
          expectedBotId: params.callerBot.id,
          paseo: params.paseo,
        })),
      );
    }

    if (isTaskActive && params.parentTaskId?.trim()) {
      reopenedBotIds.push(
        ...(await this.reopenTasksCompletedThreadsForTaskTree([created.taskId], params.paseo)),
      );
    }

    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const [task] = this.hydrateTaskRecords({
      rows: [created],
      liveMap,
      nowMs: Date.now(),
      canViewTask: (row) => this.canBotViewTask(params.callerBot, row),
      canViewThreadBot: this.makeBotThreadBotViewer(params.callerBot),
    });
    const cardThreadId =
      resolvedSourceThread?.threadId ?? callerOriginThread?.threadId ?? task!.sourceThreadId;
    if (cardThreadId) {
      await this.appendTimelineCardSafe({
        threadId: cardThreadId,
        task: task!,
        action: "created",
        paseo: params.paseo,
      });
    }
    this.emitTaskChange({
      botIds: [params.callerBot.id, targetBot.id, ...reopenedBotIds],
      taskId: task!.taskId,
      eventKind: "created",
      updatedAt: task!.updatedAt,
    });
    return task!;
  }

  async updateTaskForBotTool(params: {
    callerBot: BotDefinition;
    taskId: string;
    title?: string;
    summary?: string;
    status?: BotTaskStatus;
    priority?: BotTaskPriority;
    ownerBotId?: string;
    parentTaskId?: string | null;
    sourceThreadId?: string | null;
    dependsOn?: readonly string[];
    blockedReason?: string | null;
    openspecRef?: string | null;
    iconKey?: BotTaskIconKey | null;
    acceptanceCriteria?: readonly BotTaskAcceptanceCriterionInput[];
    progressNote?: string;
    deliverablesAdd?: readonly BotTaskDeliverableInput[];
    archiveLingeringAgents?: boolean;
    callerAgentId?: string | null;
    paseo?: PaseoApi | null;
  }): Promise<{
    task: BotTaskRecord;
    lingeringAgents?: BotTaskLingeringAgent[];
    prLinkHint?: string;
  }> {
    const existing = this.memoryStore.getTask(params.taskId);
    if (!existing) {
      throw new Error(`Task '${params.taskId}' not found.`);
    }
    this.assertBotCanMutateTask(params.callerBot, existing);

    if (params.ownerBotId && params.ownerBotId !== existing.ownerBotId) {
      const nextBot = this.botStore.getBot(params.ownerBotId);
      if (!nextBot) {
        throw new Error(`Target bot '${params.ownerBotId}' not found.`);
      }
      if (!this.canBotAccessTargetBot(params.callerBot, nextBot)) {
        throw new Error(
          `Permission denied: bot '${params.callerBot.id}' cannot reassign task '${params.taskId}' to '${params.ownerBotId}'.`,
        );
      }
    }
    let normalizedParentTaskId: string | null | undefined;
    if (params.parentTaskId !== undefined) {
      normalizedParentTaskId =
        params.parentTaskId === null ? null : params.parentTaskId.trim() || null;
    }
    const parentToValidate =
      normalizedParentTaskId !== undefined && normalizedParentTaskId !== existing.parentTaskId
        ? normalizedParentTaskId
        : undefined;
    this.assertBotCanReferenceTasks(params.callerBot, parentToValidate, params.dependsOn);
    if (parentToValidate !== undefined) {
      const reparentCheck = this.memoryStore.validateTaskReparent(params.taskId, parentToValidate);
      if (!reparentCheck.ok) {
        throw new Error(reparentCheck.error || "Invalid parentTaskId reparenting");
      }
    }

    const effectiveOwnerBotId = params.ownerBotId?.trim() || existing.ownerBotId;
    const effectiveStatus = params.status ?? existing.status;
    const isTaskActive = isBotTaskActiveStatus(effectiveStatus);
    const reopenedBotIds: string[] = [];
    let resolvedSourceThreadId: string | null | undefined;
    let resolvedSourceThreadLabel: string | null = null;
    let boundThreadNeedsReopen = false;
    if (params.sourceThreadId !== undefined && params.sourceThreadId !== null) {
      const trimmedSourceThreadId = params.sourceThreadId.trim();
      const sourceThreadUnchanged =
        trimmedSourceThreadId === (existing.sourceThreadId ?? "") &&
        effectiveOwnerBotId === existing.ownerBotId;
      if (!sourceThreadUnchanged) {
        const bindRes = await this.validateSourceThreadBindingBeforeWrite({
          threadId: trimmedSourceThreadId,
          expectedBotId: effectiveOwnerBotId,
          isTaskActive,
          paseo: params.paseo,
        });
        resolvedSourceThreadId = bindRes.thread.threadId;
        resolvedSourceThreadLabel = bindRes.thread.title;
        boundThreadNeedsReopen = bindRes.needsReopen;
      }
    } else if (params.sourceThreadId === null) {
      resolvedSourceThreadId = null;
    }

    const updated = this.memoryStore.updateTask(params.taskId, {
      title: params.title,
      summary: params.summary,
      status: params.status,
      priority: params.priority,
      ownerBotId: params.ownerBotId,
      parentTaskId: normalizedParentTaskId,
      ...(resolvedSourceThreadId !== undefined
        ? {
            sourceThreadId: resolvedSourceThreadId,
            sourceThreadHostId: this.getHostId(),
            sourceThreadLabel: resolvedSourceThreadLabel,
          }
        : {}),
      dependsOn: params.dependsOn,
      blockedReason: params.blockedReason,
      openspecRef: params.openspecRef,
      iconKey: params.iconKey,
      acceptanceCriteria: params.acceptanceCriteria,
      progressNote: params.progressNote,
      deliverablesAdd: params.deliverablesAdd?.map((d) => ({
        ...d,
        createdBy: `bot:${params.callerBot.id}`,
      })),
      eventActorKind: "bot",
      eventActorId: params.callerBot.id,
    });
    if (params.callerAgentId?.trim()) {
      this.botTaskTurnMutatedHook?.(params.callerAgentId.trim(), updated.task.taskId);
    }

    if (resolvedSourceThreadId && boundThreadNeedsReopen) {
      reopenedBotIds.push(
        ...(await this.commitExplicitThreadReopenAfterWrite({
          threadId: resolvedSourceThreadId,
          expectedBotId: effectiveOwnerBotId,
          paseo: params.paseo,
        })),
      );
    }

    const reopenedFromTerminal =
      isBotTaskTerminalStatus(updated.previousStatus) && isBotTaskActiveStatus(updated.task.status);
    const reparentedWithActiveWork =
      normalizedParentTaskId !== undefined &&
      normalizedParentTaskId !== existing.parentTaskId &&
      Boolean(updated.task.parentTaskId) &&
      (isBotTaskActiveStatus(updated.task.status) ||
        this.memoryStore.hasActiveTaskInSubtree(updated.task.taskId, BOT_TASK_MAX_TREE_DEPTH));
    if (reopenedFromTerminal || reparentedWithActiveWork) {
      reopenedBotIds.push(
        ...(await this.reopenTasksCompletedThreadsForTaskTree([updated.task.taskId], params.paseo)),
      );
    }

    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const nowMs = Date.now();
    const [task] = this.hydrateTaskRecords({
      rows: [updated.task],
      liveMap,
      nowMs,
      canViewTask: (row) => this.canBotViewTask(params.callerBot, row),
      canViewThreadBot: this.makeBotThreadBotViewer(params.callerBot),
    });
    const cleanProgressNote =
      typeof params.progressNote === "string" && params.progressNote.trim()
        ? params.progressNote.trim().slice(0, 2000)
        : null;
    if (
      cleanProgressNote &&
      typeof this.memoryStore.applyScoreLineToTaskDispatches === "function"
    ) {
      try {
        this.memoryStore.applyScoreLineToTaskDispatches(updated.task.taskId, cleanProgressNote);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[TeamCollab] Failed SCORE auto-ingest from progressNote for task ${updated.task.taskId}: ${msg}`,
        );
      }
    }
    if (
      (updated.statusChanged ||
        updated.reassigned ||
        (params.deliverablesAdd?.length ?? 0) > 0 ||
        Boolean(cleanProgressNote)) &&
      task!.sourceThreadId
    ) {
      let cardAction: BotTaskTimelineCardAction = "deliverable_added";
      if (updated.reassigned) {
        cardAction = "reassigned";
      } else if (updated.statusChanged) {
        cardAction = "status_changed";
      } else if (cleanProgressNote && (params.deliverablesAdd?.length ?? 0) === 0) {
        cardAction = "progress_note";
      }
      await this.appendTimelineCardSafe({
        threadId: task!.sourceThreadId,
        task: task!,
        action: cardAction,
        previousStatus: updated.previousStatus,
        summaryOverride: cardAction === "progress_note" ? cleanProgressNote : undefined,
        paseo: params.paseo,
      });
    }
    let eventKind: BotTaskEventKind = "updated";
    if (updated.reassigned) {
      eventKind = "reassigned";
    } else if (updated.statusChanged) {
      eventKind = "status_changed";
    } else if (cleanProgressNote) {
      eventKind = "progress_note";
    }
    this.emitTaskChange({
      botIds: [
        params.callerBot.id,
        updated.previousOwnerBotId,
        updated.task.ownerBotId,
        ...reopenedBotIds,
      ],
      taskId: task!.taskId,
      eventKind,
      updatedAt: task!.updatedAt,
    });
    if (updated.settledDelegations.length > 0) {
      this.handleSettledStaleDelegations(
        updated.settledDelegations,
        updated.task.updatedAt,
        params.callerBot.id,
      );
    }
    await this.notifyDelegationTaskTransitionIfNeeded({
      task: task!,
      previousStatus: updated.previousStatus,
      statusChanged: updated.statusChanged,
      actorKind: "bot",
      actorId: params.callerBot.id,
      paseo: params.paseo,
    });
    const enteredTerminal =
      !isBotTaskTerminalStatus(updated.previousStatus) &&
      (updated.task.status === "done" || updated.task.status === "cancelled");
    let cascadedIds: string[] = [];
    if (enteredTerminal) {
      cascadedIds = this.cascadeTerminalToAutoCreatedDescendants({
        parent: updated.task,
        targetStatus: updated.task.status as "done" | "cancelled",
        liveMap,
        nowMs,
        actorId: params.callerBot.id,
      });
    }
    let lingeringAgents: BotTaskLingeringAgent[] = [];
    if (
      enteredTerminal ||
      (isBotTaskTerminalStatus(updated.task.status) && params.archiveLingeringAgents === true)
    ) {
      lingeringAgents = await this.inspectAndHandleLingeringAgentsOnTerminal({
        taskIds: [updated.task.taskId, ...cascadedIds],
        actorKind: "bot",
        actorId: `bot:${params.callerBot.id}`,
        callerBot: params.callerBot,
        callerAgentId: params.callerAgentId ?? null,
        archiveLingeringAgents: params.archiveLingeringAgents === true,
        liveMap,
        paseo: params.paseo,
        nowIso: new Date(nowMs).toISOString(),
      });
    }
    let prLinkHint: string | undefined;
    if (
      updated.task.status === "waiting" &&
      collectTaskCanonicalPrs(task!.deliverables).size === 0
    ) {
      const candidateByKey = new Map<string, CanonicalPrUrl>();
      for (const pr of extractCanonicalPrUrlsFromTexts([
        updated.task.blockedReason,
        updated.task.summary,
        cleanProgressNote,
      ])) {
        if (!candidateByKey.has(pr.canonicalKey)) {
          candidateByKey.set(pr.canonicalKey, pr);
        }
      }
      const visibleChildren = this.memoryStore
        .listChildTasks(updated.task.taskId)
        .filter((child) => this.canBotViewTask(params.callerBot, child));
      if (visibleChildren.length > 0) {
        const childDeliverablesMap = this.memoryStore.listTaskDeliverablesForTasks(
          visibleChildren.map((child) => child.taskId),
        );
        for (const child of visibleChildren) {
          const childPrs = collectTaskCanonicalPrs(childDeliverablesMap.get(child.taskId) ?? []);
          for (const [key, pr] of childPrs) {
            if (!candidateByKey.has(key)) {
              candidateByKey.set(key, pr);
            }
          }
        }
      }
      if (candidateByKey.size > 0) {
        const candidates = Array.from(candidateByKey.values());
        prLinkHint = `Hint: task ${updated.task.taskId} is waiting without a linked PR deliverable; run bot_task_update(taskId="${updated.task.taskId}", deliverablesAdd=${formatPrDeliverablesAddSnippet(candidates)}) so waiting-PR auto-reconcile can close it automatically after merge.`;
      }
    }

    return {
      task: task!,
      ...(lingeringAgents.length > 0 ? { lingeringAgents } : {}),
      ...(prLinkHint ? { prLinkHint } : {}),
    };
  }

  async linkTaskForBotTool(params: {
    callerBot: BotDefinition;
    taskId: string;
    kind: BotTaskLinkKind;
    targetId: string;
    workspaceId?: string | null;
    targetBotId?: string | null;
    relation?: BotTaskLinkRelation;
    label?: string | null;
    deliverable?: BotTaskDeliverableInput;
    paseo?: PaseoApi | null;
  }): Promise<{ task: BotTaskRecord; deduplicated: boolean }> {
    const existing = this.memoryStore.getTask(params.taskId);
    if (!existing) {
      throw new Error(`Task '${params.taskId}' not found.`);
    }
    this.assertBotCanMutateTask(params.callerBot, existing);

    const reopenedBotIds: string[] = [];
    let resolvedLabel = params.label ?? null;
    let resolvedTargetBotId = params.targetBotId ?? null;
    let linkedThread: BotThreadSummary | null = null;
    let linkedThreadNeedsReopen = false;
    if (params.kind === "thread") {
      const bindRes = await this.validateThreadLinkBeforeWrite({
        threadId: params.targetId,
        isTaskActive: isBotTaskActiveStatus(existing.status),
        callerBot: params.callerBot,
        paseo: params.paseo,
      });
      linkedThread = bindRes.thread;
      linkedThreadNeedsReopen = bindRes.needsReopen;
      resolvedLabel = resolvedLabel ?? bindRes.thread.title;
      // Never allow caller-supplied targetBotId to spoof the thread's real owning bot.
      resolvedTargetBotId = bindRes.thread.botId;
    }

    const res = this.memoryStore.addTaskLink({
      taskId: params.taskId,
      kind: params.kind,
      targetId: params.targetId,
      hostId: this.getHostId(),
      workspaceId: params.workspaceId ?? null,
      targetBotId: resolvedTargetBotId,
      relation: params.relation ?? "executes",
      label: resolvedLabel,
      deliverable: params.deliverable
        ? { ...params.deliverable, createdBy: `bot:${params.callerBot.id}` }
        : null,
      actorKind: "bot",
      actorId: params.callerBot.id,
    });

    if (linkedThread && linkedThreadNeedsReopen) {
      reopenedBotIds.push(
        ...(await this.commitExplicitThreadReopenAfterWrite({
          threadId: linkedThread.threadId,
          expectedBotId: linkedThread.botId,
          paseo: params.paseo,
        })),
      );
    }

    const refreshed = this.memoryStore.getTask(params.taskId)!;
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const [task] = this.hydrateTaskRecords({
      rows: [refreshed],
      liveMap,
      nowMs: Date.now(),
      canViewTask: (row) => this.canBotViewTask(params.callerBot, row),
      canViewThreadBot: this.makeBotThreadBotViewer(params.callerBot),
    });
    if (!res.deduplicated || res.deliverableAdded || reopenedBotIds.length > 0) {
      this.emitTaskChange({
        botIds: [params.callerBot.id, task!.ownerBotId, ...reopenedBotIds],
        taskId: task!.taskId,
        eventKind: res.deliverableAdded ? "deliverable_added" : "linked",
        updatedAt: task!.updatedAt,
      });
    }
    return { task: task!, deduplicated: res.deduplicated };
  }

  // ==================== Auto-Backfill & Lifecycle Hooks ====================

  async ensureTaskForDispatch(
    params: EnsureTaskForDispatchParams,
  ): Promise<{ taskId: string; autoCreated: boolean; task: BotTaskRecord }> {
    const cleanDispatchId = params.dispatchId.trim();
    const dispatch = cleanDispatchId ? this.memoryStore.getBotDispatch(cleanDispatchId) : null;
    if (!dispatch) {
      throw new Error(`Dispatch '${params.dispatchId}' not found.`);
    }
    const cleanRequestedId = dispatch.taskId?.trim() || null;
    const sourceThreadId = dispatch.sourceThreadId;
    const targetAgentId = dispatch.targetAgentId;
    const workspaceId = dispatch.workspaceId;
    let taskRow: BotTaskDbRow | null = null;
    let autoCreated = false;

    if (cleanRequestedId) {
      const found = this.memoryStore.getTask(cleanRequestedId);
      if (!found) {
        throw new Error(`Task '${cleanRequestedId}' not found.`);
      }
      this.assertBotCanMutateTask(params.bot, found);
      if (found.status === "pending" || found.status === "waiting") {
        taskRow = this.memoryStore.updateTask(found.taskId, {
          status: "in_progress",
          eventActorKind: "bot",
          eventActorId: params.bot.id,
          eventSummary: `Started task via dispatch ${cleanDispatchId}`,
        }).task;
      } else if (found.status === "blocked") {
        const recovered = this.memoryStore.recoverAutoEscalationBlockedTask({
          taskId: found.taskId,
          actorId: `bot:${params.bot.id}`,
          trigger: "dispatch_started",
          extraDetail: { dispatchId: cleanDispatchId, targetAgentId },
        });
        taskRow = recovered ? recovered.task : found;
      } else {
        taskRow = found;
      }
    } else {
      const existingLinkedIds = this.memoryStore.findTaskIdsByLink("agent", targetAgentId);
      const reusableCandidates = this.memoryStore
        .getTasksByIds(existingLinkedIds)
        .filter((t) => t.ownerBotId === params.bot.id && isBotTaskActiveStatus(t.status))
        .sort((a, b) => {
          if (a.autoCreated !== b.autoCreated) {
            return a.autoCreated ? 1 : -1;
          }
          const updatedCmp = b.updatedAt.localeCompare(a.updatedAt);
          if (updatedCmp !== 0) return updatedCmp;
          return b.createdAt.localeCompare(a.createdAt);
        });
      const reused = reusableCandidates[0] ?? null;
      if (reused) {
        if (reused.status === "pending" || reused.status === "waiting") {
          taskRow = this.memoryStore.updateTask(reused.taskId, {
            status: "in_progress",
            eventActorKind: "bot",
            eventActorId: params.bot.id,
            eventSummary: `Started task via dispatch ${cleanDispatchId}`,
          }).task;
        } else if (reused.status === "blocked") {
          const recovered = this.memoryStore.recoverAutoEscalationBlockedTask({
            taskId: reused.taskId,
            actorId: `bot:${params.bot.id}`,
            trigger: "dispatch_started",
            extraDetail: { dispatchId: cleanDispatchId, targetAgentId },
          });
          taskRow = recovered ? recovered.task : reused;
        } else {
          taskRow = reused;
        }
      } else {
        const rawTitle =
          params.requestedTitle?.trim() ||
          params.promptPreview.replace(/\s+/g, " ").trim().slice(0, 80) ||
          `Dispatch ${targetAgentId.slice(0, 12)}`;
        taskRow = this.memoryStore.createTask({
          title: rawTitle,
          summary: params.promptPreview.slice(0, 1000),
          status: "in_progress",
          priority: "normal",
          ownerBotId: params.bot.id,
          requesterKind: "bot",
          requesterId: `bot:${params.bot.id}`,
          sourceThreadId,
          autoCreated: true,
          autoCreateSource: "dispatch",
          eventActorKind: "system",
          eventActorId: params.bot.id,
          eventSummary: `Auto-created from bot_dispatch_agent (${cleanDispatchId})`,
        });
        autoCreated = true;
      }
    }

    const targetHostId = params.targetHostId?.trim() || this.getHostId();
    this.memoryStore.setBotDispatchTaskId(cleanDispatchId, taskRow.taskId);
    this.memoryStore.addTaskLink({
      taskId: taskRow.taskId,
      kind: "agent",
      targetId: targetAgentId,
      hostId: targetHostId,
      workspaceId,
      targetBotId: params.bot.id,
      relation: "executes",
      label: targetAgentId,
      actorKind: "system",
      actorId: params.bot.id,
    });
    this.memoryStore.addTaskLink({
      taskId: taskRow.taskId,
      kind: "dispatch",
      targetId: cleanDispatchId,
      hostId: this.getHostId(),
      workspaceId,
      targetBotId: params.bot.id,
      relation: "executes",
      label: cleanDispatchId,
      actorKind: "system",
      actorId: params.bot.id,
    });
    if (workspaceId) {
      this.memoryStore.addTaskLink({
        taskId: taskRow.taskId,
        kind: "workspace",
        targetId: workspaceId,
        hostId: targetHostId,
        workspaceId,
        relation: "observes",
        actorKind: "system",
        actorId: params.bot.id,
      });
    }

    const reopenedBotIds = isBotTaskActiveStatus(taskRow.status)
      ? await this.reopenTasksCompletedThreadsForTaskTree([taskRow.taskId], params.paseo)
      : [];

    const refreshed = this.memoryStore.getTask(taskRow.taskId)!;
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const [task] = this.hydrateTaskRecords({
      rows: [refreshed],
      liveMap,
      nowMs: Date.now(),
      canViewTask: (row) => this.canBotViewTask(params.bot, row),
    });
    if (autoCreated && sourceThreadId) {
      await this.appendTimelineCardSafe({
        threadId: sourceThreadId,
        task: task!,
        action: "auto_created",
        paseo: params.paseo,
      });
    }
    this.emitTaskChange({
      botIds: [params.bot.id, refreshed.ownerBotId, ...reopenedBotIds],
      taskId: task!.taskId,
      eventKind: autoCreated ? "auto_created" : "linked",
      updatedAt: task!.updatedAt,
    });
    return { taskId: task!.taskId, autoCreated, task: task! };
  }

  async ensureTaskForDelegation(params: EnsureTaskForDelegationParams): Promise<{
    taskId: string;
    autoCreated: boolean;
    task: BotTaskRecord;
    callerTaskId: string | null;
    callerTaskAutoCreated: boolean;
  }> {
    const cleanDelegationId = params.delegationId.trim();
    const delegation = cleanDelegationId ? this.memoryStore.getDelegation(cleanDelegationId) : null;
    if (!delegation) {
      throw new Error(`Delegation '${params.delegationId}' not found.`);
    }
    const callerBot = delegation.callerBotId
      ? (this.botStore.getBot(delegation.callerBotId) ?? null)
      : null;
    const callerAgentId = delegation.callerAgentId;
    const targetThreadId = delegation.botThreadId;
    const actorMemberId = delegation.actorMemberId;
    const taskSummary = delegation.taskSummary;
    const cleanCallerThreadId = delegation.callerThreadId?.trim() || null;
    const callerThread = cleanCallerThreadId
      ? (this.memoryStore.getThread(cleanCallerThreadId) ?? null)
      : null;

    const cleanTaskId = params.taskRef?.requestedTaskId?.trim() || null;
    const cleanPreallocatedTaskId = params.taskRef?.preallocatedTaskId?.trim() || null;
    let cleanParentId = params.taskRef?.requestedParentTaskId?.trim() || null;
    const refCheck = this.validateDelegationTaskRefs({
      callerBot,
      actorMemberId,
      targetBotId: params.targetBot.id,
      requestedTaskId: cleanTaskId,
      requestedParentTaskId: cleanParentId,
      isCallerInDelegationThread: Boolean(
        callerThread && resolveBotThreadKind(callerThread) === "delegation",
      ),
    });
    let taskRow: BotTaskDbRow | null = null;
    let autoCreated = false;
    let resolvedCallerTaskId = delegation.callerTaskId?.trim() || null;
    let callerTaskAutoCreated = false;

    if (params.callerBackfill?.enabled && callerBot && cleanCallerThreadId) {
      const callerThreadKind = callerThread ? resolveBotThreadKind(callerThread) : "human";
      let requesterKind: BotTaskRequesterKind = "system";
      let requesterId: string | null = `bot:${callerBot.id}`;
      const parentDelCallerBotId = params.callerBackfill.parentDelegationCallerBotId?.trim();
      if (callerThreadKind === "schedule") {
        requesterKind = "schedule";
        requesterId = cleanCallerThreadId;
      } else if (callerThreadKind === "delegation" && parentDelCallerBotId) {
        requesterKind = "bot";
        requesterId = `bot:${parentDelCallerBotId}`;
      } else if (callerThreadKind === "human" && actorMemberId?.trim()) {
        requesterKind = "member";
        requesterId = actorMemberId.trim();
      }
      const rawThreadTitle = callerThread?.title?.trim() ?? "";
      const isDefaultTitle =
        !rawThreadTitle ||
        DEFAULT_CALLER_THREAD_TITLES.has(rawThreadTitle.toLowerCase()) ||
        isBotThreadPlaceholderTitle(rawThreadTitle, callerBot?.name) ||
        rawThreadTitle.startsWith("Delegate ·") ||
        rawThreadTitle.startsWith("Auto ·");
      const fallbackTitle =
        normalizeDelegationTitle(params.taskContent?.title, 60) ||
        deriveConciseDelegationTitle(params.taskContent?.rawTask ?? taskSummary, 40) ||
        `Delegate to ${params.targetBot.name}`;
      const backfillTitle = (isDefaultTitle ? fallbackTitle : rawThreadTitle).slice(0, 100);
      const backfillDetail = JSON.stringify({
        origin: "delegation_caller_backfill",
        triggerDelegationId: cleanDelegationId,
        callerTaskResolution: params.callerBackfill.resolution ?? "auto_backfilled_empty",
        ambiguousCandidateTaskIds: (params.callerBackfill.ambiguousCandidateTaskIds ?? []).slice(
          0,
          5,
        ),
      });
      const backfillRow = this.memoryStore.createTask({
        title: backfillTitle,
        summary: taskSummary.slice(0, 2000),
        status: "in_progress",
        priority: "normal",
        ownerBotId: callerBot.id,
        requesterKind,
        requesterId,
        sourceThreadId: cleanCallerThreadId,
        sourceAgentId: callerAgentId,
        autoCreated: true,
        autoCreateSource: "delegation_caller_backfill",
        initialLinks: [
          {
            kind: "thread",
            targetId: cleanCallerThreadId,
            hostId: this.getHostId(),
            targetBotId: callerBot.id,
            relation: "origin",
            label: rawThreadTitle || null,
          },
        ],
        eventActorKind: "system",
        eventActorId: callerBot.id,
        eventSummary: `Auto-backfilled caller task from delegation (${cleanDelegationId})`,
        eventDetailJson: backfillDetail,
      });
      resolvedCallerTaskId = backfillRow.taskId;
      cleanParentId = backfillRow.taskId;
      callerTaskAutoCreated = true;
      this.botTaskTurnMutatedHook?.(callerAgentId, backfillRow.taskId);
    }

    if (resolvedCallerTaskId) {
      this.memoryStore.setDelegationCallerTaskId(cleanDelegationId, resolvedCallerTaskId);
      const callerTaskRow = this.memoryStore.getTask(resolvedCallerTaskId);
      if (callerTaskRow) {
        this.memoryStore.addTaskLink({
          taskId: resolvedCallerTaskId,
          kind: "delegation",
          targetId: cleanDelegationId,
          hostId: this.getHostId(),
          targetBotId: params.targetBot.id,
          relation: "delegates",
          label: params.targetBot.name,
          actorKind: "system",
          actorId: callerBot?.id ?? actorMemberId ?? null,
        });
        if (cleanCallerThreadId && callerTaskRow.ownerBotId === callerBot?.id) {
          this.memoryStore.addTaskLink({
            taskId: resolvedCallerTaskId,
            kind: "thread",
            targetId: cleanCallerThreadId,
            hostId: this.getHostId(),
            targetBotId: callerBot.id,
            relation: "origin",
            label: callerThread?.title ?? null,
            actorKind: "system",
            actorId: callerBot.id,
          });
        }
      }
    }

    if (cleanTaskId && refCheck.spawnsChild) {
      cleanParentId = cleanTaskId;
    }

    const explicitReuseId = cleanTaskId && !refCheck.spawnsChild ? cleanTaskId : null;
    const reuseId = explicitReuseId ?? (params.taskRef?.reuseTargetTaskId?.trim() || null);
    if (reuseId) {
      const existing = this.memoryStore.getTask(reuseId);
      if (existing) {
        if (isBotTaskTerminalStatus(existing.status)) {
          taskRow = this.memoryStore.updateTask(existing.taskId, {
            status: "in_progress",
            eventKind: "status_changed",
            eventActorKind: callerBot ? "bot" : "member",
            eventActorId: callerBot?.id ?? actorMemberId ?? null,
            eventSummary: `Reopened task via delegation (${cleanDelegationId})`,
            eventDetailJson: JSON.stringify({
              reopen: true,
              delegationId: cleanDelegationId,
            }),
          }).task;
        } else if (existing.status === "pending") {
          taskRow = this.memoryStore.updateTask(existing.taskId, {
            status: "in_progress",
            eventActorKind: callerBot ? "bot" : "member",
            eventActorId: callerBot?.id ?? actorMemberId ?? null,
          }).task;
        } else {
          taskRow = existing;
        }
      }
    }

    if (!taskRow) {
      if (cleanParentId) {
        const parentTask = this.memoryStore.getTask(cleanParentId);
        if (!parentTask) {
          throw new Error(`Parent task '${cleanParentId}' not found.`);
        }
      }
      const cleanTitle =
        normalizeDelegationTitle(params.taskContent?.title, 60) ||
        deriveConciseDelegationTitle(params.taskContent?.rawTask ?? taskSummary, 40) ||
        `Delegate to ${params.targetBot.name}`;
      taskRow = this.memoryStore.createTask({
        ...(cleanPreallocatedTaskId ? { taskId: cleanPreallocatedTaskId } : {}),
        parentTaskId: cleanParentId,
        title: cleanTitle,
        summary: taskSummary.slice(0, 2000),
        status: "in_progress",
        priority: "normal",
        ownerBotId: params.targetBot.id,
        requesterKind: callerBot ? "bot" : "member",
        requesterId: callerBot ? `bot:${callerBot.id}` : (actorMemberId ?? callerAgentId),
        sourceThreadId: targetThreadId,
        sourceAgentId: callerAgentId,
        autoCreated: true,
        autoCreateSource: "delegation",
        eventActorKind: "system",
        eventActorId: callerBot?.id ?? actorMemberId ?? null,
        eventSummary: `Auto-created from delegation (${cleanDelegationId})`,
      });
      autoCreated = true;
    }

    this.memoryStore.setDelegationTaskId(cleanDelegationId, taskRow.taskId);
    this.memoryStore.addTaskLink({
      taskId: taskRow.taskId,
      kind: "delegation",
      targetId: cleanDelegationId,
      hostId: this.getHostId(),
      targetBotId: params.targetBot.id,
      relation: "delegates",
      label: params.targetBot.name,
      actorKind: "system",
      actorId: callerBot?.id ?? actorMemberId ?? null,
    });
    this.memoryStore.addTaskLink({
      taskId: taskRow.taskId,
      kind: "thread",
      targetId: targetThreadId,
      hostId: this.getHostId(),
      targetBotId: params.targetBot.id,
      relation: "origin",
      label: params.targetBot.name,
      actorKind: "system",
      actorId: params.targetBot.id,
    });

    const reopenIds = [taskRow.taskId, ...(resolvedCallerTaskId ? [resolvedCallerTaskId] : [])];
    const reopenedBotIds = isBotTaskActiveStatus(taskRow.status)
      ? await this.reopenTasksCompletedThreadsForTaskTree(reopenIds, params.paseo)
      : [];

    const refreshed = this.memoryStore.getTask(taskRow.taskId)!;
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    let delegationCanViewTask: (row: BotTaskDbRow) => boolean;
    if (callerBot) {
      const caller = callerBot;
      delegationCanViewTask = (row) => this.canBotViewTask(caller, row);
    } else if (actorMemberId?.trim()) {
      const actorId = actorMemberId.trim();
      delegationCanViewTask = (row) => this.isTaskVisibleToMember(row, actorId);
    } else {
      delegationCanViewTask = (row) => this.canBotViewTask(params.targetBot, row);
    }
    const [task] = this.hydrateTaskRecords({
      rows: [refreshed],
      liveMap,
      nowMs: Date.now(),
      canViewTask: delegationCanViewTask,
    });
    await this.appendTimelineCardSafe({
      threadId: targetThreadId,
      task: task!,
      action: autoCreated ? "auto_created" : "dispatched_to_bot",
      paseo: params.paseo,
    });
    this.emitTaskChange({
      botIds: [params.targetBot.id, ...(callerBot ? [callerBot.id] : []), ...reopenedBotIds],
      taskId: task!.taskId,
      eventKind: autoCreated ? "auto_created" : "linked",
      updatedAt: task!.updatedAt,
    });
    return {
      taskId: task!.taskId,
      autoCreated,
      task: task!,
      callerTaskId: resolvedCallerTaskId,
      callerTaskAutoCreated,
    };
  }

  async ensureTaskForHandoff(
    params: EnsureTaskForHandoffParams,
  ): Promise<{ taskId: string; autoCreated: boolean; task: BotTaskRecord }> {
    const cleanRequestedId = params.requestedTaskId?.trim() || null;
    const { workspaceId, handoffId, summary } = params.handoff;
    const targetLabel = params.handoff.targetLabel?.trim() || "teammate";
    let taskRow: BotTaskDbRow | null = null;
    let autoCreated = false;

    if (cleanRequestedId) {
      const existing = this.memoryStore.getTask(cleanRequestedId);
      if (!existing) {
        throw new Error(`Task '${cleanRequestedId}' not found.`);
      }
      this.assertBotCanMutateTask(params.bot, existing);
      taskRow =
        existing.status === "pending" || existing.status === "in_progress"
          ? this.memoryStore.updateTask(existing.taskId, {
              status: "waiting",
              blockedReason: `Handed off to ${targetLabel}`,
              eventActorKind: "bot",
              eventActorId: params.bot.id,
            }).task
          : existing;
    } else {
      taskRow = this.memoryStore.createTask({
        title: `Handoff ${workspaceId} -> ${targetLabel}`.slice(0, 160),
        summary: summary.slice(0, 2000),
        status: "waiting",
        priority: "normal",
        ownerBotId: params.bot.id,
        requesterKind: "bot",
        requesterId: `bot:${params.bot.id}`,
        sourceThreadId: params.sourceThreadId,
        blockedReason: `Waiting on handoff acceptance (${targetLabel})`,
        autoCreated: true,
        autoCreateSource: "handoff",
        eventActorKind: "system",
        eventActorId: params.bot.id,
      });
      autoCreated = true;
    }

    this.memoryStore.addTaskLink({
      taskId: taskRow.taskId,
      kind: "workspace",
      targetId: workspaceId,
      hostId: this.getHostId(),
      workspaceId,
      relation: "hands_off",
      label: workspaceId,
      actorKind: "system",
      actorId: params.bot.id,
    });
    if (handoffId?.trim()) {
      this.memoryStore.addTaskLink({
        taskId: taskRow.taskId,
        kind: "handoff",
        targetId: handoffId.trim(),
        hostId: this.getHostId(),
        workspaceId,
        relation: "hands_off",
        actorKind: "system",
        actorId: params.bot.id,
      });
    }

    const reopenedBotIds = isBotTaskActiveStatus(taskRow.status)
      ? await this.reopenTasksCompletedThreadsForTaskTree([taskRow.taskId], params.paseo)
      : [];

    const refreshed = this.memoryStore.getTask(taskRow.taskId)!;
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo);
    const [task] = this.hydrateTaskRecords({
      rows: [refreshed],
      liveMap,
      nowMs: Date.now(),
      canViewTask: (row) => this.canBotViewTask(params.bot, row),
    });
    if (autoCreated && params.sourceThreadId) {
      await this.appendTimelineCardSafe({
        threadId: params.sourceThreadId,
        task: task!,
        action: "auto_created",
        paseo: params.paseo,
      });
    }
    this.emitTaskChange({
      botIds: [params.bot.id, ...reopenedBotIds],
      taskId: task!.taskId,
      eventKind: autoCreated ? "auto_created" : "linked",
      updatedAt: task!.updatedAt,
    });
    return { taskId: task!.taskId, autoCreated, task: task! };
  }

  /**
   * Captures child agents spawned by managed bots via Paseo native `create_agent`
   * (covering both inherited `background: true` and explicit foreground `background: false`).
   */
  async handleNativeCreateAgentAfter(
    agent: {
      id: string;
      title?: string | null;
      workspaceId?: string | null;
      parentAgentId?: string | null;
      background?: boolean | null;
      metadata?: Record<string, unknown> | null;
      labels?: Record<string, unknown> | null;
    },
    paseo?: PaseoApi | null,
  ): Promise<{ captured: boolean; taskId: string | null; autoCreated: boolean }> {
    this.invalidateLiveAgentCache();
    // Deduplicate against bot_dispatches & existing bot_task_links.
    const existingDispatches = this.memoryStore.listDispatchesByTargetAgentId(agent.id, 1);
    const existingLinkedTaskIds = this.memoryStore.findTaskIdsByLink("agent", agent.id);
    if (existingDispatches.length > 0 || existingLinkedTaskIds.length > 0) {
      return {
        captured: false,
        taskId: existingLinkedTaskIds[0] ?? existingDispatches[0]?.taskId ?? null,
        autoCreated: false,
      };
    }

    const activePaseo = paseo ?? this.getPaseo?.();
    let explicitTaskId = pickTaskIdFromMetaAndLabels(agent.metadata, agent.labels);
    const payloadParentAgentId =
      agent.parentAgentId?.trim() ||
      (typeof agent.labels?.["paseo.parent-agent-id"] === "string"
        ? agent.labels["paseo.parent-agent-id"].trim()
        : "") ||
      "";
    let fallbackLabels: Record<string, unknown> | null = null;
    if ((!explicitTaskId || !payloadParentAgentId) && activePaseo?.agents?.ref) {
      try {
        const handle = activePaseo.agents.ref(agent.id) as {
          current?: () => { labels?: unknown } | null | undefined;
        } | null;
        const rawFallbackLabels = handle?.current?.()?.labels ?? null;
        if (
          rawFallbackLabels &&
          typeof rawFallbackLabels === "object" &&
          !Array.isArray(rawFallbackLabels)
        ) {
          fallbackLabels = rawFallbackLabels as Record<string, unknown>;
          if (!explicitTaskId) {
            explicitTaskId = pickTaskIdFromMetaAndLabels(null, fallbackLabels);
          }
        }
      } catch {
        // Non-blocking fallback: ignore ref/current errors
      }
    }

    const parentAgentId =
      payloadParentAgentId ||
      (typeof fallbackLabels?.["paseo.parent-agent-id"] === "string"
        ? fallbackLabels["paseo.parent-agent-id"].trim()
        : "") ||
      null;
    const parentThread = parentAgentId ? this.memoryStore.getThreadByAgentId(parentAgentId) : null;
    const parentAgentLinkTaskIds = parentAgentId
      ? this.memoryStore.findTaskIdsByLink("agent", parentAgentId)
      : [];
    const parentDispatchTaskIds = parentAgentId
      ? this.memoryStore.listDistinctDispatchTaskIdsByTargetAgentId(parentAgentId, 100)
      : [];
    const parentDelegationTaskIds = parentAgentId
      ? this.memoryStore
          .listActiveDelegationsByBotAgentId(parentAgentId)
          .filter((d) => d.status === "running")
          .map((d) => d.taskId)
          .filter((id): id is string => Boolean(id))
      : [];
    const parentAgentDirectTaskIds = Array.from(
      new Set([...parentAgentLinkTaskIds, ...parentDispatchTaskIds, ...parentDelegationTaskIds]),
    );
    const parentAgentDirectTasks =
      parentAgentDirectTaskIds.length > 0
        ? this.memoryStore.getTasksByIds(parentAgentDirectTaskIds)
        : [];
    const parentLinkedTaskId = parentAgentLinkTaskIds[0] ?? null;
    const parentLinkedTask = parentLinkedTaskId
      ? this.memoryStore.getTask(parentLinkedTaskId)
      : null;
    const matchingParentLinkedTask =
      parentThread?.botId && parentLinkedTask && parentLinkedTask.ownerBotId !== parentThread.botId
        ? null
        : parentLinkedTask;

    const ownerBotId =
      parentThread?.botId ??
      parentAgentDirectTasks.find((t) => isBotTaskActiveStatus(t.status))?.ownerBotId ??
      matchingParentLinkedTask?.ownerBotId ??
      parentAgentDirectTasks[0]?.ownerBotId ??
      null;

    const wsKey = agent.workspaceId?.trim() || "";
    if (
      wsKey &&
      !explicitTaskId &&
      agent.background !== true &&
      (this.pendingPluginDispatchWorkspaces.get(wsKey) ?? 0) > 0
    ) {
      return { captured: false, taskId: null, autoCreated: false };
    }

    if (!ownerBotId && !explicitTaskId) {
      return { captured: false, taskId: null, autoCreated: false };
    }

    const ownerBot = ownerBotId ? this.botStore.getBot(ownerBotId) : null;
    let taskRow: BotTaskDbRow | null = null;
    let autoCreated = false;

    if (explicitTaskId) {
      const candidate = this.memoryStore.getTask(explicitTaskId);
      if (candidate) {
        let permitted = false;
        if (ownerBot) {
          try {
            this.assertBotCanMutateTask(ownerBot, candidate);
            permitted = true;
          } catch {
            permitted = false;
          }
        } else {
          let resolvedOwner = parseWorkspaceOwnerMetadata(agent.metadata);
          if (!resolvedOwner && agent.workspaceId && activePaseo?.workspaces?.ref) {
            try {
              const wsRef = activePaseo.workspaces.ref(agent.workspaceId);
              const wsSnap =
                (await wsRef?.refresh?.().catch(() => null)) ?? wsRef?.current?.() ?? null;
              resolvedOwner = parseWorkspaceOwnerMetadata(wsSnap?.metadata);
            } catch {
              resolvedOwner = null;
            }
          }
          if (resolvedOwner?.kind === "member" && resolvedOwner.id.trim()) {
            const candBot = this.botStore.getBot(candidate.ownerBotId);
            permitted = Boolean(
              candBot && this.canMemberWriteBot(candBot, resolvedOwner.id.trim()),
            );
          } else if (resolvedOwner?.kind === "bot" && resolvedOwner.id.trim()) {
            const rawBotId = resolvedOwner.id.trim();
            const wsBotId = rawBotId.startsWith("bot:") ? rawBotId.slice(4) : rawBotId;
            const wsBot = this.botStore.getBot(wsBotId);
            if (wsBot) {
              try {
                this.assertBotCanMutateTask(wsBot, candidate);
                permitted = true;
              } catch {
                permitted = false;
              }
            }
          }
        }
        if (permitted) {
          taskRow =
            candidate.status === "pending"
              ? this.memoryStore.updateTask(candidate.taskId, {
                  status: "in_progress",
                  eventActorKind: "hook",
                  eventActorId: agent.id,
                  eventSummary: `Bound native create_agent child ${agent.id}`,
                }).task
              : candidate;
        }
      }
    }

    if (!taskRow && !explicitTaskId && ownerBot) {
      const bindMatchedParentTask = (matched: BotTaskDbRow): BotTaskDbRow =>
        matched.status === "pending"
          ? this.memoryStore.updateTask(matched.taskId, {
              status: "in_progress",
              eventActorKind: "hook",
              eventActorId: agent.id,
              eventSummary: `Bound native create_agent child ${agent.id}`,
            }).task
          : matched;
      const parentThreadKind = parentThread ? resolveBotThreadKind(parentThread) : null;
      const isDerivative = isSubagentOrReadOnlyReviewDerivative({
        agent,
        fallbackLabels,
        parentThread,
        hasParentAgentTask: parentAgentDirectTasks.length > 0,
      });
      const cleanWorkspaceId = agent.workspaceId?.trim() || "";

      // Priority A: parent agent direct active tasks (agent link / dispatch / running delegation).
      const allowMultiA = !parentThread || isDerivative || parentThreadKind === "delegation";
      const matchedA = this.pickPreferredActiveParentTask(parentAgentDirectTasks, ownerBot, {
        allowMultiHeuristic: allowMultiA,
      });
      if (matchedA) {
        taskRow = bindMatchedParentTask(matchedA);
      }

      // Priority B: workspace active tasks (non-bot: workspaces).
      let hadAmbiguousWorkspaceTasks = false;
      if (!taskRow && cleanWorkspaceId && !cleanWorkspaceId.startsWith("bot:")) {
        const wsTaskIds = this.memoryStore.findTaskIdsByLink("workspace", cleanWorkspaceId);
        const wsTasks = wsTaskIds.length > 0 ? this.memoryStore.getTasksByIds(wsTaskIds) : [];
        const activeWsTasks = wsTasks.filter(
          (t) => t.ownerBotId === ownerBot.id && isBotTaskActiveStatus(t.status),
        );
        const matchedB = this.pickPreferredActiveParentTask(activeWsTasks, ownerBot, {
          allowMultiHeuristic: isDerivative,
        });
        if (matchedB) {
          taskRow = bindMatchedParentTask(matchedB);
        } else if (activeWsTasks.length > 1) {
          hadAmbiguousWorkspaceTasks = true;
        }
      }

      // Priority C: parent thread direct active tasks (with primary-thread cross-workspace isolation).
      if (
        !taskRow &&
        parentThread &&
        !(hadAmbiguousWorkspaceTasks && parentThread.isPrimary && !isDerivative)
      ) {
        const directThreadTaskIds = this.memoryStore.findDirectTaskIdsByThreadId(
          parentThread.threadId,
        );
        let candidateThreadTasks =
          directThreadTaskIds.length > 0
            ? this.memoryStore
                .getTasksByIds(directThreadTaskIds)
                .filter((t) => t.ownerBotId === ownerBot.id && isBotTaskActiveStatus(t.status))
            : [];
        if (parentThread.isPrimary && !isDerivative && candidateThreadTasks.length > 0) {
          const linksByTaskId = this.memoryStore.listTaskLinksForTasks(
            candidateThreadTasks.map((t) => t.taskId),
          );
          candidateThreadTasks = candidateThreadTasks.filter((t) => {
            const wsLinks = (linksByTaskId.get(t.taskId) ?? []).filter(
              (l) => l.kind === "workspace",
            );
            if (wsLinks.length === 0) {
              return true;
            }
            if (!cleanWorkspaceId) {
              return false;
            }
            return wsLinks.some((l) => l.targetId === cleanWorkspaceId);
          });
        }
        const matchedC = this.pickPreferredActiveParentTask(candidateThreadTasks, ownerBot, {
          allowMultiHeuristic: parentThreadKind === "delegation" || isDerivative,
        });
        if (matchedC) {
          taskRow = bindMatchedParentTask(matchedC);
        }
      }
    }

    if (!taskRow && ownerBot) {
      const sameBotParentLinkedTask =
        parentLinkedTask && parentLinkedTask.ownerBotId === ownerBot.id ? parentLinkedTask : null;
      let autoParentTaskId = sameBotParentLinkedTask?.taskId ?? null;
      if (
        autoParentTaskId &&
        this.memoryStore.getTaskDepth(autoParentTaskId) >= BOT_TASK_MAX_TREE_DEPTH
      ) {
        autoParentTaskId = null;
      }
      const fallbackTitle = agent.title?.trim() || `Subagent ${agent.id.slice(0, 12)}`;
      taskRow = this.memoryStore.createTask({
        parentTaskId: autoParentTaskId,
        title: fallbackTitle.slice(0, 160),
        summary: `Captured from native create_agent child ${agent.id}`,
        status: "in_progress",
        priority: "normal",
        ownerBotId: ownerBot.id,
        requesterKind: "bot",
        requesterId: `bot:${ownerBot.id}`,
        sourceThreadId: parentThread?.threadId ?? sameBotParentLinkedTask?.sourceThreadId ?? null,
        sourceAgentId: parentAgentId,
        autoCreated: true,
        autoCreateSource: "native_create_agent_hook",
        eventActorKind: "hook",
        eventActorId: agent.id,
        eventSummary: `Auto-created via agent.create.after for ${agent.id}`,
      });
      autoCreated = true;
    }

    if (!taskRow) {
      if (
        explicitTaskId &&
        agent.metadata?.[TEAM_COLLAB_TASK_ID_META_KEY] != null &&
        activePaseo?.agents?.ref
      ) {
        try {
          const handle = activePaseo.agents.ref(agent.id) as {
            setMetadata?: (meta: Record<string, unknown>) => Promise<unknown>;
          } | null;
          if (typeof handle?.setMetadata === "function") {
            await handle.setMetadata({ [TEAM_COLLAB_TASK_ID_META_KEY]: null }).catch(() => {});
          }
        } catch {
          // Best-effort cleanup: ignore setMetadata errors
        }
      }
      return { captured: false, taskId: null, autoCreated: false };
    }

    this.memoryStore.addTaskLink({
      taskId: taskRow.taskId,
      kind: "agent",
      targetId: agent.id,
      hostId: this.getHostId(),
      workspaceId: agent.workspaceId ?? null,
      targetBotId: taskRow.ownerBotId,
      relation: "executes",
      label: agent.title?.trim() || agent.id,
      actorKind: "hook",
      actorId: agent.id,
    });
    if (agent.workspaceId) {
      this.memoryStore.addTaskLink({
        taskId: taskRow.taskId,
        kind: "workspace",
        targetId: agent.workspaceId,
        hostId: this.getHostId(),
        workspaceId: agent.workspaceId,
        relation: "observes",
        actorKind: "hook",
        actorId: agent.id,
      });
      if (ownerBot) {
        await this.ensureWorkspaceDispatchedBotMetadata({
          workspaceId: agent.workspaceId,
          bot: ownerBot,
          source: "native_agent",
          paseo: activePaseo,
        });
      }
    }

    if (activePaseo?.agents?.ref) {
      try {
        const handle = activePaseo.agents.ref(agent.id) as {
          setMetadata?: (meta: Record<string, unknown>) => Promise<unknown>;
        } | null;
        if (typeof handle?.setMetadata === "function") {
          await handle
            .setMetadata({ [TEAM_COLLAB_TASK_ID_META_KEY]: taskRow.taskId })
            .catch(() => {});
        }
      } catch {
        // Ignore setMetadata errors if agent handle is unavailable
      }
    }

    const reopenedBotIds = isBotTaskActiveStatus(taskRow.status)
      ? await this.reopenTasksCompletedThreadsForTaskTree([taskRow.taskId], activePaseo)
      : [];

    const refreshed = this.memoryStore.getTask(taskRow.taskId)!;
    const liveMap = await this.fetchLiveAgentMetaMap(activePaseo);
    const [task] = this.hydrateTaskRecords({
      rows: [refreshed],
      liveMap,
      nowMs: Date.now(),
      ...(ownerBot
        ? { canViewTask: (row: BotTaskDbRow) => this.canBotViewTask(ownerBot, row) }
        : {}),
    });
    const cardThreadId = parentThread?.threadId ?? refreshed.sourceThreadId;
    if (autoCreated && cardThreadId) {
      await this.appendTimelineCardSafe({
        threadId: cardThreadId,
        task: task!,
        action: "auto_created",
        paseo: activePaseo,
      });
    }
    this.emitTaskChange({
      botIds: [taskRow.ownerBotId, ...reopenedBotIds],
      taskId: task!.taskId,
      eventKind: autoCreated ? "auto_created" : "linked",
      updatedAt: task!.updatedAt,
    });
    return { captured: true, taskId: task!.taskId, autoCreated };
  }

  async ensureWorkspaceDispatchedBotMetadata(params: {
    workspaceId: string;
    bot: Pick<BotDefinition, "id" | "name" | "shortName" | "scope" | "ownerMemberId" | "teamSlug">;
    source: WorkspaceDispatchedBotSource;
    hostId?: string | null;
    paseo?: PaseoApi | null;
    nowIso?: string;
  }): Promise<{ written: boolean; metadata: WorkspaceDispatchedBotMetadata | null }> {
    const cleanWsId = params.workspaceId.trim();
    if (!cleanWsId) {
      return { written: false, metadata: null };
    }
    const activePaseo = params.paseo ?? this.getPaseo?.();
    const wsRef = activePaseo?.workspaces?.ref?.(cleanWsId) as
      | {
          refresh?: () => Promise<{ metadata?: unknown } | null>;
          current?: () => { metadata?: unknown } | null;
          setMetadata?: (meta: Record<string, unknown>) => Promise<unknown>;
        }
      | null
      | undefined;
    if (!wsRef) {
      return { written: false, metadata: null };
    }

    try {
      const snap = (await wsRef.refresh?.().catch(() => null)) ?? wsRef.current?.() ?? null;
      const existing = parseWorkspaceDispatchedBotMetadata(snap?.metadata);
      if (existing) {
        return { written: false, metadata: existing };
      }
      if (typeof wsRef.setMetadata !== "function") {
        return { written: false, metadata: null };
      }
      const payload: WorkspaceDispatchedBotMetadata = {
        botId: params.bot.id,
        botName: params.bot.name,
        ...(params.bot.shortName ? { botShortName: params.bot.shortName } : {}),
        botScope: params.bot.scope,
        ownerMemberId: params.bot.ownerMemberId,
        teamSlug: params.bot.teamSlug ?? null,
        originHostId: params.hostId ?? this.getHostId(),
        dispatchedAt: params.nowIso ?? new Date().toISOString(),
        source: params.source,
      };
      await wsRef.setMetadata({
        [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: payload,
      });
      return { written: true, metadata: payload };
    } catch (err) {
      console.warn(
        `[team-collab] failed to persist dispatched-bot metadata for workspace ${cleanWsId}:`,
        err instanceof Error ? err.message : String(err),
      );
      return { written: false, metadata: null };
    }
  }

  async buildWorkspaceBotBriefs(params: {
    workspaceIds?: readonly string[];
    workspacesById?: ReadonlyMap<string, { metadata?: unknown }>;
    actorMemberId?: string | null;
    paseo?: PaseoApi | null;
    nowMs?: number;
  }): Promise<{
    workspaceBots: WorkspaceBotSummaryBrief[];
    botCatalog: SidebarBotCatalogEntry[];
  }> {
    const actorMemberId = params.actorMemberId ?? null;
    const actorTeams = this.resolveMemberTeams(actorMemberId);

    const allBots = this.botStore.listBots();
    const liveBotsById = new Map<string, BotDefinition>();
    const botCatalog: SidebarBotCatalogEntry[] = [];
    for (const bot of allBots) {
      liveBotsById.set(bot.id, bot);
      if (canMemberViewBot(bot, actorMemberId, actorTeams)) {
        botCatalog.push({
          botId: bot.id,
          name: bot.name,
          ...(bot.shortName ? { shortName: bot.shortName } : {}),
          color: bot.avatar.color,
          scope: bot.scope,
          ownerMemberId: bot.ownerMemberId,
          teamSlug: bot.teamSlug ?? null,
          maintainerMemberIds: bot.maintainerMemberIds,
        });
      }
    }

    const wsIdSet =
      params.workspaceIds !== undefined
        ? new Set(params.workspaceIds.map((id) => id.trim()).filter(Boolean))
        : null;
    if (wsIdSet && wsIdSet.size === 0) {
      return { workspaceBots: [], botCatalog };
    }

    const activity = this.memoryStore.queryWorkspaceBotActivity({
      workspaceIds: params.workspaceIds,
    });
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo, params.nowMs ?? Date.now());

    type BotAgg = {
      botId: string;
      firstSeenAt: string;
      lastActivityAt: string;
      hasActiveAgent: boolean;
      activeAgentLastActivityAt: string | null;
      hasActiveTask: boolean;
      activeTaskUpdatedAt: string | null;
      metadataOnly: boolean;
    };

    const byWorkspace = new Map<string, Map<string, BotAgg>>();
    const missingBotIds = new Set<string>();

    const pickEarlier = (current: string, candidate: string | null | undefined): string => {
      if (!candidate) return current;
      if (!current) return candidate;
      const curMs = Date.parse(current);
      const candMs = Date.parse(candidate);
      if (Number.isFinite(curMs) && Number.isFinite(candMs)) {
        return candMs < curMs ? candidate : current;
      }
      return candidate < current ? candidate : current;
    };
    const pickLater = (
      current: string | null,
      candidate: string | null | undefined,
    ): string | null => {
      if (!candidate) return current;
      if (!current) return candidate;
      const curMs = Date.parse(current);
      const candMs = Date.parse(candidate);
      if (Number.isFinite(curMs) && Number.isFinite(candMs)) {
        return candMs > curMs ? candidate : current;
      }
      return candidate > current ? candidate : current;
    };

    const getOrCreateAgg = (
      wsId: string,
      botId: string,
      seedIso: string,
      metadataOnly = false,
    ): BotAgg => {
      let botMap = byWorkspace.get(wsId);
      if (!botMap) {
        botMap = new Map<string, BotAgg>();
        byWorkspace.set(wsId, botMap);
      }
      let agg = botMap.get(botId);
      if (!agg) {
        agg = {
          botId,
          firstSeenAt: seedIso,
          lastActivityAt: seedIso,
          hasActiveAgent: false,
          activeAgentLastActivityAt: null,
          hasActiveTask: false,
          activeTaskUpdatedAt: null,
          metadataOnly,
        };
        botMap.set(botId, agg);
      } else if (!metadataOnly) {
        agg.metadataOnly = false;
      }
      if (!liveBotsById.has(botId)) {
        missingBotIds.add(botId);
      }
      return agg;
    };

    for (const row of activity.taskLinks) {
      const wsId =
        row.resolvedWorkspaceId ||
        (row.kind === "agent" ? (liveMap?.get(row.targetId)?.workspaceId ?? null) : null);
      if (!wsId) continue;
      if (wsIdSet && !wsIdSet.has(wsId)) continue;
      const botId = row.ownerBotId.trim();
      if (!botId) continue;

      const seedIso = row.linkCreatedAt || row.taskCreatedAt || row.taskUpdatedAt;
      if (!seedIso) continue;
      const agg = getOrCreateAgg(wsId, botId, seedIso);
      agg.firstSeenAt = pickEarlier(agg.firstSeenAt, row.linkCreatedAt);
      agg.firstSeenAt = pickEarlier(agg.firstSeenAt, row.taskCreatedAt);
      agg.lastActivityAt = pickLater(agg.lastActivityAt, row.linkCreatedAt) ?? agg.lastActivityAt;
      agg.lastActivityAt = pickLater(agg.lastActivityAt, row.taskUpdatedAt) ?? agg.lastActivityAt;

      if (isBotTaskActiveStatus(row.taskStatus)) {
        agg.hasActiveTask = true;
        agg.activeTaskUpdatedAt = pickLater(agg.activeTaskUpdatedAt, row.taskUpdatedAt);
      }

      if (row.kind === "agent" && liveMap !== null) {
        const live = liveMap.get(row.targetId);
        if (live) {
          agg.lastActivityAt =
            pickLater(agg.lastActivityAt, live.lastActivityAt) ?? agg.lastActivityAt;
          if (
            !live.archivedAt &&
            isBotTaskLinkActiveRuntimeStatus(this.mapLiveAgentToRuntimeStatus(live))
          ) {
            agg.hasActiveAgent = true;
            agg.activeAgentLastActivityAt = pickLater(
              agg.activeAgentLastActivityAt,
              live.lastActivityAt ?? row.linkCreatedAt,
            );
          }
        }
      }
    }

    for (const d of activity.dispatches) {
      const wsId = d.workspaceId;
      if (!wsId) continue;
      if (wsIdSet && !wsIdSet.has(wsId)) continue;
      const botId = d.sourceBotId.trim();
      if (!botId) continue;

      const seedIso = d.createdAt || d.updatedAt;
      if (!seedIso) continue;
      const agg = getOrCreateAgg(wsId, botId, seedIso);
      agg.firstSeenAt = pickEarlier(agg.firstSeenAt, d.createdAt);
      agg.lastActivityAt = pickLater(agg.lastActivityAt, d.createdAt) ?? agg.lastActivityAt;
      agg.lastActivityAt = pickLater(agg.lastActivityAt, d.updatedAt) ?? agg.lastActivityAt;
      agg.lastActivityAt = pickLater(agg.lastActivityAt, d.completedAt) ?? agg.lastActivityAt;

      if (liveMap !== null) {
        const live = liveMap.get(d.targetAgentId);
        if (live) {
          agg.lastActivityAt =
            pickLater(agg.lastActivityAt, live.lastActivityAt) ?? agg.lastActivityAt;
          if (
            !live.archivedAt &&
            isBotTaskLinkActiveRuntimeStatus(this.mapLiveAgentToRuntimeStatus(live))
          ) {
            agg.hasActiveAgent = true;
            agg.activeAgentLastActivityAt = pickLater(
              agg.activeAgentLastActivityAt,
              live.lastActivityAt ?? d.updatedAt,
            );
          }
        }
      } else if (d.status === "running") {
        agg.hasActiveAgent = true;
        agg.activeAgentLastActivityAt = pickLater(agg.activeAgentLastActivityAt, d.updatedAt);
      }
    }

    // HIGH-1: Seed deleted bots referenced only via bot_create_workspace metadata so authorized
    // tombstones can be emitted cleanly while unauthorized/unproven ones stay fail-closed.
    for (const [wsId, wsEntry] of params.workspacesById?.entries() ?? []) {
      if (wsIdSet && !wsIdSet.has(wsId)) continue;
      const wsMetaBot = parseWorkspaceDispatchedBotMetadata(wsEntry.metadata);
      if (!wsMetaBot) continue;
      if (liveBotsById.has(wsMetaBot.botId)) continue;
      if (byWorkspace.get(wsId)?.has(wsMetaBot.botId)) continue;
      getOrCreateAgg(wsId, wsMetaBot.botId, wsMetaBot.dispatchedAt, true);
    }

    const tombstones =
      missingBotIds.size > 0
        ? this.memoryStore.listBotTombstones(Array.from(missingBotIds))
        : new Map();

    const workspaceBots: WorkspaceBotSummaryBrief[] = [];
    for (const [wsId, botMap] of byWorkspace.entries()) {
      const wsMetaBot = parseWorkspaceDispatchedBotMetadata(
        params.workspacesById?.get(wsId)?.metadata,
      );
      const participants: WorkspaceBotParticipantBrief[] = [];

      for (const agg of botMap.values()) {
        const liveBot = liveBotsById.get(agg.botId) ?? null;
        if (liveBot) {
          if (!canMemberViewBot(liveBot, actorMemberId, actorTeams)) {
            continue;
          }
          participants.push({
            botId: agg.botId,
            botName: liveBot.name,
            ...(liveBot.shortName ? { botShortName: liveBot.shortName } : {}),
            color: liveBot.avatar.color,
            hasActiveAgent: agg.hasActiveAgent,
            activeAgentLastActivityAt: agg.activeAgentLastActivityAt,
            hasActiveTask: agg.hasActiveTask,
            activeTaskUpdatedAt: agg.activeTaskUpdatedAt,
            firstSeenAt: agg.firstSeenAt,
            lastActivityAt: agg.lastActivityAt,
            isDeleted: false,
          });
          continue;
        }

        // Strict H1 fail-closed authorization for deleted bots (never call permissive assertMemberCanViewBot(null)).
        const tombstone = tombstones.get(agg.botId) ?? null;
        if (tombstone) {
          const allowed = canMemberViewBot(
            {
              scope: tombstone.scope,
              ownerMemberId: tombstone.ownerMemberId,
              teamSlug: tombstone.teamSlug,
              maintainerMemberIds: tombstone.maintainerMemberIds,
            },
            actorMemberId,
            actorTeams,
          );
          if (!allowed) {
            continue;
          }
          participants.push({
            botId: agg.botId,
            botName: tombstone.name,
            ...(tombstone.shortName ? { botShortName: tombstone.shortName } : {}),
            hasActiveAgent: agg.hasActiveAgent,
            activeAgentLastActivityAt: agg.activeAgentLastActivityAt,
            hasActiveTask: agg.hasActiveTask,
            activeTaskUpdatedAt: agg.activeTaskUpdatedAt,
            firstSeenAt: agg.firstSeenAt,
            lastActivityAt: agg.lastActivityAt,
            isDeleted: true,
          });
          continue;
        }

        if (!agg.metadataOnly && wsMetaBot && wsMetaBot.botId === agg.botId && wsMetaBot.botScope) {
          const allowed = canMemberViewBot(
            {
              scope: wsMetaBot.botScope,
              ownerMemberId: wsMetaBot.ownerMemberId ?? "",
              teamSlug: wsMetaBot.teamSlug ?? null,
              maintainerMemberIds: [],
            },
            actorMemberId,
            actorTeams,
          );
          if (!allowed) {
            continue;
          }
          participants.push({
            botId: agg.botId,
            ...(wsMetaBot.botName ? { botName: wsMetaBot.botName } : {}),
            ...(wsMetaBot.botShortName ? { botShortName: wsMetaBot.botShortName } : {}),
            hasActiveAgent: agg.hasActiveAgent,
            activeAgentLastActivityAt: agg.activeAgentLastActivityAt,
            hasActiveTask: agg.hasActiveTask,
            activeTaskUpdatedAt: agg.activeTaskUpdatedAt,
            firstSeenAt: agg.firstSeenAt,
            lastActivityAt: agg.lastActivityAt,
            isDeleted: true,
          });
        }
        // Strictly fail-closed (HIGH-3): never infer visibility from requesterKind === "member"
        // or from metadataOnly deleted bots lacking a tombstone record.
      }

      if (participants.length === 0) continue;
      participants.sort((a, b) => {
        if (a.hasActiveAgent !== b.hasActiveAgent) return a.hasActiveAgent ? -1 : 1;
        if (a.hasActiveTask !== b.hasActiveTask) return a.hasActiveTask ? -1 : 1;
        const aMs = Date.parse(a.lastActivityAt);
        const bMs = Date.parse(b.lastActivityAt);
        if (Number.isFinite(aMs) && Number.isFinite(bMs) && bMs !== aMs) {
          return bMs - aMs;
        }
        if (b.lastActivityAt !== a.lastActivityAt) {
          return b.lastActivityAt.localeCompare(a.lastActivityAt);
        }
        return a.botId.localeCompare(b.botId);
      });
      workspaceBots.push({
        workspaceId: wsId,
        participants: participants.slice(0, 32),
      });
    }

    return { workspaceBots, botCatalog };
  }

  hasLinkedTaskForAgent(agentId: string): boolean {
    if (!agentId.trim()) return false;
    return this.memoryStore.findTaskIdsByLink("agent", agentId.trim()).length > 0;
  }

  private async resolveRemoteUrlsForHook(params: {
    workspaceId?: string | null;
    cwd?: string | null;
    workspaceRemoteUrls?: readonly string[] | null;
    paseo?: PaseoApi | null;
  }): Promise<string[]> {
    if (params.workspaceRemoteUrls && params.workspaceRemoteUrls.length > 0) {
      return [...params.workspaceRemoteUrls];
    }
    if (!this.getRemoteUrlsForCwd) {
      return [];
    }
    let cwd = params.cwd?.trim() || "";
    if (!cwd && params.workspaceId?.trim()) {
      const activePaseo = params.paseo ?? this.getPaseo?.();
      try {
        const wsRef = activePaseo?.workspaces?.ref?.(params.workspaceId.trim());
        const snap = wsRef?.current?.() as
          | {
              workspaceDirectory?: string | null;
              directory?: string | null;
              cwd?: string | null;
              projectRootPath?: string | null;
            }
          | null
          | undefined;
        cwd =
          snap?.workspaceDirectory?.trim() ||
          snap?.directory?.trim() ||
          snap?.cwd?.trim() ||
          snap?.projectRootPath?.trim() ||
          "";
      } catch {
        cwd = "";
      }
    }
    if (!cwd) {
      return [];
    }
    try {
      return await this.getRemoteUrlsForCwd(cwd);
    } catch {
      return [];
    }
  }

  private resolveHookPrWritebackTaskIds(
    agentId: string,
    tasks: readonly BotTaskDbRow[],
  ): Set<string> {
    const eligible = tasks.filter(
      (task) => !isBotTaskTerminalStatus(task.status) && task.status !== "waiting",
    );
    if (eligible.length === 0) {
      return new Set();
    }

    const eligibleIdSet = new Set(eligible.map((t) => t.taskId));
    const linksByTaskId = this.memoryStore.listTaskLinksForTasks(eligible.map((t) => t.taskId));
    const dispatchIds = new Set<string>();
    const taskIdsByDispatchId = new Map<string, string[]>();

    for (const task of eligible) {
      const links = linksByTaskId.get(task.taskId) ?? [];
      for (const link of links) {
        if (link.kind !== "dispatch") continue;
        const dispatchId = link.targetId.trim();
        if (!dispatchId) continue;
        dispatchIds.add(dispatchId);
        const list = taskIdsByDispatchId.get(dispatchId) ?? [];
        list.push(task.taskId);
        taskIdsByDispatchId.set(dispatchId, list);
      }
    }

    const latestDispatch = this.memoryStore
      .listLatestDispatchesByTargetAgentIds([agentId])
      .get(agentId);
    if (latestDispatch?.dispatchId) {
      dispatchIds.add(latestDispatch.dispatchId);
    }

    // Even when only 1 eligible task remains, never write into it if the agent's active or
    // latest dispatch explicitly belongs to another (e.g. waiting/done) task.
    if (dispatchIds.size === 0) {
      return eligible.length === 1 ? new Set([eligible[0]!.taskId]) : new Set();
    }

    const dispatchMap = this.memoryStore.getBotDispatchesByIds(Array.from(dispatchIds));
    const agentDispatches = Array.from(dispatchMap.values()).filter(
      (dsp) => dsp.targetAgentId === agentId,
    );
    const sortByRecency = (a: BotDispatchRecord, b: BotDispatchRecord): number => {
      if (b.createdAt !== a.createdAt) {
        return b.createdAt.localeCompare(a.createdAt);
      }
      if (b.updatedAt !== a.updatedAt) {
        return b.updatedAt.localeCompare(a.updatedAt);
      }
      return b.dispatchId.localeCompare(a.dispatchId);
    };

    const resolveTaskForDispatch = (dsp: BotDispatchRecord): string | null => {
      if (dsp.taskId && eligibleIdSet.has(dsp.taskId)) {
        return dsp.taskId;
      }
      for (const tid of taskIdsByDispatchId.get(dsp.dispatchId) ?? []) {
        if (eligibleIdSet.has(tid)) {
          return tid;
        }
      }
      return null;
    };

    const runningDispatches = agentDispatches
      .filter((dsp) => dsp.status === "running")
      .sort(sortByRecency);
    if (runningDispatches.length > 0) {
      const winner = runningDispatches[0]!;
      const targetTid = resolveTaskForDispatch(winner);
      if (targetTid) return new Set([targetTid]);
      if (winner.taskId) return new Set();
    }

    // `handleDispatchedAgentTurnAfter` runs before `handleLinkedAgentTurnAfter`, so the dispatch
    // for this turn may already be settled. Only follow the globally latest dispatch if it matches
    // an eligible task; never fall back to an unrelated older active task.
    if (latestDispatch) {
      const latestTarget = resolveTaskForDispatch(latestDispatch);
      if (latestTarget) return new Set([latestTarget]);
      if (latestDispatch.taskId) return new Set();
      return eligible.length === 1 ? new Set([eligible[0]!.taskId]) : new Set();
    }

    return eligible.length === 1 ? new Set([eligible[0]!.taskId]) : new Set();
  }

  async handleLinkedAgentTurnAfter(params: {
    agentId: string;
    workspaceId?: string | null;
    cwd?: string | null;
    workspaceRemoteUrls?: readonly string[] | null;
    outcomeKind?: string;
    prUrl?: string | null;
    paseo?: PaseoApi | null;
    nowIso?: string;
  }): Promise<void> {
    this.invalidateLiveAgentCache();
    const taskIds = this.memoryStore.findTaskIdsByLink("agent", params.agentId);
    if (taskIds.length === 0) return;
    this.invalidateTaskCountsCache();

    const nowIso = params.nowIso ?? new Date().toISOString();
    this.terminalAtByTargetId.set(params.agentId, nowIso);
    this.memoryStore.markTaskLinksTerminalAt("agent", params.agentId, nowIso);
    const affectedBots: string[] = [];
    const loadedTasks: BotTaskDbRow[] = [];

    for (const taskId of taskIds) {
      const task = this.memoryStore.getTask(taskId);
      if (!task) continue;
      affectedBots.push(task.ownerBotId);
      loadedTasks.push(task);
    }

    const skipPrForOutcome = params.outcomeKind === "failed" || params.outcomeKind === "canceled";
    let safePrUrl = skipPrForOutcome ? "" : params.prUrl?.trim() || "";
    if (safePrUrl) {
      if (isPlaceholderPrUrl(safePrUrl)) {
        console.debug(
          `[TeamCollab] Skipping placeholder hook PR URL '${safePrUrl}' for agent '${params.agentId}'.`,
        );
        safePrUrl = "";
      } else {
        const remoteUrls = await this.resolveRemoteUrlsForHook({
          workspaceId: params.workspaceId,
          cwd: params.cwd,
          workspaceRemoteUrls: params.workspaceRemoteUrls,
          paseo: params.paseo,
        });
        if (!matchesRemoteUrlsConservatively(safePrUrl, remoteUrls)) {
          console.debug(
            `[TeamCollab] Skipping mismatched-remote hook PR URL '${safePrUrl}' for agent '${params.agentId}'.`,
          );
          safePrUrl = "";
        }
      }
    }

    const prTargetTaskIds = safePrUrl
      ? this.resolveHookPrWritebackTaskIds(params.agentId, loadedTasks)
      : new Set<string>();
    let firstWrittenTaskId: string | null = null;
    let wrotePrCount = 0;

    if (safePrUrl && prTargetTaskIds.size > 0) {
      for (const task of loadedTasks) {
        if (!prTargetTaskIds.has(task.taskId)) continue;
        this.memoryStore.addTaskDeliverable(
          task.taskId,
          {
            kind: "pr",
            label: safePrUrl,
            ref: safePrUrl,
            workspaceId: params.workspaceId ?? null,
            agentId: params.agentId,
            createdBy: `hook:${params.agentId}`,
          },
          { actorKind: "hook", actorId: params.agentId, nowIso },
        );
        if (!firstWrittenTaskId) firstWrittenTaskId = task.taskId;
        wrotePrCount += 1;
      }
    }

    if (affectedBots.length > 0) {
      this.emitTaskChange({
        botIds: affectedBots,
        taskId: firstWrittenTaskId ?? taskIds[0] ?? null,
        eventKind: wrotePrCount > 0 ? "deliverable_added" : "updated",
        updatedAt: nowIso,
      });
    }
  }

  handleLinkedAgentClosedOrArchived(
    agentId: string,
    _reason: "closed" | "archived",
    nowIso: string = new Date().toISOString(),
  ): void {
    this.invalidateLiveAgentCache();
    const taskIds = this.memoryStore.findTaskIdsByLink("agent", agentId);
    if (taskIds.length === 0) return;
    this.invalidateTaskCountsCache();
    this.terminalAtByTargetId.set(agentId, nowIso);
    this.memoryStore.markTaskLinksTerminalAt("agent", agentId, nowIso);
    const affectedBots: string[] = [];
    for (const taskId of taskIds) {
      const task = this.memoryStore.getTask(taskId);
      if (task) {
        affectedBots.push(task.ownerBotId);
      }
    }
    if (affectedBots.length > 0) {
      this.emitTaskChange({
        botIds: affectedBots,
        taskId: taskIds[0] ?? null,
        eventKind: "updated",
        updatedAt: nowIso,
      });
    }
  }

  // ==================== Idle Auto-Reconciliation ====================

  /**
   * Finds `in_progress` tasks stuck in `pending_confirm` or `needs_review` beyond the bot's
   * configured grace period (default 10m, capped to 24h lookback) using exclusively trusted
   * terminal timestamps (never `link.createdAt`). Evaluates busyness per target thread and
   * returns up to `maxThreadsPerBot` (default 3) idle target threads per bot per tick.
   */
  async collectIdleReconcileCandidates(params: {
    paseo: PaseoApi | null | undefined;
    nowMs?: number;
    skipBotIds?: ReadonlySet<string>;
    skipThreadIds?: ReadonlySet<string>;
    maxThreadsPerBot?: number;
  }): Promise<IdleReconcileBatch[]> {
    const nowMs = params.nowMs ?? Date.now();
    const nowDate = new Date(nowMs);
    const liveMap = await this.fetchLiveAgentMetaMap(params.paseo, nowMs, { forceRefresh: true });
    if (!liveMap) {
      return [];
    }
    const maxThreadsPerBot = Math.max(
      1,
      Math.floor(params.maxThreadsPerBot ?? BOT_TASK_RECONCILE_MAX_THREADS_PER_BOT_PER_TICK),
    );

    const batches: IdleReconcileBatch[] = [];
    for (const bot of this.botStore.listBots()) {
      if (params.skipBotIds?.has(bot.id)) {
        continue;
      }
      const graceMinutes =
        bot.guardrails.taskReconcileGraceMinutes ?? BOT_TASK_RECONCILE_DEFAULT_GRACE_MINUTES;
      if (graceMinutes <= 0) {
        continue;
      }
      if (bot.guardrails.pausedByGuardrail) {
        continue;
      }
      if (isBotWithinQuietHours(bot, nowDate)) {
        continue;
      }

      const activeThreads = this.memoryStore.listThreads(bot.id).filter((t) => !t.archivedAt);
      if (activeThreads.length === 0) {
        continue;
      }

      const inProgressRows = this.listAllInProgressTasksForBots([bot.id]);
      if (inProgressRows.length === 0) {
        continue;
      }
      const rawById = new Map(inProgressRows.map((r) => [r.taskId, r]));
      const reconcileTreeCache = new Map<string, CachedTreeProgressEntry>();
      const hydrated = this.hydrateTaskRecords({
        rows: inProgressRows,
        liveMap,
        nowMs,
        treeProgressCache: reconcileTreeCache,
      });

      const missingSourceTaskIds = hydrated.filter((t) => !t.sourceThreadId).map((t) => t.taskId);
      const linksByTaskId =
        missingSourceTaskIds.length > 0
          ? this.memoryStore.listTaskLinksForTasks(missingSourceTaskIds)
          : new Map<string, ReturnType<BotMemoryStore["listTaskLinks"]>>();
      const tasksByThread = new Map<string, IdleReconcileTaskItem[]>();
      const graceMs = graceMinutes * 60_000;

      for (const task of hydrated) {
        const isSubtreePendingConfirm =
          task.driftState === "pending_confirm" &&
          task.driftReason === "subtree_finished_unconfirmed" &&
          task.executionSummary.failedCount === 0;
        if (
          task.status !== "in_progress" ||
          task.executionSummary.activeCount > 0 ||
          (task.executionSummary.terminalCount === 0 && !isSubtreePendingConfirm)
        ) {
          continue;
        }
        const isPendingConfirm =
          (task.driftState === "pending_confirm" &&
            task.driftReason === "execution_finished_unconfirmed" &&
            task.executionSummary.failedCount === 0) ||
          isSubtreePendingConfirm;
        const isNeedsReview =
          task.driftState === "needs_review" &&
          task.driftReason === "execution_failed_or_closed" &&
          task.executionSummary.failedCount > 0;
        if (!isPendingConfirm && !isNeedsReview) {
          continue;
        }
        const reconcileDriftState: "pending_confirm" | "needs_review" = isNeedsReview
          ? "needs_review"
          : "pending_confirm";

        // Resolve target thread: never wake archived sourceThreadId or fall back to Primary.
        let targetThread = task.sourceThreadId
          ? (this.memoryStore.getThread(task.sourceThreadId) ?? null)
          : null;
        if (!task.sourceThreadId) {
          const links = linksByTaskId.get(task.taskId) ?? [];
          for (const link of links) {
            if (link.kind !== "thread" || link.relation !== "origin") {
              continue;
            }
            const candidate = this.memoryStore.getThread(link.targetId) ?? null;
            if (candidate && !candidate.archivedAt && candidate.botId === bot.id) {
              targetThread = candidate;
              break;
            }
          }
        }
        if (!targetThread || targetThread.archivedAt || targetThread.botId !== bot.id) {
          continue;
        }
        if (params.skipThreadIds?.has(targetThread.threadId)) {
          continue;
        }
        if (targetThread.lastTurnAsksUser || targetThread.lastTurnStopKind === "asks_user") {
          continue;
        }
        const targetLive = liveMap.get(targetThread.agentId);
        if (
          !targetLive ||
          targetLive.archivedAt ||
          targetLive.status !== "idle" ||
          targetLive.error ||
          targetLive.pendingPermissions > 0 ||
          targetLive.waitingOn > 0 ||
          targetLive.localWaitingOn > 0 ||
          (targetLive.backgroundWorkCount ?? 0) > 0 ||
          (targetLive.requiresAttention &&
            (targetLive.attentionReason === "permission" ||
              targetLive.attentionReason === "question" ||
              targetLive.attentionReason === "asks_user" ||
              targetLive.attentionReason === "input"))
        ) {
          continue;
        }

        // Strictly trust real terminal timestamps ONLY — NEVER fall back to `link.createdAt`.
        const execLinks = task.links.filter(
          (l) =>
            (l.relation === "executes" || l.relation === "delegates") &&
            (l.kind === "agent" || l.kind === "dispatch" || l.kind === "delegation"),
        );
        if (execLinks.length === 0 && !isSubtreePendingConfirm) {
          continue;
        }
        let missingTrustedTimestamp = false;
        let maxTrustedMs = 0;
        const fingerprintParts: Array<{ sortKey: string; part: string; summary: string }> = [];

        for (const link of execLinks) {
          const rt = link.runtimeStatus ?? "unknown";
          if (!isBotTaskLinkTerminalRuntimeStatus(rt)) {
            missingTrustedTimestamp = true;
            break;
          }
          const trustedIso = link.lastActivityAt?.trim() || null;
          const trustedMs = trustedIso ? Date.parse(trustedIso) : Number.NaN;
          if (!trustedIso || !Number.isFinite(trustedMs)) {
            missingTrustedTimestamp = true;
            break;
          }
          if (trustedMs > maxTrustedMs) {
            maxTrustedMs = trustedMs;
          }
          const sortKey = `${link.kind}:${link.targetId}`;
          fingerprintParts.push({
            sortKey,
            part: `${sortKey}:${rt}:${trustedIso}`,
            summary: `${link.label || link.targetId} (${rt})`,
          });
        }
        if (isSubtreePendingConfirm && !missingTrustedTimestamp) {
          const treeEntry = reconcileTreeCache.get(task.rootTaskId);
          if (treeEntry) {
            const descIds = this.collectStrictDescendantIds(task.taskId, treeEntry);
            for (const descId of descIds) {
              const descCompletedIso = treeEntry.doneCompletedAtByTaskId.get(descId);
              if (!descCompletedIso) continue;
              const descMs = Date.parse(descCompletedIso);
              if (!Number.isFinite(descMs)) continue;
              if (descMs > maxTrustedMs) {
                maxTrustedMs = descMs;
              }
              const descRow = treeEntry.rawById.get(descId);
              const sortKey = `subtask:${descId}`;
              fingerprintParts.push({
                sortKey,
                part: `${sortKey}:done:${descCompletedIso}`,
                summary: `${descRow?.title || descId} (done)`,
              });
            }
          }
        }
        if (missingTrustedTimestamp || maxTrustedMs <= 0 || fingerprintParts.length === 0) {
          continue;
        }

        const elapsedMs = nowMs - maxTrustedMs;
        if (elapsedMs < graceMs || elapsedMs > BOT_TASK_RECONCILE_MAX_LOOKBACK_MS) {
          continue;
        }

        fingerprintParts.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
        const terminalFingerprint = crypto
          .createHash("sha256")
          .update(`${reconcileDriftState}|${fingerprintParts.map((p) => p.part).join("|")}`)
          .digest("hex")
          .slice(0, 16);

        const rawRow = rawById.get(task.taskId);
        if (rawRow?.lastReconcileFingerprint === terminalFingerprint) {
          continue;
        }

        const list = tasksByThread.get(targetThread.threadId) ?? [];
        list.push({
          taskId: task.taskId,
          title: task.title,
          driftState: reconcileDriftState,
          lastTerminalAt: new Date(maxTrustedMs).toISOString(),
          terminalFingerprint,
          linkSummaries: fingerprintParts.map((p) => p.summary).slice(0, 4),
        });
        tasksByThread.set(targetThread.threadId, list);
      }

      const sortedThreads = Array.from(tasksByThread.entries())
        .map(([targetThreadId, allTasks]) => {
          const orderedTasks = [...allTasks]
            .sort((a, b) => {
              const aPri = a.driftState === "needs_review" ? 0 : 1;
              const bPri = b.driftState === "needs_review" ? 0 : 1;
              if (aPri !== bPri) return aPri - bPri;
              const cmpTime = a.lastTerminalAt.localeCompare(b.lastTerminalAt);
              if (cmpTime !== 0) return cmpTime;
              return a.taskId.localeCompare(b.taskId);
            })
            .slice(0, BOT_TASK_RECONCILE_MAX_TASKS_PER_MESSAGE);
          const hasNeedsReview = orderedTasks.some((t) => t.driftState === "needs_review");
          let earliestTerminalAt = orderedTasks[0]?.lastTerminalAt ?? "";
          for (const item of orderedTasks) {
            if (item.lastTerminalAt < earliestTerminalAt) {
              earliestTerminalAt = item.lastTerminalAt;
            }
          }
          return {
            targetThreadId,
            tasks: orderedTasks,
            hasNeedsReview,
            earliestTerminalAt,
          };
        })
        .sort((a, b) => {
          const aPri = a.hasNeedsReview ? 0 : 1;
          const bPri = b.hasNeedsReview ? 0 : 1;
          if (aPri !== bPri) return aPri - bPri;
          const cmpTime = a.earliestTerminalAt.localeCompare(b.earliestTerminalAt);
          if (cmpTime !== 0) return cmpTime;
          return a.targetThreadId.localeCompare(b.targetThreadId);
        })
        .slice(0, maxThreadsPerBot);

      for (const entry of sortedThreads) {
        batches.push({
          bot,
          targetThreadId: entry.targetThreadId,
          tasks: entry.tasks,
        });
      }
    }

    return batches;
  }

  // ==================== Prompt Injection & Summary Counts ====================

  async buildActiveTasksPromptBlock(
    botId: string,
    currentThreadId: string | null,
    paseo?: PaseoApi | null,
  ): Promise<string | null> {
    const activeRows = this.memoryStore.listTasks({
      ownerBotIds: [botId],
      includeClosed: false,
      limit: 60,
    }).rows;
    if (activeRows.length === 0) {
      return null;
    }
    const liveMap = await this.fetchLiveAgentMetaMap(paseo);
    const ownerBot = this.botStore.getBot(botId);
    const hydrated = this.hydrateTaskRecords({
      rows: activeRows,
      liveMap,
      nowMs: Date.now(),
      ...(ownerBot
        ? { canViewTask: (row: BotTaskDbRow) => this.canBotViewTask(ownerBot, row) }
        : {}),
    });
    return formatActiveBotTasksPromptBlock(hydrated, currentThreadId);
  }

  async getBotTaskSummaryCountsMap(
    botIds: readonly string[],
    paseo?: PaseoApi | null,
    nowMs = Date.now(),
  ): Promise<
    Map<
      string,
      {
        activeTaskCount: number;
        driftAlertTaskCount: number;
        pendingConfirmTaskCount: number;
        waitingPermissionTaskCount: number;
      }
    >
  > {
    const out = new Map<
      string,
      {
        activeTaskCount: number;
        driftAlertTaskCount: number;
        pendingConfirmTaskCount: number;
        waitingPermissionTaskCount: number;
      }
    >();
    if (botIds.length === 0) return out;
    const uniqueBotIds = Array.from(new Set(botIds.filter(Boolean)));
    const activeCountByBot = this.memoryStore.countActiveTasksByBotIds(uniqueBotIds);
    for (const botId of uniqueBotIds) {
      out.set(botId, {
        activeTaskCount: activeCountByBot.get(botId) ?? 0,
        driftAlertTaskCount: 0,
        pendingConfirmTaskCount: 0,
        waitingPermissionTaskCount: 0,
      });
    }
    const activeCandidateMap = new Map<string, BotTaskDbRow>();
    for (const r of this.listAllActiveTasksWithExecLinksForBots(uniqueBotIds)) {
      activeCandidateMap.set(r.taskId, r);
    }
    for (const r of this.listAllInProgressTasksForBots(uniqueBotIds)) {
      if (!activeCandidateMap.has(r.taskId)) {
        activeCandidateMap.set(r.taskId, r);
      }
    }
    const activeLinkedRows = Array.from(activeCandidateMap.values());
    if (activeLinkedRows.length === 0) {
      return out;
    }
    const liveMap = await this.fetchLiveAgentMetaMap(paseo, nowMs);
    const hydratedActiveLinked = this.hydrateTaskRecords({
      rows: activeLinkedRows,
      liveMap,
      nowMs,
    });
    for (const task of hydratedActiveLinked) {
      const counts = out.get(task.ownerBotId);
      if (!counts) continue;
      if (task.driftState === "needs_review") {
        counts.driftAlertTaskCount += 1;
      } else if (task.driftState === "pending_confirm") {
        counts.pendingConfirmTaskCount += 1;
      }
      if (hasBotTaskPendingPermission(task)) {
        counts.waitingPermissionTaskCount += 1;
      }
    }
    return out;
  }

  /**
   * Utility returning hydrated deliverables for timeline cards or dispatch callbacks.
   */
  getTaskDeliverables(taskId: string): BotTaskDeliverable[] {
    return this.memoryStore.listTaskDeliverables(taskId);
  }

  // ==================== Delegation Wrapper Auto-Complete & PR Link Reminders ====================

  buildCallerPrLinkReminder(params: {
    delegation: BotDelegationRecord;
    resultSummary: string | null | undefined;
    workspaceRemoteUrls?: readonly string[] | null;
  }): string | null {
    const { delegation, resultSummary, workspaceRemoteUrls } = params;
    if (delegation.status !== "completed") return null;
    if (isDelegationTimeoutOutcome(delegation, resultSummary)) {
      return null;
    }
    const callerTaskId = delegation.callerTaskId?.trim() || null;
    const targetTaskId = delegation.taskId?.trim() || null;
    if (!callerTaskId || callerTaskId === targetTaskId) {
      return null;
    }
    const callerTask = this.memoryStore.getTask(callerTaskId);
    if (!callerTask || isBotTaskTerminalStatus(callerTask.status)) {
      return null;
    }
    const allPrByKey = new Map<string, CanonicalPrUrl>();
    if (targetTaskId) {
      for (const [key, pr] of collectTaskCanonicalPrs(
        this.memoryStore.listTaskDeliverables(targetTaskId),
      )) {
        if (!matchesRemoteUrlsConservatively(pr, workspaceRemoteUrls)) continue;
        if (!allPrByKey.has(key)) allPrByKey.set(key, pr);
      }
    }
    for (const pr of extractCanonicalPrUrlsFromTexts([resultSummary])) {
      if (!matchesRemoteUrlsConservatively(pr, workspaceRemoteUrls)) continue;
      if (!allPrByKey.has(pr.canonicalKey)) {
        allPrByKey.set(pr.canonicalKey, pr);
      }
    }
    if (allPrByKey.size === 0) return null;
    const callerPrMap = collectTaskCanonicalPrs(
      this.memoryStore.listTaskDeliverables(callerTaskId),
    );
    const missing = Array.from(allPrByKey.values()).filter(
      (pr) => !callerPrMap.has(pr.canonicalKey),
    );
    if (missing.length === 0) return null;
    const noun = missing.length === 1 ? "this PR deliverable" : "these PR deliverables";
    return `PR Link Reminder: caller task ${callerTaskId} is missing ${noun}; run bot_task_update(taskId="${callerTaskId}", deliverablesAdd=${formatPrDeliverablesAddSnippet(missing)}) so waiting-PR auto-reconcile can track merge status.`;
  }

  recordAndRemindPrLinksOnDelegationCompleted(params: {
    delegation: BotDelegationRecord;
    resultSummary: string | null | undefined;
    workspaceRemoteUrls?: readonly string[] | null;
    nowIso?: string;
  }): { addedPrUrls: string[]; prLinkReminder: string | null } {
    const { delegation, resultSummary, workspaceRemoteUrls } = params;
    if (delegation.status !== "completed") {
      return { addedPrUrls: [], prLinkReminder: null };
    }
    if (isDelegationTimeoutOutcome(delegation, resultSummary)) {
      return { addedPrUrls: [], prLinkReminder: null };
    }
    const nowIso = params.nowIso?.trim() || new Date().toISOString();
    const summaryPrs = extractCanonicalPrUrlsFromTexts([resultSummary]).filter((pr) =>
      matchesRemoteUrlsConservatively(pr, workspaceRemoteUrls),
    );
    const addedPrUrls: string[] = [];
    const targetTaskId = delegation.taskId?.trim() || null;
    const targetTask = targetTaskId ? this.memoryStore.getTask(targetTaskId) : null;
    if (
      targetTaskId &&
      summaryPrs.length > 0 &&
      targetTask &&
      targetTask.ownerBotId === delegation.botId &&
      !isBotTaskTerminalStatus(targetTask.status) &&
      targetTask.status !== "waiting"
    ) {
      const existingPrMap = collectTaskCanonicalPrs(
        this.memoryStore.listTaskDeliverables(targetTaskId),
      );
      for (const pr of summaryPrs) {
        if (existingPrMap.has(pr.canonicalKey)) continue;
        const added = this.memoryStore.addTaskDeliverable(
          targetTaskId,
          {
            kind: "pr",
            label: pr.canonicalWebUrl,
            ref: pr.canonicalWebUrl,
            createdBy: `delegation:${delegation.delegationId}`,
          },
          {
            actorKind: "system",
            actorId: delegation.delegationId,
            nowIso,
          },
        );
        existingPrMap.set(pr.canonicalKey, pr);
        if (!added.deduplicated) {
          addedPrUrls.push(pr.canonicalWebUrl);
        }
      }
      if (addedPrUrls.length > 0) {
        this.emitTaskChange({
          botIds: [delegation.botId, ...(delegation.callerBotId ? [delegation.callerBotId] : [])],
          taskId: targetTaskId,
          eventKind: "deliverable_added",
          updatedAt: nowIso,
        });
      }
    }
    const prLinkReminder = this.buildCallerPrLinkReminder({
      delegation,
      resultSummary,
      workspaceRemoteUrls,
    });
    return { addedPrUrls, prLinkReminder };
  }

  private async runAutoCompleteTransition(params: {
    taskId: string;
    safeNowMs: number;
    nowIso: string;
    paseo?: PaseoApi | null;
    preloadedLiveMap?: Map<string, LiveAgentMeta> | null;
    checkTaskEligible: (row: BotTaskDbRow | null) => string | null;
    requireLiveMap: (taskId: string) => boolean;
    checkLiveState: (
      targetRow: BotTaskDbRow,
      currentLiveMap: Map<string, LiveAgentMeta>,
    ) => { err: string | null; terminalCount?: number };
    buildCommitMeta: (terminalCount: number) => {
      actorId: string;
      reason: string;
      auditAction: string;
      eventSummary: string;
      eventDetailJson: string;
      auditDetailJson: string;
      emitBotIds: (updated: BotTaskDbRow) => string[];
    };
  }): Promise<{ completed: boolean; taskId: string | null; reason: string }> {
    const { taskId, safeNowMs, nowIso } = params;
    const task = this.memoryStore.getTask(taskId);
    const initialErr = params.checkTaskEligible(task);
    if (initialErr || !task) {
      return { completed: false, taskId, reason: initialErr ?? "task_not_found" };
    }

    const activePaseo = params.paseo ?? this.getPaseo?.();
    const hasLiveListCapability = typeof activePaseo?.agents?.list === "function";
    let liveMap: Map<string, LiveAgentMeta> | null = null;
    let didAwait = false;
    if (params.preloadedLiveMap) {
      liveMap = params.preloadedLiveMap;
    } else if (hasLiveListCapability) {
      liveMap = await this.fetchLiveAgentMetaMap(params.paseo, safeNowMs, { forceRefresh: true });
      didAwait = true;
    }

    if (liveMap === null && (params.requireLiveMap(task.taskId) || hasLiveListCapability)) {
      return { completed: false, taskId, reason: "live_map_unavailable" };
    }

    let terminalCount = 0;
    if (liveMap !== null) {
      const check = params.checkLiveState(task, liveMap);
      if (check.err) {
        return { completed: false, taskId, reason: check.err };
      }
      terminalCount = check.terminalCount ?? 0;
    }

    if (didAwait) {
      const latestTask = this.memoryStore.getTask(taskId);
      const latestErr = params.checkTaskEligible(latestTask);
      if (latestErr || !latestTask) {
        return { completed: false, taskId, reason: latestErr ?? "task_not_found" };
      }
      if (liveMap === null && params.requireLiveMap(latestTask.taskId)) {
        return { completed: false, taskId, reason: "live_map_unavailable_toctou" };
      }
      if (liveMap !== null) {
        const latestCheck = params.checkLiveState(latestTask, liveMap);
        if (latestCheck.err) {
          return { completed: false, taskId, reason: latestCheck.err };
        }
        terminalCount = latestCheck.terminalCount ?? 0;
      }
    }

    const meta = params.buildCommitMeta(terminalCount);
    const updateRes = this.memoryStore.updateTask(taskId, {
      status: "done",
      eventKind: "status_changed",
      eventActorKind: "system",
      eventActorId: meta.actorId,
      eventSummary: meta.eventSummary,
      eventDetailJson: meta.eventDetailJson,
      nowIso,
    });
    const updated = updateRes.task;

    try {
      this.usageLedger?.recordAuditEvent({
        category: "workspace_lifecycle",
        action: meta.auditAction,
        riskLevel: "info",
        actorSource: "system",
        actorId: meta.actorId,
        targetOwnerId: `bot:${updated.ownerBotId}`,
        summary: meta.eventSummary,
        detail: meta.auditDetailJson,
        timestamp: nowIso,
        referenceNowMs: safeNowMs,
      });
    } catch {
      // Ignore audit persistence failure
    }

    this.emitTaskChange({
      botIds: meta.emitBotIds(updated),
      taskId: updated.taskId,
      eventKind: "status_changed",
      updatedAt: updated.updatedAt,
    });
    if (updateRes.settledDelegations.length > 0) {
      this.handleSettledStaleDelegations(
        updateRes.settledDelegations,
        updated.updatedAt,
        meta.actorId,
      );
    }

    if (updated.sourceThreadId) {
      const srcThread = this.memoryStore.getThread(updated.sourceThreadId);
      if (srcThread && !srcThread.archivedAt) {
        const [hydratedUpdated] = this.hydrateTaskRecords({
          rows: [updated],
          liveMap,
          nowMs: safeNowMs,
        });
        if (hydratedUpdated) {
          await this.appendTimelineCardSafe({
            threadId: updated.sourceThreadId,
            task: hydratedUpdated,
            action: "status_changed",
            previousStatus: "in_progress",
            summaryOverride: meta.eventSummary,
            paseo: params.paseo,
          });
        }
      }
    }

    return { completed: true, taskId: updated.taskId, reason: meta.reason };
  }

  private resolveDelegationRequiresVerdict(
    delegation: BotDelegationRecord,
    paseo?: PaseoApi | null,
    botById?: ReadonlyMap<string, BotDefinition>,
  ): boolean {
    if ((delegation.intent ?? "task") !== "task") {
      return true;
    }
    const callerAgentId = delegation.callerAgentId?.trim();
    const callerRef =
      callerAgentId && paseo?.agents?.ref
        ? (paseo.agents.ref(callerAgentId) as
            | { current?: () => { metadata?: unknown } | null | undefined }
            | null
            | undefined)
        : null;
    const callerSnap = callerRef?.current?.();
    const attachedRole = callerSnap
      ? parseAttachedBotRolesMetadata(callerSnap.metadata)[delegation.botId]
      : undefined;
    if (attachedRole === "approver") {
      return true;
    }
    if (attachedRole === "collaborator") {
      return false;
    }
    const bot = botById ? botById.get(delegation.botId) : this.botStore.getBot(delegation.botId);
    return bot ? resolveBotDefaultAttachmentRole(bot) === "approver" : false;
  }

  async maybeAutoCompleteDelegationWrapperTask(params: {
    delegation: BotDelegationRecord;
    verdict?: BotReviewVerdict | null;
    requireVerdict?: boolean;
    source: "delegation_settlement" | "orphan_reconciler";
    nowMs?: number;
    nowIso?: string;
    paseo?: PaseoApi | null;
    preloadedLiveMap?: Map<string, LiveAgentMeta> | null;
  }): Promise<{ completed: boolean; taskId: string | null; reason: string }> {
    const { delegation, source } = params;
    const nowMs = params.nowMs ?? (params.nowIso ? Date.parse(params.nowIso) : Date.now());
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const nowIso = params.nowIso?.trim() || new Date(safeNowMs).toISOString();

    if (delegation.status !== "completed") {
      return { completed: false, taskId: null, reason: "delegation_not_completed" };
    }
    const taskId = delegation.taskId?.trim() || null;
    if (!taskId) {
      return { completed: false, taskId: null, reason: "missing_task_id" };
    }
    if (isDelegationTimeoutOutcome(delegation)) {
      return { completed: false, taskId, reason: "timeout_summary" };
    }
    const effectiveVerdict =
      params.verdict !== undefined ? params.verdict : (delegation.verdict ?? null);
    if (effectiveVerdict === "revise" || effectiveVerdict === "escalate_to_user") {
      return { completed: false, taskId, reason: "blocking_verdict" };
    }
    const requiresVerdict =
      (delegation.intent ?? "task") !== "task" ||
      (params.requireVerdict !== undefined
        ? params.requireVerdict
        : this.resolveDelegationRequiresVerdict(delegation, params.paseo));
    if (requiresVerdict && effectiveVerdict === null) {
      return { completed: false, taskId, reason: "missing_verdict" };
    }

    const hasExecAgentOrDispatchLink = (tid: string): boolean =>
      this.memoryStore
        .listTaskLinks(tid)
        .some((l) => l.relation === "executes" && (l.kind === "agent" || l.kind === "dispatch"));

    return this.runAutoCompleteTransition({
      taskId,
      safeNowMs,
      nowIso,
      paseo: params.paseo,
      preloadedLiveMap: params.preloadedLiveMap,
      checkTaskEligible: (row) => {
        if (!row) return "task_not_found";
        if (row.ownerBotId !== delegation.botId) return "owner_mismatch";
        if (!row.autoCreated || row.autoCreateSource !== "delegation") {
          return "not_delegation_wrapper_task";
        }
        if (row.status !== "in_progress") return "task_status_not_in_progress";
        if (this.memoryStore.hasActiveDelegationForTask(row.taskId)) {
          return "active_delegation_exists";
        }
        if (this.hasActiveDescendantTask(row.taskId)) {
          return "active_descendant_task";
        }
        if (
          this.memoryStore.listRunningDispatchesBySourceThreadId(delegation.botThreadId).length > 0
        ) {
          return "running_dispatch_exists";
        }
        return null;
      },
      requireLiveMap: (tid) => source === "orphan_reconciler" || hasExecAgentOrDispatchLink(tid),
      checkLiveState: (targetRow, currentLiveMap) => {
        const [hydrated] = this.hydrateTaskRecords({
          rows: [targetRow],
          liveMap: currentLiveMap,
          nowMs: safeNowMs,
        });
        if (!hydrated) return { err: "hydration_failed" };
        if (hydrated.executionSummary.activeCount > 0) return { err: "active_execution_links" };
        if (hasBotTaskPendingPermission(hydrated)) return { err: "pending_permission" };
        if (
          source === "orphan_reconciler" &&
          isLiveAgentMetaActive(currentLiveMap.get(delegation.botAgentId))
        ) {
          return { err: "bot_agent_active" };
        }
        return { err: null };
      },
      buildCommitMeta: () => {
        const actorId =
          source === "orphan_reconciler" ? "delegation-orphan-reconciler" : "delegation-settlement";
        const detailKind =
          source === "orphan_reconciler"
            ? "delegation_orphan_auto_done"
            : "delegation_completed_auto_done";
        const auditAction =
          source === "orphan_reconciler"
            ? "bot.task.delegation_orphan_auto_done"
            : "bot.task.delegation_auto_done";
        const verdictPart = effectiveVerdict ? ` (verdict=${effectiveVerdict})` : "";
        const eventSummary = (
          source === "orphan_reconciler"
            ? `Auto-completed orphaned delegation wrapper task after ${delegation.delegationId} settled${verdictPart}`
            : `Auto-completed delegation wrapper task after ${delegation.delegationId} completed${verdictPart}`
        ).slice(0, 500);
        return {
          actorId,
          reason: detailKind,
          auditAction,
          eventSummary,
          eventDetailJson: JSON.stringify({
            kind: detailKind,
            delegationId: delegation.delegationId,
            verdict: effectiveVerdict ?? null,
          }),
          auditDetailJson: JSON.stringify({
            taskId,
            ownerBotId: delegation.botId,
            delegationId: delegation.delegationId,
            verdict: effectiveVerdict ?? null,
            source,
          }),
          emitBotIds: (updated) => [
            updated.ownerBotId,
            ...(delegation.callerBotId ? [delegation.callerBotId] : []),
          ],
        };
      },
    });
  }

  async maybeAutoCompleteEmptyBackfillCallerTask(params: {
    callerTaskId: string | null | undefined;
    triggerDelegation?: BotDelegationRecord | null;
    triggerDelegationId?: string | null;
    source: "delegation_settlement" | "orphan_reconciler";
    nowMs?: number;
    nowIso?: string;
    paseo?: PaseoApi | null;
    preloadedLiveMap?: Map<string, LiveAgentMeta> | null;
  }): Promise<{ completed: boolean; taskId: string | null; reason: string }> {
    const { source } = params;
    const callerTaskId = params.callerTaskId?.trim() || null;
    if (!callerTaskId) {
      return { completed: false, taskId: null, reason: "missing_caller_task_id" };
    }
    const nowMs = params.nowMs ?? (params.nowIso ? Date.parse(params.nowIso) : Date.now());
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const nowIso = params.nowIso?.trim() || new Date(safeNowMs).toISOString();

    const triggerDel = params.triggerDelegation ?? null;
    if (triggerDel) {
      if (triggerDel.status !== "completed") {
        return { completed: false, taskId: callerTaskId, reason: "delegation_not_completed" };
      }
      if (isDelegationTimeoutOutcome(triggerDel)) {
        return { completed: false, taskId: callerTaskId, reason: "timeout_summary" };
      }
      if (triggerDel.verdict === "revise" || triggerDel.verdict === "escalate_to_user") {
        return { completed: false, taskId: callerTaskId, reason: "blocking_verdict" };
      }
    }

    const triggerDelegationId =
      params.triggerDelegationId?.trim() || triggerDel?.delegationId || null;

    return this.runAutoCompleteTransition({
      taskId: callerTaskId,
      safeNowMs,
      nowIso,
      paseo: params.paseo,
      preloadedLiveMap: params.preloadedLiveMap,
      checkTaskEligible: (row) => {
        if (!row) return "task_not_found";
        if (!row.autoCreated || row.autoCreateSource !== "delegation_caller_backfill") {
          return "not_caller_backfill_task";
        }
        if (!this.memoryStore.isAutoBackfilledEmptyCallerTask(row.taskId)) {
          return "not_auto_backfilled_empty";
        }
        if (row.status !== "in_progress") return "task_status_not_in_progress";
        if (row.blockedReason?.trim()) return "task_blocked";
        if (this.memoryStore.hasActiveDelegationForTask(row.taskId)) {
          return "active_delegation_exists";
        }
        if (this.memoryStore.hasActiveDelegationForCallerTask(row.taskId)) {
          return "active_child_delegation_exists";
        }
        if (this.hasActiveDescendantTask(row.taskId)) {
          return "active_descendant_task";
        }
        if (
          row.sourceThreadId &&
          this.memoryStore.listRunningDispatchesBySourceThreadId(row.sourceThreadId).length > 0
        ) {
          return "running_dispatch_exists";
        }
        return null;
      },
      requireLiveMap: () => true,
      checkLiveState: (targetRow, currentLiveMap) => {
        const [hydrated] = this.hydrateTaskRecords({
          rows: [targetRow],
          liveMap: currentLiveMap,
          nowMs: safeNowMs,
        });
        if (!hydrated) return { err: "hydration_failed", terminalCount: 0 };
        const { activeCount, terminalCount, failedCount } = hydrated.executionSummary;
        if (activeCount > 0) return { err: "active_execution_links", terminalCount };
        if (terminalCount === 0) return { err: "no_terminal_execution_links", terminalCount };
        if (failedCount > 0) return { err: "failed_execution_links", terminalCount };
        if (hasBotTaskPendingPermission(hydrated)) {
          return { err: "pending_permission", terminalCount };
        }
        if (targetRow.sourceThreadId) {
          const srcThread = this.memoryStore.getThread(targetRow.sourceThreadId);
          const callerMeta = srcThread ? currentLiveMap.get(srcThread.agentId) : undefined;
          if (callerMeta && callerMeta.pendingPermissions > 0) {
            return { err: "caller_pending_permission", terminalCount };
          }
          if (isLiveAgentMetaActive(callerMeta)) {
            return { err: "caller_agent_active", terminalCount };
          }
        }
        return { err: null, terminalCount };
      },
      buildCommitMeta: (terminalCount) => {
        const actorId =
          source === "orphan_reconciler"
            ? "caller-backfill-reconciler"
            : "caller-backfill-settlement";
        const eventSummary = (
          triggerDelegationId
            ? `Auto-completed empty auto-backfilled caller task after all linked executions settled (trigger=${triggerDelegationId}, terminalCount=${terminalCount})`
            : `Auto-completed empty auto-backfilled caller task after all linked executions settled (terminalCount=${terminalCount})`
        ).slice(0, 500);
        return {
          actorId,
          reason: "caller_backfill_auto_done",
          auditAction: "bot.task.caller_backfill_auto_done",
          eventSummary,
          eventDetailJson: JSON.stringify({
            kind: "caller_backfill_auto_done",
            source,
            triggerDelegationId,
            terminalCount,
          }),
          auditDetailJson: JSON.stringify({
            taskId: callerTaskId,
            triggerDelegationId,
            terminalCount,
            source,
          }),
          emitBotIds: (updated) => [updated.ownerBotId],
        };
      },
    });
  }

  async reconcileOrphanDelegationTasks(params: {
    paseo: PaseoApi | null | undefined;
    nowMs?: number;
    minCompletedAgeMs?: number;
    limit?: number;
  }): Promise<{
    scannedCount: number;
    completedTaskIds: string[];
    skippedTaskIds: string[];
  }> {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    // Settle stale needs_input delegations on already-terminal tasks before liveMap gating
    // since this reconciliation depends strictly on local SQLite state.
    try {
      this.settleStaleNeedsInputDelegationsForTerminalTasks({
        nowIso,
        actorKind: "system",
        actorId: "delegation-orphan-reconciler",
      });
    } catch (err) {
      console.warn("[TeamCollab] Failed to settle stale needs_input delegations:", err);
    }
    const minAgeMs = Math.max(
      0,
      params.minCompletedAgeMs ?? BOT_TASK_DELEGATION_ORPHAN_AUTO_DONE_MS,
    );
    const cutoffCompletedAtIso = new Date(nowMs - minAgeMs).toISOString();
    const rawLimit = params.limit ?? 50;
    const safeLimit = Number.isFinite(rawLimit) ? rawLimit : 50;
    const batchLimit = Math.max(1, Math.min(200, Math.floor(safeLimit)));
    const startCursor = this.orphanDelegationReconcileCursor;
    const tailRows = this.memoryStore.listOrphanDelegationWrapperTasks({
      cutoffCompletedAtIso,
      limit: batchLimit,
      cursor: startCursor,
    });
    const candidates = [...tailRows];
    const seenTaskIds = new Set(tailRows.map((c) => c.task.taskId));
    let coveredFullTable = false;
    if (startCursor === null) {
      coveredFullTable = tailRows.length < batchLimit;
    } else if (tailRows.length < batchLimit) {
      const remaining = batchLimit - tailRows.length;
      const headRows = this.memoryStore.listOrphanDelegationWrapperTasks({
        cutoffCompletedAtIso,
        limit: remaining,
        cursor: null,
      });
      let reachedStartCursor = headRows.length < remaining;
      for (const row of headRows) {
        const rowCompletedAt = row.delegation.completedAt?.trim() ?? "";
        if (
          compareOrphanReconcileCursor(
            { completedAt: rowCompletedAt, taskId: row.task.taskId },
            startCursor,
          ) >= 0
        ) {
          reachedStartCursor = true;
        }
        if (!seenTaskIds.has(row.task.taskId)) {
          seenTaskIds.add(row.task.taskId);
          candidates.push(row);
        }
      }
      coveredFullTable = reachedStartCursor;
    }
    const startBackfillCursor = this.orphanBackfillReconcileCursor;
    const backfillTailRows = this.memoryStore.listOrphanEmptyBackfillCallerTasks({
      cutoffCompletedAtIso,
      limit: batchLimit,
      cursor: startBackfillCursor,
    });
    const backfillCandidates = [...backfillTailRows];
    const seenBackfillTaskIds = new Set(backfillTailRows.map((c) => c.task.taskId));
    let coveredFullBackfillTable = false;
    if (startBackfillCursor === null) {
      coveredFullBackfillTable = backfillTailRows.length < batchLimit;
    } else if (backfillTailRows.length < batchLimit) {
      const remaining = batchLimit - backfillTailRows.length;
      const backfillHeadRows = this.memoryStore.listOrphanEmptyBackfillCallerTasks({
        cutoffCompletedAtIso,
        limit: remaining,
        cursor: null,
      });
      let reachedBackfillCursor = backfillHeadRows.length < remaining;
      for (const row of backfillHeadRows) {
        if (
          compareOrphanReconcileCursor(
            { completedAt: row.latestCompletedAt, taskId: row.task.taskId },
            {
              completedAt: startBackfillCursor.latestCompletedAt,
              taskId: startBackfillCursor.taskId,
            },
          ) >= 0
        ) {
          reachedBackfillCursor = true;
        }
        if (!seenBackfillTaskIds.has(row.task.taskId)) {
          seenBackfillTaskIds.add(row.task.taskId);
          backfillCandidates.push(row);
        }
      }
      coveredFullBackfillTable = reachedBackfillCursor;
    }
    if (candidates.length === 0 && backfillCandidates.length === 0) {
      this.orphanDelegationReconcileCursor = null;
      this.orphanBackfillReconcileCursor = null;
      return { scannedCount: 0, completedTaskIds: [], skippedTaskIds: [] };
    }
    let liveMap = await this.fetchLiveAgentMetaMap(params.paseo, nowMs, { forceRefresh: true });
    if (!liveMap) {
      return {
        scannedCount: candidates.length + backfillCandidates.length,
        completedTaskIds: [],
        skippedTaskIds: [
          ...candidates.map((c) => c.task.taskId),
          ...backfillCandidates.map((c) => c.task.taskId),
        ],
      };
    }
    let liveMapFetchedAtRealMs = Date.now();
    let yieldedSinceLiveMapFetch = false;
    let abortedDueToLiveMap = false;
    let lastEvaluatedCursor: { completedAt: string; taskId: string } | null = null;
    let lastEvaluatedBackfillCursor: { latestCompletedAt: string; taskId: string } | null = null;
    const completedTaskIds: string[] = [];
    const skippedTaskIds: string[] = [];
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx]!;
      if (
        yieldedSinceLiveMapFetch &&
        Date.now() - liveMapFetchedAtRealMs > ORPHAN_DELEGATION_LIVE_MAP_REFRESH_AFTER_AWAIT_MS
      ) {
        const refreshed = await this.fetchLiveAgentMetaMap(params.paseo, Date.now(), {
          forceRefresh: true,
        });
        if (!refreshed) {
          for (let rem = idx; rem < candidates.length; rem += 1) {
            skippedTaskIds.push(candidates[rem]!.task.taskId);
          }
          for (const bf of backfillCandidates) {
            skippedTaskIds.push(bf.task.taskId);
          }
          abortedDueToLiveMap = true;
          break;
        }
        liveMap = refreshed;
        liveMapFetchedAtRealMs = Date.now();
        yieldedSinceLiveMapFetch = false;
      }
      const res = await this.maybeAutoCompleteDelegationWrapperTask({
        delegation: candidate.delegation,
        verdict: candidate.delegation.verdict ?? null,
        requireVerdict: this.resolveDelegationRequiresVerdict(candidate.delegation, params.paseo),
        source: "orphan_reconciler",
        nowMs,
        nowIso,
        paseo: params.paseo,
        preloadedLiveMap: liveMap,
      });
      const candidateCompletedAt = candidate.delegation.completedAt?.trim() ?? "";
      if (candidateCompletedAt) {
        lastEvaluatedCursor = {
          completedAt: candidateCompletedAt,
          taskId: candidate.task.taskId,
        };
      }
      if (res.completed && res.taskId) {
        completedTaskIds.push(res.taskId);
        yieldedSinceLiveMapFetch = true;
      } else {
        skippedTaskIds.push(candidate.task.taskId);
      }
    }
    if (!abortedDueToLiveMap && backfillCandidates.length > 0) {
      for (let idx = 0; idx < backfillCandidates.length; idx += 1) {
        const bf = backfillCandidates[idx]!;
        if (
          yieldedSinceLiveMapFetch &&
          Date.now() - liveMapFetchedAtRealMs > ORPHAN_DELEGATION_LIVE_MAP_REFRESH_AFTER_AWAIT_MS
        ) {
          const refreshed = await this.fetchLiveAgentMetaMap(params.paseo, Date.now(), {
            forceRefresh: true,
          });
          if (!refreshed) {
            for (let rem = idx; rem < backfillCandidates.length; rem += 1) {
              skippedTaskIds.push(backfillCandidates[rem]!.task.taskId);
            }
            abortedDueToLiveMap = true;
            break;
          }
          liveMap = refreshed;
          liveMapFetchedAtRealMs = Date.now();
          yieldedSinceLiveMapFetch = false;
        }
        const bfRes = await this.maybeAutoCompleteEmptyBackfillCallerTask({
          callerTaskId: bf.task.taskId,
          triggerDelegationId: bf.triggerDelegationId,
          source: "orphan_reconciler",
          nowMs,
          nowIso,
          paseo: params.paseo,
          preloadedLiveMap: liveMap,
        });
        if (bf.latestCompletedAt) {
          lastEvaluatedBackfillCursor = {
            latestCompletedAt: bf.latestCompletedAt,
            taskId: bf.task.taskId,
          };
        }
        if (bfRes.completed && bfRes.taskId) {
          completedTaskIds.push(bfRes.taskId);
          yieldedSinceLiveMapFetch = true;
        } else {
          skippedTaskIds.push(bf.task.taskId);
        }
      }
    }
    // Rolling cursor may move back to head rows so early entries are revisited periodically.
    if (!abortedDueToLiveMap) {
      if (coveredFullTable) {
        this.orphanDelegationReconcileCursor = null;
      } else if (lastEvaluatedCursor) {
        this.orphanDelegationReconcileCursor = lastEvaluatedCursor;
      }
      if (coveredFullBackfillTable) {
        this.orphanBackfillReconcileCursor = null;
      } else if (lastEvaluatedBackfillCursor) {
        this.orphanBackfillReconcileCursor = lastEvaluatedBackfillCursor;
      }
    } else {
      if (lastEvaluatedCursor) {
        this.orphanDelegationReconcileCursor = lastEvaluatedCursor;
      }
      if (lastEvaluatedBackfillCursor) {
        this.orphanBackfillReconcileCursor = lastEvaluatedBackfillCursor;
      }
    }
    return {
      scannedCount: completedTaskIds.length + skippedTaskIds.length,
      completedTaskIds,
      skippedTaskIds,
    };
  }

  // ==================== Waiting PR Deliverable Reconciliation ====================

  private hasActiveDescendantTask(taskId: string): boolean {
    const children = this.memoryStore.listChildTasks(taskId);
    for (const child of children) {
      if (isBotTaskActiveStatus(child.status)) {
        return true;
      }
      if (this.memoryStore.hasActiveTaskInSubtree(child.taskId)) {
        return true;
      }
    }
    return false;
  }

  private resolveWaitingPrWatchTarget(
    task: BotTaskDbRow,
    bot: BotDefinition,
    liveMap: Map<string, LiveAgentMeta>,
  ): { threadId: string } | null {
    // Never wake archived sourceThreadId or fall back to Primary.
    let targetThread = task.sourceThreadId
      ? (this.memoryStore.getThread(task.sourceThreadId) ?? null)
      : null;
    if (!task.sourceThreadId) {
      const links = this.memoryStore.listTaskLinks(task.taskId);
      for (const link of links) {
        if (link.kind !== "thread" || link.relation !== "origin") {
          continue;
        }
        const candidate = this.memoryStore.getThread(link.targetId) ?? null;
        if (candidate && !candidate.archivedAt && candidate.botId === bot.id) {
          targetThread = candidate;
          break;
        }
      }
    }
    if (!targetThread || targetThread.archivedAt || targetThread.botId !== bot.id) {
      return null;
    }
    if (targetThread.lastTurnAsksUser || targetThread.lastTurnStopKind === "asks_user") {
      return null;
    }
    const targetLive = liveMap.get(targetThread.agentId);
    if (
      !targetLive ||
      targetLive.archivedAt ||
      targetLive.status !== "idle" ||
      targetLive.error ||
      targetLive.pendingPermissions > 0 ||
      targetLive.waitingOn > 0 ||
      targetLive.localWaitingOn > 0 ||
      (targetLive.backgroundWorkCount ?? 0) > 0 ||
      (targetLive.requiresAttention &&
        (targetLive.attentionReason === "permission" ||
          targetLive.attentionReason === "question" ||
          targetLive.attentionReason === "asks_user" ||
          targetLive.attentionReason === "input"))
    ) {
      return null;
    }
    return { threadId: targetThread.threadId };
  }

  async reconcileWaitingPrTasks(params: {
    paseo: PaseoApi | null | undefined;
    nowMs?: number;
    prStateProber?: PrStateProbeFn;
    prActivityProber?: PrActivityProbeFn;
    activityWatchEnabled?: boolean;
  }): Promise<{
    scannedTaskCount: number;
    probedPrCount: number;
    completedTaskIds: string[];
    skippedTaskIds: string[];
    notifiedAncestorTaskIds: string[];
    activityWokenTaskIds: string[];
    activitySkippedByGuardrailTaskIds: string[];
  }> {
    const MAX_WAITING_TASKS_PER_TICK = 50;
    const MAX_UNIQUE_PRS_PER_TICK = 20;
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const watchEnabled = params.activityWatchEnabled ?? this.getPrActivityWatchEnabled?.() ?? false;
    const useSingleActivityProbe = watchEnabled && !params.prStateProber;
    const activeProber = params.prStateProber ?? this.defaultPrStateProber;
    const activeActivityProber = params.prActivityProber ?? this.defaultPrActivityProber;

    const startCursor = this.prReconcileCursor;
    const tailRows = this.memoryStore.listWaitingTasksForPrReconcile({
      limit: MAX_WAITING_TASKS_PER_TICK,
      cursor: startCursor,
    });
    const waitingRows: BotTaskDbRow[] = [...tailRows];
    const seenTaskIds = new Set(tailRows.map((row) => row.taskId));
    let coveredFullTable = false;
    if (startCursor === null) {
      coveredFullTable = tailRows.length < MAX_WAITING_TASKS_PER_TICK;
    } else if (tailRows.length < MAX_WAITING_TASKS_PER_TICK) {
      const remaining = MAX_WAITING_TASKS_PER_TICK - tailRows.length;
      const headRows = this.memoryStore.listWaitingTasksForPrReconcile({
        limit: remaining,
        cursor: null,
      });
      let reachedStartCursor = headRows.length < remaining;
      for (const row of headRows) {
        if (comparePrReconcileCursor(row, startCursor) >= 0) {
          reachedStartCursor = true;
        }
        if (!seenTaskIds.has(row.taskId)) {
          seenTaskIds.add(row.taskId);
          waitingRows.push(row);
        }
      }
      coveredFullTable = reachedStartCursor;
    }
    if (waitingRows.length === 0) {
      this.prReconcileCursor = null;
      return {
        scannedTaskCount: 0,
        probedPrCount: 0,
        completedTaskIds: [],
        skippedTaskIds: [],
        notifiedAncestorTaskIds: [],
        activityWokenTaskIds: [],
        activitySkippedByGuardrailTaskIds: [],
      };
    }

    const probeCache = new Map<string, PrMergeProbeResult>();
    const activityProbeCache = new Map<string, PrActivityProbeResult>();
    const completedTaskIds: string[] = [];
    const skippedTaskIds: string[] = [];
    const notifiedAncestorTaskIdSet = new Set<string>();
    const notifiedAncestorTaskIds: string[] = [];
    const activityWokenTaskIds: string[] = [];
    const activitySkippedByGuardrailTaskIds: string[] = [];
    const wokenThreadIds = new Set<string>();
    let probedPrCount = 0;
    let liveMap: Map<string, LiveAgentMeta> | null | undefined = undefined;
    let abortedDueToLiveMap = false;
    let stoppedByPrBudget = false;
    let lastEvaluatedCursor: { updatedAt: string; taskId: string } | null = null;

    for (let idx = 0; idx < waitingRows.length; idx += 1) {
      const task = waitingRows[idx]!;
      const taskCursor = { updatedAt: task.updatedAt, taskId: task.taskId };
      const classified = classifyPrDeliverablesForReconcile(
        this.memoryStore.listTaskDeliverables(task.taskId),
      );
      if (classified.hasUnverifiable || classified.canonicalPrs.length === 0) {
        lastEvaluatedCursor = taskCursor;
        skippedTaskIds.push(task.taskId);
        continue;
      }
      if (this.hasActiveDescendantTask(task.taskId)) {
        lastEvaluatedCursor = taskCursor;
        skippedTaskIds.push(task.taskId);
        continue;
      }
      if (liveMap === undefined) {
        liveMap = await this.fetchLiveAgentMetaMap(params.paseo, nowMs, { forceRefresh: true });
      }
      if (!liveMap) {
        for (let rem = idx; rem < waitingRows.length; rem += 1) {
          skippedTaskIds.push(waitingRows[rem]!.taskId);
        }
        abortedDueToLiveMap = true;
        break;
      }
      const [hydratedBefore] = this.hydrateTaskRecords({
        rows: [task],
        liveMap,
        nowMs,
      });
      if (
        !hydratedBefore ||
        hydratedBefore.executionSummary.activeCount > 0 ||
        hasBotTaskPendingPermission(hydratedBefore)
      ) {
        lastEvaluatedCursor = taskCursor;
        skippedTaskIds.push(task.taskId);
        continue;
      }

      const probedBeforeTask = probedPrCount;
      let allMerged = true;
      let hitPrBudget = false;
      for (const pr of classified.canonicalPrs) {
        let probeResult = probeCache.get(pr.canonicalKey);
        if (!probeResult) {
          if (probedPrCount >= MAX_UNIQUE_PRS_PER_TICK) {
            allMerged = false;
            hitPrBudget = true;
            break;
          }
          probedPrCount += 1;
          if (useSingleActivityProbe) {
            const activityRes = await activeActivityProber(pr);
            activityProbeCache.set(pr.canonicalKey, activityRes);
            if (activityRes.state === "merged") {
              probeResult = {
                state: "merged",
                mergedAt: activityRes.mergedAt ?? null,
                canonicalWebUrl: activityRes.canonicalWebUrl,
              };
            } else if (activityRes.state === "open") {
              probeResult = {
                state: "open",
                canonicalWebUrl: activityRes.canonicalWebUrl,
              };
            } else if (activityRes.state === "unknown") {
              // Fall back to the lightweight merge-state probe so oversized activity payloads
              // or activity CLI failures cannot block waiting PR merge convergence.
              console.warn(
                `[TeamCollab] Waiting PR activity probe returned unknown (${pr.canonicalKey}); falling back to merge-state probe: ${activityRes.error ?? "unknown"}`,
              );
              probeResult = await activeProber(pr);
            } else {
              probeResult = {
                state: activityRes.state,
                canonicalWebUrl: activityRes.canonicalWebUrl,
                ...(activityRes.error ? { error: activityRes.error } : {}),
              };
            }
          } else {
            probeResult = await activeProber(pr);
          }
          probeCache.set(pr.canonicalKey, probeResult);
          if (probeResult.state === "unknown") {
            console.warn(
              `[TeamCollab] Waiting PR probe returned unknown (${pr.canonicalKey}): ${probeResult.error ?? "unknown"}`,
            );
          }
        }
        if (
          watchEnabled &&
          probeResult.state === "open" &&
          !activityProbeCache.has(pr.canonicalKey)
        ) {
          const activityRes = await activeActivityProber(pr);
          activityProbeCache.set(pr.canonicalKey, activityRes);
        }
        if (probeResult.state !== "merged") {
          allMerged = false;
          if (!watchEnabled) {
            break;
          }
        }
      }
      if (hitPrBudget) {
        skippedTaskIds.push(task.taskId);
        stoppedByPrBudget = true;
        this.prReconcileCursor =
          probedBeforeTask === 0 || !lastEvaluatedCursor ? taskCursor : lastEvaluatedCursor;
        break;
      }
      lastEvaluatedCursor = taskCursor;
      if (!allMerged) {
        if (watchEnabled && this.prActivityWatchHandler && params.paseo) {
          const activePrSummaries: PrActivityWatchPrSummary[] = [];
          const eventSet = new Set<PrActivityEventKind>();
          for (const pr of classified.canonicalPrs) {
            const act = activityProbeCache.get(pr.canonicalKey);
            if (!act || act.state !== "open" || act.activityKind === "none") {
              continue;
            }
            activePrSummaries.push({
              canonicalKey: pr.canonicalKey,
              canonicalWebUrl: act.canonicalWebUrl,
              activityKind: act.activityKind,
              activityEvents: act.activityEvents,
              digest: act.digest,
              failedChecks: act.failedChecks,
              reviewDecision: act.reviewDecision,
              commentCount: act.commentCount,
              reviewCount: act.reviewCount,
              latestActivityAt: act.latestActivityAt,
              summary: act.summary,
            });
            for (const ev of act.activityEvents) {
              if (ev !== "none") {
                eventSet.add(ev);
              }
            }
          }
          if (activePrSummaries.length > 0) {
            const combinedDigest = computeCombinedPrWatchDigest(activePrSummaries);
            const fullFingerprint = `${PR_WATCH_FINGERPRINT_PREFIX}${combinedDigest}`;
            const latestForWatch = this.memoryStore.getTask(task.taskId);
            if (
              latestForWatch &&
              latestForWatch.status === "waiting" &&
              latestForWatch.lastReconcileFingerprint !== fullFingerprint
            ) {
              const ownerBot = this.botStore.getBot(latestForWatch.ownerBotId);
              const watchTarget = ownerBot
                ? this.resolveWaitingPrWatchTarget(latestForWatch, ownerBot, liveMap)
                : null;
              if (ownerBot && watchTarget && !wokenThreadIds.has(watchTarget.threadId)) {
                // Re-fetch live agent state before waking so a thread that became busy
                // earlier in the tick is never nudged mid-turn.
                const freshWatchLiveMap = await this.fetchLiveAgentMetaMap(params.paseo, nowMs, {
                  forceRefresh: true,
                });
                const freshWatchTarget = freshWatchLiveMap
                  ? this.resolveWaitingPrWatchTarget(latestForWatch, ownerBot, freshWatchLiveMap)
                  : null;
                if (freshWatchLiveMap) {
                  liveMap = freshWatchLiveMap;
                }
                if (freshWatchTarget && !wokenThreadIds.has(freshWatchTarget.threadId)) {
                  const orderedEvents: PrActivityEventKind[] = (
                    ["ci_failed", "changes_requested", "new_comment"] as const
                  ).filter((k) => eventSet.has(k));
                  const prompt = buildPrActivityWatchPrompt({
                    taskId: latestForWatch.taskId,
                    taskTitle: latestForWatch.title,
                    prSummaries: activePrSummaries,
                  });
                  const outcome = await this.prActivityWatchHandler({
                    bot: ownerBot,
                    task: latestForWatch,
                    targetThreadId: freshWatchTarget.threadId,
                    digest: combinedDigest,
                    fingerprint: fullFingerprint,
                    activityEvents: orderedEvents,
                    prSummaries: activePrSummaries,
                    prompt,
                    paseo: params.paseo,
                    nowMs,
                    nowIso,
                  });
                  if (outcome.status === "woken") {
                    wokenThreadIds.add(freshWatchTarget.threadId);
                    activityWokenTaskIds.push(latestForWatch.taskId);
                  } else if (
                    outcome.status === "skipped_quiet_hours" ||
                    outcome.status === "blocked_paused" ||
                    outcome.status === "blocked_budget" ||
                    outcome.status === "blocked_rate_limit"
                  ) {
                    activitySkippedByGuardrailTaskIds.push(latestForWatch.taskId);
                  }
                }
              }
            }
          }
        }
        skippedTaskIds.push(task.taskId);
        continue;
      }

      // TOCTOU re-verification before converging waiting task to done.
      const latest = this.memoryStore.getTask(task.taskId);
      if (!latest || latest.status !== "waiting") {
        skippedTaskIds.push(task.taskId);
        continue;
      }
      const latestClassified = classifyPrDeliverablesForReconcile(
        this.memoryStore.listTaskDeliverables(task.taskId),
      );
      if (latestClassified.hasUnverifiable || latestClassified.canonicalPrs.length === 0) {
        skippedTaskIds.push(task.taskId);
        continue;
      }
      const allLatestMerged = latestClassified.canonicalPrs.every((pr) => {
        const cached = probeCache.get(pr.canonicalKey);
        return cached?.state === "merged";
      });
      if (!allLatestMerged || this.hasActiveDescendantTask(task.taskId)) {
        skippedTaskIds.push(task.taskId);
        continue;
      }
      const freshLiveMap = await this.fetchLiveAgentMetaMap(params.paseo, nowMs, {
        forceRefresh: true,
      });
      if (!freshLiveMap) {
        skippedTaskIds.push(task.taskId);
        continue;
      }
      liveMap = freshLiveMap;
      const [hydratedLatest] = this.hydrateTaskRecords({
        rows: [latest],
        liveMap: freshLiveMap,
        nowMs,
      });
      if (
        !hydratedLatest ||
        hydratedLatest.executionSummary.activeCount > 0 ||
        hasBotTaskPendingPermission(hydratedLatest)
      ) {
        skippedTaskIds.push(task.taskId);
        continue;
      }

      const mergedPrDetails: Array<{
        canonicalKey: string;
        canonicalWebUrl: string;
        mergedAt: string | null;
      }> = [];
      for (const pr of latestClassified.canonicalPrs) {
        const cached = probeCache.get(pr.canonicalKey);
        mergedPrDetails.push({
          canonicalKey: pr.canonicalKey,
          canonicalWebUrl: pr.canonicalWebUrl,
          mergedAt: cached?.state === "merged" ? cached.mergedAt : null,
        });
      }
      const summaryItems: string[] = [];
      for (const item of mergedPrDetails) {
        summaryItems.push(
          item.mergedAt
            ? `${item.canonicalWebUrl} (mergedAt=${item.mergedAt})`
            : item.canonicalWebUrl,
        );
      }
      const eventSummary = `Auto-completed after PR merge: ${summaryItems.join(", ")}`.slice(
        0,
        500,
      );

      const updateRes = this.memoryStore.updateTask(task.taskId, {
        status: "done",
        blockedReason: null,
        eventKind: "status_changed",
        eventActorKind: "system",
        eventActorId: "pr-reconciler",
        eventSummary,
        eventDetailJson: JSON.stringify({
          kind: "pr_merged_auto_done",
          prs: mergedPrDetails,
        }),
        nowIso,
      });
      const updated = updateRes.task;
      completedTaskIds.push(updated.taskId);

      try {
        this.usageLedger?.recordAuditEvent({
          category: "workspace_lifecycle",
          action: "bot.task.pr_merged_auto_done",
          riskLevel: "info",
          actorSource: "system",
          actorId: "pr-reconciler",
          targetOwnerId: `bot:${updated.ownerBotId}`,
          summary: eventSummary,
          detail: JSON.stringify({
            taskId: updated.taskId,
            ownerBotId: updated.ownerBotId,
            prs: mergedPrDetails,
          }),
          timestamp: nowIso,
          referenceNowMs: nowMs,
        });
      } catch {
        // Ignore audit persistence failure
      }

      this.emitTaskChange({
        botIds: [updated.ownerBotId],
        taskId: updated.taskId,
        eventKind: "status_changed",
        updatedAt: updated.updatedAt,
      });
      if (updateRes.settledDelegations.length > 0) {
        this.handleSettledStaleDelegations(
          updateRes.settledDelegations,
          updated.updatedAt,
          "pr-reconciler",
        );
      }

      const visitedAncestors = new Set<string>([updated.taskId]);
      let nextParentId = updated.parentTaskId?.trim() || null;
      let ancestorDepth = 0;
      while (nextParentId && ancestorDepth < BOT_TASK_MAX_TREE_DEPTH) {
        if (visitedAncestors.has(nextParentId)) {
          break;
        }
        visitedAncestors.add(nextParentId);
        ancestorDepth += 1;
        const ancestor = this.memoryStore.getTask(nextParentId);
        if (!ancestor) {
          break;
        }
        if (
          ancestor.status === "waiting" &&
          !notifiedAncestorTaskIdSet.has(ancestor.taskId) &&
          collectTaskCanonicalPrs(this.memoryStore.listTaskDeliverables(ancestor.taskId)).size === 0
        ) {
          const ancestorEventSummary =
            `Child task ${updated.taskId} auto-completed after PR merge; this waiting ancestor has no linked PR deliverable (${summaryItems.join(", ")})`.slice(
              0,
              500,
            );
          const ancestorDetail = JSON.stringify({
            kind: "waiting_ancestor_missing_pr_link",
            completedChildTaskId: updated.taskId,
            prs: mergedPrDetails,
          });
          this.memoryStore.appendTaskEvent({
            taskId: ancestor.taskId,
            eventKind: "updated",
            actorKind: "system",
            actorId: "pr-reconciler",
            fromStatus: ancestor.status,
            toStatus: ancestor.status,
            fromBotId: ancestor.ownerBotId,
            toBotId: ancestor.ownerBotId,
            summary: ancestorEventSummary,
            detailJson: ancestorDetail,
            createdAt: nowIso,
          });
          try {
            this.usageLedger?.recordAuditEvent({
              category: "workspace_lifecycle",
              action: "bot.task.waiting_ancestor_missing_pr_link",
              riskLevel: "info",
              actorSource: "system",
              actorId: "pr-reconciler",
              targetOwnerId: `bot:${ancestor.ownerBotId}`,
              summary: ancestorEventSummary,
              detail: JSON.stringify({
                taskId: ancestor.taskId,
                ownerBotId: ancestor.ownerBotId,
                completedChildTaskId: updated.taskId,
                prs: mergedPrDetails,
              }),
              timestamp: nowIso,
              referenceNowMs: nowMs,
            });
          } catch {
            // Ignore audit persistence failure
          }
          this.emitTaskChange({
            botIds: [ancestor.ownerBotId],
            taskId: ancestor.taskId,
            eventKind: "updated",
            updatedAt: nowIso,
          });
          notifiedAncestorTaskIdSet.add(ancestor.taskId);
          notifiedAncestorTaskIds.push(ancestor.taskId);
        }
        nextParentId = ancestor.parentTaskId?.trim() || null;
      }

      if (updated.sourceThreadId) {
        const srcThread = this.memoryStore.getThread(updated.sourceThreadId);
        if (srcThread && !srcThread.archivedAt) {
          const [hydratedUpdated] = this.hydrateTaskRecords({
            rows: [updated],
            liveMap,
            nowMs,
          });
          if (hydratedUpdated) {
            await this.appendTimelineCardSafe({
              threadId: updated.sourceThreadId,
              task: hydratedUpdated,
              action: "status_changed",
              previousStatus: "waiting",
              summaryOverride: eventSummary,
              paseo: params.paseo,
            });
          }
        }
      }
    }

    if (!abortedDueToLiveMap && !stoppedByPrBudget) {
      if (coveredFullTable) {
        this.prReconcileCursor = null;
      } else if (lastEvaluatedCursor) {
        this.prReconcileCursor = lastEvaluatedCursor;
      }
    }

    return {
      scannedTaskCount: completedTaskIds.length + skippedTaskIds.length,
      probedPrCount,
      completedTaskIds,
      skippedTaskIds,
      notifiedAncestorTaskIds,
      activityWokenTaskIds,
      activitySkippedByGuardrailTaskIds,
    };
  }
}
