import { normalizeHubBaseUrl } from "../shared/bots.js";
import type { BotGraphTopologyPayload, TeamMemberProfile } from "../shared/contracts.js";
import { SYSTEM_BOT_MEMBER_ID } from "../shared/settings.js";
import {
  HUB_TOPOLOGY_BOT_ID_PATTERN,
  HUB_TOPOLOGY_MAX_BOTS,
  HUB_TOPOLOGY_MAX_COUNT,
  HUB_TOPOLOGY_MAX_DISPLAY_NAME_LENGTH,
  HUB_TOPOLOGY_MAX_EDGES,
  HUB_TOPOLOGY_SNAPSHOT_PATH,
  HubTopologySnapshotPayloadSchema,
  normalizeTopologyPaseoUrl,
  type HubTopologyBotNode,
  type HubTopologyEdge,
  type HubTopologyEdgeKind,
  type HubTopologyRole,
  type HubTopologyScope,
  type HubTopologySnapshotPayload,
  type HubTopologyStatus,
  type HubTopologyWorkspacesSummary,
} from "../shared/hub-topology-schema.js";
import { extractSafeErrorCode } from "./hub-baseline-client.js";
import {
  loadHubCredentials,
  type HubCredentials,
  type HubCredentialsLoadResult,
} from "./hub-credentials.js";
import { sanitizeIsoTimestamp } from "./hub-recipe-runs-reporter.js";

export const DEFAULT_TOPOLOGY_SYNC_INTERVAL_MS = 60_000;
export const DEFAULT_TOPOLOGY_POST_TIMEOUT_MS = 10_000;
const BASE_ERROR_BACKOFF_MS = 30_000;
const MAX_ERROR_BACKOFF_MS = 15 * 60_000;
const BASE_AUTH_BACKOFF_MS = 5 * 60_000;
const MAX_AUTH_BACKOFF_MS = 30 * 60_000;
const SAFE_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_ROLE_HINT_CHARS = 120;

const SENSITIVE_DISPLAY_NAME_PATTERNS: readonly RegExp[] = [
  /\/Users\//i,
  /\/home\//i,
  /\/etc\//i,
  /\/root\//i,
  /~\/\.(?:ssh|paseo)\b/i,
  /\bMEMORY\.md\b/i,
  /\bUSER\.md\b/i,
  /\bprofiles\//i,
  /(?:^|[\s/\\])\.(?:env)(?:$|[.\s/\\])/i,
  /\bsecrets\.json\b/i,
  /\bbots\.sqlite\b/i,
  /\busage\.sqlite\b/i,
  /cdah_(?:env|enroll|pat)_/i,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{6,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+/,
  /\bglpat[-_][A-Za-z0-9_-]+/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\bBearer\s+/i,
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/,
];

function clampCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const floored = Math.floor(value);
  return floored > HUB_TOPOLOGY_MAX_COUNT ? HUB_TOPOLOGY_MAX_COUNT : floored;
}

function toNonNegInt(raw: unknown): number {
  if (typeof raw !== "number") {
    return 0;
  }
  return clampCount(raw);
}

function isBidiControlCode(code: number): boolean {
  return (
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function containsSensitiveFragment(text: string): boolean {
  for (const pattern of SENSITIVE_DISPLAY_NAME_PATTERNS) {
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

function classifyTaskBucket(
  rawTask: Record<string, unknown>,
): "done" | "cancelled" | "blocked" | "pendingConfirm" | "inProgress" {
  // Aligns with classifyCommandCenterTaskBucket in server/bot-graph-service.ts.
  const status = typeof rawTask.status === "string" ? rawTask.status : "";
  const driftState = typeof rawTask.driftState === "string" ? rawTask.driftState : "";
  if (status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  if (status === "blocked" || driftState === "needs_review") return "blocked";
  if (status === "waiting" || driftState === "pending_confirm") return "pendingConfirm";
  return "inProgress";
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

function sanitizeBotId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let candidate = raw.trim().toLowerCase();
  if (candidate.startsWith("bot:")) {
    candidate = candidate.slice(4).trim();
  }
  if (!HUB_TOPOLOGY_BOT_ID_PATTERN.test(candidate)) {
    return null;
  }
  return candidate;
}

function sanitizeDisplayName(rawName: unknown, fallbackBotId: string): string {
  const source = typeof rawName === "string" ? rawName : "";
  let cleaned = "";
  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    if (code === 0x0d || code === 0x0a || code === 0x09) {
      cleaned += " ";
    } else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || isBidiControlCode(code)) {
      continue;
    } else {
      cleaned += source[i]!;
    }
  }
  const stripped = cleaned.replace(/\s+/g, " ").trim();
  const safeBase = stripped && !containsSensitiveFragment(stripped) ? stripped : fallbackBotId;
  let truncated = "";
  for (const cp of Array.from(safeBase)) {
    if (truncated.length + cp.length > HUB_TOPOLOGY_MAX_DISPLAY_NAME_LENGTH) {
      break;
    }
    truncated += cp;
  }
  truncated = truncated.trim();
  if (truncated.length > 0) {
    return truncated;
  }
  return fallbackBotId.slice(0, HUB_TOPOLOGY_MAX_DISPLAY_NAME_LENGTH);
}

function classifyRoleToken(text: string): HubTopologyRole | null {
  const normalized = text
    .slice(0, MAX_ROLE_HINT_CHARS)
    .toLowerCase()
    .replace(/[\r\n]+/g, " ");
  if (/(?:^|[^a-z0-9])coo(?:[^a-z0-9]|$)|chief\s+operating/.test(normalized)) {
    return "coo";
  }
  if (/(?:^|[^a-z0-9])cto(?:[^a-z0-9]|$)|chief\s+technology/.test(normalized)) {
    return "cto";
  }
  if (/(?:^|[^a-z0-9])(ops|devops|sre)(?:[^a-z0-9]|$)|运维/.test(normalized)) {
    return "ops";
  }
  if (/(?:^|[^a-z0-9])(cmo|marketing|growth)(?:[^a-z0-9]|$)|增长|营销/.test(normalized)) {
    return "cmo";
  }
  if (
    /(?:^|[^a-z0-9])(curator|knowledge|wiki|librarian)(?:[^a-z0-9]|$)|知识|策展/.test(normalized)
  ) {
    return "curator";
  }
  if (
    /(?:^|[^a-z0-9])(specialist|engineer|reviewer|dev|qa|backend|frontend|fe|be|pm|architect)(?:[^a-z0-9]|$)|专家|工程|评审/.test(
      normalized,
    )
  ) {
    return "specialist";
  }
  return null;
}

function mapBotRole(params: {
  botId: string;
  displayName: string;
  roleLabel: unknown;
}): HubTopologyRole {
  if (typeof params.roleLabel === "string") {
    const fromLabel = classifyRoleToken(params.roleLabel);
    if (fromLabel) return fromLabel;
  }
  const fromId = classifyRoleToken(params.botId);
  if (fromId) return fromId;
  const fromName = classifyRoleToken(params.displayName);
  if (fromName) return fromName;
  return "other";
}

function mapBotStatus(rawStatus: unknown): HubTopologyStatus {
  if (typeof rawStatus !== "string") return "idle";
  switch (rawStatus.trim().toLowerCase()) {
    case "running":
      return "running";
    case "error":
      return "error";
    case "blocked":
    case "waiting_permission":
      return "blocked";
    case "offline":
    case "paused":
      return "offline";
    case "waiting":
    case "needs_input":
    case "delegation_waiting":
    case "unread":
      return "waiting";
    case "idle":
    default:
      return "idle";
  }
}

function mapEdgeKind(rawKind: unknown): HubTopologyEdgeKind | null {
  if (typeof rawKind !== "string") return null;
  switch (rawKind.trim().toLowerCase()) {
    case "delegation":
    case "bot_bot_active":
    case "bot_bot_history_30d":
      return "delegation";
    case "dispatch":
    case "agent_dispatch":
    case "cross_bot_task":
      return "dispatch";
    case "review":
      return "review";
    case "handoff":
      return "handoff";
    case "notify":
    case "task_event":
      return "notify";
    default:
      return null;
  }
}

function extractBotIdFromNodeKey(
  rawNodeKey: unknown,
  threadToBot: ReadonlyMap<string, string>,
  taskToBot: ReadonlyMap<string, string>,
): string | null {
  if (typeof rawNodeKey !== "string") return null;
  const trimmed = rawNodeKey.trim();
  if (trimmed.startsWith("bot:")) {
    return sanitizeBotId(trimmed.slice(4));
  }
  if (trimmed.startsWith("thread:")) {
    const threadId = trimmed.slice(7).trim();
    return threadId ? (threadToBot.get(threadId) ?? null) : null;
  }
  if (trimmed.startsWith("task:")) {
    const taskId = trimmed.slice(5).trim();
    return taskId ? (taskToBot.get(taskId) ?? null) : null;
  }
  return null;
}

function extractLatestThreadActivityIso(rawBot: Record<string, unknown>): string | null {
  const summaries = rawBot.threadSummaries;
  if (!Array.isArray(summaries)) return null;
  let latestMs = Number.NEGATIVE_INFINITY;
  let latestIso: string | null = null;
  for (const item of summaries) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rawTs = (item as Record<string, unknown>).lastActivityAt;
    const iso = sanitizeIsoTimestamp(typeof rawTs === "string" ? rawTs : null);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = iso;
    }
  }
  return latestIso;
}

function deriveScope(
  explicitScope: HubTopologyScope | undefined,
  seenScopes: ReadonlySet<"personal" | "team">,
): HubTopologyScope {
  if (explicitScope === "personal" || explicitScope === "team" || explicitScope === "mixed") {
    return explicitScope;
  }
  const hasPersonal = seenScopes.has("personal");
  const hasTeam = seenScopes.has("team");
  if (hasPersonal && hasTeam) return "mixed";
  if (hasTeam) return "team";
  return "personal";
}

export interface BuildSanitizedTopologySnapshotInput {
  topology: Partial<BotGraphTopologyPayload> | Record<string, unknown> | null | undefined;
  envId?: number | null;
  scope?: HubTopologyScope;
  paseoUrl?: string | null;
  nowIso?: string;
}

/**
 * Builds a strict, whitelisted, redacted topology snapshot ready to send to Hub.
 * Never spreads raw topology, bot, edge, or workspace records.
 */
export function buildSanitizedTopologySnapshot(
  input: BuildSanitizedTopologySnapshotInput,
): HubTopologySnapshotPayload {
  const rawTopology =
    typeof input.topology === "object" && input.topology !== null && !Array.isArray(input.topology)
      ? (input.topology as Record<string, unknown>)
      : {};

  const reportedAt =
    sanitizeIsoTimestamp(input.nowIso) ??
    sanitizeIsoTimestamp(
      typeof rawTopology.generatedAt === "string" ? rawTopology.generatedAt : null,
    ) ??
    new Date().toISOString();

  // Build read-only thread/task -> botId lookup maps and mutually exclusive task stats.
  // threadId and taskId are strictly internal index keys and are never emitted.
  const threadToBot = new Map<string, string>();
  const rawThreads = Array.isArray(rawTopology.threads) ? rawTopology.threads : [];
  for (const entry of rawThreads) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const rawThread = entry as Record<string, unknown>;
    const threadId = typeof rawThread.threadId === "string" ? rawThread.threadId.trim() : "";
    const botId = sanitizeBotId(rawThread.botId);
    if (!threadId || !botId || threadToBot.has(threadId)) continue;
    threadToBot.set(threadId, botId);
  }

  const taskToBot = new Map<string, string>();
  const taskStatsByBot = new Map<
    string,
    { inProgress: number; pendingConfirm: number; blocked: number; done: number }
  >();
  const rawTasks = Array.isArray(rawTopology.tasks) ? rawTopology.tasks : [];
  for (const entry of rawTasks) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const rawTask = entry as Record<string, unknown>;
    const taskId = typeof rawTask.taskId === "string" ? rawTask.taskId.trim() : "";
    const ownerBotId = sanitizeBotId(rawTask.ownerBotId);
    if (!taskId || !ownerBotId || taskToBot.has(taskId)) continue;
    taskToBot.set(taskId, ownerBotId);

    let stats = taskStatsByBot.get(ownerBotId);
    if (!stats) {
      stats = { inProgress: 0, pendingConfirm: 0, blocked: 0, done: 0 };
      taskStatsByBot.set(ownerBotId, stats);
    }
    const bucket = classifyTaskBucket(rawTask);
    if (bucket !== "cancelled") {
      stats[bucket] = clampCount(stats[bucket] + 1);
    }
  }

  const seenScopes = new Set<"personal" | "team">();
  const seenBotIds = new Set<string>();
  const bots: HubTopologyBotNode[] = [];
  const rawBots = Array.isArray(rawTopology.bots) ? rawTopology.bots : [];

  for (const entry of rawBots) {
    if (bots.length >= HUB_TOPOLOGY_MAX_BOTS) break;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const rawBot = entry as Record<string, unknown>;

    const botId = sanitizeBotId(rawBot.botId);
    if (!botId || seenBotIds.has(botId)) continue;
    seenBotIds.add(botId);

    if (rawBot.scope === "personal" || rawBot.scope === "team") {
      seenScopes.add(rawBot.scope);
    }

    const displayName = sanitizeDisplayName(rawBot.name, botId);
    const role = mapBotRole({
      botId,
      displayName,
      roleLabel: rawBot.roleLabel,
    });
    const status = mapBotStatus(rawBot.status);

    const outgoing =
      typeof rawBot.outgoingSummary === "object" &&
      rawBot.outgoingSummary !== null &&
      !Array.isArray(rawBot.outgoingSummary)
        ? (rawBot.outgoingSummary as Record<string, unknown>)
        : null;

    const bucketedStats = taskStatsByBot.get(botId);
    let inProgress: number;
    let pendingConfirm: number;
    let blockedTasks: number;
    let done: number;
    if (bucketedStats) {
      inProgress = clampCount(bucketedStats.inProgress);
      pendingConfirm = clampCount(bucketedStats.pendingConfirm);
      blockedTasks = clampCount(bucketedStats.blocked);
      done = clampCount(bucketedStats.done);
    } else {
      pendingConfirm = toNonNegInt(rawBot.pendingConfirmTaskCount);
      blockedTasks =
        outgoing && typeof outgoing.blockedCount === "number"
          ? toNonNegInt(outgoing.blockedCount)
          : toNonNegInt(rawBot.driftAlertTaskCount);
      const activeTotal = toNonNegInt(rawBot.activeTaskCount);
      inProgress = clampCount(Math.max(0, activeTotal - pendingConfirm - blockedTasks));
      done = 0;
    }
    const total = clampCount(inProgress + pendingConfirm + blockedTasks + done);

    const blockedCount = clampCount(
      Math.max(
        blockedTasks,
        toNonNegInt(rawBot.waitingPermissionCount) + toNonNegInt(rawBot.blockedByCalleeCount),
      ),
    );
    const activeAgentCount = outgoing ? toNonNegInt(outgoing.agentCount) : 0;
    const workspaceCount = outgoing ? toNonNegInt(outgoing.workspaceCount) : 0;
    const lastActiveAt = extractLatestThreadActivityIso(rawBot);

    const sanitizedBot: HubTopologyBotNode = {
      botId,
      displayName,
      role,
      status,
      ...(typeof rawBot.isPrimaryPersonalBot === "boolean"
        ? { isPrimary: rawBot.isPrimaryPersonalBot }
        : {}),
      taskStats: {
        total,
        inProgress,
        pendingConfirm,
        blocked: blockedTasks,
        done,
      },
      blockedCount,
      activeAgentCount,
      workspaceCount,
      lastActiveAt,
    };
    bots.push(sanitizedBot);
  }

  const edgeBuckets = new Map<string, HubTopologyEdge>();
  const rawEdges = Array.isArray(rawTopology.edges) ? rawTopology.edges : [];
  for (const entry of rawEdges) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const rawEdge = entry as Record<string, unknown>;

    const sourceBotId = extractBotIdFromNodeKey(rawEdge.fromNodeKey, threadToBot, taskToBot);
    const targetBotId = extractBotIdFromNodeKey(rawEdge.toNodeKey, threadToBot, taskToBot);
    if (!sourceBotId || !targetBotId || sourceBotId === targetBotId) continue;

    const kind = mapEdgeKind(rawEdge.kind);
    if (!kind) continue;

    const rawCount = toNonNegInt(rawEdge.count);
    const count = rawCount > 0 ? rawCount : 1;
    const isHistory = rawEdge.layer === "history_30d" || rawEdge.kind === "bot_bot_history_30d";

    const key = `${sourceBotId}\0${targetBotId}\0${kind}`;
    let bucket = edgeBuckets.get(key);
    if (!bucket) {
      bucket = {
        sourceBotId,
        targetBotId,
        kind,
        count30d: 0,
        activeCount: 0,
      };
      edgeBuckets.set(key, bucket);
    }
    bucket.count30d = clampCount(bucket.count30d + count);
    if (!isHistory) {
      bucket.activeCount = clampCount(bucket.activeCount + count);
    }
  }

  const edges = Array.from(edgeBuckets.values())
    .sort((a, b) => {
      if (a.sourceBotId !== b.sourceBotId) return a.sourceBotId.localeCompare(b.sourceBotId);
      if (a.targetBotId !== b.targetBotId) return a.targetBotId.localeCompare(b.targetBotId);
      return a.kind.localeCompare(b.kind);
    })
    .slice(0, HUB_TOPOLOGY_MAX_EDGES);

  const rawWorkspaces = Array.isArray(rawTopology.workspaceGroups)
    ? rawTopology.workspaceGroups
    : [];
  let wsTotal = 0;
  let wsActive = 0;
  let runningAgents = 0;
  for (const entry of rawWorkspaces) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const ws = entry as Record<string, unknown>;
    if (typeof ws.workspaceId !== "string" || ws.workspaceId.trim().length === 0) {
      continue;
    }
    wsTotal += 1;
    const activeAgents = Array.isArray(ws.activeAgents) ? ws.activeAgents : [];
    if (activeAgents.length > 0) {
      wsActive += 1;
      for (const agentEntry of activeAgents) {
        if (typeof agentEntry !== "object" || agentEntry === null || Array.isArray(agentEntry)) {
          continue;
        }
        const status = (agentEntry as Record<string, unknown>).runtimeStatus;
        if (status === "running" || status === "initializing") {
          runningAgents += 1;
        }
      }
    }
  }
  const safeWsTotal = clampCount(wsTotal);
  const safeWsActive = clampCount(wsActive);
  const workspaces: HubTopologyWorkspacesSummary = {
    total: safeWsTotal,
    active: safeWsActive,
    runningAgents: clampCount(runningAgents),
    idle: clampCount(Math.max(0, safeWsTotal - safeWsActive)),
  };

  const safeEnvId =
    typeof input.envId === "number" && Number.isSafeInteger(input.envId) && input.envId > 0
      ? input.envId
      : undefined;
  const safePaseoUrl = normalizeTopologyPaseoUrl(input.paseoUrl);
  const scope = deriveScope(input.scope, seenScopes);

  const candidate: HubTopologySnapshotPayload = {
    schemaVersion: 1,
    reportedAt,
    ...(safeEnvId !== undefined ? { envId: safeEnvId } : {}),
    scope,
    ...(safePaseoUrl !== null ? { paseoUrl: safePaseoUrl } : {}),
    bots,
    edges,
    workspaces,
  };

  return HubTopologySnapshotPayloadSchema.parse(candidate);
}

export type PostTopologySnapshotResult =
  | { kind: "ok"; status: number }
  | { kind: "http"; status: number; code?: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "invalid_response" };

export interface PostTopologySnapshotOptions {
  hub: HubCredentials;
  payload: HubTopologySnapshotPayload;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Posts a strictly validated, redacted topology snapshot to Hub.
 * Never returns or logs envCredential or raw response bodies.
 */
export async function postTopologySnapshot(
  options: PostTopologySnapshotOptions,
): Promise<PostTopologySnapshotResult> {
  const { hub, payload, signal, timeoutMs = DEFAULT_TOPOLOGY_POST_TIMEOUT_MS, fetchImpl } = options;
  const baseUrl = normalizeHubBaseUrl(hub.hubUrl);
  if (!baseUrl) {
    return { kind: "invalid_response" };
  }

  let validatedPayload: HubTopologySnapshotPayload;
  try {
    validatedPayload = HubTopologySnapshotPayloadSchema.parse(payload);
  } catch {
    return { kind: "invalid_response" };
  }

  const url = `${baseUrl}${HUB_TOPOLOGY_SNAPSHOT_PATH}`;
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
      body: JSON.stringify(validatedPayload),
      redirect: "error",
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      const code = extractSafeErrorCode(errorBody, hub.envCredential);
      return code
        ? { kind: "http", status: response.status, code }
        : { kind: "http", status: response.status };
    }

    return { kind: "ok", status: response.status };
  } catch {
    return timedOut ? { kind: "timeout" } : { kind: "network" };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export type TopologyActorResolutionReason =
  | "invalid_owner_hint"
  | "ambiguous_owner"
  | "owner_mismatch"
  | "no_matching_member"
  | "no_roster_members"
  | "no_bound_hub_user"
  | "owner_disabled";

export type TopologyActorResolutionSource =
  | "credential_owner_and_hub_user_id"
  | "credential_owner_member_id"
  | "credential_hub_user_id"
  | "single_bound_roster_member";

export type TopologyActorResolutionResult =
  | { ok: true; actorMemberId: string; source: TopologyActorResolutionSource }
  | { ok: false; reason: TopologyActorResolutionReason };

export type TopologyRosterMember = Pick<TeamMemberProfile, "id" | "hubUserId"> & {
  enabled?: boolean;
};

function normalizeRosterMemberId(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function isPositiveSafeInt(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0;
}

/**
 * Resolve the single member ID that owns the host's Hub environment binding.
 *
 * Security invariants (strict fail-closed):
 * - Explicit invalid or conflicting credential owner hints never fall back to roster heuristics.
 * - Explicit `ownerMemberId` / `hubUserId` must uniquely match an enabled human roster member
 *   (and both must agree on the same member when both are provided).
 * - When credentials carry no owner ID, fallback is allowed ONLY when the effective human roster
 *   contains a single enabled member with a bound positive safe integer `hubUserId`.
 *   Any multi-member host or unbound single member fails closed.
 */
export function resolveTopologyActorMemberId(params: {
  hub: Pick<HubCredentials, "hubUserId" | "ownerMemberId">;
  roster: readonly TopologyRosterMember[];
}): TopologyActorResolutionResult {
  const { hub, roster } = params;

  if (hub.hubUserId === null || hub.ownerMemberId === null) {
    return { ok: false, reason: "invalid_owner_hint" };
  }

  let hasExplicitHubUserId = false;
  let explicitHubUserId: number | undefined;
  if (hub.hubUserId !== undefined) {
    if (!isPositiveSafeInt(hub.hubUserId)) {
      return { ok: false, reason: "invalid_owner_hint" };
    }
    hasExplicitHubUserId = true;
    explicitHubUserId = hub.hubUserId;
  }

  let hasExplicitOwnerMemberId = false;
  let explicitOwnerNorm = "";
  if (hub.ownerMemberId !== undefined) {
    explicitOwnerNorm = normalizeRosterMemberId(hub.ownerMemberId);
    if (!explicitOwnerNorm || explicitOwnerNorm === SYSTEM_BOT_MEMBER_ID) {
      return { ok: false, reason: "invalid_owner_hint" };
    }
    hasExplicitOwnerMemberId = true;
  }

  const humanRoster = roster.filter((member) => {
    const id = normalizeRosterMemberId(member.id);
    return id.length > 0 && id !== SYSTEM_BOT_MEMBER_ID;
  });
  if (humanRoster.length === 0) {
    return { ok: false, reason: "no_roster_members" };
  }

  if (hasExplicitOwnerMemberId && hasExplicitHubUserId) {
    const ownerMatches = humanRoster.filter(
      (member) => normalizeRosterMemberId(member.id) === explicitOwnerNorm,
    );
    const hubMatches = humanRoster.filter(
      (member) => isPositiveSafeInt(member.hubUserId) && member.hubUserId === explicitHubUserId,
    );
    if (ownerMatches.length > 1 || hubMatches.length > 1) {
      return { ok: false, reason: "ambiguous_owner" };
    }
    if (ownerMatches.length === 0 || hubMatches.length === 0) {
      return { ok: false, reason: "no_matching_member" };
    }
    if (
      normalizeRosterMemberId(ownerMatches[0]!.id) !== normalizeRosterMemberId(hubMatches[0]!.id)
    ) {
      return { ok: false, reason: "owner_mismatch" };
    }
    if (ownerMatches[0]!.enabled === false) {
      return { ok: false, reason: "owner_disabled" };
    }
    return {
      ok: true,
      actorMemberId: ownerMatches[0]!.id,
      source: "credential_owner_and_hub_user_id",
    };
  }

  if (hasExplicitOwnerMemberId) {
    const ownerMatches = humanRoster.filter(
      (member) => normalizeRosterMemberId(member.id) === explicitOwnerNorm,
    );
    if (ownerMatches.length === 0) {
      return { ok: false, reason: "no_matching_member" };
    }
    if (ownerMatches.length > 1) {
      return { ok: false, reason: "ambiguous_owner" };
    }
    if (ownerMatches[0]!.enabled === false) {
      return { ok: false, reason: "owner_disabled" };
    }
    return {
      ok: true,
      actorMemberId: ownerMatches[0]!.id,
      source: "credential_owner_member_id",
    };
  }

  if (hasExplicitHubUserId) {
    const hubMatches = humanRoster.filter(
      (member) => isPositiveSafeInt(member.hubUserId) && member.hubUserId === explicitHubUserId,
    );
    if (hubMatches.length === 0) {
      return { ok: false, reason: "no_matching_member" };
    }
    if (hubMatches.length > 1) {
      return { ok: false, reason: "ambiguous_owner" };
    }
    if (hubMatches[0]!.enabled === false) {
      return { ok: false, reason: "owner_disabled" };
    }
    return {
      ok: true,
      actorMemberId: hubMatches[0]!.id,
      source: "credential_hub_user_id",
    };
  }

  // Fallback without explicit credential owner ID: only allowed for a sole bound human member.
  if (humanRoster.length !== 1) {
    return { ok: false, reason: "ambiguous_owner" };
  }
  const sole = humanRoster[0]!;
  if (sole.enabled === false) {
    return { ok: false, reason: "owner_disabled" };
  }
  if (!isPositiveSafeInt(sole.hubUserId)) {
    return { ok: false, reason: "no_bound_hub_user" };
  }
  return {
    ok: true,
    actorMemberId: sole.id,
    source: "single_bound_roster_member",
  };
}

export interface TopologyReporterContext {
  actorMemberId: string | null;
  envId: number;
}

export interface TopologyReporterSettings {
  topologySyncEnabled?: boolean;
  topologySyncPaseoUrl?: string;
}

export function resolveEffectiveTopologySyncEnabled(params: {
  configured: boolean | undefined;
  hasCredentials: boolean;
  hasAttachedHubBinding: boolean;
}): boolean {
  if (params.configured === false) {
    return false;
  }
  if (params.configured === true) {
    return true;
  }
  return params.hasCredentials && params.hasAttachedHubBinding;
}

export interface TopologyReporterLogger {
  info?: (message: string) => void;
  warn: (message: string) => void;
  error?: (message: string) => void;
}

export type TopologyReportRunResult =
  | { status: "disposed" }
  | { status: "in_flight" }
  | { status: "backoff"; nextAttemptAtMs: number }
  | {
      status: "skipped";
      reason:
        | "disabled"
        | "no_credentials"
        | "invalid_credentials"
        | "no_binding"
        | "unresolved_actor";
      actorReason?: TopologyActorResolutionReason;
    }
  | { status: "ok"; httpStatus: number }
  | {
      status: "error";
      reason:
        | "unauthorized"
        | "env_owner_required"
        | "forbidden"
        | "hub_not_deployed"
        | "http_error"
        | "network"
        | "timeout"
        | "invalid_response"
        | "snapshot_error";
      httpStatus?: number;
      code?: string;
      nextAttemptAtMs: number;
    };

export interface CreateTopologyReporterOptions {
  getSettings: () => TopologyReporterSettings;
  waitForReady?: () => Promise<void>;
  hasAttachedHubBinding?: (hub: HubCredentials) => boolean | Promise<boolean>;
  getRoster?: () => readonly TopologyRosterMember[] | Promise<readonly TopologyRosterMember[]>;
  getTopology: (
    signal: AbortSignal,
    context?: TopologyReporterContext,
  ) => Promise<BotGraphTopologyPayload | null>;
  loadCredentials?: () => HubCredentialsLoadResult;
  postSnapshot?: (options: PostTopologySnapshotOptions) => Promise<PostTopologySnapshotResult>;
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  logger?: TopologyReporterLogger;
  fetchImpl?: typeof fetch;
}

export interface TopologyReporter {
  runOnce: (nowMs?: number) => Promise<TopologyReportRunResult>;
  start: () => void;
  dispose: () => void;
}

export function createTopologyReporter(options: CreateTopologyReporterOptions): TopologyReporter {
  const {
    getSettings,
    waitForReady,
    hasAttachedHubBinding,
    getRoster,
    getTopology,
    loadCredentials = loadHubCredentials,
    postSnapshot = postTopologySnapshot,
    intervalMs = DEFAULT_TOPOLOGY_SYNC_INTERVAL_MS,
    timeoutMs = DEFAULT_TOPOLOGY_POST_TIMEOUT_MS,
    now = () => Date.now(),
    logger = {
      info: (msg: string) => console.info(msg),
      warn: (msg: string) => console.warn(msg),
    },
    fetchImpl,
  } = options;

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let disposed = false;
  let activeAbort: AbortController | null = null;
  let nextAttemptAtMs = 0;
  let consecutiveFailures = 0;
  let lastReportedSummary: {
    status: number;
    bots: number;
    edges: number;
    envId: number;
  } | null = null;
  let lastUnresolvedActorKey: string | null = null;

  const computeBackoffMs = (kind: "auth" | "transient"): number => {
    consecutiveFailures += 1;
    const exp = Math.min(consecutiveFailures - 1, 6);
    if (kind === "auth") {
      return Math.min(MAX_AUTH_BACKOFF_MS, BASE_AUTH_BACKOFF_MS * 2 ** exp);
    }
    return Math.min(MAX_ERROR_BACKOFF_MS, BASE_ERROR_BACKOFF_MS * 2 ** exp);
  };

  const runOnce = async (nowMs: number = now()): Promise<TopologyReportRunResult> => {
    if (disposed) {
      return { status: "disposed" };
    }
    if (!waitForReady && getSettings().topologySyncEnabled === false) {
      return { status: "skipped", reason: "disabled" };
    }
    if (inFlight) {
      return { status: "in_flight" };
    }
    if (nowMs < nextAttemptAtMs) {
      return { status: "backoff", nextAttemptAtMs };
    }

    inFlight = true;
    const controller = new AbortController();
    activeAbort = controller;

    try {
      if (waitForReady) {
        try {
          await waitForReady();
        } catch {
          // Proceed to re-read latest settings and fail closed on unbound/disabled state.
        }
        if (disposed) {
          return { status: "disposed" };
        }
      }

      const settings = getSettings();
      if (settings.topologySyncEnabled === false) {
        return { status: "skipped", reason: "disabled" };
      }

      const credResult = loadCredentials();
      if (!credResult.ok) {
        // Standalone silent skip: no network call, no error/warn log.
        return {
          status: "skipped",
          reason: credResult.reason === "file_missing" ? "no_credentials" : "invalid_credentials",
        };
      }

      if (settings.topologySyncEnabled === undefined) {
        let attached = false;
        if (hasAttachedHubBinding) {
          try {
            attached = Boolean(await hasAttachedHubBinding(credResult.hub));
          } catch {
            attached = false;
          }
        }
        if (disposed) {
          return { status: "disposed" };
        }
        if (
          !resolveEffectiveTopologySyncEnabled({
            configured: settings.topologySyncEnabled,
            hasCredentials: true,
            hasAttachedHubBinding: attached,
          })
        ) {
          return { status: "skipped", reason: "no_binding" };
        }
      }

      let actorMemberId: string | null = null;
      if (getRoster) {
        let roster: readonly TopologyRosterMember[];
        try {
          roster = await getRoster();
        } catch {
          if (disposed) {
            return { status: "disposed" };
          }
          const backoffMs = computeBackoffMs("transient");
          nextAttemptAtMs = nowMs + backoffMs;
          logger.warn(`[TeamCollab] Hub topology snapshot build failed backoffMs=${backoffMs}`);
          return { status: "error", reason: "snapshot_error", nextAttemptAtMs };
        }
        if (disposed) {
          return { status: "disposed" };
        }
        const actorResolution = resolveTopologyActorMemberId({
          hub: credResult.hub,
          roster,
        });
        if (!actorResolution.ok) {
          const warnKey = `${credResult.hub.envId}:${actorResolution.reason}`;
          if (lastUnresolvedActorKey !== warnKey) {
            lastUnresolvedActorKey = warnKey;
            logger.warn(
              `[TeamCollab] Hub topology snapshot skipped reason=unresolved_actor actorReason=${actorResolution.reason} envId=${credResult.hub.envId}`,
            );
          }
          return {
            status: "skipped",
            reason: "unresolved_actor",
            actorReason: actorResolution.reason,
          };
        }
        lastUnresolvedActorKey = null;
        actorMemberId = actorResolution.actorMemberId;
      }

      let payload: HubTopologySnapshotPayload;
      try {
        const topology = await getTopology(controller.signal, {
          actorMemberId,
          envId: credResult.hub.envId,
        });
        if (disposed) {
          return { status: "disposed" };
        }
        payload = buildSanitizedTopologySnapshot({
          topology,
          envId: credResult.hub.envId,
          paseoUrl: settings.topologySyncPaseoUrl,
          nowIso: new Date(nowMs).toISOString(),
        });
      } catch {
        if (disposed) {
          return { status: "disposed" };
        }
        const backoffMs = computeBackoffMs("transient");
        nextAttemptAtMs = nowMs + backoffMs;
        logger.warn(`[TeamCollab] Hub topology snapshot build failed backoffMs=${backoffMs}`);
        return { status: "error", reason: "snapshot_error", nextAttemptAtMs };
      }

      if (disposed) {
        return { status: "disposed" };
      }

      const res = await postSnapshot({
        hub: credResult.hub,
        payload,
        signal: controller.signal,
        timeoutMs,
        fetchImpl,
      });
      if (disposed) {
        return { status: "disposed" };
      }

      if (res.kind === "ok") {
        consecutiveFailures = 0;
        nextAttemptAtMs = 0;
        const summary = {
          status: res.status,
          bots: payload.bots.length,
          edges: payload.edges.length,
          envId: credResult.hub.envId,
        };
        const prevSummary = lastReportedSummary;
        const isFirst = prevSummary === null;
        const changed =
          isFirst ||
          prevSummary.status !== summary.status ||
          prevSummary.bots !== summary.bots ||
          prevSummary.edges !== summary.edges ||
          prevSummary.envId !== summary.envId;
        if (changed) {
          lastReportedSummary = summary;
          logger.info?.(
            `[TeamCollab] Hub topology snapshot sent status=${summary.status} bots=${summary.bots} edges=${summary.edges} envId=${summary.envId} changed=${!isFirst}`,
          );
        }
        return { status: "ok", httpStatus: res.status };
      }

      if (res.kind === "http") {
        const safeCode = sanitizeSafeLogCode(res.code, credResult.hub.envCredential);
        if (res.status === 401) {
          const backoffMs = computeBackoffMs("auth");
          nextAttemptAtMs = nowMs + backoffMs;
          logger.warn(
            `[TeamCollab] Hub topology snapshot unauthorized status=401 backoffMs=${backoffMs}`,
          );
          return { status: "error", reason: "unauthorized", httpStatus: 401, nextAttemptAtMs };
        }
        if (res.status === 403) {
          const backoffMs = computeBackoffMs("auth");
          nextAttemptAtMs = nowMs + backoffMs;
          const reason = safeCode === "ENV_OWNER_REQUIRED" ? "env_owner_required" : "forbidden";
          logger.warn(
            `[TeamCollab] Hub topology snapshot forbidden status=403 code=${safeCode} backoffMs=${backoffMs}`,
          );
          return {
            status: "error",
            reason,
            httpStatus: 403,
            ...(safeCode !== "UNKNOWN" ? { code: safeCode } : {}),
            nextAttemptAtMs,
          };
        }
        if (res.status === 404) {
          const backoffMs = computeBackoffMs("auth");
          nextAttemptAtMs = nowMs + backoffMs;
          logger.warn(
            `[TeamCollab] Hub topology snapshot failed status=404 reason=hub_not_deployed backoffMs=${backoffMs}`,
          );
          return {
            status: "error",
            reason: "hub_not_deployed",
            httpStatus: 404,
            nextAttemptAtMs,
          };
        }
        const backoffMs = computeBackoffMs("transient");
        nextAttemptAtMs = nowMs + backoffMs;
        logger.warn(
          `[TeamCollab] Hub topology snapshot failed status=${res.status} code=${safeCode} backoffMs=${backoffMs}`,
        );
        return {
          status: "error",
          reason: "http_error",
          httpStatus: res.status,
          ...(safeCode !== "UNKNOWN" ? { code: safeCode } : {}),
          nextAttemptAtMs,
        };
      }

      const backoffMs = computeBackoffMs("transient");
      nextAttemptAtMs = nowMs + backoffMs;
      logger.warn(
        `[TeamCollab] Hub topology snapshot failed reason=${res.kind} backoffMs=${backoffMs}`,
      );
      return { status: "error", reason: res.kind, nextAttemptAtMs };
    } finally {
      inFlight = false;
      if (activeAbort === controller) {
        activeAbort = null;
      }
    }
  };

  const start = (): void => {
    if (disposed || timer !== null) return;
    timer = setInterval(() => {
      void runOnce().catch(() => {
        // Guard against unexpected rejection escaping setInterval.
      });
    }, intervalMs);
    timer.unref?.();
  };

  const dispose = (): void => {
    disposed = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  };

  return { runOnce, start, dispose };
}
