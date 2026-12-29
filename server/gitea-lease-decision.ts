import {
  formatGiteaLeaseAuthPrompt,
  type FormattedGiteaLeasePrompt,
} from "./gitea-lease-prompt.js";
import {
  DEFAULT_GIT_LEASE_TTL_SEC,
  type ActiveGitLeaseInfo,
  type HubLeaseBroker,
} from "./hub-lease-broker.js";

export type GiteaLeaseDecision =
  | {
      kind: "active";
      lease: ActiveGitLeaseInfo;
    }
  | {
      kind: "needs_reopen";
      reason: "latest_expired" | "active_expired" | "scoped_session_missing";
      replacesLeaseId?: string;
      expiredLease?: ActiveGitLeaseInfo;
      otherActiveLease: ActiveGitLeaseInfo | null;
      fallbackPrompt: FormattedGiteaLeasePrompt;
    }
  | {
      kind: "deny";
      prompt: FormattedGiteaLeasePrompt;
      missingTargetLease?: boolean;
      expiredLease?: ActiveGitLeaseInfo;
    };

export interface EvaluateGiteaMultiRepoLeaseInput {
  broker: Pick<
    HubLeaseBroker,
    "getActiveGitLease" | "getPendingGitApproval" | "getLatestGitLeaseStatus"
  >;
  memberId: string;
  memberUserId: number;
  repoSlug: string;
  normalizedHost: string;
  hubUrlFallback: string | null;
  sessionAllowedRepoSlugs?: readonly string[];
  allowAutoReopenOnExpired: boolean;
  /** True only for controlled `bot_main_scoped` sessions after repo allowlist checks pass. */
  allowScopedOnDemandRequest?: boolean;
  nowMs: number;
}

export function mapGitLeaseStatusToPromptCode(
  status: ReturnType<HubLeaseBroker["getLatestGitLeaseStatus"]>,
): string {
  if (!status) {
    return "LEASE_MISSING";
  }
  if (status.status === "pending_approval") {
    return "LEASE_PENDING_APPROVAL";
  }
  if (status.status === "expired") {
    return status.code === "APPROVAL_EXPIRED" ? "APPROVAL_EXPIRED" : "LEASE_EXPIRED";
  }
  if (status.status === "revoked") {
    return "LEASE_REVOKED";
  }
  if (status.code) {
    return status.code;
  }
  return "LEASE_MISSING";
}

/**
 * Single 4-level multi-repo Gitea lease decision engine (pure in-memory, zero I/O).
 *
 * Evaluation order:
 * 0) Enforce `sessionAllowedRepoSlugs` allowlist when present.
 * 1) Active lease covering target `repoSlug` (verify `memberUserId`, `repoScopes`, expiry).
 * 2) Unexpired pending approval covering target `repoSlug`.
 * 3) Latest status covering target `repoSlug` (optionally reopen if expired).
 * 4) If target repo has no lease/status: allow scoped on-demand request (when enabled)
 *    or emit narrow-scope `REPO_SCOPE_DENIED` hint for another active lease / `LEASE_MISSING`.
 */
export function evaluateGiteaMultiRepoLease(
  input: EvaluateGiteaMultiRepoLeaseInput,
): GiteaLeaseDecision {
  const {
    broker,
    memberId,
    memberUserId,
    repoSlug,
    normalizedHost,
    hubUrlFallback,
    sessionAllowedRepoSlugs,
    allowAutoReopenOnExpired,
    allowScopedOnDemandRequest = false,
    nowMs,
  } = input;

  if (sessionAllowedRepoSlugs !== undefined && !sessionAllowedRepoSlugs.includes(repoSlug)) {
    const prompt = formatGiteaLeaseAuthPrompt({
      code: "REPO_SCOPE_DENIED",
      memberId,
      repoSlug,
      allowedRepoSlugs: sessionAllowedRepoSlugs,
      targetHost: normalizedHost,
      hubUrl: hubUrlFallback,
    });
    return { kind: "deny", prompt };
  }

  // (1) Active lease covering target repoSlug
  const activeLease = broker.getActiveGitLease({
    memberUserId,
    repoSlug,
  });

  if (activeLease) {
    if (activeLease.memberUserId !== memberUserId) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "LEASE_USER_MISMATCH",
        memberId,
        hubUserId: memberUserId,
        leaseMemberUserId: activeLease.memberUserId,
        repoSlug,
        targetHost: normalizedHost,
        hubUrl: activeLease.hubUrl,
      });
      return { kind: "deny", prompt };
    }

    if (!activeLease.repoScopes.includes(repoSlug)) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "REPO_SCOPE_DENIED",
        memberId,
        repoSlug,
        allowedRepoSlugs: activeLease.repoScopes,
        targetHost: normalizedHost,
        hubUrl: activeLease.hubUrl,
        existingLeaseApprovalId: activeLease.approvalId,
        ttlSec: activeLease.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
      });
      return { kind: "deny", prompt };
    }

    if (nowMs >= activeLease.expiresAtMs) {
      const fallbackPrompt = formatGiteaLeaseAuthPrompt({
        code: "LEASE_EXPIRED",
        memberId,
        repoSlug,
        targetHost: normalizedHost,
        hubUrl: activeLease.hubUrl,
        expiresAt: activeLease.expiresAt,
        ttlSec: activeLease.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
        nowMs,
        expiresAtScope: activeLease.expiresAtScope,
        forgeEnforcedExpiry: activeLease.forgeEnforcedExpiry,
      });
      if (allowAutoReopenOnExpired) {
        const otherActiveLease = broker.getActiveGitLease({ memberUserId });
        return {
          kind: "needs_reopen",
          reason: "active_expired",
          replacesLeaseId: activeLease.leaseId,
          expiredLease: activeLease,
          otherActiveLease,
          fallbackPrompt,
        };
      }
      return { kind: "deny", prompt: fallbackPrompt, expiredLease: activeLease };
    }

    return { kind: "active", lease: activeLease };
  }

  // (2) Unexpired pending approval covering target repoSlug
  const pendingApproval = broker.getPendingGitApproval({
    memberUserId,
    repoSlug,
  });
  if (pendingApproval) {
    const prompt = formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId,
      repoSlug,
      targetHost: normalizedHost,
      hubUrl: pendingApproval.hubUrl ?? hubUrlFallback,
      approvalId: pendingApproval.approvalId,
      approvalExpiresAt: pendingApproval.approvalExpiresAt,
      expiresAt: pendingApproval.expiresAt,
      ttlSec: pendingApproval.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
      nowMs,
    });
    return { kind: "deny", prompt };
  }

  // (3) Latest status covering target repoSlug
  const latestStatus = broker.getLatestGitLeaseStatus({
    memberUserId,
    repoSlug,
  });
  if (latestStatus) {
    const fallbackPrompt = formatGiteaLeaseAuthPrompt({
      code: mapGitLeaseStatusToPromptCode(latestStatus),
      memberId,
      repoSlug,
      targetHost: normalizedHost,
      hubUrl: latestStatus.hubUrl ?? hubUrlFallback,
      approvalId: latestStatus.approvalId,
      approvalExpiresAt: latestStatus.approvalExpiresAt,
      expiresAt: latestStatus.expiresAt,
      ttlSec: latestStatus.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
      nowMs,
      expiresAtScope: latestStatus.expiresAtScope,
      forgeEnforcedExpiry: latestStatus.forgeEnforcedExpiry,
      detail: latestStatus.message,
    });
    if (latestStatus.status === "expired" && allowAutoReopenOnExpired) {
      const otherActiveLease = broker.getActiveGitLease({ memberUserId });
      return {
        kind: "needs_reopen",
        reason: "latest_expired",
        ...(latestStatus.leaseId ? { replacesLeaseId: latestStatus.leaseId } : {}),
        otherActiveLease,
        fallbackPrompt,
      };
    }
    return { kind: "deny", prompt: fallbackPrompt };
  }

  // (4) No matching lease/status for target repoSlug
  const otherActiveLease = broker.getActiveGitLease({ memberUserId });
  const missingPrompt = formatGiteaLeaseAuthPrompt({
    code: "LEASE_MISSING",
    memberId,
    repoSlug,
    targetHost: normalizedHost,
    hubUrl: hubUrlFallback,
    ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
    nowMs,
  });

  if (allowScopedOnDemandRequest) {
    return {
      kind: "needs_reopen",
      reason: "scoped_session_missing",
      otherActiveLease,
      fallbackPrompt: missingPrompt,
    };
  }

  if (otherActiveLease) {
    const prompt = formatGiteaLeaseAuthPrompt({
      code: "REPO_SCOPE_DENIED",
      memberId,
      repoSlug,
      allowedRepoSlugs: otherActiveLease.repoScopes,
      targetHost: normalizedHost,
      hubUrl: otherActiveLease.hubUrl,
      existingLeaseApprovalId: otherActiveLease.approvalId,
      expiresAt: otherActiveLease.expiresAt,
      ttlSec: otherActiveLease.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
      expiresAtScope: otherActiveLease.expiresAtScope,
      forgeEnforcedExpiry: otherActiveLease.forgeEnforcedExpiry,
      nowMs,
    });
    return { kind: "deny", prompt, missingTargetLease: true };
  }

  return { kind: "deny", prompt: missingPrompt, missingTargetLease: true };
}
