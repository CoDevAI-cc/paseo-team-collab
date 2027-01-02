import crypto from "node:crypto";
import { z } from "zod";
import { normalizeHubBaseUrl } from "../shared/bots.js";
import { decodePercentSegmentsTolerant, hasControlChar } from "../shared/recipe-score.js";
import {
  formatCanonicalSyncTimestamp,
  type BotMemoryStore,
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
import { isSafeIdentifierToken, parseRetryAfterMs } from "./hub-recipe-runs-reporter.js";
import type {
  PendingHubAuditEventRow,
  PendingHubTurnEventRow,
  UsageLedger,
} from "./usage-ledger.js";

export const TELEMETRY_USAGE_INGEST_PATH =
  "/api/agent-hub/env-daemon/team-bots/telemetry/usage-ingest";
export const TELEMETRY_AUDIT_INGEST_PATH =
  "/api/agent-hub/env-daemon/team-bots/telemetry/audit-ingest";

export const HUB_SYNC_STREAM_USAGE_EVENTS = "usage_events" as const;
export const HUB_SYNC_STREAM_AUDIT_EVENTS = "audit_events" as const;
export const HUB_SYNC_STREAM_TASK_EVENTS = "task_events" as const;
export const HUB_SYNC_STREAM_DELEGATION_TRANSITIONS = "delegation_transitions" as const;

export type HubTelemetryStreamKey =
  | typeof HUB_SYNC_STREAM_USAGE_EVENTS
  | typeof HUB_SYNC_STREAM_AUDIT_EVENTS
  | typeof HUB_SYNC_STREAM_TASK_EVENTS
  | typeof HUB_SYNC_STREAM_DELEGATION_TRANSITIONS;

export const TELEMETRY_INGEST_INTERVAL_MS = 60_000;
export const MAX_TELEMETRY_INGEST_BATCH_SIZE = 100;
export const MAX_TELEMETRY_INGEST_BODY_BYTES = 262_144;
export const SAFE_TELEMETRY_INGEST_BODY_BYTES = MAX_TELEMETRY_INGEST_BODY_BYTES - 1;

const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BATCHES_PER_TICK = 5;
const DEFAULT_QUERY_LIMIT = 500;
const BASE_ERROR_BACKOFF_MS = 30_000;
const MAX_ERROR_BACKOFF_MS = 15 * 60_000;
const BASE_AUTH_BACKOFF_MS = 5 * 60_000;
const MAX_AUTH_BACKOFF_MS = 30 * 60_000;
const LEGACY_ENDPOINT_BACKOFF_MS = 15 * 60_000;
const INCOMPATIBLE_REQUEST_BACKOFF_MS = 5 * 60_000;
const MAX_INT32 = 2_147_483_647;
const MAX_COST_USD = 100_000;
const MAX_DELEGATION_DEPTH = 5;

const SUPPRESSED_SYNC_STATUSES: readonly HubSyncStateStatus[] = [
  "conflict",
  "rejected",
  "invalid",
  "oversized",
];

const MAX_HUB_TURN_KEY_LENGTH = 128;
const FOLDED_TURN_KEY_SEPARATOR = ":h:";
const FOLDED_TURN_KEY_HASH_HEX_LEN = 32;
const FOLDED_TURN_KEY_MAX_PREFIX_LEN =
  MAX_HUB_TURN_KEY_LENGTH - FOLDED_TURN_KEY_SEPARATOR.length - FOLDED_TURN_KEY_HASH_HEX_LEN;

const TERMINAL_USAGE_OUTCOMES = new Set(["completed", "failed", "aborted", "timeout", "error"]);
const RESERVED_NON_MEMBER_OWNER_IDS = new Set(["unclaimed", "system-bot", "unknown", "none"]);
const SAFE_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const TOKEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UNBOUNDED_TOKEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MEMBER_OR_BOT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const SHORT_KIND_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,47}$/;
const STATUS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const ACTION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const TELEMETRY_SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\/Users\//i,
  /\/home\//i,
  /\/etc\//i,
  /\/root\//i,
  /~\/\.(?:ssh|paseo)(?=$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])MEMORY\.md(?=$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])USER\.md(?=$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])profiles[/\\]/i,
  /(?:^|[^A-Za-z0-9])memory[/\\]daily[/\\]/i,
  /(?:^|[^A-Za-z0-9])daily[/\\]/i,
  /(?:^|[\s/\\])\.(?:env)(?:$|[.\s/\\])/i,
  /(?:^|[^A-Za-z0-9])secrets\.json(?=$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])bots\.sqlite(?=$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])usage\.sqlite(?=$|[^A-Za-z0-9])/i,
  /(?:^|[^A-Za-z0-9])cdah_[A-Za-z0-9_-]*/i,
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{4,}/,
  /(?:^|[^A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{4,}/,
  /(?:^|[^A-Za-z0-9])glpat[-_][A-Za-z0-9_-]{4,}/,
  /(?:^|[^A-Za-z0-9])eyJ[A-Za-z0-9_-]{4,}/,
  /(?:^|[^A-Za-z0-9])Bearer(?=$|[^A-Za-z0-9])/i,
  /PRIVATE KEY/i,
];

function containsSensitiveTelemetryMaterial(raw: string): boolean {
  if (!raw) return false;
  if (hasControlChar(raw)) return true;
  let current = raw;
  for (let round = 0; round < 3; round += 1) {
    for (const pattern of TELEMETRY_SENSITIVE_PATTERNS) {
      if (pattern.test(current)) {
        return true;
      }
    }
    if (!current.includes("%")) break;
    const decoded = decodePercentSegmentsTolerant(current);
    if (decoded === current) break;
    current = decoded;
  }
  return false;
}

function sanitizeOptionalToken(
  raw: string | null | undefined,
  pattern: RegExp,
  options?: { allowSlash?: boolean },
): { ok: true; value: string | null } | { ok: false; sensitive: boolean } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, sensitive: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (containsSensitiveTelemetryMaterial(trimmed)) {
    return { ok: false, sensitive: true };
  }
  if (
    options?.allowSlash &&
    (trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.includes("//"))
  ) {
    return { ok: false, sensitive: false };
  }
  if (!pattern.test(trimmed) || !isSafeIdentifierToken(trimmed)) {
    return { ok: false, sensitive: false };
  }
  return { ok: true, value: trimmed };
}

function sanitizeSafeLogCode(raw: string | undefined, secretCredential?: string): string {
  if (!raw) return "UNKNOWN";
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !SAFE_CODE_RE.test(trimmed) ||
    containsSensitiveTelemetryMaterial(trimmed) ||
    (secretCredential && trimmed.includes(secretCredential))
  ) {
    return "UNKNOWN";
  }
  return trimmed;
}

function toSafeNonNegInt(raw: number | null | undefined, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  const floored = Math.floor(raw);
  if (floored < 0) return 0;
  return Math.min(max, floored);
}

function toSafeCostUsd(raw: number | null | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return 0;
  const clamped = Math.min(MAX_COST_USD, raw);
  return Math.round(clamped * 1e8) / 1e8;
}

function mapCostSource(raw: string | null | undefined): "reported" | "estimated" | "unknown" {
  if (raw === "reported") return "reported";
  if (raw === "models_dev" || raw === "override" || raw === "estimated") return "estimated";
  return "unknown";
}

function mapAuditRiskLevel(raw: string | null | undefined): "low" | "medium" | "high" | "critical" {
  if (raw === "critical") return "critical";
  if (raw === "high") return "high";
  if (raw === "medium") return "medium";
  return "low";
}

function isSuppressedOrAcked(status: HubSyncStateStatus): boolean {
  return (
    status === "acked" ||
    status === "conflict" ||
    status === "rejected" ||
    status === "invalid" ||
    status === "oversized"
  );
}

/**
 * Whitelisted item shape aligned with Hub Wave 2A `usage-ingest` (`.strict()`).
 * Never includes `envId`, `env_id`, `ownerUserId`, `prompt_preview`, `result_summary`,
 * `changed_files_json`, `pr_url`, `nudge_quote`, `owner_email`, `owner_name`, or `quota_reset_at`.
 */
export interface UsageEventIngestItem {
  turnKey: string;
  turnId: string | null;
  dispatchId: string | null;
  memberId: string | null;
  teamSlug: string | null;
  botId: string | null;
  workspaceId: string | null;
  agentId: string;
  provider: string;
  model: string;
  outcome: "completed" | "failed" | "aborted" | "timeout" | "error";
  stopKind: string | null;
  nudgeKind: string | null;
  asksUser: boolean;
  durationMs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  toolCallCount: number;
  costUsd: number;
  costSource: "reported" | "estimated" | "unknown";
  occurredAt: string;
}

interface AuditEventIngestCommon {
  sourceEventId: string;
  memberId?: string;
  teamSlug?: string;
  workspaceId?: string;
  agentId?: string;
  requestId?: string;
  taskId?: string;
  delegationId?: string;
  occurredAt: string;
}

export interface UsageAuditIngestItem extends AuditEventIngestCommon {
  sourceKind: "usage_audit";
  category: string;
  action: string;
  riskLevel: "low" | "medium" | "high" | "critical";
  actorKind: string;
  actorId?: string;
  targetOwnerId?: string;
  isCrossMember: boolean;
  isPersistent: boolean;
}

export interface TaskEventIngestItem extends AuditEventIngestCommon {
  sourceKind: "task_event";
  eventKind: string;
  actorKind: string;
  actorId?: string;
  fromStatus?: string;
  toStatus?: string;
  fromBotId?: string;
  toBotId?: string;
}

export interface DelegationTransitionIngestItem extends AuditEventIngestCommon {
  sourceKind: "delegation_transition";
  depth: number;
  intent: string;
  mode: string;
  status: string;
  verdict?: string;
  outcomeKind?: string;
  callerBotId?: string;
  toBotId: string;
  actorId?: string;
  syncFallback: boolean;
}

export type AuditEventIngestItem =
  | UsageAuditIngestItem
  | TaskEventIngestItem
  | DelegationTransitionIngestItem;

export type BuildTelemetryItemResult<T> =
  | { ok: true; item: T }
  | { ok: false; sensitive: boolean; code: string };

export const TelemetryIngestResponseSchema = z.object({
  ok: z.literal(true),
  envId: z.number().int().positive(),
  envSlug: z.string(),
  summary: z.object({
    total: z.number().int().nonnegative(),
    inserted: z.number().int().nonnegative(),
    duplicate: z.number().int().nonnegative(),
    conflict: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
  }),
  results: z.array(
    z.union([
      z.object({
        index: z.number().int().nonnegative(),
        key: z.string(),
        status: z.enum(["inserted", "duplicate"]),
      }),
      z.object({
        index: z.number().int().nonnegative(),
        key: z.string(),
        status: z.enum(["conflict", "rejected"]),
        code: z.string().optional(),
        error: z.string().optional(),
      }),
    ]),
  ),
});
export type TelemetryIngestResponse = z.infer<typeof TelemetryIngestResponseSchema>;

export type PostTelemetryIngestResult =
  | { kind: "ok"; status: number; body: TelemetryIngestResponse }
  | { kind: "rate_limited"; status: 429; retryAfterMs: number; code?: string }
  | { kind: "http"; status: number; code?: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "invalid_response" };

function checkSerializedItemForSensitiveContent(serialized: string): boolean {
  return containsSensitiveTelemetryMaterial(serialized);
}

export function normalizeUsageTurnKeyForHub(
  raw: string | null | undefined,
): { ok: true; value: string; folded: boolean } | { ok: false; sensitive: boolean } {
  if (typeof raw !== "string") return { ok: false, sensitive: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, sensitive: false };
  // Always screen the raw value before any hashing so sensitive tokens can never be laundered.
  if (containsSensitiveTelemetryMaterial(trimmed)) {
    return { ok: false, sensitive: true };
  }
  if (trimmed.length <= MAX_HUB_TURN_KEY_LENGTH) {
    if (!TOKEN_ID_RE.test(trimmed) || !isSafeIdentifierToken(trimmed)) {
      return { ok: false, sensitive: false };
    }
    return { ok: true, value: trimmed, folded: false };
  }
  if (!UNBOUNDED_TOKEN_ID_RE.test(trimmed) || !isSafeIdentifierToken(trimmed)) {
    return { ok: false, sensitive: false };
  }
  const hashHex = crypto.createHash("sha256").update(trimmed, "utf8").digest("hex");
  const folded = `${trimmed.slice(0, FOLDED_TURN_KEY_MAX_PREFIX_LEN)}${FOLDED_TURN_KEY_SEPARATOR}${hashHex.slice(0, FOLDED_TURN_KEY_HASH_HEX_LEN)}`;
  if (!TOKEN_ID_RE.test(folded) || !isSafeIdentifierToken(folded)) {
    return { ok: false, sensitive: false };
  }
  return { ok: true, value: folded, folded: true };
}

function collectExcludedHubBotIds(
  hub: HubCredentials,
  botById: Map<string, ReturnType<BotStore["listBots"]>[number]>,
): string[] {
  const excluded: string[] = [];
  for (const bot of botById.values()) {
    if (bot.hubBinding) {
      if (bot.hubBinding.state === "detached" || !doesHubMatchBinding(hub, bot.hubBinding)) {
        excluded.push(bot.id);
      }
    }
  }
  return excluded;
}

export function buildUsageEventIngestItem(
  row: PendingHubTurnEventRow,
  context?: {
    botId?: string | null;
    teamSlug?: string | null;
    ownerMemberId?: string | null;
  } | null,
): BuildTelemetryItemResult<UsageEventIngestItem> {
  const rawOutcome = row.outcome.trim().toLowerCase();
  // Map local "canceled" to Hub's accepted "aborted" terminal outcome without mutating SQLite.
  const normalizedOutcome = rawOutcome === "canceled" ? "aborted" : rawOutcome;
  if (!TERMINAL_USAGE_OUTCOMES.has(normalizedOutcome)) {
    return { ok: false, sensitive: false, code: "NON_TERMINAL_OUTCOME" };
  }
  const occurredAt = formatCanonicalSyncTimestamp(row.timestamp);
  if (!occurredAt) {
    return { ok: false, sensitive: false, code: "INVALID_TIMESTAMP" };
  }

  const turnKeyRes = normalizeUsageTurnKeyForHub(row.turnKey);
  if (!turnKeyRes.ok) {
    return {
      ok: false,
      sensitive: turnKeyRes.sensitive,
      code: turnKeyRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_TURN_KEY",
    };
  }
  const agentIdRes = sanitizeOptionalToken(row.agentId, TOKEN_ID_RE);
  if (!agentIdRes.ok || !agentIdRes.value) {
    return {
      ok: false,
      sensitive: !agentIdRes.ok && agentIdRes.sensitive,
      code:
        !agentIdRes.ok && agentIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_AGENT_ID",
    };
  }
  const providerRes = sanitizeOptionalToken(row.provider, PROVIDER_RE);
  if (!providerRes.ok || !providerRes.value) {
    return {
      ok: false,
      sensitive: !providerRes.ok && providerRes.sensitive,
      code:
        !providerRes.ok && providerRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_PROVIDER",
    };
  }
  const turnIdRes = sanitizeOptionalToken(row.turnId, TOKEN_ID_RE);
  if (!turnIdRes.ok) {
    return {
      ok: false,
      sensitive: turnIdRes.sensitive,
      code: turnIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_TURN_ID",
    };
  }
  const dispatchIdRes = sanitizeOptionalToken(row.dispatchId, TOKEN_ID_RE);
  if (!dispatchIdRes.ok) {
    return {
      ok: false,
      sensitive: dispatchIdRes.sensitive,
      code: dispatchIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_DISPATCH_ID",
    };
  }
  const workspaceIdRes = sanitizeOptionalToken(row.workspaceId, TOKEN_ID_RE);
  if (!workspaceIdRes.ok) {
    return {
      ok: false,
      sensitive: workspaceIdRes.sensitive,
      code: workspaceIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_WORKSPACE_ID",
    };
  }
  const modelRes = sanitizeOptionalToken(row.model, MODEL_RE, { allowSlash: true });
  if (!modelRes.ok) {
    return {
      ok: false,
      sensitive: modelRes.sensitive,
      code: modelRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_MODEL",
    };
  }
  const stopKindRes = sanitizeOptionalToken(row.stopKind, SHORT_KIND_RE);
  if (!stopKindRes.ok) {
    return {
      ok: false,
      sensitive: stopKindRes.sensitive,
      code: stopKindRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_STOP_KIND",
    };
  }
  const nudgeKindRes = sanitizeOptionalToken(row.nudgeKind, SHORT_KIND_RE);
  if (!nudgeKindRes.ok) {
    return {
      ok: false,
      sensitive: nudgeKindRes.sensitive,
      code: nudgeKindRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_NUDGE_KIND",
    };
  }
  const fallbackMemberOwner =
    row.ownerKind === "member" &&
    row.ownerId.trim().length > 0 &&
    !RESERVED_NON_MEMBER_OWNER_IDS.has(row.ownerId.trim().toLowerCase())
      ? row.ownerId.trim()
      : null;
  const resolvedMemberCandidate =
    context && "ownerMemberId" in context ? context.ownerMemberId : fallbackMemberOwner;
  const memberRes = sanitizeOptionalToken(resolvedMemberCandidate, MEMBER_OR_BOT_ID_RE);
  if (!memberRes.ok) {
    return {
      ok: false,
      sensitive: memberRes.sensitive,
      code: memberRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_MEMBER_ID",
    };
  }
  const teamSlugRes = sanitizeOptionalToken(context?.teamSlug ?? null, TEAM_SLUG_RE);
  if (!teamSlugRes.ok) {
    return {
      ok: false,
      sensitive: teamSlugRes.sensitive,
      code: teamSlugRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_TEAM_SLUG",
    };
  }
  const botIdRes = sanitizeOptionalToken(context?.botId ?? null, MEMBER_OR_BOT_ID_RE);
  if (!botIdRes.ok) {
    return {
      ok: false,
      sensitive: botIdRes.sensitive,
      code: botIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_BOT_ID",
    };
  }

  // Strict allowlist construction — never spread raw DB rows.
  // Hub Wave 2A requires non-null `model`; normalize missing/empty model to `"unknown"`.
  const item: UsageEventIngestItem = {
    turnKey: turnKeyRes.value,
    turnId: turnIdRes.value,
    dispatchId: dispatchIdRes.value,
    memberId: memberRes.value,
    teamSlug: teamSlugRes.value,
    botId: botIdRes.value,
    workspaceId: workspaceIdRes.value,
    agentId: agentIdRes.value,
    provider: providerRes.value,
    model: modelRes.value ?? "unknown",
    outcome: normalizedOutcome as UsageEventIngestItem["outcome"],
    stopKind: stopKindRes.value,
    nudgeKind: nudgeKindRes.value,
    asksUser: Boolean(row.asksUser),
    durationMs: toSafeNonNegInt(row.durationMs),
    inputTokens: toSafeNonNegInt(row.inputTokens),
    cachedInputTokens: toSafeNonNegInt(row.cachedInputTokens),
    outputTokens: toSafeNonNegInt(row.outputTokens),
    toolCallCount: toSafeNonNegInt(row.toolCallCount, MAX_INT32),
    costUsd: toSafeCostUsd(row.costUsd),
    costSource: mapCostSource(row.costSource),
    occurredAt,
  };
  if (checkSerializedItemForSensitiveContent(JSON.stringify(item))) {
    return { ok: false, sensitive: true, code: "SENSITIVE_CONTENT_FORBIDDEN" };
  }
  return { ok: true, item };
}

export function buildUsageAuditIngestItem(
  row: PendingHubAuditEventRow,
): BuildTelemetryItemResult<UsageAuditIngestItem> {
  const occurredAt = formatCanonicalSyncTimestamp(row.timestamp);
  if (!occurredAt) return { ok: false, sensitive: false, code: "INVALID_TIMESTAMP" };

  const sourceEventIdRes = sanitizeOptionalToken(row.auditId, TOKEN_ID_RE);
  if (!sourceEventIdRes.ok || !sourceEventIdRes.value) {
    return {
      ok: false,
      sensitive: !sourceEventIdRes.ok && sourceEventIdRes.sensitive,
      code:
        !sourceEventIdRes.ok && sourceEventIdRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_SOURCE_EVENT_ID",
    };
  }
  const categoryRes = sanitizeOptionalToken(row.category, SHORT_KIND_RE);
  if (!categoryRes.ok || !categoryRes.value) {
    return {
      ok: false,
      sensitive: !categoryRes.ok && categoryRes.sensitive,
      code:
        !categoryRes.ok && categoryRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_CATEGORY",
    };
  }
  const actionRes = sanitizeOptionalToken(row.action, ACTION_RE);
  if (!actionRes.ok || !actionRes.value) {
    return {
      ok: false,
      sensitive: !actionRes.ok && actionRes.sensitive,
      code: !actionRes.ok && actionRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_ACTION",
    };
  }
  const actorKindRes = sanitizeOptionalToken(row.actorSource, SHORT_KIND_RE);
  if (!actorKindRes.ok || !actorKindRes.value) {
    return {
      ok: false,
      sensitive: !actorKindRes.ok && actorKindRes.sensitive,
      code:
        !actorKindRes.ok && actorKindRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_ACTOR_KIND",
    };
  }
  const actorIdRes = sanitizeOptionalToken(row.actorId, TOKEN_ID_RE);
  if (!actorIdRes.ok) {
    return {
      ok: false,
      sensitive: actorIdRes.sensitive,
      code: actorIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_ACTOR_ID",
    };
  }
  const targetOwnerIdRes = sanitizeOptionalToken(row.targetOwnerId, TOKEN_ID_RE);
  if (!targetOwnerIdRes.ok) {
    return {
      ok: false,
      sensitive: targetOwnerIdRes.sensitive,
      code: targetOwnerIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_TARGET_OWNER_ID",
    };
  }
  const workspaceIdRes = sanitizeOptionalToken(row.workspaceId, TOKEN_ID_RE);
  if (!workspaceIdRes.ok) {
    return {
      ok: false,
      sensitive: workspaceIdRes.sensitive,
      code: workspaceIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_WORKSPACE_ID",
    };
  }
  const agentIdRes = sanitizeOptionalToken(row.agentId, TOKEN_ID_RE);
  if (!agentIdRes.ok) {
    return {
      ok: false,
      sensitive: agentIdRes.sensitive,
      code: agentIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_AGENT_ID",
    };
  }
  const requestIdRes = sanitizeOptionalToken(row.requestId, TOKEN_ID_RE);
  if (!requestIdRes.ok) {
    return {
      ok: false,
      sensitive: requestIdRes.sensitive,
      code: requestIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_REQUEST_ID",
    };
  }

  const item: UsageAuditIngestItem = {
    sourceKind: "usage_audit",
    sourceEventId: sourceEventIdRes.value,
    ...(workspaceIdRes.value ? { workspaceId: workspaceIdRes.value } : {}),
    ...(agentIdRes.value ? { agentId: agentIdRes.value } : {}),
    ...(requestIdRes.value ? { requestId: requestIdRes.value } : {}),
    category: categoryRes.value,
    action: actionRes.value,
    riskLevel: mapAuditRiskLevel(row.riskLevel),
    actorKind: actorKindRes.value,
    ...(actorIdRes.value ? { actorId: actorIdRes.value } : {}),
    ...(targetOwnerIdRes.value ? { targetOwnerId: targetOwnerIdRes.value } : {}),
    isCrossMember: Boolean(row.isCrossMember),
    isPersistent: Boolean(row.isPersistent),
    occurredAt,
  };
  if (checkSerializedItemForSensitiveContent(JSON.stringify(item))) {
    return { ok: false, sensitive: true, code: "SENSITIVE_CONTENT_FORBIDDEN" };
  }
  return { ok: true, item };
}

export function buildTaskEventIngestItem(row: {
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
}): BuildTelemetryItemResult<TaskEventIngestItem> {
  const occurredAt = formatCanonicalSyncTimestamp(row.createdAt);
  if (!occurredAt) return { ok: false, sensitive: false, code: "INVALID_TIMESTAMP" };

  const sourceEventIdRes = sanitizeOptionalToken(row.eventId, TOKEN_ID_RE);
  if (!sourceEventIdRes.ok || !sourceEventIdRes.value) {
    return {
      ok: false,
      sensitive: !sourceEventIdRes.ok && sourceEventIdRes.sensitive,
      code:
        !sourceEventIdRes.ok && sourceEventIdRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_SOURCE_EVENT_ID",
    };
  }
  const taskIdRes = sanitizeOptionalToken(row.taskId, TOKEN_ID_RE);
  if (!taskIdRes.ok || !taskIdRes.value) {
    return {
      ok: false,
      sensitive: !taskIdRes.ok && taskIdRes.sensitive,
      code:
        !taskIdRes.ok && taskIdRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_TASK_ID",
    };
  }
  const eventKindRes = sanitizeOptionalToken(row.eventKind, SHORT_KIND_RE);
  if (!eventKindRes.ok || !eventKindRes.value) {
    return {
      ok: false,
      sensitive: !eventKindRes.ok && eventKindRes.sensitive,
      code:
        !eventKindRes.ok && eventKindRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_EVENT_KIND",
    };
  }
  const actorKindRes = sanitizeOptionalToken(row.actorKind, SHORT_KIND_RE);
  if (!actorKindRes.ok || !actorKindRes.value) {
    return {
      ok: false,
      sensitive: !actorKindRes.ok && actorKindRes.sensitive,
      code:
        !actorKindRes.ok && actorKindRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_ACTOR_KIND",
    };
  }
  const actorIdRes = sanitizeOptionalToken(row.actorId, TOKEN_ID_RE);
  const fromStatusRes = sanitizeOptionalToken(row.fromStatus, STATUS_RE);
  const toStatusRes = sanitizeOptionalToken(row.toStatus, STATUS_RE);
  const fromBotIdRes = sanitizeOptionalToken(row.fromBotId, MEMBER_OR_BOT_ID_RE);
  const toBotIdRes = sanitizeOptionalToken(row.toBotId, MEMBER_OR_BOT_ID_RE);
  for (const [res, code] of [
    [actorIdRes, "INVALID_ACTOR_ID"],
    [fromStatusRes, "INVALID_FROM_STATUS"],
    [toStatusRes, "INVALID_TO_STATUS"],
    [fromBotIdRes, "INVALID_FROM_BOT_ID"],
    [toBotIdRes, "INVALID_TO_BOT_ID"],
  ] as const) {
    if (!res.ok) {
      return {
        ok: false,
        sensitive: res.sensitive,
        code: res.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : code,
      };
    }
  }

  const item: TaskEventIngestItem = {
    sourceKind: "task_event",
    sourceEventId: sourceEventIdRes.value,
    taskId: taskIdRes.value,
    eventKind: eventKindRes.value,
    actorKind: actorKindRes.value,
    ...(actorIdRes.ok && actorIdRes.value ? { actorId: actorIdRes.value } : {}),
    ...(fromStatusRes.ok && fromStatusRes.value ? { fromStatus: fromStatusRes.value } : {}),
    ...(toStatusRes.ok && toStatusRes.value ? { toStatus: toStatusRes.value } : {}),
    ...(fromBotIdRes.ok && fromBotIdRes.value ? { fromBotId: fromBotIdRes.value } : {}),
    ...(toBotIdRes.ok && toBotIdRes.value ? { toBotId: toBotIdRes.value } : {}),
    occurredAt,
  };
  if (checkSerializedItemForSensitiveContent(JSON.stringify(item))) {
    return { ok: false, sensitive: true, code: "SENSITIVE_CONTENT_FORBIDDEN" };
  }
  return { ok: true, item };
}

export function buildDelegationTransitionIngestItem(row: {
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
}): BuildTelemetryItemResult<DelegationTransitionIngestItem> {
  const occurredAt = formatCanonicalSyncTimestamp(row.updatedAt);
  if (!occurredAt) return { ok: false, sensitive: false, code: "INVALID_TIMESTAMP" };

  const sourceEventIdRes = sanitizeOptionalToken(row.sourceEventId, TOKEN_ID_RE);
  if (!sourceEventIdRes.ok || !sourceEventIdRes.value) {
    return {
      ok: false,
      sensitive: !sourceEventIdRes.ok && sourceEventIdRes.sensitive,
      code:
        !sourceEventIdRes.ok && sourceEventIdRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_SOURCE_EVENT_ID",
    };
  }
  const delegationIdRes = sanitizeOptionalToken(row.delegationId, TOKEN_ID_RE);
  if (!delegationIdRes.ok || !delegationIdRes.value) {
    return {
      ok: false,
      sensitive: !delegationIdRes.ok && delegationIdRes.sensitive,
      code:
        !delegationIdRes.ok && delegationIdRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_DELEGATION_ID",
    };
  }
  const toBotIdRes = sanitizeOptionalToken(row.toBotId, MEMBER_OR_BOT_ID_RE);
  if (!toBotIdRes.ok || !toBotIdRes.value) {
    return {
      ok: false,
      sensitive: !toBotIdRes.ok && toBotIdRes.sensitive,
      code:
        !toBotIdRes.ok && toBotIdRes.sensitive
          ? "SENSITIVE_CONTENT_FORBIDDEN"
          : "INVALID_TO_BOT_ID",
    };
  }
  const intentRes = sanitizeOptionalToken(row.intent, SHORT_KIND_RE);
  if (!intentRes.ok || !intentRes.value) {
    return {
      ok: false,
      sensitive: !intentRes.ok && intentRes.sensitive,
      code: !intentRes.ok && intentRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_INTENT",
    };
  }
  const modeRes = sanitizeOptionalToken(row.mode, SHORT_KIND_RE);
  if (!modeRes.ok || !modeRes.value) {
    return {
      ok: false,
      sensitive: !modeRes.ok && modeRes.sensitive,
      code: !modeRes.ok && modeRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_MODE",
    };
  }
  const statusRes = sanitizeOptionalToken(row.status, STATUS_RE);
  if (!statusRes.ok || !statusRes.value) {
    return {
      ok: false,
      sensitive: !statusRes.ok && statusRes.sensitive,
      code: !statusRes.ok && statusRes.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : "INVALID_STATUS",
    };
  }
  const taskIdRes = sanitizeOptionalToken(row.taskId, TOKEN_ID_RE);
  const callerBotIdRes = sanitizeOptionalToken(row.callerBotId, MEMBER_OR_BOT_ID_RE);
  const actorIdRes = sanitizeOptionalToken(row.actorId, TOKEN_ID_RE);
  const verdictRes = sanitizeOptionalToken(row.verdict, SHORT_KIND_RE);
  const outcomeKindRes = sanitizeOptionalToken(row.outcomeKind, SHORT_KIND_RE);
  for (const [res, code] of [
    [taskIdRes, "INVALID_TASK_ID"],
    [callerBotIdRes, "INVALID_CALLER_BOT_ID"],
    [actorIdRes, "INVALID_ACTOR_ID"],
    [verdictRes, "INVALID_VERDICT"],
    [outcomeKindRes, "INVALID_OUTCOME_KIND"],
  ] as const) {
    if (!res.ok) {
      return {
        ok: false,
        sensitive: res.sensitive,
        code: res.sensitive ? "SENSITIVE_CONTENT_FORBIDDEN" : code,
      };
    }
  }

  const depth = Math.max(0, Math.min(MAX_DELEGATION_DEPTH, Math.floor(Number(row.depth) || 0)));
  const item: DelegationTransitionIngestItem = {
    sourceKind: "delegation_transition",
    sourceEventId: sourceEventIdRes.value,
    delegationId: delegationIdRes.value,
    ...(taskIdRes.ok && taskIdRes.value ? { taskId: taskIdRes.value } : {}),
    depth,
    intent: intentRes.value,
    mode: modeRes.value,
    status: statusRes.value,
    ...(verdictRes.ok && verdictRes.value ? { verdict: verdictRes.value } : {}),
    ...(outcomeKindRes.ok && outcomeKindRes.value ? { outcomeKind: outcomeKindRes.value } : {}),
    ...(callerBotIdRes.ok && callerBotIdRes.value ? { callerBotId: callerBotIdRes.value } : {}),
    toBotId: toBotIdRes.value,
    ...(actorIdRes.ok && actorIdRes.value ? { actorId: actorIdRes.value } : {}),
    syncFallback: Boolean(row.syncFallback),
    occurredAt,
  };
  if (checkSerializedItemForSensitiveContent(JSON.stringify(item))) {
    return { ok: false, sensitive: true, code: "SENSITIVE_CONTENT_FORBIDDEN" };
  }
  return { ok: true, item };
}

export interface PackedTelemetryBatch<T> {
  items: T[];
  keys: string[];
  body: string;
  byteLength: number;
  fingerprints: Map<string, string>;
  entityIdByWireKey: Map<string, string>;
  occurredAtByKey: Map<string, string>;
  sourceUpdatedAtByKey: Map<string, string>;
}

export function packTelemetryIngestBatches<T>(
  entries: ReadonlyArray<{
    key: string;
    wireKey?: string;
    item: T;
    occurredAt: string;
    sourceUpdatedAt: string;
  }>,
  options?: {
    maxItems?: number;
    maxBytes?: number;
  },
): {
  batches: PackedTelemetryBatch<T>[];
  oversized: Array<{
    key: string;
    fingerprint: string;
    sourceUpdatedAt: string;
    byteLength: number;
  }>;
} {
  const maxItems = Math.max(
    1,
    Math.min(MAX_TELEMETRY_INGEST_BATCH_SIZE, options?.maxItems ?? MAX_TELEMETRY_INGEST_BATCH_SIZE),
  );
  const maxBytes = Math.max(
    128,
    Math.min(
      SAFE_TELEMETRY_INGEST_BODY_BYTES,
      options?.maxBytes ?? SAFE_TELEMETRY_INGEST_BODY_BYTES,
    ),
  );
  const envelopeOverhead = Buffer.byteLength('{"items":[]}', "utf8");

  const batches: PackedTelemetryBatch<T>[] = [];
  const oversized: Array<{
    key: string;
    fingerprint: string;
    sourceUpdatedAt: string;
    byteLength: number;
  }> = [];

  let currentItems: T[] = [];
  let currentKeys: string[] = [];
  let currentJsonParts: string[] = [];
  let currentBytes = envelopeOverhead;
  let currentFingerprints = new Map<string, string>();
  let currentEntityIdByWireKey = new Map<string, string>();
  let currentOccurredAt = new Map<string, string>();
  let currentSourceUpdatedAt = new Map<string, string>();

  const flush = () => {
    if (currentItems.length === 0) return;
    const body = `{"items":[${currentJsonParts.join(",")}]}`;
    batches.push({
      items: currentItems,
      keys: currentKeys,
      body,
      byteLength: Buffer.byteLength(body, "utf8"),
      fingerprints: currentFingerprints,
      entityIdByWireKey: currentEntityIdByWireKey,
      occurredAtByKey: currentOccurredAt,
      sourceUpdatedAtByKey: currentSourceUpdatedAt,
    });
    currentItems = [];
    currentKeys = [];
    currentJsonParts = [];
    currentBytes = envelopeOverhead;
    currentFingerprints = new Map<string, string>();
    currentEntityIdByWireKey = new Map<string, string>();
    currentOccurredAt = new Map<string, string>();
    currentSourceUpdatedAt = new Map<string, string>();
  };

  for (const entry of entries) {
    const serialized = JSON.stringify(entry.item);
    const itemBytes = Buffer.byteLength(serialized, "utf8");
    const fingerprint = crypto.createHash("sha256").update(serialized).digest("hex");
    if (envelopeOverhead + itemBytes > maxBytes) {
      oversized.push({
        key: entry.key,
        fingerprint,
        sourceUpdatedAt: entry.sourceUpdatedAt,
        byteLength: envelopeOverhead + itemBytes,
      });
      continue;
    }
    const sepBytes = currentItems.length > 0 ? 1 : 0;
    if (currentItems.length >= maxItems || currentBytes + sepBytes + itemBytes > maxBytes) {
      flush();
    }
    const nextSep = currentItems.length > 0 ? 1 : 0;
    const wireKey = entry.wireKey ?? entry.key;
    currentItems.push(entry.item);
    currentKeys.push(entry.key);
    currentJsonParts.push(serialized);
    currentBytes += nextSep + itemBytes;
    currentFingerprints.set(entry.key, fingerprint);
    if (!currentEntityIdByWireKey.has(wireKey)) {
      currentEntityIdByWireKey.set(wireKey, entry.key);
    }
    currentOccurredAt.set(entry.key, entry.occurredAt);
    currentSourceUpdatedAt.set(entry.key, entry.sourceUpdatedAt);
  }
  flush();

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

export async function postTelemetryIngestBatch(options: {
  hub: HubCredentials;
  path: string;
  body: string;
  nowMs?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<PostTelemetryIngestResult> {
  const {
    hub,
    path,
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
  const url = `${baseUrl}${path}`;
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
    const parsed = TelemetryIngestResponseSchema.safeParse(json);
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

export interface HubTelemetryStreamStats {
  batchesSent: number;
  acked: number;
  conflicts: number;
  rejected: number;
  skippedSensitive: number;
  skippedInvalid: number;
  skippedOversized: number;
  watermark: string | null;
}

export type HubTelemetryFlushStopReason =
  | "rate_limited"
  | "auth_error"
  | "endpoint_unavailable"
  | "http_error"
  | "network"
  | "timeout"
  | "invalid_response";

export type HubTelemetryFlushResult =
  | { status: "disposed" }
  | { status: "disabled" }
  | { status: "in_flight" }
  | { status: "backoff"; nextAttemptAtMs: number }
  | {
      status: "skipped";
      reason: "no_credentials" | "invalid_credentials" | "no_binding";
    }
  | {
      status: "idle";
      skippedSensitive: number;
      skippedInvalid: number;
    }
  | {
      status: "ok";
      batchesSent: number;
      acked: number;
      conflicts: number;
      rejected: number;
      skippedSensitive: number;
      skippedInvalid: number;
      skippedOversized: number;
      streams: Record<HubTelemetryStreamKey, HubTelemetryStreamStats>;
    }
  | {
      status: "stopped";
      reason: HubTelemetryFlushStopReason;
      httpStatus?: number;
      code?: string;
      nextAttemptAtMs: number;
      batchesSent: number;
      acked: number;
      conflicts: number;
      rejected: number;
      skippedSensitive: number;
      skippedInvalid: number;
      skippedOversized: number;
      streams: Record<HubTelemetryStreamKey, HubTelemetryStreamStats>;
    };

export interface HubTelemetryReporterOptions {
  botStore: BotStore;
  memoryStore: BotMemoryStore;
  usageLedger: UsageLedger;
  getEnabled?: () => boolean;
  loadCredentials?: () => HubCredentialsLoadResult;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBatchesPerTick?: number;
  queryLimit?: number;
  now?: () => number;
  warn?: (message: string) => void;
}

export interface HubTelemetrySyncSummary {
  streamKey: HubTelemetryStreamKey;
  acked: number;
  conflict: number;
  rejected: number;
  invalid: number;
  oversized: number;
  error: number;
  pending: number;
  watermark: string | null;
}

type StreamOutcome =
  | { kind: "ok" }
  | { kind: "stopped"; reason: HubTelemetryFlushStopReason; httpStatus?: number; code?: string };

export class HubTelemetryReporter {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly usageLedger: UsageLedger;
  private readonly getEnabled: () => boolean;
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

  constructor(options: HubTelemetryReporterOptions) {
    this.botStore = options.botStore;
    this.memoryStore = options.memoryStore;
    this.usageLedger = options.usageLedger;
    this.getEnabled = options.getEnabled ?? (() => false);
    this.loadCredentials = options.loadCredentials ?? loadHubCredentials;
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxBatchesPerTick = Math.max(1, options.maxBatchesPerTick ?? DEFAULT_MAX_BATCHES_PER_TICK);
    this.queryLimit = Math.max(1, Math.min(500, options.queryLimit ?? DEFAULT_QUERY_LIMIT));
    this.now = options.now ?? (() => Date.now());
    this.warn = options.warn ?? ((msg) => console.warn(msg));
  }

  private emptyStats(streamKey: HubTelemetryStreamKey): HubTelemetryStreamStats {
    return {
      batchesSent: 0,
      acked: 0,
      conflicts: 0,
      rejected: 0,
      skippedSensitive: 0,
      skippedInvalid: 0,
      skippedOversized: 0,
      watermark: this.memoryStore.getHubSyncWatermark(streamKey),
    };
  }

  private loadSyncStateMap(
    streamKey: HubTelemetryStreamKey,
    entityIds: readonly string[],
  ): Map<string, HubSyncStateRecord> {
    const map = new Map<string, HubSyncStateRecord>();
    if (entityIds.length === 0) return map;
    for (const rec of this.memoryStore.listHubSyncStates(streamKey, { entityIds })) {
      map.set(rec.entityId, rec);
    }
    return map;
  }

  private recordLocalSkip(
    streamKey: HubTelemetryStreamKey,
    entityId: string,
    status: "invalid" | "oversized",
    fingerprint: string,
    sourceUpdatedAt: string,
    code: string,
    attemptIso: string,
  ): void {
    this.memoryStore.upsertHubSyncState({
      streamKey,
      entityId,
      status,
      fingerprint,
      sourceUpdatedAt,
      lastAttemptAt: attemptIso,
      lastErrorCode: sanitizeSafeLogCode(code),
      updatedAt: attemptIso,
    });
  }

  private computeBackoffMs(kind: "auth" | "transient"): number {
    this.consecutiveFailures += 1;
    const exp = Math.min(this.consecutiveFailures - 1, 6);
    if (kind === "auth") {
      return Math.min(MAX_AUTH_BACKOFF_MS, BASE_AUTH_BACKOFF_MS * 2 ** exp);
    }
    return Math.min(MAX_ERROR_BACKOFF_MS, BASE_ERROR_BACKOFF_MS * 2 ** exp);
  }

  private handleHttpStop(
    streamKey: HubTelemetryStreamKey,
    res: PostTelemetryIngestResult,
    hub: HubCredentials,
    nowMs: number,
    batchSize: number,
    byteLength: number,
  ): Extract<StreamOutcome, { kind: "stopped" }> {
    if (res.kind === "rate_limited") {
      this.nextAttemptAtMs = nowMs + res.retryAfterMs;
      const safeCode = sanitizeSafeLogCode(res.code, hub.envCredential);
      this.warn(
        `[TeamCollab] Hub telemetry ${streamKey} rate limited status=429 code=${safeCode} retryAfterMs=${res.retryAfterMs}`,
      );
      return { kind: "stopped", reason: "rate_limited", httpStatus: 429, code: safeCode };
    }
    if (res.kind === "http") {
      const safeCode = sanitizeSafeLogCode(res.code, hub.envCredential);
      if (res.status === 404) {
        this.nextAttemptAtMs = nowMs + LEGACY_ENDPOINT_BACKOFF_MS;
        this.warn(
          `[TeamCollab] Hub telemetry endpoint unavailable stream=${streamKey} status=404 code=${safeCode}; backing off ${LEGACY_ENDPOINT_BACKOFF_MS}ms (upgrade Hub for Wave 2A telemetry ingest).`,
        );
        return {
          kind: "stopped",
          reason: "endpoint_unavailable",
          httpStatus: 404,
          code: safeCode,
        };
      }
      if (res.status === 400) {
        this.nextAttemptAtMs = nowMs + INCOMPATIBLE_REQUEST_BACKOFF_MS;
        this.warn(
          `[TeamCollab] Hub telemetry rejected request stream=${streamKey} status=400 code=${safeCode}; backing off ${INCOMPATIBLE_REQUEST_BACKOFF_MS}ms without advancing watermark.`,
        );
        return {
          kind: "stopped",
          reason: "endpoint_unavailable",
          httpStatus: 400,
          code: safeCode,
        };
      }
      const isAuth = res.status === 401 || res.status === 403;
      const backoffMs = this.computeBackoffMs(isAuth ? "auth" : "transient");
      this.nextAttemptAtMs = nowMs + backoffMs;
      this.warn(
        `[TeamCollab] Hub telemetry ${streamKey} failed status=${res.status} code=${safeCode} batchSize=${batchSize} bytes=${byteLength} backoffMs=${backoffMs}`,
      );
      return {
        kind: "stopped",
        reason: isAuth ? "auth_error" : "http_error",
        httpStatus: res.status,
        code: safeCode,
      };
    }
    if (res.kind === "network" || res.kind === "timeout" || res.kind === "invalid_response") {
      const backoffMs = this.computeBackoffMs("transient");
      this.nextAttemptAtMs = nowMs + backoffMs;
      this.warn(
        `[TeamCollab] Hub telemetry ${streamKey} failed reason=${res.kind} batchSize=${batchSize} backoffMs=${backoffMs}`,
      );
      return { kind: "stopped", reason: res.kind };
    }
    return { kind: "stopped", reason: "invalid_response" };
  }

  private applyBatchResponse<T>(params: {
    streamKey: HubTelemetryStreamKey;
    batch: PackedTelemetryBatch<T>;
    body: TelemetryIngestResponse;
    hub: HubCredentials;
    attemptIso: string;
    onAckKeys: (keys: string[], ackedAtIso: string) => void;
    stats: HubTelemetryStreamStats;
    allSettledSoFar: boolean;
  }): { allSettledSoFar: boolean } {
    const { streamKey, batch, body, hub, attemptIso, onAckKeys, stats } = params;
    let allSettledSoFar = params.allSettledSoFar;

    const ackedKeys: string[] = [];
    const stateWrites: UpsertHubSyncStateInput[] = [];
    const seenKeys = new Set<string>();
    let maxAckedOccurredAt: string | null = null;

    for (const itemRes of body.results) {
      let resolvedKey = batch.entityIdByWireKey.get(itemRes.key) ?? itemRes.key;
      let fp = batch.fingerprints.get(resolvedKey);
      // Only fall back to `itemRes.index` for terminal rejections/conflicts (e.g. Hub key: "(invalid)").
      // Never fall back by index for `inserted`/`duplicate` ACKs.
      if (
        !fp &&
        (itemRes.status === "conflict" || itemRes.status === "rejected") &&
        typeof itemRes.index === "number" &&
        Number.isInteger(itemRes.index) &&
        itemRes.index >= 0 &&
        itemRes.index < batch.keys.length
      ) {
        resolvedKey = batch.keys[itemRes.index]!;
        fp = batch.fingerprints.get(resolvedKey);
      }
      if (!fp || seenKeys.has(resolvedKey)) continue;
      seenKeys.add(resolvedKey);
      const sourceUpdatedAt = batch.sourceUpdatedAtByKey.get(resolvedKey) ?? attemptIso;
      if (itemRes.status === "inserted" || itemRes.status === "duplicate") {
        ackedKeys.push(resolvedKey);
        stateWrites.push({
          streamKey,
          entityId: resolvedKey,
          status: "acked",
          fingerprint: fp,
          sourceUpdatedAt,
          ackedAt: attemptIso,
          lastAttemptAt: attemptIso,
          lastErrorCode: null,
          updatedAt: attemptIso,
        });
        const occ = batch.occurredAtByKey.get(resolvedKey);
        if (occ && (!maxAckedOccurredAt || occ > maxAckedOccurredAt)) {
          maxAckedOccurredAt = occ;
        }
      } else if (itemRes.status === "conflict" || itemRes.status === "rejected") {
        allSettledSoFar = false;
        if (itemRes.status === "conflict") stats.conflicts += 1;
        else stats.rejected += 1;
        const safeCode = sanitizeSafeLogCode(itemRes.code, hub.envCredential);
        stateWrites.push({
          streamKey,
          entityId: resolvedKey,
          status: itemRes.status,
          fingerprint: fp,
          sourceUpdatedAt,
          lastAttemptAt: attemptIso,
          lastErrorCode: safeCode,
          updatedAt: attemptIso,
        });
        this.warn(
          `[TeamCollab] Hub telemetry ${streamKey} item ${itemRes.status} code=${safeCode}`,
        );
      }
    }

    if (seenKeys.size < batch.keys.length) {
      allSettledSoFar = false;
    }

    if (stateWrites.length > 0) {
      this.memoryStore.upsertHubSyncStates(stateWrites);
    }
    if (ackedKeys.length > 0) {
      onAckKeys(ackedKeys, attemptIso);
      stats.acked += ackedKeys.length;
    }
    if (allSettledSoFar && maxAckedOccurredAt) {
      this.memoryStore.advanceHubSyncWatermark(streamKey, maxAckedOccurredAt, attemptIso);
      stats.watermark = this.memoryStore.getHubSyncWatermark(streamKey);
    }

    return { allSettledSoFar };
  }

  private async sendStreamBatches<T>(params: {
    streamKey: HubTelemetryStreamKey;
    path: string;
    packed: {
      batches: PackedTelemetryBatch<T>[];
      oversized: Array<{
        key: string;
        fingerprint: string;
        sourceUpdatedAt: string;
        byteLength: number;
      }>;
    };
    hub: HubCredentials;
    nowMs: number;
    attemptIso: string;
    signal: AbortSignal;
    budget: { remainingBatches: number };
    stats: HubTelemetryStreamStats;
    onAckKeys: (keys: string[], ackedAtIso: string) => void;
    allSettledSoFarRef: { value: boolean };
  }): Promise<StreamOutcome> {
    const {
      streamKey,
      path,
      packed,
      hub,
      nowMs,
      attemptIso,
      signal,
      budget,
      stats,
      onAckKeys,
      allSettledSoFarRef,
    } = params;

    for (const over of packed.oversized) {
      stats.skippedOversized += 1;
      this.recordLocalSkip(
        streamKey,
        over.key,
        "oversized",
        over.fingerprint,
        over.sourceUpdatedAt,
        "OVERSIZED",
        attemptIso,
      );
      this.warn(
        `[TeamCollab] Hub telemetry ${streamKey} skipped oversized item bytes=${over.byteLength}`,
      );
    }

    for (const batch of packed.batches) {
      if (this.disposed) {
        return { kind: "stopped", reason: "network" };
      }
      if (budget.remainingBatches <= 0) {
        return { kind: "ok" };
      }
      budget.remainingBatches -= 1;
      stats.batchesSent += 1;

      const res = await postTelemetryIngestBatch({
        hub,
        path,
        body: batch.body,
        nowMs,
        signal,
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      });
      if (this.disposed) {
        return { kind: "stopped", reason: "network" };
      }
      if (res.kind !== "ok") {
        return this.handleHttpStop(
          streamKey,
          res,
          hub,
          nowMs,
          batch.items.length,
          batch.byteLength,
        );
      }
      this.consecutiveFailures = 0;
      this.nextAttemptAtMs = 0;
      const applied = this.applyBatchResponse({
        streamKey,
        batch,
        body: res.body,
        hub,
        attemptIso,
        onAckKeys,
        stats,
        allSettledSoFar: allSettledSoFarRef.value,
      });
      allSettledSoFarRef.value = applied.allSettledSoFar;
    }

    return { kind: "ok" };
  }

  private collectUsageEntries(
    hub: HubCredentials,
    botById: Map<string, ReturnType<BotStore["listBots"]>[number]>,
    attemptIso: string,
    stats: HubTelemetryStreamStats,
  ): Array<{
    key: string;
    wireKey: string;
    item: UsageEventIngestItem;
    occurredAt: string;
    sourceUpdatedAt: string;
  }> {
    const entries: Array<{
      key: string;
      wireKey: string;
      item: UsageEventIngestItem;
      occurredAt: string;
      sourceUpdatedAt: string;
    }> = [];
    let afterId = 0;
    const maxCollect = this.maxBatchesPerTick * MAX_TELEMETRY_INGEST_BATCH_SIZE;

    while (entries.length < maxCollect) {
      const rows = this.usageLedger.listPendingHubTurnEvents({
        afterId,
        limit: this.queryLimit,
      });
      if (rows.length === 0) break;
      afterId = rows[rows.length - 1]!.id;

      const states = this.loadSyncStateMap(
        HUB_SYNC_STREAM_USAGE_EVENTS,
        rows.map((r) => r.turnKey),
      );
      const dispatchIds = rows.map((r) => r.dispatchId).filter((id): id is string => Boolean(id));
      const botByDispatch = this.memoryStore.lookupDispatchSourceBots(dispatchIds);

      for (const row of rows) {
        const prev = states.get(row.turnKey);
        if (prev && isSuppressedOrAcked(prev.status)) {
          continue;
        }
        const sourceBotId = row.dispatchId ? (botByDispatch.get(row.dispatchId) ?? null) : null;
        const bot = sourceBotId ? (botById.get(sourceBotId) ?? null) : null;
        if (bot?.hubBinding) {
          if (bot.hubBinding.state === "detached" || !doesHubMatchBinding(hub, bot.hubBinding)) {
            continue;
          }
        }
        const rawOwnerId = row.ownerId.trim();
        const isMemberOwner =
          row.ownerKind === "member" &&
          rawOwnerId.length > 0 &&
          !RESERVED_NON_MEMBER_OWNER_IDS.has(rawOwnerId.toLowerCase());
        const built = buildUsageEventIngestItem(row, {
          botId: bot?.id ?? sourceBotId,
          teamSlug: bot?.teamSlug ?? null,
          ownerMemberId: bot?.ownerMemberId ?? (isMemberOwner ? rawOwnerId : null),
        });
        if (!built.ok) {
          if (built.sensitive) stats.skippedSensitive += 1;
          else stats.skippedInvalid += 1;
          this.recordLocalSkip(
            HUB_SYNC_STREAM_USAGE_EVENTS,
            row.turnKey,
            "invalid",
            `local_invalid:${built.code}`,
            row.timestamp,
            built.code,
            attemptIso,
          );
          if (built.sensitive) {
            this.warn(
              `[TeamCollab] Hub telemetry usage_events stripped sensitive item code=${built.code}`,
            );
          }
          continue;
        }
        entries.push({
          // Preserve raw row.turnKey as local hub_sync_state/ack entity ID; wireKey may be folded.
          key: row.turnKey,
          wireKey: built.item.turnKey,
          item: built.item,
          occurredAt: built.item.occurredAt,
          sourceUpdatedAt: built.item.occurredAt,
        });
        if (entries.length >= maxCollect) break;
      }

      if (rows.length < this.queryLimit) break;
    }

    return entries;
  }

  private collectAuditEntries(
    attemptIso: string,
    stats: HubTelemetryStreamStats,
  ): Array<{
    key: string;
    item: UsageAuditIngestItem;
    occurredAt: string;
    sourceUpdatedAt: string;
  }> {
    const entries: Array<{
      key: string;
      item: UsageAuditIngestItem;
      occurredAt: string;
      sourceUpdatedAt: string;
    }> = [];
    let afterId = 0;
    const maxCollect = this.maxBatchesPerTick * MAX_TELEMETRY_INGEST_BATCH_SIZE;

    while (entries.length < maxCollect) {
      const rows = this.usageLedger.listPendingHubAuditEvents({
        afterId,
        limit: this.queryLimit,
      });
      if (rows.length === 0) break;
      afterId = rows[rows.length - 1]!.id;

      const states = this.loadSyncStateMap(
        HUB_SYNC_STREAM_AUDIT_EVENTS,
        rows.map((r) => r.auditId),
      );
      for (const row of rows) {
        const prev = states.get(row.auditId);
        if (prev && isSuppressedOrAcked(prev.status)) {
          continue;
        }
        const built = buildUsageAuditIngestItem(row);
        if (!built.ok) {
          if (built.sensitive) stats.skippedSensitive += 1;
          else stats.skippedInvalid += 1;
          this.recordLocalSkip(
            HUB_SYNC_STREAM_AUDIT_EVENTS,
            row.auditId,
            "invalid",
            `local_invalid:${built.code}`,
            row.timestamp,
            built.code,
            attemptIso,
          );
          if (built.sensitive) {
            this.warn(
              `[TeamCollab] Hub telemetry audit_events stripped sensitive item code=${built.code}`,
            );
          }
          continue;
        }
        entries.push({
          key: built.item.sourceEventId,
          item: built.item,
          occurredAt: built.item.occurredAt,
          sourceUpdatedAt: built.item.occurredAt,
        });
        if (entries.length >= maxCollect) break;
      }

      if (rows.length < this.queryLimit) break;
    }

    return entries;
  }

  private collectTaskEventEntries(
    hub: HubCredentials,
    botById: Map<string, ReturnType<BotStore["listBots"]>[number]>,
    attemptIso: string,
    stats: HubTelemetryStreamStats,
  ): Array<{
    key: string;
    item: TaskEventIngestItem;
    occurredAt: string;
    sourceUpdatedAt: string;
  }> {
    const entries: Array<{
      key: string;
      item: TaskEventIngestItem;
      occurredAt: string;
      sourceUpdatedAt: string;
    }> = [];
    const excludeToBotIds = collectExcludedHubBotIds(hub, botById);
    const excludeToBotIdSet = new Set(excludeToBotIds);
    let afterRowId = 0;
    const maxCollect = this.maxBatchesPerTick * MAX_TELEMETRY_INGEST_BATCH_SIZE;

    while (entries.length < maxCollect) {
      const rows = this.memoryStore.listPendingHubTaskEvents({
        excludeSyncedStreamKey: HUB_SYNC_STREAM_TASK_EVENTS,
        excludeToBotIds,
        afterRowId,
        limit: this.queryLimit,
      });
      if (rows.length === 0) break;
      afterRowId = rows[rows.length - 1]!.rowid;

      for (const row of rows) {
        if (row.toBotId && excludeToBotIdSet.has(row.toBotId)) {
          continue;
        }
        const built = buildTaskEventIngestItem(row);
        if (!built.ok) {
          if (built.sensitive) stats.skippedSensitive += 1;
          else stats.skippedInvalid += 1;
          this.recordLocalSkip(
            HUB_SYNC_STREAM_TASK_EVENTS,
            row.eventId,
            "invalid",
            `local_invalid:${built.code}`,
            row.createdAt,
            built.code,
            attemptIso,
          );
          if (built.sensitive) {
            this.warn(
              `[TeamCollab] Hub telemetry task_events stripped sensitive item code=${built.code}`,
            );
          }
          continue;
        }
        entries.push({
          key: built.item.sourceEventId,
          item: built.item,
          occurredAt: built.item.occurredAt,
          sourceUpdatedAt: built.item.occurredAt,
        });
        if (entries.length >= maxCollect) break;
      }

      if (rows.length < this.queryLimit) break;
    }

    return entries;
  }

  private collectDelegationTransitionEntries(
    hub: HubCredentials,
    botById: Map<string, ReturnType<BotStore["listBots"]>[number]>,
    attemptIso: string,
    stats: HubTelemetryStreamStats,
  ): Array<{
    key: string;
    item: DelegationTransitionIngestItem;
    occurredAt: string;
    sourceUpdatedAt: string;
  }> {
    const entries: Array<{
      key: string;
      item: DelegationTransitionIngestItem;
      occurredAt: string;
      sourceUpdatedAt: string;
    }> = [];
    const excludeToBotIds = collectExcludedHubBotIds(hub, botById);
    const rows = this.memoryStore.listPendingHubDelegationTransitions({
      excludeSyncedStreamKey: HUB_SYNC_STREAM_DELEGATION_TRANSITIONS,
      excludeToBotIds,
      limit: this.queryLimit,
    });
    const maxCollect = this.maxBatchesPerTick * MAX_TELEMETRY_INGEST_BATCH_SIZE;

    for (const row of rows) {
      const bot = botById.get(row.toBotId);
      if (bot?.hubBinding) {
        if (bot.hubBinding.state === "detached" || !doesHubMatchBinding(hub, bot.hubBinding)) {
          continue;
        }
      }
      const built = buildDelegationTransitionIngestItem(row);
      if (!built.ok) {
        if (built.sensitive) stats.skippedSensitive += 1;
        else stats.skippedInvalid += 1;
        this.recordLocalSkip(
          HUB_SYNC_STREAM_DELEGATION_TRANSITIONS,
          row.sourceEventId,
          "invalid",
          `local_invalid:${built.code}`,
          row.updatedAt,
          built.code,
          attemptIso,
        );
        if (built.sensitive) {
          this.warn(
            `[TeamCollab] Hub telemetry delegation_transitions stripped sensitive item code=${built.code}`,
          );
        }
        continue;
      }
      entries.push({
        key: built.item.sourceEventId,
        item: built.item,
        occurredAt: built.item.occurredAt,
        sourceUpdatedAt: built.item.occurredAt,
      });
      if (entries.length >= maxCollect) break;
    }

    return entries;
  }

  async flush(nowMs: number = this.now()): Promise<HubTelemetryFlushResult> {
    if (this.disposed) {
      return { status: "disposed" };
    }
    if (!this.getEnabled()) {
      return { status: "disabled" };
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

    const streams: Record<HubTelemetryStreamKey, HubTelemetryStreamStats> = {
      [HUB_SYNC_STREAM_USAGE_EVENTS]: this.emptyStats(HUB_SYNC_STREAM_USAGE_EVENTS),
      [HUB_SYNC_STREAM_AUDIT_EVENTS]: this.emptyStats(HUB_SYNC_STREAM_AUDIT_EVENTS),
      [HUB_SYNC_STREAM_TASK_EVENTS]: this.emptyStats(HUB_SYNC_STREAM_TASK_EVENTS),
      [HUB_SYNC_STREAM_DELEGATION_TRANSITIONS]: this.emptyStats(
        HUB_SYNC_STREAM_DELEGATION_TRANSITIONS,
      ),
    };

    const aggregate = () => {
      let batchesSent = 0;
      let acked = 0;
      let conflicts = 0;
      let rejected = 0;
      let skippedSensitive = 0;
      let skippedInvalid = 0;
      let skippedOversized = 0;
      for (const s of Object.values(streams)) {
        batchesSent += s.batchesSent;
        acked += s.acked;
        conflicts += s.conflicts;
        rejected += s.rejected;
        skippedSensitive += s.skippedSensitive;
        skippedInvalid += s.skippedInvalid;
        skippedOversized += s.skippedOversized;
      }
      return {
        batchesSent,
        acked,
        conflicts,
        rejected,
        skippedSensitive,
        skippedInvalid,
        skippedOversized,
        streams,
      };
    };

    try {
      const credResult = this.loadCredentials();
      if (!credResult.ok) {
        // Standalone / unconfigured: silent skip with zero error/warn logs.
        return {
          status: "skipped",
          reason: credResult.reason === "file_missing" ? "no_credentials" : "invalid_credentials",
        };
      }
      const hub = credResult.hub;
      const attemptIso = new Date(nowMs).toISOString();
      const allBots = this.botStore.listBots();
      const botById = new Map<string, (typeof allBots)[number]>();
      for (const bot of allBots) {
        botById.set(bot.id, bot);
      }

      const budget = { remainingBatches: this.maxBatchesPerTick };
      const flushStream = async <T>(
        streamKey: HubTelemetryStreamKey,
        path: string,
        collect: () => Array<{
          key: string;
          wireKey?: string;
          item: T;
          occurredAt: string;
          sourceUpdatedAt: string;
        }>,
        onAckKeys: (keys: string[], ackedAtIso: string) => void,
      ): Promise<HubTelemetryFlushResult | null> => {
        if (budget.remainingBatches <= 0) return null;
        const entries = collect();
        if (entries.length === 0) return null;
        const packed = packTelemetryIngestBatches(entries);
        const allSettledRef = { value: true };
        const outcome = await this.sendStreamBatches({
          streamKey,
          path,
          packed,
          hub,
          nowMs,
          attemptIso,
          signal: controller.signal,
          budget,
          stats: streams[streamKey],
          onAckKeys,
          allSettledSoFarRef: allSettledRef,
        });
        if (this.disposed) return { status: "disposed" };
        if (outcome.kind === "stopped") {
          return {
            status: "stopped",
            reason: outcome.reason,
            httpStatus: outcome.httpStatus,
            code: outcome.code,
            nextAttemptAtMs: this.nextAttemptAtMs,
            ...aggregate(),
          };
        }
        return null;
      };

      const stopped =
        (await flushStream(
          HUB_SYNC_STREAM_USAGE_EVENTS,
          TELEMETRY_USAGE_INGEST_PATH,
          () =>
            this.collectUsageEntries(
              hub,
              botById,
              attemptIso,
              streams[HUB_SYNC_STREAM_USAGE_EVENTS],
            ),
          (keys, ackedAtIso) => {
            this.usageLedger.markTurnEventsHubAcked(keys, ackedAtIso);
          },
        )) ??
        (await flushStream(
          HUB_SYNC_STREAM_AUDIT_EVENTS,
          TELEMETRY_AUDIT_INGEST_PATH,
          () => this.collectAuditEntries(attemptIso, streams[HUB_SYNC_STREAM_AUDIT_EVENTS]),
          (keys, ackedAtIso) => {
            this.usageLedger.markAuditEventsHubAcked(keys, ackedAtIso);
          },
        )) ??
        (await flushStream(
          HUB_SYNC_STREAM_TASK_EVENTS,
          TELEMETRY_AUDIT_INGEST_PATH,
          () =>
            this.collectTaskEventEntries(
              hub,
              botById,
              attemptIso,
              streams[HUB_SYNC_STREAM_TASK_EVENTS],
            ),
          () => {
            // Tracked via hub_sync_state only; bots.sqlite task events are not pruned.
          },
        )) ??
        (await flushStream(
          HUB_SYNC_STREAM_DELEGATION_TRANSITIONS,
          TELEMETRY_AUDIT_INGEST_PATH,
          () =>
            this.collectDelegationTransitionEntries(
              hub,
              botById,
              attemptIso,
              streams[HUB_SYNC_STREAM_DELEGATION_TRANSITIONS],
            ),
          () => {
            // Tracked via hub_sync_state only; bots.sqlite delegations are not pruned.
          },
        ));
      if (stopped) return stopped;

      const totals = aggregate();
      if (
        totals.batchesSent === 0 &&
        totals.skippedOversized === 0 &&
        totals.acked === 0 &&
        totals.conflicts === 0 &&
        totals.rejected === 0
      ) {
        return {
          status: "idle",
          skippedSensitive: totals.skippedSensitive,
          skippedInvalid: totals.skippedInvalid,
        };
      }
      return {
        status: "ok",
        ...totals,
      };
    } finally {
      this.inFlight = false;
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }

  getSyncStateSummary(streamKey: HubTelemetryStreamKey): HubTelemetrySyncSummary {
    return {
      streamKey,
      acked: this.memoryStore.countHubSyncStates(streamKey, { statuses: ["acked"] }),
      conflict: this.memoryStore.countHubSyncStates(streamKey, { statuses: ["conflict"] }),
      rejected: this.memoryStore.countHubSyncStates(streamKey, { statuses: ["rejected"] }),
      invalid: this.memoryStore.countHubSyncStates(streamKey, { statuses: ["invalid"] }),
      oversized: this.memoryStore.countHubSyncStates(streamKey, { statuses: ["oversized"] }),
      error: this.memoryStore.countHubSyncStates(streamKey, { statuses: ["error"] }),
      pending: this.memoryStore.countHubSyncStates(streamKey, { statuses: ["pending"] }),
      watermark: this.memoryStore.getHubSyncWatermark(streamKey),
    };
  }

  getSuppressedCount(streamKey: HubTelemetryStreamKey): number {
    return this.memoryStore.countHubSyncStates(streamKey, {
      statuses: SUPPRESSED_SYNC_STATUSES,
    });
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
