import crypto from "node:crypto";
import { z } from "zod";
import { normalizeHubBaseUrl, type BotHubBinding } from "../shared/bots.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import { extractSafeErrorCode } from "./hub-baseline-client.js";
import {
  loadHubCredentials,
  type HubCredentials,
  type HubCredentialsLoadResult,
} from "./hub-credentials.js";

export const DEFAULT_LEASE_TTL_SEC = 900;
export const DEFAULT_GIT_LEASE_TTL_SEC = 14_400;
export const MAX_GIT_LEASE_TTL_SEC = 28_800;
export const MAX_GIT_LEASE_REPO_SLUGS = 16;
export const DEFAULT_LEASE_MAX_COST_USD = 5;
export const DEFAULT_POST_TIMEOUT_MS = 5_000;
export const DEFAULT_POLL_WAIT_SEC = 25;
export const DEFAULT_MAX_POLL_ATTEMPTS = 24;
export const DEFAULT_MAX_POLL_DURATION_MS = 65 * 60_000;
export const DEFAULT_POLL_GRACE_MS = 60_000;
export const DEFAULT_REVOKE_TIMEOUT_MS = 5_000;
export const DEFAULT_POLL_RETRY_DELAY_MS = 1_000;
export const DEFAULT_OFFLINE_BACKOFF_MS = 30_000;
export const MAX_STATUS_SUMMARY_ENTRIES = 500;

const MAX_DYNAMIC_POLL_ATTEMPTS = 1_000;

const MIN_TTL_SEC = 1;
const MAX_TTL_SEC = 3_600;
const MAX_COST_USD = 1_000;
const MAX_REFRESH_BUFFER_MS = 60_000;
const MAX_ID_LENGTH = 128;
const MAX_ERROR_MESSAGE_LENGTH = 200;
const FORBIDDEN_SCOPE = "hub_control";

export const MAX_LEASE_PURPOSE_LENGTH = 500;
export const MAX_LEASE_BOT_NAME_LENGTH = 120;
export const MAX_LEASE_WORKSPACE_NAME_LENGTH = 160;
export const MAX_LEASE_TASK_TITLE_LENGTH = 200;
export const MAX_LEASE_REPLACES_ID_LENGTH = 128;

export const DEFAULT_HUB_LEASE_PURPOSE = "会话启动申请 Hub 临时凭据";
export const DEFAULT_GIT_LEASE_PURPOSE = "会话启动申请 Gitea 仓库读写租约";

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
  approval_expires_at: z.string().trim().min(1).nullable().optional(),
  provider: z.string().trim().min(1).default("builtin_web"),
});

const HubEphemeralKeyPollResponseSchema = z.discriminatedUnion("status", [
  HubEphemeralKeyIssuedResponseSchema,
  z.object({
    status: z.literal("approval_pending"),
    approval_id: z.string().trim().min(1).optional(),
    lease_id: z.string().trim().min(1).nullable().optional(),
    expires_at: z.string().trim().min(1).optional(),
    approval_expires_at: z.string().trim().min(1).nullable().optional(),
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

const GitLeaseActiveOrIssuedResponseSchema = z.object({
  status: z.enum(["active", "issued"]),
  lease_id: z.string().trim().min(1),
  approval_id: z.string().trim().min(1).nullable().optional(),
  redeem_token: z.string().trim().min(1).nullable().optional(),
  expires_at: z.string().trim().min(1),
  repo_scopes: z.array(z.string()).optional(),
  repo_slugs: z.array(z.string()).optional(),
  granted_scopes: z.array(z.string()).optional(),
  expires_at_scope: z.string().trim().min(1).nullable().optional(),
  forge_enforced_expiry: z.boolean().nullable().optional(),
  idempotent_replay: z.boolean().optional(),
  token_delivered: z.boolean().optional(),
});

const GitLeasePollResponseSchema = z.discriminatedUnion("status", [
  GitLeaseActiveOrIssuedResponseSchema.extend({ status: z.literal("active") }),
  GitLeaseActiveOrIssuedResponseSchema.extend({ status: z.literal("issued") }),
  z.object({
    status: z.literal("approval_pending"),
    approval_id: z.string().trim().min(1).optional(),
    lease_id: z.string().trim().min(1).nullable().optional(),
    expires_at: z.string().trim().min(1).optional(),
    approval_expires_at: z.string().trim().min(1).nullable().optional(),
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

const GitLeaseRedeemResponseSchema = z.object({
  username: z.string().trim().min(1),
  token: z.string().trim().min(1),
  expires_at: z.string().trim().min(1),
  expires_at_scope: z.string().trim().min(1).nullable().optional(),
  forge_enforced_expiry: z.boolean().nullable().optional(),
});

const REPO_SLUG_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;

function hasWhitespaceOrControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return /\s/.test(raw);
}

/**
 * Strictly normalize and validate a Gitea `owner/repo` slug:
 * lowercase, strip a single trailing `.git`, reject wildcards, `..`,
 * whitespace, control chars, or multi-segment paths.
 */
export function normalizeAndValidateRepoSlug(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  if (hasWhitespaceOrControlChar(raw)) {
    return null;
  }
  if (raw.includes("*") || raw.includes("?") || raw.includes("..") || raw.includes("\\")) {
    return null;
  }
  let normalized = raw.toLowerCase();
  if (normalized.endsWith(".git")) {
    normalized = normalized.slice(0, -4);
  }
  const parts = normalized.split("/");
  if (parts.length !== 2) {
    return null;
  }
  const [owner, repo] = parts;
  if (!owner || !repo) {
    return null;
  }
  if (!REPO_SLUG_SEGMENT_RE.test(owner) || !REPO_SLUG_SEGMENT_RE.test(repo)) {
    return null;
  }
  if (owner === "." || repo === "." || owner.endsWith(".") || repo.endsWith(".")) {
    return null;
  }
  return `${owner}/${repo}`;
}

export function normalizeAndValidateRepoSlugs(rawSlugs: readonly string[]): string[] | null {
  if (!Array.isArray(rawSlugs) || rawSlugs.length === 0) {
    return null;
  }
  const unique = new Set<string>();
  for (const raw of rawSlugs) {
    const valid = normalizeAndValidateRepoSlug(raw);
    if (!valid) {
      return null;
    }
    unique.add(valid);
  }
  if (unique.size < 1 || unique.size > MAX_GIT_LEASE_REPO_SLUGS) {
    return null;
  }
  return Array.from(unique).sort((a, b) => a.localeCompare(b));
}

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
  botName?: string;
  workspaceName?: string;
  taskTitle?: string;
  replacesLeaseId?: string;
  /** When true (e.g. `bot_main_scoped`), never reuse another session's active/pending git lease. */
  disableCrossSessionReuse?: boolean;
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
      approvalExpiresAt?: string;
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
  approvalExpiresAt?: string;
  provider?: string;
  code?: string;
  updatedAt: string;
}

export type GitLeaseExpiresAtScope = "lease_advisory" | "forge_enforced" | (string & {});

export type GitRedeemOperation = "git_http" | "gitea_cli";

export interface GitLeaseRequest {
  hubBinding?: BotHubBinding | null;
  hubUrl?: string;
  envId?: number;
  botId: string;
  memberUserId: number;
  hostId: string;
  repoSlugs: readonly string[];
  ttlSec?: number;
  purpose: string;
  botName?: string;
  workspaceName?: string;
  taskTitle?: string;
  replacesLeaseId?: string;
  /** When true (e.g. `bot_main_scoped`), never reuse another session's active/pending git lease. */
  disableCrossSessionReuse?: boolean;
}

export interface ActiveGitLeaseInfo {
  cacheKey: string;
  leaseId: string;
  approvalId?: string;
  expiresAt: string;
  expiresAtMs: number;
  ttlSec?: number;
  repoScopes: string[];
  memberUserId: number;
  botId: string;
  hubUrl: string;
  envId: number;
  expiresAtScope?: GitLeaseExpiresAtScope;
  forgeEnforcedExpiry?: boolean;
}

export type GitLeaseResult =
  | {
      status: "active";
      leaseId: string;
      approvalId?: string;
      expiresAt: string;
      expiresAtMs: number;
      ttlSec?: number;
      repoScopes: string[];
      memberUserId: number;
      botId: string;
      hubUrl: string;
      envId: number;
      expiresAtScope?: GitLeaseExpiresAtScope;
      forgeEnforcedExpiry?: boolean;
    }
  | {
      status: "pending_approval";
      approvalId: string;
      leaseId?: string;
      expiresAt: string;
      approvalExpiresAt?: string;
      ttlSec?: number;
      provider: string;
      hubUrl: string;
    }
  | { status: "standalone"; reason: string }
  | { status: "cluster_mode_required"; code: "CLUSTER_MODE_REQUIRED" }
  | {
      status: "denied" | "expired" | "revoked" | "offline" | "error";
      code?: string;
      message?: string;
      approvalId?: string;
      hubUrl?: string;
    };

export interface GitLeaseStatusSummaryEntry {
  cacheKey: string;
  hubUrl: string;
  envId: number;
  botId: string;
  memberUserId: number;
  repoSlugs: string[];
  status: GitLeaseResult["status"];
  leaseId?: string;
  approvalId?: string;
  expiresAt?: string;
  approvalExpiresAt?: string;
  ttlSec?: number;
  expiresAtScope?: GitLeaseExpiresAtScope;
  forgeEnforcedExpiry?: boolean;
  provider?: string;
  code?: string;
  message?: string;
  updatedAt: string;
}

export interface GitLeaseLookupQuery {
  cacheKey?: string;
  leaseId?: string;
  memberUserId?: number;
  botId?: string;
  repoSlug?: string;
  hubUrl?: string;
  envId?: number;
}

export interface RedeemGitCredentialInput {
  leaseId: string;
  repoSlug: string;
  operation: GitRedeemOperation;
}

export type RedeemGitCredentialResult =
  | {
      ok: true;
      leaseId: string;
      username: string;
      token: string;
      expiresAt: string;
      expiresAtScope?: GitLeaseExpiresAtScope;
      forgeEnforcedExpiry?: boolean;
    }
  | {
      ok: false;
      code: string;
      message: string;
      statusCode?: number;
      leaseInvalidated?: boolean;
      approvalId?: string;
      hubUrl?: string;
      expiresAtScope?: GitLeaseExpiresAtScope;
      forgeEnforcedExpiry?: boolean;
    };

export interface LeaseAuditLogEvent {
  event: "grant" | "reuse" | "redeem" | "revoke" | "expire";
  leaseKind: "hub" | "git_gitea";
  leaseId?: string;
  approvalId?: string;
  botId?: string;
  actorMemberId?: string;
  sessionMode?: string;
  repoSlug?: string;
  repoCount?: number;
  ttlSec?: number;
  ok?: boolean;
  code?: string;
  operation?: GitRedeemOperation;
  source?: string;
}

/** Masks lease/approval IDs (`ekl_*`, `eka_*`, etc.) for sanitized audit logs. */
export function maskLeaseIdForLog(raw: string | null | undefined): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!id) {
    return "none";
  }
  const prefixMatch = /^(ekl_|eka_)/.exec(id);
  if (prefixMatch) {
    const prefix = prefixMatch[1];
    const body = id.slice(prefix.length);
    if (body.length <= 8) {
      return `${prefix}***`;
    }
    return `${prefix}${body.slice(0, 4)}...${body.slice(-4)}`;
  }
  if (id.length <= 8) {
    return "***";
  }
  return `${id.slice(0, 4)}...${id.slice(-4)}`;
}

export function formatLeaseAuditLogLine(entry: LeaseAuditLogEvent): string {
  const parts: string[] = [`event=${entry.event}`, `kind=${entry.leaseKind}`];
  if (entry.leaseId !== undefined) {
    parts.push(`leaseId=${maskLeaseIdForLog(entry.leaseId)}`);
  }
  if (entry.approvalId !== undefined) {
    parts.push(`approvalId=${maskLeaseIdForLog(entry.approvalId)}`);
  }
  if (entry.operation) {
    parts.push(`op=${entry.operation}`);
  }
  if (entry.repoSlug) {
    parts.push(`repo=${entry.repoSlug}`);
  } else if (typeof entry.repoCount === "number") {
    parts.push(`repos=${entry.repoCount}`);
  }
  if (typeof entry.ttlSec === "number" && Number.isFinite(entry.ttlSec) && entry.ttlSec > 0) {
    parts.push(`ttlSec=${Math.round(entry.ttlSec)}`);
  }
  if (typeof entry.ok === "boolean") {
    parts.push(`ok=${entry.ok}`);
  }
  if (entry.code) {
    parts.push(`code=${entry.code}`);
  }
  if (entry.source) {
    parts.push(`source=${entry.source}`);
  }
  return parts.join(" ");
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
  maxPollDurationMs?: number;
  pollGraceMs?: number;
  offlineBackoffMs?: number;
  onAuditLog?: (entry: LeaseAuditLogEvent) => void;
}

export interface PollDeadlinePlan {
  alreadyExpired: boolean;
  hasValidExpiry: boolean;
  deadlineMs: number;
  maxAttempts: number;
  cappedByMaxDuration: boolean;
  usesExplicitMaxAttempts: boolean;
}

export function resolvePendingPollDeadlinePlan(params: {
  expiresAtMs?: number | null;
  nowMs: number;
  pollWaitSec: number;
  maxPollDurationMs?: number;
  pollGraceMs?: number;
  explicitMaxPollAttempts?: number;
}): PollDeadlinePlan {
  const maxPollDurationMs = Math.max(
    1_000,
    Math.trunc(params.maxPollDurationMs ?? DEFAULT_MAX_POLL_DURATION_MS),
  );
  const pollGraceMs = Math.max(0, Math.trunc(params.pollGraceMs ?? DEFAULT_POLL_GRACE_MS));
  const pollWaitMs = Math.max(1_000, Math.max(0, Math.trunc(params.pollWaitSec)) * 1_000);
  const hasExplicitMax = params.explicitMaxPollAttempts !== undefined;
  const explicitMax =
    params.explicitMaxPollAttempts !== undefined
      ? Math.max(1, Math.trunc(params.explicitMaxPollAttempts))
      : undefined;
  const rawExpiresAtMs = params.expiresAtMs;
  const hasValidExpiry = typeof rawExpiresAtMs === "number" && Number.isFinite(rawExpiresAtMs);

  if (!hasValidExpiry) {
    // Missing or invalid expiry timestamp: never poll indefinitely; fall back to bounded cap.
    const fallbackDurationMs = Math.min(maxPollDurationMs, DEFAULT_MAX_POLL_ATTEMPTS * pollWaitMs);
    return {
      alreadyExpired: false,
      hasValidExpiry: false,
      deadlineMs: params.nowMs + fallbackDurationMs,
      maxAttempts: explicitMax ?? DEFAULT_MAX_POLL_ATTEMPTS,
      cappedByMaxDuration: false,
      usesExplicitMaxAttempts: hasExplicitMax,
    };
  }

  if (rawExpiresAtMs <= params.nowMs) {
    return {
      alreadyExpired: true,
      hasValidExpiry: true,
      deadlineMs: params.nowMs,
      maxAttempts: 0,
      cappedByMaxDuration: false,
      usesExplicitMaxAttempts: hasExplicitMax,
    };
  }

  const rawDeadlineMs = rawExpiresAtMs + pollGraceMs;
  const maxDeadlineMs = params.nowMs + maxPollDurationMs;
  const cappedByMaxDuration = rawDeadlineMs > maxDeadlineMs;
  const deadlineMs = Math.min(rawDeadlineMs, maxDeadlineMs);
  const effectiveWindowMs = Math.max(1, deadlineMs - params.nowMs);

  // Give dynamic polling 2x headroom over nominal long-poll cadence so early Hub responses
  // or transient retries do not prematurely evict a valid 30m/60m pending approval, while
  // bounding tight loops if a broken Hub returns immediate approval_pending responses.
  const dynamicMaxAttempts = Math.min(
    MAX_DYNAMIC_POLL_ATTEMPTS,
    Math.max(DEFAULT_MAX_POLL_ATTEMPTS, Math.ceil(effectiveWindowMs / pollWaitMs) * 2),
  );

  return {
    alreadyExpired: false,
    hasValidExpiry: true,
    deadlineMs,
    maxAttempts: explicitMax ?? dynamicMaxAttempts,
    cappedByMaxDuration,
    usesExplicitMaxAttempts: hasExplicitMax,
  };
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
  approvalExpiresAt?: string;
  expiresAtMs: number;
  provider: string;
}

interface GitCacheKeyMeta {
  cacheKey: string;
  hubUrl: string;
  envId: number;
  botId: string;
  memberUserId: number;
  repoSlugs: string[];
}

interface ActiveGitLeaseRecord extends GitCacheKeyMeta {
  leaseId: string;
  approvalId?: string;
  redeemToken: string;
  expiresAt: string;
  expiresAtMs: number;
  issuedAtMs: number;
  totalTtlMs: number;
  repoScopes: string[];
  expiresAtScope?: GitLeaseExpiresAtScope;
  forgeEnforcedExpiry?: boolean;
}

interface PendingGitApprovalRecord extends GitCacheKeyMeta {
  approvalId: string;
  leaseId?: string;
  expiresAt: string;
  approvalExpiresAt?: string;
  expiresAtMs: number;
  requestedTtlSec: number;
  provider: string;
}

interface RevokeTarget {
  hubUrl: string;
  envId: number;
  leaseId: string;
  leaseKind: "hub" | "git_gitea";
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

function toActiveGitLeaseInfo(record: ActiveGitLeaseRecord): ActiveGitLeaseInfo {
  return {
    cacheKey: record.cacheKey,
    leaseId: record.leaseId,
    ...(record.approvalId ? { approvalId: record.approvalId } : {}),
    expiresAt: record.expiresAt,
    expiresAtMs: record.expiresAtMs,
    ttlSec: Math.max(1, Math.round(record.totalTtlMs / 1000)),
    repoScopes: [...record.repoScopes],
    memberUserId: record.memberUserId,
    botId: record.botId,
    hubUrl: record.hubUrl,
    envId: record.envId,
    ...(record.expiresAtScope !== undefined ? { expiresAtScope: record.expiresAtScope } : {}),
    ...(record.forgeEnforcedExpiry !== undefined
      ? { forgeEnforcedExpiry: record.forgeEnforcedExpiry }
      : {}),
  };
}

function toActiveGitLeaseResult(
  record: ActiveGitLeaseRecord,
): Extract<GitLeaseResult, { status: "active" }> {
  return {
    status: "active",
    leaseId: record.leaseId,
    ...(record.approvalId ? { approvalId: record.approvalId } : {}),
    expiresAt: record.expiresAt,
    expiresAtMs: record.expiresAtMs,
    ttlSec: Math.max(1, Math.round(record.totalTtlMs / 1000)),
    repoScopes: [...record.repoScopes],
    memberUserId: record.memberUserId,
    botId: record.botId,
    hubUrl: record.hubUrl,
    envId: record.envId,
    ...(record.expiresAtScope !== undefined ? { expiresAtScope: record.expiresAtScope } : {}),
    ...(record.forgeEnforcedExpiry !== undefined
      ? { forgeEnforcedExpiry: record.forgeEnforcedExpiry }
      : {}),
  };
}

function clampGitTtlSec(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_GIT_LEASE_TTL_SEC;
  }
  return Math.min(MAX_GIT_LEASE_TTL_SEC, Math.max(MIN_TTL_SEC, Math.trunc(raw)));
}

function resolveGitRepoScopesFromResponse(
  data: z.infer<typeof GitLeaseActiveOrIssuedResponseSchema>,
  fallbackSlugs: readonly string[],
): string[] | null {
  let candidates: readonly string[] = fallbackSlugs;
  if (data.repo_scopes && data.repo_scopes.length > 0) {
    candidates = data.repo_scopes;
  } else if (data.repo_slugs && data.repo_slugs.length > 0) {
    candidates = data.repo_slugs;
  } else if (data.granted_scopes && data.granted_scopes.length > 0) {
    candidates = data.granted_scopes;
  }
  return normalizeAndValidateRepoSlugs(candidates);
}

const GIT_REDEEM_FATAL_401_CODES = new Set([
  "UNAUTHORIZED",
  "REDEEM_TOKEN_REQUIRED",
  "INVALID_REDEEM_TOKEN",
]);

const GIT_REDEEM_FATAL_403_CODES = new Set([
  "LEASE_REVOKED",
  "LEASE_EXPIRED",
  "LEASE_NOT_ACTIVE",
  "LEASE_ENV_MISMATCH",
  "MEMBER_INACTIVE",
  "ENV_MEMBERSHIP_REVOKED",
  "ENV_OWNER_REQUIRED",
  "GIT_CREDENTIAL_NOT_CONFIGURED",
  "GIT_CREDENTIAL_FORBIDDEN",
]);

function shouldInvalidateGitLeaseOnRedeemError(statusCode: number, code: string): boolean {
  if (code === "REPO_SCOPE_DENIED") {
    return false;
  }
  if (statusCode === 401) {
    return true;
  }
  if (statusCode === 403) {
    return true;
  }
  return GIT_REDEEM_FATAL_401_CODES.has(code) || GIT_REDEEM_FATAL_403_CODES.has(code);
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

const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const EXTRA_PAT_RE =
  /\b(?:gtp|gitea_pat|tea_pat|pk_live|pk_test|rk_live|rk_test)[_-][A-Za-z0-9_-]{12,}\b/gi;
const INLINE_SECRET_KV_RE =
  /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?key|secret|token|pat)\s*[:=]\s*)(["'`]?)([^\s"'`,;]{6,})(\2)/gi;
const SENSITIVE_UNIX_PATH_RE =
  /(^|[\s"'`(=:])(\/(?:Users|home|root|etc|var\/secrets|run\/secrets)\/[^\s"'`,;)\]]+)/g;
const SENSITIVE_HOME_PATH_RE =
  /(^|[\s"'`(=:])(~\/(?:\.ssh|\.aws|\.gnupg|\.config|\.paseo|\.env)[^\s"'`,;)\]]*)/g;
const SENSITIVE_WIN_PATH_RE = /\b([A-Za-z]:\\Users\\[^\s"'`,;)\]]+)/gi;
const NON_SECRET_KV_VALUES = new Set([
  "[redacted]",
  "[redacted_token]",
  "[redacted_jwt]",
  "[redacted_key]",
  "[redacted_private_key]",
  "[redacted_path]",
  "none",
  "null",
  "true",
  "false",
  "empty",
]);

function truncateUtf16Safe(text: string, maxLength: number): string {
  if (maxLength <= 0) {
    return "";
  }
  if (text.length <= maxLength) {
    return text;
  }
  let end = maxLength;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end).trim();
}

function stripControlChars(raw: string, preserveWhitespace: boolean): string {
  if (preserveWhitespace) {
    return raw.replace(/\p{Cc}|\p{Cf}/gu, (ch) =>
      ch === "\t" || ch === "\n" || ch === "\r" ? ch : "",
    );
  }
  return raw.replace(/\p{Cc}|\p{Cf}/gu, "");
}

/**
 * Sanitizes human-readable lease metadata before sending to Hub:
 * redacts credentials/tokens/JWTs/PATs/secret assignments and sensitive absolute paths,
 * strips control characters, collapses whitespace/newlines, and truncates safely.
 * Returns `undefined` when empty so callers omit the JSON key entirely.
 */
export function sanitizeLeaseMetadataField(
  raw: string | null | undefined,
  maxLength: number,
): string | undefined {
  if (typeof raw !== "string" || maxLength <= 0) {
    return undefined;
  }
  // Redact before and after stripping control/format chars so multi-line PEM blocks
  // are caught on pass 1 and control-char-split tokens (e.g. `gh\u0007p_...`) on pass 2.
  let out = redactSecrets(stripControlChars(redactSecrets(raw), true))
    .replace(/cdah_env_\S*/gi, "[REDACTED]")
    .replace(/X-Lease-Redeem-Token:\s*\S+/gi, "X-Lease-Redeem-Token: [REDACTED]")
    .replace(/\b(Bearer\s+)(\S+)/gi, (full, prefix: string, value: string) =>
      value.toLowerCase() === "[redacted]" ? full : `${prefix}[REDACTED]`,
    )
    .replace(JWT_TOKEN_RE, "[REDACTED_JWT]")
    .replace(EXTRA_PAT_RE, "[REDACTED_TOKEN]")
    .replace(
      INLINE_SECRET_KV_RE,
      (full, prefix: string, openQuote: string, value: string, closeQuote: string) => {
        const normalized = value.replace(/[.:?!]+$/, "").toLowerCase();
        if (NON_SECRET_KV_VALUES.has(normalized)) {
          return full;
        }
        return `${prefix}${openQuote}[REDACTED]${closeQuote}`;
      },
    )
    .replace(SENSITIVE_UNIX_PATH_RE, "$1[REDACTED_PATH]")
    .replace(SENSITIVE_HOME_PATH_RE, "$1[REDACTED_PATH]")
    .replace(SENSITIVE_WIN_PATH_RE, "[REDACTED_PATH]")
    .replace(/\s+/g, " ")
    .trim();

  if (!out) {
    return undefined;
  }
  out = truncateUtf16Safe(out, maxLength);
  return out.length > 0 ? out : undefined;
}

/**
 * Validates and trims an opaque `replaces_lease_id` metadata value.
 * Returns `undefined` when missing, empty, too long, contains whitespace, or resembles a credential.
 */
export function sanitizeLeaseIdMetadata(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = stripControlChars(raw, false).trim();
  if (!cleaned || /\s/.test(cleaned) || cleaned.length > MAX_LEASE_REPLACES_ID_LENGTH) {
    return undefined;
  }
  if (
    /^cdah_env_/i.test(cleaned) ||
    redactSecrets(cleaned) !== cleaned ||
    JWT_TOKEN_RE.test(cleaned) ||
    EXTRA_PAT_RE.test(cleaned)
  ) {
    JWT_TOKEN_RE.lastIndex = 0;
    EXTRA_PAT_RE.lastIndex = 0;
    return undefined;
  }
  JWT_TOKEN_RE.lastIndex = 0;
  EXTRA_PAT_RE.lastIndex = 0;
  return cleaned;
}

// Note: Hub `REQUEST_EPHEMERAL_KEY_BODY_SCHEMA` uses Zod `.strict()`.
// Older Hub versions (<= v3.3.60-beta.49) reject these optional P2 fields with HTTP 400.
// Deployment order: release CoDevAI/codevai-hub P2 before rolling out or reloading Team Collab.
function applyLeaseHumanMetadata(
  body: Record<string, unknown>,
  meta: {
    botName?: string;
    workspaceName?: string;
    taskTitle?: string;
    replacesLeaseId?: string;
  },
): void {
  const botName = sanitizeLeaseMetadataField(meta.botName, MAX_LEASE_BOT_NAME_LENGTH);
  if (botName !== undefined) {
    body.bot_name = botName;
  }
  const workspaceName = sanitizeLeaseMetadataField(
    meta.workspaceName,
    MAX_LEASE_WORKSPACE_NAME_LENGTH,
  );
  if (workspaceName !== undefined) {
    body.workspace_name = workspaceName;
  }
  const taskTitle = sanitizeLeaseMetadataField(meta.taskTitle, MAX_LEASE_TASK_TITLE_LENGTH);
  if (taskTitle !== undefined) {
    body.task_title = taskTitle;
  }
  const replacesLeaseId = sanitizeLeaseIdMetadata(meta.replacesLeaseId);
  if (replacesLeaseId !== undefined) {
    body.replaces_lease_id = replacesLeaseId;
  }
}

const HUB_REPLACED_STATUS_CODES = new Set(["LEASE_EXPIRED", "LEASE_REVOKED"]);

const GIT_REPLACED_STATUS_CODES = new Set([
  "LEASE_EXPIRED",
  "LEASE_REVOKED",
  "LEASE_NOT_ACTIVE",
  "INVALID_REDEEM_TOKEN",
  "REDEEM_TOKEN_REQUIRED",
  "REDEEM_TOKEN_CONSUMED",
  "UNAUTHORIZED",
  "LEASE_ENV_MISMATCH",
]);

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
    .replace(/X-Lease-Redeem-Token:\s*\S+/gi, "X-Lease-Redeem-Token: [REDACTED]")
    .replace(/[\r\n]+/g, " ")
    .trim();
  if (out.length > MAX_ERROR_MESSAGE_LENGTH) {
    return out.slice(0, MAX_ERROR_MESSAGE_LENGTH);
  }
  return out;
}

function extractSafeErrorMessage(
  body: unknown,
  secretCredential: string,
  extraSecret?: string,
): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return undefined;
  }
  const rawError = (body as Record<string, unknown>).error;
  if (typeof rawError !== "string") {
    return undefined;
  }
  const cleaned = sanitizeText(rawError, secretCredential, extraSecret);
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
  private readonly explicitMaxPollAttempts?: number;
  private readonly maxPollDurationMs: number;
  private readonly pollGraceMs: number;
  private readonly offlineBackoffMs: number;
  private readonly onAuditLog?: (entry: LeaseAuditLogEvent) => void;

  private readonly activeLeases = new Map<string, ActiveLeaseRecord>();
  private readonly pendingApprovals = new Map<string, PendingApprovalRecord>();
  private readonly inFlight = new Map<string, Promise<HubLeaseResult>>();
  private readonly inFlightControllers = new Map<string, AbortController>();
  private readonly inFlightBotIds = new Map<string, string>();
  private readonly pollControllers = new Map<string, AbortController>();
  private readonly pollBotIds = new Map<string, string>();
  private readonly lastStatuses = new Map<string, HubLeaseStatusSummaryEntry>();
  private readonly revocationVersionByKey = new Map<string, number>();

  // Independent in-memory state machine for `lease_kind: "git_gitea"` leases.
  // Never mixed with `hub` lease records or `token` fields.
  private readonly gitActiveLeases = new Map<string, ActiveGitLeaseRecord>();
  private readonly gitPendingApprovals = new Map<string, PendingGitApprovalRecord>();
  private readonly gitInFlight = new Map<string, Promise<GitLeaseResult>>();
  private readonly gitInFlightControllers = new Map<string, AbortController>();
  private readonly gitInFlightBotIds = new Map<string, string>();
  private readonly gitInFlightMeta = new Map<string, GitCacheKeyMeta>();
  private readonly gitPollControllers = new Map<string, AbortController>();
  private readonly gitPollBotIds = new Map<string, string>();
  private readonly gitRevocationVersionByKey = new Map<string, number>();
  private readonly lastGitStatuses = new Map<string, GitLeaseStatusSummaryEntry>();
  private readonly lastGitStatusSeq = new Map<string, number>();
  private gitStatusSeqCounter = 0;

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
    this.explicitMaxPollAttempts =
      options.maxPollAttempts !== undefined
        ? Math.max(1, Math.trunc(options.maxPollAttempts))
        : undefined;
    this.maxPollDurationMs = Math.max(
      1_000,
      Math.trunc(options.maxPollDurationMs ?? DEFAULT_MAX_POLL_DURATION_MS),
    );
    this.pollGraceMs = Math.max(0, Math.trunc(options.pollGraceMs ?? DEFAULT_POLL_GRACE_MS));
    this.offlineBackoffMs = Math.max(0, options.offlineBackoffMs ?? DEFAULT_OFFLINE_BACKOFF_MS);
    this.onAuditLog = options.onAuditLog;
  }

  private emitAuditLog(entry: LeaseAuditLogEvent): void {
    try {
      if (this.onAuditLog) {
        this.onAuditLog(entry);
        return;
      }
      console.info(`[TeamCollab][Lease] ${formatLeaseAuditLogLine(entry)}`);
    } catch {
      // Never allow audit log sinks to break lease lifecycle transitions.
    }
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

  static buildGitCacheKey(
    hubUrl: string,
    envId: number,
    botId: string,
    memberUserId: number,
    repoSlugs: readonly string[],
  ): string {
    const normalized = normalizeAndValidateRepoSlugs(repoSlugs);
    const keySlugs = normalized
      ? normalized
      : Array.from(new Set(repoSlugs.map((s) => s.trim().toLowerCase()).filter(Boolean))).sort(
          (a, b) => a.localeCompare(b),
        );
    return `git_gitea|${hubUrl}|${envId}|${botId}|${memberUserId}|${keySlugs.join(",")}`;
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
          ...(existingPending.approvalExpiresAt
            ? { approvalExpiresAt: existingPending.approvalExpiresAt }
            : {}),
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

    const lastStatus = this.lastStatuses.get(cacheKey);
    const lastInvalidatedLeaseId =
      lastStatus?.leaseId &&
      (lastStatus.status === "expired" ||
        (lastStatus.code !== undefined && HUB_REPLACED_STATUS_CODES.has(lastStatus.code)))
        ? lastStatus.leaseId
        : undefined;
    const replacesLeaseId =
      request.replacesLeaseId ??
      lastInvalidatedLeaseId ??
      (stillValidActive ? undefined : supersededLeaseId);

    const promise = this.acquireLeaseInternal({
      meta,
      hostId,
      creds: credResult.hub,
      blueprintId: binding.blueprintId,
      ttlSec: request.ttlSec,
      maxCostUsd: request.maxCostUsd,
      purpose: request.purpose,
      processChain: request.processChain,
      botName: request.botName,
      workspaceName: request.workspaceName,
      taskTitle: request.taskTitle,
      replacesLeaseId,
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
        ...(entry.approvalExpiresAt !== undefined
          ? { approvalExpiresAt: entry.approvalExpiresAt }
          : {}),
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
      targets.push({
        hubUrl: active.hubUrl,
        envId: active.envId,
        leaseId: active.leaseId,
        leaseKind: "hub",
      });
      this.activeLeases.delete(cacheKey);
    }
    const pending = this.pendingApprovals.get(cacheKey);
    if (pending) {
      hubEnvKeysToClear.add(buildHubEnvKey(pending.hubUrl, pending.envId));
      if (pending.leaseId && pending.leaseId !== active?.leaseId) {
        targets.push({
          hubUrl: pending.hubUrl,
          envId: pending.envId,
          leaseId: pending.leaseId,
          leaseKind: "hub",
        });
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
          targets.push({
            hubUrl: active.hubUrl,
            envId: active.envId,
            leaseId: active.leaseId,
            leaseKind: "hub",
          });
        }
      }
      this.activeLeases.delete(key);

      const pending = this.pendingApprovals.get(key);
      if (pending) {
        hubEnvKeysToClear.add(buildHubEnvKey(pending.hubUrl, pending.envId));
        if (pending.leaseId && !seenLeaseIds.has(pending.leaseId)) {
          seenLeaseIds.add(pending.leaseId);
          targets.push({
            hubUrl: pending.hubUrl,
            envId: pending.envId,
            leaseId: pending.leaseId,
            leaseKind: "hub",
          });
        }
      }
      this.pendingApprovals.delete(key);

      const lastStatus = this.lastStatuses.get(key);
      if (lastStatus) {
        hubEnvKeysToClear.add(buildHubEnvKey(lastStatus.hubUrl, lastStatus.envId));
      }
      this.lastStatuses.delete(key);
    }

    const matchingGitKeys = new Set<string>();
    for (const [key, rec] of this.gitActiveLeases.entries()) {
      if (rec.botId === cleanBotId) matchingGitKeys.add(key);
    }
    for (const [key, rec] of this.gitPendingApprovals.entries()) {
      if (rec.botId === cleanBotId) matchingGitKeys.add(key);
    }
    for (const [key, rec] of this.lastGitStatuses.entries()) {
      if (rec.botId === cleanBotId) matchingGitKeys.add(key);
    }
    for (const [key, ownerBotId] of this.gitInFlightBotIds.entries()) {
      if (ownerBotId === cleanBotId) matchingGitKeys.add(key);
    }
    for (const [key, ownerBotId] of this.gitPollBotIds.entries()) {
      if (ownerBotId === cleanBotId) matchingGitKeys.add(key);
    }

    for (const key of matchingGitKeys) {
      this.bumpGitRevocationVersion(key);
      this.abortGitInFlight(key);
      this.abortGitPoll(key);

      const active = this.gitActiveLeases.get(key);
      if (active) {
        hubEnvKeysToClear.add(buildHubEnvKey(active.hubUrl, active.envId));
        if (!seenLeaseIds.has(active.leaseId)) {
          seenLeaseIds.add(active.leaseId);
          targets.push({
            hubUrl: active.hubUrl,
            envId: active.envId,
            leaseId: active.leaseId,
            leaseKind: "git_gitea",
          });
        }
      }
      this.gitActiveLeases.delete(key);

      const pending = this.gitPendingApprovals.get(key);
      if (pending) {
        hubEnvKeysToClear.add(buildHubEnvKey(pending.hubUrl, pending.envId));
        if (pending.leaseId && !seenLeaseIds.has(pending.leaseId)) {
          seenLeaseIds.add(pending.leaseId);
          targets.push({
            hubUrl: pending.hubUrl,
            envId: pending.envId,
            leaseId: pending.leaseId,
            leaseKind: "git_gitea",
          });
        }
      }
      this.gitPendingApprovals.delete(key);

      const lastGitStatus = this.lastGitStatuses.get(key);
      if (lastGitStatus) {
        hubEnvKeysToClear.add(buildHubEnvKey(lastGitStatus.hubUrl, lastGitStatus.envId));
      }
      this.lastGitStatuses.delete(key);
      this.lastGitStatusSeq.delete(key);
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
    for (const controller of this.gitInFlightControllers.values()) {
      controller.abort();
    }
    for (const controller of this.gitPollControllers.values()) {
      controller.abort();
    }

    const targets: RevokeTarget[] = [];
    const seenLeaseIds = new Set<string>();
    for (const rec of this.activeLeases.values()) {
      if (!seenLeaseIds.has(rec.leaseId)) {
        seenLeaseIds.add(rec.leaseId);
        targets.push({
          hubUrl: rec.hubUrl,
          envId: rec.envId,
          leaseId: rec.leaseId,
          leaseKind: "hub",
        });
      }
    }
    for (const rec of this.pendingApprovals.values()) {
      if (rec.leaseId && !seenLeaseIds.has(rec.leaseId)) {
        seenLeaseIds.add(rec.leaseId);
        targets.push({
          hubUrl: rec.hubUrl,
          envId: rec.envId,
          leaseId: rec.leaseId,
          leaseKind: "hub",
        });
      }
    }
    for (const rec of this.gitActiveLeases.values()) {
      if (!seenLeaseIds.has(rec.leaseId)) {
        seenLeaseIds.add(rec.leaseId);
        targets.push({
          hubUrl: rec.hubUrl,
          envId: rec.envId,
          leaseId: rec.leaseId,
          leaseKind: "git_gitea",
        });
      }
    }
    for (const rec of this.gitPendingApprovals.values()) {
      if (rec.leaseId && !seenLeaseIds.has(rec.leaseId)) {
        seenLeaseIds.add(rec.leaseId);
        targets.push({
          hubUrl: rec.hubUrl,
          envId: rec.envId,
          leaseId: rec.leaseId,
          leaseKind: "git_gitea",
        });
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

    this.gitActiveLeases.clear();
    this.gitPendingApprovals.clear();
    this.gitInFlight.clear();
    this.gitInFlightControllers.clear();
    this.gitInFlightBotIds.clear();
    this.gitInFlightMeta.clear();
    this.gitPollControllers.clear();
    this.gitPollBotIds.clear();
    this.gitRevocationVersionByKey.clear();
    this.lastGitStatuses.clear();
    this.lastGitStatusSeq.clear();

    this.offlineUntilByHub.clear();

    await this.revokeTargetsBestEffort(targets);
  }

  async resolveGitLease(request: GitLeaseRequest): Promise<GitLeaseResult> {
    if (this.disposed) {
      return {
        status: "error",
        code: "BROKER_DISPOSED",
        message: "HubLeaseBroker has been disposed",
      };
    }

    if (
      typeof request.memberUserId !== "number" ||
      !Number.isSafeInteger(request.memberUserId) ||
      request.memberUserId <= 0
    ) {
      return {
        status: "error",
        code: "INVALID_MEMBER_USER_ID",
        message: "memberUserId must be a positive integer",
      };
    }

    const repoSlugs = normalizeAndValidateRepoSlugs(request.repoSlugs);
    if (!repoSlugs) {
      return {
        status: "error",
        code: "INVALID_REPO_SLUGS",
        message: `repoSlugs must contain 1..${MAX_GIT_LEASE_REPO_SLUGS} valid owner/repo entries`,
      };
    }

    const botId = request.botId.trim();
    const hostId = request.hostId.trim();
    if (!botId || !hostId) {
      return {
        status: "error",
        code: "INVALID_REQUEST",
        message: "botId and hostId are required",
      };
    }

    if (request.hubBinding && request.hubBinding.state !== "attached") {
      return {
        status: "error",
        code: "HUB_BINDING_NOT_ATTACHED",
        message: "Hub binding is not attached",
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
    if (!credHubUrl) {
      return {
        status: "error",
        code: "INVALID_HUB_URL",
        message: "Invalid host Hub credentials URL",
      };
    }

    const expectedHubUrlRaw = request.hubBinding?.hubUrl ?? request.hubUrl;
    if (expectedHubUrlRaw !== undefined) {
      const normalizedExpected = normalizeHubBaseUrl(expectedHubUrlRaw);
      if (!normalizedExpected) {
        return {
          status: "error",
          code: "INVALID_HUB_URL",
          message: "Invalid Hub URL",
        };
      }
      if (normalizedExpected !== credHubUrl) {
        return {
          status: "error",
          code: "HUB_URL_MISMATCH",
          message: "Requested hubUrl does not match host Hub credentials",
        };
      }
    }

    const expectedEnvId = request.hubBinding?.envId ?? request.envId;
    if (expectedEnvId !== undefined && expectedEnvId !== credResult.hub.envId) {
      return {
        status: "error",
        code: "HUB_ENV_MISMATCH",
        message: "Requested envId does not match host Hub credentials",
      };
    }

    const cacheKey = HubLeaseBroker.buildGitCacheKey(
      credHubUrl,
      credResult.hub.envId,
      botId,
      request.memberUserId,
      repoSlugs,
    );
    const meta: GitCacheKeyMeta = {
      cacheKey,
      hubUrl: credHubUrl,
      envId: credResult.hub.envId,
      botId,
      memberUserId: request.memberUserId,
      repoSlugs,
    };

    const nowMs = this.now();
    let supersededLeaseId: string | undefined;
    let stillValidActive: ActiveGitLeaseRecord | null = null;
    const existingActive = this.gitActiveLeases.get(cacheKey);
    if (existingActive) {
      const remainingMs = existingActive.expiresAtMs - nowMs;
      const refreshThresholdMs = Math.min(
        MAX_REFRESH_BUFFER_MS,
        Math.floor(existingActive.totalTtlMs * 0.2),
      );
      if (remainingMs > refreshThresholdMs) {
        return toActiveGitLeaseResult(existingActive);
      }
      supersededLeaseId = existingActive.leaseId;
      if (remainingMs > 0) {
        stillValidActive = existingActive;
      } else {
        this.gitActiveLeases.delete(cacheKey);
        this.bumpGitRevocationVersion(cacheKey);
        this.recordGitStatus(meta, {
          status: "expired",
          leaseId: existingActive.leaseId,
          ...(existingActive.approvalId ? { approvalId: existingActive.approvalId } : {}),
          expiresAt: existingActive.expiresAt,
          ttlSec: Math.max(1, Math.round(existingActive.totalTtlMs / 1000)),
          ...(existingActive.expiresAtScope !== undefined
            ? { expiresAtScope: existingActive.expiresAtScope }
            : {}),
          ...(existingActive.forgeEnforcedExpiry !== undefined
            ? { forgeEnforcedExpiry: existingActive.forgeEnforcedExpiry }
            : {}),
          code: "LEASE_EXPIRED",
        });
        this.emitAuditLog({
          event: "expire",
          leaseKind: "git_gitea",
          leaseId: existingActive.leaseId,
          ...(existingActive.approvalId ? { approvalId: existingActive.approvalId } : {}),
          ttlSec: Math.max(1, Math.round(existingActive.totalTtlMs / 1000)),
          code: "LEASE_EXPIRED",
          source: "resolve_check",
        });
      }
    }

    // Cross-session active reuse for same (hubUrl, envId, memberUserId) covering all requested repoSlugs.
    // Strictly isolated by memberUserId; evict any expired active leases encountered along the way.
    // Skipped when `disableCrossSessionReuse` is true (e.g. `bot_main_scoped` short-TTL isolation).
    if (!request.disableCrossSessionReuse) {
      const expiredCrossActives: ActiveGitLeaseRecord[] = [];
      let bestCrossActive: ActiveGitLeaseRecord | null = null;
      for (const rec of this.gitActiveLeases.values()) {
        if (rec.expiresAtMs <= nowMs) {
          expiredCrossActives.push(rec);
          continue;
        }
        if (rec.cacheKey === cacheKey) continue;
        if (
          rec.hubUrl !== credHubUrl ||
          rec.envId !== credResult.hub.envId ||
          rec.memberUserId !== request.memberUserId
        ) {
          continue;
        }
        if (!repoSlugs.every((slug) => rec.repoScopes.includes(slug))) {
          continue;
        }
        const recRefreshThresholdMs = Math.min(
          MAX_REFRESH_BUFFER_MS,
          Math.floor(rec.totalTtlMs * 0.2),
        );
        if (rec.expiresAtMs - nowMs <= recRefreshThresholdMs) {
          continue;
        }
        if (!bestCrossActive || rec.expiresAtMs > bestCrossActive.expiresAtMs) {
          bestCrossActive = rec;
        }
      }
      for (const expired of expiredCrossActives) {
        this.expireLocalGitLease(expired);
      }
      if (bestCrossActive) {
        this.emitAuditLog({
          event: "reuse",
          leaseKind: "git_gitea",
          leaseId: bestCrossActive.leaseId,
          ...(bestCrossActive.approvalId ? { approvalId: bestCrossActive.approvalId } : {}),
          repoCount: repoSlugs.length,
          ttlSec: Math.max(1, Math.round(bestCrossActive.totalTtlMs / 1000)),
          ok: true,
          source: "cross_session_active",
        });
        return toActiveGitLeaseResult(bestCrossActive);
      }
    }

    const existingPending = this.gitPendingApprovals.get(cacheKey);
    if (existingPending) {
      if (existingPending.expiresAtMs > nowMs) {
        if (stillValidActive) {
          return toActiveGitLeaseResult(stillValidActive);
        }
        return {
          status: "pending_approval",
          approvalId: existingPending.approvalId,
          ...(existingPending.leaseId ? { leaseId: existingPending.leaseId } : {}),
          expiresAt: existingPending.expiresAt,
          ...(existingPending.approvalExpiresAt
            ? { approvalExpiresAt: existingPending.approvalExpiresAt }
            : {}),
          ttlSec: existingPending.requestedTtlSec,
          provider: existingPending.provider,
          hubUrl: existingPending.hubUrl,
        };
      }
      this.expireLocalPendingGitApproval(existingPending, "resolve_check");
    }

    // Cross-session pending deduplication for same (hubUrl, envId, memberUserId) covering all requested repoSlugs.
    if (!request.disableCrossSessionReuse) {
      const expiredCrossPendings: PendingGitApprovalRecord[] = [];
      let bestCrossPending: PendingGitApprovalRecord | null = null;
      for (const rec of this.gitPendingApprovals.values()) {
        if (rec.expiresAtMs <= nowMs) {
          expiredCrossPendings.push(rec);
          continue;
        }
        if (rec.cacheKey === cacheKey) continue;
        if (
          rec.hubUrl !== credHubUrl ||
          rec.envId !== credResult.hub.envId ||
          rec.memberUserId !== request.memberUserId
        ) {
          continue;
        }
        if (!repoSlugs.every((slug) => rec.repoSlugs.includes(slug))) {
          continue;
        }
        if (!bestCrossPending || rec.expiresAtMs > bestCrossPending.expiresAtMs) {
          bestCrossPending = rec;
        }
      }
      for (const expired of expiredCrossPendings) {
        this.expireLocalPendingGitApproval(expired, "resolve_check");
      }
      if (bestCrossPending) {
        if (stillValidActive) {
          return toActiveGitLeaseResult(stillValidActive);
        }
        return {
          status: "pending_approval",
          approvalId: bestCrossPending.approvalId,
          ...(bestCrossPending.leaseId ? { leaseId: bestCrossPending.leaseId } : {}),
          expiresAt: bestCrossPending.expiresAt,
          ...(bestCrossPending.approvalExpiresAt
            ? { approvalExpiresAt: bestCrossPending.approvalExpiresAt }
            : {}),
          ttlSec: bestCrossPending.requestedTtlSec,
          provider: bestCrossPending.provider,
          hubUrl: bestCrossPending.hubUrl,
        };
      }
    }

    const hubEnvKey = buildHubEnvKey(credHubUrl, credResult.hub.envId);
    const backoff = this.offlineUntilByHub.get(hubEnvKey);
    if (backoff) {
      if (nowMs < backoff.expiresAtMs) {
        if (stillValidActive) {
          return toActiveGitLeaseResult(stillValidActive);
        }
        this.recordGitStatus(meta, {
          status: "offline",
          code: backoff.code,
          ...(backoff.message ? { message: backoff.message } : {}),
        });
        return {
          status: "offline",
          code: backoff.code,
          ...(backoff.message ? { message: backoff.message } : {}),
          hubUrl: credHubUrl,
        };
      }
      this.offlineUntilByHub.delete(hubEnvKey);
    }

    const existingInFlight = this.gitInFlight.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    for (const [inFlightKey, inFlightMeta] of this.gitInFlightMeta.entries()) {
      if (
        inFlightMeta.hubUrl === credHubUrl &&
        inFlightMeta.envId === credResult.hub.envId &&
        inFlightMeta.memberUserId === request.memberUserId &&
        repoSlugs.every((slug) => inFlightMeta.repoSlugs.includes(slug))
      ) {
        const sharedInFlight = this.gitInFlight.get(inFlightKey);
        if (sharedInFlight) {
          return sharedInFlight;
        }
      }
    }

    const lastGitStatus = this.lastGitStatuses.get(cacheKey);
    const lastInvalidatedLeaseId =
      lastGitStatus?.leaseId &&
      (lastGitStatus.status === "expired" ||
        lastGitStatus.status === "revoked" ||
        (lastGitStatus.code !== undefined && GIT_REPLACED_STATUS_CODES.has(lastGitStatus.code)))
        ? lastGitStatus.leaseId
        : undefined;
    const replacesLeaseId =
      request.replacesLeaseId ??
      lastInvalidatedLeaseId ??
      (stillValidActive ? undefined : supersededLeaseId);

    const promise = this.acquireGitLeaseInternal({
      meta,
      hostId,
      creds: credResult.hub,
      ttlSec: request.ttlSec,
      purpose: request.purpose,
      botName: request.botName,
      workspaceName: request.workspaceName,
      taskTitle: request.taskTitle,
      replacesLeaseId,
      supersededLeaseId,
    });
    this.gitInFlight.set(cacheKey, promise);
    this.gitInFlightBotIds.set(cacheKey, botId);
    this.gitInFlightMeta.set(cacheKey, meta);

    try {
      return await promise;
    } finally {
      if (this.gitInFlight.get(cacheKey) === promise) {
        this.gitInFlight.delete(cacheKey);
        this.gitInFlightBotIds.delete(cacheKey);
        this.gitInFlightMeta.delete(cacheKey);
      }
    }
  }

  getActiveGitLease(query: GitLeaseLookupQuery): ActiveGitLeaseInfo | null {
    if (this.disposed) {
      return null;
    }

    const nowMs = this.now();
    const normalizedRepoSlug =
      query.repoSlug !== undefined ? normalizeAndValidateRepoSlug(query.repoSlug) : undefined;
    if (query.repoSlug !== undefined && !normalizedRepoSlug) {
      return null;
    }
    const normalizedHubUrl =
      query.hubUrl !== undefined ? normalizeHubBaseUrl(query.hubUrl) : undefined;
    if (query.hubUrl !== undefined && !normalizedHubUrl) {
      return null;
    }
    const cleanBotId = query.botId?.trim();
    const cleanLeaseId = query.leaseId?.trim();

    if (query.cacheKey !== undefined) {
      const rec = this.gitActiveLeases.get(query.cacheKey);
      if (!rec) {
        return null;
      }
      if (nowMs >= rec.expiresAtMs) {
        this.expireLocalGitLease(rec);
        return null;
      }
      if (cleanLeaseId && rec.leaseId !== cleanLeaseId) return null;
      if (query.memberUserId !== undefined && rec.memberUserId !== query.memberUserId) return null;
      if (cleanBotId && rec.botId !== cleanBotId) return null;
      if (normalizedHubUrl && rec.hubUrl !== normalizedHubUrl) return null;
      if (query.envId !== undefined && rec.envId !== query.envId) return null;
      if (normalizedRepoSlug && !rec.repoScopes.includes(normalizedRepoSlug)) return null;
      return toActiveGitLeaseInfo(rec);
    }

    const expiredRecords: ActiveGitLeaseRecord[] = [];
    let best: ActiveGitLeaseRecord | null = null;
    for (const rec of this.gitActiveLeases.values()) {
      if (nowMs >= rec.expiresAtMs) {
        expiredRecords.push(rec);
        continue;
      }
      if (cleanLeaseId && rec.leaseId !== cleanLeaseId) continue;
      if (query.memberUserId !== undefined && rec.memberUserId !== query.memberUserId) continue;
      if (cleanBotId && rec.botId !== cleanBotId) continue;
      if (normalizedHubUrl && rec.hubUrl !== normalizedHubUrl) continue;
      if (query.envId !== undefined && rec.envId !== query.envId) continue;
      if (normalizedRepoSlug && !rec.repoScopes.includes(normalizedRepoSlug)) continue;
      if (!best || rec.expiresAtMs > best.expiresAtMs) {
        best = rec;
      }
    }

    for (const expired of expiredRecords) {
      this.expireLocalGitLease(expired);
    }

    return best ? toActiveGitLeaseInfo(best) : null;
  }

  getPendingGitApproval(query: GitLeaseLookupQuery = {}): GitLeaseStatusSummaryEntry | null {
    if (this.disposed) {
      return null;
    }
    return this.findBestLivePendingGitApproval(query, this.now());
  }

  private findBestLivePendingGitApproval(
    query: GitLeaseLookupQuery,
    nowMs: number,
  ): GitLeaseStatusSummaryEntry | null {
    const normalizedRepoSlug =
      query.repoSlug !== undefined ? normalizeAndValidateRepoSlug(query.repoSlug) : undefined;
    if (query.repoSlug !== undefined && !normalizedRepoSlug) {
      return null;
    }
    const normalizedHubUrl =
      query.hubUrl !== undefined ? normalizeHubBaseUrl(query.hubUrl) : undefined;
    if (query.hubUrl !== undefined && !normalizedHubUrl) {
      return null;
    }
    const cleanBotId = query.botId?.trim();
    const cleanLeaseId = query.leaseId?.trim();

    const toPendingStatusEntry = (
      rec: PendingGitApprovalRecord,
      updatedAt: string,
    ): GitLeaseStatusSummaryEntry => ({
      cacheKey: rec.cacheKey,
      hubUrl: rec.hubUrl,
      envId: rec.envId,
      botId: rec.botId,
      memberUserId: rec.memberUserId,
      repoSlugs: [...rec.repoSlugs],
      status: "pending_approval",
      approvalId: rec.approvalId,
      ...(rec.leaseId ? { leaseId: rec.leaseId } : {}),
      expiresAt: rec.expiresAt,
      ...(rec.approvalExpiresAt ? { approvalExpiresAt: rec.approvalExpiresAt } : {}),
      ttlSec: rec.requestedTtlSec,
      provider: rec.provider,
      updatedAt,
    });

    if (query.cacheKey !== undefined) {
      const rec = this.gitPendingApprovals.get(query.cacheKey);
      if (!rec) {
        return null;
      }
      if (rec.expiresAtMs <= nowMs) {
        this.expireLocalPendingGitApproval(rec, "status_check");
        return null;
      }
      if (cleanLeaseId && rec.leaseId !== cleanLeaseId) return null;
      if (query.memberUserId !== undefined && rec.memberUserId !== query.memberUserId) return null;
      if (cleanBotId && rec.botId !== cleanBotId) return null;
      if (normalizedHubUrl && rec.hubUrl !== normalizedHubUrl) return null;
      if (query.envId !== undefined && rec.envId !== query.envId) return null;
      if (normalizedRepoSlug && !rec.repoSlugs.includes(normalizedRepoSlug)) return null;
      const stored = this.lastGitStatuses.get(rec.cacheKey);
      return toPendingStatusEntry(rec, stored?.updatedAt ?? new Date(nowMs).toISOString());
    }

    const isNewer = (aTs: number, aSeq: number, bTs: number, bSeq: number): boolean =>
      aTs > bTs || (aTs === bTs && aSeq > bSeq);

    let bestLivePending: {
      rec: PendingGitApprovalRecord;
      ts: number;
      seq: number;
      updatedAt: string;
    } | null = null;
    for (const rec of Array.from(this.gitPendingApprovals.values())) {
      if (rec.expiresAtMs <= nowMs) {
        this.expireLocalPendingGitApproval(rec, "status_check");
        continue;
      }
      if (cleanLeaseId && rec.leaseId !== cleanLeaseId) continue;
      if (query.memberUserId !== undefined && rec.memberUserId !== query.memberUserId) continue;
      if (cleanBotId && rec.botId !== cleanBotId) continue;
      if (normalizedHubUrl && rec.hubUrl !== normalizedHubUrl) continue;
      if (query.envId !== undefined && rec.envId !== query.envId) continue;
      if (normalizedRepoSlug && !rec.repoSlugs.includes(normalizedRepoSlug)) continue;
      const stored = this.lastGitStatuses.get(rec.cacheKey);
      const updatedAt = stored?.updatedAt ?? new Date(nowMs).toISOString();
      const rawTs = Date.parse(updatedAt);
      const ts = Number.isFinite(rawTs) ? rawTs : nowMs;
      const seq = this.lastGitStatusSeq.get(rec.cacheKey) ?? 0;
      if (
        !bestLivePending ||
        rec.expiresAtMs > bestLivePending.rec.expiresAtMs ||
        (rec.expiresAtMs === bestLivePending.rec.expiresAtMs &&
          isNewer(ts, seq, bestLivePending.ts, bestLivePending.seq))
      ) {
        bestLivePending = { rec, ts, seq, updatedAt };
      }
    }
    if (!bestLivePending) {
      return null;
    }
    return toPendingStatusEntry(bestLivePending.rec, bestLivePending.updatedAt);
  }

  getLatestGitLeaseStatus(query: GitLeaseLookupQuery = {}): GitLeaseStatusSummaryEntry | null {
    const nowMs = this.now();
    const normalizeEntry = (entry: GitLeaseStatusSummaryEntry): GitLeaseStatusSummaryEntry => {
      if (entry.status === "pending_approval") {
        const expStr = entry.approvalExpiresAt ?? entry.expiresAt;
        const expMs = expStr ? Date.parse(expStr) : Number.NaN;
        if (Number.isFinite(expMs) && expMs <= nowMs) {
          const pendingRec = this.gitPendingApprovals.get(entry.cacheKey);
          if (pendingRec && pendingRec.approvalId === entry.approvalId) {
            this.expireLocalPendingGitApproval(pendingRec, "status_check");
          }
          return {
            ...entry,
            repoSlugs: [...entry.repoSlugs],
            status: "expired",
            code: "APPROVAL_EXPIRED",
          };
        }
      } else if (entry.status === "active") {
        const expMs = entry.expiresAt ? Date.parse(entry.expiresAt) : Number.NaN;
        if (Number.isFinite(expMs) && expMs <= nowMs) {
          return {
            ...entry,
            repoSlugs: [...entry.repoSlugs],
            status: "expired",
            code: "LEASE_EXPIRED",
          };
        }
      }
      return { ...entry, repoSlugs: [...entry.repoSlugs] };
    };

    if (query.cacheKey !== undefined) {
      const direct = this.lastGitStatuses.get(query.cacheKey);
      return direct ? normalizeEntry(direct) : null;
    }

    const normalizedRepoSlug =
      query.repoSlug !== undefined ? normalizeAndValidateRepoSlug(query.repoSlug) : undefined;
    if (query.repoSlug !== undefined && !normalizedRepoSlug) {
      return null;
    }
    const normalizedHubUrl =
      query.hubUrl !== undefined ? normalizeHubBaseUrl(query.hubUrl) : undefined;
    if (query.hubUrl !== undefined && !normalizedHubUrl) {
      return null;
    }
    const cleanBotId = query.botId?.trim();
    const cleanLeaseId = query.leaseId?.trim();

    const isNewer = (aTs: number, aSeq: number, bTs: number, bSeq: number): boolean =>
      aTs > bTs || (aTs === bTs && aSeq > bSeq);

    type RankedStatus = { entry: GitLeaseStatusSummaryEntry; ts: number; seq: number };
    let latest: RankedStatus | null = null;

    for (const entry of Array.from(this.lastGitStatuses.values())) {
      if (cleanLeaseId && entry.leaseId !== cleanLeaseId) continue;
      if (query.memberUserId !== undefined && entry.memberUserId !== query.memberUserId) continue;
      if (cleanBotId && entry.botId !== cleanBotId) continue;
      if (normalizedHubUrl && entry.hubUrl !== normalizedHubUrl) continue;
      if (query.envId !== undefined && entry.envId !== query.envId) continue;
      if (normalizedRepoSlug && !entry.repoSlugs.includes(normalizedRepoSlug)) continue;
      const rawTs = Date.parse(entry.updatedAt);
      const ts = Number.isFinite(rawTs) ? rawTs : 0;
      const seq = this.lastGitStatusSeq.get(entry.cacheKey) ?? 0;
      const normalized = normalizeEntry(entry);
      const candidate: RankedStatus = { entry: normalized, ts, seq };
      if (!latest || isNewer(candidate.ts, candidate.seq, latest.ts, latest.seq)) {
        latest = candidate;
      }
    }

    // If an older session's lease expired lazily (or another session recorded a transient
    // error/offline) while a live pending approval exists for the queried scope, surface the
    // live pending approval. Never entered when `latest` is `revoked` so revocation ordering
    // stays fail-closed.
    if (
      !latest ||
      latest.entry.status === "expired" ||
      latest.entry.status === "error" ||
      latest.entry.status === "offline"
    ) {
      const livePending = this.findBestLivePendingGitApproval(query, nowMs);
      if (livePending) {
        return livePending;
      }
    }

    return latest ? latest.entry : null;
  }

  getGitStatusSummary(): GitLeaseStatusSummaryEntry[] {
    const out: GitLeaseStatusSummaryEntry[] = [];
    for (const entry of this.lastGitStatuses.values()) {
      out.push({
        ...entry,
        repoSlugs: [...entry.repoSlugs],
      });
    }
    return out;
  }

  async revokeGitLease(keyOrLeaseId: string): Promise<void> {
    const cleanKey = keyOrLeaseId.trim();
    if (!cleanKey) {
      return;
    }

    const matchingKeys = new Set<string>();
    if (
      this.gitActiveLeases.has(cleanKey) ||
      this.gitPendingApprovals.has(cleanKey) ||
      this.gitInFlight.has(cleanKey) ||
      this.gitInFlightMeta.has(cleanKey) ||
      this.gitPollControllers.has(cleanKey) ||
      this.lastGitStatuses.has(cleanKey)
    ) {
      matchingKeys.add(cleanKey);
    }
    for (const [key, rec] of this.gitActiveLeases.entries()) {
      if (rec.leaseId === cleanKey) matchingKeys.add(key);
    }
    for (const [key, rec] of this.gitPendingApprovals.entries()) {
      if (rec.leaseId === cleanKey || rec.approvalId === cleanKey) matchingKeys.add(key);
    }
    for (const [key, rec] of this.lastGitStatuses.entries()) {
      if (rec.leaseId === cleanKey || rec.approvalId === cleanKey) matchingKeys.add(key);
    }

    const targets: RevokeTarget[] = [];
    const seenLeaseIds = new Set<string>();
    const hubEnvKeysToClear = new Set<string>();

    for (const key of matchingKeys) {
      this.bumpGitRevocationVersion(key);
      this.abortGitInFlight(key);
      this.abortGitPoll(key);

      let meta: GitCacheKeyMeta | null = null;
      let revokedLeaseId: string | undefined;
      let revokedApprovalId: string | undefined;

      const active = this.gitActiveLeases.get(key);
      if (active) {
        meta = active;
        revokedLeaseId = active.leaseId;
        revokedApprovalId = active.approvalId;
        hubEnvKeysToClear.add(buildHubEnvKey(active.hubUrl, active.envId));
        if (!seenLeaseIds.has(active.leaseId)) {
          seenLeaseIds.add(active.leaseId);
          targets.push({
            hubUrl: active.hubUrl,
            envId: active.envId,
            leaseId: active.leaseId,
            leaseKind: "git_gitea",
          });
        }
        this.gitActiveLeases.delete(key);
      }

      const pending = this.gitPendingApprovals.get(key);
      if (pending) {
        if (!meta) meta = pending;
        revokedApprovalId = revokedApprovalId ?? pending.approvalId;
        revokedLeaseId = revokedLeaseId ?? pending.leaseId;
        hubEnvKeysToClear.add(buildHubEnvKey(pending.hubUrl, pending.envId));
        if (pending.leaseId && !seenLeaseIds.has(pending.leaseId)) {
          seenLeaseIds.add(pending.leaseId);
          targets.push({
            hubUrl: pending.hubUrl,
            envId: pending.envId,
            leaseId: pending.leaseId,
            leaseKind: "git_gitea",
          });
        }
        this.gitPendingApprovals.delete(key);
      }

      const prevStatus = this.lastGitStatuses.get(key);
      if (prevStatus) {
        hubEnvKeysToClear.add(buildHubEnvKey(prevStatus.hubUrl, prevStatus.envId));
        if (!meta) {
          meta = {
            cacheKey: prevStatus.cacheKey,
            hubUrl: prevStatus.hubUrl,
            envId: prevStatus.envId,
            botId: prevStatus.botId,
            memberUserId: prevStatus.memberUserId,
            repoSlugs: prevStatus.repoSlugs,
          };
        }
        revokedLeaseId = revokedLeaseId ?? prevStatus.leaseId;
        revokedApprovalId = revokedApprovalId ?? prevStatus.approvalId;
      }

      if (meta && !this.disposed) {
        this.recordGitStatus(meta, {
          status: "revoked",
          ...(revokedLeaseId ? { leaseId: revokedLeaseId } : {}),
          ...(revokedApprovalId ? { approvalId: revokedApprovalId } : {}),
          code: "LEASE_REVOKED",
        });
      }
    }

    for (const hubEnvKey of hubEnvKeysToClear) {
      this.offlineUntilByHub.delete(hubEnvKey);
    }

    await this.revokeTargetsBestEffort(targets);
  }

  async redeemGitCredential(input: RedeemGitCredentialInput): Promise<RedeemGitCredentialResult> {
    if (this.disposed) {
      return {
        ok: false,
        code: "BROKER_DISPOSED",
        message: "HubLeaseBroker has been disposed",
      };
    }

    const leaseId = input.leaseId.trim();
    if (!isValidPathId(leaseId)) {
      return {
        ok: false,
        code: "INVALID_LEASE_ID",
        message: "Invalid git lease ID",
      };
    }

    const normalizedRepoSlug = normalizeAndValidateRepoSlug(input.repoSlug);
    if (!normalizedRepoSlug) {
      return {
        ok: false,
        code: "INVALID_REPO_SLUG",
        message: "Invalid owner/repo slug",
      };
    }

    const record = this.findActiveGitLeaseRecordByLeaseId(leaseId);
    if (!record) {
      return {
        ok: false,
        code: "LEASE_MISSING",
        message: "No active git lease found in memory",
      };
    }

    // Fail-closed locally before sending any network request if the lease is expired.
    if (this.now() >= record.expiresAtMs) {
      this.expireLocalGitLease(record);
      return {
        ok: false,
        code: "LEASE_EXPIRED",
        message: "Git lease has expired locally",
        leaseInvalidated: true,
        ...(record.approvalId ? { approvalId: record.approvalId } : {}),
        hubUrl: record.hubUrl,
        ...(record.expiresAtScope !== undefined ? { expiresAtScope: record.expiresAtScope } : {}),
        ...(record.forgeEnforcedExpiry !== undefined
          ? { forgeEnforcedExpiry: record.forgeEnforcedExpiry }
          : {}),
      };
    }

    if (!record.repoScopes.includes(normalizedRepoSlug)) {
      return {
        ok: false,
        code: "REPO_SCOPE_DENIED",
        message: `Repository '${normalizedRepoSlug}' is not within active lease scopes`,
        leaseInvalidated: false,
        ...(record.approvalId ? { approvalId: record.approvalId } : {}),
        hubUrl: record.hubUrl,
      };
    }

    const credResult = this.loadCredentials();
    if (!credResult.ok) {
      return {
        ok: false,
        code: "HUB_CREDENTIALS_UNAVAILABLE",
        message: `Host Hub credentials unavailable (${credResult.reason})`,
        hubUrl: record.hubUrl,
      };
    }
    const credHubUrl = normalizeHubBaseUrl(credResult.hub.hubUrl);
    if (!credHubUrl || credHubUrl !== record.hubUrl || credResult.hub.envId !== record.envId) {
      return {
        ok: false,
        code: credHubUrl !== record.hubUrl ? "HUB_URL_MISMATCH" : "HUB_ENV_MISMATCH",
        message: "Host Hub credentials do not match active git lease",
        hubUrl: record.hubUrl,
      };
    }

    const startVersion = this.getGitRevocationVersion(record.cacheKey);
    const redeemToken = record.redeemToken;
    const url = `${record.hubUrl}${EPHEMERAL_KEYS_BASE_PATH}/${encodeURIComponent(record.leaseId)}/redeem`;
    const linked = linkAbortSignals(undefined, this.postTimeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credResult.hub.envCredential}`,
          "X-Lease-Redeem-Token": redeemToken,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          repo_slug: normalizedRepoSlug,
          operation: input.operation,
        }),
        redirect: "error",
        signal: linked.signal,
      });

      const rawJson = await response.json().catch(() => null);

      if (response.status === 200) {
        const parsed = GitLeaseRedeemResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
          return {
            ok: false,
            code: "INVALID_RESPONSE",
            message: "Invalid git credential redeem response from Hub",
            statusCode: 200,
            hubUrl: record.hubUrl,
          };
        }
        const data = parsed.data;
        if (this.isGitStale(record.cacheKey, startVersion)) {
          return {
            ok: false,
            code: "LEASE_REVOKED",
            message: "Git lease was revoked or broker was disposed during redeem",
            leaseInvalidated: true,
            hubUrl: record.hubUrl,
          };
        }

        const currentRecord = this.gitActiveLeases.get(record.cacheKey);
        if (currentRecord && currentRecord.leaseId === record.leaseId) {
          const parsedExpiresAtMs = Date.parse(data.expires_at);
          if (Number.isFinite(parsedExpiresAtMs)) {
            currentRecord.expiresAt = data.expires_at;
            currentRecord.expiresAtMs = parsedExpiresAtMs;
          }
          if (data.expires_at_scope !== undefined && data.expires_at_scope !== null) {
            currentRecord.expiresAtScope = data.expires_at_scope;
          }
          if (data.forge_enforced_expiry !== undefined && data.forge_enforced_expiry !== null) {
            currentRecord.forgeEnforcedExpiry = data.forge_enforced_expiry;
          }
          // Update metadata only — never cache the redeemed PAT token in memory or status summaries.
          this.recordGitStatus(currentRecord, {
            status: "active",
            leaseId: currentRecord.leaseId,
            ...(currentRecord.approvalId ? { approvalId: currentRecord.approvalId } : {}),
            expiresAt: currentRecord.expiresAt,
            ...(currentRecord.expiresAtScope !== undefined
              ? { expiresAtScope: currentRecord.expiresAtScope }
              : {}),
            ...(currentRecord.forgeEnforcedExpiry !== undefined
              ? { forgeEnforcedExpiry: currentRecord.forgeEnforcedExpiry }
              : {}),
          });
        }

        const resolvedExpiresAtScope =
          data.expires_at_scope !== undefined && data.expires_at_scope !== null
            ? data.expires_at_scope
            : record.expiresAtScope;
        const resolvedForgeEnforcedExpiry =
          data.forge_enforced_expiry !== undefined && data.forge_enforced_expiry !== null
            ? data.forge_enforced_expiry
            : record.forgeEnforcedExpiry;

        this.emitAuditLog({
          event: "redeem",
          leaseKind: "git_gitea",
          leaseId: record.leaseId,
          ...(record.approvalId ? { approvalId: record.approvalId } : {}),
          repoSlug: normalizedRepoSlug,
          operation: input.operation,
          ttlSec: Math.max(1, Math.round(record.totalTtlMs / 1000)),
          ok: true,
          source: "broker",
        });

        return {
          ok: true,
          leaseId: record.leaseId,
          username: data.username,
          token: data.token,
          expiresAt: data.expires_at,
          ...(resolvedExpiresAtScope !== undefined
            ? { expiresAtScope: resolvedExpiresAtScope }
            : {}),
          ...(resolvedForgeEnforcedExpiry !== undefined
            ? { forgeEnforcedExpiry: resolvedForgeEnforcedExpiry }
            : {}),
        };
      }

      const code =
        this.extractSafeGitErrorCode(rawJson, credResult.hub.envCredential, redeemToken) ??
        `HTTP_${response.status}`;
      const message =
        extractSafeErrorMessage(rawJson, credResult.hub.envCredential, redeemToken) ??
        `Hub git credential redeem failed (${code})`;

      this.emitAuditLog({
        event: code === "LEASE_EXPIRED" ? "expire" : "redeem",
        leaseKind: "git_gitea",
        leaseId: record.leaseId,
        ...(record.approvalId ? { approvalId: record.approvalId } : {}),
        repoSlug: normalizedRepoSlug,
        operation: input.operation,
        ok: false,
        code,
        source: "broker",
      });

      if (shouldInvalidateGitLeaseOnRedeemError(response.status, code)) {
        const currentRecord = this.gitActiveLeases.get(record.cacheKey);
        if (currentRecord && currentRecord.leaseId === record.leaseId) {
          this.gitActiveLeases.delete(record.cacheKey);
          this.bumpGitRevocationVersion(record.cacheKey);
          let mappedStatus: GitLeaseResult["status"] = "error";
          if (code === "LEASE_REVOKED") {
            mappedStatus = "revoked";
          } else if (code === "LEASE_EXPIRED") {
            mappedStatus = "expired";
          }
          this.recordGitStatus(currentRecord, {
            status: mappedStatus,
            leaseId: currentRecord.leaseId,
            ...(currentRecord.approvalId ? { approvalId: currentRecord.approvalId } : {}),
            expiresAt: currentRecord.expiresAt,
            ...(currentRecord.expiresAtScope !== undefined
              ? { expiresAtScope: currentRecord.expiresAtScope }
              : {}),
            ...(currentRecord.forgeEnforcedExpiry !== undefined
              ? { forgeEnforcedExpiry: currentRecord.forgeEnforcedExpiry }
              : {}),
            code,
            message,
          });
        }
        return {
          ok: false,
          code,
          message,
          statusCode: response.status,
          leaseInvalidated: true,
          ...(record.approvalId ? { approvalId: record.approvalId } : {}),
          hubUrl: record.hubUrl,
          ...(record.expiresAtScope !== undefined ? { expiresAtScope: record.expiresAtScope } : {}),
          ...(record.forgeEnforcedExpiry !== undefined
            ? { forgeEnforcedExpiry: record.forgeEnforcedExpiry }
            : {}),
        };
      }

      return {
        ok: false,
        code,
        message,
        statusCode: response.status,
        leaseInvalidated: false,
        ...(record.approvalId ? { approvalId: record.approvalId } : {}),
        hubUrl: record.hubUrl,
      };
    } catch (err) {
      const code = linked.isTimedOut() ? "TIMEOUT" : "NETWORK_ERROR";
      const rawMsg = err instanceof Error ? err.message : String(err);
      const message = sanitizeText(rawMsg, credResult.hub.envCredential, redeemToken) || code;
      return {
        ok: false,
        code,
        message,
        leaseInvalidated: false,
        ...(record.approvalId ? { approvalId: record.approvalId } : {}),
        hubUrl: record.hubUrl,
      };
    } finally {
      linked.cleanup();
    }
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
      approvalExpiresAt?: string;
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
      ...(patch.approvalExpiresAt !== undefined
        ? { approvalExpiresAt: patch.approvalExpiresAt }
        : {}),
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
    botName?: string;
    workspaceName?: string;
    taskTitle?: string;
    replacesLeaseId?: string;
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
      purpose:
        sanitizeLeaseMetadataField(params.purpose, MAX_LEASE_PURPOSE_LENGTH) ??
        DEFAULT_HUB_LEASE_PURPOSE,
    };
    if (trimmedBlueprintId) {
      body.blueprint_id = trimmedBlueprintId;
    }
    if (cleanedProcessChain.length > 0) {
      body.process_chain = cleanedProcessChain;
    }
    applyLeaseHumanMetadata(body, {
      botName: params.botName,
      workspaceName: params.workspaceName,
      taskTitle: params.taskTitle,
      replacesLeaseId: params.replacesLeaseId,
    });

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
          this.emitAuditLog({
            event: "expire",
            leaseKind: "hub",
            leaseId: data.lease_id,
            ...(data.approval_id ? { approvalId: data.approval_id } : {}),
            code: "LEASE_EXPIRED",
            source: "issue_direct",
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
        this.emitAuditLog({
          event: "grant",
          leaseKind: "hub",
          leaseId: data.lease_id,
          ...(data.approval_id ? { approvalId: data.approval_id } : {}),
          ttlSec: Math.max(1, Math.round((expiresAtMs - issuedAtMs) / 1000)),
          ok: true,
          source: "issue_direct",
        });
        if (supersededLeaseId && supersededLeaseId !== data.lease_id) {
          void this.sendBestEffortRevoke(
            creds,
            meta.hubUrl,
            supersededLeaseId,
            "hub",
            "superseded",
          );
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
        const rawApprovalExpiresAt = data.approval_expires_at ?? undefined;
        const effectiveExpiresAt = rawApprovalExpiresAt ?? data.expires_at;
        const expiresAtMs = Date.parse(effectiveExpiresAt);
        if (!Number.isFinite(expiresAtMs)) {
          this.recordStatus(meta, { status: "error", code: "INVALID_RESPONSE" });
          return {
            status: "error",
            code: "INVALID_RESPONSE",
            message: "Invalid approval expiration timestamp from Hub",
          };
        }
        if (expiresAtMs <= this.now()) {
          this.recordStatus(meta, {
            status: "expired",
            approvalId: data.approval_id,
            ...(data.lease_id ? { leaseId: data.lease_id } : {}),
            expiresAt: effectiveExpiresAt,
            ...(rawApprovalExpiresAt ? { approvalExpiresAt: rawApprovalExpiresAt } : {}),
            code: "APPROVAL_EXPIRED",
          });
          this.emitAuditLog({
            event: "expire",
            leaseKind: "hub",
            ...(data.lease_id ? { leaseId: data.lease_id } : {}),
            approvalId: data.approval_id,
            code: "APPROVAL_EXPIRED",
            source: "issue_pending",
          });
          return {
            status: "expired",
            code: "APPROVAL_EXPIRED",
            message: "Hub returned an already-expired approval window",
          };
        }
        const pending: PendingApprovalRecord = {
          ...meta,
          approvalId: data.approval_id,
          ...(data.lease_id ? { leaseId: data.lease_id } : {}),
          expiresAt: effectiveExpiresAt,
          ...(rawApprovalExpiresAt ? { approvalExpiresAt: rawApprovalExpiresAt } : {}),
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
          expiresAt: effectiveExpiresAt,
          ...(rawApprovalExpiresAt ? { approvalExpiresAt: rawApprovalExpiresAt } : {}),
          provider: data.provider,
        });
        return {
          status: "pending_approval",
          approvalId: data.approval_id,
          ...(data.lease_id ? { leaseId: data.lease_id } : {}),
          expiresAt: effectiveExpiresAt,
          ...(rawApprovalExpiresAt ? { approvalExpiresAt: rawApprovalExpiresAt } : {}),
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
        const plan = resolvePendingPollDeadlinePlan({
          expiresAtMs: pending.expiresAtMs,
          nowMs: this.now(),
          pollWaitSec: this.pollWaitSec,
          maxPollDurationMs: this.maxPollDurationMs,
          pollGraceMs: this.pollGraceMs,
          explicitMaxPollAttempts: this.explicitMaxPollAttempts,
        });
        if (plan.alreadyExpired) {
          this.pendingApprovals.delete(meta.cacheKey);
          this.recordStatus(meta, {
            status: "expired",
            approvalId: pending.approvalId,
            ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
            expiresAt: pending.expiresAt,
            ...(pending.approvalExpiresAt ? { approvalExpiresAt: pending.approvalExpiresAt } : {}),
            code: "APPROVAL_EXPIRED",
          });
          return;
        }
        let exhaustionCode: "POLL_ATTEMPTS_EXHAUSTED" | "POLL_DEADLINE_EXCEEDED" =
          "POLL_ATTEMPTS_EXHAUSTED";

        for (let attempt = 0; attempt < plan.maxAttempts; attempt += 1) {
          if (
            this.isStale(meta.cacheKey, startVersion) ||
            pollController.signal.aborted ||
            this.pendingApprovals.get(meta.cacheKey)?.approvalId !== pending.approvalId
          ) {
            return;
          }

          const loopNowMs = this.now();
          if (plan.hasValidExpiry && loopNowMs >= pending.expiresAtMs) {
            this.pendingApprovals.delete(meta.cacheKey);
            this.recordStatus(meta, {
              status: "expired",
              approvalId: pending.approvalId,
              ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
              expiresAt: pending.expiresAt,
              ...(pending.approvalExpiresAt
                ? { approvalExpiresAt: pending.approvalExpiresAt }
                : {}),
              code: "APPROVAL_EXPIRED",
            });
            return;
          }
          if (loopNowMs >= plan.deadlineMs) {
            exhaustionCode = "POLL_DEADLINE_EXCEEDED";
            break;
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
            const errNowMs = this.now();
            if (plan.hasValidExpiry && errNowMs >= pending.expiresAtMs) {
              this.pendingApprovals.delete(meta.cacheKey);
              this.recordStatus(meta, {
                status: "expired",
                approvalId: pending.approvalId,
                ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                expiresAt: pending.expiresAt,
                ...(pending.approvalExpiresAt
                  ? { approvalExpiresAt: pending.approvalExpiresAt }
                  : {}),
                code: "APPROVAL_EXPIRED",
              });
              return;
            }
            if (attempt + 1 >= plan.maxAttempts || errNowMs >= plan.deadlineMs) {
              this.pendingApprovals.delete(meta.cacheKey);
              if (!this.getStillValidActive(meta.cacheKey)) {
                this.recordStatus(meta, {
                  status: "offline",
                  approvalId: pending.approvalId,
                  ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                  code: errNowMs >= plan.deadlineMs ? "POLL_DEADLINE_EXCEEDED" : "POLL_FAILED",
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
                this.emitAuditLog({
                  event: "expire",
                  leaseKind: "hub",
                  leaseId: data.lease_id,
                  approvalId: data.approval_id ?? pending.approvalId,
                  code: "LEASE_EXPIRED",
                  source: "poll_approved",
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
              this.emitAuditLog({
                event: "grant",
                leaseKind: "hub",
                leaseId: data.lease_id,
                approvalId: data.approval_id ?? pending.approvalId,
                ttlSec: Math.max(1, Math.round((expiresAtMs - issuedAtMs) / 1000)),
                ok: true,
                source: "poll_approved",
              });
              if (prevActive && prevActive.leaseId !== data.lease_id) {
                void this.sendBestEffortRevoke(
                  credResult.hub,
                  meta.hubUrl,
                  prevActive.leaseId,
                  "hub",
                  "superseded",
                );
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
              this.emitAuditLog({
                event: "expire",
                leaseKind: "hub",
                ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                approvalId: pending.approvalId,
                code: "APPROVAL_EXPIRED",
                source: "poll",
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

          if (attempt + 1 >= plan.maxAttempts || this.now() >= plan.deadlineMs) {
            this.pendingApprovals.delete(meta.cacheKey);
            if (!this.getStillValidActive(meta.cacheKey)) {
              this.recordStatus(meta, {
                status: "offline",
                approvalId: pending.approvalId,
                code:
                  this.now() >= plan.deadlineMs
                    ? "POLL_DEADLINE_EXCEEDED"
                    : (code ?? `HTTP_${response.status}`),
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
              code: exhaustionCode,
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
        .map((target) =>
          this.sendBestEffortRevoke(credResult.hub, credHubUrl, target.leaseId, target.leaseKind),
        ),
    );
  }

  private async sendBestEffortRevoke(
    creds: HubCredentials,
    normalizedHubUrl: string,
    leaseId: string,
    leaseKind: "hub" | "git_gitea" = "hub",
    source = "revoke",
  ): Promise<void> {
    if (!isValidPathId(leaseId)) {
      return;
    }
    const linked = linkAbortSignals(undefined, this.revokeTimeoutMs);
    let ok = false;
    let code: string | undefined;
    try {
      const url = `${normalizedHubUrl}${EPHEMERAL_KEYS_BASE_PATH}/${encodeURIComponent(leaseId.trim())}`;
      const response = await this.fetchImpl(url, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${creds.envCredential}`,
          Accept: "application/json",
        },
        redirect: "error",
        signal: linked.signal,
      });
      ok = response.ok;
      if (!ok) {
        code = `HTTP_${response.status}`;
      }
    } catch {
      ok = false;
      code = linked.isTimedOut() ? "TIMEOUT" : "NETWORK_ERROR";
    } finally {
      linked.cleanup();
    }
    this.emitAuditLog({
      event: "revoke",
      leaseKind,
      leaseId,
      ok,
      ...(code ? { code } : {}),
      source,
    });
  }

  private getGitRevocationVersion(cacheKey: string): number {
    return this.gitRevocationVersionByKey.get(cacheKey) ?? 0;
  }

  private bumpGitRevocationVersion(cacheKey: string): number {
    const next = this.getGitRevocationVersion(cacheKey) + 1;
    this.gitRevocationVersionByKey.set(cacheKey, next);
    return next;
  }

  private isGitStale(cacheKey: string, startVersion: number): boolean {
    return this.disposed || this.getGitRevocationVersion(cacheKey) !== startVersion;
  }

  private abortGitInFlight(cacheKey: string): void {
    const controller = this.gitInFlightControllers.get(cacheKey);
    if (controller) {
      controller.abort();
      this.gitInFlightControllers.delete(cacheKey);
    }
    this.gitInFlight.delete(cacheKey);
    this.gitInFlightBotIds.delete(cacheKey);
    this.gitInFlightMeta.delete(cacheKey);
  }

  private abortGitPoll(cacheKey: string): void {
    const controller = this.gitPollControllers.get(cacheKey);
    if (controller) {
      controller.abort();
      this.gitPollControllers.delete(cacheKey);
    }
    this.gitPollBotIds.delete(cacheKey);
  }

  private getStillValidGitActive(cacheKey: string): ActiveGitLeaseRecord | null {
    const current = this.gitActiveLeases.get(cacheKey);
    if (!current) {
      return null;
    }
    if (current.expiresAtMs <= this.now()) {
      this.expireLocalGitLease(current);
      return null;
    }
    return current;
  }

  private findActiveGitLeaseRecordByLeaseId(leaseId: string): ActiveGitLeaseRecord | null {
    for (const rec of this.gitActiveLeases.values()) {
      if (rec.leaseId === leaseId) {
        return rec;
      }
    }
    return null;
  }

  private expireLocalGitLease(record: ActiveGitLeaseRecord): void {
    const current = this.gitActiveLeases.get(record.cacheKey);
    if (current && current.leaseId === record.leaseId) {
      this.gitActiveLeases.delete(record.cacheKey);
      this.bumpGitRevocationVersion(record.cacheKey);
    }
    const ttlSec = Math.max(1, Math.round(record.totalTtlMs / 1000));
    this.recordGitStatus(
      { ...record, repoSlugs: record.repoScopes },
      {
        status: "expired",
        leaseId: record.leaseId,
        ...(record.approvalId ? { approvalId: record.approvalId } : {}),
        expiresAt: record.expiresAt,
        ttlSec,
        ...(record.expiresAtScope !== undefined ? { expiresAtScope: record.expiresAtScope } : {}),
        ...(record.forgeEnforcedExpiry !== undefined
          ? { forgeEnforcedExpiry: record.forgeEnforcedExpiry }
          : {}),
        code: "LEASE_EXPIRED",
      },
    );
    this.emitAuditLog({
      event: "expire",
      leaseKind: "git_gitea",
      leaseId: record.leaseId,
      ...(record.approvalId ? { approvalId: record.approvalId } : {}),
      repoCount: record.repoScopes.length,
      ttlSec,
      code: "LEASE_EXPIRED",
      source: "local_ttl",
    });
  }

  private expireLocalPendingGitApproval(record: PendingGitApprovalRecord, source: string): void {
    this.abortGitPoll(record.cacheKey);
    if (this.gitPendingApprovals.get(record.cacheKey)?.approvalId === record.approvalId) {
      this.gitPendingApprovals.delete(record.cacheKey);
    }
    this.recordGitStatus(record, {
      status: "expired",
      approvalId: record.approvalId,
      ...(record.leaseId ? { leaseId: record.leaseId } : {}),
      expiresAt: record.expiresAt,
      ...(record.approvalExpiresAt ? { approvalExpiresAt: record.approvalExpiresAt } : {}),
      ttlSec: record.requestedTtlSec,
      code: "APPROVAL_EXPIRED",
    });
    this.emitAuditLog({
      event: "expire",
      leaseKind: "git_gitea",
      ...(record.leaseId ? { leaseId: record.leaseId } : {}),
      approvalId: record.approvalId,
      ttlSec: record.requestedTtlSec,
      code: "APPROVAL_EXPIRED",
      source,
    });
  }

  private extractSafeGitErrorCode(
    body: unknown,
    envCredential: string,
    redeemToken?: string,
  ): string | undefined {
    const code = extractSafeErrorCode(body, envCredential);
    if (!code) {
      return undefined;
    }
    if (redeemToken && code.includes(redeemToken)) {
      return undefined;
    }
    return code;
  }

  private recordGitStatus(
    meta: GitCacheKeyMeta,
    patch: {
      status: GitLeaseResult["status"];
      leaseId?: string;
      approvalId?: string;
      expiresAt?: string;
      approvalExpiresAt?: string;
      ttlSec?: number;
      expiresAtScope?: GitLeaseExpiresAtScope;
      forgeEnforcedExpiry?: boolean;
      provider?: string;
      code?: string;
      message?: string;
    },
  ): void {
    if (this.disposed) {
      return;
    }
    if (this.lastGitStatuses.has(meta.cacheKey)) {
      this.lastGitStatuses.delete(meta.cacheKey);
      this.lastGitStatusSeq.delete(meta.cacheKey);
    } else if (this.lastGitStatuses.size >= MAX_STATUS_SUMMARY_ENTRIES) {
      const oldestKey = this.lastGitStatuses.keys().next().value;
      if (oldestKey !== undefined) {
        this.lastGitStatuses.delete(oldestKey);
        this.lastGitStatusSeq.delete(oldestKey);
      }
    }
    this.gitStatusSeqCounter += 1;
    this.lastGitStatusSeq.set(meta.cacheKey, this.gitStatusSeqCounter);
    this.lastGitStatuses.set(meta.cacheKey, {
      cacheKey: meta.cacheKey,
      hubUrl: meta.hubUrl,
      envId: meta.envId,
      botId: meta.botId,
      memberUserId: meta.memberUserId,
      repoSlugs: [...meta.repoSlugs],
      status: patch.status,
      ...(patch.leaseId !== undefined ? { leaseId: patch.leaseId } : {}),
      ...(patch.approvalId !== undefined ? { approvalId: patch.approvalId } : {}),
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
      ...(patch.approvalExpiresAt !== undefined
        ? { approvalExpiresAt: patch.approvalExpiresAt }
        : {}),
      ...(patch.ttlSec !== undefined ? { ttlSec: patch.ttlSec } : {}),
      ...(patch.expiresAtScope !== undefined ? { expiresAtScope: patch.expiresAtScope } : {}),
      ...(patch.forgeEnforcedExpiry !== undefined
        ? { forgeEnforcedExpiry: patch.forgeEnforcedExpiry }
        : {}),
      ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
      ...(patch.code !== undefined ? { code: patch.code } : {}),
      ...(patch.message !== undefined ? { message: patch.message } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    });
  }

  private async acquireGitLeaseInternal(params: {
    meta: GitCacheKeyMeta;
    hostId: string;
    creds: HubCredentials;
    ttlSec?: number;
    purpose: string;
    botName?: string;
    workspaceName?: string;
    taskTitle?: string;
    replacesLeaseId?: string;
    supersededLeaseId?: string;
  }): Promise<GitLeaseResult> {
    const { meta, creds, supersededLeaseId } = params;
    const startVersion = this.getGitRevocationVersion(meta.cacheKey);
    const idempotencyKey = `git_lease_${crypto.randomUUID()}`;
    const url = `${meta.hubUrl}${EPHEMERAL_KEYS_BASE_PATH}`;

    const requestedTtlSec = clampGitTtlSec(params.ttlSec);
    const body: Record<string, unknown> = {
      lease_kind: "git_gitea" as const,
      member_id: String(meta.memberUserId),
      bot_id: meta.botId,
      host_id: params.hostId,
      repo_slugs: meta.repoSlugs,
      ttl_sec: requestedTtlSec,
      purpose:
        sanitizeLeaseMetadataField(params.purpose, MAX_LEASE_PURPOSE_LENGTH) ??
        DEFAULT_GIT_LEASE_PURPOSE,
    };
    applyLeaseHumanMetadata(body, {
      botName: params.botName,
      workspaceName: params.workspaceName,
      taskTitle: params.taskTitle,
      replacesLeaseId: params.replacesLeaseId,
    });

    const reqController = new AbortController();
    this.gitInFlightControllers.set(meta.cacheKey, reqController);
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
        const parsed = GitLeaseActiveOrIssuedResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
          this.recordGitStatus(meta, { status: "error", code: "INVALID_RESPONSE" });
          return {
            status: "error",
            code: "INVALID_RESPONSE",
            message: "Invalid active git lease response from Hub",
            hubUrl: meta.hubUrl,
          };
        }
        const data = parsed.data;
        if (this.isGitStale(meta.cacheKey, startVersion)) {
          void this.sendBestEffortRevoke(
            creds,
            meta.hubUrl,
            data.lease_id,
            "git_gitea",
            "superseded_stale",
          );
          return {
            status: "revoked",
            code: "LEASE_REVOKED",
            message: "Git lease superseded by revocation or disposal",
            hubUrl: meta.hubUrl,
          };
        }

        if (!data.redeem_token) {
          const existingSame = this.gitActiveLeases.get(meta.cacheKey);
          if (
            data.token_delivered === true &&
            existingSame &&
            existingSame.leaseId === data.lease_id &&
            existingSame.expiresAtMs > this.now()
          ) {
            return toActiveGitLeaseResult(existingSame);
          }
          const code =
            data.token_delivered === true ? "REDEEM_TOKEN_CONSUMED" : "REDEEM_TOKEN_UNAVAILABLE";
          const message =
            data.token_delivered === true
              ? "Git lease redeem_token was already delivered and is missing from memory; re-request required"
              : "Hub active git lease response omitted redeem_token";
          this.abortGitPoll(meta.cacheKey);
          this.gitPendingApprovals.delete(meta.cacheKey);
          this.gitActiveLeases.delete(meta.cacheKey);
          this.bumpGitRevocationVersion(meta.cacheKey);
          this.recordGitStatus(meta, {
            status: "error",
            leaseId: data.lease_id,
            ...(data.approval_id ? { approvalId: data.approval_id } : {}),
            code,
            message,
          });
          return {
            status: "error",
            code,
            message,
            ...(data.approval_id ? { approvalId: data.approval_id } : {}),
            hubUrl: meta.hubUrl,
          };
        }

        const issuedAtMs = this.now();
        const expiresAtMs = Date.parse(data.expires_at);
        if (!Number.isFinite(expiresAtMs) || expiresAtMs <= issuedAtMs) {
          this.recordGitStatus(meta, {
            status: "expired",
            leaseId: data.lease_id,
            ...(data.approval_id ? { approvalId: data.approval_id } : {}),
            expiresAt: data.expires_at,
            code: "LEASE_EXPIRED",
          });
          this.emitAuditLog({
            event: "expire",
            leaseKind: "git_gitea",
            leaseId: data.lease_id,
            ...(data.approval_id ? { approvalId: data.approval_id } : {}),
            code: "LEASE_EXPIRED",
            source: "issue_direct",
          });
          return {
            status: "expired",
            code: "LEASE_EXPIRED",
            message: "Issued git lease is already expired",
            ...(data.approval_id ? { approvalId: data.approval_id } : {}),
            hubUrl: meta.hubUrl,
          };
        }

        const repoScopes = resolveGitRepoScopesFromResponse(data, meta.repoSlugs);
        if (!repoScopes) {
          this.recordGitStatus(meta, {
            status: "error",
            leaseId: data.lease_id,
            ...(data.approval_id ? { approvalId: data.approval_id } : {}),
            code: "INVALID_RESPONSE",
          });
          return {
            status: "error",
            code: "INVALID_RESPONSE",
            message: "Hub returned invalid repo_scopes for git lease",
            hubUrl: meta.hubUrl,
          };
        }

        this.abortGitPoll(meta.cacheKey);
        this.gitPendingApprovals.delete(meta.cacheKey);

        const activeRecord: ActiveGitLeaseRecord = {
          ...meta,
          leaseId: data.lease_id,
          ...(data.approval_id ? { approvalId: data.approval_id } : {}),
          redeemToken: data.redeem_token,
          expiresAt: data.expires_at,
          expiresAtMs,
          issuedAtMs,
          totalTtlMs: Math.max(1, expiresAtMs - issuedAtMs),
          repoScopes,
          ...(data.expires_at_scope !== undefined && data.expires_at_scope !== null
            ? { expiresAtScope: data.expires_at_scope }
            : {}),
          ...(data.forge_enforced_expiry !== undefined && data.forge_enforced_expiry !== null
            ? { forgeEnforcedExpiry: data.forge_enforced_expiry }
            : {}),
        };
        this.gitActiveLeases.set(meta.cacheKey, activeRecord);
        const activeTtlSec = Math.max(1, Math.round(activeRecord.totalTtlMs / 1000));
        this.recordGitStatus(
          { ...meta, repoSlugs: activeRecord.repoScopes },
          {
            status: "active",
            leaseId: activeRecord.leaseId,
            ...(activeRecord.approvalId ? { approvalId: activeRecord.approvalId } : {}),
            expiresAt: activeRecord.expiresAt,
            ttlSec: activeTtlSec,
            ...(activeRecord.expiresAtScope !== undefined
              ? { expiresAtScope: activeRecord.expiresAtScope }
              : {}),
            ...(activeRecord.forgeEnforcedExpiry !== undefined
              ? { forgeEnforcedExpiry: activeRecord.forgeEnforcedExpiry }
              : {}),
          },
        );
        this.emitAuditLog({
          event: "grant",
          leaseKind: "git_gitea",
          leaseId: activeRecord.leaseId,
          ...(activeRecord.approvalId ? { approvalId: activeRecord.approvalId } : {}),
          repoCount: activeRecord.repoScopes.length,
          ttlSec: activeTtlSec,
          ok: true,
          source: "issue_direct",
        });
        if (supersededLeaseId && supersededLeaseId !== activeRecord.leaseId) {
          void this.sendBestEffortRevoke(
            creds,
            meta.hubUrl,
            supersededLeaseId,
            "git_gitea",
            "superseded",
          );
        }
        return toActiveGitLeaseResult(activeRecord);
      }

      if (response.status === 202) {
        this.offlineUntilByHub.delete(hubEnvKey);
        const parsed = HubEphemeralKeyPendingResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
          this.recordGitStatus(meta, { status: "error", code: "INVALID_RESPONSE" });
          return {
            status: "error",
            code: "INVALID_RESPONSE",
            message: "Invalid pending git approval response from Hub",
            hubUrl: meta.hubUrl,
          };
        }
        const data = parsed.data;
        if (this.isGitStale(meta.cacheKey, startVersion)) {
          if (data.lease_id) {
            void this.sendBestEffortRevoke(
              creds,
              meta.hubUrl,
              data.lease_id,
              "git_gitea",
              "superseded_stale",
            );
          }
          return {
            status: "revoked",
            code: "LEASE_REVOKED",
            message: "Git approval superseded by revocation or disposal",
            hubUrl: meta.hubUrl,
          };
        }
        const rawApprovalExpiresAt = data.approval_expires_at ?? undefined;
        const effectiveExpiresAt = rawApprovalExpiresAt ?? data.expires_at;
        const expiresAtMs = Date.parse(effectiveExpiresAt);
        if (!Number.isFinite(expiresAtMs)) {
          this.recordGitStatus(meta, { status: "error", code: "INVALID_RESPONSE" });
          return {
            status: "error",
            code: "INVALID_RESPONSE",
            message: "Invalid git approval expiration timestamp from Hub",
            hubUrl: meta.hubUrl,
          };
        }
        if (expiresAtMs <= this.now()) {
          this.recordGitStatus(meta, {
            status: "expired",
            approvalId: data.approval_id,
            ...(data.lease_id ? { leaseId: data.lease_id } : {}),
            expiresAt: effectiveExpiresAt,
            ...(rawApprovalExpiresAt ? { approvalExpiresAt: rawApprovalExpiresAt } : {}),
            ttlSec: requestedTtlSec,
            code: "APPROVAL_EXPIRED",
          });
          this.emitAuditLog({
            event: "expire",
            leaseKind: "git_gitea",
            ...(data.lease_id ? { leaseId: data.lease_id } : {}),
            approvalId: data.approval_id,
            ttlSec: requestedTtlSec,
            code: "APPROVAL_EXPIRED",
            source: "issue_pending",
          });
          return {
            status: "expired",
            code: "APPROVAL_EXPIRED",
            message: "Hub returned an already-expired git approval window",
            approvalId: data.approval_id,
            hubUrl: meta.hubUrl,
          };
        }
        const pending: PendingGitApprovalRecord = {
          ...meta,
          approvalId: data.approval_id,
          ...(data.lease_id ? { leaseId: data.lease_id } : {}),
          expiresAt: effectiveExpiresAt,
          ...(rawApprovalExpiresAt ? { approvalExpiresAt: rawApprovalExpiresAt } : {}),
          expiresAtMs,
          requestedTtlSec,
          provider: data.provider,
        };
        this.gitPendingApprovals.set(meta.cacheKey, pending);
        this.startGitBackgroundPoll(meta, pending, startVersion);
        const fallbackActive = this.getStillValidGitActive(meta.cacheKey);
        if (fallbackActive) {
          return toActiveGitLeaseResult(fallbackActive);
        }
        this.recordGitStatus(meta, {
          status: "pending_approval",
          approvalId: data.approval_id,
          ...(data.lease_id ? { leaseId: data.lease_id } : {}),
          expiresAt: effectiveExpiresAt,
          ...(rawApprovalExpiresAt ? { approvalExpiresAt: rawApprovalExpiresAt } : {}),
          ttlSec: requestedTtlSec,
          provider: data.provider,
        });
        return {
          status: "pending_approval",
          approvalId: data.approval_id,
          ...(data.lease_id ? { leaseId: data.lease_id } : {}),
          expiresAt: effectiveExpiresAt,
          ...(rawApprovalExpiresAt ? { approvalExpiresAt: rawApprovalExpiresAt } : {}),
          ttlSec: requestedTtlSec,
          provider: data.provider,
          hubUrl: meta.hubUrl,
        };
      }

      if (this.isGitStale(meta.cacheKey, startVersion)) {
        return {
          status: "revoked",
          code: "LEASE_REVOKED",
          message: "Git lease request superseded by revocation or disposal",
          hubUrl: meta.hubUrl,
        };
      }

      const code = this.extractSafeGitErrorCode(rawJson, creds.envCredential);
      const message = extractSafeErrorMessage(rawJson, creds.envCredential);

      if (response.status === 409 && code === "CLUSTER_MODE_REQUIRED") {
        this.gitActiveLeases.delete(meta.cacheKey);
        this.bumpGitRevocationVersion(meta.cacheKey);
        this.recordGitStatus(meta, {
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
        this.gitActiveLeases.delete(meta.cacheKey);
        this.bumpGitRevocationVersion(meta.cacheKey);
        this.recordGitStatus(meta, {
          status: "error",
          code: resolvedCode,
          ...(message ? { message } : {}),
        });
        return {
          status: "error",
          code: resolvedCode,
          ...(message ? { message } : {}),
          hubUrl: meta.hubUrl,
        };
      }

      if (response.status >= 500) {
        const fallbackActive = this.getStillValidGitActive(meta.cacheKey);
        if (fallbackActive) {
          return toActiveGitLeaseResult(fallbackActive);
        }
      }

      this.recordGitStatus(meta, {
        status: "error",
        code: resolvedCode,
        ...(message ? { message } : {}),
      });
      return {
        status: "error",
        code: resolvedCode,
        ...(message ? { message } : {}),
        hubUrl: meta.hubUrl,
      };
    } catch (err) {
      if (!linked.isTimedOut() && this.isGitStale(meta.cacheKey, startVersion)) {
        return {
          status: "revoked",
          code: "LEASE_REVOKED",
          message: "Git lease request aborted",
          hubUrl: meta.hubUrl,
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
      const fallbackActive = this.getStillValidGitActive(meta.cacheKey);
      if (fallbackActive) {
        return toActiveGitLeaseResult(fallbackActive);
      }
      this.recordGitStatus(meta, { status: "offline", code, message });
      return { status: "offline", code, message, hubUrl: meta.hubUrl };
    } finally {
      linked.cleanup();
      if (this.gitInFlightControllers.get(meta.cacheKey) === reqController) {
        this.gitInFlightControllers.delete(meta.cacheKey);
      }
    }
  }

  private startGitBackgroundPoll(
    meta: GitCacheKeyMeta,
    pending: PendingGitApprovalRecord,
    startVersion: number,
  ): void {
    this.abortGitPoll(meta.cacheKey);
    if (!isValidPathId(pending.approvalId)) {
      this.gitPendingApprovals.delete(meta.cacheKey);
      this.recordGitStatus(meta, { status: "error", code: "INVALID_APPROVAL_ID" });
      return;
    }

    const pollController = new AbortController();
    this.gitPollControllers.set(meta.cacheKey, pollController);
    this.gitPollBotIds.set(meta.cacheKey, meta.botId);

    void (async () => {
      try {
        const plan = resolvePendingPollDeadlinePlan({
          expiresAtMs: pending.expiresAtMs,
          nowMs: this.now(),
          pollWaitSec: this.pollWaitSec,
          maxPollDurationMs: this.maxPollDurationMs,
          pollGraceMs: this.pollGraceMs,
          explicitMaxPollAttempts: this.explicitMaxPollAttempts,
        });
        if (plan.alreadyExpired) {
          this.gitPendingApprovals.delete(meta.cacheKey);
          this.recordGitStatus(meta, {
            status: "expired",
            approvalId: pending.approvalId,
            ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
            expiresAt: pending.expiresAt,
            ...(pending.approvalExpiresAt ? { approvalExpiresAt: pending.approvalExpiresAt } : {}),
            ttlSec: pending.requestedTtlSec,
            code: "APPROVAL_EXPIRED",
          });
          return;
        }
        let exhaustionCode: "POLL_ATTEMPTS_EXHAUSTED" | "POLL_DEADLINE_EXCEEDED" =
          "POLL_ATTEMPTS_EXHAUSTED";

        for (let attempt = 0; attempt < plan.maxAttempts; attempt += 1) {
          if (
            this.isGitStale(meta.cacheKey, startVersion) ||
            pollController.signal.aborted ||
            this.gitPendingApprovals.get(meta.cacheKey)?.approvalId !== pending.approvalId
          ) {
            return;
          }

          const loopNowMs = this.now();
          if (plan.hasValidExpiry && loopNowMs >= pending.expiresAtMs) {
            this.gitPendingApprovals.delete(meta.cacheKey);
            this.recordGitStatus(meta, {
              status: "expired",
              approvalId: pending.approvalId,
              ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
              expiresAt: pending.expiresAt,
              ...(pending.approvalExpiresAt
                ? { approvalExpiresAt: pending.approvalExpiresAt }
                : {}),
              ttlSec: pending.requestedTtlSec,
              code: "APPROVAL_EXPIRED",
            });
            return;
          }
          if (loopNowMs >= plan.deadlineMs) {
            exhaustionCode = "POLL_DEADLINE_EXCEEDED";
            break;
          }

          const credResult = this.loadCredentials();
          if (!credResult.ok) {
            this.gitPendingApprovals.delete(meta.cacheKey);
            this.recordGitStatus(meta, {
              status: "standalone",
              approvalId: pending.approvalId,
              code: credResult.reason,
            });
            return;
          }
          const credHubUrl = normalizeHubBaseUrl(credResult.hub.hubUrl);
          if (!credHubUrl || credHubUrl !== meta.hubUrl || credResult.hub.envId !== meta.envId) {
            this.gitPendingApprovals.delete(meta.cacheKey);
            this.recordGitStatus(meta, {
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
            if (this.isGitStale(meta.cacheKey, startVersion) || pollController.signal.aborted) {
              return;
            }
            const errNowMs = this.now();
            if (plan.hasValidExpiry && errNowMs >= pending.expiresAtMs) {
              this.gitPendingApprovals.delete(meta.cacheKey);
              this.recordGitStatus(meta, {
                status: "expired",
                approvalId: pending.approvalId,
                ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                expiresAt: pending.expiresAt,
                ...(pending.approvalExpiresAt
                  ? { approvalExpiresAt: pending.approvalExpiresAt }
                  : {}),
                ttlSec: pending.requestedTtlSec,
                code: "APPROVAL_EXPIRED",
              });
              return;
            }
            if (attempt + 1 >= plan.maxAttempts || errNowMs >= plan.deadlineMs) {
              this.gitPendingApprovals.delete(meta.cacheKey);
              if (!this.getStillValidGitActive(meta.cacheKey)) {
                this.recordGitStatus(meta, {
                  status: "offline",
                  approvalId: pending.approvalId,
                  ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                  code: errNowMs >= plan.deadlineMs ? "POLL_DEADLINE_EXCEEDED" : "POLL_FAILED",
                });
              }
              return;
            }
            await abortableDelay(this.pollRetryDelayMs, pollController.signal);
            continue;
          }
          linked.cleanup();

          if (
            this.isGitStale(meta.cacheKey, startVersion) ||
            pollController.signal.aborted ||
            this.gitPendingApprovals.get(meta.cacheKey)?.approvalId !== pending.approvalId
          ) {
            if (response.status === 200) {
              const maybeActive = GitLeaseActiveOrIssuedResponseSchema.safeParse(rawJson);
              if (maybeActive.success) {
                void this.sendBestEffortRevoke(
                  credResult.hub,
                  meta.hubUrl,
                  maybeActive.data.lease_id,
                  "git_gitea",
                  "superseded_stale",
                );
              }
            }
            return;
          }

          if (response.status === 200) {
            this.offlineUntilByHub.delete(buildHubEnvKey(meta.hubUrl, meta.envId));
            const parsed = GitLeasePollResponseSchema.safeParse(rawJson);
            if (!parsed.success) {
              this.gitPendingApprovals.delete(meta.cacheKey);
              this.recordGitStatus(meta, {
                status: "error",
                approvalId: pending.approvalId,
                code: "INVALID_RESPONSE",
              });
              return;
            }
            const data = parsed.data;
            if (data.status === "active" || data.status === "issued") {
              this.gitPendingApprovals.delete(meta.cacheKey);
              if (!data.redeem_token) {
                const existingSame = this.gitActiveLeases.get(meta.cacheKey);
                if (
                  data.token_delivered === true &&
                  existingSame &&
                  existingSame.leaseId === data.lease_id &&
                  existingSame.expiresAtMs > this.now()
                ) {
                  return;
                }
                const code =
                  data.token_delivered === true
                    ? "REDEEM_TOKEN_CONSUMED"
                    : "REDEEM_TOKEN_UNAVAILABLE";
                this.gitActiveLeases.delete(meta.cacheKey);
                this.bumpGitRevocationVersion(meta.cacheKey);
                this.recordGitStatus(meta, {
                  status: "error",
                  leaseId: data.lease_id,
                  approvalId: data.approval_id ?? pending.approvalId,
                  code,
                });
                return;
              }

              const issuedAtMs = this.now();
              const expiresAtMs = Date.parse(data.expires_at);
              if (!Number.isFinite(expiresAtMs) || expiresAtMs <= issuedAtMs) {
                this.recordGitStatus(meta, {
                  status: "expired",
                  leaseId: data.lease_id,
                  approvalId: data.approval_id ?? pending.approvalId,
                  expiresAt: data.expires_at,
                  code: "LEASE_EXPIRED",
                });
                this.emitAuditLog({
                  event: "expire",
                  leaseKind: "git_gitea",
                  leaseId: data.lease_id,
                  approvalId: data.approval_id ?? pending.approvalId,
                  code: "LEASE_EXPIRED",
                  source: "poll_approved",
                });
                return;
              }

              const repoScopes = resolveGitRepoScopesFromResponse(data, meta.repoSlugs);
              if (!repoScopes) {
                this.recordGitStatus(meta, {
                  status: "error",
                  leaseId: data.lease_id,
                  approvalId: data.approval_id ?? pending.approvalId,
                  code: "INVALID_RESPONSE",
                });
                return;
              }

              const prevActive = this.gitActiveLeases.get(meta.cacheKey);
              const activeRecord: ActiveGitLeaseRecord = {
                ...meta,
                leaseId: data.lease_id,
                approvalId: data.approval_id ?? pending.approvalId,
                redeemToken: data.redeem_token,
                expiresAt: data.expires_at,
                expiresAtMs,
                issuedAtMs,
                totalTtlMs: Math.max(1, expiresAtMs - issuedAtMs),
                repoScopes,
                ...(data.expires_at_scope !== undefined && data.expires_at_scope !== null
                  ? { expiresAtScope: data.expires_at_scope }
                  : {}),
                ...(data.forge_enforced_expiry !== undefined && data.forge_enforced_expiry !== null
                  ? { forgeEnforcedExpiry: data.forge_enforced_expiry }
                  : {}),
              };
              this.gitActiveLeases.set(meta.cacheKey, activeRecord);
              const activeTtlSec = Math.max(1, Math.round(activeRecord.totalTtlMs / 1000));
              this.recordGitStatus(
                { ...meta, repoSlugs: activeRecord.repoScopes },
                {
                  status: "active",
                  leaseId: activeRecord.leaseId,
                  approvalId: activeRecord.approvalId,
                  expiresAt: activeRecord.expiresAt,
                  ttlSec: activeTtlSec,
                  ...(activeRecord.expiresAtScope !== undefined
                    ? { expiresAtScope: activeRecord.expiresAtScope }
                    : {}),
                  ...(activeRecord.forgeEnforcedExpiry !== undefined
                    ? { forgeEnforcedExpiry: activeRecord.forgeEnforcedExpiry }
                    : {}),
                },
              );
              this.emitAuditLog({
                event: "grant",
                leaseKind: "git_gitea",
                leaseId: activeRecord.leaseId,
                approvalId: activeRecord.approvalId,
                repoCount: activeRecord.repoScopes.length,
                ttlSec: activeTtlSec,
                ok: true,
                source: "poll_approved",
              });
              if (prevActive && prevActive.leaseId !== activeRecord.leaseId) {
                void this.sendBestEffortRevoke(
                  credResult.hub,
                  meta.hubUrl,
                  prevActive.leaseId,
                  "git_gitea",
                  "superseded",
                );
              }
              return;
            }
            if (data.status === "approval_pending") {
              continue;
            }
            this.gitPendingApprovals.delete(meta.cacheKey);
            if (data.status === "denied") {
              this.recordGitStatus(meta, {
                status: "denied",
                approvalId: pending.approvalId,
                ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                code: "APPROVAL_DENIED",
              });
              return;
            }
            if (data.status === "expired") {
              this.recordGitStatus(meta, {
                status: "expired",
                approvalId: pending.approvalId,
                ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                expiresAt: pending.expiresAt,
                ...(pending.approvalExpiresAt
                  ? { approvalExpiresAt: pending.approvalExpiresAt }
                  : {}),
                ttlSec: pending.requestedTtlSec,
                code: "APPROVAL_EXPIRED",
              });
              this.emitAuditLog({
                event: "expire",
                leaseKind: "git_gitea",
                ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
                approvalId: pending.approvalId,
                code: "APPROVAL_EXPIRED",
                source: "poll",
              });
              return;
            }
            this.recordGitStatus(meta, {
              status: "revoked",
              approvalId: pending.approvalId,
              ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
              code: "LEASE_REVOKED",
            });
            return;
          }

          const code = this.extractSafeGitErrorCode(rawJson, credResult.hub.envCredential);
          if (response.status === 409 && code === "CLUSTER_MODE_REQUIRED") {
            this.gitPendingApprovals.delete(meta.cacheKey);
            this.gitActiveLeases.delete(meta.cacheKey);
            this.bumpGitRevocationVersion(meta.cacheKey);
            this.recordGitStatus(meta, {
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
            this.gitPendingApprovals.delete(meta.cacheKey);
            if (response.status === 401 || response.status === 403) {
              this.gitActiveLeases.delete(meta.cacheKey);
              this.bumpGitRevocationVersion(meta.cacheKey);
            }
            this.recordGitStatus(meta, {
              status: "error",
              approvalId: pending.approvalId,
              code: code ?? `HTTP_${response.status}`,
            });
            return;
          }

          if (attempt + 1 >= plan.maxAttempts || this.now() >= plan.deadlineMs) {
            this.gitPendingApprovals.delete(meta.cacheKey);
            if (!this.getStillValidGitActive(meta.cacheKey)) {
              this.recordGitStatus(meta, {
                status: "offline",
                approvalId: pending.approvalId,
                code:
                  this.now() >= plan.deadlineMs
                    ? "POLL_DEADLINE_EXCEEDED"
                    : (code ?? `HTTP_${response.status}`),
              });
            }
            return;
          }
          await abortableDelay(this.pollRetryDelayMs, pollController.signal);
        }

        if (
          !this.isGitStale(meta.cacheKey, startVersion) &&
          !pollController.signal.aborted &&
          this.gitPendingApprovals.get(meta.cacheKey)?.approvalId === pending.approvalId
        ) {
          this.gitPendingApprovals.delete(meta.cacheKey);
          if (!this.getStillValidGitActive(meta.cacheKey)) {
            this.recordGitStatus(meta, {
              status: "offline",
              approvalId: pending.approvalId,
              ...(pending.leaseId ? { leaseId: pending.leaseId } : {}),
              code: exhaustionCode,
            });
          }
        }
      } catch {
        // Swallow unexpected errors so background polling never triggers unhandled rejections.
      } finally {
        if (this.gitPollControllers.get(meta.cacheKey) === pollController) {
          this.gitPollControllers.delete(meta.cacheKey);
          this.gitPollBotIds.delete(meta.cacheKey);
        }
      }
    })();
  }
}
