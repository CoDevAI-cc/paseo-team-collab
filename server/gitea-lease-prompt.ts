import { normalizeHubBaseUrl } from "../shared/bots.js";

export type GiteaLeaseErrorCode =
  | "MISSING_TRIGGERED_BY_MEMBER"
  | "HUB_USER_UNBOUND"
  | "LEASE_MISSING"
  | "LEASE_PENDING_APPROVAL"
  | "APPROVAL_EXPIRED"
  | "LEASE_EXPIRED"
  | "LEASE_REVOKED"
  | "REPO_SCOPE_DENIED"
  | "LEASE_USER_MISMATCH"
  | "GIT_CREDENTIAL_NOT_CONFIGURED"
  | "GIT_CREDENTIAL_FORBIDDEN"
  | "REDEEM_TOKEN_CONSUMED"
  | "INVALID_REDEEM_TOKEN"
  | "ACTOR_OWNER_MISMATCH"
  | "WORKSPACE_UNCLAIMED"
  | "SYSTEM_BOT_FORBIDDEN"
  | "HOST_NOT_ALLOWED"
  | "INVALID_IPC_TOKEN"
  | "REPO_SLUG_REQUIRED"
  | "INVALID_REPO_SLUG"
  | (string & {});

export interface GiteaLeaseAuthPromptInput {
  code: GiteaLeaseErrorCode;
  memberId?: string | null;
  workspaceOwnerId?: string | null;
  hubUserId?: number | null;
  leaseMemberUserId?: number | null;
  repoSlug?: string | null;
  allowedRepoSlugs?: readonly string[];
  targetHost?: string | null;
  hubUrl?: string | null;
  approvalId?: string | null;
  existingLeaseApprovalId?: string | null;
  existingLeaseRepoScopes?: readonly string[];
  approvalExpiresAt?: string | null;
  approvalTtlSec?: number | null;
  expiresAt?: string | null;
  ttlSec?: number | null;
  nowMs?: number;
  expiresAtScope?: string | null;
  forgeEnforcedExpiry?: boolean | null;
  detail?: string | null;
}

export interface FormattedGiteaLeasePrompt {
  code: string;
  message: string;
  approvalUrl?: string;
  leaseAdvisoryNote?: string;
}

export function formatLeaseTtlLabel(ttlSec: number | null | undefined): string | undefined {
  if (typeof ttlSec !== "number" || !Number.isFinite(ttlSec) || ttlSec <= 0) {
    return undefined;
  }
  const roundedSec = Math.round(ttlSec);
  if (roundedSec % 3600 === 0) {
    return `${roundedSec / 3600}h / ${roundedSec}s`;
  }
  if (roundedSec % 60 === 0) {
    return `${roundedSec / 60}m / ${roundedSec}s`;
  }
  return `${roundedSec}s`;
}

export function formatApprovalRemainingLabel(remainingSec: number): string {
  const roundedSec = Math.max(1, Math.round(remainingSec));
  if (roundedSec % 3600 === 0 || roundedSec % 60 === 0 || roundedSec < 60) {
    return formatLeaseTtlLabel(roundedSec) ?? `${roundedSec}s`;
  }
  const hours = Math.floor(roundedSec / 3600);
  const minutes = Math.floor((roundedSec % 3600) / 60);
  const seconds = roundedSec % 60;
  if (hours > 0) {
    const parts = [`${hours}h`];
    if (minutes > 0) parts.push(`${minutes}m`);
    if (seconds > 0) parts.push(`${seconds}s`);
    return `${parts.join("")} / ${roundedSec}s`;
  }
  return `${minutes}m${seconds}s / ${roundedSec}s`;
}

export function buildHubApprovalUrl(
  hubUrl: string | null | undefined,
  approvalId: string | null | undefined,
): string | undefined {
  if (!hubUrl || !approvalId) {
    return undefined;
  }
  const normalizedHub = normalizeHubBaseUrl(hubUrl);
  const cleanApprovalId = approvalId.trim();
  if (!normalizedHub || !cleanApprovalId) {
    return undefined;
  }
  return `${normalizedHub}/#/team-bots/approvals?approvalId=${encodeURIComponent(cleanApprovalId)}`;
}

export function formatLeaseAdvisoryNote(
  expiresAtScope: string | null | undefined,
  forgeEnforcedExpiry: boolean | null | undefined,
  expiresAt?: string | null,
): string | undefined {
  const isAdvisory = expiresAtScope === "lease_advisory" || forgeEnforcedExpiry === false;
  if (!isAdvisory) {
    return undefined;
  }
  const expirySegment = expiresAt?.trim() ? `（租约到期时间：${expiresAt.trim()}）` : "";
  return `说明：当前租约采用 lease_advisory 模式（forge_enforced_expiry=false）${expirySegment}，到期限制由 Hub 与本机 Daemon 在校验与单次换取时执行；Gitea 服务端不会按该租约到期时间自动截断底层 PAT，若需提前彻底失效请在 Hub 撤销租约并同步吊销对应个人 PAT。`;
}

export function formatGiteaLeaseAuthPrompt(
  input: GiteaLeaseAuthPromptInput,
): FormattedGiteaLeasePrompt {
  const code = input.code.trim() || "LEASE_INVALID";
  const memberLabel = input.memberId?.trim() ? `@${input.memberId.trim()}` : "（缺失 memberId）";
  const repoLabel = input.repoSlug?.trim() ? `仓库 ${input.repoSlug.trim()}` : "目标仓库";
  const hostLabel = input.targetHost?.trim() ? `（${input.targetHost.trim()}）` : "";
  const normalizedHub = input.hubUrl ? normalizeHubBaseUrl(input.hubUrl) : null;
  const suppressStaleApprovalUrl =
    code === "LEASE_EXPIRED" ||
    code === "APPROVAL_EXPIRED" ||
    code === "LEASE_REVOKED" ||
    code === "REPO_SCOPE_DENIED";
  let approvalUrl = suppressStaleApprovalUrl
    ? undefined
    : buildHubApprovalUrl(input.hubUrl, input.approvalId);
  const leaseAdvisoryNote = formatLeaseAdvisoryNote(
    input.expiresAtScope,
    input.forgeEnforcedExpiry,
    input.expiresAt,
  );
  const hubHint = normalizedHub ? ` Hub（${normalizedHub}）` : " Hub ";
  const approvalHint = approvalUrl ? ` 审批链接：${approvalUrl}` : "";
  const ttlLabel = formatLeaseTtlLabel(input.ttlSec);
  const ttlInline = ttlLabel ? `，TTL ${ttlLabel}` : "";
  const defaultTtlInline = ttlLabel ? `（默认 TTL ${ttlLabel}）` : "";
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();

  let body: string;
  switch (code) {
    case "MISSING_TRIGGERED_BY_MEMBER": {
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：定时任务或 team Bot 缺少明确的触发成员身份（memberId: ${memberLabel}），按规则严禁回落工作区归属人代提。请由本人发起会话并完成租约授权后重试。`;
      break;
    }
    case "SYSTEM_BOT_FORBIDDEN": {
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：禁止系统 Bot（system-bot）或无人值守流程代提代码。请切换至真实成员认领的工作区并由本人授权后重试。`;
      break;
    }
    case "ACTOR_OWNER_MISMATCH": {
      const ownerLabel = input.workspaceOwnerId?.trim()
        ? `@${input.workspaceOwnerId.trim()}`
        : "（未知归属人）";
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：执行成员 ${memberLabel} 与工作区归属人 ${ownerLabel} 不一致，仅允许工作区归属人本人使用自己的租约写入 ${repoLabel}。`;
      break;
    }
    case "WORKSPACE_UNCLAIMED": {
      const detailSuffix = input.detail?.trim() ? `（${input.detail.trim()}）` : "";
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：目标工作区未认领或归属未确认${detailSuffix}，按 fail-closed 策略未注册 UDS 会话与短期租约。请先由成员 ${memberLabel} 使用 /iam @${input.memberId?.trim() || "<memberId>"} 认领工作区归属人后重试。`;
      break;
    }
    case "HUB_USER_UNBOUND": {
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：成员 ${memberLabel} 尚未绑定正整数 Hub 用户 ID（hubUserId），无法核验 ${repoLabel} 的个人租约。请先在 Team Collab 成员设置中为 ${memberLabel} 绑定 hubUserId。`;
      break;
    }
    case "LEASE_PENDING_APPROVAL": {
      const effectiveApprovalExpiresAt =
        input.approvalExpiresAt?.trim() || input.expiresAt?.trim() || null;
      const parsedApprovalExpiresAtMs = effectiveApprovalExpiresAt
        ? Date.parse(effectiveApprovalExpiresAt)
        : Number.NaN;
      const approvalTtlLabel = formatLeaseTtlLabel(input.approvalTtlSec);
      const postApprovalTtlNote = ttlLabel ? `批准后租约有效期 ${ttlLabel}` : null;

      let approvalWindowNote: string;
      let isApprovalWindowExpired = false;
      if (effectiveApprovalExpiresAt && Number.isFinite(parsedApprovalExpiresAtMs)) {
        const remainingMs = parsedApprovalExpiresAtMs - nowMs;
        if (remainingMs <= 0) {
          isApprovalWindowExpired = true;
          approvalWindowNote = `待审批窗口已过期，需重新发起审批（截止 ${effectiveApprovalExpiresAt}）`;
        } else {
          const remainingSec = Math.max(1, Math.round(remainingMs / 1000));
          approvalWindowNote = `待审批窗口剩余 ${formatApprovalRemainingLabel(remainingSec)}（截止 ${effectiveApprovalExpiresAt}）`;
        }
      } else if (approvalTtlLabel) {
        approvalWindowNote = `待审批窗口有效期 ${approvalTtlLabel}`;
      } else {
        approvalWindowNote = "待审批链接有时效（过期需重新发起申请）";
      }

      const detailParts = [
        "LEASE_PENDING_APPROVAL",
        approvalWindowNote,
        ...(postApprovalTtlNote ? [postApprovalTtlNote] : []),
      ];
      if (isApprovalWindowExpired) {
        approvalUrl = undefined;
        body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：成员 ${memberLabel} 对 ${repoLabel} 的${approvalWindowNote}（${detailParts.join("；")}）。旧审批链接已失效，请重新触发操作或重新打开会话以发起新审批。`;
      } else {
        const otherLeaseParts: string[] = [];
        if (input.existingLeaseRepoScopes && input.existingLeaseRepoScopes.length > 0) {
          otherLeaseParts.push(`其他活跃租约仅授权：${input.existingLeaseRepoScopes.join(", ")}`);
        }
        const existingApprovalId = input.existingLeaseApprovalId?.trim();
        const newApprovalId = input.approvalId?.trim();
        if (existingApprovalId && existingApprovalId !== newApprovalId) {
          otherLeaseParts.push(`旧租约审批单：${existingApprovalId}`);
        }
        const otherLeaseDistinction =
          otherLeaseParts.length > 0
            ? `（注意：${otherLeaseParts.join("，")}${
                newApprovalId
                  ? `；本次新申请（${input.repoSlug?.trim() || "目标仓库"}）审批单：${newApprovalId}`
                  : ""
              }，请勿混淆旧租约审批单）`
            : "";
        body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：成员 ${memberLabel} 对 ${repoLabel} 的短期租约正在等待审批（${detailParts.join("；")}）。请本人使用本人 JWT 登录${hubHint}确认批准后重试。${approvalHint}${otherLeaseDistinction}`;
      }
      break;
    }
    case "APPROVAL_EXPIRED": {
      const expiredAt = input.approvalExpiresAt?.trim() || input.expiresAt?.trim();
      const expiryInfo = expiredAt ? `（已于 ${expiredAt} 过期）` : "";
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：成员 ${memberLabel} 对 ${repoLabel} 的待审批窗口已过期${expiryInfo}（APPROVAL_EXPIRED${ttlInline}）。旧审批链接已失效，请由 ${memberLabel} 本人重新触发操作或重新打开会话以发起新审批。`;
      break;
    }
    case "LEASE_EXPIRED": {
      const expiryInfo = input.expiresAt?.trim() ? `（已于 ${input.expiresAt.trim()} 过期）` : "";
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：成员 ${memberLabel} 对 ${repoLabel} 的短期租约已过期${expiryInfo}（LEASE_EXPIRED${ttlInline}）。旧审批链接已失效，请由 ${memberLabel} 本人使用本人 Hub JWT 重新申请/续签该仓库租约，并在${hubHint}确认新的审批单后重试。`;
      break;
    }
    case "LEASE_REVOKED": {
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：成员 ${memberLabel} 对 ${repoLabel} 的短期租约已被吊销（LEASE_REVOKED${ttlInline}）。如需继续，请由 ${memberLabel} 本人使用本人 Hub JWT 重新申请并审批新租约。`;
      break;
    }
    case "LEASE_MISSING":
    case "REDEEM_TOKEN_CONSUMED":
    case "INVALID_REDEEM_TOKEN":
    case "REDEEM_TOKEN_REQUIRED": {
      const reasonSuffix =
        code === "REDEEM_TOKEN_CONSUMED"
          ? "（一次性 redeem_token 已被消费且本机内存无缓存，需要重申）"
          : `（${code}）`;
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：成员 ${memberLabel} 当前没有针对 ${repoLabel} 的有效内存租约${reasonSuffix}。请由 ${memberLabel} 本人使用本人 Hub JWT 向${hubHint}申请短期 git_gitea 租约${defaultTtlInline}并完成审批后重试。${approvalHint}`;
      break;
    }
    case "REPO_SCOPE_DENIED": {
      const existingApprovalId =
        input.existingLeaseApprovalId?.trim() || input.approvalId?.trim() || null;
      const scopeParts: string[] = [];
      if (input.allowedRepoSlugs && input.allowedRepoSlugs.length > 0) {
        scopeParts.push(`当前仅授权：${input.allowedRepoSlugs.join(", ")}`);
      }
      if (existingApprovalId) {
        scopeParts.push(`旧租约审批单：${existingApprovalId}`);
      }
      const allowedList = scopeParts.length > 0 ? `（${scopeParts.join("；")}）` : "";
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：成员 ${memberLabel} 的当前租约未覆盖 ${repoLabel}${allowedList}（REPO_SCOPE_DENIED${ttlInline}）。请由 ${memberLabel} 本人使用本人 Hub JWT 为 ${input.repoSlug?.trim() || "该仓库"} 申请新的独立租约并完成审批后重试（勿复用旧租约审批单）。`;
      break;
    }
    case "LEASE_USER_MISMATCH": {
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：租约持有人（hubUserId=${input.leaseMemberUserId ?? "unknown"}）与当前成员 ${memberLabel}（hubUserId=${input.hubUserId ?? "unbound"}）不一致（LEASE_USER_MISMATCH），严禁跨人代用凭据。请由 ${memberLabel} 本人重新申请租约。`;
      break;
    }
    case "GIT_CREDENTIAL_NOT_CONFIGURED":
    case "GIT_CREDENTIAL_FORBIDDEN": {
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：Hub Vault 中未找到成员 ${memberLabel} 可用于 ${repoLabel} 的个人 Gitea PAT 或权限不足（${code}）。请由 ${memberLabel} 本人登录${hubHint}个人凭证库（Vault）添加或更新 Gitea PAT 后重试。${approvalHint}`;
      break;
    }
    case "HOST_NOT_ALLOWED": {
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证请求：目标主机不在允许的受控 Gitea 主机列表中（HOST_NOT_ALLOWED）。`;
      break;
    }
    case "INVALID_IPC_TOKEN": {
      body = `Team Collab 已拒绝 Gitea${hostLabel} 本地凭证请求：会话 IPC 令牌无效或已失效（INVALID_IPC_TOKEN）。请重新打开会话后重试。`;
      break;
    }
    case "REPO_SLUG_REQUIRED":
    case "INVALID_REPO_SLUG": {
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作：无法解析合法的 owner/repo 仓库标识（${code}，repoSlug=${input.repoSlug?.trim() || "missing"}），按 fail-closed 策略拒绝。`;
      break;
    }
    default: {
      const detailSuffix = input.detail?.trim() ? `：${input.detail.trim()}` : "";
      body = `Team Collab 已拦截 Gitea${hostLabel} 凭证/写操作（memberId=${memberLabel}，${repoLabel}，${code}${detailSuffix}）。请由 ${memberLabel} 本人检查${hubHint}租约状态与个人 Vault Gitea PAT 后重试。${approvalHint}`;
      break;
    }
  }

  const message = leaseAdvisoryNote ? `${body} ${leaseAdvisoryNote}` : body;

  return {
    code,
    message: message.trim(),
    ...(approvalUrl ? { approvalUrl } : {}),
    ...(leaseAdvisoryNote ? { leaseAdvisoryNote } : {}),
  };
}
