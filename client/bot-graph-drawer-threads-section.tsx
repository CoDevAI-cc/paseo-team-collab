import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { openExternalUrl, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatTaskDurationCompact,
  isBotTaskTerminalStatus,
  resolveThreadWaitingDurationMs,
  sanitizeRelatedPrUrl,
  sanitizeThreadReplySnippet,
  type BotGraphBotThreadSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyTaskNode,
  type BotThreadSummary,
  type CommandCenterErrorCode,
} from "../shared/contracts.js";
import { ensureContrastColor, pickReadableForeground, withColorAlpha } from "./appearance.js";
import {
  getGraphThreadKindLabelKey,
  getGraphThreadLifecycleLabelKey,
} from "./bot-topology-view.js";
import { getTeamCollabHostEntry, openHostBotWorkbench } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { renderWebSafeExternalLink } from "./web.js";

export interface BotGraphEdgeFilterState {
  readonly edgeKey: string;
  readonly fromNodeKey: string;
  readonly toNodeKey: string;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly fromBotId?: string | null;
  readonly fromMemberId?: string | null;
  readonly sourceEdgeKeys?: readonly string[];
}

export function matchesThreadEdgeFilter(
  thr: BotGraphBotThreadSummary,
  filter: BotGraphEdgeFilterState,
): boolean {
  if (
    thr.edgeKey &&
    (thr.edgeKey === filter.edgeKey || filter.sourceEdgeKeys?.includes(thr.edgeKey))
  ) {
    return true;
  }
  const targetBotId = filter.toNodeKey.startsWith("bot:") ? filter.toNodeKey.slice(4) : null;
  if (targetBotId && thr.botId !== targetBotId) {
    return false;
  }
  const fromBotId =
    filter.fromBotId ??
    (filter.fromNodeKey.startsWith("bot:") ? filter.fromNodeKey.slice(4) : null);
  if (fromBotId && thr.originBotId && thr.originBotId === fromBotId) {
    return true;
  }
  const fromMemberId =
    filter.fromMemberId ??
    (filter.fromNodeKey.startsWith("member:") ? filter.fromNodeKey.slice(7) : null);
  if (fromMemberId && thr.originMemberId && thr.originMemberId === fromMemberId) {
    return true;
  }
  return false;
}

export type ThreadTriageGroup = "action_needed" | "running" | "archivable" | "other";
export type ThreadTriageFilter = "all" | "action_needed" | "running" | "over_48h";
export type ThreadTriageSort = "waiting_longest" | "recent_activity";

export const THREAD_OVER_48H_MS = 48 * 60 * 60 * 1000;

export interface DrawerThreadMetadata {
  readonly pinnedAt: string | null;
  readonly delegationSettledAt: string | null;
  readonly archivedAt: string | null;
  readonly isPrimary: boolean;
  readonly kind: BotGraphBotThreadSummary["kind"];
  readonly liveStatus?: BotGraphBotThreadSummary["runtimeStatus"] | null;
  readonly lastTurnAsksUser?: boolean;
  readonly lastTurnStopKind?: string | null;
}

export interface DrawerLinkedDelegation {
  readonly delegationId: string;
  readonly title: string;
  readonly status: string;
}

export interface DrawerThreadCounts {
  readonly total: number;
  readonly actionNeeded: number;
  readonly running: number;
  readonly archivable: number;
  readonly over48h: number;
  readonly other: number;
  readonly settledBatchCount: number;
  readonly settledOutsideListCount: number;
  readonly humanReadyCount: number;
}

// Mirrors BotDelegation.isActiveDelegationStatus (server/bot-delegation.ts:2959)
// plus active edge/task display states emitted in topology snapshots.
export const ACTIVE_DELEGATION_STATUSES = new Set([
  "running",
  "waiting_permission",
  "needs_input",
  "pending",
  "queued",
  "waiting",
  "in_progress",
  "active",
]);

export function isDrawerActiveDelegationStatus(status: string): boolean {
  return ACTIVE_DELEGATION_STATUSES.has(status);
}

const KNOWN_ERROR_CODE_KEYS: Readonly<
  Record<
    CommandCenterErrorCode,
    | "botGraph.errConflictStaleVersion"
    | "botGraph.errConflictAlreadySettled"
    | "botGraph.errConflictIdempotencyMismatch"
    | "botGraph.errPermissionDenied"
    | "botGraph.errInvalidTargetBot"
    | "botGraph.errInvalidIconKey"
    | "botGraph.errNotFound"
  >
> = Object.freeze({
  CONFLICT_STALE_VERSION: "botGraph.errConflictStaleVersion",
  CONFLICT_ALREADY_SETTLED: "botGraph.errConflictAlreadySettled",
  CONFLICT_IDEMPOTENCY_MISMATCH: "botGraph.errConflictIdempotencyMismatch",
  PERMISSION_DENIED: "botGraph.errPermissionDenied",
  INVALID_TARGET_BOT: "botGraph.errInvalidTargetBot",
  INVALID_ICON_KEY: "botGraph.errInvalidIconKey",
  NOT_FOUND: "botGraph.errNotFound",
});

function extractCommandCenterErrorCode(err: unknown): CommandCenterErrorCode | null {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && Object.hasOwn(KNOWN_ERROR_CODE_KEYS, code)) {
      return code as CommandCenterErrorCode;
    }
    const cause = (err as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string" && Object.hasOwn(KNOWN_ERROR_CODE_KEYS, causeCode)) {
        return causeCode as CommandCenterErrorCode;
      }
    }
  }
  const message = err instanceof Error ? err.message : String(err ?? "");
  const codes = Object.keys(KNOWN_ERROR_CODE_KEYS) as CommandCenterErrorCode[];
  return codes.find((code) => message.includes(code)) ?? null;
}

function isUnsafeRuntimeStatusForBatchArchive(
  status: BotGraphBotThreadSummary["runtimeStatus"] | null | undefined,
): boolean {
  return (
    status === "running" ||
    status === "waiting_permission" ||
    status === "delegation_waiting" ||
    status === "needs_input" ||
    status === "error"
  );
}

/**
 * Mirrors server `listSettledDelegationThreadsForBot` + `isThreadSafeToAutoArchive`
 * (server/bot-runtime.ts:5950-6030).
 */
export function isThreadSettledDelegationCandidate(
  thr: BotGraphBotThreadSummary | undefined,
  meta: DrawerThreadMetadata | undefined,
  hasActiveDelegation = false,
): boolean {
  if (!meta) return false;
  if (meta.archivedAt || meta.isPrimary || thr?.isPrimary) return false;
  if (meta.kind !== "delegation") return false;
  if (!meta.delegationSettledAt) return false;
  if (hasActiveDelegation) return false;
  if (thr?.needsReply) {
    return false;
  }
  const effectiveStatus = thr?.runtimeStatus ?? meta.liveStatus ?? null;
  if (isUnsafeRuntimeStatusForBatchArchive(effectiveStatus)) {
    return false;
  }
  return true;
}

export function classifyDrawerThreadGroup(
  thr: BotGraphBotThreadSummary,
  meta?: DrawerThreadMetadata,
  hasActiveDelegation = false,
): ThreadTriageGroup {
  if (
    thr.runtimeStatus === "waiting_permission" ||
    thr.needsReply ||
    thr.runtimeStatus === "needs_input" ||
    thr.runtimeStatus === "error"
  ) {
    return "action_needed";
  }
  if (thr.runtimeStatus === "running" || thr.runtimeStatus === "delegation_waiting") {
    return "running";
  }
  if (
    thr.lifecycleState === "ready_to_archive" ||
    isThreadSettledDelegationCandidate(thr, meta, hasActiveDelegation)
  ) {
    return "archivable";
  }
  return "other";
}

export function isDrawerThreadOver48h(
  thr: BotGraphBotThreadSummary,
  referenceMs: number,
  meta?: DrawerThreadMetadata,
): boolean {
  const refIso = Number.isFinite(referenceMs) ? new Date(referenceMs).toISOString() : undefined;
  const waitMs = resolveThreadWaitingDurationMs(thr, refIso);
  if (waitMs !== null && waitMs >= THREAD_OVER_48H_MS) {
    return true;
  }
  if (meta?.delegationSettledAt) {
    const settledMs = Date.parse(meta.delegationSettledAt);
    if (Number.isFinite(settledMs) && referenceMs - settledMs >= THREAD_OVER_48H_MS) {
      return true;
    }
  }
  const activityMs = Date.parse(thr.lastActivityAt);
  if (Number.isFinite(activityMs) && referenceMs - activityMs >= THREAD_OVER_48H_MS) {
    return true;
  }
  return false;
}

export function computeDrawerThreadCounts(
  threads: readonly BotGraphBotThreadSummary[],
  metaById: Readonly<Record<string, DrawerThreadMetadata>>,
  referenceMs: number,
  activeDelegationThreadIds?: Readonly<Record<string, boolean>>,
): DrawerThreadCounts {
  let actionNeeded = 0;
  let running = 0;
  let archivable = 0;
  let over48h = 0;
  let other = 0;
  let settledInListCount = 0;
  let settledOutsideListCount = 0;
  const visibleThreadById = new Map<string, BotGraphBotThreadSummary>();

  threads.forEach((thr) => {
    visibleThreadById.set(thr.threadId, thr);
    const meta = metaById[thr.threadId];
    const hasActiveDel = Boolean(activeDelegationThreadIds?.[thr.threadId]);
    const group = classifyDrawerThreadGroup(thr, meta, hasActiveDel);
    if (group === "action_needed") {
      actionNeeded += 1;
    } else if (group === "running") {
      running += 1;
    } else if (group === "archivable") {
      archivable += 1;
    } else {
      other += 1;
    }
    if (isDrawerThreadOver48h(thr, referenceMs, meta)) {
      over48h += 1;
    }
    if (isThreadSettledDelegationCandidate(thr, meta, hasActiveDel)) {
      settledInListCount += 1;
    }
  });

  // Count full-bot settled delegation threads returned by getBot beyond the capped drawer slice.
  Object.entries(metaById).forEach(([threadId, meta]) => {
    if (visibleThreadById.has(threadId)) return;
    if (meta.archivedAt) return;
    const hasActiveDel = Boolean(activeDelegationThreadIds?.[threadId]);
    if (isThreadSettledDelegationCandidate(undefined, meta, hasActiveDel)) {
      settledOutsideListCount += 1;
    }
  });

  return {
    total: threads.length,
    actionNeeded,
    running,
    archivable,
    over48h,
    other,
    settledBatchCount: settledInListCount + settledOutsideListCount,
    settledOutsideListCount,
    humanReadyCount: Math.max(0, archivable - settledInListCount),
  };
}

export function filterAndSortDrawerThreads(
  threads: readonly BotGraphBotThreadSummary[],
  metaById: Readonly<Record<string, DrawerThreadMetadata>>,
  options: {
    query: string;
    filter: ThreadTriageFilter;
    sort: ThreadTriageSort;
    referenceMs: number;
    linkedTaskByThreadId?: Readonly<Record<string, BotGraphTopologyTaskNode>>;
  },
): BotGraphBotThreadSummary[] {
  const normalizedQuery = options.query.trim().toLowerCase();
  const refIso = Number.isFinite(options.referenceMs)
    ? new Date(options.referenceMs).toISOString()
    : undefined;

  const filtered = threads.filter((thr) => {
    const meta = metaById[thr.threadId];
    if (normalizedQuery) {
      const taskTitle = options.linkedTaskByThreadId?.[thr.threadId]?.title ?? "";
      const hay = `${thr.title}\0${thr.threadId}\0${taskTitle}`.toLowerCase();
      if (!hay.includes(normalizedQuery)) {
        return false;
      }
    }
    if (options.filter === "action_needed") {
      return classifyDrawerThreadGroup(thr, meta) === "action_needed";
    }
    if (options.filter === "running") {
      return classifyDrawerThreadGroup(thr, meta) === "running";
    }
    if (options.filter === "over_48h") {
      return isDrawerThreadOver48h(thr, options.referenceMs, meta);
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (options.sort === "recent_activity") {
      const actA = Date.parse(a.lastActivityAt);
      const actB = Date.parse(b.lastActivityAt);
      const validA = Number.isFinite(actA);
      const validB = Number.isFinite(actB);
      if (validA && validB && actA !== actB) {
        return actB - actA;
      }
      if (validA !== validB) return validA ? -1 : 1;
      return a.threadId.localeCompare(b.threadId);
    }

    const waitA = resolveThreadWaitingDurationMs(a, refIso);
    const waitB = resolveThreadWaitingDurationMs(b, refIso);
    if (waitA !== null && waitB !== null && waitA !== waitB) {
      return waitB - waitA;
    }
    if ((waitA !== null) !== (waitB !== null)) {
      return waitA !== null ? -1 : 1;
    }
    const actA = Date.parse(a.lastActivityAt);
    const actB = Date.parse(b.lastActivityAt);
    const validA = Number.isFinite(actA);
    const validB = Number.isFinite(actB);
    if (validA && validB && actA !== actB) {
      return actA - actB;
    }
    if (validA !== validB) return validA ? -1 : 1;
    return a.threadId.localeCompare(b.threadId);
  });
}

function mapThreadSummaryToMeta(thr: BotThreadSummary): DrawerThreadMetadata {
  return {
    pinnedAt: thr.pinnedAt ?? null,
    delegationSettledAt: thr.delegationSettledAt ?? null,
    archivedAt: thr.archivedAt ?? null,
    isPrimary: Boolean(thr.isPrimary),
    kind: thr.kind ?? "human",
    liveStatus: thr.liveStatus ?? null,
    lastTurnAsksUser: Boolean(thr.lastTurnAsksUser),
    lastTurnStopKind: thr.lastTurnStopKind ?? null,
  };
}

function buildMetaMapFromList(
  threads: readonly BotThreadSummary[],
): Record<string, DrawerThreadMetadata> {
  const next: Record<string, DrawerThreadMetadata> = {};
  threads.forEach((thr) => {
    next[thr.threadId] = mapThreadSummaryToMeta(thr);
  });
  return next;
}

type ConfirmDialogState =
  | { kind: "archive_thread"; thread: BotGraphBotThreadSummary }
  | {
      kind: "batch_archive_settled";
      count: number;
      extraNonDelegationCount: number;
      outsideListCount: number;
    }
  | {
      kind: "close_task";
      task: BotGraphTopologyTaskNode;
      expectedUpdatedAt?: string;
      loadingVersion?: boolean;
    }
  | { kind: "cancel_delegation"; delegation: DrawerLinkedDelegation; threadTitle: string };

export interface BotGraphDrawerThreadsSectionProps {
  bot: BotGraphTopologyBotNode;
  hostId: string;
  actorMemberId: string | null;
  topology: BotGraphTopologyPayload | null;
  wideDesktop: boolean;
  theme: PluginHostProps["theme"];
  edgeFilter?: BotGraphEdgeFilterState | null;
  onClearEdgeFilter?(): void;
  onViewAllThreads?(): void;
  onMutated(): void;
  onToast?(toast: { tone: "ok" | "warn" | "bad"; message: string }): void;
  onConfirmModalOpenChange?(open: boolean): void;
}

const GROUP_ORDER: readonly ThreadTriageGroup[] = [
  "action_needed",
  "running",
  "archivable",
  "other",
];

const DEFAULT_COLLAPSED: Readonly<Record<ThreadTriageGroup, boolean>> = Object.freeze({
  action_needed: false,
  running: false,
  archivable: true,
  other: false,
});

const FILTER_OPTIONS: readonly {
  key: ThreadTriageFilter;
  labelKey:
    | "botGraph.botThreadsFilterAll"
    | "botGraph.botThreadsFilterActionNeeded"
    | "botGraph.botThreadsFilterRunning"
    | "botGraph.botThreadsFilterOver48h";
}[] = [
  { key: "all", labelKey: "botGraph.botThreadsFilterAll" },
  { key: "action_needed", labelKey: "botGraph.botThreadsFilterActionNeeded" },
  { key: "running", labelKey: "botGraph.botThreadsFilterRunning" },
  { key: "over_48h", labelKey: "botGraph.botThreadsFilterOver48h" },
];

export function BotGraphDrawerThreadsSection({
  bot,
  hostId,
  actorMemberId,
  topology,
  wideDesktop,
  theme,
  edgeFilter,
  onClearEdgeFilter,
  onViewAllThreads,
  onMutated,
  onToast,
  onConfirmModalOpenChange,
}: BotGraphDrawerThreadsSectionProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const accentBtnBg = ensureContrastColor(theme.colors.accent, theme.colors.accentForeground, 4.5);
  const accentFg = pickReadableForeground(accentBtnBg, theme.colors.accentForeground);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ThreadTriageFilter>("all");
  const [sort, setSort] = useState<ThreadTriageSort>("waiting_longest");
  const [collapsedByGroup, setCollapsedByGroup] =
    useState<Record<ThreadTriageGroup, boolean>>(DEFAULT_COLLAPSED);

  const [metaById, setMetaById] = useState<Record<string, DrawerThreadMetadata>>({});
  const [metaLoaded, setMetaLoaded] = useState(false);
  const [botCanEdit, setBotCanEdit] = useState<boolean | null>(null);
  const [metaRefreshTick, setMetaRefreshTick] = useState(0);
  const [locallyArchivedIds, setLocallyArchivedIds] = useState<Record<string, boolean>>({});
  const [taskDelegationsByThreadId, setTaskDelegationsByThreadId] = useState<
    Record<string, DrawerLinkedDelegation>
  >({});
  const [taskUpdatedAtById, setTaskUpdatedAtById] = useState<Record<string, string>>({});
  const [taskCanEditById, setTaskCanEditById] = useState<Record<string, boolean>>({});
  const [terminalDelegationIds, setTerminalDelegationIds] = useState<Record<string, boolean>>({});
  const [closedTaskIds, setClosedTaskIds] = useState<Record<string, boolean>>({});

  const [busyPinThreadId, setBusyPinThreadId] = useState<string | null>(null);
  const [busyNudgeDelId, setBusyNudgeDelId] = useState<string | null>(null);
  const [nudgeCooldownUntilByDelId, setNudgeCooldownUntilByDelId] = useState<
    Record<string, number>
  >({});
  const [cooldownNowMs, setCooldownNowMs] = useState(() => Date.now());
  const [sectionError, setSectionError] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmDialogState | null>(null);
  const [confirmSubmitting, setConfirmSubmitting] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const metaSeqRef = useRef(0);
  const delLookupSeqRef = useRef(0);
  const contextEpochRef = useRef(0);
  const pinTokenRef = useRef(0);
  const nudgeTokenRef = useRef(0);
  const confirmTokenRef = useRef(0);
  const hydratedTaskKeysRef = useRef<Set<string>>(new Set());
  const hydratedTaskTickRef = useRef(metaRefreshTick);
  const contextKey = `${hostId}\0${actorMemberId ?? ""}\0${bot.botId}`;
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;
  const prevContextKeyRef = useRef(contextKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onConfirmModalOpenChange?.(Boolean(confirmState));
  }, [confirmState, onConfirmModalOpenChange]);

  useEffect(() => {
    return () => {
      onConfirmModalOpenChange?.(false);
    };
  }, [onConfirmModalOpenChange]);

  // Reset local view state when switching bot / host / actor.
  useEffect(() => {
    if (prevContextKeyRef.current === contextKey) return;
    prevContextKeyRef.current = contextKey;
    contextEpochRef.current += 1;
    pinTokenRef.current += 1;
    nudgeTokenRef.current += 1;
    confirmTokenRef.current += 1;
    hydratedTaskKeysRef.current.clear();
    setQuery("");
    setFilter("all");
    setSort("waiting_longest");
    setCollapsedByGroup(DEFAULT_COLLAPSED);
    setMetaById({});
    setMetaLoaded(false);
    setBotCanEdit(null);
    setLocallyArchivedIds({});
    setTaskDelegationsByThreadId({});
    setTaskUpdatedAtById({});
    setTaskCanEditById({});
    setTerminalDelegationIds({});
    setClosedTaskIds({});
    setBusyPinThreadId(null);
    setBusyNudgeDelId(null);
    setSectionError(null);
    setConfirmState(null);
    setConfirmError(null);
    setConfirmSubmitting(false);
    submittingRef.current = false;
  }, [contextKey]);

  const emitToast = useCallback(
    (tone: "ok" | "warn" | "bad", message: string) => {
      if (onToast) {
        onToast({ tone, message });
      } else {
        let variant: "error" | "warning" | "success" = "success";
        if (tone === "bad") {
          variant = "error";
        } else if (tone === "warn") {
          variant = "warning";
        }
        toast.show(message, { variant });
      }
    },
    [onToast, toast],
  );

  const resolveErrorText = useCallback(
    (err: unknown): string => {
      const code = extractCommandCenterErrorCode(err);
      if (code) return t(KNOWN_ERROR_CODE_KEYS[code]);
      const raw = err instanceof Error ? err.message : String(err ?? "");
      if (/already archived|not found/i.test(raw) && /thread/i.test(raw)) {
        return t("botGraph.botThreadsErrAlreadyArchived");
      }
      return t("botGraph.botThreadsErrActionFailed", { error: raw || "unknown error" });
    },
    [t],
  );

  // Raw unique thread IDs from the current snapshot (before local archive concealment).
  const rawCombinedThreads = useMemo(() => {
    const seen = new Set<string>();
    const out: BotGraphBotThreadSummary[] = [];
    const combined = [...(bot.threadSummaries ?? []), ...(bot.extraThreads ?? [])];
    combined.forEach((thr) => {
      if (seen.has(thr.threadId)) return;
      seen.add(thr.threadId);
      out.push(thr);
    });
    return out;
  }, [bot.threadSummaries, bot.extraThreads]);

  // Prune stale optimistic conceals whenever a fresh topology snapshot arrives.
  useEffect(() => {
    const rawIdSet = new Set(rawCombinedThreads.map((thr) => thr.threadId));
    setLocallyArchivedIds((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, boolean> = {};
      keys.forEach((id) => {
        if (rawIdSet.has(id)) {
          next[id] = prev[id]!;
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });

    const activeTaskIdSet = new Set<string>();
    (topology?.tasks ?? []).forEach((tk) => {
      if (!isBotTaskTerminalStatus(tk.status)) {
        activeTaskIdSet.add(tk.taskId);
      }
    });
    setClosedTaskIds((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, boolean> = {};
      keys.forEach((id) => {
        if (activeTaskIdSet.has(id)) {
          next[id] = prev[id]!;
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [topology?.generatedAt, rawCombinedThreads, topology?.tasks]);

  // Clean deduped raw threads for this bot (respecting local archive concealment until next snapshot).
  const allBotThreads = useMemo(
    () =>
      rawCombinedThreads.filter(
        (thr) => !locallyArchivedIds[thr.threadId] && !metaById[thr.threadId]?.archivedAt,
      ),
    [rawCombinedThreads, locallyArchivedIds, metaById],
  );

  const isEdgeFilterActive = Boolean(edgeFilter && edgeFilter.toNodeKey === bot.nodeKey);
  const effectiveThreads = useMemo(
    () =>
      isEdgeFilterActive && edgeFilter
        ? allBotThreads.filter((thr) => matchesThreadEdgeFilter(thr, edgeFilter))
        : allBotThreads,
    [allBotThreads, isEdgeFilterActive, edgeFilter],
  );

  const hostEntry = hostId ? getTeamCollabHostEntry(hostId) : null;

  // Fetch ground-truth thread metadata (pinnedAt, delegationSettledAt, kind, isPrimary, canEdit) from getBot.
  useEffect(() => {
    const seq = ++metaSeqRef.current;
    const epoch = contextEpochRef.current;
    const capturedKey = contextKey;
    if (!hostEntry?.getBot || !bot.botId) {
      setMetaLoaded(false);
      setBotCanEdit(null);
      return;
    }
    void hostEntry
      .getBot({
        botId: bot.botId,
        actorMemberId: actorMemberId ?? undefined,
      })
      .then((res) => {
        if (
          !mountedRef.current ||
          seq !== metaSeqRef.current ||
          contextEpochRef.current !== epoch ||
          contextKeyRef.current !== capturedKey
        ) {
          return;
        }
        if (res.found && res.summary) {
          setMetaById(buildMetaMapFromList(res.summary.threads));
          setBotCanEdit(typeof res.summary.canEdit === "boolean" ? res.summary.canEdit : null);
          setMetaLoaded(true);
        }
      })
      .catch(() => {
        if (
          !mountedRef.current ||
          seq !== metaSeqRef.current ||
          contextEpochRef.current !== epoch ||
          contextKeyRef.current !== capturedKey
        ) {
          return;
        }
        setMetaLoaded(false);
      });
  }, [hostEntry, bot.botId, actorMemberId, contextKey, topology?.generatedAt, metaRefreshTick]);

  // Active linked task by threadId from topology.tasks.
  const linkedTaskByThreadId = useMemo(() => {
    const out: Record<string, BotGraphTopologyTaskNode> = {};
    (topology?.tasks ?? []).forEach((tk) => {
      if (!tk.threadId || closedTaskIds[tk.taskId]) return;
      if (isBotTaskTerminalStatus(tk.status)) return;
      if (!out[tk.threadId]) {
        out[tk.threadId] = tk;
      }
    });
    return out;
  }, [topology?.tasks, closedTaskIds]);

  const hasActiveFilter = query.trim().length > 0 || filter !== "all";

  // Hydrate active delegationIds, updatedAt, and canEdit for ALL active task threads in bounded waves
  // (prioritizing currently visible/expanded threads instead of hard-capping at 12).
  const prioritizedTaskThreadPairs = useMemo(() => {
    const pairs = Object.entries(linkedTaskByThreadId).map(([threadId, task]) => ({
      threadId,
      taskId: task.taskId,
    }));
    const threadById = new Map(allBotThreads.map((thr) => [thr.threadId, thr]));
    const isExpanded = (threadId: string) => {
      if (hasActiveFilter) return true;
      const thr = threadById.get(threadId);
      if (!thr) return false;
      const group = classifyDrawerThreadGroup(thr, metaById[threadId]);
      return !collapsedByGroup[group];
    };
    pairs.sort((a, b) => Number(isExpanded(b.threadId)) - Number(isExpanded(a.threadId)));
    return pairs;
  }, [linkedTaskByThreadId, allBotThreads, hasActiveFilter, metaById, collapsedByGroup]);
  const prioritizedTaskThreadPairsKey = prioritizedTaskThreadPairs
    .map((p) => `${p.threadId}:${p.taskId}`)
    .join("|");

  useEffect(() => {
    if (hydratedTaskTickRef.current !== metaRefreshTick) {
      hydratedTaskTickRef.current = metaRefreshTick;
      hydratedTaskKeysRef.current.clear();
    }
    const seq = ++delLookupSeqRef.current;
    const epoch = contextEpochRef.current;
    const capturedKey = contextKey;
    if (!hostEntry?.getBotTask || !actorMemberId || prioritizedTaskThreadPairs.length === 0) {
      if (prioritizedTaskThreadPairs.length === 0) {
        setTaskDelegationsByThreadId({});
      }
      return;
    }

    const pendingPairs = prioritizedTaskThreadPairs.filter(
      (pair) => !hydratedTaskKeysRef.current.has(`${pair.threadId}:${pair.taskId}`),
    );
    if (pendingPairs.length === 0) return;

    const WAVE_SIZE = 8;
    const runNextWave = async (offset: number): Promise<void> => {
      if (
        offset >= pendingPairs.length ||
        !mountedRef.current ||
        seq !== delLookupSeqRef.current ||
        contextEpochRef.current !== epoch ||
        contextKeyRef.current !== capturedKey
      ) {
        return;
      }
      const wave = pendingPairs.slice(offset, offset + WAVE_SIZE);
      const results = await Promise.allSettled(
        wave.map((pair) =>
          hostEntry.getBotTask!({ actorMemberId, taskId: pair.taskId }).then((res) => ({
            pair,
            res,
          })),
        ),
      );
      if (
        !mountedRef.current ||
        seq !== delLookupSeqRef.current ||
        contextEpochRef.current !== epoch ||
        contextKeyRef.current !== capturedKey
      ) {
        return;
      }
      const nextDels: Record<string, DrawerLinkedDelegation> = {};
      const nextUpdatedAt: Record<string, string> = {};
      const nextCanEdit: Record<string, boolean> = {};
      results.forEach((entry) => {
        if (entry.status !== "fulfilled") {
          return;
        }
        const { pair, res } = entry.value;
        hydratedTaskKeysRef.current.add(`${pair.threadId}:${pair.taskId}`);
        if (!res.found || !res.detail) {
          return;
        }
        const detail = res.detail;
        nextUpdatedAt[pair.taskId] = detail.task.updatedAt;
        if (typeof res.canEdit === "boolean") {
          nextCanEdit[pair.taskId] = res.canEdit;
        }
        const inboundMatch = (detail.delegations ?? []).find((d) =>
          isDrawerActiveDelegationStatus(d.status),
        );
        const outboundMatch = (detail.outboundDelegations ?? []).find((d) =>
          isDrawerActiveDelegationStatus(d.status),
        );
        const picked = inboundMatch ?? outboundMatch;
        if (picked) {
          nextDels[pair.threadId] = {
            delegationId: picked.delegationId,
            title: detail.task.title,
            status: picked.status,
          };
        }
      });
      if (Object.keys(nextDels).length > 0) {
        setTaskDelegationsByThreadId((prev) => ({ ...prev, ...nextDels }));
      }
      if (Object.keys(nextUpdatedAt).length > 0) {
        setTaskUpdatedAtById((prev) => ({ ...prev, ...nextUpdatedAt }));
      }
      if (Object.keys(nextCanEdit).length > 0) {
        setTaskCanEditById((prev) => ({ ...prev, ...nextCanEdit }));
      }
      await runNextWave(offset + WAVE_SIZE);
    };
    void runNextWave(0);
  }, [hostEntry, actorMemberId, contextKey, prioritizedTaskThreadPairsKey, metaRefreshTick]);

  // Combine edge-derived delegations and task-detail delegations (zero backend schema changes).
  const linkedDelegationByThreadId = useMemo(() => {
    const out: Record<string, DrawerLinkedDelegation> = {};
    (topology?.edges ?? []).forEach((edge) => {
      edge.items.forEach((item) => {
        if (item.kind !== "delegation") return;
        if (!isDrawerActiveDelegationStatus(item.status)) return;
        if (terminalDelegationIds[item.id]) return;
        if (edge.toNodeKey.startsWith("thread:")) {
          const thrId = edge.toNodeKey.slice("thread:".length);
          if (!out[thrId]) {
            out[thrId] = { delegationId: item.id, title: item.title, status: item.status };
          }
        }
        if (edge.fromNodeKey.startsWith("thread:")) {
          const thrId = edge.fromNodeKey.slice("thread:".length);
          if (!out[thrId]) {
            out[thrId] = { delegationId: item.id, title: item.title, status: item.status };
          }
        }
      });
    });
    Object.entries(taskDelegationsByThreadId).forEach(([thrId, del]) => {
      if (terminalDelegationIds[del.delegationId]) return;
      if (!out[thrId]) {
        out[thrId] = del;
      }
    });
    return out;
  }, [topology?.edges, taskDelegationsByThreadId, terminalDelegationIds]);

  const activeDelegationThreadIds = useMemo(() => {
    const out: Record<string, boolean> = {};
    Object.keys(linkedDelegationByThreadId).forEach((thrId) => {
      out[thrId] = true;
    });
    return out;
  }, [linkedDelegationByThreadId]);

  // Drive live 1-second cooldown countdown only while at least one delegation is cooling down.
  const hasActiveCooldown = useMemo(
    () => Object.values(nudgeCooldownUntilByDelId).some((until) => until > cooldownNowMs),
    [nudgeCooldownUntilByDelId, cooldownNowMs],
  );

  useEffect(() => {
    if (!hasActiveCooldown) return;
    const timer = setInterval(() => {
      if (mountedRef.current) {
        setCooldownNowMs(Date.now());
      }
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [hasActiveCooldown]);

  const referenceMs = useMemo(() => {
    const parsed = topology?.generatedAt ? Date.parse(topology.generatedAt) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : Date.now();
  }, [topology?.generatedAt]);
  const referenceIso = Number.isFinite(referenceMs) ? new Date(referenceMs).toISOString() : null;

  const counts = useMemo(
    () =>
      computeDrawerThreadCounts(effectiveThreads, metaById, referenceMs, activeDelegationThreadIds),
    [effectiveThreads, metaById, referenceMs, activeDelegationThreadIds],
  );

  const visibleThreads = useMemo(
    () =>
      filterAndSortDrawerThreads(effectiveThreads, metaById, {
        query,
        filter,
        sort,
        referenceMs,
        linkedTaskByThreadId,
      }),
    [effectiveThreads, metaById, query, filter, sort, referenceMs, linkedTaskByThreadId],
  );

  const groupedVisible = useMemo(() => {
    const buckets: Record<ThreadTriageGroup, BotGraphBotThreadSummary[]> = {
      action_needed: [],
      running: [],
      archivable: [],
      other: [],
    };
    visibleThreads.forEach((thr) => {
      const group = classifyDrawerThreadGroup(
        thr,
        metaById[thr.threadId],
        Boolean(activeDelegationThreadIds[thr.threadId]),
      );
      buckets[group].push(thr);
    });
    return buckets;
  }, [visibleThreads, metaById, activeDelegationThreadIds]);

  const hasLoadedThreads = effectiveThreads.length > 0;
  // Only subtract locally archived IDs that are still present in the raw snapshot to prevent double deduction.
  const stillInSnapshotArchivedCount = rawCombinedThreads.filter(
    (thr) => locallyArchivedIds[thr.threadId],
  ).length;
  let threadSectionCount = 0;
  if (isEdgeFilterActive) {
    threadSectionCount = effectiveThreads.length;
  } else if (hasLoadedThreads) {
    threadSectionCount = Math.max(
      bot.activeThreadCount - stillInSnapshotArchivedCount,
      allBotThreads.length,
    );
  }
  const pendingHeaderCount = counts.actionNeeded;
  const archivableHeaderCount = counts.archivable;
  const truncatedCount =
    !isEdgeFilterActive && hasLoadedThreads
      ? Math.max(0, threadSectionCount - allBotThreads.length)
      : 0;
  const canEditBot = botCanEdit === true;
  const canBatchArchive =
    canEditBot &&
    metaLoaded &&
    counts.settledBatchCount > 0 &&
    Boolean(hostEntry?.batchArchiveBotThreads) &&
    Boolean(actorMemberId);

  const refreshAfterMutationOrError = useCallback(() => {
    setMetaRefreshTick((n) => n + 1);
    onMutated();
  }, [onMutated]);

  const isCurrentContext = (epoch: number, key: string): boolean =>
    mountedRef.current && contextEpochRef.current === epoch && contextKeyRef.current === key;

  const closeConfirmModal = () => {
    if (submittingRef.current) return;
    confirmTokenRef.current += 1;
    setConfirmState(null);
    setConfirmError(null);
  };

  const handleOpenCloseTaskConfirm = (task: BotGraphTopologyTaskNode) => {
    setConfirmError(null);
    const cachedUpdatedAt = taskUpdatedAtById[task.taskId];
    const token = ++confirmTokenRef.current;
    const epoch = contextEpochRef.current;
    const capturedKey = contextKey;
    if (cachedUpdatedAt || !hostEntry?.getBotTask || !actorMemberId) {
      setConfirmState({
        kind: "close_task",
        task,
        ...(cachedUpdatedAt ? { expectedUpdatedAt: cachedUpdatedAt } : {}),
      });
      return;
    }
    setConfirmState({
      kind: "close_task",
      task,
      loadingVersion: true,
    });
    void hostEntry
      .getBotTask({ actorMemberId, taskId: task.taskId })
      .then((fresh) => {
        if (!isCurrentContext(epoch, capturedKey) || confirmTokenRef.current !== token) {
          return;
        }
        if (fresh.found && fresh.detail) {
          const freshUpdatedAt = fresh.detail.task.updatedAt;
          setTaskUpdatedAtById((prev) => ({ ...prev, [task.taskId]: freshUpdatedAt }));
          if (typeof fresh.canEdit === "boolean") {
            setTaskCanEditById((prev) => ({ ...prev, [task.taskId]: fresh.canEdit }));
          }
          if (isBotTaskTerminalStatus(fresh.detail.task.status)) {
            setClosedTaskIds((prev) => ({ ...prev, [task.taskId]: true }));
            const settledMsg = t("botGraph.errConflictAlreadySettled");
            setConfirmError(settledMsg);
            setSectionError(settledMsg);
            setConfirmState({ kind: "close_task", task, loadingVersion: false });
            refreshAfterMutationOrError();
            return;
          }
          setConfirmState({
            kind: "close_task",
            task,
            expectedUpdatedAt: freshUpdatedAt,
            loadingVersion: false,
          });
          return;
        }
        setConfirmState({ kind: "close_task", task, loadingVersion: false });
      })
      .catch(() => {
        if (!isCurrentContext(epoch, capturedKey) || confirmTokenRef.current !== token) {
          return;
        }
        setConfirmState({ kind: "close_task", task, loadingVersion: false });
      });
  };

  const handleTogglePin = async (thr: BotGraphBotThreadSummary) => {
    if (busyPinThreadId !== null) return;
    if (!actorMemberId) {
      setSectionError(t("botGraph.botThreadsErrMissingActor"));
      return;
    }
    if (!hostEntry?.updateBotThread) return;
    const epoch = contextEpochRef.current;
    const capturedKey = contextKey;
    const token = ++pinTokenRef.current;
    const currentlyPinned = Boolean(metaById[thr.threadId]?.pinnedAt);
    const nextPinned = !currentlyPinned;
    setBusyPinThreadId(thr.threadId);
    setSectionError(null);
    try {
      const res = await hostEntry.updateBotThread({
        botId: bot.botId,
        threadId: thr.threadId,
        actorMemberId,
        pinned: nextPinned,
      });
      if (!isCurrentContext(epoch, capturedKey) || pinTokenRef.current !== token) return;
      setMetaById(buildMetaMapFromList(res.activeThreads));
      setMetaLoaded(true);
      emitToast(
        "ok",
        t(nextPinned ? "botGraph.botThreadsToastPinned" : "botGraph.botThreadsToastUnpinned"),
      );
      onMutated();
    } catch (err) {
      if (!isCurrentContext(epoch, capturedKey) || pinTokenRef.current !== token) return;
      const msg = resolveErrorText(err);
      setSectionError(msg);
      emitToast("bad", msg);
      refreshAfterMutationOrError();
    } finally {
      if (isCurrentContext(epoch, capturedKey) && pinTokenRef.current === token) {
        setBusyPinThreadId(null);
      }
    }
  };

  const handleNudge = async (delegation: DrawerLinkedDelegation) => {
    if (busyNudgeDelId !== null) return;
    const until = nudgeCooldownUntilByDelId[delegation.delegationId] ?? 0;
    if (until > Date.now()) return;
    if (!actorMemberId) {
      setSectionError(t("botGraph.botThreadsErrMissingActor"));
      return;
    }
    if (!hostEntry?.nudgeBotDelegation) return;
    const epoch = contextEpochRef.current;
    const capturedKey = contextKey;
    const token = ++nudgeTokenRef.current;
    setBusyNudgeDelId(delegation.delegationId);
    setSectionError(null);
    try {
      const res = await hostEntry.nudgeBotDelegation({
        delegationId: delegation.delegationId,
        actorMemberId,
      });
      if (!isCurrentContext(epoch, capturedKey) || nudgeTokenRef.current !== token) return;
      if (res.action === "nudged") {
        if (
          typeof res.retryAfterMs === "number" &&
          Number.isFinite(res.retryAfterMs) &&
          res.retryAfterMs > 0
        ) {
          const now = Date.now();
          setCooldownNowMs(now);
          setNudgeCooldownUntilByDelId((prev) => ({
            ...prev,
            [delegation.delegationId]: now + res.retryAfterMs!,
          }));
        }
        emitToast("ok", t("botGraph.botThreadsToastNudged"));
      } else if (res.action === "cooldown") {
        const retryMs = Math.max(1000, res.retryAfterMs ?? 60_000);
        const now = Date.now();
        setCooldownNowMs(now);
        setNudgeCooldownUntilByDelId((prev) => ({
          ...prev,
          [delegation.delegationId]: now + retryMs,
        }));
        emitToast(
          "warn",
          t("botGraph.botThreadsToastNudgeCooldown", { seconds: Math.ceil(retryMs / 1000) }),
        );
      } else if (res.action === "already_terminal") {
        setTerminalDelegationIds((prev) => ({ ...prev, [delegation.delegationId]: true }));
        const msg = t("botGraph.botThreadsErrDelegationTerminal");
        setSectionError(msg);
        emitToast("warn", msg);
        refreshAfterMutationOrError();
      } else if (res.action === "not_found") {
        setTerminalDelegationIds((prev) => ({ ...prev, [delegation.delegationId]: true }));
        const msg = t("botGraph.botThreadsErrDelegationNotFound");
        setSectionError(msg);
        emitToast("bad", msg);
        refreshAfterMutationOrError();
      } else {
        const msg = t("botGraph.botThreadsErrNudgeFailed", {
          error: res.error ?? "unknown error",
        });
        setSectionError(msg);
        emitToast("bad", msg);
        refreshAfterMutationOrError();
      }
    } catch (err) {
      if (!isCurrentContext(epoch, capturedKey) || nudgeTokenRef.current !== token) return;
      const msg = resolveErrorText(err);
      setSectionError(msg);
      emitToast("bad", msg);
      refreshAfterMutationOrError();
    } finally {
      if (isCurrentContext(epoch, capturedKey) && nudgeTokenRef.current === token) {
        setBusyNudgeDelId(null);
      }
    }
  };

  const handleConfirmSubmit = async () => {
    if (!confirmState || submittingRef.current) return;
    if (confirmState.kind === "close_task" && confirmState.loadingVersion) return;
    if (!actorMemberId) {
      const msg = t("botGraph.botThreadsErrMissingActor");
      setConfirmError(msg);
      setSectionError(msg);
      return;
    }
    const epoch = contextEpochRef.current;
    const capturedKey = contextKey;
    const token = ++confirmTokenRef.current;
    const activeConfirm = confirmState;
    submittingRef.current = true;
    setConfirmSubmitting(true);
    setConfirmError(null);
    setSectionError(null);

    try {
      if (activeConfirm.kind === "archive_thread") {
        if (!hostEntry?.updateBotThread) {
          throw new Error("Thread archive RPC unavailable");
        }
        const targetId = activeConfirm.thread.threadId;
        const res = await hostEntry.updateBotThread({
          botId: bot.botId,
          threadId: targetId,
          actorMemberId,
          archived: true,
        });
        if (!isCurrentContext(epoch, capturedKey) || confirmTokenRef.current !== token) return;
        setLocallyArchivedIds((prev) => ({ ...prev, [targetId]: true }));
        setMetaById(buildMetaMapFromList(res.activeThreads));
        setMetaLoaded(true);
        setConfirmState(null);
        emitToast("ok", t("botGraph.botThreadsToastArchived"));
        onMutated();
      } else if (activeConfirm.kind === "batch_archive_settled") {
        if (!hostEntry?.batchArchiveBotThreads) {
          throw new Error("Batch archive RPC unavailable");
        }
        const res = await hostEntry.batchArchiveBotThreads({
          botId: bot.botId,
          actorMemberId,
          mode: { kind: "settled" },
          reason: "user",
        });
        if (!isCurrentContext(epoch, capturedKey) || confirmTokenRef.current !== token) return;
        setLocallyArchivedIds((prev) => {
          const next = { ...prev };
          res.archivedThreadIds.forEach((id) => {
            next[id] = true;
          });
          return next;
        });
        setMetaById(buildMetaMapFromList(res.activeThreads));
        setMetaLoaded(true);
        setConfirmState(null);
        if (res.failed.length > 0) {
          const partialMsg = t("botGraph.botThreadsToastBatchPartial", {
            archived: res.archivedThreadIds.length,
            failed: res.failed.length,
          });
          setSectionError(partialMsg);
          emitToast("warn", partialMsg);
          onMutated();
        } else if (res.archivedThreadIds.length === 0) {
          const emptyMsg = t("botGraph.botThreadsToastBatchEmpty");
          setSectionError(emptyMsg);
          emitToast("warn", emptyMsg);
          refreshAfterMutationOrError();
        } else {
          const archivedCount = res.archivedThreadIds.length;
          emitToast(
            "ok",
            t(
              archivedCount === 1
                ? "botGraph.botThreadsToastBatchArchivedOne"
                : "botGraph.botThreadsToastBatchArchived",
              { count: archivedCount },
            ),
          );
          onMutated();
        }
      } else if (activeConfirm.kind === "close_task") {
        if (!hostEntry?.taskAction) {
          throw new Error("Task action RPC unavailable");
        }
        if (!isCurrentContext(epoch, capturedKey) || confirmTokenRef.current !== token) return;
        const targetTask = activeConfirm.task;
        // Pass the version frozen when the dialog opened so concurrent writes fail with CONFLICT_STALE_VERSION.
        const expectedUpdatedAt = activeConfirm.expectedUpdatedAt;
        await hostEntry.taskAction({
          actorMemberId,
          taskId: targetTask.taskId,
          action: "close",
          ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
        });
        if (!isCurrentContext(epoch, capturedKey) || confirmTokenRef.current !== token) return;
        setClosedTaskIds((prev) => ({ ...prev, [targetTask.taskId]: true }));
        setConfirmState(null);
        emitToast("ok", t("botGraph.botThreadsToastTaskClosed"));
        onMutated();
      } else if (activeConfirm.kind === "cancel_delegation") {
        if (!hostEntry?.cancelBotDelegation) {
          throw new Error("Cancel delegation RPC unavailable");
        }
        const targetDel = activeConfirm.delegation;
        const res = await hostEntry.cancelBotDelegation({
          delegationId: targetDel.delegationId,
          actorMemberId,
        });
        if (!isCurrentContext(epoch, capturedKey) || confirmTokenRef.current !== token) return;
        if (!res.found) {
          setTerminalDelegationIds((prev) => ({ ...prev, [targetDel.delegationId]: true }));
          const notFoundMsg = t("botGraph.botThreadsErrDelegationNotFound");
          setConfirmError(notFoundMsg);
          setSectionError(notFoundMsg);
          refreshAfterMutationOrError();
          return;
        }
        setTerminalDelegationIds((prev) => ({ ...prev, [targetDel.delegationId]: true }));
        setConfirmState(null);
        if (res.alreadyTerminal) {
          const terminalMsg = t("botGraph.botThreadsErrDelegationTerminal");
          setSectionError(terminalMsg);
          emitToast("warn", terminalMsg);
        } else {
          emitToast("ok", t("botGraph.botThreadsToastDelegationCanceled"));
        }
        refreshAfterMutationOrError();
      }
    } catch (err) {
      if (!isCurrentContext(epoch, capturedKey) || confirmTokenRef.current !== token) return;
      const msg = resolveErrorText(err);
      setConfirmError(msg);
      setSectionError(msg);
      emitToast("bad", msg);
      refreshAfterMutationOrError();
    } finally {
      if (isCurrentContext(epoch, capturedKey) && confirmTokenRef.current === token) {
        submittingRef.current = false;
        setConfirmSubmitting(false);
      }
    }
  };

  const getGroupTitle = (group: ThreadTriageGroup): string => {
    if (group === "action_needed") return t("botGraph.botThreadsGroupActionNeeded");
    if (group === "running") return t("botGraph.botThreadsGroupRunning");
    if (group === "archivable") return t("botGraph.botThreadsGroupArchivable");
    return t("botGraph.botThreadsGroupOther");
  };

  const getGroupAccent = (group: ThreadTriageGroup): string => {
    if (group === "action_needed") return theme.colors.statusWarning;
    if (group === "running") return theme.colors.accent;
    if (group === "archivable") return theme.colors.foregroundMuted;
    return theme.colors.foregroundMuted;
  };

  const renderConfirmModal = () => {
    if (!confirmState) return null;
    let title = "";
    let body = "";
    let submitLabel = t("botGraph.botThreadsConfirmSubmit");
    let isDestructive = false;

    if (confirmState.kind === "archive_thread") {
      title = t("botGraph.botThreadsArchiveConfirmTitle");
      body = t("botGraph.botThreadsArchiveConfirmBody", { title: confirmState.thread.title });
      submitLabel = t("botGraph.botThreadsConfirmArchiveSubmit");
    } else if (confirmState.kind === "batch_archive_settled") {
      title = t("botGraph.botThreadsBatchArchiveTitle");
      const parts: string[] = [
        t(
          confirmState.count === 1
            ? "botGraph.botThreadsBatchArchiveBodyOne"
            : "botGraph.botThreadsBatchArchiveBody",
          { count: confirmState.count },
        ),
      ];
      if (confirmState.extraNonDelegationCount > 0) {
        parts.push(
          t(
            confirmState.extraNonDelegationCount === 1
              ? "botGraph.botThreadsBatchArchiveOtherNoteOne"
              : "botGraph.botThreadsBatchArchiveOtherNote",
            { other: confirmState.extraNonDelegationCount },
          ),
        );
      }
      if (confirmState.outsideListCount > 0) {
        parts.push(
          t(
            confirmState.outsideListCount === 1
              ? "botGraph.botThreadsBatchArchiveOutsideNoteOne"
              : "botGraph.botThreadsBatchArchiveOutsideNote",
            { outside: confirmState.outsideListCount },
          ),
        );
      }
      body = parts.join(" ");
      submitLabel = t("botGraph.botThreadsConfirmArchiveSubmit");
    } else if (confirmState.kind === "close_task") {
      title = t("botGraph.botThreadsCloseTaskConfirmTitle");
      body = t("botGraph.botThreadsCloseTaskConfirmBody", { title: confirmState.task.title });
      submitLabel = t("botGraph.botThreadsConfirmCloseTaskSubmit");
      isDestructive = true;
    } else {
      title = t("botGraph.botThreadsCancelDelegationConfirmTitle");
      body = t("botGraph.botThreadsCancelDelegationConfirmBody", {
        title: confirmState.delegation.title || confirmState.threadTitle,
      });
      submitLabel = t("botGraph.botThreadsConfirmCancelDelegationSubmit");
      isDestructive = true;
    }

    const submitBg = isDestructive ? theme.colors.statusDanger : accentBtnBg;
    const submitFg = pickReadableForeground(submitBg, theme.colors.accentForeground);

    return (
      <Modal
        open={Boolean(confirmState)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            closeConfirmModal();
          }
        }}
        title={title}
        icon={
          <Icon
            name={isDestructive ? "AlertTriangle" : "Archive"}
            size={16}
            color={isDestructive ? theme.colors.statusDanger : theme.colors.accent}
          />
        }
      >
        <Modal.Content>
          <View testID="bot-graph-threads-confirm-modal" style={styles.modalBody}>
            <Text
              testID="bot-graph-threads-confirm-text"
              style={{ fontSize: 13, lineHeight: 20, color: theme.colors.foreground }}
            >
              {body}
            </Text>
            {confirmError ? (
              <View
                testID="bot-graph-threads-confirm-error"
                style={[
                  styles.errorBanner,
                  {
                    borderColor: withColorAlpha(theme.colors.statusDanger, 0.55),
                    backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08),
                  },
                ]}
              >
                <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
                <Text style={{ fontSize: 12, color: theme.colors.statusDanger, flex: 1 }}>
                  {confirmError}
                </Text>
              </View>
            ) : null}
            <View style={styles.modalActions}>
              <Pressable
                testID="bot-graph-threads-confirm-cancel-btn"
                accessibilityRole="button"
                accessibilityState={{ disabled: confirmSubmitting }}
                disabled={confirmSubmitting}
                onPress={closeConfirmModal}
                style={[
                  styles.modalBtn,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    opacity: confirmSubmitting ? 0.55 : 1,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, color: theme.colors.foreground }}>
                  {t("botGraph.botThreadsConfirmCancel")}
                </Text>
              </Pressable>
              <Pressable
                testID="bot-graph-threads-confirm-submit-btn"
                accessibilityRole="button"
                accessibilityState={{
                  disabled:
                    confirmSubmitting ||
                    (confirmState.kind === "close_task" && Boolean(confirmState.loadingVersion)),
                  busy:
                    confirmSubmitting ||
                    (confirmState.kind === "close_task" && Boolean(confirmState.loadingVersion)),
                }}
                disabled={
                  confirmSubmitting ||
                  (confirmState.kind === "close_task" && Boolean(confirmState.loadingVersion))
                }
                onPress={() => {
                  void handleConfirmSubmit();
                }}
                style={[
                  styles.modalBtn,
                  {
                    borderColor: submitBg,
                    backgroundColor: submitBg,
                    opacity:
                      confirmSubmitting ||
                      (confirmState.kind === "close_task" && Boolean(confirmState.loadingVersion))
                        ? 0.72
                        : 1,
                  },
                ]}
              >
                {confirmSubmitting ||
                (confirmState.kind === "close_task" && Boolean(confirmState.loadingVersion)) ? (
                  <Loading />
                ) : null}
                <Text style={{ fontSize: 12, fontWeight: "600", color: submitFg }}>
                  {confirmSubmitting ? t("botGraph.botThreadsConfirmSubmitting") : submitLabel}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>
    );
  };

  const renderThreadRow = (thr: BotGraphBotThreadSummary, group: ThreadTriageGroup) => {
    const meta = metaById[thr.threadId];
    const isPinned = Boolean(meta?.pinnedAt);
    const isPrimary = Boolean(meta?.isPrimary || thr.isPrimary);
    const isArchivable = group === "archivable";
    const isOver48h = isDrawerThreadOver48h(thr, referenceMs, meta);
    const waitMs = resolveThreadWaitingDurationMs(thr, referenceIso);
    const linkedTask = linkedTaskByThreadId[thr.threadId];
    const linkedDelegation = linkedDelegationByThreadId[thr.threadId];

    const cooldownUntil = linkedDelegation
      ? (nudgeCooldownUntilByDelId[linkedDelegation.delegationId] ?? 0)
      : 0;
    const cooldownSec =
      cooldownUntil > cooldownNowMs ? Math.ceil((cooldownUntil - cooldownNowMs) / 1000) : 0;
    const isNudging =
      linkedDelegation !== undefined && busyNudgeDelId === linkedDelegation.delegationId;
    const isPinBusy = busyPinThreadId === thr.threadId;

    let statusHint: string | null = null;
    let statusColor = theme.colors.foregroundMuted;
    if (thr.runtimeStatus === "waiting_permission") {
      statusHint = t("botGraph.runtimeStatusWaitingPermission");
      statusColor = theme.colors.statusDanger;
    } else if (thr.needsReply || thr.runtimeStatus === "needs_input") {
      statusHint = t("botGraph.runtimeStatusNeedsInput");
      statusColor = theme.colors.statusWarning;
    } else if (thr.runtimeStatus === "error") {
      statusHint = t("botGraph.runtimeStatusError");
      statusColor = theme.colors.statusDanger;
    } else if (thr.runtimeStatus === "delegation_waiting") {
      statusHint = t("botGraph.runtimeStatusDelegationWaiting");
      statusColor = theme.colors.foregroundMuted;
    } else if (thr.runtimeStatus === "running") {
      statusHint = t("botGraph.runtimeStatusRunning");
      statusColor = theme.colors.accent;
    } else if (thr.runtimeStatus === "unread") {
      statusHint = t("botGraph.runtimeStatusUnread");
      statusColor = theme.colors.accent;
    }

    const lifecycleColor = isArchivable ? theme.colors.foregroundMuted : theme.colors.accent;

    return (
      <View
        key={thr.threadId}
        testID={`bot-graph-drawer-thread-row-${thr.threadId}`}
        style={[
          styles.itemCard,
          {
            backgroundColor: isArchivable ? theme.colors.surface1 : theme.colors.surface0,
            borderColor:
              group === "action_needed" ? theme.colors.statusWarning : theme.colors.border,
            opacity: isArchivable ? 0.9 : 1,
          },
        ]}
      >
        <View style={styles.rowBetween}>
          <View style={styles.titleRow}>
            <Icon
              name="MessageSquare"
              size={11}
              color={isArchivable ? theme.colors.foregroundMuted : lifecycleColor}
            />
            <Text
              numberOfLines={1}
              style={{
                fontSize: 12,
                fontWeight: isArchivable ? "400" : "500",
                color: isArchivable ? theme.colors.foregroundMuted : theme.colors.foreground,
                flex: 1,
              }}
            >
              {thr.title}
            </Text>
          </View>
          <View style={styles.rowBadges}>
            {isPinned ? (
              <View
                testID={`bot-graph-drawer-thread-pinned-${thr.threadId}`}
                style={[
                  styles.pill,
                  {
                    borderColor: withColorAlpha(theme.colors.accent, 0.45),
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Icon name="Pin" size={10} color={theme.colors.accent} />
                <Text style={{ fontSize: 10, color: theme.colors.accent }}>
                  {t("botGraph.botThreadsPinnedBadge")}
                </Text>
              </View>
            ) : null}
            {isPrimary ? (
              <View
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.botThreadPrimaryBadge")}
                </Text>
              </View>
            ) : null}
            {isOver48h ? (
              <View
                testID={`bot-graph-drawer-thread-over48h-${thr.threadId}`}
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Icon name="Clock" size={10} color={theme.colors.foregroundMuted} />
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.botThreadsOver48hBadge")}
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        <View style={styles.metaStack}>
          <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
            {t(getGraphThreadKindLabelKey(thr.kind))} ·{" "}
            <Text style={{ fontSize: 11, color: lifecycleColor }}>
              {t(getGraphThreadLifecycleLabelKey(thr.lifecycleState))}
            </Text>
            {statusHint ? (
              <Text style={{ fontSize: 11, color: statusColor }}> · {statusHint}</Text>
            ) : null}
          </Text>
          {waitMs !== null || thr.waitingOnLabel?.trim() ? (
            <View style={styles.metaInlineRow}>
              {waitMs !== null ? (
                <Text style={[styles.tabular, { fontSize: 10, color: statusColor }]}>
                  {t("botGraph.botThreadWaitingFor", {
                    duration: formatTaskDurationCompact(waitMs),
                  })}
                </Text>
              ) : null}
              {thr.waitingOnLabel?.trim() ? (
                <View
                  testID={`bot-graph-drawer-thread-waiting-on-${thr.threadId}`}
                  style={[
                    styles.pill,
                    {
                      borderColor: withColorAlpha(theme.colors.statusWarning, 0.45),
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                    {t("botGraph.botThreadWaitingOn", { target: thr.waitingOnLabel.trim() })}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
          {(() => {
            const safeSnippet = sanitizeThreadReplySnippet(thr.lastReplySnippet, 140);
            if (!safeSnippet) return null;
            return (
              <Text
                testID={`bot-graph-drawer-thread-snippet-${thr.threadId}`}
                numberOfLines={2}
                style={{ fontSize: 11, lineHeight: 15, color: theme.colors.foregroundMuted }}
              >
                {safeSnippet}
              </Text>
            );
          })()}
        </View>

        <View style={styles.inlineActionRow}>
          {(() => {
            const safePrUrl = sanitizeRelatedPrUrl(thr.relatedPrUrl);
            if (!safePrUrl) return null;
            const prLabel = t("botGraph.botThreadRelatedPr");
            const prA11y = t("botGraph.botThreadRelatedPrA11y", { url: safePrUrl });
            const webLink = renderWebSafeExternalLink({
              href: safePrUrl,
              testID: `bot-graph-drawer-thread-pr-${thr.threadId}`,
              accessibilityLabel: prA11y,
              style: {
                borderWidth: 1,
                borderStyle: "solid",
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                borderRadius: 6,
                paddingLeft: 8,
                paddingRight: 8,
                paddingTop: 4,
                paddingBottom: 4,
                fontSize: 11,
                color: theme.colors.accent,
              },
              children: (
                <>
                  <Icon name="GitPullRequest" size={11} color={theme.colors.accent} />
                  <Text style={{ fontSize: 11, color: theme.colors.accent }}>{prLabel}</Text>
                </>
              ),
            });
            if (webLink) return webLink;
            return (
              <Pressable
                testID={`bot-graph-drawer-thread-pr-${thr.threadId}`}
                accessibilityRole="link"
                accessibilityLabel={prA11y}
                hitSlop={4}
                onPress={() => {
                  void openExternalUrl(safePrUrl);
                }}
                style={[
                  styles.smallBtn,
                  !wideDesktop && styles.compactTouchBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Icon name="GitPullRequest" size={11} color={theme.colors.accent} />
                <Text style={{ fontSize: 11, color: theme.colors.accent }}>{prLabel}</Text>
              </Pressable>
            );
          })()}
          <Pressable
            testID={`bot-graph-drawer-open-bot-thread-${thr.threadId}`}
            accessibilityRole="button"
            hitSlop={4}
            onPress={() =>
              openHostBotWorkbench({
                hostId,
                botId: bot.botId,
                ...(bot.name?.trim() ? { botName: bot.name.trim() } : {}),
                threadId: thr.threadId,
                ...(actorMemberId ? { actorMemberId } : {}),
              })
            }
            style={[
              styles.smallBtn,
              !wideDesktop && styles.compactTouchBtn,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
            <Text style={{ fontSize: 11, color: theme.colors.accent }}>
              {t("botGraph.botThreadActionOpen")}
            </Text>
          </Pressable>

          {canEditBot && hostEntry?.updateBotThread ? (
            <Pressable
              testID={`bot-graph-drawer-pin-thread-${thr.threadId}`}
              accessibilityRole="button"
              accessibilityState={{ disabled: isPinBusy }}
              disabled={isPinBusy}
              hitSlop={4}
              onPress={() => {
                void handleTogglePin(thr);
              }}
              style={[
                styles.smallBtn,
                !wideDesktop && styles.compactTouchBtn,
                {
                  borderColor: isPinned
                    ? withColorAlpha(theme.colors.accent, 0.5)
                    : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: isPinBusy ? 0.55 : 1,
                },
              ]}
            >
              <Icon
                name="Pin"
                size={11}
                color={isPinned ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                style={{
                  fontSize: 11,
                  color: isPinned ? theme.colors.accent : theme.colors.foreground,
                }}
              >
                {t(isPinned ? "botGraph.botThreadActionUnpin" : "botGraph.botThreadActionPin")}
              </Text>
            </Pressable>
          ) : null}

          {canEditBot && linkedDelegation && hostEntry?.nudgeBotDelegation ? (
            <Pressable
              testID={`bot-graph-drawer-nudge-thread-${thr.threadId}`}
              accessibilityRole="button"
              accessibilityLabel={
                cooldownSec > 0
                  ? t("botGraph.botThreadActionNudgeCooldownA11y", { seconds: cooldownSec })
                  : t("botGraph.botThreadActionNudge")
              }
              accessibilityState={{ disabled: isNudging || cooldownSec > 0 }}
              disabled={isNudging || cooldownSec > 0}
              hitSlop={4}
              onPress={() => {
                void handleNudge(linkedDelegation);
              }}
              style={[
                styles.smallBtn,
                !wideDesktop && styles.compactTouchBtn,
                cooldownSec > 0 && styles.cooldownCompactBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: isNudging || cooldownSec > 0 ? 0.55 : 1,
                },
              ]}
            >
              <Icon
                name={cooldownSec > 0 ? "Clock" : "Send"}
                size={11}
                color={cooldownSec > 0 ? theme.colors.foregroundMuted : theme.colors.foreground}
              />
              <Text
                style={[
                  styles.tabular,
                  {
                    fontSize: 11,
                    color: cooldownSec > 0 ? theme.colors.foregroundMuted : theme.colors.foreground,
                  },
                ]}
              >
                {cooldownSec > 0
                  ? t("botGraph.botThreadActionNudgeCooldown", { seconds: cooldownSec })
                  : t("botGraph.botThreadActionNudge")}
              </Text>
            </Pressable>
          ) : null}

          {canEditBot && hostEntry?.updateBotThread && !isPrimary ? (
            <Pressable
              testID={`bot-graph-drawer-archive-thread-${thr.threadId}`}
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => {
                confirmTokenRef.current += 1;
                setConfirmError(null);
                setConfirmState({ kind: "archive_thread", thread: thr });
              }}
              style={[
                styles.smallBtn,
                !wideDesktop && styles.compactTouchBtn,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Icon name="Archive" size={11} color={theme.colors.foregroundMuted} />
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t("botGraph.botThreadActionArchive")}
              </Text>
            </Pressable>
          ) : null}

          {linkedTask &&
          hostEntry?.taskAction &&
          (taskCanEditById[linkedTask.taskId] ?? canEditBot) !== false ? (
            <Pressable
              testID={`bot-graph-drawer-close-task-${thr.threadId}`}
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => handleOpenCloseTaskConfirm(linkedTask)}
              style={[
                styles.smallBtn,
                !wideDesktop && styles.compactTouchBtn,
                {
                  borderColor: withColorAlpha(theme.colors.statusDanger, 0.4),
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Icon name="X" size={11} color={theme.colors.statusDanger} />
              <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
                {t("botGraph.botThreadActionCloseTask")}
              </Text>
            </Pressable>
          ) : null}

          {canEditBot && linkedDelegation && hostEntry?.cancelBotDelegation ? (
            <Pressable
              testID={`bot-graph-drawer-cancel-del-${thr.threadId}`}
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => {
                confirmTokenRef.current += 1;
                setConfirmError(null);
                setConfirmState({
                  kind: "cancel_delegation",
                  delegation: linkedDelegation,
                  threadTitle: thr.title,
                });
              }}
              style={[
                styles.smallBtn,
                !wideDesktop && styles.compactTouchBtn,
                {
                  borderColor: withColorAlpha(theme.colors.statusDanger, 0.4),
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Icon name="Ban" size={11} color={theme.colors.statusDanger} />
              <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
                {t("botGraph.botThreadActionCancelDelegation")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  };

  return (
    <View
      testID="bot-graph-drawer-bot-threads"
      accessibilityLabel={t("botGraph.botThreadsSection", { count: threadSectionCount })}
      style={styles.sectionBlock}
    >
      <View style={styles.sectionTopRow}>
        <View style={styles.threadSectionHeaderRow}>
          <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
            {t("botGraph.botThreadsSectionLabel")}
          </Text>
          <View
            testID="bot-graph-drawer-bot-threads-count"
            style={[
              styles.threadCountBadge,
              { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
            ]}
          >
            <Text style={[styles.threadCountBadgeText, { color: theme.colors.foregroundMuted }]}>
              {threadSectionCount}
            </Text>
          </View>
          {pendingHeaderCount > 0 ? (
            <View
              testID="bot-graph-drawer-bot-threads-pending-dot"
              style={[styles.statusDot, { backgroundColor: theme.colors.statusWarning }]}
            />
          ) : null}
          <Text
            testID="bot-graph-drawer-bot-threads-summary"
            style={[styles.summaryStripText, { color: theme.colors.foregroundMuted }]}
          >
            {t("botGraph.botThreadsSummaryStrip", {
              pending: pendingHeaderCount,
              archivable: archivableHeaderCount,
            })}
          </Text>
        </View>

        {hasLoadedThreads && canEditBot ? (
          <Pressable
            testID="bot-graph-drawer-batch-archive-btn"
            accessibilityRole="button"
            accessibilityState={{ disabled: !canBatchArchive }}
            disabled={!canBatchArchive}
            onPress={() => {
              if (!canBatchArchive) return;
              confirmTokenRef.current += 1;
              setConfirmError(null);
              setConfirmState({
                kind: "batch_archive_settled",
                count: counts.settledBatchCount,
                extraNonDelegationCount: counts.humanReadyCount,
                outsideListCount: counts.settledOutsideListCount,
              });
            }}
            style={[
              styles.batchArchiveBtn,
              !wideDesktop && styles.compactTouchBtn,
              {
                backgroundColor: canBatchArchive ? accentBtnBg : theme.colors.surface2,
                borderColor: canBatchArchive ? accentBtnBg : theme.colors.border,
                opacity: canBatchArchive ? 1 : 0.55,
              },
            ]}
          >
            <Icon
              name="Archive"
              size={11}
              color={canBatchArchive ? accentFg : theme.colors.foregroundMuted}
            />
            <Text
              style={[
                styles.tabular,
                {
                  fontSize: 11,
                  fontWeight: "600",
                  color: canBatchArchive ? accentFg : theme.colors.foregroundMuted,
                },
              ]}
            >
              {counts.settledBatchCount > 0
                ? t("botGraph.botThreadsBatchArchiveActionCount", {
                    count: counts.settledBatchCount,
                  })
                : t("botGraph.botThreadsBatchArchiveAction")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {sectionError ? (
        <View
          testID="bot-graph-drawer-threads-error"
          style={[
            styles.errorBanner,
            {
              borderColor: withColorAlpha(theme.colors.statusDanger, 0.55),
              backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08),
            },
          ]}
        >
          <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
          <Text style={{ fontSize: 11, color: theme.colors.statusDanger, flex: 1 }}>
            {sectionError}
          </Text>
          <Pressable
            testID="bot-graph-drawer-threads-refresh-btn"
            accessibilityRole="button"
            onPress={() => {
              setSectionError(null);
              refreshAfterMutationOrError();
            }}
            style={[
              styles.inlineBannerBtn,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="RefreshCw" size={10} color={theme.colors.foreground} />
            <Text style={{ fontSize: 10, color: theme.colors.foreground }}>
              {t("botGraph.botThreadsErrRefreshAction")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("botGraph.botThreadsDismissErrorA11y")}
            onPress={() => setSectionError(null)}
            hitSlop={4}
          >
            <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      {effectiveThreads.length === 0 && isEdgeFilterActive ? (
        <View
          testID="bot-graph-drawer-edge-filter-empty"
          style={[
            styles.emptyFilterCard,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
            {t("botGraph.edgeFilterEmptyThreads")}
          </Text>
          <View style={styles.inlineActionRow}>
            {onClearEdgeFilter ? (
              <Pressable
                accessibilityRole="button"
                onPress={onClearEdgeFilter}
                style={[
                  styles.smallBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("botGraph.edgeFilterClearAction")}
                </Text>
              </Pressable>
            ) : null}
            {onViewAllThreads ? (
              <Pressable
                accessibilityRole="button"
                onPress={onViewAllThreads}
                style={[
                  styles.smallBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                  {t("botGraph.edgeFilterViewAllBotThreads", {
                    name: bot.shortName?.trim() || bot.name,
                  })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
      {effectiveThreads.length === 0 && !isEdgeFilterActive ? (
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
          {t("botGraph.botThreadsEmptyHint")}
        </Text>
      ) : null}
      {effectiveThreads.length > 0 ? (
        <>
          <View style={styles.controlsBlock}>
            <View
              style={[
                styles.searchRow,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Search" size={12} color={theme.colors.foregroundMuted} />
              <TextInput
                testID="bot-graph-drawer-threads-search"
                value={query}
                onChangeText={setQuery}
                placeholder={t("botGraph.botThreadsSearchPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[styles.searchInput, { color: theme.colors.foreground }]}
              />
              {query.length > 0 ? (
                <Pressable
                  testID="bot-graph-drawer-threads-search-clear"
                  accessibilityRole="button"
                  accessibilityLabel={t("botGraph.botThreadsClearSearchA11y")}
                  onPress={() => setQuery("")}
                  hitSlop={4}
                >
                  <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                </Pressable>
              ) : null}
            </View>

            <View style={styles.filterSortRow}>
              <View style={styles.filterChipGroup}>
                {FILTER_OPTIONS.map((opt) => {
                  const active = filter === opt.key;
                  return (
                    <Pressable
                      key={opt.key}
                      testID={`bot-graph-drawer-threads-filter-${opt.key}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => setFilter(opt.key)}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: active ? "500" : "400",
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        }}
                      >
                        {t(opt.labelKey)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <View style={styles.sortGroup}>
                <Pressable
                  testID="bot-graph-drawer-threads-sort-waiting_longest"
                  accessibilityRole="button"
                  accessibilityState={{ selected: sort === "waiting_longest" }}
                  onPress={() => setSort("waiting_longest")}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor:
                        sort === "waiting_longest" ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor:
                        sort === "waiting_longest" ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: sort === "waiting_longest" ? "500" : "400",
                      color:
                        sort === "waiting_longest"
                          ? theme.colors.foreground
                          : theme.colors.foregroundMuted,
                    }}
                  >
                    {t("botGraph.botThreadsSortWaitingLongest")}
                  </Text>
                </Pressable>
                <Pressable
                  testID="bot-graph-drawer-threads-sort-recent_activity"
                  accessibilityRole="button"
                  accessibilityState={{ selected: sort === "recent_activity" }}
                  onPress={() => setSort("recent_activity")}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor:
                        sort === "recent_activity" ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor:
                        sort === "recent_activity" ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: sort === "recent_activity" ? "500" : "400",
                      color:
                        sort === "recent_activity"
                          ? theme.colors.foreground
                          : theme.colors.foregroundMuted,
                    }}
                  >
                    {t("botGraph.botThreadsSortRecentActivity")}
                  </Text>
                </Pressable>
              </View>
            </View>
          </View>

          {visibleThreads.length === 0 ? (
            <View
              testID="bot-graph-drawer-threads-filter-empty"
              style={[
                styles.emptyFilterCard,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                {t("botGraph.botThreadsFilterEmptyTitle")}
              </Text>
              <Pressable
                testID="bot-graph-drawer-threads-clear-filters"
                accessibilityRole="button"
                onPress={() => {
                  setQuery("");
                  setFilter("all");
                }}
                style={[
                  styles.smallBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Icon name="RotateCcw" size={11} color={theme.colors.accent} />
                <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                  {t("botGraph.botThreadsClearFiltersAction")}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.groupsStack}>
              {GROUP_ORDER.map((group) => {
                const items = groupedVisible[group];
                if (items.length === 0) return null;
                const isCollapsed = hasActiveFilter ? false : collapsedByGroup[group];
                const groupColor = getGroupAccent(group);
                const isArchivableGroup = group === "archivable";
                const over48hInGroup = isArchivableGroup
                  ? items.filter((thr) =>
                      isDrawerThreadOver48h(thr, referenceMs, metaById[thr.threadId]),
                    ).length
                  : 0;
                const groupLabel = getGroupTitle(group);

                return (
                  <View
                    key={group}
                    testID={`bot-graph-drawer-threads-group-${group}`}
                    style={styles.groupBlock}
                  >
                    <Pressable
                      testID={`bot-graph-drawer-threads-group-toggle-${group}`}
                      accessibilityRole="button"
                      accessibilityLabel={t("botGraph.botThreadsGroupToggleA11y", {
                        label: groupLabel,
                      })}
                      accessibilityState={{ expanded: !isCollapsed, disabled: hasActiveFilter }}
                      disabled={hasActiveFilter}
                      onPress={() => {
                        if (hasActiveFilter) return;
                        setCollapsedByGroup((prev) => ({
                          ...prev,
                          [group]: !prev[group],
                        }));
                      }}
                      style={[
                        styles.groupHeader,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      {hasActiveFilter ? null : (
                        <Icon
                          name={isCollapsed ? "ChevronRight" : "ChevronDown"}
                          size={12}
                          color={theme.colors.foregroundMuted}
                        />
                      )}
                      <View style={[styles.statusDot, { backgroundColor: groupColor }]} />
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: "600",
                          color: isArchivableGroup
                            ? theme.colors.foregroundMuted
                            : theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {groupLabel}
                      </Text>
                      {over48hInGroup > 0 ? (
                        <Text
                          testID="bot-graph-drawer-threads-archivable-over48h-hint"
                          style={[
                            styles.tabular,
                            { fontSize: 10, color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t(
                            over48hInGroup === 1
                              ? "botGraph.botThreadsGroupOver48hHintOne"
                              : "botGraph.botThreadsGroupOver48hHint",
                            { count: over48hInGroup },
                          )}
                        </Text>
                      ) : null}
                      <View
                        style={[
                          styles.threadCountBadge,
                          {
                            backgroundColor: theme.colors.surface2,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.threadCountBadgeText,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {items.length}
                        </Text>
                      </View>
                    </Pressable>
                    {!isCollapsed ? (
                      <View style={styles.groupItems}>
                        {items.map((thr) => renderThreadRow(thr, group))}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
        </>
      ) : null}

      {truncatedCount > 0 ? (
        <Text
          testID="bot-graph-drawer-bot-threads-truncated"
          style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
        >
          {t("botGraph.botThreadsTruncatedHint", {
            shown: allBotThreads.length,
            total: threadSectionCount,
          })}
        </Text>
      ) : null}

      {renderConfirmModal()}
    </View>
  );
}

const styles = StyleSheet.create({
  sectionBlock: {
    gap: 8,
  },
  sectionTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  threadSectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 1,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  threadCountBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  threadCountBadgeText: {
    fontSize: 10,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  summaryStripText: {
    fontSize: 11,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  batchArchiveBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  controlsBlock: {
    gap: 6,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    minHeight: 32,
  },
  searchInput: {
    flex: 1,
    fontSize: 12,
    paddingVertical: 4,
    minHeight: 28,
    ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : {}),
  },
  filterSortRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  filterChipGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
  },
  sortGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  chipBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  emptyFilterCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    alignItems: "center",
    gap: 8,
  },
  groupsStack: {
    gap: 8,
  },
  groupBlock: {
    gap: 4,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  groupItems: {
    gap: 6,
  },
  itemCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 6,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
  },
  rowBadges: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  metaStack: {
    gap: 4,
  },
  metaInlineRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  inlineActionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  cooldownCompactBtn: {
    paddingHorizontal: 6,
  },
  compactTouchBtn: {
    minHeight: 36,
    paddingHorizontal: 10,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
  },
  inlineBannerBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  modalBody: {
    gap: 12,
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
  modalBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 36,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  tabular: {
    fontVariant: ["tabular-nums"],
  },
});
