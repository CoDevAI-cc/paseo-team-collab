import type { PluginHookContext } from "@getpaseo/plugin/server";
import {
  isDelegationPermanentCallbackFailure,
  type BotDelegationCallbackRetryability,
  type BotDelegationRecord,
  type BotDelegationStatus,
  type BotReviewVerdict,
} from "../shared/contracts.js";
import type { BotDispatchRecord, BotMemoryStore } from "./bot-memory.js";

export type PaseoApi = PluginHookContext["paseo"];

export const MAX_CALLBACK_DELIVERY_ATTEMPTS = 5;
export const CALLBACK_RETRY_BACKOFF_MS = [30_000, 60_000, 180_000, 600_000] as const;
export const DISPATCH_CALLBACK_RELOAD_INITIAL_DELAY_MS = 5_000;
export const CALLBACK_DELIVERY_TTL_MS = 24 * 60 * 60_000;
export const CALLBACK_EXPIRED_TTL_ERROR = "callback_expired_ttl" as const;
export const DISABLE_DISPATCH_CALLBACK_RETRY_ENV = "TEAM_COLLAB_DISABLE_DISPATCH_CALLBACK_RETRY";

export type CallbackFailureCategory = "expired_ttl" | "missing_thread" | "permanent";

export function classifyCallbackFailureCategory(
  reason: string | undefined,
): CallbackFailureCategory {
  if (!reason) return "permanent";
  if (reason === CALLBACK_EXPIRED_TTL_ERROR) return "expired_ttl";
  const lower = reason.toLowerCase();
  if (lower.includes("missing") || lower.includes("archived") || lower.includes("not found")) {
    return "missing_thread";
  }
  return "permanent";
}

export class BoundedNotificationDeduper {
  private readonly maxEntries: number;
  private readonly seen = new Set<string>();

  constructor(maxEntries = 512) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  /** Returns true when the key is seen for the first time; false for duplicates. */
  claim(key: string): boolean {
    if (this.seen.has(key)) {
      return false;
    }
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
    this.seen.add(key);
    return true;
  }

  clear(): void {
    this.seen.clear();
  }
}
export const MIN_CALLBACK_RETRY_TIMER_DELAY_MS = 10;
export const MAX_CALLBACK_RETRY_TIMER_DELAY_MS = 60 * 60_000;
const PASEO_REFRESH_CHECK_TIMEOUT_MS = 2_000;

const TRANSIENT_TRANSPORT_ERROR_PATTERNS = [
  "transport closed",
  "econnreset",
  "epipe",
  "err_ipc_channel_closed",
  "channel closed",
  "socket hang up",
  "paseo agents api unavailable",
  "paseo agents api is unavailable",
] as const;

export function isTransientTransportError(err: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = err;
  for (let depth = 0; depth <= 3 && current !== undefined && current !== null; depth += 1) {
    const parts: string[] = [];
    let nextCause: unknown;
    if (current instanceof Error) {
      if (seen.has(current)) {
        break;
      }
      seen.add(current);
      parts.push(current.message);
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string" && code.trim()) {
        parts.push(code);
      }
      nextCause = (current as { cause?: unknown }).cause;
    } else if (typeof current === "object") {
      if (seen.has(current)) {
        break;
      }
      seen.add(current);
      const rec = current as Record<string, unknown>;
      if (typeof rec.message === "string") parts.push(rec.message);
      if (typeof rec.code === "string") parts.push(rec.code);
      nextCause = rec.cause;
    } else {
      parts.push(String(current));
    }
    const haystack = parts.join(" ").toLowerCase();
    if (TRANSIENT_TRANSPORT_ERROR_PATTERNS.some((pattern) => haystack.includes(pattern))) {
      return true;
    }
    current = nextCause;
  }
  return false;
}

export function isCallbackExpiredByTtl(
  completedAt: string | null | undefined,
  createdAt: string | null | undefined,
  nowMs: number,
  ttlMs: number = CALLBACK_DELIVERY_TTL_MS,
): boolean {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || !Number.isFinite(nowMs)) {
    return false;
  }
  const anchorIso = completedAt?.trim() || createdAt?.trim() || "";
  const anchorMs = anchorIso ? Date.parse(anchorIso) : Number.NaN;
  if (!Number.isFinite(anchorMs)) {
    return false;
  }
  return nowMs - anchorMs >= ttlMs;
}

/**
 * Structured error codes (when supplied by a host SDK or adapter) that denote
 * a permanently unreachable caller target and must not be retried.
 */
const PERMANENT_CALLBACK_ERROR_CODES = new Set<string>([
  "AGENT_NOT_FOUND",
  "AGENT_ARCHIVED",
  "AGENT_DELETED",
  "THREAD_ARCHIVED",
  "UNKNOWN_AGENT",
  "INVALID_AGENT",
]);

const PERMANENT_CALLBACK_HTTP_STATUSES = new Set<number>([404, 410]);

export type CallbackRetryability = BotDelegationCallbackRetryability;

export type CallbackSendResult =
  | { ok: true }
  | { ok: false; reason: string; retryability: CallbackRetryability };

export interface CallbackDeliverySendRequest {
  callerAgentId: string;
  callerBotId?: string | null;
  text: string;
  delegationId?: string;
  paseo?: PaseoApi | null;
}

export interface CallbackDeliveryAdapter {
  isAvailable(paseo?: PaseoApi | null): boolean;
  send(request: CallbackDeliverySendRequest): Promise<CallbackSendResult>;
}

export interface CallbackTimerAdapter {
  setTimeout(fn: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface PaseoCallbackDeliveryAdapterOptions {
  isArchivedCallerBotThread: (
    callerBotId: string | null | undefined,
    callerAgentId: string,
  ) => boolean;
  getPaseo?: () => PaseoApi | null | undefined;
  refreshCheckTimeoutMs?: number;
}

export interface MemoryCallbackDeliveryAdapterOptions {
  available?: boolean | ((paseo?: PaseoApi | null) => boolean);
  handler?: (
    request: CallbackDeliverySendRequest,
  ) => Promise<CallbackSendResult | void> | CallbackSendResult | void;
}

export interface MemoryCallbackDeliveryAdapter extends CallbackDeliveryAdapter {
  readonly sent: Array<{
    callerAgentId: string;
    callerBotId: string | null;
    delegationId: string | null;
    text: string;
  }>;
  setAvailable(available: boolean): void;
  setHandler(
    handler:
      | ((
          request: CallbackDeliverySendRequest,
        ) => Promise<CallbackSendResult | void> | CallbackSendResult | void)
      | undefined,
  ): void;
  clear(): void;
}

export interface CallbackFailureAuditEvent {
  delegation: BotDelegationRecord;
  attempt: number;
  maxAttempts: number;
  retryability: CallbackRetryability;
  reason: string;
}

export interface CallbackDeliveryChannelOptions {
  memoryStore: BotMemoryStore;
  adapter: CallbackDeliveryAdapter;
  getPaseo?: () => PaseoApi | null | undefined;
  buildPrLinkReminder?: (params: {
    delegation: BotDelegationRecord;
    resultSummary: string | null;
  }) => string | null;
  recordFailureAudit?: (event: CallbackFailureAuditEvent) => void;
  onPermanentOrExhaustedFailure?: (params: {
    delegation: BotDelegationRecord;
    reason?: string;
    nowIso: string;
    paseo: PaseoApi | null | undefined;
    visited?: Set<string>;
  }) => Promise<void>;
  now?: () => number;
  timers?: CallbackTimerAdapter;
  maxAttempts?: number;
  backoffMs?: readonly number[];
  ttlMs?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
}

export interface DeliverTerminalCallbackParams {
  record: BotDelegationRecord;
  status: BotDelegationStatus;
  verdict: BotReviewVerdict | null;
  resultSummary: string | null;
  nowIso: string;
  paseo: PaseoApi | null | undefined;
  visited?: Set<string>;
  prLinkReminder?: string | null;
}

function isUnsupportedActiveTurnBehaviorError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("activeTurnBehavior");
}

function extractStructuredErrorRetryability(err: unknown): CallbackRetryability | null {
  if (!err || typeof err !== "object") {
    return null;
  }
  const record = err as Record<string, unknown>;
  const rawCode = record.code;
  if (typeof rawCode === "string" && rawCode.trim()) {
    const normalized = rawCode.trim().toUpperCase().replace(/-/g, "_");
    if (PERMANENT_CALLBACK_ERROR_CODES.has(normalized)) {
      return "permanent";
    }
  }
  const rawStatus = record.status ?? record.statusCode;
  if (typeof rawStatus === "number" && PERMANENT_CALLBACK_HTTP_STATUSES.has(rawStatus)) {
    return "permanent";
  }
  return null;
}

type AgentTerminalProbeState = "archived" | "not_found" | "unknown";

const REFRESH_PROBE_TIMEOUT = Symbol("refresh_probe_timeout");

/**
 * Three-state post-failure probe built on real `@getpaseo/client` semantics:
 * - `fetchAgent` resolves `null` when daemon reports `{ agent: null, error: null }` -> `"not_found"`
 * - `fetchAgent` resolves `{ agent: { archivedAt: string } }` -> `"archived"`
 * - unavailable `refresh`, thrown/rejected error, or timeout -> `"unknown"` (stays retryable)
 */
async function probeAgentTerminalState(
  ref: { refresh?: () => Promise<{ agent?: { archivedAt?: string | null } | null } | null> },
  timeoutMs: number,
): Promise<AgentTerminalProbeState> {
  if (typeof ref.refresh !== "function") {
    return "unknown";
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeoutPromise = new Promise<typeof REFRESH_PROBE_TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(REFRESH_PROBE_TIMEOUT), Math.max(10, timeoutMs));
    });
    const refreshed = await Promise.race([
      Promise.resolve().then(() => ref.refresh!()),
      timeoutPromise,
    ]);
    if (refreshed === REFRESH_PROBE_TIMEOUT) {
      return "unknown";
    }
    if (refreshed === null || (typeof refreshed === "object" && refreshed.agent === null)) {
      return "not_found";
    }
    if (refreshed && typeof refreshed === "object" && refreshed.agent?.archivedAt) {
      return "archived";
    }
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export async function classifyCallbackSendError(
  err: unknown,
  ref?: {
    refresh?: () => Promise<{ agent?: { archivedAt?: string | null } | null } | null>;
  } | null,
  refreshTimeoutMs: number = PASEO_REFRESH_CHECK_TIMEOUT_MS,
): Promise<CallbackSendResult> {
  const reason = err instanceof Error ? err.message : String(err);
  if (isTransientTransportError(err)) {
    return {
      ok: false,
      reason: reason || "Transient transport error",
      retryability: "retryable",
    };
  }
  const structured = extractStructuredErrorRetryability(err);
  if (structured) {
    return {
      ok: false,
      reason: reason || "Unknown send error",
      retryability: structured,
    };
  }
  if (!ref) {
    return {
      ok: false,
      reason: reason || "Unknown send error",
      retryability: "retryable",
    };
  }
  const probe = await probeAgentTerminalState(ref, refreshTimeoutMs);
  return {
    ok: false,
    reason: reason || "Unknown send error",
    retryability: probe === "archived" || probe === "not_found" ? "permanent" : "retryable",
  };
}

async function classifyPaseoSendError(
  err: unknown,
  ref: { refresh?: () => Promise<{ agent?: { archivedAt?: string | null } | null } | null> },
  refreshTimeoutMs: number,
): Promise<CallbackSendResult> {
  return classifyCallbackSendError(err, ref, refreshTimeoutMs);
}

export function buildDelegationCallbackMessage(
  del: BotDelegationRecord,
  status: BotDelegationStatus,
  verdict: BotReviewVerdict | null,
  resultSummary: string | null,
  prLinkReminder?: string | null,
): string {
  const body = resultSummary?.trim() || "(no output recorded)";
  const lines = [
    `[Bot Result · ${del.botName} (${del.botId})]`,
    `Delegation ID: ${del.delegationId}`,
    ...(del.taskId ? [`Task ID: ${del.taskId}`] : []),
    `Thread ID: ${del.botThreadId}`,
    `Status: ${status}`,
  ];
  if (verdict) {
    lines.push(`Verdict: ${verdict.toUpperCase()}`);
  }
  lines.push(`Task: ${del.taskSummary}`, "", "Summary:", body);
  if (prLinkReminder?.trim()) {
    lines.push("", prLinkReminder.trim());
  }
  return lines.join("\n");
}

export function computeCallbackBackoffMs(
  attempts: number,
  backoffMs: readonly number[] = CALLBACK_RETRY_BACKOFF_MS,
): number {
  if (attempts <= 0 || backoffMs.length === 0) {
    return 0;
  }
  return backoffMs[Math.min(attempts - 1, backoffMs.length - 1)] ?? 0;
}

export function computeNextRetryAtIso(
  attempts: number,
  nowMs: number,
  maxAttempts: number = MAX_CALLBACK_DELIVERY_ATTEMPTS,
  backoffMs: readonly number[] = CALLBACK_RETRY_BACKOFF_MS,
): string | null {
  if (attempts >= maxAttempts || !Number.isFinite(nowMs)) {
    return null;
  }
  return new Date(nowMs + computeCallbackBackoffMs(attempts, backoffMs)).toISOString();
}

export function resolveCandidateNextRetryMs(
  item: Pick<
    BotDelegationRecord | BotDispatchRecord,
    "callbackAttempts" | "callbackNextRetryAt" | "updatedAt"
  >,
  backoffMs: readonly number[] = CALLBACK_RETRY_BACKOFF_MS,
): number {
  const attempts = item.callbackAttempts ?? 0;
  if (attempts <= 0 && !item.callbackNextRetryAt) {
    return 0;
  }
  if (item.callbackNextRetryAt) {
    const parsedNext = Date.parse(item.callbackNextRetryAt);
    if (Number.isFinite(parsedNext)) {
      return parsedNext;
    }
  }
  const lastAttemptMs = Date.parse(item.updatedAt);
  if (!Number.isFinite(lastAttemptMs)) {
    return 0;
  }
  return lastAttemptMs + computeCallbackBackoffMs(attempts, backoffMs);
}

/**
 * Production callback adapter backed by Paseo `agents.ref(...).send(...)`.
 *
 * Classifies permanent failures strictly from structured signals (no error-string regexes):
 * - archived/missing managed bot thread in `memoryStore`
 * - `archivedAt` on the cached agent snapshot
 * - structured error `code` or HTTP `status` / `statusCode` (404 / 410) when present
 * - bounded three-state post-failure `ref.refresh()` probe matching real Paseo SDK behavior:
 *   `null` / `{ agent: null }` -> `"not_found"` (permanent),
 *   `{ agent: { archivedAt } }` -> `"archived"` (permanent),
 *   throw / timeout / active snapshot -> `"unknown"` (stays retryable)
 */
export function createPaseoCallbackDeliveryAdapter(
  options: PaseoCallbackDeliveryAdapterOptions,
): CallbackDeliveryAdapter {
  const refreshTimeoutMs = options.refreshCheckTimeoutMs ?? PASEO_REFRESH_CHECK_TIMEOUT_MS;
  return {
    isAvailable(paseo?: PaseoApi | null): boolean {
      const effectivePaseo = paseo ?? options.getPaseo?.();
      return Boolean(effectivePaseo?.agents?.ref);
    },
    async send(request: CallbackDeliverySendRequest): Promise<CallbackSendResult> {
      if (options.isArchivedCallerBotThread(request.callerBotId, request.callerAgentId)) {
        return {
          ok: false,
          reason: "Caller bot thread is archived or missing",
          retryability: "permanent",
        };
      }
      const effectivePaseo = request.paseo ?? options.getPaseo?.();
      if (!effectivePaseo?.agents?.ref) {
        return {
          ok: false,
          reason: "Paseo agents API unavailable",
          retryability: "retryable",
        };
      }
      const ref = effectivePaseo.agents.ref(request.callerAgentId);
      const cachedSnap = typeof ref.current === "function" ? ref.current() : null;
      if (cachedSnap?.archivedAt) {
        return {
          ok: false,
          reason: "Caller agent is archived",
          retryability: "permanent",
        };
      }
      try {
        await ref.send(request.text, { activeTurnBehavior: "queue" } as never);
        return { ok: true };
      } catch (err) {
        if (isUnsupportedActiveTurnBehaviorError(err)) {
          try {
            await ref.send(request.text);
            return { ok: true };
          } catch (fallbackErr) {
            return classifyPaseoSendError(fallbackErr, ref, refreshTimeoutMs);
          }
        }
        return classifyPaseoSendError(err, ref, refreshTimeoutMs);
      }
    },
  };
}

/**
 * In-memory fake adapter used by tests and local harnesses to exercise the
 * exact `CallbackDeliveryChannel` state machine and backoff timer without a
 * live Paseo daemon.
 */
export function createMemoryCallbackDeliveryAdapter(
  options: MemoryCallbackDeliveryAdapterOptions = {},
): MemoryCallbackDeliveryAdapter {
  let availableOverride: boolean | ((paseo?: PaseoApi | null) => boolean) =
    options.available ?? true;
  let handler = options.handler;
  const sent: MemoryCallbackDeliveryAdapter["sent"] = [];

  return {
    sent,
    isAvailable(paseo?: PaseoApi | null): boolean {
      return typeof availableOverride === "function" ? availableOverride(paseo) : availableOverride;
    },
    async send(request: CallbackDeliverySendRequest): Promise<CallbackSendResult> {
      if (handler) {
        const res = await handler(request);
        if (res && !res.ok) {
          return res;
        }
      }
      sent.push({
        callerAgentId: request.callerAgentId,
        callerBotId: request.callerBotId ?? null,
        delegationId: request.delegationId ?? null,
        text: request.text,
      });
      return { ok: true };
    },
    setAvailable(available: boolean): void {
      availableOverride = available;
    },
    setHandler(nextHandler): void {
      handler = nextHandler;
    },
    clear(): void {
      sent.length = 0;
    },
  };
}

const DEFAULT_TIMERS: CallbackTimerAdapter = {
  setTimeout: (fn, delayMs) => setTimeout(fn, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

/**
 * Deep module unifying delegation callback delivery, atomic SQLite claim/release/
 * succeed via `memoryStore.deliveryGate`, structured retryability transitions,
 * failure audit recording, and an independent exponential-backoff retry timer.
 *
 * Replaces the old 60s `botScheduler.onTick` polling hook and removes all
 * regex-based error-string retry classification.
 */
export class CallbackDeliveryChannel {
  private readonly memoryStore: BotMemoryStore;
  private readonly adapter: CallbackDeliveryAdapter;
  private readonly getPaseo?: () => PaseoApi | null | undefined;
  private readonly buildPrLinkReminder?: CallbackDeliveryChannelOptions["buildPrLinkReminder"];
  private readonly recordFailureAudit?: CallbackDeliveryChannelOptions["recordFailureAudit"];
  private readonly onPermanentOrExhaustedFailure?: CallbackDeliveryChannelOptions["onPermanentOrExhaustedFailure"];
  private readonly now: () => number;
  private readonly timers: CallbackTimerAdapter;
  private readonly maxAttempts: number;
  private readonly backoffMs: readonly number[];
  private readonly ttlMs: number;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;

  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimerDueMs: number | null = null;
  private timerSweepInFlight = false;
  private rescheduleRequested = false;
  private disposed = false;

  constructor(options: CallbackDeliveryChannelOptions) {
    this.memoryStore = options.memoryStore;
    this.adapter = options.adapter;
    this.getPaseo = options.getPaseo;
    this.buildPrLinkReminder = options.buildPrLinkReminder;
    this.recordFailureAudit = options.recordFailureAudit;
    this.onPermanentOrExhaustedFailure = options.onPermanentOrExhaustedFailure;
    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.maxAttempts = options.maxAttempts ?? MAX_CALLBACK_DELIVERY_ATTEMPTS;
    this.backoffMs = options.backoffMs ?? CALLBACK_RETRY_BACKOFF_MS;
    this.ttlMs = options.ttlMs ?? CALLBACK_DELIVERY_TTL_MS;
    this.minDelayMs = Math.max(0, options.minDelayMs ?? MIN_CALLBACK_RETRY_TIMER_DELAY_MS);
    this.maxDelayMs = Math.max(
      this.minDelayMs,
      options.maxDelayMs ?? MAX_CALLBACK_RETRY_TIMER_DELAY_MS,
    );
  }

  /**
   * Sends a message directly through the underlying adapter without modifying
   * `bot_delegations` callback state (used for non-terminal milestone updates).
   */
  sendDirect(request: CallbackDeliverySendRequest): Promise<CallbackSendResult> {
    return this.adapter.send(request);
  }

  /**
   * Scans persisted undelivered terminal delegations in SQLite and arms the
   * independent backoff timer to the earliest eligible `callback_next_retry_at`.
   */
  start(paseo?: PaseoApi | null): number | null {
    if (this.disposed) {
      return null;
    }
    return this.scheduleNextRetry(paseo);
  }

  /**
   * Recomputes the earliest eligible retry timestamp from SQLite and resets
   * the single independent `setTimeout` accordingly.
   */
  scheduleNextRetry(paseo?: PaseoApi | null): number | null {
    if (this.disposed) {
      this.clearRetryTimer();
      return null;
    }
    const effectivePaseo = paseo ?? this.getPaseo?.();
    if (!this.adapter.isAvailable(effectivePaseo)) {
      this.clearRetryTimer();
      return null;
    }
    const candidates = this.listEligibleCandidates();
    if (candidates.length === 0) {
      this.clearRetryTimer();
      return null;
    }
    let earliestDueMs = Number.POSITIVE_INFINITY;
    for (const del of candidates) {
      const dueMs = resolveCandidateNextRetryMs(del, this.backoffMs);
      if (dueMs < earliestDueMs) {
        earliestDueMs = dueMs;
      }
    }
    if (!Number.isFinite(earliestDueMs)) {
      this.clearRetryTimer();
      return null;
    }
    const nowMs = this.now();
    const rawDelayMs = earliestDueMs - nowMs;
    const clampedDelayMs = Math.min(this.maxDelayMs, Math.max(this.minDelayMs, rawDelayMs));
    const targetFireMs = nowMs + clampedDelayMs;

    if (this.retryTimer !== null && this.retryTimerDueMs === targetFireMs) {
      return clampedDelayMs;
    }

    this.clearRetryTimer();
    this.retryTimerDueMs = targetFireMs;
    const handle = this.timers.setTimeout(() => {
      if (this.disposed) {
        return;
      }
      this.retryTimer = null;
      this.retryTimerDueMs = null;
      if (this.timerSweepInFlight) {
        this.rescheduleRequested = true;
        return;
      }
      void this.runTimerSweep();
    }, clampedDelayMs);
    if (
      handle &&
      typeof handle === "object" &&
      "unref" in handle &&
      typeof (handle as { unref?: unknown }).unref === "function"
    ) {
      (handle as { unref: () => void }).unref();
    }
    this.retryTimer = handle;
    return clampedDelayMs;
  }

  private async runTimerSweep(): Promise<void> {
    if (this.disposed || this.timerSweepInFlight) {
      return;
    }
    this.timerSweepInFlight = true;
    try {
      await this.retryPending(this.getPaseo?.(), this.now());
    } catch (err) {
      console.warn("[TeamCollab] Delegation callback retry timer failed:", err);
    } finally {
      this.timerSweepInFlight = false;
      const shouldReschedule = this.rescheduleRequested;
      this.rescheduleRequested = false;
      if (!this.disposed && (shouldReschedule || this.retryTimer === null)) {
        this.scheduleNextRetry();
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.retryTimerDueMs = null;
    }
  }

  private listEligibleCandidates(): BotDelegationRecord[] {
    const raw = this.memoryStore.listUndeliveredTerminalDelegations({
      maxAttempts: this.maxAttempts,
      limit: 100,
    });
    return raw.filter((del) => {
      if (del.delegationId.startsWith("del_pg_")) {
        return false;
      }
      if (isDelegationPermanentCallbackFailure(del)) {
        return false;
      }
      return (del.callbackAttempts ?? 0) < this.maxAttempts;
    });
  }

  async deliverTerminalCallback(
    params: DeliverTerminalCallbackParams,
  ): Promise<{ claimed: boolean; delivered: boolean }> {
    const { record, status, verdict, resultSummary, nowIso, paseo, visited, prLinkReminder } =
      params;
    // Claim atomically in SQLite (v16 discrete columns; no in-memory Set or lease column)
    // before any await. A crash between claim and send keeps callback_delivered = 1
    // (at-most-once across restarts); in-process send failures and pre-send exceptions
    // release for retry below, while post-send errors never release the claim.
    if (!this.memoryStore.deliveryGate.claimDelegationDelivery(record.delegationId, nowIso)) {
      return { claimed: false, delivered: false };
    }
    let latest = record;
    let nextAttempts = (record.callbackAttempts ?? 0) + 1;
    let sendCompletedOk = false;
    let sendRes: CallbackSendResult;
    try {
      latest = this.memoryStore.getDelegation(record.delegationId) ?? record;
      const parsedNowMs = Date.parse(nowIso);
      if (isCallbackExpiredByTtl(latest.completedAt, latest.createdAt, parsedNowMs, this.ttlMs)) {
        await this.handleDeliveryFailure({
          latest,
          nextAttempts: latest.callbackAttempts ?? 0,
          retryability: "permanent",
          errorReason: CALLBACK_EXPIRED_TTL_ERROR,
          nowIso,
          paseo,
          visited,
          phaseLabel: "expired past callback TTL; stopping retries",
        });
        return { claimed: true, delivered: false };
      }
      if (this.disposed) {
        this.memoryStore.deliveryGate.releaseDelegationDeliveryForRetry(latest.delegationId, {
          attempts: latest.callbackAttempts ?? 0,
          lastError: "Channel disposing; deferred for reload recovery",
          retryability: "retryable",
          nextRetryAt: nowIso,
          updatedAt: nowIso,
        });
        return { claimed: true, delivered: false };
      }
      nextAttempts = (latest.callbackAttempts ?? 0) + 1;
      let effectivePrReminder: string | null = null;
      if (prLinkReminder !== undefined) {
        effectivePrReminder = prLinkReminder;
      } else if (status === "completed" && this.buildPrLinkReminder) {
        effectivePrReminder = this.buildPrLinkReminder({
          delegation: latest,
          resultSummary,
        });
      }
      const text = buildDelegationCallbackMessage(
        latest,
        status,
        verdict,
        resultSummary,
        effectivePrReminder,
      );
      sendRes = await this.adapter.send({
        callerAgentId: latest.callerAgentId,
        callerBotId: latest.callerBotId ?? null,
        delegationId: latest.delegationId,
        text,
        paseo,
      });
      if (sendRes.ok) {
        sendCompletedOk = true;
      }
    } catch (err) {
      if (sendCompletedOk) {
        console.error(
          `[TeamCollab] Delegation callback failed after send succeeded (delegationId=${latest.delegationId}); keeping claim to avoid duplicate delivery:`,
          err,
        );
        return { claimed: true, delivered: true };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const errorReason = (errMsg || "Pre-send callback preparation error").slice(0, 500);
      await this.handleDeliveryFailure({
        latest,
        nextAttempts,
        retryability: "retryable",
        errorReason,
        nowIso,
        paseo,
        visited,
        phaseLabel: "pre-send failed; releasing claim for retry",
      });
      return { claimed: true, delivered: false };
    }

    if (sendRes.ok) {
      try {
        this.memoryStore.deliveryGate.recordDelegationDeliverySuccess(latest.delegationId, {
          attempts: nextAttempts,
          deliveredAt: nowIso,
          updatedAt: nowIso,
        });
      } catch (err) {
        console.error(
          `[TeamCollab] Failed to record delegation callback success after send succeeded (delegationId=${latest.delegationId}); keeping claim to avoid duplicate delivery:`,
          err,
        );
      }
      if (this.retryTimer !== null) {
        this.scheduleNextRetry(paseo);
      }
      return { claimed: true, delivered: true };
    }

    const errorReason = sendRes.reason.slice(0, 500);
    await this.handleDeliveryFailure({
      latest,
      nextAttempts,
      retryability: sendRes.retryability,
      errorReason,
      nowIso,
      paseo,
      visited,
      phaseLabel: "delivery failed",
    });
    return { claimed: true, delivered: false };
  }

  private async handleDeliveryFailure(params: {
    latest: BotDelegationRecord;
    nextAttempts: number;
    retryability: CallbackRetryability;
    errorReason: string;
    nowIso: string;
    paseo: PaseoApi | null | undefined;
    visited?: Set<string>;
    phaseLabel: string;
  }): Promise<void> {
    const { latest, nextAttempts, retryability, errorReason, nowIso, paseo, visited, phaseLabel } =
      params;
    const isRetryable = retryability === "retryable";
    const willRetry = isRetryable && nextAttempts < this.maxAttempts;
    const persistedRetryability: CallbackRetryability = willRetry ? "retryable" : "permanent";
    const parsedNowMs = Date.parse(nowIso);
    let nextRetryAt: string | null = null;
    if (willRetry) {
      nextRetryAt = this.disposed
        ? nowIso
        : computeNextRetryAtIso(nextAttempts, parsedNowMs, this.maxAttempts, this.backoffMs);
    }

    // Release SQLite claim lock first so audit/hook exceptions never trap callback_delivered = 1.
    this.memoryStore.deliveryGate.releaseDelegationDeliveryForRetry(latest.delegationId, {
      attempts: nextAttempts,
      lastError: errorReason,
      retryability: persistedRetryability,
      nextRetryAt,
      updatedAt: nowIso,
    });

    console.warn(
      `[TeamCollab] Delegation callback ${phaseLabel} (delegationId=${latest.delegationId}, callerAgentId=${latest.callerAgentId}, botId=${latest.botId}, attempt=${nextAttempts}/${this.maxAttempts}, retryable=${willRetry}): ${errorReason}`,
    );
    try {
      this.recordFailureAudit?.({
        delegation: latest,
        attempt: nextAttempts,
        maxAttempts: this.maxAttempts,
        retryability: persistedRetryability,
        reason: errorReason,
      });
    } catch (err) {
      console.warn(
        `[TeamCollab] Delegation callback recordFailureAudit hook threw (delegationId=${latest.delegationId}):`,
        err,
      );
    }

    if (willRetry) {
      this.scheduleNextRetry(paseo);
    } else {
      if (this.retryTimer !== null) {
        this.scheduleNextRetry(paseo);
      }
      if (latest.callerBotId && this.onPermanentOrExhaustedFailure) {
        try {
          await this.onPermanentOrExhaustedFailure({
            delegation: latest,
            reason: errorReason,
            nowIso,
            paseo,
            visited,
          });
        } catch (err) {
          console.warn(
            `[TeamCollab] Delegation callback onPermanentOrExhaustedFailure hook threw (delegationId=${latest.delegationId}):`,
            err,
          );
        }
      }
    }
  }

  /**
   * Executes one due pass over persisted undelivered terminal delegations.
   * Respects `callback_next_retry_at` (with `updated_at` + backoff fallback for
   * legacy rows) and re-arms the independent timer for any remaining retries.
   */
  async retryPending(
    paseo: PaseoApi | null | undefined = this.getPaseo?.(),
    nowMs: number = this.now(),
  ): Promise<{ retried: number; delivered: number }> {
    if (this.disposed || !this.adapter.isAvailable(paseo)) {
      return { retried: 0, delivered: 0 };
    }
    const candidates = this.listEligibleCandidates();
    let retried = 0;
    let delivered = 0;
    const nowIso = new Date(nowMs).toISOString();
    for (const del of candidates) {
      if (this.disposed) {
        break;
      }
      const dueMs = resolveCandidateNextRetryMs(del, this.backoffMs);
      if (dueMs > nowMs) {
        continue;
      }
      try {
        const res = await this.deliverTerminalCallback({
          record: del,
          status: del.status,
          verdict: del.verdict ?? null,
          resultSummary: del.resultSummary,
          nowIso,
          paseo,
        });
        if (res.claimed) {
          retried += 1;
        }
        if (res.delivered) {
          delivered += 1;
        }
      } catch (err) {
        console.warn(
          `[TeamCollab] Unexpected error retrying delegation callback (delegationId=${del.delegationId}):`,
          err,
        );
      }
    }
    if (!this.disposed && !this.timerSweepInFlight) {
      this.scheduleNextRetry(paseo);
    }
    return { retried, delivered };
  }

  dispose(): void {
    this.disposed = true;
    this.rescheduleRequested = false;
    this.clearRetryTimer();
  }
}

export interface DispatchCallbackFailureEvent {
  dispatch: BotDispatchRecord;
  callbackThreadId: string | null;
  attempt: number;
  maxAttempts: number;
  retryability: CallbackRetryability;
  reason: string;
  nowIso: string;
}

export interface DispatchCallbackBuildResultOk {
  ok: true;
  callbackThreadId: string;
  text: string;
}

export interface DispatchCallbackBuildResultError {
  ok: false;
  reason: string;
  retryability: CallbackRetryability;
  missingThread?: boolean;
}

export type DispatchCallbackBuildResult =
  | DispatchCallbackBuildResultOk
  | DispatchCallbackBuildResultError;

export interface DispatchCallbackDeliveryChannelOptions {
  memoryStore: BotMemoryStore;
  isAvailable: (paseo?: PaseoApi | null) => boolean;
  buildMessage: (params: {
    dispatch: BotDispatchRecord;
    textOverride?: string | null;
    nowMs: number;
  }) => DispatchCallbackBuildResult;
  send: (params: {
    dispatch: BotDispatchRecord;
    text: string;
    callbackThreadId: string;
    paseo: PaseoApi | null | undefined;
    nowIso: string;
  }) => Promise<CallbackSendResult>;
  onQueued?: (threadId: string, dispatchId: string, nowIso: string) => void;
  onCleared?: (threadId: string, dispatchId: string) => void;
  onDelivered?: (params: {
    dispatch: BotDispatchRecord;
    callbackThreadId: string;
    nowIso: string;
  }) => void;
  onAttemptFailed?: (event: DispatchCallbackFailureEvent) => void;
  onMissingThread?: (params: {
    dispatch: BotDispatchRecord;
    reason: string;
    nowIso: string;
  }) => Promise<void> | void;
  onPermanentOrExhaustedFailure?: (params: {
    dispatch: BotDispatchRecord;
    callbackThreadId: string | null;
    reason: string;
    nowIso: string;
    paseo: PaseoApi | null | undefined;
  }) => Promise<void> | void;
  getPaseo?: () => PaseoApi | null | undefined;
  isRetryDisabled?: () => boolean;
  now?: () => number;
  timers?: CallbackTimerAdapter;
  maxAttempts?: number;
  reloadInitialDelayMs?: number;
  backoffMs?: readonly number[];
  ttlMs?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
}

export interface DeliverDispatchCallbackParams {
  dispatch: BotDispatchRecord;
  nowIso: string;
  paseo: PaseoApi | null | undefined;
  textOverride?: string | null;
}

/**
 * Persistent callback delivery and hot-reload recovery channel for `bot_dispatches`
 * (`notify_on_complete = 1`). Shares retry backoff, TTL expiry, transient transport
 * classification, and graceful `dispose()` deferral with `CallbackDeliveryChannel`.
 */
export class DispatchCallbackDeliveryChannel {
  private readonly memoryStore: BotMemoryStore;
  private readonly isAvailableFn: (paseo?: PaseoApi | null) => boolean;
  private readonly buildMessage: DispatchCallbackDeliveryChannelOptions["buildMessage"];
  private readonly sendFn: DispatchCallbackDeliveryChannelOptions["send"];
  private readonly onQueued?: DispatchCallbackDeliveryChannelOptions["onQueued"];
  private readonly onCleared?: DispatchCallbackDeliveryChannelOptions["onCleared"];
  private readonly onDelivered?: DispatchCallbackDeliveryChannelOptions["onDelivered"];
  private readonly onAttemptFailed?: DispatchCallbackDeliveryChannelOptions["onAttemptFailed"];
  private readonly onMissingThread?: DispatchCallbackDeliveryChannelOptions["onMissingThread"];
  private readonly onPermanentOrExhaustedFailure?: DispatchCallbackDeliveryChannelOptions["onPermanentOrExhaustedFailure"];
  private readonly getPaseo?: () => PaseoApi | null | undefined;
  private readonly isRetryDisabled: () => boolean;
  private readonly now: () => number;
  private readonly timers: CallbackTimerAdapter;
  private readonly maxAttempts: number;
  private readonly reloadInitialDelayMs: number;
  private readonly backoffMs: readonly number[];
  private readonly ttlMs: number;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;

  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimerDueMs: number | null = null;
  private timerSweepInFlight = false;
  private rescheduleRequested = false;
  private reloadCatchupDueMs: number | null = null;
  private disposed = false;

  constructor(options: DispatchCallbackDeliveryChannelOptions) {
    this.memoryStore = options.memoryStore;
    this.isAvailableFn = options.isAvailable;
    this.buildMessage = options.buildMessage;
    this.sendFn = options.send;
    this.onQueued = options.onQueued;
    this.onCleared = options.onCleared;
    this.onDelivered = options.onDelivered;
    this.onAttemptFailed = options.onAttemptFailed;
    this.onMissingThread = options.onMissingThread;
    this.onPermanentOrExhaustedFailure = options.onPermanentOrExhaustedFailure;
    this.getPaseo = options.getPaseo;
    this.isRetryDisabled =
      options.isRetryDisabled ?? (() => process.env[DISABLE_DISPATCH_CALLBACK_RETRY_ENV] === "1");
    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.maxAttempts = options.maxAttempts ?? MAX_CALLBACK_DELIVERY_ATTEMPTS;
    this.reloadInitialDelayMs = Math.max(
      0,
      options.reloadInitialDelayMs ?? DISPATCH_CALLBACK_RELOAD_INITIAL_DELAY_MS,
    );
    this.backoffMs = options.backoffMs ?? CALLBACK_RETRY_BACKOFF_MS;
    this.ttlMs = options.ttlMs ?? CALLBACK_DELIVERY_TTL_MS;
    this.minDelayMs = Math.max(0, options.minDelayMs ?? MIN_CALLBACK_RETRY_TIMER_DELAY_MS);
    this.maxDelayMs = Math.max(
      this.minDelayMs,
      options.maxDelayMs ?? MAX_CALLBACK_RETRY_TIMER_DELAY_MS,
    );
  }

  start(paseo?: PaseoApi | null): number | null {
    if (this.disposed) {
      return null;
    }
    if (this.isRetryDisabled()) {
      console.warn(
        `[TeamCollab] Dispatch callback retry disabled via ${DISABLE_DISPATCH_CALLBACK_RETRY_ENV}=1; leaving pending callbacks persisted.`,
      );
      this.clearRetryTimer();
      return null;
    }
    if (this.reloadCatchupDueMs === null) {
      this.reloadCatchupDueMs = this.now() + this.reloadInitialDelayMs;
    }
    return this.scheduleNextRetry(paseo);
  }

  scheduleNextRetry(paseo?: PaseoApi | null): number | null {
    if (this.disposed) {
      this.clearRetryTimer();
      return null;
    }
    if (this.isRetryDisabled()) {
      this.clearRetryTimer();
      return null;
    }
    const effectivePaseo = paseo ?? this.getPaseo?.();
    if (!this.isAvailableFn(effectivePaseo)) {
      this.clearRetryTimer();
      return null;
    }
    const candidates = this.listEligibleCandidates();
    if (candidates.length === 0) {
      this.reloadCatchupDueMs = null;
      this.clearRetryTimer();
      return null;
    }
    let earliestDueMs = Number.POSITIVE_INFINITY;
    for (const dsp of candidates) {
      const dueMs = resolveCandidateNextRetryMs(dsp, this.backoffMs);
      if (dueMs < earliestDueMs) {
        earliestDueMs = dueMs;
      }
    }
    if (!Number.isFinite(earliestDueMs)) {
      this.reloadCatchupDueMs = null;
      this.clearRetryTimer();
      return null;
    }
    const nowMs = this.now();
    const effectiveDueMs =
      this.reloadCatchupDueMs !== null
        ? Math.min(earliestDueMs, this.reloadCatchupDueMs)
        : earliestDueMs;
    const rawDelayMs = effectiveDueMs - nowMs;
    const clampedDelayMs = Math.min(this.maxDelayMs, Math.max(this.minDelayMs, rawDelayMs));
    const targetFireMs = nowMs + clampedDelayMs;

    if (this.retryTimer !== null && this.retryTimerDueMs === targetFireMs) {
      return clampedDelayMs;
    }

    this.clearRetryTimer();
    this.retryTimerDueMs = targetFireMs;
    const handle = this.timers.setTimeout(() => {
      if (this.disposed) {
        return;
      }
      this.retryTimer = null;
      this.retryTimerDueMs = null;
      if (this.timerSweepInFlight) {
        this.rescheduleRequested = true;
        return;
      }
      void this.runTimerSweep();
    }, clampedDelayMs);
    if (
      handle &&
      typeof handle === "object" &&
      "unref" in handle &&
      typeof (handle as { unref?: unknown }).unref === "function"
    ) {
      (handle as { unref: () => void }).unref();
    }
    this.retryTimer = handle;
    return clampedDelayMs;
  }

  private async runTimerSweep(): Promise<void> {
    if (this.disposed || this.timerSweepInFlight) {
      return;
    }
    const ignoreBackoff = this.reloadCatchupDueMs !== null;
    this.reloadCatchupDueMs = null;
    this.timerSweepInFlight = true;
    try {
      await this.retryPending(this.getPaseo?.(), this.now(), { ignoreBackoff });
    } catch (err) {
      console.warn("[TeamCollab] Dispatch callback retry timer failed:", err);
    } finally {
      this.timerSweepInFlight = false;
      const shouldReschedule = this.rescheduleRequested;
      this.rescheduleRequested = false;
      if (!this.disposed && (shouldReschedule || this.retryTimer === null)) {
        this.scheduleNextRetry();
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.retryTimerDueMs = null;
    }
  }

  private listEligibleCandidates(): BotDispatchRecord[] {
    return this.memoryStore.listUndeliveredTerminalDispatches({
      maxAttempts: this.maxAttempts,
      limit: 100,
    });
  }

  async deliverTerminalCallback(
    params: DeliverDispatchCallbackParams,
  ): Promise<{ claimed: boolean; delivered: boolean }> {
    const { dispatch, nowIso, paseo, textOverride } = params;
    if (!dispatch.notifyOnComplete) {
      return { claimed: false, delivered: false };
    }
    if (!this.memoryStore.deliveryGate.claimBotDispatchDelivery(dispatch.dispatchId, nowIso)) {
      return { claimed: false, delivered: false };
    }

    let latest = this.memoryStore.getBotDispatch(dispatch.dispatchId) ?? dispatch;
    const parsedNowMs = Date.parse(nowIso);
    if (isCallbackExpiredByTtl(latest.completedAt, latest.createdAt, parsedNowMs, this.ttlMs)) {
      await this.handleDeliveryFailure({
        latest,
        callbackThreadId: latest.sourceThreadId,
        nextAttempts: latest.callbackAttempts ?? 0,
        retryability: "permanent",
        errorReason: CALLBACK_EXPIRED_TTL_ERROR,
        nowIso,
        paseo,
        phaseLabel: "expired past callback TTL; stopping retries",
      });
      return { claimed: true, delivered: false };
    }

    if (this.disposed) {
      this.memoryStore.deliveryGate.releaseBotDispatchDeliveryForRetry(latest.dispatchId, {
        attempts: latest.callbackAttempts ?? 0,
        lastError: "Channel disposing; deferred for reload recovery",
        retryability: "retryable",
        nextRetryAt: nowIso,
        updatedAt: nowIso,
      });
      return { claimed: true, delivered: false };
    }

    let callbackThreadId: string | null = latest.sourceThreadId;
    let nextAttempts = (latest.callbackAttempts ?? 0) + 1;
    let sendCompletedOk = false;
    let queuedNotified = false;
    let sendRes: CallbackSendResult;

    try {
      const built = this.buildMessage({
        dispatch: latest,
        textOverride,
        nowMs: Number.isFinite(parsedNowMs) ? parsedNowMs : this.now(),
      });
      if (!built.ok) {
        if (built.missingThread) {
          await this.onMissingThread?.({
            dispatch: latest,
            reason: built.reason,
            nowIso,
          });
        }
        await this.handleDeliveryFailure({
          latest,
          callbackThreadId,
          nextAttempts: built.retryability === "permanent" ? nextAttempts : latest.callbackAttempts,
          retryability: built.retryability,
          errorReason: built.reason.slice(0, 500),
          nowIso,
          paseo,
          phaseLabel:
            built.retryability === "permanent"
              ? "permanently blocked before send"
              : "deferred before send",
        });
        return { claimed: true, delivered: false };
      }

      callbackThreadId = built.callbackThreadId;
      if (!this.isAvailableFn(paseo)) {
        await this.handleDeliveryFailure({
          latest,
          callbackThreadId,
          nextAttempts,
          retryability: "retryable",
          errorReason: "Paseo agents API unavailable",
          nowIso,
          paseo,
          phaseLabel: "host unavailable; releasing claim for retry",
        });
        return { claimed: true, delivered: false };
      }

      this.onQueued?.(callbackThreadId, latest.dispatchId, nowIso);
      queuedNotified = true;
      sendRes = await this.sendFn({
        dispatch: latest,
        text: built.text,
        callbackThreadId,
        paseo,
        nowIso,
      });
      if (sendRes.ok) {
        sendCompletedOk = true;
      }
    } catch (err) {
      if (sendCompletedOk) {
        console.error(
          `[TeamCollab] Dispatch callback failed after send succeeded (dispatchId=${latest.dispatchId}); keeping claim to avoid duplicate delivery:`,
          err,
        );
        return { claimed: true, delivered: true };
      }
      if (queuedNotified && callbackThreadId) {
        this.onCleared?.(callbackThreadId, latest.dispatchId);
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const errorReason = (errMsg || "Pre-send dispatch callback error").slice(0, 500);
      await this.handleDeliveryFailure({
        latest,
        callbackThreadId,
        nextAttempts,
        retryability: "retryable",
        errorReason,
        nowIso,
        paseo,
        phaseLabel: "pre-send failed; releasing claim for retry",
      });
      return { claimed: true, delivered: false };
    }

    if (sendRes.ok) {
      try {
        this.memoryStore.deliveryGate.recordBotDispatchDeliverySuccess(latest.dispatchId, {
          attempts: nextAttempts,
          deliveredAt: nowIso,
          updatedAt: nowIso,
        });
      } catch (err) {
        console.error(
          `[TeamCollab] Failed to record dispatch callback success after send succeeded (dispatchId=${latest.dispatchId}); keeping claim to avoid duplicate delivery:`,
          err,
        );
      }
      this.onDelivered?.({
        dispatch: latest,
        callbackThreadId,
        nowIso,
      });
      if (this.retryTimer !== null) {
        this.scheduleNextRetry(paseo);
      }
      return { claimed: true, delivered: true };
    }

    if (queuedNotified && callbackThreadId) {
      this.onCleared?.(callbackThreadId, latest.dispatchId);
    }
    await this.handleDeliveryFailure({
      latest,
      callbackThreadId,
      nextAttempts,
      retryability: sendRes.retryability,
      errorReason: sendRes.reason.slice(0, 500),
      nowIso,
      paseo,
      phaseLabel: "delivery failed",
    });
    return { claimed: true, delivered: false };
  }

  private async handleDeliveryFailure(params: {
    latest: BotDispatchRecord;
    callbackThreadId: string | null;
    nextAttempts: number;
    retryability: CallbackRetryability;
    errorReason: string;
    nowIso: string;
    paseo: PaseoApi | null | undefined;
    phaseLabel: string;
  }): Promise<void> {
    const {
      latest,
      callbackThreadId,
      nextAttempts,
      retryability,
      errorReason,
      nowIso,
      paseo,
      phaseLabel,
    } = params;
    const isRetryable = retryability === "retryable";
    const willRetry = isRetryable && nextAttempts < this.maxAttempts;
    const persistedRetryability: CallbackRetryability = willRetry ? "retryable" : "permanent";
    const parsedNowMs = Date.parse(nowIso);
    let nextRetryAt: string | null = null;
    if (willRetry) {
      nextRetryAt = this.disposed
        ? nowIso
        : computeNextRetryAtIso(nextAttempts, parsedNowMs, this.maxAttempts, this.backoffMs);
    }

    // Release SQLite claim lock first so hook exceptions never trap callback_delivered = 1.
    this.memoryStore.deliveryGate.releaseBotDispatchDeliveryForRetry(latest.dispatchId, {
      attempts: nextAttempts,
      lastError: errorReason,
      retryability: persistedRetryability,
      nextRetryAt,
      updatedAt: nowIso,
    });

    console.warn(
      `[TeamCollab] Dispatch callback ${phaseLabel} (dispatchId=${latest.dispatchId}, targetAgentId=${latest.targetAgentId}, botId=${latest.sourceBotId}, attempt=${nextAttempts}/${this.maxAttempts}, retryable=${willRetry}): ${errorReason}`,
    );
    try {
      this.onAttemptFailed?.({
        dispatch: latest,
        callbackThreadId,
        attempt: nextAttempts,
        maxAttempts: this.maxAttempts,
        retryability: persistedRetryability,
        reason: errorReason,
        nowIso,
      });
    } catch (err) {
      console.warn(
        `[TeamCollab] Dispatch callback onAttemptFailed hook threw (dispatchId=${latest.dispatchId}):`,
        err,
      );
    }

    if (willRetry) {
      if (!this.disposed && !this.isRetryDisabled()) {
        this.scheduleNextRetry(paseo);
      } else if (this.isRetryDisabled()) {
        console.warn(
          `[TeamCollab] Dispatch callback retry skipped due to ${DISABLE_DISPATCH_CALLBACK_RETRY_ENV}=1 (dispatchId=${latest.dispatchId}).`,
        );
      }
      return;
    }

    if (this.retryTimer !== null) {
      this.scheduleNextRetry(paseo);
    }
    if (this.onPermanentOrExhaustedFailure) {
      try {
        await this.onPermanentOrExhaustedFailure({
          dispatch: latest,
          callbackThreadId,
          reason: errorReason,
          nowIso,
          paseo,
        });
      } catch (err) {
        console.warn(
          `[TeamCollab] Dispatch callback onPermanentOrExhaustedFailure hook threw (dispatchId=${latest.dispatchId}):`,
          err,
        );
      }
    }
  }

  async retryPending(
    paseo: PaseoApi | null | undefined = this.getPaseo?.(),
    nowMs: number = this.now(),
    options?: { ignoreBackoff?: boolean },
  ): Promise<{ retried: number; delivered: number }> {
    if (this.disposed) {
      return { retried: 0, delivered: 0 };
    }
    if (this.isRetryDisabled()) {
      console.warn(
        `[TeamCollab] Dispatch callback retry disabled via ${DISABLE_DISPATCH_CALLBACK_RETRY_ENV}=1; skipping retry pass.`,
      );
      return { retried: 0, delivered: 0 };
    }
    if (!this.isAvailableFn(paseo)) {
      return { retried: 0, delivered: 0 };
    }
    const candidates = this.listEligibleCandidates();
    let retried = 0;
    let delivered = 0;
    const nowIso = new Date(nowMs).toISOString();
    for (const dsp of candidates) {
      if (this.disposed || this.isRetryDisabled()) {
        break;
      }
      if (!options?.ignoreBackoff) {
        const dueMs = resolveCandidateNextRetryMs(dsp, this.backoffMs);
        if (dueMs > nowMs) {
          continue;
        }
      }
      try {
        const res = await this.deliverTerminalCallback({
          dispatch: dsp,
          nowIso,
          paseo,
        });
        if (res.claimed) {
          retried += 1;
        }
        if (res.delivered) {
          delivered += 1;
        }
      } catch (err) {
        console.warn(
          `[TeamCollab] Unexpected error retrying dispatch callback (dispatchId=${dsp.dispatchId}):`,
          err,
        );
      }
    }
    if (!this.disposed && !this.timerSweepInFlight) {
      this.scheduleNextRetry(paseo);
    }
    return { retried, delivered };
  }

  dispose(): void {
    this.disposed = true;
    this.reloadCatchupDueMs = null;
    this.rescheduleRequested = false;
    this.clearRetryTimer();
  }
}
