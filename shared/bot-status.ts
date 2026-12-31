import type { BotDefinition, BotRuntimeStatus, BotThreadKind } from "./bots.js";

/**
 * Resolve the per-member read-cursor key for a bot.
 * Authenticated viewers always use their normalized member ID; unauthenticated
 * reads fall back to the owner for personal bots or `"__guest__"` for team bots.
 */
export function resolveBotReaderKey(
  bot: Pick<BotDefinition, "scope" | "ownerMemberId">,
  actorMemberId: string | null | undefined,
): string {
  const actor = typeof actorMemberId === "string" ? actorMemberId.trim().toLowerCase() : "";
  if (actor) {
    return actor;
  }
  if (bot.scope === "personal") {
    return bot.ownerMemberId.trim().toLowerCase();
  }
  return "__guest__";
}

/**
 * Return true when `candidate` is strictly newer than `watermark` (or present
 * when `watermark` is missing). Prefers epoch-ms comparison when both parse.
 */
export function isIsoAfter(
  candidate: string | null | undefined,
  watermark: string | null | undefined,
): boolean {
  if (!candidate) return false;
  if (!watermark) return true;
  const candMs = Date.parse(candidate);
  const markMs = Date.parse(watermark);
  if (Number.isFinite(candMs) && Number.isFinite(markMs)) {
    return candMs > markMs;
  }
  return candidate > watermark;
}

export interface BotThreadStatusInput {
  threadKind: BotThreadKind;
  pendingPermissions: number;
  requiresAttention?: boolean | null;
  attentionReason?: string | null;
  isLiveRunning: boolean;
  isLiveError: boolean;
  lastTurnCompletedAt?: string | null;
  lastTurnStopKind?: string | null;
  lastTurnAsksUser?: boolean | null;
  lastReadAt?: string | null;
}

export interface BotThreadStatusResult {
  runtimeStatus: BotRuntimeStatus;
  needsReply: boolean;
  isCompletedUnread: boolean;
  countsAsUnread: boolean;
}

/**
 * Derive single-thread runtime status under rule 1a:
 * - Permission approvals always surface as `waiting_permission` (including delegations).
 * - Delegation input-wait signals split into `delegation_waiting` with `needsReply = false`.
 * - Normal completed human turns without 1a signals resolve to `unread`, never `needs_input`.
 * - Normal completed schedule/delegation turns stay `idle`.
 */
export function deriveBotThreadRuntimeStatus(input: BotThreadStatusInput): BotThreadStatusResult {
  const isPermission =
    input.pendingPermissions > 0 ||
    Boolean(input.requiresAttention && input.attentionReason === "permission");
  const isAttentionQuestion = Boolean(
    input.requiresAttention &&
    (input.attentionReason === "question" ||
      input.attentionReason === "asks_user" ||
      input.attentionReason === "input"),
  );
  const isAsksUser = Boolean(input.lastTurnAsksUser || input.lastTurnStopKind === "asks_user");
  const isFailedStop = input.lastTurnStopKind === "failed" || input.lastTurnStopKind === "quota";
  const isCompletedUnread = isIsoAfter(input.lastTurnCompletedAt ?? null, input.lastReadAt ?? null);
  const isDelegation = input.threadKind === "delegation";
  let isUnackedAsksUser = false;
  if (isAsksUser) {
    if (isDelegation) {
      isUnackedAsksUser = true;
    } else {
      isUnackedAsksUser = input.lastTurnCompletedAt ? isCompletedUnread : !input.lastReadAt;
    }
  }
  const hasInputSignal = isUnackedAsksUser || isAttentionQuestion;

  let runtimeStatus: BotRuntimeStatus = "idle";
  let needsReply = false;

  if (isPermission) {
    runtimeStatus = "waiting_permission";
  } else if (input.isLiveRunning) {
    runtimeStatus = "running";
  } else if (hasInputSignal) {
    if (isDelegation) {
      runtimeStatus = "delegation_waiting";
      needsReply = false;
    } else {
      runtimeStatus = "needs_input";
      needsReply = true;
    }
  } else if (input.isLiveError || (isCompletedUnread && isFailedStop)) {
    runtimeStatus = "error";
  } else if (isCompletedUnread && input.threadKind === "human") {
    runtimeStatus = "unread";
  }

  const countsAsUnread =
    runtimeStatus === "unread" ||
    runtimeStatus === "needs_input" ||
    (runtimeStatus === "error" && isCompletedUnread);

  return {
    runtimeStatus,
    needsReply,
    isCompletedUnread,
    countsAsUnread,
  };
}

export interface BotAggregateStatusSignals {
  hasPermission: boolean;
  hasRunning: boolean;
  hasNeedsInput: boolean;
  hasError: boolean;
  hasDelegationWaiting: boolean;
  hasUnread: boolean;
  pendingEvolutionCount?: number;
  pausedByGuardrail?: boolean;
  /**
   * When true, `pausedByGuardrail` wins before active thread signals (used by graph topology).
   * When false (default), active thread signals win and `paused` only applies otherwise.
   */
  pausePrecedesActiveSignals?: boolean;
}

/**
 * Aggregate thread-level status signals into a Bot-level runtime status.
 * Canonical priority:
 * waiting_permission > running > needs_input > error > delegation_waiting > unread > idle
 */
export function aggregateBotRuntimeStatus(signals: BotAggregateStatusSignals): BotRuntimeStatus {
  if (signals.pausePrecedesActiveSignals && signals.pausedByGuardrail) {
    return "paused";
  }
  if (signals.hasPermission) {
    return "waiting_permission";
  }
  if (signals.hasRunning) {
    return "running";
  }
  if (signals.hasNeedsInput) {
    return "needs_input";
  }
  if (signals.hasError) {
    return "error";
  }
  if (signals.hasDelegationWaiting) {
    return "delegation_waiting";
  }
  if (signals.hasUnread || (signals.pendingEvolutionCount ?? 0) > 0) {
    return "unread";
  }
  if (signals.pausedByGuardrail) {
    return "paused";
  }
  return "idle";
}
