import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  ChangedFilesSummarySchema,
  CrossHostImportResultSchema,
  HandoffChecklistItemSchema,
  HandoffEventSchema,
  MigratedToMetadataSchema,
  normalizeTeamSlug,
  sanitizeLineageId,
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
  type MemberModelUsage,
  type MemberTodayBrief,
  type MemberUsageSummary,
  type MigratedToMetadata,
  type RecentTurnRecord,
  type TeamCollabUsageExportInput,
  type TeamCollabUsageExportOutput,
  type TeamCollabUsageQueryInput,
  type TeamCollabUsageQueryOutput,
  type TeamMemberProfile,
  type TriageMarkReadAction,
  type TurnNudgeKind,
  type TurnStopKind,
  type UsageTotals,
  type WorkspaceOwnerMetadata,
  type WorkspaceUsageBrief,
} from "../shared/contracts.js";
import { escapeCsvCell } from "../shared/csv.js";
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

function computeCutoffDateLocal(referenceMs: number, retentionDays: number): string {
  const safeDays = Math.max(7, Math.min(3650, Math.trunc(retentionDays)));
  const d = new Date(referenceMs);
  d.setDate(d.getDate() - safeDays);
  return formatLocalDate(d);
}

export function computeUsageDelta(
  before: RawUsageSnapshot | null | undefined,
  after: RawUsageSnapshot | null | undefined,
): ComputedUsageDelta {
  if (!after) {
    return {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
  }

  const afterInput = toNonNegInt(after.inputTokens);
  const afterCached = toNonNegInt(after.cachedInputTokens);
  const afterOutput = toNonNegInt(after.outputTokens);
  const afterCost = roundUsd(toNonNegFloat(after.totalCostUsd));

  if (!before) {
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

  // If any primary session counter drops below the prior snapshot, the provider reports per-turn counters
  const isPerTurnReset =
    afterInput < beforeInput ||
    afterOutput < beforeOutput ||
    (beforeCost > 0 && afterCost + 1e-9 < beforeCost);

  if (isPerTurnReset) {
    return {
      inputTokens: afterInput,
      cachedInputTokens: afterCached,
      outputTokens: afterOutput,
      costUsd: afterCost,
    };
  }

  return {
    inputTokens: Math.max(0, afterInput - beforeInput),
    cachedInputTokens: Math.max(0, afterCached - beforeCached),
    outputTokens: Math.max(0, afterOutput - beforeOutput),
    costUsd: roundUsd(Math.max(0, afterCost - beforeCost)),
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
  retentionDays?: number;
  referenceNowMs?: number;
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
  owner_id: string;
  owner_name: string;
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
}

export interface UsageLedgerOptions {
  dataDir?: string;
  getRetentionDays?: () => number;
  getRosterMembers?: () => readonly TeamMemberProfile[];
}

export class UsageLedger {
  readonly dataDir: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly getRetentionDays: () => number;
  private readonly getRosterMembers?: () => readonly TeamMemberProfile[];
  private readonly turnStarts = new Map<string, TurnStartState>();
  private readonly settledTurnKeys = new Set<string>();
  private readonly lastSeenUsageByAgent = new Map<string, RawUsageSnapshot>();
  private readonly knownRepoDirs = new Set<string>();
  private readonly commitCache = new Map<
    string,
    { expiresAt: number; entries: Array<{ email: string; date: string }> }
  >();
  private anonTurnSeq = 0;

  constructor(options?: UsageLedgerOptions) {
    this.dataDir = resolveTeamCollabDataDir(options?.dataDir);
    ensurePrivateDir(this.dataDir);
    this.dbPath = path.join(this.dataDir, "usage.sqlite");
    this.getRetentionDays = options?.getRetentionDays ?? (() => 90);
    this.getRosterMembers = options?.getRosterMembers;

    this.db = new DatabaseSync(this.dbPath);
    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      // Ignore chmod error on non-POSIX systems
    }
    this.initializeSchema();
  }

  private initializeSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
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
        quota_reset_at TEXT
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
        target_workspace_id TEXT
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
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_handoff_annotations_workspace_status_created
        ON handoff_annotations(workspace_id, status, created_at ASC);

      CREATE TABLE IF NOT EXISTS cross_host_transfers (
        transfer_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        import_result_json TEXT,
        error_code TEXT,
        message TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cross_host_source_commits (
        transfer_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        migrated_to_json TEXT NOT NULL,
        event_json TEXT,
        committed_at TEXT NOT NULL
      );
    `);

    this.migrateTurnEventsColumns();
    this.migrateCrossHostColumns();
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
    ];

    for (const col of requiredColumns) {
      if (!existingCols.has(col.name)) {
        this.db.exec(`ALTER TABLE turn_events ADD COLUMN ${col.name} ${col.definition}`);
      }
    }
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
    const baseline = input.baselineUsage
      ? { ...input.baselineUsage }
      : this.lastSeenUsageByAgent.get(input.agentId);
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

    const startMs = input.startedAtMs ?? startEntry?.startedAtMs ?? finishedMs;
    const durationMs = Math.max(0, Math.round(finishedMs - startMs));

    const baselineUsage = startEntry?.baselineUsage ?? this.lastSeenUsageByAgent.get(input.agentId);
    const delta = computeUsageDelta(baselineUsage, input.currentUsage);

    if (input.currentUsage) {
      this.lastSeenUsageByAgent.set(input.agentId, { ...input.currentUsage });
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

    const retentionDays = input.retentionDays ?? this.getRetentionDays();
    const refMs = input.referenceNowMs ?? Math.max(Date.now(), finishedMs);
    const cutoffDate = computeCutoffDateLocal(refMs, retentionDays);
    const receiptCutoffIso = new Date(
      refMs - Math.max(7, Math.min(3650, Math.trunc(retentionDays))) * 86_400_000,
    ).toISOString();

    const isCompleted = outcome === "completed" ? 1 : 0;
    const isFailed = outcome === "failed" ? 1 : 0;

    const insertTurnStmt = this.db.prepare(`
      INSERT OR IGNORE INTO turn_events (
        turn_key, turn_id, timestamp, date,
        owner_id, owner_name, owner_email, owner_kind,
        workspace_id, branch, agent_id, provider, model,
        duration_ms, input_tokens, cached_input_tokens, output_tokens, cost_usd,
        outcome, prompt_preview,
        result_summary, changed_files_json, tool_call_count, pr_url,
        stop_kind, asks_user, nudge_kind, nudge_quote, quota_reset_at
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
    `);

    const upsertRollupStmt = this.db.prepare(`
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

    const pruneTurnsStmt = this.db.prepare(`
      DELETE FROM turn_events WHERE date < ?
    `);
    const pruneReceiptsAgeStmt = this.db.prepare(`
      DELETE FROM member_read_receipts WHERE updated_at < ?
    `);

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
        delta.costUsd,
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
          delta.costUsd,
          durationMs,
        );
      }

      pruneTurnsStmt.run(cutoffDate);
      pruneReceiptsAgeStmt.run(receiptCutoffIso);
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
    const stmt = this.db.prepare(`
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

  private queryRecentTurnRows(filter: {
    fromDate?: string;
    toDate?: string;
    memberId?: string;
    limitTurns: number;
  }): TurnEventRow[] {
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
    params.push(Math.max(1, Math.min(500, filter.limitTurns)));

    const stmt = this.db.prepare(`
      SELECT
        turn_id, timestamp, owner_id, owner_name,
        workspace_id, branch, agent_id, provider, model,
        duration_ms, input_tokens, cached_input_tokens, output_tokens, cost_usd,
        outcome, prompt_preview,
        result_summary, changed_files_json, tool_call_count, pr_url,
        stop_kind, asks_user, nudge_kind, nudge_quote, quota_reset_at
      FROM turn_events
      ${whereSql}
      ORDER BY timestamp DESC, id DESC
      LIMIT ?
    `);
    return stmt.all(...params) as unknown as TurnEventRow[];
  }

  private async countCommitsByEmail(filter: {
    fromDate?: string;
    toDate?: string;
  }): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (this.knownRepoDirs.size === 0) {
      return counts;
    }

    const seenCommonDirs = new Set<string>();
    const now = Date.now();

    for (const dir of this.knownRepoDirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const commonOut = await execFileAsync("git", ["rev-parse", "--git-common-dir"], {
          cwd: dir,
          timeout: 1_500,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
        const rawCommon = commonOut.stdout.trim();
        if (!rawCommon) continue;
        let resolvedCommon: string;
        try {
          resolvedCommon = fs.realpathSync(path.resolve(dir, rawCommon));
        } catch {
          resolvedCommon = path.resolve(dir, rawCommon);
        }
        if (seenCommonDirs.has(resolvedCommon)) {
          continue;
        }
        seenCommonDirs.add(resolvedCommon);

        const cacheKey = `${resolvedCommon}::${filter.fromDate ?? ""}::${filter.toDate ?? ""}`;
        let entries: Array<{ email: string; date: string }>;
        const cached = this.commitCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
          entries = cached.entries;
        } else {
          const gitArgs = ["log", "--all", "--format=%ae%x09%as"];
          if (filter.fromDate) {
            gitArgs.push(`--since=${filter.fromDate} 00:00:00`);
          }
          if (filter.toDate) {
            gitArgs.push(`--until=${filter.toDate} 23:59:59`);
          }
          const logOut = await execFileAsync("git", gitArgs, {
            cwd: dir,
            timeout: 2_000,
            maxBuffer: 8 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          });
          entries = [];
          for (const line of logOut.stdout.split(/\r?\n/)) {
            if (!line) continue;
            const tab = line.indexOf("\t");
            if (tab <= 0) continue;
            entries.push({
              email: line.slice(0, tab).trim().toLowerCase(),
              date: line.slice(tab + 1).trim(),
            });
          }
          this.commitCache.set(cacheKey, {
            expiresAt: now + 3_000,
            entries,
          });
        }

        for (const item of entries) {
          if (filter.fromDate && item.date < filter.fromDate) continue;
          if (filter.toDate && item.date > filter.toDate) continue;
          counts.set(item.email, (counts.get(item.email) ?? 0) + 1);
        }
      } catch {
        // Silently degrade to 0 on git error or timeout
      }
    }

    return counts;
  }

  async queryUsage(
    input: TeamCollabUsageQueryInput,
    options?: { rosterMembers?: readonly TeamMemberProfile[] },
  ): Promise<TeamCollabUsageQueryOutput> {
    const rollupRows = this.queryRollupRows(input);
    const turnRows = this.queryRecentTurnRows({
      fromDate: input.fromDate,
      toDate: input.toDate,
      memberId: input.memberId,
      limitTurns: input.limitTurns ?? 50,
    });
    const commitCountsByEmail = await this.countCommitsByEmail({
      fromDate: input.fromDate,
      toDate: input.toDate,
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

    for (const row of rollupRows) {
      const turns = Number(row.turns) || 0;
      const completedTurns = Number(row.completed_turns) || 0;
      const failedTurns = Number(row.failed_turns) || 0;
      const inputTokens = Number(row.input_tokens) || 0;
      const cachedInputTokens = Number(row.cached_input_tokens) || 0;
      const outputTokens = Number(row.output_tokens) || 0;
      const costUsd = roundUsd(Number(row.cost_usd) || 0);
      const durationMs = Number(row.duration_ms) || 0;

      totals.turns += turns;
      totals.completedTurns += completedTurns;
      totals.failedTurns += failedTurns;
      totals.inputTokens += inputTokens;
      totals.cachedInputTokens += cachedInputTokens;
      totals.outputTokens += outputTokens;
      totals.totalCostUsd = roundUsd(totals.totalCostUsd + costUsd);
      totals.durationMs += durationMs;

      let memberEntry = memberMap.get(row.owner_id);
      if (!memberEntry) {
        const emailLower = (row.owner_email || "").trim().toLowerCase();
        const memberCommits = emailLower ? (commitCountsByEmail.get(emailLower) ?? 0) : 0;
        memberEntry = {
          ownerId: row.owner_id,
          ownerName: row.owner_name,
          ownerEmail: row.owner_email,
          kind: row.owner_kind,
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
        memberMap.set(row.owner_id, memberEntry);
      } else {
        memberEntry.ownerName = row.owner_name || memberEntry.ownerName;
        if (row.owner_email && !memberEntry.ownerEmail) {
          memberEntry.ownerEmail = row.owner_email;
          const emailLower = row.owner_email.trim().toLowerCase();
          memberEntry.commitCount = emailLower ? (commitCountsByEmail.get(emailLower) ?? 0) : 0;
        }
      }

      memberEntry.turns += turns;
      memberEntry.completedTurns += completedTurns;
      memberEntry.failedTurns += failedTurns;
      memberEntry.inputTokens += inputTokens;
      memberEntry.cachedInputTokens += cachedInputTokens;
      memberEntry.outputTokens += outputTokens;
      memberEntry.totalCostUsd = roundUsd(memberEntry.totalCostUsd + costUsd);
      memberEntry.durationMs += durationMs;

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
      modelEntry.turns += turns;
      modelEntry.inputTokens += inputTokens;
      modelEntry.cachedInputTokens += cachedInputTokens;
      modelEntry.outputTokens += outputTokens;
      modelEntry.totalCostUsd = roundUsd(modelEntry.totalCostUsd + costUsd);

      const dailyKey = `${row.date}::${row.owner_id}`;
      let dailyEntry = dailyMap.get(dailyKey);
      if (!dailyEntry) {
        dailyEntry = {
          date: row.date,
          ownerId: row.owner_id,
          ownerName: row.owner_name,
          kind: row.owner_kind,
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
      dailyEntry.turns += turns;
      dailyEntry.completedTurns += completedTurns;
      dailyEntry.failedTurns += failedTurns;
      dailyEntry.inputTokens += inputTokens;
      dailyEntry.cachedInputTokens += cachedInputTokens;
      dailyEntry.outputTokens += outputTokens;
      dailyEntry.totalCostUsd = roundUsd(dailyEntry.totalCostUsd + costUsd);
      dailyEntry.durationMs += durationMs;
    }

    // Backfill roster members who authored Git commits in the window even with 0 AI turns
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

    const recentTurns: RecentTurnRecord[] = turnRows.map((t) => ({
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
    }));

    return {
      totals,
      byMember,
      dailySeries,
      recentTurns,
    };
  }

  async exportUsage(input: TeamCollabUsageExportInput): Promise<TeamCollabUsageExportOutput> {
    const format = input.format ?? "csv";
    const rollupRows = this.queryRollupRows({
      fromDate: input.fromDate,
      toDate: input.toDate,
      memberId: input.memberId,
    });
    const stamp = formatLocalDate(new Date());

    if (format === "json") {
      const summary = await this.queryUsage({
        fromDate: input.fromDate,
        toDate: input.toDate,
        memberId: input.memberId,
        limitTurns: 500,
      });
      const payload = {
        generatedAt: new Date().toISOString(),
        filter: {
          fromDate: input.fromDate ?? null,
          toDate: input.toDate ?? null,
          memberId: input.memberId ?? null,
        },
        totals: summary.totals,
        byMember: summary.byMember,
        dailyRollups: rollupRows.map((r) => ({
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
        rowCount: rollupRows.length,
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
    for (const r of rollupRows) {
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
      rowCount: rollupRows.length,
    };
  }

  querySidebarBriefs(options?: { workspaceIds?: readonly string[]; referenceNowMs?: number }): {
    memberToday: MemberTodayBrief[];
    workspaceUsage: WorkspaceUsageBrief[];
  } {
    const todayStr = formatLocalDate(options?.referenceNowMs ?? Date.now());

    const memberStmt = this.db.prepare(`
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
      commitCount: 0,
      lastTurnAt: row.last_turn_at ?? null,
    });

    const requestedIds = options?.workspaceIds;
    if (requestedIds !== undefined) {
      const uniqueIds = Array.from(
        new Set(requestedIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
      );
      if (uniqueIds.length === 0) {
        return { memberToday, workspaceUsage: [] };
      }

      const workspaceUsage: WorkspaceUsageBrief[] = [];
      const chunkSize = 500;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const wsStmt = this.db.prepare(`
          SELECT
            workspace_id,
            COUNT(*) AS turns,
            SUM(input_tokens) AS input_tokens,
            SUM(cached_input_tokens) AS cached_input_tokens,
            SUM(output_tokens) AS output_tokens,
            ROUND(SUM(cost_usd), 8) AS total_cost_usd,
            ROUND(SUM(CASE WHEN date = ? THEN cost_usd ELSE 0 END), 8) AS today_cost_usd,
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
      return { memberToday, workspaceUsage };
    }

    const allWsStmt = this.db.prepare(`
      SELECT
        workspace_id,
        COUNT(*) AS turns,
        SUM(input_tokens) AS input_tokens,
        SUM(cached_input_tokens) AS cached_input_tokens,
        SUM(output_tokens) AS output_tokens,
        ROUND(SUM(cost_usd), 8) AS total_cost_usd,
        ROUND(SUM(CASE WHEN date = ? THEN cost_usd ELSE 0 END), 8) AS today_cost_usd,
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
    };
  }

  markReadReceipt(input: MarkReadReceiptInput): ReadReceiptRecord {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const existingRow = this.db
      .prepare(
        `
        SELECT reader_key, agent_id, workspace_id, completion_at, read_at, snooze_until, ack_issue_key, updated_at
        FROM member_read_receipts
        WHERE reader_key = ? AND agent_id = ?
      `,
      )
      .get(input.readerKey, input.agentId) as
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

    const upsertStmt = this.db.prepare(`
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

    const trimCapStmt = this.db.prepare(`
      DELETE FROM member_read_receipts
      WHERE rowid NOT IN (
        SELECT rowid FROM member_read_receipts ORDER BY updated_at DESC LIMIT ?
      )
    `);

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
      trimCapStmt.run(MAX_READ_RECEIPTS);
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
    const rows = this.db
      .prepare(
        `
        SELECT reader_key, agent_id, workspace_id, completion_at, read_at, snooze_until, ack_issue_key, updated_at
        FROM member_read_receipts
        WHERE reader_key = ?
      `,
      )
      .all(readerKey) as Array<{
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
    this.db
      .prepare(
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
      )
      .run(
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
    this.db
      .prepare(`UPDATE workspace_handoffs SET migrated_to_json = NULL WHERE workspace_id = ?`)
      .run(trimmed);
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
        const rows = this.db
          .prepare(
            `
            SELECT workspace_id, previous_owner_id, previous_owner_name,
                   current_owner_id, current_owner_name, assigned_at,
                   lineage_id, migrated_to_json
            FROM workspace_handoffs
            WHERE workspace_id IN (${placeholders})
          `,
          )
          .all(...chunk) as unknown as HandoffRow[];
        for (const row of rows) {
          mapRow(row);
        }
      }
      return result;
    }

    const rows = this.db
      .prepare(
        `
        SELECT workspace_id, previous_owner_id, previous_owner_name,
               current_owner_id, current_owner_name, assigned_at,
               lineage_id, migrated_to_json
        FROM workspace_handoffs
      `,
      )
      .all() as unknown as HandoffRow[];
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
      const rows = this.db
        .prepare(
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
        )
        .all(...chunk) as unknown as TurnEventRow[];
      for (const row of rows) {
        result.set(row.agent_id, this.mapLatestTurnRow(row));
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
        const rows = this.db
          .prepare(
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
          )
          .all(...chunk) as unknown as TurnEventRow[];
        for (const row of rows) {
          if (row.workspace_id) {
            result.set(row.workspace_id, this.mapLatestTurnRow(row));
          }
        }
      }
      return result;
    }

    const rows = this.db
      .prepare(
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
      )
      .all() as unknown as TurnEventRow[];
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
    const memberRows = this.db
      .prepare(
        `
        SELECT owner_id, ROUND(SUM(cost_usd), 8) AS spent_usd
        FROM daily_rollups
        WHERE date = ?
        GROUP BY owner_id
      `,
      )
      .all(todayStr) as Array<{ owner_id: string; spent_usd: number | null }>;

    const wsRows = this.db
      .prepare(
        `
        SELECT workspace_id, ROUND(SUM(cost_usd), 8) AS spent_usd
        FROM turn_events
        WHERE date = ? AND workspace_id IS NOT NULL
        GROUP BY workspace_id
      `,
      )
      .all(todayStr) as Array<{ workspace_id: string; spent_usd: number | null }>;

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
    const res = this.db
      .prepare(
        `
        INSERT OR IGNORE INTO budget_alert_events (
          date, scope_kind, scope_id, level, triggered_at, spent_usd, limit_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        input.date,
        input.scopeKind,
        input.scopeId,
        input.level,
        triggeredAt,
        roundUsd(input.spentUsd),
        roundUsd(input.limitUsd),
      );
    return Number(res.changes) > 0;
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

    const maxSeqStmt = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM handoff_events WHERE workspace_id = ?`,
    );
    const insertEventStmt = this.db.prepare(`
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
    const upsertLegacyStmt = this.db.prepare(`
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
    const rows = this.db
      .prepare(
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
      )
      .all(trimmedId, limit) as unknown as HandoffEventRow[];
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
        const rows = this.db
          .prepare(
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
          )
          .all(...chunk) as unknown as HandoffEventRow[];
        for (const row of rows) {
          result.set(row.workspace_id, this.mapHandoffEventRow(row));
        }
      }
      return result;
    }

    const rows = this.db
      .prepare(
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
      )
      .all() as unknown as HandoffEventRow[];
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

    const checkEventStmt = this.db.prepare(
      `SELECT 1 AS found FROM handoff_events WHERE handoff_id = ?`,
    );
    const maxSeqStmt = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM handoff_events WHERE workspace_id = ?`,
    );
    const insertEventStmt = this.db.prepare(`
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
    const upsertLegacyStmt = this.db.prepare(`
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
    const clearLegacyMigrationStmt = this.db.prepare(`
      UPDATE workspace_handoffs
      SET migrated_to_json = NULL,
          lineage_id = COALESCE(?, lineage_id)
      WHERE workspace_id = ?
    `);
    const checkAnnStmt = this.db.prepare(
      `SELECT workspace_id, status, created_at, resolved_at FROM handoff_annotations WHERE annotation_id = ?`,
    );
    const insertAnnStmt = this.db.prepare(`
      INSERT INTO handoff_annotations (
        annotation_id, workspace_id, handoff_id,
        anchor_type, anchor_key, kind, status,
        author_id, author_name, author_team_id,
        body, resolution_note, resolved_by_id, resolved_by_name,
        created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateAnnResolvedStmt = this.db.prepare(`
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

    this.db
      .prepare(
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
      )
      .run(record.transferId, record.status, importResultJson, errorCode, message, updatedAt);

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
    const row = this.db
      .prepare(
        `
        SELECT transfer_id, status, import_result_json, error_code, message, updated_at
        FROM cross_host_transfers
        WHERE transfer_id = ?
      `,
      )
      .get(trimmed) as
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
    this.db
      .prepare(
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
      )
      .run(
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
    const row = this.db
      .prepare(
        `
        SELECT transfer_id, workspace_id, archived, migrated_to_json, event_json, committed_at
        FROM cross_host_source_commits
        WHERE transfer_id = ?
      `,
      )
      .get(trimmed) as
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

    this.db
      .prepare(
        `
        INSERT INTO handoff_annotations (
          annotation_id, workspace_id, handoff_id,
          anchor_type, anchor_key, kind, status,
          author_id, author_name, author_team_id,
          body, resolution_note, resolved_by_id, resolved_by_name,
          created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)
      `,
      )
      .run(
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

    const existing = this.db
      .prepare(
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
      )
      .get(annotationId) as unknown as HandoffAnnotationRow | undefined;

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

      this.db
        .prepare(
          `
          UPDATE handoff_annotations
          SET status = 'resolved',
              resolution_note = ?,
              resolved_by_id = ?,
              resolved_by_name = ?,
              resolved_at = ?
          WHERE annotation_id = ?
        `,
        )
        .run(resolutionNote, resolvedById, resolvedByName, resolvedAt, annotationId);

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
    this.db
      .prepare(
        `
        UPDATE handoff_annotations
        SET status = 'open',
            resolution_note = NULL,
            resolved_by_id = NULL,
            resolved_by_name = NULL,
            resolved_at = NULL
        WHERE annotation_id = ?
      `,
      )
      .run(annotationId);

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
      const rows = this.db
        .prepare(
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
        )
        .all(trimmedId, options.status) as unknown as HandoffAnnotationRow[];
      return rows.map((row) => this.mapHandoffAnnotationRow(row));
    }

    const rows = this.db
      .prepare(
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
      )
      .all(trimmedId) as unknown as HandoffAnnotationRow[];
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
        const rows = this.db
          .prepare(
            `
            SELECT
              workspace_id,
              COUNT(*) AS open_count,
              SUM(CASE WHEN kind = 'action_required' THEN 1 ELSE 0 END) AS open_action_required_count
            FROM handoff_annotations
            WHERE status = 'open' AND workspace_id IN (${placeholders})
            GROUP BY workspace_id
          `,
          )
          .all(...chunk) as unknown as CountRow[];
        for (const row of rows) {
          mapRow(row);
        }
      }
      return result;
    }

    const rows = this.db
      .prepare(
        `
        SELECT
          workspace_id,
          COUNT(*) AS open_count,
          SUM(CASE WHEN kind = 'action_required' THEN 1 ELSE 0 END) AS open_action_required_count
        FROM handoff_annotations
        WHERE status = 'open'
        GROUP BY workspace_id
      `,
      )
      .all() as unknown as CountRow[];
    for (const row of rows) {
      mapRow(row);
    }
    return result;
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
    if (this.db.isOpen) {
      this.db.close();
    }
  }
}
