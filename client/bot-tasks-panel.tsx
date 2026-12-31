import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Loading, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  compareBotTasksBySortMode,
  compareChildTasksStable,
  countBotTaskPendingPermissions,
  deriveBotTaskThreadLifecycleState,
  filterBotTasksForThread,
  filterLegacyDelegationsForThread,
  formatBotTaskDurationCompact,
  formatBotTaskShortTime,
  isBotTaskActiveStatus,
  isBotTaskLinkFailureRuntimeStatus,
  isBotTaskTerminalStatus,
  normalizeAcceptanceCriteria,
  resolveBotThreadKind,
  type BotDefinition,
  type BotRuntimeStatus,
  type BotRuntimeSummary,
  type BotTaskAcceptanceCriterion,
  type BotTaskCompletedItem,
  type BotTaskDelegationRun,
  type BotTaskDetail,
  type BotTaskEvent,
  type BotTaskExecutionProgress,
  type BotTaskExecutorKind,
  type BotTaskLingeringAgent,
  type BotTaskListCounts,
  type BotTaskRecord,
  type BotTaskSiblingSummary,
  type BotTaskSortMode,
  type BotTaskThreadBrief,
  type BotThreadSummary,
} from "../shared/contracts.js";
import { isDarkSurface } from "../shared/identity-palette.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import { BotTaskDecisionChip, BotTaskDecisionsSection } from "./bot-task-decisions-section.js";
import { BotTaskEditorModal } from "./bot-task-editor-modal.js";
import {
  getAnyBotOrTaskStatusLabelKey,
  getBotRuntimeStatusLabelKey,
  getBotTaskStatusLabelKey,
  getBotTaskStatusTone,
} from "./bot-task-timeline-card.js";
import {
  getCachedBotName,
  notifyBotTasksChanged,
  openHostBotGraph,
  openHostBotWorkbench,
  subscribeBotTasksChanged,
  useSharedBotSummaries,
  type TeamCollabHostEntry,
} from "./host-registry.js";
import { translateCount, useTeamCollabTranslation } from "./messages.js";
import { isWebDocumentHidden, subscribeWebVisibilityChange } from "./web.js";

export type BotTasksFilterKind = "active" | "drift" | "closed";
export type BotTasksDirection = "received" | "outbound";
export type BotTasksLayoutMode = "drawer" | "split" | "drilldown";

export interface BotTasksPanelProps {
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot?: BotDefinition | null;
  availableBots?: readonly BotRuntimeSummary[];
  actorMemberId: string | null;
  canEdit: boolean;
  layoutMode?: BotTasksLayoutMode;
  onPopOutFullScreen?: () => void;
  threads?: readonly BotThreadSummary[];
  archivedThreads?: readonly BotThreadSummary[];
  sourceThreadId?: string | null;
  focusedTaskId?: string | null;
  focusedTasksDirection?: BotTasksDirection | null;
  onFocusTaskConsumed?: () => void;
  onFocusTasksDirectionConsumed?: () => void;
  onSwitchToThread?: (threadId: string) => void;
  onTasksChanged?: () => void;
  onActiveTaskCountChange?: (count: number) => void;
}

type TriggerSourceKind = "user" | "delegation" | "schedule" | "event";

interface ThreadTaskGroup {
  key: string;
  threadId: string | null;
  threadBotId: string | null;
  title: string;
  primaryThread: BotTaskThreadBrief | null;
  liveStatus: BotRuntimeStatus | null;
  triggerSource: TriggerSourceKind;
  tasks: BotTaskRecord[];
}

interface RootTaskGroup {
  rootTaskId: string;
  title: string;
  tasks: BotTaskRecord[];
}

function resolveTaskLinkedThreads(
  task: BotTaskRecord,
  threads: readonly BotThreadSummary[],
  archivedThreads: readonly BotThreadSummary[],
): BotTaskThreadBrief[] {
  if ((task.linkedThreads?.length ?? 0) > 0) {
    return [...task.linkedThreads!];
  }
  if (task.sourceThread) {
    return [task.sourceThread];
  }
  if (task.sourceThreadId) {
    const matched =
      threads.find((thr) => thr.threadId === task.sourceThreadId) ??
      archivedThreads.find((thr) => thr.threadId === task.sourceThreadId);
    if (matched) {
      return [
        {
          threadId: matched.threadId,
          botId: matched.botId,
          title: matched.title,
          kind: resolveBotThreadKind(matched),
          isPrimary: matched.isPrimary,
          pinned: Boolean(matched.pinnedAt),
          lifecycleState: deriveBotTaskThreadLifecycleState({
            thread: matched,
            allTasksTerminal: Boolean(matched.taskSummary?.allTasksTerminal),
          }),
          archivedAt: matched.archivedAt ?? null,
          archivedReason: matched.archivedReason ?? null,
          autoArchiveAt: matched.taskSummary?.autoArchiveAt ?? null,
          relation: "source",
        },
      ];
    }
  }
  return [];
}

export interface PreferredTaskThreadTarget {
  threadId: string;
  botId: string | null;
  brief: BotTaskThreadBrief | null;
}

export function resolvePreferredThreadForTask(
  task: BotTaskRecord,
  threads: readonly BotThreadSummary[],
  archivedThreads: readonly BotThreadSummary[],
  threadSummaryById?: ReadonlyMap<string, BotThreadSummary>,
): PreferredTaskThreadTarget | null {
  const resolvedThreads = resolveTaskLinkedThreads(task, threads, archivedThreads);
  const primaryThr =
    resolvedThreads.find((thr) => thr.relation === "source") ?? resolvedThreads[0] ?? null;
  if (primaryThr?.threadId) {
    const matchedThr =
      threadSummaryById?.get(primaryThr.threadId) ??
      threads.find((thr) => thr.threadId === primaryThr.threadId) ??
      archivedThreads.find((thr) => thr.threadId === primaryThr.threadId) ??
      null;
    const resolvedBotId = matchedThr?.botId?.trim() || primaryThr.botId?.trim() || null;
    return {
      threadId: primaryThr.threadId,
      botId: resolvedBotId,
      brief: primaryThr,
    };
  }
  const cleanSourceThreadId = task.sourceThreadId?.trim() || "";
  if (cleanSourceThreadId) {
    const matchedThr =
      threadSummaryById?.get(cleanSourceThreadId) ??
      threads.find((thr) => thr.threadId === cleanSourceThreadId) ??
      archivedThreads.find((thr) => thr.threadId === cleanSourceThreadId) ??
      null;
    const resolvedBotId = matchedThr?.botId?.trim() || task.sourceThread?.botId?.trim() || null;
    return {
      threadId: cleanSourceThreadId,
      botId: resolvedBotId,
      brief: task.sourceThread ?? null,
    };
  }
  return null;
}

function getThreadKindLabelKey(kind: BotTaskThreadBrief["kind"]) {
  if (kind === "delegation") return "bots.threadKindDelegation" as const;
  if (kind === "schedule") return "bots.threadKindSchedule" as const;
  return "bots.threadKindHuman" as const;
}

function getThreadLifecycleMeta(
  thr: BotTaskThreadBrief,
  theme: PluginTheme,
): {
  labelKey:
    | "bots.threadLifecycleActive"
    | "bots.threadLifecycleReady"
    | "bots.threadLifecycleArchived"
    | "bots.threadLifecycleUserArchived";
  color: string;
} {
  if (thr.lifecycleState === "ready_to_archive") {
    return { labelKey: "bots.threadLifecycleReady", color: theme.colors.statusWarning };
  }
  if (thr.lifecycleState === "archived") {
    return {
      labelKey:
        thr.archivedReason === "user"
          ? "bots.threadLifecycleUserArchived"
          : "bots.threadLifecycleArchived",
      color: theme.colors.foregroundMuted,
    };
  }
  return { labelKey: "bots.threadLifecycleActive", color: theme.colors.accent };
}

function deriveTriggerSource(
  primaryThread: BotTaskThreadBrief | null,
  groupTasks: readonly BotTaskRecord[],
): TriggerSourceKind {
  if (primaryThread?.kind === "delegation") return "delegation";
  if (primaryThread?.kind === "schedule") {
    return groupTasks.some((item) => item.requesterKind === "event") ? "event" : "schedule";
  }
  if (primaryThread?.kind === "human") return "user";
  const firstReq = groupTasks[0]?.requesterKind;
  if (firstReq === "bot") return "delegation";
  if (firstReq === "schedule") return "schedule";
  if (firstReq === "event") return "event";
  return "user";
}

function getTriggerSourceMeta(source: TriggerSourceKind) {
  if (source === "delegation") {
    return { icon: "ArrowRightLeft" as const, labelKey: "bots.tasksTriggerDelegation" as const };
  }
  if (source === "schedule") {
    return { icon: "Clock" as const, labelKey: "bots.tasksTriggerSchedule" as const };
  }
  if (source === "event") {
    return { icon: "Zap" as const, labelKey: "bots.tasksTriggerEvent" as const };
  }
  return { icon: "User" as const, labelKey: "bots.tasksTriggerUser" as const };
}

function getExecutorMeta(kind: BotTaskExecutorKind) {
  if (kind === "bot") {
    return { icon: "Bot" as const, labelKey: "bots.tasksExecutorBot" as const };
  }
  if (kind === "agent") {
    return { icon: "Terminal" as const, labelKey: "bots.tasksExecutorAgent" as const };
  }
  if (kind === "member") {
    return { icon: "Users" as const, labelKey: "bots.tasksExecutorMember" as const };
  }
  return { icon: "CheckSquare" as const, labelKey: "bots.tasksExecutorSelf" as const };
}

function getExecutorTargetLabelKey(kind: BotTaskExecutorKind) {
  if (kind === "bot") return "bots.tasksExecutorBotToTarget" as const;
  if (kind === "agent") return "bots.tasksExecutorAgentToTarget" as const;
  if (kind === "member") return "bots.tasksExecutorMemberToTarget" as const;
  return null;
}

function getSecondaryExecutorLabelKey(kind: BotTaskExecutorKind) {
  if (kind === "agent") return "bots.tasksExecutorSecondaryAgent" as const;
  if (kind === "bot") return "bots.tasksExecutorSecondaryBot" as const;
  if (kind === "member") return "bots.tasksExecutorSecondaryMember" as const;
  return null;
}

function getBotRuntimeTone(status: BotRuntimeStatus, theme: PluginTheme): string {
  if (status === "waiting_permission" || status === "needs_input" || status === "unread") {
    return theme.colors.statusWarning;
  }
  if (status === "error") return theme.colors.statusDanger;
  if (status === "running") return theme.colors.accent;
  if (status === "delegation_waiting") return theme.colors.foregroundMuted;
  return theme.colors.foregroundMuted;
}

function computeExecutionTotals(exec: BotTaskExecutionProgress | undefined): {
  active: number;
  done: number;
  failed: number;
  total: number;
  pendingPermissions: number;
} {
  if (!exec) {
    return { active: 0, done: 0, failed: 0, total: 0, pendingPermissions: 0 };
  }
  const active = exec.agentActive + exec.delegationActive + exec.handoffActive;
  const done = exec.agentTerminal + exec.delegationSettled + exec.handoffSettled;
  const failed = exec.agentFailed + exec.delegationFailed;
  return {
    active,
    done,
    failed,
    total: active + done,
    pendingPermissions: exec.pendingPermissions,
  };
}

function resolveRuntimeChip(
  task: BotTaskRecord,
  theme: PluginTheme,
): {
  color: string;
  labelKey:
    | "bots.tasksRuntimeBadgePermission"
    | "bots.tasksRuntimeBadgeFailed"
    | "bots.tasksRuntimeBadgeActive"
    | "bots.tasksRuntimeBadgeSettled";
  count: number;
} | null {
  if (isBotTaskTerminalStatus(task.status)) {
    return null;
  }
  const exec = task.progress?.execution;
  const pendingPerms = Math.max(
    exec?.pendingPermissions ?? 0,
    countBotTaskPendingPermissions(task),
  );
  if (pendingPerms > 0) {
    return {
      color: theme.colors.statusDanger,
      labelKey: "bots.tasksRuntimeBadgePermission",
      count: pendingPerms,
    };
  }
  const hasExecLinks = (task.executionSummary.links?.length ?? 0) > 0;
  const failedCount = hasExecLinks
    ? task.executionSummary.failedCount
    : Math.max(
        task.executionSummary.failedCount,
        exec ? exec.agentFailed + exec.delegationFailed : 0,
      );
  if (failedCount > 0) {
    return {
      color: theme.colors.statusDanger,
      labelKey: "bots.tasksRuntimeBadgeFailed",
      count: failedCount,
    };
  }
  const activeCount = Math.max(
    task.executionSummary.activeCount,
    exec ? exec.agentActive + exec.delegationActive + exec.handoffActive : 0,
  );
  if (activeCount > 0) {
    return {
      color: theme.colors.accent,
      labelKey: "bots.tasksRuntimeBadgeActive",
      count: activeCount,
    };
  }
  const settledCount = Math.max(
    task.executionSummary.terminalCount,
    exec ? exec.agentTerminal + exec.delegationSettled + exec.handoffSettled : 0,
  );
  if (settledCount > 0) {
    return {
      color: theme.colors.statusSuccess,
      labelKey: "bots.tasksRuntimeBadgeSettled",
      count: settledCount,
    };
  }
  return null;
}

function formatDurationMs(durationMs: number | null | undefined): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const totalSec = Math.round(durationMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatShortTime(iso: string | null | undefined, nowMs: number = Date.now()): string {
  return formatBotTaskShortTime(iso, nowMs);
}

function formatTaskTimeText(
  task: Pick<
    BotTaskRecord | BotTaskSiblingSummary,
    "status" | "createdAt" | "startedAt" | "completedAt" | "updatedAt" | "nextRunAt"
  >,
  t: ReturnType<typeof useTeamCollabTranslation>["t"],
  nowMs: number,
): string {
  const parts: string[] = [];
  if (task.status === "in_progress") {
    const startIso = task.startedAt ?? task.createdAt;
    const startLabel = formatBotTaskShortTime(startIso, nowMs);
    const startMs = startIso ? Date.parse(startIso) : Number.NaN;
    const dur = Number.isFinite(startMs)
      ? formatBotTaskDurationCompact(Math.max(0, nowMs - startMs))
      : null;
    if (startLabel) {
      parts.push(
        dur
          ? t("bots.tasksTimeRunning", { start: startLabel, duration: dur })
          : t("bots.tasksTimeRunningNoDur", { start: startLabel }),
      );
    }
  } else if (task.status === "done" || task.status === "cancelled") {
    const startIso = task.startedAt ?? task.createdAt;
    const endIso = task.completedAt ?? task.updatedAt;
    const startLabel = formatBotTaskShortTime(startIso, nowMs);
    const endLabel = formatBotTaskShortTime(endIso, nowMs);
    const startMs = startIso ? Date.parse(startIso) : Number.NaN;
    const endMs = endIso ? Date.parse(endIso) : Number.NaN;
    const dur =
      Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
        ? formatBotTaskDurationCompact(endMs - startMs)
        : null;
    if (startLabel && endLabel && dur) {
      parts.push(
        t("bots.tasksTimeRangeDuration", { start: startLabel, end: endLabel, duration: dur }),
      );
    } else if (endLabel) {
      parts.push(t("bots.tasksTimeUpdated", { time: endLabel }));
    }
  } else {
    const createdLabel = formatBotTaskShortTime(task.createdAt, nowMs);
    if (createdLabel) {
      parts.push(t("bots.tasksTimeCreated", { time: createdLabel }));
    }
  }
  if (task.nextRunAt) {
    const nextLabel = formatBotTaskShortTime(task.nextRunAt, nowMs);
    if (nextLabel) {
      parts.push(t("bots.tasksTimeNextRun", { time: nextLabel }));
    }
  }
  return parts.join(" · ");
}

function isReopenEvent(ev: BotTaskEvent): boolean {
  if (ev.eventKind !== "status_changed") return false;
  if (
    (ev.fromStatus === "done" || ev.fromStatus === "cancelled") &&
    ev.toStatus !== null &&
    isBotTaskActiveStatus(ev.toStatus)
  ) {
    return true;
  }
  if (ev.detailJson) {
    try {
      const parsed = JSON.parse(ev.detailJson) as Record<string, unknown>;
      return parsed.reopen === true;
    } catch {
      return false;
    }
  }
  return false;
}

function resolveCallerBotId(task: BotTaskRecord, currentBotId: string): string | null {
  if (task.requesterKind !== "bot" || !task.requesterId?.startsWith("bot:")) return null;
  const callerId = task.requesterId.slice(4).trim();
  if (!callerId || callerId === currentBotId) return null;
  return callerId;
}

function resolveOutboundTarget(
  task: BotTaskRecord,
  currentBotId: string,
  detail: BotTaskDetail | undefined,
): { botId: string; taskId: string } | null {
  if (task.ownerBotId !== currentBotId) {
    return { botId: task.ownerBotId, taskId: task.taskId };
  }
  const outboundChild = detail?.childTasks.find((child) => child.ownerBotId !== currentBotId);
  if (outboundChild) {
    return { botId: outboundChild.ownerBotId, taskId: outboundChild.taskId };
  }
  const delLink = task.links.find(
    (link) =>
      link.kind === "delegation" &&
      link.relation === "delegates" &&
      link.targetBotId &&
      link.targetBotId !== currentBotId,
  );
  if (delLink?.targetBotId) {
    const matchedRun = detail?.outboundDelegations?.find(
      (run) => run.botId === delLink.targetBotId && run.taskId,
    );
    return {
      botId: delLink.targetBotId,
      taskId: matchedRun?.taskId || task.taskId,
    };
  }
  const execDelLink = task.executionSummary.links.find(
    (link) =>
      link.kind === "delegation" &&
      link.relation === "delegates" &&
      link.targetBotId &&
      link.targetBotId !== currentBotId,
  );
  if (execDelLink?.targetBotId) {
    const matchedRun = detail?.outboundDelegations?.find(
      (run) => run.botId === execDelLink.targetBotId && run.taskId,
    );
    return {
      botId: execDelLink.targetBotId,
      taskId: matchedRun?.taskId || task.taskId,
    };
  }
  return null;
}

function getRatioPct(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

function buildCriteriaPatch(
  items: readonly BotTaskAcceptanceCriterion[],
  targetId: string,
  nextDone: boolean,
): Array<{
  id: string;
  text: string;
  done: boolean;
  doneAt: string | null;
  doneBy: string | null;
}> {
  return items.map((item) =>
    item.id === targetId
      ? {
          id: item.id,
          text: item.text,
          done: nextDone,
          doneAt: nextDone ? item.doneAt : null,
          doneBy: nextDone ? item.doneBy : null,
        }
      : {
          id: item.id,
          text: item.text,
          done: item.done,
          doneAt: item.doneAt,
          doneBy: item.doneBy,
        },
  );
}

const EMPTY_COUNTS: BotTaskListCounts = {
  total: 0,
  active: 0,
  pending: 0,
  inProgress: 0,
  waiting: 0,
  blocked: 0,
  done: 0,
  cancelled: 0,
  driftAlert: 0,
  pendingConfirm: 0,
  waitingPermission: 0,
  receivedActive: 0,
  outboundActive: 0,
};

const POLL_INTERVAL_MS = 10_000;
const TASKS_EVENT_DEBOUNCE_MS = 200;
const TASKS_EVENT_MAX_WAIT_MS = 1_000;
const TASKS_PAGE_LIMIT = 100;
const MAX_AUTO_PAGINATED_PAGES = 5;
const UNLINKED_THREAD_GROUP_KEY = "__unlinked__";
const EMPTY_AVAILABLE_BOTS: readonly BotRuntimeSummary[] = [];
const EMPTY_THREADS: readonly BotThreadSummary[] = [];

interface CachedThreadTaskCounts {
  active: number;
  urgentReview: number;
  totalReview: number;
}

function isTaskUrgentReview(task: BotTaskRecord): boolean {
  if (task.status === "done" || task.status === "cancelled") return false;
  return task.driftState === "needs_review" || countBotTaskPendingPermissions(task) > 0;
}

function isTaskAnyReview(task: BotTaskRecord): boolean {
  if (task.status === "done" || task.status === "cancelled") return false;
  return (
    task.driftState === "needs_review" ||
    task.driftState === "pending_confirm" ||
    countBotTaskPendingPermissions(task) > 0
  );
}

export function BotTasksPanel({
  theme,
  hostEntry,
  bot = null,
  availableBots = EMPTY_AVAILABLE_BOTS,
  actorMemberId,
  canEdit,
  layoutMode = "drawer",
  onPopOutFullScreen,
  threads = EMPTY_THREADS,
  archivedThreads = EMPTY_THREADS,
  sourceThreadId = null,
  focusedTaskId = null,
  focusedTasksDirection = null,
  onFocusTaskConsumed,
  onFocusTasksDirectionConsumed,
  onSwitchToThread,
  onTasksChanged,
  onActiveTaskCountChange,
}: BotTasksPanelProps) {
  const { t } = useTeamCollabTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const isAllBotsMode = !bot;
  const activeBotId = bot?.id ?? null;
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const dangerFg = pickReadableForeground(theme.colors.statusDanger);
  const successFg = pickReadableForeground(theme.colors.statusSuccess);
  const warningFg = pickReadableForeground(theme.colors.statusWarning);
  const toast = useToast();
  const webNoOutlineStyle: ViewStyle | undefined =
    Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
  const onActiveTaskCountChangeRef = useRef(onActiveTaskCountChange);
  onActiveTaskCountChangeRef.current = onActiveTaskCountChange;

  const sharedBotSummaries = useSharedBotSummaries();
  const botSummaryById = useMemo(() => {
    const map = new Map<string, BotRuntimeSummary>();
    sharedBotSummaries.forEach((summary) => {
      if (summary.hostId === hostEntry.hostId) {
        map.set(summary.bot.id, summary);
      }
    });
    availableBots.forEach((summary) => {
      map.set(summary.bot.id, summary);
    });
    return map;
  }, [availableBots, hostEntry.hostId, sharedBotSummaries]);

  const firstEditableBotSummary = useMemo(
    () => availableBots.find((summary) => summary.canEdit) ?? null,
    [availableBots],
  );

  const effectiveThreads = useMemo<readonly BotThreadSummary[]>(() => {
    if (bot || threads.length > 0) {
      return threads;
    }
    const merged: BotThreadSummary[] = [];
    availableBots.forEach((summary) => {
      summary.threads.forEach((thr) => {
        merged.push(thr);
      });
    });
    return merged;
  }, [availableBots, bot, threads]);

  const [direction, setDirection] = useState<BotTasksDirection>(
    () => focusedTasksDirection ?? "received",
  );
  const cleanSourceThreadId = sourceThreadId?.trim() || null;
  const hasThreadContext = Boolean(cleanSourceThreadId);
  const [threadScopeMode, setThreadScopeMode] = useState<"thread" | "all">(() =>
    hasThreadContext ? "thread" : "all",
  );
  const [filter, setFilter] = useState<BotTasksFilterKind>("active");
  const [sortMode, setSortMode] = useState<BotTaskSortMode>("default");
  const [searchDraft, setSearchDraft] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [isComposing, setIsComposing] = useState(false);

  const [tasks, setTasks] = useState<BotTaskRecord[]>([]);
  const [legacyUnlinkedDelegations, setLegacyUnlinkedDelegations] = useState<
    BotTaskDelegationRun[]
  >([]);
  const [counts, setCounts] = useState<BotTaskListCounts>(EMPTY_COUNTS);
  const [threadCountsCache, setThreadCountsCache] = useState<
    Record<string, CachedThreadTaskCounts>
  >({});
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [loadedQueryKey, setLoadedQueryKey] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mutatingTaskId, setMutatingTaskId] = useState<string | null>(null);
  const [confirmForceDispatchId, setConfirmForceDispatchId] = useState<string | null>(null);

  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Record<string, boolean>>({});
  const [legacyGroupExpanded, setLegacyGroupExpanded] = useState(false);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [techDetailsExpandedByTaskId, setTechDetailsExpandedByTaskId] = useState<
    Record<string, boolean>
  >({});
  const [historyExpandedByTaskId, setHistoryExpandedByTaskId] = useState<Record<string, boolean>>(
    {},
  );
  const [taskDetailById, setTaskDetailById] = useState<Record<string, BotTaskDetail>>({});
  const [taskCanEditById, setTaskCanEditById] = useState<Record<string, boolean>>({});
  const [detailLoadingTaskId, setDetailLoadingTaskId] = useState<string | null>(null);
  const [detailErrorByTaskId, setDetailErrorByTaskId] = useState<Record<string, string>>({});
  const [progressNoteDraftByTaskId, setProgressNoteDraftByTaskId] = useState<
    Record<string, string>
  >({});
  const [submittingNoteTaskId, setSubmittingNoteTaskId] = useState<string | null>(null);
  const [togglingCriterionKey, setTogglingCriterionKey] = useState<string | null>(null);
  const [noteComposingTaskId, setNoteComposingTaskId] = useState<string | null>(null);

  const [attachModalTask, setAttachModalTask] = useState<BotTaskRecord | null>(null);
  const [attachRootTargetId, setAttachRootTargetId] = useState("");
  const [attachingTaskId, setAttachingTaskId] = useState<string | null>(null);
  const [rootCandidates, setRootCandidates] = useState<BotTaskRecord[]>([]);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<BotTaskRecord | null>(null);
  const [highlightedTaskId, setHighlightedTaskId] = useState<string | null>(null);
  const [openMenuTaskId, setOpenMenuTaskId] = useState<string | null>(null);
  const [lingeringNotice, setLingeringNotice] = useState<{
    taskId: string;
    taskTitle: string;
    canEdit: boolean;
    agents: BotTaskLingeringAgent[];
  } | null>(null);
  const [archivingLingering, setArchivingLingering] = useState(false);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const inFlightLoadSeqsRef = useRef<Set<number>>(new Set());
  const tasksEventDirtyRef = useRef(false);
  const tasksEventTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tasksEventMaxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadTasksRef = useRef<(options?: { silent?: boolean }) => Promise<void>>(async () => {});
  const detailSeqRef = useRef(0);
  const detailEpochRef = useRef(0);
  const detailLatestSeqByTaskRef = useRef<Map<string, number>>(new Map());
  const taskDetailByIdRef = useRef(taskDetailById);
  taskDetailByIdRef.current = taskDetailById;
  const attachCandidatesSeqRef = useRef(0);
  const lingeringSeqRef = useRef(0);
  const mutationEpochRef = useRef(0);
  const selfNotifyRef = useRef(false);
  const activeTargetKey = `${hostEntry.hostId}:${bot?.id ?? "__all__"}`;
  const currentQueryKey = `${activeTargetKey}:${direction}:${filter}:${searchQuery}`;
  const loadedPageCountRef = useRef(1);
  const currentQueryKeyRef = useRef(currentQueryKey);
  currentQueryKeyRef.current = currentQueryKey;
  const loadedQueryKeyRef = useRef(loadedQueryKey);
  loadedQueryKeyRef.current = loadedQueryKey;
  const prevTargetKeyRef = useRef(activeTargetKey);
  const prevHasThreadContextRef = useRef(hasThreadContext);
  const pendingFocusTaskIdRef = useRef<string | null>(focusedTaskId?.trim() || null);
  const activeTargetRef = useRef(activeTargetKey);
  activeTargetRef.current = activeTargetKey;

  const clearTasksEventTimer = useCallback(() => {
    if (tasksEventTimerRef.current !== null) {
      clearTimeout(tasksEventTimerRef.current);
      tasksEventTimerRef.current = null;
    }
    if (tasksEventMaxWaitTimerRef.current !== null) {
      clearTimeout(tasksEventMaxWaitTimerRef.current);
      tasksEventMaxWaitTimerRef.current = null;
    }
  }, []);

  const runSilentRefreshNow = useCallback(() => {
    clearTasksEventTimer();
    if (!mountedRef.current) return;
    if (inFlightLoadSeqsRef.current.size > 0) {
      tasksEventDirtyRef.current = true;
      return;
    }
    void loadTasksRef.current({ silent: true });
  }, [clearTasksEventTimer]);

  const scheduleSilentRefresh = useCallback(() => {
    if (!mountedRef.current) return;
    if (tasksEventTimerRef.current !== null) {
      clearTimeout(tasksEventTimerRef.current);
    }
    tasksEventTimerRef.current = setTimeout(runSilentRefreshNow, TASKS_EVENT_DEBOUNCE_MS);
    if (tasksEventMaxWaitTimerRef.current === null) {
      tasksEventMaxWaitTimerRef.current = setTimeout(runSilentRefreshNow, TASKS_EVENT_MAX_WAIT_MS);
    }
  }, [runSilentRefreshNow]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTasksEventTimer();
      tasksEventDirtyRef.current = false;
      inFlightLoadSeqsRef.current.clear();
    };
  }, [clearTasksEventTimer]);

  useEffect(() => {
    if (prevTargetKeyRef.current !== activeTargetKey) {
      prevTargetKeyRef.current = activeTargetKey;
      prevHasThreadContextRef.current = hasThreadContext;
      pendingFocusTaskIdRef.current = focusedTaskId?.trim() || null;
      clearTasksEventTimer();
      tasksEventDirtyRef.current = false;
      inFlightLoadSeqsRef.current.clear();
      loadSeqRef.current += 1;
      detailSeqRef.current += 1;
      detailEpochRef.current += 1;
      detailLatestSeqByTaskRef.current.clear();
      attachCandidatesSeqRef.current += 1;
      lingeringSeqRef.current += 1;
      mutationEpochRef.current += 1;
      loadedPageCountRef.current = 1;
      setDirection(focusedTasksDirection ?? "received");
      setThreadScopeMode(hasThreadContext ? "thread" : "all");
      setFilter("active");
      setSearchDraft("");
      setSearchQuery("");
      setTasks([]);
      setNextCursor(null);
      setLoadingMore(false);
      setLegacyUnlinkedDelegations([]);
      setCounts(EMPTY_COUNTS);
      setThreadCountsCache({});
      setHasLoadedOnce(false);
      setLoadedQueryKey("");
      setConfirmForceDispatchId(null);
      setHighlightedTaskId(null);
      setOpenMenuTaskId(null);
      setCollapsedGroupIds({});
      setLegacyGroupExpanded(false);
      setExpandedTaskId(null);
      setSelectedTaskId(null);
      setTechDetailsExpandedByTaskId({});
      setHistoryExpandedByTaskId({});
      setTaskDetailById({});
      setTaskCanEditById({});
      setDetailLoadingTaskId(null);
      setDetailErrorByTaskId({});
      setProgressNoteDraftByTaskId({});
      setSubmittingNoteTaskId(null);
      setTogglingCriterionKey(null);
      setNoteComposingTaskId(null);
      setAttachModalTask(null);
      setAttachRootTargetId("");
      setAttachingTaskId(null);
      setRootCandidates([]);
      setLingeringNotice(null);
      setArchivingLingering(false);
      setMutatingTaskId(null);
      setLoadError(null);
      setEditorOpen(false);
      setEditingTask(null);
    }
  }, [activeTargetKey, focusedTaskId, focusedTasksDirection, hasThreadContext]);

  useEffect(() => {
    if (prevHasThreadContextRef.current === hasThreadContext) {
      return;
    }
    prevHasThreadContextRef.current = hasThreadContext;
    if (!hasThreadContext) {
      setThreadScopeMode("all");
      return;
    }
    if (!pendingFocusTaskIdRef.current) {
      setThreadScopeMode("thread");
    }
  }, [hasThreadContext]);

  const resolveOwnerBotName = useCallback(
    (task: BotTaskRecord): string =>
      task.ownerBotName?.trim() ||
      botSummaryById.get(task.ownerBotId)?.bot.name?.trim() ||
      getCachedBotName(hostEntry.hostId, task.ownerBotId) ||
      task.ownerBotId,
    [botSummaryById, hostEntry.hostId],
  );

  const resolveTaskCanEdit = useCallback(
    (task: BotTaskRecord): boolean => {
      if (!canEdit) return false;
      const detailCanEdit = taskCanEditById[task.taskId];
      if (bot) {
        return detailCanEdit === undefined ? true : detailCanEdit;
      }
      const ownerSummary = botSummaryById.get(task.ownerBotId);
      if (ownerSummary) {
        if (!ownerSummary.canEdit) return false;
        return detailCanEdit === undefined ? true : detailCanEdit;
      }
      return detailCanEdit === true;
    },
    [bot, botSummaryById, canEdit, taskCanEditById],
  );

  const createTargetBot: BotDefinition | null = bot ?? firstEditableBotSummary?.bot ?? null;
  const canCreateNewTask = Boolean(
    canEdit &&
    hostEntry.createBotTask &&
    createTargetBot &&
    (bot ? true : firstEditableBotSummary?.canEdit),
  );
  const editorTargetBot: BotDefinition | null = useMemo(() => {
    if (!editingTask) return createTargetBot;
    return (
      botSummaryById.get(editingTask.ownerBotId)?.bot ??
      (bot && bot.id === editingTask.ownerBotId ? bot : null) ??
      bot ??
      firstEditableBotSummary?.bot ??
      null
    );
  }, [bot, botSummaryById, createTargetBot, editingTask, firstEditableBotSummary]);

  useEffect(() => {
    if (!focusedTasksDirection) return;
    setDirection(focusedTasksDirection);
    setOpenMenuTaskId(null);
    setExpandedTaskId(null);
    setSelectedTaskId(null);
    onFocusTasksDirectionConsumed?.();
  }, [focusedTasksDirection, onFocusTasksDirectionConsumed]);

  useEffect(() => {
    if (isComposing) return;
    const timer = setTimeout(() => {
      setSearchQuery(searchDraft.trim());
    }, 180);
    return () => clearTimeout(timer);
  }, [isComposing, searchDraft]);

  const threadSummaryById = useMemo(() => {
    const map = new Map<string, BotThreadSummary>();
    effectiveThreads.forEach((thr) => {
      map.set(thr.threadId, thr);
    });
    archivedThreads.forEach((thr) => {
      if (!map.has(thr.threadId)) {
        map.set(thr.threadId, thr);
      }
    });
    availableBots.forEach((summary) => {
      summary.threads.forEach((thr) => {
        if (!map.has(thr.threadId)) {
          map.set(thr.threadId, thr);
        }
      });
    });
    sharedBotSummaries.forEach((summary) => {
      if (summary.hostId !== hostEntry.hostId) return;
      summary.threads.forEach((thr) => {
        if (!map.has(thr.threadId)) {
          map.set(thr.threadId, thr);
        }
      });
    });
    return map;
  }, [archivedThreads, availableBots, effectiveThreads, hostEntry.hostId, sharedBotSummaries]);

  const buildListFilterParams = useCallback((): Partial<
    Parameters<NonNullable<TeamCollabHostEntry["listBotTasks"]>>[0]
  > => {
    if (filter === "drift") {
      return {
        driftStates: ["needs_review", "pending_confirm"],
        includeWaitingPermission: true,
        includeClosed: false,
      };
    }
    if (filter === "closed") {
      return { statuses: ["done", "cancelled"], includeClosed: true };
    }
    return { includeClosed: false };
  }, [filter]);

  const loadTasks = useCallback(
    async (options?: { silent?: boolean }) => {
      const seq = ++loadSeqRef.current;
      const capturedTargetKey = activeTargetKey;
      const capturedQueryKey = `${capturedTargetKey}:${direction}:${filter}:${searchQuery}`;
      if (!hostEntry.listBotTasks) {
        if (
          mountedRef.current &&
          seq === loadSeqRef.current &&
          activeTargetRef.current === capturedTargetKey
        ) {
          setTasks([]);
          setLegacyUnlinkedDelegations([]);
          setCounts(EMPTY_COUNTS);
          setNextCursor(null);
          setLoadingMore(false);
          setLoadError(null);
          setLoadedQueryKey(capturedQueryKey);
          setLoading(false);
        }
        return;
      }
      const listBotTasksFn = hostEntry.listBotTasks;
      const isNewQuery = loadedQueryKeyRef.current !== capturedQueryKey;
      if (!options?.silent) {
        setLoading(true);
        if (isNewQuery) {
          loadedPageCountRef.current = 1;
          setNextCursor(null);
          setLoadingMore(false);
        }
      }
      const targetPages =
        options?.silent && !isNewQuery
          ? Math.max(1, Math.min(MAX_AUTO_PAGINATED_PAGES, loadedPageCountRef.current))
          : 1;
      try {
        inFlightLoadSeqsRef.current.add(seq);
        tasksEventDirtyRef.current = false;
        const filterParams = buildListFilterParams();
        const baseRequest = {
          actorMemberId: actorMemberId ?? undefined,
          ...(activeBotId ? { botId: activeBotId } : {}),
          direction,
          ...filterParams,
          ...(searchQuery ? { search: searchQuery } : {}),
          limit: TASKS_PAGE_LIMIT,
        };
        const seenCursors = new Set<string>();
        const seenTaskIds = new Set<string>();
        const accumulatedTasks: BotTaskRecord[] = [];
        let firstPageRes: Awaited<
          ReturnType<NonNullable<TeamCollabHostEntry["listBotTasks"]>>
        > | null = null;

        const fetchPage = async (
          cursor: string | null,
          pageIndex: number,
        ): Promise<{ nextCursor: string | null; pagesLoaded: number }> => {
          const res = await listBotTasksFn({
            ...baseRequest,
            ...(cursor ? { cursor } : {}),
          });
          if (
            !mountedRef.current ||
            seq !== loadSeqRef.current ||
            activeTargetRef.current !== capturedTargetKey
          ) {
            return { nextCursor: null, pagesLoaded: pageIndex };
          }
          if (!firstPageRes) {
            firstPageRes = res;
          }
          res.tasks.forEach((item) => {
            if (!seenTaskIds.has(item.taskId)) {
              seenTaskIds.add(item.taskId);
              accumulatedTasks.push(item);
            }
          });
          const next = res.nextCursor?.trim() || null;
          const focusId = pendingFocusTaskIdRef.current;
          const needsFocusPage = Boolean(focusId && !seenTaskIds.has(focusId));
          const needsPollPage = pageIndex < targetPages;
          if (
            next &&
            !seenCursors.has(next) &&
            pageIndex < MAX_AUTO_PAGINATED_PAGES &&
            (needsFocusPage || needsPollPage)
          ) {
            seenCursors.add(next);
            return fetchPage(next, pageIndex + 1);
          }
          return { nextCursor: next, pagesLoaded: pageIndex };
        };

        const paged = await fetchPage(null, 1);
        if (
          !mountedRef.current ||
          seq !== loadSeqRef.current ||
          activeTargetRef.current !== capturedTargetKey ||
          !firstPageRes
        ) {
          return;
        }
        const resolvedFirst: Awaited<ReturnType<NonNullable<TeamCollabHostEntry["listBotTasks"]>>> =
          firstPageRes;
        loadedPageCountRef.current = paged.pagesLoaded;
        setTasks(accumulatedTasks);
        setCounts(resolvedFirst.counts);
        setLegacyUnlinkedDelegations(resolvedFirst.legacyUnlinkedDelegations ?? []);
        setNextCursor(paged.nextCursor);
        setLoadingMore(false);
        setLoadError(null);
        setHasLoadedOnce(true);
        setLoadedQueryKey(capturedQueryKey);
        const receivedActiveCount =
          resolvedFirst.counts.receivedActive ?? resolvedFirst.counts.active;
        onActiveTaskCountChangeRef.current?.(receivedActiveCount);
      } catch (err) {
        if (
          !mountedRef.current ||
          seq !== loadSeqRef.current ||
          activeTargetRef.current !== capturedTargetKey
        ) {
          return;
        }
        setHasLoadedOnce(true);
        setLoadError(
          err instanceof Error && err.message.trim()
            ? err.message
            : tRef.current("bots.tasksLoadErrorFallback"),
        );
      } finally {
        inFlightLoadSeqsRef.current.delete(seq);
        if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
          if (seq === loadSeqRef.current) {
            setLoading(false);
          }
          if (tasksEventDirtyRef.current && inFlightLoadSeqsRef.current.size === 0) {
            tasksEventDirtyRef.current = false;
            void loadTasksRef.current({ silent: true });
          }
        }
      }
    },
    [
      activeBotId,
      activeTargetKey,
      actorMemberId,
      buildListFilterParams,
      direction,
      filter,
      hostEntry,
      searchQuery,
    ],
  );
  loadTasksRef.current = loadTasks;

  const loadMoreTasks = useCallback(async () => {
    if (!hostEntry.listBotTasks || !nextCursor || loading || loadingMore) {
      return;
    }
    const seq = loadSeqRef.current;
    const capturedTargetKey = activeTargetKey;
    const capturedQueryKey = currentQueryKey;
    const cursorToFetch = nextCursor;
    setLoadingMore(true);
    try {
      const res = await hostEntry.listBotTasks({
        actorMemberId: actorMemberId ?? undefined,
        ...(activeBotId ? { botId: activeBotId } : {}),
        direction,
        ...buildListFilterParams(),
        ...(searchQuery ? { search: searchQuery } : {}),
        limit: TASKS_PAGE_LIMIT,
        cursor: cursorToFetch,
      });
      if (
        !mountedRef.current ||
        seq !== loadSeqRef.current ||
        activeTargetRef.current !== capturedTargetKey ||
        currentQueryKeyRef.current !== capturedQueryKey
      ) {
        return;
      }
      setTasks((prev) => {
        const seen = new Set(prev.map((item) => item.taskId));
        const additions = res.tasks.filter((item) => !seen.has(item.taskId));
        return additions.length > 0 ? [...prev, ...additions] : prev;
      });
      const next = res.nextCursor?.trim() || null;
      setNextCursor(next && next !== cursorToFetch ? next : null);
      loadedPageCountRef.current += 1;
    } catch (err) {
      if (
        mountedRef.current &&
        seq === loadSeqRef.current &&
        activeTargetRef.current === capturedTargetKey
      ) {
        toast.error(
          err instanceof Error && err.message.trim()
            ? err.message
            : tRef.current("bots.tasksLoadErrorFallback"),
        );
      }
    } finally {
      if (
        mountedRef.current &&
        seq === loadSeqRef.current &&
        activeTargetRef.current === capturedTargetKey
      ) {
        setLoadingMore(false);
      }
    }
  }, [
    activeBotId,
    activeTargetKey,
    actorMemberId,
    buildListFilterParams,
    currentQueryKey,
    direction,
    hostEntry,
    loading,
    loadingMore,
    nextCursor,
    searchQuery,
    toast,
  ]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  useEffect(
    () =>
      subscribeBotTasksChanged(() => {
        if (selfNotifyRef.current) return;
        scheduleSilentRefresh();
      }),
    [scheduleSilentRefresh],
  );

  useEffect(() => {
    const pollIfVisible = () => {
      if (isWebDocumentHidden()) return;
      runSilentRefreshNow();
    };
    const timer = setInterval(pollIfVisible, POLL_INTERVAL_MS);
    const unsubscribeVisibility = subscribeWebVisibilityChange(pollIfVisible);
    return () => {
      clearInterval(timer);
      unsubscribeVisibility();
    };
  }, [runSilentRefreshNow]);

  const loadTaskDetail = useCallback(
    async (taskId: string, options?: { force?: boolean }) => {
      if (!hostEntry.getBotTask) return;
      if (!options?.force && taskDetailByIdRef.current[taskId]) return;
      const capturedTargetKey = activeTargetKey;
      const capturedEpoch = detailEpochRef.current;
      const seq = ++detailSeqRef.current;
      detailLatestSeqByTaskRef.current.set(taskId, seq);
      setDetailLoadingTaskId(taskId);
      setDetailErrorByTaskId((prev) => {
        if (!(taskId in prev)) return prev;
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
      try {
        const res = await hostEntry.getBotTask({
          actorMemberId: actorMemberId ?? undefined,
          taskId,
        });
        if (
          !mountedRef.current ||
          activeTargetRef.current !== capturedTargetKey ||
          capturedEpoch !== detailEpochRef.current ||
          detailLatestSeqByTaskRef.current.get(taskId) !== seq
        ) {
          return;
        }
        if (res.found && res.detail) {
          const ownerSummary = botSummaryById.get(res.detail.task.ownerBotId);
          let fallbackCanEdit = false;
          if (bot) {
            fallbackCanEdit = canEdit;
          } else if (ownerSummary) {
            fallbackCanEdit = Boolean(canEdit && ownerSummary.canEdit);
          }
          setTaskDetailById((prev) => ({ ...prev, [taskId]: res.detail! }));
          setTaskCanEditById((prev) => ({
            ...prev,
            [taskId]: typeof res.canEdit === "boolean" ? res.canEdit : fallbackCanEdit,
          }));
        } else {
          setDetailErrorByTaskId((prev) => ({
            ...prev,
            [taskId]: tRef.current("bots.tasksDetailLoadFailed"),
          }));
        }
      } catch (error) {
        if (
          !mountedRef.current ||
          activeTargetRef.current !== capturedTargetKey ||
          capturedEpoch !== detailEpochRef.current ||
          detailLatestSeqByTaskRef.current.get(taskId) !== seq
        ) {
          return;
        }
        setDetailErrorByTaskId((prev) => ({
          ...prev,
          [taskId]:
            error instanceof Error ? error.message : tRef.current("bots.tasksDetailLoadFailed"),
        }));
      } finally {
        if (
          mountedRef.current &&
          activeTargetRef.current === capturedTargetKey &&
          capturedEpoch === detailEpochRef.current &&
          detailLatestSeqByTaskRef.current.get(taskId) === seq
        ) {
          setDetailLoadingTaskId((prev) => (prev === taskId ? null : prev));
        }
      }
    },
    [activeTargetKey, actorMemberId, bot, botSummaryById, canEdit, hostEntry],
  );

  const threadScopedTasks = useMemo(
    () => (cleanSourceThreadId ? filterBotTasksForThread(tasks, cleanSourceThreadId) : tasks),
    [cleanSourceThreadId, tasks],
  );
  const threadScopedTaskIdSet = useMemo(
    () => new Set(threadScopedTasks.map((item) => item.taskId)),
    [threadScopedTasks],
  );
  const isThreadFiltered = hasThreadContext && threadScopeMode === "thread";
  const visibleTasks = isThreadFiltered ? threadScopedTasks : tasks;
  const visibleLegacyDelegations = useMemo(
    () =>
      isThreadFiltered && cleanSourceThreadId
        ? filterLegacyDelegationsForThread(legacyUnlinkedDelegations, cleanSourceThreadId)
        : legacyUnlinkedDelegations,
    [cleanSourceThreadId, isThreadFiltered, legacyUnlinkedDelegations],
  );
  const threadScopeCacheKey = cleanSourceThreadId
    ? `${activeTargetKey}:${direction}:${cleanSourceThreadId}:${searchQuery}`
    : "";

  const botUrgentReviewCount = counts.driftAlert + (counts.waitingPermission ?? 0);
  const botTotalReviewCount = botUrgentReviewCount + (counts.pendingConfirm ?? 0);
  const botReceivedActiveCount = counts.receivedActive ?? counts.active;
  const botOutboundActiveCount = counts.outboundActive ?? 0;
  const botDirectionActiveCount =
    direction === "outbound" ? botOutboundActiveCount : botReceivedActiveCount;

  useEffect(() => {
    if (!hasLoadedOnce || loading || loadedQueryKey !== currentQueryKey || !threadScopeCacheKey) {
      return;
    }
    if (filter === "active") {
      const nextEntry: CachedThreadTaskCounts = {
        active: Math.min(threadScopedTasks.length, botDirectionActiveCount),
        urgentReview: Math.min(
          threadScopedTasks.filter(isTaskUrgentReview).length,
          botUrgentReviewCount,
        ),
        totalReview: Math.min(
          threadScopedTasks.filter(isTaskAnyReview).length,
          botTotalReviewCount,
        ),
      };
      setThreadCountsCache((prev) => {
        const cur = prev[threadScopeCacheKey];
        if (
          cur &&
          cur.active === nextEntry.active &&
          cur.urgentReview === nextEntry.urgentReview &&
          cur.totalReview === nextEntry.totalReview
        ) {
          return prev;
        }
        return { ...prev, [threadScopeCacheKey]: nextEntry };
      });
    } else if (filter === "drift") {
      const nextUrgent = Math.min(
        threadScopedTasks.filter(isTaskUrgentReview).length,
        botUrgentReviewCount,
      );
      const nextTotalReview = Math.min(threadScopedTasks.length, botTotalReviewCount);
      setThreadCountsCache((prev) => {
        const cur = prev[threadScopeCacheKey];
        const nextActive = Math.min(
          Math.max(cur?.active ?? 0, nextTotalReview),
          botDirectionActiveCount,
        );
        if (
          cur &&
          cur.active === nextActive &&
          cur.urgentReview === nextUrgent &&
          cur.totalReview === nextTotalReview
        ) {
          return prev;
        }
        return {
          ...prev,
          [threadScopeCacheKey]: {
            active: nextActive,
            urgentReview: nextUrgent,
            totalReview: nextTotalReview,
          },
        };
      });
    }
  }, [
    botDirectionActiveCount,
    botTotalReviewCount,
    botUrgentReviewCount,
    currentQueryKey,
    filter,
    hasLoadedOnce,
    loadedQueryKey,
    loading,
    threadScopeCacheKey,
    threadScopedTasks,
  ]);

  useEffect(() => {
    setOpenMenuTaskId(null);
    if (!isThreadFiltered) return;
    if (
      expandedTaskId &&
      expandedTaskId !== pendingFocusTaskIdRef.current &&
      !threadScopedTaskIdSet.has(expandedTaskId)
    ) {
      setExpandedTaskId(null);
    }
    if (
      selectedTaskId &&
      selectedTaskId !== pendingFocusTaskIdRef.current &&
      !threadScopedTaskIdSet.has(selectedTaskId)
    ) {
      setSelectedTaskId(null);
    }
  }, [
    cleanSourceThreadId,
    expandedTaskId,
    isThreadFiltered,
    selectedTaskId,
    threadScopedTaskIdSet,
  ]);

  const receivedGroups = useMemo<ThreadTaskGroup[]>(() => {
    const grouped = new Map<string, ThreadTaskGroup>();
    const sortedVisible = [...visibleTasks].sort((a, b) =>
      compareBotTasksBySortMode(a, b, sortMode),
    );
    sortedVisible.forEach((task) => {
      const preferred = resolvePreferredThreadForTask(
        task,
        effectiveThreads,
        archivedThreads,
        threadSummaryById,
      );
      const groupKey = preferred?.threadId ?? UNLINKED_THREAD_GROUP_KEY;
      let existing = grouped.get(groupKey);
      if (!existing) {
        const liveThr =
          groupKey !== UNLINKED_THREAD_GROUP_KEY ? (threadSummaryById.get(groupKey) ?? null) : null;
        existing = {
          key: groupKey,
          threadId: preferred?.threadId ?? null,
          threadBotId: preferred?.botId ?? liveThr?.botId ?? null,
          title: preferred?.brief?.title ?? liveThr?.title ?? t("bots.tasksUngroupedThreadTitle"),
          primaryThread: preferred?.brief ?? null,
          liveStatus: liveThr?.liveStatus ?? null,
          triggerSource: "user",
          tasks: [],
        };
        grouped.set(groupKey, existing);
      }
      existing.tasks.push(task);
    });
    const out = Array.from(grouped.values());
    out.forEach((group) => {
      group.tasks.sort((a, b) => compareBotTasksBySortMode(a, b, sortMode));
      group.triggerSource = deriveTriggerSource(group.primaryThread, group.tasks);
    });
    out.sort((a, b) => {
      const aTop = a.tasks[0];
      const bTop = b.tasks[0];
      if (!aTop && !bTop) return 0;
      if (!aTop) return 1;
      if (!bTop) return -1;
      return compareBotTasksBySortMode(aTop, bTop, sortMode);
    });
    return out;
  }, [archivedThreads, effectiveThreads, sortMode, t, threadSummaryById, visibleTasks]);

  const outboundPartitions = useMemo<{
    rootGroups: RootTaskGroup[];
    unattachedLegacy: BotTaskRecord[];
  }>(() => {
    const unattachedLegacy: BotTaskRecord[] = [];
    const byRoot = new Map<string, RootTaskGroup>();
    const sortedVisible = [...visibleTasks].sort((a, b) =>
      compareBotTasksBySortMode(a, b, sortMode),
    );
    sortedVisible.forEach((task) => {
      if (task.outboundGroupKind === "unattached_legacy") {
        unattachedLegacy.push(task);
        return;
      }
      const rootId = task.rootTaskId;
      let group = byRoot.get(rootId);
      if (!group) {
        group = {
          rootTaskId: rootId,
          title: task.rootTaskTitle ?? t("bots.tasksRootGroupFallbackTitle"),
          tasks: [],
        };
        byRoot.set(rootId, group);
      }
      if (task.taskId === rootId && task.title) {
        group.title = task.title;
      } else if (task.rootTaskTitle) {
        group.title = task.rootTaskTitle;
      }
      group.tasks.push(task);
    });
    const rootGroups = Array.from(byRoot.values());
    rootGroups.forEach((group) => {
      group.tasks.sort((a, b) => compareBotTasksBySortMode(a, b, sortMode));
      if (group.title === t("bots.tasksRootGroupFallbackTitle") && group.tasks.length > 0) {
        group.title = group.tasks[0]!.rootTaskTitle ?? group.tasks[0]!.title;
      }
    });
    rootGroups.sort((a, b) => {
      const aTop = a.tasks[0];
      const bTop = b.tasks[0];
      if (!aTop && !bTop) return 0;
      if (!aTop) return 1;
      if (!bTop) return -1;
      return compareBotTasksBySortMode(aTop, bTop, sortMode);
    });
    return { rootGroups, unattachedLegacy };
  }, [sortMode, t, visibleTasks]);

  useEffect(() => {
    if (focusedTaskId) {
      pendingFocusTaskIdRef.current = focusedTaskId.trim() || null;
      setHighlightedTaskId(focusedTaskId);
      if (layoutMode !== "drawer") {
        setSelectedTaskId(focusedTaskId);
        void loadTaskDetail(focusedTaskId, { force: true });
      }
      onFocusTaskConsumed?.();
    }
    const targetTaskId = pendingFocusTaskIdRef.current;
    if (!targetTaskId) return;
    const hit = tasks.find((item) => item.taskId === targetTaskId);
    if (hit) {
      if (
        hasThreadContext &&
        threadScopeMode === "thread" &&
        !threadScopedTaskIdSet.has(hit.taskId)
      ) {
        setThreadScopeMode("all");
      }
      if (hit.outboundGroupKind === "unattached_legacy") {
        setLegacyGroupExpanded(true);
      }
      const preferred = resolvePreferredThreadForTask(
        hit,
        effectiveThreads,
        archivedThreads,
        threadSummaryById,
      );
      const threadGroupKey = preferred?.threadId ?? UNLINKED_THREAD_GROUP_KEY;
      setCollapsedGroupIds((prev) => {
        if (!prev[threadGroupKey] && !prev[`root:${hit.rootTaskId}`]) return prev;
        const next = { ...prev };
        delete next[threadGroupKey];
        delete next[`root:${hit.rootTaskId}`];
        return next;
      });
      pendingFocusTaskIdRef.current = null;
      return;
    }
    if (hasLoadedOnce && !loading) {
      pendingFocusTaskIdRef.current = null;
    }
  }, [
    archivedThreads,
    effectiveThreads,
    focusedTaskId,
    hasLoadedOnce,
    hasThreadContext,
    layoutMode,
    loadTaskDetail,
    loading,
    onFocusTaskConsumed,
    tasks,
    threadScopeMode,
    threadScopedTaskIdSet,
  ]);

  useEffect(() => {
    if (layoutMode !== "split" || (loading && visibleTasks.length === 0)) {
      return;
    }
    if (visibleTasks.length === 0) {
      if (selectedTaskId !== null) {
        setSelectedTaskId(null);
      }
      return;
    }
    if (selectedTaskId && visibleTasks.some((item) => item.taskId === selectedTaskId)) {
      return;
    }
    const nextId =
      highlightedTaskId && visibleTasks.some((item) => item.taskId === highlightedTaskId)
        ? highlightedTaskId
        : visibleTasks[0]!.taskId;
    setSelectedTaskId(nextId);
    void loadTaskDetail(nextId);
  }, [highlightedTaskId, layoutMode, loadTaskDetail, loading, selectedTaskId, visibleTasks]);

  const emitChanged = useCallback(() => {
    selfNotifyRef.current = true;
    try {
      notifyBotTasksChanged();
    } finally {
      selfNotifyRef.current = false;
    }
    onTasksChanged?.();
  }, [onTasksChanged]);

  const runTaskStatusUpdate = async (
    task: BotTaskRecord,
    nextStatus: "done" | "blocked" | "cancelled" | "pending",
  ) => {
    if (!resolveTaskCanEdit(task) || !actorMemberId || !hostEntry.updateBotTask || mutatingTaskId) {
      return;
    }
    const seq = ++lingeringSeqRef.current;
    const capturedTargetKey = activeTargetKey;
    const isCurrent = () =>
      mountedRef.current &&
      seq === lingeringSeqRef.current &&
      activeTargetRef.current === capturedTargetKey;
    setMutatingTaskId(task.taskId);
    try {
      const res = await hostEntry.updateBotTask({
        actorMemberId,
        taskId: task.taskId,
        status: nextStatus,
      });
      if (!isCurrent()) {
        return;
      }
      if (res.lingeringAgents && res.lingeringAgents.length > 0) {
        setLingeringNotice({
          taskId: res.task.taskId,
          taskTitle: res.task.title,
          canEdit: resolveTaskCanEdit(task),
          agents: res.lingeringAgents,
        });
        toast.show(t("bots.tasksToastSavedWithLingering", { count: res.lingeringAgents.length }), {
          variant: "warning",
        });
      } else {
        toast.show(t("bots.tasksToastSaved"), { variant: "success" });
      }
      emitChanged();
      await loadTasks({ silent: true });
      if (expandedTaskId === task.taskId || selectedTaskId === task.taskId) {
        void loadTaskDetail(task.taskId, { force: true });
      }
    } catch (error) {
      if (isCurrent()) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
        setMutatingTaskId(null);
      }
    }
  };

  const runDispatchNow = async (task: BotTaskRecord, ignoreDependencies: boolean) => {
    if (
      !resolveTaskCanEdit(task) ||
      !actorMemberId ||
      !hostEntry.dispatchBotTask ||
      mutatingTaskId
    ) {
      return;
    }
    if (!ignoreDependencies && task.unmetDependencies.length > 0) {
      setConfirmForceDispatchId(task.taskId);
      return;
    }
    setConfirmForceDispatchId(null);
    const capturedTargetKey = activeTargetKey;
    setMutatingTaskId(task.taskId);
    try {
      const res = await hostEntry.dispatchBotTask({
        actorMemberId,
        taskId: task.taskId,
        ...(sourceThreadId && bot && task.ownerBotId === bot.id
          ? { threadId: sourceThreadId }
          : {}),
        ignoreDependencies,
      });
      if (!mountedRef.current || activeTargetRef.current !== capturedTargetKey) return;
      toast.show(t("bots.tasksToastDispatched"), { variant: "success" });
      emitChanged();
      await loadTasks({ silent: true });
      if (res.threadId && onSwitchToThread && bot && task.ownerBotId === bot.id) {
        onSwitchToThread(res.threadId);
      }
    } catch (error) {
      if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
        setMutatingTaskId(null);
      }
    }
  };

  const handleToggleCriterion = async (
    task: BotTaskRecord,
    criteria: readonly BotTaskAcceptanceCriterion[],
    criterionId: string,
    nextDone: boolean,
  ) => {
    if (
      !resolveTaskCanEdit(task) ||
      !actorMemberId ||
      !hostEntry.updateBotTask ||
      togglingCriterionKey
    ) {
      return;
    }
    const key = `${task.taskId}:${criterionId}`;
    const capturedTargetKey = activeTargetKey;
    const capturedEpoch = mutationEpochRef.current;
    setTogglingCriterionKey(key);
    try {
      const patch = buildCriteriaPatch(criteria, criterionId, nextDone);
      await hostEntry.updateBotTask({
        actorMemberId,
        taskId: task.taskId,
        acceptanceCriteria: patch,
      });
      if (
        !mountedRef.current ||
        activeTargetRef.current !== capturedTargetKey ||
        mutationEpochRef.current !== capturedEpoch
      ) {
        return;
      }
      emitChanged();
      await Promise.all([
        loadTasks({ silent: true }),
        loadTaskDetail(task.taskId, { force: true }),
      ]);
    } catch (error) {
      if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
        setTogglingCriterionKey((prev) => (prev === key ? null : prev));
      }
    }
  };

  const handleSubmitProgressNote = async (task: BotTaskRecord) => {
    if (
      !resolveTaskCanEdit(task) ||
      !actorMemberId ||
      !hostEntry.updateBotTask ||
      submittingNoteTaskId
    ) {
      return;
    }
    const draft = (progressNoteDraftByTaskId[task.taskId] ?? "").trim();
    if (!draft) return;
    const capturedTargetKey = activeTargetKey;
    const capturedEpoch = mutationEpochRef.current;
    setSubmittingNoteTaskId(task.taskId);
    try {
      await hostEntry.updateBotTask({
        actorMemberId,
        taskId: task.taskId,
        progressNote: draft,
      });
      if (
        !mountedRef.current ||
        activeTargetRef.current !== capturedTargetKey ||
        mutationEpochRef.current !== capturedEpoch
      ) {
        return;
      }
      setProgressNoteDraftByTaskId((prev) => ({ ...prev, [task.taskId]: "" }));
      toast.show(t("bots.tasksProgressNoteSavedToast"), { variant: "success" });
      emitChanged();
      await Promise.all([
        loadTasks({ silent: true }),
        loadTaskDetail(task.taskId, { force: true }),
      ]);
    } catch (error) {
      if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
        setSubmittingNoteTaskId((prev) => (prev === task.taskId ? null : prev));
      }
    }
  };

  const openAttachRootModal = useCallback(
    (task: BotTaskRecord) => {
      if (!resolveTaskCanEdit(task) || !actorMemberId || !hostEntry.updateBotTask) return;
      setAttachModalTask(task);
      setAttachRootTargetId("");
      const localCandidates = tasks.filter(
        (cand) =>
          cand.taskId !== task.taskId &&
          cand.parentTaskId === null &&
          cand.outboundGroupKind !== "unattached_legacy",
      );
      setRootCandidates(localCandidates);
      if (!hostEntry.listBotTasks) return;
      const seq = ++attachCandidatesSeqRef.current;
      const capturedTargetKey = activeTargetKey;
      const targetBotId = activeBotId ?? task.ownerBotId;
      void hostEntry
        .listBotTasks({
          actorMemberId,
          botId: targetBotId,
          direction: "received",
          includeClosed: false,
          limit: 50,
        })
        .then((res) => {
          if (
            !mountedRef.current ||
            activeTargetRef.current !== capturedTargetKey ||
            seq !== attachCandidatesSeqRef.current
          ) {
            return;
          }
          const byId = new Map<string, BotTaskRecord>();
          localCandidates.forEach((item) => {
            byId.set(item.taskId, item);
          });
          res.tasks.forEach((item) => {
            if (item.taskId !== task.taskId && item.parentTaskId === null) {
              byId.set(item.taskId, item);
            }
          });
          setRootCandidates(Array.from(byId.values()));
        })
        .catch(() => {
          // Keep local candidate fallback
        });
    },
    [activeBotId, activeTargetKey, actorMemberId, hostEntry, resolveTaskCanEdit, tasks],
  );

  const handleConfirmAttachRoot = async () => {
    if (
      !attachModalTask ||
      !resolveTaskCanEdit(attachModalTask) ||
      !actorMemberId ||
      !hostEntry.updateBotTask ||
      attachingTaskId
    ) {
      return;
    }
    const targetParentId = attachRootTargetId.trim();
    if (!targetParentId) return;
    const targetTaskId = attachModalTask.taskId;
    const capturedTargetKey = activeTargetKey;
    setAttachingTaskId(targetTaskId);
    try {
      await hostEntry.updateBotTask({
        actorMemberId,
        taskId: targetTaskId,
        parentTaskId: targetParentId,
      });
      if (!mountedRef.current || activeTargetRef.current !== capturedTargetKey) return;
      toast.show(t("bots.tasksAttachRootSuccessToast"), { variant: "success" });
      setAttachModalTask(null);
      setAttachRootTargetId("");
      emitChanged();
      await loadTasks({ silent: true });
    } catch (error) {
      if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (mountedRef.current && activeTargetRef.current === capturedTargetKey) {
        setAttachingTaskId(null);
      }
    }
  };

  const handleOpenTopologyGraph = useCallback(() => {
    if (hostEntry.openBotGraph) {
      hostEntry.openBotGraph({
        tab: "topology",
        ...(activeBotId ? { focusBotId: activeBotId } : {}),
        ...(actorMemberId ? { actorMemberId } : {}),
      });
    } else {
      openHostBotGraph({
        hostId: hostEntry.hostId,
        tab: "topology",
        ...(activeBotId ? { focusBotId: activeBotId } : {}),
        ...(actorMemberId ? { actorMemberId } : {}),
      });
    }
  }, [activeBotId, actorMemberId, hostEntry]);

  const canNavigateToThread = useCallback(
    (threadId: string | null | undefined, targetBotId?: string | null): boolean => {
      if (!threadId) return false;
      const resolvedBotId = targetBotId?.trim() || activeBotId || "";
      if (activeBotId && resolvedBotId === activeBotId && onSwitchToThread) {
        return true;
      }
      return Boolean(resolvedBotId && hostEntry.hostId);
    },
    [activeBotId, hostEntry.hostId, onSwitchToThread],
  );

  const openTaskThread = useCallback(
    (threadId: string, threadBotId?: string | null, threadBotName?: string | null) => {
      const resolvedBotId = threadBotId?.trim() || activeBotId || "";
      if (activeBotId && resolvedBotId === activeBotId && onSwitchToThread) {
        onSwitchToThread(threadId);
        return;
      }
      if (resolvedBotId && hostEntry.hostId) {
        const resolvedBotName =
          threadBotName?.trim() ||
          botSummaryById.get(resolvedBotId)?.bot.name?.trim() ||
          getCachedBotName(hostEntry.hostId, resolvedBotId) ||
          undefined;
        openHostBotWorkbench({
          hostId: hostEntry.hostId,
          botId: resolvedBotId,
          ...(resolvedBotName ? { botName: resolvedBotName } : {}),
          threadId,
          actorMemberId: actorMemberId ?? undefined,
        });
      }
    },
    [activeBotId, actorMemberId, botSummaryById, hostEntry.hostId, onSwitchToThread],
  );

  const openOwnerBotWorkbench = useCallback(
    (task: BotTaskRecord) => {
      const resolvedHostId = hostEntry.hostId?.trim();
      if (!resolvedHostId || !task.ownerBotId.trim()) return;
      const resolvedBotName = resolveOwnerBotName(task);
      openHostBotWorkbench({
        hostId: resolvedHostId,
        botId: task.ownerBotId.trim(),
        ...(resolvedBotName ? { botName: resolvedBotName } : {}),
        ...(actorMemberId ? { actorMemberId } : {}),
      });
    },
    [actorMemberId, hostEntry.hostId, resolveOwnerBotName],
  );

  const handleJumpToBotTask = useCallback(
    (
      targetBotId: string,
      targetTaskId: string,
      targetDirection: BotTasksDirection,
      targetBotName?: string | null,
    ) => {
      const resolvedHostId = hostEntry.hostId?.trim();
      if (!resolvedHostId || !targetBotId.trim() || !targetTaskId.trim()) return;
      const cleanBotId = targetBotId.trim();
      const resolvedBotName =
        targetBotName?.trim() ||
        botSummaryById.get(cleanBotId)?.bot.name?.trim() ||
        getCachedBotName(resolvedHostId, cleanBotId) ||
        undefined;
      openHostBotWorkbench({
        hostId: resolvedHostId,
        botId: cleanBotId,
        ...(resolvedBotName ? { botName: resolvedBotName } : {}),
        inspectorTab: "tasks",
        tasksDirection: targetDirection,
        focusTaskId: targetTaskId.trim(),
        actorMemberId: actorMemberId ?? undefined,
      });
    },
    [actorMemberId, botSummaryById, hostEntry.hostId],
  );

  const handleOpenTaskFlow = useCallback(
    (task: BotTaskRecord) => {
      if (hostEntry.openBotGraph) {
        hostEntry.openBotGraph({
          tab: "task_flow",
          rootTaskId: task.rootTaskId,
          taskId: task.taskId,
          ...(actorMemberId ? { actorMemberId } : {}),
        });
      } else {
        openHostBotGraph({
          hostId: hostEntry.hostId,
          tab: "task_flow",
          rootTaskId: task.rootTaskId,
          taskId: task.taskId,
          ...(actorMemberId ? { actorMemberId } : {}),
        });
      }
    },
    [actorMemberId, hostEntry],
  );

  const handleOpenRootFlow = useCallback(
    (rootTaskId: string) => {
      if (hostEntry.openBotGraph) {
        hostEntry.openBotGraph({
          tab: "task_flow",
          rootTaskId,
          ...(actorMemberId ? { actorMemberId } : {}),
        });
      } else {
        openHostBotGraph({
          hostId: hostEntry.hostId,
          tab: "task_flow",
          rootTaskId,
          ...(actorMemberId ? { actorMemberId } : {}),
        });
      }
    },
    [actorMemberId, hostEntry],
  );

  const toggleGroupCollapsed = useCallback((groupKey: string) => {
    setCollapsedGroupIds((prev) => ({
      ...prev,
      [groupKey]: !prev[groupKey],
    }));
  }, []);

  const handleSelectOrToggleTask = useCallback(
    (taskId: string) => {
      if (layoutMode === "drawer") {
        if (expandedTaskId === taskId) {
          setExpandedTaskId(null);
          return;
        }
        setExpandedTaskId(taskId);
        void loadTaskDetail(taskId, { force: true });
        return;
      }
      setSelectedTaskId(taskId);
      setHighlightedTaskId(taskId);
      void loadTaskDetail(taskId, { force: true });
    },
    [expandedTaskId, layoutMode, loadTaskDetail],
  );

  const cachedThreadCounts = threadScopeCacheKey
    ? threadCountsCache[threadScopeCacheKey]
    : undefined;
  let threadActiveCount = Math.min(cachedThreadCounts?.active ?? 0, botDirectionActiveCount);
  let threadUrgentReviewCount = Math.min(
    cachedThreadCounts?.urgentReview ?? 0,
    botUrgentReviewCount,
  );
  let threadTotalReviewCount = Math.min(cachedThreadCounts?.totalReview ?? 0, botTotalReviewCount);
  if (isThreadFiltered && loadedQueryKey === currentQueryKey) {
    if (filter === "active") {
      threadActiveCount = Math.min(threadScopedTasks.length, botDirectionActiveCount);
      threadUrgentReviewCount = Math.min(
        threadScopedTasks.filter(isTaskUrgentReview).length,
        botUrgentReviewCount,
      );
      threadTotalReviewCount = Math.min(
        threadScopedTasks.filter(isTaskAnyReview).length,
        botTotalReviewCount,
      );
    } else if (filter === "drift") {
      threadUrgentReviewCount = Math.min(
        threadScopedTasks.filter(isTaskUrgentReview).length,
        botUrgentReviewCount,
      );
      threadTotalReviewCount = Math.min(threadScopedTasks.length, botTotalReviewCount);
      threadActiveCount = Math.min(
        Math.max(cachedThreadCounts?.active ?? 0, threadTotalReviewCount),
        botDirectionActiveCount,
      );
    }
  }

  const urgentReviewCount = isThreadFiltered ? threadUrgentReviewCount : botUrgentReviewCount;
  const totalReviewCount = isThreadFiltered ? threadTotalReviewCount : botTotalReviewCount;
  const currentDirectionActiveCount = isThreadFiltered
    ? threadActiveCount
    : botDirectionActiveCount;

  const filterChips = useMemo(
    () => [
      {
        id: "active" as const,
        label:
          currentDirectionActiveCount > 0
            ? `${t("bots.tasksFilterActive")} (${currentDirectionActiveCount})`
            : t("bots.tasksFilterActive"),
      },
      {
        id: "drift" as const,
        label:
          totalReviewCount > 0
            ? `${t("bots.tasksFilterDrift")} (${totalReviewCount})`
            : t("bots.tasksFilterDrift"),
      },
      { id: "closed" as const, label: t("bots.tasksFilterClosed") },
    ],
    [currentDirectionActiveCount, totalReviewCount, t],
  );

  const showSearchBox = visibleTasks.length > 5 || searchDraft.length > 0 || searchQuery.length > 0;
  const hasLegacyOutboundItems =
    outboundPartitions.unattachedLegacy.length > 0 || visibleLegacyDelegations.length > 0;

  const renderCompletedItemRow = (item: BotTaskCompletedItem) => {
    let iconName: "ArrowRightLeft" | "GitPullRequest" | "FileText" = "FileText";
    if (item.source === "delegation") {
      iconName = "ArrowRightLeft";
    } else if (item.kind === "pr") {
      iconName = "GitPullRequest";
    }
    return (
      <View
        key={item.id}
        style={[
          styles.completedItemRow,
          { backgroundColor: withColorAlpha(theme.colors.surface0, 0.68) },
        ]}
      >
        <Icon name={iconName} size={11} color={theme.colors.accent} />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} style={{ fontSize: 11, color: theme.colors.foreground }}>
            {item.label}
          </Text>
          {item.source !== "delegation" && item.ref && item.ref !== item.label ? (
            <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {item.ref}
            </Text>
          ) : null}
        </View>
        {item.isPriorAttempt ? (
          <View
            style={[
              styles.metaChip,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
            ]}
          >
            <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.statusWarning }}>
              {t("bots.tasksPriorDeliveryBadge")}
            </Text>
          </View>
        ) : null}
      </View>
    );
  };

  const renderDelegationRunList = (
    runs: readonly BotTaskDelegationRun[],
    labelKey: "bots.tasksDelegationInboundLabel" | "bots.tasksDelegationOutboundLabel",
    taskClosed = false,
  ) =>
    runs.map((run) => {
      const statusKey = getAnyBotOrTaskStatusLabelKey(run.status);
      const durText = formatDurationMs(run.durationMs);
      const isRawFailed = run.status === "failed" || run.status === "canceled";
      const isActiveFailed = !taskClosed && !run.superseded && isRawFailed;
      const canJumpBot = Boolean(hostEntry.hostId && run.botId && run.botId !== activeBotId);
      return (
        <View
          key={`${labelKey}:${run.delegationId}`}
          style={[
            styles.delegationRunCard,
            {
              backgroundColor: withColorAlpha(theme.colors.surface0, 0.68),
              ...(isActiveFailed
                ? { borderLeftWidth: 2, borderLeftColor: theme.colors.statusDanger }
                : {}),
            },
          ]}
        >
          <View style={styles.chipLineRow}>
            <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foreground }}>
              {`${t(labelKey)} · ${t("bots.tasksDelegationAttempt", { index: run.attemptIndex })}`}
            </Text>
            <View
              style={[
                styles.metaChip,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: isActiveFailed ? theme.colors.statusDanger : theme.colors.border,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 10,
                  color: isActiveFailed ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                }}
              >
                {statusKey ? t(statusKey) : run.status}
              </Text>
            </View>
            {run.superseded ? (
              <View
                style={[
                  styles.metaChip,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {t("bots.tasksHistorySupersededTag")}
                </Text>
              </View>
            ) : null}
            {run.verdict ? (
              <View
                style={[
                  styles.metaChip,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.accent },
                ]}
              >
                <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.accent }}>
                  {run.verdict}
                </Text>
              </View>
            ) : null}
            {durText ? (
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>{durText}</Text>
            ) : null}
            <Text
              style={{
                fontSize: 10,
                color: run.callbackDelivered
                  ? theme.colors.statusSuccess
                  : theme.colors.foregroundMuted,
              }}
            >
              {t(
                run.callbackDelivered
                  ? "bots.tasksDelegationCallbackDelivered"
                  : "bots.tasksDelegationCallbackPending",
              )}
            </Text>
          </View>
          {run.botName ? (
            <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {run.botName}
            </Text>
          ) : null}
          {isActiveFailed && run.failureReason ? (
            <Text numberOfLines={2} style={{ fontSize: 10, color: theme.colors.statusDanger }}>
              {t("bots.tasksFailureReasonPrefix", { reason: run.failureReason })}
            </Text>
          ) : null}
          {run.resultSummary &&
          !(
            isActiveFailed &&
            run.failureReason &&
            run.resultSummary.trim() === run.failureReason.trim()
          ) ? (
            <Text numberOfLines={2} style={{ fontSize: 11, color: theme.colors.foreground }}>
              {run.resultSummary}
            </Text>
          ) : null}
          {canJumpBot && run.taskId ? (
            <View style={styles.actionRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() => handleJumpToBotTask(run.botId, run.taskId!, "received")}
                style={[
                  styles.jumpBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="ArrowUpRight" size={10} color={theme.colors.accent} />
                <Text style={{ fontSize: 10, color: theme.colors.accent }}>
                  {t("bots.tasksJumpToTargetBot")}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      );
    });

  const renderTaskDetailSections = (task: BotTaskRecord) => {
    const taskCanEdit = resolveTaskCanEdit(task);
    const detail = taskDetailById[task.taskId];
    const detailTask = detail?.task ?? task;
    const detailLoading = detailLoadingTaskId === task.taskId;
    const detailError = detailErrorByTaskId[task.taskId];
    const progress = task.progress;
    const subtree = progress?.subtree;
    const execTotals = computeExecutionTotals(progress?.execution);
    const resolvedThreads = resolveTaskLinkedThreads(task, effectiveThreads, archivedThreads);
    const criteriaItems = normalizeAcceptanceCriteria(detailTask.acceptanceCriteria);
    const progressNoteEvents = (detail?.events ?? []).filter(
      (ev) => ev.eventKind === "progress_note",
    );
    const reopenEvents = (detail?.events ?? []).filter(isReopenEvent);
    const inboundRuns = detail?.delegations ?? [];
    const inboundRunIdSet = new Set(inboundRuns.map((run) => run.delegationId));
    const outboundRuns = (detail?.outboundDelegations ?? []).filter(
      (run) => !inboundRunIdSet.has(run.delegationId),
    );
    const allRunIdSet = new Set<string>([
      ...inboundRuns.map((run) => run.delegationId),
      ...outboundRuns.map((run) => run.delegationId),
    ]);
    const taskClosed = isBotTaskTerminalStatus(task.status);
    const allCompletedItems = detail?.completedItems ?? [];
    const completedItems = allCompletedItems.filter((item) => !item.isPriorAttempt);
    const priorCompletedItems = allCompletedItems.filter((item) => Boolean(item.isPriorAttempt));
    const activeFailedInboundRuns = taskClosed
      ? []
      : inboundRuns.filter(
          (run) => !run.superseded && isBotTaskLinkFailureRuntimeStatus(run.status),
        );
    const activeFailedOutboundRuns = taskClosed
      ? []
      : outboundRuns.filter(
          (run) => !run.superseded && isBotTaskLinkFailureRuntimeStatus(run.status),
        );
    const supersededInboundRuns = inboundRuns.filter(
      (run) =>
        Boolean(run.superseded) || (taskClosed && isBotTaskLinkFailureRuntimeStatus(run.status)),
    );
    const supersededOutboundRuns = outboundRuns.filter(
      (run) =>
        Boolean(run.superseded) || (taskClosed && isBotTaskLinkFailureRuntimeStatus(run.status)),
    );
    const supersededExecLinks = (task.executionSummary.links ?? []).filter(
      (link) =>
        (Boolean(link.superseded) ||
          (taskClosed && isBotTaskLinkFailureRuntimeStatus(link.runtimeStatus))) &&
        !(link.kind === "delegation" && allRunIdSet.has(link.targetId)),
    );
    const historyCount =
      reopenEvents.length +
      priorCompletedItems.length +
      supersededInboundRuns.length +
      supersededOutboundRuns.length +
      supersededExecLinks.length;
    const isHistoryExpanded = Boolean(historyExpandedByTaskId[task.taskId]);
    const isTechExpanded = Boolean(techDetailsExpandedByTaskId[task.taskId]);
    const primaryExecutorKind: BotTaskExecutorKind = task.executorKind ?? "self";
    const secondaryExecutorKinds = (task.executorKinds ?? []).filter(
      (kind) => kind !== primaryExecutorKind && kind !== "self",
    );
    const depthLimitReached = Boolean(
      task.delegationDepthLimitReached || (task.delegationDepth ?? 0) >= 2,
    );
    const delegationRunCount = task.delegationRunCount ?? 0;
    const stableChildTasks = detail ? [...detail.childTasks].sort(compareChildTasksStable) : [];
    const nowMs = Date.now();
    const noteDraft = progressNoteDraftByTaskId[task.taskId] ?? "";

    return (
      <>
        {detailLoading && !detail ? <Loading /> : null}
        {detailError && !detail ? (
          <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>{detailError}</Text>
        ) : null}

        {task.autoCreateSource === "delegation_caller_backfill" ? (
          <View style={styles.chipLineRow}>
            <View
              testID={`bot-task-auto-backfill-${task.taskId}`}
              style={[
                styles.metaChip,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {t("bots.tasksAutoBackfillBadge")}
              </Text>
            </View>
          </View>
        ) : null}

        {resolvedThreads.length > 1 ? (
          <View style={styles.chipLineRow}>
            {resolvedThreads.map((thr) => {
              const chipBotId =
                threadSummaryById.get(thr.threadId)?.botId?.trim() || thr.botId?.trim() || null;
              const canOpenChip = canNavigateToThread(thr.threadId, chipBotId);
              if (!canOpenChip) {
                return (
                  <View
                    key={`${task.taskId}:thr:${thr.threadId}`}
                    style={[
                      styles.metaChip,
                      { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                    ]}
                  >
                    <Icon name="MessageSquare" size={10} color={theme.colors.foregroundMuted} />
                    <Text
                      numberOfLines={1}
                      style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                    >
                      {thr.title}
                    </Text>
                  </View>
                );
              }
              return (
                <Pressable
                  key={`${task.taskId}:thr:${thr.threadId}`}
                  accessibilityRole="button"
                  onPress={() => openTaskThread(thr.threadId, chipBotId)}
                  style={[
                    styles.metaChip,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Icon name="MessageSquare" size={10} color={theme.colors.accent} />
                  <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foreground }}>
                    {thr.title}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <BotTaskDecisionsSection
          taskId={task.taskId}
          decisions={detail?.decisions ?? []}
          canEdit={taskCanEdit}
          actorMemberId={actorMemberId}
          hostEntry={hostEntry}
          theme={theme}
          onDecisionMutated={(id) => {
            void Promise.all([loadTaskDetail(id, { force: true }), loadTasks({ silent: true })]);
          }}
        />

        {/* Section 1: Self Progress */}
        <View testID={`bot-task-detail-self-${task.taskId}`} style={styles.detailSection}>
          <View style={styles.detailSectionHeader}>
            <Icon name="ListChecks" size={11} color={theme.colors.accent} />
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
              {t("bots.tasksSectionSelfProgress")}
            </Text>
            {criteriaItems.length > 0 ? (
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {t("bots.tasksChecklistProgress", {
                  done: criteriaItems.filter((c) => c.done).length,
                  total: criteriaItems.length,
                })}
              </Text>
            ) : null}
          </View>

          {criteriaItems.length > 0 ? (
            <View style={styles.detailListGap}>
              {criteriaItems.map((criterion) => {
                const toggleKey = `${task.taskId}:${criterion.id}`;
                const toggling = togglingCriterionKey === toggleKey;
                const rowContent = (
                  <>
                    <Icon
                      name={criterion.done ? "CheckSquare" : "Square"}
                      size={12}
                      color={
                        criterion.done ? theme.colors.statusSuccess : theme.colors.foregroundMuted
                      }
                    />
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 11,
                        color: criterion.done
                          ? theme.colors.foregroundMuted
                          : theme.colors.foreground,
                        textDecorationLine: criterion.done ? "line-through" : "none",
                      }}
                    >
                      {criterion.text}
                    </Text>
                  </>
                );
                if (taskCanEdit && actorMemberId && hostEntry.updateBotTask) {
                  return (
                    <Pressable
                      key={criterion.id}
                      testID={`bot-task-criterion-toggle-${task.taskId}-${criterion.id}`}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: criterion.done }}
                      disabled={Boolean(togglingCriterionKey)}
                      onPress={() =>
                        void handleToggleCriterion(
                          detailTask,
                          criteriaItems,
                          criterion.id,
                          !criterion.done,
                        )
                      }
                      style={[styles.criterionRow, { opacity: toggling ? 0.5 : 1 }]}
                    >
                      {rowContent}
                    </Pressable>
                  );
                }
                return (
                  <View key={criterion.id} style={styles.criterionRow}>
                    {rowContent}
                  </View>
                );
              })}
            </View>
          ) : null}

          {progressNoteEvents.length > 0 ? (
            <View style={styles.detailListGap}>
              {progressNoteEvents.map((ev) => (
                <View
                  key={ev.eventId}
                  style={[
                    styles.noteRow,
                    {
                      backgroundColor: withColorAlpha(theme.colors.surface0, 0.68),
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
                    {ev.summary}
                  </Text>
                  <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                    {formatShortTime(ev.createdAt, nowMs)}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {progressNoteEvents.length === 0 && progress?.self.lastNote ? (
            <View
              style={[
                styles.noteRow,
                { backgroundColor: withColorAlpha(theme.colors.surface0, 0.68) },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
                {progress.self.lastNote.text}
              </Text>
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {formatShortTime(progress.self.lastNote.at, nowMs)}
              </Text>
            </View>
          ) : null}

          {criteriaItems.length === 0 &&
          progressNoteEvents.length === 0 &&
          !progress?.self.lastNote ? (
            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {t("bots.tasksDetailEmptySelf")}
            </Text>
          ) : null}

          {taskCanEdit && actorMemberId && hostEntry.updateBotTask ? (
            <View style={styles.noteInputRow}>
              <TextInput
                testID={`bot-task-progress-note-input-${task.taskId}`}
                value={noteDraft}
                onChangeText={(next) =>
                  setProgressNoteDraftByTaskId((prev) => ({ ...prev, [task.taskId]: next }))
                }
                placeholder={t("bots.tasksProgressNotePlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.noteInput,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
                {...(Platform.OS === "web"
                  ? ({
                      onCompositionStart: () => setNoteComposingTaskId(task.taskId),
                      onCompositionEnd: () =>
                        setNoteComposingTaskId((prev) => (prev === task.taskId ? null : prev)),
                    } as Record<string, unknown>)
                  : {})}
              />
              <Pressable
                testID={`bot-task-progress-note-submit-${task.taskId}`}
                accessibilityRole="button"
                disabled={
                  !noteDraft.trim() ||
                  submittingNoteTaskId === task.taskId ||
                  noteComposingTaskId === task.taskId
                }
                onPress={() => void handleSubmitProgressNote(task)}
                style={[
                  styles.actionBtn,
                  {
                    backgroundColor: theme.colors.accent,
                    borderColor: theme.colors.accent,
                    opacity: !noteDraft.trim() || submittingNoteTaskId === task.taskId ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="Send" size={10} color={accentFg} />
                <Text style={{ fontSize: 10, fontWeight: "600", color: accentFg }}>
                  {t("bots.tasksProgressNoteAction")}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        {/* Section 2: Subtree Progress */}
        <View
          testID={`bot-task-detail-subtree-${task.taskId}`}
          style={[
            styles.detailSection,
            styles.detailSectionSeparated,
            { borderTopColor: withColorAlpha(theme.colors.border, 0.5) },
          ]}
        >
          <View style={styles.detailSectionHeader}>
            <Icon name="Layers" size={11} color={theme.colors.accent} />
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
              {t("bots.tasksSectionSubtreeProgress")}
            </Text>
            {subtree && subtree.total > 0 ? (
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {t("bots.tasksProgressSummary", {
                  done: subtree.done,
                  total: subtree.effectiveTotal,
                  execDone: execTotals.done,
                  execTotal: execTotals.total,
                })}
              </Text>
            ) : null}
          </View>

          {subtree && subtree.blockedReasons.length > 0 ? (
            <View style={styles.detailListGap}>
              {subtree.blockedReasons.map((blocker) => (
                <View
                  key={blocker.taskId}
                  style={[
                    styles.noteRow,
                    {
                      backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.1),
                      borderLeftWidth: 2,
                      borderLeftColor: theme.colors.statusDanger,
                    },
                  ]}
                >
                  <Icon name="AlertTriangle" size={10} color={theme.colors.statusDanger} />
                  <Text
                    numberOfLines={2}
                    style={{ flex: 1, fontSize: 10, color: theme.colors.statusDanger }}
                  >
                    {`${blocker.ownerBotName} · ${blocker.title}: ${blocker.reason}`}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {subtree && subtree.blockedReasons.length === 0 && subtree.blocked > 0 ? (
            <Text style={{ fontSize: 10, color: theme.colors.statusDanger }}>
              {t("bots.tasksSubtreeBlockedCount", { count: subtree.blocked })}
            </Text>
          ) : null}

          {stableChildTasks.length > 0 ? (
            <View style={styles.detailListGap}>
              {stableChildTasks.map((child) => {
                const childTerminal = isBotTaskTerminalStatus(child.status);
                const childHasActiveFailure =
                  !childTerminal &&
                  ((child.failedCount ?? 0) > 0 || child.driftState === "needs_review");
                const childTone = childHasActiveFailure
                  ? theme.colors.statusDanger
                  : getBotTaskStatusTone(child.status, theme);
                const childTimeText = formatTaskTimeText(child, t, nowMs);
                const canJumpChild = Boolean(
                  hostEntry.hostId && child.ownerBotId !== (activeBotId ?? task.ownerBotId),
                );
                return (
                  <View
                    key={child.taskId}
                    testID={`bot-task-child-row-${child.taskId}`}
                    style={[
                      styles.childRow,
                      {
                        backgroundColor: withColorAlpha(theme.colors.surface0, 0.68),
                        ...(childHasActiveFailure
                          ? { borderLeftWidth: 2, borderLeftColor: theme.colors.statusDanger }
                          : {}),
                      },
                    ]}
                  >
                    <View style={[styles.statusDot, { backgroundColor: childTone }]} />
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text
                        numberOfLines={1}
                        style={{ fontSize: 11, color: theme.colors.foreground }}
                      >
                        {child.title}
                      </Text>
                      {childTimeText ? (
                        <Text
                          numberOfLines={1}
                          style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                        >
                          {childTimeText}
                        </Text>
                      ) : null}
                      {childHasActiveFailure && child.failureReason ? (
                        <Text
                          testID={`bot-task-child-failure-${child.taskId}`}
                          numberOfLines={2}
                          style={{ fontSize: 10, color: theme.colors.statusDanger }}
                        >
                          {t("bots.tasksFailureReasonPrefix", { reason: child.failureReason })}
                        </Text>
                      ) : null}
                    </View>
                    <Text style={{ fontSize: 10, color: childTone }}>
                      {t(getBotTaskStatusLabelKey(child.status))}
                    </Text>
                    {canJumpChild ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          handleJumpToBotTask(child.ownerBotId, child.taskId, "received")
                        }
                        style={[
                          styles.jumpBtn,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Icon name="ArrowUpRight" size={10} color={theme.colors.accent} />
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : (
            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {t("bots.tasksDetailEmptySubtree")}
            </Text>
          )}
        </View>

        {/* Active Unsuperseded Failure Runs */}
        {activeFailedInboundRuns.length > 0 || activeFailedOutboundRuns.length > 0 ? (
          <View
            testID={`bot-task-detail-active-failures-${task.taskId}`}
            style={[
              styles.detailSection,
              styles.detailSectionSeparated,
              { borderTopColor: withColorAlpha(theme.colors.border, 0.5) },
            ]}
          >
            <View style={styles.detailSectionHeader}>
              <Icon name="AlertTriangle" size={11} color={theme.colors.statusDanger} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusDanger }}>
                {t("bots.tasksRuntimeBadgeFailed", {
                  count: activeFailedInboundRuns.length + activeFailedOutboundRuns.length,
                })}
              </Text>
            </View>
            <View style={styles.detailListGap}>
              {renderDelegationRunList(
                activeFailedInboundRuns,
                "bots.tasksDelegationInboundLabel",
                false,
              )}
              {renderDelegationRunList(
                activeFailedOutboundRuns,
                "bots.tasksDelegationOutboundLabel",
                false,
              )}
            </View>
          </View>
        ) : null}

        {/* Section 3: Completed Items */}
        <View
          testID={`bot-task-detail-completed-${task.taskId}`}
          style={[
            styles.detailSection,
            styles.detailSectionSeparated,
            { borderTopColor: withColorAlpha(theme.colors.border, 0.5) },
          ]}
        >
          <View style={styles.detailSectionHeader}>
            <Icon name="CheckSquare" size={11} color={theme.colors.statusSuccess} />
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
              {t("bots.tasksSectionCompletedItems")}
            </Text>
            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {`(${completedItems.length})`}
            </Text>
          </View>
          {completedItems.length > 0 ? (
            <View style={styles.detailListGap}>{completedItems.map(renderCompletedItemRow)}</View>
          ) : (
            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {t("bots.tasksDetailEmptyCompleted")}
            </Text>
          )}
        </View>

        {/* Collapsible History (reopens, prior attempts, superseded failures) */}
        {historyCount > 0 ? (
          <View
            testID={`bot-task-detail-history-${task.taskId}`}
            style={[
              styles.detailSection,
              styles.detailSectionSeparated,
              { borderTopColor: withColorAlpha(theme.colors.border, 0.5) },
            ]}
          >
            <Pressable
              testID={`bot-task-history-toggle-${task.taskId}`}
              accessibilityRole="button"
              accessibilityState={{ expanded: isHistoryExpanded }}
              onPress={() =>
                setHistoryExpandedByTaskId((prev) => ({
                  ...prev,
                  [task.taskId]: !prev[task.taskId],
                }))
              }
              style={styles.detailSectionHeader}
            >
              <Icon
                name={isHistoryExpanded ? "ChevronDown" : "ChevronRight"}
                size={11}
                color={theme.colors.foregroundMuted}
              />
              <Icon name="RotateCcw" size={11} color={theme.colors.foregroundMuted} />
              <Text
                style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foregroundMuted }}
              >
                {t("bots.tasksHistoryToggle", { count: historyCount })}
              </Text>
            </Pressable>
            {isHistoryExpanded ? (
              <View style={styles.detailListGap}>
                {supersededExecLinks.map((link) => {
                  const linkStatusKey = getAnyBotOrTaskStatusLabelKey(link.runtimeStatus);
                  const linkStatusLabel = linkStatusKey ? t(linkStatusKey) : link.runtimeStatus;
                  return (
                    <View
                      key={`hist-link:${link.linkId}`}
                      style={[
                        styles.noteRow,
                        { backgroundColor: withColorAlpha(theme.colors.surface0, 0.68) },
                      ]}
                    >
                      <Text style={{ flex: 1, fontSize: 10, color: theme.colors.foregroundMuted }}>
                        {`${link.label ?? link.targetId} · ${linkStatusLabel}`}
                        {link.failureReason
                          ? ` · ${t("bots.tasksFailureReasonPrefix", { reason: link.failureReason })}`
                          : ""}
                      </Text>
                      <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                        {t("bots.tasksHistorySupersededTag")}
                      </Text>
                    </View>
                  );
                })}
                {supersededInboundRuns.length > 0
                  ? renderDelegationRunList(
                      supersededInboundRuns,
                      "bots.tasksDelegationInboundLabel",
                      true,
                    )
                  : null}
                {supersededOutboundRuns.length > 0
                  ? renderDelegationRunList(
                      supersededOutboundRuns,
                      "bots.tasksDelegationOutboundLabel",
                      true,
                    )
                  : null}
                {priorCompletedItems.map(renderCompletedItemRow)}
                {reopenEvents.length > 0 ? (
                  <View
                    testID={`bot-task-detail-reopens-${task.taskId}`}
                    style={styles.detailListGap}
                  >
                    {reopenEvents.map((ev) => (
                      <View
                        key={ev.eventId}
                        style={[
                          styles.noteRow,
                          {
                            backgroundColor: withColorAlpha(theme.colors.surface0, 0.68),
                          },
                        ]}
                      >
                        <Text style={{ flex: 1, fontSize: 10, color: theme.colors.foreground }}>
                          {ev.summary}
                        </Text>
                        <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                          {formatShortTime(ev.createdAt, nowMs)}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Collapsible Technical Details (internal IDs, secondary executors, depth limit, delegation runs) */}
        <View
          style={[
            styles.detailSection,
            styles.detailSectionSeparated,
            { borderTopColor: withColorAlpha(theme.colors.border, 0.5) },
          ]}
        >
          <Pressable
            testID={`bot-task-tech-toggle-${task.taskId}`}
            accessibilityRole="button"
            accessibilityState={{ expanded: isTechExpanded }}
            onPress={() =>
              setTechDetailsExpandedByTaskId((prev) => ({
                ...prev,
                [task.taskId]: !prev[task.taskId],
              }))
            }
            style={styles.detailSectionHeader}
          >
            <Icon
              name={isTechExpanded ? "ChevronDown" : "ChevronRight"}
              size={11}
              color={theme.colors.foregroundMuted}
            />
            <Icon name="Terminal" size={11} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foregroundMuted }}>
              {t("bots.tasksTechDetailsToggle")}
            </Text>
          </Pressable>
          {isTechExpanded ? (
            <View testID={`bot-task-detail-tech-${task.taskId}`} style={styles.detailListGap}>
              <View style={styles.chipLineRow}>
                <View
                  style={[
                    styles.metaChip,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                    {task.taskId}
                  </Text>
                </View>
                {secondaryExecutorKinds.map((kind) => {
                  const labelKey = getSecondaryExecutorLabelKey(kind);
                  if (!labelKey) return null;
                  return (
                    <View
                      key={`${task.taskId}:sec:${kind}`}
                      style={[
                        styles.metaChip,
                        styles.metaChipBorderless,
                        { backgroundColor: withColorAlpha(theme.colors.surface0, 0.72) },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: "500",
                          color: theme.colors.foregroundMuted,
                        }}
                      >
                        {t(labelKey)}
                      </Text>
                    </View>
                  );
                })}
                {depthLimitReached ? (
                  <View
                    testID={`bot-task-depth-limit-${task.taskId}`}
                    style={[
                      styles.metaChip,
                      styles.metaChipBorderless,
                      { backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.14) },
                    ]}
                  >
                    <Icon name="ShieldAlert" size={10} color={theme.colors.statusWarning} />
                    <Text
                      style={{ fontSize: 10, fontWeight: "600", color: theme.colors.statusWarning }}
                    >
                      {t("bots.tasksDepthLimitBadge")}
                    </Text>
                  </View>
                ) : null}
                {delegationRunCount > 0 ? (
                  <View
                    style={[
                      styles.metaChip,
                      styles.metaChipBorderless,
                      { backgroundColor: withColorAlpha(theme.colors.surface0, 0.72) },
                    ]}
                  >
                    <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                      {translateCount(
                        t,
                        delegationRunCount,
                        "bots.tasksDelegationRunCountBadgeOne",
                        "bots.tasksDelegationRunCountBadge",
                      )}
                    </Text>
                  </View>
                ) : null}
              </View>
              {inboundRuns.length > 0 || outboundRuns.length > 0 ? (
                <View
                  testID={`bot-task-detail-delegations-${task.taskId}`}
                  style={styles.detailListGap}
                >
                  <Text
                    style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foregroundMuted }}
                  >
                    {t("bots.tasksDelegationRunsSection")}
                  </Text>
                  {renderDelegationRunList(
                    inboundRuns,
                    "bots.tasksDelegationInboundLabel",
                    taskClosed,
                  )}
                  {renderDelegationRunList(
                    outboundRuns,
                    "bots.tasksDelegationOutboundLabel",
                    taskClosed,
                  )}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      </>
    );
  };

  const renderStandaloneDetailPane = (task: BotTaskRecord) => {
    const taskCanEdit = resolveTaskCanEdit(task);
    const isClosed = task.status === "done" || task.status === "cancelled";
    const isBusy = mutatingTaskId === task.taskId;
    const isConfirmingForce = confirmForceDispatchId === task.taskId;
    const statusTone = getBotTaskStatusTone(task.status, theme);
    const runtimeChip = resolveRuntimeChip(task, theme);
    const primaryRuntimeChip =
      !isClosed && runtimeChip && runtimeChip.labelKey !== "bots.tasksRuntimeBadgeSettled"
        ? runtimeChip
        : null;
    const ownerBotName = resolveOwnerBotName(task);
    const preferredThread = resolvePreferredThreadForTask(
      task,
      effectiveThreads,
      archivedThreads,
      threadSummaryById,
    );
    const canOpenThread = canNavigateToThread(preferredThread?.threadId, preferredThread?.botId);
    const warningTintBg = withColorAlpha(theme.colors.statusWarning, 0.13);
    const warningTintBorder = withColorAlpha(theme.colors.statusWarning, 0.28);

    return (
      <View testID={`bot-tasks-detail-pane-${task.taskId}`} style={styles.detailPaneRoot}>
        <View
          style={[
            styles.detailHeaderCard,
            {
              backgroundColor: theme.colors.surface1,
              borderLeftWidth: 3,
              borderLeftColor: statusTone,
            },
          ]}
        >
          <View style={styles.taskTopRow}>
            <Text style={[styles.detailHeaderTitle, { color: theme.colors.foreground }]}>
              {task.title}
            </Text>
            <View style={styles.badgeGroup}>
              {primaryRuntimeChip ? (
                <View
                  style={[
                    styles.runtimeBadge,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: primaryRuntimeChip.color,
                    },
                  ]}
                >
                  <View style={[styles.statusDot, { backgroundColor: primaryRuntimeChip.color }]} />
                  <Text
                    style={{ fontSize: 10, fontWeight: "500", color: primaryRuntimeChip.color }}
                  >
                    {t(primaryRuntimeChip.labelKey, { count: primaryRuntimeChip.count })}
                  </Text>
                </View>
              ) : (
                <View
                  style={[
                    styles.miniBadge,
                    { backgroundColor: theme.colors.surface0, borderColor: statusTone },
                  ]}
                >
                  <Text style={{ fontSize: 10, fontWeight: "600", color: statusTone }}>
                    {t(getBotTaskStatusLabelKey(task.status))}
                  </Text>
                </View>
              )}
            </View>
          </View>

          <View style={styles.chipLineRow}>
            {hostEntry.hostId ? (
              <Pressable
                testID={`bot-tasks-detail-open-workbench-${task.taskId}`}
                accessibilityRole="button"
                accessibilityLabel={t("bots.tasksOpenBotWorkbenchA11y", { name: ownerBotName })}
                onPress={() => openOwnerBotWorkbench(task)}
                style={[
                  styles.metaChip,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Bot" size={10} color={theme.colors.accent} />
                <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foreground }}>
                  {ownerBotName}
                </Text>
                <Icon name="ArrowUpRight" size={10} color={theme.colors.accent} />
              </Pressable>
            ) : (
              <View
                style={[
                  styles.metaChip,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Bot" size={10} color={theme.colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foreground }}>
                  {ownerBotName}
                </Text>
              </View>
            )}
            <BotTaskDecisionChip
              taskId={task.taskId}
              summary={task.autoDecisionSummary}
              theme={theme}
            />
          </View>

          {task.summary ? (
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, lineHeight: 18 }}>
              {task.summary}
            </Text>
          ) : null}

          {(task.status === "blocked" || task.status === "waiting") && task.blockedReason ? (
            <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
              {t("bots.tasksBlockedLabel", { reason: task.blockedReason })}
            </Text>
          ) : null}

          <View style={styles.actionRow}>
            {taskCanEdit && task.status === "pending" && hostEntry.dispatchBotTask ? (
              <Pressable
                testID={`bot-tasks-detail-dispatch-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void runDispatchNow(task, false)}
                style={[
                  styles.actionBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: theme.colors.accent,
                    borderColor: theme.colors.accent,
                    opacity: isBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="Play" size={11} color={accentFg} />
                <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                  {t("bots.tasksDispatchNowAction")}
                </Text>
              </Pressable>
            ) : null}

            {canOpenThread && preferredThread ? (
              <Pressable
                testID={`bot-tasks-detail-open-thread-${task.taskId}`}
                accessibilityRole="button"
                onPress={() => openTaskThread(preferredThread.threadId, preferredThread.botId)}
                style={[
                  styles.actionBtn,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksOpenThreadAction")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              testID={`bot-tasks-detail-open-flow-${task.taskId}`}
              accessibilityRole="button"
              onPress={() => handleOpenTaskFlow(task)}
              style={[
                styles.actionBtn,
                webNoOutlineStyle,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="GitBranch" size={11} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                {t("bots.tasksOpenFlowAction")}
              </Text>
            </Pressable>

            {taskCanEdit && hostEntry.updateBotTask ? (
              <Pressable
                testID={`bot-tasks-detail-edit-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  setEditingTask(task);
                  setEditorOpen(true);
                }}
                style={[
                  styles.actionBtn,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Pencil" size={11} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksEditAction")}
                </Text>
              </Pressable>
            ) : null}

            {taskCanEdit && hostEntry.updateBotTask && !isClosed ? (
              <Pressable
                testID={`bot-tasks-detail-done-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void runTaskStatusUpdate(task, "done")}
                style={[
                  styles.actionBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: theme.colors.statusSuccess,
                    borderColor: theme.colors.statusSuccess,
                    opacity: isBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="Check" size={11} color={successFg} />
                <Text style={{ fontSize: 11, fontWeight: "600", color: successFg }}>
                  {t("bots.tasksMarkDoneAction")}
                </Text>
              </Pressable>
            ) : null}

            {taskCanEdit && hostEntry.updateBotTask && !isClosed && task.status !== "blocked" ? (
              <Pressable
                testID={`bot-tasks-detail-blocked-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void runTaskStatusUpdate(task, "blocked")}
                style={[
                  styles.actionBtn,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Ban" size={11} color={theme.colors.statusDanger} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksMarkBlockedAction")}
                </Text>
              </Pressable>
            ) : null}

            {taskCanEdit && hostEntry.updateBotTask && isClosed ? (
              <Pressable
                testID={`bot-tasks-detail-reopen-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void runTaskStatusUpdate(task, "pending")}
                style={[
                  styles.actionBtn,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="RotateCcw" size={11} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksReopenAction")}
                </Text>
              </Pressable>
            ) : null}

            {taskCanEdit && hostEntry.updateBotTask && !isClosed ? (
              <Pressable
                testID={`bot-tasks-detail-cancel-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void runTaskStatusUpdate(task, "cancelled")}
                style={[
                  styles.actionBtn,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("bots.tasksCancelAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {taskCanEdit && isConfirmingForce ? (
            <View
              testID={`bot-task-force-confirm-${task.taskId}`}
              style={[
                styles.driftBox,
                {
                  backgroundColor: warningTintBg,
                  borderColor: warningTintBorder,
                },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  task.unmetDependencies.length,
                  "bots.tasksConfirmForceDispatchTitleOne",
                  "bots.tasksConfirmForceDispatchTitle",
                )}
              </Text>
              <View style={styles.actionRow}>
                <Pressable
                  testID={`bot-task-force-confirm-yes-${task.taskId}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => void runDispatchNow(task, true)}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.statusWarning,
                      borderColor: theme.colors.statusWarning,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: warningFg }}>
                    {t("bots.tasksConfirmForceDispatchAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setConfirmForceDispatchId(null)}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t("bots.cancelAction")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>

        {renderTaskDetailSections(task)}
      </View>
    );
  };

  const renderTaskCard = (
    task: BotTaskRecord,
    options?: { isLegacyO2?: boolean; groupThreadId?: string | null },
  ) => {
    const taskCanEdit = resolveTaskCanEdit(task);
    const isClosed = task.status === "done" || task.status === "cancelled";
    const isDriftAlert = !isClosed && task.driftState === "needs_review";
    const isPendingConfirm = !isClosed && task.driftState === "pending_confirm";
    const totalPendingPerms = !isClosed ? countBotTaskPendingPermissions(task) : 0;
    const hasPendingPermission = totalPendingPerms > 0;
    const isSelected = layoutMode !== "drawer" && selectedTaskId === task.taskId;
    const isFocused = highlightedTaskId === task.taskId || isSelected;
    const isBusy = mutatingTaskId === task.taskId;
    const isConfirmingForce = confirmForceDispatchId === task.taskId;
    const isMenuOpen = openMenuTaskId === task.taskId;
    const isExpanded = layoutMode === "drawer" && expandedTaskId === task.taskId;
    const statusTone = getBotTaskStatusTone(task.status, theme);
    const runtimeChip = resolveRuntimeChip(task, theme);
    const primaryRuntimeChip =
      !isClosed && runtimeChip && runtimeChip.labelKey !== "bots.tasksRuntimeBadgeSettled"
        ? runtimeChip
        : null;
    const resolvedThreads = resolveTaskLinkedThreads(task, effectiveThreads, archivedThreads);
    const showBlocker =
      (task.status === "blocked" || task.status === "waiting") && Boolean(task.blockedReason);

    const detail = taskDetailById[task.taskId];
    const ownerBotName = resolveOwnerBotName(task);

    const primaryExecutorKind: BotTaskExecutorKind = task.executorKind ?? "self";
    const executorMeta = getExecutorMeta(primaryExecutorKind);
    const executorTargetLabelKey = task.executorTargetLabel
      ? getExecutorTargetLabelKey(primaryExecutorKind)
      : null;
    const reopenCount = task.reopenCount ?? 0;
    const cardTimeText = formatTaskTimeText(task, t, Date.now());

    const progress = task.progress;
    const subtree = progress?.subtree;
    const execTotals = computeExecutionTotals(progress?.execution);
    const hasRootSubtree = Boolean(subtree && subtree.total > 0);
    const isChildTask = task.parentTaskId !== null;
    const showPendingRollup =
      !isClosed &&
      hasRootSubtree &&
      Boolean(
        task.driftReason === "subtree_finished_unconfirmed" ||
        (task.driftState === "pending_confirm" &&
          subtree?.settled &&
          !subtree?.stuck &&
          subtree.done > 0),
      );
    const selfBotId = activeBotId ?? task.ownerBotId;
    const callerBotId = resolveCallerBotId(task, selfBotId);
    const outboundTarget = resolveOutboundTarget(task, selfBotId, detail);
    const showAttachRootBtn =
      Boolean(options?.isLegacyO2) &&
      taskCanEdit &&
      Boolean(actorMemberId) &&
      Boolean(hostEntry.updateBotTask);

    let cardLeftAccentColor = statusTone;
    if (isDriftAlert || hasPendingPermission) {
      cardLeftAccentColor = theme.colors.statusDanger;
    } else if (isPendingConfirm) {
      cardLeftAccentColor = theme.colors.statusWarning;
    } else if (primaryRuntimeChip) {
      cardLeftAccentColor = primaryRuntimeChip.color;
    } else if (isExpanded || isFocused) {
      cardLeftAccentColor = theme.colors.accent;
    }
    const alertTitleColor = isDarkSurface(theme.colors.surface0)
      ? theme.colors.statusDanger
      : theme.colors.foreground;
    const dangerTintBg = withColorAlpha(theme.colors.statusDanger, 0.13);
    const dangerTintBorder = withColorAlpha(theme.colors.statusDanger, 0.28);
    const warningTintBg = withColorAlpha(theme.colors.statusWarning, 0.13);
    const warningTintBorder = withColorAlpha(theme.colors.statusWarning, 0.28);
    const subtleChipBg = withColorAlpha(theme.colors.surface0, 0.72);
    const subtleBlockBg = withColorAlpha(theme.colors.surface0, 0.68);

    const preferredThread = resolvePreferredThreadForTask(
      task,
      effectiveThreads,
      archivedThreads,
      threadSummaryById,
    );
    const canOpenPreferredThread = canNavigateToThread(
      preferredThread?.threadId,
      preferredThread?.botId,
    );
    const showInlineOpenThreadBtn =
      !isDriftAlert &&
      !isPendingConfirm &&
      !hasPendingPermission &&
      !isClosed &&
      task.status !== "pending" &&
      resolvedThreads.length === 0 &&
      canOpenPreferredThread;

    const renderPrimaryAction = () => {
      if (isDriftAlert || isPendingConfirm || hasPendingPermission || isClosed) return null;

      if (task.status === "pending") {
        if (!taskCanEdit || !hostEntry.dispatchBotTask) return null;
        return (
          <View style={styles.actionRow}>
            <Pressable
              testID={`bot-task-dispatch-btn-${task.taskId}`}
              accessibilityRole="button"
              disabled={isBusy}
              onPress={() => void runDispatchNow(task, false)}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: theme.colors.accent,
                  borderColor: theme.colors.accent,
                  opacity: isBusy ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="Play" size={11} color={accentFg} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                {t("bots.tasksDispatchNowAction")}
              </Text>
            </Pressable>
          </View>
        );
      }

      return null;
    };

    return (
      <View
        key={task.taskId}
        testID={`bot-task-item-${task.taskId}`}
        style={[
          styles.taskCard,
          {
            backgroundColor:
              isFocused || isExpanded ? theme.colors.surface2 : theme.colors.surface1,
            borderLeftWidth: 3,
            borderLeftColor: cardLeftAccentColor,
          },
        ]}
      >
        <View style={styles.taskTopRow}>
          <Pressable
            testID={`bot-task-expand-btn-${task.taskId}`}
            accessibilityRole="button"
            accessibilityLabel={t("bots.tasksDetailExpandA11y", { title: task.title })}
            accessibilityState={
              layoutMode === "drawer" ? { expanded: isExpanded } : { selected: isSelected }
            }
            onPress={() => handleSelectOrToggleTask(task.taskId)}
            style={({ pressed }) => [
              styles.expandTitleBtn,
              webNoOutlineStyle,
              pressed ? { opacity: 0.72 } : null,
            ]}
          >
            <View style={styles.chevronSlot}>
              {layoutMode === "drawer" ? (
                <Icon
                  name={isExpanded ? "ChevronDown" : "ChevronRight"}
                  size={13}
                  color={isExpanded ? theme.colors.accent : theme.colors.foregroundMuted}
                />
              ) : (
                <Icon
                  name="ChevronRight"
                  size={13}
                  color={isSelected ? theme.colors.accent : theme.colors.foregroundMuted}
                />
              )}
            </View>
            <Text numberOfLines={2} style={[styles.taskTitle, { color: theme.colors.foreground }]}>
              {task.title}
            </Text>
          </Pressable>
          <View style={styles.badgeGroup}>
            {primaryRuntimeChip ? (
              <View
                testID={`bot-task-runtime-badge-${task.taskId}`}
                style={[
                  styles.runtimeBadge,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: primaryRuntimeChip.color,
                  },
                ]}
              >
                <View style={[styles.statusDot, { backgroundColor: primaryRuntimeChip.color }]} />
                <Text style={{ fontSize: 10, fontWeight: "500", color: primaryRuntimeChip.color }}>
                  {t(primaryRuntimeChip.labelKey, { count: primaryRuntimeChip.count })}
                </Text>
              </View>
            ) : (
              <View
                style={[
                  styles.miniBadge,
                  { backgroundColor: theme.colors.surface0, borderColor: statusTone },
                ]}
              >
                <Text style={{ fontSize: 10, fontWeight: "600", color: statusTone }}>
                  {t(getBotTaskStatusLabelKey(task.status))}
                </Text>
              </View>
            )}
            <Pressable
              testID={`bot-task-more-btn-${task.taskId}`}
              accessibilityRole="button"
              accessibilityLabel={t("bots.tasksMoreActionsA11y", { title: task.title })}
              accessibilityState={{ expanded: isMenuOpen }}
              hitSlop={4}
              onPress={() =>
                setOpenMenuTaskId((prev) => (prev === task.taskId ? null : task.taskId))
              }
              style={[
                styles.moreBtn,
                {
                  backgroundColor: isMenuOpen ? theme.colors.surface2 : theme.colors.surface0,
                  borderColor: isMenuOpen ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Icon
                name="MoreHorizontal"
                size={13}
                color={isMenuOpen ? theme.colors.foreground : theme.colors.foregroundMuted}
              />
            </Pressable>
          </View>
        </View>

        <View style={styles.chipLineRow}>
          {isAllBotsMode ? (
            <View
              testID={`bot-task-owner-bot-badge-${task.taskId}`}
              style={[
                styles.metaChip,
                styles.metaChipBorderless,
                { backgroundColor: subtleChipBg },
              ]}
            >
              <Icon name="Bot" size={10} color={theme.colors.accent} />
              <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foreground }}>
                {ownerBotName}
              </Text>
            </View>
          ) : null}

          <View
            testID={`bot-task-executor-badge-${task.taskId}`}
            style={[styles.metaChip, styles.metaChipBorderless, { backgroundColor: subtleChipBg }]}
          >
            <Icon name={executorMeta.icon} size={10} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foreground }}>
              {executorTargetLabelKey && task.executorTargetLabel
                ? t(executorTargetLabelKey, { target: task.executorTargetLabel })
                : t(executorMeta.labelKey)}
            </Text>
          </View>

          {cardTimeText ? (
            <View
              testID={`bot-task-time-${task.taskId}`}
              style={[
                styles.metaChip,
                styles.metaChipBorderless,
                { backgroundColor: subtleChipBg },
              ]}
            >
              <Icon name="Clock" size={10} color={theme.colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {cardTimeText}
              </Text>
            </View>
          ) : null}

          {reopenCount > 0 ? (
            <View
              style={[
                styles.metaChip,
                styles.metaChipBorderless,
                { backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.14) },
              ]}
            >
              <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                {t("bots.tasksReopenHistoryCount", { count: reopenCount })}
              </Text>
            </View>
          ) : null}

          {showPendingRollup ? (
            <View
              testID={`bot-task-pending-rollup-${task.taskId}`}
              style={[
                styles.metaChip,
                styles.metaChipBorderless,
                { backgroundColor: withColorAlpha(theme.colors.accent, 0.12) },
              ]}
            >
              <Icon name="Clock" size={10} color={theme.colors.accent} />
              <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.accent }}>
                {t("bots.tasksProgressPendingRollup")}
              </Text>
            </View>
          ) : null}

          <BotTaskDecisionChip
            taskId={task.taskId}
            summary={task.autoDecisionSummary}
            theme={theme}
          />
        </View>

        {isMenuOpen ? (
          <View
            testID={`bot-task-more-menu-${task.taskId}`}
            style={[
              styles.moreMenuRow,
              {
                backgroundColor: subtleBlockBg,
              },
            ]}
          >
            {taskCanEdit && hostEntry.updateBotTask ? (
              <Pressable
                testID={`bot-task-edit-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  setOpenMenuTaskId(null);
                  setEditingTask(task);
                  setEditorOpen(true);
                }}
                style={[
                  styles.menuActionBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Pencil" size={11} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksEditAction")}
                </Text>
              </Pressable>
            ) : null}

            {taskCanEdit && hostEntry.updateBotTask ? (
              <Pressable
                testID={`bot-task-bind-thread-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  setOpenMenuTaskId(null);
                  setEditingTask(task);
                  setEditorOpen(true);
                }}
                style={[
                  styles.menuActionBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Link" size={11} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksBindThreadAction")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              testID={`bot-task-flow-btn-${task.taskId}`}
              accessibilityRole="button"
              onPress={() => {
                setOpenMenuTaskId(null);
                handleOpenTaskFlow(task);
              }}
              style={[
                styles.menuActionBtn,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="GitBranch" size={11} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                {t("bots.tasksOpenFlowAction")}
              </Text>
            </Pressable>

            {taskCanEdit && hostEntry.updateBotTask && !isClosed ? (
              <Pressable
                testID={`bot-task-menu-done-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  setOpenMenuTaskId(null);
                  void runTaskStatusUpdate(task, "done");
                }}
                style={[
                  styles.menuActionBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Check" size={11} color={theme.colors.statusSuccess} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksMarkDoneAction")}
                </Text>
              </Pressable>
            ) : null}

            {taskCanEdit && hostEntry.updateBotTask && !isClosed && task.status !== "blocked" ? (
              <Pressable
                testID={`bot-task-menu-blocked-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  setOpenMenuTaskId(null);
                  void runTaskStatusUpdate(task, "blocked");
                }}
                style={[
                  styles.menuActionBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Ban" size={11} color={theme.colors.statusDanger} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksMarkBlockedAction")}
                </Text>
              </Pressable>
            ) : null}

            {taskCanEdit && hostEntry.updateBotTask && isClosed ? (
              <Pressable
                testID={`bot-task-reopen-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  setOpenMenuTaskId(null);
                  void runTaskStatusUpdate(task, "pending");
                }}
                style={[
                  styles.menuActionBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="RotateCcw" size={11} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksReopenAction")}
                </Text>
              </Pressable>
            ) : null}

            {taskCanEdit && hostEntry.updateBotTask && !isClosed ? (
              <Pressable
                testID={`bot-task-cancel-btn-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  setOpenMenuTaskId(null);
                  void runTaskStatusUpdate(task, "cancelled");
                }}
                style={[
                  styles.menuActionBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("bots.tasksCancelAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {task.summary ? (
          <Text numberOfLines={2} style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
            {task.summary}
          </Text>
        ) : null}

        {showBlocker ? (
          <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
            {t("bots.tasksBlockedLabel", { reason: task.blockedReason! })}
          </Text>
        ) : null}

        {hasRootSubtree && subtree ? (
          <View
            testID={`bot-task-progress-root-${task.taskId}`}
            style={[styles.progressBlock, { backgroundColor: subtleBlockBg }]}
          >
            <Text
              testID={`bot-task-progress-tasks-label-${task.taskId}`}
              style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}
            >
              {t("bots.tasksProgressTasksLine", {
                done: subtree.done,
                total: subtree.effectiveTotal,
              })}
            </Text>
            <View
              testID={`bot-task-progress-bar-${task.taskId}`}
              style={[styles.progressTrack, { backgroundColor: theme.colors.surface2 }]}
            >
              <View
                style={[
                  styles.progressFill,
                  {
                    width: `${getRatioPct(subtree.done, subtree.effectiveTotal)}%`,
                    backgroundColor:
                      subtree.blocked > 0 ? theme.colors.statusDanger : theme.colors.statusSuccess,
                  },
                ]}
              />
            </View>
            <Text
              testID={`bot-task-progress-runs-subtitle-${task.taskId}`}
              style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
            >
              {t("bots.tasksProgressRunsSubtitle", {
                done: execTotals.done,
                total: execTotals.total,
              })}
            </Text>
            <View style={styles.chipLineRow}>
              {subtree.blockedReasons.length > 0 ? (
                <View
                  testID={`bot-task-subtree-blocker-${task.taskId}`}
                  style={[
                    styles.metaChip,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.statusDanger,
                    },
                  ]}
                >
                  <Icon name="AlertTriangle" size={10} color={theme.colors.statusDanger} />
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 10, color: theme.colors.statusDanger }}
                  >
                    {`${subtree.blockedReasons[0]!.ownerBotName}: ${subtree.blockedReasons[0]!.reason}`}
                  </Text>
                </View>
              ) : null}

              {subtree.blockedReasons.length === 0 && subtree.blocked > 0 ? (
                <View
                  testID={`bot-task-subtree-blocker-generic-${task.taskId}`}
                  style={[
                    styles.metaChip,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.statusDanger,
                    },
                  ]}
                >
                  <Icon name="AlertTriangle" size={10} color={theme.colors.statusDanger} />
                  <Text style={{ fontSize: 10, color: theme.colors.statusDanger }}>
                    {t("bots.tasksSubtreeBlockedCount", { count: subtree.blocked })}
                  </Text>
                </View>
              ) : null}

              {subtree.cancelled > 0 ? (
                <View
                  testID={`bot-task-cancelled-chip-${task.taskId}`}
                  style={[
                    styles.metaChip,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                    {t("bots.tasksProgressCancelledChip", { count: subtree.cancelled })}
                  </Text>
                </View>
              ) : null}

              {subtree.truncated ? (
                <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                  {t("bots.tasksSubtreeTruncatedHint")}
                </Text>
              ) : null}
            </View>
          </View>
        ) : null}

        {isChildTask ? (
          <View testID={`bot-task-progress-child-${task.taskId}`} style={styles.chipLineRow}>
            <View
              style={[
                styles.metaChip,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <View style={[styles.statusDot, { backgroundColor: statusTone }]} />
              {runtimeChip ? (
                <View style={[styles.statusDot, { backgroundColor: runtimeChip.color }]} />
              ) : null}
              <Text style={{ fontSize: 10, color: theme.colors.foreground }}>
                {t("bots.tasksProgressSelfChip", {
                  done: progress?.self.acceptanceDone ?? 0,
                  total: progress?.self.acceptanceTotal ?? 0,
                })}
              </Text>
            </View>
            {(subtree && subtree.total > 0) || execTotals.total > 0 ? (
              <Pressable
                testID={`bot-task-child-subtree-chip-${task.taskId}`}
                accessibilityRole="button"
                onPress={() => handleSelectOrToggleTask(task.taskId)}
                style={[
                  styles.metaChip,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent },
                ]}
              >
                <Icon name="Layers" size={10} color={theme.colors.accent} />
                <Text style={{ fontSize: 10, color: theme.colors.accent }}>
                  {t("bots.tasksProgressSubtreeChip", {
                    tasks: translateCount(
                      t,
                      subtree?.total ?? 0,
                      "bots.tasksSubtreeTaskCountOne",
                      "bots.tasksSubtreeTaskCount",
                    ),
                    runs: translateCount(
                      t,
                      execTotals.total,
                      "bots.tasksSubtreeRunCountOne",
                      "bots.tasksSubtreeRunCount",
                    ),
                  })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {resolvedThreads.length > 0
          ? (() => {
              const primaryThr =
                resolvedThreads.find((thr) => thr.relation === "source") ?? resolvedThreads[0]!;
              const extraCount = resolvedThreads.length - 1;
              if (
                options?.groupThreadId &&
                primaryThr.threadId === options.groupThreadId &&
                extraCount === 0
              ) {
                return null;
              }
              const lifecycleMeta = getThreadLifecycleMeta(primaryThr, theme);
              const showThreadLifecycleChip =
                primaryThr.lifecycleState === "archived" ||
                primaryThr.lifecycleState === "ready_to_archive";
              const threadRowBody = (
                <>
                  <Icon
                    name="MessageSquare"
                    size={11}
                    color={
                      primaryThr.lifecycleState === "active"
                        ? theme.colors.foregroundMuted
                        : lifecycleMeta.color
                    }
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 11,
                      fontWeight: "500",
                      color: theme.colors.foreground,
                      flexShrink: 1,
                    }}
                  >
                    {primaryThr.title}
                  </Text>
                  <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                    {t(getThreadKindLabelKey(primaryThr.kind))}
                  </Text>
                  {showThreadLifecycleChip ? (
                    <View
                      style={[
                        styles.threadStateChip,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: lifecycleMeta.color,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: "600",
                          color: lifecycleMeta.color,
                        }}
                      >
                        {t(lifecycleMeta.labelKey)}
                      </Text>
                    </View>
                  ) : null}
                  {extraCount > 0 ? (
                    <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                      {t("bots.tasksLinkedThreadsMore", { count: extraCount })}
                    </Text>
                  ) : null}
                </>
              );
              const threadTargetBotId =
                threadSummaryById.get(primaryThr.threadId)?.botId?.trim() ||
                primaryThr.botId?.trim() ||
                null;
              const canOpenLinkedThread = canNavigateToThread(
                primaryThr.threadId,
                threadTargetBotId,
              );
              return canOpenLinkedThread ? (
                <Pressable
                  testID={`bot-task-linked-thread-${task.taskId}`}
                  accessibilityRole="button"
                  hitSlop={4}
                  onPress={() => openTaskThread(primaryThr.threadId, threadTargetBotId)}
                  style={({ pressed }) => [
                    styles.linkedThreadBar,
                    webNoOutlineStyle,
                    {
                      backgroundColor: subtleBlockBg,
                      opacity: pressed ? 0.78 : 1,
                    },
                  ]}
                >
                  {threadRowBody}
                </Pressable>
              ) : (
                <View
                  testID={`bot-task-linked-thread-${task.taskId}`}
                  style={[
                    styles.linkedThreadBar,
                    {
                      backgroundColor: subtleBlockBg,
                    },
                  ]}
                >
                  {threadRowBody}
                </View>
              );
            })()
          : null}

        {(callerBotId && hostEntry.hostId) ||
        (outboundTarget && hostEntry.hostId) ||
        showAttachRootBtn ||
        showInlineOpenThreadBtn ? (
          <View style={styles.actionRow}>
            {callerBotId && hostEntry.hostId ? (
              <Pressable
                testID={`bot-task-jump-caller-${task.taskId}`}
                accessibilityRole="button"
                onPress={() =>
                  handleJumpToBotTask(callerBotId, task.parentTaskId ?? task.taskId, "outbound")
                }
                style={[
                  styles.jumpBtn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="ArrowUpRight" size={10} color={theme.colors.accent} />
                <Text style={{ fontSize: 10, fontWeight: "500", color: theme.colors.accent }}>
                  {t("bots.tasksJumpToCallerBot")}
                </Text>
              </Pressable>
            ) : null}

            {outboundTarget && hostEntry.hostId ? (
              <Pressable
                testID={`bot-task-jump-target-${task.taskId}`}
                accessibilityRole="button"
                onPress={() =>
                  handleJumpToBotTask(outboundTarget.botId, outboundTarget.taskId, "received")
                }
                style={[
                  styles.jumpBtn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="ArrowUpRight" size={10} color={theme.colors.accent} />
                <Text style={{ fontSize: 10, fontWeight: "500", color: theme.colors.accent }}>
                  {t("bots.tasksJumpToTargetBot")}
                </Text>
              </Pressable>
            ) : null}

            {showAttachRootBtn ? (
              <Pressable
                testID={`bot-task-attach-root-btn-${task.taskId}`}
                accessibilityRole="button"
                onPress={() => openAttachRootModal(task)}
                style={[
                  styles.jumpBtn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent },
                ]}
              >
                <Icon name="Link" size={10} color={theme.colors.accent} />
                <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.accent }}>
                  {t("bots.tasksLegacyAttachRootAction")}
                </Text>
              </Pressable>
            ) : null}

            {showInlineOpenThreadBtn && preferredThread ? (
              <Pressable
                testID={`bot-task-open-thread-${task.taskId}`}
                accessibilityRole="button"
                onPress={() => openTaskThread(preferredThread.threadId, preferredThread.botId)}
                style={[
                  styles.jumpBtn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="ExternalLink" size={10} color={theme.colors.accent} />
                <Text style={{ fontSize: 10, fontWeight: "500", color: theme.colors.foreground }}>
                  {t("bots.tasksOpenThreadAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {hasPendingPermission ? (
          <View
            testID={`bot-task-permission-alert-${task.taskId}`}
            style={[
              styles.driftBox,
              {
                backgroundColor: dangerTintBg,
                borderColor: dangerTintBorder,
                borderLeftColor: theme.colors.statusDanger,
              },
            ]}
          >
            <View style={styles.driftTitleRow}>
              <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "600",
                  color: alertTitleColor,
                  flex: 1,
                }}
              >
                {translateCount(
                  t,
                  totalPendingPerms,
                  "bots.tasksPendingPermissionTitleOne",
                  "bots.tasksPendingPermissionTitle",
                )}
              </Text>
            </View>
            <View style={styles.actionRow}>
              {canOpenPreferredThread && preferredThread ? (
                <Pressable
                  testID={`bot-task-open-thread-${task.taskId}`}
                  accessibilityRole="button"
                  onPress={() => openTaskThread(preferredThread.threadId, preferredThread.botId)}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.statusDanger,
                      borderColor: theme.colors.statusDanger,
                    },
                  ]}
                >
                  <Icon name="ExternalLink" size={11} color={dangerFg} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: dangerFg }}>
                    {t("bots.tasksOpenThreadAction")}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                testID={`bot-task-perm-flow-${task.taskId}`}
                accessibilityRole="button"
                onPress={() => handleOpenTaskFlow(task)}
                style={[
                  styles.actionBtn,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="GitBranch" size={11} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("bots.tasksOpenFlowAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {isDriftAlert ? (
          <View
            testID={`bot-task-drift-alert-${task.taskId}`}
            style={[
              styles.driftBox,
              {
                backgroundColor: dangerTintBg,
                borderColor: dangerTintBorder,
                borderLeftColor: theme.colors.statusDanger,
              },
            ]}
          >
            <View style={styles.driftTitleRow}>
              <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "600",
                  color: alertTitleColor,
                  flex: 1,
                }}
              >
                {task.driftReason === "execution_failed_or_closed"
                  ? t("bots.tasksDriftFailedTitle")
                  : t("bots.tasksDriftTitle")}
              </Text>
            </View>
            <View style={styles.actionRow}>
              {taskCanEdit && hostEntry.updateBotTask ? (
                <Pressable
                  testID={`bot-task-drift-done-${task.taskId}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => void runTaskStatusUpdate(task, "done")}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.statusSuccess,
                      borderColor: theme.colors.statusSuccess,
                      opacity: isBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="Check" size={11} color={successFg} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: successFg }}>
                    {t("bots.tasksMarkDoneAction")}
                  </Text>
                </Pressable>
              ) : null}
              {canOpenPreferredThread && preferredThread ? (
                <Pressable
                  testID={`bot-task-open-thread-${task.taskId}`}
                  accessibilityRole="button"
                  onPress={() => openTaskThread(preferredThread.threadId, preferredThread.botId)}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="ExternalLink" size={11} color={theme.colors.foreground} />
                  <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                    {t("bots.tasksOpenThreadAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}

        {isPendingConfirm && !hasPendingPermission ? (
          <View
            testID={`bot-task-pending-confirm-${task.taskId}`}
            style={[
              styles.driftBox,
              {
                backgroundColor: subtleBlockBg,
                borderLeftColor: theme.colors.statusWarning,
              },
            ]}
          >
            <View style={styles.driftTitleRow}>
              <Icon name="Clock" size={13} color={theme.colors.foregroundMuted} />
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "500",
                  color: theme.colors.foregroundMuted,
                  flex: 1,
                }}
              >
                {task.driftReason === "subtree_finished_unconfirmed"
                  ? t("bots.tasksPendingRollupConfirmTitle")
                  : t("bots.tasksPendingConfirmTitle")}
              </Text>
            </View>
            <View style={styles.actionRow}>
              {taskCanEdit && hostEntry.updateBotTask ? (
                <Pressable
                  testID={`bot-task-confirm-done-${task.taskId}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => void runTaskStatusUpdate(task, "done")}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.accent,
                      borderColor: theme.colors.accent,
                      opacity: isBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="Check" size={11} color={accentFg} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                    {t("bots.tasksMarkDoneAction")}
                  </Text>
                </Pressable>
              ) : null}
              {canOpenPreferredThread && preferredThread ? (
                <Pressable
                  testID={`bot-task-open-thread-${task.taskId}`}
                  accessibilityRole="button"
                  onPress={() => openTaskThread(preferredThread.threadId, preferredThread.botId)}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="ExternalLink" size={11} color={theme.colors.foregroundMuted} />
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t("bots.tasksOpenThreadAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}

        {taskCanEdit && isConfirmingForce ? (
          <View
            testID={`bot-task-force-confirm-${task.taskId}`}
            style={[
              styles.driftBox,
              {
                backgroundColor: warningTintBg,
                borderColor: warningTintBorder,
                borderLeftColor: theme.colors.statusWarning,
              },
            ]}
          >
            <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
              {translateCount(
                t,
                task.unmetDependencies.length,
                "bots.tasksConfirmForceDispatchTitleOne",
                "bots.tasksConfirmForceDispatchTitle",
              )}
            </Text>
            <View style={styles.actionRow}>
              <Pressable
                testID={`bot-task-force-confirm-yes-${task.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void runDispatchNow(task, true)}
                style={[
                  styles.actionBtn,
                  {
                    backgroundColor: theme.colors.statusWarning,
                    borderColor: theme.colors.statusWarning,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, fontWeight: "600", color: warningFg }}>
                  {t("bots.tasksConfirmForceDispatchAction")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => setConfirmForceDispatchId(null)}
                style={[
                  styles.actionBtn,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("bots.cancelAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {renderPrimaryAction()}

        {isExpanded ? (
          <View
            testID={`bot-task-detail-${task.taskId}`}
            style={[
              styles.detailContainer,
              {
                borderTopColor: withColorAlpha(theme.colors.border, 0.7),
                borderLeftColor: withColorAlpha(theme.colors.accent, 0.55),
              },
            ]}
          >
            {renderTaskDetailSections(task)}
          </View>
        ) : null}
      </View>
    );
  };

  const selectedTaskRecord = useMemo<BotTaskRecord | null>(() => {
    if (!selectedTaskId) return null;
    return (
      visibleTasks.find((item) => item.taskId === selectedTaskId) ??
      tasks.find((item) => item.taskId === selectedTaskId) ??
      taskDetailById[selectedTaskId]?.task ??
      null
    );
  }, [selectedTaskId, taskDetailById, tasks, visibleTasks]);

  const renderControlsBar = () => (
    <View style={styles.controlsBarWrap}>
      {/* Row 1: Received / Outbound + Graph + Pop-out + New */}
      <View style={styles.directionHeaderRow}>
        <View
          style={[
            styles.directionBar,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          {(
            [
              {
                id: "received" as const,
                label: t("bots.tasksDirectionReceived"),
              },
              {
                id: "outbound" as const,
                label: t("bots.tasksDirectionOutbound"),
              },
            ] as const
          ).map((item) => {
            const active = direction === item.id;
            return (
              <Pressable
                key={item.id}
                testID={`bot-tasks-direction-${item.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  if (direction === item.id) return;
                  setOpenMenuTaskId(null);
                  setExpandedTaskId(null);
                  setSelectedTaskId(null);
                  setDirection(item.id);
                }}
                style={[
                  styles.directionBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: active ? theme.colors.surface2 : "transparent",
                    borderColor: active ? theme.colors.accent : "transparent",
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: active ? "600" : "500",
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.headerActions}>
          {onPopOutFullScreen ? (
            <Pressable
              testID="bot-tasks-popout-btn"
              accessibilityRole="button"
              accessibilityLabel={t("bots.tasksPopOutA11y")}
              hitSlop={4}
              onPress={onPopOutFullScreen}
              style={[
                styles.popOutBtn,
                webNoOutlineStyle,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="ArrowUpRight" size={11} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}>
                {t("bots.tasksPopOutAction")}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="bot-tasks-open-graph-btn"
            accessibilityRole="button"
            accessibilityLabel={t("bots.openGraphAction")}
            hitSlop={4}
            onPress={handleOpenTopologyGraph}
            style={[
              styles.iconBtn,
              webNoOutlineStyle,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="GitMerge" size={13} color={theme.colors.accent} />
          </Pressable>
          {canCreateNewTask ? (
            <Pressable
              testID="bot-tasks-new-btn"
              accessibilityRole="button"
              onPress={() => {
                setOpenMenuTaskId(null);
                setEditingTask(null);
                setEditorOpen(true);
              }}
              style={[
                styles.newBtn,
                webNoOutlineStyle,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Icon name="Plus" size={11} color={accentFg} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                {t("bots.tasksNewAction")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Row 2: Thread scope switch (when opened from a thread) + Filter chips */}
      {hasThreadContext ? (
        <View
          testID="bot-tasks-thread-scope-bar"
          style={[styles.threadScopeBar, { backgroundColor: theme.colors.surface1 }]}
        >
          {(
            [
              {
                id: "thread" as const,
                label:
                  tasks.length > 0
                    ? `${t("bots.tasksScopeCurrentThread")} (${threadScopedTasks.length})`
                    : t("bots.tasksScopeCurrentThread"),
              },
              {
                id: "all" as const,
                label:
                  tasks.length > 0
                    ? `${t("bots.tasksScopeAllThreads")} (${tasks.length})`
                    : t("bots.tasksScopeAllThreads"),
              },
            ] as const
          ).map((item) => {
            const active = threadScopeMode === item.id;
            return (
              <Pressable
                key={item.id}
                testID={`bot-tasks-thread-scope-${item.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  if (threadScopeMode === item.id) return;
                  setOpenMenuTaskId(null);
                  setThreadScopeMode(item.id);
                }}
                style={({ pressed }) => [
                  styles.threadScopeBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: active ? theme.colors.surface2 : "transparent",
                    borderColor: active ? withColorAlpha(theme.colors.accent, 0.55) : "transparent",
                    opacity: pressed ? 0.78 : 1,
                  },
                ]}
              >
                <Icon
                  name={item.id === "thread" ? "MessageSquare" : "Layers"}
                  size={11}
                  color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: active ? "600" : "500",
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Row 3: Filter chips */}
      <View style={styles.filterGroup}>
        {filterChips.map((chip) => {
          const active = filter === chip.id;
          const isDriftWarn = chip.id === "drift" && urgentReviewCount > 0;
          const isQuietDrift = chip.id === "drift" && totalReviewCount === 0 && !active;
          let chipBorderColor = theme.colors.border;
          if (isDriftWarn) {
            chipBorderColor = theme.colors.statusDanger;
          } else if (active) {
            chipBorderColor = theme.colors.accent;
          }
          let chipTextColor = theme.colors.foregroundMuted;
          if (isDriftWarn) {
            chipTextColor = theme.colors.statusDanger;
          } else if (active) {
            chipTextColor = theme.colors.foreground;
          }
          return (
            <Pressable
              key={chip.id}
              testID={`bot-tasks-filter-${chip.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => {
                setOpenMenuTaskId(null);
                setFilter(chip.id);
              }}
              style={[
                styles.chipBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: chipBorderColor,
                  opacity: isQuietDrift ? 0.72 : 1,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                  color: chipTextColor,
                }}
              >
                {chip.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Compact sort switcher & current rule hint */}
      <View testID="bot-tasks-sort-bar" style={styles.sortBar}>
        <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
          {t("bots.tasksSortLabel")}
        </Text>
        {(
          [
            { id: "default" as const, labelKey: "bots.tasksSortDefault" as const },
            { id: "updated" as const, labelKey: "bots.tasksSortUpdated" as const },
            { id: "created" as const, labelKey: "bots.tasksSortCreated" as const },
            { id: "priority" as const, labelKey: "bots.tasksSortPriority" as const },
          ] as const
        ).map((item) => {
          const active = sortMode === item.id;
          return (
            <Pressable
              key={item.id}
              testID={`bot-tasks-sort-${item.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setSortMode(item.id)}
              style={[
                styles.sortChipBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 10,
                  fontWeight: active ? "600" : "400",
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                }}
              >
                {t(item.labelKey)}
              </Text>
            </Pressable>
          );
        })}
        {sortMode === "default" ? (
          <Text
            testID="bot-tasks-sort-hint"
            numberOfLines={1}
            style={{ fontSize: 10, color: theme.colors.foregroundMuted, flexShrink: 1 }}
          >
            {t("bots.tasksSortDefaultHint")}
          </Text>
        ) : null}
      </View>

      {showSearchBox ? (
        <View
          style={[
            styles.searchBox,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
          <TextInput
            testID="bot-tasks-search-input"
            value={searchDraft}
            onChangeText={setSearchDraft}
            placeholder={t("bots.tasksSearchPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[styles.searchInput, { color: theme.colors.foreground }]}
            {...(Platform.OS === "web"
              ? ({
                  onCompositionStart: () => setIsComposing(true),
                  onCompositionEnd: () => setIsComposing(false),
                } as Record<string, unknown>)
              : {})}
          />
          {searchDraft.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => {
                setSearchDraft("");
                setSearchQuery("");
              }}
            >
              <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );

  const renderListFeed = () => (
    <View style={styles.listFeedGap}>
      {lingeringNotice && lingeringNotice.agents.length > 0 ? (
        <View
          testID="bot-tasks-lingering-banner"
          style={[
            styles.driftBox,
            {
              backgroundColor: lingeringNotice.agents.some(
                (a) => a.runtimeStatus === "waiting_permission",
              )
                ? `${theme.colors.statusDanger}14`
                : `${theme.colors.statusWarning}14`,
              borderColor: lingeringNotice.agents.some(
                (a) => a.runtimeStatus === "waiting_permission",
              )
                ? theme.colors.statusDanger
                : theme.colors.statusWarning,
            },
          ]}
        >
          <View style={styles.driftTitleRow}>
            <Icon
              name="AlertTriangle"
              size={13}
              color={
                lingeringNotice.agents.some((a) => a.runtimeStatus === "waiting_permission")
                  ? theme.colors.statusDanger
                  : theme.colors.statusWarning
              }
            />
            <Text
              numberOfLines={2}
              style={{
                flex: 1,
                fontSize: 11,
                fontWeight: "600",
                color: theme.colors.foreground,
              }}
            >
              {t("bots.tasksLingeringBannerTitle", {
                title: lingeringNotice.taskTitle,
                count: lingeringNotice.agents.length,
              })}
            </Text>
            <Pressable
              testID="bot-tasks-lingering-dismiss-btn"
              accessibilityRole="button"
              accessibilityLabel={t("bots.tasksLingeringDismissAction")}
              hitSlop={4}
              onPress={() => {
                lingeringSeqRef.current += 1;
                setLingeringNotice(null);
                setArchivingLingering(false);
              }}
            >
              <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
          <View style={{ gap: 2 }}>
            {lingeringNotice.agents.slice(0, 5).map((agent) => {
              const details = [
                agent.runtimeStatus,
                ...(agent.protectedReason ? [agent.protectedReason] : []),
                ...(agent.error ? [agent.error] : []),
              ].join(", ");
              return (
                <Text
                  key={agent.agentId}
                  numberOfLines={1}
                  style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                >
                  {`• ${agent.title || agent.agentId} (${details})`}
                </Text>
              );
            })}
          </View>
          {(() => {
            const eligibleCount = lingeringNotice.agents.filter(
              (a) => a.protectedReason === null && !a.archived,
            ).length;
            if (
              !lingeringNotice.canEdit ||
              !actorMemberId ||
              !hostEntry.updateBotTask ||
              eligibleCount === 0
            ) {
              return null;
            }
            return (
              <View style={styles.actionRow}>
                <Pressable
                  testID="bot-tasks-lingering-archive-btn"
                  accessibilityRole="button"
                  disabled={archivingLingering || Boolean(mutatingTaskId)}
                  onPress={() => {
                    if (!hostEntry.updateBotTask || !actorMemberId || archivingLingering) return;
                    const seq = ++lingeringSeqRef.current;
                    const capturedTargetKey = activeTargetKey;
                    const targetTaskId = lingeringNotice.taskId;
                    const targetTaskTitle = lingeringNotice.taskTitle;
                    const targetCanEdit = lingeringNotice.canEdit;
                    const isCurrent = () =>
                      mountedRef.current &&
                      seq === lingeringSeqRef.current &&
                      activeTargetRef.current === capturedTargetKey;
                    setArchivingLingering(true);
                    void hostEntry
                      .updateBotTask({
                        actorMemberId,
                        taskId: targetTaskId,
                        archiveLingeringAgents: true,
                      })
                      .then((res) => {
                        if (!isCurrent()) return;
                        const returned = res.lingeringAgents ?? [];
                        const remaining = returned.filter((a) => !a.archived);
                        const archivedCount = returned.filter((a) => a.archived).length;
                        const failedOrUnavailable = remaining.filter(
                          (a) => Boolean(a.error) || a.protectedReason === "live_unavailable",
                        );
                        if (archivedCount > 0) {
                          toast.show(
                            t("bots.tasksLingeringArchivedToast", { count: archivedCount }),
                            { variant: "success" },
                          );
                        } else if (failedOrUnavailable.length > 0) {
                          toast.error(
                            t("bots.tasksLingeringArchiveFailedToast", {
                              count: failedOrUnavailable.length,
                              reason:
                                failedOrUnavailable[0]!.error ||
                                failedOrUnavailable[0]!.protectedReason ||
                                "live_unavailable",
                            }),
                          );
                        }
                        if (remaining.length > 0) {
                          setLingeringNotice({
                            taskId: targetTaskId,
                            taskTitle: targetTaskTitle,
                            canEdit: targetCanEdit,
                            agents: remaining,
                          });
                        } else {
                          setLingeringNotice(null);
                        }
                        emitChanged();
                        void loadTasks({ silent: true });
                      })
                      .catch((error) => {
                        if (!isCurrent()) return;
                        toast.error(
                          t("bots.toastError", {
                            error: error instanceof Error ? error.message : String(error),
                          }),
                        );
                      })
                      .finally(() => {
                        if (isCurrent()) {
                          setArchivingLingering(false);
                        }
                      });
                  }}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="Archive" size={11} color={theme.colors.foreground} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
                    {t("bots.tasksLingeringArchiveAction", { count: eligibleCount })}
                  </Text>
                </Pressable>
              </View>
            );
          })()}
        </View>
      ) : null}

      {loading && tasks.length === 0 ? <Loading /> : null}

      {loadError && tasks.length > 0 ? (
        <View
          testID="bot-tasks-load-error-banner"
          style={[
            styles.driftBox,
            {
              backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.13),
              borderColor: withColorAlpha(theme.colors.statusDanger, 0.28),
            },
          ]}
        >
          <View style={styles.driftTitleRow}>
            <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
            <Text
              numberOfLines={2}
              style={{
                flex: 1,
                fontSize: 11,
                fontWeight: "600",
                color: isDarkSurface(theme.colors.surface0)
                  ? theme.colors.statusDanger
                  : theme.colors.foreground,
              }}
            >
              {t("bots.tasksLoadErrorTitle")}: {loadError}
            </Text>
            <Pressable
              testID="bot-tasks-retry-btn"
              accessibilityRole="button"
              onPress={() => void loadTasks()}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="RefreshCw" size={11} color={theme.colors.foreground} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
                {t("bots.tasksRetryAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {loadError && !loading && tasks.length === 0 ? (
        <View
          testID="bot-tasks-load-error-empty"
          style={[
            styles.emptyBox,
            {
              backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.13),
              borderColor: withColorAlpha(theme.colors.statusDanger, 0.28),
            },
          ]}
        >
          <View style={styles.driftTitleRow}>
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
            <Text
              style={{
                flex: 1,
                fontSize: 12,
                fontWeight: "600",
                color: isDarkSurface(theme.colors.surface0)
                  ? theme.colors.statusDanger
                  : theme.colors.foreground,
              }}
            >
              {t("bots.tasksLoadErrorTitle")}
            </Text>
          </View>
          <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, lineHeight: 16 }}>
            {loadError}
          </Text>
          <View style={styles.emptyActions}>
            <Pressable
              testID="bot-tasks-retry-btn"
              accessibilityRole="button"
              onPress={() => void loadTasks()}
              style={[
                styles.actionBtn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Icon name="RefreshCw" size={11} color={accentFg} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                {t("bots.tasksRetryAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {!loadError &&
      !loading &&
      isThreadFiltered &&
      visibleTasks.length === 0 &&
      (direction !== "outbound" || visibleLegacyDelegations.length === 0) &&
      (tasks.length > 0 || (direction === "outbound" && legacyUnlinkedDelegations.length > 0)) ? (
        <View
          testID="bot-tasks-empty-thread-scope"
          style={[styles.emptyBox, { backgroundColor: theme.colors.surface1 }]}
        >
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, lineHeight: 17 }}>
            {t("bots.tasksEmptyCurrentThread")}
          </Text>
          <View style={styles.emptyActions}>
            <Pressable
              testID="bot-tasks-switch-all-threads-btn"
              accessibilityRole="button"
              onPress={() => setThreadScopeMode("all")}
              style={[
                styles.actionBtn,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Layers" size={11} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
                {t("bots.tasksSwitchToAllThreadsAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {!loadError &&
      !loading &&
      direction === "received" &&
      tasks.length === 0 &&
      filter === "active" &&
      !searchQuery ? (
        <View
          testID="bot-tasks-empty-onboarding"
          style={[styles.emptyBox, { backgroundColor: theme.colors.surface1 }]}
        >
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, lineHeight: 17 }}>
            {t(isAllBotsMode ? "bots.tasksEmptyActiveAllBots" : "bots.tasksEmptyActive")}
          </Text>
          <View style={styles.emptyActions}>
            {canCreateNewTask ? (
              <Pressable
                testID="bot-tasks-empty-new-btn"
                accessibilityRole="button"
                onPress={() => {
                  setEditingTask(null);
                  setEditorOpen(true);
                }}
                style={[
                  styles.actionBtn,
                  { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                ]}
              >
                <Icon name="Plus" size={11} color={accentFg} />
                <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                  {t("bots.tasksEmptyAddAction")}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              testID="bot-tasks-empty-graph-btn"
              accessibilityRole="button"
              onPress={handleOpenTopologyGraph}
              style={[
                styles.actionBtn,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="GitMerge" size={11} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t("bots.tasksEmptyGraphAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {!loadError &&
      !loading &&
      direction === "outbound" &&
      tasks.length === 0 &&
      legacyUnlinkedDelegations.length === 0 &&
      filter === "active" &&
      !searchQuery ? (
        <View
          testID="bot-tasks-empty-outbound"
          style={[styles.emptyBox, { backgroundColor: theme.colors.surface1 }]}
        >
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, lineHeight: 17 }}>
            {t(isAllBotsMode ? "bots.tasksOutboundEmptyAllBots" : "bots.tasksOutboundEmpty")}
          </Text>
          <View style={styles.emptyActions}>
            <Pressable
              testID="bot-tasks-empty-graph-btn"
              accessibilityRole="button"
              onPress={handleOpenTopologyGraph}
              style={[
                styles.actionBtn,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="GitMerge" size={11} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t("bots.tasksEmptyGraphAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {!loadError &&
      !loading &&
      tasks.length === 0 &&
      (direction !== "outbound" || legacyUnlinkedDelegations.length === 0) &&
      (filter !== "active" || Boolean(searchQuery)) ? (
        <View style={[styles.emptyBox, { backgroundColor: theme.colors.surface1 }]}>
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
            {t("bots.tasksEmptyFiltered")}
          </Text>
        </View>
      ) : null}

      {/* Tier-2: Received grouped by source thread */}
      {direction === "received"
        ? receivedGroups.map((group) => {
            const collapsed = Boolean(collapsedGroupIds[group.key]);
            const triggerMeta = getTriggerSourceMeta(group.triggerSource);
            const canOpenThread = canNavigateToThread(group.threadId, group.threadBotId);
            const runtimeTone = group.liveStatus
              ? getBotRuntimeTone(group.liveStatus, theme)
              : null;
            const showGroupLiveStatus = Boolean(
              group.liveStatus && group.liveStatus !== "idle" && runtimeTone,
            );
            const lifecycleMeta = group.primaryThread
              ? getThreadLifecycleMeta(group.primaryThread, theme)
              : null;
            const showGroupLifecycleChip =
              !showGroupLiveStatus &&
              group.primaryThread?.lifecycleState === "archived" &&
              Boolean(lifecycleMeta);
            const headerMainContent = (
              <>
                <View
                  style={[
                    styles.metaChip,
                    styles.metaChipBorderless,
                    { backgroundColor: withColorAlpha(theme.colors.surface0, 0.78) },
                  ]}
                >
                  <Icon name={triggerMeta.icon} size={10} color={theme.colors.foregroundMuted} />
                  <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foreground }}>
                    {t(triggerMeta.labelKey)}
                  </Text>
                </View>
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 11,
                    fontWeight: "600",
                    color: theme.colors.foreground,
                  }}
                >
                  {group.title}
                </Text>
                {showGroupLiveStatus && group.liveStatus && runtimeTone ? (
                  <View
                    style={[
                      styles.runtimeBadge,
                      { backgroundColor: theme.colors.surface0, borderColor: runtimeTone },
                    ]}
                  >
                    <View style={[styles.statusDot, { backgroundColor: runtimeTone }]} />
                    <Text style={{ fontSize: 10, color: runtimeTone }}>
                      {t(getBotRuntimeStatusLabelKey(group.liveStatus))}
                    </Text>
                  </View>
                ) : null}
                {showGroupLifecycleChip && lifecycleMeta ? (
                  <View
                    style={[
                      styles.metaChip,
                      { backgroundColor: theme.colors.surface0, borderColor: lifecycleMeta.color },
                    ]}
                  >
                    <Text style={{ fontSize: 10, color: lifecycleMeta.color }}>
                      {t(lifecycleMeta.labelKey)}
                    </Text>
                  </View>
                ) : null}
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {`(${group.tasks.length})`}
                </Text>
              </>
            );
            return (
              <View key={group.key} style={styles.groupSection}>
                <View
                  style={[
                    styles.groupHeaderRow,
                    { backgroundColor: withColorAlpha(theme.colors.surface1, 0.72) },
                  ]}
                >
                  <Pressable
                    testID={`bot-tasks-group-toggle-${group.key}`}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: !collapsed }}
                    hitSlop={4}
                    onPress={() => toggleGroupCollapsed(group.key)}
                    style={styles.groupChevronBtn}
                  >
                    <Icon
                      name={collapsed ? "ChevronRight" : "ChevronDown"}
                      size={12}
                      color={theme.colors.foregroundMuted}
                    />
                  </Pressable>
                  {canOpenThread && group.threadId ? (
                    <Pressable
                      testID={`bot-tasks-thread-group-open-${group.threadId}`}
                      accessibilityRole="button"
                      onPress={() => openTaskThread(group.threadId!, group.threadBotId)}
                      style={styles.groupHeaderMain}
                    >
                      {headerMainContent}
                    </Pressable>
                  ) : (
                    <View style={styles.groupHeaderMain}>{headerMainContent}</View>
                  )}
                </View>
                {!collapsed ? (
                  <View
                    style={[
                      styles.groupBody,
                      { borderLeftColor: withColorAlpha(theme.colors.border, 0.55) },
                    ]}
                  >
                    {group.tasks.map((task) =>
                      renderTaskCard(task, { groupThreadId: group.threadId }),
                    )}
                  </View>
                ) : null}
              </View>
            );
          })
        : null}

      {/* Tier-2: Outbound grouped by rootTaskId + collapsible legacy group */}
      {direction === "outbound" ? (
        <>
          {outboundPartitions.rootGroups.map((group) => {
            const collapseKey = `root:${group.rootTaskId}`;
            const collapsed = Boolean(collapsedGroupIds[collapseKey]);
            return (
              <View key={collapseKey} style={styles.groupSection}>
                <View
                  style={[
                    styles.groupHeaderRow,
                    { backgroundColor: withColorAlpha(theme.colors.surface1, 0.72) },
                  ]}
                >
                  <Pressable
                    testID={`bot-tasks-root-group-toggle-${group.rootTaskId}`}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: !collapsed }}
                    onPress={() => toggleGroupCollapsed(collapseKey)}
                    style={styles.groupHeaderMain}
                  >
                    <Icon
                      name={collapsed ? "ChevronRight" : "ChevronDown"}
                      size={12}
                      color={theme.colors.foregroundMuted}
                    />
                    <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 11,
                        fontWeight: "600",
                        color: theme.colors.foreground,
                      }}
                    >
                      {group.title}
                    </Text>
                    <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                      {`(${group.tasks.length})`}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID={`bot-tasks-root-group-flow-${group.rootTaskId}`}
                    accessibilityRole="button"
                    accessibilityLabel={t("bots.tasksOpenFlowAction")}
                    hitSlop={4}
                    onPress={() => handleOpenRootFlow(group.rootTaskId)}
                    style={[
                      styles.groupIconActionBtn,
                      { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                    ]}
                  >
                    <Icon name="GitMerge" size={11} color={theme.colors.accent} />
                  </Pressable>
                </View>
                {!collapsed ? (
                  <View
                    style={[
                      styles.groupBody,
                      { borderLeftColor: withColorAlpha(theme.colors.border, 0.55) },
                    ]}
                  >
                    {group.tasks.map((task) => renderTaskCard(task))}
                  </View>
                ) : null}
              </View>
            );
          })}

          {hasLegacyOutboundItems ? (
            <View style={styles.groupSection}>
              <View
                style={[
                  styles.groupHeaderRow,
                  { backgroundColor: withColorAlpha(theme.colors.surface1, 0.72) },
                ]}
              >
                <Pressable
                  testID="bot-tasks-legacy-group-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: legacyGroupExpanded }}
                  onPress={() => setLegacyGroupExpanded((prev) => !prev)}
                  style={styles.groupHeaderMain}
                >
                  <Icon
                    name={legacyGroupExpanded ? "ChevronDown" : "ChevronRight"}
                    size={12}
                    color={theme.colors.foregroundMuted}
                  />
                  <Icon name="Archive" size={11} color={theme.colors.statusWarning} />
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 11,
                      fontWeight: "600",
                      color: theme.colors.foreground,
                    }}
                  >
                    {t("bots.tasksLegacyUnattachedGroup")}
                  </Text>
                  <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                    {`(${outboundPartitions.unattachedLegacy.length + visibleLegacyDelegations.length})`}
                  </Text>
                </Pressable>
              </View>
              {legacyGroupExpanded ? (
                <View
                  testID="bot-tasks-legacy-group-body"
                  style={[
                    styles.groupBody,
                    { borderLeftColor: withColorAlpha(theme.colors.border, 0.55) },
                  ]}
                >
                  {outboundPartitions.unattachedLegacy.map((task) =>
                    renderTaskCard(task, { isLegacyO2: true }),
                  )}
                  {visibleLegacyDelegations.map((run) => {
                    const statusKey = getAnyBotOrTaskStatusLabelKey(run.status);
                    const durText = formatDurationMs(run.durationMs);
                    const canJumpTarget = Boolean(
                      hostEntry.hostId && run.botId && run.botId !== activeBotId,
                    );
                    return (
                      <View
                        key={run.delegationId}
                        testID={`bot-task-legacy-delegation-${run.delegationId}`}
                        style={[
                          styles.legacyDelegationCard,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderLeftColor: theme.colors.statusWarning,
                          },
                        ]}
                      >
                        <View style={styles.chipLineRow}>
                          <Icon
                            name="ArrowRightLeft"
                            size={11}
                            color={theme.colors.foregroundMuted}
                          />
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontSize: 11,
                              fontWeight: "600",
                              color: theme.colors.foreground,
                            }}
                          >
                            {run.botName}
                          </Text>
                          <View
                            style={[
                              styles.metaChip,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                              {statusKey ? t(statusKey) : run.status}
                            </Text>
                          </View>
                        </View>
                        <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                          {t("bots.tasksLegacyUnlinkedNotice")}
                        </Text>
                        <Text
                          numberOfLines={2}
                          style={{ fontSize: 11, color: theme.colors.foreground }}
                        >
                          {run.taskSummary}
                        </Text>
                        <View style={styles.chipLineRow}>
                          {run.verdict ? (
                            <View
                              style={[
                                styles.metaChip,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: theme.colors.accent,
                                },
                              ]}
                            >
                              <Text style={{ fontSize: 10, color: theme.colors.accent }}>
                                {run.verdict}
                              </Text>
                            </View>
                          ) : null}
                          {durText ? (
                            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                              {durText}
                            </Text>
                          ) : null}
                          <Text
                            style={{
                              fontSize: 10,
                              color: run.callbackDelivered
                                ? theme.colors.statusSuccess
                                : theme.colors.foregroundMuted,
                            }}
                          >
                            {t(
                              run.callbackDelivered
                                ? "bots.tasksDelegationCallbackDelivered"
                                : "bots.tasksDelegationCallbackPending",
                            )}
                          </Text>
                          {canJumpTarget ? (
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => {
                                const runBotName =
                                  run.botName?.trim() ||
                                  getCachedBotName(hostEntry.hostId, run.botId) ||
                                  undefined;
                                openHostBotWorkbench({
                                  hostId: hostEntry.hostId!,
                                  botId: run.botId,
                                  ...(runBotName ? { botName: runBotName } : {}),
                                  threadId: run.botThreadId,
                                  actorMemberId: actorMemberId ?? undefined,
                                });
                              }}
                              style={[
                                styles.jumpBtn,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Icon name="ArrowUpRight" size={10} color={theme.colors.accent} />
                              <Text style={{ fontSize: 10, color: theme.colors.accent }}>
                                {t("bots.tasksJumpToTargetBot")}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </>
      ) : null}
      {nextCursor && !loading && !loadError ? (
        <View style={styles.loadMoreRow}>
          <Pressable
            testID="bot-tasks-load-more-btn"
            accessibilityRole="button"
            disabled={loadingMore}
            onPress={() => void loadMoreTasks()}
            style={[
              styles.actionBtn,
              webNoOutlineStyle,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                opacity: loadingMore ? 0.6 : 1,
              },
            ]}
          >
            <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}>
              {t("bots.tasksLoadMoreAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  const renderModals = () => (
    <>
      {canEdit && attachModalTask && resolveTaskCanEdit(attachModalTask) ? (
        <Modal
          open={Boolean(attachModalTask)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !attachingTaskId) {
              setAttachModalTask(null);
              setAttachRootTargetId("");
            }
          }}
          title={t("bots.tasksAttachRootModalTitle")}
          icon={<Icon name="Link" size={15} color={theme.colors.accent} />}
        >
          <Modal.Content>
            <View testID="bot-task-attach-root-modal" style={styles.attachModalBody}>
              <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                {attachModalTask.title}
              </Text>
              {rootCandidates.length > 0 ? (
                <View style={styles.detailListGap}>
                  {rootCandidates.slice(0, 8).map((cand) => {
                    const selected = attachRootTargetId.trim() === cand.taskId;
                    return (
                      <Pressable
                        key={cand.taskId}
                        testID={`bot-task-attach-candidate-${cand.taskId}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => setAttachRootTargetId(cand.taskId)}
                        style={[
                          styles.childRow,
                          {
                            backgroundColor: selected
                              ? theme.colors.surface2
                              : theme.colors.surface1,
                            borderColor: selected ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            fontSize: 11,
                            fontWeight: selected ? "600" : "400",
                            color: theme.colors.foreground,
                          }}
                        >
                          {cand.title}
                        </Text>
                        <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                          {t(getBotTaskStatusLabelKey(cand.status))}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : (
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("bots.tasksAttachRootEmptyCandidates")}
                </Text>
              )}
              <TextInput
                testID="bot-task-attach-root-input"
                value={attachRootTargetId}
                onChangeText={setAttachRootTargetId}
                placeholder={t("bots.tasksAttachRootSelectPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.noteInput,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
              <View style={styles.attachModalFooter}>
                <Pressable
                  accessibilityRole="button"
                  disabled={Boolean(attachingTaskId)}
                  onPress={() => {
                    setAttachModalTask(null);
                    setAttachRootTargetId("");
                  }}
                  style={[
                    styles.actionBtn,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t("bots.cancelAction")}
                  </Text>
                </Pressable>
                <Pressable
                  testID="bot-task-attach-root-confirm-btn"
                  accessibilityRole="button"
                  disabled={!attachRootTargetId.trim() || Boolean(attachingTaskId)}
                  onPress={() => void handleConfirmAttachRoot()}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.accent,
                      borderColor: theme.colors.accent,
                      opacity: !attachRootTargetId.trim() || attachingTaskId ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                    {t("bots.tasksAttachRootConfirmAction")}
                  </Text>
                </Pressable>
              </View>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}

      {canEdit && editorTargetBot ? (
        <BotTaskEditorModal
          open={editorOpen}
          onOpenChange={setEditorOpen}
          theme={theme}
          hostEntry={hostEntry}
          bot={editorTargetBot}
          actorMemberId={actorMemberId}
          editingTask={editingTask}
          threads={
            bot && editorTargetBot.id === bot.id
              ? threads
              : (botSummaryById.get(editorTargetBot.id)?.threads ?? [])
          }
          archivedThreads={bot && editorTargetBot.id === bot.id ? archivedThreads : []}
          sourceThreadId={bot && editorTargetBot.id === bot.id ? sourceThreadId : null}
          onSaved={(savedTask, meta) => {
            const matchesCurrentSingleBot = Boolean(bot && savedTask.ownerBotId === bot.id);
            const stillSameTarget =
              activeTargetRef.current === activeTargetKey &&
              (isAllBotsMode || matchesCurrentSingleBot);
            if (stillSameTarget && meta?.lingeringAgents && meta.lingeringAgents.length > 0) {
              lingeringSeqRef.current += 1;
              setLingeringNotice({
                taskId: savedTask.taskId,
                taskTitle: savedTask.title,
                canEdit: resolveTaskCanEdit(savedTask),
                agents: meta.lingeringAgents,
              });
            }
            emitChanged();
            void loadTasks({ silent: true });
            if (expandedTaskId === savedTask.taskId || selectedTaskId === savedTask.taskId) {
              void loadTaskDetail(savedTask.taskId, { force: true });
            }
            if (meta?.dispatchedThreadId && onSwitchToThread && matchesCurrentSingleBot) {
              onSwitchToThread(meta.dispatchedThreadId);
            }
          }}
        />
      ) : null}
    </>
  );

  if (layoutMode === "split") {
    return (
      <View testID="bot-tasks-panel" style={styles.splitRoot}>
        <View
          testID="bot-tasks-split-list-pane"
          style={[
            styles.splitListPane,
            { borderRightColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
          ]}
        >
          <View style={styles.splitControlsWrap}>{renderControlsBar()}</View>
          <ScrollView style={styles.flexScroll} contentContainerStyle={styles.splitListContent}>
            {renderListFeed()}
          </ScrollView>
        </View>
        <View
          testID="bot-tasks-split-detail-pane"
          style={[styles.splitDetailPane, { backgroundColor: theme.colors.surface0 }]}
        >
          <ScrollView style={styles.flexScroll} contentContainerStyle={styles.splitDetailContent}>
            {selectedTaskRecord ? (
              renderStandaloneDetailPane(selectedTaskRecord)
            ) : (
              <View
                testID="bot-tasks-split-detail-empty"
                style={[
                  styles.detailEmptyCard,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="ListChecks" size={18} color={theme.colors.foregroundMuted} />
                <Text
                  style={{ fontSize: 12, color: theme.colors.foregroundMuted, textAlign: "center" }}
                >
                  {t("bots.tasksDetailEmptySelection")}
                </Text>
              </View>
            )}
          </ScrollView>
        </View>
        {renderModals()}
      </View>
    );
  }

  if (layoutMode === "drilldown") {
    return (
      <View testID="bot-tasks-panel" style={styles.drilldownRoot}>
        {selectedTaskRecord ? (
          <>
            <View
              testID="bot-tasks-drilldown-header"
              style={[
                styles.drilldownHeader,
                {
                  borderBottomColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Pressable
                testID="bot-tasks-drilldown-back-btn"
                accessibilityRole="button"
                accessibilityLabel={t("bots.tasksBackToListAction")}
                hitSlop={6}
                onPress={() => setSelectedTaskId(null)}
                style={[
                  styles.drilldownBackBtn,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="ArrowLeft" size={14} color={theme.colors.foreground} />
                <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                  {t("bots.tasksBackToListAction")}
                </Text>
              </Pressable>
            </View>
            <ScrollView style={styles.flexScroll} contentContainerStyle={styles.splitDetailContent}>
              {renderStandaloneDetailPane(selectedTaskRecord)}
            </ScrollView>
          </>
        ) : (
          <>
            <View style={styles.splitControlsWrap}>{renderControlsBar()}</View>
            <ScrollView style={styles.flexScroll} contentContainerStyle={styles.splitListContent}>
              {renderListFeed()}
            </ScrollView>
          </>
        )}
        {renderModals()}
      </View>
    );
  }

  return (
    <View testID="bot-tasks-panel" style={styles.root}>
      {renderControlsBar()}
      {renderListFeed()}
      {renderModals()}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 8,
  },
  controlsBarWrap: {
    gap: 8,
  },
  listFeedGap: {
    gap: 8,
  },
  flexScroll: {
    flex: 1,
    minHeight: 0,
  },
  splitRoot: {
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
  },
  splitListPane: {
    width: "42%",
    minWidth: 320,
    maxWidth: 480,
    minHeight: 0,
    borderRightWidth: 1,
  },
  splitControlsWrap: {
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 8,
  },
  splitListContent: {
    paddingHorizontal: 12,
    paddingBottom: 16,
  },
  splitDetailPane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  splitDetailContent: {
    padding: 14,
    gap: 10,
  },
  drilldownRoot: {
    flex: 1,
    minHeight: 0,
  },
  drilldownHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  drilldownBackBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  detailPaneRoot: {
    gap: 10,
  },
  detailHeaderCard: {
    borderWidth: 0,
    borderRadius: 8,
    padding: 12,
    gap: 8,
  },
  detailHeaderTitle: {
    fontSize: 15,
    fontWeight: "700",
    flex: 1,
    minWidth: 0,
  },
  detailEmptyCard: {
    borderWidth: 0,
    borderRadius: 10,
    padding: 28,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  popOutBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  directionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  directionBar: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 9,
    padding: 3,
    gap: 4,
  },
  directionBtn: {
    flex: 1,
    minWidth: 0,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 6,
    paddingVertical: 5,
    paddingHorizontal: 6,
  },
  threadScopeBar: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 8,
    padding: 2,
    gap: 4,
  },
  threadScopeBtn: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingVertical: 4,
    paddingHorizontal: 8,
  },
  filterGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    gap: 4,
  },
  iconBtn: {
    width: 26,
    height: 26,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 7,
  },
  newBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  chipBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  sortBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
  },
  sortChipBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    paddingVertical: 0,
  },
  emptyBox: {
    borderWidth: 0,
    borderRadius: 8,
    padding: 12,
    gap: 10,
  },
  emptyActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  groupSection: {
    gap: 6,
  },
  groupHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 0,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
    gap: 4,
  },
  groupChevronBtn: {
    width: 20,
    height: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  groupHeaderMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  groupIconActionBtn: {
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 6,
  },
  groupBody: {
    gap: 6,
    paddingLeft: 8,
    marginLeft: 9,
    borderLeftWidth: StyleSheet.hairlineWidth,
  },
  taskCard: {
    borderWidth: 0,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
    gap: 6,
  },
  legacyDelegationCard: {
    borderWidth: 0,
    borderLeftWidth: 2,
    borderRadius: 8,
    padding: 9,
    gap: 5,
  },
  taskTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  expandTitleBtn: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  chevronSlot: {
    width: 16,
    height: 18,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  taskTitle: {
    fontSize: 13,
    fontWeight: "600",
    flex: 1,
    minWidth: 0,
  },
  badgeGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 4,
    flexShrink: 0,
  },
  miniBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  runtimeBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  chipLineRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
  },
  metaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 2,
    maxWidth: "100%",
  },
  metaChipBorderless: {
    borderWidth: 0,
  },
  progressBlock: {
    borderWidth: 0,
    borderRadius: 6,
    padding: 8,
    gap: 6,
  },
  progressTrack: {
    height: 4,
    borderRadius: 999,
    overflow: "hidden",
  },
  progressFill: {
    height: 4,
    borderRadius: 999,
  },
  moreBtn: {
    width: 24,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 6,
  },
  moreMenuRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
    borderWidth: 0,
    borderRadius: 6,
    padding: 6,
  },
  menuActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  driftBox: {
    borderWidth: 0,
    borderLeftWidth: 2,
    borderRadius: 6,
    padding: 8,
    gap: 6,
  },
  driftTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingTop: 2,
  },
  actionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  jumpBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  linkedThreadBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
    borderWidth: 0,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  threadStateChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  detailContainer: {
    marginTop: 2,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 2,
    paddingTop: 8,
    paddingLeft: 10,
    gap: 8,
  },
  detailSection: {
    borderWidth: 0,
    paddingVertical: 3,
    paddingHorizontal: 2,
    gap: 6,
  },
  detailSectionSeparated: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 7,
  },
  detailSectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
  },
  detailListGap: {
    gap: 5,
  },
  criterionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  noteRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    borderWidth: 0,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  noteInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  noteInput: {
    flex: 1,
    minWidth: 0,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
    fontSize: 11,
  },
  childRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 0,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  completedItemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 0,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  delegationRunCard: {
    borderWidth: 0,
    borderRadius: 6,
    padding: 7,
    gap: 4,
  },
  attachModalBody: {
    gap: 10,
  },
  attachModalFooter: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 4,
  },
  loadMoreRow: {
    flexDirection: "row",
    justifyContent: "center",
    paddingVertical: 6,
  },
});
