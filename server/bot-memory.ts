import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { formatKnowledgeIndexBlock } from "./bot-knowledge-access.js";
import { OneShotDeliveryGate } from "./delivery-gate.js";
import {
  extractLatestRecipeScore,
  isRecipeReviewOutcome,
  normalizeModelTierForStorage,
  normalizeRecipeDigestForStorage,
  normalizeRecipeIdForStorage,
  normalizeRecipeVersionForStorage,
  parseMissTagsFromStorage,
  sanitizeMissTags,
  serializeMissTagsForStorage,
  type RecipeReviewOutcome,
} from "../shared/recipe-score.js";
import { settleResultText } from "../shared/result-settlement.js";
import { truncateCodePoints } from "../shared/turn-classifier.js";
import {
  BOT_TASK_MAX_TREE_DEPTH,
  BotTaskDecisionSchema,
  classifyMemoryRelPath,
  collectTaskSubtreeIds,
  DECISION_PROXY_LIMITS,
  DecisionPrecedentSchema,
  deriveConciseDelegationTitle,
  detectTaskDependencyCycle,
  isBotTaskActiveStatus,
  isBotTaskIconKey,
  isBotTaskTerminalStatus,
  isThreadTaskCooldownElapsed,
  normalizeAcceptanceCriteria,
  normalizeBotTaskIconKey,
  pickLaterIsoTimestamp,
  resolveBotThreadKind,
  sanitizeDecisionOptions,
  sanitizeDecisionText,
  validateTaskParentReparenting,
  type BotDefinition,
  type BotDelegationCallbackRetryability,
  type BotDelegationIntent,
  type BotDelegationMode,
  type BotDelegationOutcomeKind,
  type BotDelegationRecord,
  type BotDelegationStatus,
  type BotEvolutionProposal,
  type BotEvolutionRiskTier,
  type BotEvolutionStatus,
  type BotEvolutionTarget,
  type BotKnowledgeDocSummary,
  type BotMcpRole,
  type BotMcpTransport,
  type BotMemoryPolicy,
  type BotMemoryScope,
  type BotReviewVerdict,
  type BotScope,
  type BotTaskAcceptanceCriterion,
  type BotTaskAcceptanceCriterionInput,
  type BotTaskActorKind,
  type BotTaskAutoCreateSource,
  type BotTaskAutoDecisionSummary,
  type BotTaskDecision,
  type BotTaskDeliverable,
  type BotTaskDeliverableInput,
  type BotTaskDeliverableKind,
  type BotTaskEvent,
  type BotTaskEventKind,
  type BotTaskIconKey,
  type BotTaskLink,
  type BotTaskLinkKind,
  type BotTaskLinkRelation,
  type BotTaskListCounts,
  type BotTaskPriority,
  type BotTaskProgressLastNote,
  type BotTaskRequesterKind,
  type DecisionActor,
  type DecisionPrecedent,
  type DecisionPrecedentSource,
  type DecisionPrecedentStatus,
  type DecisionProxyMode,
  type DecisionRiskTier,
  type DecisionRollbackCost,
  type DecisionStatus,
  type ValidateTaskReparentResult,
  type BotTaskStatus,
  type BotThreadArchivedReason,
  type BotThreadKind,
  type BotThreadSummary,
  type BotThreadTitleSource,
  type BotTriggerRunDelivery,
  type BotTriggerRunRecord,
  type BotTriggerRunStatus,
  type BotTriggerSource,
} from "../shared/contracts.js";

type BotDelegationRow = {
  delegation_id: string;
  caller_agent_id: string;
  caller_workspace_id: string | null;
  caller_title: string | null;
  caller_bot_id: string | null;
  caller_thread_id: string | null;
  caller_task_id: string | null;
  depth: number | null;
  delegation_chain: string | null;
  bot_id: string;
  bot_name: string;
  bot_thread_id: string;
  bot_agent_id: string;
  actor_member_id: string | null;
  task_summary: string;
  intent: string | null;
  mode: string;
  status: string;
  verdict: string | null;
  result_summary: string | null;
  outcome_kind: string | null;
  callback_delivered: number;
  callback_delivered_at: string | null;
  callback_attempts: number | null;
  callback_last_error: string | null;
  callback_retryability: string | null;
  callback_next_retry_at: string | null;
  sync_fallback: number | null;
  last_notified_task_status: string | null;
  task_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

const DELEGATION_SELECT_COLS = `delegation_id, caller_agent_id, caller_workspace_id, caller_title,
                caller_bot_id, caller_thread_id, caller_task_id, depth, delegation_chain,
                bot_id, bot_name, bot_thread_id, bot_agent_id, actor_member_id,
                task_summary, intent, mode, status, verdict, result_summary, outcome_kind,
                callback_delivered, callback_delivered_at, callback_attempts, callback_last_error,
                callback_retryability, callback_next_retry_at, sync_fallback,
                last_notified_task_status, task_id, created_at, updated_at, completed_at`;
import {
  ARCHIVE_CORE_MEMORY_WRITE_ERROR,
  BotStore,
  isReservedCoreMemoryArchivePath,
  normalizeArchiveMemoryRelPath,
} from "./bot-store.js";

export const DELEGATION_TASK_SETTLED_TERMINAL_REASON = "task_settled_terminal";

export class OptimisticLockConflictError extends Error {
  readonly code = "CONFLICT_STALE_VERSION" as const;
  readonly taskId: string;
  readonly expectedUpdatedAt: string;
  readonly actualUpdatedAt: string;

  constructor(taskId: string, expectedUpdatedAt: string, actualUpdatedAt: string) {
    super(
      `CONFLICT_STALE_VERSION: task '${taskId}' was modified concurrently (expected ${expectedUpdatedAt}, actual ${actualUpdatedAt}).`,
    );
    this.name = "OptimisticLockConflictError";
    this.taskId = taskId;
    this.expectedUpdatedAt = expectedUpdatedAt;
    this.actualUpdatedAt = actualUpdatedAt;
  }
}

export interface SettledStaleDelegationEntry {
  delegationId: string;
  taskId: string;
  taskStatus: "done" | "cancelled";
  botId: string;
  callerBotId: string | null;
  botAgentId: string;
  previousStatus: "needs_input";
  nextStatus: "canceled";
  reason: typeof DELEGATION_TASK_SETTLED_TERMINAL_REASON;
}

export function formatTaskSettledDelegationSummary(
  existingSummary: string | null | undefined,
  taskId: string,
  taskStatus: "done" | "cancelled",
): string {
  const marker = `[${DELEGATION_TASK_SETTLED_TERMINAL_REASON}] Task ${taskId} reached terminal status '${taskStatus}'.`;
  const trimmed = existingSummary?.trim() ?? "";
  if (!trimmed) {
    return marker.slice(0, 1000);
  }
  if (trimmed.includes(`[${DELEGATION_TASK_SETTLED_TERMINAL_REASON}]`)) {
    return trimmed.slice(0, 1000);
  }
  const maxTotal = 1000;
  const separator = "\n";
  const maxPrefix = maxTotal - separator.length - marker.length;
  if (maxPrefix <= 0) {
    return marker.slice(0, maxTotal);
  }
  const prefix = trimmed.length > maxPrefix ? trimmed.slice(0, maxPrefix).trimEnd() : trimmed;
  return prefix ? `${prefix}${separator}${marker}` : marker;
}

export type BotDispatchStatus = "running" | "completed" | "failed" | "aborted" | "closed";

export type BotScheduleRunSettlementStatus =
  | "queued"
  | "completed"
  | "failed"
  | "needs_input"
  | "waiting_permission"
  | "canceled";

export function mapSettlementStatusToTriggerRunStatus(
  settlementStatus: BotScheduleRunSettlementStatus,
): BotTriggerRunStatus {
  if (settlementStatus === "failed") return "failed";
  if (settlementStatus === "completed") return "completed";
  if (settlementStatus === "canceled") return "canceled";
  return "queued";
}

export type { BotTriggerRunDelivery };

export interface BotTriggerRunSettlementMeta {
  threadId?: string | null;
  threadTitle?: string | null;
  agentId?: string | null;
  delivery?: BotTriggerRunDelivery | null;
  fallbackReason?: string | null;
  settlementStatus?: BotScheduleRunSettlementStatus | null;
  settledAt?: string | null;
  cooldownKey?: string | null;
}

export interface BotTrackedTriggerRunRow {
  runId: string;
  botId: string;
  source: BotTriggerSource;
  triggerId: string | null;
  status: BotTriggerRunStatus;
  summary: string;
  threadId: string | null;
  threadTitle: string | null;
  agentId: string | null;
  delivery: BotTriggerRunDelivery | null;
  fallbackReason: string | null;
  settlementStatus: BotScheduleRunSettlementStatus | null;
  settledAt: string | null;
  notifiedAt: string | null;
  createdAt: string;
}

export interface BotDispatchRecord {
  dispatchId: string;
  sourceBotId: string;
  sourceThreadId: string | null;
  targetAgentId: string;
  workspaceId: string | null;
  targetServerId: string | null;
  originServerId: string | null;
  action: "send" | "create";
  status: BotDispatchStatus;
  notifyOnComplete: boolean;
  callbackDelivered: boolean;
  callbackDeliveredAt: string | null;
  callbackAttempts: number;
  callbackLastError: string | null;
  callbackRetryability: BotDelegationCallbackRetryability | null;
  callbackNextRetryAt: string | null;
  promptPreview: string;
  resultSummary: string | null;
  taskId: string | null;
  turnId: string | null;
  queuedBehindTurnId: string | null;
  recipeId: string | null;
  recipeVersion: string | null;
  recipeDigest: string | null;
  modelTier: string | null;
  reviewScore: number | null;
  reviewOutcome: RecipeReviewOutcome | null;
  missTags: string[] | null;
  hubReportedAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface BotRecentDispatchSummaryRow {
  dispatchId: string;
  sourceBotId: string;
  targetAgentId: string;
  action: "send" | "create";
  status: BotDispatchStatus;
  workspaceId: string | null;
  taskId: string | null;
  recipeId: string | null;
  modelTier: string | null;
  createdAt: string;
  completedAt: string | null;
  totalForBot: number;
  runningForBot: number;
}

export interface BotRecentDispatchesPerBotEntry {
  items: BotRecentDispatchSummaryRow[];
  total: number;
  runningCount: number;
}

export interface RecordDispatchScoreInput {
  recipeId?: string | null;
  recipeVersion?: string | null;
  reviewScore: number;
  reviewOutcome: RecipeReviewOutcome;
  missTags?: readonly string[] | null;
  updatedAt?: string;
}

export type RecordDispatchScoreResult =
  | {
      ok: true;
      dispatch: BotDispatchRecord;
      droppedUnsafeTagCount: number;
      truncated: boolean;
    }
  | {
      ok: false;
      errorCode:
        | "store_closed"
        | "dispatch_not_found"
        | "invalid_score"
        | "invalid_outcome"
        | "invalid_recipe_ref"
        | "recipe_mismatch"
        | "no_valid_score_line";
      message: string;
    };

export type ApplyScoreLineToTaskDispatchesResult =
  | {
      ok: true;
      matched: true;
      dispatch: BotDispatchRecord;
      droppedUnsafeTagCount: number;
      truncated: boolean;
    }
  | {
      ok: false;
      matched: false;
      reason: "store_closed" | "no_valid_score_line" | "no_match" | "ambiguous" | "apply_failed";
      candidateCount: number;
      errorCode?: string;
    };

export type DispatchUsageJoinQuality = "exact" | "unlinked";
export type DispatchUsageJoinSource = "dispatch_id" | "agent_turn" | null;

export interface DispatchTurnUsageLookupRow {
  dispatchId: string | null;
  agentId: string;
  turnId: string | null;
  provider: string;
  model: string | null;
  durationMs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  toolCallCount: number;
  outcome: string;
  timestamp: string;
}

export interface DispatchUsageSummary {
  turnCount: number;
  provider: string;
  model: string | null;
  durationMs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  toolCallCount: number;
}

export interface DispatchWithUsageRecord {
  dispatch: BotDispatchRecord;
  joinQuality: DispatchUsageJoinQuality;
  joinSource: DispatchUsageJoinSource;
  usage: DispatchUsageSummary | null;
}

/**
 * Joins `bot_dispatches` rows with exact `turn_events` rows.
 * Precedence: exact `dispatch_id` → exact `(target_agent_id, turn_id)` → `unlinked`.
 * Never estimates matches by timestamp window.
 */
export function joinDispatchesWithTurnUsage(
  dispatches: readonly BotDispatchRecord[],
  lookup: {
    byDispatchId: ReadonlyMap<string, readonly DispatchTurnUsageLookupRow[]>;
    byAgentTurn: ReadonlyMap<string, readonly DispatchTurnUsageLookupRow[]>;
  },
): DispatchWithUsageRecord[] {
  const aggregate = (rows: readonly DispatchTurnUsageLookupRow[]): DispatchUsageSummary => {
    let durationMs = 0;
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    let toolCallCount = 0;
    for (const row of rows) {
      durationMs += row.durationMs;
      inputTokens += row.inputTokens;
      cachedInputTokens += row.cachedInputTokens;
      outputTokens += row.outputTokens;
      costUsd += row.costUsd;
      toolCallCount += row.toolCallCount;
    }
    const latest = rows[rows.length - 1]!;
    return {
      turnCount: rows.length,
      provider: latest.provider,
      model: latest.model,
      durationMs,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      costUsd: Math.round(costUsd * 1e8) / 1e8,
      toolCallCount,
    };
  };

  return dispatches.map((dispatch) => {
    const byId = lookup.byDispatchId.get(dispatch.dispatchId);
    if (byId && byId.length > 0) {
      return {
        dispatch,
        joinQuality: "exact" as const,
        joinSource: "dispatch_id" as const,
        usage: aggregate(byId),
      };
    }
    if (dispatch.turnId) {
      const byPair = lookup.byAgentTurn.get(`${dispatch.targetAgentId}\0${dispatch.turnId}`);
      if (byPair && byPair.length > 0) {
        // Exclude rows explicitly linked to a different dispatch to prevent double attribution.
        const eligible = byPair.filter(
          (row) => row.dispatchId === null || row.dispatchId === dispatch.dispatchId,
        );
        if (eligible.length > 0) {
          return {
            dispatch,
            joinQuality: "exact" as const,
            joinSource: "agent_turn" as const,
            usage: aggregate(eligible),
          };
        }
      }
    }
    return {
      dispatch,
      joinQuality: "unlinked" as const,
      joinSource: null,
      usage: null,
    };
  });
}

export interface BotTombstoneRecord {
  botId: string;
  name: string;
  shortName: string | null;
  scope: BotScope;
  ownerMemberId: string;
  teamSlug: string | null;
  maintainerMemberIds: string[];
  deletedAt: string;
}

export interface WorkspaceBotTaskLinkActivityRow {
  kind: BotTaskLinkKind;
  targetId: string;
  resolvedWorkspaceId: string | null;
  linkCreatedAt: string;
  taskId: string;
  ownerBotId: string;
  taskStatus: BotTaskStatus;
  requesterKind: BotTaskRequesterKind;
  requesterId: string | null;
  taskCreatedAt: string;
  taskUpdatedAt: string;
}

export interface WorkspaceTaskSummaryRow {
  workspaceId: string;
  taskId: string;
  title: string;
  status: BotTaskStatus;
  ownerBotId: string;
  requesterKind: BotTaskRequesterKind;
  requesterId: string | null;
  sourceThreadId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceBotDispatchActivityRow {
  dispatchId: string;
  sourceBotId: string;
  targetAgentId: string;
  workspaceId: string;
  status: BotDispatchStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface BotTaskDbRow {
  taskId: string;
  rootTaskId: string;
  parentTaskId: string | null;
  title: string;
  summary: string;
  status: BotTaskStatus;
  priority: BotTaskPriority;
  ownerBotId: string;
  requesterKind: BotTaskRequesterKind;
  requesterId: string | null;
  sourceThreadId: string | null;
  sourceAgentId: string | null;
  sourceScheduleId: string | null;
  sourceTriggerRunId: string | null;
  openspecRef: string | null;
  blockedReason: string | null;
  iconKey?: BotTaskIconKey | null;
  acceptanceCriteria: BotTaskAcceptanceCriterion[];
  autoCreated: boolean;
  autoCreateSource: BotTaskAutoCreateSource | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastReconcileFingerprint?: string | null;
  lastReconcileNudgedAt?: string | null;
}

export interface BotTaskCreateDbInput {
  taskId?: string;
  parentTaskId?: string | null;
  title: string;
  summary?: string;
  status?: BotTaskStatus;
  priority?: BotTaskPriority;
  ownerBotId: string;
  requesterKind?: BotTaskRequesterKind;
  requesterId?: string | null;
  sourceThreadId?: string | null;
  sourceAgentId?: string | null;
  sourceScheduleId?: string | null;
  sourceTriggerRunId?: string | null;
  openspecRef?: string | null;
  blockedReason?: string | null;
  iconKey?: BotTaskIconKey | null;
  acceptanceCriteria?: readonly BotTaskAcceptanceCriterionInput[];
  autoCreated?: boolean;
  autoCreateSource?: BotTaskAutoCreateSource | null;
  dependsOn?: readonly string[];
  initialLinks?: ReadonlyArray<{
    kind: BotTaskLinkKind;
    targetId: string;
    hostId?: string | null;
    workspaceId?: string | null;
    targetBotId?: string | null;
    relation?: BotTaskLinkRelation;
    label?: string | null;
  }>;
  eventActorKind?: BotTaskActorKind;
  eventActorId?: string | null;
  eventSummary?: string;
  eventDetailJson?: string | null;
  nowIso?: string;
}

export interface ThreadTaskClosureRecord {
  threadId: string;
  totalCount: number;
  activeCount: number;
  terminalCount: number;
  allTasksTerminal: boolean;
  lastTaskActivityAt: string | null;
  directTasks: BotTaskDbRow[];
}

export interface BotTaskUpdateDbPatch {
  title?: string;
  summary?: string;
  status?: BotTaskStatus;
  priority?: BotTaskPriority;
  ownerBotId?: string;
  parentTaskId?: string | null;
  sourceThreadId?: string | null;
  sourceThreadHostId?: string | null;
  sourceThreadLabel?: string | null;
  dependsOn?: readonly string[];
  blockedReason?: string | null;
  openspecRef?: string | null;
  iconKey?: BotTaskIconKey | null;
  acceptanceCriteria?: readonly BotTaskAcceptanceCriterionInput[];
  progressNote?: string;
  deliverablesAdd?: ReadonlyArray<BotTaskDeliverableInput & { createdBy?: string | null }>;
  deliverablesRemoveIds?: readonly string[];
  eventKind?: BotTaskEventKind;
  eventActorKind?: BotTaskActorKind;
  eventActorId?: string | null;
  eventSummary?: string;
  eventDetailJson?: string | null;
  expectedUpdatedAt?: string | null;
  nowIso?: string;
}

export interface BotAttachedMcpSummary {
  id: string;
  name: string;
  transport: BotMcpTransport;
  role: BotMcpRole;
  endpointHint?: string;
}

export interface BotMemorySearchHit {
  relPath: string;
  snippet: string;
  updatedAt: string;
  bytes: number;
  scope?: BotMemoryScope;
  ownerMemberId?: string | null;
}

export interface BotMemoryAccessContext {
  allowPrivate: boolean;
  memberId?: string | null;
}

export type BotMemoryAccessProvider =
  | BotMemoryAccessContext
  | (() => BotMemoryAccessContext | undefined);

function normalizeMemoryAccess(access?: BotMemoryAccessContext): {
  allowPrivate: boolean;
  memberId: string | null;
} {
  const memberId = typeof access?.memberId === "string" ? access.memberId.trim().toLowerCase() : "";
  return {
    allowPrivate: Boolean(access?.allowPrivate && memberId),
    memberId: memberId || null,
  };
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function partitionMemorySearchTokens(rawQuery: string): {
  ftsTokens: string[];
  likeTokens: string[];
  allTokens: string[];
} {
  const seen = new Set<string>();
  const ftsTokens: string[] = [];
  const likeTokens: string[] = [];
  const allTokens: string[] = [];
  for (const part of rawQuery.trim().split(/\s+/)) {
    const token = part.trim();
    if (!token || seen.has(token)) {
      continue;
    }
    seen.add(token);
    allTokens.push(token);
    if ([...token].length >= 3) {
      ftsTokens.push(token);
    } else {
      likeTokens.push(token);
    }
  }
  return { ftsTokens, likeTokens, allTokens };
}

function buildSafeFtsMatchQuery(ftsTokens: readonly string[]): string | null {
  if (ftsTokens.length === 0) {
    return null;
  }
  return ftsTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
}

function buildLikeTokenClauses(tokens: readonly string[]): {
  sql: string;
  args: string[];
} {
  const clauses: string[] = [];
  const args: string[] = [];
  for (const token of tokens) {
    const pattern = `%${escapeLikePattern(token.toLowerCase())}%`;
    clauses.push(`(LOWER(d.content) LIKE ? ESCAPE '\\' OR LOWER(d.rel_path) LIKE ? ESCAPE '\\')`);
    args.push(pattern, pattern);
  }
  return {
    sql: clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "",
    args,
  };
}

export function applyExactLiteralReplace(
  content: string,
  oldText: unknown,
  newText: unknown,
  targetLabel: string,
):
  | { ok: true; nextContent: string; unchanged: boolean }
  | { ok: false; matchCount: number; error: string } {
  if (typeof oldText !== "string" || oldText.length === 0) {
    return {
      ok: false,
      matchCount: 0,
      error: 'str_replace requires a non-empty string "oldText".',
    };
  }
  if (typeof newText !== "string") {
    return {
      ok: false,
      matchCount: 0,
      error: 'str_replace requires a string "newText" (empty string is allowed to delete).',
    };
  }

  let matchCount = 0;
  let firstIdx = -1;
  let offset = 0;
  while (offset <= content.length - oldText.length) {
    const idx = content.indexOf(oldText, offset);
    if (idx === -1) {
      break;
    }
    if (firstIdx === -1) {
      firstIdx = idx;
    }
    matchCount += 1;
    // Advance by 1 so overlapping ambiguous occurrences (e.g. "aa" in "aaa") are rejected.
    offset = idx + 1;
  }

  if (matchCount === 0) {
    return {
      ok: false,
      matchCount: 0,
      error: `str_replace failed: oldText matched 0 times in ${targetLabel}. Verify exact text or provide more context.`,
    };
  }
  if (matchCount > 1) {
    return {
      ok: false,
      matchCount,
      error: `str_replace failed: oldText matched ${matchCount} times in ${targetLabel}. Provide more surrounding context so oldText matches exactly once.`,
    };
  }
  if (oldText === newText) {
    return { ok: true, nextContent: content, unchanged: true };
  }
  const nextContent =
    content.slice(0, firstIdx) + newText + content.slice(firstIdx + oldText.length);
  return { ok: true, nextContent, unchanged: false };
}

export function memoryPathWeight(relPath: string): number {
  const normalized = relPath.replace(/\\/g, "/").trim().replace(/^\/+/, "");
  if (normalized === "MEMORY.md") {
    return 3.0;
  }
  if (/^memory\/topics\/.+\.md$/.test(normalized)) {
    return 2.0;
  }
  if (/^memory\/daily\/.+\.md$/.test(normalized)) {
    return 1.2;
  }
  if (/^memory\/learned-[^/]+\.md$/.test(normalized)) {
    return 0.7;
  }
  return 0.9;
}

export function computeMemorySearchScore(params: {
  relPath: string;
  updatedAt?: string | null;
  relevance: number;
  nowMs?: number;
}): number {
  const pathWeight = memoryPathWeight(params.relPath);
  const nowMs = params.nowMs ?? Date.now();
  const updatedMs = params.updatedAt ? Date.parse(params.updatedAt) : Number.NaN;
  let recency = 0.6;
  if (Number.isFinite(updatedMs)) {
    const ageDays = Math.max(0, (nowMs - updatedMs) / 86_400_000);
    recency = 0.6 + 0.4 * Math.exp(-ageDays / 30);
  }
  return params.relevance * pathWeight * recency;
}

function buildSnippet(content: string, rawQuery: string): string {
  const compact = content.replace(/\r?\n/g, " ").trim();
  if (!compact) {
    return "";
  }
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) {
    return compact.slice(0, 160);
  }
  const lower = compact.toLowerCase();
  let idx = lower.indexOf(needle);
  if (idx === -1) {
    for (const token of needle.split(/\s+/)) {
      if (!token) continue;
      const tokenIdx = lower.indexOf(token);
      if (tokenIdx !== -1 && (idx === -1 || tokenIdx < idx)) {
        idx = tokenIdx;
      }
    }
  }
  if (idx === -1) {
    return compact.slice(0, 160);
  }
  const start = Math.max(0, idx - 50);
  const end = Math.min(compact.length, start + 180);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < compact.length ? "…" : "";
  return `${prefix}${compact.slice(start, end)}${suffix}`;
}

interface BotThreadRow {
  thread_id: string;
  bot_id: string;
  agent_id: string;
  title: string;
  is_primary: number;
  created_by_member_id: string | null;
  created_at: string;
  last_activity_at: string;
  archived_at: string | null;
  archived_reason: string | null;
  last_turn_stop_kind: string | null;
  last_turn_completed_at: string | null;
  last_turn_asks_user: number | null;
  kind: string | null;
  source_agent_ref: string | null;
  pinned_at: string | null;
  title_source: string | null;
  delegation_settled_at: string | null;
}

const THREAD_SELECT_COLS = `thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
                created_at, last_activity_at, archived_at, archived_reason,
                last_turn_stop_kind, last_turn_completed_at, last_turn_asks_user,
                kind, source_agent_ref, pinned_at, title_source, delegation_settled_at`;

interface BotEvolutionRow {
  proposal_id: string;
  bot_id: string;
  target: string;
  skill_id: string | null;
  target_path: string | null;
  title: string;
  rationale: string;
  proposed_markdown: string;
  status: string;
  decision_note: string | null;
  decided_by_member_id: string | null;
  created_at: string;
  decided_at: string | null;
  base_content_sha256: string | null;
  base_existed: number | null;
  source_thread_id: string | null;
  source_task_id: string | null;
  source_agent_id: string | null;
  pre_apply_markdown: string | null;
  pre_apply_existed: number | null;
  applied_content_sha256: string | null;
  rolled_back_at: string | null;
  rolled_back_by_member_id: string | null;
}

const EVO_SELECT_COLS = `proposal_id, bot_id, target, skill_id, target_path, title, rationale, proposed_markdown,
  status, decision_note, decided_by_member_id, created_at, decided_at,
  base_content_sha256, base_existed, source_thread_id, source_task_id, source_agent_id,
  pre_apply_markdown, pre_apply_existed, applied_content_sha256, rolled_back_at, rolled_back_by_member_id`;

function parseEvolutionTarget(raw: string): BotEvolutionTarget {
  switch (raw) {
    case "soul":
    case "agents":
    case "user_override":
    case "private_skill":
    case "knowledge":
      return raw;
    default:
      return "soul";
  }
}

function mapBotThreadRow(row: BotThreadRow): BotThreadSummary {
  let archivedReason: BotThreadArchivedReason | null = null;
  if (
    row.archived_reason === "user" ||
    row.archived_reason === "paseo_archived" ||
    row.archived_reason === "auto_stale" ||
    row.archived_reason === "tasks_completed"
  ) {
    archivedReason = row.archived_reason;
  }
  const kind: BotThreadKind = resolveBotThreadKind({
    kind:
      row.kind === "human" || row.kind === "delegation" || row.kind === "schedule"
        ? row.kind
        : undefined,
    threadId: row.thread_id,
    title: row.title,
  });
  let titleSource: BotThreadTitleSource = "user";
  if (row.title_source === "auto" || row.title_source === "default") {
    titleSource = row.title_source;
  }
  return {
    threadId: row.thread_id,
    botId: row.bot_id,
    agentId: row.agent_id,
    title: row.title,
    isPrimary: row.is_primary === 1,
    createdByMemberId: row.created_by_member_id,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at,
    archivedAt: row.archived_at ?? null,
    archivedReason,
    kind,
    sourceAgentRef: row.source_agent_ref ?? null,
    pinnedAt: row.pinned_at ?? null,
    titleSource,
    delegationSettledAt: row.delegation_settled_at ?? null,
    lastTurnStopKind: row.last_turn_stop_kind ?? null,
    lastTurnCompletedAt: row.last_turn_completed_at ?? null,
    lastTurnAsksUser: row.last_turn_asks_user === 1,
  };
}

function mapEvolutionRow(row: BotEvolutionRow): BotEvolutionProposal {
  const target = parseEvolutionTarget(row.target);
  let status: BotEvolutionStatus = "pending";
  if (
    row.status === "accepted" ||
    row.status === "rejected" ||
    row.status === "superseded" ||
    row.status === "rolled_back"
  ) {
    status = row.status;
  }
  const hasBaseline = row.base_content_sha256 !== null && row.base_existed !== null;
  return {
    proposalId: row.proposal_id,
    botId: row.bot_id,
    target,
    skillId: row.skill_id,
    targetPath: row.target_path ?? null,
    title: row.title,
    rationale: row.rationale,
    proposedMarkdown: row.proposed_markdown,
    status,
    decisionNote: row.decision_note,
    decidedByMemberId: row.decided_by_member_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    ...(row.base_content_sha256 !== null ? { baseContentSha256: row.base_content_sha256 } : {}),
    ...(row.base_existed !== null ? { baseExisted: row.base_existed === 1 } : {}),
    ...(row.source_thread_id !== null ? { sourceThreadId: row.source_thread_id } : {}),
    ...(row.source_task_id !== null ? { sourceTaskId: row.source_task_id } : {}),
    ...(row.source_agent_id !== null ? { sourceAgentId: row.source_agent_id } : {}),
    ...(row.pre_apply_markdown !== null ? { preApplyMarkdown: row.pre_apply_markdown } : {}),
    ...(row.pre_apply_existed !== null ? { preApplyExisted: row.pre_apply_existed === 1 } : {}),
    ...(row.applied_content_sha256 !== null
      ? { appliedContentSha256: row.applied_content_sha256 }
      : {}),
    ...(row.rolled_back_at !== null ? { rolledBackAt: row.rolled_back_at } : {}),
    ...(row.rolled_back_by_member_id !== null
      ? { rolledBackByMemberId: row.rolled_back_by_member_id }
      : {}),
    ...(!hasBaseline ? { conflictState: "unverified" as const } : {}),
  };
}

function parseTriggerRunDelivery(raw: unknown): BotTriggerRunDelivery | undefined {
  if (raw === "dedicated" || raw === "primary" || raw === "primary_fallback") {
    return raw;
  }
  return undefined;
}

export const BOT_MEMORY_SCHEMA_VERSION = 21;

const ISO_FULL_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:?\d{2})$/;

/** Strictly less than `0000-01-01T00:00:00Z` (-62167219200) so invalid rows never collide with pre-1970 dates. */
const INVALID_CURSOR_EPOCH_SEC = -62_167_219_201;

function sqlNormalizedIsoExpr(col: string): string {
  const u = `UPPER(${col})`;
  return `CASE WHEN LENGTH(${u}) >= 5 AND SUBSTR(${u}, -5, 1) IN ('+', '-') AND SUBSTR(${u}, -4) GLOB '[0-9][0-9][0-9][0-9]' THEN SUBSTR(${u}, 1, LENGTH(${u}) - 2) || ':' || SUBSTR(${u}, -2) ELSE ${u} END`;
}

function sqlIsValidCanonicalIsoExpr(norm: string): string {
  const fracTail = `CASE WHEN SUBSTR(${norm}, -1) = 'Z' THEN SUBSTR(${norm}, 20, LENGTH(${norm}) - 20) ELSE SUBSTR(${norm}, 20, LENGTH(${norm}) - 25) END`;
  return `(
    ${norm} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'
    AND (
      (LENGTH(${norm}) >= 20 AND SUBSTR(${norm}, -1) = 'Z')
      OR (LENGTH(${norm}) >= 25 AND SUBSTR(${norm}, -6, 1) IN ('+', '-') AND SUBSTR(${norm}, -5) GLOB '[0-9][0-9]:[0-9][0-9]')
    )
    AND (
      ${fracTail} = ''
      OR (SUBSTR(${fracTail}, 1, 1) = '.' AND LENGTH(${fracTail}) >= 2 AND SUBSTR(${fracTail}, 2) NOT GLOB '*[^0-9]*')
    )
    AND date(SUBSTR(${norm}, 1, 10)) = SUBSTR(${norm}, 1, 10)
    AND unixepoch(${norm}) IS NOT NULL
  )`;
}

function sqlEpochSecExpr(col: string): string {
  const norm = sqlNormalizedIsoExpr(col);
  return `CASE WHEN ${sqlIsValidCanonicalIsoExpr(norm)} THEN unixepoch(${norm}) ELSE ${INVALID_CURSOR_EPOCH_SEC} END`;
}

function sqlSubsecNanosExpr(col: string): string {
  const norm = sqlNormalizedIsoExpr(col);
  const fracTail = `CASE WHEN SUBSTR(${norm}, -1) = 'Z' THEN SUBSTR(${norm}, 20, LENGTH(${norm}) - 20) ELSE SUBSTR(${norm}, 20, LENGTH(${norm}) - 25) END`;
  return `CASE WHEN ${sqlIsValidCanonicalIsoExpr(norm)} AND SUBSTR(${fracTail}, 1, 1) = '.' THEN CAST(SUBSTR(SUBSTR(${fracTail}, 2) || '000000000', 1, 9) AS INTEGER) ELSE 0 END`;
}

const DISPATCH_CREATED_SEC_SQL = sqlEpochSecExpr("created_at");
const DISPATCH_CREATED_NS_SQL = sqlSubsecNanosExpr("created_at");

function compareOrdered<T extends number | string>(a: T, b: T): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

interface ParsedCursorTimestamp {
  epochMs: number;
  /** Sub-millisecond fractional digits padded to 9 digits (the 6 digits after milliseconds, 0..999_999). */
  subMsFrac9: number;
}

function parseCanonicalCursorTimestamp(raw: string): ParsedCursorTimestamp | null {
  const match = ISO_FULL_TIMESTAMP_RE.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  // Reject calendar rollovers (e.g. 2026-02-30) that Date.parse silently shifts.
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return null;
  }
  const fracPadded = (match[7] ?? "").slice(0, 9).padEnd(9, "0");
  const msPart = Number(fracPadded.slice(0, 3));
  const subMsFrac9 = Number(fracPadded.slice(3, 9));
  let tz = match[8]!.toUpperCase();
  if (/^[+-]\d{4}$/.test(tz)) {
    tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
  }
  const wholeSecIso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${tz}`;
  const wholeSecMs = Date.parse(wholeSecIso);
  if (!Number.isFinite(wholeSecMs)) return null;
  return {
    epochMs: wholeSecMs + msPart,
    subMsFrac9,
  };
}

/**
 * Formats an ISO-8601 timestamp into a canonical UTC string with millisecond precision
 * (`YYYY-MM-DDTHH:mm:ss.sssZ`). Returns `null` for missing or invalid calendar timestamps.
 */
export function formatCanonicalSyncTimestamp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  const normalizedInput = trimmed.includes(" ") ? trimmed.replace(" ", "T") : trimmed;
  const withTz = /(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(normalizedInput)
    ? normalizedInput
    : `${normalizedInput}Z`;
  const parsed = parseCanonicalCursorTimestamp(withTz);
  if (!parsed) return null;
  return new Date(parsed.epochMs).toISOString();
}

/**
 * Formats an ISO-8601 timestamp into a lossless canonical UTC string for watermark persistence:
 * - Whole-millisecond values (`subMsFrac9 === 0`) emit 24-char `YYYY-MM-DDTHH:mm:ss.sssZ`.
 * - Sub-millisecond values (`subMsFrac9 > 0`) retain 9 fractional digits `YYYY-MM-DDTHH:mm:ss.sssssssssZ`.
 */
function formatLosslessCanonicalSyncTimestamp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw.length > 128) return null;
  const parsed = parseCanonicalCursorTimestamp(raw);
  if (!parsed) return null;
  const baseIso = new Date(parsed.epochMs).toISOString();
  if (parsed.subMsFrac9 === 0) {
    return baseIso;
  }
  const subMs = String(parsed.subMsFrac9).padStart(6, "0");
  return `${baseIso.slice(0, -1)}${subMs}Z`;
}

function normalizeSyncCursorForStorage(cursor: string): string {
  const sep = cursor.indexOf("|");
  if (sep > 0 && sep < cursor.length - 1) {
    const rawTs = cursor.slice(0, sep);
    const id = cursor.slice(sep + 1);
    const canonicalTs = formatLosslessCanonicalSyncTimestamp(rawTs);
    if (canonicalTs) {
      return `${canonicalTs}|${id}`;
    }
    return cursor;
  }
  const canonicalTs = formatLosslessCanonicalSyncTimestamp(cursor);
  return canonicalTs ?? cursor;
}

function compareCursorTimestampPart(a: string, b: string): number {
  const aParsed = parseCanonicalCursorTimestamp(a);
  const bParsed = parseCanonicalCursorTimestamp(b);
  if (aParsed && bParsed) {
    const msCmp = compareOrdered(aParsed.epochMs, bParsed.epochMs);
    if (msCmp !== 0) return msCmp;
    return compareOrdered(aParsed.subMsFrac9, bParsed.subMsFrac9);
  }
  // Align with SQL ordering: invalid timestamps share the sentinel floor before all valid ISOs
  // and tie-break solely by dispatchId inside compareSyncCursors.
  if (aParsed && !bParsed) return 1;
  if (!aParsed && bParsed) return -1;
  return 0;
}

/**
 * Compares sync cursors in exact keyset order:
 * - Composite `<createdAt>|<dispatchId>` cursors compare `(epochMs, subMsFrac9, dispatchId)` as a
 *   3-tuple so mixed fractional precision (e.g. `Z` vs `.000Z` vs `.500123Z` vs `.500999Z`) and
 *   timezone offsets (e.g. `+08:00` vs `Z`) never flip order on ASCII `'Z' > '.'`.
 * - Standalone ISO-8601 cursors compare `(epochMs, subMsFrac9)`.
 */
export function compareSyncCursors(a: string, b: string): number {
  const aSep = a.indexOf("|");
  const bSep = b.indexOf("|");
  if (aSep > 0 && bSep > 0) {
    const aTs = a.slice(0, aSep);
    const bTs = b.slice(0, bSep);
    const tsCmp = compareCursorTimestampPart(aTs, bTs);
    if (tsCmp !== 0) return tsCmp;
    const aId = a.slice(aSep + 1);
    const bId = b.slice(bSep + 1);
    return compareOrdered(aId, bId);
  }
  return compareCursorTimestampPart(a, b);
}

export const HUB_SYNC_STREAM_WATERMARK_ENTITY_ID = "__watermark__" as const;

export type HubSyncStateStatus =
  | "pending"
  | "acked"
  | "conflict"
  | "rejected"
  | "invalid"
  | "oversized"
  | "error"
  | "watermark";

export interface HubSyncStateRecord {
  streamKey: string;
  entityId: string;
  status: HubSyncStateStatus;
  fingerprint: string | null;
  sourceUpdatedAt: string | null;
  ackedAt: string | null;
  lastAttemptAt: string | null;
  lastErrorCode: string | null;
  watermarkCursor: string | null;
  updatedAt: string;
}

export interface UpsertHubSyncStateInput {
  streamKey: string;
  entityId: string;
  status: HubSyncStateStatus;
  fingerprint?: string | null;
  sourceUpdatedAt?: string | null;
  ackedAt?: string | null;
  lastAttemptAt?: string | null;
  lastErrorCode?: string | null;
  watermarkCursor?: string | null;
  updatedAt?: string;
}

const VALID_HUB_SYNC_STATE_STATUSES: ReadonlySet<string> = new Set<HubSyncStateStatus>([
  "pending",
  "acked",
  "conflict",
  "rejected",
  "invalid",
  "oversized",
  "error",
  "watermark",
]);

function normalizeHubSyncStateStatus(raw: unknown): HubSyncStateStatus {
  if (typeof raw === "string" && VALID_HUB_SYNC_STATE_STATUSES.has(raw)) {
    return raw as HubSyncStateStatus;
  }
  return "pending";
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractBackupTimestampKey(name: string): string {
  const match = /(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3}Z)?)/.exec(name);
  return match ? match[1]! : "";
}

export function isPreMigrationBackupFilename(name: string, dbBase: string): boolean {
  if (name.endsWith("-wal") || name.endsWith("-shm")) {
    return false;
  }
  const escaped = escapeRegExp(dbBase);
  const preVPattern = new RegExp(`^${escaped}\\.pre-v\\d+(?:[-.].*)?\\.bak$`);
  const legacyBakPreVPattern = new RegExp(`^${escaped}\\.bak-pre-v\\d+(?:[-.].*)?$`);
  return preVPattern.test(name) || legacyBakPreVPattern.test(name);
}

/**
 * Globally rotates pre-migration SQLite backups across all schema versions
 * (`<dbBase>.pre-v*.bak` and legacy `<dbBase>.bak-pre-v*`), retaining only
 * the newest `maxRetain` entries and best-effort removing stale `-wal`/`-shm` sidecars.
 */
export function rotatePreMigrationBackups(
  dbDir: string,
  dbBase: string,
  maxRetain = 2,
  options?: { protectNames?: ReadonlySet<string> },
): { kept: string[]; deleted: string[]; deletedSidecars: string[] } {
  const keepCount = Math.max(0, Math.floor(maxRetain));
  const protectNames = options?.protectNames;
  const entries = fs.readdirSync(dbDir);
  const candidates: Array<{ name: string; fullPath: string; mtimeMs: number; stampKey: string }> =
    [];

  for (const name of entries) {
    if (!isPreMigrationBackupFilename(name, dbBase)) {
      continue;
    }
    const fullPath = path.join(dbDir, name);
    let mtimeMs = 0;
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) continue;
      mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
    } catch {
      continue;
    }
    candidates.push({
      name,
      fullPath,
      mtimeMs,
      stampKey: extractBackupTimestampKey(name),
    });
  }

  candidates.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs;
    }
    if (b.stampKey !== a.stampKey) {
      return b.stampKey.localeCompare(a.stampKey);
    }
    return b.name.localeCompare(a.name);
  });

  // Always retain explicitly protected names (e.g. a backup just created before NTP clock skew).
  const protectedKept = protectNames ? candidates.filter((c) => protectNames.has(c.name)) : [];
  const unprotected = protectNames
    ? candidates.filter((c) => !protectNames.has(c.name))
    : candidates;
  const remainingSlots = Math.max(0, keepCount - protectedKept.length);
  const kept = [...protectedKept, ...unprotected.slice(0, remainingSlots)];
  const keptSet = new Set(kept.map((c) => c.name));
  const stale = unprotected.slice(remainingSlots);
  const deleted: string[] = [];
  const deletedSidecars: string[] = [];

  for (const entry of stale) {
    try {
      fs.unlinkSync(entry.fullPath);
      deleted.push(entry.name);
    } catch {
      // Best-effort backup rotation
    }
    for (const suffix of ["-wal", "-shm"] as const) {
      const sidecarName = `${entry.name}${suffix}`;
      const sidecarPath = `${entry.fullPath}${suffix}`;
      if (!fs.existsSync(sidecarPath)) continue;
      try {
        fs.unlinkSync(sidecarPath);
        deletedSidecars.push(sidecarName);
      } catch {
        // Best-effort sidecar cleanup
      }
    }
  }

  // Best-effort cleanup of orphan -wal/-shm sidecars whose parent backup is gone/stale.
  for (const name of entries) {
    for (const suffix of ["-wal", "-shm"] as const) {
      if (!name.endsWith(suffix)) continue;
      const baseName = name.slice(0, -suffix.length);
      if (!isPreMigrationBackupFilename(baseName, dbBase) || keptSet.has(baseName)) {
        continue;
      }
      if (deletedSidecars.includes(name)) {
        continue;
      }
      try {
        fs.unlinkSync(path.join(dbDir, name));
        deletedSidecars.push(name);
      } catch {
        // Best-effort orphan sidecar cleanup
      }
    }
  }

  return { kept: kept.map((c) => c.name), deleted, deletedSidecars };
}

export class BotMemoryStore {
  readonly dbPath: string;
  readonly deliveryGate: OneShotDeliveryGate;
  private readonly db: DatabaseSync;
  private readonly botStore: BotStore;
  private ftsEnabled = false;
  private closed = false;
  private taskWriteGen = 0;

  getTaskWriteGeneration(): number {
    return this.taskWriteGen;
  }

  private bumpTaskWriteGen(): void {
    this.taskWriteGen += 1;
  }

  constructor(botStore: BotStore) {
    this.botStore = botStore;
    this.dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.deliveryGate = new OneShotDeliveryGate(this.db, () => this.closed);

    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      // Ignore chmod error on non-POSIX filesystems
    }
    this.initializeSchema();
  }

  private createPreMigrationBackupIfNeeded(currentUserVersion: number): string | null {
    if (currentUserVersion <= 0 || currentUserVersion >= BOT_MEMORY_SCHEMA_VERSION) {
      return null;
    }
    if (!fs.existsSync(this.dbPath)) {
      return null;
    }
    let size = 0;
    try {
      size = fs.statSync(this.dbPath).size;
    } catch {
      return null;
    }
    if (size <= 0) {
      return null;
    }
    const dbDir = path.dirname(this.dbPath);
    const dbBase = path.basename(this.dbPath);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const rand = globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    let backupPath = `${this.dbPath}.pre-v${BOT_MEMORY_SCHEMA_VERSION}-${stamp}.bak`;
    let suffix = 1;
    while (fs.existsSync(backupPath)) {
      backupPath = `${this.dbPath}.pre-v${BOT_MEMORY_SCHEMA_VERSION}-${stamp}-${suffix}.bak`;
      suffix += 1;
    }
    const tmpDir = path.join(dbDir, `.${dbBase}.bak-tmp-${process.pid}-${rand}`);
    const tmpFile = path.join(tmpDir, "snapshot.sqlite");
    let createdName: string | null = null;
    try {
      fs.mkdirSync(tmpDir, { mode: 0o700 });
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {
        // Ignore chmod error on non-POSIX filesystems
      }
      const escapedTmpFile = tmpFile.replaceAll("'", "''");
      this.db.exec(`VACUUM INTO '${escapedTmpFile}';`);
      try {
        fs.chmodSync(tmpFile, 0o600);
      } catch {
        // Ignore chmod error on non-POSIX filesystems
      }
      fs.renameSync(tmpFile, backupPath);
      createdName = path.basename(backupPath);
    } catch (err) {
      // All additive schema changes are nullable columns/indexes; warn without blocking daemon startup.
      console.warn(
        `[TeamCollab] Pre-v${BOT_MEMORY_SCHEMA_VERSION} backup failed; continuing additive migration:`,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp directory cleanup
      }
    }
    return createdName;
  }

  private initializeSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
    `);
    const preMigrationVersionRow = this.db.prepare(`PRAGMA user_version`).get() as
      | { user_version?: number }
      | undefined;
    const preMigrationVersion = Number(preMigrationVersionRow?.user_version ?? 0);
    const createdBackupName = this.createPreMigrationBackupIfNeeded(preMigrationVersion);
    // Always run best-effort cross-version backup rotation on startup (even when already at
    // current schema version or if VACUUM INTO failed) while protecting any freshly created backup.
    try {
      rotatePreMigrationBackups(
        path.dirname(this.dbPath),
        path.basename(this.dbPath),
        2,
        createdBackupName ? { protectNames: new Set([createdBackupName]) } : undefined,
      );
    } catch {
      // Best-effort backup rotation
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_threads (
        thread_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_by_member_id TEXT,
        created_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        archived_at TEXT,
        archived_reason TEXT,
        last_turn_stop_kind TEXT,
        last_turn_completed_at TEXT,
        last_turn_asks_user INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'human',
        source_agent_ref TEXT,
        pinned_at TEXT,
        title_source TEXT NOT NULL DEFAULT 'user',
        delegation_settled_at TEXT,
        host_archived_at TEXT,
        host_archive_pending INTEGER NOT NULL DEFAULT 0,
        host_archive_next_retry_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bot_threads_bot_id
        ON bot_threads(bot_id, is_primary DESC, last_activity_at DESC);

      CREATE TABLE IF NOT EXISTS bot_thread_reads (
        thread_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        last_read_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, member_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_thread_reads_member
        ON bot_thread_reads(member_id, thread_id);

      CREATE TABLE IF NOT EXISTS bot_evolution_proposals (
        proposal_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        target TEXT NOT NULL,
        skill_id TEXT,
        target_path TEXT,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        proposed_markdown TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decision_note TEXT,
        decided_by_member_id TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        base_content_sha256 TEXT,
        base_existed INTEGER,
        source_thread_id TEXT,
        source_task_id TEXT,
        source_agent_id TEXT,
        pre_apply_markdown TEXT,
        pre_apply_existed INTEGER,
        applied_content_sha256 TEXT,
        rolled_back_at TEXT,
        rolled_back_by_member_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bot_evolution_bot_status
        ON bot_evolution_proposals(bot_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_evolution_status_decided
        ON bot_evolution_proposals(status, decided_at DESC, created_at DESC);

      CREATE TABLE IF NOT EXISTS bot_memory_docs (
        bot_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        content TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'shared',
        owner_member_id TEXT,
        PRIMARY KEY (bot_id, rel_path)
      );

      CREATE TABLE IF NOT EXISTS bot_trigger_runs (
        run_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        source TEXT NOT NULL,
        trigger_id TEXT,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        delivery TEXT,
        fallback_reason TEXT,
        task_id TEXT,
        cooldown_key TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_trigger_runs_bot_created
        ON bot_trigger_runs(bot_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS bot_delegations (
        delegation_id TEXT PRIMARY KEY,
        caller_agent_id TEXT NOT NULL,
        caller_workspace_id TEXT,
        caller_title TEXT,
        caller_bot_id TEXT,
        caller_thread_id TEXT,
        caller_task_id TEXT,
        depth INTEGER NOT NULL DEFAULT 0,
        delegation_chain TEXT NOT NULL DEFAULT '[]',
        bot_id TEXT NOT NULL,
        bot_name TEXT NOT NULL,
        bot_thread_id TEXT NOT NULL,
        bot_agent_id TEXT NOT NULL,
        actor_member_id TEXT,
        task_summary TEXT NOT NULL,
        intent TEXT NOT NULL DEFAULT 'task',
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        verdict TEXT,
        result_summary TEXT,
        outcome_kind TEXT,
        callback_delivered INTEGER NOT NULL DEFAULT 0,
        callback_delivered_at TEXT,
        callback_attempts INTEGER NOT NULL DEFAULT 0,
        callback_last_error TEXT,
        callback_retryability TEXT,
        callback_next_retry_at TEXT,
        sync_fallback INTEGER NOT NULL DEFAULT 0,
        last_notified_task_status TEXT,
        task_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bot_delegations_caller
        ON bot_delegations(caller_agent_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_delegations_bot_agent
        ON bot_delegations(bot_agent_id, status, created_at ASC);
      CREATE TABLE IF NOT EXISTS bot_dispatches (
        dispatch_id TEXT PRIMARY KEY,
        source_bot_id TEXT NOT NULL,
        source_thread_id TEXT,
        target_agent_id TEXT NOT NULL,
        workspace_id TEXT,
        target_server_id TEXT,
        origin_server_id TEXT,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        notify_on_complete INTEGER NOT NULL DEFAULT 1,
        callback_delivered INTEGER NOT NULL DEFAULT 0,
        callback_delivered_at TEXT,
        callback_attempts INTEGER NOT NULL DEFAULT 0,
        callback_last_error TEXT,
        callback_retryability TEXT,
        callback_next_retry_at TEXT,
        prompt_preview TEXT NOT NULL DEFAULT '',
        result_summary TEXT,
        turn_id TEXT,
        queued_behind_turn_id TEXT,
        recipe_id TEXT,
        recipe_version TEXT,
        recipe_digest TEXT,
        model_tier TEXT,
        review_score INTEGER,
        review_outcome TEXT,
        miss_tags_json TEXT,
        hub_reported_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_target_agent
        ON bot_dispatches(target_agent_id, status, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_source_bot
        ON bot_dispatches(source_bot_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_running
        ON bot_dispatches(status, created_at ASC)
        WHERE status = 'running';

      CREATE TABLE IF NOT EXISTS hub_sync_state (
        stream_key TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        status TEXT NOT NULL,
        fingerprint TEXT,
        source_updated_at TEXT,
        acked_at TEXT,
        last_attempt_at TEXT,
        last_error_code TEXT,
        watermark_cursor TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (stream_key, entity_id)
      );
      CREATE INDEX IF NOT EXISTS idx_hub_sync_state_stream_status
        ON hub_sync_state(stream_key, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hub_sync_state_acked
        ON hub_sync_state(stream_key, acked_at)
        WHERE acked_at IS NOT NULL;

      CREATE TABLE IF NOT EXISTS bot_tasks (
        task_id TEXT PRIMARY KEY,
        root_task_id TEXT NOT NULL,
        parent_task_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        priority TEXT NOT NULL DEFAULT 'normal',
        owner_bot_id TEXT NOT NULL,
        requester_kind TEXT NOT NULL DEFAULT 'member',
        requester_id TEXT,
        source_thread_id TEXT,
        source_agent_id TEXT,
        source_schedule_id TEXT,
        source_trigger_run_id TEXT,
        openspec_ref TEXT,
        blocked_reason TEXT,
        icon_key TEXT,
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        auto_created INTEGER NOT NULL DEFAULT 0,
        auto_create_source TEXT,
        started_at TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_reconcile_fingerprint TEXT,
        last_reconcile_nudged_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bot_tasks_owner_status
        ON bot_tasks(owner_bot_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_tasks_root
        ON bot_tasks(root_task_id, parent_task_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_bot_tasks_parent
        ON bot_tasks(parent_task_id) WHERE parent_task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_tasks_thread
        ON bot_tasks(source_thread_id, updated_at DESC) WHERE source_thread_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_tasks_updated
        ON bot_tasks(updated_at DESC);

      CREATE TABLE IF NOT EXISTS bot_task_dependencies (
        task_id TEXT NOT NULL,
        depends_on_task_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, depends_on_task_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_task_deps_upstream
        ON bot_task_dependencies(depends_on_task_id, task_id);

      CREATE TABLE IF NOT EXISTS bot_task_links (
        link_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        host_id TEXT,
        workspace_id TEXT,
        target_bot_id TEXT,
        relation TEXT NOT NULL DEFAULT 'executes',
        label TEXT,
        created_at TEXT NOT NULL,
        last_terminal_at TEXT,
        UNIQUE(task_id, kind, target_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_task_links_task
        ON bot_task_links(task_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_bot_task_links_target
        ON bot_task_links(kind, target_id);
      CREATE INDEX IF NOT EXISTS idx_bot_task_links_workspace
        ON bot_task_links(workspace_id, created_at ASC)
        WHERE workspace_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_workspace
        ON bot_dispatches(workspace_id, created_at ASC)
        WHERE workspace_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS bot_tombstones (
        bot_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        short_name TEXT,
        scope TEXT NOT NULL,
        owner_member_id TEXT NOT NULL,
        team_slug TEXT,
        maintainer_member_ids_json TEXT NOT NULL DEFAULT '[]',
        deleted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_task_deliverables (
        deliverable_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        ref TEXT NOT NULL,
        workspace_id TEXT,
        agent_id TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(task_id, kind, ref)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_task_deliverables_task
        ON bot_task_deliverables(task_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS bot_task_events (
        event_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        event_kind TEXT NOT NULL,
        actor_kind TEXT NOT NULL,
        actor_id TEXT,
        from_status TEXT,
        to_status TEXT,
        from_bot_id TEXT,
        to_bot_id TEXT,
        summary TEXT NOT NULL,
        detail_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_task_events_task
        ON bot_task_events(task_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_bot_task_events_bot_pair
        ON bot_task_events(from_bot_id, to_bot_id, created_at DESC)
        WHERE from_bot_id IS NOT NULL AND to_bot_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS bot_task_decisions (
        decision_id TEXT PRIMARY KEY,
        task_id TEXT,
        delegation_id TEXT,
        bot_id TEXT NOT NULL,
        owner_member_id TEXT NOT NULL,
        risk_tier TEXT NOT NULL,
        proxy_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        decided_by TEXT NOT NULL,
        topic TEXT NOT NULL,
        conclusion TEXT NOT NULL,
        rationale TEXT NOT NULL,
        options_json TEXT NOT NULL DEFAULT '[]',
        confidence REAL,
        precedent_ids_json TEXT NOT NULL DEFAULT '[]',
        rollback_cost TEXT NOT NULL DEFAULT 'medium',
        rule_hits_json TEXT NOT NULL DEFAULT '[]',
        commit_after TEXT,
        overridden_at TEXT,
        override_choice TEXT,
        override_note TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_task_decisions_task
        ON bot_task_decisions(task_id, created_at DESC)
        WHERE task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_task_decisions_pending_commit
        ON bot_task_decisions(status, commit_after)
        WHERE commit_after IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_task_decisions_delegation
        ON bot_task_decisions(delegation_id)
        WHERE delegation_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_task_decisions_bot_override
        ON bot_task_decisions(bot_id, status, overridden_at DESC);

      CREATE TABLE IF NOT EXISTS decision_precedents (
        precedent_id TEXT PRIMARY KEY,
        owner_member_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        scenario_pattern TEXT NOT NULL,
        rule_summary TEXT NOT NULL,
        preferred_choice TEXT NOT NULL,
        risk_floor TEXT NOT NULL DEFAULT 'L1',
        source TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        override_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_decision_precedents_owner
        ON decision_precedents(owner_member_id, status, domain);
    `);

    const existingDelegationCols = new Set(
      (this.db.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!existingDelegationCols.has("intent")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN intent TEXT NOT NULL DEFAULT 'task'`);
    }
    if (!existingDelegationCols.has("verdict")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN verdict TEXT`);
    }
    if (!existingDelegationCols.has("caller_bot_id")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN caller_bot_id TEXT`);
    }
    if (!existingDelegationCols.has("depth")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN depth INTEGER NOT NULL DEFAULT 0`);
    }
    if (!existingDelegationCols.has("delegation_chain")) {
      this.db.exec(
        `ALTER TABLE bot_delegations ADD COLUMN delegation_chain TEXT NOT NULL DEFAULT '[]'`,
      );
    }
    let addedTaskCols = false;
    if (!existingDelegationCols.has("task_id")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN task_id TEXT`);
      addedTaskCols = true;
    }
    if (!existingDelegationCols.has("callback_attempts")) {
      this.db.exec(
        `ALTER TABLE bot_delegations ADD COLUMN callback_attempts INTEGER NOT NULL DEFAULT 0`,
      );
    }
    if (!existingDelegationCols.has("callback_last_error")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN callback_last_error TEXT`);
    }
    if (!existingDelegationCols.has("last_notified_task_status")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN last_notified_task_status TEXT`);
    }
    let addedCallerCols = false;
    if (!existingDelegationCols.has("caller_thread_id")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN caller_thread_id TEXT`);
      addedCallerCols = true;
    }
    if (!existingDelegationCols.has("caller_task_id")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN caller_task_id TEXT`);
      addedCallerCols = true;
    }
    let addedV16DelegationCols = false;
    if (!existingDelegationCols.has("outcome_kind")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN outcome_kind TEXT`);
      addedV16DelegationCols = true;
    }
    if (!existingDelegationCols.has("callback_retryability")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN callback_retryability TEXT`);
      addedV16DelegationCols = true;
    }
    if (!existingDelegationCols.has("callback_delivered_at")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN callback_delivered_at TEXT`);
      addedV16DelegationCols = true;
    }
    if (!existingDelegationCols.has("callback_next_retry_at")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN callback_next_retry_at TEXT`);
      addedV16DelegationCols = true;
    }
    if (!existingDelegationCols.has("sync_fallback")) {
      this.db.exec(
        `ALTER TABLE bot_delegations ADD COLUMN sync_fallback INTEGER NOT NULL DEFAULT 0`,
      );
      addedV16DelegationCols = true;
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_delegations_task_id
        ON bot_delegations(task_id) WHERE task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_delegations_bot_pair
        ON bot_delegations(caller_bot_id, bot_id, created_at DESC) WHERE caller_bot_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_delegations_task_created
        ON bot_delegations(task_id, created_at ASC) WHERE task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_delegations_caller_task
        ON bot_delegations(caller_task_id, created_at ASC) WHERE caller_task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_delegations_caller_bot_orphan
        ON bot_delegations(caller_bot_id, created_at DESC) WHERE caller_bot_id IS NOT NULL AND task_id IS NULL;
    `);

    const existingDispatchCols = new Set(
      (this.db.prepare(`PRAGMA table_info(bot_dispatches)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!existingDispatchCols.has("task_id")) {
      this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN task_id TEXT`);
      addedTaskCols = true;
    }
    if (!existingDispatchCols.has("source_thread_id")) {
      this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN source_thread_id TEXT`);
    }
    if (!existingDispatchCols.has("turn_id")) {
      this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN turn_id TEXT`);
    }
    if (!existingDispatchCols.has("queued_behind_turn_id")) {
      this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN queued_behind_turn_id TEXT`);
    }
    let addedV17DispatchCols = false;
    if (!existingDispatchCols.has("callback_delivered")) {
      this.db.exec(
        `ALTER TABLE bot_dispatches ADD COLUMN callback_delivered INTEGER NOT NULL DEFAULT 0`,
      );
      addedV17DispatchCols = true;
    }
    if (!existingDispatchCols.has("callback_attempts")) {
      this.db.exec(
        `ALTER TABLE bot_dispatches ADD COLUMN callback_attempts INTEGER NOT NULL DEFAULT 0`,
      );
      addedV17DispatchCols = true;
    }
    if (!existingDispatchCols.has("callback_last_error")) {
      this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN callback_last_error TEXT`);
      addedV17DispatchCols = true;
    }
    if (!existingDispatchCols.has("callback_retryability")) {
      this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN callback_retryability TEXT`);
      addedV17DispatchCols = true;
    }
    if (!existingDispatchCols.has("callback_next_retry_at")) {
      this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN callback_next_retry_at TEXT`);
      addedV17DispatchCols = true;
    }
    if (!existingDispatchCols.has("callback_delivered_at")) {
      this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN callback_delivered_at TEXT`);
      addedV17DispatchCols = true;
    }
    let addedV18DispatchCols = false;
    const v18DispatchCols: ReadonlyArray<readonly [string, string]> = [
      ["recipe_id", "TEXT"],
      ["recipe_version", "TEXT"],
      ["recipe_digest", "TEXT"],
      ["model_tier", "TEXT"],
      ["review_score", "INTEGER"],
      ["review_outcome", "TEXT"],
      ["miss_tags_json", "TEXT"],
      ["hub_reported_at", "TEXT"],
    ];
    for (const [colName, colType] of v18DispatchCols) {
      if (!existingDispatchCols.has(colName)) {
        this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN ${colName} ${colType}`);
        addedV18DispatchCols = true;
      }
    }
    let addedV20DispatchCols = false;
    const v20DispatchCols: ReadonlyArray<readonly [string, string]> = [
      ["target_server_id", "TEXT"],
      ["origin_server_id", "TEXT"],
    ];
    for (const [colName, colType] of v20DispatchCols) {
      if (!existingDispatchCols.has(colName)) {
        this.db.exec(`ALTER TABLE bot_dispatches ADD COLUMN ${colName} ${colType}`);
        addedV20DispatchCols = true;
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_task_id
        ON bot_dispatches(task_id) WHERE task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_source_thread
        ON bot_dispatches(source_thread_id, status, created_at ASC)
        WHERE source_thread_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_running
        ON bot_dispatches(status, created_at ASC)
        WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_remote_running
        ON bot_dispatches(target_server_id, status, created_at ASC)
        WHERE target_server_id IS NOT NULL AND status = 'running';
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_agent_turn
        ON bot_dispatches(target_agent_id, turn_id)
        WHERE turn_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_recipe_lookup
        ON bot_dispatches(recipe_id, recipe_version, created_at DESC)
        WHERE recipe_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_hub_report
        ON bot_dispatches(created_at DESC, status, updated_at ASC)
        WHERE recipe_id IS NOT NULL AND hub_reported_at IS NULL;
    `);
    if (existingDispatchCols.has("notify_on_complete")) {
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_dispatches_pending_callback
          ON bot_dispatches(callback_next_retry_at, updated_at ASC)
          WHERE status IN ('completed', 'failed', 'aborted', 'closed')
            AND notify_on_complete = 1
            AND callback_delivered = 0
            AND COALESCE(callback_retryability, '') != 'permanent';
      `);
    }

    const existingTriggerRunCols = new Set(
      (this.db.prepare(`PRAGMA table_info(bot_trigger_runs)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!existingTriggerRunCols.has("task_id")) {
      this.db.exec(`ALTER TABLE bot_trigger_runs ADD COLUMN task_id TEXT`);
      addedTaskCols = true;
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_trigger_runs_task_id
        ON bot_trigger_runs(task_id) WHERE task_id IS NOT NULL;
    `);

    let addedScheduleSettlementCols = false;
    const scheduleSettlementCols: ReadonlyArray<readonly [string, string]> = [
      ["delivery", "TEXT"],
      ["fallback_reason", "TEXT"],
      ["thread_id", "TEXT"],
      ["thread_title", "TEXT"],
      ["agent_id", "TEXT"],
      ["settlement_status", "TEXT"],
      ["settled_at", "TEXT"],
      ["notified_at", "TEXT"],
    ];
    for (const [colName, colType] of scheduleSettlementCols) {
      if (!existingTriggerRunCols.has(colName)) {
        this.db.exec(`ALTER TABLE bot_trigger_runs ADD COLUMN ${colName} ${colType}`);
        addedScheduleSettlementCols = true;
      }
    }
    if (!existingTriggerRunCols.has("trigger_id")) {
      this.db.exec(`ALTER TABLE bot_trigger_runs ADD COLUMN trigger_id TEXT`);
    }
    let addedCooldownCol = false;
    if (!existingTriggerRunCols.has("cooldown_key")) {
      this.db.exec(`ALTER TABLE bot_trigger_runs ADD COLUMN cooldown_key TEXT`);
      addedCooldownCol = true;
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_trigger_runs_active_agent
        ON bot_trigger_runs(agent_id)
        WHERE settlement_status IS NOT NULL AND settled_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_trigger_runs_active_thread
        ON bot_trigger_runs(thread_id)
        WHERE settlement_status IS NOT NULL AND settled_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_trigger_runs_cooldown
        ON bot_trigger_runs(bot_id, trigger_id, cooldown_key, created_at DESC);

      CREATE TABLE IF NOT EXISTS bot_emitted_pr_events (
        pr_key TEXT PRIMARY KEY,
        canonical_url TEXT NOT NULL,
        workspace_id TEXT,
        agent_id TEXT,
        turn_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_emitted_pr_events_created_at
        ON bot_emitted_pr_events(created_at);
    `);

    const existingCols = new Set(
      (this.db.prepare(`PRAGMA table_info(bot_threads)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!existingCols.has("archived_at")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN archived_at TEXT`);
    }
    if (!existingCols.has("archived_reason")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN archived_reason TEXT`);
    }
    if (!existingCols.has("last_turn_stop_kind")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN last_turn_stop_kind TEXT`);
    }
    if (!existingCols.has("last_turn_completed_at")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN last_turn_completed_at TEXT`);
    }
    if (!existingCols.has("last_turn_asks_user")) {
      this.db.exec(
        `ALTER TABLE bot_threads ADD COLUMN last_turn_asks_user INTEGER NOT NULL DEFAULT 0`,
      );
    }
    let addedKindCol = false;
    if (!existingCols.has("kind")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN kind TEXT NOT NULL DEFAULT 'human'`);
      addedKindCol = true;
    }
    if (!existingCols.has("source_agent_ref")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN source_agent_ref TEXT`);
    }
    if (!existingCols.has("pinned_at")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN pinned_at TEXT`);
    }
    if (!existingCols.has("title_source")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN title_source TEXT NOT NULL DEFAULT 'user'`);
    }
    if (!existingCols.has("delegation_settled_at")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN delegation_settled_at TEXT`);
    }
    if (!existingCols.has("host_archived_at")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN host_archived_at TEXT`);
    }
    if (!existingCols.has("host_archive_pending")) {
      this.db.exec(
        `ALTER TABLE bot_threads ADD COLUMN host_archive_pending INTEGER NOT NULL DEFAULT 0`,
      );
    }
    if (!existingCols.has("host_archive_next_retry_at")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN host_archive_next_retry_at TEXT`);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_threads_active
        ON bot_threads(bot_id, archived_at, is_primary DESC, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_threads_kind
        ON bot_threads(bot_id, kind, archived_at, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_threads_sweep
        ON bot_threads(archived_at, kind, delegation_settled_at);
      CREATE INDEX IF NOT EXISTS idx_bot_threads_human_auto_archive
        ON bot_threads(bot_id, last_activity_at ASC)
        WHERE archived_at IS NULL AND is_primary = 0 AND pinned_at IS NULL AND kind = 'human';
      CREATE INDEX IF NOT EXISTS idx_bot_threads_schedule_auto_archive
        ON bot_threads(last_activity_at ASC, thread_id ASC)
        WHERE archived_at IS NULL AND is_primary = 0 AND pinned_at IS NULL AND kind = 'schedule';
      CREATE INDEX IF NOT EXISTS idx_bot_threads_host_archive_pending
        ON bot_threads(archived_at ASC, thread_id ASC)
        WHERE archived_at IS NOT NULL AND is_primary = 0 AND pinned_at IS NULL AND host_archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_threads_agent_id
        ON bot_threads(agent_id);
    `);

    const existingEvoCols = new Set(
      (
        this.db.prepare(`PRAGMA table_info(bot_evolution_proposals)`).all() as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    let addedEvoCols = false;
    const evoColsToEnsure: ReadonlyArray<readonly [string, string]> = [
      ["target_path", "TEXT"],
      ["base_content_sha256", "TEXT"],
      ["base_existed", "INTEGER"],
      ["source_thread_id", "TEXT"],
      ["source_task_id", "TEXT"],
      ["source_agent_id", "TEXT"],
      ["pre_apply_markdown", "TEXT"],
      ["pre_apply_existed", "INTEGER"],
      ["applied_content_sha256", "TEXT"],
      ["rolled_back_at", "TEXT"],
      ["rolled_back_by_member_id", "TEXT"],
    ];
    for (const [colName, colType] of evoColsToEnsure) {
      if (!existingEvoCols.has(colName)) {
        this.db.exec(`ALTER TABLE bot_evolution_proposals ADD COLUMN ${colName} ${colType}`);
        addedEvoCols = true;
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_evolution_status_decided
        ON bot_evolution_proposals(status, decided_at DESC, created_at DESC);
    `);

    const existingMemDocCols = new Set(
      (this.db.prepare(`PRAGMA table_info(bot_memory_docs)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    let addedMemDocScope = false;
    if (!existingMemDocCols.has("scope")) {
      this.db.exec(`ALTER TABLE bot_memory_docs ADD COLUMN scope TEXT NOT NULL DEFAULT 'shared'`);
      addedMemDocScope = true;
    }
    if (!existingMemDocCols.has("owner_member_id")) {
      this.db.exec(`ALTER TABLE bot_memory_docs ADD COLUMN owner_member_id TEXT`);
      addedMemDocScope = true;
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_memory_docs_scope
        ON bot_memory_docs(bot_id, scope, owner_member_id, updated_at DESC);
    `);

    const existingTaskCols = new Set(
      (this.db.prepare(`PRAGMA table_info(bot_tasks)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    let addedReconcileCols = false;
    if (!existingTaskCols.has("last_reconcile_fingerprint")) {
      this.db.exec(`ALTER TABLE bot_tasks ADD COLUMN last_reconcile_fingerprint TEXT`);
      addedReconcileCols = true;
    }
    if (!existingTaskCols.has("last_reconcile_nudged_at")) {
      this.db.exec(`ALTER TABLE bot_tasks ADD COLUMN last_reconcile_nudged_at TEXT`);
      addedReconcileCols = true;
    }
    let addedV19TaskCols = false;
    if (!existingTaskCols.has("icon_key")) {
      this.db.exec(`ALTER TABLE bot_tasks ADD COLUMN icon_key TEXT`);
      addedV19TaskCols = true;
    }
    const existingTaskLinkCols = new Set(
      (this.db.prepare(`PRAGMA table_info(bot_task_links)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!existingTaskLinkCols.has("last_terminal_at")) {
      this.db.exec(`ALTER TABLE bot_task_links ADD COLUMN last_terminal_at TEXT`);
      addedReconcileCols = true;
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_tasks_requester_status
        ON bot_tasks(requester_id, status, updated_at DESC) WHERE requester_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_task_links_relation_target_bot
        ON bot_task_links(relation, target_bot_id, task_id) WHERE target_bot_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bot_task_links_exec_task
        ON bot_task_links(task_id)
        WHERE relation IN ('executes', 'delegates') AND kind IN ('agent', 'dispatch', 'delegation');
      CREATE INDEX IF NOT EXISTS idx_bot_task_events_progress_note
        ON bot_task_events(task_id, created_at DESC)
        WHERE event_kind = 'progress_note';
      CREATE INDEX IF NOT EXISTS idx_bot_tasks_auto_source_status
        ON bot_tasks(auto_create_source, status, updated_at ASC)
        WHERE auto_created = 1;
    `);

    const userVersionRow = this.db.prepare(`PRAGMA user_version`).get() as
      | { user_version?: number }
      | undefined;
    const currentUserVersion = Number(userVersionRow?.user_version ?? 0);

    if (
      addedKindCol ||
      addedEvoCols ||
      addedMemDocScope ||
      addedTaskCols ||
      addedReconcileCols ||
      addedScheduleSettlementCols ||
      addedCooldownCol ||
      addedCallerCols ||
      addedV16DelegationCols ||
      addedV17DispatchCols ||
      addedV18DispatchCols ||
      addedV19TaskCols ||
      addedV20DispatchCols ||
      currentUserVersion < BOT_MEMORY_SCHEMA_VERSION
    ) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (addedKindCol || currentUserVersion < 4) {
          this.db.exec(`
            UPDATE bot_threads
            SET kind = 'delegation'
            WHERE kind = 'human'
              AND (
                thread_id LIKE 'thr_del_%'
                OR title LIKE 'Delegate · %'
                OR thread_id IN (SELECT bot_thread_id FROM bot_delegations)
              );

            UPDATE bot_threads
            SET kind = 'schedule'
            WHERE kind = 'human'
              AND (
                thread_id LIKE 'thr_sched_%'
                OR thread_id LIKE 'thr_evt_%'
                OR title LIKE 'Auto · %'
                OR title LIKE 'Event · %'
              );

            UPDATE bot_threads
            SET delegation_settled_at = (
              SELECT MAX(COALESCE(d.completed_at, d.updated_at))
              FROM bot_delegations d
              WHERE d.bot_thread_id = bot_threads.thread_id
                AND d.status IN ('completed', 'failed', 'canceled')
            )
            WHERE kind = 'delegation'
              AND delegation_settled_at IS NULL
              AND EXISTS (
                SELECT 1 FROM bot_delegations d
                WHERE d.bot_thread_id = bot_threads.thread_id
                  AND d.status IN ('completed', 'failed', 'canceled')
              )
              AND NOT EXISTS (
                SELECT 1 FROM bot_delegations d
                WHERE d.bot_thread_id = bot_threads.thread_id
                  AND d.status IN ('running', 'waiting_permission', 'needs_input')
              );
          `);
        }

        if (addedMemDocScope || currentUserVersion < 4) {
          const memRows = this.db
            .prepare(`SELECT bot_id, rel_path FROM bot_memory_docs`)
            .all() as Array<{ bot_id: string; rel_path: string }>;
          const updateDocScopeStmt = this.db.prepare(
            `UPDATE bot_memory_docs SET scope = ?, owner_member_id = ? WHERE bot_id = ? AND rel_path = ?`,
          );
          for (const memRow of memRows) {
            const classified = classifyMemoryRelPath(memRow.rel_path);
            updateDocScopeStmt.run(
              classified.scope,
              classified.ownerMemberId,
              memRow.bot_id,
              memRow.rel_path,
            );
          }
        }

        this.db.exec(`
          UPDATE bot_threads
          SET is_primary = 0
          WHERE archived_at IS NOT NULL AND is_primary != 0;

          UPDATE bot_threads
          SET is_primary = 0
          WHERE is_primary = 1
            AND archived_at IS NULL
            AND thread_id NOT IN (
              SELECT chosen.thread_id
              FROM (
                SELECT thread_id,
                       ROW_NUMBER() OVER (
                         PARTITION BY bot_id
                         ORDER BY (kind = 'human') DESC, last_activity_at DESC, created_at DESC, thread_id ASC
                       ) AS rn
                FROM bot_threads
                WHERE is_primary = 1 AND archived_at IS NULL
              ) chosen
              WHERE chosen.rn = 1
            );

          CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_threads_single_primary
            ON bot_threads(bot_id) WHERE is_primary = 1 AND archived_at IS NULL;
        `);

        if (addedCallerCols || currentUserVersion < 13) {
          this.backfillLegacyOrphanDelegationsInner();
        }

        if (addedV16DelegationCols || currentUserVersion < 16) {
          this.db.exec(`
            UPDATE bot_delegations
            SET outcome_kind = 'timeout'
            WHERE outcome_kind IS NULL
              AND result_summary LIKE 'TIMEOUT:%';

            UPDATE bot_delegations
            SET callback_retryability = 'permanent'
            WHERE callback_retryability IS NULL
              AND callback_last_error LIKE '[permanent]%';
          `);
        }

        this.db.exec(`PRAGMA user_version = ${BOT_MEMORY_SCHEMA_VERSION};`);
        this.db.exec("COMMIT");
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback error
        }
        throw error;
      }
    }

    try {
      const ftsCreateSql = `
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_memory_fts
        USING fts5(bot_id UNINDEXED, rel_path, content, tokenize='trigram');
      `;
      const existingFts = this.db
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory_fts'`)
        .get() as { sql?: string } | undefined;

      if (!existingFts) {
        this.db.exec(ftsCreateSql);
      } else if (
        typeof existingFts.sql !== "string" ||
        !/tokenize\s*=\s*['"]?trigram['"]?/i.test(existingFts.sql)
      ) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.db.exec(`DROP TABLE IF EXISTS bot_memory_fts;`);
          this.db.exec(ftsCreateSql);
          this.db.exec(`
            INSERT INTO bot_memory_fts (bot_id, rel_path, content)
            SELECT bot_id, rel_path, content FROM bot_memory_docs;
          `);
          this.db.exec("COMMIT");
        } catch (rebuildError) {
          try {
            this.db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error
          }
          throw rebuildError;
        }
      }
      this.ftsEnabled = true;
    } catch {
      this.ftsEnabled = false;
    }
  }

  private backfillLegacyOrphanDelegationsInner(): void {
    // Step A: Backfill missing caller_thread_id from bot_threads matching caller_agent_id.
    this.db.exec(`
      UPDATE bot_delegations
      SET caller_thread_id = (
        SELECT t.thread_id
        FROM bot_threads t
        WHERE t.agent_id = bot_delegations.caller_agent_id
          AND (bot_delegations.caller_bot_id IS NULL OR t.bot_id = bot_delegations.caller_bot_id)
        ORDER BY (t.archived_at IS NULL) DESC, t.last_activity_at DESC, t.created_at DESC, t.thread_id ASC
        LIMIT 1
      )
      WHERE caller_thread_id IS NULL
        AND EXISTS (
          SELECT 1
          FROM bot_threads t
          WHERE t.agent_id = bot_delegations.caller_agent_id
            AND (bot_delegations.caller_bot_id IS NULL OR t.bot_id = bot_delegations.caller_bot_id)
        );
    `);

    // Step B: Backfill caller_task_id when child task already has a parent owned by caller_bot_id.
    this.db.exec(`
      UPDATE bot_delegations
      SET caller_task_id = (
        SELECT c.parent_task_id
        FROM bot_tasks c
        JOIN bot_tasks p ON p.task_id = c.parent_task_id
        WHERE c.task_id = bot_delegations.task_id
          AND c.parent_task_id IS NOT NULL
          AND p.owner_bot_id = bot_delegations.caller_bot_id
      )
      WHERE caller_task_id IS NULL
        AND caller_bot_id IS NOT NULL
        AND task_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM bot_tasks c
          JOIN bot_tasks p ON p.task_id = c.parent_task_id
          WHERE c.task_id = bot_delegations.task_id
            AND c.parent_task_id IS NOT NULL
            AND p.owner_bot_id = bot_delegations.caller_bot_id
        );
    `);

    // Step C: Conservative Class O2 backfill (never guess ambiguous O2 or fabricate for terminal O2 / Class O1).
    const orphanO2Rows = this.db
      .prepare(
        `SELECT d.delegation_id, d.caller_agent_id, d.caller_bot_id, d.caller_thread_id,
                d.bot_id, d.bot_name, d.actor_member_id, d.task_summary, d.task_id, d.created_at
         FROM bot_delegations d
         JOIN bot_tasks c ON c.task_id = d.task_id
         WHERE d.caller_bot_id IS NOT NULL
           AND d.task_id IS NOT NULL
           AND d.caller_task_id IS NULL
           AND c.parent_task_id IS NULL
         ORDER BY d.created_at ASC, d.delegation_id ASC`,
      )
      .all() as Array<{
      delegation_id: string;
      caller_agent_id: string;
      caller_bot_id: string;
      caller_thread_id: string | null;
      bot_id: string;
      bot_name: string;
      actor_member_id: string | null;
      task_summary: string;
      task_id: string;
      created_at: string;
    }>;
    if (orphanO2Rows.length === 0) return;

    const findCandidatesStmt = this.db.prepare(
      `SELECT task_id, root_task_id
       FROM bot_tasks
       WHERE owner_bot_id = ?
         AND source_thread_id = ?
         AND task_id != ?
         AND created_at <= ?
         AND (
           (completed_at IS NULL AND status IN ('pending', 'in_progress', 'waiting', 'blocked'))
           OR (completed_at IS NOT NULL AND completed_at >= ?)
         )
       ORDER BY created_at ASC, task_id ASC`,
    );
    const reparentChildStmt = this.db.prepare(
      `UPDATE bot_tasks SET parent_task_id = ?, root_task_id = ?, updated_at = ? WHERE task_id = ?`,
    );
    const cascadeRootStmt = this.db.prepare(
      `UPDATE bot_tasks SET root_task_id = ?, updated_at = ? WHERE task_id = ?`,
    );
    const setCallerTaskStmt = this.db.prepare(
      `UPDATE bot_delegations SET caller_task_id = ? WHERE delegation_id = ? AND caller_task_id IS NULL`,
    );
    const getCallerThreadStmt = this.db.prepare(
      `SELECT thread_id, title, kind, created_by_member_id FROM bot_threads WHERE thread_id = ?`,
    );
    const insertBackfillTaskStmt = this.db.prepare(
      `INSERT INTO bot_tasks (
         task_id, root_task_id, parent_task_id, title, summary, status, priority,
         owner_bot_id, requester_kind, requester_id, source_thread_id, source_agent_id,
         openspec_ref, blocked_reason,
         acceptance_criteria_json, auto_created, auto_create_source,
         started_at, completed_at, created_at, updated_at
       ) VALUES (?, ?, NULL, ?, ?, 'in_progress', 'normal', ?, ?, ?, ?, ?, NULL, NULL, '[]', 1, 'delegation_caller_backfill', ?, NULL, ?, ?)`,
    );

    const DEFAULT_THREAD_TITLES = new Set([
      "general",
      "primary",
      "main",
      "default",
      "new thread",
      "新线程",
      "新对话",
    ]);

    for (const del of orphanO2Rows) {
      const childTask = this.getTaskInner(del.task_id);
      if (!childTask) continue;

      if (childTask.parentTaskId) {
        const existingParent = this.getTaskInner(childTask.parentTaskId);
        if (existingParent && existingParent.ownerBotId === del.caller_bot_id) {
          this.addTaskLinkInner({
            taskId: existingParent.taskId,
            kind: "delegation",
            targetId: del.delegation_id,
            targetBotId: del.bot_id,
            relation: "delegates",
            label: del.bot_name,
            createdAt: del.created_at,
          });
          setCallerTaskStmt.run(existingParent.taskId, del.delegation_id);
        }
        continue;
      }

      const callerThreadId = del.caller_thread_id?.trim() || null;
      if (!callerThreadId) continue;

      const candidates = findCandidatesStmt.all(
        del.caller_bot_id,
        callerThreadId,
        childTask.taskId,
        del.created_at,
        del.created_at,
      ) as Array<{ task_id: string; root_task_id: string }>;

      if (candidates.length === 1) {
        const candidate = candidates[0]!;
        const reparentCheck = validateTaskParentReparenting({
          taskId: childTask.taskId,
          newParentTaskId: candidate.task_id,
          getParentId: this.getParentIdInner,
          getChildIds: this.getChildIdsInner,
          maxDepth: BOT_TASK_MAX_TREE_DEPTH,
        });
        if (!reparentCheck.ok || !reparentCheck.newRootTaskId) continue;

        reparentChildStmt.run(
          candidate.task_id,
          reparentCheck.newRootTaskId,
          del.created_at,
          childTask.taskId,
        );
        const subtreeIds = collectTaskSubtreeIds(childTask.taskId, this.getChildIdsInner);
        for (const nodeId of subtreeIds) {
          if (nodeId === childTask.taskId) continue;
          cascadeRootStmt.run(reparentCheck.newRootTaskId, del.created_at, nodeId);
        }
        this.addTaskLinkInner({
          taskId: candidate.task_id,
          kind: "delegation",
          targetId: del.delegation_id,
          targetBotId: del.bot_id,
          relation: "delegates",
          label: del.bot_name,
          createdAt: del.created_at,
        });
        setCallerTaskStmt.run(candidate.task_id, del.delegation_id);
        continue;
      }

      if (candidates.length === 0 && isBotTaskActiveStatus(childTask.status)) {
        const heightCheck = validateTaskParentReparenting({
          taskId: childTask.taskId,
          newParentTaskId: null,
          getParentId: this.getParentIdInner,
          getChildIds: this.getChildIdsInner,
          maxDepth: BOT_TASK_MAX_TREE_DEPTH,
        });
        if (!heightCheck.ok || (heightCheck.subtreeHeight ?? 1) + 1 > BOT_TASK_MAX_TREE_DEPTH) {
          continue;
        }

        const threadRow = getCallerThreadStmt.get(callerThreadId) as
          | {
              thread_id: string;
              title: string;
              kind: string | null;
              created_by_member_id: string | null;
            }
          | undefined;
        const threadKind = threadRow?.kind ?? "human";
        let requesterKind: BotTaskRequesterKind = "system";
        let requesterId: string | null = `bot:${del.caller_bot_id}`;
        if (threadKind === "schedule") {
          requesterKind = "schedule";
          requesterId = callerThreadId;
        } else if (threadKind === "delegation") {
          requesterKind = "bot";
          requesterId = `bot:${del.caller_bot_id}`;
        } else {
          const memberId =
            del.actor_member_id?.trim() || threadRow?.created_by_member_id?.trim() || null;
          if (memberId) {
            requesterKind = "member";
            requesterId = memberId;
          }
        }

        const rawThreadTitle = threadRow?.title?.trim() ?? "";
        const isDefaultTitle =
          !rawThreadTitle ||
          DEFAULT_THREAD_TITLES.has(rawThreadTitle.toLowerCase()) ||
          rawThreadTitle.startsWith("Delegate ·") ||
          rawThreadTitle.startsWith("Auto ·");
        const fallbackTitle =
          deriveConciseDelegationTitle(del.task_summary, 40) ||
          deriveConciseDelegationTitle(childTask.title, 40) ||
          "Delegated task";
        const backfillTitle = (isDefaultTitle ? fallbackTitle : rawThreadTitle).slice(0, 100);
        const backfillTaskId = `tsk_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

        insertBackfillTaskStmt.run(
          backfillTaskId,
          backfillTaskId,
          backfillTitle,
          (del.task_summary || "").slice(0, 4000),
          del.caller_bot_id,
          requesterKind,
          requesterId,
          callerThreadId,
          del.caller_agent_id,
          del.created_at,
          del.created_at,
          del.created_at,
        );
        this.addTaskLinkInner({
          taskId: backfillTaskId,
          kind: "thread",
          targetId: callerThreadId,
          targetBotId: del.caller_bot_id,
          relation: "origin",
          label: rawThreadTitle || null,
          createdAt: del.created_at,
        });
        this.addTaskLinkInner({
          taskId: backfillTaskId,
          kind: "delegation",
          targetId: del.delegation_id,
          targetBotId: del.bot_id,
          relation: "delegates",
          label: del.bot_name,
          createdAt: del.created_at,
        });
        this.insertTaskEventInner({
          taskId: backfillTaskId,
          eventKind: "auto_created",
          actorKind: "system",
          actorId: del.caller_bot_id,
          fromStatus: null,
          toStatus: "in_progress",
          fromBotId: null,
          toBotId: del.caller_bot_id,
          summary: `Auto-backfilled caller task: ${backfillTitle}`,
          detailJson: JSON.stringify({
            origin: "delegation_caller_backfill",
            triggerDelegationId: del.delegation_id,
            callerTaskResolution: "migration_backfill",
          }),
          createdAt: del.created_at,
        });

        reparentChildStmt.run(backfillTaskId, backfillTaskId, del.created_at, childTask.taskId);
        const subtreeIds = collectTaskSubtreeIds(childTask.taskId, this.getChildIdsInner);
        for (const nodeId of subtreeIds) {
          if (nodeId === childTask.taskId) continue;
          cascadeRootStmt.run(backfillTaskId, del.created_at, nodeId);
        }
        setCallerTaskStmt.run(backfillTaskId, del.delegation_id);
      }
    }
  }

  isFtsEnabled(): boolean {
    return this.ftsEnabled;
  }

  private runInImmediateTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error
      }
      throw error;
    }
  }

  upsertThread(thread: BotThreadSummary): void {
    if (this.closed) return;
    const resolvedKind = resolveBotThreadKind(thread);
    const resolvedTitleSource: BotThreadTitleSource = thread.titleSource ?? "user";
    const effectiveIsPrimary = !thread.archivedAt && thread.isPrimary;
    const executeUpsert = () => {
      const existingRow = this.db
        .prepare(`SELECT archived_at FROM bot_threads WHERE thread_id = ?`)
        .get(thread.threadId) as { archived_at: string | null } | undefined;
      const shouldPromotePrimary = effectiveIsPrimary && !existingRow?.archived_at;
      if (shouldPromotePrimary) {
        this.db
          .prepare(
            `UPDATE bot_threads
             SET is_primary = 0
             WHERE bot_id = ? AND is_primary = 1 AND thread_id != ?`,
          )
          .run(thread.botId, thread.threadId);
      }
      this.db
        .prepare(
          `INSERT INTO bot_threads (
             thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
             created_at, last_activity_at, archived_at, archived_reason,
             last_turn_stop_kind, last_turn_completed_at, last_turn_asks_user,
             kind, source_agent_ref, pinned_at, title_source, delegation_settled_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET
             agent_id = excluded.agent_id,
             title = excluded.title,
             is_primary = CASE
               WHEN COALESCE(excluded.archived_at, bot_threads.archived_at) IS NOT NULL THEN 0
               ELSE excluded.is_primary
             END,
             last_activity_at = excluded.last_activity_at,
             archived_at = COALESCE(excluded.archived_at, bot_threads.archived_at),
             archived_reason = COALESCE(excluded.archived_reason, bot_threads.archived_reason),
             kind = excluded.kind,
             source_agent_ref = COALESCE(excluded.source_agent_ref, bot_threads.source_agent_ref),
             pinned_at = COALESCE(excluded.pinned_at, bot_threads.pinned_at),
             title_source = excluded.title_source,
             delegation_settled_at = COALESCE(excluded.delegation_settled_at, bot_threads.delegation_settled_at)`,
        )
        .run(
          thread.threadId,
          thread.botId,
          thread.agentId,
          thread.title,
          shouldPromotePrimary ? 1 : 0,
          thread.createdByMemberId ?? null,
          thread.createdAt,
          thread.lastActivityAt,
          thread.archivedAt ?? null,
          thread.archivedReason ?? null,
          thread.lastTurnStopKind ?? null,
          thread.lastTurnCompletedAt ?? null,
          thread.lastTurnAsksUser ? 1 : 0,
          resolvedKind,
          thread.sourceAgentRef ?? null,
          thread.pinnedAt ?? null,
          resolvedTitleSource,
          thread.delegationSettledAt ?? null,
        );
    };
    if (effectiveIsPrimary) {
      this.runInImmediateTx(executeUpsert);
    } else {
      executeUpsert();
    }
  }

  touchThreadActivity(threadId: string, timestamp: string = new Date().toISOString()): void {
    if (this.closed) return;
    this.db
      .prepare(`UPDATE bot_threads SET last_activity_at = ? WHERE thread_id = ?`)
      .run(timestamp, threadId);
  }

  recordThreadTurnCompletion(
    threadId: string,
    params: { stopKind: string; asksUser: boolean; completedAt?: string },
  ): void {
    if (this.closed) return;
    const completedAt = params.completedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE bot_threads
         SET last_activity_at = ?,
             last_turn_stop_kind = ?,
             last_turn_completed_at = ?,
             last_turn_asks_user = ?
         WHERE thread_id = ?`,
      )
      .run(
        completedAt,
        params.stopKind.slice(0, 64),
        completedAt,
        params.asksUser ? 1 : 0,
        threadId,
      );
  }

  clearThreadTurnStop(threadId: string, timestamp: string = new Date().toISOString()): void {
    if (this.closed) return;
    this.db
      .prepare(
        `UPDATE bot_threads
         SET last_activity_at = ?,
             last_turn_stop_kind = NULL,
             last_turn_asks_user = 0
         WHERE thread_id = ?`,
      )
      .run(timestamp, threadId);
  }

  markThreadRead(
    botId: string,
    memberId: string,
    threadId?: string | null,
    timestamp: string = new Date().toISOString(),
  ): void {
    if (this.closed) return;
    const normalizedMember = memberId.trim().toLowerCase();
    if (!normalizedMember) return;

    const targetRows = threadId
      ? (this.db
          .prepare(
            `SELECT thread_id, last_turn_completed_at
             FROM bot_threads
             WHERE thread_id = ? AND bot_id = ?`,
          )
          .all(threadId, botId) as Array<{
          thread_id: string;
          last_turn_completed_at: string | null;
        }>)
      : (this.db
          .prepare(
            `SELECT thread_id, last_turn_completed_at
             FROM bot_threads
             WHERE bot_id = ? AND archived_at IS NULL`,
          )
          .all(botId) as Array<{ thread_id: string; last_turn_completed_at: string | null }>);

    const stmt = this.db.prepare(
      `INSERT INTO bot_thread_reads (thread_id, member_id, last_read_at)
       VALUES (?, ?, ?)
       ON CONFLICT(thread_id, member_id) DO UPDATE SET
         last_read_at = CASE
           WHEN excluded.last_read_at > bot_thread_reads.last_read_at
             THEN excluded.last_read_at
           ELSE bot_thread_reads.last_read_at
         END`,
    );

    for (const row of targetRows) {
      const completed = row.last_turn_completed_at;
      const effectiveReadAt = completed && completed > timestamp ? completed : timestamp;
      stmt.run(row.thread_id, normalizedMember, effectiveReadAt);
    }
  }

  getThreadReadMap(botId: string, memberId: string | null | undefined): Map<string, string> {
    const result = new Map<string, string>();
    if (this.closed) return result;
    const normalizedMember = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
    if (!normalizedMember) return result;

    const rows = this.db
      .prepare(
        `SELECT r.thread_id, r.last_read_at
         FROM bot_thread_reads r
         INNER JOIN bot_threads t ON t.thread_id = r.thread_id
         WHERE t.bot_id = ? AND r.member_id = ?`,
      )
      .all(botId, normalizedMember) as Array<{ thread_id: string; last_read_at: string }>;

    for (const row of rows) {
      result.set(row.thread_id, row.last_read_at);
    }
    return result;
  }

  getThreadReadMapForThreads(
    threadIds: readonly string[],
    memberId: string | null | undefined,
  ): Map<string, string> {
    const result = new Map<string, string>();
    if (this.closed || threadIds.length === 0) return result;
    const normalizedMember = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
    if (!normalizedMember) return result;

    const unique = Array.from(new Set(threadIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return result;

    const CHUNK_SIZE = 500;
    for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
      const chunk = unique.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT thread_id, last_read_at
           FROM bot_thread_reads
           WHERE member_id = ? AND thread_id IN (${placeholders})`,
        )
        .all(normalizedMember, ...chunk) as Array<{ thread_id: string; last_read_at: string }>;
      for (const row of rows) {
        result.set(row.thread_id, row.last_read_at);
      }
    }
    return result;
  }

  getThread(threadId: string): BotThreadSummary | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT ${THREAD_SELECT_COLS}
         FROM bot_threads
         WHERE thread_id = ?`,
      )
      .get(threadId) as BotThreadRow | undefined;
    return row ? mapBotThreadRow(row) : null;
  }

  getThreadByAgentId(agentId: string): BotThreadSummary | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT ${THREAD_SELECT_COLS}
         FROM bot_threads
         WHERE agent_id = ?`,
      )
      .get(agentId) as BotThreadRow | undefined;
    return row ? mapBotThreadRow(row) : null;
  }

  getUniqueThreadByAgentId(agentId: string): BotThreadSummary | null {
    if (this.closed) return null;
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) return null;
    const rows = this.db
      .prepare(
        `SELECT ${THREAD_SELECT_COLS}
         FROM bot_threads
         WHERE agent_id = ?
         LIMIT 2`,
      )
      .all(cleanAgentId) as unknown as BotThreadRow[];
    if (rows.length !== 1) return null;
    return mapBotThreadRow(rows[0]!);
  }

  getThreadsByIds(threadIds: readonly string[]): Map<string, BotThreadSummary> {
    const out = new Map<string, BotThreadSummary>();
    if (this.closed || threadIds.length === 0) return out;
    const unique = Array.from(new Set(threadIds.map((id) => id.trim()).filter(Boolean)));
    const BATCH_SIZE = 400;
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT ${THREAD_SELECT_COLS}
           FROM bot_threads
           WHERE thread_id IN (${placeholders})`,
        )
        .all(...chunk) as unknown as BotThreadRow[];
      for (const row of rows) {
        const mapped = mapBotThreadRow(row);
        out.set(mapped.threadId, mapped);
      }
    }
    return out;
  }

  renameThread(
    threadId: string,
    title: string,
    titleSource: BotThreadTitleSource = "user",
  ): BotThreadSummary | null {
    if (this.closed) return null;
    const trimmed = title.trim();
    if (!trimmed) return null;
    this.db
      .prepare(`UPDATE bot_threads SET title = ?, title_source = ? WHERE thread_id = ?`)
      .run(trimmed.slice(0, 120), titleSource, threadId);
    return this.getThread(threadId);
  }

  setThreadPinned(
    threadId: string,
    pinned: boolean,
    timestamp: string = new Date().toISOString(),
  ): BotThreadSummary | null {
    if (this.closed) return null;
    this.db
      .prepare(`UPDATE bot_threads SET pinned_at = ? WHERE thread_id = ?`)
      .run(pinned ? timestamp : null, threadId);
    return this.getThread(threadId);
  }

  setThreadDelegationSettled(threadId: string, settledAt: string | null): void {
    if (this.closed) return;
    this.db
      .prepare(`UPDATE bot_threads SET delegation_settled_at = ? WHERE thread_id = ?`)
      .run(settledAt, threadId);
  }

  setThreadArchived(
    threadId: string,
    archived: boolean,
    reason: BotThreadArchivedReason = "user",
    timestamp: string = new Date().toISOString(),
  ): BotThreadSummary | null {
    if (this.closed) return null;
    if (archived) {
      this.db
        .prepare(
          `UPDATE bot_threads
           SET archived_at = ?,
               archived_reason = ?,
               is_primary = 0,
               host_archive_pending = CASE WHEN ? = 'user' AND host_archived_at IS NULL THEN 1 ELSE host_archive_pending END
           WHERE thread_id = ?`,
        )
        .run(timestamp, reason, reason, threadId);
    } else {
      this.db
        .prepare(
          `UPDATE bot_threads
           SET archived_at = NULL,
               archived_reason = NULL,
               delegation_settled_at = NULL,
               host_archived_at = NULL,
               host_archive_pending = 0,
               host_archive_next_retry_at = NULL,
               last_activity_at = ?
           WHERE thread_id = ?`,
        )
        .run(timestamp, threadId);
    }
    return this.getThread(threadId);
  }

  reviveAutoStaleThread(
    threadId: string,
    params?: {
      title?: string;
      sourceAgentRef?: string | null;
      timestamp?: string;
    },
  ): BotThreadSummary | null {
    if (this.closed) return null;
    const timestamp = params?.timestamp ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE bot_threads
         SET archived_at = NULL,
             archived_reason = NULL,
             delegation_settled_at = NULL,
             host_archived_at = NULL,
             host_archive_pending = 0,
             host_archive_next_retry_at = NULL,
             last_activity_at = ?,
             title = COALESCE(?, title),
             source_agent_ref = COALESCE(?, source_agent_ref)
         WHERE thread_id = ? AND archived_at IS NOT NULL AND archived_reason = 'auto_stale'`,
      )
      .run(
        timestamp,
        params?.title ? params.title.trim().slice(0, 120) : null,
        params?.sourceAgentRef ?? null,
        threadId,
      );
    if (Number(res.changes ?? 0) === 0) {
      return null;
    }
    return this.getThread(threadId);
  }

  private findLatestActiveHumanRow(
    botId: string,
    excludeThreadId?: string | null,
  ): BotThreadRow | null {
    if (this.closed) return null;
    const row = (
      excludeThreadId
        ? this.db
            .prepare(
              `SELECT ${THREAD_SELECT_COLS}
               FROM bot_threads
               WHERE bot_id = ? AND archived_at IS NULL AND kind = 'human' AND thread_id != ?
               ORDER BY last_activity_at DESC, created_at DESC, thread_id ASC
               LIMIT 1`,
            )
            .get(botId, excludeThreadId)
        : this.db
            .prepare(
              `SELECT ${THREAD_SELECT_COLS}
               FROM bot_threads
               WHERE bot_id = ? AND archived_at IS NULL AND kind = 'human'
               ORDER BY last_activity_at DESC, created_at DESC, thread_id ASC
               LIMIT 1`,
            )
            .get(botId)
    ) as BotThreadRow | undefined;
    return row ?? null;
  }

  findLatestActiveHumanThread(
    botId: string,
    excludeThreadId?: string | null,
  ): BotThreadSummary | null {
    const row = this.findLatestActiveHumanRow(botId, excludeThreadId);
    return row ? mapBotThreadRow(row) : null;
  }

  private findActivePrimaryInTx(botId: string, excludeThreadId: string): BotThreadSummary | null {
    const existingPrimary = this.db
      .prepare(
        `SELECT ${THREAD_SELECT_COLS}
         FROM bot_threads
         WHERE bot_id = ? AND is_primary = 1 AND archived_at IS NULL AND thread_id != ?
         LIMIT 1`,
      )
      .get(botId, excludeThreadId) as BotThreadRow | undefined;
    return existingPrimary ? mapBotThreadRow(existingPrimary) : null;
  }

  setPrimaryThread(
    botId: string,
    threadId: string,
  ): { thread: BotThreadSummary; previousPrimaryThreadId: string | null } {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    return this.runInImmediateTx(() => {
      const targetRow = this.db
        .prepare(`SELECT ${THREAD_SELECT_COLS} FROM bot_threads WHERE thread_id = ?`)
        .get(threadId) as BotThreadRow | undefined;
      if (!targetRow || targetRow.bot_id !== botId) {
        throw new Error(`Thread '${threadId}' not found on bot '${botId}'`);
      }
      if (targetRow.archived_at) {
        throw new Error("Cannot set an archived thread as primary");
      }
      const targetSummary = mapBotThreadRow(targetRow);
      const prevPrimaryRow = this.db
        .prepare(
          `SELECT thread_id
           FROM bot_threads
           WHERE bot_id = ? AND is_primary = 1 AND archived_at IS NULL
           LIMIT 1`,
        )
        .get(botId) as { thread_id: string } | undefined;
      const previousPrimaryThreadId = prevPrimaryRow?.thread_id ?? null;

      if (targetRow.is_primary === 1) {
        return { thread: targetSummary, previousPrimaryThreadId };
      }

      // Clear old primary first so SQLite's per-row partial unique index check never collides.
      this.db
        .prepare(`UPDATE bot_threads SET is_primary = 0 WHERE bot_id = ? AND is_primary = 1`)
        .run(botId);
      const promoteRes = this.db
        .prepare(
          `UPDATE bot_threads
           SET is_primary = 1
           WHERE thread_id = ? AND bot_id = ? AND archived_at IS NULL`,
        )
        .run(threadId, botId);
      if (Number(promoteRes.changes ?? 0) !== 1) {
        throw new Error("Thread state changed concurrently");
      }

      const updated = this.getThread(threadId);
      if (!updated) {
        throw new Error(`Thread '${threadId}' disappeared after promotion`);
      }
      return { thread: updated, previousPrimaryThreadId };
    });
  }

  clearPrimaryThread(
    botId: string,
    threadId: string,
  ): { thread: BotThreadSummary; previousPrimaryThreadId: string | null } {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    return this.runInImmediateTx(() => {
      const targetRow = this.db
        .prepare(`SELECT ${THREAD_SELECT_COLS} FROM bot_threads WHERE thread_id = ?`)
        .get(threadId) as BotThreadRow | undefined;
      if (!targetRow || targetRow.bot_id !== botId) {
        throw new Error(`Thread '${threadId}' not found on bot '${botId}'`);
      }
      const prevPrimaryRow = this.db
        .prepare(
          `SELECT thread_id
           FROM bot_threads
           WHERE bot_id = ? AND is_primary = 1 AND archived_at IS NULL
           LIMIT 1`,
        )
        .get(botId) as { thread_id: string } | undefined;
      const previousPrimaryThreadId = prevPrimaryRow?.thread_id ?? null;

      if (targetRow.is_primary === 0) {
        return { thread: mapBotThreadRow(targetRow), previousPrimaryThreadId };
      }

      this.db
        .prepare(`UPDATE bot_threads SET is_primary = 0 WHERE thread_id = ? AND bot_id = ?`)
        .run(threadId, botId);

      const updated = this.getThread(threadId);
      if (!updated) {
        throw new Error(`Thread '${threadId}' disappeared after clearing primary`);
      }
      return { thread: updated, previousPrimaryThreadId };
    });
  }

  archiveThreadWithPrimaryFallback(params: {
    botId: string;
    threadId: string;
    reason: BotThreadArchivedReason;
    timestamp?: string;
    forceFallback?: boolean;
  }): {
    thread: BotThreadSummary | null;
    wasPrimary: boolean;
    nextPrimary: BotThreadSummary | null;
  } {
    if (this.closed) {
      return { thread: null, wasPrimary: false, nextPrimary: null };
    }
    const nowIso = params.timestamp ?? new Date().toISOString();
    return this.runInImmediateTx(() => {
      const row = this.db
        .prepare(`SELECT ${THREAD_SELECT_COLS} FROM bot_threads WHERE thread_id = ? AND bot_id = ?`)
        .get(params.threadId, params.botId) as BotThreadRow | undefined;
      if (!row) {
        return { thread: null, wasPrimary: false, nextPrimary: null };
      }
      const wasPrimary = row.is_primary === 1 || params.forceFallback === true;
      const effectiveArchivedAt =
        params.reason === "paseo_archived" ? (row.archived_at ?? nowIso) : nowIso;

      this.db
        .prepare(
          `UPDATE bot_threads
           SET archived_at = ?,
               archived_reason = ?,
               is_primary = 0,
               host_archive_pending = CASE WHEN ? = 'user' AND host_archived_at IS NULL THEN 1 ELSE host_archive_pending END
           WHERE thread_id = ? AND bot_id = ?`,
        )
        .run(effectiveArchivedAt, params.reason, params.reason, params.threadId, params.botId);

      const nextPrimary = wasPrimary
        ? this.findActivePrimaryInTx(params.botId, params.threadId)
        : null;

      return {
        thread: this.getThread(params.threadId),
        wasPrimary,
        nextPrimary,
      };
    });
  }

  deleteThreadWithPrimaryFallback(
    botId: string,
    threadId: string,
  ): {
    deleted: boolean;
    wasPrimary: boolean;
    deletedThread: BotThreadSummary | null;
    nextPrimary: BotThreadSummary | null;
  } {
    if (this.closed) {
      return { deleted: false, wasPrimary: false, deletedThread: null, nextPrimary: null };
    }
    return this.runInImmediateTx(() => {
      const row = this.db
        .prepare(`SELECT ${THREAD_SELECT_COLS} FROM bot_threads WHERE thread_id = ? AND bot_id = ?`)
        .get(threadId, botId) as BotThreadRow | undefined;
      if (!row) {
        return { deleted: false, wasPrimary: false, deletedThread: null, nextPrimary: null };
      }
      const wasPrimary = row.is_primary === 1;
      this.db.prepare(`DELETE FROM bot_thread_reads WHERE thread_id = ?`).run(threadId);
      this.db
        .prepare(`DELETE FROM bot_threads WHERE thread_id = ? AND bot_id = ?`)
        .run(threadId, botId);

      const nextPrimary = wasPrimary ? this.findActivePrimaryInTx(botId, threadId) : null;

      return {
        deleted: true,
        wasPrimary,
        deletedThread: mapBotThreadRow(row),
        nextPrimary,
      };
    });
  }

  markThreadArchivedByAgentIdWithFallback(
    agentId: string,
    archivedAt: string = new Date().toISOString(),
    forceFallback = false,
  ): {
    thread: BotThreadSummary | null;
    wasPrimary: boolean;
    nextPrimary: BotThreadSummary | null;
  } {
    if (this.closed) {
      return { thread: null, wasPrimary: false, nextPrimary: null };
    }
    const existing = this.getThreadByAgentId(agentId);
    if (!existing) {
      return { thread: null, wasPrimary: false, nextPrimary: null };
    }
    if (existing.archivedAt && existing.archivedReason === "paseo_archived") {
      if (!forceFallback) {
        return { thread: existing, wasPrimary: false, nextPrimary: null };
      }
      return this.runInImmediateTx(() => {
        const current = this.getThread(existing.threadId);
        if (!current) {
          return { thread: null, wasPrimary: false, nextPrimary: null };
        }
        const nextPrimary = this.findActivePrimaryInTx(current.botId, current.threadId);
        return { thread: current, wasPrimary: true, nextPrimary };
      });
    }
    return this.archiveThreadWithPrimaryFallback({
      botId: existing.botId,
      threadId: existing.threadId,
      reason: "paseo_archived",
      timestamp: existing.archivedAt ?? archivedAt,
      forceFallback,
    });
  }

  markThreadArchivedByAgentId(
    agentId: string,
    archivedAt: string = new Date().toISOString(),
  ): BotThreadSummary | null {
    return this.markThreadArchivedByAgentIdWithFallback(agentId, archivedAt, false).thread;
  }

  listThreads(
    botId: string,
    options?: { includeArchived?: boolean; kind?: BotThreadKind },
  ): BotThreadSummary[] {
    if (this.closed) return [];
    const includeArchived = options?.includeArchived === true;
    const clauses: string[] = ["bot_id = ?"];
    const args: Array<string> = [botId];
    if (!includeArchived) {
      clauses.push("archived_at IS NULL");
    }
    if (options?.kind) {
      clauses.push("kind = ?");
      args.push(options.kind);
    }
    const orderBy = includeArchived
      ? `(archived_at IS NOT NULL) ASC, is_primary DESC, (pinned_at IS NOT NULL) DESC, pinned_at DESC, COALESCE(archived_at, last_activity_at) DESC`
      : `is_primary DESC, (pinned_at IS NOT NULL) DESC, pinned_at DESC, last_activity_at DESC`;
    const rows = this.db
      .prepare(
        `SELECT ${THREAD_SELECT_COLS}
         FROM bot_threads
         WHERE ${clauses.join(" AND ")}
         ORDER BY ${orderBy}`,
      )
      .all(...args) as unknown as BotThreadRow[];

    return rows.map(mapBotThreadRow);
  }

  listThreadsForBots(
    botIds: readonly string[],
    options?: { includeArchived?: boolean; kind?: BotThreadKind },
  ): Map<string, BotThreadSummary[]> {
    const out = new Map<string, BotThreadSummary[]>();
    if (this.closed || botIds.length === 0) return out;
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    for (const id of unique) {
      out.set(id, []);
    }
    const includeArchived = options?.includeArchived === true;
    const orderBy = includeArchived
      ? `(archived_at IS NOT NULL) ASC, is_primary DESC, (pinned_at IS NOT NULL) DESC, pinned_at DESC, COALESCE(archived_at, last_activity_at) DESC`
      : `is_primary DESC, (pinned_at IS NOT NULL) DESC, pinned_at DESC, last_activity_at DESC`;
    const BATCH_SIZE = 400;
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const clauses: string[] = [`bot_id IN (${placeholders})`];
      const args: Array<string> = [...chunk];
      if (!includeArchived) {
        clauses.push("archived_at IS NULL");
      }
      if (options?.kind) {
        clauses.push("kind = ?");
        args.push(options.kind);
      }
      const rows = this.db
        .prepare(
          `SELECT ${THREAD_SELECT_COLS}
           FROM bot_threads
           WHERE ${clauses.join(" AND ")}
           ORDER BY bot_id ASC, ${orderBy}`,
        )
        .all(...args) as unknown as BotThreadRow[];
      for (const row of rows) {
        const mapped = mapBotThreadRow(row);
        const list = out.get(mapped.botId);
        if (list) {
          list.push(mapped);
        } else {
          out.set(mapped.botId, [mapped]);
        }
      }
    }
    return out;
  }

  listSettledDelegationThreadsForBot(botId: string): BotThreadSummary[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT ${THREAD_SELECT_COLS}
         FROM bot_threads
         WHERE bot_id = ?
           AND archived_at IS NULL
           AND is_primary = 0
           AND kind = 'delegation'
           AND delegation_settled_at IS NOT NULL
         ORDER BY delegation_settled_at ASC`,
      )
      .all(botId) as unknown as BotThreadRow[];
    return rows.map(mapBotThreadRow);
  }

  findSettledDelegationAutoArchiveCandidateThreads(
    botIds: readonly string[],
    options:
      | number
      | {
          limit?: number;
          cursor?: { delegationSettledAt: string; threadId: string } | null;
        } = 200,
  ): BotThreadSummary[] {
    if (this.closed || botIds.length === 0) return [];
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const rawLimit = typeof options === "number" ? options : (options.limit ?? 200);
    const bounded = Math.max(1, Math.min(200, Math.floor(rawLimit)));
    const cursor =
      typeof options === "object" &&
      options !== null &&
      options.cursor &&
      options.cursor.delegationSettledAt &&
      options.cursor.threadId
        ? options.cursor
        : null;
    const BATCH_SIZE = 400;
    const collected: BotThreadSummary[] = [];
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const cursorSql = cursor
        ? `AND (delegation_settled_at > ? OR (delegation_settled_at = ? AND thread_id > ?))`
        : "";
      const params: Array<string | number> = [...chunk];
      if (cursor) {
        params.push(cursor.delegationSettledAt, cursor.delegationSettledAt, cursor.threadId);
      }
      params.push(bounded);
      const rows = this.db
        .prepare(
          `SELECT ${THREAD_SELECT_COLS}
           FROM bot_threads
           WHERE bot_id IN (${placeholders})
             AND archived_at IS NULL
             AND is_primary = 0
             AND pinned_at IS NULL
             AND kind = 'delegation'
             AND delegation_settled_at IS NOT NULL
             ${cursorSql}
           ORDER BY delegation_settled_at ASC, thread_id ASC
           LIMIT ?`,
        )
        .all(...params) as unknown as BotThreadRow[];
      for (const row of rows) {
        collected.push(mapBotThreadRow(row));
      }
    }
    collected.sort((a, b) => {
      const aSettled = a.delegationSettledAt ?? "";
      const bSettled = b.delegationSettledAt ?? "";
      if (aSettled !== bSettled) {
        return aSettled < bSettled ? -1 : 1;
      }
      if (a.threadId === b.threadId) return 0;
      return a.threadId < b.threadId ? -1 : 1;
    });
    return collected.slice(0, bounded);
  }

  findStaleScheduleAutoArchiveCandidateThreads(options: {
    cutoffIso: string;
    limit?: number;
    cursor?: { lastActivityAt: string; threadId: string } | null;
  }): BotThreadSummary[] {
    if (this.closed) return [];
    const rawLimit = options.limit ?? 200;
    const bounded = Math.max(1, Math.min(200, Math.floor(rawLimit)));
    const cursor =
      options.cursor && options.cursor.lastActivityAt && options.cursor.threadId
        ? options.cursor
        : null;
    const cursorSql = cursor
      ? `AND (last_activity_at > ? OR (last_activity_at = ? AND thread_id > ?))`
      : "";
    const params: Array<string | number> = [options.cutoffIso];
    if (cursor) {
      params.push(cursor.lastActivityAt, cursor.lastActivityAt, cursor.threadId);
    }
    params.push(bounded);
    const rows = this.db
      .prepare(
        `SELECT ${THREAD_SELECT_COLS}
         FROM bot_threads
         WHERE archived_at IS NULL
           AND is_primary = 0
           AND pinned_at IS NULL
           AND kind = 'schedule'
           AND last_activity_at < ?
           ${cursorSql}
         ORDER BY last_activity_at ASC, thread_id ASC
         LIMIT ?`,
      )
      .all(...params) as unknown as BotThreadRow[];
    return rows.map(mapBotThreadRow);
  }

  archiveThreadsBatch(params: {
    botId: string;
    threadIds: readonly string[];
    reason: "user" | "auto_stale" | "tasks_completed";
    timestamp?: string;
  }): { archivedThreadIds: string[]; failed: Array<{ threadId: string; error: string }> } {
    if (this.closed) {
      return {
        archivedThreadIds: [],
        failed: params.threadIds.map((threadId) => ({ threadId, error: "Store is closed" })),
      };
    }
    const timestamp = params.timestamp ?? new Date().toISOString();
    const seen = new Set<string>();
    const uniqueIds: string[] = [];
    for (const rawId of params.threadIds) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      uniqueIds.push(id);
    }

    const archivedThreadIds: string[] = [];
    const failed: Array<{ threadId: string; error: string }> = [];
    if (uniqueIds.length === 0) {
      return { archivedThreadIds, failed };
    }

    const lookupStmt = this.db.prepare(
      `SELECT thread_id, bot_id, is_primary, archived_at
       FROM bot_threads
       WHERE thread_id = ?`,
    );
    const updateStmt = this.db.prepare(
      `UPDATE bot_threads
       SET archived_at = ?,
           archived_reason = ?,
           is_primary = 0,
           host_archive_pending = CASE WHEN ? = 'user' AND host_archived_at IS NULL THEN 1 ELSE host_archive_pending END
       WHERE thread_id = ? AND bot_id = ? AND is_primary = 0 AND archived_at IS NULL`,
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const threadId of uniqueIds) {
        const row = lookupStmt.get(threadId) as
          | { thread_id: string; bot_id: string; is_primary: number; archived_at: string | null }
          | undefined;
        if (!row) {
          failed.push({ threadId, error: "Thread not found" });
          continue;
        }
        if (row.bot_id !== params.botId) {
          failed.push({ threadId, error: "Thread belongs to another bot" });
          continue;
        }
        if (row.is_primary === 1) {
          failed.push({ threadId, error: "Cannot batch-archive the primary thread" });
          continue;
        }
        if (row.archived_at) {
          failed.push({ threadId, error: "Thread is already archived" });
          continue;
        }
        const res = updateStmt.run(timestamp, params.reason, params.reason, threadId, params.botId);
        if (Number(res.changes ?? 0) > 0) {
          archivedThreadIds.push(threadId);
        } else {
          failed.push({ threadId, error: "Thread state changed concurrently" });
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error
      }
      throw error;
    }

    return { archivedThreadIds, failed };
  }

  listArchivedThreads(botId: string): BotThreadSummary[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT ${THREAD_SELECT_COLS}
         FROM bot_threads
         WHERE bot_id = ? AND archived_at IS NOT NULL
         ORDER BY archived_at DESC, last_activity_at DESC`,
      )
      .all(botId) as unknown as BotThreadRow[];
    return rows.map(mapBotThreadRow);
  }

  getThreadHostArchivedAt(threadId: string): string | null {
    if (this.closed || !threadId.trim()) return null;
    const row = this.db
      .prepare(`SELECT host_archived_at FROM bot_threads WHERE thread_id = ?`)
      .get(threadId.trim()) as { host_archived_at: string | null } | undefined;
    return row?.host_archived_at ?? null;
  }

  getThreadHostArchivePending(threadId: string): boolean {
    if (this.closed || !threadId.trim()) return false;
    const row = this.db
      .prepare(`SELECT host_archive_pending FROM bot_threads WHERE thread_id = ?`)
      .get(threadId.trim()) as { host_archive_pending: number } | undefined;
    return row?.host_archive_pending === 1;
  }

  getThreadHostArchiveNextRetryAt(threadId: string): string | null {
    if (this.closed || !threadId.trim()) return null;
    const row = this.db
      .prepare(`SELECT host_archive_next_retry_at FROM bot_threads WHERE thread_id = ?`)
      .get(threadId.trim()) as { host_archive_next_retry_at: string | null } | undefined;
    return row?.host_archive_next_retry_at ?? null;
  }

  markThreadHostArchivePending(threadId: string): boolean {
    if (this.closed || !threadId.trim()) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_threads
         SET host_archive_pending = 1
         WHERE thread_id = ? AND archived_at IS NOT NULL AND host_archived_at IS NULL`,
      )
      .run(threadId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  setThreadHostArchiveNextRetryAt(threadId: string, nextRetryAt: string | null): boolean {
    if (this.closed || !threadId.trim()) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_threads
         SET host_archive_next_retry_at = ?
         WHERE thread_id = ? AND archived_at IS NOT NULL AND host_archived_at IS NULL`,
      )
      .run(nextRetryAt, threadId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  markThreadHostArchived(
    threadId: string,
    hostArchivedAt: string = new Date().toISOString(),
  ): boolean {
    if (this.closed || !threadId.trim()) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_threads
         SET host_archived_at = ?,
             host_archive_pending = 0,
             host_archive_next_retry_at = NULL,
             archived_reason = 'paseo_archived'
         WHERE thread_id = ? AND archived_at IS NOT NULL AND host_archived_at IS NULL`,
      )
      .run(hostArchivedAt, threadId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  listThreadsPendingHostArchive(options?: {
    limit?: number;
    cursor?: { archivedAt: string; threadId: string } | null;
    nowIso?: string;
  }): BotThreadSummary[] {
    if (this.closed) return [];
    const rawLimit = options?.limit ?? 25;
    const bounded = Math.max(1, Math.min(200, Math.floor(rawLimit)));
    const nowIso = options?.nowIso ?? new Date().toISOString();
    const cursor =
      options?.cursor && options.cursor.archivedAt && options.cursor.threadId
        ? options.cursor
        : null;
    const cursorSql = cursor ? `AND (archived_at > ? OR (archived_at = ? AND thread_id > ?))` : "";
    const params: Array<string | number> = [nowIso];
    if (cursor) {
      params.push(cursor.archivedAt, cursor.archivedAt, cursor.threadId);
    }
    params.push(bounded);
    const rows = this.db
      .prepare(
        `SELECT ${THREAD_SELECT_COLS}
         FROM bot_threads
         WHERE archived_at IS NOT NULL
           AND is_primary = 0
           AND pinned_at IS NULL
           AND host_archived_at IS NULL
           AND (archived_reason IN ('auto_stale', 'tasks_completed') OR host_archive_pending = 1)
           AND (host_archive_next_retry_at IS NULL OR host_archive_next_retry_at <= ?)
           ${cursorSql}
         ORDER BY archived_at ASC, thread_id ASC
         LIMIT ?`,
      )
      .all(...params) as unknown as BotThreadRow[];
    return rows.map(mapBotThreadRow);
  }

  hasRunningDispatchForThread(threadId: string): boolean {
    if (this.closed || !threadId.trim()) return false;
    const row = this.db
      .prepare(
        `SELECT 1 AS hit
         FROM bot_dispatches
         WHERE source_thread_id = ? AND status = 'running'
         LIMIT 1`,
      )
      .get(threadId.trim()) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  findHumanAutoArchiveCandidateThreads(
    botIds: readonly string[],
    options:
      | number
      | {
          limit?: number;
          cursor?: { lastActivityAt: string; threadId: string } | null;
        } = 200,
  ): BotThreadSummary[] {
    if (this.closed || botIds.length === 0) return [];
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const rawLimit = typeof options === "number" ? options : (options.limit ?? 200);
    const bounded = Math.max(1, Math.min(200, Math.floor(rawLimit)));
    const cursor =
      typeof options === "object" &&
      options !== null &&
      options.cursor &&
      options.cursor.lastActivityAt &&
      options.cursor.threadId
        ? options.cursor
        : null;
    const BATCH_SIZE = 400;
    const collected: BotThreadSummary[] = [];
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const cursorSql = cursor
        ? `AND (last_activity_at > ? OR (last_activity_at = ? AND thread_id > ?))`
        : "";
      const params: Array<string | number> = [...chunk];
      if (cursor) {
        params.push(cursor.lastActivityAt, cursor.lastActivityAt, cursor.threadId);
      }
      params.push(bounded);
      const rows = this.db
        .prepare(
          `SELECT ${THREAD_SELECT_COLS}
           FROM bot_threads
           WHERE bot_id IN (${placeholders})
             AND archived_at IS NULL
             AND is_primary = 0
             AND pinned_at IS NULL
             AND kind = 'human'
             AND (
               EXISTS (SELECT 1 FROM bot_tasks t WHERE t.source_thread_id = bot_threads.thread_id)
               OR EXISTS (SELECT 1 FROM bot_task_links l WHERE l.kind = 'thread' AND l.target_id = bot_threads.thread_id)
             )
             ${cursorSql}
           ORDER BY last_activity_at ASC, thread_id ASC
           LIMIT ?`,
        )
        .all(...params) as unknown as BotThreadRow[];
      for (const row of rows) {
        collected.push(mapBotThreadRow(row));
      }
    }
    collected.sort((a, b) => {
      if (a.lastActivityAt !== b.lastActivityAt) {
        return a.lastActivityAt < b.lastActivityAt ? -1 : 1;
      }
      if (a.threadId === b.threadId) return 0;
      return a.threadId < b.threadId ? -1 : 1;
    });
    return collected.slice(0, bounded);
  }

  private queryThreadTaskClosuresInner(
    threadIds: readonly string[],
  ): Map<string, ThreadTaskClosureRecord> {
    const out = new Map<string, ThreadTaskClosureRecord>();
    if (this.closed || threadIds.length === 0) return out;
    const uniqueThreads = Array.from(new Set(threadIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueThreads.length === 0) return out;

    const directTaskIdsByThread = new Map<string, Set<string>>();
    const allSeedTaskIds = new Set<string>();
    const BATCH_SIZE = 400;

    // SQL 1: Directly linked tasks via source_thread_id or bot_task_links(kind = 'thread').
    for (let i = 0; i < uniqueThreads.length; i += BATCH_SIZE) {
      const chunk = uniqueThreads.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const directRows = this.db
        .prepare(
          `SELECT DISTINCT source_thread_id AS thread_id, task_id
           FROM bot_tasks
           WHERE source_thread_id IN (${placeholders})
           UNION
           SELECT DISTINCT l.target_id AS thread_id, l.task_id
           FROM bot_task_links l
           WHERE l.kind = 'thread' AND l.target_id IN (${placeholders})`,
        )
        .all(...chunk, ...chunk) as Array<{ thread_id: string; task_id: string }>;
      for (const row of directRows) {
        const tid = typeof row.thread_id === "string" ? row.thread_id.trim() : "";
        const taskId = typeof row.task_id === "string" ? row.task_id.trim() : "";
        if (!tid || !taskId) continue;
        let set = directTaskIdsByThread.get(tid);
        if (!set) {
          set = new Set<string>();
          directTaskIdsByThread.set(tid, set);
        }
        set.add(taskId);
        allSeedTaskIds.add(taskId);
      }
    }

    if (allSeedTaskIds.size === 0) {
      return out;
    }

    // SQL 2: Recursive descendant expansion with UNION dedup (cycle-safe) and max depth = BOT_TASK_MAX_TREE_DEPTH.
    const taskById = new Map<string, BotTaskDbRow>();
    const seedIds = Array.from(allSeedTaskIds);
    for (let i = 0; i < seedIds.length; i += BATCH_SIZE) {
      const chunk = seedIds.slice(i, i + BATCH_SIZE);
      const valuesSql = chunk.map(() => "(?)").join(", ");
      const rows = this.db
        .prepare(
          `WITH RECURSIVE
             seed(task_id) AS (VALUES ${valuesSql}),
             tree(task_id, depth) AS (
               SELECT task_id, 0 FROM seed
               UNION
               SELECT c.task_id, tree.depth + 1
               FROM bot_tasks c
               INNER JOIN tree ON c.parent_task_id = tree.task_id
               WHERE tree.depth < ?
             )
           SELECT DISTINCT t.*
           FROM tree
           INNER JOIN bot_tasks t ON t.task_id = tree.task_id`,
        )
        .all(...chunk, BOT_TASK_MAX_TREE_DEPTH) as Record<string, unknown>[];
      for (const rawRow of rows) {
        const mapped = this.mapBotTaskRow(rawRow);
        taskById.set(mapped.taskId, mapped);
      }
    }

    const childrenByParentId = new Map<string, string[]>();
    for (const task of taskById.values()) {
      if (!task.parentTaskId) continue;
      let list = childrenByParentId.get(task.parentTaskId);
      if (!list) {
        list = [];
        childrenByParentId.set(task.parentTaskId, list);
      }
      list.push(task.taskId);
    }

    const MAX_VISITED = 2000;
    for (const threadId of uniqueThreads) {
      const directSet = directTaskIdsByThread.get(threadId);
      if (!directSet || directSet.size === 0) continue;

      const directTasks: BotTaskDbRow[] = [];
      const visited = new Set<string>();
      const queue: Array<{ taskId: string; depth: number }> = [];
      for (const seedId of directSet) {
        const directRow = taskById.get(seedId);
        if (!directRow) continue;
        directTasks.push(directRow);
        if (!visited.has(seedId) && visited.size < MAX_VISITED) {
          visited.add(seedId);
          queue.push({ taskId: seedId, depth: 0 });
        }
      }
      if (directTasks.length === 0) continue;

      let activeCount = 0;
      let terminalCount = 0;
      let lastTaskActivityAt: string | null = null;
      for (let idx = 0; idx < queue.length; idx += 1) {
        const item = queue[idx]!;
        const task = taskById.get(item.taskId);
        if (!task) continue;
        if (isBotTaskActiveStatus(task.status)) {
          activeCount += 1;
        } else if (isBotTaskTerminalStatus(task.status)) {
          terminalCount += 1;
        }
        const taskTs = pickLaterIsoTimestamp(task.completedAt, task.updatedAt);
        lastTaskActivityAt = pickLaterIsoTimestamp(lastTaskActivityAt, taskTs);

        if (item.depth >= BOT_TASK_MAX_TREE_DEPTH) continue;
        const children = childrenByParentId.get(item.taskId);
        if (!children) continue;
        for (const childId of children) {
          if (visited.has(childId) || visited.size >= MAX_VISITED) continue;
          visited.add(childId);
          queue.push({ taskId: childId, depth: item.depth + 1 });
        }
      }

      directTasks.sort((a, b) => {
        const aActive = isBotTaskActiveStatus(a.status) ? 0 : 1;
        const bActive = isBotTaskActiveStatus(b.status) ? 0 : 1;
        if (aActive !== bActive) return aActive - bActive;
        const updCmp = b.updatedAt.localeCompare(a.updatedAt);
        if (updCmp !== 0) return updCmp;
        return a.taskId.localeCompare(b.taskId);
      });

      const totalCount = activeCount + terminalCount;
      out.set(threadId, {
        threadId,
        totalCount,
        activeCount,
        terminalCount,
        allTasksTerminal: totalCount > 0 && activeCount === 0,
        lastTaskActivityAt,
        directTasks,
      });
    }

    return out;
  }

  queryThreadTaskClosures(threadIds: readonly string[]): Map<string, ThreadTaskClosureRecord> {
    return this.queryThreadTaskClosuresInner(threadIds);
  }

  findDirectTaskIdsByThreadId(threadId: string): string[] {
    if (this.closed || !threadId.trim()) return [];
    const cleanId = threadId.trim();
    const rows = this.db
      .prepare(
        `SELECT DISTINCT task_id
         FROM bot_tasks
         WHERE source_thread_id = ?
         UNION
         SELECT DISTINCT task_id
         FROM bot_task_links
         WHERE kind = 'thread' AND target_id = ?`,
      )
      .all(cleanId, cleanId) as Array<{ task_id?: unknown }>;
    const out: string[] = [];
    for (const row of rows) {
      if (typeof row.task_id === "string" && row.task_id.trim()) {
        out.push(row.task_id.trim());
      }
    }
    return out;
  }

  listThreadScopedTasks(threadId: string, maxDepth = BOT_TASK_MAX_TREE_DEPTH): BotTaskDbRow[] {
    if (this.closed) return [];
    const cleanThreadId = threadId.trim();
    if (!cleanThreadId) return [];

    const seedIdRows = this.db
      .prepare(
        `SELECT DISTINCT task_id
         FROM bot_tasks
         WHERE source_thread_id = ?
         UNION
         SELECT DISTINCT task_id
         FROM bot_task_links
         WHERE kind = 'thread' AND target_id = ?`,
      )
      .all(cleanThreadId, cleanThreadId) as Array<{ task_id?: unknown }>;

    const seedIdSet = new Set<string>();
    for (const row of seedIdRows) {
      const id = typeof row.task_id === "string" ? row.task_id.trim() : "";
      if (id) seedIdSet.add(id);
    }
    if (seedIdSet.size === 0) return [];

    const BATCH_SIZE = 400;
    const seedIds = Array.from(seedIdSet);
    const seedRows: BotTaskDbRow[] = [];
    for (let i = 0; i < seedIds.length; i += BATCH_SIZE) {
      const chunk = seedIds.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rawRows = this.db
        .prepare(`SELECT * FROM bot_tasks WHERE task_id IN (${placeholders})`)
        .all(...chunk) as Record<string, unknown>[];
      for (const rawRow of rawRows) {
        seedRows.push(this.mapBotTaskRow(rawRow));
      }
    }
    if (seedRows.length === 0) return [];

    const boundedDepth = Math.max(0, Math.floor(maxDepth));
    const MAX_VISITED = 2000;
    const collected = new Map<string, BotTaskDbRow>();

    const expandFromIds = (startIds: readonly string[]) => {
      for (let i = 0; i < startIds.length && collected.size < MAX_VISITED; i += BATCH_SIZE) {
        const chunk = startIds.slice(i, i + BATCH_SIZE);
        const valuesSql = chunk.map(() => "(?)").join(", ");
        const rawRows = this.db
          .prepare(
            `WITH RECURSIVE
               seed(task_id) AS (VALUES ${valuesSql}),
               tree(task_id, depth) AS (
                 SELECT t.task_id, 0
                 FROM seed
                 INNER JOIN bot_tasks t ON t.task_id = seed.task_id
                 UNION
                 SELECT c.task_id, tree.depth + 1
                 FROM bot_tasks c
                 INNER JOIN tree ON c.parent_task_id = tree.task_id
                 WHERE tree.depth < ?
               )
             SELECT DISTINCT t.*
             FROM tree
             INNER JOIN bot_tasks t ON t.task_id = tree.task_id
             LIMIT ?`,
          )
          .all(...chunk, boundedDepth, MAX_VISITED) as Record<string, unknown>[];
        for (const rawRow of rawRows) {
          const mapped = this.mapBotTaskRow(rawRow);
          if (!collected.has(mapped.taskId)) {
            if (collected.size >= MAX_VISITED) break;
            collected.set(mapped.taskId, mapped);
          }
        }
      }
    };

    // Pass 1: expand from deduplicated root_task_id values that actually exist in bot_tasks.
    const rootIds = Array.from(new Set(seedRows.map((r) => r.rootTaskId.trim()).filter(Boolean)));
    if (rootIds.length > 0) {
      expandFromIds(rootIds);
    }

    // Pass 2: fallback for seeds unreachable from root_task_id (e.g. corrupt/missing root or cycles).
    if (collected.size < MAX_VISITED) {
      const unvisitedSeedIds = seedRows.map((r) => r.taskId).filter((id) => !collected.has(id));
      if (unvisitedSeedIds.length > 0) {
        expandFromIds(unvisitedSeedIds);
      }
    }

    return Array.from(collected.values());
  }

  listAncestorTaskIds(taskId: string, maxDepth = BOT_TASK_MAX_TREE_DEPTH): string[] {
    if (this.closed || !taskId.trim()) return [];
    const ancestors: string[] = [];
    const visited = new Set<string>([taskId.trim()]);
    let currentId = this.getParentIdInner(taskId.trim());
    let depth = 0;
    while (currentId && depth < maxDepth) {
      if (visited.has(currentId)) break;
      visited.add(currentId);
      ancestors.push(currentId);
      depth += 1;
      currentId = this.getParentIdInner(currentId);
    }
    return ancestors;
  }

  hasActiveTaskInSubtree(taskId: string, maxDepth = BOT_TASK_MAX_TREE_DEPTH): boolean {
    if (this.closed) return false;
    const cleanId = taskId.trim();
    if (!cleanId) return false;
    const boundedDepth = Math.max(0, Math.floor(maxDepth));
    const row = this.db
      .prepare(
        `WITH RECURSIVE tree(task_id, depth) AS (
           SELECT task_id, 0
           FROM bot_tasks
           WHERE task_id = ?
           UNION
           SELECT c.task_id, tree.depth + 1
           FROM bot_tasks c
           INNER JOIN tree ON c.parent_task_id = tree.task_id
           WHERE tree.depth < ?
         )
         SELECT 1 AS hit
         FROM tree
         INNER JOIN bot_tasks t ON t.task_id = tree.task_id
         WHERE t.status IN ('pending', 'in_progress', 'waiting', 'blocked')
         LIMIT 1`,
      )
      .get(cleanId, boundedDepth) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  findThreadIdsLinkedToTasks(taskIds: readonly string[]): string[] {
    if (this.closed || taskIds.length === 0) return [];
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const out = new Set<string>();
    const BATCH_SIZE = 400;
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT DISTINCT source_thread_id AS thread_id
           FROM bot_tasks
           WHERE task_id IN (${placeholders}) AND source_thread_id IS NOT NULL
           UNION
           SELECT DISTINCT target_id AS thread_id
           FROM bot_task_links
           WHERE kind = 'thread' AND task_id IN (${placeholders})`,
        )
        .all(...chunk, ...chunk) as Array<{ thread_id: string }>;
      for (const row of rows) {
        if (typeof row.thread_id === "string" && row.thread_id.trim()) {
          out.add(row.thread_id.trim());
        }
      }
    }
    return Array.from(out);
  }

  archiveTaskCompletedThreadsBatch(params: {
    botId: string;
    candidates: ReadonlyArray<{
      threadId: string;
      expectedLastActivityAt: string;
      cooldownHours: number;
    }>;
    nowMs: number;
    activeRunSinceIso?: string;
    timestamp?: string;
  }): { archivedThreadIds: string[]; skippedThreadIds: string[] } {
    if (this.closed || params.candidates.length === 0) {
      return {
        archivedThreadIds: [],
        skippedThreadIds: params.candidates.map((c) => c.threadId),
      };
    }
    const timestamp = params.timestamp ?? new Date(params.nowMs).toISOString();
    const activeRunSinceIso =
      params.activeRunSinceIso?.trim() || new Date(params.nowMs - 24 * 60 * 60_000).toISOString();
    const seen = new Set<string>();
    const uniqueCandidates: Array<{
      threadId: string;
      expectedLastActivityAt: string;
      cooldownHours: number;
    }> = [];
    for (const c of params.candidates) {
      const id = c.threadId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      uniqueCandidates.push({
        threadId: id,
        expectedLastActivityAt: c.expectedLastActivityAt,
        cooldownHours: c.cooldownHours,
      });
    }
    if (uniqueCandidates.length === 0) {
      return { archivedThreadIds: [], skippedThreadIds: [] };
    }

    const archivedThreadIds: string[] = [];
    const skippedThreadIds: string[] = [];

    const lookupStmt = this.db.prepare(
      `SELECT thread_id, bot_id, agent_id, is_primary, pinned_at, archived_at, kind, last_activity_at
       FROM bot_threads
       WHERE thread_id = ?`,
    );
    const updateStmt = this.db.prepare(
      `UPDATE bot_threads
       SET archived_at = ?, archived_reason = 'tasks_completed', is_primary = 0
       WHERE thread_id = ?
         AND bot_id = ?
         AND archived_at IS NULL
         AND is_primary = 0
         AND pinned_at IS NULL
         AND kind = 'human'
         AND last_activity_at = ?`,
    );

    this.withImmediateTx(() => {
      // Re-query closures inside BEGIN IMMEDIATE to prevent TOCTOU races with concurrent task mutations.
      const closures = this.queryThreadTaskClosuresInner(uniqueCandidates.map((c) => c.threadId));
      for (const candidate of uniqueCandidates) {
        if (!Number.isFinite(candidate.cooldownHours) || candidate.cooldownHours <= 0) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const row = lookupStmt.get(candidate.threadId) as
          | {
              thread_id: string;
              bot_id: string;
              agent_id: string;
              is_primary: number;
              pinned_at: string | null;
              archived_at: string | null;
              kind: string | null;
              last_activity_at: string;
            }
          | undefined;
        if (
          !row ||
          row.bot_id !== params.botId ||
          row.archived_at !== null ||
          row.is_primary !== 0 ||
          row.pinned_at !== null ||
          (row.kind ?? "human") !== "human" ||
          row.last_activity_at !== candidate.expectedLastActivityAt
        ) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        if (
          this.hasRunningDispatchForThread(candidate.threadId) ||
          this.listActiveDelegationsByBotAgentId(row.agent_id).length > 0 ||
          this.listActiveDelegationsByCallerAgentId(row.agent_id).length > 0 ||
          this.hasActiveScheduleRunForThread(candidate.threadId, activeRunSinceIso) ||
          this.hasActiveScheduleRunForAgent(row.agent_id, activeRunSinceIso)
        ) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const closure = closures.get(candidate.threadId);
        if (!closure || closure.totalCount === 0 || closure.activeCount > 0) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        // Recompute cooldownBaseAt and verify cooldown deadline inside the same transaction.
        const cooldownBaseAt = pickLaterIsoTimestamp(
          closure.lastTaskActivityAt,
          row.last_activity_at,
        );
        if (!isThreadTaskCooldownElapsed(cooldownBaseAt, candidate.cooldownHours, params.nowMs)) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const res = updateStmt.run(
          timestamp,
          candidate.threadId,
          params.botId,
          candidate.expectedLastActivityAt,
        );
        if (Number(res.changes ?? 0) > 0) {
          archivedThreadIds.push(candidate.threadId);
        } else {
          skippedThreadIds.push(candidate.threadId);
        }
      }
    });

    return { archivedThreadIds, skippedThreadIds };
  }

  archiveStaleScheduleThreadsBatch(params: {
    botId: string;
    candidates: ReadonlyArray<{
      threadId: string;
      expectedLastActivityAt: string;
    }>;
    cutoffMs: number;
    nowMs: number;
    activeRunSinceIso?: string;
    timestamp?: string;
  }): { archivedThreadIds: string[]; skippedThreadIds: string[] } {
    if (this.closed || params.candidates.length === 0) {
      return {
        archivedThreadIds: [],
        skippedThreadIds: params.candidates.map((c) => c.threadId),
      };
    }
    const timestamp = params.timestamp ?? new Date(params.nowMs).toISOString();
    const activeRunSinceIso =
      params.activeRunSinceIso?.trim() || new Date(params.nowMs - 24 * 60 * 60_000).toISOString();
    const seen = new Set<string>();
    const uniqueCandidates: Array<{
      threadId: string;
      expectedLastActivityAt: string;
    }> = [];
    for (const c of params.candidates) {
      const id = c.threadId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      uniqueCandidates.push({
        threadId: id,
        expectedLastActivityAt: c.expectedLastActivityAt,
      });
    }
    if (uniqueCandidates.length === 0) {
      return { archivedThreadIds: [], skippedThreadIds: [] };
    }

    const archivedThreadIds: string[] = [];
    const skippedThreadIds: string[] = [];

    const lookupStmt = this.db.prepare(
      `SELECT thread_id, bot_id, agent_id, is_primary, pinned_at, archived_at, kind, last_activity_at
       FROM bot_threads
       WHERE thread_id = ?`,
    );
    const updateStmt = this.db.prepare(
      `UPDATE bot_threads
       SET archived_at = ?, archived_reason = 'auto_stale', is_primary = 0
       WHERE thread_id = ?
         AND bot_id = ?
         AND archived_at IS NULL
         AND is_primary = 0
         AND pinned_at IS NULL
         AND kind = 'schedule'
         AND last_activity_at = ?`,
    );

    this.withImmediateTx(() => {
      for (const candidate of uniqueCandidates) {
        if (!Number.isFinite(params.cutoffMs)) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const row = lookupStmt.get(candidate.threadId) as
          | {
              thread_id: string;
              bot_id: string;
              agent_id: string;
              is_primary: number;
              pinned_at: string | null;
              archived_at: string | null;
              kind: string | null;
              last_activity_at: string;
            }
          | undefined;
        if (
          !row ||
          row.bot_id !== params.botId ||
          row.archived_at !== null ||
          row.is_primary !== 0 ||
          row.pinned_at !== null ||
          (row.kind ?? "human") !== "schedule" ||
          row.last_activity_at !== candidate.expectedLastActivityAt
        ) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        if (
          this.hasRunningDispatchForThread(candidate.threadId) ||
          this.listActiveDelegationsByBotAgentId(row.agent_id).length > 0 ||
          this.listActiveDelegationsByCallerAgentId(row.agent_id).length > 0 ||
          this.hasActiveScheduleRunForThread(candidate.threadId, activeRunSinceIso) ||
          this.hasActiveScheduleRunForAgent(row.agent_id, activeRunSinceIso)
        ) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const activityMs = Date.parse(row.last_activity_at);
        if (!Number.isFinite(activityMs) || activityMs >= params.cutoffMs) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const res = updateStmt.run(
          timestamp,
          candidate.threadId,
          params.botId,
          candidate.expectedLastActivityAt,
        );
        if (Number(res.changes ?? 0) > 0) {
          archivedThreadIds.push(candidate.threadId);
        } else {
          skippedThreadIds.push(candidate.threadId);
        }
      }
    });

    return { archivedThreadIds, skippedThreadIds };
  }

  archiveStaleDelegationThreadsBatch(params: {
    botId: string;
    candidates: ReadonlyArray<{
      threadId: string;
      expectedDelegationSettledAt: string;
      expectedLastActivityAt: string;
      cooldownHours: number;
    }>;
    nowMs: number;
    timestamp?: string;
  }): { archivedThreadIds: string[]; skippedThreadIds: string[] } {
    if (this.closed || params.candidates.length === 0) {
      return {
        archivedThreadIds: [],
        skippedThreadIds: params.candidates.map((c) => c.threadId),
      };
    }
    const timestamp = params.timestamp ?? new Date(params.nowMs).toISOString();
    const seen = new Set<string>();
    const uniqueCandidates: Array<{
      threadId: string;
      expectedDelegationSettledAt: string;
      expectedLastActivityAt: string;
      cooldownHours: number;
    }> = [];
    for (const c of params.candidates) {
      const id = c.threadId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      uniqueCandidates.push({
        threadId: id,
        expectedDelegationSettledAt: c.expectedDelegationSettledAt,
        expectedLastActivityAt: c.expectedLastActivityAt,
        cooldownHours: c.cooldownHours,
      });
    }
    if (uniqueCandidates.length === 0) {
      return { archivedThreadIds: [], skippedThreadIds: [] };
    }

    const archivedThreadIds: string[] = [];
    const skippedThreadIds: string[] = [];

    const lookupStmt = this.db.prepare(
      `SELECT thread_id, bot_id, agent_id, is_primary, pinned_at, archived_at, kind, delegation_settled_at, last_activity_at
       FROM bot_threads
       WHERE thread_id = ?`,
    );
    const updateStmt = this.db.prepare(
      `UPDATE bot_threads
       SET archived_at = ?, archived_reason = 'auto_stale', is_primary = 0
       WHERE thread_id = ?
         AND bot_id = ?
         AND archived_at IS NULL
         AND is_primary = 0
         AND pinned_at IS NULL
         AND kind = 'delegation'
         AND delegation_settled_at = ?
         AND last_activity_at = ?`,
    );

    this.withImmediateTx(() => {
      const closures = this.queryThreadTaskClosuresInner(uniqueCandidates.map((c) => c.threadId));
      for (const candidate of uniqueCandidates) {
        if (!Number.isFinite(candidate.cooldownHours) || candidate.cooldownHours <= 0) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const row = lookupStmt.get(candidate.threadId) as
          | {
              thread_id: string;
              bot_id: string;
              agent_id: string;
              is_primary: number;
              pinned_at: string | null;
              archived_at: string | null;
              kind: string | null;
              delegation_settled_at: string | null;
              last_activity_at: string;
            }
          | undefined;
        if (
          !row ||
          row.bot_id !== params.botId ||
          row.archived_at !== null ||
          row.is_primary !== 0 ||
          row.pinned_at !== null ||
          (row.kind ?? "human") !== "delegation" ||
          row.delegation_settled_at !== candidate.expectedDelegationSettledAt ||
          row.last_activity_at !== candidate.expectedLastActivityAt
        ) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        if (
          this.hasRunningDispatchForThread(candidate.threadId) ||
          this.listActiveDelegationsByBotAgentId(row.agent_id).length > 0 ||
          this.listActiveDelegationsByCallerAgentId(row.agent_id).length > 0
        ) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const closure = closures.get(candidate.threadId);
        if (closure && closure.totalCount > 0 && closure.activeCount > 0) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const threadBase = pickLaterIsoTimestamp(row.delegation_settled_at, row.last_activity_at);
        const cooldownBaseAt =
          closure && closure.totalCount > 0
            ? pickLaterIsoTimestamp(threadBase, closure.lastTaskActivityAt)
            : threadBase;
        if (!isThreadTaskCooldownElapsed(cooldownBaseAt, candidate.cooldownHours, params.nowMs)) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const res = updateStmt.run(
          timestamp,
          candidate.threadId,
          params.botId,
          candidate.expectedDelegationSettledAt,
          candidate.expectedLastActivityAt,
        );
        if (Number(res.changes ?? 0) > 0) {
          archivedThreadIds.push(candidate.threadId);
        } else {
          skippedThreadIds.push(candidate.threadId);
        }
      }
    });

    return { archivedThreadIds, skippedThreadIds };
  }

  reopenSoftArchivedThread(
    threadId: string,
    options: {
      allowedReasons: readonly BotThreadArchivedReason[];
      timestamp?: string;
    },
  ): { reopened: boolean; thread: BotThreadSummary | null } {
    if (this.closed || !threadId.trim()) {
      return { reopened: false, thread: null };
    }
    const cleanId = threadId.trim();
    const safeReasons = Array.from(
      new Set(options.allowedReasons.filter((reason) => reason !== "paseo_archived")),
    );
    if (safeReasons.length === 0) {
      return { reopened: false, thread: this.getThread(cleanId) };
    }
    const timestamp = options.timestamp ?? new Date().toISOString();
    const placeholders = safeReasons.map(() => "?").join(", ");

    return this.withImmediateTx(() => {
      const updateRes = this.db
        .prepare(
          `UPDATE bot_threads
           SET archived_at = NULL,
               archived_reason = NULL,
               delegation_settled_at = NULL,
               host_archived_at = NULL,
               host_archive_pending = 0,
               host_archive_next_retry_at = NULL,
               last_activity_at = ?
           WHERE thread_id = ?
             AND archived_at IS NOT NULL
             AND archived_reason IN (${placeholders})`,
        )
        .run(timestamp, cleanId, ...safeReasons);

      if (Number(updateRes.changes ?? 0) === 0) {
        return { reopened: false, thread: this.getThread(cleanId) };
      }

      const restoredRow = this.db
        .prepare(`SELECT ${THREAD_SELECT_COLS} FROM bot_threads WHERE thread_id = ?`)
        .get(cleanId) as BotThreadRow | undefined;
      if (!restoredRow) {
        return { reopened: false, thread: null };
      }
      return {
        reopened: true,
        thread: mapBotThreadRow(restoredRow),
      };
    });
  }

  deleteBotData(
    botId: string,
    snapshot?: Pick<
      BotDefinition,
      "id" | "name" | "shortName" | "scope" | "ownerMemberId" | "teamSlug" | "maintainerMemberIds"
    > | null,
  ): { settledDelegations: SettledStaleDelegationEntry[] } {
    if (this.closed) return { settledDelegations: [] };
    const nowIso = new Date().toISOString();
    const settledDelegations: SettledStaleDelegationEntry[] = [];
    this.withImmediateTx(() => {
      if (snapshot) {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO bot_tombstones (
               bot_id, name, short_name, scope, owner_member_id, team_slug,
               maintainer_member_ids_json, deleted_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            snapshot.id,
            snapshot.name,
            snapshot.shortName ?? null,
            snapshot.scope,
            snapshot.ownerMemberId,
            snapshot.teamSlug ?? null,
            JSON.stringify(snapshot.maintainerMemberIds ?? []),
            nowIso,
          );
      }
      // Soft-cancel open tasks owned by the deleted bot so cross-bot trees & history remain intact.
      const openOwnedRows = this.db
        .prepare(
          `SELECT task_id, status
           FROM bot_tasks
           WHERE owner_bot_id = ?
             AND status IN ('pending', 'in_progress', 'waiting', 'blocked')`,
        )
        .all(botId) as Array<{ task_id: string; status: string }>;
      if (openOwnedRows.length > 0) {
        this.db
          .prepare(
            `UPDATE bot_tasks
             SET status = 'cancelled',
                 blocked_reason = 'Owner bot deleted',
                 completed_at = COALESCE(completed_at, ?),
                 updated_at = ?
             WHERE owner_bot_id = ?
               AND status IN ('pending', 'in_progress', 'waiting', 'blocked')`,
          )
          .run(nowIso, nowIso, botId);
        const insertEvt = this.db.prepare(
          `INSERT INTO bot_task_events (
             event_id, task_id, event_kind, actor_kind, actor_id,
             from_status, to_status, from_bot_id, to_bot_id, summary, detail_json, created_at
           ) VALUES (?, ?, 'status_changed', 'system', ?, ?, 'cancelled', ?, ?, 'Owner bot deleted; task soft-cancelled', NULL, ?)`,
        );
        for (const row of openOwnedRows) {
          insertEvt.run(
            `tev_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
            row.task_id,
            `bot:${botId}`,
            row.status,
            botId,
            botId,
            nowIso,
          );
          const entries = this.settleStaleNeedsInputDelegationsForTaskInner(row.task_id, {
            actorKind: "system",
            actorId: `bot:${botId}`,
            nowIso,
          });
          if (entries.length > 0) {
            settledDelegations.push(...entries);
          }
        }
      }
      this.db
        .prepare(
          `DELETE FROM bot_thread_reads
           WHERE thread_id IN (SELECT thread_id FROM bot_threads WHERE bot_id = ?)`,
        )
        .run(botId);
      this.db.prepare(`DELETE FROM bot_threads WHERE bot_id = ?`).run(botId);
      this.db.prepare(`DELETE FROM bot_memory_docs WHERE bot_id = ?`).run(botId);
      this.db.prepare(`DELETE FROM bot_trigger_runs WHERE bot_id = ?`).run(botId);
      this.db.prepare(`DELETE FROM bot_evolution_proposals WHERE bot_id = ?`).run(botId);
      this.db.prepare(`DELETE FROM bot_delegations WHERE bot_id = ?`).run(botId);
      this.db.prepare(`DELETE FROM bot_dispatches WHERE source_bot_id = ?`).run(botId);
      if (this.ftsEnabled) {
        this.db.prepare(`DELETE FROM bot_memory_fts WHERE bot_id = ?`).run(botId);
      }
    });
    this.bumpTaskWriteGen();
    return { settledDelegations };
  }

  private mapBotDispatchRow(row: Record<string, unknown>): BotDispatchRecord {
    const actionRaw = String(row.action ?? "send");
    const statusRaw = String(row.status ?? "running");
    const status: BotDispatchStatus =
      statusRaw === "completed" ||
      statusRaw === "failed" ||
      statusRaw === "aborted" ||
      statusRaw === "closed"
        ? statusRaw
        : "running";
    const rawRetryability = row.callback_retryability;
    const callbackRetryability: BotDelegationCallbackRetryability | null =
      rawRetryability === "permanent" || rawRetryability === "retryable" ? rawRetryability : null;
    return {
      dispatchId: String(row.dispatch_id ?? ""),
      sourceBotId: String(row.source_bot_id ?? ""),
      sourceThreadId: typeof row.source_thread_id === "string" ? row.source_thread_id : null,
      targetAgentId: String(row.target_agent_id ?? ""),
      workspaceId: typeof row.workspace_id === "string" ? row.workspace_id : null,
      targetServerId:
        typeof row.target_server_id === "string" && row.target_server_id.trim()
          ? row.target_server_id.trim()
          : null,
      originServerId:
        typeof row.origin_server_id === "string" && row.origin_server_id.trim()
          ? row.origin_server_id.trim()
          : null,
      action: actionRaw === "create" ? "create" : "send",
      status,
      notifyOnComplete: Number(row.notify_on_complete ?? 1) === 1,
      callbackDelivered: Number(row.callback_delivered ?? 0) === 1,
      callbackDeliveredAt:
        typeof row.callback_delivered_at === "string" ? row.callback_delivered_at : null,
      callbackAttempts: Number(row.callback_attempts ?? 0) || 0,
      callbackLastError:
        typeof row.callback_last_error === "string" ? row.callback_last_error : null,
      callbackRetryability,
      callbackNextRetryAt:
        typeof row.callback_next_retry_at === "string" ? row.callback_next_retry_at : null,
      promptPreview: typeof row.prompt_preview === "string" ? row.prompt_preview : "",
      resultSummary: typeof row.result_summary === "string" ? row.result_summary : null,
      taskId: typeof row.task_id === "string" && row.task_id.trim() ? row.task_id.trim() : null,
      turnId: typeof row.turn_id === "string" && row.turn_id.trim() ? row.turn_id.trim() : null,
      queuedBehindTurnId:
        typeof row.queued_behind_turn_id === "string" && row.queued_behind_turn_id.trim()
          ? row.queued_behind_turn_id.trim()
          : null,
      recipeId:
        typeof row.recipe_id === "string" && row.recipe_id.trim() ? row.recipe_id.trim() : null,
      recipeVersion:
        typeof row.recipe_version === "string" && row.recipe_version.trim()
          ? row.recipe_version.trim()
          : null,
      recipeDigest:
        typeof row.recipe_digest === "string" && row.recipe_digest.trim()
          ? row.recipe_digest.trim()
          : null,
      modelTier:
        typeof row.model_tier === "string" && row.model_tier.trim() ? row.model_tier.trim() : null,
      reviewScore:
        typeof row.review_score === "number" &&
        Number.isInteger(row.review_score) &&
        row.review_score >= 0 &&
        row.review_score <= 100
          ? row.review_score
          : null,
      reviewOutcome: isRecipeReviewOutcome(row.review_outcome) ? row.review_outcome : null,
      missTags: parseMissTagsFromStorage(row.miss_tags_json),
      hubReportedAt:
        typeof row.hub_reported_at === "string" && row.hub_reported_at.trim()
          ? row.hub_reported_at.trim()
          : null,
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
      completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
    };
  }

  createBotDispatch(input: {
    dispatchId?: string;
    sourceBotId: string;
    sourceThreadId?: string | null;
    targetAgentId: string;
    workspaceId?: string | null;
    targetServerId?: string | null;
    originServerId?: string | null;
    action: "send" | "create";
    notifyOnComplete?: boolean;
    promptPreview?: string;
    taskId?: string | null;
    turnId?: string | null;
    queuedBehindTurnId?: string | null;
    recipeId?: string | null;
    recipeVersion?: string | null;
    recipeDigest?: string | null;
    modelTier?: string | null;
    createdAt?: string;
  }): BotDispatchRecord {
    const nowIso = input.createdAt?.trim() || new Date().toISOString();
    const dispatchId =
      input.dispatchId?.trim() ||
      `dsp_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const taskId = input.taskId?.trim() || null;
    const turnId = input.turnId?.trim() || null;
    const queuedBehindTurnId = input.queuedBehindTurnId?.trim() || null;
    const recipeId = normalizeRecipeIdForStorage(input.recipeId);
    const isAdhocRecipe = recipeId !== null && recipeId.toLowerCase().startsWith("adhoc:");
    const recipeVersion =
      recipeId !== null && !isAdhocRecipe
        ? normalizeRecipeVersionForStorage(input.recipeVersion)
        : null;
    const recipeDigest =
      recipeId !== null && !isAdhocRecipe
        ? normalizeRecipeDigestForStorage(input.recipeDigest)
        : null;
    const modelTier = normalizeModelTierForStorage(input.modelTier);
    const record: BotDispatchRecord = {
      dispatchId,
      sourceBotId: input.sourceBotId,
      sourceThreadId: input.sourceThreadId?.trim() || null,
      targetAgentId: input.targetAgentId,
      workspaceId: input.workspaceId?.trim() || null,
      targetServerId: input.targetServerId?.trim() || null,
      originServerId: input.originServerId?.trim() || null,
      action: input.action,
      status: "running",
      notifyOnComplete: input.notifyOnComplete !== false,
      callbackDelivered: false,
      callbackDeliveredAt: null,
      callbackAttempts: 0,
      callbackLastError: null,
      callbackRetryability: null,
      callbackNextRetryAt: null,
      promptPreview: (input.promptPreview ?? "").trim().slice(0, 240),
      resultSummary: null,
      taskId,
      turnId,
      queuedBehindTurnId,
      recipeId,
      recipeVersion,
      recipeDigest,
      modelTier,
      reviewScore: null,
      reviewOutcome: null,
      missTags: null,
      hubReportedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
    };
    if (this.closed) {
      return record;
    }
    this.db
      .prepare(
        `INSERT INTO bot_dispatches (
           dispatch_id, source_bot_id, source_thread_id, target_agent_id,
           workspace_id, target_server_id, origin_server_id, action, status, notify_on_complete, callback_delivered,
           prompt_preview, result_summary, task_id, turn_id, queued_behind_turn_id,
           recipe_id, recipe_version, recipe_digest, model_tier,
           created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        record.dispatchId,
        record.sourceBotId,
        record.sourceThreadId,
        record.targetAgentId,
        record.workspaceId,
        record.targetServerId,
        record.originServerId,
        record.action,
        record.status,
        record.notifyOnComplete ? 1 : 0,
        record.promptPreview,
        record.taskId,
        record.turnId,
        record.queuedBehindTurnId,
        record.recipeId,
        record.recipeVersion,
        record.recipeDigest,
        record.modelTier,
        record.createdAt,
        record.updatedAt,
      );
    this.bumpTaskWriteGen();
    return this.getBotDispatch(record.dispatchId) ?? record;
  }

  setBotDispatchTaskId(dispatchId: string, taskId: string | null): void {
    if (this.closed || !dispatchId.trim()) return;
    this.db
      .prepare(`UPDATE bot_dispatches SET task_id = ?, updated_at = ? WHERE dispatch_id = ?`)
      .run(taskId?.trim() || null, new Date().toISOString(), dispatchId.trim());
    this.bumpTaskWriteGen();
  }

  listDispatchesByTargetAgentId(targetAgentId: string, limit = 10): BotDispatchRecord[] {
    if (this.closed || !targetAgentId.trim()) return [];
    const bounded = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_dispatches
         WHERE target_agent_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(targetAgentId.trim(), bounded) as Record<string, unknown>[];
    return rows.map((row) => this.mapBotDispatchRow(row));
  }

  listDistinctDispatchTaskIdsByTargetAgentId(targetAgentId: string, limit = 100): string[] {
    if (this.closed || !targetAgentId.trim()) return [];
    const safeLimit = Number.isFinite(limit) ? limit : 100;
    const bounded = Math.max(1, Math.min(200, Math.floor(safeLimit)));
    const rows = this.db
      .prepare(
        `SELECT task_id
         FROM bot_dispatches
         WHERE target_agent_id = ?
           AND task_id IS NOT NULL
           AND task_id != ''
         GROUP BY task_id
         ORDER BY MAX(created_at) DESC, MAX(rowid) DESC
         LIMIT ?`,
      )
      .all(targetAgentId.trim(), bounded) as Array<{ task_id: unknown }>;
    const out: string[] = [];
    for (const row of rows) {
      if (typeof row.task_id === "string" && row.task_id.trim()) {
        out.push(row.task_id.trim());
      }
    }
    return out;
  }

  listLatestDispatchesByTargetAgentIds(
    targetAgentIds: readonly string[],
  ): Map<string, BotDispatchRecord> {
    const out = new Map<string, BotDispatchRecord>();
    if (this.closed || targetAgentIds.length === 0) return out;
    const unique = Array.from(new Set(targetAgentIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT *, ROW_NUMBER() OVER (PARTITION BY target_agent_id ORDER BY created_at DESC, rowid DESC) AS __rn
             FROM bot_dispatches
             WHERE target_agent_id IN (${placeholders})
           ) WHERE __rn = 1`,
        )
        .all(...chunk) as Record<string, unknown>[];
      for (const row of rows) {
        const mapped = this.mapBotDispatchRow(row);
        if (!out.has(mapped.targetAgentId)) {
          out.set(mapped.targetAgentId, mapped);
        }
      }
    }
    return out;
  }

  getBotDispatch(dispatchId: string): BotDispatchRecord | null {
    if (this.closed || !dispatchId.trim()) return null;
    const row = this.db
      .prepare(`SELECT * FROM bot_dispatches WHERE dispatch_id = ?`)
      .get(dispatchId.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapBotDispatchRow(row) : null;
  }

  getBotDispatchesByIds(dispatchIds: readonly string[]): Map<string, BotDispatchRecord> {
    const out = new Map<string, BotDispatchRecord>();
    if (this.closed || dispatchIds.length === 0) return out;
    const unique = Array.from(new Set(dispatchIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT * FROM bot_dispatches WHERE dispatch_id IN (${placeholders})`)
        .all(...chunk) as Record<string, unknown>[];
      for (const row of rows) {
        const mapped = this.mapBotDispatchRow(row);
        out.set(mapped.dispatchId, mapped);
      }
    }
    return out;
  }

  listActiveDispatchesByTargetAgentId(targetAgentId: string): BotDispatchRecord[] {
    if (this.closed || !targetAgentId.trim()) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_dispatches
         WHERE target_agent_id = ? AND status = 'running'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(targetAgentId.trim()) as Record<string, unknown>[];
    return rows.map((row) => this.mapBotDispatchRow(row));
  }

  listAllRunningDispatches(limit = 200): BotDispatchRecord[] {
    if (this.closed) return [];
    const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 200;
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_dispatches
         WHERE status = 'running'
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(bounded) as Record<string, unknown>[];
    return rows.map((row) => this.mapBotDispatchRow(row));
  }

  listRunningRemoteDispatches(limit = 200): BotDispatchRecord[] {
    if (this.closed) return [];
    const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 200;
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_dispatches
         WHERE target_server_id IS NOT NULL AND status = 'running'
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(bounded) as Record<string, unknown>[];
    return rows.map((row) => this.mapBotDispatchRow(row));
  }

  listUndeliveredTerminalDispatches(options?: {
    maxAttempts?: number;
    limit?: number;
  }): BotDispatchRecord[] {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 100)));
    if (options?.maxAttempts !== undefined) {
      const rows = this.db
        .prepare(
          `SELECT * FROM bot_dispatches
           WHERE status IN ('completed', 'failed', 'aborted', 'closed')
             AND notify_on_complete = 1
             AND callback_delivered = 0
             AND callback_attempts < ?
             AND COALESCE(callback_retryability, '') != 'permanent'
           ORDER BY COALESCE(callback_next_retry_at, updated_at) ASC, updated_at ASC, rowid ASC
           LIMIT ?`,
        )
        .all(Math.max(1, Math.floor(options.maxAttempts)), bounded) as Record<string, unknown>[];
      return rows.map((row) => this.mapBotDispatchRow(row));
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_dispatches
         WHERE status IN ('completed', 'failed', 'aborted', 'closed')
           AND notify_on_complete = 1
           AND callback_delivered = 0
           AND COALESCE(callback_retryability, '') != 'permanent'
         ORDER BY updated_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(bounded) as Record<string, unknown>[];
    return rows.map((row) => this.mapBotDispatchRow(row));
  }

  bindNextActiveDispatchToTurn(targetAgentId: string, turnId: string): BotDispatchRecord | null {
    const cleanAgentId = targetAgentId.trim();
    const cleanTurnId = turnId.trim();
    if (this.closed || !cleanAgentId || !cleanTurnId) return null;
    return this.withImmediateTx(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM bot_dispatches
           WHERE target_agent_id = ? AND status = 'running' AND turn_id = ?
           ORDER BY created_at ASC, rowid ASC
           LIMIT 1`,
        )
        .get(cleanAgentId, cleanTurnId) as Record<string, unknown> | undefined;
      if (existing) {
        return this.mapBotDispatchRow(existing);
      }
      const next = this.db
        .prepare(
          `SELECT dispatch_id FROM bot_dispatches
           WHERE target_agent_id = ?
             AND status = 'running'
             AND turn_id IS NULL
             AND (queued_behind_turn_id IS NULL OR queued_behind_turn_id != ?)
           ORDER BY created_at ASC, rowid ASC
           LIMIT 1`,
        )
        .get(cleanAgentId, cleanTurnId) as { dispatch_id: string } | undefined;
      if (!next?.dispatch_id) {
        return null;
      }
      const updatedAt = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE bot_dispatches
           SET turn_id = ?, updated_at = ?
           WHERE dispatch_id = ? AND status = 'running' AND turn_id IS NULL`,
        )
        .run(cleanTurnId, updatedAt, next.dispatch_id);
      this.bumpTaskWriteGen();
      return this.getBotDispatch(next.dispatch_id);
    });
  }

  listRunningDispatchesBySourceThreadId(
    threadId: string,
    options?: { notifyOnCompleteOnly?: boolean },
  ): BotDispatchRecord[] {
    if (this.closed || !threadId.trim()) return [];
    const rows = options?.notifyOnCompleteOnly
      ? (this.db
          .prepare(
            `SELECT * FROM bot_dispatches
             WHERE source_thread_id = ? AND status = 'running' AND notify_on_complete = 1
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(threadId.trim()) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM bot_dispatches
             WHERE source_thread_id = ? AND status = 'running'
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(threadId.trim()) as Record<string, unknown>[]);
    return rows.map((row) => this.mapBotDispatchRow(row));
  }

  updateBotDispatchStatus(
    dispatchId: string,
    patch: {
      status?: BotDispatchStatus;
      resultSummary?: string | null;
      updatedAt?: string;
      completedAt?: string | null;
    },
  ): BotDispatchRecord | null {
    if (this.closed || !dispatchId.trim()) return null;
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.resultSummary !== undefined) {
      sets.push("result_summary = ?");
      args.push(settleResultText(patch.resultSummary, { surface: "dispatchRecordSummary" }));
    }
    if (patch.completedAt !== undefined) {
      sets.push("completed_at = ?");
      args.push(patch.completedAt);
    }
    const updatedAt = patch.updatedAt?.trim() || new Date().toISOString();
    sets.push("updated_at = ?");
    args.push(updatedAt);
    args.push(dispatchId.trim());
    this.db
      .prepare(`UPDATE bot_dispatches SET ${sets.join(", ")} WHERE dispatch_id = ?`)
      .run(...args);
    this.bumpTaskWriteGen();
    return this.getBotDispatch(dispatchId);
  }

  /**
   * Finds the exact `dispatch_id` bound to `(targetAgentId, turnId)`.
   * Never guesses by timestamp window.
   */
  findDispatchIdForAgentTurn(targetAgentId: string, turnId: string | null): string | null {
    const cleanAgentId = targetAgentId.trim();
    const cleanTurnId = turnId?.trim() || "";
    if (this.closed || !cleanAgentId || !cleanTurnId) return null;
    const row = this.db
      .prepare(
        `SELECT dispatch_id FROM bot_dispatches
         WHERE target_agent_id = ? AND turn_id = ?
         ORDER BY (status = 'running') DESC, created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(cleanAgentId, cleanTurnId) as { dispatch_id?: string } | undefined;
    return typeof row?.dispatch_id === "string" && row.dispatch_id.trim()
      ? row.dispatch_id.trim()
      : null;
  }

  /**
   * Strict fallback for `action='create'` first-turn race: binds `turnId` only when
   * there is exactly one running unbound `create` dispatch for `targetAgentId`.
   * Never guesses by timestamp window.
   */
  bindUniqueUnboundCreateDispatchToTurn(targetAgentId: string, turnId: string): string | null {
    const cleanAgentId = targetAgentId.trim();
    const cleanTurnId = turnId.trim();
    if (this.closed || !cleanAgentId || !cleanTurnId) return null;
    return this.withImmediateTx(() => {
      const rows = this.db
        .prepare(
          `SELECT dispatch_id FROM bot_dispatches
           WHERE target_agent_id = ?
             AND status = 'running'
             AND action = 'create'
             AND turn_id IS NULL
           LIMIT 2`,
        )
        .all(cleanAgentId) as Array<{ dispatch_id?: unknown }>;
      if (rows.length !== 1) {
        return null;
      }
      const dispatchId = typeof rows[0]?.dispatch_id === "string" ? rows[0].dispatch_id.trim() : "";
      if (!dispatchId) {
        return null;
      }
      const updatedAt = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE bot_dispatches
           SET turn_id = ?, updated_at = ?
           WHERE dispatch_id = ?
             AND status = 'running'
             AND action = 'create'
             AND turn_id IS NULL`,
        )
        .run(cleanTurnId, updatedAt, dispatchId);
      if (Number(res.changes ?? 0) !== 1) {
        return null;
      }
      this.bumpTaskWriteGen();
      return dispatchId;
    });
  }

  /**
   * Validates and persists a structured recipe review score on a `bot_dispatches` row.
   * Refuses mismatched attribution when `recipe_id` or `recipe_version` is already recorded.
   */
  recordDispatchScore(
    dispatchId: string,
    input: RecordDispatchScoreInput,
  ): RecordDispatchScoreResult {
    if (this.closed) {
      return { ok: false, errorCode: "store_closed", message: "BotMemoryStore is closed." };
    }
    const cleanDispatchId = dispatchId.trim();
    if (!cleanDispatchId) {
      return {
        ok: false,
        errorCode: "dispatch_not_found",
        message: "dispatchId is required.",
      };
    }
    if (!isRecipeReviewOutcome(input.reviewOutcome)) {
      return {
        ok: false,
        errorCode: "invalid_outcome",
        message: "reviewOutcome must be 'pass', 'rework', or 'fail'.",
      };
    }
    if (
      typeof input.reviewScore !== "number" ||
      !Number.isInteger(input.reviewScore) ||
      input.reviewScore < 0 ||
      input.reviewScore > 100
    ) {
      return {
        ok: false,
        errorCode: "invalid_score",
        message: "reviewScore must be an integer between 0 and 100.",
      };
    }
    let incomingRecipeId: string | null = null;
    if (input.recipeId !== undefined && input.recipeId !== null) {
      incomingRecipeId = normalizeRecipeIdForStorage(input.recipeId);
      if (!incomingRecipeId) {
        return {
          ok: false,
          errorCode: "invalid_recipe_ref",
          message: "Invalid recipeId for dispatch score.",
        };
      }
    }
    const isIncomingAdhoc =
      incomingRecipeId !== null && incomingRecipeId.toLowerCase().startsWith("adhoc:");
    const hasRawVersion =
      input.recipeVersion !== undefined &&
      input.recipeVersion !== null &&
      String(input.recipeVersion).trim() !== "";
    let incomingVersion: string | null = null;
    if (hasRawVersion) {
      if (isIncomingAdhoc) {
        return {
          ok: false,
          errorCode: "invalid_recipe_ref",
          message: "adhoc recipes must not specify recipeVersion.",
        };
      }
      incomingVersion = normalizeRecipeVersionForStorage(input.recipeVersion);
      if (!incomingVersion) {
        return {
          ok: false,
          errorCode: "invalid_recipe_ref",
          message: "Invalid recipeVersion for dispatch score.",
        };
      }
    }
    const missResult = sanitizeMissTags(input.missTags ?? []);
    const missTagsJson = serializeMissTagsForStorage(missResult.tags);
    const rawUpdatedAt = input.updatedAt?.trim();
    const fallbackNowIso = new Date().toISOString();

    return this.withImmediateTx<RecordDispatchScoreResult>(() => {
      const existing = this.getBotDispatch(cleanDispatchId);
      if (!existing) {
        return {
          ok: false,
          errorCode: "dispatch_not_found",
          message: `Dispatch '${cleanDispatchId}' not found.`,
        };
      }
      const existingIsAdhoc =
        existing.recipeId !== null && existing.recipeId.toLowerCase().startsWith("adhoc:");
      if (existing.recipeId !== null && incomingRecipeId !== null) {
        if (existing.recipeId !== incomingRecipeId) {
          return {
            ok: false,
            errorCode: "recipe_mismatch",
            message: `Score recipeId '${incomingRecipeId}' does not match dispatch recipeId '${existing.recipeId}'.`,
          };
        }
      }
      if (existingIsAdhoc && hasRawVersion) {
        return {
          ok: false,
          errorCode: "recipe_mismatch",
          message: `Score recipeVersion '${incomingVersion ?? input.recipeVersion}' does not match adhoc dispatch '${existing.recipeId}'.`,
        };
      }
      const effectiveRecipeId = existing.recipeId ?? incomingRecipeId;
      if (effectiveRecipeId === null && hasRawVersion) {
        return {
          ok: false,
          errorCode: "invalid_recipe_ref",
          message: "recipeVersion cannot be set when dispatch has no recipeId.",
        };
      }
      if (
        existing.recipeVersion !== null &&
        incomingVersion !== null &&
        existing.recipeVersion !== incomingVersion
      ) {
        return {
          ok: false,
          errorCode: "recipe_mismatch",
          message: `Score recipeVersion '${incomingVersion}' does not match dispatch recipeVersion '${existing.recipeVersion}'.`,
        };
      }
      const nextRecipeId = effectiveRecipeId;
      const nextRecipeVersion = existing.recipeVersion ?? incomingVersion;
      let updatedAt = rawUpdatedAt || fallbackNowIso;
      // Ensure optimistic lock version (updated_at) advances even if scored within the same millisecond.
      if (!rawUpdatedAt && updatedAt === existing.updatedAt) {
        const parsedMs = Date.parse(updatedAt);
        if (Number.isFinite(parsedMs)) {
          updatedAt = new Date(parsedMs + 1).toISOString();
        }
      }
      // Reset hub_reported_at so a terminal dispatch reported before scoring is queued again for monotonic Hub update.
      this.db
        .prepare(
          `UPDATE bot_dispatches
           SET recipe_id = ?,
               recipe_version = ?,
               review_score = ?,
               review_outcome = ?,
               miss_tags_json = ?,
               hub_reported_at = NULL,
               updated_at = ?
           WHERE dispatch_id = ?`,
        )
        .run(
          nextRecipeId,
          nextRecipeVersion,
          input.reviewScore,
          input.reviewOutcome,
          missTagsJson,
          updatedAt,
          cleanDispatchId,
        );
      this.bumpTaskWriteGen();
      const updated = this.getBotDispatch(cleanDispatchId);
      if (!updated) {
        return {
          ok: false,
          errorCode: "dispatch_not_found",
          message: `Dispatch '${cleanDispatchId}' disappeared during score update.`,
        };
      }
      return {
        ok: true,
        dispatch: updated,
        droppedUnsafeTagCount: missResult.droppedUnsafeCount,
        truncated: missResult.truncated,
      };
    });
  }

  /**
   * Parses the last valid `SCORE:` line from `scoreText` and persists it on `dispatchId`.
   */
  applyScoreLineToDispatch(
    dispatchId: string,
    scoreText: string,
    options?: { updatedAt?: string },
  ): RecordDispatchScoreResult {
    const parsed = extractLatestRecipeScore(scoreText);
    if (!parsed) {
      return {
        ok: false,
        errorCode: "no_valid_score_line",
        message: "No valid SCORE: line found.",
      };
    }
    const res = this.recordDispatchScore(dispatchId, {
      recipeId: parsed.recipeId,
      recipeVersion: parsed.recipeVersion,
      reviewScore: parsed.score,
      reviewOutcome: parsed.outcome,
      missTags: parsed.missTags,
      updatedAt: options?.updatedAt,
    });
    if (!res.ok) return res;
    return {
      ...res,
      droppedUnsafeTagCount: res.droppedUnsafeTagCount + parsed.droppedUnsafeTagCount,
      truncated: res.truncated || parsed.truncated,
    };
  }

  /**
   * Parses the last valid `SCORE:` line from `scoreText` and applies it to a unique
   * unscored dispatch associated with `taskId` (direct `task_id` or `bot_task_links`).
   * Never guesses by timestamp window, never overwrites already-scored rows, and never
   * attributes a score across different recipes.
   */
  applyScoreLineToTaskDispatches(
    taskId: string,
    scoreText: string,
    options?: { updatedAt?: string; allowUnlabeledFallback?: boolean },
  ): ApplyScoreLineToTaskDispatchesResult {
    const cleanTaskId = taskId.trim();
    if (this.closed || !cleanTaskId) {
      return {
        ok: false,
        matched: false,
        reason: "store_closed",
        candidateCount: 0,
      };
    }
    const parsed = extractLatestRecipeScore(scoreText);
    if (!parsed) {
      return {
        ok: false,
        matched: false,
        reason: "no_valid_score_line",
        candidateCount: 0,
      };
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_dispatches d
         WHERE d.task_id = ?
            OR EXISTS (
              SELECT 1 FROM bot_task_links l
              WHERE l.task_id = ? AND l.kind = 'dispatch' AND l.target_id = d.dispatch_id
            )
         ORDER BY d.created_at DESC, d.rowid DESC`,
      )
      .all(cleanTaskId, cleanTaskId) as Record<string, unknown>[];
    const allDispatches = rows.map((row) => this.mapBotDispatchRow(row));
    const unscored = allDispatches.filter((d) => d.reviewScore === null);
    if (unscored.length === 0) {
      return {
        ok: false,
        matched: false,
        reason: "no_match",
        candidateCount: 0,
      };
    }

    const isExactRecipeMatch = (row: BotDispatchRecord): boolean => {
      if (row.recipeId !== parsed.recipeId) return false;
      if (parsed.isAdhoc) return row.recipeVersion === null;
      return row.recipeVersion === parsed.recipeVersion;
    };

    const exactUnscored = unscored.filter(isExactRecipeMatch);
    let candidates: BotDispatchRecord[] = [];
    if (exactUnscored.length > 0) {
      candidates = exactUnscored;
    } else if (
      options?.allowUnlabeledFallback !== false &&
      allDispatches.length === 1 &&
      allDispatches[0]!.recipeId === null &&
      allDispatches[0]!.recipeVersion === null &&
      allDispatches[0]!.reviewScore === null
    ) {
      candidates = allDispatches;
    }

    if (candidates.length === 0) {
      return {
        ok: false,
        matched: false,
        reason: "no_match",
        candidateCount: 0,
      };
    }
    if (candidates.length > 1) {
      const maxLoggedIds = 10;
      const loggedIds = candidates
        .slice(0, maxLoggedIds)
        .map((c) => c.dispatchId)
        .join(",");
      const extraSuffix =
        candidates.length > maxLoggedIds ? `,+${candidates.length - maxLoggedIds} more` : "";
      console.warn(
        `[TeamCollab] Ambiguous SCORE auto-ingest skipped for task=${cleanTaskId} recipe=${parsed.recipeRef} candidates=${candidates.length} dispatchIds=${loggedIds}${extraSuffix}`,
      );
      return {
        ok: false,
        matched: false,
        reason: "ambiguous",
        candidateCount: candidates.length,
      };
    }

    const target = candidates[0]!;
    const applied = this.applyScoreLineToDispatch(target.dispatchId, scoreText, options);
    if (!applied.ok) {
      console.warn(
        `[TeamCollab] SCORE auto-ingest failed for task=${cleanTaskId} dispatch=${target.dispatchId}: ${applied.errorCode}`,
      );
      return {
        ok: false,
        matched: false,
        reason: "apply_failed",
        candidateCount: 1,
        errorCode: applied.errorCode,
      };
    }
    return {
      ok: true,
      matched: true,
      dispatch: applied.dispatch,
      droppedUnsafeTagCount: applied.droppedUnsafeTagCount,
      truncated: applied.truncated,
    };
  }

  listDispatchesByRecipe(options?: {
    recipeId?: string;
    recipeVersion?: string | null;
    includeNonRecipe?: boolean;
    onlyNonRecipe?: boolean;
    pendingHubReportOnly?: boolean;
    terminalOnly?: boolean;
    excludeSourceBotIds?: readonly string[];
    excludeSyncedStreamKey?: string;
    order?: "desc" | "asc";
    afterCursor?: { createdAt: string; dispatchId: string } | null;
    limit?: number;
  }): BotDispatchRecord[] {
    if (this.closed) return [];
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (options?.onlyNonRecipe) {
      clauses.push("recipe_id IS NULL");
    } else if (options?.recipeId?.trim()) {
      clauses.push("recipe_id = ?");
      args.push(options.recipeId.trim());
    } else if (!options?.includeNonRecipe) {
      clauses.push("recipe_id IS NOT NULL");
    }
    if (options?.recipeVersion !== undefined) {
      if (options.recipeVersion === null) {
        clauses.push("recipe_version IS NULL");
      } else {
        const normalizedVer =
          normalizeRecipeVersionForStorage(options.recipeVersion) ?? options.recipeVersion.trim();
        clauses.push("recipe_version = ?");
        args.push(normalizedVer);
      }
    }
    if (options?.pendingHubReportOnly) {
      clauses.push("hub_reported_at IS NULL");
    }
    if (options?.terminalOnly) {
      clauses.push("status != 'running'");
    }
    if (options?.excludeSourceBotIds && options.excludeSourceBotIds.length > 0) {
      const cleanExcludes = Array.from(
        new Set(options.excludeSourceBotIds.map((id) => id.trim()).filter(Boolean)),
      ).slice(0, 200);
      if (cleanExcludes.length > 0) {
        const placeholders = cleanExcludes.map(() => "?").join(", ");
        clauses.push(`source_bot_id NOT IN (${placeholders})`);
        args.push(...cleanExcludes);
      }
    }
    if (options?.excludeSyncedStreamKey?.trim()) {
      clauses.push(
        `NOT EXISTS (
           SELECT 1 FROM hub_sync_state hss
           WHERE hss.stream_key = ?
             AND hss.entity_id = bot_dispatches.dispatch_id
             AND hss.status IN ('acked', 'conflict', 'rejected', 'invalid', 'oversized')
             AND hss.source_updated_at = bot_dispatches.updated_at
         )`,
      );
      args.push(options.excludeSyncedStreamKey.trim());
    }
    const order = options?.order === "asc" ? "asc" : "desc";
    if (options?.afterCursor) {
      const op = order === "asc" ? ">" : "<";
      const parsedCursor = parseCanonicalCursorTimestamp(options.afterCursor.createdAt);
      if (parsedCursor) {
        // Compare exact integer (unixepoch_sec, subsec_nanos9, dispatch_id) so neither ASCII
        // `'Z' > '.'` nor SQLite julianday() float64 millisecond rounding (e.g. `.500999Z` -> `.501Z`)
        // can reorder, duplicate, or stall mixed-precision pagination.
        const cursorSec = Math.floor(parsedCursor.epochMs / 1000);
        const cursorMs = ((parsedCursor.epochMs % 1000) + 1000) % 1000;
        const cursorNs = cursorMs * 1_000_000 + parsedCursor.subMsFrac9;
        clauses.push(
          `(${DISPATCH_CREATED_SEC_SQL} ${op} ? OR (${DISPATCH_CREATED_SEC_SQL} = ? AND (${DISPATCH_CREATED_NS_SQL} ${op} ? OR (${DISPATCH_CREATED_NS_SQL} = ? AND dispatch_id ${op} ?))))`,
        );
        args.push(cursorSec, cursorSec, cursorNs, cursorNs, options.afterCursor.dispatchId);
      } else {
        // Invalid timestamps share sentinel key (INVALID_CURSOR_EPOCH_SEC, 0, dispatch_id),
        // matching ORDER BY consistently without colliding with pre-1970 valid timestamps.
        clauses.push(
          `(${DISPATCH_CREATED_SEC_SQL} ${op} ${INVALID_CURSOR_EPOCH_SEC} OR (${DISPATCH_CREATED_SEC_SQL} = ${INVALID_CURSOR_EPOCH_SEC} AND dispatch_id ${op} ?))`,
        );
        args.push(options.afterCursor.dispatchId);
      }
    }
    const bounded = Number.isFinite(options?.limit)
      ? Math.max(1, Math.min(500, Math.floor(options!.limit!)))
      : 100;
    args.push(bounded);
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    let orderSql = `ORDER BY ${DISPATCH_CREATED_SEC_SQL} DESC, ${DISPATCH_CREATED_NS_SQL} DESC, rowid DESC`;
    if (order === "asc") {
      orderSql = `ORDER BY ${DISPATCH_CREATED_SEC_SQL} ASC, ${DISPATCH_CREATED_NS_SQL} ASC, dispatch_id ASC`;
    } else if (options?.afterCursor) {
      orderSql = `ORDER BY ${DISPATCH_CREATED_SEC_SQL} DESC, ${DISPATCH_CREATED_NS_SQL} DESC, dispatch_id DESC`;
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_dispatches
         ${whereSql}
         ${orderSql}
         LIMIT ?`,
      )
      .all(...args) as Record<string, unknown>[];
    return rows.map((row) => this.mapBotDispatchRow(row));
  }

  listPendingHubReportDispatches(
    limit = 100,
    options?: {
      includeNonRecipe?: boolean;
      onlyNonRecipe?: boolean;
      terminalOnly?: boolean;
      excludeSourceBotIds?: readonly string[];
      excludeSyncedStreamKey?: string;
      order?: "desc" | "asc";
      afterCursor?: { createdAt: string; dispatchId: string } | null;
    },
  ): BotDispatchRecord[] {
    return this.listDispatchesByRecipe({
      includeNonRecipe: options?.includeNonRecipe,
      onlyNonRecipe: options?.onlyNonRecipe,
      pendingHubReportOnly: true,
      terminalOnly: options?.terminalOnly,
      excludeSourceBotIds: options?.excludeSourceBotIds,
      excludeSyncedStreamKey: options?.excludeSyncedStreamKey,
      order: options?.order,
      afterCursor: options?.afterCursor,
      limit,
    });
  }

  /**
   * Lists terminal `bot_dispatches` rows created at or after `sinceIso` using a narrow
   * column projection for local routing quality monitoring. Keeps `v18` schema untouched.
   */
  listTerminalDispatchesSince(
    sinceIso: string,
    limit = 1000,
    options?: { sourceBotIds?: readonly string[] },
  ): Array<{
    dispatchId: string;
    targetAgentId: string;
    turnId: string | null;
    status: BotDispatchStatus;
    resultSummary: string | null;
    recipeId: string | null;
    recipeVersion: string | null;
    modelTier: string | null;
    reviewOutcome: RecipeReviewOutcome | null;
    createdAt: string;
  }> {
    if (this.closed) return [];
    const cleanSince = sinceIso.trim();
    if (!cleanSince) return [];
    const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(2000, Math.floor(limit))) : 1000;
    const sourceBotIds =
      options?.sourceBotIds !== undefined
        ? Array.from(
            new Set(
              options.sourceBotIds
                .filter((id): id is string => typeof id === "string")
                .map((id) => id.trim())
                .filter(Boolean),
            ),
          )
        : undefined;
    if (sourceBotIds !== undefined && sourceBotIds.length === 0) {
      return [];
    }
    const baseColumns = `dispatch_id, target_agent_id, turn_id, status, result_summary,
                recipe_id, recipe_version, model_tier, review_outcome, created_at`;
    let rows: Record<string, unknown>[];
    if (sourceBotIds === undefined) {
      rows = this.db
        .prepare(
          `SELECT ${baseColumns}
           FROM bot_dispatches
           WHERE created_at >= ?
             AND status != 'running'
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(cleanSince, bounded) as Record<string, unknown>[];
    } else if (sourceBotIds.length <= 500) {
      const placeholders = sourceBotIds.map(() => "?").join(", ");
      rows = this.db
        .prepare(
          `SELECT ${baseColumns}
           FROM bot_dispatches
           WHERE created_at >= ?
             AND status != 'running'
             AND source_bot_id IN (${placeholders})
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(cleanSince, ...sourceBotIds, bounded) as Record<string, unknown>[];
    } else {
      const chunkSize = 500;
      const merged: Record<string, unknown>[] = [];
      for (let i = 0; i < sourceBotIds.length; i += chunkSize) {
        const chunk = sourceBotIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const part = this.db
          .prepare(
            `SELECT ${baseColumns}, rowid AS _rowid
             FROM bot_dispatches
             WHERE created_at >= ?
               AND status != 'running'
               AND source_bot_id IN (${placeholders})
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
          )
          .all(cleanSince, ...chunk, bounded) as Record<string, unknown>[];
        merged.push(...part);
      }
      merged.sort((a, b) => {
        const tsDiff = String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
        if (tsDiff !== 0) return tsDiff;
        return Number(b._rowid ?? 0) - Number(a._rowid ?? 0);
      });
      rows = merged.slice(0, bounded);
    }
    return rows.map((row) => {
      const statusRaw = String(row.status ?? "completed");
      const status: BotDispatchStatus =
        statusRaw === "completed" ||
        statusRaw === "failed" ||
        statusRaw === "aborted" ||
        statusRaw === "closed"
          ? statusRaw
          : "completed";
      return {
        dispatchId: String(row.dispatch_id ?? ""),
        targetAgentId: String(row.target_agent_id ?? ""),
        turnId: typeof row.turn_id === "string" && row.turn_id.trim() ? row.turn_id.trim() : null,
        status,
        resultSummary: typeof row.result_summary === "string" ? row.result_summary : null,
        recipeId:
          typeof row.recipe_id === "string" && row.recipe_id.trim() ? row.recipe_id.trim() : null,
        recipeVersion:
          typeof row.recipe_version === "string" && row.recipe_version.trim()
            ? row.recipe_version.trim()
            : null,
        modelTier:
          typeof row.model_tier === "string" && row.model_tier.trim()
            ? row.model_tier.trim()
            : null,
        reviewOutcome: isRecipeReviewOutcome(row.review_outcome) ? row.review_outcome : null,
        createdAt: String(row.created_at ?? ""),
      };
    });
  }

  /**
   * Marks recipe dispatches as acknowledged by Hub ingest (`inserted` / `updated` / `duplicate`).
   * Uses optimistic lock on `updated_at` when provided so in-flight late scores are never swallowed.
   * Keeps v18 schema untouched.
   */
  markDispatchesHubReported(
    entries: ReadonlyArray<string | { dispatchId: string; expectedUpdatedAt?: string | null }>,
    reportedAt?: string,
  ): number {
    if (this.closed || entries.length === 0) return 0;
    const deduped = new Map<string, string | null>();
    for (const entry of entries) {
      const dispatchId = (typeof entry === "string" ? entry : entry.dispatchId).trim();
      if (!dispatchId) continue;
      const expected = typeof entry === "string" ? null : entry.expectedUpdatedAt?.trim() || null;
      if (!deduped.has(dispatchId) || expected !== null) {
        deduped.set(dispatchId, expected);
      }
    }
    if (deduped.size === 0) return 0;
    const timestamp = reportedAt?.trim() || new Date().toISOString();
    return this.withImmediateTx(() => {
      let updated = 0;
      const lockedStmt = this.db.prepare(
        `UPDATE bot_dispatches
         SET hub_reported_at = ?
         WHERE dispatch_id = ? AND updated_at = ? AND hub_reported_at IS NULL`,
      );
      const unlockedStmt = this.db.prepare(
        `UPDATE bot_dispatches
         SET hub_reported_at = ?
         WHERE dispatch_id = ? AND hub_reported_at IS NULL`,
      );
      for (const [dispatchId, expectedUpdatedAt] of deduped) {
        const res =
          expectedUpdatedAt !== null
            ? lockedStmt.run(timestamp, dispatchId, expectedUpdatedAt)
            : unlockedStmt.run(timestamp, dispatchId);
        updated += Number(res.changes ?? 0);
      }
      if (updated > 0) {
        this.bumpTaskWriteGen();
      }
      return updated;
    });
  }

  private mapHubSyncStateRow(row: Record<string, unknown>): HubSyncStateRecord {
    return {
      streamKey: String(row.stream_key ?? ""),
      entityId: String(row.entity_id ?? ""),
      status: normalizeHubSyncStateStatus(row.status),
      fingerprint: typeof row.fingerprint === "string" ? row.fingerprint : null,
      sourceUpdatedAt: typeof row.source_updated_at === "string" ? row.source_updated_at : null,
      ackedAt: typeof row.acked_at === "string" ? row.acked_at : null,
      lastAttemptAt: typeof row.last_attempt_at === "string" ? row.last_attempt_at : null,
      lastErrorCode: typeof row.last_error_code === "string" ? row.last_error_code : null,
      watermarkCursor: typeof row.watermark_cursor === "string" ? row.watermark_cursor : null,
      updatedAt: String(row.updated_at ?? ""),
    };
  }

  getHubSyncState(streamKey: string, entityId: string): HubSyncStateRecord | null {
    if (this.closed) return null;
    const cleanStream = streamKey.trim();
    const cleanEntity = entityId.trim();
    if (!cleanStream || !cleanEntity) return null;
    const row = this.db
      .prepare(
        `SELECT stream_key, entity_id, status, fingerprint, source_updated_at,
                acked_at, last_attempt_at, last_error_code, watermark_cursor, updated_at
         FROM hub_sync_state
         WHERE stream_key = ? AND entity_id = ?`,
      )
      .get(cleanStream, cleanEntity) as Record<string, unknown> | undefined;
    return row ? this.mapHubSyncStateRow(row) : null;
  }

  listHubSyncStates(
    streamKey: string,
    options?: {
      entityIds?: readonly string[];
      statuses?: readonly HubSyncStateStatus[];
      limit?: number;
    },
  ): HubSyncStateRecord[] {
    if (this.closed) return [];
    const cleanStream = streamKey.trim();
    if (!cleanStream) return [];
    const statuses =
      options?.statuses !== undefined
        ? Array.from(new Set(options.statuses.map((s) => normalizeHubSyncStateStatus(s))))
        : undefined;
    if (statuses !== undefined && statuses.length === 0) {
      return [];
    }
    const entityIds =
      options?.entityIds !== undefined
        ? Array.from(new Set(options.entityIds.map((id) => id.trim()).filter(Boolean)))
        : undefined;
    if (entityIds !== undefined && entityIds.length === 0) {
      return [];
    }
    const hasLimit = options?.limit !== undefined && Number.isFinite(options.limit);
    const boundedLimit = hasLimit ? Math.max(1, Math.min(5000, Math.floor(options!.limit!))) : null;
    const cols = `stream_key, entity_id, status, fingerprint, source_updated_at,
                  acked_at, last_attempt_at, last_error_code, watermark_cursor, updated_at`;

    if (entityIds === undefined) {
      const clauses = ["stream_key = ?"];
      const args: Array<string | number> = [cleanStream];
      if (statuses) {
        clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        args.push(...statuses);
      }
      const limitSql = boundedLimit !== null ? " LIMIT ?" : "";
      if (boundedLimit !== null) args.push(boundedLimit);
      const rows = this.db
        .prepare(
          `SELECT ${cols} FROM hub_sync_state WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC${limitSql}`,
        )
        .all(...args) as Record<string, unknown>[];
      return rows.map((r) => this.mapHubSyncStateRow(r));
    }

    const out: HubSyncStateRecord[] = [];
    const chunkSize = 500;
    for (let i = 0; i < entityIds.length; i += chunkSize) {
      const chunk = entityIds.slice(i, i + chunkSize);
      const clauses = ["stream_key = ?", `entity_id IN (${chunk.map(() => "?").join(", ")})`];
      const args: Array<string | number> = [cleanStream, ...chunk];
      if (statuses) {
        clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        args.push(...statuses);
      }
      const rows = this.db
        .prepare(`SELECT ${cols} FROM hub_sync_state WHERE ${clauses.join(" AND ")}`)
        .all(...args) as Record<string, unknown>[];
      for (const r of rows) {
        out.push(this.mapHubSyncStateRow(r));
      }
    }
    if (boundedLimit !== null && out.length > boundedLimit) {
      out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return out.slice(0, boundedLimit);
    }
    return out;
  }

  upsertHubSyncState(input: UpsertHubSyncStateInput): void {
    this.upsertHubSyncStates([input]);
  }

  upsertHubSyncStates(inputs: readonly UpsertHubSyncStateInput[]): number {
    if (this.closed || inputs.length === 0) return 0;
    const nowIso = new Date().toISOString();
    return this.withImmediateTx(() => {
      const stmt = this.db.prepare(
        `INSERT INTO hub_sync_state (
           stream_key, entity_id, status, fingerprint, source_updated_at,
           acked_at, last_attempt_at, last_error_code, watermark_cursor, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(stream_key, entity_id) DO UPDATE SET
           status = excluded.status,
           fingerprint = excluded.fingerprint,
           source_updated_at = excluded.source_updated_at,
           acked_at = CASE WHEN excluded.status = 'acked' THEN COALESCE(excluded.acked_at, hub_sync_state.acked_at, excluded.updated_at) ELSE NULL END,
           last_attempt_at = COALESCE(excluded.last_attempt_at, hub_sync_state.last_attempt_at),
           last_error_code = excluded.last_error_code,
           watermark_cursor = COALESCE(excluded.watermark_cursor, hub_sync_state.watermark_cursor),
           updated_at = excluded.updated_at`,
      );
      let written = 0;
      for (const input of inputs) {
        const cleanStream = input.streamKey.trim();
        const cleanEntity = input.entityId.trim();
        if (!cleanStream || !cleanEntity) continue;
        const normalizedStatus = normalizeHubSyncStateStatus(input.status);
        const ackedAt = normalizedStatus === "acked" ? (input.ackedAt ?? null) : null;
        stmt.run(
          cleanStream,
          cleanEntity,
          normalizedStatus,
          input.fingerprint ?? null,
          input.sourceUpdatedAt ?? null,
          ackedAt,
          input.lastAttemptAt ?? null,
          input.lastErrorCode ?? null,
          input.watermarkCursor ? normalizeSyncCursorForStorage(input.watermarkCursor) : null,
          input.updatedAt?.trim() || nowIso,
        );
        written += 1;
      }
      return written;
    });
  }

  deleteHubSyncState(streamKey: string, entityId: string): boolean {
    if (this.closed) return false;
    const cleanStream = streamKey.trim();
    const cleanEntity = entityId.trim();
    if (!cleanStream || !cleanEntity) return false;
    const res = this.db
      .prepare(`DELETE FROM hub_sync_state WHERE stream_key = ? AND entity_id = ?`)
      .run(cleanStream, cleanEntity) as { changes?: number };
    return Number(res.changes ?? 0) > 0;
  }

  countHubSyncStates(
    streamKey: string,
    options?: { statuses?: readonly HubSyncStateStatus[] },
  ): number {
    if (this.closed) return 0;
    const cleanStream = streamKey.trim();
    if (!cleanStream) return 0;
    const statuses =
      options?.statuses !== undefined
        ? Array.from(new Set(options.statuses.map((s) => normalizeHubSyncStateStatus(s))))
        : undefined;
    if (statuses !== undefined && statuses.length === 0) {
      return 0;
    }
    const clauses = ["stream_key = ?", "entity_id != ?"];
    const args: Array<string | number> = [cleanStream, HUB_SYNC_STREAM_WATERMARK_ENTITY_ID];
    if (statuses) {
      clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      args.push(...statuses);
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM hub_sync_state WHERE ${clauses.join(" AND ")}`)
      .get(...args) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  getHubSyncWatermark(streamKey: string): string | null {
    const rec = this.getHubSyncState(streamKey, HUB_SYNC_STREAM_WATERMARK_ENTITY_ID);
    return rec?.watermarkCursor ?? null;
  }

  private isCursorStrictlyNewer(nextCursor: string, prevCursor: string | null): boolean {
    if (!prevCursor) return true;
    return compareSyncCursors(nextCursor, prevCursor) > 0;
  }

  private advanceHubSyncWatermarkInner(
    cleanStream: string,
    cleanCursor: string,
    timestamp: string,
  ): boolean {
    const normalizedCursor = normalizeSyncCursorForStorage(cleanCursor);
    const existingRow = this.db
      .prepare(`SELECT watermark_cursor FROM hub_sync_state WHERE stream_key = ? AND entity_id = ?`)
      .get(cleanStream, HUB_SYNC_STREAM_WATERMARK_ENTITY_ID) as
      | { watermark_cursor?: string | null }
      | undefined;
    const prevCursor =
      typeof existingRow?.watermark_cursor === "string" ? existingRow.watermark_cursor : null;
    if (!this.isCursorStrictlyNewer(normalizedCursor, prevCursor)) {
      return false;
    }
    this.db
      .prepare(
        `INSERT INTO hub_sync_state (
           stream_key, entity_id, status, fingerprint, source_updated_at,
           acked_at, last_attempt_at, last_error_code, watermark_cursor, updated_at
         ) VALUES (?, ?, 'watermark', NULL, NULL, NULL, NULL, NULL, ?, ?)
         ON CONFLICT(stream_key, entity_id) DO UPDATE SET
           status = 'watermark',
           watermark_cursor = excluded.watermark_cursor,
           updated_at = excluded.updated_at`,
      )
      .run(cleanStream, HUB_SYNC_STREAM_WATERMARK_ENTITY_ID, normalizedCursor, timestamp);
    return true;
  }

  /**
   * Monotonically advances the stream watermark cursor; ignores older/equal cursors.
   */
  advanceHubSyncWatermark(streamKey: string, cursor: string, updatedAt?: string): boolean {
    if (this.closed) return false;
    const cleanStream = streamKey.trim();
    if (!cleanStream || !cursor || !cursor.trim()) return false;
    const timestamp = updatedAt?.trim() || new Date().toISOString();
    return this.withImmediateTx(() =>
      this.advanceHubSyncWatermarkInner(cleanStream, cursor, timestamp),
    );
  }

  setHubSyncWatermark(streamKey: string, cursor: string, updatedAt?: string): boolean {
    return this.advanceHubSyncWatermark(streamKey, cursor, updatedAt);
  }

  /**
   * Lists `bot_task_events` rows not yet settled in `hub_sync_state` strictly via integer `rowid`
   * keyset projection. Deliberately omits free-text columns (`summary`, `detail_json`).
   */
  listPendingHubTaskEvents(options?: {
    excludeSyncedStreamKey?: string;
    excludeToBotIds?: readonly string[];
    afterRowId?: number;
    limit?: number;
  }): Array<{
    rowid: number;
    eventId: string;
    taskId: string;
    eventKind: string;
    actorKind: string;
    actorId: string | null;
    fromStatus: string | null;
    toStatus: string | null;
    fromBotId: string | null;
    toBotId: string | null;
    createdAt: string;
  }> {
    if (this.closed) return [];
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    const afterRowId =
      typeof options?.afterRowId === "number" &&
      Number.isFinite(options.afterRowId) &&
      options.afterRowId > 0
        ? Math.floor(options.afterRowId)
        : 0;
    if (afterRowId > 0) {
      clauses.push("rowid > ?");
      args.push(afterRowId);
    }
    if (options?.excludeToBotIds && options.excludeToBotIds.length > 0) {
      const cleanExcludes = Array.from(
        new Set(options.excludeToBotIds.map((id) => id.trim()).filter(Boolean)),
      ).slice(0, 500);
      if (cleanExcludes.length > 0) {
        const placeholders = cleanExcludes.map(() => "?").join(", ");
        // Guard NULL explicitly because `NULL NOT IN (...)` evaluates to UNKNOWN in SQL.
        clauses.push(`(to_bot_id IS NULL OR to_bot_id NOT IN (${placeholders}))`);
        args.push(...cleanExcludes);
      }
    }
    const streamKey = options?.excludeSyncedStreamKey?.trim();
    if (streamKey) {
      clauses.push(
        `NOT EXISTS (
           SELECT 1 FROM hub_sync_state hss
           WHERE hss.stream_key = ?
             AND hss.entity_id = bot_task_events.event_id
             AND hss.status IN ('acked', 'conflict', 'rejected', 'invalid', 'oversized')
         )`,
      );
      args.push(streamKey);
    }
    const bounded =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 200;
    args.push(bounded);
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT rowid, event_id, task_id, event_kind, actor_kind, actor_id,
                from_status, to_status, from_bot_id, to_bot_id, created_at
         FROM bot_task_events
         ${whereSql}
         ORDER BY rowid ASC
         LIMIT ?`,
      )
      .all(...args) as Array<{
      rowid: number;
      event_id: string;
      task_id: string;
      event_kind: string;
      actor_kind: string;
      actor_id: string | null;
      from_status: string | null;
      to_status: string | null;
      from_bot_id: string | null;
      to_bot_id: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      rowid: Number(row.rowid),
      eventId: row.event_id,
      taskId: row.task_id,
      eventKind: row.event_kind,
      actorKind: row.actor_kind,
      actorId: row.actor_id ?? null,
      fromStatus: row.from_status ?? null,
      toStatus: row.to_status ?? null,
      fromBotId: row.from_bot_id ?? null,
      toBotId: row.to_bot_id ?? null,
      createdAt: row.created_at,
    }));
  }

  /**
   * Lists `bot_delegations` status transitions not yet settled in `hub_sync_state`.
   * Each transition is keyed as `${delegation_id}:${status}` so subsequent status updates emit
   * distinct audit rows. Deliberately omits free-text columns (`task_summary`, `result_summary`,
   * `callback_last_error`, `caller_title`, `delegation_chain`).
   */
  listPendingHubDelegationTransitions(options?: {
    excludeSyncedStreamKey?: string;
    excludeToBotIds?: readonly string[];
    limit?: number;
  }): Array<{
    delegationId: string;
    sourceEventId: string;
    taskId: string | null;
    callerBotId: string | null;
    toBotId: string;
    actorId: string | null;
    depth: number;
    intent: string;
    mode: string;
    status: string;
    verdict: string | null;
    outcomeKind: string | null;
    syncFallback: boolean;
    updatedAt: string;
    createdAt: string;
  }> {
    if (this.closed) return [];
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (options?.excludeToBotIds && options.excludeToBotIds.length > 0) {
      const cleanExcludes = Array.from(
        new Set(options.excludeToBotIds.map((id) => id.trim()).filter(Boolean)),
      ).slice(0, 500);
      if (cleanExcludes.length > 0) {
        const placeholders = cleanExcludes.map(() => "?").join(", ");
        clauses.push(`bot_id NOT IN (${placeholders})`);
        args.push(...cleanExcludes);
      }
    }
    const streamKey = options?.excludeSyncedStreamKey?.trim();
    if (streamKey) {
      clauses.push(
        `NOT EXISTS (
           SELECT 1 FROM hub_sync_state hss
           WHERE hss.stream_key = ?
             AND hss.entity_id = (bot_delegations.delegation_id || ':' || bot_delegations.status)
             AND hss.status IN ('acked', 'conflict', 'rejected', 'invalid', 'oversized')
         )`,
      );
      args.push(streamKey);
    }
    const bounded =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 200;
    args.push(bounded);
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT delegation_id, task_id, caller_bot_id, bot_id, actor_member_id,
                depth, intent, mode, status, verdict, outcome_kind, sync_fallback,
                updated_at, created_at
         FROM bot_delegations
         ${whereSql}
         ORDER BY julianday(updated_at) ASC, delegation_id ASC
         LIMIT ?`,
      )
      .all(...args) as Array<{
      delegation_id: string;
      task_id: string | null;
      caller_bot_id: string | null;
      bot_id: string;
      actor_member_id: string | null;
      depth: number;
      intent: string;
      mode: string;
      status: string;
      verdict: string | null;
      outcome_kind: string | null;
      sync_fallback: number;
      updated_at: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      delegationId: row.delegation_id,
      sourceEventId: `${row.delegation_id}:${row.status}`,
      taskId: row.task_id ?? null,
      callerBotId: row.caller_bot_id ?? null,
      toBotId: row.bot_id,
      actorId: row.actor_member_id ?? null,
      depth: Number(row.depth) || 0,
      intent: row.intent,
      mode: row.mode,
      status: row.status,
      verdict: row.verdict ?? null,
      outcomeKind: row.outcome_kind ?? null,
      syncFallback: Number(row.sync_fallback) === 1,
      updatedAt: row.updated_at,
      createdAt: row.created_at,
    }));
  }

  /**
   * Lightweight sourceBotId lookup for enriching `usage_events` telemetry without reading free text.
   */
  lookupDispatchSourceBots(dispatchIds: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (this.closed || dispatchIds.length === 0) return out;
    const uniqueIds = Array.from(new Set(dispatchIds.map((id) => id.trim()).filter(Boolean)));
    const CHUNK = 400;
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
      const slice = uniqueIds.slice(i, i + CHUNK);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT dispatch_id, source_bot_id FROM bot_dispatches WHERE dispatch_id IN (${placeholders})`,
        )
        .all(...slice) as Array<{ dispatch_id: string; source_bot_id: string }>;
      for (const row of rows) {
        if (row.dispatch_id && row.source_bot_id) {
          out.set(row.dispatch_id, row.source_bot_id);
        }
      }
    }
    return out;
  }

  /**
   * Atomically marks recipe dispatches as reported in `bot_dispatches` (with optimistic `updated_at`
   * locking), records persistent `status='acked'` rows in `hub_sync_state`, and monotonically
   * advances the stream watermark (`max(completed_at ?? updated_at)`) within one transaction.
   */
  markDispatchesHubReportedWithSyncState(
    entries: ReadonlyArray<{
      dispatchId: string;
      expectedUpdatedAt?: string | null;
      fingerprint?: string | null;
      watermarkCursor?: string | null;
    }>,
    reportedAt?: string,
    streamKey = "recipe_runs",
  ): number {
    if (this.closed || entries.length === 0) return 0;
    const cleanStream = streamKey.trim() || "recipe_runs";
    const deduped = new Map<
      string,
      {
        expectedUpdatedAt: string | null;
        fingerprint: string | null;
        watermarkCursor: string | null;
      }
    >();
    for (const entry of entries) {
      const dispatchId = entry.dispatchId.trim();
      if (!dispatchId) continue;
      const expectedUpdatedAt = entry.expectedUpdatedAt?.trim() || null;
      const fingerprint = entry.fingerprint?.trim() || null;
      const watermarkCursor = entry.watermarkCursor?.trim() || null;
      if (!deduped.has(dispatchId) || expectedUpdatedAt !== null) {
        deduped.set(dispatchId, { expectedUpdatedAt, fingerprint, watermarkCursor });
      }
    }
    if (deduped.size === 0) return 0;
    const timestamp = reportedAt?.trim() || new Date().toISOString();
    return this.withImmediateTx(() => {
      let updated = 0;
      let maxCursor: string | null = null;
      const lockedStmt = this.db.prepare(
        `UPDATE bot_dispatches
         SET hub_reported_at = ?
         WHERE dispatch_id = ? AND updated_at = ? AND hub_reported_at IS NULL`,
      );
      const unlockedStmt = this.db.prepare(
        `UPDATE bot_dispatches
         SET hub_reported_at = ?
         WHERE dispatch_id = ? AND hub_reported_at IS NULL`,
      );
      const selectCursorStmt = this.db.prepare(
        `SELECT COALESCE(completed_at, updated_at) AS cursor_ts FROM bot_dispatches WHERE dispatch_id = ?`,
      );
      const upsertStateStmt = this.db.prepare(
        `INSERT INTO hub_sync_state (
           stream_key, entity_id, status, fingerprint, source_updated_at,
           acked_at, last_attempt_at, last_error_code, watermark_cursor, updated_at
         ) VALUES (?, ?, 'acked', ?, ?, ?, ?, NULL, NULL, ?)
         ON CONFLICT(stream_key, entity_id) DO UPDATE SET
           status = 'acked',
           fingerprint = excluded.fingerprint,
           source_updated_at = excluded.source_updated_at,
           acked_at = excluded.acked_at,
           last_attempt_at = excluded.last_attempt_at,
           last_error_code = NULL,
           updated_at = excluded.updated_at`,
      );
      for (const [dispatchId, meta] of deduped) {
        const res =
          meta.expectedUpdatedAt !== null
            ? lockedStmt.run(timestamp, dispatchId, meta.expectedUpdatedAt)
            : unlockedStmt.run(timestamp, dispatchId);
        const changes = Number(res.changes ?? 0);
        if (changes > 0) {
          updated += changes;
          upsertStateStmt.run(
            cleanStream,
            dispatchId,
            meta.fingerprint,
            meta.expectedUpdatedAt,
            timestamp,
            timestamp,
            timestamp,
          );
          let candidateCursor = meta.watermarkCursor;
          if (!candidateCursor) {
            const row = selectCursorStmt.get(dispatchId) as
              | { cursor_ts?: string | null }
              | undefined;
            if (typeof row?.cursor_ts === "string" && row.cursor_ts.trim()) {
              candidateCursor = row.cursor_ts.trim();
            }
          }
          if (candidateCursor && this.isCursorStrictlyNewer(candidateCursor, maxCursor)) {
            maxCursor = candidateCursor;
          }
        }
      }
      if (maxCursor) {
        this.advanceHubSyncWatermarkInner(cleanStream, maxCursor, timestamp);
      }
      if (updated > 0) {
        this.bumpTaskWriteGen();
      }
      return updated;
    });
  }

  createEvolutionProposal(
    proposal: Omit<
      BotEvolutionProposal,
      "status" | "decisionNote" | "decidedByMemberId" | "decidedAt"
    >,
  ): BotEvolutionProposal {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    const baseExistedCol =
      typeof proposal.baseExisted === "boolean" ? Number(proposal.baseExisted) : null;
    this.db
      .prepare(
        `INSERT INTO bot_evolution_proposals (
           proposal_id, bot_id, target, skill_id, target_path, title, rationale, proposed_markdown,
           status, decision_note, decided_by_member_id, created_at, decided_at,
           base_content_sha256, base_existed, source_thread_id, source_task_id, source_agent_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        proposal.proposalId,
        proposal.botId,
        proposal.target,
        proposal.skillId ?? null,
        proposal.targetPath ?? null,
        proposal.title.slice(0, 120),
        proposal.rationale.slice(0, 2000),
        proposal.proposedMarkdown.slice(0, 65536),
        proposal.createdAt,
        proposal.baseContentSha256 ?? null,
        baseExistedCol,
        proposal.sourceThreadId ?? null,
        proposal.sourceTaskId ?? null,
        proposal.sourceAgentId ?? null,
      );
    return this.getEvolutionProposal(proposal.proposalId)!;
  }

  getEvolutionProposal(proposalId: string): BotEvolutionProposal | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT ${EVO_SELECT_COLS}
         FROM bot_evolution_proposals
         WHERE proposal_id = ?`,
      )
      .get(proposalId) as BotEvolutionRow | undefined;
    return row ? mapEvolutionRow(row) : null;
  }

  countPendingEvolutionProposals(botId: string): number {
    if (this.closed) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM bot_evolution_proposals WHERE bot_id = ? AND status = 'pending'`,
      )
      .get(botId) as { cnt?: number | null } | undefined;
    return Number(row?.cnt) || 0;
  }

  listEvolutionProposals(
    botId: string,
    options?: { status?: BotEvolutionStatus; target?: BotEvolutionTarget; limit?: number },
  ): BotEvolutionProposal[] {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 30)));
    const clauses: string[] = ["bot_id = ?"];
    const params: Array<string | number> = [botId];
    if (options?.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    if (options?.target) {
      clauses.push("target = ?");
      params.push(options.target);
    }
    const orderBy = options?.status
      ? "created_at DESC"
      : "(status = 'pending') DESC, created_at DESC";
    const rows = this.db
      .prepare(
        `SELECT ${EVO_SELECT_COLS}
         FROM bot_evolution_proposals
         WHERE ${clauses.join(" AND ")}
         ORDER BY ${orderBy}
         LIMIT ?`,
      )
      .all(...params, bounded) as unknown as BotEvolutionRow[];
    return rows.map(mapEvolutionRow);
  }

  resolveEvolutionProposal(params: {
    proposalId: string;
    status: "accepted" | "rejected" | "superseded";
    decidedByMemberId: string;
    decisionNote?: string | null;
    decidedAt?: string;
    preApplyMarkdown?: string | null;
    preApplyExisted?: boolean | null;
    appliedContentSha256?: string | null;
  }): BotEvolutionProposal | null {
    if (this.closed) return null;
    const decidedAt = params.decidedAt ?? new Date().toISOString();
    let preApplyExistedCol: number | null = null;
    if (params.status === "accepted" && typeof params.preApplyExisted === "boolean") {
      preApplyExistedCol = Number(params.preApplyExisted);
    }
    const res = this.db
      .prepare(
        `UPDATE bot_evolution_proposals
         SET status = ?,
             decided_by_member_id = ?,
             decision_note = ?,
             decided_at = ?,
             pre_apply_markdown = ?,
             pre_apply_existed = ?,
             applied_content_sha256 = ?
         WHERE proposal_id = ? AND status = 'pending'`,
      )
      .run(
        params.status,
        params.decidedByMemberId,
        params.decisionNote?.trim() || null,
        decidedAt,
        params.status === "accepted" ? (params.preApplyMarkdown ?? null) : null,
        preApplyExistedCol,
        params.status === "accepted" ? (params.appliedContentSha256 ?? null) : null,
        params.proposalId,
      );
    if (Number(res.changes ?? 0) === 0) {
      return null;
    }
    return this.getEvolutionProposal(params.proposalId);
  }

  rollbackEvolutionProposal(params: {
    proposalId: string;
    rolledBackByMemberId: string;
    decisionNote?: string | null;
    rolledBackAt?: string;
  }): BotEvolutionProposal | null {
    if (this.closed) return null;
    const rolledBackAt = params.rolledBackAt ?? new Date().toISOString();
    const noteTrimmed = params.decisionNote?.trim() || null;
    const res = noteTrimmed
      ? this.db
          .prepare(
            `UPDATE bot_evolution_proposals
             SET status = 'rolled_back',
                 rolled_back_at = ?,
                 rolled_back_by_member_id = ?,
                 decision_note = ?
             WHERE proposal_id = ? AND status = 'accepted'`,
          )
          .run(rolledBackAt, params.rolledBackByMemberId, noteTrimmed, params.proposalId)
      : this.db
          .prepare(
            `UPDATE bot_evolution_proposals
             SET status = 'rolled_back',
                 rolled_back_at = ?,
                 rolled_back_by_member_id = ?
             WHERE proposal_id = ? AND status = 'accepted'`,
          )
          .run(rolledBackAt, params.rolledBackByMemberId, params.proposalId);
    if (Number(res.changes ?? 0) === 0) {
      return null;
    }
    return this.getEvolutionProposal(params.proposalId);
  }

  appendEvolutionAntiPreference(
    botId: string,
    target: BotEvolutionTarget,
    title: string,
    decisionNote?: string | null,
    dateIso: string = new Date().toISOString().slice(0, 10),
  ): { appended: boolean; relPath: string } {
    const antiPath = "memory/anti-preferences.md";
    const existingAnti = this.botStore.readArchiveMemory(botId, antiPath)?.content ?? "";
    const noteSuffix = decisionNote?.trim() ? ` — reason: ${decisionNote.trim()}` : "";
    const bodyMarker = `Avoid ${target} proposal "${title}"${noteSuffix}`;
    if (existingAnti.includes(bodyMarker)) {
      return { appended: false, relPath: antiPath };
    }
    const line = `- [${dateIso.slice(0, 10)}] ${bodyMarker}`;
    const nextAnti =
      existingAnti.trim().length > 0
        ? `${existingAnti.trimEnd()}\n${line}\n`
        : `# Evolution Anti-Preferences\n\n${line}\n`;
    const saved = this.botStore.writeArchiveMemory(botId, antiPath, nextAnti);
    this.indexMemoryDoc(botId, saved.relPath, nextAnti, saved.updatedAt);
    return { appended: true, relPath: saved.relPath };
  }

  appendLearnedPreferenceIfNovel(
    botId: string,
    noteLine: string,
    dateIso: string = new Date().toISOString().slice(0, 10),
  ): { appended: boolean; relPath: string } {
    const clean = noteLine.replace(/\s+/g, " ").trim();
    const ym = dateIso.slice(0, 7);
    const relPath = normalizeArchiveMemoryRelPath(`memory/learned-${ym}.md`);
    if (!clean) {
      return { appended: false, relPath };
    }
    const core = this.botStore.readCoreMemory(botId).content;
    const existingArchive = this.botStore.readArchiveMemory(botId, relPath)?.content ?? "";
    const normalizedNeedle = clean.toLowerCase();
    if (
      core.toLowerCase().includes(normalizedNeedle) ||
      existingArchive.toLowerCase().includes(normalizedNeedle)
    ) {
      return { appended: false, relPath };
    }
    const entryLine = `- [${dateIso}] ${clean}`;
    const nextContent =
      existingArchive.trim().length > 0
        ? `${existingArchive.trimEnd()}\n${entryLine}\n`
        : `# Learned User Preferences (${ym})\n\n${entryLine}\n`;
    const saved = this.botStore.writeArchiveMemory(botId, relPath, nextContent);
    this.indexMemoryDoc(botId, saved.relPath, nextContent, saved.updatedAt);
    return { appended: true, relPath: saved.relPath };
  }

  recordTriggerRun(record: BotTriggerRunRecord, meta?: BotTriggerRunSettlementMeta): void {
    if (this.closed) return;
    const fallbackReason = record.fallbackReason ?? meta?.fallbackReason ?? null;
    this.db
      .prepare(
        `INSERT INTO bot_trigger_runs (
           run_id, bot_id, source, trigger_id, status, summary, delivery, fallback_reason,
           task_id, cooldown_key, created_at, thread_id, thread_title, agent_id, settlement_status, settled_at, notified_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        record.runId,
        record.botId,
        record.source,
        record.triggerId ?? null,
        record.status,
        truncateCodePoints(record.summary, 400),
        record.delivery ?? meta?.delivery ?? null,
        fallbackReason ? truncateCodePoints(fallbackReason, 400) : null,
        record.taskId ?? null,
        meta?.cooldownKey ?? null,
        record.createdAt,
        record.threadId ?? meta?.threadId ?? null,
        meta?.threadTitle ?? null,
        meta?.agentId ?? null,
        meta?.settlementStatus ?? null,
        meta?.settledAt ?? null,
      );

    this.db
      .prepare(
        `DELETE FROM bot_trigger_runs
         WHERE bot_id = ? AND run_id NOT IN (
           SELECT run_id FROM bot_trigger_runs
           WHERE bot_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT 200
         )`,
      )
      .run(record.botId, record.botId);
    this.bumpTaskWriteGen();
  }

  setTriggerRunTaskId(runId: string, taskId: string | null): void {
    if (this.closed || !runId.trim()) return;
    this.db
      .prepare(`UPDATE bot_trigger_runs SET task_id = ? WHERE run_id = ?`)
      .run(taskId?.trim() || null, runId.trim());
  }

  private mapTrackedTriggerRunRow(row: Record<string, unknown>): BotTrackedTriggerRunRow {
    const rawSettlement = typeof row.settlement_status === "string" ? row.settlement_status : null;
    let settlementStatus: BotScheduleRunSettlementStatus | null = null;
    if (
      rawSettlement === "queued" ||
      rawSettlement === "completed" ||
      rawSettlement === "failed" ||
      rawSettlement === "needs_input" ||
      rawSettlement === "waiting_permission" ||
      rawSettlement === "canceled"
    ) {
      settlementStatus = rawSettlement;
    }
    const delivery = parseTriggerRunDelivery(row.delivery) ?? null;
    return {
      runId: String(row.run_id ?? ""),
      botId: String(row.bot_id ?? ""),
      source: String(row.source ?? "schedule") as BotTriggerSource,
      triggerId: typeof row.trigger_id === "string" ? row.trigger_id : null,
      status: String(row.status ?? "queued") as BotTriggerRunStatus,
      summary: String(row.summary ?? ""),
      threadId: typeof row.thread_id === "string" ? row.thread_id : null,
      threadTitle: typeof row.thread_title === "string" ? row.thread_title : null,
      agentId: typeof row.agent_id === "string" ? row.agent_id : null,
      delivery,
      fallbackReason: typeof row.fallback_reason === "string" ? row.fallback_reason : null,
      settlementStatus,
      settledAt: typeof row.settled_at === "string" ? row.settled_at : null,
      notifiedAt: typeof row.notified_at === "string" ? row.notified_at : null,
      createdAt: String(row.created_at ?? ""),
    };
  }

  getTriggerRunTracking(runId: string): BotTrackedTriggerRunRow | null {
    if (this.closed || !runId.trim()) return null;
    const row = this.db
      .prepare(
        `SELECT run_id, bot_id, source, trigger_id, status, summary,
                thread_id, thread_title, agent_id, delivery, fallback_reason, settlement_status, settled_at, notified_at, created_at
         FROM bot_trigger_runs
         WHERE run_id = ?`,
      )
      .get(runId.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapTrackedTriggerRunRow(row) : null;
  }

  listActiveScheduleRunsByAgentId(
    agentId: string,
    sinceIso: string,
    source?: "schedule" | "manual" | "event",
  ): BotTrackedTriggerRunRow[] {
    if (this.closed || !agentId.trim()) return [];
    const rows = source
      ? (this.db
          .prepare(
            `SELECT run_id, bot_id, source, trigger_id, status, summary,
                    thread_id, thread_title, agent_id, delivery, fallback_reason, settlement_status, settled_at, notified_at, created_at
             FROM bot_trigger_runs
             WHERE agent_id = ?
               AND settlement_status IS NOT NULL
               AND settled_at IS NULL
               AND source = ?
               AND created_at > ?
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(agentId.trim(), source, sinceIso) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT run_id, bot_id, source, trigger_id, status, summary,
                    thread_id, thread_title, agent_id, delivery, fallback_reason, settlement_status, settled_at, notified_at, created_at
             FROM bot_trigger_runs
             WHERE agent_id = ?
               AND settlement_status IS NOT NULL
               AND settled_at IS NULL
               AND source IN ('schedule', 'manual', 'event')
               AND created_at > ?
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(agentId.trim(), sinceIso) as Array<Record<string, unknown>>);
    return rows.map((row) => this.mapTrackedTriggerRunRow(row));
  }

  listActiveScheduleRunsByThreadId(
    threadId: string,
    sinceIso: string,
    source?: "schedule" | "manual" | "event",
  ): BotTrackedTriggerRunRow[] {
    if (this.closed || !threadId.trim()) return [];
    const rows = source
      ? (this.db
          .prepare(
            `SELECT run_id, bot_id, source, trigger_id, status, summary,
                    thread_id, thread_title, agent_id, delivery, fallback_reason, settlement_status, settled_at, notified_at, created_at
             FROM bot_trigger_runs
             WHERE thread_id = ?
               AND settlement_status IS NOT NULL
               AND settled_at IS NULL
               AND source = ?
               AND created_at > ?
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(threadId.trim(), source, sinceIso) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT run_id, bot_id, source, trigger_id, status, summary,
                    thread_id, thread_title, agent_id, delivery, fallback_reason, settlement_status, settled_at, notified_at, created_at
             FROM bot_trigger_runs
             WHERE thread_id = ?
               AND settlement_status IS NOT NULL
               AND settled_at IS NULL
               AND source IN ('schedule', 'manual', 'event')
               AND created_at > ?
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(threadId.trim(), sinceIso) as Array<Record<string, unknown>>);
    return rows.map((row) => this.mapTrackedTriggerRunRow(row));
  }

  listActiveRunTargetsSince(
    sinceIso: string,
  ): Array<{ threadId: string | null; agentId: string | null }> {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT thread_id, agent_id
         FROM bot_trigger_runs
         WHERE settlement_status IS NOT NULL
           AND settled_at IS NULL
           AND source IN ('schedule', 'manual', 'event')
           AND created_at > ?`,
      )
      .all(sinceIso) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      threadId: typeof row.thread_id === "string" ? row.thread_id : null,
      agentId: typeof row.agent_id === "string" ? row.agent_id : null,
    }));
  }

  findLatestCompletedScheduleRunSince(params: {
    botId: string;
    threadId: string;
    source: "schedule" | "manual" | "event";
    triggerId: string;
    createdAfterOrAt: string;
  }): { runId: string; settledAt: string } | null {
    if (
      this.closed ||
      !params.botId.trim() ||
      !params.threadId.trim() ||
      !params.triggerId.trim() ||
      !params.createdAfterOrAt.trim()
    ) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT run_id, settled_at
         FROM bot_trigger_runs
         WHERE bot_id = ?
           AND thread_id = ?
           AND source = ?
           AND trigger_id = ?
           AND settlement_status = 'completed'
           AND settled_at IS NOT NULL
           AND settled_at >= ?
         ORDER BY settled_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(
        params.botId.trim(),
        params.threadId.trim(),
        params.source,
        params.triggerId.trim(),
        params.createdAfterOrAt.trim(),
      ) as { run_id?: string; settled_at?: string } | undefined;
    if (!row?.run_id || !row?.settled_at) {
      return null;
    }
    return { runId: row.run_id, settledAt: row.settled_at };
  }

  hasActiveScheduleRunForThread(threadId: string, sinceIso: string): boolean {
    if (this.closed || !threadId.trim()) return false;
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM bot_trigger_runs
         WHERE thread_id = ?
           AND settlement_status IS NOT NULL
           AND settled_at IS NULL
           AND source IN ('schedule', 'manual', 'event')
           AND created_at > ?
         LIMIT 1`,
      )
      .get(threadId.trim(), sinceIso) as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  hasActiveScheduleRunForAgent(agentId: string, sinceIso: string): boolean {
    if (this.closed || !agentId.trim()) return false;
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM bot_trigger_runs
         WHERE agent_id = ?
           AND settlement_status IS NOT NULL
           AND settled_at IS NULL
           AND source IN ('schedule', 'manual', 'event')
           AND created_at > ?
         LIMIT 1`,
      )
      .get(agentId.trim(), sinceIso) as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  patchTriggerRunDispatch(
    runId: string,
    patch: {
      threadId?: string | null;
      threadTitle?: string | null;
      agentId?: string | null;
      delivery?: BotTriggerRunDelivery | null;
      fallbackReason?: string | null;
    },
  ): void {
    if (this.closed || !runId.trim()) return;
    const sets: string[] = [];
    const args: Array<string | null> = [];
    if (patch.threadId !== undefined) {
      sets.push("thread_id = ?");
      args.push(patch.threadId);
    }
    if (patch.threadTitle !== undefined) {
      sets.push("thread_title = ?");
      args.push(patch.threadTitle);
    }
    if (patch.agentId !== undefined) {
      sets.push("agent_id = ?");
      args.push(patch.agentId);
    }
    if (patch.delivery !== undefined) {
      sets.push("delivery = ?");
      args.push(patch.delivery);
    }
    if (patch.fallbackReason !== undefined) {
      sets.push("fallback_reason = ?");
      args.push(patch.fallbackReason ? truncateCodePoints(patch.fallbackReason, 400) : null);
    }
    if (sets.length === 0) return;
    args.push(runId.trim());
    this.db.prepare(`UPDATE bot_trigger_runs SET ${sets.join(", ")} WHERE run_id = ?`).run(...args);
  }

  markTriggerRunDispatchFailed(
    runId: string,
    patch: {
      summary: string;
      settledAt: string;
      threadId?: string | null;
      threadTitle?: string | null;
      agentId?: string | null;
      delivery?: BotTriggerRunDelivery | null;
      fallbackReason?: string | null;
    },
  ): boolean {
    if (this.closed || !runId.trim()) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_trigger_runs
         SET status = 'failed',
             settlement_status = CASE WHEN settled_at IS NULL THEN 'failed' ELSE settlement_status END,
             summary = CASE WHEN settled_at IS NULL THEN ? ELSE summary END,
             settled_at = COALESCE(settled_at, ?),
             thread_id = COALESCE(?, thread_id),
             thread_title = COALESCE(?, thread_title),
             agent_id = COALESCE(?, agent_id),
             delivery = COALESCE(?, delivery),
             fallback_reason = COALESCE(?, fallback_reason)
         WHERE run_id = ?`,
      )
      .run(
        truncateCodePoints(patch.summary, 400),
        patch.settledAt,
        patch.threadId ?? null,
        patch.threadTitle ?? null,
        patch.agentId ?? null,
        patch.delivery ?? null,
        patch.fallbackReason ? truncateCodePoints(patch.fallbackReason, 400) : null,
        runId.trim(),
      );
    const changed = Number(res.changes ?? 0) > 0;
    if (changed) {
      this.bumpTaskWriteGen();
    }
    return changed;
  }

  updateTriggerRunSettlement(
    runId: string,
    patch: {
      settlementStatus: BotScheduleRunSettlementStatus;
      summary?: string;
      threadId?: string | null;
      threadTitle?: string | null;
      agentId?: string | null;
      delivery?: BotTriggerRunDelivery | null;
      settledAt?: string | null;
    },
  ): boolean {
    if (this.closed || !runId.trim()) return false;
    const sets: string[] = ["settlement_status = ?", "status = ?"];
    const args: Array<string | null> = [
      patch.settlementStatus,
      mapSettlementStatusToTriggerRunStatus(patch.settlementStatus),
    ];
    if (patch.summary !== undefined) {
      sets.push("summary = ?");
      args.push(truncateCodePoints(patch.summary, 400));
    }
    if (patch.threadId !== undefined) {
      sets.push("thread_id = ?");
      args.push(patch.threadId);
    }
    if (patch.threadTitle !== undefined) {
      sets.push("thread_title = ?");
      args.push(patch.threadTitle);
    }
    if (patch.agentId !== undefined) {
      sets.push("agent_id = ?");
      args.push(patch.agentId);
    }
    if (patch.delivery !== undefined) {
      sets.push("delivery = ?");
      args.push(patch.delivery);
    }
    if (patch.settledAt !== undefined) {
      sets.push("settled_at = ?");
      args.push(patch.settledAt);
    }
    args.push(runId.trim());
    const res = this.db
      .prepare(
        `UPDATE bot_trigger_runs SET ${sets.join(", ")} WHERE run_id = ? AND settled_at IS NULL`,
      )
      .run(...args);
    const changed = Number(res.changes ?? 0) > 0;
    if (changed) {
      this.bumpTaskWriteGen();
    }
    return changed;
  }

  listTriggerRuns(botId: string, limit = 25): BotTriggerRunRecord[] {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT run_id, bot_id, source, trigger_id, status, summary, delivery, fallback_reason, thread_id, task_id, created_at
         FROM bot_trigger_runs
         WHERE bot_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(botId, bounded) as Array<{
      run_id: string;
      bot_id: string;
      source: string;
      trigger_id: string | null;
      status: string;
      summary: string;
      delivery: string | null;
      fallback_reason: string | null;
      thread_id: string | null;
      task_id: string | null;
      created_at: string;
    }>;

    return rows.map((row) => {
      const delivery = parseTriggerRunDelivery(row.delivery);
      return {
        runId: row.run_id,
        botId: row.bot_id,
        source: row.source as BotTriggerSource,
        triggerId: row.trigger_id,
        status: row.status as BotTriggerRunStatus,
        summary: row.summary,
        ...(delivery ? { delivery } : {}),
        ...(row.fallback_reason ? { fallbackReason: row.fallback_reason } : {}),
        ...(row.thread_id ? { threadId: row.thread_id } : {}),
        ...(row.task_id ? { taskId: row.task_id } : {}),
        createdAt: row.created_at,
      };
    });
  }

  countAutoRunsSince(botId: string, sinceIso: string): number {
    if (this.closed) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM bot_trigger_runs
         WHERE bot_id = ?
           AND source IN ('schedule', 'event', 'delegation')
           AND status IN ('queued', 'completed', 'canceled')
           AND (trigger_id IS NULL OR trigger_id NOT LIKE 'dispatch:%')
           AND created_at >= ?`,
      )
      .get(botId, sinceIso) as { cnt?: number | null } | undefined;
    return Number(row?.cnt) || 0;
  }

  countHandoffThreadsSince(
    botId: string,
    sinceIso: string,
    sourceAgentRef?: string | null,
  ): number {
    if (this.closed) return 0;
    const cleanSourceRef = sourceAgentRef?.trim() || null;
    const row = cleanSourceRef
      ? (this.db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM bot_threads
             WHERE bot_id = ?
               AND source_agent_ref = ?
               AND created_at >= ?`,
          )
          .get(botId, cleanSourceRef, sinceIso) as { cnt?: number | null } | undefined)
      : (this.db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM bot_threads
             WHERE bot_id = ?
               AND source_agent_ref LIKE 'handoff:%'
               AND created_at >= ?`,
          )
          .get(botId, sinceIso) as { cnt?: number | null } | undefined);
    return Number(row?.cnt) || 0;
  }

  private mapDelegationRow(row: BotDelegationRow): BotDelegationRecord {
    let intent: BotDelegationIntent = "task";
    if (
      row.intent === "review_plan" ||
      row.intent === "review_changes" ||
      row.intent === "decision"
    ) {
      intent = row.intent;
    }
    let mode: BotDelegationMode = "auto";
    if (row.mode === "sync" || row.mode === "async") {
      mode = row.mode;
    }
    let status: BotDelegationStatus = "running";
    if (
      row.status === "waiting_permission" ||
      row.status === "needs_input" ||
      row.status === "completed" ||
      row.status === "failed" ||
      row.status === "canceled"
    ) {
      status = row.status;
    }
    let verdict: BotReviewVerdict | null = null;
    if (
      row.verdict === "approve" ||
      row.verdict === "revise" ||
      row.verdict === "escalate_to_user"
    ) {
      verdict = row.verdict;
    }
    let outcomeKind: BotDelegationOutcomeKind | null = null;
    if (row.outcome_kind === "timeout") {
      outcomeKind = row.outcome_kind;
    }
    let callbackRetryability: BotDelegationCallbackRetryability | null = null;
    if (row.callback_retryability === "permanent" || row.callback_retryability === "retryable") {
      callbackRetryability = row.callback_retryability;
    }
    let delegationChain: string[] = [];
    if (typeof row.delegation_chain === "string" && row.delegation_chain.trim().length > 0) {
      try {
        const parsed = JSON.parse(row.delegation_chain) as unknown;
        if (Array.isArray(parsed)) {
          delegationChain = parsed.filter((item): item is string => typeof item === "string");
        }
      } catch {
        delegationChain = [];
      }
    }
    const rawDepth = Number(row.depth ?? 0);
    const depth = Number.isFinite(rawDepth) ? Math.max(0, Math.min(8, Math.floor(rawDepth))) : 0;
    return {
      delegationId: row.delegation_id,
      callerAgentId: row.caller_agent_id,
      callerWorkspaceId: row.caller_workspace_id,
      callerTitle: row.caller_title,
      callerBotId: row.caller_bot_id ?? null,
      callerThreadId: row.caller_thread_id ?? null,
      callerTaskId: row.caller_task_id ?? null,
      depth,
      delegationChain,
      botId: row.bot_id,
      botName: row.bot_name,
      botThreadId: row.bot_thread_id,
      botAgentId: row.bot_agent_id,
      actorMemberId: row.actor_member_id,
      taskSummary: row.task_summary,
      intent,
      mode,
      status,
      verdict,
      resultSummary: row.result_summary,
      outcomeKind,
      callbackDelivered: row.callback_delivered === 1,
      callbackDeliveredAt: row.callback_delivered_at ?? null,
      callbackAttempts: Number(row.callback_attempts ?? 0),
      callbackLastError: row.callback_last_error ?? null,
      callbackRetryability,
      callbackNextRetryAt: row.callback_next_retry_at ?? null,
      syncFallback: row.sync_fallback === 1,
      lastNotifiedTaskStatus: row.last_notified_task_status ?? null,
      ...(row.task_id ? { taskId: row.task_id } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  }

  createDelegation(record: BotDelegationRecord): BotDelegationRecord {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    let callbackDeliveredAt: string | null = null;
    if (record.callbackDeliveredAt !== undefined) {
      callbackDeliveredAt = record.callbackDeliveredAt;
    } else if (record.callbackDelivered) {
      callbackDeliveredAt = record.updatedAt;
    }
    this.db
      .prepare(
        `INSERT INTO bot_delegations (
           delegation_id, caller_agent_id, caller_workspace_id, caller_title,
           caller_bot_id, caller_thread_id, caller_task_id, depth, delegation_chain,
           bot_id, bot_name, bot_thread_id, bot_agent_id, actor_member_id,
           task_summary, intent, mode, status, verdict, result_summary, outcome_kind,
           callback_delivered, callback_delivered_at, callback_attempts, callback_last_error,
           callback_retryability, callback_next_retry_at, sync_fallback,
           task_id, created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.delegationId,
        record.callerAgentId,
        record.callerWorkspaceId ?? null,
        record.callerTitle ?? null,
        record.callerBotId ?? null,
        record.callerThreadId?.trim() || null,
        record.callerTaskId?.trim() || null,
        Math.max(0, Math.floor(record.depth ?? 0)),
        JSON.stringify(record.delegationChain ?? []),
        record.botId,
        record.botName,
        record.botThreadId,
        record.botAgentId,
        record.actorMemberId ?? null,
        record.taskSummary.slice(0, 1000),
        record.intent ?? "task",
        record.mode,
        record.status,
        record.verdict ?? null,
        record.resultSummary ?? null,
        record.outcomeKind ?? null,
        record.callbackDelivered ? 1 : 0,
        callbackDeliveredAt,
        Math.max(0, Math.floor(record.callbackAttempts ?? 0)),
        record.callbackLastError ?? null,
        record.callbackRetryability ?? null,
        record.callbackNextRetryAt ?? null,
        record.syncFallback ? 1 : 0,
        record.taskId ?? null,
        record.createdAt,
        record.updatedAt,
        record.completedAt ?? null,
      );
    this.bumpTaskWriteGen();
    return this.getDelegation(record.delegationId)!;
  }

  setDelegationTaskId(delegationId: string, taskId: string | null): void {
    if (this.closed || !delegationId.trim()) return;
    this.db
      .prepare(`UPDATE bot_delegations SET task_id = ?, updated_at = ? WHERE delegation_id = ?`)
      .run(taskId?.trim() || null, new Date().toISOString(), delegationId.trim());
    this.bumpTaskWriteGen();
  }

  setDelegationCallerTaskId(delegationId: string, callerTaskId: string | null): void {
    if (this.closed || !delegationId.trim()) return;
    this.db
      .prepare(
        `UPDATE bot_delegations SET caller_task_id = ?, updated_at = ? WHERE delegation_id = ?`,
      )
      .run(callerTaskId?.trim() || null, new Date().toISOString(), delegationId.trim());
    this.bumpTaskWriteGen();
  }

  listDelegationsByTaskIds(taskIds: readonly string[]): Map<string, BotDelegationRecord[]> {
    const out = new Map<string, BotDelegationRecord[]>();
    if (this.closed || taskIds.length === 0) return out;
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const chunkSize = 400;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT ${DELEGATION_SELECT_COLS}
           FROM bot_delegations
           WHERE task_id IN (${placeholders})
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(...chunk) as BotDelegationRow[];
      for (const row of rows) {
        const mapped = this.mapDelegationRow(row);
        if (!mapped.taskId) continue;
        const bucket = out.get(mapped.taskId);
        if (bucket) {
          bucket.push(mapped);
        } else {
          out.set(mapped.taskId, [mapped]);
        }
      }
    }
    return out;
  }

  listDelegationsByTaskId(taskId: string): BotDelegationRecord[] {
    const clean = taskId.trim();
    if (!clean) return [];
    return this.listDelegationsByTaskIds([clean]).get(clean) ?? [];
  }

  listDelegationsByCallerTaskIds(
    callerTaskIds: readonly string[],
  ): Map<string, BotDelegationRecord[]> {
    const out = new Map<string, BotDelegationRecord[]>();
    if (this.closed || callerTaskIds.length === 0) return out;
    const unique = Array.from(new Set(callerTaskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const chunkSize = 400;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT ${DELEGATION_SELECT_COLS}
           FROM bot_delegations
           WHERE caller_task_id IN (${placeholders})
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(...chunk) as BotDelegationRow[];
      for (const row of rows) {
        const mapped = this.mapDelegationRow(row);
        if (!mapped.callerTaskId) continue;
        const bucket = out.get(mapped.callerTaskId);
        if (bucket) {
          bucket.push(mapped);
        } else {
          out.set(mapped.callerTaskId, [mapped]);
        }
      }
    }
    return out;
  }

  listDelegationsByCallerTaskId(callerTaskId: string): BotDelegationRecord[] {
    const clean = callerTaskId.trim();
    if (!clean) return [];
    return this.listDelegationsByCallerTaskIds([clean]).get(clean) ?? [];
  }

  listOrphanDelegationsByCallerBotId(callerBotId: string, limit = 100): BotDelegationRecord[] {
    const clean = callerBotId.trim();
    if (this.closed || !clean) return [];
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE caller_bot_id = ? AND task_id IS NULL
           AND substr(delegation_id, 1, 7) != 'del_nt_'
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(clean, bounded) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  getLatestDelegationByBotThreadId(botThreadId: string): BotDelegationRecord | null {
    const clean = botThreadId.trim();
    if (this.closed || !clean) return null;
    const row = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE bot_thread_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(clean) as BotDelegationRow | undefined;
    return row ? this.mapDelegationRow(row) : null;
  }

  getLatestDelegationByBotAgentId(botAgentId: string): BotDelegationRecord | null {
    const clean = botAgentId.trim();
    if (this.closed || !clean) return null;
    const row = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE bot_agent_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(clean) as BotDelegationRow | undefined;
    return row ? this.mapDelegationRow(row) : null;
  }

  getLatestDelegationsByBotAgentIds(
    botAgentIds: readonly string[],
  ): Map<string, BotDelegationRecord> {
    const out = new Map<string, BotDelegationRecord>();
    if (this.closed || botAgentIds.length === 0) return out;
    const unique = Array.from(new Set(botAgentIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT ${DELEGATION_SELECT_COLS} FROM (
             SELECT ${DELEGATION_SELECT_COLS},
                    ROW_NUMBER() OVER (PARTITION BY bot_agent_id ORDER BY created_at DESC, rowid DESC) AS __rn
             FROM bot_delegations
             WHERE bot_agent_id IN (${placeholders})
           ) WHERE __rn = 1`,
        )
        .all(...chunk) as BotDelegationRow[];
      for (const row of rows) {
        const mapped = this.mapDelegationRow(row);
        if (!out.has(mapped.botAgentId)) {
          out.set(mapped.botAgentId, mapped);
        }
      }
    }
    return out;
  }

  getDelegation(delegationId: string): BotDelegationRecord | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE delegation_id = ?`,
      )
      .get(delegationId) as BotDelegationRow | undefined;
    return row ? this.mapDelegationRow(row) : null;
  }

  getDelegationsByIds(delegationIds: readonly string[]): Map<string, BotDelegationRecord> {
    const out = new Map<string, BotDelegationRecord>();
    if (this.closed || delegationIds.length === 0) return out;
    const unique = Array.from(new Set(delegationIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT ${DELEGATION_SELECT_COLS}
           FROM bot_delegations
           WHERE delegation_id IN (${placeholders})`,
        )
        .all(...chunk) as BotDelegationRow[];
      for (const row of rows) {
        const mapped = this.mapDelegationRow(row);
        out.set(mapped.delegationId, mapped);
      }
    }
    return out;
  }

  listCrossBotDelegationTaskIds(
    callerBotIds: readonly string[],
    options?: { activeOnly?: boolean; limit?: number },
  ): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    if (this.closed || callerBotIds.length === 0) return out;
    const unique = Array.from(new Set(callerBotIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const bounded = Math.max(1, Math.min(2000, Math.floor(options?.limit ?? 500)));
    const activeClause = options?.activeOnly
      ? `AND t.status IN ('pending', 'in_progress', 'waiting', 'blocked')`
      : "";
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const remaining = bounded - out.size;
      if (remaining <= 0) {
        break;
      }
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT DISTINCT d.task_id, d.caller_bot_id
           FROM bot_delegations d
           INNER JOIN bot_tasks t ON t.task_id = d.task_id
           WHERE d.caller_bot_id IN (${placeholders})
             AND d.task_id IS NOT NULL
             AND t.parent_task_id IS NULL
             AND t.owner_bot_id != d.caller_bot_id
             ${activeClause}
           ORDER BY t.updated_at DESC, d.task_id ASC
           LIMIT ?`,
        )
        .all(...chunk, remaining) as Array<{ task_id: string; caller_bot_id: string }>;
      for (const row of rows) {
        if (!row.task_id || !row.caller_bot_id) continue;
        let callers = out.get(row.task_id);
        if (!callers) {
          if (out.size >= bounded) {
            break;
          }
          callers = new Set<string>();
          out.set(row.task_id, callers);
        }
        callers.add(row.caller_bot_id);
      }
      if (out.size >= bounded) {
        break;
      }
    }
    return out;
  }

  listDelegationsForCaller(callerAgentId: string, limit = 20): BotDelegationRecord[] {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE caller_agent_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(callerAgentId, bounded) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  listActiveDelegationsByBotAgentId(botAgentId: string): BotDelegationRecord[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE bot_agent_id = ?
           AND status IN ('running', 'waiting_permission', 'needs_input')
         ORDER BY CASE status
           WHEN 'running' THEN 0
           WHEN 'waiting_permission' THEN 1
           WHEN 'needs_input' THEN 2
           ELSE 3
         END ASC, created_at ASC`,
      )
      .all(botAgentId) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  getOldestActiveDelegationByBotAgentId(botAgentId: string): BotDelegationRecord | null {
    return this.listActiveDelegationsByBotAgentId(botAgentId)[0] ?? null;
  }

  listActiveDelegationsByCallerAgentId(callerAgentId: string): BotDelegationRecord[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE caller_agent_id = ?
           AND status IN ('running', 'waiting_permission', 'needs_input')
         ORDER BY created_at ASC`,
      )
      .all(callerAgentId) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  listActiveDelegationsForBot(botId: string): BotDelegationRecord[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE bot_id = ?
           AND status IN ('running', 'waiting_permission', 'needs_input')
         ORDER BY created_at ASC`,
      )
      .all(botId) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  listAllActiveDelegations(limit = 200): BotDelegationRecord[] {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE status IN ('running', 'waiting_permission', 'needs_input')
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(bounded) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  hasActiveDelegationForTask(taskId: string): boolean {
    if (this.closed || !taskId.trim()) return false;
    const row = this.db
      .prepare(
        `SELECT 1 AS hit
         FROM bot_delegations
         WHERE task_id = ? AND status IN ('running', 'waiting_permission', 'needs_input')
         LIMIT 1`,
      )
      .get(taskId.trim()) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  hasActiveDelegationForCallerTask(callerTaskId: string): boolean {
    if (this.closed || !callerTaskId.trim()) return false;
    const row = this.db
      .prepare(
        `SELECT 1 AS hit
         FROM bot_delegations
         WHERE caller_task_id = ? AND status IN ('running', 'waiting_permission', 'needs_input')
         LIMIT 1`,
      )
      .get(callerTaskId.trim()) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  isAutoBackfilledEmptyCallerTask(taskId: string): boolean {
    const cleanTaskId = taskId.trim();
    if (this.closed || !cleanTaskId) return false;
    const row = this.db
      .prepare(
        `SELECT detail_json
         FROM bot_task_events
         WHERE task_id = ?
           AND event_kind = 'auto_created'
           AND detail_json IS NOT NULL
         ORDER BY created_at ASC, rowid ASC
         LIMIT 1`,
      )
      .get(cleanTaskId) as { detail_json: string } | undefined;
    if (!row?.detail_json) return false;
    try {
      const parsed = JSON.parse(row.detail_json) as { callerTaskResolution?: unknown } | null;
      return Boolean(
        parsed &&
        typeof parsed === "object" &&
        parsed.callerTaskResolution === "auto_backfilled_empty",
      );
    } catch {
      return false;
    }
  }

  listOrphanEmptyBackfillCallerTasks(options: {
    cutoffCompletedAtIso: string;
    limit?: number;
    cursor?: { latestCompletedAt: string; taskId: string } | null;
  }): Array<{ task: BotTaskDbRow; triggerDelegationId: string | null; latestCompletedAt: string }> {
    const cutoff = options.cutoffCompletedAtIso.trim();
    if (this.closed || !cutoff) return [];
    const rawLimit = options.limit ?? 50;
    const safeLimit = Number.isFinite(rawLimit) ? rawLimit : 50;
    const bounded = Math.max(1, Math.min(200, Math.floor(safeLimit)));
    const cursorCompletedAt = options.cursor?.latestCompletedAt?.trim() || "";
    const cursorTaskId = options.cursor?.taskId?.trim() || "";
    const hasCursor = Boolean(cursorCompletedAt && cursorTaskId);
    const havingCursorSql = hasCursor
      ? `AND (MAX(COALESCE(d.completed_at, d.updated_at)) > ? OR (MAX(COALESCE(d.completed_at, d.updated_at)) = ? AND t.task_id > ?))`
      : "";
    const args: Array<string | number> = hasCursor
      ? [cutoff, cursorCompletedAt, cursorCompletedAt, cursorTaskId, bounded]
      : [cutoff, bounded];
    const rows = this.db
      .prepare(
        `SELECT
           t.task_id AS task_id,
           MAX(COALESCE(d.completed_at, d.updated_at)) AS latest_completed_at,
           (
             SELECT d2.delegation_id
             FROM bot_delegations d2
             WHERE d2.caller_task_id = t.task_id
               AND d2.status = 'completed'
             ORDER BY COALESCE(d2.completed_at, d2.updated_at, d2.created_at) DESC, d2.rowid DESC
             LIMIT 1
           ) AS trigger_delegation_id,
           (
             SELECT e.detail_json
             FROM bot_task_events e
             WHERE e.task_id = t.task_id
               AND e.event_kind = 'auto_created'
               AND e.detail_json IS NOT NULL
             ORDER BY e.created_at ASC, e.rowid ASC
             LIMIT 1
           ) AS auto_created_detail_json
         FROM bot_tasks t
         INNER JOIN bot_delegations d
           ON d.caller_task_id = t.task_id
         WHERE t.status = 'in_progress'
           AND t.auto_created = 1
           AND t.auto_create_source = 'delegation_caller_backfill'
           AND (t.blocked_reason IS NULL OR TRIM(t.blocked_reason) = '')
           AND EXISTS (
             SELECT 1 FROM bot_task_events e
             WHERE e.task_id = t.task_id
               AND e.event_kind = 'auto_created'
               AND e.detail_json LIKE '%auto_backfilled_empty%'
           )
           AND NOT EXISTS (
             SELECT 1 FROM bot_delegations ad
             WHERE (ad.task_id = t.task_id OR ad.caller_task_id = t.task_id)
               AND ad.status IN ('running', 'waiting_permission', 'needs_input')
           )
           AND NOT EXISTS (
             SELECT 1 FROM bot_delegations fd
             WHERE fd.caller_task_id = t.task_id
               AND (
                 fd.status != 'completed'
                 OR fd.verdict IN ('revise', 'escalate_to_user')
                 OR COALESCE(fd.outcome_kind, '') = 'timeout'
                 OR (fd.outcome_kind IS NULL AND COALESCE(fd.result_summary, '') LIKE 'TIMEOUT: still in progress%')
               )
           )
         GROUP BY t.task_id
         HAVING SUM(CASE WHEN d.status = 'completed' AND d.completed_at IS NOT NULL AND TRIM(d.completed_at) != '' THEN 1 ELSE 0 END) > 0
            AND MAX(COALESCE(d.completed_at, d.updated_at)) <= ?
            ${havingCursorSql}
         ORDER BY latest_completed_at ASC, t.task_id ASC
         LIMIT ?`,
      )
      .all(...args) as Array<{
      task_id: string;
      latest_completed_at: string;
      trigger_delegation_id: string | null;
      auto_created_detail_json: string | null;
    }>;
    if (rows.length === 0) return [];
    const tasksById = new Map<string, BotTaskDbRow>();
    for (const task of this.getTasksByIds(rows.map((r) => r.task_id))) {
      tasksById.set(task.taskId, task);
    }
    const out: Array<{
      task: BotTaskDbRow;
      triggerDelegationId: string | null;
      latestCompletedAt: string;
    }> = [];
    for (const row of rows) {
      const task = tasksById.get(row.task_id);
      if (!task || !row.auto_created_detail_json) continue;
      let isEmptyBackfill = false;
      try {
        const parsed = JSON.parse(row.auto_created_detail_json) as {
          callerTaskResolution?: unknown;
        } | null;
        isEmptyBackfill = Boolean(
          parsed &&
          typeof parsed === "object" &&
          parsed.callerTaskResolution === "auto_backfilled_empty",
        );
      } catch {
        isEmptyBackfill = false;
      }
      if (!isEmptyBackfill) continue;
      out.push({
        task,
        triggerDelegationId: row.trigger_delegation_id ?? null,
        latestCompletedAt: row.latest_completed_at,
      });
    }
    return out;
  }

  getLatestSettledDelegationForTask(taskId: string): BotDelegationRecord | null {
    if (this.closed || !taskId.trim()) return null;
    const row = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE task_id = ? AND status IN ('completed', 'failed')
         ORDER BY COALESCE(completed_at, updated_at, created_at) DESC, rowid DESC
         LIMIT 1`,
      )
      .get(taskId.trim()) as BotDelegationRow | undefined;
    return row ? this.mapDelegationRow(row) : null;
  }

  listOrphanDelegationWrapperTasks(options: {
    cutoffCompletedAtIso: string;
    limit?: number;
    cursor?: { completedAt: string; taskId: string } | null;
  }): Array<{ task: BotTaskDbRow; delegation: BotDelegationRecord }> {
    const cutoff = options.cutoffCompletedAtIso.trim();
    if (this.closed || !cutoff) return [];
    const rawLimit = options.limit ?? 50;
    const safeLimit = Number.isFinite(rawLimit) ? rawLimit : 50;
    const bounded = Math.max(1, Math.min(200, Math.floor(safeLimit)));
    const cursorCompletedAt = options.cursor?.completedAt?.trim() || "";
    const cursorTaskId = options.cursor?.taskId?.trim() || "";
    const hasCursor = Boolean(cursorCompletedAt && cursorTaskId);
    const cursorSql = hasCursor
      ? `AND (ls.completed_at > ? OR (ls.completed_at = ? AND t.task_id > ?))`
      : "";
    const args: Array<string | number> = hasCursor
      ? [cutoff, cursorCompletedAt, cursorCompletedAt, cursorTaskId, bounded]
      : [cutoff, bounded];
    const pairs = this.db
      .prepare(
        `WITH latest_settled AS (
           SELECT
             delegation_id,
             bot_id,
             task_id,
             status,
             verdict,
             result_summary,
             outcome_kind,
             completed_at,
             ROW_NUMBER() OVER (
               PARTITION BY task_id
               ORDER BY COALESCE(completed_at, updated_at, created_at) DESC, rowid DESC
             ) AS rn
           FROM bot_delegations
           WHERE task_id IS NOT NULL
             AND status IN ('completed', 'failed', 'canceled')
         )
         SELECT t.task_id AS task_id, ls.delegation_id AS delegation_id
         FROM bot_tasks t
         INNER JOIN latest_settled ls
           ON ls.task_id = t.task_id AND ls.rn = 1
         WHERE t.status = 'in_progress'
           AND t.auto_created = 1
           AND t.auto_create_source = 'delegation'
           AND t.owner_bot_id = ls.bot_id
           AND ls.status = 'completed'
           AND ls.completed_at IS NOT NULL
           AND TRIM(ls.completed_at) != ''
           AND ls.completed_at <= ?
           AND (ls.verdict IS NULL OR ls.verdict NOT IN ('revise', 'escalate_to_user'))
           AND COALESCE(ls.outcome_kind, '') != 'timeout'
           -- Transitional read-only fallback for pre-v16 rows without outcome_kind; remove 1 week after release.
           AND (ls.outcome_kind IS NOT NULL OR COALESCE(ls.result_summary, '') NOT LIKE 'TIMEOUT: still in progress%')
           AND NOT EXISTS (
             SELECT 1
             FROM bot_delegations ad
             WHERE ad.task_id = t.task_id
               AND ad.status IN ('running', 'waiting_permission', 'needs_input')
           )
           ${cursorSql}
         ORDER BY ls.completed_at ASC, t.task_id ASC
         LIMIT ?`,
      )
      .all(...args) as Array<{ task_id: string; delegation_id: string }>;
    if (pairs.length === 0) return [];
    const tasksById = new Map<string, BotTaskDbRow>();
    for (const task of this.getTasksByIds(pairs.map((p) => p.task_id))) {
      tasksById.set(task.taskId, task);
    }
    const delIds = Array.from(new Set(pairs.map((p) => p.delegation_id)));
    const placeholders = delIds.map(() => "?").join(", ");
    const delRows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE delegation_id IN (${placeholders})`,
      )
      .all(...delIds) as BotDelegationRow[];
    const delsById = new Map<string, BotDelegationRecord>();
    for (const row of delRows) {
      const mapped = this.mapDelegationRow(row);
      delsById.set(mapped.delegationId, mapped);
    }
    const out: Array<{ task: BotTaskDbRow; delegation: BotDelegationRecord }> = [];
    for (const pair of pairs) {
      const task = tasksById.get(pair.task_id);
      const delegation = delsById.get(pair.delegation_id);
      if (task && delegation) {
        out.push({ task, delegation });
      }
    }
    return out;
  }

  setDelegationLastNotifiedTaskStatus(delegationId: string, status: string): void {
    if (this.closed || !delegationId.trim()) return;
    this.db
      .prepare(`UPDATE bot_delegations SET last_notified_task_status = ? WHERE delegation_id = ?`)
      .run(status, delegationId.trim());
    this.bumpTaskWriteGen();
  }

  touchActiveDelegationUpdatedAtByThread(
    threadId: string,
    updatedAt: string = new Date().toISOString(),
  ): void {
    if (this.closed || !threadId.trim()) return;
    this.db
      .prepare(
        `UPDATE bot_delegations
         SET updated_at = ?
         WHERE bot_thread_id = ? AND status = 'running'`,
      )
      .run(updatedAt, threadId.trim());
  }

  updateDelegationStatus(
    delegationId: string,
    patch: {
      status: BotDelegationStatus;
      verdict?: BotReviewVerdict | null;
      resultSummary?: string | null;
      outcomeKind?: BotDelegationOutcomeKind | null;
      completedAt?: string | null;
      updatedAt?: string;
    },
  ): BotDelegationRecord | null {
    if (this.closed) return null;
    const updatedAt = patch.updatedAt ?? new Date().toISOString();
    const sets: string[] = ["status = ?", "updated_at = ?"];
    const args: Array<string | null> = [patch.status, updatedAt];
    if (patch.verdict !== undefined) {
      sets.push("verdict = ?");
      args.push(patch.verdict);
    }
    if (patch.resultSummary !== undefined) {
      sets.push("result_summary = ?");
      args.push(patch.resultSummary);
    }
    if (patch.outcomeKind !== undefined) {
      sets.push("outcome_kind = ?");
      args.push(patch.outcomeKind);
    }
    if (patch.completedAt !== undefined) {
      sets.push("completed_at = ?");
      args.push(patch.completedAt);
    }
    args.push(delegationId);
    this.db
      .prepare(`UPDATE bot_delegations SET ${sets.join(", ")} WHERE delegation_id = ?`)
      .run(...args);
    this.bumpTaskWriteGen();
    return this.getDelegation(delegationId);
  }

  markDelegationSyncFallback(delegationId: string): boolean {
    if (this.closed || !delegationId.trim()) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_delegations
         SET sync_fallback = 1
         WHERE delegation_id = ? AND sync_fallback = 0`,
      )
      .run(delegationId.trim());
    const changed = Number(res.changes) > 0;
    if (changed) {
      this.bumpTaskWriteGen();
    }
    return changed;
  }

  listUndeliveredTerminalDelegations(options?: {
    maxAttempts?: number;
    limit?: number;
  }): BotDelegationRecord[] {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 100)));
    if (options?.maxAttempts !== undefined) {
      const rows = this.db
        .prepare(
          `SELECT ${DELEGATION_SELECT_COLS}
           FROM bot_delegations
           WHERE status IN ('completed', 'failed', 'canceled')
             AND callback_delivered = 0
             AND callback_attempts < ?
             AND COALESCE(callback_retryability, '') != 'permanent'
             -- Transitional read-only fallback for pre-v16 rows without callback_retryability; remove 1 week after release.
             AND (
               callback_retryability IS NOT NULL
               OR callback_last_error IS NULL
               OR callback_last_error NOT LIKE '[permanent]%'
             )
           ORDER BY COALESCE(callback_next_retry_at, updated_at) ASC, updated_at ASC, rowid ASC
           LIMIT ?`,
        )
        .all(Math.max(1, Math.floor(options.maxAttempts)), bounded) as BotDelegationRow[];
      return rows.map((row) => this.mapDelegationRow(row));
    }
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE status IN ('completed', 'failed', 'canceled')
           AND callback_delivered = 0
         ORDER BY updated_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(bounded) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  getLastTriggerRunAt(botId: string, triggerId: string): string | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT created_at
         FROM bot_trigger_runs
         WHERE bot_id = ? AND trigger_id = ? AND status IN ('queued', 'completed', 'canceled')
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(botId, triggerId) as { created_at?: string | null } | undefined;
    return typeof row?.created_at === "string" ? row.created_at : null;
  }

  getLastTriggerRunAtForCooldown(
    botId: string,
    triggerId: string,
    cooldownKey: string | null,
  ): string | null {
    if (this.closed) return null;
    const normalizedKey = cooldownKey?.trim() || null;
    const row = normalizedKey
      ? (this.db
          .prepare(
            `SELECT created_at
             FROM bot_trigger_runs
             WHERE bot_id = ? AND trigger_id = ? AND cooldown_key = ? AND status IN ('queued', 'completed', 'canceled')
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(botId, triggerId, normalizedKey) as { created_at?: string | null } | undefined)
      : (this.db
          .prepare(
            `SELECT created_at
             FROM bot_trigger_runs
             WHERE bot_id = ? AND trigger_id = ? AND cooldown_key IS NULL AND status IN ('queued', 'completed', 'canceled')
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(botId, triggerId) as { created_at?: string | null } | undefined);
    return typeof row?.created_at === "string" ? row.created_at : null;
  }

  /**
   * Latest `created_at` for an explicit `(botId, triggerId, cooldownKey)` regardless of status,
   * so failed/blocked rerun attempts also enforce the 30s cooldown via `idx_bot_trigger_runs_cooldown`.
   */
  getLatestTriggerRunCreatedAtForCooldown(
    botId: string,
    triggerId: string,
    cooldownKey: string,
  ): string | null {
    if (this.closed) return null;
    const normalizedKey = cooldownKey.trim();
    if (!normalizedKey) return null;
    const row = this.db
      .prepare(
        `SELECT created_at
         FROM bot_trigger_runs
         WHERE bot_id = ? AND trigger_id = ? AND cooldown_key = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(botId, triggerId, normalizedKey) as { created_at?: string | null } | undefined;
    return typeof row?.created_at === "string" ? row.created_at : null;
  }

  listLatestScheduleRerunTimestampsForBots(
    botIds: readonly string[],
    sinceIso: string,
  ): Map<string, string> {
    const out = new Map<string, string>();
    if (this.closed || botIds.length === 0) return out;
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT bot_id, trigger_id, MAX(created_at) AS latest_at
         FROM bot_trigger_runs
         WHERE bot_id IN (${placeholders})
           AND trigger_id IS NOT NULL
           AND cooldown_key = 'schedule_rerun:' || trigger_id
           AND created_at >= ?
         GROUP BY bot_id, trigger_id`,
      )
      .all(...unique, sinceIso) as Array<{
      bot_id?: string | null;
      trigger_id?: string | null;
      latest_at?: string | null;
    }>;
    for (const row of rows) {
      if (row.bot_id && row.trigger_id && typeof row.latest_at === "string") {
        out.set(`${row.bot_id}\0${row.trigger_id}`, row.latest_at);
      }
    }
    return out;
  }

  pruneExpiredEmittedPrEvents(cutoffIso: string): number {
    if (this.closed) return 0;
    const cutoffMs = Date.parse(cutoffIso);
    if (!Number.isFinite(cutoffMs)) {
      return 0;
    }
    const normalizedCutoff = new Date(cutoffMs).toISOString();
    const res = this.db
      .prepare(`DELETE FROM bot_emitted_pr_events WHERE created_at < ?`)
      .run(normalizedCutoff);
    return Number(res.changes ?? 0);
  }

  hasEmittedPrEvent(prKey: string): boolean {
    if (this.closed) return false;
    const normalizedKey = prKey.trim().toLowerCase();
    if (!normalizedKey) return false;
    const row = this.db
      .prepare(`SELECT 1 FROM bot_emitted_pr_events WHERE pr_key = ? LIMIT 1`)
      .get(normalizedKey);
    return Boolean(row);
  }

  listPendingEvolutionProposalsForBots(
    botIds: readonly string[],
    options?: { target?: BotEvolutionTarget; limit?: number },
  ): BotEvolutionProposal[] {
    if (this.closed || botIds.length === 0) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 500)));
    const placeholders = botIds.map(() => "?").join(", ");
    const rows = options?.target
      ? (this.db
          .prepare(
            `SELECT ${EVO_SELECT_COLS}
             FROM bot_evolution_proposals
             WHERE status = 'pending' AND bot_id IN (${placeholders}) AND target = ?
             ORDER BY created_at DESC
             LIMIT ?`,
          )
          .all(...botIds, options.target, bounded) as unknown as BotEvolutionRow[])
      : (this.db
          .prepare(
            `SELECT ${EVO_SELECT_COLS}
             FROM bot_evolution_proposals
             WHERE status = 'pending' AND bot_id IN (${placeholders})
             ORDER BY created_at DESC
             LIMIT ?`,
          )
          .all(...botIds, bounded) as unknown as BotEvolutionRow[]);
    return rows.map(mapEvolutionRow);
  }

  listEvolutionHistoryForBots(
    botIds: readonly string[],
    options?: {
      status?: "accepted" | "rejected" | "superseded" | "rolled_back";
      target?: BotEvolutionTarget;
      risk?: BotEvolutionRiskTier;
      from?: string;
      to?: string;
      limit?: number;
    },
  ): BotEvolutionProposal[] {
    if (this.closed || botIds.length === 0) return [];
    const bounded = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 100)));
    const placeholders = botIds.map(() => "?").join(", ");
    const clauses: string[] = [`bot_id IN (${placeholders})`, `status != 'pending'`];
    const params: Array<string | number> = [...botIds];

    if (options?.status) {
      clauses.push(`status = ?`);
      params.push(options.status);
    }
    if (options?.target) {
      clauses.push(`target = ?`);
      params.push(options.target);
    }
    if (options?.risk) {
      if (options.risk === "low") {
        clauses.push(`target = 'knowledge'`);
      } else if (options.risk === "medium") {
        clauses.push(`target = 'private_skill'`);
      } else {
        clauses.push(`target IN ('user_override', 'agents', 'soul')`);
      }
    }
    if (options?.from) {
      clauses.push(`COALESCE(decided_at, created_at) >= ?`);
      params.push(options.from);
    }
    if (options?.to) {
      clauses.push(`COALESCE(decided_at, created_at) <= ?`);
      params.push(options.to);
    }

    const rows = this.db
      .prepare(
        `SELECT ${EVO_SELECT_COLS}
         FROM bot_evolution_proposals
         WHERE ${clauses.join(" AND ")}
         ORDER BY COALESCE(rolled_back_at, decided_at, created_at) DESC, created_at DESC
         LIMIT ?`,
      )
      .all(...params, bounded) as unknown as BotEvolutionRow[];
    return rows.map(mapEvolutionRow);
  }

  listPendingEvolutionSummariesForBots(
    botIds: readonly string[],
    limit = 200,
  ): Array<{
    proposalId: string;
    botId: string;
    target: BotEvolutionTarget;
    skillId: string | null;
    targetPath?: string | null;
    title: string;
    createdAt: string;
  }> {
    if (this.closed || botIds.length === 0) return [];
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const placeholders = botIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT proposal_id, bot_id, target, skill_id, target_path, title, created_at
         FROM bot_evolution_proposals
         WHERE status = 'pending' AND bot_id IN (${placeholders})
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...botIds, bounded) as Array<{
      proposal_id: string;
      bot_id: string;
      target: string;
      skill_id: string | null;
      target_path: string | null;
      title: string;
      created_at: string;
    }>;

    return rows.map((row) => ({
      proposalId: row.proposal_id,
      botId: row.bot_id,
      target: parseEvolutionTarget(row.target),
      skillId: row.skill_id,
      ...(row.target_path ? { targetPath: row.target_path } : {}),
      title: row.title,
      createdAt: row.created_at,
    }));
  }

  listRecentDelegationsForBots(
    botIds: readonly string[],
    sinceIso: string,
    limit = 100,
  ): BotDelegationRecord[] {
    if (this.closed || botIds.length === 0) return [];
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
    const placeholders = botIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE bot_id IN (${placeholders})
           AND COALESCE(completed_at, updated_at, created_at) >= ?
         ORDER BY COALESCE(completed_at, updated_at, created_at) DESC
         LIMIT ?`,
      )
      .all(...botIds, sinceIso, bounded) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  listRecentTriggerRunsForBots(
    botIds: readonly string[],
    sinceIso: string,
    limit = 100,
    options?: { includeUnsettled?: boolean },
  ): BotTriggerRunRecord[] {
    if (this.closed || botIds.length === 0) return [];
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const placeholders = unique.map(() => "?").join(", ");
    const includeUnsettled = options?.includeUnsettled === true;
    const windowClause = includeUnsettled
      ? `(status = 'queued' OR (settlement_status IS NOT NULL AND settled_at IS NULL) OR created_at >= ?)`
      : `created_at >= ?`;
    const orderByClause = includeUnsettled
      ? `CASE WHEN status = 'queued' OR (settlement_status IS NOT NULL AND settled_at IS NULL) THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC`
      : `created_at DESC, rowid DESC`;
    const rows = this.db
      .prepare(
        `SELECT run_id, bot_id, source, trigger_id, status, summary, delivery, fallback_reason, thread_id, task_id, created_at
         FROM bot_trigger_runs
         WHERE bot_id IN (${placeholders})
           AND source != 'delegation'
           AND (trigger_id IS NULL OR trigger_id NOT LIKE 'dispatch:%')
           AND source NOT LIKE 'dispatch:%'
           AND ${windowClause}
         ORDER BY ${orderByClause}
         LIMIT ?`,
      )
      .all(...unique, sinceIso, bounded) as Array<{
      run_id: string;
      bot_id: string;
      source: string;
      trigger_id: string | null;
      status: string;
      summary: string;
      delivery: string | null;
      fallback_reason: string | null;
      thread_id: string | null;
      task_id: string | null;
      created_at: string;
    }>;

    return rows.map((row) => {
      const delivery = parseTriggerRunDelivery(row.delivery);
      return {
        runId: row.run_id,
        botId: row.bot_id,
        source: row.source as BotTriggerSource,
        triggerId: row.trigger_id,
        status: row.status as BotTriggerRunStatus,
        summary: row.summary,
        ...(delivery ? { delivery } : {}),
        ...(row.fallback_reason ? { fallbackReason: row.fallback_reason } : {}),
        ...(row.thread_id ? { threadId: row.thread_id } : {}),
        ...(row.task_id ? { taskId: row.task_id } : {}),
        createdAt: row.created_at,
      };
    });
  }

  indexMemoryDoc(botId: string, relPath: string, content: string, updatedAt: string): void {
    if (this.closed) return;
    const bytes = Buffer.byteLength(content, "utf8");
    const classified = classifyMemoryRelPath(relPath);
    this.db
      .prepare(
        `INSERT INTO bot_memory_docs (bot_id, rel_path, content, bytes, updated_at, scope, owner_member_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bot_id, rel_path) DO UPDATE SET
           content = excluded.content,
           bytes = excluded.bytes,
           updated_at = excluded.updated_at,
           scope = excluded.scope,
           owner_member_id = excluded.owner_member_id`,
      )
      .run(botId, relPath, content, bytes, updatedAt, classified.scope, classified.ownerMemberId);

    if (this.ftsEnabled) {
      this.db
        .prepare(`DELETE FROM bot_memory_fts WHERE bot_id = ? AND rel_path = ?`)
        .run(botId, relPath);
      this.db
        .prepare(`INSERT INTO bot_memory_fts (bot_id, rel_path, content) VALUES (?, ?, ?)`)
        .run(botId, relPath, content);
    }
  }

  removeMemoryDoc(botId: string, relPath: string): void {
    if (this.closed) return;
    this.db
      .prepare(`DELETE FROM bot_memory_docs WHERE bot_id = ? AND rel_path = ?`)
      .run(botId, relPath);
    if (this.ftsEnabled) {
      this.db
        .prepare(`DELETE FROM bot_memory_fts WHERE bot_id = ? AND rel_path = ?`)
        .run(botId, relPath);
    }
  }

  syncBotMemoryIndex(botId: string): void {
    if (this.closed) return;
    const existingRows = this.db
      .prepare(`SELECT rel_path, bytes, updated_at FROM bot_memory_docs WHERE bot_id = ?`)
      .all(botId) as Array<{ rel_path: string; bytes: number; updated_at: string }>;
    const existingByPath = new Map(existingRows.map((row) => [row.rel_path, row]));
    let ftsConsistent = true;
    if (this.ftsEnabled && existingRows.length > 0) {
      const ftsRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM bot_memory_fts WHERE bot_id = ?`)
        .get(botId) as { cnt: number } | undefined;
      ftsConsistent = (ftsRow?.cnt ?? 0) === existingRows.length;
    }
    const seen = new Set<string>();

    const core = this.botStore.readCoreMemory(botId);
    if (core.content.length > 0) {
      const existing = existingByPath.get("MEMORY.md");
      if (
        !ftsConsistent ||
        !existing ||
        existing.bytes !== core.bytes ||
        existing.updated_at !== core.updatedAt
      ) {
        this.indexMemoryDoc(botId, "MEMORY.md", core.content, core.updatedAt);
      }
      seen.add("MEMORY.md");
    }

    const archives = this.botStore.listArchiveMemories(botId, { includePrivate: true });
    for (const doc of archives) {
      const existing = existingByPath.get(doc.relPath);
      if (
        ftsConsistent &&
        existing &&
        existing.bytes === doc.bytes &&
        existing.updated_at === doc.updatedAt
      ) {
        seen.add(doc.relPath);
        continue;
      }
      const loaded = this.botStore.readArchiveMemory(botId, doc.relPath);
      if (loaded) {
        this.indexMemoryDoc(botId, loaded.relPath, loaded.content, loaded.updatedAt);
        seen.add(loaded.relPath);
      }
    }

    for (const row of existingRows) {
      if (!seen.has(row.rel_path)) {
        this.removeMemoryDoc(botId, row.rel_path);
      }
    }
  }

  searchMemory(
    botId: string,
    query: string,
    limit = 20,
    access?: BotMemoryAccessContext,
  ): BotMemorySearchHit[] {
    if (this.closed) return [];
    this.syncBotMemoryIndex(botId);
    const trimmedQuery = query.trim();
    const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const normAccess = normalizeMemoryAccess(access);
    const scopeClause = normAccess.allowPrivate
      ? `(d.scope != 'private' OR d.owner_member_id = ?)`
      : `d.scope != 'private'`;
    const scopeArgs: string[] = normAccess.allowPrivate ? [normAccess.memberId!] : [];

    type SearchRow = {
      rel_path: string;
      content: string;
      bytes: number;
      updated_at: string;
      scope: string;
      owner_member_id: string | null;
      rank?: number | null;
    };

    const mapHit = (row: SearchRow, needle: string): BotMemorySearchHit => ({
      relPath: row.rel_path,
      snippet: buildSnippet(row.content, needle),
      updatedAt: row.updated_at,
      bytes: row.bytes,
      scope:
        row.scope === "core" ||
        row.scope === "daily" ||
        row.scope === "topic" ||
        row.scope === "private"
          ? row.scope
          : "shared",
      ownerMemberId: row.owner_member_id ?? null,
    });

    if (!trimmedQuery) {
      const rows = this.db
        .prepare(
          `SELECT d.rel_path, d.content, d.bytes, d.updated_at, d.scope, d.owner_member_id
           FROM bot_memory_docs d
           WHERE d.bot_id = ? AND ${scopeClause}
           ORDER BY d.updated_at DESC
           LIMIT ?`,
        )
        .all(botId, ...scopeArgs, boundedLimit) as SearchRow[];
      return rows.map((row) => mapHit(row, ""));
    }

    const candidateLimit = Math.max(boundedLimit * 5, 100);
    const rankAndMap = (
      rows: SearchRow[],
      getRelevance: (row: SearchRow) => number,
    ): BotMemorySearchHit[] => {
      const nowMs = Date.now();
      return rows
        .map((row) => ({
          row,
          score: computeMemorySearchScore({
            relPath: row.rel_path,
            updatedAt: row.updated_at,
            relevance: getRelevance(row),
            nowMs,
          }),
        }))
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (b.row.updated_at !== a.row.updated_at) {
            return b.row.updated_at > a.row.updated_at ? 1 : -1;
          }
          if (a.row.rel_path < b.row.rel_path) return -1;
          if (a.row.rel_path > b.row.rel_path) return 1;
          return 0;
        })
        .slice(0, boundedLimit)
        .map(({ row }) => mapHit(row, trimmedQuery));
    };

    const { ftsTokens, likeTokens, allTokens } = partitionMemorySearchTokens(trimmedQuery);
    const lowerAllTokens = allTokens.map((t) => t.toLowerCase());

    if (this.ftsEnabled && ftsTokens.length > 0) {
      const ftsQuery = buildSafeFtsMatchQuery(ftsTokens);
      if (ftsQuery) {
        const extraLike = buildLikeTokenClauses(likeTokens);
        try {
          const rows = this.db
            .prepare(
              `SELECT d.rel_path, d.content, d.bytes, d.updated_at, d.scope, d.owner_member_id,
                      bm25(bot_memory_fts, 0.0, 5.0, 1.0) AS rank
               FROM bot_memory_fts f
               JOIN bot_memory_docs d
                 ON d.bot_id = f.bot_id AND d.rel_path = f.rel_path
               WHERE f.bot_id = ? AND ${scopeClause} AND bot_memory_fts MATCH ?
               ${extraLike.sql}
               ORDER BY rank
               LIMIT ?`,
            )
            .all(botId, ...scopeArgs, ftsQuery, ...extraLike.args, candidateLimit) as SearchRow[];
          return rankAndMap(rows, (row) =>
            typeof row.rank === "number" && Number.isFinite(row.rank)
              ? Math.max(0.01, -row.rank)
              : 1.0,
          );
        } catch {
          // Fall back to LIKE query below if FTS match expression fails
        }
      }
    }

    const fallbackLike = buildLikeTokenClauses(allTokens);
    const rows = this.db
      .prepare(
        `SELECT d.rel_path, d.content, d.bytes, d.updated_at, d.scope, d.owner_member_id
         FROM bot_memory_docs d
         WHERE d.bot_id = ? AND ${scopeClause}
         ${fallbackLike.sql}
         ORDER BY d.updated_at DESC
         LIMIT ?`,
      )
      .all(botId, ...scopeArgs, ...fallbackLike.args, candidateLimit) as SearchRow[];

    return rankAndMap(rows, (row) => {
      const lowerPath = row.rel_path.toLowerCase();
      return lowerAllTokens.some((token) => lowerPath.includes(token)) ? 1.5 : 1.0;
    });
  }

  createBotMemoryTools(
    botId: string,
    memoryPolicy: BotMemoryPolicy,
    access?: BotMemoryAccessProvider,
  ): AgentToolDefinition[] {
    if (memoryPolicy.mode === "mcp") {
      return [];
    }

    const resolveCurrentAccess = () =>
      normalizeMemoryAccess(typeof access === "function" ? access() : access);
    const checkPrivateAccess = (relPath: string): string | null => {
      const classified = classifyMemoryRelPath(relPath);
      if (classified.scope !== "private") {
        return null;
      }
      const normAccess = resolveCurrentAccess();
      if (!normAccess.allowPrivate || classified.ownerMemberId !== normAccess.memberId) {
        return "Permission denied: private memory under memory/private/<memberId>/ is isolated from shared threads and other members.";
      }
      return null;
    };

    const readTool = defineAgentTool({
      name: "bot_memory_read",
      title: "Read Bot Memory",
      description: "Read the bot's core MEMORY.md or an archived markdown file under memory/*.md.",
      input: z.object({
        relPath: z
          .string()
          .trim()
          .optional()
          .describe(
            "Relative path such as 'MEMORY.md', 'memory/daily/2026-12-16.md', or 'memory/topics/runbook.md'. Defaults to MEMORY.md.",
          ),
      }),
      execute: ({ relPath }) => {
        const target = relPath?.trim() || "MEMORY.md";
        if (target === "MEMORY.md") {
          const core = this.botStore.readCoreMemory(botId);
          return {
            text: core.content || "(MEMORY.md is currently empty)",
            structuredContent: {
              relPath: "MEMORY.md",
              bytes: core.bytes,
              updatedAt: core.updatedAt,
              content: core.content,
            },
          };
        }
        const normalizedTarget = normalizeArchiveMemoryRelPath(target);
        const deniedMsg = checkPrivateAccess(normalizedTarget);
        if (deniedMsg) {
          return { isError: true, text: deniedMsg };
        }
        const doc = this.botStore.readArchiveMemory(botId, normalizedTarget);
        if (!doc) {
          return {
            isError: true,
            text: `Memory file not found: ${normalizedTarget}`,
          };
        }
        return {
          text: doc.content,
          structuredContent: doc,
        };
      },
    });

    const writeTool = defineAgentTool({
      name: "bot_memory_write",
      title: "Write Bot Memory",
      description:
        'Persist durable facts to root MEMORY.md (must pass target="core"), daily logs under memory/daily/YYYY-MM-DD.md, or notes under memory/topics/<topic>.md. Supports mode="append" (default; appends content, omitting relPath defaults to today\'s memory/daily/YYYY-MM-DD.md), mode="replace" (full overwrite), and mode="str_replace" (exact literal single-match edit using oldText and newText; empty newText deletes the match; fail-closed if the file is missing, parameters are invalid, or oldText matches 0 or >1 times including overlaps). Before mode="replace" or mode="str_replace" overwrites an existing file with different content, the previous content is automatically saved to a rolling snapshot outside memory/ (never indexed in SQLite FTS or counted in the MEMORY.md budget; fails closed if snapshot creation fails).',
      input: z.object({
        target: z.enum(["core", "archive"]).default("archive"),
        relPath: z
          .string()
          .trim()
          .optional()
          .describe(
            "Archive path when target='archive', e.g. 'memory/daily/2026-12-16.md' or 'memory/topics/deploy.md'. Omit to target today's memory/daily/YYYY-MM-DD.md. Never pass 'MEMORY.md' or 'memory/MEMORY.md' here; use target='core' for root MEMORY.md.",
          ),
        mode: z
          .enum(["append", "replace", "str_replace"])
          .default("append")
          .describe(
            'Write mode: "append" (default) appends content; "replace" overwrites the file after saving a snapshot when the file already exists and content changes; "str_replace" performs an exact literal single-match replacement using oldText and newText (fail-closed on missing file or 0 / >1 matches; snapshots before overwrite).',
          ),
        content: z
          .string()
          .min(1)
          .max(65536)
          .optional()
          .describe(
            'Required non-empty content for mode="append" and mode="replace". Unused when mode="str_replace".',
          ),
        oldText: z
          .string()
          .min(1)
          .max(65536)
          .optional()
          .describe(
            'Required non-empty literal text to match exactly once when mode="str_replace" (regex is never used).',
          ),
        newText: z
          .string()
          .max(65536)
          .optional()
          .describe(
            'Required replacement string when mode="str_replace". Pass "" to delete the matched text.',
          ),
      }),
      execute: ({ target, relPath, mode, content, oldText, newText }) => {
        if (target === "core") {
          if (mode === "str_replace") {
            const existingMeta = this.botStore.readCoreMemoryWithMeta(botId, {
              rejectSymlink: true,
            });
            if (!existingMeta.exists) {
              return {
                isError: true,
                text: "Memory file not found: MEMORY.md",
              };
            }
            const replaced = applyExactLiteralReplace(
              existingMeta.content,
              oldText,
              newText,
              "MEMORY.md",
            );
            if (!replaced.ok) {
              return { isError: true, text: replaced.error };
            }
            if (replaced.unchanged) {
              return {
                text: `No changes to MEMORY.md (${existingMeta.bytes} bytes).`,
                structuredContent: {
                  relPath: "MEMORY.md",
                  bytes: existingMeta.bytes,
                  updatedAt: existingMeta.updatedAt,
                  unchanged: true,
                },
              };
            }
            const nextBytes = Buffer.byteLength(replaced.nextContent, "utf8");
            if (nextBytes > memoryPolicy.coreMemoryMaxBytes) {
              throw new Error(
                `MEMORY.md exceeds maxBytes (${nextBytes} > ${memoryPolicy.coreMemoryMaxBytes})`,
              );
            }
            this.botStore.saveMemorySnapshot(botId, "MEMORY.md", existingMeta.content);
            const saved = this.botStore.writeCoreMemory(
              botId,
              replaced.nextContent,
              memoryPolicy.coreMemoryMaxBytes,
            );
            this.indexMemoryDoc(botId, "MEMORY.md", replaced.nextContent, saved.updatedAt);
            return {
              text: `Updated MEMORY.md (${saved.bytes} bytes).`,
              structuredContent: { relPath: "MEMORY.md", ...saved },
            };
          }

          if (typeof content !== "string" || content.length === 0) {
            return {
              isError: true,
              text: `mode="${mode}" requires a non-empty string "content".`,
            };
          }
          if (mode === "replace") {
            const existingMeta = this.botStore.readCoreMemoryWithMeta(botId, {
              rejectSymlink: true,
            });
            const nextContent = `${content.trim()}\n`;
            if (existingMeta.exists && nextContent === existingMeta.content) {
              return {
                text: `No changes to MEMORY.md (${existingMeta.bytes} bytes).`,
                structuredContent: {
                  relPath: "MEMORY.md",
                  bytes: existingMeta.bytes,
                  updatedAt: existingMeta.updatedAt,
                  unchanged: true,
                },
              };
            }
            const nextBytes = Buffer.byteLength(nextContent, "utf8");
            if (nextBytes > memoryPolicy.coreMemoryMaxBytes) {
              throw new Error(
                `MEMORY.md exceeds maxBytes (${nextBytes} > ${memoryPolicy.coreMemoryMaxBytes})`,
              );
            }
            if (existingMeta.exists && nextContent !== existingMeta.content) {
              this.botStore.saveMemorySnapshot(botId, "MEMORY.md", existingMeta.content);
            }
            const saved = this.botStore.writeCoreMemory(
              botId,
              nextContent,
              memoryPolicy.coreMemoryMaxBytes,
            );
            this.indexMemoryDoc(botId, "MEMORY.md", nextContent, saved.updatedAt);
            return {
              text: `Updated MEMORY.md (${saved.bytes} bytes).`,
              structuredContent: { relPath: "MEMORY.md", ...saved },
            };
          }

          const existing = this.botStore.readCoreMemory(botId).content;
          const nextContent =
            existing.trim().length > 0
              ? `${existing.trimEnd()}\n\n${content.trim()}\n`
              : `${content.trim()}\n`;
          const saved = this.botStore.writeCoreMemory(
            botId,
            nextContent,
            memoryPolicy.coreMemoryMaxBytes,
          );
          this.indexMemoryDoc(botId, "MEMORY.md", nextContent, saved.updatedAt);
          return {
            text: `Updated MEMORY.md (${saved.bytes} bytes).`,
            structuredContent: { relPath: "MEMORY.md", ...saved },
          };
        }

        const defaultDailyRel = `memory/daily/${new Date().toISOString().slice(0, 10)}.md`;
        const targetPath = normalizeArchiveMemoryRelPath(relPath?.trim() || defaultDailyRel);
        if (isReservedCoreMemoryArchivePath(targetPath)) {
          return {
            isError: true,
            text: ARCHIVE_CORE_MEMORY_WRITE_ERROR,
          };
        }
        const deniedMsg = checkPrivateAccess(targetPath);
        if (deniedMsg) {
          return { isError: true, text: deniedMsg };
        }

        if (mode === "str_replace") {
          const existingDoc = this.botStore.readArchiveMemory(botId, targetPath, {
            rejectSymlink: true,
          });
          if (!existingDoc) {
            return {
              isError: true,
              text: `Memory file not found: ${targetPath}`,
            };
          }
          const replaced = applyExactLiteralReplace(
            existingDoc.content,
            oldText,
            newText,
            existingDoc.relPath,
          );
          if (!replaced.ok) {
            return { isError: true, text: replaced.error };
          }
          if (replaced.unchanged) {
            return {
              text: `No changes to ${existingDoc.relPath} (${existingDoc.bytes} bytes).`,
              structuredContent: {
                relPath: existingDoc.relPath,
                bytes: existingDoc.bytes,
                updatedAt: existingDoc.updatedAt,
                unchanged: true,
              },
            };
          }
          this.botStore.saveMemorySnapshot(botId, existingDoc.relPath, existingDoc.content);
          const saved = this.botStore.writeArchiveMemory(
            botId,
            existingDoc.relPath,
            replaced.nextContent,
          );
          this.indexMemoryDoc(botId, saved.relPath, replaced.nextContent, saved.updatedAt);
          return {
            text: `Saved ${saved.relPath} (${saved.bytes} bytes).`,
            structuredContent: saved,
          };
        }

        if (typeof content !== "string" || content.length === 0) {
          return {
            isError: true,
            text: `mode="${mode}" requires a non-empty string "content".`,
          };
        }
        if (mode === "replace") {
          const existingDoc = this.botStore.readArchiveMemory(botId, targetPath, {
            rejectSymlink: true,
          });
          const nextContent = `${content.trim()}\n`;
          if (existingDoc && nextContent === existingDoc.content) {
            return {
              text: `No changes to ${existingDoc.relPath} (${existingDoc.bytes} bytes).`,
              structuredContent: {
                relPath: existingDoc.relPath,
                bytes: existingDoc.bytes,
                updatedAt: existingDoc.updatedAt,
                unchanged: true,
              },
            };
          }
          if (existingDoc && nextContent !== existingDoc.content) {
            this.botStore.saveMemorySnapshot(botId, existingDoc.relPath, existingDoc.content);
          }
          const saved = this.botStore.writeArchiveMemory(botId, targetPath, nextContent);
          this.indexMemoryDoc(botId, saved.relPath, nextContent, saved.updatedAt);
          return {
            text: `Saved ${saved.relPath} (${saved.bytes} bytes).`,
            structuredContent: saved,
          };
        }

        const existing = this.botStore.readArchiveMemory(botId, targetPath)?.content ?? "";
        const nextContent =
          existing.trim().length > 0
            ? `${existing.trimEnd()}\n\n${content.trim()}\n`
            : `${content.trim()}\n`;
        const saved = this.botStore.writeArchiveMemory(botId, targetPath, nextContent);
        this.indexMemoryDoc(botId, saved.relPath, nextContent, saved.updatedAt);
        return {
          text: `Saved ${saved.relPath} (${saved.bytes} bytes).`,
          structuredContent: saved,
        };
      },
    });

    const searchTool = defineAgentTool({
      name: "bot_memory_search",
      title: "Search Bot Memory",
      description:
        "Search the bot's local MEMORY.md and accessible memory/*.md files using SQLite full-text search.",
      input: z.object({
        query: z.string().trim().min(1).max(256),
        limit: z.number().int().min(1).max(30).default(10),
      }),
      execute: ({ query, limit }) => {
        const hits = this.searchMemory(botId, query, limit, resolveCurrentAccess());
        if (hits.length === 0) {
          return {
            text: `No local memory hits for "${query}".`,
            structuredContent: { hits: [] },
          };
        }
        const summary = hits
          .map((hit, idx) => `${idx + 1}. [${hit.relPath}] ${hit.snippet}`)
          .join("\n");
        return {
          text: summary,
          structuredContent: { hits },
        };
      },
    });

    return [readTool, writeTool, searchTool];
  }

  // ============================= Unified Bot Tasks =============================

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors
      }
      throw error;
    }
  }

  private mapBotTaskRow(row: Record<string, unknown>): BotTaskDbRow {
    let acceptanceCriteria: BotTaskAcceptanceCriterion[] = [];
    if (typeof row.acceptance_criteria_json === "string" && row.acceptance_criteria_json.trim()) {
      try {
        const parsed = JSON.parse(row.acceptance_criteria_json) as unknown;
        if (Array.isArray(parsed)) {
          acceptanceCriteria = normalizeAcceptanceCriteria(
            parsed as BotTaskAcceptanceCriterionInput[],
          );
        }
      } catch {
        acceptanceCriteria = [];
      }
    }
    const rawStatus = String(row.status ?? "pending");
    const status: BotTaskStatus =
      rawStatus === "in_progress" ||
      rawStatus === "waiting" ||
      rawStatus === "blocked" ||
      rawStatus === "done" ||
      rawStatus === "cancelled"
        ? rawStatus
        : "pending";
    const rawPrio = String(row.priority ?? "normal");
    const priority: BotTaskPriority =
      rawPrio === "urgent" || rawPrio === "high" || rawPrio === "low" ? rawPrio : "normal";
    const rawReqKind = String(row.requester_kind ?? "member");
    const requesterKind: BotTaskRequesterKind =
      rawReqKind === "bot" ||
      rawReqKind === "schedule" ||
      rawReqKind === "event" ||
      rawReqKind === "system"
        ? rawReqKind
        : "member";
    const rawSource = row.auto_create_source;
    const autoCreateSource: BotTaskAutoCreateSource | null =
      rawSource === "dispatch" ||
      rawSource === "delegation" ||
      rawSource === "delegation_caller_backfill" ||
      rawSource === "handoff" ||
      rawSource === "native_create_agent_hook" ||
      rawSource === "schedule"
        ? rawSource
        : null;

    return {
      taskId: String(row.task_id ?? ""),
      rootTaskId: String(row.root_task_id ?? row.task_id ?? ""),
      parentTaskId: typeof row.parent_task_id === "string" ? row.parent_task_id : null,
      title: String(row.title ?? ""),
      summary: typeof row.summary === "string" ? row.summary : "",
      status,
      priority,
      ownerBotId: String(row.owner_bot_id ?? ""),
      requesterKind,
      requesterId: typeof row.requester_id === "string" ? row.requester_id : null,
      sourceThreadId: typeof row.source_thread_id === "string" ? row.source_thread_id : null,
      sourceAgentId: typeof row.source_agent_id === "string" ? row.source_agent_id : null,
      sourceScheduleId: typeof row.source_schedule_id === "string" ? row.source_schedule_id : null,
      sourceTriggerRunId:
        typeof row.source_trigger_run_id === "string" ? row.source_trigger_run_id : null,
      openspecRef: typeof row.openspec_ref === "string" ? row.openspec_ref : null,
      blockedReason: typeof row.blocked_reason === "string" ? row.blocked_reason : null,
      iconKey: normalizeBotTaskIconKey(row.icon_key),
      acceptanceCriteria,
      autoCreated: Number(row.auto_created ?? 0) === 1,
      autoCreateSource,
      startedAt: typeof row.started_at === "string" ? row.started_at : null,
      completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
      lastReconcileFingerprint:
        typeof row.last_reconcile_fingerprint === "string" ? row.last_reconcile_fingerprint : null,
      lastReconcileNudgedAt:
        typeof row.last_reconcile_nudged_at === "string" ? row.last_reconcile_nudged_at : null,
    };
  }

  private getTaskInner(taskId: string): BotTaskDbRow | null {
    const row = this.db.prepare(`SELECT * FROM bot_tasks WHERE task_id = ?`).get(taskId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBotTaskRow(row) : null;
  }

  private getParentIdInner = (taskId: string): string | null => {
    const row = this.db
      .prepare(`SELECT parent_task_id FROM bot_tasks WHERE task_id = ?`)
      .get(taskId) as { parent_task_id?: string | null } | undefined;
    return typeof row?.parent_task_id === "string" ? row.parent_task_id : null;
  };

  private getChildIdsInner = (taskId: string): string[] => {
    const rows = this.db
      .prepare(`SELECT task_id FROM bot_tasks WHERE parent_task_id = ? ORDER BY created_at ASC`)
      .all(taskId) as Array<{ task_id: string }>;
    return rows.map((r) => r.task_id);
  };

  private getDependsOnIdsInner = (taskId: string): string[] => {
    const rows = this.db
      .prepare(`SELECT depends_on_task_id FROM bot_task_dependencies WHERE task_id = ?`)
      .all(taskId) as Array<{ depends_on_task_id: string }>;
    return rows.map((r) => r.depends_on_task_id);
  };

  private insertTaskEventInner(input: {
    taskId: string;
    eventKind: BotTaskEventKind;
    actorKind: BotTaskActorKind;
    actorId?: string | null;
    fromStatus?: BotTaskStatus | null;
    toStatus?: BotTaskStatus | null;
    fromBotId?: string | null;
    toBotId?: string | null;
    summary: string;
    detailJson?: string | null;
    createdAt: string;
  }): BotTaskEvent {
    const eventId = `tev_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const cleanSummary = input.summary.slice(0, 500);
    this.db
      .prepare(
        `INSERT INTO bot_task_events (
           event_id, task_id, event_kind, actor_kind, actor_id,
           from_status, to_status, from_bot_id, to_bot_id, summary, detail_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        input.taskId,
        input.eventKind,
        input.actorKind,
        input.actorId ?? null,
        input.fromStatus ?? null,
        input.toStatus ?? null,
        input.fromBotId ?? null,
        input.toBotId ?? null,
        cleanSummary,
        input.detailJson ?? null,
        input.createdAt,
      );
    this.bumpTaskWriteGen();
    return {
      eventId,
      taskId: input.taskId,
      eventKind: input.eventKind,
      actorKind: input.actorKind,
      actorId: input.actorId ?? null,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      fromBotId: input.fromBotId ?? null,
      toBotId: input.toBotId ?? null,
      summary: cleanSummary,
      detailJson: input.detailJson ?? null,
      createdAt: input.createdAt,
    };
  }

  private addTaskLinkInner(input: {
    taskId: string;
    kind: BotTaskLinkKind;
    targetId: string;
    hostId?: string | null;
    workspaceId?: string | null;
    targetBotId?: string | null;
    relation?: BotTaskLinkRelation;
    label?: string | null;
    createdAt: string;
  }): { link: BotTaskLink; deduplicated: boolean } {
    const existing = this.db
      .prepare(`SELECT * FROM bot_task_links WHERE task_id = ? AND kind = ? AND target_id = ?`)
      .get(input.taskId, input.kind, input.targetId) as Record<string, unknown> | undefined;
    if (existing) {
      return { link: this.mapTaskLinkRow(existing), deduplicated: true };
    }
    const linkId = `tlk_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const relation = input.relation ?? "executes";
    this.db
      .prepare(
        `INSERT INTO bot_task_links (
           link_id, task_id, kind, target_id, host_id, workspace_id, target_bot_id,
           relation, label, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        linkId,
        input.taskId,
        input.kind,
        input.targetId,
        input.hostId ?? null,
        input.workspaceId ?? null,
        input.targetBotId ?? null,
        relation,
        input.label ? input.label.slice(0, 160) : null,
        input.createdAt,
      );
    this.bumpTaskWriteGen();
    const created = this.db
      .prepare(`SELECT * FROM bot_task_links WHERE link_id = ?`)
      .get(linkId) as Record<string, unknown>;
    return { link: this.mapTaskLinkRow(created), deduplicated: false };
  }

  private addTaskDeliverableInner(
    taskId: string,
    item: BotTaskDeliverableInput & { createdBy?: string | null },
    createdAt: string,
  ): { deliverable: BotTaskDeliverable; deduplicated: boolean } {
    const cleanRef = item.ref.trim().slice(0, 500);
    const existing = this.db
      .prepare(`SELECT * FROM bot_task_deliverables WHERE task_id = ? AND kind = ? AND ref = ?`)
      .get(taskId, item.kind, cleanRef) as Record<string, unknown> | undefined;
    if (existing) {
      return { deliverable: this.mapTaskDeliverableRow(existing), deduplicated: true };
    }
    const deliverableId = `tdl_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT INTO bot_task_deliverables (
           deliverable_id, task_id, kind, label, ref, workspace_id, agent_id, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        deliverableId,
        taskId,
        item.kind,
        item.label.trim().slice(0, 160),
        cleanRef,
        item.workspaceId?.trim() || null,
        item.agentId?.trim() || null,
        item.createdBy?.trim() || null,
        createdAt,
      );
    this.bumpTaskWriteGen();
    const created = this.db
      .prepare(`SELECT * FROM bot_task_deliverables WHERE deliverable_id = ?`)
      .get(deliverableId) as Record<string, unknown>;
    return { deliverable: this.mapTaskDeliverableRow(created), deduplicated: false };
  }

  private mapTaskLinkRow(row: Record<string, unknown>): BotTaskLink {
    const kindRaw = String(row.kind ?? "agent");
    const kind: BotTaskLinkKind =
      kindRaw === "workspace" ||
      kindRaw === "delegation" ||
      kindRaw === "dispatch" ||
      kindRaw === "handoff" ||
      kindRaw === "thread"
        ? kindRaw
        : "agent";
    const relRaw = String(row.relation ?? "executes");
    const relation: BotTaskLinkRelation =
      relRaw === "delegates" ||
      relRaw === "hands_off" ||
      relRaw === "observes" ||
      relRaw === "origin"
        ? relRaw
        : "executes";
    return {
      linkId: String(row.link_id ?? ""),
      taskId: String(row.task_id ?? ""),
      kind,
      targetId: String(row.target_id ?? ""),
      hostId: typeof row.host_id === "string" ? row.host_id : null,
      workspaceId: typeof row.workspace_id === "string" ? row.workspace_id : null,
      targetBotId: typeof row.target_bot_id === "string" ? row.target_bot_id : null,
      relation,
      label: typeof row.label === "string" ? row.label : null,
      createdAt: String(row.created_at ?? ""),
      ...(typeof row.last_terminal_at === "string" ? { lastTerminalAt: row.last_terminal_at } : {}),
    };
  }

  private mapTaskDeliverableRow(row: Record<string, unknown>): BotTaskDeliverable {
    const kindRaw = String(row.kind ?? "note");
    const kind: BotTaskDeliverableKind =
      kindRaw === "pr" ||
      kindRaw === "commit" ||
      kindRaw === "file" ||
      kindRaw === "openspec" ||
      kindRaw === "url" ||
      kindRaw === "artifact"
        ? kindRaw
        : "note";
    return {
      deliverableId: String(row.deliverable_id ?? ""),
      taskId: String(row.task_id ?? ""),
      kind,
      label: String(row.label ?? ""),
      ref: String(row.ref ?? ""),
      workspaceId: typeof row.workspace_id === "string" ? row.workspace_id : null,
      agentId: typeof row.agent_id === "string" ? row.agent_id : null,
      createdBy: typeof row.created_by === "string" ? row.created_by : null,
      createdAt: String(row.created_at ?? ""),
    };
  }

  private mapTaskEventRow(row: Record<string, unknown>): BotTaskEvent {
    const kindRaw = String(row.event_kind ?? "updated");
    const eventKind: BotTaskEventKind =
      kindRaw === "created" ||
      kindRaw === "auto_created" ||
      kindRaw === "status_changed" ||
      kindRaw === "reassigned" ||
      kindRaw === "linked" ||
      kindRaw === "deliverable_added" ||
      kindRaw === "dispatched_to_bot" ||
      kindRaw === "progress_note" ||
      kindRaw === "decision_recorded" ||
      kindRaw === "decision_overridden"
        ? kindRaw
        : "updated";
    const actorRaw = String(row.actor_kind ?? "system");
    const actorKind: BotTaskActorKind =
      actorRaw === "member" || actorRaw === "bot" || actorRaw === "hook" ? actorRaw : "system";
    const parseOptStatus = (val: unknown): BotTaskStatus | null => {
      if (
        val === "pending" ||
        val === "in_progress" ||
        val === "waiting" ||
        val === "blocked" ||
        val === "done" ||
        val === "cancelled"
      ) {
        return val;
      }
      return null;
    };
    return {
      eventId: String(row.event_id ?? ""),
      taskId: String(row.task_id ?? ""),
      eventKind,
      actorKind,
      actorId: typeof row.actor_id === "string" ? row.actor_id : null,
      fromStatus: parseOptStatus(row.from_status),
      toStatus: parseOptStatus(row.to_status),
      fromBotId: typeof row.from_bot_id === "string" ? row.from_bot_id : null,
      toBotId: typeof row.to_bot_id === "string" ? row.to_bot_id : null,
      summary: String(row.summary ?? ""),
      detailJson: typeof row.detail_json === "string" ? row.detail_json : null,
      createdAt: String(row.created_at ?? ""),
    };
  }

  createTask(input: BotTaskCreateDbInput): BotTaskDbRow {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    return this.withImmediateTx(() => {
      const nowIso = input.nowIso?.trim() || new Date().toISOString();
      const taskId =
        input.taskId?.trim() ||
        `tsk_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const parentTaskId = input.parentTaskId?.trim() || null;
      let rootTaskId = taskId;

      if (parentTaskId) {
        const parent = this.getTaskInner(parentTaskId);
        if (!parent) {
          throw new Error(`Parent task '${parentTaskId}' not found`);
        }
        const reparentCheck = validateTaskParentReparenting({
          taskId,
          newParentTaskId: parentTaskId,
          getParentId: this.getParentIdInner,
          getChildIds: () => [],
          maxDepth: BOT_TASK_MAX_TREE_DEPTH,
        });
        if (!reparentCheck.ok || !reparentCheck.newRootTaskId) {
          throw new Error(reparentCheck.error || "Invalid parentTaskId");
        }
        rootTaskId = reparentCheck.newRootTaskId;
      }

      const uniqueDeps = Array.from(
        new Set((input.dependsOn ?? []).map((d) => d.trim()).filter(Boolean)),
      );
      for (const depId of uniqueDeps) {
        if (depId === taskId) {
          throw new Error(`Task '${taskId}' cannot depend on itself`);
        }
        if (!this.getTaskInner(depId)) {
          throw new Error(`Dependency task '${depId}' not found`);
        }
      }
      if (uniqueDeps.length > 0) {
        const cycle = detectTaskDependencyCycle(taskId, uniqueDeps, this.getDependsOnIdsInner);
        if (cycle) {
          throw new Error(`Task dependency cycle detected: ${cycle.join(" -> ")}`);
        }
      }

      const status: BotTaskStatus = input.status ?? "pending";
      const priority: BotTaskPriority = input.priority ?? "normal";
      const startedAt = status === "in_progress" ? nowIso : null;
      const completedAt = isBotTaskTerminalStatus(status) ? nowIso : null;
      const title = input.title.trim().slice(0, 160);
      const summary = (input.summary ?? "").slice(0, 4000);
      const criteria = normalizeAcceptanceCriteria(input.acceptanceCriteria, {
        actorId: input.eventActorId ?? input.requesterId ?? null,
        nowIso,
      });

      let iconKey: BotTaskIconKey | null = null;
      if (input.iconKey !== undefined && input.iconKey !== null) {
        if (!isBotTaskIconKey(input.iconKey)) {
          throw new Error(`Invalid iconKey '${String(input.iconKey)}'`);
        }
        iconKey = input.iconKey;
      }

      this.db
        .prepare(
          `INSERT INTO bot_tasks (
             task_id, root_task_id, parent_task_id, title, summary, status, priority,
             owner_bot_id, requester_kind, requester_id, source_thread_id, source_agent_id,
             source_schedule_id, source_trigger_run_id, openspec_ref, blocked_reason,
             icon_key, acceptance_criteria_json, auto_created, auto_create_source,
             started_at, completed_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          rootTaskId,
          parentTaskId,
          title,
          summary,
          status,
          priority,
          input.ownerBotId,
          input.requesterKind ?? "member",
          input.requesterId?.trim() || null,
          input.sourceThreadId?.trim() || null,
          input.sourceAgentId?.trim() || null,
          input.sourceScheduleId?.trim() || null,
          input.sourceTriggerRunId?.trim() || null,
          input.openspecRef?.trim() || null,
          input.blockedReason?.trim() || null,
          iconKey,
          JSON.stringify(criteria),
          input.autoCreated ? 1 : 0,
          input.autoCreateSource ?? null,
          startedAt,
          completedAt,
          nowIso,
          nowIso,
        );

      if (uniqueDeps.length > 0) {
        const insDep = this.db.prepare(
          `INSERT INTO bot_task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)`,
        );
        for (const depId of uniqueDeps) {
          insDep.run(taskId, depId, nowIso);
        }
      }

      if (input.initialLinks) {
        for (const linkInput of input.initialLinks) {
          this.addTaskLinkInner({
            taskId,
            kind: linkInput.kind,
            targetId: linkInput.targetId,
            hostId: linkInput.hostId,
            workspaceId: linkInput.workspaceId,
            targetBotId: linkInput.targetBotId,
            relation: linkInput.relation,
            label: linkInput.label,
            createdAt: nowIso,
          });
        }
      }

      this.insertTaskEventInner({
        taskId,
        eventKind: input.autoCreated ? "auto_created" : "created",
        actorKind: input.eventActorKind ?? (input.autoCreated ? "system" : "member"),
        actorId: input.eventActorId ?? input.requesterId ?? null,
        fromStatus: null,
        toStatus: status,
        fromBotId: null,
        toBotId: input.ownerBotId,
        summary:
          input.eventSummary ??
          (input.autoCreated ? `Auto-created task: ${title}` : `Created task: ${title}`),
        detailJson: input.eventDetailJson ?? null,
        createdAt: nowIso,
      });

      return this.getTaskInner(taskId)!;
    });
  }

  getTask(taskId: string): BotTaskDbRow | null {
    if (this.closed || !taskId.trim()) return null;
    return this.getTaskInner(taskId.trim());
  }

  getTaskDepth(taskId: string): number {
    if (this.closed || !taskId.trim()) return 0;
    let currentId: string | null = taskId.trim();
    if (!this.getTaskInner(currentId)) return 0;
    let depth = 0;
    const visited = new Set<string>();
    while (currentId && depth < 32) {
      if (visited.has(currentId)) break;
      visited.add(currentId);
      depth += 1;
      currentId = this.getParentIdInner(currentId);
    }
    return depth;
  }

  getTasksByIds(taskIds: readonly string[]): BotTaskDbRow[] {
    if (this.closed || taskIds.length === 0) return [];
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const out: BotTaskDbRow[] = [];
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT * FROM bot_tasks WHERE task_id IN (${placeholders})`)
        .all(...chunk) as Record<string, unknown>[];
      for (const r of rows) {
        out.push(this.mapBotTaskRow(r));
      }
    }
    return out;
  }

  listChildTasks(parentTaskId: string): BotTaskDbRow[] {
    if (this.closed || !parentTaskId.trim()) return [];
    const rows = this.db
      .prepare(`SELECT * FROM bot_tasks WHERE parent_task_id = ? ORDER BY created_at ASC`)
      .all(parentTaskId.trim()) as Record<string, unknown>[];
    return rows.map((r) => this.mapBotTaskRow(r));
  }

  listChildTasksForParents(parentTaskIds: readonly string[]): Map<string, BotTaskDbRow[]> {
    const out = new Map<string, BotTaskDbRow[]>();
    if (this.closed || parentTaskIds.length === 0) return out;
    const unique = Array.from(new Set(parentTaskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM bot_tasks
           WHERE parent_task_id IN (${placeholders})
           ORDER BY parent_task_id ASC, created_at ASC`,
        )
        .all(...chunk) as Record<string, unknown>[];
      for (const raw of rows) {
        const mapped = this.mapBotTaskRow(raw);
        if (!mapped.parentTaskId) continue;
        const list = out.get(mapped.parentTaskId) ?? [];
        list.push(mapped);
        out.set(mapped.parentTaskId, list);
      }
    }
    return out;
  }

  listWaitingTasksForPrReconcile(
    options:
      | number
      | {
          limit?: number;
          cursor?: { updatedAt: string; taskId: string } | null;
        } = 50,
  ): BotTaskDbRow[] {
    if (this.closed) return [];
    const rawLimit = typeof options === "number" ? options : (options.limit ?? 50);
    const safeLimit = Number.isFinite(rawLimit) ? rawLimit : 50;
    const bounded = Math.max(1, Math.min(200, Math.floor(safeLimit)));
    const cursor =
      typeof options === "object" &&
      options !== null &&
      options.cursor &&
      options.cursor.updatedAt &&
      options.cursor.taskId
        ? options.cursor
        : null;
    const cursorSql = cursor
      ? `AND (t.updated_at > ? OR (t.updated_at = ? AND t.task_id > ?))`
      : "";
    const args: Array<string | number> = cursor
      ? [cursor.updatedAt, cursor.updatedAt, cursor.taskId, bounded]
      : [bounded];
    const rows = this.db
      .prepare(
        `SELECT t.*
         FROM bot_tasks t
         WHERE t.status = 'waiting'
           AND EXISTS (
             SELECT 1
             FROM bot_task_deliverables d
             WHERE d.task_id = t.task_id AND d.kind = 'pr'
           )
           ${cursorSql}
         ORDER BY t.updated_at ASC, t.task_id ASC
         LIMIT ?`,
      )
      .all(...args) as Record<string, unknown>[];
    return rows.map((r) => this.mapBotTaskRow(r));
  }

  listTasks(filters: {
    ownerBotIds?: readonly string[];
    requesterId?: string;
    requesterIds?: readonly string[];
    statuses?: readonly BotTaskStatus[];
    rootTaskId?: string;
    sourceThreadId?: string;
    search?: string;
    includeClosed?: boolean;
    limit?: number;
    offset?: number;
  }): { rows: BotTaskDbRow[]; totalCount: number; hasMore: boolean } {
    if (this.closed) {
      return { rows: [], totalCount: 0, hasMore: false };
    }
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filters.ownerBotIds) {
      if (filters.ownerBotIds.length === 0) {
        return { rows: [], totalCount: 0, hasMore: false };
      }
      where.push(`owner_bot_id IN (${filters.ownerBotIds.map(() => "?").join(", ")})`);
      args.push(...filters.ownerBotIds);
    }
    if (filters.requesterId?.trim()) {
      where.push(`requester_id = ?`);
      args.push(filters.requesterId.trim());
    }
    if (filters.requesterIds !== undefined) {
      const uniqueRequesterIds = Array.from(
        new Set(filters.requesterIds.map((id) => id.trim()).filter(Boolean)),
      );
      if (uniqueRequesterIds.length === 0) {
        return { rows: [], totalCount: 0, hasMore: false };
      }
      where.push(`requester_id IN (${uniqueRequesterIds.map(() => "?").join(", ")})`);
      args.push(...uniqueRequesterIds);
    }
    if (filters.statuses && filters.statuses.length > 0) {
      where.push(`status IN (${filters.statuses.map(() => "?").join(", ")})`);
      args.push(...filters.statuses);
    } else if (!filters.includeClosed) {
      where.push(`status IN ('pending', 'in_progress', 'waiting', 'blocked')`);
    }
    if (filters.rootTaskId?.trim()) {
      where.push(`root_task_id = ?`);
      args.push(filters.rootTaskId.trim());
    }
    if (filters.sourceThreadId?.trim()) {
      where.push(`source_thread_id = ?`);
      args.push(filters.sourceThreadId.trim());
    }
    if (filters.search?.trim()) {
      const pattern = `%${filters.search.trim().toLowerCase()}%`;
      where.push(`(LOWER(title) LIKE ? OR LOWER(summary) LIKE ? OR LOWER(task_id) LIKE ?)`);
      args.push(pattern, pattern, pattern);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM bot_tasks ${whereSql}`)
      .get(...args) as { cnt?: number | null } | undefined;
    const totalCount = Number(countRow?.cnt ?? 0);

    const limit = Math.max(1, Math.min(200, Math.floor(filters.limit ?? 50)));
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_tasks ${whereSql}
         ORDER BY
           CASE status
             WHEN 'in_progress' THEN 0
             WHEN 'blocked' THEN 1
             WHEN 'waiting' THEN 2
             WHEN 'pending' THEN 3
             WHEN 'done' THEN 4
             ELSE 5
           END ASC,
           CASE priority
             WHEN 'urgent' THEN 0
             WHEN 'high' THEN 1
             WHEN 'normal' THEN 2
             ELSE 3
           END ASC,
           updated_at DESC,
           created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as Record<string, unknown>[];

    return {
      rows: rows.map((r) => this.mapBotTaskRow(r)),
      totalCount,
      hasMore: offset + rows.length < totalCount,
    };
  }

  getTaskCountsForBots(ownerBotIds: readonly string[]): BotTaskListCounts {
    const counts: BotTaskListCounts = {
      total: 0,
      active: 0,
      pending: 0,
      inProgress: 0,
      waiting: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
      driftAlert: 0,
      pendingConfirm: 0,
      waitingPermission: 0,
    };
    if (this.closed || ownerBotIds.length === 0) return counts;
    const placeholders = ownerBotIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt
         FROM bot_tasks
         WHERE owner_bot_id IN (${placeholders})
         GROUP BY status`,
      )
      .all(...ownerBotIds) as Array<{ status: string; cnt: number }>;
    for (const row of rows) {
      const cnt = Number(row.cnt ?? 0);
      counts.total += cnt;
      if (row.status === "pending") {
        counts.pending = cnt;
        counts.active += cnt;
      } else if (row.status === "in_progress") {
        counts.inProgress = cnt;
        counts.active += cnt;
      } else if (row.status === "waiting") {
        counts.waiting = cnt;
        counts.active += cnt;
      } else if (row.status === "blocked") {
        counts.blocked = cnt;
        counts.active += cnt;
      } else if (row.status === "done") {
        counts.done = cnt;
      } else if (row.status === "cancelled") {
        counts.cancelled = cnt;
      }
    }
    return counts;
  }

  listActiveTasksWithExecLinksForBots(
    ownerBotIds: readonly string[],
    limit = 200,
    offset = 0,
  ): { rows: BotTaskDbRow[]; hasMore: boolean } {
    if (this.closed || ownerBotIds.length === 0) {
      return { rows: [], hasMore: false };
    }
    const placeholders = ownerBotIds.map(() => "?").join(", ");
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));
    const rows = this.db
      .prepare(
        `SELECT t.*
         FROM bot_tasks t
         WHERE t.owner_bot_id IN (${placeholders})
           AND t.status IN ('pending', 'in_progress', 'waiting', 'blocked')
           AND EXISTS (
             SELECT 1
             FROM bot_task_links l
             WHERE l.task_id = t.task_id
               AND l.relation IN ('executes', 'delegates')
               AND l.kind IN ('agent', 'dispatch', 'delegation')
           )
         ORDER BY t.updated_at DESC, t.task_id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...ownerBotIds, safeLimit + 1, safeOffset) as Record<string, unknown>[];
    const hasMore = rows.length > safeLimit;
    return {
      rows: rows.slice(0, safeLimit).map((r) => this.mapBotTaskRow(r)),
      hasMore,
    };
  }

  countActiveTasksByBotIds(ownerBotIds: readonly string[]): Map<string, number> {
    const counts = new Map<string, number>();
    if (this.closed || ownerBotIds.length === 0) return counts;
    const unique = Array.from(new Set(ownerBotIds.filter(Boolean)));
    if (unique.length === 0) return counts;
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT owner_bot_id, COUNT(*) AS cnt
         FROM bot_tasks
         WHERE owner_bot_id IN (${placeholders})
           AND status IN ('pending', 'in_progress', 'waiting', 'blocked')
         GROUP BY owner_bot_id`,
      )
      .all(...unique) as Array<{ owner_bot_id: string; cnt: number }>;
    for (const row of rows) {
      counts.set(row.owner_bot_id, Number(row.cnt ?? 0));
    }
    return counts;
  }

  validateTaskReparent(taskId: string, newParentTaskId: string | null): ValidateTaskReparentResult {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    const cleanTaskId = taskId.trim();
    const cleanParentId = newParentTaskId === null ? null : newParentTaskId.trim() || null;
    if (cleanParentId !== null && !this.getTaskInner(cleanParentId)) {
      return {
        ok: false,
        error: `Parent task '${cleanParentId}' not found`,
      };
    }
    return validateTaskParentReparenting({
      taskId: cleanTaskId,
      newParentTaskId: cleanParentId,
      getParentId: this.getParentIdInner,
      getChildIds: this.getChildIdsInner,
      maxDepth: BOT_TASK_MAX_TREE_DEPTH,
    });
  }

  private settleStaleNeedsInputDelegationsForTaskInner(
    taskId: string,
    options?: {
      actorKind?: BotTaskActorKind;
      actorId?: string | null;
      nowIso?: string;
    },
  ): SettledStaleDelegationEntry[] {
    const cleanTaskId = taskId.trim();
    if (!cleanTaskId) return [];
    const taskRow = this.db
      .prepare(`SELECT task_id, status, owner_bot_id FROM bot_tasks WHERE task_id = ?`)
      .get(cleanTaskId) as { task_id: string; status: string; owner_bot_id: string } | undefined;
    if (!taskRow || (taskRow.status !== "done" && taskRow.status !== "cancelled")) {
      return [];
    }
    const terminalStatus = taskRow.status;
    const nowIso = options?.nowIso?.trim() || new Date().toISOString();
    const actorKind: BotTaskActorKind = options?.actorKind ?? "system";
    const actorId = options?.actorId ?? "delegation-terminal-settler";

    const candidates = this.db
      .prepare(
        `SELECT d.delegation_id, d.bot_id, d.caller_bot_id, d.bot_thread_id, d.bot_agent_id, d.result_summary
         FROM bot_delegations d
         WHERE d.status = 'needs_input'
           AND (
             d.task_id = ?
             OR EXISTS (
               SELECT 1
               FROM bot_task_links l
               WHERE l.kind = 'delegation'
                 AND l.target_id = d.delegation_id
                 AND l.task_id = ?
             )
           )
           AND NOT EXISTS (
             SELECT 1
             FROM bot_tasks dt
             WHERE dt.task_id = d.task_id
               AND dt.status IN ('pending', 'in_progress', 'waiting', 'blocked')
           )
           AND NOT EXISTS (
             SELECT 1
             FROM bot_task_links al
             JOIN bot_tasks at ON at.task_id = al.task_id
             WHERE al.kind = 'delegation'
               AND al.target_id = d.delegation_id
               AND at.status IN ('pending', 'in_progress', 'waiting', 'blocked')
           )
         ORDER BY d.created_at ASC, d.rowid ASC`,
      )
      .all(cleanTaskId, cleanTaskId) as Array<{
      delegation_id: string;
      bot_id: string;
      caller_bot_id: string | null;
      bot_thread_id: string;
      bot_agent_id: string;
      result_summary: string | null;
    }>;

    if (candidates.length === 0) {
      return [];
    }

    const updateDelegationStmt = this.db.prepare(
      `UPDATE bot_delegations
       SET status = 'canceled',
           result_summary = ?,
           completed_at = COALESCE(completed_at, ?),
           updated_at = ?,
           callback_delivered = 1,
           callback_delivered_at = COALESCE(callback_delivered_at, ?),
           callback_retryability = 'permanent',
           callback_last_error = NULL,
           callback_next_retry_at = NULL
       WHERE delegation_id = ?
         AND status = 'needs_input'`,
    );
    const markLinkTerminalStmt = this.db.prepare(
      `UPDATE bot_task_links
       SET last_terminal_at = ?
       WHERE kind = 'delegation' AND target_id = ?`,
    );
    const markThreadSettledStmt = this.db.prepare(
      `UPDATE bot_threads
       SET delegation_settled_at = COALESCE(delegation_settled_at, ?)
       WHERE thread_id = ?
         AND kind = 'delegation'
         AND NOT EXISTS (
           SELECT 1
           FROM bot_delegations d
           WHERE d.bot_thread_id = bot_threads.thread_id
             AND d.status IN ('running', 'waiting_permission', 'needs_input')
         )`,
    );

    const settled: SettledStaleDelegationEntry[] = [];
    for (const candidate of candidates) {
      const nextSummary = formatTaskSettledDelegationSummary(
        candidate.result_summary,
        cleanTaskId,
        terminalStatus,
      );
      const res = updateDelegationStmt.run(
        nextSummary,
        nowIso,
        nowIso,
        nowIso,
        candidate.delegation_id,
      );
      if (Number(res.changes ?? 0) !== 1) {
        continue;
      }
      markLinkTerminalStmt.run(nowIso, candidate.delegation_id);
      if (candidate.bot_thread_id) {
        markThreadSettledStmt.run(nowIso, candidate.bot_thread_id);
      }
      this.insertTaskEventInner({
        taskId: cleanTaskId,
        eventKind: "updated",
        actorKind,
        actorId,
        fromStatus: terminalStatus,
        toStatus: terminalStatus,
        fromBotId: candidate.caller_bot_id ?? taskRow.owner_bot_id,
        toBotId: candidate.bot_id,
        summary:
          `Auto-settled stale needs_input delegation ${candidate.delegation_id} (${candidate.bot_id}) as canceled: task ${cleanTaskId} is ${terminalStatus}`.slice(
            0,
            500,
          ),
        detailJson: JSON.stringify({
          kind: "delegation_settled_terminal",
          reason: DELEGATION_TASK_SETTLED_TERMINAL_REASON,
          delegationId: candidate.delegation_id,
          previousDelegationStatus: "needs_input",
          nextDelegationStatus: "canceled",
          taskStatus: terminalStatus,
          botId: candidate.bot_id,
          callerBotId: candidate.caller_bot_id ?? null,
        }),
        createdAt: nowIso,
      });
      settled.push({
        delegationId: candidate.delegation_id,
        taskId: cleanTaskId,
        taskStatus: terminalStatus,
        botId: candidate.bot_id,
        callerBotId: candidate.caller_bot_id ?? null,
        botAgentId: candidate.bot_agent_id,
        previousStatus: "needs_input",
        nextStatus: "canceled",
        reason: DELEGATION_TASK_SETTLED_TERMINAL_REASON,
      });
    }

    if (settled.length > 0) {
      this.bumpTaskWriteGen();
    }
    return settled;
  }

  settleStaleNeedsInputDelegationsForTask(
    taskId: string,
    options?: {
      actorKind?: BotTaskActorKind;
      actorId?: string | null;
      nowIso?: string;
    },
  ): SettledStaleDelegationEntry[] {
    if (this.closed || !taskId.trim()) return [];
    return this.withImmediateTx(() =>
      this.settleStaleNeedsInputDelegationsForTaskInner(taskId, options),
    );
  }

  settleStaleNeedsInputDelegationsForTerminalTasks(options?: {
    limit?: number;
    actorKind?: BotTaskActorKind;
    actorId?: string | null;
    nowIso?: string;
  }): SettledStaleDelegationEntry[] {
    if (this.closed) return [];
    // Lock-free probe so periodic reconcilers never take BEGIN IMMEDIATE when idle.
    const hasCandidate = this.db
      .prepare(`SELECT 1 AS hit FROM bot_delegations WHERE status = 'needs_input' LIMIT 1`)
      .get() as { hit?: number } | undefined;
    if (!hasCandidate?.hit) {
      return [];
    }
    const rawLimit = options?.limit ?? 200;
    const boundedLimit = Math.max(
      1,
      Math.min(500, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 200)),
    );
    return this.withImmediateTx(() => {
      // Drive from the small needs_input set via PK lookup + idx_bot_task_links_target.
      const taskRows = this.db
        .prepare(
          `SELECT task_id
           FROM (
             SELECT d.task_id AS task_id
             FROM bot_delegations d
             JOIN bot_tasks t ON t.task_id = d.task_id
             WHERE d.status = 'needs_input'
               AND d.task_id IS NOT NULL
               AND t.status IN ('done', 'cancelled')
               AND NOT EXISTS (
                 SELECT 1
                 FROM bot_task_links al
                 JOIN bot_tasks at ON at.task_id = al.task_id
                 WHERE al.kind = 'delegation'
                   AND al.target_id = d.delegation_id
                   AND at.status IN ('pending', 'in_progress', 'waiting', 'blocked')
               )
             UNION
             SELECT l.task_id AS task_id
             FROM bot_delegations d
             JOIN bot_task_links l
               ON l.kind = 'delegation'
              AND l.target_id = d.delegation_id
             JOIN bot_tasks t ON t.task_id = l.task_id
             WHERE d.status = 'needs_input'
               AND t.status IN ('done', 'cancelled')
               AND NOT EXISTS (
                 SELECT 1
                 FROM bot_tasks dt
                 WHERE dt.task_id = d.task_id
                   AND dt.status IN ('pending', 'in_progress', 'waiting', 'blocked')
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM bot_task_links al
                 JOIN bot_tasks at ON at.task_id = al.task_id
                 WHERE al.kind = 'delegation'
                   AND al.target_id = d.delegation_id
                   AND at.status IN ('pending', 'in_progress', 'waiting', 'blocked')
               )
           )
           ORDER BY task_id ASC
           LIMIT ?`,
        )
        .all(boundedLimit) as Array<{ task_id: string }>;

      const settled: SettledStaleDelegationEntry[] = [];
      for (const row of taskRows) {
        const entries = this.settleStaleNeedsInputDelegationsForTaskInner(row.task_id, options);
        if (entries.length > 0) {
          settled.push(...entries);
        }
      }
      return settled;
    });
  }

  updateTask(
    taskId: string,
    patch: BotTaskUpdateDbPatch,
  ): {
    task: BotTaskDbRow;
    previousStatus: BotTaskStatus;
    previousOwnerBotId: string;
    previousSourceThreadId: string | null;
    sourceThreadChanged: boolean;
    reassigned: boolean;
    statusChanged: boolean;
    reparentedSubtreeCount: number;
    settledDelegations: SettledStaleDelegationEntry[];
    eventId?: string | null;
  } {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    return this.withImmediateTx(() => {
      const existing = this.getTaskInner(taskId);
      if (!existing) {
        throw new Error(`Task '${taskId}' not found`);
      }
      if (
        typeof patch.expectedUpdatedAt === "string" &&
        patch.expectedUpdatedAt.trim() !== "" &&
        existing.updatedAt !== patch.expectedUpdatedAt.trim()
      ) {
        throw new OptimisticLockConflictError(
          taskId,
          patch.expectedUpdatedAt.trim(),
          existing.updatedAt,
        );
      }

      const nowIso = patch.nowIso?.trim() || new Date().toISOString();
      const nextStatus: BotTaskStatus = patch.status ?? existing.status;
      const nextOwnerBotId = patch.ownerBotId?.trim() || existing.ownerBotId;
      const statusChanged = nextStatus !== existing.status;
      const reassigned = nextOwnerBotId !== existing.ownerBotId;

      let nextRootTaskId = existing.rootTaskId;
      let nextParentTaskId = existing.parentTaskId;
      let reparentedSubtreeCount = 0;

      let normalizedPatchParent: string | null | undefined;
      if (patch.parentTaskId !== undefined) {
        normalizedPatchParent =
          patch.parentTaskId === null ? null : patch.parentTaskId.trim() || null;
      }
      if (normalizedPatchParent !== undefined && normalizedPatchParent !== existing.parentTaskId) {
        const cleanParentId = normalizedPatchParent;
        if (cleanParentId !== null && !this.getTaskInner(cleanParentId)) {
          throw new Error(`Parent task '${cleanParentId}' not found`);
        }
        const reparentCheck = validateTaskParentReparenting({
          taskId,
          newParentTaskId: cleanParentId,
          getParentId: this.getParentIdInner,
          getChildIds: this.getChildIdsInner,
          maxDepth: BOT_TASK_MAX_TREE_DEPTH,
        });
        if (!reparentCheck.ok || !reparentCheck.newRootTaskId) {
          throw new Error(reparentCheck.error || "Invalid parentTaskId reparenting");
        }
        nextParentTaskId = cleanParentId;
        nextRootTaskId = reparentCheck.newRootTaskId;

        if (nextRootTaskId !== existing.rootTaskId) {
          const subtreeIds = collectTaskSubtreeIds(taskId, this.getChildIdsInner);
          reparentedSubtreeCount = subtreeIds.length;
          const updRoot = this.db.prepare(
            `UPDATE bot_tasks SET root_task_id = ?, updated_at = ? WHERE task_id = ?`,
          );
          for (const nodeId of subtreeIds) {
            updRoot.run(nextRootTaskId, nowIso, nodeId);
          }
        }
      }

      if (patch.dependsOn !== undefined) {
        const nextDeps = Array.from(new Set(patch.dependsOn.map((d) => d.trim()).filter(Boolean)));
        for (const depId of nextDeps) {
          if (depId === taskId) {
            throw new Error(`Task '${taskId}' cannot depend on itself`);
          }
          if (!this.getTaskInner(depId)) {
            throw new Error(`Dependency task '${depId}' not found`);
          }
        }
        const cycle = detectTaskDependencyCycle(taskId, nextDeps, this.getDependsOnIdsInner);
        if (cycle) {
          throw new Error(`Task dependency cycle detected: ${cycle.join(" -> ")}`);
        }
        this.db.prepare(`DELETE FROM bot_task_dependencies WHERE task_id = ?`).run(taskId);
        if (nextDeps.length > 0) {
          const insDep = this.db.prepare(
            `INSERT INTO bot_task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)`,
          );
          for (const depId of nextDeps) {
            insDep.run(taskId, depId, nowIso);
          }
        }
      }

      const nextTitle =
        patch.title !== undefined ? patch.title.trim().slice(0, 160) : existing.title;
      if (!nextTitle) {
        throw new Error("Task title cannot be empty");
      }
      const nextSummary =
        patch.summary !== undefined ? patch.summary.slice(0, 4000) : existing.summary;
      const nextPriority = patch.priority ?? existing.priority;
      let nextBlockedReason = existing.blockedReason;
      if (patch.blockedReason !== undefined) {
        nextBlockedReason =
          patch.blockedReason === null ? null : patch.blockedReason.trim() || null;
      }
      let nextOpenspecRef = existing.openspecRef;
      if (patch.openspecRef !== undefined) {
        nextOpenspecRef = patch.openspecRef === null ? null : patch.openspecRef.trim() || null;
      }
      let nextIconKey: BotTaskIconKey | null = existing.iconKey ?? null;
      if (patch.iconKey !== undefined) {
        if (patch.iconKey === null) {
          nextIconKey = null;
        } else if (!isBotTaskIconKey(patch.iconKey)) {
          throw new Error(`Invalid iconKey '${String(patch.iconKey)}'`);
        } else {
          nextIconKey = patch.iconKey;
        }
      }
      const nextCriteria =
        patch.acceptanceCriteria !== undefined
          ? normalizeAcceptanceCriteria(patch.acceptanceCriteria, {
              existing: existing.acceptanceCriteria,
              actorId: patch.eventActorId ?? null,
              nowIso,
            })
          : existing.acceptanceCriteria;
      const toggledCriteria: Array<{ id: string; done: boolean }> = [];
      if (patch.acceptanceCriteria !== undefined) {
        const prevDoneById = new Map<string, boolean>();
        for (const prevItem of existing.acceptanceCriteria) {
          prevDoneById.set(prevItem.id, prevItem.done);
        }
        for (const nextItem of nextCriteria) {
          const prevDone = prevDoneById.get(nextItem.id);
          if (prevDone !== undefined && prevDone !== nextItem.done) {
            toggledCriteria.push({ id: nextItem.id, done: nextItem.done });
          }
        }
      }
      const cleanProgressNote =
        typeof patch.progressNote === "string" && patch.progressNote.trim()
          ? patch.progressNote.trim().slice(0, 2000)
          : null;

      const nextStartedAt = existing.startedAt ?? (nextStatus === "in_progress" ? nowIso : null);
      let nextCompletedAt: string | null = null;
      if (isBotTaskTerminalStatus(nextStatus)) {
        nextCompletedAt =
          existing.status === nextStatus && existing.completedAt ? existing.completedAt : nowIso;
      }

      let nextSourceThreadId = existing.sourceThreadId;
      if (patch.sourceThreadId !== undefined) {
        nextSourceThreadId =
          patch.sourceThreadId === null ? null : patch.sourceThreadId.trim() || null;
      } else if (reassigned && existing.sourceThreadId) {
        const oldThreadRow = this.db
          .prepare(`SELECT bot_id FROM bot_threads WHERE thread_id = ?`)
          .get(existing.sourceThreadId) as { bot_id: string } | undefined;
        if (!oldThreadRow || oldThreadRow.bot_id !== nextOwnerBotId) {
          nextSourceThreadId = null;
        }
      }
      const sourceThreadChanged = nextSourceThreadId !== existing.sourceThreadId;

      this.db
        .prepare(
          `UPDATE bot_tasks
           SET root_task_id = ?,
               parent_task_id = ?,
               title = ?,
               summary = ?,
               status = ?,
               priority = ?,
               owner_bot_id = ?,
               source_thread_id = ?,
               openspec_ref = ?,
               blocked_reason = ?,
               icon_key = ?,
               acceptance_criteria_json = ?,
               started_at = ?,
               completed_at = ?,
               updated_at = ?
           WHERE task_id = ?`,
        )
        .run(
          nextRootTaskId,
          nextParentTaskId,
          nextTitle,
          nextSummary,
          nextStatus,
          nextPriority,
          nextOwnerBotId,
          nextSourceThreadId,
          nextOpenspecRef,
          nextBlockedReason,
          nextIconKey,
          JSON.stringify(nextCriteria),
          nextStartedAt,
          nextCompletedAt,
          nowIso,
          taskId,
        );

      if (sourceThreadChanged) {
        if (existing.sourceThreadId) {
          this.db
            .prepare(
              `DELETE FROM bot_task_links WHERE task_id = ? AND kind = 'thread' AND target_id = ?`,
            )
            .run(taskId, existing.sourceThreadId);
        }
        if (nextSourceThreadId) {
          this.addTaskLinkInner({
            taskId,
            kind: "thread",
            targetId: nextSourceThreadId,
            hostId: patch.sourceThreadHostId ?? null,
            targetBotId: nextOwnerBotId,
            relation: "origin",
            label: patch.sourceThreadLabel ?? null,
            createdAt: nowIso,
          });
        }
      }

      let addedDeliverables = 0;
      if (patch.deliverablesAdd && patch.deliverablesAdd.length > 0) {
        for (const item of patch.deliverablesAdd) {
          const added = this.addTaskDeliverableInner(taskId, item, nowIso);
          if (!added.deduplicated) {
            addedDeliverables += 1;
          }
        }
      }
      if (patch.deliverablesRemoveIds && patch.deliverablesRemoveIds.length > 0) {
        const delStmt = this.db.prepare(
          `DELETE FROM bot_task_deliverables WHERE task_id = ? AND deliverable_id = ?`,
        );
        for (const delId of patch.deliverablesRemoveIds) {
          delStmt.run(taskId, delId);
        }
      }
      this.bumpTaskWriteGen();

      let defaultEventKind: BotTaskEventKind = "updated";
      if (patch.eventKind) {
        defaultEventKind = patch.eventKind;
      } else if (reassigned) {
        defaultEventKind = "reassigned";
      } else if (statusChanged) {
        defaultEventKind = "status_changed";
      } else if (addedDeliverables > 0) {
        defaultEventKind = "deliverable_added";
      }
      const hasOtherChanges =
        statusChanged ||
        reassigned ||
        sourceThreadChanged ||
        reparentedSubtreeCount > 0 ||
        nextParentTaskId !== existing.parentTaskId ||
        addedDeliverables > 0 ||
        (patch.deliverablesRemoveIds?.length ?? 0) > 0 ||
        patch.title !== undefined ||
        patch.summary !== undefined ||
        patch.priority !== undefined ||
        patch.dependsOn !== undefined ||
        patch.blockedReason !== undefined ||
        patch.openspecRef !== undefined ||
        patch.iconKey !== undefined ||
        patch.acceptanceCriteria !== undefined;
      const summaryParts: string[] = [];
      if (statusChanged) {
        summaryParts.push(`status ${existing.status} -> ${nextStatus}`);
      }
      if (reassigned) {
        summaryParts.push(`owner ${existing.ownerBotId} -> ${nextOwnerBotId}`);
      }
      if (sourceThreadChanged) {
        summaryParts.push(`thread -> ${nextSourceThreadId ?? "none"}`);
      }
      if (reparentedSubtreeCount > 0 || nextParentTaskId !== existing.parentTaskId) {
        summaryParts.push(`parent -> ${nextParentTaskId ?? "root"}`);
      }
      if (addedDeliverables > 0) {
        summaryParts.push(`+${addedDeliverables} deliverable(s)`);
      }
      const eventSummary =
        patch.eventSummary ??
        (summaryParts.length > 0
          ? `Updated task: ${summaryParts.join(", ")}`
          : `Updated task '${nextTitle}'`);

      let primaryEventId: string | null = null;
      if (cleanProgressNote && !hasOtherChanges && !patch.eventKind) {
        primaryEventId = this.insertTaskEventInner({
          taskId,
          eventKind: "progress_note",
          actorKind: patch.eventActorKind ?? "system",
          actorId: patch.eventActorId ?? null,
          fromStatus: existing.status,
          toStatus: nextStatus,
          fromBotId: existing.ownerBotId,
          toBotId: nextOwnerBotId,
          summary: cleanProgressNote.slice(0, 500),
          detailJson: JSON.stringify({ kind: "progress_note", text: cleanProgressNote }),
          createdAt: nowIso,
        }).eventId;
      } else if (toggledCriteria.length > 0 && !patch.eventKind && summaryParts.length === 0) {
        for (const toggled of toggledCriteria) {
          const ev = this.insertTaskEventInner({
            taskId,
            eventKind: "updated",
            actorKind: patch.eventActorKind ?? "system",
            actorId: patch.eventActorId ?? null,
            fromStatus: existing.status,
            toStatus: nextStatus,
            fromBotId: existing.ownerBotId,
            toBotId: nextOwnerBotId,
            summary: `${toggled.done ? "Checked" : "Unchecked"} acceptance criterion ${toggled.id}`,
            detailJson: JSON.stringify({
              kind: "acceptance",
              id: toggled.id,
              done: toggled.done,
            }),
            createdAt: nowIso,
          });
          if (!primaryEventId) primaryEventId = ev.eventId;
        }
        if (cleanProgressNote) {
          this.insertTaskEventInner({
            taskId,
            eventKind: "progress_note",
            actorKind: patch.eventActorKind ?? "system",
            actorId: patch.eventActorId ?? null,
            fromStatus: nextStatus,
            toStatus: nextStatus,
            fromBotId: nextOwnerBotId,
            toBotId: nextOwnerBotId,
            summary: cleanProgressNote.slice(0, 500),
            detailJson: JSON.stringify({ kind: "progress_note", text: cleanProgressNote }),
            createdAt: nowIso,
          });
        }
      } else {
        primaryEventId = this.insertTaskEventInner({
          taskId,
          eventKind: defaultEventKind,
          actorKind: patch.eventActorKind ?? "system",
          actorId: patch.eventActorId ?? null,
          fromStatus: existing.status,
          toStatus: nextStatus,
          fromBotId: existing.ownerBotId,
          toBotId: nextOwnerBotId,
          summary: eventSummary,
          detailJson: patch.eventDetailJson ?? null,
          createdAt: nowIso,
        }).eventId;
        for (const toggled of toggledCriteria) {
          this.insertTaskEventInner({
            taskId,
            eventKind: "updated",
            actorKind: patch.eventActorKind ?? "system",
            actorId: patch.eventActorId ?? null,
            fromStatus: nextStatus,
            toStatus: nextStatus,
            fromBotId: nextOwnerBotId,
            toBotId: nextOwnerBotId,
            summary: `${toggled.done ? "Checked" : "Unchecked"} acceptance criterion ${toggled.id}`,
            detailJson: JSON.stringify({
              kind: "acceptance",
              id: toggled.id,
              done: toggled.done,
            }),
            createdAt: nowIso,
          });
        }
        if (cleanProgressNote) {
          this.insertTaskEventInner({
            taskId,
            eventKind: "progress_note",
            actorKind: patch.eventActorKind ?? "system",
            actorId: patch.eventActorId ?? null,
            fromStatus: nextStatus,
            toStatus: nextStatus,
            fromBotId: nextOwnerBotId,
            toBotId: nextOwnerBotId,
            summary: cleanProgressNote.slice(0, 500),
            detailJson: JSON.stringify({ kind: "progress_note", text: cleanProgressNote }),
            createdAt: nowIso,
          });
        }
      }

      const settledDelegations = isBotTaskTerminalStatus(nextStatus)
        ? this.settleStaleNeedsInputDelegationsForTaskInner(taskId, {
            actorKind: patch.eventActorKind ?? "system",
            actorId: patch.eventActorId ?? null,
            nowIso,
          })
        : [];

      return {
        task: this.getTaskInner(taskId)!,
        previousStatus: existing.status,
        previousOwnerBotId: existing.ownerBotId,
        previousSourceThreadId: existing.sourceThreadId,
        sourceThreadChanged,
        reassigned,
        statusChanged,
        reparentedSubtreeCount,
        settledDelegations,
        eventId: primaryEventId,
      };
    });
  }

  private insertTaskRowAndLinksForCommandCenterInner(params: {
    taskId: string;
    delegationId: string;
    actorMemberId: string;
    sourceBotId: string | null;
    sourceThreadId: string | null;
    targetBotId: string;
    targetBotName: string;
    title: string;
    summary: string;
    priority: BotTaskPriority;
    iconKey: BotTaskIconKey | null;
    workspaceId: string | null;
    actionName: "thread_reply_and_dispatch" | "direct_delegate";
    eventSummary: string;
    eventDetailJson: string;
    nowIso: string;
  }): BotTaskDbRow {
    if (params.iconKey !== null && !isBotTaskIconKey(params.iconKey)) {
      throw new Error(`Invalid iconKey '${String(params.iconKey)}'`);
    }
    const title = params.title.trim().slice(0, 160);
    const summary = params.summary.slice(0, 4000);
    const callerAgentId = params.sourceThreadId
      ? `thread:${params.sourceThreadId}`
      : `member:${params.actorMemberId}`;

    this.db
      .prepare(
        `INSERT INTO bot_tasks (
           task_id, root_task_id, parent_task_id, title, summary, status, priority,
           owner_bot_id, requester_kind, requester_id, source_thread_id, source_agent_id,
           source_schedule_id, source_trigger_run_id, openspec_ref, blocked_reason,
           icon_key, acceptance_criteria_json, auto_created, auto_create_source,
           started_at, completed_at, created_at, updated_at
         ) VALUES (?, ?, NULL, ?, ?, 'in_progress', ?, ?, 'member', ?, ?, NULL, NULL, NULL, NULL, NULL, ?, '[]', 0, 'delegation', ?, NULL, ?, ?)`,
      )
      .run(
        params.taskId,
        params.taskId,
        title,
        summary,
        params.priority,
        params.targetBotId,
        params.actorMemberId,
        params.sourceThreadId,
        params.iconKey,
        params.nowIso,
        params.nowIso,
        params.nowIso,
      );

    this.db
      .prepare(
        `INSERT INTO bot_delegations (
           delegation_id, caller_agent_id, caller_workspace_id, caller_title,
           caller_bot_id, caller_thread_id, caller_task_id, depth, delegation_chain,
           bot_id, bot_name, bot_thread_id, bot_agent_id, actor_member_id,
           task_summary, intent, mode, status, verdict, result_summary,
           callback_delivered, created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, '', '', ?, ?, 'task', 'async', 'running', NULL, NULL, 0, ?, ?, NULL)`,
      )
      .run(
        params.delegationId,
        callerAgentId,
        params.workspaceId,
        title,
        params.sourceBotId,
        params.sourceThreadId,
        params.sourceBotId ? 1 : 0,
        JSON.stringify(
          params.sourceBotId ? [params.sourceBotId, params.targetBotId] : [params.targetBotId],
        ),
        params.targetBotId,
        params.targetBotName,
        params.actorMemberId,
        title,
        params.nowIso,
        params.nowIso,
      );

    this.addTaskLinkInner({
      taskId: params.taskId,
      kind: "delegation",
      targetId: params.delegationId,
      workspaceId: params.workspaceId,
      targetBotId: params.targetBotId,
      relation: "delegates",
      label: params.targetBotName,
      createdAt: params.nowIso,
    });
    if (params.sourceThreadId) {
      this.addTaskLinkInner({
        taskId: params.taskId,
        kind: "thread",
        targetId: params.sourceThreadId,
        targetBotId: params.sourceBotId,
        relation: "origin",
        label: null,
        createdAt: params.nowIso,
      });
    }
    if (params.workspaceId) {
      this.addTaskLinkInner({
        taskId: params.taskId,
        kind: "workspace",
        targetId: params.workspaceId,
        workspaceId: params.workspaceId,
        targetBotId: params.targetBotId,
        relation: "executes",
        label: null,
        createdAt: params.nowIso,
      });
    }
    this.insertTaskEventInner({
      taskId: params.taskId,
      eventKind: "dispatched_to_bot",
      actorKind: "member",
      actorId: params.actorMemberId,
      fromStatus: null,
      toStatus: "in_progress",
      fromBotId: params.sourceBotId,
      toBotId: params.targetBotId,
      summary: params.eventSummary,
      detailJson: params.eventDetailJson,
      createdAt: params.nowIso,
    });
    this.bumpTaskWriteGen();
    return this.getTaskInner(params.taskId)!;
  }

  replyThreadAndDispatchAtomic(params: {
    threadId: string;
    actorMemberId: string;
    sourceBotId: string;
    targetBotId: string;
    targetBotName: string;
    title: string;
    decisionText: string;
    iconKey: BotTaskIconKey | null;
    workspaceId: string | null;
    taskId: string;
    delegationId: string;
    eventDetailJson: string;
    nowIso: string;
  }):
    | { ok: false; reason: "thread_not_found" | "already_settled" }
    | {
        ok: true;
        task: BotTaskDbRow;
        settledAt: string;
        previousThreadState: {
          lastTurnAsksUser: number;
          lastTurnStopKind: string | null;
          delegationSettledAt: string | null;
          lastActivityAt: string;
        };
      } {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    return this.withImmediateTx(() => {
      const threadRow = this.db
        .prepare(
          `SELECT thread_id, last_turn_asks_user, last_turn_stop_kind, delegation_settled_at, last_activity_at, archived_at
           FROM bot_threads
           WHERE thread_id = ?`,
        )
        .get(params.threadId) as
        | {
            thread_id: string;
            last_turn_asks_user: number | null;
            last_turn_stop_kind: string | null;
            delegation_settled_at: string | null;
            last_activity_at: string;
            archived_at: string | null;
          }
        | undefined;
      if (!threadRow) {
        return { ok: false as const, reason: "thread_not_found" as const };
      }
      if (threadRow.archived_at !== null && threadRow.archived_at !== undefined) {
        return { ok: false as const, reason: "already_settled" as const };
      }
      const prevAsksUser = Number(threadRow.last_turn_asks_user ?? 0);
      const prevSettledAt = threadRow.delegation_settled_at ?? null;
      if (prevSettledAt !== null && prevAsksUser !== 1) {
        return { ok: false as const, reason: "already_settled" as const };
      }

      const updRes = this.db
        .prepare(
          `UPDATE bot_threads
           SET last_turn_asks_user = 0,
               last_turn_stop_kind = CASE WHEN last_turn_stop_kind = 'asks_user' THEN NULL ELSE last_turn_stop_kind END,
               delegation_settled_at = ?,
               last_activity_at = ?
           WHERE thread_id = ?
             AND archived_at IS NULL
             AND (delegation_settled_at IS NULL OR last_turn_asks_user = 1)`,
        )
        .run(params.nowIso, params.nowIso, params.threadId);
      if (Number(updRes.changes ?? 0) !== 1) {
        return { ok: false as const, reason: "already_settled" as const };
      }

      const task = this.insertTaskRowAndLinksForCommandCenterInner({
        taskId: params.taskId,
        delegationId: params.delegationId,
        actorMemberId: params.actorMemberId,
        sourceBotId: params.sourceBotId,
        sourceThreadId: params.threadId,
        targetBotId: params.targetBotId,
        targetBotName: params.targetBotName,
        title: params.title,
        summary: params.decisionText,
        priority: "normal",
        iconKey: params.iconKey,
        workspaceId: params.workspaceId,
        actionName: "thread_reply_and_dispatch",
        eventSummary: `Replied on thread '${params.threadId}' and dispatched to '${params.targetBotId}'`,
        eventDetailJson: params.eventDetailJson,
        nowIso: params.nowIso,
      });

      return {
        ok: true as const,
        task,
        settledAt: params.nowIso,
        previousThreadState: {
          lastTurnAsksUser: prevAsksUser,
          lastTurnStopKind: threadRow.last_turn_stop_kind ?? null,
          delegationSettledAt: prevSettledAt,
          lastActivityAt: threadRow.last_activity_at,
        },
      };
    });
  }

  rollbackReplyAndDispatchCompensation(params: {
    threadId: string;
    settledAt: string;
    previousThreadState: {
      lastTurnAsksUser: number;
      lastTurnStopKind: string | null;
      delegationSettledAt: string | null;
      lastActivityAt: string;
    };
    taskId: string;
    delegationId: string;
  }): void {
    if (this.closed) return;
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE bot_threads
           SET last_turn_asks_user = ?,
               last_turn_stop_kind = ?,
               delegation_settled_at = ?,
               last_activity_at = ?
           WHERE thread_id = ?
             AND archived_at IS NULL
             AND delegation_settled_at = ?
             AND last_activity_at = ?`,
        )
        .run(
          params.previousThreadState.lastTurnAsksUser,
          params.previousThreadState.lastTurnStopKind,
          params.previousThreadState.delegationSettledAt,
          params.previousThreadState.lastActivityAt,
          params.threadId,
          params.settledAt,
          params.settledAt,
        );
      this.db.prepare(`DELETE FROM bot_task_events WHERE task_id = ?`).run(params.taskId);
      this.db.prepare(`DELETE FROM bot_task_links WHERE task_id = ?`).run(params.taskId);
      this.db
        .prepare(`DELETE FROM bot_delegations WHERE delegation_id = ?`)
        .run(params.delegationId);
      this.db.prepare(`DELETE FROM bot_tasks WHERE task_id = ?`).run(params.taskId);
      this.bumpTaskWriteGen();
    });
  }

  directDelegateCreateAtomic(params: {
    actorMemberId: string;
    targetBotId: string;
    targetBotName: string;
    title: string;
    summary: string;
    priority: BotTaskPriority;
    iconKey: BotTaskIconKey | null;
    workspaceId: string | null;
    taskId: string;
    delegationId: string;
    eventDetailJson: string;
    nowIso: string;
  }): BotTaskDbRow {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    return this.withImmediateTx(() =>
      this.insertTaskRowAndLinksForCommandCenterInner({
        taskId: params.taskId,
        delegationId: params.delegationId,
        actorMemberId: params.actorMemberId,
        sourceBotId: null,
        sourceThreadId: null,
        targetBotId: params.targetBotId,
        targetBotName: params.targetBotName,
        title: params.title,
        summary: params.summary,
        priority: params.priority,
        iconKey: params.iconKey,
        workspaceId: params.workspaceId,
        actionName: "direct_delegate",
        eventSummary: `Direct delegated task to '${params.targetBotId}'`,
        eventDetailJson: params.eventDetailJson,
        nowIso: params.nowIso,
      }),
    );
  }

  deleteUncommittedDirectDelegateCompensation(params: {
    taskId: string;
    delegationId: string;
  }): void {
    if (this.closed) return;
    this.withImmediateTx(() => {
      this.db.prepare(`DELETE FROM bot_task_events WHERE task_id = ?`).run(params.taskId);
      this.db.prepare(`DELETE FROM bot_task_links WHERE task_id = ?`).run(params.taskId);
      this.db
        .prepare(`DELETE FROM bot_delegations WHERE delegation_id = ?`)
        .run(params.delegationId);
      this.db.prepare(`DELETE FROM bot_tasks WHERE task_id = ?`).run(params.taskId);
      this.bumpTaskWriteGen();
    });
  }

  updateDelegationTargetThread(
    delegationId: string,
    botThreadId: string,
    botAgentId: string,
    updatedAt: string = new Date().toISOString(),
  ): void {
    if (this.closed) return;
    this.db
      .prepare(
        `UPDATE bot_delegations
         SET bot_thread_id = ?, bot_agent_id = ?, updated_at = ?
         WHERE delegation_id = ?`,
      )
      .run(botThreadId, botAgentId, updatedAt, delegationId);
    this.bumpTaskWriteGen();
  }

  recordDispatchedTargetThread(params: {
    delegationId: string;
    taskId: string;
    botThreadId: string;
    botAgentId: string;
    hostId: string;
    targetBotId: string;
    targetBotName: string;
    updatedAt: string;
  }): void {
    if (this.closed) return;
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE bot_delegations
           SET bot_thread_id = ?, bot_agent_id = ?, updated_at = ?
           WHERE delegation_id = ?`,
        )
        .run(params.botThreadId, params.botAgentId, params.updatedAt, params.delegationId);
      this.addTaskLinkInner({
        taskId: params.taskId,
        kind: "thread",
        targetId: params.botThreadId,
        hostId: params.hostId,
        targetBotId: params.targetBotId,
        relation: "executes",
        label: params.targetBotName,
        createdAt: params.updatedAt,
      });
      this.bumpTaskWriteGen();
    });
  }

  listTaskDependencies(taskId: string): string[] {
    if (this.closed || !taskId.trim()) return [];
    return this.getDependsOnIdsInner(taskId.trim());
  }

  listTaskDependenciesForTasks(taskIds: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (this.closed || taskIds.length === 0) return out;
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT task_id, depends_on_task_id
         FROM bot_task_dependencies
         WHERE task_id IN (${placeholders})
         ORDER BY created_at ASC`,
      )
      .all(...unique) as Array<{ task_id: string; depends_on_task_id: string }>;
    for (const row of rows) {
      const list = out.get(row.task_id) ?? [];
      list.push(row.depends_on_task_id);
      out.set(row.task_id, list);
    }
    return out;
  }

  addTaskLink(input: {
    taskId: string;
    kind: BotTaskLinkKind;
    targetId: string;
    hostId?: string | null;
    workspaceId?: string | null;
    targetBotId?: string | null;
    relation?: BotTaskLinkRelation;
    label?: string | null;
    deliverable?: (BotTaskDeliverableInput & { createdBy?: string | null }) | null;
    actorKind?: BotTaskActorKind;
    actorId?: string | null;
    nowIso?: string;
  }): { link: BotTaskLink; deduplicated: boolean; deliverableAdded: boolean } {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    return this.withImmediateTx(() => {
      const existing = this.getTaskInner(input.taskId);
      if (!existing) {
        throw new Error(`Task '${input.taskId}' not found`);
      }
      const nowIso = input.nowIso?.trim() || new Date().toISOString();
      const linkResult = this.addTaskLinkInner({
        taskId: input.taskId,
        kind: input.kind,
        targetId: input.targetId.trim(),
        hostId: input.hostId,
        workspaceId: input.workspaceId,
        targetBotId: input.targetBotId,
        relation: input.relation,
        label: input.label,
        createdAt: nowIso,
      });
      let deliverableAdded = false;
      if (input.deliverable) {
        const delRes = this.addTaskDeliverableInner(input.taskId, input.deliverable, nowIso);
        deliverableAdded = !delRes.deduplicated;
      }
      if (!linkResult.deduplicated || deliverableAdded) {
        this.db
          .prepare(`UPDATE bot_tasks SET updated_at = ? WHERE task_id = ?`)
          .run(nowIso, input.taskId);
        this.insertTaskEventInner({
          taskId: input.taskId,
          eventKind: deliverableAdded && linkResult.deduplicated ? "deliverable_added" : "linked",
          actorKind: input.actorKind ?? "system",
          actorId: input.actorId ?? null,
          fromStatus: existing.status,
          toStatus: existing.status,
          fromBotId: existing.ownerBotId,
          toBotId: existing.ownerBotId,
          summary: `Linked ${input.kind}:${input.targetId.trim()}`,
          createdAt: nowIso,
        });
      }
      return {
        link: linkResult.link,
        deduplicated: linkResult.deduplicated,
        deliverableAdded,
      };
    });
  }

  addTaskDeliverable(
    taskId: string,
    deliverable: BotTaskDeliverableInput & { createdBy?: string | null },
    options?: { actorKind?: BotTaskActorKind; actorId?: string | null; nowIso?: string },
  ): { deliverable: BotTaskDeliverable; deduplicated: boolean } {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    return this.withImmediateTx(() => {
      const existing = this.getTaskInner(taskId);
      if (!existing) {
        throw new Error(`Task '${taskId}' not found`);
      }
      const nowIso = options?.nowIso?.trim() || new Date().toISOString();
      const res = this.addTaskDeliverableInner(taskId, deliverable, nowIso);
      if (!res.deduplicated) {
        this.db
          .prepare(`UPDATE bot_tasks SET updated_at = ? WHERE task_id = ?`)
          .run(nowIso, taskId);
        this.insertTaskEventInner({
          taskId,
          eventKind: "deliverable_added",
          actorKind: options?.actorKind ?? "system",
          actorId: options?.actorId ?? deliverable.createdBy ?? null,
          fromStatus: existing.status,
          toStatus: existing.status,
          fromBotId: existing.ownerBotId,
          toBotId: existing.ownerBotId,
          summary: `Added ${deliverable.kind} deliverable: ${deliverable.label}`,
          createdAt: nowIso,
        });
      }
      return res;
    });
  }

  listTaskLinks(taskId: string): BotTaskLink[] {
    if (this.closed || !taskId.trim()) return [];
    const rows = this.db
      .prepare(`SELECT * FROM bot_task_links WHERE task_id = ? ORDER BY created_at ASC`)
      .all(taskId.trim()) as Record<string, unknown>[];
    return rows.map((r) => this.mapTaskLinkRow(r));
  }

  listTaskLinksForTasks(taskIds: readonly string[]): Map<string, BotTaskLink[]> {
    const out = new Map<string, BotTaskLink[]>();
    if (this.closed || taskIds.length === 0) return out;
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM bot_task_links WHERE task_id IN (${placeholders}) ORDER BY created_at ASC`,
        )
        .all(...chunk) as Record<string, unknown>[];
      for (const row of rows) {
        const link = this.mapTaskLinkRow(row);
        const list = out.get(link.taskId) ?? [];
        list.push(link);
        out.set(link.taskId, list);
      }
    }
    return out;
  }

  findTaskIdsByLink(kind: BotTaskLinkKind, targetId: string): string[] {
    if (this.closed || !targetId.trim()) return [];
    const rows = this.db
      .prepare(
        `SELECT task_id FROM bot_task_links WHERE kind = ? AND target_id = ? ORDER BY created_at DESC`,
      )
      .all(kind, targetId.trim()) as Array<{ task_id: string }>;
    return rows.map((r) => r.task_id);
  }

  hasTaskAssociationForAgent(agentId: string): boolean {
    if (this.closed || !agentId.trim()) return false;
    const cleanAgentId = agentId.trim();
    const linkRow = this.db
      .prepare(`SELECT 1 AS hit FROM bot_task_links WHERE kind = 'agent' AND target_id = ? LIMIT 1`)
      .get(cleanAgentId) as { hit?: number } | undefined;
    if (linkRow?.hit) return true;
    const dispatchRow = this.db
      .prepare(
        `SELECT 1 AS hit FROM bot_dispatches WHERE target_agent_id = ? AND task_id IS NOT NULL LIMIT 1`,
      )
      .get(cleanAgentId) as { hit?: number } | undefined;
    if (dispatchRow?.hit) return true;
    const delegationRow = this.db
      .prepare(
        `SELECT 1 AS hit FROM bot_delegations WHERE bot_agent_id = ? AND task_id IS NOT NULL LIMIT 1`,
      )
      .get(cleanAgentId) as { hit?: number } | undefined;
    if (delegationRow?.hit) return true;
    const threadTaskRow = this.db
      .prepare(
        `SELECT 1 AS hit
         FROM bot_threads th
         WHERE th.agent_id = ?
           AND (
             EXISTS (SELECT 1 FROM bot_tasks t WHERE t.source_thread_id = th.thread_id)
             OR EXISTS (
               SELECT 1 FROM bot_task_links l
               WHERE l.kind = 'thread' AND l.target_id = th.thread_id
             )
           )
         LIMIT 1`,
      )
      .get(cleanAgentId) as { hit?: number } | undefined;
    return Boolean(threadTaskRow?.hit);
  }

  markTaskLinksTerminalAt(kind: BotTaskLinkKind, targetId: string, terminalAtIso: string): number {
    if (this.closed || !targetId.trim() || !terminalAtIso.trim()) return 0;
    const res = this.db
      .prepare(`UPDATE bot_task_links SET last_terminal_at = ? WHERE kind = ? AND target_id = ?`)
      .run(terminalAtIso.trim(), kind, targetId.trim());
    const changed = Number(res.changes ?? 0);
    if (changed > 0) {
      this.bumpTaskWriteGen();
    }
    return changed;
  }

  appendTaskEvent(input: {
    taskId: string;
    eventKind: BotTaskEventKind;
    actorKind: BotTaskActorKind;
    actorId?: string | null;
    fromStatus?: BotTaskStatus | null;
    toStatus?: BotTaskStatus | null;
    fromBotId?: string | null;
    toBotId?: string | null;
    summary: string;
    detailJson?: string | null;
    createdAt?: string;
  }): BotTaskEvent | null {
    if (this.closed || !input.taskId.trim()) return null;
    return this.insertTaskEventInner({
      ...input,
      createdAt: input.createdAt?.trim() || new Date().toISOString(),
    });
  }

  listTaskDeliverables(taskId: string): BotTaskDeliverable[] {
    if (this.closed || !taskId.trim()) return [];
    const rows = this.db
      .prepare(`SELECT * FROM bot_task_deliverables WHERE task_id = ? ORDER BY created_at ASC`)
      .all(taskId.trim()) as Record<string, unknown>[];
    return rows.map((r) => this.mapTaskDeliverableRow(r));
  }

  listTaskDeliverablesForTasks(taskIds: readonly string[]): Map<string, BotTaskDeliverable[]> {
    const out = new Map<string, BotTaskDeliverable[]>();
    if (this.closed || taskIds.length === 0) return out;
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const BATCH_SIZE = 400;
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM bot_task_deliverables
           WHERE task_id IN (${placeholders})
           ORDER BY created_at ASC`,
        )
        .all(...chunk) as Record<string, unknown>[];
      for (const row of rows) {
        const del = this.mapTaskDeliverableRow(row);
        const list = out.get(del.taskId) ?? [];
        list.push(del);
        out.set(del.taskId, list);
      }
    }
    return out;
  }

  listDelegationsForThreads(threadIds: readonly string[]): BotDelegationRecord[] {
    if (this.closed || threadIds.length === 0) return [];
    const unique = Array.from(new Set(threadIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const seen = new Set<string>();
    const out: BotDelegationRecord[] = [];
    // Two IN clauses per query -> chunk by 200 (<= 400 params, safely under SQLite's 999 limit).
    const BATCH_SIZE = 200;
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT ${DELEGATION_SELECT_COLS}
           FROM bot_delegations
           WHERE bot_thread_id IN (${placeholders})
              OR caller_thread_id IN (${placeholders})
           ORDER BY COALESCE(completed_at, updated_at, created_at) DESC, rowid DESC`,
        )
        .all(...chunk, ...chunk) as BotDelegationRow[];
      for (const row of rows) {
        if (seen.has(row.delegation_id)) continue;
        seen.add(row.delegation_id);
        out.push(this.mapDelegationRow(row));
      }
    }
    if (unique.length > BATCH_SIZE && out.length > 1) {
      out.sort((a, b) => {
        const tsA = a.completedAt ?? a.updatedAt ?? a.createdAt;
        const tsB = b.completedAt ?? b.updatedAt ?? b.createdAt;
        if (tsA !== tsB) return tsB.localeCompare(tsA);
        return b.delegationId.localeCompare(a.delegationId);
      });
    }
    return out;
  }

  listLatestTaskEventsForTasks(
    taskIds: readonly string[],
    eventKinds: readonly string[] = ["progress_note", "status_changed", "blocked"],
  ): Map<string, BotTaskEvent> {
    const out = new Map<string, BotTaskEvent>();
    if (this.closed || taskIds.length === 0 || eventKinds.length === 0) return out;
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const kindPlaceholders = eventKinds.map(() => "?").join(", ");
    const BATCH_SIZE = 400;
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT *,
                    ROW_NUMBER() OVER (
                      PARTITION BY task_id
                      ORDER BY created_at DESC, rowid DESC
                    ) AS rn
             FROM bot_task_events
             WHERE task_id IN (${placeholders})
               AND event_kind IN (${kindPlaceholders})
               AND summary IS NOT NULL
               AND TRIM(summary) != ''
           )
           WHERE rn = 1`,
        )
        .all(...chunk, ...eventKinds) as Record<string, unknown>[];
      for (const row of rows) {
        const mapped = this.mapTaskEventRow(row);
        out.set(mapped.taskId, mapped);
      }
    }
    return out;
  }

  listTaskEvents(taskId: string, limit = 50): BotTaskEvent[] {
    if (this.closed || !taskId.trim()) return [];
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_task_events
         WHERE task_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(taskId.trim(), bounded) as Record<string, unknown>[];
    return rows.map((r) => this.mapTaskEventRow(r)).reverse();
  }

  countReopensForTasks(taskIds: readonly string[], limitPerTask = 200): Map<string, number> {
    const out = new Map<string, number>();
    if (this.closed || taskIds.length === 0) return out;
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const rawLimit = Number.isFinite(limitPerTask) ? limitPerTask : 200;
    const bounded = Math.max(1, Math.min(200, Math.floor(rawLimit)));
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT task_id, COUNT(*) AS reopen_count
           FROM (
             SELECT task_id, event_kind, from_status, to_status,
                    ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at DESC, rowid DESC) AS __rn
             FROM bot_task_events
             WHERE task_id IN (${placeholders})
           )
           WHERE __rn <= ?
             AND event_kind = 'status_changed'
             AND from_status IN ('done', 'cancelled')
             AND to_status IN ('pending', 'in_progress', 'waiting', 'blocked')
           GROUP BY task_id`,
        )
        .all(...chunk, bounded) as Array<{ task_id: string; reopen_count: number }>;
      for (const row of rows) {
        out.set(row.task_id, Number(row.reopen_count) || 0);
      }
    }
    return out;
  }

  /** Counts task events whose JSON `detail_json.routingEvent` matches `routingEvent` without truncation. */
  countTaskRoutingEvents(taskId: string, routingEvent: string): number {
    const cleanTaskId = taskId.trim();
    const targetEvent = routingEvent.trim();
    if (this.closed || !cleanTaskId || !targetEvent) return 0;
    const rows = this.db
      .prepare(
        `SELECT detail_json FROM bot_task_events
         WHERE task_id = ? AND detail_json IS NOT NULL`,
      )
      .all(cleanTaskId) as Array<{ detail_json: string }>;
    let count = 0;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.detail_json) as { routingEvent?: unknown } | null;
        if (parsed && typeof parsed === "object" && parsed.routingEvent === targetEvent) {
          count += 1;
        }
      } catch {
        // Ignore malformed detail JSON rows
      }
    }
    return count;
  }

  getLatestTaskStatusChangedEvent(taskId: string): BotTaskEvent | null {
    const cleanTaskId = taskId.trim();
    if (this.closed || !cleanTaskId) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM bot_task_events
         WHERE task_id = ? AND event_kind = 'status_changed'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(cleanTaskId) as Record<string, unknown> | undefined;
    return row ? this.mapTaskEventRow(row) : null;
  }

  hasTaskFailedExecutionSince(taskId: string, sinceIso: string): boolean {
    const cleanTaskId = taskId.trim();
    const cleanSince = sinceIso.trim();
    if (this.closed || !cleanTaskId || !cleanSince) return false;
    const failedDispatch = this.db
      .prepare(
        `SELECT 1 FROM bot_dispatches
         WHERE task_id = ?
           AND status = 'failed'
           AND COALESCE(completed_at, updated_at) >= ?
         LIMIT 1`,
      )
      .get(cleanTaskId, cleanSince);
    if (failedDispatch) {
      return true;
    }
    const failedDelegation = this.db
      .prepare(
        `SELECT 1 FROM bot_delegations
         WHERE (task_id = ? OR caller_task_id = ?)
           AND status = 'failed'
           AND COALESCE(completed_at, updated_at) >= ?
         LIMIT 1`,
      )
      .get(cleanTaskId, cleanTaskId, cleanSince);
    return Boolean(failedDelegation);
  }

  hasHealthyDispatchForAgentSince(
    taskId: string,
    targetAgentId: string,
    sinceIso: string,
  ): boolean {
    const cleanTaskId = taskId.trim();
    const cleanAgentId = targetAgentId.trim();
    const cleanSince = sinceIso.trim();
    if (this.closed || !cleanTaskId || !cleanAgentId || !cleanSince) return false;
    const row = this.db
      .prepare(
        `SELECT 1 FROM bot_dispatches
         WHERE task_id = ?
           AND target_agent_id = ?
           AND status IN ('running', 'completed')
           AND COALESCE(completed_at, updated_at) >= ?
         LIMIT 1`,
      )
      .get(cleanTaskId, cleanAgentId, cleanSince);
    return Boolean(row);
  }

  /**
   * Auto-recovers a task blocked strictly by system `max_escalation_steps_reached`
   * back to `in_progress` when healthy execution resumes or completes with no
   * failed dispatches/delegations at or after the block event.
   * Never overrides manual blocks, edited blockedReason, budget blocks, or failure blocks.
   */
  recoverAutoEscalationBlockedTask(params: {
    taskId: string;
    actorId: string;
    trigger: "dispatch_started" | "linked_turn_completed";
    nowIso?: string;
    requireHealthyDispatchForAgentId?: string;
    extraDetail?: Record<string, unknown>;
  }): { task: BotTaskDbRow; previousBlockedReason: string } | null {
    const cleanTaskId = params.taskId.trim();
    if (this.closed || !cleanTaskId) return null;
    const task = this.getTask(cleanTaskId);
    if (!task || task.status !== "blocked") return null;
    const blockedReason = task.blockedReason?.trim() ?? "";
    if (!blockedReason) return null;

    const latestStatusEvent = this.getLatestTaskStatusChangedEvent(cleanTaskId);
    if (
      !latestStatusEvent ||
      latestStatusEvent.actorKind !== "system" ||
      !latestStatusEvent.detailJson
    ) {
      return null;
    }
    let parsedDetail: { routingEvent?: unknown; reason?: unknown } | null = null;
    try {
      parsedDetail = JSON.parse(latestStatusEvent.detailJson) as {
        routingEvent?: unknown;
        reason?: unknown;
      } | null;
    } catch {
      return null;
    }
    if (
      !parsedDetail ||
      typeof parsedDetail !== "object" ||
      parsedDetail.routingEvent !== "escalation_blocked" ||
      parsedDetail.reason !== "max_escalation_steps_reached"
    ) {
      return null;
    }
    if (latestStatusEvent.summary.trim() !== blockedReason) {
      return null;
    }
    if (
      params.requireHealthyDispatchForAgentId &&
      !this.hasHealthyDispatchForAgentSince(
        cleanTaskId,
        params.requireHealthyDispatchForAgentId,
        latestStatusEvent.createdAt,
      )
    ) {
      return null;
    }
    if (this.hasTaskFailedExecutionSince(cleanTaskId, latestStatusEvent.createdAt)) {
      return null;
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const summary = `Auto-recovered task '${cleanTaskId}' to in_progress after healthy progress (${params.trigger}).`;
    const updated = this.updateTask(cleanTaskId, {
      status: "in_progress",
      blockedReason: null,
      eventKind: "status_changed",
      eventActorKind: "system",
      eventActorId: params.actorId,
      eventSummary: summary,
      eventDetailJson: JSON.stringify({
        routingEvent: "escalation_recovered",
        previousReason: "max_escalation_steps_reached",
        trigger: params.trigger,
        blockEventCreatedAt: latestStatusEvent.createdAt,
        ...params.extraDetail,
      }),
      nowIso,
    }).task;
    return { task: updated, previousBlockedReason: blockedReason };
  }

  listLatestProgressNotesForTasks(
    taskIds: readonly string[],
  ): Map<string, BotTaskProgressLastNote> {
    const out = new Map<string, BotTaskProgressLastNote>();
    if (this.closed || taskIds.length === 0) return out;
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    for (let offset = 0; offset < unique.length; offset += 400) {
      const chunk = unique.slice(offset, offset + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT task_id, actor_id, summary, detail_json, created_at
           FROM (
             SELECT task_id, actor_id, summary, detail_json, created_at,
                    ROW_NUMBER() OVER (
                      PARTITION BY task_id
                      ORDER BY created_at DESC, rowid DESC
                    ) AS rn
             FROM bot_task_events
             WHERE task_id IN (${placeholders}) AND event_kind = 'progress_note'
           )
           WHERE rn = 1`,
        )
        .all(...chunk) as Array<{
        task_id: string;
        actor_id: string | null;
        summary: string;
        detail_json: string | null;
        created_at: string;
      }>;
      for (const row of rows) {
        let text = row.summary;
        if (row.detail_json) {
          try {
            const parsed = JSON.parse(row.detail_json) as { text?: unknown };
            if (typeof parsed.text === "string" && parsed.text.trim()) {
              text = parsed.text.trim();
            }
          } catch {
            // Fall back to summary text
          }
        }
        out.set(row.task_id, {
          at: row.created_at,
          by: row.actor_id ?? null,
          text,
        });
      }
    }
    return out;
  }

  listLatestReopenAtForTasks(taskIds: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (this.closed || taskIds.length === 0) return out;
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    for (let offset = 0; offset < unique.length; offset += 400) {
      const chunk = unique.slice(offset, offset + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT task_id, MAX(created_at) AS reopened_at
           FROM bot_task_events
           WHERE task_id IN (${placeholders})
             AND event_kind = 'status_changed'
             AND from_status IN ('done', 'cancelled')
             AND to_status IN ('pending', 'in_progress', 'waiting', 'blocked')
           GROUP BY task_id`,
        )
        .all(...chunk) as Array<{ task_id: string; reopened_at: string | null }>;
      for (const row of rows) {
        if (typeof row.reopened_at === "string" && row.reopened_at.trim()) {
          out.set(row.task_id, row.reopened_at);
        }
      }
    }
    return out;
  }

  listTasksByRootTaskId(rootTaskId: string, limit = 500): BotTaskDbRow[] {
    if (this.closed || !rootTaskId.trim()) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_tasks
         WHERE root_task_id = ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(rootTaskId.trim(), bounded) as Record<string, unknown>[];
    return rows.map((r) => this.mapBotTaskRow(r));
  }

  listTasksByRootTaskIds(
    rootTaskIds: readonly string[],
    limitPerRoot = 500,
  ): Map<string, BotTaskDbRow[]> {
    const out = new Map<string, BotTaskDbRow[]>();
    if (this.closed || rootTaskIds.length === 0) return out;
    const unique = Array.from(new Set(rootTaskIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const bounded = Math.max(1, Math.min(500, Math.floor(limitPerRoot)));
    const chunkSize = 400;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const chunk = unique.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT *, ROW_NUMBER() OVER (PARTITION BY root_task_id ORDER BY created_at ASC, rowid ASC) AS __rn
             FROM bot_tasks
             WHERE root_task_id IN (${placeholders})
           )
           WHERE __rn <= ?
           ORDER BY root_task_id ASC, __rn ASC`,
        )
        .all(...chunk, bounded) as Record<string, unknown>[];
      for (const raw of rows) {
        const mapped = this.mapBotTaskRow(raw);
        const list = out.get(mapped.rootTaskId) ?? [];
        list.push(mapped);
        out.set(mapped.rootTaskId, list);
      }
    }
    return out;
  }

  hasMoreRecentTriggerRunsForBots(
    botIds: readonly string[],
    sinceIso: string,
    offset: number,
  ): boolean {
    if (this.closed || botIds.length === 0) return false;
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return false;
    const safeOffset = Math.max(0, Math.floor(offset));
    const placeholders = unique.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM bot_trigger_runs
         WHERE bot_id IN (${placeholders})
           AND source != 'delegation'
           AND (trigger_id IS NULL OR trigger_id NOT LIKE 'dispatch:%')
           AND source NOT LIKE 'dispatch:%'
           AND (
             status = 'queued'
             OR (settlement_status IS NOT NULL AND settled_at IS NULL)
             OR created_at >= ?
           )
         ORDER BY
           CASE
             WHEN status = 'queued' OR (settlement_status IS NOT NULL AND settled_at IS NULL) THEN 0
             ELSE 1
           END ASC,
           created_at DESC,
           rowid DESC
         LIMIT 1 OFFSET ?`,
      )
      .get(...unique, sinceIso, safeOffset) as { found?: number } | undefined;
    return row !== undefined;
  }

  countRecentTriggerRunsForBots(
    botIds: readonly string[],
    sinceIso: string,
  ): { total: number; active: number } {
    if (this.closed || botIds.length === 0) return { total: 0, active: 0 };
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return { total: 0, active: 0 };
    const placeholders = unique.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'queued' OR (settlement_status IS NOT NULL AND settled_at IS NULL) THEN 1 ELSE 0 END) AS active
         FROM bot_trigger_runs
         WHERE bot_id IN (${placeholders})
           AND source != 'delegation'
           AND (trigger_id IS NULL OR trigger_id NOT LIKE 'dispatch:%')
           AND source NOT LIKE 'dispatch:%'
           AND (
             status = 'queued'
             OR (settlement_status IS NOT NULL AND settled_at IS NULL)
             OR created_at >= ?
           )`,
      )
      .get(...unique, sinceIso) as { total?: number; active?: number | null } | undefined;
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
    };
  }

  listTriggerRunSummaryRowsForBots(
    botIds: readonly string[],
    sinceIso: string,
    limit = 2000,
  ): Array<{
    runId: string;
    botId: string;
    source: string;
    triggerId: string | null;
    status: string;
    settlementStatus: string | null;
    settledAt: string | null;
    fallbackReason: string | null;
    taskId: string | null;
  }> {
    if (this.closed || botIds.length === 0) return [];
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const bounded = Math.max(1, Math.min(5000, Math.floor(limit)));
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT run_id, bot_id, source, trigger_id, status, settlement_status, settled_at, fallback_reason, task_id
         FROM bot_trigger_runs
         WHERE bot_id IN (${placeholders})
           AND source != 'delegation'
           AND (trigger_id IS NULL OR trigger_id NOT LIKE 'dispatch:%')
           AND source NOT LIKE 'dispatch:%'
           AND (
             status = 'queued'
             OR (settlement_status IS NOT NULL AND settled_at IS NULL)
             OR created_at >= ?
           )
         ORDER BY
           CASE
             WHEN status = 'queued' OR (settlement_status IS NOT NULL AND settled_at IS NULL) THEN 0
             ELSE 1
           END ASC,
           created_at DESC,
           rowid DESC
         LIMIT ?`,
      )
      .all(...unique, sinceIso, bounded) as Array<{
      run_id: string;
      bot_id: string;
      source: string;
      trigger_id: string | null;
      status: string;
      settlement_status: string | null;
      settled_at: string | null;
      fallback_reason: string | null;
      task_id: string | null;
    }>;
    return rows.map((row) => ({
      runId: row.run_id,
      botId: row.bot_id,
      source: row.source,
      triggerId: row.trigger_id,
      status: row.status,
      settlementStatus: row.settlement_status,
      settledAt: row.settled_at,
      fallbackReason: row.fallback_reason,
      taskId: row.task_id,
    }));
  }

  /**
   * Exact SQL aggregation for `bot_trigger_runs` inside the topology window (no 2000-row cap).
   * Excludes dispatch callbacks and runs linked to tasks owned by bots outside `botIds`.
   */
  summarizeTriggerRunsForBots(
    botIds: readonly string[],
    sinceIso: string,
    topReasonsLimit = 20,
  ): {
    total: number;
    succeeded: number;
    failed: number;
    unsettled: number;
    fallbackCount: number;
    rawFallbackReasons: Array<{ reason: string; count: number }>;
  } {
    const empty = {
      total: 0,
      succeeded: 0,
      failed: 0,
      unsettled: 0,
      fallbackCount: 0,
      rawFallbackReasons: [] as Array<{ reason: string; count: number }>,
    };
    if (this.closed || botIds.length === 0) return empty;
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return empty;
    const placeholders = unique.map(() => "?").join(", ");
    const safeReasonsLimit = Math.max(1, Math.min(50, Math.floor(topReasonsLimit)));
    const baseWhere = `
      FROM bot_trigger_runs r
      LEFT JOIN bot_tasks t ON t.task_id = r.task_id
      WHERE r.bot_id IN (${placeholders})
        AND r.source != 'delegation'
        AND (r.trigger_id IS NULL OR r.trigger_id NOT LIKE 'dispatch:%')
        AND r.source NOT LIKE 'dispatch:%'
        AND (r.task_id IS NULL OR t.task_id IS NULL OR t.owner_bot_id IN (${placeholders}))
        AND (
          r.status = 'queued'
          OR (r.settlement_status IS NOT NULL AND r.settled_at IS NULL)
          OR r.created_at >= ?
        )
    `;
    const agg = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN r.status = 'completed' THEN 1 ELSE 0 END) AS succeeded,
           SUM(CASE WHEN r.status IN ('failed', 'blocked_budget', 'blocked_rate_limit', 'blocked_paused') THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN r.status = 'queued' OR (r.settlement_status IS NOT NULL AND r.settled_at IS NULL) THEN 1 ELSE 0 END) AS unsettled,
           SUM(CASE WHEN r.fallback_reason IS NOT NULL AND TRIM(r.fallback_reason) != '' THEN 1 ELSE 0 END) AS fallback_count
         ${baseWhere}`,
      )
      .get(...unique, ...unique, sinceIso) as
      | {
          total?: number;
          succeeded?: number | null;
          failed?: number | null;
          unsettled?: number | null;
          fallback_count?: number | null;
        }
      | undefined;

    const reasonRows = this.db
      .prepare(
        `SELECT TRIM(r.fallback_reason) AS reason, COUNT(*) AS cnt
         ${baseWhere}
           AND r.fallback_reason IS NOT NULL
           AND TRIM(r.fallback_reason) != ''
         GROUP BY TRIM(r.fallback_reason)
         ORDER BY cnt DESC, reason ASC
         LIMIT ?`,
      )
      .all(...unique, ...unique, sinceIso, safeReasonsLimit) as Array<{
      reason: string;
      cnt: number;
    }>;

    return {
      total: Number(agg?.total ?? 0),
      succeeded: Number(agg?.succeeded ?? 0),
      failed: Number(agg?.failed ?? 0),
      unsettled: Number(agg?.unsettled ?? 0),
      fallbackCount: Number(agg?.fallback_count ?? 0),
      rawFallbackReasons: reasonRows.map((row) => ({
        reason: String(row.reason),
        count: Number(row.cnt ?? 0),
      })),
    };
  }

  /**
   * Guarded retention cleanup for historical `bot_trigger_runs`.
   * Protects queued runs, unsettled runs (`settlement_status IS NOT NULL AND settled_at IS NULL`),
   * and recent failed / blocked_* / fallback_reason rows inside the extended error retention window.
   */
  pruneExpiredTriggerRuns(options?: {
    retentionDays?: number;
    errorRetentionDays?: number;
    nowMs?: number;
    maxDelete?: number;
  }): { deleted: number; cutoffIso: string; errorCutoffIso: string } {
    const nowMs = options?.nowMs ?? Date.now();
    const retentionDays = Math.max(7, Math.floor(options?.retentionDays ?? 30));
    const errorRetentionDays = Math.max(
      retentionDays,
      Math.floor(options?.errorRetentionDays ?? 30),
    );
    const maxDelete = Math.max(1, Math.min(5000, Math.floor(options?.maxDelete ?? 500)));
    const cutoffIso = new Date(nowMs - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const errorCutoffIso = new Date(nowMs - errorRetentionDays * 24 * 60 * 60 * 1000).toISOString();
    if (this.closed) {
      return { deleted: 0, cutoffIso, errorCutoffIso };
    }
    const result = this.db
      .prepare(
        `DELETE FROM bot_trigger_runs
         WHERE rowid IN (
           SELECT rowid FROM bot_trigger_runs
           WHERE status != 'queued'
             AND NOT (settlement_status IS NOT NULL AND settled_at IS NULL)
             AND (
               (status NOT IN ('failed', 'blocked_budget', 'blocked_rate_limit', 'blocked_paused')
                AND (fallback_reason IS NULL OR TRIM(fallback_reason) = '')
                AND created_at < ?)
               OR created_at < ?
             )
           ORDER BY created_at ASC, rowid ASC
           LIMIT ?
         )`,
      )
      .run(cutoffIso, errorCutoffIso, maxDelete) as { changes?: number };
    const deleted = Number(result?.changes ?? 0);
    if (deleted > 0) {
      this.bumpTaskWriteGen();
    }
    return {
      deleted,
      cutoffIso,
      errorCutoffIso,
    };
  }

  /**
   * Lightweight distinct trigger-key aggregate for live-mode `hiddenSummary.omittedTriggers`.
   * Avoids scanning full 30-day `bot_trigger_runs` detail rows (`summary`, `delivery`, etc.),
   * chunks bot-ID bindings to stay under SQLite parameter limits, caps `taskIdsNeedingCheck`
   * at the 20 latest distinct tasks per trigger key (fail-closed if all probes are denied by
   * a custom task filter), and excludes runs linked to tasks owned by bots outside `botIds`.
   */
  listDistinctTriggerKeysForBots(
    botIds: readonly string[],
    sinceIso: string,
  ): Array<{
    botId: string;
    kind: "schedule" | "event";
    triggerId: string;
    hasTasklessRun: boolean;
    taskIdsNeedingCheck: string[];
  }> {
    if (this.closed || botIds.length === 0) return [];
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const CHUNK_SIZE = 400;
    const TASK_ID_PROBES_PER_TRIGGER = 20;
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
      chunks.push(unique.slice(i, i + CHUNK_SIZE));
    }

    const byKey = new Map<
      string,
      {
        botId: string;
        kind: "schedule" | "event";
        triggerId: string;
        hasTasklessRun: boolean;
        taskIds: Set<string>;
      }
    >();

    const ensure = (botId: string, kind: "schedule" | "event", triggerId: string) => {
      const key = `${kind}:${botId}:${triggerId}`;
      let entry = byKey.get(key);
      if (!entry) {
        entry = { botId, kind, triggerId, hasTasklessRun: false, taskIds: new Set() };
        byKey.set(key, entry);
      }
      return entry;
    };

    for (const botChunk of chunks) {
      const placeholders = botChunk.map(() => "?").join(", ");
      const tasklessRows = this.db
        .prepare(
          `SELECT bot_id,
                  CASE WHEN source = 'schedule' THEN 'schedule' ELSE 'event' END AS kind,
                  CASE WHEN trigger_id LIKE 'task_reconcile:%' THEN 'task_reconcile' ELSE COALESCE(NULLIF(trigger_id, ''), source) END AS trig_id
           FROM bot_trigger_runs
           WHERE bot_id IN (${placeholders})
             AND source != 'delegation'
             AND (trigger_id IS NULL OR trigger_id NOT LIKE 'dispatch:%')
             AND source NOT LIKE 'dispatch:%'
             AND created_at >= ?
             AND (task_id IS NULL OR NOT EXISTS (SELECT 1 FROM bot_tasks t WHERE t.task_id = bot_trigger_runs.task_id))
           GROUP BY bot_id, kind, trig_id`,
        )
        .all(...botChunk, sinceIso) as Array<{
        bot_id: string;
        kind: string;
        trig_id: string;
      }>;
      for (const row of tasklessRows) {
        const entry = ensure(
          row.bot_id,
          row.kind === "schedule" ? "schedule" : "event",
          row.trig_id,
        );
        entry.hasTasklessRun = true;
        entry.taskIds.clear();
      }
    }

    for (const botChunk of chunks) {
      const botPlaceholders = botChunk.map(() => "?").join(", ");
      for (const ownerChunk of chunks) {
        const ownerPlaceholders = ownerChunk.map(() => "?").join(", ");
        const linkedRows = this.db
          .prepare(
            `WITH ranked AS (
               SELECT r.bot_id AS bot_id,
                      CASE WHEN r.source = 'schedule' THEN 'schedule' ELSE 'event' END AS kind,
                      CASE WHEN r.trigger_id LIKE 'task_reconcile:%' THEN 'task_reconcile' ELSE COALESCE(NULLIF(r.trigger_id, ''), r.source) END AS trig_id,
                      r.task_id AS task_id,
                      MAX(r.created_at) AS latest_at
               FROM bot_trigger_runs r
               JOIN bot_tasks t ON t.task_id = r.task_id
               WHERE r.bot_id IN (${botPlaceholders})
                 AND t.owner_bot_id IN (${ownerPlaceholders})
                 AND r.source != 'delegation'
                 AND (r.trigger_id IS NULL OR r.trigger_id NOT LIKE 'dispatch:%')
                 AND r.source NOT LIKE 'dispatch:%'
                 AND r.created_at >= ?
               GROUP BY r.bot_id, kind, trig_id, r.task_id
             ),
             numbered AS (
               SELECT bot_id, kind, trig_id, task_id,
                      ROW_NUMBER() OVER (
                        PARTITION BY bot_id, kind, trig_id
                        ORDER BY latest_at DESC, task_id DESC
                      ) AS rn
               FROM ranked
             )
             SELECT bot_id, kind, trig_id, task_id
             FROM numbered
             WHERE rn <= ?`,
          )
          .all(...botChunk, ...ownerChunk, sinceIso, TASK_ID_PROBES_PER_TRIGGER) as Array<{
          bot_id: string;
          kind: string;
          trig_id: string;
          task_id: string;
        }>;
        for (const row of linkedRows) {
          const kind = row.kind === "schedule" ? "schedule" : "event";
          const key = `${kind}:${row.bot_id}:${row.trig_id}`;
          const existing = byKey.get(key);
          if (existing?.hasTasklessRun) continue;
          const entry = existing ?? ensure(row.bot_id, kind, row.trig_id);
          if (row.task_id && entry.taskIds.size < TASK_ID_PROBES_PER_TRIGGER) {
            entry.taskIds.add(row.task_id);
          }
        }
      }
    }

    return Array.from(byKey.values()).map((entry) => ({
      botId: entry.botId,
      kind: entry.kind,
      triggerId: entry.triggerId,
      hasTasklessRun: entry.hasTasklessRun,
      taskIdsNeedingCheck: entry.hasTasklessRun ? [] : Array.from(entry.taskIds),
    }));
  }

  listRecentTasksForBots(botIds: readonly string[], sinceIso: string, limit = 500): BotTaskDbRow[] {
    if (this.closed || botIds.length === 0) return [];
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_tasks
         WHERE owner_bot_id IN (${placeholders})
           AND (status IN ('pending', 'in_progress', 'waiting', 'blocked') OR updated_at >= ?)
         ORDER BY
           CASE
             WHEN status = 'blocked' THEN 0
             WHEN status IN ('pending', 'in_progress', 'waiting') THEN 1
             ELSE 2
           END ASC,
           updated_at DESC,
           rowid DESC
         LIMIT ?`,
      )
      .all(...unique, sinceIso, bounded) as Record<string, unknown>[];
    return rows.map((r) => this.mapBotTaskRow(r));
  }

  hasMoreRecentTasksForBots(botIds: readonly string[], sinceIso: string, offset: number): boolean {
    if (this.closed || botIds.length === 0) return false;
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return false;
    const safeOffset = Math.max(0, Math.floor(offset));
    const placeholders = unique.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM bot_tasks
         WHERE owner_bot_id IN (${placeholders})
           AND (status IN ('pending', 'in_progress', 'waiting', 'blocked') OR updated_at >= ?)
         ORDER BY
           CASE
             WHEN status = 'blocked' THEN 0
             WHEN status IN ('pending', 'in_progress', 'waiting') THEN 1
             ELSE 2
           END ASC,
           updated_at DESC,
           rowid DESC
         LIMIT 1 OFFSET ?`,
      )
      .get(...unique, sinceIso, safeOffset) as { found?: number } | undefined;
    return row !== undefined;
  }

  countRecentTasksForBots(
    botIds: readonly string[],
    sinceIso: string,
  ): { total: number; active: number } {
    if (this.closed || botIds.length === 0) return { total: 0, active: 0 };
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return { total: 0, active: 0 };
    const placeholders = unique.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status IN ('pending', 'in_progress', 'waiting', 'blocked') THEN 1 ELSE 0 END) AS active
         FROM bot_tasks
         WHERE owner_bot_id IN (${placeholders})
           AND (status IN ('pending', 'in_progress', 'waiting', 'blocked') OR updated_at >= ?)`,
      )
      .get(...unique, sinceIso) as { total?: number; active?: number | null } | undefined;
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
    };
  }

  listRecentDelegationsForGraph(
    botIds: readonly string[],
    sinceIso: string,
    limit = 200,
  ): BotDelegationRecord[] {
    if (this.closed || botIds.length === 0) return [];
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE (bot_id IN (${placeholders}) OR caller_bot_id IN (${placeholders}))
           AND (
             status IN ('running', 'waiting_permission', 'needs_input')
             OR COALESCE(completed_at, updated_at, created_at) >= ?
           )
         ORDER BY
           CASE
             WHEN status IN ('waiting_permission', 'needs_input') THEN 0
             WHEN status = 'running' THEN 1
             ELSE 2
           END ASC,
           COALESCE(completed_at, updated_at, created_at) DESC
         LIMIT ?`,
      )
      .all(...unique, ...unique, sinceIso, bounded) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  countRecentDelegationsForGraph(
    botIds: readonly string[],
    sinceIso: string,
  ): { total: number; active: number } {
    if (this.closed || botIds.length === 0) return { total: 0, active: 0 };
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return { total: 0, active: 0 };
    const placeholders = unique.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status IN ('running', 'waiting_permission', 'needs_input') THEN 1 ELSE 0 END) AS active
         FROM bot_delegations
         WHERE (bot_id IN (${placeholders}) OR caller_bot_id IN (${placeholders}))
           AND (
             status IN ('running', 'waiting_permission', 'needs_input')
             OR COALESCE(completed_at, updated_at, created_at) >= ?
           )`,
      )
      .get(...unique, ...unique, sinceIso) as
      | { total?: number; active?: number | null }
      | undefined;
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
    };
  }

  listRecentTaskEventsForBots(
    botIds: readonly string[],
    sinceIso: string,
    limit = 300,
  ): BotTaskEvent[] {
    return this.listRecentTaskEventsWithActivityForBots(botIds, sinceIso, limit).map(
      (entry) => entry.event,
    );
  }

  /**
   * Lists recent task events with an accurate `taskIsActive` flag scoped strictly to
   * tasks owned by `botIds` so private tasks on invisible bots never leak active state
   * or cause false `droppedActiveCount` mismatches.
   */
  listRecentTaskEventsWithActivityForBots(
    botIds: readonly string[],
    sinceIso: string,
    limit = 300,
  ): Array<{ event: BotTaskEvent; taskIsActive: boolean }> {
    if (this.closed || botIds.length === 0) return [];
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT e.*,
                CASE WHEN t.status IN ('pending', 'in_progress', 'waiting', 'blocked') THEN 1 ELSE 0 END AS _task_is_active
         FROM bot_task_events e
         LEFT JOIN bot_tasks t
           ON t.task_id = e.task_id
          AND t.owner_bot_id IN (${placeholders})
         WHERE (e.from_bot_id IN (${placeholders}) OR e.to_bot_id IN (${placeholders}))
           AND (
             t.status IN ('pending', 'in_progress', 'waiting', 'blocked')
             OR e.created_at >= ?
           )
         ORDER BY
           CASE
             WHEN t.status = 'blocked' THEN 0
             WHEN t.status IN ('pending', 'in_progress', 'waiting') THEN 1
             ELSE 2
           END ASC,
           e.created_at DESC,
           e.rowid DESC
         LIMIT ?`,
      )
      .all(...unique, ...unique, ...unique, sinceIso, bounded) as Record<string, unknown>[];
    return rows.map((r) => ({
      event: this.mapTaskEventRow(r),
      taskIsActive: Number(r._task_is_active ?? 0) === 1,
    }));
  }

  countRecentTaskEventsForBots(
    botIds: readonly string[],
    sinceIso: string,
  ): { total: number; active: number } {
    if (this.closed || botIds.length === 0) return { total: 0, active: 0 };
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return { total: 0, active: 0 };
    const placeholders = unique.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN t.status IN ('pending', 'in_progress', 'waiting', 'blocked') THEN 1 ELSE 0 END) AS active
         FROM bot_task_events e
         LEFT JOIN bot_tasks t
           ON t.task_id = e.task_id
          AND t.owner_bot_id IN (${placeholders})
         WHERE (e.from_bot_id IN (${placeholders}) OR e.to_bot_id IN (${placeholders}))
           AND (
             t.status IN ('pending', 'in_progress', 'waiting', 'blocked')
             OR e.created_at >= ?
           )`,
      )
      .get(...unique, ...unique, ...unique, sinceIso) as
      | { total?: number; active?: number | null }
      | undefined;
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
    };
  }

  listRecentDispatchesForBots(
    botIds: readonly string[],
    sinceIso: string,
    limit = 200,
  ): BotDispatchRecord[] {
    if (this.closed || botIds.length === 0) return [];
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_dispatches
         WHERE source_bot_id IN (${placeholders})
           AND (
             status = 'running'
             OR COALESCE(completed_at, updated_at, created_at) >= ?
           )
         ORDER BY
           CASE WHEN status = 'running' THEN 0 ELSE 1 END ASC,
           created_at DESC,
           rowid DESC
         LIMIT ?`,
      )
      .all(...unique, sinceIso, bounded) as Record<string, unknown>[];
    return rows.map((r) => this.mapBotDispatchRow(r));
  }

  /**
   * Per-bot recent direct dispatches fetched via a single SQLite window-function query
   * so high-volume bots never starve quieter bots under the global topology limit.
   * Excludes large prompt/result text columns.
   */
  listRecentDispatchesPerBot(
    botIds: readonly string[],
    limitPerBot = 10,
    sinceIso?: string | null,
  ): Map<string, BotRecentDispatchesPerBotEntry> {
    const result = new Map<string, BotRecentDispatchesPerBotEntry>();
    if (this.closed || botIds.length === 0) return result;
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return result;
    const safeLimit = Number.isFinite(limitPerBot) ? Math.floor(limitPerBot) : 10;
    const bounded = Math.max(1, Math.min(50, safeLimit));
    const cleanSinceIso = typeof sinceIso === "string" && sinceIso.trim() ? sinceIso.trim() : null;
    const BOT_DISPATCH_SQL_BATCH_SIZE = 400;

    for (let i = 0; i < unique.length; i += BOT_DISPATCH_SQL_BATCH_SIZE) {
      const chunk = unique.slice(i, i + BOT_DISPATCH_SQL_BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const sinceClause = cleanSinceIso
        ? "AND (status = 'running' OR COALESCE(completed_at, updated_at, created_at) >= ?)"
        : "";
      const params: Array<string | number> = cleanSinceIso
        ? [...chunk, cleanSinceIso, bounded]
        : [...chunk, bounded];
      const rows = this.db
        .prepare(
          `WITH ranked AS (
             SELECT
               dispatch_id,
               source_bot_id,
               target_agent_id,
               action,
               status,
               workspace_id,
               task_id,
               recipe_id,
               model_tier,
               created_at,
               completed_at,
               ROW_NUMBER() OVER (
                 PARTITION BY source_bot_id
                 ORDER BY
                   CASE WHEN status = 'running' THEN 0 ELSE 1 END ASC,
                   created_at DESC,
                   rowid DESC
               ) AS rn,
               COUNT(*) OVER (PARTITION BY source_bot_id) AS total_for_bot,
               SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) OVER (PARTITION BY source_bot_id) AS running_for_bot
             FROM bot_dispatches
             WHERE source_bot_id IN (${placeholders})
               ${sinceClause}
           )
           SELECT
             dispatch_id,
             source_bot_id,
             target_agent_id,
             action,
             status,
             workspace_id,
             task_id,
             recipe_id,
             model_tier,
             created_at,
             completed_at,
             total_for_bot,
             running_for_bot
           FROM ranked
           WHERE rn <= ?
           ORDER BY source_bot_id ASC, rn ASC`,
        )
        .all(...params) as Array<Record<string, unknown>>;

      for (const row of rows) {
        const sourceBotId = String(row.source_bot_id ?? "");
        if (!sourceBotId) continue;
        const rawStatus = String(row.status ?? "closed");
        let status: BotDispatchStatus = "closed";
        if (
          rawStatus === "running" ||
          rawStatus === "completed" ||
          rawStatus === "failed" ||
          rawStatus === "aborted" ||
          rawStatus === "closed"
        ) {
          status = rawStatus;
        }
        const action: "send" | "create" = row.action === "create" ? "create" : "send";
        const totalForBot = Number(row.total_for_bot ?? 0);
        const runningForBot = Number(row.running_for_bot ?? 0);
        const item: BotRecentDispatchSummaryRow = {
          dispatchId: String(row.dispatch_id ?? ""),
          sourceBotId,
          targetAgentId: String(row.target_agent_id ?? ""),
          action,
          status,
          workspaceId:
            typeof row.workspace_id === "string" && row.workspace_id ? row.workspace_id : null,
          taskId: typeof row.task_id === "string" && row.task_id ? row.task_id : null,
          recipeId: typeof row.recipe_id === "string" && row.recipe_id ? row.recipe_id : null,
          modelTier: typeof row.model_tier === "string" && row.model_tier ? row.model_tier : null,
          createdAt: String(row.created_at ?? ""),
          completedAt:
            typeof row.completed_at === "string" && row.completed_at ? row.completed_at : null,
          totalForBot,
          runningForBot,
        };
        let bucket = result.get(sourceBotId);
        if (!bucket) {
          bucket = { items: [], total: totalForBot, runningCount: runningForBot };
          result.set(sourceBotId, bucket);
        }
        bucket.items.push(item);
      }
    }
    return result;
  }

  countRecentDispatchesForBots(
    botIds: readonly string[],
    sinceIso: string,
  ): { total: number; active: number } {
    if (this.closed || botIds.length === 0) return { total: 0, active: 0 };
    const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return { total: 0, active: 0 };
    const placeholders = unique.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS active
         FROM bot_dispatches
         WHERE source_bot_id IN (${placeholders})
           AND (
             status = 'running'
             OR COALESCE(completed_at, updated_at, created_at) >= ?
           )`,
      )
      .get(...unique, sinceIso) as { total?: number; active?: number | null } | undefined;
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
    };
  }

  clearBotTombstone(botId: string): void {
    if (this.closed) return;
    const clean = botId.trim();
    if (!clean) return;
    this.db.prepare(`DELETE FROM bot_tombstones WHERE bot_id = ?`).run(clean);
  }

  listBotTombstones(botIds?: readonly string[]): Map<string, BotTombstoneRecord> {
    const map = new Map<string, BotTombstoneRecord>();
    if (this.closed) return map;
    if (botIds && botIds.length === 0) return map;

    const WORKSPACE_BOT_SQL_BATCH_SIZE = 400;
    const rows: Record<string, unknown>[] = [];
    if (botIds && botIds.length > 0) {
      const unique = Array.from(new Set(botIds.map((id) => id.trim()).filter(Boolean)));
      if (unique.length === 0) return map;
      for (let i = 0; i < unique.length; i += WORKSPACE_BOT_SQL_BATCH_SIZE) {
        const chunk = unique.slice(i, i + WORKSPACE_BOT_SQL_BATCH_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const batchRows = this.db
          .prepare(`SELECT * FROM bot_tombstones WHERE bot_id IN (${placeholders})`)
          .all(...chunk) as Record<string, unknown>[];
        rows.push(...batchRows);
      }
    } else {
      rows.push(
        ...(this.db.prepare(`SELECT * FROM bot_tombstones`).all() as Record<string, unknown>[]),
      );
    }

    for (const row of rows) {
      const botId = String(row.bot_id ?? "").trim();
      if (!botId) continue;
      let maintainerMemberIds: string[] = [];
      try {
        const parsed = JSON.parse(String(row.maintainer_member_ids_json ?? "[]"));
        if (Array.isArray(parsed)) {
          maintainerMemberIds = parsed.filter(
            (x): x is string => typeof x === "string" && x.length > 0,
          );
        }
      } catch {
        maintainerMemberIds = [];
      }
      const scopeRaw = String(row.scope ?? "personal");
      const scope: BotScope = scopeRaw === "team" ? "team" : "personal";
      map.set(botId, {
        botId,
        name: String(row.name ?? botId),
        shortName:
          typeof row.short_name === "string" && row.short_name.trim() ? row.short_name : null,
        scope,
        ownerMemberId: String(row.owner_member_id ?? ""),
        teamSlug: typeof row.team_slug === "string" && row.team_slug.trim() ? row.team_slug : null,
        maintainerMemberIds,
        deletedAt: String(row.deleted_at ?? ""),
      });
    }
    return map;
  }

  /**
   * Batch-reads linked task summaries for a set of workspaces via `idx_bot_task_links_workspace`.
   * Pure read-only query; avoids per-workspace N+1 queries.
   */
  listTaskSummariesByWorkspaceIds(
    workspaceIds: readonly string[],
    options?: { perWorkspaceLimit?: number },
  ): Map<string, WorkspaceTaskSummaryRow[]> {
    const out = new Map<string, WorkspaceTaskSummaryRow[]>();
    if (this.closed || workspaceIds.length === 0) return out;
    const unique = Array.from(new Set(workspaceIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const rawLimit = options?.perWorkspaceLimit ?? 5;
    const perWorkspaceLimit = Math.max(1, Math.min(20, Math.floor(rawLimit)));
    const BATCH_SIZE = 400;
    const seenByWs = new Map<string, Set<string>>();

    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT
             l.workspace_id AS workspace_id,
             t.task_id AS task_id,
             t.title AS title,
             t.status AS status,
             t.owner_bot_id AS owner_bot_id,
             t.requester_kind AS requester_kind,
             t.requester_id AS requester_id,
             t.source_thread_id AS source_thread_id,
             t.created_at AS created_at,
             t.updated_at AS updated_at
           FROM bot_task_links l
           INNER JOIN bot_tasks t ON t.task_id = l.task_id
           WHERE l.workspace_id IN (${placeholders})
             AND l.workspace_id IS NOT NULL
           ORDER BY
             CASE t.status
               WHEN 'in_progress' THEN 0
               WHEN 'waiting' THEN 1
               WHEN 'blocked' THEN 2
               WHEN 'pending' THEN 3
               ELSE 4
             END ASC,
             t.updated_at DESC,
             t.created_at DESC,
             t.task_id ASC`,
        )
        .all(...chunk) as Record<string, unknown>[];

      for (const row of rows) {
        const wsId = typeof row.workspace_id === "string" ? row.workspace_id.trim() : "";
        const taskId = typeof row.task_id === "string" ? row.task_id.trim() : "";
        if (!wsId || !taskId) continue;
        let seen = seenByWs.get(wsId);
        if (!seen) {
          seen = new Set<string>();
          seenByWs.set(wsId, seen);
        }
        if (seen.has(taskId)) continue;
        let bucket = out.get(wsId);
        if (!bucket) {
          bucket = [];
          out.set(wsId, bucket);
        }
        if (bucket.length >= perWorkspaceLimit) continue;
        seen.add(taskId);
        const reqKindRaw = String(row.requester_kind ?? "member");
        const requesterKind: BotTaskRequesterKind =
          reqKindRaw === "bot" ||
          reqKindRaw === "schedule" ||
          reqKindRaw === "event" ||
          reqKindRaw === "system"
            ? reqKindRaw
            : "member";
        const statusRaw = String(row.status ?? "pending");
        const status: BotTaskStatus =
          statusRaw === "in_progress" ||
          statusRaw === "waiting" ||
          statusRaw === "blocked" ||
          statusRaw === "done" ||
          statusRaw === "cancelled"
            ? statusRaw
            : "pending";
        bucket.push({
          workspaceId: wsId,
          taskId,
          title: typeof row.title === "string" ? row.title : "",
          status,
          ownerBotId: typeof row.owner_bot_id === "string" ? row.owner_bot_id : "",
          requesterKind,
          requesterId: typeof row.requester_id === "string" ? row.requester_id : null,
          sourceThreadId:
            typeof row.source_thread_id === "string" && row.source_thread_id.trim()
              ? row.source_thread_id.trim()
              : null,
          createdAt: typeof row.created_at === "string" ? row.created_at : "",
          updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
        });
      }
    }
    return out;
  }

  /**
   * Batch-reads the latest (preferring running) dispatch per workspace via `idx_bot_dispatches_workspace`.
   */
  listLatestDispatchesByWorkspaceIds(
    workspaceIds: readonly string[],
  ): Map<string, BotDispatchRecord> {
    const out = new Map<string, BotDispatchRecord>();
    if (this.closed || workspaceIds.length === 0) return out;
    const unique = Array.from(new Set(workspaceIds.map((id) => id.trim()).filter(Boolean)));
    if (unique.length === 0) return out;
    const BATCH_SIZE = 400;
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM bot_dispatches
           WHERE workspace_id IN (${placeholders})
             AND workspace_id IS NOT NULL
           ORDER BY
             CASE WHEN status = 'running' THEN 0 ELSE 1 END ASC,
             updated_at DESC,
             created_at DESC,
             rowid DESC`,
        )
        .all(...chunk) as Record<string, unknown>[];
      for (const row of rows) {
        const wsId = typeof row.workspace_id === "string" ? row.workspace_id.trim() : "";
        if (!wsId || out.has(wsId)) continue;
        out.set(wsId, this.mapBotDispatchRow(row));
      }
    }
    return out;
  }

  queryWorkspaceBotActivity(params?: { workspaceIds?: readonly string[] }): {
    taskLinks: WorkspaceBotTaskLinkActivityRow[];
    dispatches: WorkspaceBotDispatchActivityRow[];
  } {
    if (this.closed) {
      return { taskLinks: [], dispatches: [] };
    }
    const filterIds =
      params?.workspaceIds !== undefined
        ? Array.from(new Set(params.workspaceIds.map((id) => id.trim()).filter(Boolean)))
        : null;
    if (filterIds && filterIds.length === 0) {
      return { taskLinks: [], dispatches: [] };
    }

    const mapRawTaskLinkRow = (row: Record<string, unknown>): WorkspaceBotTaskLinkActivityRow => {
      const resolvedRaw = row.resolved_workspace_id;
      const reqKindRaw = String(row.requester_kind ?? "member");
      const requesterKind: BotTaskRequesterKind =
        reqKindRaw === "bot" ||
        reqKindRaw === "schedule" ||
        reqKindRaw === "event" ||
        reqKindRaw === "system"
          ? reqKindRaw
          : "member";
      const statusRaw = String(row.task_status ?? "pending");
      const taskStatus: BotTaskStatus =
        statusRaw === "in_progress" ||
        statusRaw === "waiting" ||
        statusRaw === "blocked" ||
        statusRaw === "done" ||
        statusRaw === "cancelled"
          ? statusRaw
          : "pending";
      return {
        kind: String(row.kind ?? "workspace") as BotTaskLinkKind,
        targetId: String(row.target_id ?? ""),
        resolvedWorkspaceId:
          typeof resolvedRaw === "string" && resolvedRaw.trim() ? resolvedRaw.trim() : null,
        linkCreatedAt: String(row.link_created_at ?? ""),
        taskId: String(row.task_id ?? ""),
        ownerBotId: String(row.owner_bot_id ?? ""),
        taskStatus,
        requesterKind,
        requesterId: typeof row.requester_id === "string" ? row.requester_id : null,
        taskCreatedAt: String(row.task_created_at ?? ""),
        taskUpdatedAt: String(row.task_updated_at ?? ""),
      };
    };

    const mapRawDispatchRow = (row: Record<string, unknown>): WorkspaceBotDispatchActivityRow => {
      const statusRaw = String(row.status ?? "running");
      const status: BotDispatchStatus =
        statusRaw === "completed" ||
        statusRaw === "failed" ||
        statusRaw === "aborted" ||
        statusRaw === "closed"
          ? statusRaw
          : "running";
      return {
        dispatchId: String(row.dispatch_id ?? ""),
        sourceBotId: String(row.source_bot_id ?? ""),
        targetAgentId: String(row.target_agent_id ?? ""),
        workspaceId: String(row.workspace_id ?? "").trim(),
        status,
        createdAt: String(row.created_at ?? ""),
        updatedAt: String(row.updated_at ?? ""),
        completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
      };
    };

    const WORKSPACE_BOT_SQL_BATCH_SIZE = 400;
    const taskLinks: WorkspaceBotTaskLinkActivityRow[] = [];
    const dispatches: WorkspaceBotDispatchActivityRow[] = [];
    const seenLinkIds = new Set<string>();

    if (filterIds && filterIds.length > 0) {
      for (let i = 0; i < filterIds.length; i += WORKSPACE_BOT_SQL_BATCH_SIZE) {
        const chunk = filterIds.slice(i, i + WORKSPACE_BOT_SQL_BATCH_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const includeAgentNullBranch = i === 0;
        const rawLinks = this.db
          .prepare(
            `WITH matched_links(link_id) AS (
               SELECT link_id FROM bot_task_links
               WHERE workspace_id IN (${placeholders})
               UNION ALL
               SELECT link_id FROM bot_task_links
               WHERE kind = 'workspace'
                 AND target_id IN (${placeholders})
                 AND (workspace_id IS NULL OR TRIM(workspace_id) = '')
               ${
                 includeAgentNullBranch
                   ? "UNION ALL SELECT link_id FROM bot_task_links WHERE kind = 'agent' AND (workspace_id IS NULL OR TRIM(workspace_id) = '')"
                   : ""
               }
             )
             SELECT
               l.link_id,
               l.kind,
               l.target_id,
               COALESCE(NULLIF(TRIM(l.workspace_id), ''), CASE WHEN l.kind = 'workspace' THEN l.target_id END) AS resolved_workspace_id,
               l.created_at AS link_created_at,
               t.task_id,
               t.owner_bot_id,
               t.status AS task_status,
               t.requester_kind,
               t.requester_id,
               t.created_at AS task_created_at,
               t.updated_at AS task_updated_at
             FROM (SELECT DISTINCT link_id FROM matched_links) m
             INNER JOIN bot_task_links l ON l.link_id = m.link_id
             INNER JOIN bot_tasks t ON t.task_id = l.task_id`,
          )
          .all(...chunk, ...chunk) as Record<string, unknown>[];

        for (const row of rawLinks) {
          const linkId = String(row.link_id ?? "");
          if (seenLinkIds.has(linkId)) continue;
          seenLinkIds.add(linkId);
          taskLinks.push(mapRawTaskLinkRow(row));
        }

        const rawDispatches = this.db
          .prepare(
            `SELECT dispatch_id, source_bot_id, target_agent_id, workspace_id, status, created_at, updated_at, completed_at
             FROM bot_dispatches
             WHERE workspace_id IN (${placeholders})`,
          )
          .all(...chunk) as Record<string, unknown>[];
        for (const row of rawDispatches) {
          dispatches.push(mapRawDispatchRow(row));
        }
      }
      return { taskLinks, dispatches };
    }

    const rawLinks = this.db
      .prepare(
        `WITH matched_links(link_id) AS (
           SELECT link_id FROM bot_task_links
           WHERE workspace_id IS NOT NULL AND TRIM(workspace_id) <> ''
           UNION ALL
           SELECT link_id FROM bot_task_links
           WHERE kind = 'workspace' AND (workspace_id IS NULL OR TRIM(workspace_id) = '')
           UNION ALL
           SELECT link_id FROM bot_task_links
           WHERE kind = 'agent' AND (workspace_id IS NULL OR TRIM(workspace_id) = '')
         )
         SELECT
           l.link_id,
           l.kind,
           l.target_id,
           COALESCE(NULLIF(TRIM(l.workspace_id), ''), CASE WHEN l.kind = 'workspace' THEN l.target_id END) AS resolved_workspace_id,
           l.created_at AS link_created_at,
           t.task_id,
           t.owner_bot_id,
           t.status AS task_status,
           t.requester_kind,
           t.requester_id,
           t.created_at AS task_created_at,
           t.updated_at AS task_updated_at
         FROM (SELECT DISTINCT link_id FROM matched_links) m
         INNER JOIN bot_task_links l ON l.link_id = m.link_id
         INNER JOIN bot_tasks t ON t.task_id = l.task_id`,
      )
      .all() as Record<string, unknown>[];
    for (const row of rawLinks) {
      taskLinks.push(mapRawTaskLinkRow(row));
    }

    const rawDispatches = this.db
      .prepare(
        `SELECT dispatch_id, source_bot_id, target_agent_id, workspace_id, status, created_at, updated_at, completed_at
         FROM bot_dispatches
         WHERE workspace_id IS NOT NULL AND TRIM(workspace_id) <> ''`,
      )
      .all() as Record<string, unknown>[];
    for (const row of rawDispatches) {
      dispatches.push(mapRawDispatchRow(row));
    }

    return { taskLinks, dispatches };
  }

  private parseStringArrayJson(raw: unknown): string[] {
    if (typeof raw !== "string" || !raw.trim()) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  private mapTaskDecisionRow(row: Record<string, unknown>): BotTaskDecision {
    const riskRaw = String(row.risk_tier ?? "L2");
    const riskTier: DecisionRiskTier =
      riskRaw === "L1" || riskRaw === "L2" || riskRaw === "L3" ? riskRaw : "L2";
    const modeRaw = String(row.proxy_mode ?? "shadow");
    const proxyMode: DecisionProxyMode =
      modeRaw === "shadow" || modeRaw === "auto_l1" || modeRaw === "auto_l2_delayed"
        ? modeRaw
        : "shadow";
    const statusRaw = String(row.status ?? "escalated_human");
    const status: DecisionStatus =
      statusRaw === "shadow" ||
      statusRaw === "auto_applied" ||
      statusRaw === "pending_review" ||
      statusRaw === "committed" ||
      statusRaw === "overridden" ||
      statusRaw === "escalated_human"
        ? statusRaw
        : "escalated_human";
    const actorRaw = String(row.decided_by ?? "human");
    const decidedBy: DecisionActor = actorRaw === "proxy" ? "proxy" : "human";
    const rollbackRaw = String(row.rollback_cost ?? "medium");
    const rollbackCost: DecisionRollbackCost =
      rollbackRaw === "trivial" ||
      rollbackRaw === "low" ||
      rollbackRaw === "medium" ||
      rollbackRaw === "high" ||
      rollbackRaw === "irreversible"
        ? rollbackRaw
        : "medium";
    const rawConf = row.confidence;
    const confidence =
      typeof rawConf === "number" && Number.isFinite(rawConf)
        ? Math.max(0, Math.min(1, rawConf))
        : null;
    const overrideChoiceRaw =
      typeof row.override_choice === "string" && row.override_choice.trim()
        ? sanitizeDecisionText(row.override_choice, DECISION_PROXY_LIMITS.OVERRIDE_CHOICE_MAX_CP)
        : null;
    const overrideNoteRaw =
      typeof row.override_note === "string"
        ? sanitizeDecisionText(row.override_note, DECISION_PROXY_LIMITS.OVERRIDE_NOTE_MAX_CP)
        : null;

    return {
      decisionId: String(row.decision_id ?? ""),
      taskId: typeof row.task_id === "string" && row.task_id.trim() ? row.task_id.trim() : null,
      delegationId:
        typeof row.delegation_id === "string" && row.delegation_id.trim()
          ? row.delegation_id.trim()
          : null,
      botId: String(row.bot_id ?? ""),
      ownerMemberId: String(row.owner_member_id ?? "")
        .trim()
        .toLowerCase(),
      riskTier,
      proxyMode,
      status,
      decidedBy,
      topic:
        sanitizeDecisionText(String(row.topic ?? ""), DECISION_PROXY_LIMITS.TOPIC_MAX_CP) ||
        "决策评估",
      conclusion:
        sanitizeDecisionText(
          String(row.conclusion ?? ""),
          DECISION_PROXY_LIMITS.CONCLUSION_MAX_CP,
        ) || "转交人工确认",
      rationale: sanitizeDecisionText(
        String(row.rationale ?? ""),
        DECISION_PROXY_LIMITS.RATIONALE_MAX_CP,
      ),
      options: sanitizeDecisionOptions(this.parseStringArrayJson(row.options_json)),
      confidence,
      precedentIds: this.parseStringArrayJson(row.precedent_ids_json).map((id) => id.slice(0, 64)),
      rollbackCost,
      ruleHits: this.parseStringArrayJson(row.rule_hits_json).map((hit) => hit.slice(0, 80)),
      commitAfter:
        typeof row.commit_after === "string" && row.commit_after.trim()
          ? row.commit_after.trim()
          : null,
      overriddenAt:
        typeof row.overridden_at === "string" && row.overridden_at.trim()
          ? row.overridden_at.trim()
          : null,
      overrideChoice: overrideChoiceRaw || null,
      overrideNote: typeof row.override_note === "string" ? overrideNoteRaw : null,
      createdAt: String(row.created_at ?? ""),
    };
  }

  private mapDecisionPrecedentRow(row: Record<string, unknown>): DecisionPrecedent {
    const riskRaw = String(row.risk_floor ?? "L1");
    const riskFloor: DecisionRiskTier =
      riskRaw === "L1" || riskRaw === "L2" || riskRaw === "L3" ? riskRaw : "L1";
    const sourceRaw = String(row.source ?? "override");
    const source: DecisionPrecedentSource =
      sourceRaw === "user_md" ||
      sourceRaw === "digest_seed" ||
      sourceRaw === "override" ||
      sourceRaw === "curator_proposal"
        ? sourceRaw
        : "override";
    const statusRaw = String(row.status ?? "active");
    const status: DecisionPrecedentStatus =
      statusRaw === "active" || statusRaw === "superseded" || statusRaw === "disabled"
        ? statusRaw
        : "active";
    const rawWeight = Number(row.weight ?? 1.0);
    const weight = Number.isFinite(rawWeight) ? Math.max(0, Math.min(100, rawWeight)) : 1.0;
    const rawOverrides = Number(row.override_count ?? 0);
    const overrideCount = Number.isFinite(rawOverrides) ? Math.max(0, Math.trunc(rawOverrides)) : 0;

    return {
      precedentId: String(row.precedent_id ?? ""),
      ownerMemberId: String(row.owner_member_id ?? "")
        .trim()
        .toLowerCase(),
      domain: sanitizeDecisionText(String(row.domain ?? "general"), 64).toLowerCase() || "general",
      scenarioPattern: sanitizeDecisionText(String(row.scenario_pattern ?? ""), 200) || "general",
      ruleSummary: sanitizeDecisionText(String(row.rule_summary ?? ""), 240) || "rule",
      preferredChoice: sanitizeDecisionText(String(row.preferred_choice ?? ""), 40) || "confirm",
      riskFloor,
      source,
      weight,
      overrideCount,
      status,
      updatedAt: String(row.updated_at ?? ""),
    };
  }

  insertTaskDecision(input: {
    decisionId?: string;
    taskId?: string | null;
    delegationId?: string | null;
    botId: string;
    ownerMemberId: string;
    riskTier: DecisionRiskTier;
    proxyMode: DecisionProxyMode;
    status: DecisionStatus;
    decidedBy: DecisionActor;
    topic: string;
    conclusion: string;
    rationale?: string;
    options?: readonly string[] | null;
    confidence?: number | null;
    precedentIds?: readonly string[];
    rollbackCost?: DecisionRollbackCost;
    ruleHits?: readonly string[];
    commitAfter?: string | null;
    overriddenAt?: string | null;
    overrideChoice?: string | null;
    overrideNote?: string | null;
    createdAt?: string;
  }): BotTaskDecision {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    const createdAt = input.createdAt?.trim() || new Date().toISOString();
    const decisionId =
      input.decisionId?.trim() ||
      `dec_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const normalizedOwner = input.ownerMemberId.trim().toLowerCase() || "unknown";
    const taskId = input.taskId?.trim() || null;
    const delegationId = input.delegationId?.trim() || null;
    const topic =
      sanitizeDecisionText(input.topic, DECISION_PROXY_LIMITS.TOPIC_MAX_CP) || "决策评估";
    const conclusion =
      sanitizeDecisionText(input.conclusion, DECISION_PROXY_LIMITS.CONCLUSION_MAX_CP) ||
      "转交人工确认";
    const rationale = sanitizeDecisionText(
      input.rationale ?? "",
      DECISION_PROXY_LIMITS.RATIONALE_MAX_CP,
    );
    const options = sanitizeDecisionOptions(input.options);
    const overrideChoice = input.overrideChoice?.trim()
      ? sanitizeDecisionText(input.overrideChoice, DECISION_PROXY_LIMITS.OVERRIDE_CHOICE_MAX_CP) ||
        null
      : null;
    const overrideNote =
      typeof input.overrideNote === "string"
        ? sanitizeDecisionText(input.overrideNote, DECISION_PROXY_LIMITS.OVERRIDE_NOTE_MAX_CP)
        : null;
    const precedentIds = Array.from(
      new Set((input.precedentIds ?? []).map((id) => id.trim().slice(0, 64)).filter(Boolean)),
    );
    const ruleHits = Array.from(
      new Set((input.ruleHits ?? []).map((hit) => hit.trim().slice(0, 80)).filter(Boolean)),
    );
    const confidence =
      typeof input.confidence === "number" && Number.isFinite(input.confidence)
        ? Math.max(0, Math.min(1, input.confidence))
        : null;

    const record = BotTaskDecisionSchema.parse({
      decisionId,
      taskId,
      delegationId,
      botId: input.botId.trim(),
      ownerMemberId: normalizedOwner,
      riskTier: input.riskTier,
      proxyMode: input.proxyMode,
      status: input.status,
      decidedBy: input.decidedBy,
      topic,
      conclusion,
      rationale,
      options,
      confidence,
      precedentIds,
      rollbackCost: input.rollbackCost ?? "medium",
      ruleHits,
      commitAfter: input.commitAfter?.trim() || null,
      overriddenAt: input.overriddenAt?.trim() || null,
      overrideChoice,
      overrideNote,
      createdAt,
    });

    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO bot_task_decisions (
             decision_id, task_id, delegation_id, bot_id, owner_member_id,
             risk_tier, proxy_mode, status, decided_by,
             topic, conclusion, rationale, options_json,
             confidence, precedent_ids_json, rollback_cost, rule_hits_json,
             commit_after, overridden_at, override_choice, override_note, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.decisionId,
          record.taskId,
          record.delegationId,
          record.botId,
          record.ownerMemberId,
          record.riskTier,
          record.proxyMode,
          record.status,
          record.decidedBy,
          record.topic,
          record.conclusion,
          record.rationale,
          JSON.stringify(record.options),
          record.confidence,
          JSON.stringify(record.precedentIds),
          record.rollbackCost,
          JSON.stringify(record.ruleHits),
          record.commitAfter,
          record.overriddenAt,
          record.overrideChoice,
          record.overrideNote,
          record.createdAt,
        );

      if (record.taskId) {
        this.insertTaskEventInner({
          taskId: record.taskId,
          eventKind: "decision_recorded",
          actorKind: "system",
          actorId: record.botId,
          summary: `[${record.riskTier}/${record.status}] ${record.topic}: ${record.conclusion}`,
          detailJson: JSON.stringify({
            decisionId: record.decisionId,
            riskTier: record.riskTier,
            proxyMode: record.proxyMode,
            status: record.status,
            decidedBy: record.decidedBy,
          }),
          createdAt: record.createdAt,
        });
      }
      this.bumpTaskWriteGen();
    });

    return record;
  }

  getTaskDecision(decisionId: string): BotTaskDecision | null {
    if (this.closed || !decisionId.trim()) return null;
    const row = this.db
      .prepare(`SELECT * FROM bot_task_decisions WHERE decision_id = ?`)
      .get(decisionId.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapTaskDecisionRow(row) : null;
  }

  confirmTaskDecision(input: {
    decisionId: string;
    actorMemberId: string;
    note?: string | null;
    nowIso?: string;
  }): { decision: BotTaskDecision; alreadyConfirmed: boolean } {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    const cleanId = input.decisionId.trim();
    const cleanActor = input.actorMemberId.trim();
    if (!cleanId) {
      throw new Error("decisionId must not be empty");
    }
    if (!cleanActor) {
      throw new Error("actorMemberId must not be empty");
    }
    const cleanNote =
      typeof input.note === "string"
        ? sanitizeDecisionText(input.note, DECISION_PROXY_LIMITS.OVERRIDE_NOTE_MAX_CP)
        : "";
    const nowIso = input.nowIso?.trim() || new Date().toISOString();

    return this.withImmediateTx(() => {
      const row = this.db
        .prepare(`SELECT * FROM bot_task_decisions WHERE decision_id = ?`)
        .get(cleanId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new Error(`Decision '${cleanId}' not found`);
      }
      const existing = this.mapTaskDecisionRow(row);
      if (existing.status === "overridden" || existing.status === "escalated_human") {
        throw new Error(
          `Decision '${cleanId}' with status '${existing.status}' cannot be confirmed`,
        );
      }
      if (existing.status === "committed") {
        return { decision: existing, alreadyConfirmed: true };
      }

      this.db
        .prepare(
          `UPDATE bot_task_decisions
           SET status = 'committed',
               decided_by = 'human',
               commit_after = NULL
           WHERE decision_id = ?`,
        )
        .run(cleanId);

      if (existing.taskId) {
        this.insertTaskEventInner({
          taskId: existing.taskId,
          eventKind: "decision_recorded",
          actorKind: "member",
          actorId: cleanActor,
          summary: `[Human Confirmed · ${existing.decisionId}] ${existing.topic} → ${existing.conclusion}${cleanNote ? ` (${cleanNote})` : ""}`,
          detailJson: JSON.stringify({
            decisionId: existing.decisionId,
            previousStatus: existing.status,
            status: "committed",
            decidedBy: "human",
            ...(cleanNote ? { note: cleanNote } : {}),
          }),
          createdAt: nowIso,
        });
        this.db
          .prepare(`UPDATE bot_tasks SET updated_at = ? WHERE task_id = ?`)
          .run(nowIso, existing.taskId);
      }

      const updatedRow = this.db
        .prepare(`SELECT * FROM bot_task_decisions WHERE decision_id = ?`)
        .get(cleanId) as Record<string, unknown>;
      this.bumpTaskWriteGen();
      return {
        decision: this.mapTaskDecisionRow(updatedRow),
        alreadyConfirmed: false,
      };
    });
  }

  overrideTaskDecision(input: {
    decisionId: string;
    actorMemberId: string;
    overrideChoice: string;
    overrideNote?: string | null;
    domain?: string | null;
    nowIso?: string;
  }): { decision: BotTaskDecision; precedent: DecisionPrecedent; previousStatus: DecisionStatus } {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    const cleanId = input.decisionId.trim();
    const cleanActor = input.actorMemberId.trim();
    if (!cleanId) {
      throw new Error("decisionId must not be empty");
    }
    if (!cleanActor) {
      throw new Error("actorMemberId must not be empty");
    }
    const sanitizedChoice = sanitizeDecisionText(
      input.overrideChoice,
      DECISION_PROXY_LIMITS.OVERRIDE_CHOICE_MAX_CP,
    );
    if (!sanitizedChoice) {
      throw new Error("overrideChoice must not be empty");
    }
    const sanitizedNoteRaw =
      typeof input.overrideNote === "string"
        ? sanitizeDecisionText(input.overrideNote, DECISION_PROXY_LIMITS.OVERRIDE_NOTE_MAX_CP)
        : "";
    const sanitizedNote = sanitizedNoteRaw || null;
    const nowIso = input.nowIso?.trim() || new Date().toISOString();

    return this.withImmediateTx(() => {
      const row = this.db
        .prepare(`SELECT * FROM bot_task_decisions WHERE decision_id = ?`)
        .get(cleanId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new Error(`Decision '${cleanId}' not found`);
      }
      const existing = this.mapTaskDecisionRow(row);
      if (existing.status === "overridden") {
        throw new Error(`Decision '${cleanId}' is already overridden`);
      }

      this.db
        .prepare(
          `UPDATE bot_task_decisions
           SET status = 'overridden',
               decided_by = 'human',
               overridden_at = ?,
               override_choice = ?,
               override_note = ?,
               commit_after = NULL
           WHERE decision_id = ?`,
        )
        .run(nowIso, sanitizedChoice, sanitizedNote, cleanId);

      const domainHit = existing.ruleHits.find((h) => h.toLowerCase().startsWith("domain:"));
      const derivedDomain =
        domainHit?.slice("domain:".length).trim().toLowerCase() ||
        input.domain?.trim().toLowerCase() ||
        "general";

      const precedent = this.upsertDecisionPrecedent({
        ownerMemberId: existing.ownerMemberId,
        domain: derivedDomain,
        scenarioPattern: existing.topic,
        ruleSummary: sanitizedNote || `${existing.topic}: ${sanitizedChoice}`,
        preferredChoice: sanitizedChoice,
        riskFloor: existing.riskTier,
        source: "override",
        weight: 3.0,
        overrideCount: 0,
        status: "active",
        updatedAt: nowIso,
      });

      const matchedIds = Array.from(
        new Set(existing.precedentIds.map((id) => id.trim()).filter(Boolean)),
      );
      if (matchedIds.length > 0) {
        const placeholders = matchedIds.map(() => "?").join(", ");
        this.db
          .prepare(
            `UPDATE decision_precedents
             SET override_count = override_count + 1,
                 updated_at = ?
             WHERE owner_member_id = ?
               AND precedent_id IN (${placeholders})`,
          )
          .run(nowIso, existing.ownerMemberId, ...matchedIds);
      }

      if (existing.taskId) {
        const overrideSummary = `[Human Override · ${existing.decisionId}] ${existing.topic} → ${sanitizedChoice}${sanitizedNote ? ` (${sanitizedNote})` : ""}`;
        this.insertTaskEventInner({
          taskId: existing.taskId,
          eventKind: "decision_overridden",
          actorKind: "member",
          actorId: cleanActor,
          summary: overrideSummary,
          detailJson: JSON.stringify({
            decisionId: existing.decisionId,
            previousStatus: existing.status,
            previousConclusion: existing.conclusion,
            overrideChoice: sanitizedChoice,
            overrideNote: sanitizedNote,
            precedentId: precedent.precedentId,
            riskTier: existing.riskTier,
          }),
          createdAt: nowIso,
        });
        this.insertTaskEventInner({
          taskId: existing.taskId,
          eventKind: "progress_note",
          actorKind: "member",
          actorId: cleanActor,
          summary: overrideSummary,
          detailJson: JSON.stringify({
            decisionId: existing.decisionId,
            kind: "decision_override",
            overrideChoice: sanitizedChoice,
          }),
          createdAt: nowIso,
        });
        this.db
          .prepare(`UPDATE bot_tasks SET updated_at = ? WHERE task_id = ?`)
          .run(nowIso, existing.taskId);
      }

      const updatedRow = this.db
        .prepare(`SELECT * FROM bot_task_decisions WHERE decision_id = ?`)
        .get(cleanId) as Record<string, unknown>;
      this.bumpTaskWriteGen();
      return {
        decision: this.mapTaskDecisionRow(updatedRow),
        precedent,
        previousStatus: existing.status,
      };
    });
  }

  listTaskDecisions(
    taskId: string,
    limit: number = DECISION_PROXY_LIMITS.DETAIL_DECISIONS_DEFAULT_LIMIT,
  ): BotTaskDecision[] {
    if (this.closed || !taskId.trim()) return [];
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_task_decisions
         WHERE task_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(taskId.trim(), bounded) as Record<string, unknown>[];
    return rows.map((row) => this.mapTaskDecisionRow(row));
  }

  listAllTaskDecisions(taskId: string): BotTaskDecision[] {
    if (this.closed || !taskId.trim()) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_task_decisions
         WHERE task_id = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(taskId.trim()) as Record<string, unknown>[];
    return rows.map((row) => this.mapTaskDecisionRow(row));
  }

  getTaskAutoDecisionSummaries(
    taskIds: readonly string[],
  ): Map<string, BotTaskAutoDecisionSummary> {
    const out = new Map<string, BotTaskAutoDecisionSummary>();
    if (this.closed || taskIds.length === 0) return out;
    const unique = Array.from(new Set(taskIds.map((id) => id.trim()).filter(Boolean)));
    for (let offset = 0; offset < unique.length; offset += 400) {
      const chunk = unique.slice(offset, offset + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `WITH ranked AS (
             SELECT
               task_id,
               decision_id,
               risk_tier,
               status,
               decided_by,
               topic,
               conclusion,
               commit_after,
               created_at,
               COUNT(*) OVER (PARTITION BY task_id) AS total_cnt,
               SUM(CASE WHEN status = 'pending_review' THEN 1 ELSE 0 END) OVER (PARTITION BY task_id) AS pending_review_cnt,
               SUM(CASE WHEN status IN ('auto_applied', 'committed') THEN 1 ELSE 0 END) OVER (PARTITION BY task_id) AS auto_applied_cnt,
               SUM(CASE WHEN status = 'shadow' THEN 1 ELSE 0 END) OVER (PARTITION BY task_id) AS shadow_cnt,
               SUM(CASE WHEN status = 'overridden' THEN 1 ELSE 0 END) OVER (PARTITION BY task_id) AS overridden_cnt,
               SUM(CASE WHEN status = 'escalated_human' THEN 1 ELSE 0 END) OVER (PARTITION BY task_id) AS escalated_cnt,
               ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at DESC, rowid DESC) AS rn
             FROM bot_task_decisions
             WHERE task_id IN (${placeholders})
           )
           SELECT * FROM ranked WHERE rn = 1`,
        )
        .all(...chunk) as Record<string, unknown>[];
      for (const row of rows) {
        const taskId = String(row.task_id ?? "").trim();
        const total = Number(row.total_cnt ?? 0);
        if (!taskId || total <= 0) continue;
        const mapped = this.mapTaskDecisionRow(row);
        out.set(taskId, {
          total,
          pendingReviewCount: Number(row.pending_review_cnt ?? 0),
          autoAppliedCount: Number(row.auto_applied_cnt ?? 0),
          shadowCount: Number(row.shadow_cnt ?? 0),
          overriddenCount: Number(row.overridden_cnt ?? 0),
          escalatedCount: Number(row.escalated_cnt ?? 0),
          latest: {
            decisionId: mapped.decisionId,
            riskTier: mapped.riskTier,
            status: mapped.status,
            decidedBy: mapped.decidedBy,
            topic: mapped.topic,
            conclusion: mapped.conclusion,
            commitAfter: mapped.commitAfter,
            createdAt: mapped.createdAt,
          },
        });
      }
    }
    return out;
  }

  hasRecentOwnerDomainOverride(ownerMemberId: string, domain: string, sinceIso: string): boolean {
    if (this.closed) return false;
    const normalizedOwner = ownerMemberId.trim().toLowerCase();
    const normalizedDomain = domain.trim().toLowerCase();
    if (!normalizedOwner || !normalizedDomain) return false;

    const precedentHit = this.db
      .prepare(
        `SELECT 1 AS hit FROM decision_precedents
         WHERE owner_member_id = ?
           AND LOWER(domain) = ?
           AND (source = 'override' OR override_count > 0)
           AND status != 'disabled'
           AND updated_at >= ?
         LIMIT 1`,
      )
      .get(normalizedOwner, normalizedDomain, sinceIso) as { hit?: number } | undefined;
    if (precedentHit) return true;

    const domainTag = `domain:${normalizedDomain}`;
    const decisionRows = this.db
      .prepare(
        `SELECT rule_hits_json, precedent_ids_json
         FROM bot_task_decisions
         WHERE owner_member_id = ?
           AND status = 'overridden'
           AND COALESCE(overridden_at, created_at) >= ?
         ORDER BY COALESCE(overridden_at, created_at) DESC
         LIMIT 200`,
      )
      .all(normalizedOwner, sinceIso) as Array<{
      rule_hits_json?: string;
      precedent_ids_json?: string;
    }>;

    const referencedPrecedentIds: string[] = [];
    for (const row of decisionRows) {
      const hits = this.parseStringArrayJson(row.rule_hits_json);
      if (hits.some((h) => h.toLowerCase() === domainTag)) {
        return true;
      }
      for (const pid of this.parseStringArrayJson(row.precedent_ids_json)) {
        referencedPrecedentIds.push(pid);
      }
    }

    if (referencedPrecedentIds.length > 0) {
      const uniqueIds = Array.from(new Set(referencedPrecedentIds)).slice(0, 400);
      const placeholders = uniqueIds.map(() => "?").join(", ");
      const matchRow = this.db
        .prepare(
          `SELECT 1 AS hit FROM decision_precedents
           WHERE owner_member_id = ?
             AND LOWER(domain) = ?
             AND precedent_id IN (${placeholders})
           LIMIT 1`,
        )
        .get(normalizedOwner, normalizedDomain, ...uniqueIds) as { hit?: number } | undefined;
      if (matchRow) return true;
    }

    return false;
  }

  countDailyOverridesForBot(botId: string, dayStartIso: string): number {
    if (this.closed || !botId.trim()) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM bot_task_decisions
         WHERE bot_id = ?
           AND status = 'overridden'
           AND COALESCE(overridden_at, created_at) >= ?`,
      )
      .get(botId.trim(), dayStartIso) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  upsertDecisionPrecedent(input: {
    precedentId?: string;
    ownerMemberId: string;
    domain?: string;
    scenarioPattern: string;
    ruleSummary: string;
    preferredChoice: string;
    riskFloor?: DecisionRiskTier;
    source: DecisionPrecedentSource;
    weight?: number;
    overrideCount?: number;
    status?: DecisionPrecedentStatus;
    updatedAt?: string;
  }): DecisionPrecedent {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    const updatedAt = input.updatedAt?.trim() || new Date().toISOString();
    const precedentId =
      input.precedentId?.trim() ||
      `prc_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const ownerMemberId = input.ownerMemberId.trim().toLowerCase() || "unknown";
    const domain =
      sanitizeDecisionText(input.domain?.trim() || "general", 64).toLowerCase() || "general";
    const defaultWeight = input.source === "override" ? 3.0 : 1.0;
    const rawWeight = input.weight ?? defaultWeight;
    const weight = Number.isFinite(rawWeight)
      ? Math.max(0, Math.min(100, rawWeight))
      : defaultWeight;

    const record = DecisionPrecedentSchema.parse({
      precedentId,
      ownerMemberId,
      domain,
      scenarioPattern: sanitizeDecisionText(input.scenarioPattern, 200),
      ruleSummary: sanitizeDecisionText(input.ruleSummary, 240),
      preferredChoice: sanitizeDecisionText(input.preferredChoice, 40),
      riskFloor: input.riskFloor ?? "L1",
      source: input.source,
      weight,
      overrideCount: Math.max(0, Math.trunc(input.overrideCount ?? 0)),
      status: input.status ?? "active",
      updatedAt,
    });

    this.db
      .prepare(
        `INSERT INTO decision_precedents (
           precedent_id, owner_member_id, domain, scenario_pattern, rule_summary,
           preferred_choice, risk_floor, source, weight, override_count, status, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(precedent_id) DO UPDATE SET
           owner_member_id = excluded.owner_member_id,
           domain = excluded.domain,
           scenario_pattern = excluded.scenario_pattern,
           rule_summary = excluded.rule_summary,
           preferred_choice = excluded.preferred_choice,
           risk_floor = excluded.risk_floor,
           source = excluded.source,
           weight = excluded.weight,
           override_count = excluded.override_count,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.precedentId,
        record.ownerMemberId,
        record.domain,
        record.scenarioPattern,
        record.ruleSummary,
        record.preferredChoice,
        record.riskFloor,
        record.source,
        record.weight,
        record.overrideCount,
        record.status,
        record.updatedAt,
      );

    return record;
  }

  getDecisionPrecedent(precedentId: string): DecisionPrecedent | null {
    if (this.closed || !precedentId.trim()) return null;
    const row = this.db
      .prepare(`SELECT * FROM decision_precedents WHERE precedent_id = ?`)
      .get(precedentId.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapDecisionPrecedentRow(row) : null;
  }

  listDecisionPrecedents(params: {
    ownerMemberId: string;
    status?: DecisionPrecedentStatus;
    domain?: string;
    limit?: number;
  }): DecisionPrecedent[] {
    if (this.closed) return [];
    const ownerMemberId = params.ownerMemberId.trim().toLowerCase();
    if (!ownerMemberId) return [];
    const clauses: string[] = ["owner_member_id = ?"];
    const args: Array<string | number> = [ownerMemberId];
    if (params.status) {
      clauses.push("status = ?");
      args.push(params.status);
    }
    if (params.domain?.trim()) {
      clauses.push("LOWER(domain) = ?");
      args.push(params.domain.trim().toLowerCase());
    }
    const bounded = Math.max(1, Math.min(500, Math.floor(params.limit ?? 100)));
    args.push(bounded);
    const rows = this.db
      .prepare(
        `SELECT * FROM decision_precedents
         WHERE ${clauses.join(" AND ")}
         ORDER BY weight DESC, updated_at DESC
         LIMIT ?`,
      )
      .all(...args) as Record<string, unknown>[];
    return rows.map((row) => this.mapDecisionPrecedentRow(row));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;

    try {
      this.db.close();
    } catch {
      // Ignore close errors during shutdown
    }
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  return `${Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8")}\n...(truncated)`;
}

export function buildBotPromptInstructions(params: {
  bot: BotDefinition;
  soulMarkdown: string;
  agentsMarkdown?: string;
  profileMarkdown?: string;
  userOverrideMarkdown?: string;
  coreMemoryMarkdown: string;
  recentDailyMemories?: ReadonlyArray<{ date: string; relPath: string; content: string }>;
  knowledgeDocs?: readonly BotKnowledgeDocSummary[];
  externalKnowledgeMcpNames?: readonly string[];
  externalMemoryMcpNames: readonly string[];
  attachedMcpServers?: readonly BotAttachedMcpSummary[];
  skillsPromptBlock?: string | null;
  guardrailPromptBlock?: string | null;
  activeTasksPromptBlock?: string | null;
  privateMemoryIsolatedNotice?: boolean;
}): string {
  const {
    bot,
    soulMarkdown,
    agentsMarkdown,
    profileMarkdown,
    userOverrideMarkdown,
    coreMemoryMarkdown,
    recentDailyMemories,
    knowledgeDocs,
    externalKnowledgeMcpNames,
    externalMemoryMcpNames,
    attachedMcpServers,
    skillsPromptBlock,
    guardrailPromptBlock,
    activeTasksPromptBlock,
    privateMemoryIsolatedNotice,
  } = params;
  const sections: string[] = [];

  let scopeLine = `Scope: personal (@${bot.ownerMemberId})`;
  if (bot.scope === "team") {
    scopeLine = bot.teamSlug ? `Scope: team (${bot.teamSlug})` : "Scope: team (host-wide)";
  }

  // 1. Identity
  sections.push(
    [
      `[Team Collab Bot Identity]`,
      `Bot ID: ${bot.id}`,
      `Name: ${bot.name}`,
      scopeLine,
      ...(bot.scope === "team"
        ? [
            "Team conversation convention: user messages may be prefixed with [from @memberId]; acknowledge the specific teammate and keep responses concise and shared-friendly.",
          ]
        : []),
    ].join("\n"),
  );

  // 2. Soul (Personality / Values)
  const trimmedSoul = soulMarkdown.trim();
  if (trimmedSoul) {
    sections.push(`[Bot Soul]\n${trimmedSoul}`);
  }

  // 3. Operating Manual (AGENTS.md)
  const trimmedAgents = agentsMarkdown?.trim() ?? "";
  if (trimmedAgents) {
    sections.push(`[Bot Operating Manual]\n${truncateUtf8(trimmedAgents, 8192)}`);
  }

  // 4. User / Team Profile (Shared + Bot local USER.md)
  const profileParts: string[] = [];
  if (profileMarkdown && profileMarkdown.trim()) {
    profileParts.push(
      bot.scope === "personal"
        ? `## Owner Profile (@${bot.ownerMemberId})\n${profileMarkdown.trim()}`
        : `## Team Profile (${bot.teamSlug ?? "default"})\n${profileMarkdown.trim()}`,
    );
  }
  if (userOverrideMarkdown && userOverrideMarkdown.trim()) {
    profileParts.push(`## Bot Profile Notes (USER.md)\n${userOverrideMarkdown.trim()}`);
  }
  if (profileParts.length > 0) {
    sections.push(`[User / Team Profile]\n${truncateUtf8(profileParts.join("\n\n"), 4096)}`);
  }

  // 5. Guardrails & Hard Security Floor
  if (guardrailPromptBlock && guardrailPromptBlock.trim()) {
    sections.push(guardrailPromptBlock.trim());
  }

  sections.push(
    [
      "[Bot Tooling Conventions]",
      '- Structured tasks (bot_task_*): NEVER create tasks for single-turn Q&A, status checks, or simple confirmations. DO create/update tasks with bot_task_create and bot_task_update for multi-step work, deliverables (PR/commit/files/OpenSpec), workspace dispatches, and cross-bot delegations. In a thread context, bot_task_list defaults to the current thread\'s task tree (scope="thread"); pass scope="mine" to list all of this bot\'s tasks across threads, or scope="related" for cross-bot task trees.',
      "- Delegation tracking: Pass trackTask=false on team_bot_delegate for pure notifications, status confirmations, or close-task notices so no wrapper or caller-backfill tasks are created.",
      '- Dispatching agents: Prefer bot_dispatch_agent for workspace dispatches — it runs in the foreground (background=false), supports provider, modeId, thinkingOptionId, systemPrompt, labels, and optional allowlisted remote host placement (serverId, with confirmed=true + confirmServerId for write-capable remote calls), stamps paseo.parent-agent-id locally, and auto-creates/links taskId within allowedProjectKeys / allowedRemoteProjectKeys. Only fall back to Paseo native create_agent when attached subagent archive-cascade is explicitly needed; when doing so, call bot_task_create first and pass labels as a plain JSON object { "team-collab.task-id": "<taskId>" } (never embed literal quotes inside key names; if omitted, the runtime hook auto-backfills a task). Do not pass interactive modes (plan/default) on unattended child agents unless human confirmation is explicitly required (pass allowInteractiveMode: true on bot_dispatch_agent, or labels: { "team-collab.allow-interactive-mode": "true" } on create_agent).',
      "- Recurring schedules/cron/reminders: ALWAYS use bot_manage_schedule (when available) instead of Paseo create_heartbeat/create_schedule so schedules run in isolated threads, stay visible in Bot Workbench, and obey budget, quiet-hours, and rate-limit guardrails.",
      "- Credentials hygiene: NEVER print plaintext passwords, temporary/initial passwords, API keys, tokens, or SSH private keys in replies or summaries; instruct the user to set/reset credentials out-of-band or via a protected file/admin UI.",
      "- Workspaces & ownership: ALWAYS use bot_create_workspace / bot_assign_workspace / bot_handoff_workspace (when enabled) instead of manually writing team-collab.* metadata.",
      "- Handoff thread creation (personal bots only): Use bot_create_thread (registered on personal bots for owner-triggered, non-leaf human threads regardless of enabled tool groups) only to split or hand off work into a fresh human thread on the same bot; leave startImmediately=false unless immediate execution is requested, and never chain handoffs from an existing handoff thread. This rule overrides the paseo-handoff skill for same-bot handoffs inside a Bot thread: never fall back to native create_agent, because it does not write to bot_threads and will not appear in the Bot thread list.",
      "- Cross-session learning: Use bot_recent_work_digest (when available) to review recent user-agent Q&A, repeated corrections/failures, and permission patterns within your permitted scope.",
      "- Evolution & read-only protection: NEVER directly modify SOUL.md, AGENTS.md, private USER.md, shared profiles/, knowledge/, skill scripts/; submit soul / agents / user_override / private_skill / knowledge via bot_propose_evolution. Shared profiles (profiles/members|teams) are human-owned — never propose them.",
      "- Hub baseline & skill promotion: Use bot_hub_status / bot_hub_attach / bot_hub_detach / bot_sync_baseline / bot_hub_diff_blueprint (read-only preview) to inspect optional Hub blueprint bindings; bot_hub_apply_blueprint ALWAYS requires confirmed=true plus expectedDetailDigest (merges SOUL.md/AGENTS.md only, never touches USER.md/MEMORY.md/memory/profiles/guardrails). bot_hub_promote_skill ALWAYS requires confirmed=true, runs local secret/PII preflight first, promotes only accepted private_skill/knowledge proposals or local skills via PR-only (no direct_push, never automatic). Credentials are loaded lazily locally and never printed.",
      "- MCP discovery: Check attached MCP server tools and any MCP aliases noted in SOUL.md, AGENTS.md, or MEMORY.md before scanning host config files.",
    ].join("\n"),
  );

  // 5b. Active Bot Tasks Summary (omitted cleanly when zero active tasks)
  if (activeTasksPromptBlock && activeTasksPromptBlock.trim()) {
    sections.push(activeTasksPromptBlock.trim());
  }

  // 6. Read-only Knowledge Index
  const knowledgeIndexBlock = formatKnowledgeIndexBlock({
    bot,
    knowledgeDocs,
    externalKnowledgeMcpNames,
  });
  if (knowledgeIndexBlock) {
    sections.push(`[Knowledge Index]\n${knowledgeIndexBlock}`);
  }

  // 7. Progressive Skills Index
  if (skillsPromptBlock && skillsPromptBlock.trim()) {
    sections.push(skillsPromptBlock.trim());
  }

  // 8. Attached MCP Servers
  if (attachedMcpServers && attachedMcpServers.length > 0) {
    const cleanOneLine = (val: string) => val.replace(/[\r\n]+/g, " ").trim();
    const serverLines = attachedMcpServers.map((srv) => {
      const id = cleanOneLine(srv.id);
      const name = cleanOneLine(srv.name);
      return `- ${id} (name: ${name}, role: ${srv.role}, ${srv.transport}${srv.endpointHint ? `: ${srv.endpointHint}` : ""})`;
    });
    sections.push(
      [
        "[Attached MCP Servers]",
        "The following MCP servers are attached to this bot (call their tools directly instead of scanning host config files):",
        ...serverLines,
      ].join("\n"),
    );
  }

  // 9. Tiered Memory Policy & Core Memory
  const mode = bot.memoryPolicy.mode;
  if (mode === "mcp") {
    const mcpHint =
      externalMemoryMcpNames.length > 0
        ? `Use your attached external Memory MCP server(s): ${externalMemoryMcpNames.join(", ")}.`
        : "Memory mode is set to external MCP, though no external Memory MCP server is currently attached.";
    sections.push(`[Memory Policy: External MCP]\n${mcpHint}`);
  } else {
    const trimmedCore = coreMemoryMarkdown.trim();
    const maxBytes = bot.memoryPolicy.coreMemoryMaxBytes;
    const truncatedCore = truncateUtf8(trimmedCore, maxBytes);

    const autoExtractLine = bot.memoryPolicy.autoExtractMemory
      ? "Auto-extract is enabled: whenever the user states a durable rule, preference, or correction, proactively merge and deduplicate it into MEMORY.md (mode='replace' within byte budget) or log under memory/daily/YYYY-MM-DD.md."
      : null;

    const isolationLine =
      privateMemoryIsolatedNotice && bot.scope === "team"
        ? "Privacy boundary: this is a shared team thread; member-private notes under memory/private/<memberId>/ are excluded and MUST NOT be surfaced across teammates."
        : null;

    const localNotes = [
      mode === "hybrid"
        ? `[Memory Policy: Hybrid (Local Files + External MCP)]`
        : `[Memory Policy: Local Files + SQLite FTS]`,
      mode === "hybrid" && externalMemoryMcpNames.length > 0
        ? `Use local tools (bot_memory_read/write/search) for curated core rules (MEMORY.md), daily logs (memory/daily/YYYY-MM-DD.md), and topic notes (memory/topics/*.md); use external Memory MCP (${externalMemoryMcpNames.join(", ")}) for cross-session recall without duplicating entries.`
        : "Use bot_memory_read, bot_memory_write, and bot_memory_search to persist durable conventions in MEMORY.md, daily logs under memory/daily/YYYY-MM-DD.md, and topic notes under memory/topics/*.md.",
      ...(autoExtractLine ? [autoExtractLine] : []),
      ...(isolationLine ? [isolationLine] : []),
      truncatedCore
        ? `## Core Memory (MEMORY.md)\n${truncatedCore}`
        : "## Core Memory (MEMORY.md)\n(empty)",
    ];

    if (recentDailyMemories && recentDailyMemories.length > 0) {
      const dailyLines = recentDailyMemories.map(
        (entry) => `### ${entry.date} (${entry.relPath})\n${entry.content.trim()}`,
      );
      localNotes.push(`## Recent Daily Logs\n${truncateUtf8(dailyLines.join("\n\n"), 2048)}`);
    }

    sections.push(localNotes.join("\n"));
  }

  return sections.join("\n\n");
}
