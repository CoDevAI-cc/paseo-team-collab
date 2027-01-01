import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatTaskDurationCompact,
  isBotTaskTerminalStatus,
  resolveThreadWaitingDurationMs,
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
  readonly humanReadyCount: number;
}

const ACTIVE_DELEGATION_STATUSES = new Set([
  "pending",
  "queued",
  "running",
  "waiting",
  "in_progress",
  "active",
]);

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

export function isThreadSettledDelegationCandidate(
  thr: BotGraphBotThreadSummary,
  meta: DrawerThreadMetadata | undefined,
): boolean {
  if (!meta) return false;
  if (meta.archivedAt || meta.isPrimary || thr.isPrimary) return false;
  if (meta.kind !== "delegation") return false;
  if (!meta.delegationSettledAt) return false;
  return thr.runtimeStatus !== "running" && thr.runtimeStatus !== "waiting_permission";
}

export function classifyDrawerThreadGroup(
  thr: BotGraphBotThreadSummary,
  meta?: DrawerThreadMetadata,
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
  if (thr.lifecycleState === "ready_to_archive" || isThreadSettledDelegationCandidate(thr, meta)) {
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
): DrawerThreadCounts {
  let actionNeeded = 0;
  let running = 0;
  let archivable = 0;
  let over48h = 0;
  let other = 0;
  let settledBatchCount = 0;

  threads.forEach((thr) => {
    const meta = metaById[thr.threadId];
    const group = classifyDrawerThreadGroup(thr, meta);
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
    if (isThreadSettledDelegationCandidate(thr, meta)) {
      settledBatchCount += 1;
    }
  });

  return {
    total: threads.length,
    actionNeeded,
    running,
    archivable,
    over48h,
    other,
    settledBatchCount,
    humanReadyCount: Math.max(0, archivable - settledBatchCount),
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
  | { kind: "batch_archive_settled"; count: number; extraNonDelegationCount: number }
  | { kind: "close_task"; task: BotGraphTopologyTaskNode }
  | { kind: "cancel_delegation"; delegation: DrawerLinkedDelegation; threadTitle: string };

export interface BotGraphDrawerThreadsSectionProps {
  bot: BotGraphTopologyBotNode;
  hostId: string;
  actorMemberId: string | null;
  topology: BotGraphTopologyPayload | null;
  wideDesktop: boolean;
  theme: PluginHostProps["theme"];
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
  const [metaRefreshTick, setMetaRefreshTick] = useState(0);
  const [locallyArchivedIds, setLocallyArchivedIds] = useState<Record<string, boolean>>({});
  const [taskDelegationsByThreadId, setTaskDelegationsByThreadId] = useState<
    Record<string, DrawerLinkedDelegation>
  >({});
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
  const contextKey = `${hostId}\0${actorMemberId ?? ""}\0${bot.botId}`;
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
    setQuery("");
    setFilter("all");
    setSort("waiting_longest");
    setCollapsedByGroup(DEFAULT_COLLAPSED);
    setMetaById({});
    setMetaLoaded(false);
    setLocallyArchivedIds({});
    setTaskDelegationsByThreadId({});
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

  // Clean deduped raw threads for this bot (respecting local archive concealment until next snapshot).
  const allBotThreads = useMemo(() => {
    const seen = new Set<string>();
    const out: BotGraphBotThreadSummary[] = [];
    const combined = [...(bot.threadSummaries ?? []), ...(bot.extraThreads ?? [])];
    combined.forEach((thr) => {
      if (seen.has(thr.threadId)) return;
      seen.add(thr.threadId);
      if (locallyArchivedIds[thr.threadId] || metaById[thr.threadId]?.archivedAt) {
        return;
      }
      out.push(thr);
    });
    return out;
  }, [bot.threadSummaries, bot.extraThreads, locallyArchivedIds, metaById]);

  const hostEntry = hostId ? getTeamCollabHostEntry(hostId) : null;

  // Fetch ground-truth thread metadata (pinnedAt, delegationSettledAt, kind, isPrimary) from getBot.
  useEffect(() => {
    const seq = ++metaSeqRef.current;
    if (!hostEntry?.getBot || !bot.botId) {
      setMetaLoaded(false);
      return;
    }
    void hostEntry
      .getBot({
        botId: bot.botId,
        actorMemberId: actorMemberId ?? undefined,
      })
      .then((res) => {
        if (!mountedRef.current || seq !== metaSeqRef.current) return;
        if (res.found && res.summary) {
          setMetaById(buildMetaMapFromList(res.summary.threads));
          setMetaLoaded(true);
        }
      })
      .catch(() => {
        if (!mountedRef.current || seq !== metaSeqRef.current) return;
        setMetaLoaded(false);
      });
  }, [hostEntry, bot.botId, actorMemberId, topology?.generatedAt, metaRefreshTick]);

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

  // Hydrate active delegationIds for threads that have linked active tasks via getBotTask.
  const activeTaskThreadPairs = useMemo(
    () =>
      Object.entries(linkedTaskByThreadId)
        .slice(0, 12)
        .map(([threadId, task]) => ({ threadId, taskId: task.taskId })),
    [linkedTaskByThreadId],
  );
  const activeTaskThreadPairsKey = activeTaskThreadPairs
    .map((p) => `${p.threadId}:${p.taskId}`)
    .join("|");

  useEffect(() => {
    const seq = ++delLookupSeqRef.current;
    if (!hostEntry?.getBotTask || !actorMemberId || activeTaskThreadPairs.length === 0) {
      setTaskDelegationsByThreadId({});
      return;
    }
    void Promise.allSettled(
      activeTaskThreadPairs.map((pair) =>
        hostEntry.getBotTask!({ actorMemberId, taskId: pair.taskId }).then((res) => ({
          pair,
          res,
        })),
      ),
    ).then((results) => {
      if (!mountedRef.current || seq !== delLookupSeqRef.current) return;
      const next: Record<string, DrawerLinkedDelegation> = {};
      results.forEach((entry) => {
        if (entry.status !== "fulfilled" || !entry.value.res.found || !entry.value.res.detail) {
          return;
        }
        const detail = entry.value.res.detail;
        const inboundMatch = (detail.delegations ?? []).find((d) =>
          ACTIVE_DELEGATION_STATUSES.has(d.status),
        );
        const outboundMatch = (detail.outboundDelegations ?? []).find((d) =>
          ACTIVE_DELEGATION_STATUSES.has(d.status),
        );
        const picked = inboundMatch ?? outboundMatch;
        if (picked) {
          next[entry.value.pair.threadId] = {
            delegationId: picked.delegationId,
            title: detail.task.title,
            status: picked.status,
          };
        }
      });
      setTaskDelegationsByThreadId(next);
    });
  }, [hostEntry, actorMemberId, activeTaskThreadPairsKey, metaRefreshTick]);

  // Combine edge-derived delegations and task-detail delegations (zero backend schema changes).
  const linkedDelegationByThreadId = useMemo(() => {
    const out: Record<string, DrawerLinkedDelegation> = {};
    (topology?.edges ?? []).forEach((edge) => {
      edge.items.forEach((item) => {
        if (item.kind !== "delegation") return;
        if (!ACTIVE_DELEGATION_STATUSES.has(item.status)) return;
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
    () => computeDrawerThreadCounts(allBotThreads, metaById, referenceMs),
    [allBotThreads, metaById, referenceMs],
  );

  const visibleThreads = useMemo(
    () =>
      filterAndSortDrawerThreads(allBotThreads, metaById, {
        query,
        filter,
        sort,
        referenceMs,
        linkedTaskByThreadId,
      }),
    [allBotThreads, metaById, query, filter, sort, referenceMs, linkedTaskByThreadId],
  );

  const groupedVisible = useMemo(() => {
    const buckets: Record<ThreadTriageGroup, BotGraphBotThreadSummary[]> = {
      action_needed: [],
      running: [],
      archivable: [],
      other: [],
    };
    visibleThreads.forEach((thr) => {
      const group = classifyDrawerThreadGroup(thr, metaById[thr.threadId]);
      buckets[group].push(thr);
    });
    return buckets;
  }, [visibleThreads, metaById]);

  const hasLoadedThreads = allBotThreads.length > 0;
  const threadSectionCount = hasLoadedThreads
    ? Math.max(bot.activeThreadCount - Object.keys(locallyArchivedIds).length, allBotThreads.length)
    : 0;
  const pendingHeaderCount = counts.actionNeeded;
  const archivableHeaderCount = counts.archivable;
  const truncatedCount = hasLoadedThreads
    ? Math.max(0, threadSectionCount - allBotThreads.length)
    : 0;
  const hasActiveFilter = query.trim().length > 0 || filter !== "all";
  const canBatchArchive =
    metaLoaded &&
    counts.settledBatchCount > 0 &&
    Boolean(hostEntry?.batchArchiveBotThreads) &&
    Boolean(actorMemberId);

  const refreshAfterMutationOrError = useCallback(() => {
    setMetaRefreshTick((n) => n + 1);
    onMutated();
  }, [onMutated]);

  const handleTogglePin = async (thr: BotGraphBotThreadSummary) => {
    if (busyPinThreadId !== null) return;
    if (!actorMemberId) {
      setSectionError(t("botGraph.botThreadsErrMissingActor"));
      return;
    }
    if (!hostEntry?.updateBotThread) return;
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
      if (!mountedRef.current) return;
      setMetaById(buildMetaMapFromList(res.activeThreads));
      setMetaLoaded(true);
      emitToast(
        "ok",
        t(nextPinned ? "botGraph.botThreadsToastPinned" : "botGraph.botThreadsToastUnpinned"),
      );
      onMutated();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = resolveErrorText(err);
      setSectionError(msg);
      emitToast("bad", msg);
      refreshAfterMutationOrError();
    } finally {
      if (mountedRef.current) {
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
    setBusyNudgeDelId(delegation.delegationId);
    setSectionError(null);
    try {
      const res = await hostEntry.nudgeBotDelegation({
        delegationId: delegation.delegationId,
        actorMemberId,
      });
      if (!mountedRef.current) return;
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
      if (!mountedRef.current) return;
      const msg = resolveErrorText(err);
      setSectionError(msg);
      emitToast("bad", msg);
      refreshAfterMutationOrError();
    } finally {
      if (mountedRef.current) {
        setBusyNudgeDelId(null);
      }
    }
  };

  const handleConfirmSubmit = async () => {
    if (!confirmState || submittingRef.current) return;
    if (!actorMemberId) {
      const msg = t("botGraph.botThreadsErrMissingActor");
      setConfirmError(msg);
      setSectionError(msg);
      return;
    }
    submittingRef.current = true;
    setConfirmSubmitting(true);
    setConfirmError(null);
    setSectionError(null);

    try {
      if (confirmState.kind === "archive_thread") {
        if (!hostEntry?.updateBotThread) {
          throw new Error("Thread archive RPC unavailable");
        }
        const targetId = confirmState.thread.threadId;
        const res = await hostEntry.updateBotThread({
          botId: bot.botId,
          threadId: targetId,
          actorMemberId,
          archived: true,
        });
        if (!mountedRef.current) return;
        setLocallyArchivedIds((prev) => ({ ...prev, [targetId]: true }));
        setMetaById(buildMetaMapFromList(res.activeThreads));
        setMetaLoaded(true);
        setConfirmState(null);
        emitToast("ok", t("botGraph.botThreadsToastArchived"));
        onMutated();
      } else if (confirmState.kind === "batch_archive_settled") {
        if (!hostEntry?.batchArchiveBotThreads) {
          throw new Error("Batch archive RPC unavailable");
        }
        const res = await hostEntry.batchArchiveBotThreads({
          botId: bot.botId,
          actorMemberId,
          mode: { kind: "settled" },
          reason: "user",
        });
        if (!mountedRef.current) return;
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
        } else {
          emitToast(
            "ok",
            t("botGraph.botThreadsToastBatchArchived", { count: res.archivedThreadIds.length }),
          );
        }
        onMutated();
      } else if (confirmState.kind === "close_task") {
        if (!hostEntry?.taskAction) {
          throw new Error("Task action RPC unavailable");
        }
        const targetTask = confirmState.task;
        let expectedUpdatedAt: string | undefined;
        if (hostEntry.getBotTask) {
          const fresh = await hostEntry.getBotTask({ actorMemberId, taskId: targetTask.taskId });
          if (fresh.found && fresh.detail) {
            if (isBotTaskTerminalStatus(fresh.detail.task.status)) {
              setClosedTaskIds((prev) => ({ ...prev, [targetTask.taskId]: true }));
              const settledMsg = t("botGraph.errConflictAlreadySettled");
              setConfirmError(settledMsg);
              setSectionError(settledMsg);
              refreshAfterMutationOrError();
              return;
            }
            expectedUpdatedAt = fresh.detail.task.updatedAt;
          }
        }
        await hostEntry.taskAction({
          actorMemberId,
          taskId: targetTask.taskId,
          action: "close",
          ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
        });
        if (!mountedRef.current) return;
        setClosedTaskIds((prev) => ({ ...prev, [targetTask.taskId]: true }));
        setConfirmState(null);
        emitToast("ok", t("botGraph.botThreadsToastTaskClosed"));
        onMutated();
      } else if (confirmState.kind === "cancel_delegation") {
        if (!hostEntry?.cancelBotDelegation) {
          throw new Error("Cancel delegation RPC unavailable");
        }
        const targetDel = confirmState.delegation;
        const res = await hostEntry.cancelBotDelegation({
          delegationId: targetDel.delegationId,
          actorMemberId,
        });
        if (!mountedRef.current) return;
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
      if (!mountedRef.current) return;
      const msg = resolveErrorText(err);
      setConfirmError(msg);
      setSectionError(msg);
      emitToast("bad", msg);
      refreshAfterMutationOrError();
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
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
      body =
        confirmState.extraNonDelegationCount > 0
          ? t("botGraph.botThreadsBatchArchiveBodyExtra", {
              count: confirmState.count,
              other: confirmState.extraNonDelegationCount,
            })
          : t("botGraph.botThreadsBatchArchiveBody", { count: confirmState.count });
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
          if (!nextOpen && !submittingRef.current) {
            setConfirmState(null);
            setConfirmError(null);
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
                onPress={() => {
                  if (!submittingRef.current) {
                    setConfirmState(null);
                    setConfirmError(null);
                  }
                }}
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
                accessibilityState={{ disabled: confirmSubmitting, busy: confirmSubmitting }}
                disabled={confirmSubmitting}
                onPress={() => {
                  void handleConfirmSubmit();
                }}
                style={[
                  styles.modalBtn,
                  {
                    borderColor: submitBg,
                    backgroundColor: submitBg,
                    opacity: confirmSubmitting ? 0.72 : 1,
                  },
                ]}
              >
                {confirmSubmitting ? <Loading /> : null}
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
            opacity: isArchivable ? 0.8 : 1,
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
          {waitMs !== null ? (
            <Text style={[styles.tabular, { fontSize: 10, color: statusColor }]}>
              {t("botGraph.botThreadWaitingFor", { duration: formatTaskDurationCompact(waitMs) })}
            </Text>
          ) : null}
        </View>

        <View style={styles.inlineActionRow}>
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

          {hostEntry?.updateBotThread ? (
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

          {linkedDelegation && hostEntry?.nudgeBotDelegation ? (
            <Pressable
              testID={`bot-graph-drawer-nudge-thread-${thr.threadId}`}
              accessibilityRole="button"
              accessibilityState={{ disabled: isNudging || cooldownSec > 0 }}
              disabled={isNudging || cooldownSec > 0}
              hitSlop={4}
              onPress={() => {
                void handleNudge(linkedDelegation);
              }}
              style={[
                styles.smallBtn,
                !wideDesktop && styles.compactTouchBtn,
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

          {hostEntry?.updateBotThread && !isPrimary ? (
            <Pressable
              testID={`bot-graph-drawer-archive-thread-${thr.threadId}`}
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => {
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

          {linkedTask && hostEntry?.taskAction ? (
            <Pressable
              testID={`bot-graph-drawer-close-task-${thr.threadId}`}
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => {
                setConfirmError(null);
                setConfirmState({ kind: "close_task", task: linkedTask });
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
              <Icon name="X" size={11} color={theme.colors.statusDanger} />
              <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
                {t("botGraph.botThreadActionCloseTask")}
              </Text>
            </Pressable>
          ) : null}

          {linkedDelegation && hostEntry?.cancelBotDelegation ? (
            <Pressable
              testID={`bot-graph-drawer-cancel-del-${thr.threadId}`}
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => {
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

        {hasLoadedThreads ? (
          <Pressable
            testID="bot-graph-drawer-batch-archive-btn"
            accessibilityRole="button"
            accessibilityState={{ disabled: !canBatchArchive }}
            disabled={!canBatchArchive}
            onPress={() => {
              if (!canBatchArchive) return;
              setConfirmError(null);
              setConfirmState({
                kind: "batch_archive_settled",
                count: counts.settledBatchCount,
                extraNonDelegationCount: counts.humanReadyCount,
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

      {allBotThreads.length === 0 ? (
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
          {t("botGraph.botThreadsEmptyHint")}
        </Text>
      ) : (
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
                      accessibilityState={{ expanded: !isCollapsed }}
                      onPress={() => {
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
                      <Icon
                        name={isCollapsed ? "ChevronRight" : "ChevronDown"}
                        size={12}
                        color={theme.colors.foregroundMuted}
                      />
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
                          {t("botGraph.botThreadsGroupOver48hHint", { count: over48hInGroup })}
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
      )}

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
    gap: 2,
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
