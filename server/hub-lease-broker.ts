import crypto from "node:crypto";
import { z } from "zod";
import { normalizeHubBaseUrl, type BotHubBinding } from "../shared/bots.js";
import { extractSafeErrorCode } from "./hub-baseline-client.js";
import {
  loadHubCredentials,
  type HubCredentials,
  type HubCredentialsLoadResult,
} from "./hub-credentials.js";

export const DEFAULT_LEASE_TTL_SEC = 900;
export const DEFAULT_LEASE_MAX_COST_USD = 5;
export const DEFAULT_POST_TIMEOUT_MS = 5_000;
export const DEFAULT_POLL_WAIT_SEC = 25;
export const DEFAULT_MAX_POLL_ATTEMPTS = 24;
export const DEFAULT_REVOKE_TIMEOUT_MS = 5_000;
export const DEFAULT_POLL_RETRY_DELAY_MS = 1_000;
export const DEFAULT_OFFLINE_BACKOFF_MS = 30_000;
export const MAX_STATUS_SUMMARY_ENTRIES = 500;

const MIN_TTL_SEC = 1;
const MAX_TTL_SEC = 3_600;
const MAX_COST_USD = 1_000;
const MAX_REFRESH_BUFFER_MS = 60_000;
const MAX_ID_LENGTH = 128;
const MAX_ERROR_MESSAGE_LENGTH = 200;
const FORBIDDEN_SCOPE = "hub_control";

const EPHEMERAL_KEYS_BASE_PATH = "/api/agent-hub/env-daemon/team-bots/ephemeral-keys";

const HubEphemeralKeyIssuedResponseSchema = z.object({
  status: z.literal("issued"),
  lease_id: z.string().trim().min(1),
  approval_id: z.string().trim().min(1).nullable().optional(),
  ephemeral_token: z.string().trim().min(1).nullable().optional(),
  expires_at: z.string().trim().min(1),
  granted_scopes: z.array(z.string()).default([]),
  idempotent_replay: z.boolean().optional(),
  token_delivered: z.boolean().optional(),
});

const HubEphemeralKeyPendingResponseSchema = z.object({
  status: z.literal("approval_pending"),
  approval_id: z.string().trim().min(1),
  lease_id: z.string().trim().min(1).nullable().optional(),
  expires_at: z.string().trim().min(1),
  provider: z.string().trim().min(1).default("builtin_web"),
});

const HubEphemeralKeyPollResponseSchema = z.discriminatedUnion("status", [
  HubEphemeralKeyIssuedResponseSchema,
  z.object({
    status: z.literal("approval_pending"),
    approval_id: z.string().trim().min(1).optional(),
    lease_id: z.string().trim().min(1).nullable().optional(),
    expires_at: z.string().trim().min(1).optional(),
    provider: z.string().trim().min(1).optional(),
  }),
  z.object({
    status: z.literal("denied"),
    decided_at: z.string().trim().min(1).nullable().optional(),
    reason: z.string().trim().max(500).nullable().optional(),
  }),
  z.object({
    status: z.literal("expired"),
  }),
  z.object({
    status: z.literal("revoked"),
  }),
]);

export interface HubLeaseRequest {
  hubBinding?: BotHubBinding | null;
  botId: string;
  memberId: string;
  hostId: string;
  scopes: readonly string[];
  ttlSec?: number;
  maxCostUsd?: number;
  purpose: string;
  processChain?: readonly string[];
}

export type HubLeaseResult =
  | { status: "not_needed" }
  | {
      status: "active";
      leaseId: string;
      approvalId?: string;
      expiresAt: string;
      grantedScopes: string[];
      token: string;
    }
  | {
      status: "pending_approval";
      approvalId: string;
      leaseId?: string;
      expiresAt: string;
      provider: string;
    }
  | { status: "standalone"; reason: string }
  | { status: "cluster_mode_required"; code: "CLUSTER_MODE_REQUIRED" }
  | {
      status: "denied" | "expired" | "offline" | "error";
      code?: string;
      message?: string;
    };

export interface HubLeaseStatusSummaryEntry {
  cacheKey: string;
  hubUrl: string;
  envId: number;
  botId: string;
  memberId: string;
  scopes: string[];
  status: Exclude<HubLeaseResult["status"], "not_needed">;
  leaseId?: string;
  approvalId?: string;
  expiresAt?: string;
  provider?: string;
  code?: string;
  updatedAt: string;
}

export interface HubLeaseBrokerOptions {
  fetchImpl?: typeof fetch;
  loadCredentials?: () => HubCredentialsLoadResult;
  now?: () => number;
  postTimeoutMs?: number;
  pollWaitSec?: number;
  pollTimeoutMs?: number;
  pollRetryDelayMs?: number;
  revokeTimeoutMs?: number;
  maxPollAttempts?: number;
  offlineBackoffMs?: number;
}

interface CacheKeyMeta {
  cacheKey: string;
  hubUrl: string;
  envId: number;
  botId: string;
  memberId: string;
  scopes: string[];
}

interface ActiveLeaseRecord extends CacheKeyMeta {
  leaseId: string;
  approvalId?: string;
  token: string;
  expiresAt: string;
  expiresAtMs: number;
  issuedAtMs: number;
  totalTtlMs: number;
  grantedScopes: string[];
}

interface PendingApprovalRecord extends CacheKeyMeta {
  approvalId: string;
  leaseId?: string;
  expiresAt: string;
  expiresAtMs: number;
  provider: string;
}

interface RevokeTarget {
  hubUrl: string;
  envId: number;
  leaseId: string;
}

function buildHubEnvKey(hubUrl: string, envId: number): string {
  return `${hubUrl}|${envId}`;
}

function toActiveLeaseResult(
  record: ActiveLeaseRecord,
): Extract<HubLeaseResult, { status: "active" }> {
  return {
    status: "active",
    leaseId: record.leaseId,
    ...(record.approvalId ? { approvalId: record.approvalId } : {}),
    expiresAt: record.expiresAt,
    grantedScopes: [...record.grantedScopes],
    token: record.token,
  };
}

function isValidPathId(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) {
    return false;
  }
  return (
    !trimmed.includes("/") &&
    !trimmed.includes("\\") &&
    !trimmed.includes("..") &&
    !trimmed.includes("\0")
  );
}

function normalizeScopes(rawScopes: readonly string[]): {
  forbidden: boolean;
  scopes: string[];
} {
  const unique = new Set<string>();
  for (const raw of rawScopes) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.toLowerCase() === FORBIDDEN_SCOPE) {
      return { forbidden: true, scopes: [] };
    }
    unique.add(trimmed);
  }
  return {
    forbidden: false,
    scopes: Array.from(unique).sort((a, b) => a.localeCompare(b)),
  };
}

function sanitizeText(raw: string, secretCredential: string, extraSecret?: string): string {
  let out = raw;
  if (secretCredential) {
    out = out.split(secretCredential).join("[REDACTED]");
  }
  if (extraSecret) {
    out = out.split(extraSecret).join("[REDACTED]");
  }
  out = out
    .replace(/cdah_env_\S*/gi, "[REDACTED]")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/[\r\n]+/g, " ")
    .trim();
  if (out.length > MAX_ERROR_MESSAGE_LENGTH) {
    return out.slice(0, MAX_ERROR_MESSAGE_LENGTH);
  }
  return out;
}

function extractSafeErrorMessage(body: unknown, secretCredential: string): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return undefined;
  }
  const rawError = (body as Record<string, unknown>).error;
  if (typeof rawError !== "string") {
    return undefined;
  }
  const cleaned = sanitizeText(rawError, secretCredential);
  return cleaned.length > 0 ? cleaned : undefined;
}

function clampTtlSec(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_LEASE_TTL_SEC;
  }
  return Math.min(MAX_TTL_SEC, Math.max(MIN_TTL_SEC, Math.trunc(raw)));
}

function clampMaxCostUsd(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_LEASE_MAX_COST_USD;
  }
  return Math.min(MAX_COST_USD, raw);
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function linkAbortSignals(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  signal: AbortSignal;
  isTimedOut: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

/**
 * Pure in-memory ephemeral key lease broker for CoDevAI-Hub Task B APIs.
 * Never persists leases, ephemeral tokens, or env credentials to disk or logs.
 */
export class HubLeaseBroker {
  private readonly fetchImpl: typeof fetch;
  private readonly loadCredentials: () => HubCredentialsLoadResult;
  private readonly now: () => number;
  private readonly postTimeoutMs: number;
  private readonly pollWaitSec: number;
  private readonly pollTimeoutMs: number;
  private readonly pollRetryDelayMs: number;
  private readonly revokeTimeoutMs: number;
  private readonly maxPollAttempts: number;
  private readonly offlineBackoffMs: number;

  private readonly activeLeases = new Map<string, ActiveLeaseRecord>();
  private readonly pendingApprovals = new Map<string, PendingApprovalRecord>();
  private readonly inFlight = new Map<string, Promise<HubLeaseResult>>();
  private readonly inFlightControllers = new Map<string, AbortController>();
  private readonly inFlightBotIds = new Map<string, string>();
  private readonly pollControllers = new Map<string, AbortController>();
  private readonly pollBotIds = new Map<string, string>();
  private readonly lastStatuses = new Map<string, HubLeaseStatusSummaryEntry>();
  private readonly revocationVersionByKey = new Map<string, number>();
  private readonly offlineUntilByHub = new Map<
    string,
    { expiresAtMs: number; code: string; message?: string }
  >();
  private disposed = false;

  constructor(options: HubLeaseBrokerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.loadCredentials = options.loadCredentials ?? loadHubCredentials;
    this.now = options.now ?? (() => Date.now());
    this.postTimeoutMs = Math.max(10, options.postTimeoutMs ?? DEFAULT_POST_TIMEOUT_MS);
    this.pollWaitSec = Math.max(
      0,
      Math.min(25, Math.trunc(options.pollWaitSec ?? DEFAULT_POLL_WAIT_SEC)),
    );
    this.pollTimeoutMs = Math.max(
      10,
      options.pollTimeoutMs ?? Math.max(30_000, this.pollWaitSec * 1_000 + 5_000),
    );
    this.pollRetryDelayMs = Math.max(0, options.pollRetryDelayMs ?? DEFAULT_POLL_RETRY_DELAY_MS);
    this.revokeTimeoutMs = Math.max(10, options.revokeTimeoutMs ?? DEFAULT_REVOKE_TIMEOUT_MS);
    this.maxPollAttempts = Math.max(
      1,
      Math.trunc(options.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS),
    );
    this.offlineBackoffMs = Math.max(0, options.offlineBackoffMs ?? DEFAULT_OFFLINE_BACKOFF_MS);
  }

  static buildCacheKey(
    hubUrl: string,
    envId: number,
    botId: string,
    memberId: string,
    scopes: readonly string[],
  ): string {
    const sorted = Array.from(new Set(scopes.map((s) => s.trim()).filter(Boolean))).sort((a, b) =>
      a.localeCompare(b),
    );
    return `${hubUrl}|${envId}|${botId}|${memberId}|${sorted.join(",")}`;
  }

  async resolveLease(request: HubLeaseRequest): Promise<HubLeaseResult> {
    if (this.disposed) {
      return {
        status: "error",
        code: "BROKER_DISPOSED",
        message: "HubLeaseBroker has been disposed",
      };
    }

    const scopeCheck = normalizeScopes(request.scopes);
    if (scopeCheck.forbidden) {
      return {
        status: "error",
        code: "FORBIDDEN_SCOPE",
        message: "Scope 'hub_control' is forbidden",
      };
    }
    if (scopeCheck.scopes.length === 0) {
      return { status: "not_needed" };
    }

    const binding = request.hubBinding;
    if (!binding || binding.state !== "attached") {
      return { status: "not_needed" };
    }

    const bindingHubUrl = normalizeHubBaseUrl(binding.hubUrl);
    if (!bindingHubUrl) {
      return {
        status: "error",
        code: "INVALID_HUB_URL",
        message: "Invalid Hub binding URL",
      };
    }

    const credResult = this.loadCredentials();
    if (!credResult.ok) {
      return {
        status: "standalone",
        reason: credResult.reason,
      };
    }

    const credHubUrl = normalizeHubBaseUrl(credResult.hub.hubUrl);
    if (!credHubUrl || bindingHubUrl !== credHubUrl) {
      return {
        status: "error",
        code: "HUB_URL_MISMATCH",
        message: "Bot hubBinding.hubUrl does not match host Hub credentials",
      };
    }
    if (binding.envId !== credResult.hub.envId) {
      return {
        status: "error",
        code: "HUB_ENV_MISMATCH",
        message: "Bot hubBinding.envId does not match host Hub credentials",
      };
    }

    const botId = request.botId.trim();
    const memberId = request.memberId.trim();
    const hostId = request.hostId.trim();
    if (!botId || !memberId || !hostId) {
      return {
        status: "error",
        code: "INVALID_REQUEST",
        message: "botId, memberId, and hostId are required",
      };
    }

    const cacheKey = HubLeaseBroker.buildCacheKey(
      credHubUrl,
      credResult.hub.envId,
      botId,
      memberId,
      scopeCheck.scopes,
    );
    const meta: CacheKeyMeta = {
      cacheKey,
      hubUrl: credHubUrl,
      envId: credResult.hub.envId,
      botId,
      memberId,
      scopes: scopeCheck.scopes,
    };

    const nowMs = this.now();
    let supersededLeaseId: string | undefined;
    let stillValidActive: ActiveLeaseRecord | null = null;
    const existingActive = this.activeLeases.get(cacheKey);
    if (existingActive) {
      const remainingMs = existingActive.expiresAtMs - nowMs;
      const refreshThresholdMs = Math.min(
        MAX_REFRESH_BUFFER_MS,
        Math.floor(existingActive.totalTtlMs * 0.2),
      );
      if (remainingMs > refreshThresholdMs) {
        return toActiveLeaseResult(existingActive);
      }
      supersededLeaseId = existingActive.leaseId;
      if (remainingMs > 0) {
        stillValidActive = existingActive;
      } else {
        this.activeLeases.delete(cacheKey);
      }
    }

    const existingPending = this.pendingApprovals.get(cacheKey);
    if (existingPending) {
      if (existingPending.expiresAtMs > nowMs) {
        if (stillValidActive) {
          return toActiveLeaseResult(stillValidActive);
        }
        return {
          status: "pending_approval",
          approvalId: existingPending.approvalId,
          ...(existingPending.leaseId ? { leaseId: existingPending.leaseId } : {}),
          expiresAt: existingPending.expiresAt,
          provider: existingPending.provider,
        };
      }
      this.abortPoll(cacheKey);
      this.pendingApprovals.delete(cacheKey);
    }

    const hubEnvKey = buildHubEnvKey(credHubUrl, credResult.hub.envId);
    const backoff = this.offlineUntilByHub.get(hubEnvKey);
    if (backoff) {
      if (nowMs < backoff.expiresAtMs) {
        if (stillValidActive) {
          return toActiveLeaseResult(stillValidActive);
        }
        this.recordStatus(meta, { status: "offline", code: backoff.code });
        return {
          status: "offline",
          code: backoff.code,
          ...(backoff.message ? { message: backoff.message } : {}),
        };
      }
      this.offlineUntilByHub.delete(hubEnvKey);
    }

    const existingInFlight = this.inFlight.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const promise = this.acquireLeaseInternal({
      meta,
      hostId,
      creds: credResult.hub,
      blueprintId: binding.blueprintId,
      ttlSec: request.ttlSec,
      maxCostUsd: request.maxCostUsd,
      purpose: request.purpose,
      processChain: request.processChain,
      supersededLeaseId,
    });
    this.inFlight.set(cacheKey, promise);
    this.inFlightBotIds.set(cacheKey, botId);

    try {
      return await promise;
    } finally {
      if (this.inFlight.get(cacheKey) === promise) {
        this.inFlight.delete(cacheKey);
        this.inFlightBotIds.delete(cacheKey);
      }
    }
  }

  getStatusSummary(): HubLeaseStatusSummaryEntry[] {
    const out: HubLeaseStatusSummaryEntry[] = [];
    for (const entry of this.lastStatuses.values()) {
      out.push({
        cacheKey: entry.cacheKey,
        hubUrl: entry.hubUrl,
        envId: entry.envId,
        botId: entry.botId,
        memberId: entry.memberId,
        scopes: [...entry.scopes],
        status: entry.status,
        ...(entry.leaseId !== undefined ? { leaseId: entry.leaseId } : {}),
        ...(entry.approvalId !== undefined ? { approvalId: entry.approvalId } : {}),
        ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
        ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
        ...(entry.code !== undefined ? { code: entry.code } : {}),
        updatedAt: entry.updatedAt,
      });
    }
    return out;
  }

  async revokeLease(cacheKey: string): Promise<void> {
    this.bumpRevocationVersion(cacheKey);
    this.abortInFlight(cacheKey);
    this.abortPoll(cacheKey);

    const targets: RevokeTarget[] = [];
    const hubEnvKeysToClear = new Set<string>();
    const active = this.activeLeases.get(cacheKey);
    if (active) {
      hubEnvKeysToClear.add(buildHubEnvKey(active.hubUrl, active.envId));
      targets.push({ hubUrl: active.hubUrl, envId: active.envId, leaseId: active.leaseId });
      this.activeLeases.delete(cacheKey);
    }
    const pending = this.pendingApprovals.get(cacheKey);
    if (pending) {
      hubEnvKeysToClear.add(buildHubEnvKey(pending.hubUrl, pending.envId));
      if (pending.leaseId && pending.leaseId !== active?.leaseId) {
        targets.push({ hubUrl: pending.hubUrl, envId: pending.envId, leaseId: pending.leaseId });
      }
      this.pendingApprovals.delete(cacheKey);
    }
    const lastStatus = this.lastStatuses.get(cacheKey);
    if (lastStatus) {
      hubEnvKeysToClear.add(buildHubEnvKey(lastStatus.hubUrl, lastStatus.envId));
    }
    if (hubEnvKeysToClear.size === 0) {
      const parts = cacheKey.split("|");
      if (parts.length >= 2 && parts[0] && /^\d+$/.test(parts[1] ?? "")) {
        hubEnvKeysToClear.add(`${parts[0]}|${parts[1]}`);
      }
    }
    for (const hubEnvKey of hubEnvKeysToClear) {
      this.offlineUntilByHub.delete(hubEnvKey);
    }
    this.lastStatuses.delete(cacheKey);

    await this.revokeTargetsBestEffort(targets);
  }

  async revokeBotLeases(botId: string): Promise<void> {
    const cleanBotId = botId.trim();
    if (!cleanBotId) {
      return;
    }
    const matchingKeys = new Set<string>();
    for (const [key, rec] of this.activeLeases.entries()) {
      if (rec.botId === cleanBotId) matchingKeys.add(key);
    }
    for (const [key, rec] of this.pendingApprovals.entries()) {
      if (rec.botId === cleanBotId) matchingKeys.add(key);
    }
    for (const [key, rec] of this.lastStatuses.entries()) {
      if (rec.botId === cleanBotId) matchingKeys.add(key);
    }
    for (const [key, ownerBotId] of this.inFlightBotIds.entries()) {
      if (ownerBotId === cleanBotId) matchingKeys.add(key);
    }
    for (const [key, ownerBotId] of this.pollBotIds.entries()) {
      if (ownerBotId === cleanBotId) matchingKeys.add(key);
    }

    const targets: RevokeTarget[] = [];
    const seenLeaseIds = new Set<string>();
    const hubEnvKeysToClear = new Set<string>();
    for (const key of matchingKeys) {
      this.bumpRevocationVersion(key);
      this.abortInFlight(key);
      this.abortPoll(key);

      const active = this.activeLeases.get(key);
      if (active) {
        hubEnvKeysToClear.add(buildHubEnvKey(active.hubUrl, active.envId));
        if (!seenLeaseIds.has(active.leaseId)) {
          seenLeaseIds.add(active.leaseId);
          targets.push({ hubUrl: active.hubUrl, envId: active.envId, leaseId: active.leaseId });
        }
      }
      this.activeLeases.delete(key);

      const pending = this.pendingApprovals.get(key);
      if (pending) {
        hubEnvKeysToClear.add(buildHubEnvKey(pending.hubUrl, pending.envId));
        if (pending.leaseId && !seenLeaseIds.has(pending.leaseId)) {
          seenLeaseIds.add(pending.leaseId);
          targets.push({ hubUrl: pending.hubUrl, envId: pending.envId, leaseId: pending.leaseId });
        }
      }
      this.pendingApprovals.delete(key);

      const lastStatus = this.lastStatuses.get(key);
      if (lastStatus) {
        hubEnvKeysToClear.add(buildHubEnvKey(lastStatus.hubUrl, lastStatus.envId));
      }
      this.lastStatuses.delete(key);
    }
    for (const hubEnvKey of hubEnvKeysToClear) {
      this.offlineUntilByHub.delete(hubEnvKey);
    }

    await this.revokeTargetsBestEffort(targets);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const controller of this.inFlightControllers.values()) {
      controller.abort();
    }
    for (const controller of this.pollControllers.values()) {
      controller.abort();
    }

    const targets: RevokeTarget[] = [];
    const seenLeaseIds = new Set<string>();
    for (const rec of this.activeLeases.values()) {
      if (!seenLeaseIds.has(rec.leaseId)) {
        seenLeaseIds.add(rec.leaseId);
        targets.push({ hubUrl: rec.hubUrl, envId: rec.envId, leaseId: rec.leaseId });
      }
    }
    for (const rec of this.pendingApprovals.values()) {
      if (rec.leaseId && !seenLeaseIds.has(rec.leaseId)) {
        seenLeaseIds.add(rec.leaseId);
        targets.push({ hubUrl: rec.hubUrl, envId: rec.envId, leaseId: rec.leaseId });
      }
    }

    this.activeLeases.clear();
    this.pendingApprovals.clear();
    this.inFlight.clear();
    this.inFlightControllers.clear();
    this.inFlightBotIds.clear();
    this.pollControllers.clear();
    this.pollBotIds.clear();
    this.lastStatuses.clear();
    this.offlineUntilByHub.clear();

    await this.revokeTargetsBestEffort(targets);
  }

  private getStillValidActive(cacheKey: string): ActiveLeaseRecord | null {
    const current = this.activeLeases.get(cacheKey);
    if (!current) {
      return null;
    }
    if (current.expiresAtMs <= this.now()) {
      this.activeLeases.delete(cacheKey);
      return null;
    }
    return current;
  }

  private getRevocationVersion(cacheKey: string): number {
    return this.revocationVersionByKey.get(cacheKey) ?? 0;
  }

  private bumpRevocationVersion(cacheKey: string): number {
    const next = this.getRevocationVersion(cacheKey) + 1;
    this.revocationVersionByKey.set(cacheKey, next);
    return next;
  }

  private abortInFlight(cacheKey: string): void {
    const controller = this.inFlightControllers.get(cacheKey);
    if (controller) {
      controller.abort();
      this.inFlightControllers.delete(cacheKey);
    }
    this.inFlightBotIds.delete(cacheKey);
  }

  private abortPoll(cacheKey: string): void {
    const controller = this.pollControllers.get(cacheKey);
    if (controller) {
      controller.abort();
      this.pollControllers.delete(cacheKey);
    }
    this.pollBotIds.delete(cacheKey);
  }

  private recordStatus(
    meta: CacheKeyMeta,
    patch: {
      status: Exclude<HubLeaseResult["status"], "not_needed">;
      leaseId?: string;
      approvalId?: string;
      expiresAt?: string;
      provider?: string;
      code?: string;
    },
  ): void {
    if (this.disposed) {
      return;
    }
    if (this.lastStatuses.has(meta.cacheKey)) {
      this.lastStatuses.delete(meta.cacheKey);
    } else if (this.lastStatuses.size >= MAX_STATUS_SUMMARY_ENTRIES) {
      const oldestKey = this.lastStatuses.keys().next().value;
      if (oldestKey !== undefined) {
        this.lastStatuses.delete(oldestKey);
      }
    }
    this.lastStatuses.set(meta.cacheKey, {
      cacheKey: meta.cacheKey,
      hubUrl: meta.hubUrl,
      envId: meta.envId,
      botId: meta.botId,
      memberId: meta.memberId,
      scopes: [...meta.scopes],
      status: patch.status,
      ...(patch.leaseId !== undefined ? { leaseId: patch.leaseId } : {}),
      ...(patch.approvalId !== undefined ? { approvalId: patch.approvalId } : {}),
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
      ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
      ...(patch.code !== undefined ? { code: patch.code } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    });
  }

  private isStale(cacheKey: string, startVersion: number): boolean {
    return this.disposed || this.getRevocationVersion(cacheKey) !== startVersion;
  }

  private async acquireLeaseInternal(params: {
    meta: CacheKeyMeta;
    hostId: string;
    creds: HubCredentials;
    blueprintId: string;
    ttlSec?: number;
    maxCostUsd?: number;
    purpose: string;
    processChain?: readonly string[];
    supersededLeaseId?: string;
  }): Promise<HubLeaseResult> {
    const { meta, creds, startVersion, supersededLeaseId } = {
      ...params,
      startVersion: this.getRevocationVersion(params.meta.cacheKey),
    };
    const idempotencyKey = `lease_${crypto.randomUUID()}`;
    const url = `${meta.hubUrl}${EPHEMERAL_KEYS_BASE_PATH}`;

    const trimmedBlueprintId = params.blueprintId.trim();
    const cleanedProcessChain = (params.processChain ?? [])
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const body: Record<string, unknown> = {
      member_id: meta.memberId,
      bot_id: meta.botId,
      host_id: params.hostId,
      scopes: meta.scopes,
      ttl_sec: clampTtlSec(params.ttlSec),
      max_cost_usd: clampMaxCostUsd(params.maxCostUsd),
      purpose: params.purpose.trim() || "agent.open.before",
    };
    if (trimmedBlueprintId) {
      body.blueprint_id = trimmedBlueprintId;
    }
    if (cleanedProcessChain.length > 0) {
      body.process_chain = cleanedProcessChain;
    }

    const reqController = new AbortController();
    this.inFlightControllers.set(meta.cacheKey, reqController);
    const linked = linkAbortSignals(reqController.signal, this.postTimeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.envCredential}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: linked.signal,
      });

      const rawJson = await response.json().catch(() => null);
      const hubEnvKey = buildHubEnvKey(meta.hubUrl, meta.envId);

      if (response.status === 200) {
        this.offlineUntilByHub.delete(hubEnvKey);
        const parsed = HubEphemeralKeyIssuedResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
          this.recordStatus(meta, { status: "error", code: "INVALID_RESPONSE" });
          return {
            status: "error",
            code: "INVALID_RESPONSE",
            message: "Invalid issued lease response from Hub",
          };
        }
        const data = parsed.data;
        if (this.isStale(meta.cacheKey, startVersion)) {
          void this.sendBestEffortRevoke(creds, meta.hubUrl, data.lease_id);
          return {
            status: "error",
            code: "LEASE_REVOKED",
            message: "Lease superseded by revocation or disposal",
          };
        }
        if (!data.ephemeral_token) {
          this.recordStatus(meta, {
            status: "error",
            leaseId: data.lease_id,
            ...(data.approval_id ? { approvalId: data.approval_id } : {}),
            code: "TOKEN_UNAVAILABLE",
          });
          return {
            status: "error",
            code: "TOKEN_UNAVAILABLE",
            message: "Hub issued response omitted ephemeral_token",
          };
        }
        const issuedAtMs = this.now();
        const expiresAtMs = Date.parse(data.expires_at);
        if (!Number.isFinite(expiresAtMs) || expiresAtMs <= issuedAtMs) {
          this.recordStatus(meta, {
            status: "expired",
            leaseId: data.lease_id,
            ...(data.approval_id ? { approvalId: data.approval_id } : {}),
            code: "LEASE_EXPIRED",
          });
          return {
            status: "expired",
            code: "LEASE_EXPIRED",
            message: "Issued lease is already expired",
          };
        }
        this.abortPoll(meta.cacheKey);
        this.pendingApprovals.delete(meta.cacheKey);

        const grantedScopes =
          data.granted_scopes.length > 0 ? [...data.granted_scopes] : [...meta.scopes];
        this.activeLeases.set(meta.cacheKey, {
          ...meta,
          leaseId: data.lease_id,
          ...(data.approval_id ? { approvalId: data.approval_id } : {}),
          token: data.ephemeral_token,
          expiresAt: data.expires_at,
          expiresAtMs,
          issuedAtMs,
          totalTtlMs: Math.max(1, expiresAtMs - issuedAtMs),
          grantedScopes,
        });
        this.recordStatus(meta, {
          status: "active",
          leaseId: data.lease_id,
          ...(data.approval_id ? { approvalId: data.approval_id } : {}),
          expiresAt: data.expires_at,
        });
        if (supersededLeaseId && supersededLeaseId !== data.lease_id) {
          void this.sendBestEffortRevoke(creds, meta.hubUrl, supersededLeaseId);
        }
        return {
          status: "active",
          leaseId: data.lease_id,
          ...(data.approval_id ? { approvalId: data.approval_id } : {}),
          expiresAt: data.expires_at,
          grantedScopes,
          token: data.ephemeral_token,
        };
      }

      if (response.status === 202) {
        this.offlineUntilByHub.delete(hubEnvKey);
        const parsed = HubEphemeralKeyPendingResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
          this.recordStatus(meta, { status: "error", code: "INVALID_RESPONSE" });
          return {
            status: "error",
            code: "INVALID_RESPONSE",
            message: "Invalid pending approval response from Hub",
          };
        }
        const data = parsed.data;
        if (this.isStale(meta.cacheKey, startVersion)) {
          if (data.lease_id) {
            void this.sendBestEffortRevoke(creds, meta.hubUrl, data.lease_id);
          }
          return {
            status: "error",
            code: "LEASE_REVOKED",
            message: "Approval superseded by revocation or disposal",
          };
        }
        const expiresAtMs = Date.parse(data.expires_at);
        if (!Number.isFinite(expiresAtMs)) {
          this.recordStatus(meta, { status: "error", code: "INVALID_RESPONSE" });
          return {
            status: "error",
            code: "INVALID_RESPONSE",
            message: "Invalid approval expiration timestamp from Hub",
          };
        }
        const pending: PendingApprovalRecord = {
          ...meta,
          approvalId: data.approval_id,
          ...(data.lease_id ? { leaseId: data.lease_id } : {}),
          expiresAt: data.expires_at,
          expiresAtMs,
          provider: data.provider,
        };
        this.pendingApprovals.set(meta.cacheKey, pending);
        this.startBackgroundPoll(meta, pending, startVersion);
        const fallbackActive = this.getStillValidActive(meta.cacheKey);
        if (fallbackActive) {
          return toActiveLeaseResult(fallbackActive);
        }
        this.recordStatus(meta, {
          status: "pending_approval",
          approvalId: data.approval_id,
          ...(data.lease_id ? { leaseId: data.lease_id } : {}),
          expiresAt: data.expires_at,
          provider: data.provider,
        });
        return {
          status: "pending_approval",
          approvalId: data.approval_id,
          ...(data.lease_id ? { leaseId: data.lease_id } : {}),
          expiresAt: data.expires_at,
          provider: data.provider,
        };
      }

      const code = extractSafeErrorCode(rawJson, creds.envCredential);
      const message = extractSafeErrorMessage(rawJson, creds.envCredential);

      if (response.status === 409 && code === "CLUSTER_MODE_REQUIRED") {
        this.activeLeases.delete(meta.cacheKey);
        this.recordStatus(meta, {
          status: "cluster_mode_required",
          code: "CLUSTER_MODE_REQUIRED",
        });
        return {
          status: "cluster_mode_required",
          code: "CLUSTER_MODE_REQUIRED",
        };
      }

      let fallbackCode = `HTTP_${response.status}`;
      if (response.status === 409) {
        fallbackCode = "CONFLICT";
      } else if (response.status === 429) {
        fallbackCode = "RATE_LIMITED";
      }
      const resolvedCode = code ?? fallbackCode;

      if (response.status === 401 || response.status === 403) {
        this.activeLeases.delete(meta.cacheKey);
        this.recordStatus(meta, { status: "error", code: resolvedCode });
        return {
          status: "error",
          code: resolvedCode,
          ...(message ? { message } : {}),
        };
      }

      if (response.status >= 500) {
        const fallbackActive = this.getStillValidActive(meta.cacheKey);
        if (fallbackActive) {
          return toActiveLeaseResult(fallbackActive);
        }
      }

      this.recordStatus(meta, { status: "error", code: resolvedCode });
      return {
        status: "error",
        code: resolvedCode,
        ...(message ? { message } : {}),
      };
    } catch (err) {
      if (!linked.isTimedOut() && this.isStale(meta.cacheKey, startVersion)) {
        return {
          status: "error",
          code: "LEASE_REVOKED",
          message: "Lease request aborted",
        };
      }
      const code = linked.isTimedOut() ? "TIMEOUT" : "NETWORK_ERROR";
      const rawMsg = err instanceof Error ? err.message : String(err);
      const message = sanitizeText(rawMsg, creds.envCredential) || code;
      if (this.offlineBackoffMs > 0 && !this.disposed) {
        this.offlineUntilByHub.set(buildHubEnvKey(meta.hubUrl, meta.envId), {
          expiresAtMs: this.now() + this.offlineBackoffMs,
          code,
          message,
        });
      }
      const fallbackActive = this.getStillValidActive(meta.cacheKey);
      if (fallbackActive) {
        return toActiveLeaseResult(fallbackActive);
      }
      this.recordStatus(meta, { status: "offline", code });
      return { status: "offline", code, message };
    } finally {
      linked.cleanup();
      if (this.inFlightControllers.get(meta.cacheKey) === reqController) {
        this.inFlightControllers.delete(meta.cacheKey);
      }
    }
  }

  private startBackgroundPoll(
    meta: CacheKeyMeta,
    pending: PendingApprovalRecord,
    startVersion: number,
  ): void {
    this.abortPoll(meta.cacheKey);
    if (!isValidPathId(pending.approvalId)) {
      this.pendingApprovals.delete(meta.cacheKey);
      this.recordStatus(meta, { status: "error", code: "INVALID_APPROVAL_ID" });
      return;
    }

    const pollController = new AbortController();
    this.pollControllers.set(meta.cacheKey, pollController);
    this.pollBotIds.set(meta.cacheKey, meta.botId);

    void (async () => {
      try {
        for (let attempt = 0; attempt < this.maxPollAttempts; attempt += 1) {
          if (
            this.isStale(meta.cacheKey, startVersion) ||
            pollController.signal.aborted ||
            this.pendingApprovals.get(meta.cacheKey)?.approvalId !== pending.approvalId
          ) {
            return;
          }

          if (this.now() >= pending.expiresAtMs) {
            this.pendingApprovals.delete(meta.cacheKey);
            this.recordStatus(meta, {
              status: "expired",
              approvalId: pending.approvalId,
              ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
              code: "APPROVAL_EXPIRED",
            });
            return;
          }

          const credResult = this.loadCredentials();
          if (!credResult.ok) {
            this.pendingApprovals.delete(meta.cacheKey);
            this.recordStatus(meta, {
              status: "standalone",
              approvalId: pending.approvalId,
              code: credResult.reason,
            });
            return;
          }
          const credHubUrl = normalizeHubBaseUrl(credResult.hub.hubUrl);
          if (!credHubUrl || credHubUrl !== meta.hubUrl || credResult.hub.envId !== meta.envId) {
            this.pendingApprovals.delete(meta.cacheKey);
            this.recordStatus(meta, {
              status: "error",
              approvalId: pending.approvalId,
              code: credHubUrl !== meta.hubUrl ? "HUB_URL_MISMATCH" : "HUB_ENV_MISMATCH",
            });
            return;
          }

          const pollUrl = `${meta.hubUrl}${EPHEMERAL_KEYS_BASE_PATH}/${encodeURIComponent(pending.approvalId)}?wait=${this.pollWaitSec}`;
          const linked = linkAbortSignals(pollController.signal, this.pollTimeoutMs);

          let response: Response;
          let rawJson: unknown = null;
          try {
            response = await this.fetchImpl(pollUrl, {
              method: "GET",
              headers: {
                Authorization: `Bearer ${credResult.hub.envCredential}`,
                Accept: "application/json",
              },
              redirect: "error",
              signal: linked.signal,
            });
            rawJson = await response.json().catch(() => null);
          } catch {
            linked.cleanup();
            if (this.isStale(meta.cacheKey, startVersion) || pollController.signal.aborted) {
              return;
            }
            if (attempt + 1 >= this.maxPollAttempts) {
              this.pendingApprovals.delete(meta.cacheKey);
              if (!this.getStillValidActive(meta.cacheKey)) {
                this.recordStatus(meta, {
                  status: "offline",
                  approvalId: pending.approvalId,
                  ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                  code: "POLL_FAILED",
                });
              }
              return;
            }
            await abortableDelay(this.pollRetryDelayMs, pollController.signal);
            continue;
          }
          linked.cleanup();

          if (
            this.isStale(meta.cacheKey, startVersion) ||
            pollController.signal.aborted ||
            this.pendingApprovals.get(meta.cacheKey)?.approvalId !== pending.approvalId
          ) {
            if (response.status === 200) {
              const maybeIssued = HubEphemeralKeyIssuedResponseSchema.safeParse(rawJson);
              if (maybeIssued.success) {
                void this.sendBestEffortRevoke(
                  credResult.hub,
                  meta.hubUrl,
                  maybeIssued.data.lease_id,
                );
              }
            }
            return;
          }

          if (response.status === 200) {
            this.offlineUntilByHub.delete(buildHubEnvKey(meta.hubUrl, meta.envId));
            const parsed = HubEphemeralKeyPollResponseSchema.safeParse(rawJson);
            if (!parsed.success) {
              this.pendingApprovals.delete(meta.cacheKey);
              this.recordStatus(meta, {
                status: "error",
                approvalId: pending.approvalId,
                code: "INVALID_RESPONSE",
              });
              return;
            }
            const data = parsed.data;
            if (data.status === "issued") {
              this.pendingApprovals.delete(meta.cacheKey);
              const issuedAtMs = this.now();
              const expiresAtMs = Date.parse(data.expires_at);
              if (!data.ephemeral_token) {
                this.recordStatus(meta, {
                  status: "error",
                  leaseId: data.lease_id,
                  approvalId: data.approval_id ?? pending.approvalId,
                  code: "TOKEN_UNAVAILABLE",
                });
                return;
              }
              if (!Number.isFinite(expiresAtMs) || expiresAtMs <= issuedAtMs) {
                this.recordStatus(meta, {
                  status: "expired",
                  leaseId: data.lease_id,
                  approvalId: data.approval_id ?? pending.approvalId,
                  code: "LEASE_EXPIRED",
                });
                return;
              }
              const prevActive = this.activeLeases.get(meta.cacheKey);
              const grantedScopes =
                data.granted_scopes.length > 0 ? [...data.granted_scopes] : [...meta.scopes];
              this.activeLeases.set(meta.cacheKey, {
                ...meta,
                leaseId: data.lease_id,
                approvalId: data.approval_id ?? pending.approvalId,
                token: data.ephemeral_token,
                expiresAt: data.expires_at,
                expiresAtMs,
                issuedAtMs,
                totalTtlMs: Math.max(1, expiresAtMs - issuedAtMs),
                grantedScopes,
              });
              this.recordStatus(meta, {
                status: "active",
                leaseId: data.lease_id,
                approvalId: data.approval_id ?? pending.approvalId,
                expiresAt: data.expires_at,
              });
              if (prevActive && prevActive.leaseId !== data.lease_id) {
                void this.sendBestEffortRevoke(credResult.hub, meta.hubUrl, prevActive.leaseId);
              }
              return;
            }
            if (data.status === "approval_pending") {
              continue;
            }
            this.pendingApprovals.delete(meta.cacheKey);
            if (data.status === "denied") {
              this.recordStatus(meta, {
                status: "denied",
                approvalId: pending.approvalId,
                ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                code: "APPROVAL_DENIED",
              });
              return;
            }
            if (data.status === "expired") {
              this.recordStatus(meta, {
                status: "expired",
                approvalId: pending.approvalId,
                ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                code: "APPROVAL_EXPIRED",
              });
              return;
            }
            this.recordStatus(meta, {
              status: "error",
              approvalId: pending.approvalId,
              ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
              code: "REVOKED",
            });
            return;
          }

          const code = extractSafeErrorCode(rawJson, credResult.hub.envCredential);
          if (response.status === 409 && code === "CLUSTER_MODE_REQUIRED") {
            this.pendingApprovals.delete(meta.cacheKey);
            this.activeLeases.delete(meta.cacheKey);
            this.recordStatus(meta, {
              status: "cluster_mode_required",
              approvalId: pending.approvalId,
              code: "CLUSTER_MODE_REQUIRED",
            });
            return;
          }

          if (
            response.status === 401 ||
            response.status === 403 ||
            response.status === 404 ||
            response.status === 409
          ) {
            this.pendingApprovals.delete(meta.cacheKey);
            if (response.status === 401 || response.status === 403) {
              this.activeLeases.delete(meta.cacheKey);
            }
            this.recordStatus(meta, {
              status: "error",
              approvalId: pending.approvalId,
              code: code ?? `HTTP_${response.status}`,
            });
            return;
          }

          if (attempt + 1 >= this.maxPollAttempts) {
            this.pendingApprovals.delete(meta.cacheKey);
            if (!this.getStillValidActive(meta.cacheKey)) {
              this.recordStatus(meta, {
                status: "offline",
                approvalId: pending.approvalId,
                code: code ?? `HTTP_${response.status}`,
              });
            }
            return;
          }
          await abortableDelay(this.pollRetryDelayMs, pollController.signal);
        }

        if (
          !this.isStale(meta.cacheKey, startVersion) &&
          !pollController.signal.aborted &&
          this.pendingApprovals.get(meta.cacheKey)?.approvalId === pending.approvalId
        ) {
          this.pendingApprovals.delete(meta.cacheKey);
          if (!this.getStillValidActive(meta.cacheKey)) {
            this.recordStatus(meta, {
              status: "offline",
              approvalId: pending.approvalId,
              ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
              code: "POLL_ATTEMPTS_EXHAUSTED",
            });
          }
        }
      } catch {
        // Swallow unexpected errors so background polling never triggers unhandled rejections.
      } finally {
        if (this.pollControllers.get(meta.cacheKey) === pollController) {
          this.pollControllers.delete(meta.cacheKey);
          this.pollBotIds.delete(meta.cacheKey);
        }
      }
    })();
  }

  private async revokeTargetsBestEffort(targets: readonly RevokeTarget[]): Promise<void> {
    if (targets.length === 0) {
      return;
    }
    const credResult = this.loadCredentials();
    if (!credResult.ok) {
      return;
    }
    const credHubUrl = normalizeHubBaseUrl(credResult.hub.hubUrl);
    if (!credHubUrl) {
      return;
    }
    await Promise.allSettled(
      targets
        .filter((target) => target.hubUrl === credHubUrl && target.envId === credResult.hub.envId)
        .map((target) => this.sendBestEffortRevoke(credResult.hub, credHubUrl, target.leaseId)),
    );
  }

  private async sendBestEffortRevoke(
    creds: HubCredentials,
    normalizedHubUrl: string,
    leaseId: string,
  ): Promise<void> {
    if (!isValidPathId(leaseId)) {
      return;
    }
    const linked = linkAbortSignals(undefined, this.revokeTimeoutMs);
    try {
      const url = `${normalizedHubUrl}${EPHEMERAL_KEYS_BASE_PATH}/${encodeURIComponent(leaseId.trim())}`;
      await this.fetchImpl(url, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${creds.envCredential}`,
          Accept: "application/json",
        },
        redirect: "error",
        signal: linked.signal,
      });
    } catch {
      // Best-effort revocation swallows network/timeout failures during refresh or teardown.
    } finally {
      linked.cleanup();
    }
  }
}
