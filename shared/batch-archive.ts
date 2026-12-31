import { type ClientNotificationFilter, matchesNotificationMemberScope } from "./contracts.js";
import type { ChangeRequestState, WorkspaceChangeRequestSummary } from "./forge-links.js";
import { resolveWorkspaceRunningState, type SidebarWorkspaceItem } from "./sidebar-model.js";

export interface TrackedPullRequestBaseline {
  url: string;
  state: ChangeRequestState;
}

export interface MergeTransitionEvaluation {
  shouldPrompt: boolean;
  dismissKey: string | null;
  nextBaseline: TrackedPullRequestBaseline | null;
}

export interface MergedPullRequestPromptCandidate {
  item: SidebarWorkspaceItem;
  changeRequest: WorkspaceChangeRequestSummary;
  dismissKey: string;
}

export type BatchArchiveTier = "forbidden" | "safe_clean_merged" | "risky_manual";

export type BatchArchiveRiskReason =
  | "unknown_git_state"
  | "dirty_worktree"
  | "unpushed_commits"
  | "unclaimed_workspace"
  | "teammate_owned"
  | "unmerged_or_no_pr"
  | "shared_git_checkout";

export interface BatchArchiveClassification {
  tier: BatchArchiveTier;
  riskReasons: BatchArchiveRiskReason[];
}

export interface BatchArchiveRiskyEntry {
  item: SidebarWorkspaceItem;
  riskReasons: BatchArchiveRiskReason[];
}

export interface BatchArchiveSelectionSummary {
  executableItems: SidebarWorkspaceItem[];
  safeItems: SidebarWorkspaceItem[];
  riskyItems: BatchArchiveRiskyEntry[];
  forbiddenItems: SidebarWorkspaceItem[];
  requiresRiskConfirmation: boolean;
}

export function buildMergedPrDismissKey(itemKey: string, prUrl: string): string {
  return `${itemKey}#${prUrl.trim()}`;
}

function isKeyInCollection(
  collection: ReadonlySet<string> | readonly string[] | null | undefined,
  target: string,
): boolean {
  if (!collection) {
    return false;
  }
  if (collection instanceof Set) {
    return collection.has(target);
  }
  return Array.isArray(collection) && collection.includes(target);
}

export function evaluateAuthoritativeMergeTransition(
  previousMap: ReadonlyMap<string, TrackedPullRequestBaseline>,
  itemKey: string,
  changeRequest: WorkspaceChangeRequestSummary | null | undefined,
  dismissedKeys?: ReadonlySet<string> | readonly string[] | null,
): MergeTransitionEvaluation {
  const previous = previousMap.get(itemKey) ?? null;

  if (!changeRequest || changeRequest.isAuthoritative !== true) {
    return {
      shouldPrompt: false,
      dismissKey: null,
      nextBaseline: previous,
    };
  }

  const normalizedUrl = changeRequest.url.trim();
  if (!normalizedUrl) {
    return {
      shouldPrompt: false,
      dismissKey: null,
      nextBaseline: previous,
    };
  }

  const dismissKey = buildMergedPrDismissKey(itemKey, normalizedUrl);

  if (changeRequest.state === "unknown") {
    return {
      shouldPrompt: false,
      dismissKey,
      nextBaseline: previous?.url === normalizedUrl ? previous : null,
    };
  }

  const nextBaseline: TrackedPullRequestBaseline = {
    url: normalizedUrl,
    state: changeRequest.state,
  };

  if (!previous || previous.url !== normalizedUrl) {
    return {
      shouldPrompt: false,
      dismissKey,
      nextBaseline,
    };
  }

  const wasOpenOrDraft = previous.state === "open" || previous.state === "draft";
  const becameMerged = changeRequest.state === "merged";
  const isDismissed =
    isKeyInCollection(dismissedKeys, dismissKey) || isKeyInCollection(dismissedKeys, itemKey);

  return {
    shouldPrompt: wasOpenOrDraft && becameMerged && !isDismissed,
    dismissKey,
    nextBaseline,
  };
}

export function reconcileAuthoritativeMergeTransitions(
  previousMap: ReadonlyMap<string, TrackedPullRequestBaseline>,
  items: readonly SidebarWorkspaceItem[],
  dismissedKeys?: ReadonlySet<string> | readonly string[] | null,
): {
  nextMap: Map<string, TrackedPullRequestBaseline>;
  promptCandidates: MergedPullRequestPromptCandidate[];
} {
  const nextMap = new Map<string, TrackedPullRequestBaseline>(previousMap);
  const promptCandidates: MergedPullRequestPromptCandidate[] = [];

  for (const item of items) {
    const evaluation = evaluateAuthoritativeMergeTransition(
      previousMap,
      item.key,
      item.changeRequest,
      dismissedKeys,
    );
    if (evaluation.nextBaseline) {
      nextMap.set(item.key, evaluation.nextBaseline);
    }
    if (evaluation.shouldPrompt && item.changeRequest && evaluation.dismissKey) {
      promptCandidates.push({
        item,
        changeRequest: item.changeRequest,
        dismissKey: evaluation.dismissKey,
      });
    }
  }

  return {
    nextMap,
    promptCandidates,
  };
}

/**
 * Filters merged PR archive prompts using each host's device notification filter.
 * When a host's filter has not been resolved yet (`undefined`), suppresses prompts
 * until either the filter loads or a fallback filter is explicitly provided.
 */
export function filterMergedPrPromptsByNotificationFilter(
  candidates: readonly MergedPullRequestPromptCandidate[],
  filtersByHost: ReadonlyMap<string, ClientNotificationFilter>,
  options?: {
    fallbackFilter?: ClientNotificationFilter | null;
  },
): MergedPullRequestPromptCandidate[] {
  if (candidates.length === 0) {
    return [];
  }
  const fallback = options?.fallbackFilter ?? null;
  return candidates.filter((candidate) => {
    const filter = filtersByHost.get(candidate.item.hostId) ?? fallback;
    if (!filter) {
      return false;
    }
    const owner = candidate.item.owner;
    return matchesNotificationMemberScope(filter, {
      ownerId: owner?.id ?? null,
      ownerKind: owner ? owner.kind : "unclaimed",
    });
  });
}

export function classifyBatchArchiveCandidate(
  item: SidebarWorkspaceItem,
  actingMemberId: string | null,
): BatchArchiveClassification {
  if (resolveWorkspaceRunningState(item).isRunning) {
    return {
      tier: "forbidden",
      riskReasons: [],
    };
  }

  const normalizedActingId = actingMemberId?.trim() || null;
  const riskReasons: BatchArchiveRiskReason[] = [];

  if (item.gitStateKnown !== true) {
    riskReasons.push("unknown_git_state");
  }
  if (item.gitDirty) {
    riskReasons.push("dirty_worktree");
  }
  if ((item.gitAhead ?? 0) > 0) {
    riskReasons.push("unpushed_commits");
  }

  if (item.teamCollabEnabledOnHost && item.owner === null) {
    riskReasons.push("unclaimed_workspace");
  } else if (!normalizedActingId || item.owner?.id !== normalizedActingId) {
    riskReasons.push("teammate_owned");
  }

  const isAuthoritativeMerged =
    item.changeRequest?.isAuthoritative === true && item.changeRequest.state === "merged";
  if (!isAuthoritativeMerged) {
    riskReasons.push("unmerged_or_no_pr");
  }

  if ((item.projectKind ?? "git") === "git" && !item.isWorktree) {
    riskReasons.push("shared_git_checkout");
  }

  if (riskReasons.length === 0) {
    return {
      tier: "safe_clean_merged",
      riskReasons: [],
    };
  }

  return {
    tier: "risky_manual",
    riskReasons,
  };
}

export function selectSafeCleanMergedKeys(
  items: readonly SidebarWorkspaceItem[],
  actingMemberId: string | null,
): string[] {
  const keys: string[] = [];
  for (const item of items) {
    if (classifyBatchArchiveCandidate(item, actingMemberId).tier === "safe_clean_merged") {
      keys.push(item.key);
    }
  }
  return keys;
}

const IDLE_ARCHIVE_DEFAULT_DAYS = 7;
const DAY_MS = 86_400_000;

/**
 * Selects workspaces idle longer than `days` (default 7), excluding protected items:
 * running, needs_input, pinned, currently active, open/draft PRs, or forbidden candidates.
 */
export function selectIdleOverDaysKeys(
  items: readonly SidebarWorkspaceItem[],
  actingMemberId: string | null,
  options?: {
    days?: number;
    nowMs?: number;
    activeWorkspaceKey?: string | null;
  },
): string[] {
  const days = options?.days ?? IDLE_ARCHIVE_DEFAULT_DAYS;
  const nowMs = options?.nowMs ?? Date.now();
  if (!Number.isFinite(days) || !Number.isFinite(nowMs)) {
    return [];
  }
  const cutoff = nowMs - Math.max(1, days) * DAY_MS;
  const activeKey = options?.activeWorkspaceKey ?? null;

  const keys: string[] = [];
  for (const item of items) {
    if (item.pinned || (activeKey && item.key === activeKey)) {
      continue;
    }
    if (
      item.agentStatus === "waiting_permission" ||
      item.agentStatus === "needs_input" ||
      (item.triage?.permissionCount ?? 0) > 0 ||
      (item.triage?.questionCount ?? 0) > 0 ||
      resolveWorkspaceRunningState(item).isRunning
    ) {
      continue;
    }
    const prState = item.changeRequest?.state;
    if (prState === "open" || prState === "draft") {
      continue;
    }
    if (!Number.isFinite(item.lastActivityAtMs) || item.lastActivityAtMs <= 0) {
      continue;
    }
    if (item.lastActivityAtMs >= cutoff) {
      continue;
    }
    if (classifyBatchArchiveCandidate(item, actingMemberId).tier === "forbidden") {
      continue;
    }
    keys.push(item.key);
  }
  return keys;
}

export function summarizeBatchArchiveSelection(
  items: readonly SidebarWorkspaceItem[],
  selectedKeys: ReadonlySet<string> | readonly string[],
  actingMemberId: string | null,
): BatchArchiveSelectionSummary {
  const selectedSet = selectedKeys instanceof Set ? selectedKeys : new Set<string>(selectedKeys);

  const executableItems: SidebarWorkspaceItem[] = [];
  const safeItems: SidebarWorkspaceItem[] = [];
  const riskyItems: BatchArchiveRiskyEntry[] = [];
  const forbiddenItems: SidebarWorkspaceItem[] = [];

  for (const item of items) {
    if (!selectedSet.has(item.key)) {
      continue;
    }
    const classification = classifyBatchArchiveCandidate(item, actingMemberId);
    if (classification.tier === "forbidden") {
      forbiddenItems.push(item);
      continue;
    }
    executableItems.push(item);
    if (classification.tier === "safe_clean_merged") {
      safeItems.push(item);
    } else {
      riskyItems.push({
        item,
        riskReasons: classification.riskReasons,
      });
    }
  }

  return {
    executableItems,
    safeItems,
    riskyItems,
    forbiddenItems,
    requiresRiskConfirmation: riskyItems.length > 0,
  };
}

export interface PaseoArchiveWarningLike {
  message?: unknown;
  code?: unknown;
  plugin?: unknown;
}

export interface PaseoWorkspaceArchiveOptionsLike {
  force?: boolean;
  requestId?: string;
}

export interface PaseoWorkspaceArchiveResultLike {
  requestId?: string;
  workspaceId?: string;
  archivedAt?: string | null;
  error?: unknown;
  warnings?: readonly PaseoArchiveWarningLike[] | null;
}

interface PaseoWorkspaceRefArchiveLike {
  archive?: (options?: PaseoWorkspaceArchiveOptionsLike) => Promise<unknown> | unknown;
}

interface PaseoWorkspacesApiArchiveLike {
  archive?: (
    workspaceId: string,
    options?: PaseoWorkspaceArchiveOptionsLike,
  ) => Promise<unknown> | unknown;
  ref?: (workspaceId: string) => PaseoWorkspaceRefArchiveLike | null | undefined;
}

export function extractWorkspaceArchiveWarnings(
  result: PaseoWorkspaceArchiveResultLike | null | undefined,
): string[] {
  if (!result || !Array.isArray(result.warnings)) {
    return [];
  }
  const warnings: string[] = [];
  for (const w of result.warnings) {
    if (!w || typeof w !== "object") {
      continue;
    }
    if (typeof w.message === "string" && w.message.trim().length > 0) {
      warnings.push(w.message.trim());
    } else if (typeof w.code === "string" && w.code.trim().length > 0) {
      warnings.push(w.code.trim());
    }
  }
  return warnings;
}

export function verifyWorkspaceArchiveResult(
  result: PaseoWorkspaceArchiveResultLike | null | undefined,
): { ok: true; archivedAt: string } | { ok: false; error: string; warnings?: string[] } {
  if (!result || typeof result !== "object") {
    return { ok: false, error: "Empty archive response" };
  }
  if (result.error) {
    if (typeof result.error === "string" && result.error.trim()) {
      return { ok: false, error: result.error.trim() };
    }
    if (typeof result.error === "object") {
      const msg = (result.error as { message?: unknown }).message;
      if (typeof msg === "string" && msg.trim()) {
        return { ok: false, error: msg.trim() };
      }
      const code = (result.error as { code?: unknown }).code;
      if (typeof code === "string" && code.trim()) {
        return { ok: false, error: code.trim() };
      }
    }
    return { ok: false, error: String(result.error) };
  }
  if (typeof result.archivedAt === "string" && result.archivedAt.trim().length > 0) {
    return { ok: true, archivedAt: result.archivedAt.trim() };
  }
  const warnings = extractWorkspaceArchiveWarnings(result);
  if (warnings.length > 0) {
    return { ok: false, error: warnings.join("; "), warnings };
  }
  return { ok: false, error: "Workspace archive was not confirmed by daemon" };
}

export async function archiveWorkspaceWithOptions(
  workspacesApi: unknown,
  workspaceId: string,
  options?: PaseoWorkspaceArchiveOptionsLike,
): Promise<PaseoWorkspaceArchiveResultLike | undefined> {
  if (!workspacesApi || typeof workspacesApi !== "object") {
    return undefined;
  }
  const api = workspacesApi as PaseoWorkspacesApiArchiveLike;
  if (typeof api.archive === "function") {
    const res =
      options !== undefined
        ? await api.archive(workspaceId, options)
        : await api.archive(workspaceId);
    return res && typeof res === "object" ? (res as PaseoWorkspaceArchiveResultLike) : undefined;
  }
  if (typeof api.ref === "function") {
    const wsRef = api.ref(workspaceId);
    if (wsRef && typeof wsRef.archive === "function") {
      const res = options !== undefined ? await wsRef.archive(options) : await wsRef.archive();
      return res && typeof res === "object" ? (res as PaseoWorkspaceArchiveResultLike) : undefined;
    }
  }
  return undefined;
}
