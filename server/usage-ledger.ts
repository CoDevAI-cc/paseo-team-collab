import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  ChangedFilesSummarySchema,
  CrossHostImportResultSchema,
  HandoffChecklistItemSchema,
  HandoffEventSchema,
  MigratedToMetadataSchema,
  normalizeTeamSlug,
  sanitizeLineageId,
  UNASSIGNED_WORKSPACE_ID,
  type AuditActorSource,
  type AuditCategory,
  type AuditEvent,
  type AuditRiskCounts,
  type AuditRiskLevel,
  type BudgetLevel,
  type BudgetScopeKind,
  type ChangedFilesSummary,
  type CrossHostErrorCode,
  type CrossHostImportResult,
  type CrossHostTransferStatus,
  type DailyUsagePoint,
  type HandoffActionKind,
  type HandoffAnnotation,
  type HandoffAnnotationAnchorType,
  type HandoffAnnotationKind,
  type HandoffAnnotationStatus,
  type HandoffChecklistItem,
  type HandoffEvent,
  type HandoffStatus,
  type HandoffSuggestedReturnTarget,
  type HandoffTargetKind,
  type HourlyUsagePoint,
  type MemberModelUsage,
  type MemberTodayBrief,
  type MemberUsageSummary,
  type MigratedToMetadata,
  type ModelUsageDetail,
  type RecentTurnRecord,
  type TeamCollabAuditExportInput,
  type TeamCollabAuditExportOutput,
  type TeamCollabAuditQueryInput,
  type TeamCollabAuditQueryOutput,
  type TeamCollabUsageExportInput,
  type TeamCollabUsageExportOutput,
  type TeamCollabUsageQueryInput,
  type TeamCollabUsageQueryOutput,
  type TeamMemberProfile,
  type TriageMarkReadAction,
  type TurnNudgeKind,
  type TurnStopKind,
  type UsageEfficiencySummary,
  type UsageTotals,
  type WorkspaceInteractionBrief,
  type WorkspaceOwnerMetadata,
  type WorkspaceUsageBrief,
  type WorkspaceUsageDetail,
} from "../shared/contracts.js";
import { escapeCsvCell } from "../shared/csv.js";
import {
  HUB_BOUND_RETENTION_DAYS_DEFAULT,
  HUB_BOUND_RETENTION_DAYS_MAX,
  HUB_BOUND_RETENTION_DAYS_MIN,
  resolveEffectiveHubAckStreams,
  STANDALONE_RETENTION_DAYS_DEFAULT,
  validateHubRetentionDays,
  type RequireHubAckStreams,
} from "../shared/settings.js";
import {
  compareIsoTimestamps,
  parseIsoTimestampMs,
  redactSecrets,
  sanitizeTextPreview,
  truncateCodePoints,
} from "../shared/turn-classifier.js";
import { ensurePrivateDir, resolveTeamCollabDataDir } from "./secret-store.js";

export { escapeCsvCell };

const execFileAsync = promisify(execFile);
const MAX_SETTLED_TURN_KEYS = 2_000;
const MAX_READ_RECEIPTS = 4_000;
const SNOOZE_DURATION_MS = 60 * 60_000;

export interface WorkDigestRow {
  turnId?: string | null;
  timestamp: string;
  ownerId: string;
  ownerName: string;
  ownerKind: string;
  workspaceId: string | null;
  branch: string | null;
  agentId: string;
  provider: string;
  model: string | null;
  outcome: string;
  stopKind: string;
  asksUser: boolean;
  nudgeKind: string | null;
  nudgeQuote: string | null;
  promptPreview: string | null;
  resultSummary: string | null;
  changedFiles: string[];
  prUrl: string | null;
}

export interface UsageTurnSummaryRow {
  turnId: string | null;
  workspaceId: string | null;
  agentId: string;
  model: string | null;
  outcome: string;
  stopKind: TurnStopKind;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  toolCallCount: number;
  nudgeKind: TurnNudgeKind | null;
  totalCostUsd: number;
  startedAt: string;
}

function parseChangedFilesList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string" && v.length > 0).slice(0, 12);
    }
    const summary = ChangedFilesSummarySchema.safeParse(parsed);
    if (summary.success) {
      return summary.data.files.slice(0, 12);
    }
  } catch {
    // Ignore malformed JSON
  }
  return [];
}

export interface RawUsageSnapshot {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
}

export interface ComputedUsageDelta {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
}

function toNonNegInt(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
    return 0;
  }
  return Math.round(val);
}

function toNonNegFloat(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
    return 0;
  }
  return val;
}

function roundUsd(val: number): number {
  if (!Number.isFinite(val) || val <= 0) {
    return 0;
  }
  return Number(val.toFixed(8));
}

export function formatLocalDate(dateOrMs: Date | number): string {
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export type UsageHubBindingState = "standalone" | "attached" | "detached" | "cross_hub";

export interface AckBlockedSkippedCounts {
  turnEvents: number;
  auditEvents: number;
}

export interface EffectiveRetentionPolicy {
  retentionDays: number;
  hubBindingState: UsageHubBindingState;
  requireHubAckBeforePrune: boolean;
  /**
   * Effective per-stream Hub ACK gate after applying `hubBindingState === "attached"`
   * and falling back unset stream flags to `requireHubAckBeforePrune`.
   * The 4 non-uploaded auxiliary tables are always exempt (`false`).
   */
  requireHubAckStreams: {
    turnEvents: boolean;
    auditEvents: boolean;
  };
  cutoffDate: string;
  cutoffIso: string;
}

export interface PruneExpiredRowsOptions {
  referenceNowMs?: number;
  hubBindingState?: UsageHubBindingState | null;
  retentionDays?: number;
  hubRetentionDays?: number;
  auditRetentionDays?: number;
  requireHubAckBeforePrune?: boolean;
  requireHubAckStreams?: RequireHubAckStreams | null;
}

export interface PruneExpiredRowsResult {
  policy: EffectiveRetentionPolicy;
  auditCutoffDate: string;
  deletedTurnEvents: number;
  deletedReadReceipts: number;
  deletedBudgetAlerts: number;
  deletedCrossHostTransfers: number;
  deletedHandoffAnnotations: number;
  deletedHandoffEvents: number;
  deletedAuditEvents: number;
  ackBlockedSkipped: AckBlockedSkippedCounts;
}

const NON_TERMINAL_TURN_OUTCOMES_SQL =
  "('running', 'pending', 'queued', 'in_progress', 'waiting_permission', 'needs_input')";
const NON_TERMINAL_TRANSFER_STATUSES_SQL = "('pending', 'importing')";
const NON_TERMINAL_HANDOFF_STATUSES_SQL = "('handed_off', 'changes_requested', 'pending')";

function normalizeHubBindingState(
  raw: UsageHubBindingState | string | null | undefined,
): UsageHubBindingState {
  if (raw === "attached" || raw === "detached" || raw === "cross_hub" || raw === "standalone") {
    return raw;
  }
  return "standalone";
}

function sanitizeRetentionDaysWithFallback(raw: unknown, fallback: number): number {
  const checked = validateHubRetentionDays(raw);
  return checked.ok ? checked.value : fallback;
}

/**
 * Resolves the effective local hot-window retention days.
 * Only `hubBindingState === "attached"` may shrink below the 90-day standalone floor
 * (default 30d, strictly validated integer in [7, 3650]).
 * Standalone, detached, cross-Hub, and unset states are always protected at >= 90 days.
 */
export function resolveEffectiveRetentionDays(options: {
  hubBindingState?: UsageHubBindingState | string | null;
  retentionDays?: unknown;
  hubRetentionDays?: unknown;
}): { retentionDays: number; hubBindingState: UsageHubBindingState } {
  const state = normalizeHubBindingState(options.hubBindingState);
  if (state === "attached") {
    const candidate =
      options.hubRetentionDays !== undefined ? options.hubRetentionDays : options.retentionDays;
    return {
      retentionDays: sanitizeRetentionDaysWithFallback(candidate, HUB_BOUND_RETENTION_DAYS_DEFAULT),
      hubBindingState: state,
    };
  }
  const standaloneDays = sanitizeRetentionDaysWithFallback(
    options.retentionDays,
    STANDALONE_RETENTION_DAYS_DEFAULT,
  );
  return {
    retentionDays: Math.max(STANDALONE_RETENTION_DAYS_DEFAULT, standaloneDays),
    hubBindingState: state,
  };
}

function computeCutoffDateLocal(referenceMs: number, retentionDays: number): string {
  const safeDays = Math.max(
    HUB_BOUND_RETENTION_DAYS_MIN,
    Math.min(HUB_BOUND_RETENTION_DAYS_MAX, Math.trunc(retentionDays)),
  );
  const d = new Date(referenceMs);
  d.setDate(d.getDate() - safeDays);
  return formatLocalDate(d);
}

function isFiniteNumber(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val);
}

export function hasUsageCounters(u: RawUsageSnapshot | null | undefined): boolean {
  if (!u || typeof u !== "object") {
    return false;
  }
  return (
    isFiniteNumber(u.inputTokens) ||
    isFiniteNumber(u.cachedInputTokens) ||
    isFiniteNumber(u.outputTokens) ||
    isFiniteNumber(u.totalCostUsd)
  );
}

function extractFiniteUsageCounters(u: RawUsageSnapshot): RawUsageSnapshot {
  const out: RawUsageSnapshot = {};
  if (isFiniteNumber(u.inputTokens)) {
    out.inputTokens = u.inputTokens;
  }
  if (isFiniteNumber(u.cachedInputTokens)) {
    out.cachedInputTokens = u.cachedInputTokens;
  }
  if (isFiniteNumber(u.outputTokens)) {
    out.outputTokens = u.outputTokens;
  }
  if (isFiniteNumber(u.totalCostUsd)) {
    out.totalCostUsd = u.totalCostUsd;
  }
  return out;
}

function isPerTurnUsageReset(before: RawUsageSnapshot, after: RawUsageSnapshot): boolean {
  const hasAfterInput = isFiniteNumber(after.inputTokens);
  const hasAfterOutput = isFiniteNumber(after.outputTokens);
  const hasAfterCost = isFiniteNumber(after.totalCostUsd);

  const beforeInput = toNonNegInt(before.inputTokens);
  const beforeOutput = toNonNegInt(before.outputTokens);
  const beforeCost = roundUsd(toNonNegFloat(before.totalCostUsd));

  const afterInput = hasAfterInput ? toNonNegInt(after.inputTokens) : 0;
  const afterOutput = hasAfterOutput ? toNonNegInt(after.outputTokens) : 0;
  const afterCost = hasAfterCost ? roundUsd(toNonNegFloat(after.totalCostUsd)) : 0;

  return (
    (hasAfterInput && afterInput < beforeInput) ||
    (hasAfterOutput && afterOutput < beforeOutput) ||
    (hasAfterCost && beforeCost > 0 && afterCost + 1e-9 < beforeCost)
  );
}

function mergeCumulativeUsage(
  previous: RawUsageSnapshot | undefined,
  next: RawUsageSnapshot,
): RawUsageSnapshot {
  const nextCounters = extractFiniteUsageCounters(next);
  if (!previous || !hasUsageCounters(previous) || isPerTurnUsageReset(previous, nextCounters)) {
    return nextCounters;
  }
  return {
    ...extractFiniteUsageCounters(previous),
    ...nextCounters,
  };
}

export function computeUsageDelta(
  before: RawUsageSnapshot | null | undefined,
  after: RawUsageSnapshot | null | undefined,
): ComputedUsageDelta {
  if (!after || !hasUsageCounters(after)) {
    return {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
  }

  const hasAfterInput = isFiniteNumber(after.inputTokens);
  const hasAfterCached = isFiniteNumber(after.cachedInputTokens);
  const hasAfterOutput = isFiniteNumber(after.outputTokens);
  const hasAfterCost = isFiniteNumber(after.totalCostUsd);

  const afterInput = hasAfterInput ? toNonNegInt(after.inputTokens) : 0;
  const afterCached = hasAfterCached ? toNonNegInt(after.cachedInputTokens) : 0;
  const afterOutput = hasAfterOutput ? toNonNegInt(after.outputTokens) : 0;
  const afterCost = hasAfterCost ? roundUsd(toNonNegFloat(after.totalCostUsd)) : 0;

  if (!before || !hasUsageCounters(before)) {
    return {
      inputTokens: afterInput,
      cachedInputTokens: afterCached,
      outputTokens: afterOutput,
      costUsd: afterCost,
    };
  }

  const beforeInput = toNonNegInt(before.inputTokens);
  const beforeCached = toNonNegInt(before.cachedInputTokens);
  const beforeOutput = toNonNegInt(before.outputTokens);
  const beforeCost = roundUsd(toNonNegFloat(before.totalCostUsd));

  // Only compare counters explicitly provided in `after` so partial snapshots do not false-reset
  if (isPerTurnUsageReset(before, after)) {
    return {
      inputTokens: afterInput,
      cachedInputTokens: afterCached,
      outputTokens: afterOutput,
      costUsd: afterCost,
    };
  }

  return {
    inputTokens: hasAfterInput ? Math.max(0, afterInput - beforeInput) : 0,
    cachedInputTokens: hasAfterCached ? Math.max(0, afterCached - beforeCached) : 0,
    outputTokens: hasAfterOutput ? Math.max(0, afterOutput - beforeOutput) : 0,
    costUsd: hasAfterCost ? roundUsd(Math.max(0, afterCost - beforeCost)) : 0,
  };
}

export function sanitizePromptPreview(
  rawText: string | null | undefined,
  maxCodePoints = 100,
): string | null {
  return sanitizeTextPreview(rawText, maxCodePoints);
}

export function extractTurnPromptPreview(
  rawTimeline: unknown,
  turnId: string | null,
): string | null {
  if (!rawTimeline || typeof rawTimeline !== "object") {
    return null;
  }

  let candidateEntries: unknown[] = [];
  if (Array.isArray(rawTimeline)) {
    candidateEntries = rawTimeline;
  } else if (
    "entries" in rawTimeline &&
    Array.isArray((rawTimeline as { entries: unknown }).entries)
  ) {
    candidateEntries = (rawTimeline as { entries: unknown[] }).entries;
  } else if ("items" in rawTimeline && Array.isArray((rawTimeline as { items: unknown }).items)) {
    candidateEntries = (rawTimeline as { items: unknown[] }).items;
  }

  const userTexts: string[] = [];
  for (const rawEntry of candidateEntries) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entryObj = rawEntry as Record<string, unknown>;
    if (
      turnId &&
      typeof entryObj.turnId === "string" &&
      entryObj.turnId.length > 0 &&
      entryObj.turnId !== turnId
    ) {
      continue;
    }
    const item =
      entryObj.item && typeof entryObj.item === "object"
        ? (entryObj.item as Record<string, unknown>)
        : entryObj;
    if (item.type === "user_message") {
      if (typeof item.text === "string" && item.text.trim()) {
        userTexts.push(item.text);
      } else if (Array.isArray(item.content)) {
        const textBlocks = item.content
          .filter((b): b is { type: string; text: string } =>
            Boolean(
              b &&
              typeof b === "object" &&
              (b as { type?: unknown }).type === "text" &&
              typeof (b as { text?: unknown }).text === "string",
            ),
          )
          .map((b) => b.text);
        if (textBlocks.length > 0) {
          userTexts.push(textBlocks.join(" "));
        }
      }
    }
  }

  if (userTexts.length === 0) {
    return null;
  }
  return sanitizePromptPreview(userTexts[userTexts.length - 1], 100);
}

interface TurnStartState {
  turnId: string | null;
  startedAtMs: number;
  baselineUsage?: RawUsageSnapshot;
}

export interface RecordTurnStartInput {
  agentId: string;
  turnId: string | null;
  startedAtMs?: number;
  baselineUsage?: RawUsageSnapshot | null;
}

export interface RecordTurnEndInput {
  agentId: string;
  turnId: string | null;
  finishedAt?: Date | string;
  startedAtMs?: number;
  durationMs?: number | null;
  owner: WorkspaceOwnerMetadata | null;
  workspaceId?: string | null;
  branch?: string | null;
  provider: string;
  model?: string | null;
  currentUsage?: RawUsageSnapshot | null;
  outcome: string;
  promptPreview?: string | null;
  resultSummary?: string | null;
  changedFiles?: ChangedFilesSummary | null;
  toolCallCount?: number;
  prUrl?: string | null;
  stopKind?: TurnStopKind;
  asksUser?: boolean;
  nudgeKind?: TurnNudgeKind | null;
  nudgeQuote?: string | null;
  quotaResetAt?: string | null;
  dispatchId?: string | null;
  retentionDays?: number;
  hubRetentionDays?: number;
  hubBindingState?: UsageHubBindingState | null;
  requireHubAckBeforePrune?: boolean;
  requireHubAckStreams?: RequireHubAckStreams | null;
  referenceNowMs?: number;
}

export interface PendingHubTurnEventRow {
  id: number;
  turnKey: string;
  turnId: string | null;
  dispatchId: string | null;
  ownerId: string;
  ownerKind: string;
  workspaceId: string | null;
  agentId: string;
  provider: string;
  model: string | null;
  outcome: string;
  stopKind: string;
  nudgeKind: string | null;
  asksUser: boolean;
  durationMs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  toolCallCount: number;
  costUsd: number;
  costSource: string;
  timestamp: string;
}

export interface PendingHubAuditEventRow {
  id: number;
  auditId: string;
  category: string;
  action: string;
  riskLevel: string;
  actorSource: string;
  actorId: string | null;
  targetOwnerId: string | null;
  workspaceId: string | null;
  agentId: string | null;
  requestId: string | null;
  isCrossMember: boolean;
  isPersistent: boolean;
  timestamp: string;
}

export interface DispatchTurnUsageRow {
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
  stopKind?: TurnStopKind;
  asksUser?: boolean;
  timestamp: string;
}

export interface ReadReceiptRecord {
  readerKey: string;
  agentId: string;
  workspaceId: string | null;
  completionAt: string | null;
  readAt: string | null;
  snoozeUntil: string | null;
  acknowledgedIssueKey: string | null;
  updatedAt: string;
}

export interface MarkReadReceiptInput {
  readerKey: string;
  agentId: string;
  workspaceId?: string | null;
  action: TriageMarkReadAction;
  ackIssueKey?: string | null;
  completionAt?: string | null;
  nowMs?: number;
}

export interface WorkspaceHandoffRecord {
  workspaceId: string;
  previousOwnerId: string | null;
  previousOwnerName: string | null;
  currentOwnerId: string | null;
  currentOwnerName: string | null;
  assignedAt: string;
  lineageId?: string | null;
  migratedTo?: MigratedToMetadata | null;
}

export interface CrossHostTransferRecord {
  transferId: string;
  status: CrossHostTransferStatus;
  importResult: CrossHostImportResult | null;
  errorCode: CrossHostErrorCode | null;
  message: string | null;
  updatedAt: string;
}

export interface MergeCrossHostHandoffContextInput {
  workspaceId: string;
  lineageId: string;
  events: readonly HandoffEvent[];
  annotations: readonly HandoffAnnotation[];
  incomingEvent?: AppendHandoffEventInput;
}

export interface CrossHostSourceCommitRecord {
  transferId: string;
  workspaceId: string;
  archived: boolean;
  migratedTo: MigratedToMetadata;
  event: HandoffEvent | null;
  committedAt: string;
}

export interface LatestTurnSummaryRecord {
  turnId: string | null;
  timestamp: string;
  ownerId: string;
  ownerName: string;
  workspaceId: string | null;
  branch: string | null;
  agentId: string;
  provider: string;
  model: string | null;
  outcome: string;
  promptPreview: string | null;
  resultSummary: string | null;
  changedFiles: ChangedFilesSummary | null;
  toolCallCount: number;
  prUrl: string | null;
  stopKind: TurnStopKind;
  asksUser: boolean;
  nudgeKind: TurnNudgeKind | null;
  nudgeQuote: string | null;
  quotaResetAt: string | null;
  cachedInputTokens: number;
}

export interface ClaimBudgetAlertInput {
  date: string;
  scopeKind: BudgetScopeKind;
  scopeId: string;
  level: Extract<BudgetLevel, "warn_80" | "limit_100">;
  spentUsd: number;
  limitUsd: number;
  triggeredAt?: string;
}

export interface AppendHandoffEventInput {
  handoffId?: string;
  workspaceId: string;
  actionKind: HandoffActionKind;
  status: HandoffStatus;
  fromOwnerId?: string | null;
  fromOwnerName?: string | null;
  fromTeamId?: string | null;
  toTargetKind: HandoffTargetKind;
  toMemberId?: string | null;
  toMemberName?: string | null;
  toTeamId?: string | null;
  note?: string | null;
  checklist?: readonly HandoffChecklistItem[];
  gitBranch?: string | null;
  isDirty?: boolean | null;
  dirtyFileCount?: number | null;
  prUrl?: string | null;
  resultSummarySnapshot?: string | null;
  changedFiles?: readonly string[];
  createdAt?: string;
  lineageId?: string | null;
  sourceHostId?: string | null;
  targetHostId?: string | null;
  targetWorkspaceId?: string | null;
}

export interface AddHandoffAnnotationInput {
  annotationId?: string;
  workspaceId: string;
  handoffId?: string | null;
  anchorType: HandoffAnnotationAnchorType;
  anchorKey: string;
  kind: HandoffAnnotationKind;
  authorId: string;
  authorName: string;
  authorTeamId?: string | null;
  body: string;
  createdAt?: string;
}

export interface ResolveHandoffAnnotationInput {
  workspaceId?: string;
  annotationId: string;
  status: HandoffAnnotationStatus;
  actorId: string;
  actorName: string;
  resolutionNote?: string | null;
  resolvedAt?: string;
}

export interface WorkspaceAnnotationCounts {
  openAnnotationCount: number;
  openActionRequiredCount: number;
}

const MAX_HANDOFF_NOTE_CODE_POINTS = 2000;
const MAX_HANDOFF_ANNOTATION_BODY_CODE_POINTS = 1500;
const MAX_HANDOFF_RESOLUTION_NOTE_CODE_POINTS = 1000;
const MAX_HANDOFF_RESULT_SUMMARY_CODE_POINTS = 500;
const MAX_HANDOFF_CHECKLIST_TEXT_CODE_POINTS = 300;
const MAX_HANDOFF_CHECKLIST_ITEMS = 50;
const MAX_HANDOFF_CHANGED_FILES = 100;

function sanitizeMultilineRedacted(
  raw: string | null | undefined,
  maxCodePoints: number,
): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return null;
  }
  const redacted = redactSecrets(normalized);
  const truncated = truncateCodePoints(redacted, maxCodePoints).trim();
  return truncated.length > 0 ? truncated : null;
}

function sanitizeChecklistItems(
  items: readonly HandoffChecklistItem[] | undefined,
): HandoffChecklistItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }
  const result: HandoffChecklistItem[] = [];
  for (const item of items.slice(0, MAX_HANDOFF_CHECKLIST_ITEMS)) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const text = sanitizeMultilineRedacted(item.text, MAX_HANDOFF_CHECKLIST_TEXT_CODE_POINTS);
    if (!id || !text) continue;
    result.push({
      id: truncateCodePoints(id, 80),
      text,
      done: Boolean(item.done),
    });
  }
  return result;
}

function parseChecklistJson(raw: string | null | undefined): HandoffChecklistItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: HandoffChecklistItem[] = [];
    for (const entry of parsed) {
      const check = HandoffChecklistItemSchema.safeParse(entry);
      if (check.success) {
        items.push(check.data);
      }
    }
    return items;
  } catch {
    return [];
  }
}

function parseStringListJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

interface HandoffEventRow {
  handoff_id: string;
  workspace_id: string;
  seq: number;
  action_kind: string;
  status: string;
  from_owner_id: string | null;
  from_owner_name: string | null;
  from_team_id: string | null;
  to_target_kind: string;
  to_member_id: string | null;
  to_member_name: string | null;
  to_team_id: string | null;
  note: string | null;
  checklist_json: string | null;
  git_branch: string | null;
  is_dirty: number | null;
  dirty_file_count: number | null;
  pr_url: string | null;
  result_summary_snapshot: string | null;
  changed_files_json: string | null;
  created_at: string;
  lineage_id?: string | null;
  source_host_id?: string | null;
  target_host_id?: string | null;
  target_workspace_id?: string | null;
}

interface HandoffAnnotationRow {
  annotation_id: string;
  workspace_id: string;
  handoff_id: string | null;
  anchor_type: string;
  anchor_key: string;
  kind: string;
  status: string;
  author_id: string;
  author_name: string;
  author_team_id: string | null;
  body: string;
  resolution_note: string | null;
  resolved_by_id: string | null;
  resolved_by_name: string | null;
  created_at: string;
  resolved_at: string | null;
}

function parseChangedFilesJson(raw: string | null | undefined): ChangedFilesSummary | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = ChangedFilesSummarySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function normalizeStopKind(raw: string | null | undefined, outcome?: string): TurnStopKind {
  if (
    raw === "completed" ||
    raw === "asks_user" ||
    raw === "quota" ||
    raw === "unfinished" ||
    raw === "silent" ||
    raw === "failed" ||
    raw === "canceled"
  ) {
    return raw;
  }
  if (outcome === "failed") return "failed";
  if (outcome === "canceled") return "canceled";
  return "completed";
}

function normalizeNudgeKind(raw: string | null | undefined): TurnNudgeKind | null {
  if (raw === "go-ahead" || raw === "keep-going") {
    return raw;
  }
  return null;
}

interface RollupRow {
  date: string;
  owner_id: string;
  owner_name: string;
  owner_email: string;
  owner_kind: string;
  provider: string;
  model: string;
  turns: number;
  completed_turns: number;
  failed_turns: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  duration_ms: number;
}

interface TurnEventRow {
  turn_id: string | null;
  timestamp: string;
  date: string;
  owner_id: string;
  owner_name: string;
  owner_email: string;
  owner_kind: string;
  workspace_id: string | null;
  branch: string | null;
  agent_id: string;
  provider: string;
  model: string | null;
  duration_ms: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  outcome: string;
  prompt_preview: string | null;
  result_summary: string | null;
  changed_files_json: string | null;
  tool_call_count: number | null;
  pr_url: string | null;
  stop_kind: string | null;
  asks_user: number | null;
  nudge_kind: string | null;
  nudge_quote: string | null;
  quota_reset_at: string | null;
  dispatch_id: string | null;
}

export type TurnCostEstimator = (input: {
  provider: string;
  model: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}) => { costUsd: number; costSource: "models_dev" | "override" } | null;

export interface UsageLedgerOptions {
  dataDir?: string;
  getRetentionDays?: () => number;
  getHubRetentionDays?: () => number;
  getAuditRetentionDays?: () => number;
  getRequireHubAckBeforePrune?: () => boolean;
  getRequireHubAckStreams?: () => RequireHubAckStreams | null | undefined;
  getHubBindingState?: () => UsageHubBindingState | null | undefined;
  getRosterMembers?: () => readonly TeamMemberProfile[];
  estimateTurnCost?: TurnCostEstimator;
}

export interface RecordAuditEventInput {
  auditId?: string;
  timestamp?: string;
  category: AuditCategory;
  action: string;
  riskLevel: AuditRiskLevel;
  actorSource: AuditActorSource;
  actorId?: string | null;
  actorName?: string | null;
  deviceReaderId?: string | null;
  targetOwnerId?: string | null;
  targetOwnerName?: string | null;
  workspaceId?: string | null;
  agentId?: string | null;
  requestId?: string | null;
  isCrossMember?: boolean;
  isPersistent?: boolean;
  summary: string;
  detail?: string | null;
  referenceNowMs?: number;
}

export interface RecordPermissionAuditInput {
  requestId: string;
  agentId: string;
  workspaceId?: string | null;
  behavior: "allow" | "deny";
  actionLabel?: string | null;
  isPersistent?: boolean;
  actorSource: AuditActorSource;
  actorId?: string | null;
  actorName?: string | null;
  deviceReaderId?: string | null;
  isCrossMember?: boolean;
  crossMemberChoice?: "act_only" | "takeover_and_act" | null;
  targetOwnerId?: string | null;
  targetOwnerName?: string | null;
  command?: string | null;
  filePath?: string | null;
  toolName?: string | null;
  reason?: string | null;
  timestamp?: string;
}

interface AuditEventRow {
  audit_id: string;
  timestamp: string;
  date: string;
  category: string;
  action: string;
  risk_level: string;
  actor_source: string;
  actor_id: string | null;
  actor_name: string | null;
  device_reader_id: string | null;
  target_owner_id: string | null;
  target_owner_name: string | null;
  workspace_id: string | null;
  agent_id: string | null;
  request_id: string | null;
  is_cross_member: number;
  is_persistent: number;
  summary: string;
  detail: string | null;
}

const MAX_AUDIT_SUMMARY_CODE_POINTS = 300;
const MAX_AUDIT_DETAIL_CODE_POINTS = 500;
const MAX_EXPORT_ROWS = 10_000;
const MAX_STATEMENT_CACHE_SIZE = 256;
const MAX_COMMIT_CACHE_SIZE = 128;
const MAX_COMMON_DIR_CACHE_SIZE = 512;
const COMMON_DIR_CACHE_TTL_MS = 60_000;
const COMMIT_CACHE_TTL_MS = 3_000;
const GIT_CONCURRENCY_LIMIT = 4;
const PRUNE_EVERY_N_WRITES = 50;

const HAS_FILE_CHANGE_SQL = `(
  CASE
    WHEN changed_files_json IS NOT NULL
      AND json_valid(changed_files_json) = 1
      AND (
        COALESCE(CAST(json_extract(changed_files_json, '$.totalFiles') AS INTEGER), 0) > 0
        OR COALESCE(json_array_length(changed_files_json, '$.files'), 0) > 0
        OR COALESCE(CAST(json_extract(changed_files_json, '$.editCount') AS INTEGER), 0) > 0
      )
    THEN 1
    ELSE 0
  END
)`;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = Array.from({ length: items.length });
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export class UsageLedger {
  readonly dataDir: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly stmtCache = new Map<string, StatementSync>();
  private readonly getRetentionDays: () => number;
  private readonly getHubRetentionDays: () => number;
  private readonly getAuditRetentionDays: () => number;
  private readonly getRequireHubAckBeforePrune: () => boolean;
  private readonly getRequireHubAckStreams: () => RequireHubAckStreams | null | undefined;
  private readonly getHubBindingState: () => UsageHubBindingState | null | undefined;
  private readonly getRosterMembers?: () => readonly TeamMemberProfile[];
  private readonly estimateTurnCost?: TurnCostEstimator;
  private readonly turnStarts = new Map<string, TurnStartState>();
  private readonly settledTurnKeys = new Set<string>();
  private readonly lastSeenUsageByAgent = new Map<string, RawUsageSnapshot>();
  private readonly knownRepoDirs = new Set<string>();
  private readonly commitCache = new Map<
    string,
    { expiresAt: number; entries: Array<{ email: string; date: string; timestampMs: number }> }
  >();
  private readonly commonRepoDirCache = new Map<
    string,
    { expiresAt: number; commonDir: string | null }
  >();
  private anonTurnSeq = 0;
  private lastTurnPruneCutoffDate: string | null = null;
  private turnWritesSincePrune = 0;
  private lastAuxPruneCutoffDate: string | null = null;
  private lastAuditPruneCutoffDate: string | null = null;
  private auditWritesSincePrune = 0;
  private receiptWritesSinceTrim = 0;

  constructor(options?: UsageLedgerOptions) {
    this.dataDir = resolveTeamCollabDataDir(options?.dataDir);
    ensurePrivateDir(this.dataDir);
    this.dbPath = path.join(this.dataDir, "usage.sqlite");
    this.getRetentionDays = options?.getRetentionDays ?? (() => STANDALONE_RETENTION_DAYS_DEFAULT);
    this.getHubRetentionDays =
      options?.getHubRetentionDays ?? (() => HUB_BOUND_RETENTION_DAYS_DEFAULT);
    this.getAuditRetentionDays =
      options?.getAuditRetentionDays ?? (() => Math.max(180, this.getRetentionDays()));
    this.getRequireHubAckBeforePrune = options?.getRequireHubAckBeforePrune ?? (() => false);
    this.getRequireHubAckStreams = options?.getRequireHubAckStreams ?? (() => undefined);
    this.getHubBindingState = options?.getHubBindingState ?? (() => "standalone");
    this.getRosterMembers = options?.getRosterMembers;
    this.estimateTurnCost = options?.estimateTurnCost;

    this.db = new DatabaseSync(this.dbPath);
    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      // Ignore chmod error on non-POSIX systems
    }
    this.initializeSchema();
  }

  private stmt(sql: string): StatementSync {
    const cached = this.stmtCache.get(sql);
    if (cached) {
      return cached;
    }
    if (this.stmtCache.size >= MAX_STATEMENT_CACHE_SIZE) {
      const oldestKey = this.stmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.stmtCache.delete(oldestKey);
      }
    }
    const prepared = this.db.prepare(sql);
    this.stmtCache.set(sql, prepared);
    return prepared;
  }

  private getCachedCommits(
    cacheKey: string,
    now: number,
  ): Array<{ email: string; date: string; timestampMs: number }> | null {
    const cached = this.commitCache.get(cacheKey);
    if (!cached) {
      return null;
    }
    if (cached.expiresAt <= now) {
      this.commitCache.delete(cacheKey);
      return null;
    }
    // Refresh insertion order for LRU
    this.commitCache.delete(cacheKey);
    this.commitCache.set(cacheKey, cached);
    return cached.entries;
  }

  private setCachedCommits(
    cacheKey: string,
    expiresAt: number,
    entries: Array<{ email: string; date: string; timestampMs: number }>,
    now: number,
  ): void {
    if (this.commitCache.has(cacheKey)) {
      this.commitCache.delete(cacheKey);
    }
    if (this.commitCache.size >= MAX_COMMIT_CACHE_SIZE) {
      for (const [k, v] of this.commitCache.entries()) {
        if (v.expiresAt <= now) {
          this.commitCache.delete(k);
        }
      }
      while (this.commitCache.size >= MAX_COMMIT_CACHE_SIZE) {
        const oldest = this.commitCache.keys().next().value;
        if (oldest === undefined) break;
        this.commitCache.delete(oldest);
      }
    }
    this.commitCache.set(cacheKey, { expiresAt, entries });
  }

  private pruneTurnEvents(cutoffDate: string, requireHubAck: boolean): number {
    const ackClause = requireHubAck ? " AND hub_acked_at IS NOT NULL" : "";
    const res = this.stmt(
      `DELETE FROM turn_events
       WHERE date < ?
         AND LOWER(COALESCE(outcome, '')) NOT IN ${NON_TERMINAL_TURN_OUTCOMES_SQL}${ackClause}`,
    ).run(cutoffDate);
    return Number(res.changes ?? 0);
  }

  private countAckBlockedTurnEvents(cutoffDate: string): number {
    const row = this.stmt(
      `SELECT COUNT(*) AS cnt FROM turn_events
       WHERE date < ?
         AND LOWER(COALESCE(outcome, '')) NOT IN ${NON_TERMINAL_TURN_OUTCOMES_SQL}
         AND hub_acked_at IS NULL`,
    ).get(cutoffDate) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  private pruneAuditEvents(cutoffDate: string, requireHubAck: boolean): number {
    const ackClause = requireHubAck ? " AND hub_acked_at IS NOT NULL" : "";
    const res = this.stmt(`DELETE FROM audit_events WHERE date < ?${ackClause}`).run(cutoffDate);
    return Number(res.changes ?? 0);
  }

  private countAckBlockedAuditEvents(cutoffDate: string): number {
    const row = this.stmt(
      `SELECT COUNT(*) AS cnt FROM audit_events WHERE date < ? AND hub_acked_at IS NULL`,
    ).get(cutoffDate) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Prunes the 4 local-only auxiliary retention tables.
   * Per approved decision D1 (telemetry-offload-phase2), these 4 tables are NOT uploaded to Hub
   * and are permanently exempt from Hub ACK gating even when `requireHubAckBeforePrune` is true.
   * `handoff_events` always retains the latest `MAX(seq)` row per workspace.
   */
  private pruneAuxiliaryRetentionTables(
    cutoffDate: string,
    cutoffIso: string,
  ): {
    deletedBudgetAlerts: number;
    deletedCrossHostTransfers: number;
    deletedHandoffAnnotations: number;
    deletedHandoffEvents: number;
  } {
    const alertsRes = this.stmt(`DELETE FROM budget_alert_events WHERE date < ?`).run(cutoffDate);
    const transfersRes = this.stmt(
      `DELETE FROM cross_host_transfers
       WHERE updated_at < ?
         AND LOWER(COALESCE(status, '')) NOT IN ${NON_TERMINAL_TRANSFER_STATUSES_SQL}`,
    ).run(cutoffIso);
    const annRes = this.stmt(
      `DELETE FROM handoff_annotations
       WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ?`,
    ).run(cutoffIso);
    const handoffRes = this.stmt(
      `
      DELETE FROM handoff_events
      WHERE created_at < ?
        AND LOWER(COALESCE(status, '')) NOT IN ${NON_TERMINAL_HANDOFF_STATUSES_SQL}
        AND seq < (
          SELECT MAX(h2.seq) FROM handoff_events h2 WHERE h2.workspace_id = handoff_events.workspace_id
        )
    `,
    ).run(cutoffIso);
    return {
      deletedBudgetAlerts: Number(alertsRes.changes ?? 0),
      deletedCrossHostTransfers: Number(transfersRes.changes ?? 0),
      deletedHandoffAnnotations: Number(annRes.changes ?? 0),
      deletedHandoffEvents: Number(handoffRes.changes ?? 0),
    };
  }

  private initializeSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS turn_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_key TEXT UNIQUE,
        turn_id TEXT,
        timestamp TEXT NOT NULL,
        date TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        workspace_id TEXT,
        branch TEXT,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        cost_source TEXT NOT NULL DEFAULT 'reported',
        outcome TEXT NOT NULL,
        prompt_preview TEXT,
        result_summary TEXT,
        changed_files_json TEXT,
        tool_call_count INTEGER NOT NULL DEFAULT 0,
        pr_url TEXT,
        stop_kind TEXT NOT NULL DEFAULT 'completed',
        asks_user INTEGER NOT NULL DEFAULT 0,
        nudge_kind TEXT,
        nudge_quote TEXT,
        quota_reset_at TEXT,
        dispatch_id TEXT,
        hub_acked_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_turn_events_date_owner ON turn_events(date, owner_id);
      CREATE INDEX IF NOT EXISTS idx_turn_events_timestamp ON turn_events(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_turn_events_workspace_id ON turn_events(workspace_id) WHERE workspace_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_turn_events_agent_id ON turn_events(agent_id, timestamp DESC);

      CREATE TABLE IF NOT EXISTS daily_rollups (
        date TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        turns INTEGER NOT NULL DEFAULT 0,
        completed_turns INTEGER NOT NULL DEFAULT 0,
        failed_turns INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (date, owner_id, provider, model)
      );

      CREATE TABLE IF NOT EXISTS member_read_receipts (
        reader_key TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        workspace_id TEXT,
        completion_at TEXT,
        read_at TEXT,
        snooze_until TEXT,
        ack_issue_key TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (reader_key, agent_id)
      );
      CREATE INDEX IF NOT EXISTS idx_member_read_receipts_updated ON member_read_receipts(updated_at DESC);

      CREATE TABLE IF NOT EXISTS workspace_handoffs (
        workspace_id TEXT PRIMARY KEY,
        previous_owner_id TEXT,
        previous_owner_name TEXT,
        current_owner_id TEXT,
        current_owner_name TEXT,
        assigned_at TEXT NOT NULL,
        lineage_id TEXT,
        migrated_to_json TEXT
      );

      CREATE TABLE IF NOT EXISTS budget_alert_events (
        date TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        level TEXT NOT NULL,
        triggered_at TEXT NOT NULL,
        spent_usd REAL NOT NULL DEFAULT 0,
        limit_usd REAL NOT NULL DEFAULT 0,
        hub_acked_at TEXT,
        PRIMARY KEY (date, scope_kind, scope_id, level)
      );

      CREATE TABLE IF NOT EXISTS handoff_events (
        handoff_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        action_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        from_owner_id TEXT,
        from_owner_name TEXT,
        from_team_id TEXT,
        to_target_kind TEXT NOT NULL,
        to_member_id TEXT,
        to_member_name TEXT,
        to_team_id TEXT,
        note TEXT,
        checklist_json TEXT,
        git_branch TEXT,
        is_dirty INTEGER,
        dirty_file_count INTEGER,
        pr_url TEXT,
        result_summary_snapshot TEXT,
        changed_files_json TEXT,
        created_at TEXT NOT NULL,
        lineage_id TEXT,
        source_host_id TEXT,
        target_host_id TEXT,
        target_workspace_id TEXT,
        hub_acked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_handoff_events_workspace_created
        ON handoff_events(workspace_id, created_at DESC, seq DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_handoff_events_workspace_seq
        ON handoff_events(workspace_id, seq);

      CREATE TABLE IF NOT EXISTS handoff_annotations (
        annotation_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        handoff_id TEXT,
        anchor_type TEXT NOT NULL,
        anchor_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        author_team_id TEXT,
        body TEXT NOT NULL,
        resolution_note TEXT,
        resolved_by_id TEXT,
        resolved_by_name TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        hub_acked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_handoff_annotations_workspace_status_created
        ON handoff_annotations(workspace_id, status, created_at ASC);

      CREATE TABLE IF NOT EXISTS cross_host_transfers (
        transfer_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        import_result_json TEXT,
        error_code TEXT,
        message TEXT,
        updated_at TEXT NOT NULL,
        hub_acked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS cross_host_source_commits (
        transfer_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        migrated_to_json TEXT NOT NULL,
        event_json TEXT,
        committed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        audit_id TEXT UNIQUE NOT NULL,
        timestamp TEXT NOT NULL,
        date TEXT NOT NULL,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        actor_source TEXT NOT NULL,
        actor_id TEXT,
        actor_name TEXT,
        device_reader_id TEXT,
        target_owner_id TEXT,
        target_owner_name TEXT,
        workspace_id TEXT,
        agent_id TEXT,
        request_id TEXT,
        is_cross_member INTEGER NOT NULL DEFAULT 0,
        is_persistent INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        detail TEXT,
        hub_acked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_ts ON audit_events(timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_events_date_cat ON audit_events(date, category, risk_level);
      CREATE INDEX IF NOT EXISTS idx_audit_events_request_id ON audit_events(request_id) WHERE request_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events(actor_id, timestamp DESC) WHERE actor_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_audit_events_workspace ON audit_events(workspace_id, timestamp DESC) WHERE workspace_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_audit_events_permission_ws ON audit_events(workspace_id, timestamp DESC) WHERE workspace_id IS NOT NULL AND category = 'permission';
    `);

    this.migrateTurnEventsColumns();
    this.migrateCrossHostColumns();
    this.migrateHubAckColumns();
  }

  private migrateHubAckColumns(): void {
    const tables = [
      "turn_events",
      "audit_events",
      "handoff_events",
      "handoff_annotations",
      "cross_host_transfers",
      "budget_alert_events",
    ] as const;
    for (const table of tables) {
      this.migrateColumnsIfMissing(table, [{ name: "hub_acked_at", definition: "TEXT" }]);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_turn_events_hub_acked_at
        ON turn_events(date) WHERE hub_acked_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_audit_events_hub_acked_at
        ON audit_events(date) WHERE hub_acked_at IS NULL;
    `);
  }

  private migrateColumnsIfMissing(
    tableName: string,
    requiredColumns: ReadonlyArray<{ name: string; definition: string }>,
  ): void {
    const existingCols = new Set<string>();
    const infoRows = this.db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
      name?: string;
    }>;
    for (const row of infoRows) {
      if (typeof row.name === "string") {
        existingCols.add(row.name);
      }
    }
    for (const col of requiredColumns) {
      if (!existingCols.has(col.name)) {
        this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${col.name} ${col.definition}`);
      }
    }
  }

  private migrateCrossHostColumns(): void {
    this.migrateColumnsIfMissing("handoff_events", [
      { name: "lineage_id", definition: "TEXT" },
      { name: "source_host_id", definition: "TEXT" },
      { name: "target_host_id", definition: "TEXT" },
      { name: "target_workspace_id", definition: "TEXT" },
    ]);
    this.migrateColumnsIfMissing("workspace_handoffs", [
      { name: "lineage_id", definition: "TEXT" },
      { name: "migrated_to_json", definition: "TEXT" },
    ]);
  }

  private migrateTurnEventsColumns(): void {
    const existingCols = new Set<string>();
    const infoRows = this.db.prepare("PRAGMA table_info(turn_events)").all() as Array<{
      name?: string;
    }>;
    for (const row of infoRows) {
      if (typeof row.name === "string") {
        existingCols.add(row.name);
      }
    }

    const requiredColumns: ReadonlyArray<{ name: string; definition: string }> = [
      { name: "result_summary", definition: "TEXT" },
      { name: "changed_files_json", definition: "TEXT" },
      { name: "tool_call_count", definition: "INTEGER NOT NULL DEFAULT 0" },
      { name: "pr_url", definition: "TEXT" },
      { name: "stop_kind", definition: "TEXT NOT NULL DEFAULT 'completed'" },
      { name: "asks_user", definition: "INTEGER NOT NULL DEFAULT 0" },
      { name: "nudge_kind", definition: "TEXT" },
      { name: "nudge_quote", definition: "TEXT" },
      { name: "quota_reset_at", definition: "TEXT" },
      { name: "cost_source", definition: "TEXT NOT NULL DEFAULT 'reported'" },
      { name: "dispatch_id", definition: "TEXT" },
    ];

    for (const col of requiredColumns) {
      if (!existingCols.has(col.name)) {
        this.db.exec(`ALTER TABLE turn_events ADD COLUMN ${col.name} ${col.definition}`);
      }
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_turn_events_dispatch_id
        ON turn_events(dispatch_id) WHERE dispatch_id IS NOT NULL;
    `);
  }

  private rememberSettledTurnKey(turnKey: string): void {
    if (this.settledTurnKeys.has(turnKey)) {
      return;
    }
    if (this.settledTurnKeys.size >= MAX_SETTLED_TURN_KEYS) {
      const oldest = this.settledTurnKeys.values().next().value;
      if (oldest !== undefined) {
        this.settledTurnKeys.delete(oldest);
      }
    }
    this.settledTurnKeys.add(turnKey);
  }

  registerRepoDirectory(cwd: string): void {
    if (!cwd) return;
    try {
      this.knownRepoDirs.add(fs.realpathSync(cwd));
    } catch {
      this.knownRepoDirs.add(path.resolve(cwd));
    }
  }

  recordTurnStart(input: RecordTurnStartInput): void {
    if (input.turnId) {
      const turnKey = `${input.agentId}:${input.turnId}`;
      // Ignore late-arriving turn.before events for turns already settled by turn.after
      if (this.settledTurnKeys.has(turnKey)) {
        return;
      }
    }

    const startedAtMs = input.startedAtMs ?? Date.now();
    const lastSeen = this.lastSeenUsageByAgent.get(input.agentId);
    const baseline = hasUsageCounters(input.baselineUsage)
      ? mergeCumulativeUsage(lastSeen, input.baselineUsage!)
      : lastSeen;
    const state: TurnStartState = {
      turnId: input.turnId ?? null,
      startedAtMs,
      baselineUsage: baseline,
    };
    const key = `${input.agentId}:${input.turnId ?? "__active__"}`;
    this.turnStarts.set(key, state);
    this.turnStarts.set(`${input.agentId}:__active__`, state);
  }

  recordTurnEnd(input: RecordTurnEndInput): void {
    let finishedDate: Date;
    if (input.finishedAt instanceof Date) {
      finishedDate = input.finishedAt;
    } else if (typeof input.finishedAt === "string") {
      finishedDate = new Date(input.finishedAt);
    } else {
      finishedDate = new Date();
    }
    const finishedMs = Number.isNaN(finishedDate.getTime()) ? Date.now() : finishedDate.getTime();
    const timestampIso = new Date(finishedMs).toISOString();
    const dateStr = formatLocalDate(finishedMs);

    const turnKey = input.turnId
      ? `${input.agentId}:${input.turnId}`
      : `${input.agentId}:anon:${timestampIso}:${++this.anonTurnSeq}`;
    if (input.turnId) {
      this.rememberSettledTurnKey(turnKey);
    }

    const exactStartKey = `${input.agentId}:${input.turnId ?? "__active__"}`;
    const fallbackStartKey = `${input.agentId}:__active__`;
    const exactEntry = this.turnStarts.get(exactStartKey);
    const fallbackEntry = this.turnStarts.get(fallbackStartKey);
    const startEntry =
      exactEntry ??
      (fallbackEntry &&
      (!input.turnId || !fallbackEntry.turnId || fallbackEntry.turnId === input.turnId)
        ? fallbackEntry
        : undefined);
    this.turnStarts.delete(exactStartKey);
    if (!fallbackEntry || !input.turnId || fallbackEntry.turnId === input.turnId) {
      this.turnStarts.delete(fallbackStartKey);
    }

    const hasExplicitDurationMs =
      typeof input.durationMs === "number" &&
      Number.isFinite(input.durationMs) &&
      input.durationMs >= 0;
    const explicitStartMs =
      typeof input.startedAtMs === "number" &&
      Number.isFinite(input.startedAtMs) &&
      input.startedAtMs >= 0
        ? input.startedAtMs
        : undefined;
    const startMs = explicitStartMs ?? startEntry?.startedAtMs ?? finishedMs;
    const durationMs = hasExplicitDurationMs
      ? Math.round(input.durationMs!)
      : Math.max(0, Math.round(finishedMs - startMs));

    const prevLastSeen = this.lastSeenUsageByAgent.get(input.agentId);
    const baselineUsage = startEntry?.baselineUsage ?? prevLastSeen;
    const delta = computeUsageDelta(baselineUsage, input.currentUsage);

    if (hasUsageCounters(input.currentUsage)) {
      const mergeBase = hasUsageCounters(prevLastSeen) ? prevLastSeen : baselineUsage;
      this.lastSeenUsageByAgent.set(
        input.agentId,
        mergeCumulativeUsage(mergeBase, input.currentUsage!),
      );
    }

    const ownerId = input.owner?.id || "unclaimed";
    const ownerName = input.owner?.name || "Unclaimed";
    const ownerEmail = input.owner?.email || "";
    const ownerKind = input.owner?.kind || "unclaimed";

    const provider = input.provider?.trim() || "unknown";
    const modelForRollup = input.model?.trim() || "unknown";
    const modelNullable = input.model?.trim() || null;
    const outcome = input.outcome?.trim() || "completed";
    const promptPreview = sanitizePromptPreview(input.promptPreview, 100);
    const resultSummary = sanitizeTextPreview(input.resultSummary, 240, { stripMarkdown: true });
    const changedFilesJson = input.changedFiles
      ? JSON.stringify({
          files: input.changedFiles.files.slice(0, 8),
          totalFiles: toNonNegInt(input.changedFiles.totalFiles),
          editCount: toNonNegInt(input.changedFiles.editCount),
          shellCount: toNonNegInt(input.changedFiles.shellCount),
        })
      : null;
    const toolCallCount = toNonNegInt(input.toolCallCount ?? 0);
    const prUrl =
      typeof input.prUrl === "string" && input.prUrl.trim()
        ? redactSecrets(input.prUrl.trim())
        : null;
    const stopKind = normalizeStopKind(input.stopKind, outcome);
    const asksUser = input.asksUser ? 1 : 0;
    const nudgeKind = normalizeNudgeKind(input.nudgeKind);
    const nudgeQuote = sanitizeTextPreview(input.nudgeQuote, 120, { stripMarkdown: true });
    const quotaResetAt =
      typeof input.quotaResetAt === "string" && input.quotaResetAt.trim()
        ? input.quotaResetAt.trim()
        : null;
    const dispatchId =
      typeof input.dispatchId === "string" && input.dispatchId.trim()
        ? input.dispatchId.trim()
        : null;

    const policy = this.getEffectiveRetentionPolicy({
      referenceNowMs: input.referenceNowMs ?? Math.max(Date.now(), finishedMs),
      hubBindingState: input.hubBindingState,
      retentionDays: input.retentionDays,
      hubRetentionDays: input.hubRetentionDays,
      requireHubAckBeforePrune: input.requireHubAckBeforePrune,
      requireHubAckStreams: input.requireHubAckStreams,
    });
    const cutoffDate = policy.cutoffDate;
    const receiptCutoffIso = policy.cutoffIso;

    const isCompleted = outcome === "completed" ? 1 : 0;
    const isFailed = outcome === "failed" ? 1 : 0;

    let effectiveCostUsd = delta.costUsd;
    let costSource: "reported" | "models_dev" | "override" | "none" =
      delta.costUsd > 0 ? "reported" : "none";
    if (
      effectiveCostUsd === 0 &&
      (delta.inputTokens > 0 || delta.outputTokens > 0) &&
      this.estimateTurnCost
    ) {
      const est = this.estimateTurnCost({
        provider,
        model: modelNullable,
        inputTokens: delta.inputTokens,
        cachedInputTokens: delta.cachedInputTokens,
        outputTokens: delta.outputTokens,
      });
      if (est && est.costUsd > 0) {
        effectiveCostUsd = est.costUsd;
        costSource = est.costSource;
      }
    }

    const insertTurnStmt = this.stmt(`
      INSERT OR IGNORE INTO turn_events (
        turn_key, turn_id, timestamp, date,
        owner_id, owner_name, owner_email, owner_kind,
        workspace_id, branch, agent_id, provider, model,
        duration_ms, input_tokens, cached_input_tokens, output_tokens, cost_usd, cost_source,
        outcome, prompt_preview,
        result_summary, changed_files_json, tool_call_count, pr_url,
        stop_kind, asks_user, nudge_kind, nudge_quote, quota_reset_at, dispatch_id
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
    `);

    const upsertRollupStmt = this.stmt(`
      INSERT INTO daily_rollups (
        date, owner_id, owner_name, owner_email, owner_kind,
        provider, model,
        turns, completed_turns, failed_turns,
        input_tokens, cached_input_tokens, output_tokens, cost_usd, duration_ms
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?,
        1, ?, ?,
        ?, ?, ?, ?, ?
      )
      ON CONFLICT(date, owner_id, provider, model) DO UPDATE SET
        owner_name = excluded.owner_name,
        owner_email = CASE WHEN excluded.owner_email != '' THEN excluded.owner_email ELSE daily_rollups.owner_email END,
        owner_kind = excluded.owner_kind,
        turns = daily_rollups.turns + 1,
        completed_turns = daily_rollups.completed_turns + excluded.completed_turns,
        failed_turns = daily_rollups.failed_turns + excluded.failed_turns,
        input_tokens = daily_rollups.input_tokens + excluded.input_tokens,
        cached_input_tokens = daily_rollups.cached_input_tokens + excluded.cached_input_tokens,
        output_tokens = daily_rollups.output_tokens + excluded.output_tokens,
        cost_usd = ROUND(daily_rollups.cost_usd + excluded.cost_usd, 8),
        duration_ms = daily_rollups.duration_ms + excluded.duration_ms
    `);

    const shouldPruneTurns =
      this.turnWritesSincePrune === 0 ||
      this.turnWritesSincePrune >= PRUNE_EVERY_N_WRITES ||
      cutoffDate !== this.lastTurnPruneCutoffDate;
    const shouldPruneAux =
      shouldPruneTurns &&
      (this.lastAuxPruneCutoffDate === null ||
        cutoffDate !== this.lastAuxPruneCutoffDate ||
        this.turnWritesSincePrune >= PRUNE_EVERY_N_WRITES);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = insertTurnStmt.run(
        turnKey,
        input.turnId ?? null,
        timestampIso,
        dateStr,
        ownerId,
        ownerName,
        ownerEmail,
        ownerKind,
        input.workspaceId ?? null,
        input.branch ?? null,
        input.agentId,
        provider,
        modelNullable,
        durationMs,
        delta.inputTokens,
        delta.cachedInputTokens,
        delta.outputTokens,
        effectiveCostUsd,
        costSource,
        outcome,
        promptPreview,
        resultSummary,
        changedFilesJson,
        toolCallCount,
        prUrl,
        stopKind,
        asksUser,
        nudgeKind,
        nudgeQuote,
        quotaResetAt,
        dispatchId,
      );

      if (Number(res.changes) > 0) {
        upsertRollupStmt.run(
          dateStr,
          ownerId,
          ownerName,
          ownerEmail,
          ownerKind,
          provider,
          modelForRollup,
          isCompleted,
          isFailed,
          delta.inputTokens,
          delta.cachedInputTokens,
          delta.outputTokens,
          effectiveCostUsd,
          durationMs,
        );
      }

      if (shouldPruneTurns) {
        this.pruneTurnEvents(cutoffDate, policy.requireHubAckStreams.turnEvents);
        this.stmt(`DELETE FROM member_read_receipts WHERE updated_at < ?`).run(receiptCutoffIso);
        this.lastTurnPruneCutoffDate = cutoffDate;
        this.turnWritesSincePrune = 1;
        if (shouldPruneAux) {
          this.pruneAuxiliaryRetentionTables(cutoffDate, receiptCutoffIso);
          this.lastAuxPruneCutoffDate = cutoffDate;
        }
      } else {
        this.turnWritesSincePrune += 1;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  private queryRollupRows(filter: {
    fromDate?: string;
    toDate?: string;
    memberId?: string;
  }): RollupRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.fromDate) {
      clauses.push("date >= ?");
      params.push(filter.fromDate);
    }
    if (filter.toDate) {
      clauses.push("date <= ?");
      params.push(filter.toDate);
    }
    if (filter.memberId) {
      clauses.push("owner_id = ?");
      params.push(filter.memberId);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const stmt = this.stmt(`
      SELECT
        date, owner_id, owner_name, owner_email, owner_kind,
        provider, model,
        turns, completed_turns, failed_turns,
        input_tokens, cached_input_tokens, output_tokens, cost_usd, duration_ms
      FROM daily_rollups
      ${whereSql}
      ORDER BY date ASC, owner_id ASC, provider ASC, model ASC
    `);
    return stmt.all(...params) as unknown as RollupRow[];
  }

  private buildTurnEventsWhereClause(filter: {
    fromDate?: string;
    toDate?: string;
    fromTimestamp?: string;
    toTimestamp?: string;
    memberId?: string;
    workspaceId?: string;
    provider?: string;
    model?: string;
    stopKind?: TurnStopKind;
    searchQuery?: string;
  }): { whereSql: string; params: Array<string | number>; usesTurnLevelFilter: boolean } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.fromTimestamp) {
      clauses.push("timestamp >= ?");
      params.push(filter.fromTimestamp);
    } else if (filter.fromDate) {
      clauses.push("date >= ?");
      params.push(filter.fromDate);
    }

    if (filter.toTimestamp) {
      clauses.push("timestamp <= ?");
      params.push(filter.toTimestamp);
    } else if (filter.toDate) {
      clauses.push("date <= ?");
      params.push(filter.toDate);
    }

    if (filter.memberId) {
      clauses.push("owner_id = ?");
      params.push(filter.memberId);
    }
    if (filter.workspaceId) {
      if (filter.workspaceId === UNASSIGNED_WORKSPACE_ID) {
        clauses.push("(workspace_id IS NULL OR TRIM(workspace_id) = '')");
      } else {
        clauses.push("workspace_id = ?");
        params.push(filter.workspaceId);
      }
    }
    if (filter.provider) {
      clauses.push("provider = ?");
      params.push(filter.provider);
    }
    if (filter.model) {
      clauses.push("COALESCE(model, 'unknown') = ?");
      params.push(filter.model);
    }
    if (filter.stopKind) {
      clauses.push("stop_kind = ?");
      params.push(filter.stopKind);
    }
    const q = filter.searchQuery?.trim();
    if (q) {
      const escaped = q.replace(/[\\%_]/g, "\\$&");
      const pattern = `%${escaped}%`;
      clauses.push(
        `(COALESCE(prompt_preview, '') LIKE ? ESCAPE '\\' OR COALESCE(result_summary, '') LIKE ? ESCAPE '\\' OR COALESCE(branch, '') LIKE ? ESCAPE '\\' OR COALESCE(changed_files_json, '') LIKE ? ESCAPE '\\' OR COALESCE(pr_url, '') LIKE ? ESCAPE '\\' OR COALESCE(workspace_id, '') LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const usesTurnLevelFilter = Boolean(
      filter.fromTimestamp ||
      filter.toTimestamp ||
      filter.workspaceId ||
      filter.provider ||
      filter.model ||
      filter.stopKind ||
      q,
    );

    return {
      whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
      params,
      usesTurnLevelFilter,
    };
  }

  private queryTurnRowsMatching(
    filter: Parameters<UsageLedger["buildTurnEventsWhereClause"]>[0],
    options?: { limit?: number; offset?: number; orderAsc?: boolean },
  ): TurnEventRow[] {
    const { whereSql, params } = this.buildTurnEventsWhereClause(filter);
    const dir = options?.orderAsc ? "ASC" : "DESC";
    const limitSql = options?.limit !== undefined ? "LIMIT ?" : "";
    const offsetSql = options?.offset !== undefined && options.offset > 0 ? "OFFSET ?" : "";
    const queryParams = [...params];
    if (options?.limit !== undefined) {
      queryParams.push(Math.max(1, Math.min(MAX_EXPORT_ROWS, options.limit)));
    }
    if (options?.offset !== undefined && options.offset > 0) {
      queryParams.push(Math.max(0, options.offset));
    }

    const stmt = this.stmt(`
      SELECT
        turn_id, timestamp, date, owner_id, owner_name, owner_email, owner_kind,
        workspace_id, branch, agent_id, provider, model,
        duration_ms, input_tokens, cached_input_tokens, output_tokens, cost_usd,
        outcome, prompt_preview,
        result_summary, changed_files_json, tool_call_count, pr_url,
        stop_kind, asks_user, nudge_kind, nudge_quote, quota_reset_at
      FROM turn_events
      ${whereSql}
      ORDER BY timestamp ${dir}, id ${dir}
      ${limitSql}
      ${offsetSql}
    `);
    return stmt.all(...queryParams) as unknown as TurnEventRow[];
  }

  private countTurnRowsMatching(
    filter: Parameters<UsageLedger["buildTurnEventsWhereClause"]>[0],
  ): number {
    const { whereSql, params } = this.buildTurnEventsWhereClause(filter);
    const row = this.stmt(`SELECT COUNT(*) AS cnt FROM turn_events ${whereSql}`).get(...params) as
      | { cnt?: number | null }
      | undefined;
    return toNonNegInt(Number(row?.cnt) || 0);
  }

  /**
   * Exact-only turn usage lookup for joining `bot_dispatches` rows.
   * Matches by `dispatch_id` or exact `(agent_id, turn_id)` — never by time window.
   */
  lookupTurnEventsForDispatches(input: {
    dispatchIds?: readonly string[];
    agentTurns?: ReadonlyArray<{ agentId: string; turnId: string }>;
  }): {
    byDispatchId: Map<string, DispatchTurnUsageRow[]>;
    byAgentTurn: Map<string, DispatchTurnUsageRow[]>;
  } {
    const byDispatchId = new Map<string, DispatchTurnUsageRow[]>();
    const byAgentTurn = new Map<string, DispatchTurnUsageRow[]>();
    const mapRow = (row: Record<string, unknown>): DispatchTurnUsageRow => {
      const outcome = String(row.outcome ?? "completed");
      return {
        dispatchId:
          typeof row.dispatch_id === "string" && row.dispatch_id.trim()
            ? row.dispatch_id.trim()
            : null,
        agentId: String(row.agent_id ?? ""),
        turnId: typeof row.turn_id === "string" && row.turn_id.trim() ? row.turn_id.trim() : null,
        provider: String(row.provider ?? "unknown"),
        model: typeof row.model === "string" && row.model.trim() ? row.model.trim() : null,
        durationMs: toNonNegInt(Number(row.duration_ms) || 0),
        inputTokens: toNonNegInt(Number(row.input_tokens) || 0),
        cachedInputTokens: toNonNegInt(Number(row.cached_input_tokens) || 0),
        outputTokens: toNonNegInt(Number(row.output_tokens) || 0),
        costUsd: toNonNegFloat(Number(row.cost_usd) || 0),
        toolCallCount: toNonNegInt(Number(row.tool_call_count) || 0),
        outcome,
        stopKind: normalizeStopKind(row.stop_kind as string | null | undefined, outcome),
        asksUser: Number(row.asks_user ?? 0) === 1,
        timestamp: String(row.timestamp ?? ""),
      };
    };

    const cleanDispatchIds = Array.from(
      new Set((input.dispatchIds ?? []).map((id) => id.trim()).filter(Boolean)),
    );
    const CHUNK = 200;
    for (let i = 0; i < cleanDispatchIds.length; i += CHUNK) {
      const slice = cleanDispatchIds.slice(i, i + CHUNK);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT dispatch_id, agent_id, turn_id, provider, model, duration_ms,
                  input_tokens, cached_input_tokens, output_tokens, cost_usd,
                  tool_call_count, outcome, stop_kind, asks_user, timestamp
           FROM turn_events
           WHERE dispatch_id IN (${placeholders})
           ORDER BY timestamp ASC, id ASC`,
        )
        .all(...slice) as Record<string, unknown>[];
      for (const raw of rows) {
        const mapped = mapRow(raw);
        if (!mapped.dispatchId) continue;
        const bucket = byDispatchId.get(mapped.dispatchId);
        if (bucket) {
          bucket.push(mapped);
        } else {
          byDispatchId.set(mapped.dispatchId, [mapped]);
        }
      }
    }

    const pairMap = new Map<string, { agentId: string; turnId: string }>();
    for (const pair of input.agentTurns ?? []) {
      const agentId = pair.agentId.trim();
      const turnId = pair.turnId.trim();
      if (!agentId || !turnId) continue;
      pairMap.set(`${agentId}\0${turnId}`, { agentId, turnId });
    }
    const pairs = Array.from(pairMap.values());
    const PAIR_CHUNK = 100;
    for (let i = 0; i < pairs.length; i += PAIR_CHUNK) {
      const slice = pairs.slice(i, i + PAIR_CHUNK);
      const predicates = slice.map(() => "(agent_id = ? AND turn_id = ?)").join(" OR ");
      const params: string[] = [];
      for (const pair of slice) {
        params.push(pair.agentId, pair.turnId);
      }
      const rows = this.db
        .prepare(
          `SELECT dispatch_id, agent_id, turn_id, provider, model, duration_ms,
                  input_tokens, cached_input_tokens, output_tokens, cost_usd,
                  tool_call_count, outcome, stop_kind, asks_user, timestamp
           FROM turn_events
           WHERE ${predicates}
           ORDER BY timestamp ASC, id ASC`,
        )
        .all(...params) as Record<string, unknown>[];
      for (const raw of rows) {
        const mapped = mapRow(raw);
        if (!mapped.agentId || !mapped.turnId) continue;
        const key = `${mapped.agentId}\0${mapped.turnId}`;
        const bucket = byAgentTurn.get(key);
        if (bucket) {
          bucket.push(mapped);
        } else {
          byAgentTurn.set(key, [mapped]);
        }
      }
    }

    return { byDispatchId, byAgentTurn };
  }

  private formatUtcOffsetModifier(utcOffsetMinutes?: number): string | null {
    if (typeof utcOffsetMinutes === "number" && Number.isFinite(utcOffsetMinutes)) {
      const clamped = Math.max(-840, Math.min(840, Math.trunc(utcOffsetMinutes)));
      return `${clamped >= 0 ? "+" : "-"}${Math.abs(clamped)} minutes`;
    }
    return null;
  }

  private queryTurnRollupsAggregated(
    filter: Parameters<UsageLedger["buildTurnEventsWhereClause"]>[0],
    utcOffsetMinutes?: number,
  ): RollupRow[] {
    const { whereSql, params } = this.buildTurnEventsWhereClause(filter);
    const modifier = this.formatUtcOffsetModifier(utcOffsetMinutes);
    if (modifier !== null) {
      return this.stmt(
        `
          SELECT
            COALESCE(strftime('%Y-%m-%d', timestamp, ?), date) AS date,
            owner_id,
            MAX(owner_name) AS owner_name,
            MAX(owner_email) AS owner_email,
            MAX(owner_kind) AS owner_kind,
            COALESCE(NULLIF(provider, ''), 'unknown') AS provider,
            COALESCE(NULLIF(TRIM(model), ''), 'unknown') AS model,
            COUNT(*) AS turns,
            SUM(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) AS completed_turns,
            SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed_turns,
            SUM(input_tokens) AS input_tokens,
            SUM(cached_input_tokens) AS cached_input_tokens,
            SUM(output_tokens) AS output_tokens,
            SUM(cost_usd) AS cost_usd,
            SUM(duration_ms) AS duration_ms
          FROM turn_events
          ${whereSql}
          GROUP BY COALESCE(strftime('%Y-%m-%d', timestamp, ?), date), owner_id, COALESCE(NULLIF(provider, ''), 'unknown'), COALESCE(NULLIF(TRIM(model), ''), 'unknown')
          ORDER BY date ASC, owner_id ASC, provider ASC, model ASC
        `,
      ).all(modifier, ...params, modifier) as unknown as RollupRow[];
    }
    return this.stmt(
      `
        SELECT
          date,
          owner_id,
          MAX(owner_name) AS owner_name,
          MAX(owner_email) AS owner_email,
          MAX(owner_kind) AS owner_kind,
          COALESCE(NULLIF(provider, ''), 'unknown') AS provider,
          COALESCE(NULLIF(TRIM(model), ''), 'unknown') AS model,
          COUNT(*) AS turns,
          SUM(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) AS completed_turns,
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed_turns,
          SUM(input_tokens) AS input_tokens,
          SUM(cached_input_tokens) AS cached_input_tokens,
          SUM(output_tokens) AS output_tokens,
          SUM(cost_usd) AS cost_usd,
          SUM(duration_ms) AS duration_ms
        FROM turn_events
        ${whereSql}
        GROUP BY date, owner_id, COALESCE(NULLIF(provider, ''), 'unknown'), COALESCE(NULLIF(TRIM(model), ''), 'unknown')
        ORDER BY date ASC, owner_id ASC, provider ASC, model ASC
      `,
    ).all(...params) as unknown as RollupRow[];
  }

  private queryEfficiencySummarySql(
    filter: Parameters<UsageLedger["buildTurnEventsWhereClause"]>[0],
  ): UsageEfficiencySummary {
    const { whereSql, params } = this.buildTurnEventsWhereClause(filter);
    const row = this.stmt(
      `
        SELECT
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed_turns,
          SUM(CASE WHEN outcome = 'failed' THEN cost_usd ELSE 0 END) AS failed_cost_usd,
          SUM(CASE WHEN outcome = 'canceled' THEN 1 ELSE 0 END) AS canceled_turns,
          SUM(input_tokens) AS input_tokens,
          SUM(cached_input_tokens) AS cached_input_tokens,
          SUM(CASE WHEN ${HAS_FILE_CHANGE_SQL} = 0 AND (cost_usd >= 0.05 OR input_tokens + output_tokens >= 10000) THEN 1 ELSE 0 END) AS zero_change_high_cost_turns,
          SUM(CASE WHEN ${HAS_FILE_CHANGE_SQL} = 0 AND (cost_usd >= 0.05 OR input_tokens + output_tokens >= 10000) THEN cost_usd ELSE 0 END) AS zero_change_cost_usd
        FROM turn_events
        ${whereSql}
      `,
    ).get(...params) as
      | {
          failed_turns?: number | null;
          failed_cost_usd?: number | null;
          canceled_turns?: number | null;
          input_tokens?: number | null;
          cached_input_tokens?: number | null;
          zero_change_high_cost_turns?: number | null;
          zero_change_cost_usd?: number | null;
        }
      | undefined;

    const effInputTokens = Number(row?.input_tokens) || 0;
    const effCachedTokens = Number(row?.cached_input_tokens) || 0;
    const cacheDenominator = effInputTokens + effCachedTokens;
    return {
      failedCostUsd: roundUsd(Number(row?.failed_cost_usd) || 0),
      failedTurns: Number(row?.failed_turns) || 0,
      canceledTurns: Number(row?.canceled_turns) || 0,
      zeroChangeHighCostTurns: Number(row?.zero_change_high_cost_turns) || 0,
      zeroChangeCostUsd: roundUsd(Number(row?.zero_change_cost_usd) || 0),
      cacheEligibleInputTokens: cacheDenominator,
      cachedInputTokens: effCachedTokens,
      cacheHitRatePct:
        cacheDenominator > 0 ? Math.round((effCachedTokens / cacheDenominator) * 1000) / 10 : 0,
    };
  }

  private queryWorkspaceBreakdownSql(
    filter: Parameters<UsageLedger["buildTurnEventsWhereClause"]>[0],
  ): WorkspaceUsageDetail[] {
    const { whereSql, params } = this.buildTurnEventsWhereClause(filter);
    const rows = this.stmt(
      `
        SELECT
          COALESCE(NULLIF(TRIM(workspace_id), ''), '${UNASSIGNED_WORKSPACE_ID}') AS workspace_id,
          MIN(CASE WHEN branch IS NOT NULL AND TRIM(branch) != '' THEN printf('%012d:%s', id, branch) END) AS first_branch_tagged,
          MIN(printf('%012d:%s', id, owner_id)) AS first_owner_id_tagged,
          MIN(printf('%012d:%s', id, owner_name)) AS first_owner_name_tagged,
          COUNT(*) AS turns,
          SUM(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) AS completed_turns,
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed_turns,
          SUM(input_tokens) AS input_tokens,
          SUM(cached_input_tokens) AS cached_input_tokens,
          SUM(output_tokens) AS output_tokens,
          SUM(cost_usd) AS cost_usd,
          SUM(duration_ms) AS duration_ms,
          SUM(CASE WHEN ${HAS_FILE_CHANGE_SQL} = 0 THEN 1 ELSE 0 END) AS zero_change_turns
        FROM turn_events
        ${whereSql}
        GROUP BY COALESCE(NULLIF(TRIM(workspace_id), ''), '${UNASSIGNED_WORKSPACE_ID}')
      `,
    ).all(...params) as Array<{
      workspace_id: string;
      first_branch_tagged: string | null;
      first_owner_id_tagged: string | null;
      first_owner_name_tagged: string | null;
      turns: number;
      completed_turns: number;
      failed_turns: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      cost_usd: number;
      duration_ms: number;
      zero_change_turns: number;
    }>;

    const stripTag = (tagged: string | null): string | null => {
      if (!tagged) return null;
      const colon = tagged.indexOf(":");
      return colon >= 0 ? tagged.slice(colon + 1) : tagged;
    };

    return rows
      .map((r) => ({
        workspaceId: r.workspace_id,
        branch: stripTag(r.first_branch_tagged),
        ownerId: stripTag(r.first_owner_id_tagged) ?? "",
        ownerName: stripTag(r.first_owner_name_tagged) ?? "",
        turns: Number(r.turns) || 0,
        completedTurns: Number(r.completed_turns) || 0,
        failedTurns: Number(r.failed_turns) || 0,
        inputTokens: Number(r.input_tokens) || 0,
        cachedInputTokens: Number(r.cached_input_tokens) || 0,
        outputTokens: Number(r.output_tokens) || 0,
        totalCostUsd: roundUsd(Number(r.cost_usd) || 0),
        durationMs: Number(r.duration_ms) || 0,
        zeroChangeTurns: Number(r.zero_change_turns) || 0,
      }))
      .sort(
        (a, b) =>
          b.totalCostUsd - a.totalCostUsd ||
          b.turns - a.turns ||
          a.workspaceId.localeCompare(b.workspaceId),
      );
  }

  private queryModelBreakdownSql(
    filter: Parameters<UsageLedger["buildTurnEventsWhereClause"]>[0],
  ): ModelUsageDetail[] {
    const { whereSql, params } = this.buildTurnEventsWhereClause(filter);
    const rows = this.stmt(
      `
        SELECT
          COALESCE(NULLIF(provider, ''), 'unknown') AS provider,
          COALESCE(NULLIF(TRIM(model), ''), 'unknown') AS model,
          COUNT(*) AS turns,
          SUM(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) AS completed_turns,
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed_turns,
          SUM(input_tokens) AS input_tokens,
          SUM(cached_input_tokens) AS cached_input_tokens,
          SUM(output_tokens) AS output_tokens,
          SUM(cost_usd) AS cost_usd,
          SUM(duration_ms) AS duration_ms
        FROM turn_events
        ${whereSql}
        GROUP BY COALESCE(NULLIF(provider, ''), 'unknown'), COALESCE(NULLIF(TRIM(model), ''), 'unknown')
      `,
    ).all(...params) as Array<{
      provider: string;
      model: string;
      turns: number;
      completed_turns: number;
      failed_turns: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      cost_usd: number;
      duration_ms: number;
    }>;

    return rows
      .map((r) => ({
        provider: r.provider,
        model: r.model,
        turns: Number(r.turns) || 0,
        completedTurns: Number(r.completed_turns) || 0,
        failedTurns: Number(r.failed_turns) || 0,
        inputTokens: Number(r.input_tokens) || 0,
        cachedInputTokens: Number(r.cached_input_tokens) || 0,
        outputTokens: Number(r.output_tokens) || 0,
        totalCostUsd: roundUsd(Number(r.cost_usd) || 0),
        durationMs: Number(r.duration_ms) || 0,
      }))
      .sort(
        (a, b) =>
          b.totalCostUsd - a.totalCostUsd || b.turns - a.turns || a.model.localeCompare(b.model),
      );
  }

  private queryHourlySeriesSql(
    filter: Parameters<UsageLedger["buildTurnEventsWhereClause"]>[0],
    utcOffsetMinutes?: number,
  ): HourlyUsagePoint[] {
    const { whereSql, params } = this.buildTurnEventsWhereClause(filter);
    const modifier = this.formatUtcOffsetModifier(utcOffsetMinutes) ?? "localtime";
    const rows = this.stmt(
      `
        SELECT
          COALESCE(CAST(strftime('%H', timestamp, ?) AS INTEGER), 0) AS hour,
          COUNT(*) AS turns,
          SUM(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) AS completed_turns,
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed_turns,
          SUM(input_tokens) AS input_tokens,
          SUM(cached_input_tokens) AS cached_input_tokens,
          SUM(output_tokens) AS output_tokens,
          SUM(cost_usd) AS cost_usd,
          SUM(duration_ms) AS duration_ms
        FROM turn_events
        ${whereSql}
        GROUP BY COALESCE(CAST(strftime('%H', timestamp, ?) AS INTEGER), 0)
      `,
    ).all(modifier, ...params, modifier) as Array<{
      hour: number;
      turns: number;
      completed_turns: number;
      failed_turns: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      cost_usd: number;
      duration_ms: number;
    }>;

    const buckets: HourlyUsagePoint[] = Array.from({ length: 24 }, (_, hour) => ({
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

    for (const r of rows) {
      const h = Math.trunc(Number(r.hour));
      if (h >= 0 && h < 24) {
        buckets[h] = {
          hour: h,
          turns: Number(r.turns) || 0,
          completedTurns: Number(r.completed_turns) || 0,
          failedTurns: Number(r.failed_turns) || 0,
          inputTokens: Number(r.input_tokens) || 0,
          cachedInputTokens: Number(r.cached_input_tokens) || 0,
          outputTokens: Number(r.output_tokens) || 0,
          totalCostUsd: roundUsd(Number(r.cost_usd) || 0),
          durationMs: Number(r.duration_ms) || 0,
        };
      }
    }
    return buckets;
  }

  private shouldComputeHourlySeries(input: {
    fromDate?: string;
    toDate?: string;
    fromTimestamp?: string;
    toTimestamp?: string;
  }): boolean {
    if (input.fromTimestamp && input.toTimestamp) {
      const fromMs = parseIsoTimestampMs(input.fromTimestamp);
      const toMs = parseIsoTimestampMs(input.toTimestamp);
      if (fromMs !== null && toMs !== null && toMs >= fromMs) {
        return toMs - fromMs <= 36 * 60 * 60_000;
      }
    }
    if (input.fromDate && input.toDate && input.fromDate === input.toDate) {
      return true;
    }
    return false;
  }

  private async resolveRepoCommonDir(dir: string, now: number): Promise<string | null> {
    const cached = this.commonRepoDirCache.get(dir);
    if (cached) {
      if (cached.expiresAt > now) {
        this.commonRepoDirCache.delete(dir);
        this.commonRepoDirCache.set(dir, cached);
        return cached.commonDir;
      }
      this.commonRepoDirCache.delete(dir);
    }
    let resolvedCommon: string | null = null;
    let shouldCache = true;
    try {
      if (fs.existsSync(dir)) {
        const commonOut = await execFileAsync("git", ["rev-parse", "--git-common-dir"], {
          cwd: dir,
          timeout: 1_500,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
        const rawCommon = commonOut.stdout.trim();
        if (rawCommon) {
          try {
            resolvedCommon = fs.realpathSync(path.resolve(dir, rawCommon));
          } catch {
            resolvedCommon = path.resolve(dir, rawCommon);
          }
        }
      }
    } catch (err) {
      resolvedCommon = null;
      const execErr = err as { killed?: boolean; signal?: string | null; code?: unknown } | null;
      if (execErr?.killed || execErr?.signal || execErr?.code === "ETIMEDOUT") {
        shouldCache = false;
      }
    }
    if (shouldCache) {
      const writeNow = Date.now();
      if (this.commonRepoDirCache.size >= MAX_COMMON_DIR_CACHE_SIZE) {
        for (const [k, v] of this.commonRepoDirCache) {
          if (v.expiresAt <= writeNow) {
            this.commonRepoDirCache.delete(k);
          }
        }
        while (this.commonRepoDirCache.size >= MAX_COMMON_DIR_CACHE_SIZE) {
          const oldest = this.commonRepoDirCache.keys().next().value;
          if (oldest === undefined) break;
          this.commonRepoDirCache.delete(oldest);
        }
      }
      this.commonRepoDirCache.set(dir, {
        expiresAt: writeNow + COMMON_DIR_CACHE_TTL_MS,
        commonDir: resolvedCommon,
      });
    }
    return resolvedCommon;
  }

  private async countCommitsByEmail(filter: {
    fromDate?: string;
    toDate?: string;
    fromTimestamp?: string;
    toTimestamp?: string;
  }): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (this.knownRepoDirs.size === 0) {
      return counts;
    }

    const fromMs = filter.fromTimestamp ? parseIsoTimestampMs(filter.fromTimestamp) : null;
    const toMs = filter.toTimestamp ? parseIsoTimestampMs(filter.toTimestamp) : null;
    const useTsWindow = fromMs !== null || toMs !== null;
    const now = Date.now();

    const dirs = Array.from(this.knownRepoDirs);
    const resolvedDirs = await mapWithConcurrency(dirs, GIT_CONCURRENCY_LIMIT, async (dir) => ({
      dir,
      commonDir: await this.resolveRepoCommonDir(dir, now),
    }));

    const uniqueRepos = new Map<string, string>();
    for (const item of resolvedDirs) {
      if (item.commonDir && !uniqueRepos.has(item.commonDir)) {
        uniqueRepos.set(item.commonDir, item.dir);
      }
    }

    const repoEntriesList = await mapWithConcurrency(
      Array.from(uniqueRepos.entries()),
      GIT_CONCURRENCY_LIMIT,
      async ([resolvedCommon, dir]) => {
        try {
          const cacheKey = `${resolvedCommon}::${filter.fromTimestamp ?? filter.fromDate ?? ""}::${filter.toTimestamp ?? filter.toDate ?? ""}`;
          const cached = this.getCachedCommits(cacheKey, now);
          if (cached) {
            return cached;
          }
          const gitArgs = ["log", "--all", "--format=%ae%x09%aI"];
          if (filter.fromTimestamp) {
            gitArgs.push(`--since=${filter.fromTimestamp}`);
          } else if (filter.fromDate) {
            gitArgs.push(`--since=${filter.fromDate} 00:00:00`);
          }
          if (filter.toTimestamp) {
            gitArgs.push(`--until=${filter.toTimestamp}`);
          } else if (filter.toDate) {
            gitArgs.push(`--until=${filter.toDate} 23:59:59`);
          }
          const logOut = await execFileAsync("git", gitArgs, {
            cwd: dir,
            timeout: 2_000,
            maxBuffer: 8 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          });
          const entries: Array<{ email: string; date: string; timestampMs: number }> = [];
          for (const line of logOut.stdout.split(/\r?\n/)) {
            if (!line) continue;
            const tab = line.indexOf("\t");
            if (tab <= 0) continue;
            const iso = line.slice(tab + 1).trim();
            const parsedMs = parseIsoTimestampMs(iso) ?? 0;
            entries.push({
              email: line.slice(0, tab).trim().toLowerCase(),
              date: iso.slice(0, 10),
              timestampMs: parsedMs,
            });
          }
          const cacheWriteNow = Date.now();
          this.setCachedCommits(
            cacheKey,
            cacheWriteNow + COMMIT_CACHE_TTL_MS,
            entries,
            cacheWriteNow,
          );
          return entries;
        } catch {
          return [];
        }
      },
    );

    for (const entries of repoEntriesList) {
      for (const item of entries) {
        if (useTsWindow) {
          if (fromMs !== null && item.timestampMs < fromMs) continue;
          if (toMs !== null && item.timestampMs > toMs) continue;
        } else {
          if (filter.fromDate && item.date < filter.fromDate) continue;
          if (filter.toDate && item.date > filter.toDate) continue;
        }
        counts.set(item.email, (counts.get(item.email) ?? 0) + 1);
      }
    }

    return counts;
  }

  private mapTurnRowToRecord(t: TurnEventRow): RecentTurnRecord {
    return {
      turnId: t.turn_id ?? null,
      timestamp: t.timestamp,
      ownerId: t.owner_id,
      ownerName: t.owner_name,
      workspaceId: t.workspace_id ?? null,
      branch: t.branch ?? null,
      agentId: t.agent_id,
      provider: t.provider,
      model: t.model ?? null,
      durationMs: Number(t.duration_ms) || 0,
      inputTokens: Number(t.input_tokens) || 0,
      cachedInputTokens: Number(t.cached_input_tokens) || 0,
      outputTokens: Number(t.output_tokens) || 0,
      costUsd: roundUsd(Number(t.cost_usd) || 0),
      outcome: t.outcome,
      promptPreview: t.prompt_preview ?? null,
      resultSummary: t.result_summary ?? null,
      changedFiles: parseChangedFilesJson(t.changed_files_json),
      toolCallCount: toNonNegInt(Number(t.tool_call_count) || 0),
      prUrl: t.pr_url ?? null,
      stopKind: normalizeStopKind(t.stop_kind, t.outcome),
      asksUser: Number(t.asks_user) === 1,
      nudgeKind: normalizeNudgeKind(t.nudge_kind),
      nudgeQuote: t.nudge_quote ?? null,
      quotaResetAt: t.quota_reset_at ?? null,
    };
  }

  async queryUsage(
    input: TeamCollabUsageQueryInput,
    options?: { rosterMembers?: readonly TeamMemberProfile[] },
  ): Promise<TeamCollabUsageQueryOutput> {
    const turnFilter = {
      fromDate: input.fromDate,
      toDate: input.toDate,
      fromTimestamp: input.fromTimestamp,
      toTimestamp: input.toTimestamp,
      memberId: input.memberId,
      workspaceId: input.workspaceId,
      provider: input.provider,
      model: input.model,
      stopKind: input.stopKind,
      searchQuery: input.searchQuery,
    };
    const { usesTurnLevelFilter } = this.buildTurnEventsWhereClause(turnFilter);
    const limitTurns = Math.max(1, Math.min(500, input.limitTurns ?? 50));
    const offsetTurns = Math.max(0, input.offsetTurns ?? 0);

    const totalMatchingTurns = this.countTurnRowsMatching(turnFilter);
    const pagedTurnRows = this.queryTurnRowsMatching(turnFilter, {
      limit: limitTurns,
      offset: offsetTurns,
    });
    const hasMoreTurns = offsetTurns + pagedTurnRows.length < totalMatchingTurns;

    const commitCountsByEmail = await this.countCommitsByEmail({
      fromDate: input.fromDate,
      toDate: input.toDate,
      fromTimestamp: input.fromTimestamp,
      toTimestamp: input.toTimestamp,
    });

    const totals: UsageTotals = {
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

    const memberMap = new Map<
      string,
      MemberUsageSummary & { modelMap: Map<string, MemberModelUsage> }
    >();
    const dailyMap = new Map<string, DailyUsagePoint>();

    const accumulatePrimaryRow = (row: {
      date: string;
      ownerId: string;
      ownerName: string;
      ownerEmail: string;
      ownerKind: string;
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
    }) => {
      totals.turns += row.turns;
      totals.completedTurns += row.completedTurns;
      totals.failedTurns += row.failedTurns;
      totals.inputTokens += row.inputTokens;
      totals.cachedInputTokens += row.cachedInputTokens;
      totals.outputTokens += row.outputTokens;
      totals.totalCostUsd = roundUsd(totals.totalCostUsd + row.costUsd);
      totals.durationMs += row.durationMs;

      let memberEntry = memberMap.get(row.ownerId);
      if (!memberEntry) {
        const emailLower = (row.ownerEmail || "").trim().toLowerCase();
        const memberCommits = emailLower ? (commitCountsByEmail.get(emailLower) ?? 0) : 0;
        memberEntry = {
          ownerId: row.ownerId,
          ownerName: row.ownerName,
          ownerEmail: row.ownerEmail,
          kind: row.ownerKind,
          turns: 0,
          completedTurns: 0,
          failedTurns: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalCostUsd: 0,
          durationMs: 0,
          commitCount: memberCommits,
          models: [],
          modelMap: new Map(),
        };
        memberMap.set(row.ownerId, memberEntry);
      } else {
        memberEntry.ownerName = row.ownerName || memberEntry.ownerName;
        if (row.ownerEmail && !memberEntry.ownerEmail) {
          memberEntry.ownerEmail = row.ownerEmail;
          const emailLower = row.ownerEmail.trim().toLowerCase();
          memberEntry.commitCount = emailLower ? (commitCountsByEmail.get(emailLower) ?? 0) : 0;
        }
      }

      memberEntry.turns += row.turns;
      memberEntry.completedTurns += row.completedTurns;
      memberEntry.failedTurns += row.failedTurns;
      memberEntry.inputTokens += row.inputTokens;
      memberEntry.cachedInputTokens += row.cachedInputTokens;
      memberEntry.outputTokens += row.outputTokens;
      memberEntry.totalCostUsd = roundUsd(memberEntry.totalCostUsd + row.costUsd);
      memberEntry.durationMs += row.durationMs;

      const modelKey = `${row.provider}::${row.model}`;
      let modelEntry = memberEntry.modelMap.get(modelKey);
      if (!modelEntry) {
        modelEntry = {
          provider: row.provider,
          model: row.model,
          turns: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalCostUsd: 0,
        };
        memberEntry.modelMap.set(modelKey, modelEntry);
      }
      modelEntry.turns += row.turns;
      modelEntry.inputTokens += row.inputTokens;
      modelEntry.cachedInputTokens += row.cachedInputTokens;
      modelEntry.outputTokens += row.outputTokens;
      modelEntry.totalCostUsd = roundUsd(modelEntry.totalCostUsd + row.costUsd);

      const dailyKey = `${row.date}::${row.ownerId}`;
      let dailyEntry = dailyMap.get(dailyKey);
      if (!dailyEntry) {
        dailyEntry = {
          date: row.date,
          ownerId: row.ownerId,
          ownerName: row.ownerName,
          kind: row.ownerKind,
          turns: 0,
          completedTurns: 0,
          failedTurns: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalCostUsd: 0,
          durationMs: 0,
        };
        dailyMap.set(dailyKey, dailyEntry);
      }
      dailyEntry.turns += row.turns;
      dailyEntry.completedTurns += row.completedTurns;
      dailyEntry.failedTurns += row.failedTurns;
      dailyEntry.inputTokens += row.inputTokens;
      dailyEntry.cachedInputTokens += row.cachedInputTokens;
      dailyEntry.outputTokens += row.outputTokens;
      dailyEntry.totalCostUsd = roundUsd(dailyEntry.totalCostUsd + row.costUsd);
      dailyEntry.durationMs += row.durationMs;
    };

    const primaryRows = usesTurnLevelFilter
      ? this.queryTurnRollupsAggregated(turnFilter, input.utcOffsetMinutes)
      : this.queryRollupRows(input);
    for (const row of primaryRows) {
      accumulatePrimaryRow({
        date: row.date,
        ownerId: row.owner_id,
        ownerName: row.owner_name,
        ownerEmail: row.owner_email,
        ownerKind: row.owner_kind,
        provider: row.provider,
        model: row.model,
        turns: Number(row.turns) || 0,
        completedTurns: Number(row.completed_turns) || 0,
        failedTurns: Number(row.failed_turns) || 0,
        inputTokens: Number(row.input_tokens) || 0,
        cachedInputTokens: Number(row.cached_input_tokens) || 0,
        outputTokens: Number(row.output_tokens) || 0,
        costUsd: roundUsd(Number(row.cost_usd) || 0),
        durationMs: Number(row.duration_ms) || 0,
      });
    }

    // Backfill roster members who authored Git commits in the window even with 0 AI turns
    if (
      !input.workspaceId &&
      !input.provider &&
      !input.model &&
      !input.stopKind &&
      !input.searchQuery
    ) {
      const roster = options?.rosterMembers ?? this.getRosterMembers?.() ?? [];
      for (const member of roster) {
        if (input.memberId && member.id !== input.memberId) {
          continue;
        }
        const emailLower = member.email.trim().toLowerCase();
        if (!emailLower) continue;
        const memberCommits = commitCountsByEmail.get(emailLower) ?? 0;

        const existing = memberMap.get(member.id);
        if (existing) {
          if (!existing.ownerEmail) {
            existing.ownerEmail = member.email;
            existing.commitCount = memberCommits;
          }
        } else if (memberCommits > 0) {
          memberMap.set(member.id, {
            ownerId: member.id,
            ownerName: member.name,
            ownerEmail: member.email,
            kind: "member",
            turns: 0,
            completedTurns: 0,
            failedTurns: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0,
            durationMs: 0,
            commitCount: memberCommits,
            models: [],
            modelMap: new Map(),
          });
        }
      }
    }

    const byMember: MemberUsageSummary[] = Array.from(memberMap.values())
      .map(({ modelMap, ...summary }) => ({
        ...summary,
        models: Array.from(modelMap.values()).sort(
          (a, b) => b.totalCostUsd - a.totalCostUsd || b.turns - a.turns,
        ),
      }))
      .sort(
        (a, b) =>
          b.totalCostUsd - a.totalCostUsd ||
          b.turns - a.turns ||
          b.commitCount - a.commitCount ||
          a.ownerId.localeCompare(b.ownerId),
      );

    totals.commitCount = byMember.reduce((sum, m) => sum + m.commitCount, 0);

    const dailySeries = Array.from(dailyMap.values()).sort((a, b) =>
      a.date !== b.date ? a.date.localeCompare(b.date) : a.ownerId.localeCompare(b.ownerId),
    );

    // Secondary dimensions pushed down to SQLite GROUP BY: byWorkspace, byModel, efficiency, optional hourlySeries
    const byWorkspace = this.queryWorkspaceBreakdownSql(turnFilter);
    const byModel = this.queryModelBreakdownSql(turnFilter);
    const efficiency = this.queryEfficiencySummarySql(turnFilter);
    const hourlyBuckets = this.shouldComputeHourlySeries(input)
      ? this.queryHourlySeriesSql(turnFilter, input.utcOffsetMinutes)
      : undefined;

    const recentTurns: RecentTurnRecord[] = pagedTurnRows.map((t) => this.mapTurnRowToRecord(t));

    return {
      totals,
      byMember,
      dailySeries,
      recentTurns,
      byWorkspace,
      byModel,
      ...(hourlyBuckets ? { hourlySeries: hourlyBuckets } : {}),
      efficiency,
      hasMoreTurns,
      totalMatchingTurns,
    };
  }

  async exportUsage(input: TeamCollabUsageExportInput): Promise<TeamCollabUsageExportOutput> {
    const format = input.format ?? "csv";
    const scope = input.scope ?? "rollups";
    const limitRows = Math.max(1, Math.min(MAX_EXPORT_ROWS, input.limitRows ?? MAX_EXPORT_ROWS));
    const stamp = formatLocalDate(new Date());

    if (scope === "turns") {
      const turnFilter = {
        fromDate: input.fromDate,
        toDate: input.toDate,
        fromTimestamp: input.fromTimestamp,
        toTimestamp: input.toTimestamp,
        memberId: input.memberId,
        workspaceId: input.workspaceId,
        provider: input.provider,
        model: input.model,
        stopKind: input.stopKind,
        searchQuery: input.searchQuery,
      };
      const totalCount = this.countTurnRowsMatching(turnFilter);
      const turnRows = this.queryTurnRowsMatching(turnFilter, { limit: limitRows });
      const truncated = totalCount > turnRows.length;
      const records = turnRows.map((row) => this.mapTurnRowToRecord(row));

      if (format === "json") {
        const payload = {
          generatedAt: new Date().toISOString(),
          scope: "turns",
          truncated,
          totalMatchingRows: totalCount,
          filter: {
            fromDate: input.fromDate ?? null,
            toDate: input.toDate ?? null,
            fromTimestamp: input.fromTimestamp ?? null,
            toTimestamp: input.toTimestamp ?? null,
            memberId: input.memberId ?? null,
            workspaceId: input.workspaceId ?? null,
            provider: input.provider ?? null,
            model: input.model ?? null,
            stopKind: input.stopKind ?? null,
            searchQuery: input.searchQuery ?? null,
          },
          turns: records,
        };
        return {
          format: "json",
          filename: `team-collab-turns-${stamp}.json`,
          content: `${JSON.stringify(payload, null, 2)}\n`,
          rowCount: records.length,
          truncated,
        };
      }

      const headers = [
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
      for (const r of records) {
        lines.push(
          [
            escapeCsvCell(r.timestamp),
            escapeCsvCell(r.ownerId),
            escapeCsvCell(r.ownerName),
            escapeCsvCell(r.workspaceId ?? ""),
            escapeCsvCell(r.branch ?? ""),
            escapeCsvCell(r.agentId),
            escapeCsvCell(r.provider),
            escapeCsvCell(r.model ?? ""),
            escapeCsvCell(r.outcome),
            escapeCsvCell(r.stopKind ?? ""),
            escapeCsvCell(r.inputTokens),
            escapeCsvCell(r.cachedInputTokens),
            escapeCsvCell(r.outputTokens),
            escapeCsvCell(r.costUsd),
            escapeCsvCell(r.durationMs),
            escapeCsvCell(r.toolCallCount ?? 0),
            escapeCsvCell(r.prUrl ?? ""),
            escapeCsvCell(r.promptPreview ?? ""),
            escapeCsvCell(r.resultSummary ?? ""),
          ].join(","),
        );
      }
      return {
        format: "csv",
        filename: `team-collab-turns-${stamp}.csv`,
        content: `${lines.join("\n")}\n`,
        rowCount: records.length,
        truncated,
      };
    }

    const rollupsFilter = {
      fromDate: input.fromDate,
      toDate: input.toDate,
      fromTimestamp: input.fromTimestamp,
      toTimestamp: input.toTimestamp,
      memberId: input.memberId,
      workspaceId: input.workspaceId,
      provider: input.provider,
      model: input.model,
      stopKind: input.stopKind,
      searchQuery: input.searchQuery,
    };
    const { usesTurnLevelFilter } = this.buildTurnEventsWhereClause(rollupsFilter);

    const rollupRows: RollupRow[] = usesTurnLevelFilter
      ? this.queryTurnRollupsAggregated(rollupsFilter, input.utcOffsetMinutes)
      : this.queryRollupRows({
          fromDate: input.fromDate,
          toDate: input.toDate,
          memberId: input.memberId,
        });

    const truncated = rollupRows.length > limitRows;
    const cappedRollupRows = rollupRows.slice(0, limitRows);

    if (format === "json") {
      const summary = await this.queryUsage({
        ...rollupsFilter,
        utcOffsetMinutes: input.utcOffsetMinutes,
        limitTurns: 50,
      });
      const payload = {
        generatedAt: new Date().toISOString(),
        scope: "rollups",
        truncated,
        filter: {
          fromDate: input.fromDate ?? null,
          toDate: input.toDate ?? null,
          fromTimestamp: input.fromTimestamp ?? null,
          toTimestamp: input.toTimestamp ?? null,
          memberId: input.memberId ?? null,
          workspaceId: input.workspaceId ?? null,
          provider: input.provider ?? null,
          model: input.model ?? null,
          stopKind: input.stopKind ?? null,
          searchQuery: input.searchQuery ?? null,
        },
        totals: summary.totals,
        byMember: summary.byMember,
        dailyRollups: cappedRollupRows.map((r) => ({
          date: r.date,
          ownerId: r.owner_id,
          ownerName: r.owner_name,
          ownerEmail: r.owner_email,
          kind: r.owner_kind,
          provider: r.provider,
          model: r.model,
          turns: Number(r.turns) || 0,
          completedTurns: Number(r.completed_turns) || 0,
          failedTurns: Number(r.failed_turns) || 0,
          inputTokens: Number(r.input_tokens) || 0,
          cachedInputTokens: Number(r.cached_input_tokens) || 0,
          outputTokens: Number(r.output_tokens) || 0,
          costUsd: roundUsd(Number(r.cost_usd) || 0),
          durationMs: Number(r.duration_ms) || 0,
        })),
        recentTurns: summary.recentTurns,
      };
      return {
        format: "json",
        filename: `team-collab-usage-${stamp}.json`,
        content: `${JSON.stringify(payload, null, 2)}\n`,
        rowCount: cappedRollupRows.length,
        truncated,
      };
    }

    const headers = [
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
    for (const r of cappedRollupRows) {
      lines.push(
        [
          escapeCsvCell(r.date),
          escapeCsvCell(r.owner_id),
          escapeCsvCell(r.owner_name),
          escapeCsvCell(r.owner_email),
          escapeCsvCell(r.owner_kind),
          escapeCsvCell(r.provider),
          escapeCsvCell(r.model),
          escapeCsvCell(Number(r.turns) || 0),
          escapeCsvCell(Number(r.completed_turns) || 0),
          escapeCsvCell(Number(r.failed_turns) || 0),
          escapeCsvCell(Number(r.input_tokens) || 0),
          escapeCsvCell(Number(r.cached_input_tokens) || 0),
          escapeCsvCell(Number(r.output_tokens) || 0),
          escapeCsvCell(roundUsd(Number(r.cost_usd) || 0)),
          escapeCsvCell(Number(r.duration_ms) || 0),
        ].join(","),
      );
    }

    return {
      format: "csv",
      filename: `team-collab-usage-${stamp}.csv`,
      content: `${lines.join("\n")}\n`,
      rowCount: cappedRollupRows.length,
      truncated,
    };
  }

  queryWorkspaceInteractionBriefs(workspaceIds?: readonly string[]): WorkspaceInteractionBrief[] {
    interface InteractionRow {
      workspace_id: string;
      last_permission_at: string | null;
    }

    const mapRow = (row: InteractionRow): WorkspaceInteractionBrief => ({
      workspaceId: row.workspace_id,
      lastPermissionAt: row.last_permission_at ?? null,
    });

    if (workspaceIds !== undefined) {
      const uniqueIds = Array.from(
        new Set(workspaceIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
      );
      if (uniqueIds.length === 0) {
        return [];
      }

      const result: WorkspaceInteractionBrief[] = [];
      const chunkSize = 500;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const stmt = this.stmt(`
          SELECT
            workspace_id,
            MAX(timestamp) AS last_permission_at
          FROM audit_events
          WHERE workspace_id IN (${placeholders})
            AND category = 'permission'
            AND actor_source IN ('native_session', 'in_place_ui')
          GROUP BY workspace_id
          ORDER BY workspace_id ASC
        `);
        const rows = stmt.all(...chunk) as unknown as InteractionRow[];
        for (const row of rows) {
          result.push(mapRow(row));
        }
      }
      result.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
      return result;
    }

    const allStmt = this.stmt(`
      SELECT
        workspace_id,
        MAX(timestamp) AS last_permission_at
      FROM audit_events
      WHERE workspace_id IS NOT NULL
        AND category = 'permission'
        AND actor_source IN ('native_session', 'in_place_ui')
      GROUP BY workspace_id
      ORDER BY workspace_id ASC
    `);
    const rows = allStmt.all() as unknown as InteractionRow[];
    return rows.map(mapRow);
  }

  querySidebarBriefs(options?: { workspaceIds?: readonly string[]; referenceNowMs?: number }): {
    memberToday: MemberTodayBrief[];
    workspaceUsage: WorkspaceUsageBrief[];
    workspaceInteractions: WorkspaceInteractionBrief[];
  } {
    const todayStr = formatLocalDate(options?.referenceNowMs ?? Date.now());

    const memberStmt = this.stmt(`
      SELECT
        owner_id,
        SUM(turns) AS turns_today,
        ROUND(SUM(cost_usd), 8) AS cost_today_usd
      FROM daily_rollups
      WHERE date = ?
      GROUP BY owner_id
      ORDER BY cost_today_usd DESC, turns_today DESC, owner_id ASC
    `);
    const memberRows = memberStmt.all(todayStr) as Array<{
      owner_id: string;
      turns_today: number | null;
      cost_today_usd: number | null;
    }>;

    const memberToday: MemberTodayBrief[] = memberRows.map((row) => ({
      ownerId: row.owner_id,
      turnsToday: toNonNegInt(Number(row.turns_today) || 0),
      costTodayUsd: roundUsd(Number(row.cost_today_usd) || 0),
    }));

    interface WorkspaceBriefRow {
      workspace_id: string;
      turns: number | null;
      input_tokens: number | null;
      cached_input_tokens: number | null;
      output_tokens: number | null;
      total_cost_usd: number | null;
      today_cost_usd: number | null;
      total_duration_ms: number | null;
      last_turn_at: string | null;
    }

    const mapWorkspaceRow = (row: WorkspaceBriefRow): WorkspaceUsageBrief => ({
      workspaceId: row.workspace_id,
      turns: toNonNegInt(Number(row.turns) || 0),
      inputTokens: toNonNegInt(Number(row.input_tokens) || 0),
      cachedInputTokens: toNonNegInt(Number(row.cached_input_tokens) || 0),
      outputTokens: toNonNegInt(Number(row.output_tokens) || 0),
      totalCostUsd: roundUsd(Number(row.total_cost_usd) || 0),
      todayCostUsd: roundUsd(Number(row.today_cost_usd) || 0),
      totalDurationMs: toNonNegInt(Number(row.total_duration_ms) || 0),
      commitCount: 0,
      lastTurnAt: row.last_turn_at ?? null,
    });

    const requestedIds = options?.workspaceIds;
    if (requestedIds !== undefined) {
      const uniqueIds = Array.from(
        new Set(requestedIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
      );
      if (uniqueIds.length === 0) {
        return { memberToday, workspaceUsage: [], workspaceInteractions: [] };
      }

      const workspaceUsage: WorkspaceUsageBrief[] = [];
      const chunkSize = 500;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const wsStmt = this.stmt(`
          SELECT
            workspace_id,
            COUNT(*) AS turns,
            SUM(input_tokens) AS input_tokens,
            SUM(cached_input_tokens) AS cached_input_tokens,
            SUM(output_tokens) AS output_tokens,
            ROUND(SUM(cost_usd), 8) AS total_cost_usd,
            ROUND(SUM(CASE WHEN date = ? THEN cost_usd ELSE 0 END), 8) AS today_cost_usd,
            SUM(duration_ms) AS total_duration_ms,
            MAX(timestamp) AS last_turn_at
          FROM turn_events
          WHERE workspace_id IN (${placeholders})
          GROUP BY workspace_id
          ORDER BY workspace_id ASC
        `);
        const wsRows = wsStmt.all(todayStr, ...chunk) as unknown as WorkspaceBriefRow[];
        for (const row of wsRows) {
          workspaceUsage.push(mapWorkspaceRow(row));
        }
      }
      workspaceUsage.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
      const workspaceInteractions = this.queryWorkspaceInteractionBriefs(uniqueIds);
      return { memberToday, workspaceUsage, workspaceInteractions };
    }

    const allWsStmt = this.stmt(`
      SELECT
        workspace_id,
        COUNT(*) AS turns,
        SUM(input_tokens) AS input_tokens,
        SUM(cached_input_tokens) AS cached_input_tokens,
        SUM(output_tokens) AS output_tokens,
        ROUND(SUM(cost_usd), 8) AS total_cost_usd,
        ROUND(SUM(CASE WHEN date = ? THEN cost_usd ELSE 0 END), 8) AS today_cost_usd,
        SUM(duration_ms) AS total_duration_ms,
        MAX(timestamp) AS last_turn_at
      FROM turn_events
      WHERE workspace_id IS NOT NULL
      GROUP BY workspace_id
      ORDER BY workspace_id ASC
    `);
    const allWsRows = allWsStmt.all(todayStr) as unknown as WorkspaceBriefRow[];
    return {
      memberToday,
      workspaceUsage: allWsRows.map(mapWorkspaceRow),
      workspaceInteractions: this.queryWorkspaceInteractionBriefs(),
    };
  }

  markReadReceipt(input: MarkReadReceiptInput): ReadReceiptRecord {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const existingRow = this.stmt(
      `
        SELECT reader_key, agent_id, workspace_id, completion_at, read_at, snooze_until, ack_issue_key, updated_at
        FROM member_read_receipts
        WHERE reader_key = ? AND agent_id = ?
      `,
    ).get(input.readerKey, input.agentId) as
      | {
          reader_key: string;
          agent_id: string;
          workspace_id: string | null;
          completion_at: string | null;
          read_at: string | null;
          snooze_until: string | null;
          ack_issue_key: string | null;
          updated_at: string;
        }
      | undefined;

    let workspaceId = input.workspaceId ?? existingRow?.workspace_id ?? null;
    let completionAt = input.completionAt ?? existingRow?.completion_at ?? null;
    let readAt = existingRow?.read_at ?? null;
    let snoozeUntil = existingRow?.snooze_until ?? null;
    let ackIssueKey = existingRow?.ack_issue_key ?? null;

    if (input.action === "read") {
      readAt = nowIso;
      if (completionAt && compareIsoTimestamps(completionAt, readAt) > 0) {
        const completionMs = parseIsoTimestampMs(completionAt);
        readAt = completionMs !== null ? new Date(completionMs).toISOString() : completionAt;
      }
      snoozeUntil = null;
      if (input.ackIssueKey) {
        ackIssueKey = input.ackIssueKey;
      }
    } else if (input.action === "ack") {
      if (input.ackIssueKey) {
        ackIssueKey = input.ackIssueKey;
      } else {
        readAt = nowIso;
        if (completionAt && compareIsoTimestamps(completionAt, readAt) > 0) {
          const completionMs = parseIsoTimestampMs(completionAt);
          readAt = completionMs !== null ? new Date(completionMs).toISOString() : completionAt;
        }
      }
    } else if (input.action === "snooze_1h") {
      snoozeUntil = new Date(nowMs + SNOOZE_DURATION_MS).toISOString();
    } else if (input.action === "clear_snooze") {
      snoozeUntil = null;
    }

    const upsertStmt = this.stmt(`
      INSERT INTO member_read_receipts (
        reader_key, agent_id, workspace_id, completion_at, read_at, snooze_until, ack_issue_key, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(reader_key, agent_id) DO UPDATE SET
        workspace_id = COALESCE(excluded.workspace_id, member_read_receipts.workspace_id),
        completion_at = COALESCE(excluded.completion_at, member_read_receipts.completion_at),
        read_at = excluded.read_at,
        snooze_until = excluded.snooze_until,
        ack_issue_key = excluded.ack_issue_key,
        updated_at = excluded.updated_at
    `);

    const shouldTrimCap =
      this.receiptWritesSinceTrim === 0 || this.receiptWritesSinceTrim >= PRUNE_EVERY_N_WRITES;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      upsertStmt.run(
        input.readerKey,
        input.agentId,
        workspaceId,
        completionAt,
        readAt,
        snoozeUntil,
        ackIssueKey,
        nowIso,
      );
      if (shouldTrimCap) {
        this.stmt(`
          DELETE FROM member_read_receipts
          WHERE rowid NOT IN (
            SELECT rowid FROM member_read_receipts ORDER BY updated_at DESC LIMIT ?
          )
        `).run(MAX_READ_RECEIPTS);
        this.receiptWritesSinceTrim = 1;
      } else {
        this.receiptWritesSinceTrim += 1;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return {
      readerKey: input.readerKey,
      agentId: input.agentId,
      workspaceId,
      completionAt,
      readAt,
      snoozeUntil,
      acknowledgedIssueKey: ackIssueKey,
      updatedAt: nowIso,
    };
  }

  getReadReceiptsForReader(readerKey: string): Map<string, ReadReceiptRecord> {
    const rows = this.stmt(
      `
        SELECT reader_key, agent_id, workspace_id, completion_at, read_at, snooze_until, ack_issue_key, updated_at
        FROM member_read_receipts
        WHERE reader_key = ?
      `,
    ).all(readerKey) as Array<{
      reader_key: string;
      agent_id: string;
      workspace_id: string | null;
      completion_at: string | null;
      read_at: string | null;
      snooze_until: string | null;
      ack_issue_key: string | null;
      updated_at: string;
    }>;

    const map = new Map<string, ReadReceiptRecord>();
    for (const row of rows) {
      map.set(row.agent_id, {
        readerKey: row.reader_key,
        agentId: row.agent_id,
        workspaceId: row.workspace_id ?? null,
        completionAt: row.completion_at ?? null,
        readAt: row.read_at ?? null,
        snoozeUntil: row.snooze_until ?? null,
        acknowledgedIssueKey: row.ack_issue_key ?? null,
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  recordWorkspaceHandoff(input: {
    workspaceId: string;
    previousOwner: { id: string; name: string } | null;
    currentOwner: { id: string; name: string } | null;
    assignedAt?: string;
    lineageId?: string | null;
    migratedTo?: MigratedToMetadata | null;
  }): WorkspaceHandoffRecord {
    const assignedAt = input.assignedAt ?? new Date().toISOString();
    const lineageId = sanitizeLineageId(input.lineageId);
    const migratedParsed = input.migratedTo
      ? MigratedToMetadataSchema.safeParse(input.migratedTo)
      : null;
    const migratedTo = migratedParsed?.success ? migratedParsed.data : null;
    const migratedToJson = migratedTo ? JSON.stringify(migratedTo) : null;

    const record: WorkspaceHandoffRecord = {
      workspaceId: input.workspaceId,
      previousOwnerId: input.previousOwner?.id ?? null,
      previousOwnerName: input.previousOwner?.name ?? null,
      currentOwnerId: input.currentOwner?.id ?? null,
      currentOwnerName: input.currentOwner?.name ?? null,
      assignedAt,
      ...(lineageId ? { lineageId } : {}),
      ...(migratedTo ? { migratedTo } : {}),
    };
    this.stmt(
      `
        INSERT INTO workspace_handoffs (
          workspace_id, previous_owner_id, previous_owner_name,
          current_owner_id, current_owner_name, assigned_at,
          lineage_id, migrated_to_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id) DO UPDATE SET
          previous_owner_id = excluded.previous_owner_id,
          previous_owner_name = excluded.previous_owner_name,
          current_owner_id = excluded.current_owner_id,
          current_owner_name = excluded.current_owner_name,
          assigned_at = excluded.assigned_at,
          lineage_id = COALESCE(excluded.lineage_id, workspace_handoffs.lineage_id),
          migrated_to_json = excluded.migrated_to_json
      `,
    ).run(
      record.workspaceId,
      record.previousOwnerId,
      record.previousOwnerName,
      record.currentOwnerId,
      record.currentOwnerName,
      record.assignedAt,
      lineageId,
      migratedToJson,
    );
    return record;
  }

  clearWorkspaceMigratedTo(workspaceId: string): void {
    const trimmed = workspaceId.trim();
    if (!trimmed) {
      return;
    }
    this.stmt(`UPDATE workspace_handoffs SET migrated_to_json = NULL WHERE workspace_id = ?`).run(
      trimmed,
    );
  }

  listWorkspaceHandoffs(workspaceIds?: readonly string[]): Map<string, WorkspaceHandoffRecord> {
    interface HandoffRow {
      workspace_id: string;
      previous_owner_id: string | null;
      previous_owner_name: string | null;
      current_owner_id: string | null;
      current_owner_name: string | null;
      assigned_at: string;
      lineage_id: string | null;
      migrated_to_json: string | null;
    }

    const result = new Map<string, WorkspaceHandoffRecord>();
    const mapRow = (row: HandoffRow) => {
      let migratedTo: MigratedToMetadata | null = null;
      if (row.migrated_to_json) {
        try {
          const parsed = MigratedToMetadataSchema.safeParse(JSON.parse(row.migrated_to_json));
          if (parsed.success) migratedTo = parsed.data;
        } catch {
          migratedTo = null;
        }
      }
      const lineageId = sanitizeLineageId(row.lineage_id);
      result.set(row.workspace_id, {
        workspaceId: row.workspace_id,
        previousOwnerId: row.previous_owner_id ?? null,
        previousOwnerName: row.previous_owner_name ?? null,
        currentOwnerId: row.current_owner_id ?? null,
        currentOwnerName: row.current_owner_name ?? null,
        assignedAt: row.assigned_at,
        ...(lineageId ? { lineageId } : {}),
        ...(migratedTo ? { migratedTo } : {}),
      });
    };

    if (workspaceIds !== undefined) {
      const uniqueIds = Array.from(
        new Set(workspaceIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
      );
      if (uniqueIds.length === 0) {
        return result;
      }
      const chunkSize = 500;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = this.stmt(
          `
            SELECT workspace_id, previous_owner_id, previous_owner_name,
                   current_owner_id, current_owner_name, assigned_at,
                   lineage_id, migrated_to_json
            FROM workspace_handoffs
            WHERE workspace_id IN (${placeholders})
          `,
        ).all(...chunk) as unknown as HandoffRow[];
        for (const row of rows) {
          mapRow(row);
        }
      }
      return result;
    }

    const rows = this.stmt(
      `
        SELECT workspace_id, previous_owner_id, previous_owner_name,
               current_owner_id, current_owner_name, assigned_at,
               lineage_id, migrated_to_json
        FROM workspace_handoffs
      `,
    ).all() as unknown as HandoffRow[];
    for (const row of rows) {
      mapRow(row);
    }
    return result;
  }

  private mapLatestTurnRow(t: TurnEventRow): LatestTurnSummaryRecord {
    return {
      turnId: t.turn_id ?? null,
      timestamp: t.timestamp,
      ownerId: t.owner_id,
      ownerName: t.owner_name,
      workspaceId: t.workspace_id ?? null,
      branch: t.branch ?? null,
      agentId: t.agent_id,
      provider: t.provider,
      model: t.model ?? null,
      outcome: t.outcome,
      promptPreview: t.prompt_preview ?? null,
      resultSummary: t.result_summary ?? null,
      changedFiles: parseChangedFilesJson(t.changed_files_json),
      toolCallCount: toNonNegInt(Number(t.tool_call_count) || 0),
      prUrl: t.pr_url ?? null,
      stopKind: normalizeStopKind(t.stop_kind, t.outcome),
      asksUser: Number(t.asks_user) === 1,
      nudgeKind: normalizeNudgeKind(t.nudge_kind),
      nudgeQuote: t.nudge_quote ?? null,
      quotaResetAt: t.quota_reset_at ?? null,
      cachedInputTokens: toNonNegInt(Number(t.cached_input_tokens) || 0),
    };
  }

  getLatestTurnByAgentIds(agentIds: readonly string[]): Map<string, LatestTurnSummaryRecord> {
    const result = new Map<string, LatestTurnSummaryRecord>();
    const uniqueIds = Array.from(
      new Set(agentIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
    );
    if (uniqueIds.length === 0) {
      return result;
    }
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.stmt(
        `
          SELECT
            t.turn_id, t.timestamp, t.owner_id, t.owner_name,
            t.workspace_id, t.branch, t.agent_id, t.provider, t.model,
            t.duration_ms, t.input_tokens, t.cached_input_tokens, t.output_tokens, t.cost_usd,
            t.outcome, t.prompt_preview,
            t.result_summary, t.changed_files_json, t.tool_call_count, t.pr_url,
            t.stop_kind, t.asks_user, t.nudge_kind, t.nudge_quote, t.quota_reset_at
          FROM turn_events t
          INNER JOIN (
            SELECT agent_id, MAX(id) AS max_id
            FROM turn_events
            WHERE agent_id IN (${placeholders})
            GROUP BY agent_id
          ) latest ON latest.max_id = t.id
        `,
      ).all(...chunk) as unknown as TurnEventRow[];
      for (const row of rows) {
        result.set(row.agent_id, this.mapLatestTurnRow(row));
      }
    }
    return result;
  }

  /**
   * Lists the most recent turns (newest first) for each requested agent ID.
   */
  listRecentTurnsByAgentIds(
    agentIds: readonly string[],
    limitPerAgent = 5,
  ): Map<string, LatestTurnSummaryRecord[]> {
    const result = new Map<string, LatestTurnSummaryRecord[]>();
    const safeLimit = Math.max(1, Math.min(20, Math.floor(limitPerAgent)));
    const uniqueIds = Array.from(
      new Set(agentIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
    );
    if (uniqueIds.length === 0) {
      return result;
    }
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.stmt(
        `
          SELECT
            turn_id, timestamp, owner_id, owner_name,
            workspace_id, branch, agent_id, provider, model,
            duration_ms, input_tokens, cached_input_tokens, output_tokens, cost_usd,
            outcome, prompt_preview,
            result_summary, changed_files_json, tool_call_count, pr_url,
            stop_kind, asks_user, nudge_kind, nudge_quote, quota_reset_at
          FROM (
            SELECT
              *,
              ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY id DESC) AS rn
            FROM turn_events
            WHERE agent_id IN (${placeholders})
          ) ranked
          WHERE rn <= ?
          ORDER BY agent_id, id DESC
        `,
      ).all(...chunk, safeLimit) as unknown as TurnEventRow[];
      for (const row of rows) {
        const list = result.get(row.agent_id) ?? [];
        list.push(this.mapLatestTurnRow(row));
        result.set(row.agent_id, list);
      }
    }
    return result;
  }

  getLatestTurnByWorkspaceIds(
    workspaceIds?: readonly string[],
  ): Map<string, LatestTurnSummaryRecord> {
    const result = new Map<string, LatestTurnSummaryRecord>();
    if (workspaceIds !== undefined) {
      const uniqueIds = Array.from(
        new Set(workspaceIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
      );
      if (uniqueIds.length === 0) {
        return result;
      }
      const chunkSize = 400;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = this.stmt(
          `
            SELECT
              t.turn_id, t.timestamp, t.owner_id, t.owner_name,
              t.workspace_id, t.branch, t.agent_id, t.provider, t.model,
              t.duration_ms, t.input_tokens, t.cached_input_tokens, t.output_tokens, t.cost_usd,
              t.outcome, t.prompt_preview,
              t.result_summary, t.changed_files_json, t.tool_call_count, t.pr_url,
              t.stop_kind, t.asks_user, t.nudge_kind, t.nudge_quote, t.quota_reset_at
            FROM turn_events t
            INNER JOIN (
              SELECT workspace_id, MAX(id) AS max_id
              FROM turn_events
              WHERE workspace_id IN (${placeholders})
              GROUP BY workspace_id
            ) latest ON latest.max_id = t.id
          `,
        ).all(...chunk) as unknown as TurnEventRow[];
        for (const row of rows) {
          if (row.workspace_id) {
            result.set(row.workspace_id, this.mapLatestTurnRow(row));
          }
        }
      }
      return result;
    }

    const rows = this.stmt(
      `
        SELECT
          t.turn_id, t.timestamp, t.owner_id, t.owner_name,
          t.workspace_id, t.branch, t.agent_id, t.provider, t.model,
          t.duration_ms, t.input_tokens, t.cached_input_tokens, t.output_tokens, t.cost_usd,
          t.outcome, t.prompt_preview,
          t.result_summary, t.changed_files_json, t.tool_call_count, t.pr_url,
          t.stop_kind, t.asks_user, t.nudge_kind, t.nudge_quote, t.quota_reset_at
        FROM turn_events t
        INNER JOIN (
          SELECT workspace_id, MAX(id) AS max_id
          FROM turn_events
          WHERE workspace_id IS NOT NULL
          GROUP BY workspace_id
        ) latest ON latest.max_id = t.id
      `,
    ).all() as unknown as TurnEventRow[];
    for (const row of rows) {
      if (row.workspace_id) {
        result.set(row.workspace_id, this.mapLatestTurnRow(row));
      }
    }
    return result;
  }

  queryTodayBudgetSpend(referenceNowMs?: number): {
    date: string;
    byMember: Map<string, number>;
    byWorkspace: Map<string, number>;
  } {
    const todayStr = formatLocalDate(referenceNowMs ?? Date.now());
    const memberRows = this.stmt(
      `
        SELECT owner_id, ROUND(SUM(cost_usd), 8) AS spent_usd
        FROM daily_rollups
        WHERE date = ?
        GROUP BY owner_id
      `,
    ).all(todayStr) as Array<{ owner_id: string; spent_usd: number | null }>;

    const wsRows = this.stmt(
      `
        SELECT workspace_id, ROUND(SUM(cost_usd), 8) AS spent_usd
        FROM turn_events
        WHERE date = ? AND workspace_id IS NOT NULL
        GROUP BY workspace_id
      `,
    ).all(todayStr) as Array<{ workspace_id: string; spent_usd: number | null }>;

    const byMember = new Map<string, number>();
    for (const row of memberRows) {
      byMember.set(row.owner_id, roundUsd(Number(row.spent_usd) || 0));
    }
    const byWorkspace = new Map<string, number>();
    for (const row of wsRows) {
      byWorkspace.set(row.workspace_id, roundUsd(Number(row.spent_usd) || 0));
    }
    return { date: todayStr, byMember, byWorkspace };
  }

  claimBudgetAlertOnce(input: ClaimBudgetAlertInput): boolean {
    const triggeredAt = input.triggeredAt ?? new Date().toISOString();
    const res = this.stmt(
      `
        INSERT OR IGNORE INTO budget_alert_events (
          date, scope_kind, scope_id, level, triggered_at, spent_usd, limit_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
    ).run(
      input.date,
      input.scopeKind,
      input.scopeId,
      input.level,
      triggeredAt,
      roundUsd(input.spentUsd),
      roundUsd(input.limitUsd),
    );
    const claimed = Number(res.changes) > 0;
    if (claimed) {
      const riskLevel: AuditRiskLevel = input.level === "limit_100" ? "high" : "medium";
      const pct = input.limitUsd > 0 ? Math.round((input.spentUsd / input.limitUsd) * 100) : 100;
      const summary = `${input.scopeKind === "workspace" ? "Workspace" : "Member"} ${input.scopeId} reached ${pct}% daily budget ($${roundUsd(input.spentUsd).toFixed(2)} / $${roundUsd(input.limitUsd).toFixed(2)})`;
      this.recordAuditEvent({
        timestamp: triggeredAt,
        category: "budget_alert",
        action: input.level === "limit_100" ? "budget.limit_100" : "budget.warn_80",
        riskLevel,
        actorSource: "system",
        targetOwnerId: input.scopeKind === "member" ? input.scopeId : null,
        workspaceId: input.scopeKind === "workspace" ? input.scopeId : null,
        summary,
        detail: JSON.stringify({
          date: input.date,
          scopeKind: input.scopeKind,
          scopeId: input.scopeId,
          level: input.level,
          spentUsd: roundUsd(input.spentUsd),
          limitUsd: roundUsd(input.limitUsd),
        }),
      });
    }
    return claimed;
  }

  getEffectiveRetentionPolicy(overrides?: {
    referenceNowMs?: number;
    hubBindingState?: UsageHubBindingState | null;
    retentionDays?: number;
    hubRetentionDays?: number;
    requireHubAckBeforePrune?: boolean;
    requireHubAckStreams?: RequireHubAckStreams | null;
  }): EffectiveRetentionPolicy {
    const refMs = overrides?.referenceNowMs ?? Date.now();
    const hubBindingState =
      overrides?.hubBindingState !== undefined
        ? overrides.hubBindingState
        : this.getHubBindingState();
    const resolved = resolveEffectiveRetentionDays({
      hubBindingState,
      retentionDays: overrides?.retentionDays ?? this.getRetentionDays(),
      hubRetentionDays: overrides?.hubRetentionDays ?? this.getHubRetentionDays(),
    });
    const requireHubAckBeforePrune = Boolean(
      overrides?.requireHubAckBeforePrune ?? this.getRequireHubAckBeforePrune(),
    );
    const streamPrefs =
      overrides?.requireHubAckStreams !== undefined
        ? overrides.requireHubAckStreams
        : this.getRequireHubAckStreams();
    const resolvedStreams = resolveEffectiveHubAckStreams({
      requireHubAckBeforePrune,
      requireHubAckStreams: streamPrefs,
    });
    const isAttached = resolved.hubBindingState === "attached";
    return {
      retentionDays: resolved.retentionDays,
      hubBindingState: resolved.hubBindingState,
      requireHubAckBeforePrune,
      requireHubAckStreams: {
        turnEvents: isAttached && resolvedStreams.turnEvents,
        auditEvents: isAttached && resolvedStreams.auditEvents,
      },
      cutoffDate: computeCutoffDateLocal(refMs, resolved.retentionDays),
      cutoffIso: new Date(refMs - resolved.retentionDays * 86_400_000).toISOString(),
    };
  }

  markTurnEventsHubAcked(turnKeys: readonly string[], ackedAt?: string): number {
    if (turnKeys.length === 0) return 0;
    const uniqueKeys = Array.from(new Set(turnKeys.map((k) => k.trim()).filter(Boolean)));
    if (uniqueKeys.length === 0) return 0;
    const ts = ackedAt?.trim() || new Date().toISOString();
    const updateStmt = this.stmt(
      `UPDATE turn_events SET hub_acked_at = ? WHERE turn_key = ? AND hub_acked_at IS NULL`,
    );
    let updated = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const key of uniqueKeys) {
        updated += Number(updateStmt.run(ts, key).changes ?? 0);
      }
      this.db.exec("COMMIT");
      return updated;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  markAuditEventsHubAcked(auditIds: readonly string[], ackedAt?: string): number {
    if (auditIds.length === 0) return 0;
    const uniqueIds = Array.from(new Set(auditIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return 0;
    const ts = ackedAt?.trim() || new Date().toISOString();
    const updateStmt = this.stmt(
      `UPDATE audit_events SET hub_acked_at = ? WHERE audit_id = ? AND hub_acked_at IS NULL`,
    );
    let updated = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of uniqueIds) {
        updated += Number(updateStmt.run(ts, id).changes ?? 0);
      }
      this.db.exec("COMMIT");
      return updated;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  /**
   * Executes guarded TTL pruning across hot tables while permanently retaining
   * `daily_rollups`, `cross_host_source_commits`, non-terminal rows, latest `handoff_events`
   * per workspace, and (when `attached` and the per-stream ACK gate is enabled) `turn_events` /
   * `audit_events` where `hub_acked_at IS NULL`. The 4 auxiliary tables are exempt from ACK gating.
   */
  pruneExpiredRows(options?: PruneExpiredRowsOptions): PruneExpiredRowsResult {
    const refMs = options?.referenceNowMs ?? Date.now();
    const policy = this.getEffectiveRetentionPolicy({
      referenceNowMs: refMs,
      hubBindingState: options?.hubBindingState,
      retentionDays: options?.retentionDays,
      hubRetentionDays: options?.hubRetentionDays,
      requireHubAckBeforePrune: options?.requireHubAckBeforePrune,
      requireHubAckStreams: options?.requireHubAckStreams,
    });
    const auditDays = this.effectiveAuditRetentionDays({
      hubBindingState: policy.hubBindingState,
      retentionDays: policy.retentionDays,
      hubRetentionDays: policy.retentionDays,
      auditRetentionDays: options?.auditRetentionDays,
    });
    const auditCutoffDate = computeCutoffDateLocal(refMs, auditDays);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const deletedTurnEvents = this.pruneTurnEvents(
        policy.cutoffDate,
        policy.requireHubAckStreams.turnEvents,
      );
      const receiptsRes = this.stmt(`DELETE FROM member_read_receipts WHERE updated_at < ?`).run(
        policy.cutoffIso,
      );
      const deletedReadReceipts = Number(receiptsRes.changes ?? 0);
      const aux = this.pruneAuxiliaryRetentionTables(policy.cutoffDate, policy.cutoffIso);
      const deletedAuditEvents = this.pruneAuditEvents(
        auditCutoffDate,
        policy.requireHubAckStreams.auditEvents,
      );
      const ackBlockedSkipped: AckBlockedSkippedCounts = {
        turnEvents: policy.requireHubAckStreams.turnEvents
          ? this.countAckBlockedTurnEvents(policy.cutoffDate)
          : 0,
        auditEvents: policy.requireHubAckStreams.auditEvents
          ? this.countAckBlockedAuditEvents(auditCutoffDate)
          : 0,
      };
      this.lastTurnPruneCutoffDate = policy.cutoffDate;
      this.lastAuxPruneCutoffDate = policy.cutoffDate;
      this.lastAuditPruneCutoffDate = auditCutoffDate;
      this.db.exec("COMMIT");
      if (ackBlockedSkipped.turnEvents > 0 || ackBlockedSkipped.auditEvents > 0) {
        console.warn(
          `[TeamCollab] Retention prune skipped un-acked rows: turnEvents=${ackBlockedSkipped.turnEvents} (cutoff=${policy.cutoffDate}), auditEvents=${ackBlockedSkipped.auditEvents} (cutoff=${auditCutoffDate})`,
        );
      }
      return {
        policy,
        auditCutoffDate,
        deletedTurnEvents,
        deletedReadReceipts,
        deletedBudgetAlerts: aux.deletedBudgetAlerts,
        deletedCrossHostTransfers: aux.deletedCrossHostTransfers,
        deletedHandoffAnnotations: aux.deletedHandoffAnnotations,
        deletedHandoffEvents: aux.deletedHandoffEvents,
        deletedAuditEvents,
        ackBlockedSkipped,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  private effectiveAuditRetentionDays(overrides?: {
    hubBindingState?: UsageHubBindingState | null;
    retentionDays?: number;
    hubRetentionDays?: number;
    auditRetentionDays?: number;
  }): number {
    const resolved = resolveEffectiveRetentionDays({
      hubBindingState:
        overrides?.hubBindingState !== undefined
          ? overrides.hubBindingState
          : this.getHubBindingState(),
      retentionDays: overrides?.retentionDays ?? this.getRetentionDays(),
      hubRetentionDays: overrides?.hubRetentionDays ?? this.getHubRetentionDays(),
    });
    const configuredAudit = overrides?.auditRetentionDays ?? this.getAuditRetentionDays();
    const floor =
      resolved.hubBindingState === "attached"
        ? HUB_BOUND_RETENTION_DAYS_MIN
        : STANDALONE_RETENTION_DAYS_DEFAULT;
    const safeAudit = sanitizeRetentionDaysWithFallback(configuredAudit, Math.max(180, floor));
    return Math.max(floor, Math.max(safeAudit, resolved.retentionDays));
  }

  private mapAuditEventRow(row: AuditEventRow): AuditEvent {
    const category: AuditCategory =
      row.category === "permission" ||
      row.category === "policy_guard" ||
      row.category === "member_admin" ||
      row.category === "policy_change" ||
      row.category === "workspace_lifecycle" ||
      row.category === "handoff" ||
      row.category === "budget_alert" ||
      row.category === "decision_proxy" ||
      row.category === "agent"
        ? row.category
        : "workspace_lifecycle";
    const riskLevel: AuditRiskLevel =
      row.risk_level === "high" || row.risk_level === "medium" ? row.risk_level : "info";
    const actorSource: AuditActorSource =
      row.actor_source === "plugin_rpc" ||
      row.actor_source === "in_place_ui" ||
      row.actor_source === "policy_guard" ||
      row.actor_source === "native_session" ||
      row.actor_source === "settings_sync"
        ? row.actor_source
        : "system";
    return {
      auditId: row.audit_id,
      timestamp: row.timestamp,
      date: row.date,
      category,
      action: row.action,
      riskLevel,
      actorSource,
      actorId: row.actor_id ?? null,
      actorName: row.actor_name ?? null,
      deviceReaderId: row.device_reader_id ?? null,
      targetOwnerId: row.target_owner_id ?? null,
      targetOwnerName: row.target_owner_name ?? null,
      workspaceId: row.workspace_id ?? null,
      agentId: row.agent_id ?? null,
      requestId: row.request_id ?? null,
      isCrossMember: Number(row.is_cross_member) === 1,
      isPersistent: Number(row.is_persistent) === 1,
      summary: row.summary,
      detail: row.detail ?? null,
    };
  }

  recordAuditEvent(input: RecordAuditEventInput): AuditEvent {
    const parsedMs = parseIsoTimestampMs(input.timestamp);
    const tsMs = parsedMs ?? Date.now();
    const timestamp = new Date(tsMs).toISOString();
    const date = formatLocalDate(tsMs);
    const auditId =
      input.auditId?.trim() || `aud_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const summary =
      sanitizeTextPreview(input.summary, MAX_AUDIT_SUMMARY_CODE_POINTS) ?? input.action;
    const detail = sanitizeMultilineRedacted(input.detail, MAX_AUDIT_DETAIL_CODE_POINTS);
    const refMs = input.referenceNowMs ?? Math.max(Date.now(), tsMs);
    const cutoffDate = computeCutoffDateLocal(refMs, this.effectiveAuditRetentionDays());

    const shouldPruneAudit =
      this.auditWritesSincePrune === 0 ||
      this.auditWritesSincePrune >= PRUNE_EVERY_N_WRITES ||
      cutoffDate !== this.lastAuditPruneCutoffDate;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.stmt(
        `
          INSERT INTO audit_events (
            audit_id, timestamp, date, category, action, risk_level, actor_source,
            actor_id, actor_name, device_reader_id,
            target_owner_id, target_owner_name,
            workspace_id, agent_id, request_id,
            is_cross_member, is_persistent, summary, detail
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      ).run(
        auditId,
        timestamp,
        date,
        input.category,
        input.action,
        input.riskLevel,
        input.actorSource,
        input.actorId?.trim() || null,
        input.actorName?.trim() || null,
        input.deviceReaderId?.trim() || null,
        input.targetOwnerId?.trim() || null,
        input.targetOwnerName?.trim() || null,
        input.workspaceId?.trim() || null,
        input.agentId?.trim() || null,
        input.requestId?.trim() || null,
        input.isCrossMember ? 1 : 0,
        input.isPersistent ? 1 : 0,
        summary,
        detail,
      );
      if (shouldPruneAudit) {
        const auditPolicy = this.getEffectiveRetentionPolicy({ referenceNowMs: refMs });
        this.pruneAuditEvents(cutoffDate, auditPolicy.requireHubAckStreams.auditEvents);
        this.lastAuditPruneCutoffDate = cutoffDate;
        this.auditWritesSincePrune = 1;
      } else {
        this.auditWritesSincePrune += 1;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return {
      auditId,
      timestamp,
      date,
      category: input.category,
      action: input.action,
      riskLevel: input.riskLevel,
      actorSource: input.actorSource,
      actorId: input.actorId?.trim() || null,
      actorName: input.actorName?.trim() || null,
      deviceReaderId: input.deviceReaderId?.trim() || null,
      targetOwnerId: input.targetOwnerId?.trim() || null,
      targetOwnerName: input.targetOwnerName?.trim() || null,
      workspaceId: input.workspaceId?.trim() || null,
      agentId: input.agentId?.trim() || null,
      requestId: input.requestId?.trim() || null,
      isCrossMember: Boolean(input.isCrossMember),
      isPersistent: Boolean(input.isPersistent),
      summary,
      detail,
    };
  }

  private static permissionActorSourcePriority(source: string): number {
    if (source === "policy_guard") return 3;
    if (source === "in_place_ui") return 2;
    if (source === "native_session") return 1;
    return 0;
  }

  private static formatPermissionAuditSummary(params: {
    isPolicyGuard: boolean;
    behavior: "allow" | "deny";
    isPersistent: boolean;
    isCrossMember: boolean;
    crossMemberChoice?: "act_only" | "takeover_and_act" | null;
    subject: string;
  }): string {
    if (params.isPolicyGuard) {
      return `Guard blocked: ${params.subject}`;
    }
    let verb = "Allowed";
    if (params.behavior === "deny") {
      verb = "Denied";
    } else if (params.isPersistent) {
      verb = "Always allowed";
    }
    const parts = [`${verb}: ${params.subject}`];
    if (params.isCrossMember) {
      parts.push(params.crossMemberChoice === "takeover_and_act" ? "(takeover)" : "(cross-member)");
    }
    return parts.join(" ");
  }

  recordPermissionAudit(input: RecordPermissionAuditInput): AuditEvent {
    const requestId = input.requestId.trim();
    const isPersistent = Boolean(input.isPersistent);
    const isCrossMember = Boolean(input.isCrossMember);
    const isPolicyGuard = input.actorSource === "policy_guard";

    let action = input.behavior === "deny" ? "permission.deny" : "permission.allow";
    if (isPolicyGuard) {
      action = "guard.block_git_write";
    } else if (isPersistent && input.behavior === "allow") {
      action = "permission.allow_persistent";
    }

    let riskLevel: AuditRiskLevel = "info";
    if (isPolicyGuard || (input.behavior === "allow" && (isPersistent || isCrossMember))) {
      riskLevel = "high";
    } else if (input.behavior === "deny") {
      riskLevel = "medium";
    }

    const subject =
      sanitizeTextPreview(
        input.command || input.filePath || input.toolName || input.actionLabel || requestId,
        160,
      ) ?? requestId;
    const summary =
      sanitizeTextPreview(
        UsageLedger.formatPermissionAuditSummary({
          isPolicyGuard,
          behavior: input.behavior,
          isPersistent,
          isCrossMember,
          crossMemberChoice: input.crossMemberChoice,
          subject,
        }),
        MAX_AUDIT_SUMMARY_CODE_POINTS,
      ) ?? action;

    const detailObj: Record<string, string | boolean> = {
      behavior: input.behavior,
    };
    if (input.toolName) detailObj.tool = input.toolName;
    if (input.actionLabel) detailObj.actionLabel = input.actionLabel;
    if (input.command) detailObj.command = input.command;
    if (input.filePath) detailObj.filePath = input.filePath;
    if (input.reason) detailObj.reason = input.reason;
    if (input.crossMemberChoice) detailObj.crossMemberChoice = input.crossMemberChoice;
    const detail = sanitizeMultilineRedacted(
      JSON.stringify(detailObj),
      MAX_AUDIT_DETAIL_CODE_POINTS,
    );

    const existing = requestId
      ? (this.stmt(
          `
            SELECT
              audit_id, timestamp, date, category, action, risk_level, actor_source,
              actor_id, actor_name, device_reader_id,
              target_owner_id, target_owner_name,
              workspace_id, agent_id, request_id,
              is_cross_member, is_persistent, summary, detail
            FROM audit_events
            WHERE request_id = ?
            ORDER BY id DESC
            LIMIT 1
          `,
        ).get(requestId) as unknown as AuditEventRow | undefined)
      : undefined;

    if (existing) {
      const existingSource = existing.actor_source;
      const incomingRank = UsageLedger.permissionActorSourcePriority(input.actorSource);
      const existingRank = UsageLedger.permissionActorSourcePriority(existingSource);
      const incomingWinsSource = incomingRank >= existingRank;

      const nextSource = incomingWinsSource ? input.actorSource : existingSource;
      const nextCategory =
        existing.category === "policy_guard" || isPolicyGuard ? "policy_guard" : "permission";

      const existingCross = Number(existing.is_cross_member) === 1;
      const existingPersistent = Number(existing.is_persistent) === 1;
      let nextCross = 0;
      if (nextCategory !== "policy_guard" && (existingCross || isCrossMember)) {
        nextCross = 1;
      }
      const nextPersistent = existingPersistent || isPersistent ? 1 : 0;

      let nextAction = existing.action;
      if (nextCategory === "policy_guard") {
        nextAction = "guard.block_git_write";
      } else if (
        nextPersistent === 1 &&
        existing.action !== "permission.deny" &&
        input.behavior !== "deny"
      ) {
        nextAction = "permission.allow_persistent";
      } else if (incomingWinsSource) {
        nextAction = action;
      }

      let nextActorId: string | null = existing.actor_id;
      let nextActorName: string | null = existing.actor_name;
      let nextDeviceId: string | null = existing.device_reader_id;
      if (nextSource === "policy_guard") {
        nextActorId = null;
        nextActorName = null;
        nextDeviceId = null;
      } else if (incomingWinsSource) {
        nextActorId = input.actorId?.trim() || null;
        nextActorName = input.actorName?.trim() || null;
        nextDeviceId = input.deviceReaderId?.trim() || null;
      }

      let nextRisk: AuditRiskLevel = "info";
      if (
        nextCategory === "policy_guard" ||
        (input.behavior === "allow" && (nextPersistent === 1 || nextCross === 1))
      ) {
        nextRisk = "high";
      } else if (existing.risk_level === "high") {
        nextRisk = "high";
      } else if (riskLevel === "medium" || existing.risk_level === "medium") {
        nextRisk = "medium";
      }

      const guardNewlyWins = isPolicyGuard && existing.category !== "policy_guard";
      const metadataUpgraded =
        nextCategory !== "policy_guard" &&
        ((!existingPersistent && nextPersistent === 1) || (!existingCross && nextCross === 1));
      let nextSummary = existing.summary || summary;
      if (guardNewlyWins || (incomingWinsSource && nextCategory === existing.category)) {
        const mergedBehavior: "allow" | "deny" =
          existing.action === "permission.deny" || input.behavior === "deny" ? "deny" : "allow";
        nextSummary =
          sanitizeTextPreview(
            UsageLedger.formatPermissionAuditSummary({
              isPolicyGuard: nextCategory === "policy_guard",
              behavior: mergedBehavior,
              isPersistent: nextPersistent === 1,
              isCrossMember: nextCross === 1,
              crossMemberChoice: input.crossMemberChoice,
              subject,
            }),
            MAX_AUDIT_SUMMARY_CODE_POINTS,
          ) ?? nextAction;
      } else if (metadataUpgraded) {
        const mergedBehavior: "allow" | "deny" =
          existing.action === "permission.deny" || input.behavior === "deny" ? "deny" : "allow";
        const upgradedSubject =
          sanitizeTextPreview(
            input.command ||
              input.filePath ||
              input.toolName ||
              existing.summary.replace(/^(Always allowed|Allowed|Denied):\s*/i, "") ||
              requestId,
            160,
          ) ?? requestId;
        nextSummary =
          sanitizeTextPreview(
            UsageLedger.formatPermissionAuditSummary({
              isPolicyGuard: false,
              behavior: mergedBehavior,
              isPersistent: nextPersistent === 1,
              isCrossMember: nextCross === 1,
              crossMemberChoice: input.crossMemberChoice,
              subject: upgradedSubject,
            }),
            MAX_AUDIT_SUMMARY_CODE_POINTS,
          ) ?? nextAction;
      }

      const nextDetail =
        detail && (!existing.detail || guardNewlyWins || metadataUpgraded || incomingWinsSource)
          ? detail
          : existing.detail;
      const nextTargetOwnerId = input.targetOwnerId?.trim() || existing.target_owner_id;
      const nextTargetOwnerName = input.targetOwnerName?.trim() || existing.target_owner_name;
      const nextWorkspaceId = input.workspaceId?.trim() || existing.workspace_id;

      this.stmt(
        `
          UPDATE audit_events
          SET category = ?,
              action = ?,
              risk_level = ?,
              actor_source = ?,
              actor_id = ?,
              actor_name = ?,
              device_reader_id = ?,
              target_owner_id = ?,
              target_owner_name = ?,
              workspace_id = ?,
              is_cross_member = ?,
              is_persistent = ?,
              summary = ?,
              detail = ?
          WHERE audit_id = ?
        `,
      ).run(
        nextCategory,
        nextAction,
        nextRisk,
        nextSource,
        nextActorId,
        nextActorName,
        nextDeviceId,
        nextTargetOwnerId,
        nextTargetOwnerName,
        nextWorkspaceId,
        nextCross,
        nextPersistent,
        nextSummary,
        nextDetail,
        existing.audit_id,
      );

      return this.mapAuditEventRow({
        ...existing,
        category: nextCategory,
        action: nextAction,
        risk_level: nextRisk,
        actor_source: nextSource,
        actor_id: nextActorId,
        actor_name: nextActorName,
        device_reader_id: nextDeviceId,
        target_owner_id: nextTargetOwnerId,
        target_owner_name: nextTargetOwnerName,
        workspace_id: nextWorkspaceId,
        is_cross_member: nextCross,
        is_persistent: nextPersistent,
        summary: nextSummary,
        detail: nextDetail,
      });
    }

    return this.recordAuditEvent({
      timestamp: input.timestamp,
      category: isPolicyGuard ? "policy_guard" : "permission",
      action,
      riskLevel,
      actorSource: input.actorSource,
      actorId: input.actorId,
      actorName: input.actorName,
      deviceReaderId: input.deviceReaderId,
      targetOwnerId: input.targetOwnerId,
      targetOwnerName: input.targetOwnerName,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      requestId,
      isCrossMember,
      isPersistent,
      summary,
      detail,
    });
  }

  private buildAuditWhereClause(
    filter: {
      fromDate?: string;
      toDate?: string;
      fromTimestamp?: string;
      toTimestamp?: string;
      category?: AuditCategory;
      riskLevel?: AuditRiskLevel;
      memberId?: string;
      allowedMemberIds?: readonly string[];
      additionalActorIds?: readonly string[];
      workspaceId?: string;
      workspaceIds?: readonly string[];
      nullWorkspaceActorId?: string;
      searchQuery?: string;
    },
    options?: { includeRiskFilter?: boolean },
  ): { whereSql: string; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.fromTimestamp) {
      clauses.push("timestamp >= ?");
      params.push(filter.fromTimestamp);
    } else if (filter.fromDate) {
      clauses.push("date >= ?");
      params.push(filter.fromDate);
    }

    if (filter.toTimestamp) {
      clauses.push("timestamp <= ?");
      params.push(filter.toTimestamp);
    } else if (filter.toDate) {
      clauses.push("date <= ?");
      params.push(filter.toDate);
    }

    if (filter.category) {
      clauses.push("category = ?");
      params.push(filter.category);
    }
    if (options?.includeRiskFilter !== false && filter.riskLevel) {
      clauses.push("risk_level = ?");
      params.push(filter.riskLevel);
    }
    if (filter.memberId) {
      const actorIds = Array.from(
        new Set(
          [filter.memberId, ...(filter.additionalActorIds ?? [])]
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
        ),
      );
      if (actorIds.length > 1) {
        const marks = actorIds.map(() => "?").join(", ");
        clauses.push(`(actor_id IN (${marks}) OR target_owner_id = ?)`);
        params.push(...actorIds, filter.memberId);
      } else {
        clauses.push("(actor_id = ? OR target_owner_id = ?)");
        params.push(filter.memberId, filter.memberId);
      }
    }
    if (filter.allowedMemberIds !== undefined) {
      const uniqueMembers = Array.from(
        new Set(filter.allowedMemberIds.map((id) => id.trim()).filter((id) => id.length > 0)),
      );
      const uniqueAdditional = Array.from(
        new Set(
          (filter.additionalActorIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
        ),
      );
      if (uniqueMembers.length > 0) {
        const actorIds = Array.from(new Set([...uniqueMembers, ...uniqueAdditional]));
        const actorMarks = actorIds.map(() => "?").join(", ");
        const targetMarks = uniqueMembers.map(() => "?").join(", ");
        clauses.push(`(actor_id IN (${actorMarks}) OR target_owner_id IN (${targetMarks}))`);
        params.push(...actorIds, ...uniqueMembers);
      } else if (uniqueAdditional.length > 0) {
        const actorMarks = uniqueAdditional.map(() => "?").join(", ");
        clauses.push(`actor_id IN (${actorMarks})`);
        params.push(...uniqueAdditional);
      } else {
        clauses.push("1 = 0");
      }
    }
    if (filter.workspaceIds !== undefined) {
      const uniqueWs = Array.from(
        new Set(filter.workspaceIds.map((id) => id.trim()).filter((id) => id.length > 0)),
      );
      const nullActor = filter.nullWorkspaceActorId?.trim() || "";
      if (uniqueWs.length > 0 && nullActor) {
        const marks = uniqueWs.map(() => "?").join(", ");
        clauses.push(
          `(workspace_id IN (${marks}) OR ((workspace_id IS NULL OR TRIM(workspace_id) = '') AND actor_id = ?))`,
        );
        params.push(...uniqueWs, nullActor);
      } else if (uniqueWs.length > 0) {
        const marks = uniqueWs.map(() => "?").join(", ");
        clauses.push(`workspace_id IN (${marks})`);
        params.push(...uniqueWs);
      } else if (nullActor) {
        clauses.push("((workspace_id IS NULL OR TRIM(workspace_id) = '') AND actor_id = ?)");
        params.push(nullActor);
      } else {
        clauses.push("1 = 0");
      }
    } else if (filter.workspaceId) {
      if (filter.workspaceId === UNASSIGNED_WORKSPACE_ID) {
        clauses.push("(workspace_id IS NULL OR TRIM(workspace_id) = '')");
      } else {
        clauses.push("workspace_id = ?");
        params.push(filter.workspaceId);
      }
    }
    const q = filter.searchQuery?.trim();
    if (q) {
      const escaped = q.replace(/[\\%_]/g, "\\$&");
      const pattern = `%${escaped}%`;
      clauses.push(
        `(summary LIKE ? ESCAPE '\\' OR COALESCE(detail, '') LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR COALESCE(actor_id, '') LIKE ? ESCAPE '\\' OR COALESCE(target_owner_id, '') LIKE ? ESCAPE '\\' OR COALESCE(workspace_id, '') LIKE ? ESCAPE '\\' OR COALESCE(agent_id, '') LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }

    return {
      whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
      params,
    };
  }

  queryAuditEvents(
    input: TeamCollabAuditQueryInput & {
      allowedMemberIds?: readonly string[];
      additionalActorIds?: readonly string[];
      workspaceIds?: readonly string[];
      nullWorkspaceActorId?: string;
    },
  ): TeamCollabAuditQueryOutput {
    if (!this.db.isOpen) {
      return {
        events: [],
        totalCount: 0,
        hasMore: false,
        countsByRisk: { high: 0, medium: 0, info: 0 },
      };
    }
    const rawLimit =
      typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 60;
    const rawOffset =
      typeof input.offset === "number" && Number.isFinite(input.offset) ? input.offset : 0;
    const limit = Math.max(1, Math.min(500, Math.floor(rawLimit)));
    const offset = Math.max(0, Math.floor(rawOffset));

    const hasDynamicInClause =
      (input.additionalActorIds?.length ?? 0) > 0 ||
      input.allowedMemberIds !== undefined ||
      input.workspaceIds !== undefined;
    const prepare = (sql: string) => (hasDynamicInClause ? this.db.prepare(sql) : this.stmt(sql));

    const riskScope = this.buildAuditWhereClause(input, { includeRiskFilter: false });
    const riskRows = prepare(
      `
        SELECT risk_level, COUNT(*) AS cnt
        FROM audit_events
        ${riskScope.whereSql}
        GROUP BY risk_level
      `,
    ).all(...riskScope.params) as Array<{ risk_level: string; cnt: number | null }>;

    const countsByRisk: AuditRiskCounts = { high: 0, medium: 0, info: 0 };
    for (const r of riskRows) {
      const cnt = toNonNegInt(Number(r.cnt) || 0);
      if (r.risk_level === "high") countsByRisk.high = cnt;
      else if (r.risk_level === "medium") countsByRisk.medium = cnt;
      else if (r.risk_level === "info") countsByRisk.info = cnt;
    }

    const fullScope = this.buildAuditWhereClause(input, { includeRiskFilter: true });
    const totalRow = prepare(`SELECT COUNT(*) AS cnt FROM audit_events ${fullScope.whereSql}`).get(
      ...fullScope.params,
    ) as { cnt?: number | null } | undefined;
    const totalCount = toNonNegInt(Number(totalRow?.cnt) || 0);

    const rows = prepare(
      `
        SELECT
          audit_id, timestamp, date, category, action, risk_level, actor_source,
          actor_id, actor_name, device_reader_id,
          target_owner_id, target_owner_name,
          workspace_id, agent_id, request_id,
          is_cross_member, is_persistent, summary, detail
        FROM audit_events
        ${fullScope.whereSql}
        ORDER BY timestamp DESC, id DESC
        LIMIT ?
        OFFSET ?
      `,
    ).all(...fullScope.params, limit, offset) as unknown as AuditEventRow[];

    const events = rows.map((row) => this.mapAuditEventRow(row));
    return {
      events,
      totalCount,
      hasMore: offset + events.length < totalCount,
      countsByRisk,
    };
  }

  exportAuditEvents(input: TeamCollabAuditExportInput): TeamCollabAuditExportOutput {
    const format = input.format ?? "csv";
    const limitRows = Math.max(1, Math.min(MAX_EXPORT_ROWS, input.limitRows ?? MAX_EXPORT_ROWS));
    const fullScope = this.buildAuditWhereClause(input, { includeRiskFilter: true });
    const totalRow = this.stmt(
      `SELECT COUNT(*) AS cnt FROM audit_events ${fullScope.whereSql}`,
    ).get(...fullScope.params) as { cnt?: number | null } | undefined;
    const totalCount = toNonNegInt(Number(totalRow?.cnt) || 0);

    const rows = this.stmt(
      `
        SELECT
          audit_id, timestamp, date, category, action, risk_level, actor_source,
          actor_id, actor_name, device_reader_id,
          target_owner_id, target_owner_name,
          workspace_id, agent_id, request_id,
          is_cross_member, is_persistent, summary, detail
        FROM audit_events
        ${fullScope.whereSql}
        ORDER BY timestamp DESC, id DESC
        LIMIT ?
      `,
    ).all(...fullScope.params, limitRows) as unknown as AuditEventRow[];

    const events = rows.map((row) => this.mapAuditEventRow(row));
    const truncated = totalCount > events.length;
    const stamp = formatLocalDate(new Date());

    if (format === "json") {
      return {
        format: "json",
        filename: `team-collab-audit-${stamp}.json`,
        content: `${JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            truncated,
            totalMatchingRows: totalCount,
            events,
          },
          null,
          2,
        )}\n`,
        rowCount: events.length,
        truncated,
      };
    }

    const headers = [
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
    for (const ev of events) {
      lines.push(
        [
          escapeCsvCell(ev.timestamp),
          escapeCsvCell(ev.auditId),
          escapeCsvCell(ev.category),
          escapeCsvCell(ev.action),
          escapeCsvCell(ev.riskLevel),
          escapeCsvCell(ev.actorSource),
          escapeCsvCell(ev.actorId ?? ""),
          escapeCsvCell(ev.actorName ?? ""),
          escapeCsvCell(ev.deviceReaderId ?? ""),
          escapeCsvCell(ev.targetOwnerId ?? ""),
          escapeCsvCell(ev.targetOwnerName ?? ""),
          escapeCsvCell(ev.workspaceId ?? ""),
          escapeCsvCell(ev.agentId ?? ""),
          escapeCsvCell(ev.requestId ?? ""),
          escapeCsvCell(ev.isCrossMember ? "true" : "false"),
          escapeCsvCell(ev.isPersistent ? "true" : "false"),
          escapeCsvCell(ev.summary),
          escapeCsvCell(ev.detail ?? ""),
        ].join(","),
      );
    }
    return {
      format: "csv",
      filename: `team-collab-audit-${stamp}.csv`,
      content: `${lines.join("\n")}\n`,
      rowCount: events.length,
      truncated,
    };
  }

  private mapHandoffEventRow(row: HandoffEventRow): HandoffEvent {
    const actionKind: HandoffActionKind =
      row.action_kind === "return_changes" || row.action_kind === "claim"
        ? row.action_kind
        : "handoff";
    const status: HandoffStatus =
      row.status === "changes_requested" || row.status === "claimed" ? row.status : "handed_off";
    const toTargetKind: HandoffTargetKind = row.to_target_kind === "team" ? "team" : "member";
    const lineageId = sanitizeLineageId(row.lineage_id);
    const sourceHostId = row.source_host_id?.trim() || null;
    const targetHostId = row.target_host_id?.trim() || null;
    const targetWorkspaceId = row.target_workspace_id?.trim() || null;

    return {
      handoffId: row.handoff_id,
      workspaceId: row.workspace_id,
      seq: Math.max(1, Math.trunc(Number(row.seq) || 1)),
      actionKind,
      status,
      fromOwnerId: row.from_owner_id ?? null,
      fromOwnerName: row.from_owner_name ?? null,
      fromTeamId: row.from_team_id ?? null,
      toTargetKind,
      toMemberId: row.to_member_id ?? null,
      toMemberName: row.to_member_name ?? null,
      toTeamId: row.to_team_id ?? null,
      note: row.note ?? null,
      checklist: parseChecklistJson(row.checklist_json),
      gitBranch: row.git_branch ?? null,
      isDirty:
        row.is_dirty === null || row.is_dirty === undefined ? null : Number(row.is_dirty) === 1,
      dirtyFileCount:
        row.dirty_file_count === null || row.dirty_file_count === undefined
          ? null
          : toNonNegInt(Number(row.dirty_file_count)),
      prUrl: row.pr_url ?? null,
      resultSummarySnapshot: row.result_summary_snapshot ?? null,
      changedFiles: parseStringListJson(row.changed_files_json),
      createdAt: row.created_at,
      ...(lineageId ? { lineageId } : {}),
      ...(sourceHostId ? { sourceHostId } : {}),
      ...(targetHostId ? { targetHostId } : {}),
      ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
    };
  }

  private mapHandoffAnnotationRow(row: HandoffAnnotationRow): HandoffAnnotation {
    const anchorType: HandoffAnnotationAnchorType =
      row.anchor_type === "section" || row.anchor_type === "file" ? row.anchor_type : "general";
    const kind: HandoffAnnotationKind =
      row.kind === "action_required" || row.kind === "question" ? row.kind : "note";
    const status: HandoffAnnotationStatus = row.status === "resolved" ? "resolved" : "open";

    return {
      annotationId: row.annotation_id,
      workspaceId: row.workspace_id,
      handoffId: row.handoff_id ?? null,
      anchorType,
      anchorKey: row.anchor_key,
      kind,
      status,
      authorId: row.author_id,
      authorName: row.author_name,
      authorTeamId: row.author_team_id ?? null,
      body: row.body,
      resolutionNote: row.resolution_note ?? null,
      resolvedById: row.resolved_by_id ?? null,
      resolvedByName: row.resolved_by_name ?? null,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at ?? null,
    };
  }

  appendHandoffEvent(input: AppendHandoffEventInput): HandoffEvent {
    const workspaceId = input.workspaceId.trim();
    if (!workspaceId) {
      throw new Error("workspaceId is required for appendHandoffEvent");
    }
    const handoffId =
      input.handoffId?.trim() || `hof_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const createdAt = input.createdAt?.trim() || new Date().toISOString();
    const fromOwnerId = input.fromOwnerId?.trim() || null;
    const fromOwnerName = input.fromOwnerName?.trim() || null;
    const fromTeamId = normalizeTeamSlug(input.fromTeamId);
    const toMemberId = input.toTargetKind === "member" ? input.toMemberId?.trim() || null : null;
    const toMemberName =
      input.toTargetKind === "member" ? input.toMemberName?.trim() || toMemberId : null;
    const toTeamId = normalizeTeamSlug(input.toTeamId);
    const note = sanitizeMultilineRedacted(input.note, MAX_HANDOFF_NOTE_CODE_POINTS);
    const checklist = sanitizeChecklistItems(input.checklist);
    const checklistJson = checklist.length > 0 ? JSON.stringify(checklist) : null;
    const gitBranch = input.gitBranch?.trim() || null;
    const isDirty = typeof input.isDirty === "boolean" ? Number(input.isDirty) : null;
    const dirtyFileCount =
      typeof input.dirtyFileCount === "number" && Number.isFinite(input.dirtyFileCount)
        ? toNonNegInt(input.dirtyFileCount)
        : null;
    const prUrl =
      typeof input.prUrl === "string" && input.prUrl.trim()
        ? redactSecrets(input.prUrl.trim())
        : null;
    const resultSummarySnapshot = sanitizeMultilineRedacted(
      input.resultSummarySnapshot,
      MAX_HANDOFF_RESULT_SUMMARY_CODE_POINTS,
    );
    const changedFiles = Array.isArray(input.changedFiles)
      ? Array.from(
          new Set(
            input.changedFiles
              .filter((f): f is string => typeof f === "string")
              .map((f) => f.trim())
              .filter(Boolean),
          ),
        ).slice(0, MAX_HANDOFF_CHANGED_FILES)
      : [];
    const changedFilesJson = changedFiles.length > 0 ? JSON.stringify(changedFiles) : null;
    const lineageId = sanitizeLineageId(input.lineageId);
    const sourceHostId = input.sourceHostId?.trim() || null;
    const targetHostId = input.targetHostId?.trim() || null;
    const targetWorkspaceId = input.targetWorkspaceId?.trim() || null;

    const maxSeqStmt = this.stmt(
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM handoff_events WHERE workspace_id = ?`,
    );
    const insertEventStmt = this.stmt(`
      INSERT INTO handoff_events (
        handoff_id, workspace_id, seq, action_kind, status,
        from_owner_id, from_owner_name, from_team_id,
        to_target_kind, to_member_id, to_member_name, to_team_id,
        note, checklist_json, git_branch, is_dirty, dirty_file_count,
        pr_url, result_summary_snapshot, changed_files_json, created_at,
        lineage_id, source_host_id, target_host_id, target_workspace_id
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `);
    const upsertLegacyStmt = this.stmt(`
      INSERT INTO workspace_handoffs (
        workspace_id, previous_owner_id, previous_owner_name,
        current_owner_id, current_owner_name, assigned_at, lineage_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET
        previous_owner_id = excluded.previous_owner_id,
        previous_owner_name = excluded.previous_owner_name,
        current_owner_id = excluded.current_owner_id,
        current_owner_name = excluded.current_owner_name,
        assigned_at = excluded.assigned_at,
        lineage_id = COALESCE(excluded.lineage_id, workspace_handoffs.lineage_id)
    `);

    let seq = 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const seqRow = maxSeqStmt.get(workspaceId) as { max_seq?: number | null } | undefined;
      seq = (Number(seqRow?.max_seq) || 0) + 1;

      insertEventStmt.run(
        handoffId,
        workspaceId,
        seq,
        input.actionKind,
        input.status,
        fromOwnerId,
        fromOwnerName,
        fromTeamId,
        input.toTargetKind,
        toMemberId,
        toMemberName,
        toTeamId,
        note,
        checklistJson,
        gitBranch,
        isDirty,
        dirtyFileCount,
        prUrl,
        resultSummarySnapshot,
        changedFilesJson,
        createdAt,
        lineageId,
        sourceHostId,
        targetHostId,
        targetWorkspaceId,
      );

      upsertLegacyStmt.run(
        workspaceId,
        fromOwnerId,
        fromOwnerName,
        input.toTargetKind === "member" ? toMemberId : null,
        input.toTargetKind === "member" ? toMemberName : null,
        createdAt,
        lineageId,
      );

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return {
      handoffId,
      workspaceId,
      seq,
      actionKind: input.actionKind,
      status: input.status,
      fromOwnerId,
      fromOwnerName,
      fromTeamId,
      toTargetKind: input.toTargetKind,
      toMemberId,
      toMemberName,
      toTeamId,
      note,
      checklist,
      gitBranch,
      isDirty: isDirty === null ? null : isDirty === 1,
      dirtyFileCount,
      prUrl,
      resultSummarySnapshot,
      changedFiles,
      createdAt,
      ...(lineageId ? { lineageId } : {}),
      ...(sourceHostId ? { sourceHostId } : {}),
      ...(targetHostId ? { targetHostId } : {}),
      ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
    };
  }

  listWorkspaceHandoffEvents(workspaceId: string, options?: { limit?: number }): HandoffEvent[] {
    const trimmedId = workspaceId.trim();
    if (!trimmedId) {
      return [];
    }
    const limit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 50)));
    const rows = this.stmt(
      `
        SELECT
          handoff_id, workspace_id, seq, action_kind, status,
          from_owner_id, from_owner_name, from_team_id,
          to_target_kind, to_member_id, to_member_name, to_team_id,
          note, checklist_json, git_branch, is_dirty, dirty_file_count,
          pr_url, result_summary_snapshot, changed_files_json, created_at,
          lineage_id, source_host_id, target_host_id, target_workspace_id
        FROM handoff_events
        WHERE workspace_id = ?
        ORDER BY seq DESC, created_at DESC
        LIMIT ?
      `,
    ).all(trimmedId, limit) as unknown as HandoffEventRow[];
    return rows.map((row) => this.mapHandoffEventRow(row));
  }

  getLatestHandoffEvent(workspaceId: string): HandoffEvent | null {
    const events = this.listWorkspaceHandoffEvents(workspaceId, { limit: 1 });
    return events[0] ?? null;
  }

  getLatestHandoffEventsByWorkspaceIds(
    workspaceIds?: readonly string[],
  ): Map<string, HandoffEvent> {
    const result = new Map<string, HandoffEvent>();
    if (workspaceIds !== undefined) {
      const uniqueIds = Array.from(
        new Set(workspaceIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
      );
      if (uniqueIds.length === 0) {
        return result;
      }
      const chunkSize = 400;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = this.stmt(
          `
            SELECT
              e.handoff_id, e.workspace_id, e.seq, e.action_kind, e.status,
              e.from_owner_id, e.from_owner_name, e.from_team_id,
              e.to_target_kind, e.to_member_id, e.to_member_name, e.to_team_id,
              e.note, e.checklist_json, e.git_branch, e.is_dirty, e.dirty_file_count,
              e.pr_url, e.result_summary_snapshot, e.changed_files_json, e.created_at,
              e.lineage_id, e.source_host_id, e.target_host_id, e.target_workspace_id
            FROM handoff_events e
            INNER JOIN (
              SELECT workspace_id, MAX(seq) AS max_seq
              FROM handoff_events
              WHERE workspace_id IN (${placeholders})
              GROUP BY workspace_id
            ) latest ON latest.workspace_id = e.workspace_id AND latest.max_seq = e.seq
          `,
        ).all(...chunk) as unknown as HandoffEventRow[];
        for (const row of rows) {
          result.set(row.workspace_id, this.mapHandoffEventRow(row));
        }
      }
      return result;
    }

    const rows = this.stmt(
      `
        SELECT
          e.handoff_id, e.workspace_id, e.seq, e.action_kind, e.status,
          e.from_owner_id, e.from_owner_name, e.from_team_id,
          e.to_target_kind, e.to_member_id, e.to_member_name, e.to_team_id,
          e.note, e.checklist_json, e.git_branch, e.is_dirty, e.dirty_file_count,
          e.pr_url, e.result_summary_snapshot, e.changed_files_json, e.created_at,
          e.lineage_id, e.source_host_id, e.target_host_id, e.target_workspace_id
        FROM handoff_events e
        INNER JOIN (
          SELECT workspace_id, MAX(seq) AS max_seq
          FROM handoff_events
          GROUP BY workspace_id
        ) latest ON latest.workspace_id = e.workspace_id AND latest.max_seq = e.seq
      `,
    ).all() as unknown as HandoffEventRow[];
    for (const row of rows) {
      result.set(row.workspace_id, this.mapHandoffEventRow(row));
    }
    return result;
  }

  deriveSuggestedReturnTarget(
    workspaceId: string,
    options?: {
      actorMemberId?: string | null;
      rosterMembers?: readonly TeamMemberProfile[];
      currentHostId?: string | null;
      resolveHostLabel?: (hostId: string) => string | null | undefined;
    },
  ): HandoffSuggestedReturnTarget | null {
    const events = this.listWorkspaceHandoffEvents(workspaceId, { limit: 100 });
    if (events.length === 0) {
      return null;
    }

    const actorId = options?.actorMemberId?.trim() || null;
    const currentHostId = options?.currentHostId?.trim() || null;
    const roster = options?.rosterMembers ?? this.getRosterMembers?.() ?? [];
    const enabledMemberById = new Map<string, TeamMemberProfile>();
    for (const member of roster) {
      if (member.enabled !== false) {
        enabledMemberById.set(member.id, member);
      }
    }

    for (const ev of events) {
      const fromId = ev.fromOwnerId?.trim() || null;
      const fromTeam = normalizeTeamSlug(ev.fromTeamId);
      const evSourceHostId = ev.sourceHostId?.trim() || null;
      const isCrossHostOrigin =
        Boolean(evSourceHostId) && (!currentHostId || evSourceHostId !== currentHostId);
      const hostLabel =
        isCrossHostOrigin && evSourceHostId
          ? options?.resolveHostLabel?.(evSourceHostId)?.trim() || undefined
          : undefined;

      if (fromId) {
        if (actorId && fromId === actorId) {
          continue;
        }
        const enabledMember = enabledMemberById.get(fromId);
        if (enabledMember) {
          const memberTeam =
            fromTeam ??
            (enabledMember.teams?.length ? normalizeTeamSlug(enabledMember.teams[0]) : null);
          return {
            targetKind: "member",
            memberId: enabledMember.id,
            memberName: enabledMember.name,
            teamId: memberTeam,
            sourceHandoffId: ev.handoffId,
          };
        }
        if (isCrossHostOrigin && evSourceHostId) {
          return {
            targetKind: "member",
            memberId: fromId,
            memberName: ev.fromOwnerName?.trim() || fromId,
            teamId: fromTeam,
            sourceHandoffId: ev.handoffId,
            hostId: evSourceHostId,
            ...(hostLabel ? { hostLabel } : {}),
          };
        }
        if (fromTeam) {
          return {
            targetKind: "team",
            memberId: null,
            memberName: null,
            teamId: fromTeam,
            sourceHandoffId: ev.handoffId,
          };
        }
        continue;
      }

      if (fromTeam) {
        return {
          targetKind: "team",
          memberId: null,
          memberName: null,
          teamId: fromTeam,
          sourceHandoffId: ev.handoffId,
          ...(isCrossHostOrigin && evSourceHostId ? { hostId: evSourceHostId } : {}),
          ...(hostLabel ? { hostLabel } : {}),
        };
      }
    }

    return null;
  }

  mergeCrossHostHandoffContext(input: MergeCrossHostHandoffContextInput): {
    insertedEvents: HandoffEvent[];
    mergedAnnotationCount: number;
  } {
    const workspaceId = input.workspaceId.trim();
    const lineageId = sanitizeLineageId(input.lineageId) ?? input.lineageId.trim();
    if (!workspaceId) {
      throw new Error("workspaceId is required for mergeCrossHostHandoffContext");
    }

    const sortedEvents = [...input.events].sort(
      (a, b) => a.seq - b.seq || compareIsoTimestamps(a.createdAt, b.createdAt),
    );

    const checkEventStmt = this.stmt(`SELECT 1 AS found FROM handoff_events WHERE handoff_id = ?`);
    const maxSeqStmt = this.stmt(
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM handoff_events WHERE workspace_id = ?`,
    );
    const insertEventStmt = this.stmt(`
      INSERT INTO handoff_events (
        handoff_id, workspace_id, seq, action_kind, status,
        from_owner_id, from_owner_name, from_team_id,
        to_target_kind, to_member_id, to_member_name, to_team_id,
        note, checklist_json, git_branch, is_dirty, dirty_file_count,
        pr_url, result_summary_snapshot, changed_files_json, created_at,
        lineage_id, source_host_id, target_host_id, target_workspace_id
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `);
    const upsertLegacyStmt = this.stmt(`
      INSERT INTO workspace_handoffs (
        workspace_id, previous_owner_id, previous_owner_name,
        current_owner_id, current_owner_name, assigned_at,
        lineage_id, migrated_to_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(workspace_id) DO UPDATE SET
        previous_owner_id = excluded.previous_owner_id,
        previous_owner_name = excluded.previous_owner_name,
        current_owner_id = excluded.current_owner_id,
        current_owner_name = excluded.current_owner_name,
        assigned_at = excluded.assigned_at,
        lineage_id = COALESCE(excluded.lineage_id, workspace_handoffs.lineage_id),
        migrated_to_json = NULL
    `);
    const clearLegacyMigrationStmt = this.stmt(`
      UPDATE workspace_handoffs
      SET migrated_to_json = NULL,
          lineage_id = COALESCE(?, lineage_id)
      WHERE workspace_id = ?
    `);
    const checkAnnStmt = this.stmt(
      `SELECT workspace_id, status, created_at, resolved_at FROM handoff_annotations WHERE annotation_id = ?`,
    );
    const insertAnnStmt = this.stmt(`
      INSERT INTO handoff_annotations (
        annotation_id, workspace_id, handoff_id,
        anchor_type, anchor_key, kind, status,
        author_id, author_name, author_team_id,
        body, resolution_note, resolved_by_id, resolved_by_name,
        created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateAnnResolvedStmt = this.stmt(`
      UPDATE handoff_annotations
      SET status = ?,
          resolution_note = ?,
          resolved_by_id = ?,
          resolved_by_name = ?,
          resolved_at = ?
      WHERE annotation_id = ? AND workspace_id = ?
    `);

    const insertedEvents: HandoffEvent[] = [];
    let mergedAnnotationCount = 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const seqRow = maxSeqStmt.get(workspaceId) as { max_seq?: number | null } | undefined;
      let nextSeq = (Number(seqRow?.max_seq) || 0) + 1;

      const appendRow = (evInput: AppendHandoffEventInput & { handoffId: string }) => {
        const exists = checkEventStmt.get(evInput.handoffId) as { found?: number } | undefined;
        if (exists) {
          return;
        }
        const seq = nextSeq++;
        const createdAt = evInput.createdAt?.trim() || new Date().toISOString();
        const fromOwnerId = evInput.fromOwnerId?.trim() || null;
        const fromOwnerName = evInput.fromOwnerName?.trim() || null;
        const fromTeamId = normalizeTeamSlug(evInput.fromTeamId);
        const toMemberId =
          evInput.toTargetKind === "member" ? evInput.toMemberId?.trim() || null : null;
        const toMemberName =
          evInput.toTargetKind === "member" ? evInput.toMemberName?.trim() || toMemberId : null;
        const toTeamId = normalizeTeamSlug(evInput.toTeamId);
        const note = sanitizeMultilineRedacted(evInput.note, MAX_HANDOFF_NOTE_CODE_POINTS);
        const checklist = sanitizeChecklistItems(evInput.checklist);
        const checklistJson = checklist.length > 0 ? JSON.stringify(checklist) : null;
        const gitBranch = evInput.gitBranch?.trim() || null;
        const isDirty = typeof evInput.isDirty === "boolean" ? Number(evInput.isDirty) : null;
        const dirtyFileCount =
          typeof evInput.dirtyFileCount === "number" && Number.isFinite(evInput.dirtyFileCount)
            ? toNonNegInt(evInput.dirtyFileCount)
            : null;
        const prUrl =
          typeof evInput.prUrl === "string" && evInput.prUrl.trim()
            ? redactSecrets(evInput.prUrl.trim())
            : null;
        const resultSummarySnapshot = sanitizeMultilineRedacted(
          evInput.resultSummarySnapshot,
          MAX_HANDOFF_RESULT_SUMMARY_CODE_POINTS,
        );
        const changedFiles = Array.isArray(evInput.changedFiles)
          ? Array.from(
              new Set(
                evInput.changedFiles
                  .filter((f): f is string => typeof f === "string")
                  .map((f) => f.trim())
                  .filter(Boolean),
              ),
            ).slice(0, MAX_HANDOFF_CHANGED_FILES)
          : [];
        const changedFilesJson = changedFiles.length > 0 ? JSON.stringify(changedFiles) : null;
        const evLineage = sanitizeLineageId(evInput.lineageId) ?? lineageId;
        const sourceHostId = evInput.sourceHostId?.trim() || null;
        const targetHostId = evInput.targetHostId?.trim() || null;
        const targetWorkspaceId = evInput.targetWorkspaceId?.trim() || null;

        insertEventStmt.run(
          evInput.handoffId,
          workspaceId,
          seq,
          evInput.actionKind,
          evInput.status,
          fromOwnerId,
          fromOwnerName,
          fromTeamId,
          evInput.toTargetKind,
          toMemberId,
          toMemberName,
          toTeamId,
          note,
          checklistJson,
          gitBranch,
          isDirty,
          dirtyFileCount,
          prUrl,
          resultSummarySnapshot,
          changedFilesJson,
          createdAt,
          evLineage,
          sourceHostId,
          targetHostId,
          targetWorkspaceId,
        );

        upsertLegacyStmt.run(
          workspaceId,
          fromOwnerId,
          fromOwnerName,
          evInput.toTargetKind === "member" ? toMemberId : null,
          evInput.toTargetKind === "member" ? toMemberName : null,
          createdAt,
          evLineage,
        );

        insertedEvents.push({
          handoffId: evInput.handoffId,
          workspaceId,
          seq,
          actionKind: evInput.actionKind,
          status: evInput.status,
          fromOwnerId,
          fromOwnerName,
          fromTeamId,
          toTargetKind: evInput.toTargetKind,
          toMemberId,
          toMemberName,
          toTeamId,
          note,
          checklist,
          gitBranch,
          isDirty: isDirty === null ? null : isDirty === 1,
          dirtyFileCount,
          prUrl,
          resultSummarySnapshot,
          changedFiles,
          createdAt,
          ...(evLineage ? { lineageId: evLineage } : {}),
          ...(sourceHostId ? { sourceHostId } : {}),
          ...(targetHostId ? { targetHostId } : {}),
          ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
        });
      };

      for (const ev of sortedEvents) {
        appendRow({
          handoffId: ev.handoffId,
          workspaceId,
          actionKind: ev.actionKind,
          status: ev.status,
          fromOwnerId: ev.fromOwnerId,
          fromOwnerName: ev.fromOwnerName,
          fromTeamId: ev.fromTeamId,
          toTargetKind: ev.toTargetKind,
          toMemberId: ev.toMemberId,
          toMemberName: ev.toMemberName,
          toTeamId: ev.toTeamId,
          note: ev.note,
          checklist: ev.checklist,
          gitBranch: ev.gitBranch,
          isDirty: ev.isDirty,
          dirtyFileCount: ev.dirtyFileCount,
          prUrl: ev.prUrl,
          resultSummarySnapshot: ev.resultSummarySnapshot,
          changedFiles: ev.changedFiles,
          createdAt: ev.createdAt,
          lineageId: ev.lineageId ?? lineageId,
          sourceHostId: ev.sourceHostId ?? null,
          targetHostId: ev.targetHostId ?? null,
          targetWorkspaceId: ev.targetWorkspaceId ?? null,
        });
      }

      if (input.incomingEvent) {
        const incomingId =
          input.incomingEvent.handoffId?.trim() ||
          `hof_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
        appendRow({
          ...input.incomingEvent,
          handoffId: incomingId,
          workspaceId,
          lineageId: input.incomingEvent.lineageId ?? lineageId,
        });
      }

      if (insertedEvents.length === 0) {
        clearLegacyMigrationStmt.run(lineageId || null, workspaceId);
      }

      for (const ann of input.annotations) {
        const existingAnn = checkAnnStmt.get(ann.annotationId) as
          | {
              workspace_id: string;
              status: string;
              created_at: string;
              resolved_at: string | null;
            }
          | undefined;
        const body = sanitizeMultilineRedacted(ann.body, MAX_HANDOFF_ANNOTATION_BODY_CODE_POINTS);
        if (!body) continue;
        const resolutionNote = sanitizeMultilineRedacted(
          ann.resolutionNote,
          MAX_HANDOFF_RESOLUTION_NOTE_CODE_POINTS,
        );
        if (!existingAnn) {
          insertAnnStmt.run(
            ann.annotationId,
            workspaceId,
            ann.handoffId ?? null,
            ann.anchorType,
            truncateCodePoints(ann.anchorKey.trim(), 400),
            ann.kind,
            ann.status,
            ann.authorId.trim(),
            ann.authorName.trim() || ann.authorId.trim(),
            normalizeTeamSlug(ann.authorTeamId),
            body,
            resolutionNote,
            ann.resolvedById ?? null,
            ann.resolvedByName ?? null,
            ann.createdAt,
            ann.resolvedAt ?? null,
          );
          mergedAnnotationCount += 1;
        } else if (existingAnn.workspace_id === workspaceId && existingAnn.status !== ann.status) {
          const localTs = existingAnn.resolved_at || existingAnn.created_at;
          const incomingTs = ann.resolvedAt ?? ann.createdAt;
          const cmp = compareIsoTimestamps(incomingTs, localTs);
          const shouldUpdate =
            cmp > 0 ||
            (cmp === 0 && ann.status === "resolved" && existingAnn.status !== "resolved");
          if (shouldUpdate) {
            updateAnnResolvedStmt.run(
              ann.status,
              resolutionNote,
              ann.resolvedById ?? null,
              ann.resolvedByName ?? null,
              ann.resolvedAt ?? null,
              ann.annotationId,
              workspaceId,
            );
            mergedAnnotationCount += 1;
          }
        }
      }

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    return { insertedEvents, mergedAnnotationCount };
  }

  upsertCrossHostTransfer(record: {
    transferId: string;
    status: CrossHostTransferStatus;
    importResult?: CrossHostImportResult | null;
    errorCode?: CrossHostErrorCode | null;
    message?: string | null;
    updatedAt?: string;
  }): CrossHostTransferRecord {
    const updatedAt = record.updatedAt?.trim() || new Date().toISOString();
    const importResult = record.importResult ?? null;
    const importResultJson = importResult ? JSON.stringify(importResult) : null;
    const errorCode = record.errorCode ?? null;
    const message = record.message ?? null;

    this.stmt(
      `
        INSERT INTO cross_host_transfers (
          transfer_id, status, import_result_json, error_code, message, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(transfer_id) DO UPDATE SET
          status = excluded.status,
          import_result_json = COALESCE(excluded.import_result_json, cross_host_transfers.import_result_json),
          error_code = excluded.error_code,
          message = excluded.message,
          updated_at = excluded.updated_at
      `,
    ).run(record.transferId, record.status, importResultJson, errorCode, message, updatedAt);

    return {
      transferId: record.transferId,
      status: record.status,
      importResult,
      errorCode,
      message,
      updatedAt,
    };
  }

  getCrossHostTransfer(transferId: string): CrossHostTransferRecord | null {
    const trimmed = transferId.trim();
    if (!trimmed) return null;
    const row = this.stmt(
      `
        SELECT transfer_id, status, import_result_json, error_code, message, updated_at
        FROM cross_host_transfers
        WHERE transfer_id = ?
      `,
    ).get(trimmed) as
      | {
          transfer_id: string;
          status: string;
          import_result_json: string | null;
          error_code: string | null;
          message: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;

    let importResult: CrossHostImportResult | null = null;
    if (row.import_result_json) {
      try {
        const parsed = CrossHostImportResultSchema.safeParse(JSON.parse(row.import_result_json));
        if (parsed.success) {
          importResult = parsed.data;
        }
      } catch {
        importResult = null;
      }
    }

    const status: CrossHostTransferStatus =
      row.status === "importing" || row.status === "succeeded" || row.status === "failed"
        ? row.status
        : "pending";

    return {
      transferId: row.transfer_id,
      status,
      importResult,
      errorCode: (row.error_code as CrossHostErrorCode | null) ?? null,
      message: row.message ?? null,
      updatedAt: row.updated_at,
    };
  }

  saveCrossHostSourceCommit(record: {
    transferId: string;
    workspaceId: string;
    archived: boolean;
    migratedTo: MigratedToMetadata;
    event: HandoffEvent | null;
    committedAt?: string;
  }): CrossHostSourceCommitRecord {
    const committedAt = record.committedAt?.trim() || new Date().toISOString();
    const migratedToJson = JSON.stringify(record.migratedTo);
    const eventJson = record.event ? JSON.stringify(record.event) : null;
    this.stmt(
      `
        INSERT INTO cross_host_source_commits (
          transfer_id, workspace_id, archived, migrated_to_json, event_json, committed_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(transfer_id) DO UPDATE SET
          workspace_id = excluded.workspace_id,
          archived = excluded.archived,
          migrated_to_json = excluded.migrated_to_json,
          event_json = COALESCE(excluded.event_json, cross_host_source_commits.event_json),
          committed_at = excluded.committed_at
      `,
    ).run(
      record.transferId,
      record.workspaceId,
      record.archived ? 1 : 0,
      migratedToJson,
      eventJson,
      committedAt,
    );
    return {
      transferId: record.transferId,
      workspaceId: record.workspaceId,
      archived: record.archived,
      migratedTo: record.migratedTo,
      event: record.event,
      committedAt,
    };
  }

  getCrossHostSourceCommit(transferId: string): CrossHostSourceCommitRecord | null {
    const trimmed = transferId.trim();
    if (!trimmed) return null;
    const row = this.stmt(
      `
        SELECT transfer_id, workspace_id, archived, migrated_to_json, event_json, committed_at
        FROM cross_host_source_commits
        WHERE transfer_id = ?
      `,
    ).get(trimmed) as
      | {
          transfer_id: string;
          workspace_id: string;
          archived: number;
          migrated_to_json: string;
          event_json: string | null;
          committed_at: string;
        }
      | undefined;
    if (!row) return null;

    let migratedTo: MigratedToMetadata | null = null;
    try {
      const parsed = MigratedToMetadataSchema.safeParse(JSON.parse(row.migrated_to_json));
      if (parsed.success) migratedTo = parsed.data;
    } catch {
      migratedTo = null;
    }
    if (!migratedTo) return null;

    let event: HandoffEvent | null = null;
    if (row.event_json) {
      try {
        const parsedEv = HandoffEventSchema.safeParse(JSON.parse(row.event_json));
        if (parsedEv.success) event = parsedEv.data;
      } catch {
        event = null;
      }
    }

    return {
      transferId: row.transfer_id,
      workspaceId: row.workspace_id,
      archived: row.archived === 1,
      migratedTo,
      event,
      committedAt: row.committed_at,
    };
  }

  addHandoffAnnotation(input: AddHandoffAnnotationInput): HandoffAnnotation {
    const workspaceId = input.workspaceId.trim();
    const anchorKey = truncateCodePoints(input.anchorKey.trim(), 400);
    const authorId = input.authorId.trim();
    const authorName = input.authorName.trim() || authorId;
    const body = sanitizeMultilineRedacted(input.body, MAX_HANDOFF_ANNOTATION_BODY_CODE_POINTS);

    if (!workspaceId) {
      throw new Error("workspaceId is required for addHandoffAnnotation");
    }
    if (!anchorKey) {
      throw new Error("anchorKey is required for addHandoffAnnotation");
    }
    if (!authorId) {
      throw new Error("authorId is required for addHandoffAnnotation");
    }
    if (!body) {
      throw new Error("Annotation body cannot be empty");
    }

    const annotationId =
      input.annotationId?.trim() || `ann_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const handoffId = input.handoffId?.trim() || null;
    const authorTeamId = normalizeTeamSlug(input.authorTeamId);
    const createdAt = input.createdAt?.trim() || new Date().toISOString();

    this.stmt(
      `
        INSERT INTO handoff_annotations (
          annotation_id, workspace_id, handoff_id,
          anchor_type, anchor_key, kind, status,
          author_id, author_name, author_team_id,
          body, resolution_note, resolved_by_id, resolved_by_name,
          created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)
      `,
    ).run(
      annotationId,
      workspaceId,
      handoffId,
      input.anchorType,
      anchorKey,
      input.kind,
      authorId,
      authorName,
      authorTeamId,
      body,
      createdAt,
    );

    return {
      annotationId,
      workspaceId,
      handoffId,
      anchorType: input.anchorType,
      anchorKey,
      kind: input.kind,
      status: "open",
      authorId,
      authorName,
      authorTeamId,
      body,
      resolutionNote: null,
      resolvedById: null,
      resolvedByName: null,
      createdAt,
      resolvedAt: null,
    };
  }

  resolveHandoffAnnotation(input: ResolveHandoffAnnotationInput): HandoffAnnotation | null {
    const annotationId = input.annotationId.trim();
    if (!annotationId) {
      return null;
    }

    const existing = this.stmt(
      `
        SELECT
          annotation_id, workspace_id, handoff_id,
          anchor_type, anchor_key, kind, status,
          author_id, author_name, author_team_id,
          body, resolution_note, resolved_by_id, resolved_by_name,
          created_at, resolved_at
        FROM handoff_annotations
        WHERE annotation_id = ?
      `,
    ).get(annotationId) as unknown as HandoffAnnotationRow | undefined;

    if (!existing) {
      return null;
    }
    if (input.workspaceId && existing.workspace_id !== input.workspaceId.trim()) {
      return null;
    }

    if (input.status === "resolved") {
      const resolvedAt = input.resolvedAt?.trim() || new Date().toISOString();
      const resolvedById = input.actorId.trim();
      const resolvedByName = input.actorName.trim() || resolvedById;
      const resolutionNote = sanitizeMultilineRedacted(
        input.resolutionNote,
        MAX_HANDOFF_RESOLUTION_NOTE_CODE_POINTS,
      );

      this.stmt(
        `
          UPDATE handoff_annotations
          SET status = 'resolved',
              resolution_note = ?,
              resolved_by_id = ?,
              resolved_by_name = ?,
              resolved_at = ?
          WHERE annotation_id = ?
        `,
      ).run(resolutionNote, resolvedById, resolvedByName, resolvedAt, annotationId);

      return this.mapHandoffAnnotationRow({
        ...existing,
        status: "resolved",
        resolution_note: resolutionNote,
        resolved_by_id: resolvedById,
        resolved_by_name: resolvedByName,
        resolved_at: resolvedAt,
      });
    }

    // Reopen annotation
    this.stmt(
      `
        UPDATE handoff_annotations
        SET status = 'open',
            resolution_note = NULL,
            resolved_by_id = NULL,
            resolved_by_name = NULL,
            resolved_at = NULL
        WHERE annotation_id = ?
      `,
    ).run(annotationId);

    return this.mapHandoffAnnotationRow({
      ...existing,
      status: "open",
      resolution_note: null,
      resolved_by_id: null,
      resolved_by_name: null,
      resolved_at: null,
    });
  }

  listWorkspaceAnnotations(
    workspaceId: string,
    options?: { status?: HandoffAnnotationStatus },
  ): HandoffAnnotation[] {
    const trimmedId = workspaceId.trim();
    if (!trimmedId) {
      return [];
    }

    if (options?.status) {
      const rows = this.stmt(
        `
          SELECT
            annotation_id, workspace_id, handoff_id,
            anchor_type, anchor_key, kind, status,
            author_id, author_name, author_team_id,
            body, resolution_note, resolved_by_id, resolved_by_name,
            created_at, resolved_at
          FROM handoff_annotations
          WHERE workspace_id = ? AND status = ?
          ORDER BY created_at ASC, rowid ASC
        `,
      ).all(trimmedId, options.status) as unknown as HandoffAnnotationRow[];
      return rows.map((row) => this.mapHandoffAnnotationRow(row));
    }

    const rows = this.stmt(
      `
        SELECT
          annotation_id, workspace_id, handoff_id,
          anchor_type, anchor_key, kind, status,
          author_id, author_name, author_team_id,
          body, resolution_note, resolved_by_id, resolved_by_name,
          created_at, resolved_at
        FROM handoff_annotations
        WHERE workspace_id = ?
        ORDER BY created_at ASC, rowid ASC
      `,
    ).all(trimmedId) as unknown as HandoffAnnotationRow[];
    return rows.map((row) => this.mapHandoffAnnotationRow(row));
  }

  getAnnotationCountsByWorkspaceIds(
    workspaceIds?: readonly string[],
  ): Map<string, WorkspaceAnnotationCounts> {
    interface CountRow {
      workspace_id: string;
      open_count: number | null;
      open_action_required_count: number | null;
    }

    const result = new Map<string, WorkspaceAnnotationCounts>();
    const mapRow = (row: CountRow) => {
      result.set(row.workspace_id, {
        openAnnotationCount: toNonNegInt(Number(row.open_count) || 0),
        openActionRequiredCount: toNonNegInt(Number(row.open_action_required_count) || 0),
      });
    };

    if (workspaceIds !== undefined) {
      const uniqueIds = Array.from(
        new Set(workspaceIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
      );
      if (uniqueIds.length === 0) {
        return result;
      }
      const chunkSize = 400;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = this.stmt(
          `
            SELECT
              workspace_id,
              COUNT(*) AS open_count,
              SUM(CASE WHEN kind = 'action_required' THEN 1 ELSE 0 END) AS open_action_required_count
            FROM handoff_annotations
            WHERE status = 'open' AND workspace_id IN (${placeholders})
            GROUP BY workspace_id
          `,
        ).all(...chunk) as unknown as CountRow[];
        for (const row of rows) {
          mapRow(row);
        }
      }
      return result;
    }

    const rows = this.stmt(
      `
        SELECT
          workspace_id,
          COUNT(*) AS open_count,
          SUM(CASE WHEN kind = 'action_required' THEN 1 ELSE 0 END) AS open_action_required_count
        FROM handoff_annotations
        WHERE status = 'open'
        GROUP BY workspace_id
      `,
    ).all() as unknown as CountRow[];
    for (const row of rows) {
      mapRow(row);
    }
    return result;
  }

  backfillZeroCostTurns(options?: { readonly dryRun?: boolean }): {
    scannedTurns: number;
    matchedTurns: number;
    updatedTurns: number;
    totalAddedCostUsd: number;
  } {
    if (!this.estimateTurnCost) {
      return { scannedTurns: 0, matchedTurns: 0, updatedTurns: 0, totalAddedCostUsd: 0 };
    }

    const dryRun = Boolean(options?.dryRun);
    const candidates = this.stmt(
      `
        SELECT id, date, owner_id, provider, model, input_tokens, cached_input_tokens, output_tokens
        FROM turn_events
        WHERE cost_usd = 0 AND (input_tokens > 0 OR output_tokens > 0)
      `,
    ).all() as Array<{
      id: number;
      date: string;
      owner_id: string;
      provider: string;
      model: string | null;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
    }>;

    const updates: Array<{
      id: number;
      date: string;
      ownerId: string;
      provider: string;
      modelForRollup: string;
      costUsd: number;
      costSource: "models_dev" | "override";
    }> = [];
    let totalAddedCostUsd = 0;

    for (const row of candidates) {
      const est = this.estimateTurnCost({
        provider: row.provider,
        model: row.model,
        inputTokens: row.input_tokens,
        cachedInputTokens: row.cached_input_tokens,
        outputTokens: row.output_tokens,
      });
      if (!est || est.costUsd <= 0) {
        continue;
      }
      updates.push({
        id: row.id,
        date: row.date,
        ownerId: row.owner_id,
        provider: row.provider,
        modelForRollup: row.model?.trim() || "unknown",
        costUsd: est.costUsd,
        costSource: est.costSource,
      });
      totalAddedCostUsd += est.costUsd;
    }

    totalAddedCostUsd = roundUsd(totalAddedCostUsd);
    if (dryRun || updates.length === 0) {
      return {
        scannedTurns: candidates.length,
        matchedTurns: updates.length,
        updatedTurns: 0,
        totalAddedCostUsd,
      };
    }

    const updateTurnStmt = this.stmt(
      `UPDATE turn_events SET cost_usd = ?, cost_source = ? WHERE id = ? AND cost_usd = 0`,
    );
    const updateRollupStmt = this.stmt(
      `
        UPDATE daily_rollups
        SET cost_usd = ROUND(cost_usd + ?, 8)
        WHERE date = ? AND owner_id = ? AND provider = ? AND model = ?
      `,
    );

    let updatedTurns = 0;
    let appliedAddedCostUsd = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const u of updates) {
        const res = updateTurnStmt.run(u.costUsd, u.costSource, u.id);
        if (Number(res.changes) > 0) {
          updatedTurns += 1;
          appliedAddedCostUsd += u.costUsd;
          updateRollupStmt.run(u.costUsd, u.date, u.ownerId, u.provider, u.modelForRollup);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }

    return {
      scannedTurns: candidates.length,
      matchedTurns: updates.length,
      updatedTurns,
      totalAddedCostUsd: roundUsd(appliedAddedCostUsd),
    };
  }

  getDailyBotSpendUsd(botId: string, dateStr?: string): number {
    if (!this.db.isOpen) {
      return 0;
    }
    const targetDate = dateStr ?? formatLocalDate(Date.now());
    const row = this.stmt(
      `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM turn_events WHERE workspace_id = ? AND date = ?`,
    ).get(`bot:${botId}`, targetDate) as { total?: number | null } | undefined;
    return roundUsd(Number(row?.total) || 0);
  }

  private buildWorkDigestScope(params: {
    sinceIso: string;
    ownerId?: string | null;
    allowedOwnerIds?: readonly string[] | null;
    includeBotTurns?: boolean;
    allowedBotWorkspaceId?: string | null;
    workspaceIds?: readonly string[] | null;
  }): { whereSql: string; params: Array<string | number> } | null {
    const clauses: string[] = ["timestamp >= ?"];
    const sqlParams: Array<string | number> = [params.sinceIso];

    const uniqueAllowedOwnerIds = params.allowedOwnerIds
      ? Array.from(
          new Set(params.allowedOwnerIds.map((id) => id.trim()).filter((id) => id.length > 0)),
        )
      : null;

    if (!params.includeBotTurns || !params.allowedBotWorkspaceId) {
      if (params.ownerId) {
        clauses.push("owner_id = ?");
        sqlParams.push(params.ownerId);
      } else if (uniqueAllowedOwnerIds) {
        if (uniqueAllowedOwnerIds.length === 0) {
          return null;
        }
        clauses.push(`owner_id IN (${uniqueAllowedOwnerIds.map(() => "?").join(", ")})`);
        sqlParams.push(...uniqueAllowedOwnerIds);
      }
      clauses.push("COALESCE(workspace_id, '') NOT LIKE 'bot:%'");
      clauses.push("owner_kind != 'bot'");
    } else if (params.ownerId) {
      clauses.push(
        "((owner_id = ? AND COALESCE(workspace_id, '') NOT LIKE 'bot:%') OR workspace_id = ?)",
      );
      sqlParams.push(params.ownerId, params.allowedBotWorkspaceId);
    } else if (uniqueAllowedOwnerIds) {
      if (uniqueAllowedOwnerIds.length === 0) {
        clauses.push("workspace_id = ?");
        sqlParams.push(params.allowedBotWorkspaceId);
      } else {
        clauses.push(
          `((owner_id IN (${uniqueAllowedOwnerIds.map(() => "?").join(", ")}) AND COALESCE(workspace_id, '') NOT LIKE 'bot:%') OR workspace_id = ?)`,
        );
        sqlParams.push(...uniqueAllowedOwnerIds, params.allowedBotWorkspaceId);
      }
    } else {
      clauses.push("(COALESCE(workspace_id, '') NOT LIKE 'bot:%' OR workspace_id = ?)");
      sqlParams.push(params.allowedBotWorkspaceId);
    }

    if (params.workspaceIds !== undefined && params.workspaceIds !== null) {
      const uniqueWs = Array.from(
        new Set(params.workspaceIds.map((id) => id.trim()).filter((id) => id.length > 0)),
      );
      if (uniqueWs.length === 0) {
        clauses.push("1 = 0");
      } else {
        clauses.push(`workspace_id IN (${uniqueWs.map(() => "?").join(", ")})`);
        sqlParams.push(...uniqueWs);
      }
    }

    return { whereSql: clauses.join(" AND "), params: sqlParams };
  }

  queryWorkDigest(params: {
    sinceIso: string;
    ownerId?: string | null;
    allowedOwnerIds?: readonly string[] | null;
    includeBotTurns?: boolean;
    allowedBotWorkspaceId?: string | null;
    workspaceIds?: readonly string[] | null;
    limit?: number;
  }): WorkDigestRow[] {
    if (!this.db.isOpen) {
      return [];
    }
    const scope = this.buildWorkDigestScope(params);
    if (!scope) {
      return [];
    }
    const rawLimit =
      typeof params.limit === "number" && Number.isFinite(params.limit) ? params.limit : 40;
    const boundedLimit = Math.max(1, Math.min(MAX_EXPORT_ROWS, Math.floor(rawLimit)));

    const rows = this.db
      .prepare(
        `
          SELECT
            turn_id, timestamp, owner_id, owner_name, owner_kind, workspace_id, branch,
            agent_id, provider, model, outcome, stop_kind, asks_user,
            nudge_kind, nudge_quote, prompt_preview, result_summary,
            changed_files_json, pr_url
          FROM turn_events
          WHERE ${scope.whereSql}
          ORDER BY timestamp DESC, id DESC
          LIMIT ?
        `,
      )
      .all(...scope.params, boundedLimit) as Array<{
      turn_id: string | null;
      timestamp: string;
      owner_id: string;
      owner_name: string;
      owner_kind: string;
      workspace_id: string | null;
      branch: string | null;
      agent_id: string;
      provider: string;
      model: string | null;
      outcome: string;
      stop_kind: string;
      asks_user: number | null;
      nudge_kind: string | null;
      nudge_quote: string | null;
      prompt_preview: string | null;
      result_summary: string | null;
      changed_files_json: string | null;
      pr_url: string | null;
    }>;

    return rows.map((row) => ({
      ...(row.turn_id ? { turnId: row.turn_id } : {}),
      timestamp: row.timestamp,
      ownerId: row.owner_id,
      ownerName: row.owner_name,
      ownerKind: row.owner_kind,
      workspaceId: row.workspace_id,
      branch: row.branch,
      agentId: row.agent_id,
      provider: row.provider,
      model: row.model,
      outcome: row.outcome,
      stopKind: row.stop_kind,
      asksUser: Boolean(row.asks_user),
      nudgeKind: row.nudge_kind,
      nudgeQuote: row.nudge_quote,
      promptPreview: row.prompt_preview,
      resultSummary: row.result_summary,
      changedFiles: parseChangedFilesList(row.changed_files_json),
      prUrl: row.pr_url,
    }));
  }

  countWorkDigest(params: {
    sinceIso: string;
    ownerId?: string | null;
    allowedOwnerIds?: readonly string[] | null;
    includeBotTurns?: boolean;
    allowedBotWorkspaceId?: string | null;
    workspaceIds?: readonly string[] | null;
  }): number {
    if (!this.db.isOpen) {
      return 0;
    }
    const scope = this.buildWorkDigestScope(params);
    if (!scope) {
      return 0;
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM turn_events WHERE ${scope.whereSql}`)
      .get(...scope.params) as { cnt?: number | null } | undefined;
    return toNonNegInt(Number(row?.cnt) || 0);
  }

  queryUsageTurns(params: {
    sinceIso?: string;
    fromDate?: string;
    toDate?: string;
    memberId?: string | null;
    workspaceIds?: readonly string[] | null;
    minCostUsd?: number;
    failedOnly?: boolean;
    limit?: number;
  }): { total: number; turns: UsageTurnSummaryRow[] } {
    if (!this.db.isOpen) {
      return { total: 0, turns: [] };
    }
    const clauses: string[] = [];
    const sqlParams: Array<string | number> = [];

    if (params.fromDate) {
      clauses.push("date >= ?");
      sqlParams.push(params.fromDate);
    } else if (params.sinceIso) {
      clauses.push("timestamp >= ?");
      sqlParams.push(params.sinceIso);
    }

    if (params.toDate) {
      clauses.push("date <= ?");
      sqlParams.push(params.toDate);
    }

    if (params.memberId) {
      clauses.push("owner_id = ?");
      sqlParams.push(params.memberId);
    }

    if (params.workspaceIds) {
      const uniqueWs = Array.from(
        new Set(params.workspaceIds.map((id) => id.trim()).filter((id) => id.length > 0)),
      );
      if (uniqueWs.length === 0) {
        return { total: 0, turns: [] };
      }
      clauses.push(`workspace_id IN (${uniqueWs.map(() => "?").join(", ")})`);
      sqlParams.push(...uniqueWs);
    }

    if (params.failedOnly) {
      clauses.push("(outcome = 'failed' OR stop_kind = 'failed')");
    }

    if (typeof params.minCostUsd === "number" && Number.isFinite(params.minCostUsd)) {
      clauses.push("cost_usd >= ?");
      sqlParams.push(params.minCostUsd);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM turn_events ${whereSql}`)
      .get(...sqlParams) as { cnt?: number | null } | undefined;
    const total = toNonNegInt(Number(countRow?.cnt) || 0);

    const rawLimit =
      typeof params.limit === "number" && Number.isFinite(params.limit) ? params.limit : 50;
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(rawLimit)));
    const rows = this.db
      .prepare(
        `
          SELECT
            turn_id, workspace_id, agent_id, model, outcome, stop_kind,
            input_tokens, cached_input_tokens, output_tokens, tool_call_count,
            nudge_kind, cost_usd, timestamp
          FROM turn_events
          ${whereSql}
          ORDER BY cost_usd DESC, timestamp DESC, id DESC
          LIMIT ?
        `,
      )
      .all(...sqlParams, boundedLimit) as Array<{
      turn_id: string | null;
      workspace_id: string | null;
      agent_id: string;
      model: string | null;
      outcome: string;
      stop_kind: string;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      tool_call_count: number | null;
      nudge_kind: string | null;
      cost_usd: number;
      timestamp: string;
    }>;

    return {
      total,
      turns: rows.map((row) => ({
        turnId: row.turn_id ?? null,
        workspaceId: row.workspace_id ?? null,
        agentId: row.agent_id,
        model: row.model ?? null,
        outcome: row.outcome,
        stopKind: normalizeStopKind(row.stop_kind, row.outcome),
        inputTokens: Number(row.input_tokens) || 0,
        cachedInputTokens: toNonNegInt(Number(row.cached_input_tokens) || 0),
        outputTokens: Number(row.output_tokens) || 0,
        toolCallCount: toNonNegInt(Number(row.tool_call_count) || 0),
        nudgeKind: normalizeNudgeKind(row.nudge_kind),
        totalCostUsd: roundUsd(Number(row.cost_usd) || 0),
        startedAt: row.timestamp,
      })),
    };
  }

  /**
   * Lists un-acked terminal `turn_events` strictly via integer `id` keyset projection.
   * Deliberately omits free-text and PII columns (`prompt_preview`, `result_summary`,
   * `changed_files_json`, `pr_url`, `nudge_quote`, `owner_email`, `owner_name`, `quota_reset_at`).
   */
  listPendingHubTurnEvents(options?: {
    afterId?: number;
    limit?: number;
  }): PendingHubTurnEventRow[] {
    const afterId =
      typeof options?.afterId === "number" &&
      Number.isFinite(options.afterId) &&
      options.afterId > 0
        ? Math.floor(options.afterId)
        : 0;
    const bounded =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 200;
    const rows = this.stmt(
      `SELECT
         id, turn_key, turn_id, dispatch_id, owner_id, owner_kind, workspace_id, agent_id,
         provider, model, outcome, stop_kind, nudge_kind, asks_user,
         duration_ms, input_tokens, cached_input_tokens, output_tokens,
         tool_call_count, cost_usd, cost_source, timestamp
       FROM turn_events
       WHERE id > ?
         AND hub_acked_at IS NULL
         AND turn_key IS NOT NULL
         AND turn_key != ''
         AND LOWER(COALESCE(outcome, '')) NOT IN ${NON_TERMINAL_TURN_OUTCOMES_SQL}
       ORDER BY id ASC
       LIMIT ?`,
    ).all(afterId, bounded) as Array<{
      id: number;
      turn_key: string;
      turn_id: string | null;
      dispatch_id: string | null;
      owner_id: string;
      owner_kind: string;
      workspace_id: string | null;
      agent_id: string;
      provider: string;
      model: string | null;
      outcome: string;
      stop_kind: string;
      nudge_kind: string | null;
      asks_user: number;
      duration_ms: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      tool_call_count: number;
      cost_usd: number;
      cost_source: string;
      timestamp: string;
    }>;
    return rows.map((row) => ({
      id: Number(row.id),
      turnKey: row.turn_key,
      turnId: row.turn_id ?? null,
      dispatchId: row.dispatch_id ?? null,
      ownerId: row.owner_id,
      ownerKind: row.owner_kind,
      workspaceId: row.workspace_id ?? null,
      agentId: row.agent_id,
      provider: row.provider,
      model: row.model ?? null,
      outcome: row.outcome,
      stopKind: row.stop_kind,
      nudgeKind: row.nudge_kind ?? null,
      asksUser: Number(row.asks_user) === 1,
      durationMs: Number(row.duration_ms) || 0,
      inputTokens: Number(row.input_tokens) || 0,
      cachedInputTokens: Number(row.cached_input_tokens) || 0,
      outputTokens: Number(row.output_tokens) || 0,
      toolCallCount: Number(row.tool_call_count) || 0,
      costUsd: Number(row.cost_usd) || 0,
      costSource: row.cost_source,
      timestamp: row.timestamp,
    }));
  }

  /**
   * Lists un-acked `audit_events` strictly via integer `id` keyset projection.
   * Deliberately omits free-text and PII columns (`summary`, `detail`, `actor_name`,
   * `target_owner_name`, `device_reader_id`).
   */
  listPendingHubAuditEvents(options?: {
    afterId?: number;
    limit?: number;
  }): PendingHubAuditEventRow[] {
    const afterId =
      typeof options?.afterId === "number" &&
      Number.isFinite(options.afterId) &&
      options.afterId > 0
        ? Math.floor(options.afterId)
        : 0;
    const bounded =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 200;
    const rows = this.stmt(
      `SELECT
         id, audit_id, category, action, risk_level, actor_source,
         actor_id, target_owner_id, workspace_id, agent_id, request_id,
         is_cross_member, is_persistent, timestamp
       FROM audit_events
       WHERE id > ?
         AND hub_acked_at IS NULL
       ORDER BY id ASC
       LIMIT ?`,
    ).all(afterId, bounded) as Array<{
      id: number;
      audit_id: string;
      category: string;
      action: string;
      risk_level: string;
      actor_source: string;
      actor_id: string | null;
      target_owner_id: string | null;
      workspace_id: string | null;
      agent_id: string | null;
      request_id: string | null;
      is_cross_member: number;
      is_persistent: number;
      timestamp: string;
    }>;
    return rows.map((row) => ({
      id: Number(row.id),
      auditId: row.audit_id,
      category: row.category,
      action: row.action,
      riskLevel: row.risk_level,
      actorSource: row.actor_source,
      actorId: row.actor_id ?? null,
      targetOwnerId: row.target_owner_id ?? null,
      workspaceId: row.workspace_id ?? null,
      agentId: row.agent_id ?? null,
      requestId: row.request_id ?? null,
      isCrossMember: Number(row.is_cross_member) === 1,
      isPersistent: Number(row.is_persistent) === 1,
      timestamp: row.timestamp,
    }));
  }

  forgetAgent(agentId: string): void {
    this.lastSeenUsageByAgent.delete(agentId);
    for (const key of this.turnStarts.keys()) {
      if (key.startsWith(`${agentId}:`)) {
        this.turnStarts.delete(key);
      }
    }
  }

  close(): void {
    this.stmtCache.clear();
    this.commitCache.clear();
    this.commonRepoDirCache.clear();
    if (this.db.isOpen) {
      this.db.close();
    }
  }
}
