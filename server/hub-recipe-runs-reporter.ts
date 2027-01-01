import crypto from "node:crypto";
import { z } from "zod";
import { normalizeHubBaseUrl } from "../shared/bots.js";
import {
  decodePercentSegmentsTolerant,
  hasControlChar,
  isRecipeReviewOutcome,
  normalizeModelTierForStorage,
  normalizeRecipeDigestForStorage,
  normalizeRecipeVersionForStorage,
  sanitizeMissTags,
  type RecipeReviewOutcome,
} from "../shared/recipe-score.js";
import {
  compareSyncCursors,
  HUB_SYNC_STREAM_WATERMARK_ENTITY_ID,
  joinDispatchesWithTurnUsage,
  type BotDispatchRecord,
  type BotDispatchStatus,
  type BotMemoryStore,
  type DispatchWithUsageRecord,
  type HubSyncStateRecord,
  type HubSyncStateStatus,
  type UpsertHubSyncStateInput,
} from "./bot-memory.js";
import type { BotStore } from "./bot-store.js";
import { doesHubMatchBinding, extractSafeErrorCode } from "./hub-baseline-client.js";
import {
  loadHubCredentials,
  type HubCredentials,
  type HubCredentialsLoadResult,
} from "./hub-credentials.js";
import type { UsageLedger } from "./usage-ledger.js";

export const RECIPE_RUNS_INGEST_PATH =
  "/api/agent-hub/env-daemon/team-bots/expert-recipes/runs/ingest";
export const HUB_SYNC_STREAM_RECIPE_RUNS = "recipe_runs" as const;
export const HUB_SYNC_BACKFILL_STREAM_SUFFIX = ":backfill" as const;
export const UNASSIGNED_RECIPE_ID = "__unassigned__" as const;
export const HUB_UNSUPPORTED_RECIPE_NONE = "HUB_UNSUPPORTED_RECIPE_NONE" as const;
export const MAX_RECIPE_RUNS_INGEST_BATCH_SIZE = 100;
export const MAX_RECIPE_RUNS_INGEST_BODY_BYTES = 262_144;
export const SAFE_RECIPE_RUNS_INGEST_BODY_BYTES = MAX_RECIPE_RUNS_INGEST_BODY_BYTES - 1;
const MAX_BACKFILL_DELAY_MS = 60_000;
const DEFAULT_BACKFILL_SAMPLE_COUNT = 5;
const LEGACY_HUB_NONE_REJECTION_CODES = new Set([
  "INVALID_FIELD",
  "INVALID_RECIPE_ID",
  "UNSUPPORTED_RECIPE_KIND",
  "VALIDATION_ERROR",
  "UNRECOGNIZED_KEYS",
  "INVALID_INPUT",
  "INVALID_REQUEST",
]);
const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BATCHES_PER_TICK = 5;
const DEFAULT_QUERY_LIMIT = 500;
const DEFAULT_RETRY_AFTER_MS = 60_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 15 * 60_000;
const BASE_ERROR_BACKOFF_MS = 30_000;
const MAX_ERROR_BACKOFF_MS = 15 * 60_000;
const BASE_AUTH_BACKOFF_MS = 5 * 60_000;
const MAX_AUTH_BACKOFF_MS = 30 * 60_000;
const MAX_INT32 = 2_147_483_647;
const MAX_COST_USD = 100_000;
const SUPPRESSED_SYNC_STATUSES: readonly HubSyncStateStatus[] = [
  "conflict",
  "rejected",
  "invalid",
  "oversized",
];

function isSuppressedSyncStatus(status: HubSyncStateStatus): boolean {
  return (
    status === "conflict" || status === "rejected" || status === "invalid" || status === "oversized"
  );
}

const DISPATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MEMBER_OR_BOT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const FORMAL_RECIPE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODEL_TIER_RE = /^[a-z0-9._-]{1,32}$/;
const USAGE_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const USAGE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const ISO_8601_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?$/;
const SAFE_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;

const SENSITIVE_TOKEN_PATTERNS: readonly RegExp[] = [
  /\/Users\//i,
  /\/home\//i,
  /\/etc\//i,
  /\/root\//i,
  /~\/\.(?:ssh|paseo)\b/i,
  /\bMEMORY\.md\b/i,
  /\bUSER\.md\b/i,
  /\bprofiles\//i,
  /(?:^|[^A-Za-z0-9_-])daily[/\\]/i,
  /(?:^|[\s/\\])\.(?:env)(?:$|[.\s/\\])/i,
  /\bsecrets\.json\b/i,
  /\bbots\.sqlite\b/i,
  /\busage\.sqlite\b/i,
  /cdah_(?:env|enroll|pat)_/i,
  /sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/,
  /\bglpat[-_][A-Za-z0-9_-]{12,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\bBearer\s+/i,
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/,
];

function hasUnsafeIdentifierCharsOrPattern(candidate: string): boolean {
  if (candidate.includes("..") || candidate.includes("\\") || hasControlChar(candidate)) {
    return true;
  }
  for (const pattern of SENSITIVE_TOKEN_PATTERNS) {
    if (pattern.test(candidate)) {
      return true;
    }
  }
  return false;
}

export function isSafeIdentifierToken(raw: string): boolean {
  if (!raw || hasUnsafeIdentifierCharsOrPattern(raw)) {
    return false;
  }
  if (raw.includes("%")) {
    let current = raw;
    for (let round = 0; round < 2; round += 1) {
      const decoded = decodePercentSegmentsTolerant(current);
      if (decoded === current) {
        break;
      }
      if (hasUnsafeIdentifierCharsOrPattern(decoded)) {
        return false;
      }
      current = decoded;
    }
  }
  return true;
}

function formatSafeDispatchIdForLog(raw: string): string {
  const trimmed = raw.trim();
  return trimmed && DISPATCH_ID_RE.test(trimmed) && isSafeIdentifierToken(trimmed)
    ? trimmed
    : "<invalid>";
}

function sanitizeUsageProvider(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !USAGE_PROVIDER_RE.test(trimmed) || !isSafeIdentifierToken(trimmed)) {
    return null;
  }
  return trimmed;
}

function sanitizeUsageModel(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.includes("//") ||
    !USAGE_MODEL_RE.test(trimmed) ||
    !isSafeIdentifierToken(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function sanitizeIsoTimestamp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) {
    return null;
  }
  const match = ISO_8601_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  // Reject calendar rollovers (e.g. 2026-02-30) that Date.parse otherwise silently shifts.
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return null;
  }
  const rawFraction = match[7] ? `.${match[7].slice(0, 3).padEnd(3, "0")}` : "";
  let rawTz = match[8] ?? "Z";
  if (/^[+-]\d{4}$/.test(rawTz)) {
    rawTz = `${rawTz.slice(0, 3)}:${rawTz.slice(3)}`;
  }
  const normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${rawFraction}${rawTz}`;
  const parsedMs = Date.parse(normalized);
  if (!Number.isFinite(parsedMs)) {
    return null;
  }
  return new Date(parsedMs).toISOString();
}

function toSafeNonNegInt(
  raw: number | null | undefined,
  max = Number.MAX_SAFE_INTEGER,
): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const floored = Math.floor(raw);
  if (floored < 0 || floored > max) return null;
  return floored;
}

function toSafeCostUsd(raw: number | null | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_COST_USD) {
    return null;
  }
  return Math.round(raw * 1e8) / 1e8;
}

export type RecipeRunKind = "formal" | "adhoc" | "none";

function sanitizeRecipeIdForIngest(raw: string | null | undefined): {
  recipeKind: RecipeRunKind;
  recipeId: string;
  isAdhoc: boolean;
  isNone: boolean;
} | null {
  if (raw === null || raw === undefined) {
    return {
      recipeKind: "none",
      recipeId: UNASSIGNED_RECIPE_ID,
      isAdhoc: false,
      isNone: true,
    };
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      recipeKind: "none",
      recipeId: UNASSIGNED_RECIPE_ID,
      isAdhoc: false,
      isNone: true,
    };
  }
  if (trimmed.length > 256 || !isSafeIdentifierToken(trimmed)) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("adhoc:")) {
    const suffix = lower.slice("adhoc:".length);
    if (
      !FORMAL_RECIPE_SLUG_RE.test(suffix) ||
      suffix === "memory.md" ||
      suffix === "secrets.json"
    ) {
      return null;
    }
    return {
      recipeKind: "adhoc",
      recipeId: `adhoc:${suffix}`,
      isAdhoc: true,
      isNone: false,
    };
  }
  if (!FORMAL_RECIPE_SLUG_RE.test(lower) || lower === "memory.md" || lower === "secrets.json") {
    return null;
  }
  return {
    recipeKind: "formal",
    recipeId: lower,
    isAdhoc: false,
    isNone: false,
  };
}

function sanitizeSafeLogCode(raw: string | undefined, secretCredential?: string): string {
  if (!raw) return "UNKNOWN";
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !SAFE_CODE_RE.test(trimmed) ||
    trimmed.includes("cdah_env_") ||
    (secretCredential && trimmed.includes(secretCredential))
  ) {
    return "UNKNOWN";
  }
  return trimmed;
}

export interface RecipeRunIngestUsage {
  turnCount: number;
  provider: string | null;
  model: string | null;
  durationMs: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  toolCallCount: number | null;
}

/**
 * Whitelisted item shape matching Hub P3-2 `RunIngestItemInput` (`.strict()`).
 * Never includes `env_id`/`envId`, `prompt_preview`, `result_summary`, or memory file paths.
 */
export interface RecipeRunIngestItem {
  dispatchId: string;
  memberId?: string;
  scope: "host" | "team";
  teamSlug: string | null;
  sourceBotId: string | null;
  targetBotId: null;
  recipeKind: RecipeRunKind;
  recipeId: string;
  recipeVersion: string | null;
  recipeDigest: string | null;
  dispatchStatus: BotDispatchStatus;
  modelTier: string | null;
  reviewScore: number | null;
  reviewOutcome: RecipeReviewOutcome | null;
  missTags: string[] | null;
  usageJoinQuality: "exact" | "unlinked";
  usageJoinSource: "dispatch_id" | "agent_turn" | null;
  usage: RecipeRunIngestUsage | null;
  dispatchedAt: string;
  completedAt: string | null;
  reviewedAt: string | null;
}

export const RecipeRunsIngestResponseSchema = z.object({
  ok: z.literal(true),
  envId: z.number().int().positive(),
  envSlug: z.string(),
  summary: z.object({
    total: z.number().int().nonnegative(),
    inserted: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    duplicate: z.number().int().nonnegative(),
    conflict: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
  }),
  results: z.array(
    z.union([
      z.object({
        index: z.number().int().nonnegative(),
        dispatchId: z.string(),
        status: z.enum(["inserted", "updated", "duplicate"]),
        runId: z.number().int().positive(),
        droppedUnsafeTagCount: z.number().int().nonnegative(),
      }),
      z.object({
        index: z.number().int().nonnegative(),
        dispatchId: z.string(),
        status: z.enum(["conflict", "rejected"]),
        code: z.string(),
        error: z.string(),
      }),
    ]),
  ),
});
export type RecipeRunsIngestResponse = z.infer<typeof RecipeRunsIngestResponseSchema>;

export type PostRecipeRunsIngestResult =
  | { kind: "ok"; status: number; body: RecipeRunsIngestResponse }
  | { kind: "rate_limited"; status: 429; retryAfterMs: number; code?: string }
  | { kind: "http"; status: number; code?: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "invalid_response" };

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  bodyRetryAfterSec: unknown,
  nowMs: number,
): number {
  const clamp = (ms: number): number =>
    Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.ceil(ms)));

  if (typeof headerValue === "string") {
    const trimmed = headerValue.trim();
    if (trimmed) {
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const seconds = Number(trimmed);
        if (Number.isFinite(seconds)) {
          return clamp(seconds * 1000);
        }
      } else {
        const parsedMs = Date.parse(trimmed);
        if (Number.isFinite(parsedMs)) {
          return clamp(parsedMs - nowMs);
        }
      }
    }
  }
  if (typeof bodyRetryAfterSec === "number" && Number.isFinite(bodyRetryAfterSec)) {
    return clamp(bodyRetryAfterSec * 1000);
  }
  return DEFAULT_RETRY_AFTER_MS;
}

export function buildRecipeRunIngestItem(
  joined: DispatchWithUsageRecord,
  botContext?: {
    scope: "personal" | "team";
    ownerMemberId?: string | null;
    teamSlug?: string | null;
  } | null,
): { ok: true; item: RecipeRunIngestItem } | { ok: false; reason: string } {
  const dispatch: BotDispatchRecord = joined.dispatch;
  const dispatchId = dispatch.dispatchId.trim();
  if (!DISPATCH_ID_RE.test(dispatchId) || !isSafeIdentifierToken(dispatchId)) {
    return { ok: false, reason: "invalid_dispatch_id" };
  }
  const recipeInfo = sanitizeRecipeIdForIngest(dispatch.recipeId);
  if (!recipeInfo) {
    return { ok: false, reason: "invalid_recipe_id" };
  }
  const dispatchedAt = sanitizeIsoTimestamp(dispatch.createdAt);
  if (!dispatchedAt) {
    return { ok: false, reason: "invalid_dispatched_at" };
  }

  const rawTeamSlug = botContext?.teamSlug?.trim() || "";
  const safeTeamSlug =
    rawTeamSlug && TEAM_SLUG_RE.test(rawTeamSlug) && isSafeIdentifierToken(rawTeamSlug)
      ? rawTeamSlug
      : null;
  if (botContext?.scope === "team" && safeTeamSlug === null) {
    return { ok: false, reason: "invalid_team_slug" };
  }
  const isTeamScope = botContext?.scope === "team" && safeTeamSlug !== null;
  const scope: "host" | "team" = isTeamScope ? "team" : "host";

  const rawMemberId = botContext?.ownerMemberId?.trim() || "";
  const safeMemberId =
    rawMemberId && MEMBER_OR_BOT_ID_RE.test(rawMemberId) && isSafeIdentifierToken(rawMemberId)
      ? rawMemberId
      : undefined;

  const rawSourceBotId = dispatch.sourceBotId?.trim() || "";
  const safeSourceBotId =
    rawSourceBotId &&
    MEMBER_OR_BOT_ID_RE.test(rawSourceBotId) &&
    isSafeIdentifierToken(rawSourceBotId)
      ? rawSourceBotId
      : null;

  // Enforce Hub invariants: adhoc:* and __unassigned__ (none) must always send recipeVersion = null;
  // none must also force recipeDigest = null.
  const recipeVersion =
    recipeInfo.isAdhoc || recipeInfo.isNone
      ? null
      : normalizeRecipeVersionForStorage(dispatch.recipeVersion);
  const recipeDigest = recipeInfo.isNone
    ? null
    : normalizeRecipeDigestForStorage(dispatch.recipeDigest);
  const normalizedTier = normalizeModelTierForStorage(dispatch.modelTier);
  const modelTier =
    normalizedTier && MODEL_TIER_RE.test(normalizedTier) && isSafeIdentifierToken(normalizedTier)
      ? normalizedTier
      : null;

  const hasValidScore =
    typeof dispatch.reviewScore === "number" &&
    Number.isInteger(dispatch.reviewScore) &&
    dispatch.reviewScore >= 0 &&
    dispatch.reviewScore <= 100 &&
    isRecipeReviewOutcome(dispatch.reviewOutcome);

  let reviewScore: number | null = null;
  let reviewOutcome: RecipeReviewOutcome | null = null;
  let missTags: string[] | null = null;
  let reviewedAt: string | null = null;
  if (hasValidScore) {
    reviewScore = dispatch.reviewScore;
    reviewOutcome = dispatch.reviewOutcome;
    const sanitized = sanitizeMissTags(dispatch.missTags ?? []);
    missTags = sanitized.tags.length > 0 ? sanitized.tags : null;
    reviewedAt =
      sanitizeIsoTimestamp(dispatch.updatedAt) ??
      sanitizeIsoTimestamp(dispatch.completedAt) ??
      dispatchedAt;
  }

  let usageJoinQuality: "exact" | "unlinked" = "unlinked";
  let usageJoinSource: "dispatch_id" | "agent_turn" | null = null;
  let usage: RecipeRunIngestUsage | null = null;

  if (
    joined.joinQuality === "exact" &&
    (joined.joinSource === "dispatch_id" || joined.joinSource === "agent_turn") &&
    joined.usage !== null &&
    Number.isInteger(joined.usage.turnCount) &&
    joined.usage.turnCount >= 1 &&
    joined.usage.turnCount <= MAX_INT32
  ) {
    usageJoinQuality = "exact";
    usageJoinSource = joined.joinSource;
    usage = {
      turnCount: joined.usage.turnCount,
      provider: sanitizeUsageProvider(joined.usage.provider),
      model: sanitizeUsageModel(joined.usage.model),
      durationMs: toSafeNonNegInt(joined.usage.durationMs),
      inputTokens: toSafeNonNegInt(joined.usage.inputTokens),
      cachedInputTokens: toSafeNonNegInt(joined.usage.cachedInputTokens),
      outputTokens: toSafeNonNegInt(joined.usage.outputTokens),
      costUsd: toSafeCostUsd(joined.usage.costUsd),
      toolCallCount: toSafeNonNegInt(joined.usage.toolCallCount, MAX_INT32),
    };
  }

  const completedAt =
    dispatch.status === "running"
      ? null
      : (sanitizeIsoTimestamp(dispatch.completedAt) ?? sanitizeIsoTimestamp(dispatch.updatedAt));

  // Explicit whitelist construction — never spread raw DB records.
  const item: RecipeRunIngestItem = {
    dispatchId,
    ...(safeMemberId ? { memberId: safeMemberId } : {}),
    scope,
    teamSlug: isTeamScope ? safeTeamSlug : null,
    sourceBotId: safeSourceBotId,
    targetBotId: null,
    recipeKind: recipeInfo.recipeKind,
    recipeId: recipeInfo.recipeId,
    recipeVersion,
    recipeDigest,
    dispatchStatus: dispatch.status,
    modelTier,
    reviewScore,
    reviewOutcome,
    missTags,
    usageJoinQuality,
    usageJoinSource,
    usage,
    dispatchedAt,
    completedAt,
    reviewedAt,
  };
  return { ok: true, item };
}

export interface PackedIngestBatch {
  items: RecipeRunIngestItem[];
  body: string;
  byteLength: number;
  fingerprints: Map<string, string>;
  updatedAtByDispatchId: Map<string, string>;
}

export interface GroupedPackedIngestBatch extends PackedIngestBatch {
  batchKind: "recipe" | "none";
}

export function serializeItemsBodyWithoutRecipeKind(items: readonly RecipeRunIngestItem[]): string {
  const legacyItems = items.map(({ recipeKind: _omit, ...rest }) => rest);
  return JSON.stringify({ items: legacyItems });
}

export function packGroupedRecipeRunIngestBatches(
  items: readonly RecipeRunIngestItem[],
  options?: {
    maxItems?: number;
    maxBytes?: number;
    updatedAtByDispatchId?: ReadonlyMap<string, string>;
  },
): {
  batches: GroupedPackedIngestBatch[];
  oversized: Array<{ dispatchId: string; fingerprint: string; byteLength: number }>;
} {
  const recipeItems: RecipeRunIngestItem[] = [];
  const noneItems: RecipeRunIngestItem[] = [];
  for (const item of items) {
    if (item.recipeKind === "none") {
      noneItems.push(item);
    } else {
      recipeItems.push(item);
    }
  }
  const recipePacked = packRecipeRunIngestBatches(recipeItems, options);
  const nonePacked = packRecipeRunIngestBatches(noneItems, options);
  return {
    batches: [
      ...recipePacked.batches.map((b) => ({ ...b, batchKind: "recipe" as const })),
      ...nonePacked.batches.map((b) => ({ ...b, batchKind: "none" as const })),
    ],
    oversized: [...recipePacked.oversized, ...nonePacked.oversized],
  };
}

export function formatBackfillResumeCursor(createdAt: string, dispatchId: string): string {
  return `${createdAt}|${dispatchId}`;
}

export function parseBackfillResumeCursor(
  raw: string | null | undefined,
): { createdAt: string; dispatchId: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const sep = trimmed.indexOf("|");
  if (sep <= 0 || sep === trimmed.length - 1) return null;
  const createdAt = trimmed.slice(0, sep).trim();
  const dispatchId = trimmed.slice(sep + 1).trim();
  if (!createdAt || !dispatchId) return null;
  return { createdAt, dispatchId };
}

function isLegacyHubSchemaRejection(status: number, code: string | undefined): boolean {
  if (status !== 400 && status !== 422) return false;
  if (!code || code === "UNKNOWN") return false;
  return LEGACY_HUB_NONE_REJECTION_CODES.has(code);
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal.aborted);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function computeIngestItemFingerprint(item: RecipeRunIngestItem): string {
  return crypto.createHash("sha256").update(JSON.stringify(item)).digest("hex");
}

/**
 * Splits items into batches with `<= 100` items and UTF-8 body strictly `< 262144` bytes.
 * Oversized single items are returned separately so callers can skip/suppress them without stalling the queue.
 */
export function packRecipeRunIngestBatches(
  items: readonly RecipeRunIngestItem[],
  options?: {
    maxItems?: number;
    maxBytes?: number;
    updatedAtByDispatchId?: ReadonlyMap<string, string>;
  },
): {
  batches: PackedIngestBatch[];
  oversized: Array<{ dispatchId: string; fingerprint: string; byteLength: number }>;
} {
  const maxItems = Math.max(
    1,
    Math.min(
      MAX_RECIPE_RUNS_INGEST_BATCH_SIZE,
      options?.maxItems ?? MAX_RECIPE_RUNS_INGEST_BATCH_SIZE,
    ),
  );
  const maxBytes = Math.max(
    128,
    Math.min(
      SAFE_RECIPE_RUNS_INGEST_BODY_BYTES,
      options?.maxBytes ?? SAFE_RECIPE_RUNS_INGEST_BODY_BYTES,
    ),
  );
  const envelopeOverhead = Buffer.byteLength('{"items":[]}', "utf8");

  const batches: PackedIngestBatch[] = [];
  const oversized: Array<{ dispatchId: string; fingerprint: string; byteLength: number }> = [];

  let currentItems: RecipeRunIngestItem[] = [];
  let currentJsonParts: string[] = [];
  let currentBytes = envelopeOverhead;
  let currentFingerprints = new Map<string, string>();
  let currentUpdatedAt = new Map<string, string>();

  const flushCurrent = () => {
    if (currentItems.length === 0) return;
    const body = `{"items":[${currentJsonParts.join(",")}]}`;
    batches.push({
      items: currentItems,
      body,
      byteLength: Buffer.byteLength(body, "utf8"),
      fingerprints: currentFingerprints,
      updatedAtByDispatchId: currentUpdatedAt,
    });
    currentItems = [];
    currentJsonParts = [];
    currentBytes = envelopeOverhead;
    currentFingerprints = new Map<string, string>();
    currentUpdatedAt = new Map<string, string>();
  };

  for (const item of items) {
    const serialized = JSON.stringify(item);
    const itemBytes = Buffer.byteLength(serialized, "utf8");
    const fingerprint = crypto.createHash("sha256").update(serialized).digest("hex");
    if (envelopeOverhead + itemBytes > maxBytes) {
      oversized.push({
        dispatchId: item.dispatchId,
        fingerprint,
        byteLength: envelopeOverhead + itemBytes,
      });
      continue;
    }
    const separatorBytes = currentItems.length > 0 ? 1 : 0;
    if (currentItems.length >= maxItems || currentBytes + separatorBytes + itemBytes > maxBytes) {
      flushCurrent();
    }
    const nextSeparator = currentItems.length > 0 ? 1 : 0;
    currentItems.push(item);
    currentJsonParts.push(serialized);
    currentBytes += nextSeparator + itemBytes;
    currentFingerprints.set(item.dispatchId, fingerprint);
    const sampledUpdatedAt = options?.updatedAtByDispatchId?.get(item.dispatchId);
    if (sampledUpdatedAt) {
      currentUpdatedAt.set(item.dispatchId, sampledUpdatedAt);
    }
  }
  flushCurrent();

  return { batches, oversized };
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const parsedLen = Number(contentLength);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      controller.abort();
      return { ok: false };
    }
  }
  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? { ok: true, text } : { ok: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort();
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

export async function postRecipeRunsIngestBatch(options: {
  hub: HubCredentials;
  body: string;
  nowMs?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<PostRecipeRunsIngestResult> {
  const {
    hub,
    body,
    nowMs = Date.now(),
    signal,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    fetchImpl,
  } = options;
  const baseUrl = normalizeHubBaseUrl(hub.hubUrl);
  if (!baseUrl) {
    return { kind: "invalid_response" };
  }
  const url = `${baseUrl}${RECIPE_RUNS_INGEST_PATH}`;
  const effectiveFetch = fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await effectiveFetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hub.envCredential}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body,
      redirect: "error",
      signal: controller.signal,
    });

    const readRes = await readBoundedText(response, MAX_RESPONSE_BODY_BYTES, controller);
    let json: unknown = null;
    let jsonValid = false;
    if (readRes.ok) {
      try {
        json = JSON.parse(readRes.text);
        jsonValid = true;
      } catch {
        jsonValid = false;
      }
    }

    if (response.status === 429) {
      const retryAfterBody =
        jsonValid && typeof json === "object" && json !== null && !Array.isArray(json)
          ? (json as Record<string, unknown>).retry_after
          : undefined;
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get("retry-after"),
        retryAfterBody,
        nowMs,
      );
      const code = jsonValid ? extractSafeErrorCode(json, hub.envCredential) : undefined;
      return code
        ? { kind: "rate_limited", status: 429, retryAfterMs, code }
        : { kind: "rate_limited", status: 429, retryAfterMs };
    }

    if (!response.ok) {
      const code = jsonValid ? extractSafeErrorCode(json, hub.envCredential) : undefined;
      return code
        ? { kind: "http", status: response.status, code }
        : { kind: "http", status: response.status };
    }

    if (!readRes.ok || !jsonValid) {
      return { kind: "invalid_response" };
    }
    const parsed = RecipeRunsIngestResponseSchema.safeParse(json);
    if (!parsed.success) {
      return { kind: "invalid_response" };
    }
    return { kind: "ok", status: response.status, body: parsed.data };
  } catch {
    return timedOut ? { kind: "timeout" } : { kind: "network" };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export type HubRecipeRunsFlushResult =
  | { status: "disposed" }
  | { status: "in_flight" }
  | { status: "backoff"; nextAttemptAtMs: number }
  | { status: "idle" }
  | { status: "skipped"; reason: "no_credentials" | "invalid_credentials" }
  | {
      status: "ok";
      batchesSent: number;
      markedReported: number;
      conflicts: number;
      rejected: number;
      skippedOversized: number;
    }
  | {
      status: "stopped";
      reason:
        | "rate_limited"
        | "auth_error"
        | "http_error"
        | "network"
        | "timeout"
        | "invalid_response";
      httpStatus?: number;
      code?: string;
      nextAttemptAtMs: number;
      batchesSent: number;
      markedReported: number;
      conflicts: number;
      rejected: number;
    };

export interface HubRecipeRunsReporterOptions {
  botStore: BotStore;
  memoryStore: BotMemoryStore;
  usageLedger: UsageLedger;
  streamKey?: string;
  includeNonRecipe?: boolean;
  loadCredentials?: () => HubCredentialsLoadResult;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBatchesPerTick?: number;
  queryLimit?: number;
  now?: () => number;
  warn?: (message: string) => void;
}

export interface BackfillHistoricalDispatchesOptions {
  dryRun?: boolean;
  includeNonRecipe?: boolean;
  onlyNonRecipe?: boolean;
  resumeFromWatermark?: boolean;
  delayMs?: number;
  maxBatches?: number;
  maxItemsPerBatch?: number;
  maxBytesPerBatch?: number;
  sampleLimit?: number;
  nowMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<boolean | void>;
}

export interface BackfillSkippedCounts {
  deletedBot: number;
  detachedOrMismatch: number;
  invalid: number;
  oversized: number;
  suppressedOrAcked: number;
}

export interface BackfillBatchSummary {
  batchKind: "recipe" | "none";
  items: number;
  bytes: number;
}

export type BackfillHistoricalDispatchesResult =
  | { status: "disposed" }
  | { status: "in_flight" }
  | { status: "backoff"; nextAttemptAtMs: number; resumeCursor: string | null }
  | { status: "skipped"; reason: "no_credentials" | "invalid_credentials" }
  | {
      status: "dry_run";
      totalCandidates: number;
      totalEligible: number;
      estimatedBatches: number;
      maxBatchItems: number;
      maxBatchBytes: number;
      batches: BackfillBatchSummary[];
      samples: RecipeRunIngestItem[];
      skipped: BackfillSkippedCounts;
      resumeCursor: string | null;
    }
  | {
      status: "ok";
      totalCandidates: number;
      totalEligible: number;
      batchesSent: number;
      maxBatchItems: number;
      maxBatchBytes: number;
      markedReported: number;
      conflicts: number;
      rejected: number;
      skipped: BackfillSkippedCounts;
      resumeCursor: string | null;
    }
  | {
      status: "stopped";
      reason:
        | "rate_limited"
        | "auth_error"
        | "http_error"
        | "network"
        | "timeout"
        | "invalid_response"
        | "hub_needs_upgrade";
      httpStatus?: number;
      code?: string;
      nextAttemptAtMs: number;
      totalCandidates: number;
      batchesSent: number;
      maxBatchItems: number;
      maxBatchBytes: number;
      markedReported: number;
      conflicts: number;
      rejected: number;
      skipped: BackfillSkippedCounts;
      resumeCursor: string | null;
    };

export interface HubRecipeRunsSyncSummary {
  streamKey: string;
  acked: number;
  conflict: number;
  rejected: number;
  invalid: number;
  oversized: number;
  error: number;
  pending: number;
  watermark: string | null;
}

export class HubRecipeRunsReporter {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly usageLedger: UsageLedger;
  private readonly streamKey: string;
  private readonly backfillStreamKey: string;
  private readonly includeNonRecipe: boolean;
  private readonly loadCredentials: () => HubCredentialsLoadResult;
  private readonly fetchImpl?: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxBatchesPerTick: number;
  private readonly queryLimit: number;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;

  private inFlight = false;
  private disposed = false;
  private activeAbort: AbortController | null = null;
  private nextAttemptAtMs = 0;
  private consecutiveFailures = 0;
  private warnedLegacyRecipeKindStrip = false;

  constructor(options: HubRecipeRunsReporterOptions) {
    this.botStore = options.botStore;
    this.memoryStore = options.memoryStore;
    this.usageLedger = options.usageLedger;
    this.streamKey = options.streamKey?.trim() || HUB_SYNC_STREAM_RECIPE_RUNS;
    this.backfillStreamKey = `${this.streamKey}${HUB_SYNC_BACKFILL_STREAM_SUFFIX}`;
    this.includeNonRecipe = options.includeNonRecipe ?? true;
    this.loadCredentials = options.loadCredentials ?? loadHubCredentials;
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxBatchesPerTick = Math.max(1, options.maxBatchesPerTick ?? DEFAULT_MAX_BATCHES_PER_TICK);
    this.queryLimit = Math.max(1, Math.min(500, options.queryLimit ?? DEFAULT_QUERY_LIMIT));
    this.now = options.now ?? (() => Date.now());
    this.warn = options.warn ?? ((msg) => console.warn(msg));
  }

  private persistSyncState(input: Omit<UpsertHubSyncStateInput, "streamKey">): void {
    this.memoryStore.upsertHubSyncState({
      streamKey: this.streamKey,
      ...input,
    });
  }

  private loadSyncStateMap(entityIds: readonly string[]): Map<string, HubSyncStateRecord> {
    const map = new Map<string, HubSyncStateRecord>();
    if (entityIds.length === 0) return map;
    for (const rec of this.memoryStore.listHubSyncStates(this.streamKey, { entityIds })) {
      map.set(rec.entityId, rec);
    }
    return map;
  }

  private computeBackoffMs(kind: "auth" | "transient"): number {
    this.consecutiveFailures += 1;
    const exp = Math.min(this.consecutiveFailures - 1, 6);
    if (kind === "auth") {
      return Math.min(MAX_AUTH_BACKOFF_MS, BASE_AUTH_BACKOFF_MS * 2 ** exp);
    }
    return Math.min(MAX_ERROR_BACKOFF_MS, BASE_ERROR_BACKOFF_MS * 2 ** exp);
  }

  private recordRejectedNoneBatch(
    batch: GroupedPackedIngestBatch,
    attemptIso: string,
    httpStatus: number,
    safeCode: string,
  ): number {
    const states: UpsertHubSyncStateInput[] = batch.items.map((item) => ({
      streamKey: this.streamKey,
      entityId: item.dispatchId,
      status: "rejected",
      fingerprint: batch.fingerprints.get(item.dispatchId) ?? null,
      sourceUpdatedAt: batch.updatedAtByDispatchId.get(item.dispatchId) ?? "",
      lastAttemptAt: attemptIso,
      lastErrorCode: HUB_UNSUPPORTED_RECIPE_NONE,
      updatedAt: attemptIso,
    }));
    if (states.length > 0) {
      this.memoryStore.upsertHubSyncStates(states);
    }
    this.warn(
      `[TeamCollab] Hub rejected recipe_kind='none' batch (${UNASSIGNED_RECIPE_ID}) status=${httpStatus} code=${safeCode} count=${states.length}; upgrade Hub to support recipe_kind='none' (marked rejected in hub_sync_state for replay).`,
    );
    return states.length;
  }

  private applyIngestOkResponse(
    batch: GroupedPackedIngestBatch,
    body: RecipeRunsIngestResponse,
    hub: HubCredentials,
    attemptIso: string,
    reportedAtIso: string,
  ): {
    markedReported: number;
    conflicts: number;
    rejected: number;
    legacyNoneRejected: number;
    unsettledCount: number;
  } {
    const reportedEntries: Array<{
      dispatchId: string;
      expectedUpdatedAt: string | null;
      fingerprint: string;
    }> = [];
    const rejectedStates: UpsertHubSyncStateInput[] = [];
    let conflicts = 0;
    let rejected = 0;
    let legacyNoneRejected = 0;

    const itemById = new Map<string, RecipeRunIngestItem>();
    for (const item of batch.items) {
      itemById.set(item.dispatchId, item);
    }

    const seenResultIds = new Set<string>();
    for (const itemResult of body.results) {
      if (seenResultIds.has(itemResult.dispatchId)) {
        continue;
      }
      const sentFingerprint = batch.fingerprints.get(itemResult.dispatchId);
      if (!sentFingerprint) {
        continue;
      }
      seenResultIds.add(itemResult.dispatchId);
      const sampledUpdatedAt = batch.updatedAtByDispatchId.get(itemResult.dispatchId) ?? null;
      if (
        itemResult.status === "inserted" ||
        itemResult.status === "updated" ||
        itemResult.status === "duplicate"
      ) {
        reportedEntries.push({
          dispatchId: itemResult.dispatchId,
          expectedUpdatedAt: sampledUpdatedAt,
          fingerprint: sentFingerprint,
        });
      } else if (itemResult.status === "conflict" || itemResult.status === "rejected") {
        if (itemResult.status === "conflict") conflicts += 1;
        else rejected += 1;
        const safeCode = sanitizeSafeLogCode(itemResult.code, hub.envCredential);
        const sentItem = itemById.get(itemResult.dispatchId);
        const isLegacyNoneReject =
          itemResult.status === "rejected" &&
          sentItem?.recipeKind === "none" &&
          isLegacyHubSchemaRejection(422, safeCode);
        if (isLegacyNoneReject) {
          legacyNoneRejected += 1;
        }
        const storedCode = isLegacyNoneReject ? HUB_UNSUPPORTED_RECIPE_NONE : safeCode;
        rejectedStates.push({
          streamKey: this.streamKey,
          entityId: itemResult.dispatchId,
          status: itemResult.status,
          fingerprint: sentFingerprint,
          sourceUpdatedAt: sampledUpdatedAt ?? "",
          lastAttemptAt: attemptIso,
          lastErrorCode: storedCode,
          updatedAt: attemptIso,
        });
        if (isLegacyNoneReject) {
          this.warn(
            `[TeamCollab] Hub recipe runs ingest rejected recipe_kind='none' dispatchId=${formatSafeDispatchIdForLog(itemResult.dispatchId)} code=${safeCode}; upgrade Hub to support recipe_kind='none'.`,
          );
        } else {
          this.warn(
            `[TeamCollab] Hub recipe runs ingest item ${itemResult.status} dispatchId=${formatSafeDispatchIdForLog(itemResult.dispatchId)} code=${safeCode}`,
          );
        }
      }
    }

    if (rejectedStates.length > 0) {
      this.memoryStore.upsertHubSyncStates(rejectedStates);
    }
    let markedReported = 0;
    if (reportedEntries.length > 0) {
      markedReported = this.memoryStore.markDispatchesHubReportedWithSyncState(
        reportedEntries,
        reportedAtIso,
        this.streamKey,
      );
    }
    const nonLegacyRejected = rejected - legacyNoneRejected;
    const unsettledCount = Math.max(
      0,
      batch.items.length - (markedReported + conflicts + nonLegacyRejected),
    );
    return { markedReported, conflicts, rejected, legacyNoneRejected, unsettledCount };
  }

  private async postGroupedBatchWithLegacyFallback(params: {
    batch: GroupedPackedIngestBatch;
    hub: HubCredentials;
    nowMs: number;
    signal: AbortSignal;
  }): Promise<{ res: PostRecipeRunsIngestResult; retriedLegacy: boolean }> {
    const first = await postRecipeRunsIngestBatch({
      hub: params.hub,
      body: params.batch.body,
      nowMs: params.nowMs,
      signal: params.signal,
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
    });
    if (
      params.batch.batchKind === "recipe" &&
      first.kind === "http" &&
      isLegacyHubSchemaRejection(
        first.status,
        sanitizeSafeLogCode(first.code, params.hub.envCredential),
      ) &&
      !this.disposed
    ) {
      const legacyBody = serializeItemsBodyWithoutRecipeKind(params.batch.items);
      const retry = await postRecipeRunsIngestBatch({
        hub: params.hub,
        body: legacyBody,
        nowMs: params.nowMs,
        signal: params.signal,
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      });
      if (retry.kind === "ok" && !this.warnedLegacyRecipeKindStrip) {
        this.warnedLegacyRecipeKindStrip = true;
        this.warn(
          "[TeamCollab] Hub rejected recipeKind field on formal/adhoc batch; retried in legacy mode without recipeKind. Upgrade Hub to support recipe_kind='none'.",
        );
      }
      return { res: retry, retriedLegacy: true };
    }
    return { res: first, retriedLegacy: false };
  }

  async flush(nowMs: number = this.now()): Promise<HubRecipeRunsFlushResult> {
    if (this.disposed) {
      return { status: "disposed" };
    }
    if (this.inFlight) {
      return { status: "in_flight" };
    }
    if (nowMs < this.nextAttemptAtMs) {
      return { status: "backoff", nextAttemptAtMs: this.nextAttemptAtMs };
    }

    this.inFlight = true;
    const controller = new AbortController();
    this.activeAbort = controller;

    let batchesSent = 0;
    let markedReported = 0;
    let conflicts = 0;
    let rejected = 0;
    let skippedOversized = 0;

    try {
      const hasAnyPending = this.memoryStore.listPendingHubReportDispatches(1, {
        includeNonRecipe: this.includeNonRecipe,
        terminalOnly: true,
        excludeSyncedStreamKey: this.streamKey,
      });
      if (hasAnyPending.length === 0) {
        return { status: "idle" };
      }

      const credResult = this.loadCredentials();
      if (!credResult.ok) {
        // Silent skip when Hub env credentials are absent, unconfigured, or malformed.
        return {
          status: "skipped",
          reason: credResult.reason === "file_missing" ? "no_credentials" : "invalid_credentials",
        };
      }
      const hub = credResult.hub;

      const allBots = this.botStore.listBots();
      const botById = new Map<string, (typeof allBots)[number]>();
      const excludeSourceBotIds: string[] = [];
      for (const bot of allBots) {
        botById.set(bot.id, bot);
        if (bot.hubBinding) {
          if (bot.hubBinding.state === "detached" || !doesHubMatchBinding(hub, bot.hubBinding)) {
            excludeSourceBotIds.push(bot.id);
          }
        }
      }

      const pending = this.memoryStore.listPendingHubReportDispatches(this.queryLimit, {
        includeNonRecipe: this.includeNonRecipe,
        terminalOnly: true,
        excludeSourceBotIds,
        excludeSyncedStreamKey: this.streamKey,
      });
      if (pending.length === 0) {
        return { status: "idle" };
      }

      const attemptIso = new Date(nowMs).toISOString();
      const persistedStates = this.loadSyncStateMap(pending.map((dsp) => dsp.dispatchId));
      const eligible: BotDispatchRecord[] = [];
      const updatedAtByDispatchId = new Map<string, string>();
      for (const dsp of pending) {
        const bot = botById.get(dsp.sourceBotId);
        // Never upload dispatches for deleted/unknown bots or detached/cross-Hub bindings.
        if (!bot) continue;
        if (bot.hubBinding) {
          if (bot.hubBinding.state === "detached") continue;
          if (!doesHubMatchBinding(hub, bot.hubBinding)) continue;
        }
        // Short-circuit unchanged suppressed/acked rows from persistent hub_sync_state before querying usage.sqlite.
        const persisted = persistedStates.get(dsp.dispatchId);
        if (
          persisted &&
          (isSuppressedSyncStatus(persisted.status) || persisted.status === "acked") &&
          persisted.sourceUpdatedAt === dsp.updatedAt
        ) {
          continue;
        }
        eligible.push(dsp);
        updatedAtByDispatchId.set(dsp.dispatchId, dsp.updatedAt);
      }
      if (eligible.length === 0) {
        return { status: "idle" };
      }

      const lookup = this.usageLedger.lookupTurnEventsForDispatches({
        dispatchIds: eligible.map((d) => d.dispatchId),
        agentTurns: eligible
          .filter((d): d is BotDispatchRecord & { turnId: string } => Boolean(d.turnId))
          .map((d) => ({ agentId: d.targetAgentId, turnId: d.turnId })),
      });
      const joinedRows = joinDispatchesWithTurnUsage(eligible, lookup);

      const candidateItems: RecipeRunIngestItem[] = [];
      for (const row of joinedRows) {
        const bot = botById.get(row.dispatch.sourceBotId)!;
        const built = buildRecipeRunIngestItem(row, {
          scope: bot.scope,
          ownerMemberId: bot.ownerMemberId,
          teamSlug: bot.teamSlug,
        });
        const prev = persistedStates.get(row.dispatch.dispatchId);
        if (!built.ok) {
          const skipFingerprint = `local_invalid:${built.reason}`;
          if (
            prev?.fingerprint !== skipFingerprint ||
            prev.sourceUpdatedAt !== row.dispatch.updatedAt
          ) {
            this.persistSyncState({
              entityId: row.dispatch.dispatchId,
              status: "invalid",
              fingerprint: skipFingerprint,
              sourceUpdatedAt: row.dispatch.updatedAt,
              lastAttemptAt: attemptIso,
              lastErrorCode: sanitizeSafeLogCode(built.reason),
              updatedAt: attemptIso,
            });
            this.warn(
              `[TeamCollab] Hub recipe runs ingest skipped dispatchId=${formatSafeDispatchIdForLog(row.dispatch.dispatchId)} reason=${built.reason}`,
            );
          }
          continue;
        }
        const fp = computeIngestItemFingerprint(built.item);
        if (
          prev &&
          (isSuppressedSyncStatus(prev.status) || prev.status === "acked") &&
          prev.fingerprint === fp
        ) {
          this.persistSyncState({
            entityId: built.item.dispatchId,
            status: prev.status,
            fingerprint: fp,
            sourceUpdatedAt: row.dispatch.updatedAt,
            ackedAt: prev.ackedAt,
            lastAttemptAt: attemptIso,
            lastErrorCode: prev.lastErrorCode,
            updatedAt: attemptIso,
          });
          continue;
        }
        candidateItems.push(built.item);
      }
      if (candidateItems.length === 0) {
        return { status: "idle" };
      }

      const packed = packGroupedRecipeRunIngestBatches(candidateItems, { updatedAtByDispatchId });
      for (const over of packed.oversized) {
        skippedOversized += 1;
        this.persistSyncState({
          entityId: over.dispatchId,
          status: "oversized",
          fingerprint: over.fingerprint,
          sourceUpdatedAt: updatedAtByDispatchId.get(over.dispatchId) ?? "",
          lastAttemptAt: attemptIso,
          lastErrorCode: "OVERSIZED",
          updatedAt: attemptIso,
        });
        this.warn(
          `[TeamCollab] Hub recipe runs ingest skipped oversized dispatchId=${formatSafeDispatchIdForLog(over.dispatchId)} bytes=${over.byteLength}`,
        );
      }
      if (packed.batches.length === 0) {
        return {
          status: "ok",
          batchesSent: 0,
          markedReported: 0,
          conflicts: 0,
          rejected: 0,
          skippedOversized,
        };
      }

      const batchesToSend = packed.batches.slice(0, this.maxBatchesPerTick);
      for (const batch of batchesToSend) {
        if (this.disposed) {
          return { status: "disposed" };
        }
        batchesSent += 1;
        const { res } = await this.postGroupedBatchWithLegacyFallback({
          batch,
          hub,
          nowMs,
          signal: controller.signal,
        });
        if (this.disposed) {
          return { status: "disposed" };
        }

        if (res.kind === "rate_limited") {
          this.nextAttemptAtMs = nowMs + res.retryAfterMs;
          const safeCode = sanitizeSafeLogCode(res.code, hub.envCredential);
          this.warn(
            `[TeamCollab] Hub recipe runs ingest rate limited status=429 code=${safeCode} retryAfterMs=${res.retryAfterMs}`,
          );
          return {
            status: "stopped",
            reason: "rate_limited",
            httpStatus: 429,
            code: safeCode,
            nextAttemptAtMs: this.nextAttemptAtMs,
            batchesSent,
            markedReported,
            conflicts,
            rejected,
          };
        }

        if (res.kind === "http") {
          const safeCode = sanitizeSafeLogCode(res.code, hub.envCredential);
          if (batch.batchKind === "none" && isLegacyHubSchemaRejection(res.status, safeCode)) {
            rejected += this.recordRejectedNoneBatch(batch, attemptIso, res.status, safeCode);
            continue;
          }
          const isAuth = res.status === 401 || res.status === 403;
          const backoffMs = this.computeBackoffMs(isAuth ? "auth" : "transient");
          this.nextAttemptAtMs = nowMs + backoffMs;
          this.warn(
            `[TeamCollab] Hub recipe runs ingest failed status=${res.status} code=${safeCode} batchSize=${batch.items.length} bytes=${batch.byteLength} backoffMs=${backoffMs}`,
          );
          return {
            status: "stopped",
            reason: isAuth ? "auth_error" : "http_error",
            httpStatus: res.status,
            code: safeCode,
            nextAttemptAtMs: this.nextAttemptAtMs,
            batchesSent,
            markedReported,
            conflicts,
            rejected,
          };
        }

        if (res.kind === "network" || res.kind === "timeout" || res.kind === "invalid_response") {
          const backoffMs = this.computeBackoffMs("transient");
          this.nextAttemptAtMs = nowMs + backoffMs;
          this.warn(
            `[TeamCollab] Hub recipe runs ingest failed reason=${res.kind} batchSize=${batch.items.length} backoffMs=${backoffMs}`,
          );
          return {
            status: "stopped",
            reason: res.kind,
            nextAttemptAtMs: this.nextAttemptAtMs,
            batchesSent,
            markedReported,
            conflicts,
            rejected,
          };
        }

        this.consecutiveFailures = 0;
        this.nextAttemptAtMs = 0;
        const applied = this.applyIngestOkResponse(
          batch,
          res.body,
          hub,
          attemptIso,
          new Date(nowMs).toISOString(),
        );
        markedReported += applied.markedReported;
        conflicts += applied.conflicts;
        rejected += applied.rejected;
      }

      return {
        status: "ok",
        batchesSent,
        markedReported,
        conflicts,
        rejected,
        skippedOversized,
      };
    } finally {
      this.inFlight = false;
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }

  /**
   * Idempotently backfills historical terminal `bot_dispatches` (including non-recipe rows)
   * with dual batch caps (`<= 100` items and UTF-8 body `<= 262144` bytes), inter-batch throttling,
   * persistent resume watermark in `hub_sync_state`, and a zero-mutation `dryRun` preview mode.
   */
  async backfillHistoricalDispatches(
    options: BackfillHistoricalDispatchesOptions = {},
  ): Promise<BackfillHistoricalDispatchesResult> {
    if (this.disposed) {
      return { status: "disposed" };
    }
    const dryRun = options.dryRun === true;
    const includeNonRecipe = options.includeNonRecipe ?? true;
    const onlyNonRecipe = options.onlyNonRecipe === true;
    const resumeFromWatermark = options.resumeFromWatermark ?? true;
    const currentNowMs = (): number => options.nowMs ?? this.now();
    const startNowMs = currentNowMs();
    const delayMs = Math.max(0, Math.min(MAX_BACKFILL_DELAY_MS, Math.floor(options.delayMs ?? 0)));
    const maxItemsPerBatch = Math.max(
      1,
      Math.min(
        MAX_RECIPE_RUNS_INGEST_BATCH_SIZE,
        Math.floor(options.maxItemsPerBatch ?? MAX_RECIPE_RUNS_INGEST_BATCH_SIZE),
      ),
    );
    const maxBytesPerBatch = Math.max(
      128,
      Math.min(
        SAFE_RECIPE_RUNS_INGEST_BODY_BYTES,
        Math.floor(options.maxBytesPerBatch ?? SAFE_RECIPE_RUNS_INGEST_BODY_BYTES),
      ),
    );
    const maxBatches =
      options.maxBatches !== undefined && Number.isFinite(options.maxBatches)
        ? Math.max(1, Math.floor(options.maxBatches))
        : Number.POSITIVE_INFINITY;
    const sampleLimit = Math.max(
      0,
      Math.min(20, Math.floor(options.sampleLimit ?? DEFAULT_BACKFILL_SAMPLE_COUNT)),
    );
    const sleepFn = options.sleep ?? sleepWithAbort;

    const initialResumeCursor = resumeFromWatermark ? this.getBackfillWatermark() : null;

    if (!dryRun) {
      if (this.inFlight) {
        return { status: "in_flight" };
      }
      if (startNowMs < this.nextAttemptAtMs) {
        return {
          status: "backoff",
          nextAttemptAtMs: this.nextAttemptAtMs,
          resumeCursor: initialResumeCursor,
        };
      }
    }

    const credResult = this.loadCredentials();
    let hub: HubCredentials | null = null;
    if (credResult.ok) {
      hub = credResult.hub;
    } else if (!dryRun) {
      return {
        status: "skipped",
        reason: credResult.reason === "file_missing" ? "no_credentials" : "invalid_credentials",
      };
    }

    const controller = new AbortController();
    if (!dryRun) {
      this.inFlight = true;
      this.activeAbort = controller;
    }

    const skipped: BackfillSkippedCounts = {
      deletedBot: 0,
      detachedOrMismatch: 0,
      invalid: 0,
      oversized: 0,
      suppressedOrAcked: 0,
    };
    let totalCandidates = 0;
    let totalEligible = 0;
    let batchesSent = 0;
    let maxBatchItems = 0;
    let maxBatchBytes = 0;
    let markedReported = 0;
    let conflicts = 0;
    let rejected = 0;
    let latestResumeCursor = initialResumeCursor;
    const dryRunBatches: BackfillBatchSummary[] = [];
    const samples: RecipeRunIngestItem[] = [];

    try {
      const allBots = this.botStore.listBots();
      const botById = new Map<string, (typeof allBots)[number]>();
      for (const bot of allBots) {
        botById.set(bot.id, bot);
      }

      const attemptIso = new Date(startNowMs).toISOString();
      let scanCursor = parseBackfillResumeCursor(initialResumeCursor);
      const scanLimit = this.queryLimit;
      let allSettledSoFar = true;

      for (;;) {
        if (!dryRun && this.disposed) {
          return { status: "disposed" };
        }
        const chunk = this.memoryStore.listPendingHubReportDispatches(scanLimit, {
          includeNonRecipe,
          onlyNonRecipe,
          terminalOnly: true,
          excludeSyncedStreamKey: this.streamKey,
          order: "asc",
          afterCursor: scanCursor,
        });
        if (chunk.length === 0) {
          break;
        }
        totalCandidates += chunk.length;

        const lastScanned = chunk[chunk.length - 1]!;
        const nextScanCursor = {
          createdAt: lastScanned.createdAt,
          dispatchId: lastScanned.dispatchId,
        };
        const persistedStates = this.loadSyncStateMap(chunk.map((dsp) => dsp.dispatchId));
        const eligible: BotDispatchRecord[] = [];
        const updatedAtByDispatchId = new Map<string, string>();
        const cursorByDispatchId = new Map<string, string>();

        for (const dsp of chunk) {
          cursorByDispatchId.set(
            dsp.dispatchId,
            formatBackfillResumeCursor(dsp.createdAt, dsp.dispatchId),
          );
          const bot = botById.get(dsp.sourceBotId);
          if (!bot) {
            skipped.deletedBot += 1;
            continue;
          }
          if (bot.hubBinding) {
            if (bot.hubBinding.state === "detached") {
              skipped.detachedOrMismatch += 1;
              continue;
            }
            if (hub && !doesHubMatchBinding(hub, bot.hubBinding)) {
              skipped.detachedOrMismatch += 1;
              continue;
            }
          }
          const persisted = persistedStates.get(dsp.dispatchId);
          if (
            persisted &&
            (isSuppressedSyncStatus(persisted.status) || persisted.status === "acked") &&
            persisted.sourceUpdatedAt === dsp.updatedAt
          ) {
            skipped.suppressedOrAcked += 1;
            continue;
          }
          eligible.push(dsp);
          updatedAtByDispatchId.set(dsp.dispatchId, dsp.updatedAt);
        }

        if (eligible.length > 0) {
          const lookup = this.usageLedger.lookupTurnEventsForDispatches({
            dispatchIds: eligible.map((d) => d.dispatchId),
            agentTurns: eligible
              .filter((d): d is BotDispatchRecord & { turnId: string } => Boolean(d.turnId))
              .map((d) => ({ agentId: d.targetAgentId, turnId: d.turnId })),
          });
          const joinedRows = joinDispatchesWithTurnUsage(eligible, lookup);
          const candidateItems: RecipeRunIngestItem[] = [];

          for (const row of joinedRows) {
            const bot = botById.get(row.dispatch.sourceBotId)!;
            const built = buildRecipeRunIngestItem(row, {
              scope: bot.scope,
              ownerMemberId: bot.ownerMemberId,
              teamSlug: bot.teamSlug,
            });
            const prev = persistedStates.get(row.dispatch.dispatchId);
            if (!built.ok) {
              skipped.invalid += 1;
              if (!dryRun) {
                const skipFingerprint = `local_invalid:${built.reason}`;
                if (
                  prev?.fingerprint !== skipFingerprint ||
                  prev.sourceUpdatedAt !== row.dispatch.updatedAt
                ) {
                  this.persistSyncState({
                    entityId: row.dispatch.dispatchId,
                    status: "invalid",
                    fingerprint: skipFingerprint,
                    sourceUpdatedAt: row.dispatch.updatedAt,
                    lastAttemptAt: attemptIso,
                    lastErrorCode: sanitizeSafeLogCode(built.reason),
                    updatedAt: attemptIso,
                  });
                  this.warn(
                    `[TeamCollab] Hub backfill skipped dispatchId=${formatSafeDispatchIdForLog(row.dispatch.dispatchId)} reason=${built.reason}`,
                  );
                }
              }
              continue;
            }
            const fp = computeIngestItemFingerprint(built.item);
            if (
              prev &&
              (isSuppressedSyncStatus(prev.status) || prev.status === "acked") &&
              prev.fingerprint === fp
            ) {
              skipped.suppressedOrAcked += 1;
              if (!dryRun) {
                this.persistSyncState({
                  entityId: built.item.dispatchId,
                  status: prev.status,
                  fingerprint: fp,
                  sourceUpdatedAt: row.dispatch.updatedAt,
                  ackedAt: prev.ackedAt,
                  lastAttemptAt: attemptIso,
                  lastErrorCode: prev.lastErrorCode,
                  updatedAt: attemptIso,
                });
              }
              continue;
            }
            candidateItems.push(built.item);
            if (samples.length < sampleLimit) {
              samples.push(built.item);
            }
          }

          if (candidateItems.length > 0) {
            const packed = packGroupedRecipeRunIngestBatches(candidateItems, {
              maxItems: maxItemsPerBatch,
              maxBytes: maxBytesPerBatch,
              updatedAtByDispatchId,
            });
            for (const over of packed.oversized) {
              skipped.oversized += 1;
              if (!dryRun) {
                this.persistSyncState({
                  entityId: over.dispatchId,
                  status: "oversized",
                  fingerprint: over.fingerprint,
                  sourceUpdatedAt: updatedAtByDispatchId.get(over.dispatchId) ?? "",
                  lastAttemptAt: attemptIso,
                  lastErrorCode: "OVERSIZED",
                  updatedAt: attemptIso,
                });
                this.warn(
                  `[TeamCollab] Hub backfill skipped oversized dispatchId=${formatSafeDispatchIdForLog(over.dispatchId)} bytes=${over.byteLength}`,
                );
              }
            }

            const eligiblePackedCount = packed.batches.reduce((sum, b) => sum + b.items.length, 0);
            totalEligible += eligiblePackedCount;

            if (dryRun) {
              for (const batch of packed.batches) {
                if (batch.items.length > maxBatchItems) maxBatchItems = batch.items.length;
                if (batch.byteLength > maxBatchBytes) maxBatchBytes = batch.byteLength;
                dryRunBatches.push({
                  batchKind: batch.batchKind,
                  items: batch.items.length,
                  bytes: batch.byteLength,
                });
              }
            } else {
              const allRecipeOnlyOrPure =
                onlyNonRecipe ||
                packed.batches.every((b) => b.batchKind === packed.batches[0]!.batchKind);
              for (const batch of packed.batches) {
                if (batchesSent >= maxBatches) {
                  return {
                    status: "ok",
                    totalCandidates,
                    totalEligible,
                    batchesSent,
                    maxBatchItems,
                    maxBatchBytes,
                    markedReported,
                    conflicts,
                    rejected,
                    skipped,
                    resumeCursor: latestResumeCursor,
                  };
                }
                if (batchesSent > 0 && delayMs > 0) {
                  const keepGoing = await sleepFn(delayMs, controller.signal);
                  if (keepGoing === false || this.disposed || controller.signal.aborted) {
                    return { status: "disposed" };
                  }
                }
                if (this.disposed) {
                  return { status: "disposed" };
                }

                batchesSent += 1;
                if (batch.items.length > maxBatchItems) maxBatchItems = batch.items.length;
                if (batch.byteLength > maxBatchBytes) maxBatchBytes = batch.byteLength;

                const reqNowMs = currentNowMs();
                const { res } = await this.postGroupedBatchWithLegacyFallback({
                  batch,
                  hub: hub!,
                  nowMs: reqNowMs,
                  signal: controller.signal,
                });
                if (this.disposed) {
                  return { status: "disposed" };
                }
                const resNowMs = currentNowMs();
                const resAttemptIso = new Date(resNowMs).toISOString();

                if (res.kind === "rate_limited") {
                  this.nextAttemptAtMs = resNowMs + res.retryAfterMs;
                  const safeCode = sanitizeSafeLogCode(res.code, hub!.envCredential);
                  this.warn(
                    `[TeamCollab] Hub backfill rate limited status=429 code=${safeCode} retryAfterMs=${res.retryAfterMs} resumeCursor=${latestResumeCursor ?? "start"}`,
                  );
                  return {
                    status: "stopped",
                    reason: "rate_limited",
                    httpStatus: 429,
                    code: safeCode,
                    nextAttemptAtMs: this.nextAttemptAtMs,
                    totalCandidates,
                    batchesSent,
                    maxBatchItems,
                    maxBatchBytes,
                    markedReported,
                    conflicts,
                    rejected,
                    skipped,
                    resumeCursor: latestResumeCursor,
                  };
                }

                if (res.kind === "http") {
                  const safeCode = sanitizeSafeLogCode(res.code, hub!.envCredential);
                  if (
                    batch.batchKind === "none" &&
                    isLegacyHubSchemaRejection(res.status, safeCode)
                  ) {
                    rejected += this.recordRejectedNoneBatch(
                      batch,
                      resAttemptIso,
                      res.status,
                      safeCode,
                    );
                    const backoffMs = this.computeBackoffMs("transient");
                    this.nextAttemptAtMs = resNowMs + backoffMs;
                    return {
                      status: "stopped",
                      reason: "hub_needs_upgrade",
                      httpStatus: res.status,
                      code: safeCode,
                      nextAttemptAtMs: this.nextAttemptAtMs,
                      totalCandidates,
                      batchesSent,
                      maxBatchItems,
                      maxBatchBytes,
                      markedReported,
                      conflicts,
                      rejected,
                      skipped,
                      resumeCursor: latestResumeCursor,
                    };
                  }
                  const isAuth = res.status === 401 || res.status === 403;
                  const backoffMs = this.computeBackoffMs(isAuth ? "auth" : "transient");
                  this.nextAttemptAtMs = resNowMs + backoffMs;
                  this.warn(
                    `[TeamCollab] Hub backfill failed status=${res.status} code=${safeCode} batchSize=${batch.items.length} bytes=${batch.byteLength} backoffMs=${backoffMs} resumeCursor=${latestResumeCursor ?? "start"}`,
                  );
                  return {
                    status: "stopped",
                    reason: isAuth ? "auth_error" : "http_error",
                    httpStatus: res.status,
                    code: safeCode,
                    nextAttemptAtMs: this.nextAttemptAtMs,
                    totalCandidates,
                    batchesSent,
                    maxBatchItems,
                    maxBatchBytes,
                    markedReported,
                    conflicts,
                    rejected,
                    skipped,
                    resumeCursor: latestResumeCursor,
                  };
                }

                if (
                  res.kind === "network" ||
                  res.kind === "timeout" ||
                  res.kind === "invalid_response"
                ) {
                  const backoffMs = this.computeBackoffMs("transient");
                  this.nextAttemptAtMs = resNowMs + backoffMs;
                  this.warn(
                    `[TeamCollab] Hub backfill failed reason=${res.kind} batchSize=${batch.items.length} backoffMs=${backoffMs} resumeCursor=${latestResumeCursor ?? "start"}`,
                  );
                  return {
                    status: "stopped",
                    reason: res.kind,
                    nextAttemptAtMs: this.nextAttemptAtMs,
                    totalCandidates,
                    batchesSent,
                    maxBatchItems,
                    maxBatchBytes,
                    markedReported,
                    conflicts,
                    rejected,
                    skipped,
                    resumeCursor: latestResumeCursor,
                  };
                }

                this.consecutiveFailures = 0;
                this.nextAttemptAtMs = 0;
                const applied = this.applyIngestOkResponse(
                  batch,
                  res.body,
                  hub!,
                  resAttemptIso,
                  resAttemptIso,
                );
                markedReported += applied.markedReported;
                conflicts += applied.conflicts;
                rejected += applied.rejected;

                if (applied.legacyNoneRejected > 0) {
                  const backoffMs = this.computeBackoffMs("transient");
                  this.nextAttemptAtMs = resNowMs + backoffMs;
                  return {
                    status: "stopped",
                    reason: "hub_needs_upgrade",
                    code: HUB_UNSUPPORTED_RECIPE_NONE,
                    nextAttemptAtMs: this.nextAttemptAtMs,
                    totalCandidates,
                    batchesSent,
                    maxBatchItems,
                    maxBatchBytes,
                    markedReported,
                    conflicts,
                    rejected,
                    skipped,
                    resumeCursor: latestResumeCursor,
                  };
                }

                if (applied.unsettledCount > 0) {
                  allSettledSoFar = false;
                } else if (allRecipeOnlyOrPure && allSettledSoFar) {
                  let batchMaxCursor: string | null = null;
                  for (const item of batch.items) {
                    const c = cursorByDispatchId.get(item.dispatchId);
                    if (c && (!batchMaxCursor || compareSyncCursors(c, batchMaxCursor) > 0)) {
                      batchMaxCursor = c;
                    }
                  }
                  if (batchMaxCursor) {
                    this.memoryStore.advanceHubSyncWatermark(
                      this.backfillStreamKey,
                      batchMaxCursor,
                      resAttemptIso,
                    );
                    latestResumeCursor = this.getBackfillWatermark() ?? batchMaxCursor;
                  }
                }
              }

              if (!allRecipeOnlyOrPure && allSettledSoFar) {
                const chunkEndCursor = formatBackfillResumeCursor(
                  nextScanCursor.createdAt,
                  nextScanCursor.dispatchId,
                );
                const endAttemptIso = new Date(currentNowMs()).toISOString();
                this.memoryStore.advanceHubSyncWatermark(
                  this.backfillStreamKey,
                  chunkEndCursor,
                  endAttemptIso,
                );
                latestResumeCursor = this.getBackfillWatermark() ?? chunkEndCursor;
              }
            }
          }
        }

        scanCursor = nextScanCursor;
        if (chunk.length < scanLimit) {
          break;
        }
      }

      if (dryRun) {
        return {
          status: "dry_run",
          totalCandidates,
          totalEligible,
          estimatedBatches: dryRunBatches.length,
          maxBatchItems,
          maxBatchBytes,
          batches: dryRunBatches,
          samples,
          skipped,
          resumeCursor: latestResumeCursor,
        };
      }

      return {
        status: "ok",
        totalCandidates,
        totalEligible,
        batchesSent,
        maxBatchItems,
        maxBatchBytes,
        markedReported,
        conflicts,
        rejected,
        skipped,
        resumeCursor: latestResumeCursor,
      };
    } finally {
      if (!dryRun) {
        this.inFlight = false;
        if (this.activeAbort === controller) {
          this.activeAbort = null;
        }
      }
    }
  }

  replayUnsupportedRecipeNoneRejections(): number {
    const rejected = this.memoryStore.listHubSyncStates(this.streamKey, {
      statuses: ["rejected"],
    });
    let cleared = 0;
    for (const rec of rejected) {
      if (rec.lastErrorCode === HUB_UNSUPPORTED_RECIPE_NONE) {
        if (this.memoryStore.deleteHubSyncState(this.streamKey, rec.entityId)) {
          cleared += 1;
        }
      }
    }
    if (cleared > 0) {
      this.memoryStore.deleteHubSyncState(
        this.backfillStreamKey,
        HUB_SYNC_STREAM_WATERMARK_ENTITY_ID,
      );
    }
    return cleared;
  }

  getBackfillWatermark(): string | null {
    return this.memoryStore.getHubSyncWatermark(this.backfillStreamKey);
  }

  getSuppressedCount(): number {
    return this.memoryStore.countHubSyncStates(this.streamKey, {
      statuses: SUPPRESSED_SYNC_STATUSES,
    });
  }

  getAckedCount(): number {
    return this.memoryStore.countHubSyncStates(this.streamKey, {
      statuses: ["acked"],
    });
  }

  getWatermark(): string | null {
    return this.memoryStore.getHubSyncWatermark(this.streamKey);
  }

  setWatermark(cursor: string, updatedAt?: string): boolean {
    return this.memoryStore.advanceHubSyncWatermark(this.streamKey, cursor, updatedAt);
  }

  getSyncStateSummary(): HubRecipeRunsSyncSummary {
    return {
      streamKey: this.streamKey,
      acked: this.memoryStore.countHubSyncStates(this.streamKey, { statuses: ["acked"] }),
      conflict: this.memoryStore.countHubSyncStates(this.streamKey, { statuses: ["conflict"] }),
      rejected: this.memoryStore.countHubSyncStates(this.streamKey, { statuses: ["rejected"] }),
      invalid: this.memoryStore.countHubSyncStates(this.streamKey, { statuses: ["invalid"] }),
      oversized: this.memoryStore.countHubSyncStates(this.streamKey, { statuses: ["oversized"] }),
      error: this.memoryStore.countHubSyncStates(this.streamKey, { statuses: ["error"] }),
      pending: this.memoryStore.countHubSyncStates(this.streamKey, { statuses: ["pending"] }),
      watermark: this.getWatermark(),
    };
  }

  getNextAttemptAtMs(): number {
    return this.nextAttemptAtMs;
  }

  dispose(): void {
    this.disposed = true;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
  }
}
