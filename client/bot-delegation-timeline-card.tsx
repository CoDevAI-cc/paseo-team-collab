import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  openExternalUrl,
  type PluginHostNavigationActions,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type {
  TeamCollabBotsDelegationCancelInput,
  TeamCollabBotsDelegationCancelOutput,
  TeamCollabBotsDelegationFetchInput,
  TeamCollabBotsDelegationFetchOutput,
  TeamCollabBotsDelegationNudgeInput,
  TeamCollabBotsDelegationNudgeOutput,
} from "../shared/bot-contracts.js";
import type { BotDelegationRecord } from "../shared/bots.js";
import type { BotTaskDetail } from "../shared/bot-tasks.js";
import type { WorkspaceOwnerMetadata } from "../shared/contracts.js";
import {
  isDelegationLiveDetailAtLeastAsFresh,
  sanitizeSafeHttpUrl,
  type DelegationCardHealthState,
  type DelegationCardStatus,
  type DelegationCardTimelineData,
  type DelegationRelativeTimeSpec,
} from "../shared/delegation-card-model.js";
import type { TriagePermissionSummary } from "../shared/permission-view.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import {
  getDelegationFooterRegistrySnapshot,
  isInlineDelegationCardSuperseded,
  registerMountedDelegationFooterCard,
  subscribeDelegationFooterRegistry,
} from "./delegation-footer-registry.js";
import {
  getActiveTeamCollabBot,
  getPreferredSnapshotActorMemberId,
  getTeamCollabHostEntry,
  getTeamCollabHosts,
  openHostBotWorkbench,
  requestFocusBotTask,
} from "./host-registry.js";
import { InPlacePermissionPanel, InPlaceQuickReplyPanel } from "./in-place-actions.js";
import { useTeamCollabTranslation } from "./messages.js";
import { ActionButton, monoFontFamily } from "./ui-primitives.js";
import {
  useDelegationTaskLiveState,
  type DelegationTaskEventListener,
  type DelegationTaskEventSubscriber,
  type DelegationTaskGetFn,
} from "./use-delegation-task-live-state.js";
import { getDefaultMemberId, useEnsureSidebarDeviceSettingsBridge } from "./web.js";

export type { DelegationTaskEventListener, DelegationTaskEventSubscriber, DelegationTaskGetFn };

export type DelegationFetchFn = (
  input: TeamCollabBotsDelegationFetchInput,
) => Promise<TeamCollabBotsDelegationFetchOutput>;
export type DelegationNudgeFn = (
  input: TeamCollabBotsDelegationNudgeInput,
) => Promise<TeamCollabBotsDelegationNudgeOutput>;
export type DelegationCancelFn = (
  input: TeamCollabBotsDelegationCancelInput,
) => Promise<TeamCollabBotsDelegationCancelOutput>;

interface ActionFeedback {
  tone: "info" | "warning" | "error";
  text: string;
}

export type BotDelegationTimelineCardProps = PluginTimelineItemProps<DelegationCardTimelineData> & {
  hostId?: string | null;
  actorMemberId?: string | null;
  navigation?: PluginHostNavigationActions;
  subscribeTaskEvents?: DelegationTaskEventSubscriber;
  getBotTask?: DelegationTaskGetFn;
  fetchDelegation?: DelegationFetchFn;
  nudgeDelegation?: DelegationNudgeFn;
  cancelDelegation?: DelegationCancelFn;
  onOpenThread?: (botId: string, threadId: string) => void;
  onOpenTask?: (botId: string, taskId: string) => void;
  initialTaskDetail?: BotTaskDetail | null;
  initialFetchError?: boolean;
  initialTaskMissing?: boolean;
  initialPermission?: TriagePermissionSummary | null;
  initialOwner?: WorkspaceOwnerMetadata | null;
  defaultExpanded?: boolean;
  defaultShowRawCall?: boolean;
  defaultConfirmCancel?: boolean;
  initialNudgeCooldownMs?: number;
  nowMsOverride?: number;
};

function resolveAccentColor(
  status: DelegationCardStatus,
  healthState: DelegationCardHealthState,
  theme: PluginTheme,
): string {
  if (healthState === "callback_failed") return theme.colors.statusDanger;
  if (healthState === "stalled" || healthState === "waiting") {
    return theme.colors.statusWarning;
  }
  if (status === "completed") return theme.colors.statusSuccess;
  if (status === "failed") return theme.colors.statusDanger;
  if (status === "blocked") return theme.colors.statusWarning;
  if (status === "running") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

function getHeaderStatusLabelKey(
  status: DelegationCardStatus,
  healthState: DelegationCardHealthState,
) {
  if (healthState === "callback_failed") return "delegationCard.statusCallbackFailed" as const;
  if (healthState === "stalled") return "delegationCard.statusStalled" as const;
  if (status === "completed") return "delegationCard.statusCompleted" as const;
  if (status === "failed") return "delegationCard.statusFailed" as const;
  if (status === "blocked") return "delegationCard.statusBlocked" as const;
  if (status === "cancelled") return "delegationCard.statusCancelled" as const;
  if (status === "waiting_approval") return "delegationCard.statusWaitingApproval" as const;
  if (status === "waiting_input") return "delegationCard.statusWaitingInput" as const;
  if (status === "unknown") return "delegationCard.statusUnknown" as const;
  return "delegationCard.statusRunning" as const;
}

function formatRelativeLabel(
  spec: DelegationRelativeTimeSpec | null,
  t: ReturnType<typeof useTeamCollabTranslation>["t"],
): string | null {
  if (!spec) return null;
  if (spec.unit === "just_now") return t("delegationCard.activeJustNow");
  if (spec.unit === "seconds") return t("delegationCard.activeSecondsAgo", { value: spec.value });
  if (spec.unit === "minutes") return t("delegationCard.activeMinutesAgo", { value: spec.value });
  if (spec.unit === "hours") return t("delegationCard.activeHoursAgo", { value: spec.value });
  return t("delegationCard.activeDaysAgo", { value: spec.value });
}

function formatVerdictLabel(
  verdict: string | null,
  t: ReturnType<typeof useTeamCollabTranslation>["t"],
): string | null {
  if (!verdict) return null;
  const lower = verdict.trim().toLowerCase();
  if (lower === "approve") return t("delegationCard.verdictApprove");
  if (lower === "revise") return t("delegationCard.verdictRevise");
  if (lower === "escalate_to_user") return t("delegationCard.verdictEscalate");
  return null;
}

function formatActionError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = redactSecrets(raw).replace(/\s+/g, " ").trim();
  if (!redacted) return "unknown error";
  return redacted.length > 160 ? `${redacted.slice(0, 159)}…` : redacted;
}

function buildOwnerMetadata(
  actorMemberId: string | null,
  override?: WorkspaceOwnerMetadata | null,
): WorkspaceOwnerMetadata | null {
  if (override !== undefined) {
    return override;
  }
  const clean = actorMemberId?.trim();
  if (!clean) {
    return null;
  }
  return {
    kind: "member",
    id: clean,
    name: clean,
    email: "",
    assignedAt: new Date(0).toISOString(),
  };
}

const BotDelegationTimelineCardInner = memo(function BotDelegationTimelineCardInner(
  props: BotDelegationTimelineCardProps,
) {
  const {
    item,
    theme,
    layout,
    hostId,
    actorMemberId,
    navigation,
    subscribeTaskEvents,
    getBotTask,
    fetchDelegation,
    nudgeDelegation,
    cancelDelegation,
    onOpenThread,
    onOpenTask,
    initialTaskDetail = null,
    initialFetchError = false,
    initialTaskMissing = false,
    initialPermission = null,
    initialOwner,
    defaultExpanded,
    defaultShowRawCall = false,
    defaultConfirmCancel = false,
    initialNudgeCooldownMs = 0,
    nowMsOverride,
  } = props;
  const payload = item.data;

  useEnsureSidebarDeviceSettingsBridge();
  const { t } = useTeamCollabTranslation();
  const mono = monoFontFamily(layout.platform);

  const [showRawCall, setShowRawCall] = useState(defaultShowRawCall);
  const [quickReplyOpen, setQuickReplyOpen] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(defaultConfirmCancel);
  const [busyAction, setBusyAction] = useState<"fetch" | "nudge" | "cancel" | null>(null);
  const [actionFeedback, setActionFeedback] = useState<ActionFeedback | null>(null);
  const [delegationOverride, setDelegationOverride] = useState<BotDelegationRecord | null>(null);
  const [remoteCanCancel, setRemoteCanCancel] = useState<boolean | null>(null);
  const [remoteCanNudge, setRemoteCanNudge] = useState<boolean | null>(null);
  const [nudgeCooldownUntilMs, setNudgeCooldownUntilMs] = useState<number | null>(() =>
    initialNudgeCooldownMs > 0 ? Date.now() + initialNudgeCooldownMs : null,
  );
  const [cooldownNowMs, setCooldownNowMs] = useState<number>(() => Date.now());

  const mountedRef = useRef(true);
  const actionSeqRef = useRef(0);
  const prevTerminalRef = useRef<boolean | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resolvedHostId = useMemo(() => {
    const direct = hostId?.trim();
    if (direct) return direct;
    const active = getActiveTeamCollabBot();
    if (active?.hostId) return active.hostId;
    return getTeamCollabHosts()[0]?.hostId || "local";
  }, [hostId]);

  const resolvedActorMemberId =
    actorMemberId ?? getPreferredSnapshotActorMemberId() ?? getDefaultMemberId() ?? null;

  const owner = useMemo(
    () => buildOwnerMetadata(resolvedActorMemberId, initialOwner),
    [initialOwner, resolvedActorMemberId],
  );

  const handleTaskDetailFetched = useCallback((nextDetail: BotTaskDetail) => {
    setDelegationOverride((prev) =>
      prev && isDelegationLiveDetailAtLeastAsFresh(nextDetail, prev) ? null : prev,
    );
  }, []);

  const { viewModel, liveInfo, clearLivePermission, refreshPermission, fetchTaskDetail } =
    useDelegationTaskLiveState({
      hostId: resolvedHostId,
      payload,
      actorMemberId: resolvedActorMemberId,
      delegationOverride,
      getBotTask,
      subscribeTaskEvents,
      onTaskDetailFetched: handleTaskDetailFetched,
      initialTaskDetail,
      initialFetchError,
      initialTaskMissing,
      initialPermission,
      nowMsOverride,
    });

  // Keep broken-callback cards visible even when the delegation itself reached terminal state.
  const shouldAutoCollapse = viewModel.isTerminal && viewModel.healthState !== "callback_failed";

  const [expanded, setExpanded] = useState<boolean>(() => {
    if (typeof defaultExpanded === "boolean") {
      return defaultExpanded;
    }
    return !shouldAutoCollapse;
  });

  // Auto-collapse once when transitioning from non-terminal into a clean terminal state.
  useEffect(() => {
    if (prevTerminalRef.current === false && shouldAutoCollapse && defaultExpanded !== true) {
      setExpanded(false);
      setQuickReplyOpen(false);
      setConfirmCancelOpen(false);
    }
    prevTerminalRef.current = viewModel.isTerminal;
  }, [defaultExpanded, shouldAutoCollapse, viewModel.isTerminal]);

  const nudgeCooldownSec = useMemo(() => {
    if (nudgeCooldownUntilMs === null) return 0;
    const remMs = nudgeCooldownUntilMs - cooldownNowMs;
    return remMs > 0 ? Math.ceil(remMs / 1000) : 0;
  }, [cooldownNowMs, nudgeCooldownUntilMs]);

  useEffect(() => {
    if (nudgeCooldownUntilMs === null) return;
    if (nudgeCooldownUntilMs <= Date.now()) {
      setNudgeCooldownUntilMs(null);
      return;
    }
    const timer = setInterval(() => {
      if (!mountedRef.current) return;
      const now = Date.now();
      setCooldownNowMs(now);
      if (now >= nudgeCooldownUntilMs) {
        setNudgeCooldownUntilMs(null);
      }
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [nudgeCooldownUntilMs]);

  const resolvedFetchFn = useMemo(
    () => fetchDelegation ?? getTeamCollabHostEntry(resolvedHostId)?.fetchBotDelegation ?? null,
    [fetchDelegation, resolvedHostId],
  );
  const resolvedNudgeFn = useMemo(
    () => nudgeDelegation ?? getTeamCollabHostEntry(resolvedHostId)?.nudgeBotDelegation ?? null,
    [nudgeDelegation, resolvedHostId],
  );
  const resolvedCancelFn = useMemo(
    () => cancelDelegation ?? getTeamCollabHostEntry(resolvedHostId)?.cancelBotDelegation ?? null,
    [cancelDelegation, resolvedHostId],
  );

  const handleFetchDelegation = useCallback(async () => {
    const delegationId = viewModel.delegationId;
    if (!delegationId || !resolvedFetchFn || busyAction !== null) return;
    const seq = ++actionSeqRef.current;
    setBusyAction("fetch");
    setActionFeedback(null);
    try {
      const res = await resolvedFetchFn({
        delegationId,
        actorMemberId: resolvedActorMemberId ?? undefined,
      });
      if (!mountedRef.current || actionSeqRef.current !== seq) return;
      if (!res.found) {
        setActionFeedback({ tone: "warning", text: t("delegationCard.fetchNotFoundError") });
        return;
      }
      setRemoteCanCancel(res.canCancel);
      setRemoteCanNudge(res.canNudge);
      if (res.delegation) {
        setDelegationOverride(res.delegation);
      }
      setActionFeedback({ tone: "info", text: t("delegationCard.fetchSyncedNotice") });
      void fetchTaskDetail({ ignoreHidden: true });
    } catch (err) {
      if (!mountedRef.current || actionSeqRef.current !== seq) return;
      setActionFeedback({
        tone: "error",
        text: t("delegationCard.fetchFailedError", { error: formatActionError(err) }),
      });
    } finally {
      if (mountedRef.current && actionSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  }, [
    busyAction,
    fetchTaskDetail,
    resolvedActorMemberId,
    resolvedFetchFn,
    t,
    viewModel.delegationId,
  ]);

  const handleNudgeDelegation = useCallback(async () => {
    const delegationId = viewModel.delegationId;
    if (
      !delegationId ||
      !resolvedActorMemberId ||
      !resolvedNudgeFn ||
      busyAction !== null ||
      nudgeCooldownSec > 0
    ) {
      return;
    }
    const seq = ++actionSeqRef.current;
    setBusyAction("nudge");
    setActionFeedback(null);
    try {
      const res = await resolvedNudgeFn({
        delegationId,
        actorMemberId: resolvedActorMemberId,
      });
      if (!mountedRef.current || actionSeqRef.current !== seq) return;
      if (res.delegation) {
        setDelegationOverride(res.delegation);
      }
      if (res.action === "nudged") {
        if (
          typeof res.retryAfterMs === "number" &&
          Number.isFinite(res.retryAfterMs) &&
          res.retryAfterMs > 0
        ) {
          const now = Date.now();
          setCooldownNowMs(now);
          setNudgeCooldownUntilMs(now + res.retryAfterMs);
        }
        setActionFeedback({ tone: "info", text: t("delegationCard.nudgeSentNotice") });
        void fetchTaskDetail({ ignoreHidden: true });
      } else if (res.action === "cooldown") {
        const retryMs = Math.max(1000, res.retryAfterMs ?? 60_000);
        const now = Date.now();
        setCooldownNowMs(now);
        setNudgeCooldownUntilMs(now + retryMs);
        setActionFeedback({
          tone: "warning",
          text: t("delegationCard.nudgeCooldownNotice", { seconds: Math.ceil(retryMs / 1000) }),
        });
      } else if (res.action === "already_terminal") {
        setRemoteCanNudge(false);
        setRemoteCanCancel(false);
        setActionFeedback({
          tone: "warning",
          text: t("delegationCard.nudgeAlreadyTerminalNotice"),
        });
        void fetchTaskDetail({ ignoreHidden: true });
      } else if (res.action === "not_found") {
        setActionFeedback({ tone: "error", text: t("delegationCard.nudgeNotFoundError") });
      } else {
        setActionFeedback({
          tone: "error",
          text: t("delegationCard.nudgeFailedError", {
            error: formatActionError(res.error ?? "unknown error"),
          }),
        });
      }
    } catch (err) {
      if (!mountedRef.current || actionSeqRef.current !== seq) return;
      setActionFeedback({
        tone: "error",
        text: t("delegationCard.nudgeFailedError", { error: formatActionError(err) }),
      });
    } finally {
      if (mountedRef.current && actionSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  }, [
    busyAction,
    fetchTaskDetail,
    nudgeCooldownSec,
    resolvedActorMemberId,
    resolvedNudgeFn,
    t,
    viewModel.delegationId,
  ]);

  const handleConfirmCancel = useCallback(async () => {
    const delegationId = viewModel.delegationId;
    if (!delegationId || !resolvedActorMemberId || !resolvedCancelFn || busyAction !== null) {
      return;
    }
    const seq = ++actionSeqRef.current;
    setBusyAction("cancel");
    setActionFeedback(null);
    try {
      const res = await resolvedCancelFn({
        delegationId,
        actorMemberId: resolvedActorMemberId,
      });
      if (!mountedRef.current || actionSeqRef.current !== seq) return;
      if (res.delegation) {
        setDelegationOverride(res.delegation);
      }
      if (res.canceled) {
        setConfirmCancelOpen(false);
        setQuickReplyOpen(false);
        setRemoteCanCancel(false);
        setRemoteCanNudge(false);
        setActionFeedback({ tone: "info", text: t("delegationCard.cancelDoneNotice") });
        if (defaultExpanded !== true) {
          setExpanded(false);
        }
        void fetchTaskDetail({ ignoreHidden: true });
      } else if (res.alreadyTerminal) {
        setConfirmCancelOpen(false);
        setRemoteCanCancel(false);
        setRemoteCanNudge(false);
        setActionFeedback({
          tone: "warning",
          text: t("delegationCard.cancelAlreadyTerminalNotice"),
        });
        void fetchTaskDetail({ ignoreHidden: true });
      } else if (!res.found) {
        setConfirmCancelOpen(false);
        setActionFeedback({ tone: "error", text: t("delegationCard.fetchNotFoundError") });
      } else {
        setActionFeedback({
          tone: "error",
          text: t("delegationCard.cancelDeclinedError"),
        });
      }
    } catch (err) {
      if (!mountedRef.current || actionSeqRef.current !== seq) return;
      setActionFeedback({
        tone: "error",
        text: t("delegationCard.cancelFailedError", { error: formatActionError(err) }),
      });
    } finally {
      if (mountedRef.current && actionSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  }, [
    busyAction,
    defaultExpanded,
    fetchTaskDetail,
    resolvedActorMemberId,
    resolvedCancelFn,
    t,
    viewModel.delegationId,
  ]);

  const handleOpenThread = useCallback(() => {
    if (!viewModel.botId || !viewModel.threadId) return;
    if (onOpenThread) {
      onOpenThread(viewModel.botId, viewModel.threadId);
      return;
    }
    openHostBotWorkbench({
      hostId: resolvedHostId,
      botId: viewModel.botId,
      botName: viewModel.botName || undefined,
      threadId: viewModel.threadId,
    });
  }, [onOpenThread, resolvedHostId, viewModel.botId, viewModel.botName, viewModel.threadId]);

  const handleOpenTask = useCallback(() => {
    if (!viewModel.botId || !viewModel.taskId) return;
    if (onOpenTask) {
      onOpenTask(viewModel.botId, viewModel.taskId);
      return;
    }
    requestFocusBotTask({
      hostId: resolvedHostId,
      botId: viewModel.botId,
      taskId: viewModel.taskId,
    });
    openHostBotWorkbench({
      hostId: resolvedHostId,
      botId: viewModel.botId,
      botName: viewModel.botName || undefined,
      inspectorTab: "tasks",
      focusTaskId: viewModel.taskId,
    });
  }, [onOpenTask, resolvedHostId, viewModel.botId, viewModel.botName, viewModel.taskId]);

  const handleOpenPr = useCallback(() => {
    const safeUrl = sanitizeSafeHttpUrl(viewModel.prLink?.url);
    if (!safeUrl) return;
    void openExternalUrl(safeUrl);
  }, [viewModel.prLink?.url]);

  const accentColor = resolveAccentColor(viewModel.status, viewModel.healthState, theme);
  const statusLabel = t(getHeaderStatusLabelKey(viewModel.status, viewModel.healthState));
  const verdictLabel = formatVerdictLabel(viewModel.verdict, t);
  const relativeActiveLabel = formatRelativeLabel(viewModel.lastActiveSpec, t);
  const displayBot = viewModel.botName || t("delegationCard.unknownBot");
  const displayTitle = viewModel.title || t("delegationCard.untitledTask");
  const cardKey =
    payload.delegationId ||
    payload.taskId ||
    payload.callId ||
    payload.threadId ||
    payload.botId ||
    "static";
  const cardTestId = `bot-delegation-card-${cardKey}`;

  const degradedCopy = useMemo(() => {
    if (!viewModel.isDegraded) return null;
    if (viewModel.degradedReason === "missing_task_id") {
      return t("delegationCard.degradedMissingTaskId");
    }
    if (viewModel.degradedReason === "task_not_found") {
      return t("delegationCard.degradedTaskNotFound");
    }
    return t("delegationCard.degradedFetchError");
  }, [t, viewModel.degradedReason, viewModel.isDegraded]);

  const anomalyNotice = useMemo(() => {
    if (viewModel.healthState === "callback_failed") {
      const base = viewModel.callbackError
        ? t("delegationCard.callbackFailedWithError", { error: viewModel.callbackError })
        : t("delegationCard.callbackFailedHint", { attempts: viewModel.callbackAttempts });
      return {
        tone: "danger" as const,
        icon: "AlertTriangle" as const,
        text:
          viewModel.callbackRetryability === "permanent"
            ? `${base} · ${t("delegationCard.callbackPermanentTag")}`
            : base,
      };
    }
    if (viewModel.healthState === "stalled") {
      return {
        tone: "warning" as const,
        icon: "Clock" as const,
        text: t("delegationCard.stalledHint", { minutes: viewModel.stalledMinutes ?? 5 }),
      };
    }
    if (viewModel.status === "blocked" && viewModel.blockedReason) {
      return {
        tone: "warning" as const,
        icon: "AlertTriangle" as const,
        text: viewModel.blockedReason,
      };
    }
    return null;
  }, [
    t,
    viewModel.blockedReason,
    viewModel.callbackAttempts,
    viewModel.callbackError,
    viewModel.callbackRetryability,
    viewModel.healthState,
    viewModel.stalledMinutes,
    viewModel.status,
  ]);

  const canShowFetch = Boolean(viewModel.delegationId && resolvedFetchFn);
  const canShowNudge =
    !viewModel.isTerminal &&
    Boolean(viewModel.delegationId) &&
    Boolean(resolvedActorMemberId) &&
    Boolean(resolvedNudgeFn) &&
    remoteCanNudge !== false;
  const canShowCancel =
    !viewModel.isTerminal &&
    Boolean(viewModel.delegationId) &&
    Boolean(resolvedActorMemberId) &&
    Boolean(resolvedCancelFn) &&
    remoteCanCancel !== false;

  const isPermissionInlineVisible =
    viewModel.status === "waiting_approval" &&
    Boolean(viewModel.targetAgentId) &&
    Boolean(liveInfo.permission);

  let primaryAction: "fetch" | "nudge" | "thread" | "none" = "none";
  if (viewModel.healthState === "callback_failed" && canShowFetch) {
    primaryAction = "fetch";
  } else if (viewModel.healthState === "stalled" && canShowNudge && nudgeCooldownSec === 0) {
    primaryAction = "nudge";
  } else if (!isPermissionInlineVisible && viewModel.hasTargetThread) {
    primaryAction = "thread";
  }

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderLeftWidth: 3,
          borderLeftColor: accentColor,
          borderRadius: 10,
          paddingHorizontal: 12,
          paddingVertical: expanded ? 12 : 8,
          marginVertical: 4,
          gap: 8,
        },
        headerRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minWidth: 0,
        },
        toggleArea: {
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        compactToggleArea: {
          flex: 1,
          minWidth: 0,
          gap: 4,
        },
        compactHeaderTopRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minWidth: 0,
        },
        compactTitleText: {
          fontSize: 13,
          lineHeight: 18,
          fontWeight: "500",
          color: theme.colors.foreground,
          paddingLeft: 22,
        },
        headerTextGroup: {
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexWrap: "nowrap",
        },
        statusDot: {
          width: 7,
          height: 7,
          borderRadius: 4,
          backgroundColor: accentColor,
          flexShrink: 0,
        },
        compactBotNameText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
          flex: 1,
          minWidth: 0,
        },
        botNameText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
          flexShrink: 0,
          maxWidth: layout.compact ? 140 : 180,
        },
        separatorDot: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
          flexShrink: 0,
        },
        titleText: {
          fontSize: 12,
          fontWeight: "500",
          color: theme.colors.foreground,
          flex: 1,
          minWidth: 0,
        },
        statusText: {
          fontSize: 11,
          fontWeight: "500",
          color: accentColor,
          flexShrink: 0,
        },
        monoMeta: {
          fontFamily: mono,
          fontSize: 11,
          color: theme.colors.foregroundMuted,
          fontVariant: ["tabular-nums"],
          flexShrink: 0,
        },
        inlineActionBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          borderRadius: 6,
          paddingHorizontal: 8,
          paddingVertical: 4,
          flexShrink: 0,
        },
        inlineActionText: {
          fontSize: 11,
          fontWeight: "500",
          color: theme.colors.foreground,
        },
        body: {
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.border,
          paddingTop: 8,
          gap: 8,
        },
        metaRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          columnGap: 12,
          rowGap: 4,
        },
        metaItem: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        metaLabel: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
          fontVariant: ["tabular-nums"],
        },
        noteText: {
          fontSize: 12,
          lineHeight: 18,
          color: theme.colors.foreground,
        },
        degradedBanner: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          paddingHorizontal: 10,
          paddingVertical: 8,
        },
        anomalyBannerDanger: {
          borderColor: theme.colors.border,
          borderLeftWidth: 2,
          borderLeftColor: theme.colors.statusDanger,
        },
        anomalyBannerWarning: {
          borderColor: theme.colors.border,
          borderLeftWidth: 2,
          borderLeftColor: theme.colors.statusWarning,
        },
        degradedText: {
          flex: 1,
          fontSize: 12,
          lineHeight: 17,
          color: theme.colors.foregroundMuted,
        },
        anomalyTextDanger: {
          color: theme.colors.foreground,
        },
        anomalyTextWarning: {
          color: theme.colors.foreground,
        },
        feedbackTextError: {
          fontSize: 12,
          lineHeight: 17,
          color: theme.colors.statusDanger,
        },
        feedbackTextWarning: {
          fontSize: 12,
          lineHeight: 17,
          color: theme.colors.statusWarning,
        },
        feedbackTextInfo: {
          fontSize: 12,
          lineHeight: 17,
          color: theme.colors.foregroundMuted,
        },
        confirmBar: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.statusDanger,
          backgroundColor: theme.colors.surface0,
          paddingHorizontal: 10,
          paddingVertical: 8,
        },
        confirmText: {
          flex: 1,
          minWidth: 140,
          fontSize: 12,
          fontWeight: "500",
          color: theme.colors.foreground,
        },
        confirmActions: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        prLinkBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          alignSelf: "flex-start",
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          borderRadius: 6,
          paddingHorizontal: 8,
          paddingVertical: 4,
          maxWidth: "100%",
        },
        prLinkText: {
          fontFamily: mono,
          fontSize: 11,
          fontWeight: "500",
          color: theme.colors.accent,
          flexShrink: 1,
        },
        actionsBar: {
          gap: 6,
        },
        actionsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        utilityActionsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: layout.compact ? "flex-start" : "space-between",
          gap: 8,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.border,
          paddingTop: 6,
        },
        utilityActionsLeft: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
        },
        utilityBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingVertical: 4,
          paddingHorizontal: 2,
        },
        utilityBtnText: {
          fontSize: 11,
          fontWeight: "500",
          color: theme.colors.foregroundMuted,
        },
        utilityBtnDangerText: {
          color: theme.colors.statusDanger,
        },
        utilityBtnDisabled: {
          opacity: 0.45,
        },
        rawBox: {
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          padding: 10,
        },
        rawText: {
          fontFamily: mono,
          fontSize: 11,
          lineHeight: 16,
          color: theme.colors.foregroundMuted,
        },
        collapsedMetaWrap: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexShrink: 0,
        },
      }),
    [accentColor, expanded, layout.compact, mono, theme],
  );

  const shouldShowQuickReply =
    !viewModel.isTerminal &&
    Boolean(viewModel.targetAgentId) &&
    (viewModel.status === "waiting_input" || quickReplyOpen);

  const useStackedMobileHeader = layout.compact && expanded;
  let nudgeLabel = t("delegationCard.nudgeAction");
  if (busyAction === "nudge") {
    nudgeLabel = t("delegationCard.nudgingAction");
  } else if (nudgeCooldownSec > 0) {
    nudgeLabel = t("delegationCard.nudgeCooldownAction", { seconds: nudgeCooldownSec });
  }

  let feedbackTextStyle = styles.feedbackTextInfo;
  if (actionFeedback?.tone === "error") {
    feedbackTextStyle = styles.feedbackTextError;
  } else if (actionFeedback?.tone === "warning") {
    feedbackTextStyle = styles.feedbackTextWarning;
  }

  return (
    <View testID={cardTestId} style={styles.card}>
      <View style={styles.headerRow}>
        {useStackedMobileHeader ? (
          <Pressable
            testID={`${cardTestId}-toggle`}
            accessibilityRole="button"
            accessibilityLabel={displayTitle}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded((prev) => !prev)}
            style={styles.compactToggleArea}
          >
            <View style={styles.compactHeaderTopRow}>
              <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
              <View style={styles.statusDot} />
              <Text numberOfLines={1} style={styles.compactBotNameText}>
                {displayBot}
              </Text>
              <Text style={styles.statusText}>{statusLabel}</Text>
            </View>
            <Text numberOfLines={2} style={styles.compactTitleText}>
              {displayTitle}
            </Text>
          </Pressable>
        ) : (
          <Pressable
            testID={`${cardTestId}-toggle`}
            accessibilityRole="button"
            accessibilityLabel={displayTitle}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded((prev) => !prev)}
            style={styles.toggleArea}
          >
            <Icon
              name={expanded ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
            <View style={styles.statusDot} />
            <View style={styles.headerTextGroup}>
              <Text numberOfLines={1} style={styles.botNameText}>
                {displayBot}
              </Text>
              <Text style={styles.separatorDot}>·</Text>
              <Text numberOfLines={1} style={styles.titleText}>
                {displayTitle}
              </Text>
            </View>
            <View style={styles.collapsedMetaWrap}>
              {!expanded && viewModel.elapsedText ? (
                <Text style={styles.monoMeta}>{viewModel.elapsedText}</Text>
              ) : null}
              <Text style={styles.statusText}>{statusLabel}</Text>
            </View>
          </Pressable>
        )}

        {!expanded && viewModel.hasTargetThread ? (
          <Pressable
            testID={`${cardTestId}-compact-thread`}
            accessibilityRole="button"
            accessibilityLabel={t("delegationCard.openThreadAction")}
            hitSlop={4}
            onPress={handleOpenThread}
            style={styles.inlineActionBtn}
          >
            <Icon name="ExternalLink" size={12} color={theme.colors.foregroundMuted} />
            {!layout.compact ? (
              <Text style={styles.inlineActionText}>{t("delegationCard.openThreadShort")}</Text>
            ) : null}
          </Pressable>
        ) : null}
      </View>

      {expanded ? (
        <View testID={`${cardTestId}-body`} style={styles.body}>
          <View style={styles.metaRow}>
            {viewModel.elapsedText ? (
              <View style={styles.metaItem}>
                <Icon name="Clock" size={12} color={theme.colors.foregroundMuted} />
                <Text style={styles.monoMeta}>
                  {t("delegationCard.elapsedLabel", { duration: viewModel.elapsedText })}
                </Text>
              </View>
            ) : null}

            {relativeActiveLabel ? (
              <Text style={styles.metaLabel}>
                {t("delegationCard.lastActiveLabel", { time: relativeActiveLabel })}
              </Text>
            ) : null}

            {viewModel.childStepCount > 0 ? (
              <View style={styles.metaItem}>
                <Icon name="ListChecks" size={12} color={theme.colors.foregroundMuted} />
                <Text style={styles.monoMeta}>
                  {t("delegationCard.childStepsLabel", {
                    done: viewModel.childStepDoneCount,
                    total: viewModel.childStepCount,
                  })}
                </Text>
              </View>
            ) : null}

            {verdictLabel ? <Text style={styles.metaLabel}>{verdictLabel}</Text> : null}
          </View>

          {anomalyNotice ? (
            <View
              testID={`${cardTestId}-anomaly`}
              style={[
                styles.degradedBanner,
                anomalyNotice.tone === "danger"
                  ? styles.anomalyBannerDanger
                  : styles.anomalyBannerWarning,
              ]}
            >
              <Icon
                name={anomalyNotice.icon}
                size={14}
                color={
                  anomalyNotice.tone === "danger"
                    ? theme.colors.statusDanger
                    : theme.colors.statusWarning
                }
              />
              <Text
                style={[
                  styles.degradedText,
                  anomalyNotice.tone === "danger"
                    ? styles.anomalyTextDanger
                    : styles.anomalyTextWarning,
                ]}
              >
                {anomalyNotice.text}
              </Text>
            </View>
          ) : null}

          {degradedCopy ? (
            <View testID={`${cardTestId}-degraded`} style={styles.degradedBanner}>
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
              <Text style={styles.degradedText}>{degradedCopy}</Text>
            </View>
          ) : null}

          {viewModel.lastNote ? (
            <Text testID={`${cardTestId}-note`} numberOfLines={3} style={styles.noteText}>
              {viewModel.lastNote}
            </Text>
          ) : null}

          {viewModel.prLink ? (
            <Pressable
              testID={`${cardTestId}-pr-link`}
              accessibilityRole="link"
              accessibilityLabel={viewModel.prLink.label}
              onPress={handleOpenPr}
              style={styles.prLinkBtn}
            >
              <Icon name="GitPullRequest" size={12} color={theme.colors.accent} />
              <Text numberOfLines={1} style={styles.prLinkText}>
                {viewModel.prLink.label}
              </Text>
              <Icon name="ExternalLink" size={11} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}

          {viewModel.status === "waiting_approval" &&
          viewModel.targetAgentId &&
          liveInfo.permission ? (
            <InPlacePermissionPanel
              hostId={resolvedHostId}
              agentId={viewModel.targetAgentId}
              workspaceId={viewModel.targetWorkspaceId}
              permission={liveInfo.permission}
              owner={owner}
              actingMemberId={resolvedActorMemberId}
              navigation={navigation}
              theme={theme}
              layout={layout}
              onCompleted={() => {
                clearLivePermission();
                refreshPermission();
                void fetchTaskDetail();
              }}
            />
          ) : null}

          {viewModel.status === "waiting_approval" &&
          viewModel.targetAgentId &&
          !liveInfo.permission ? (
            <View style={styles.degradedBanner}>
              <Icon name="ShieldAlert" size={14} color={theme.colors.statusWarning} />
              <Text style={styles.degradedText}>{t("delegationCard.approvalFallbackHint")}</Text>
            </View>
          ) : null}

          {shouldShowQuickReply && viewModel.targetAgentId ? (
            <InPlaceQuickReplyPanel
              hostId={resolvedHostId}
              agentId={viewModel.targetAgentId}
              workspaceId={viewModel.targetWorkspaceId}
              status={
                viewModel.status === "running" || viewModel.status === "waiting_approval"
                  ? "running"
                  : "idle"
              }
              nudgeKind={null}
              nudgeQuote={null}
              expectedLastUserMessageAt={liveInfo.lastUserMessageAt}
              expectedActiveTurnId={liveInfo.activeTurnId}
              owner={owner}
              actingMemberId={resolvedActorMemberId}
              theme={theme}
              layout={layout}
              onSent={() => {
                setQuickReplyOpen(false);
                void fetchTaskDetail();
              }}
            />
          ) : null}

          {actionFeedback ? (
            <Text testID={`${cardTestId}-action-feedback`} style={feedbackTextStyle}>
              {actionFeedback.text}
            </Text>
          ) : null}

          {confirmCancelOpen && canShowCancel ? (
            <View testID={`${cardTestId}-cancel-confirm`} style={styles.confirmBar}>
              <Text style={styles.confirmText}>{t("delegationCard.confirmCancelTitle")}</Text>
              <View style={styles.confirmActions}>
                <ActionButton
                  testID={`${cardTestId}-cancel-confirm-yes`}
                  label={
                    busyAction === "cancel"
                      ? t("delegationCard.cancelingAction")
                      : t("delegationCard.confirmCancelAction")
                  }
                  icon="Ban"
                  variant="danger"
                  compactSize
                  disabled={busyAction !== null}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => void handleConfirmCancel()}
                />
                <ActionButton
                  testID={`${cardTestId}-cancel-confirm-no`}
                  label={t("delegationCard.keepRunningAction")}
                  variant="ghost"
                  compactSize
                  disabled={busyAction !== null}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => setConfirmCancelOpen(false)}
                />
              </View>
            </View>
          ) : null}

          <View style={styles.actionsBar}>
            <View style={styles.actionsRow}>
              {canShowFetch ? (
                <ActionButton
                  testID={`${cardTestId}-fetch`}
                  label={
                    busyAction === "fetch"
                      ? t("delegationCard.fetchingAction")
                      : t("delegationCard.fetchAction")
                  }
                  icon="RefreshCw"
                  variant={primaryAction === "fetch" ? "primary" : "secondary"}
                  compactSize
                  disabled={busyAction !== null}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => void handleFetchDelegation()}
                />
              ) : null}
              {canShowNudge ? (
                <ActionButton
                  testID={`${cardTestId}-nudge`}
                  label={nudgeLabel}
                  icon="Send"
                  variant={primaryAction === "nudge" ? "primary" : "secondary"}
                  compactSize
                  disabled={busyAction !== null || nudgeCooldownSec > 0}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => void handleNudgeDelegation()}
                />
              ) : null}
              {viewModel.hasTargetThread ? (
                <ActionButton
                  testID={`${cardTestId}-open-thread`}
                  label={t("delegationCard.openThreadAction")}
                  icon="ExternalLink"
                  variant={primaryAction === "thread" ? "primary" : "secondary"}
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={handleOpenThread}
                />
              ) : null}
              {viewModel.hasTaskDetail ? (
                <ActionButton
                  testID={`${cardTestId}-open-task`}
                  label={t("delegationCard.openTaskAction")}
                  icon="ListChecks"
                  variant="secondary"
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={handleOpenTask}
                />
              ) : null}
            </View>

            <View style={styles.utilityActionsRow}>
              <View style={styles.utilityActionsLeft}>
                {!viewModel.isTerminal &&
                viewModel.targetAgentId &&
                viewModel.status !== "waiting_input" ? (
                  <Pressable
                    testID={`${cardTestId}-quick-reply`}
                    accessibilityRole="button"
                    accessibilityLabel={
                      quickReplyOpen
                        ? t("delegationCard.hideReplyAction")
                        : t("delegationCard.quickReplyAction")
                    }
                    onPress={() => setQuickReplyOpen((prev) => !prev)}
                    style={styles.utilityBtn}
                  >
                    <Icon name="MessageSquare" size={12} color={theme.colors.foregroundMuted} />
                    <Text style={styles.utilityBtnText}>
                      {quickReplyOpen
                        ? t("delegationCard.hideReplyAction")
                        : t("delegationCard.quickReplyAction")}
                    </Text>
                  </Pressable>
                ) : null}
                {canShowCancel && !confirmCancelOpen ? (
                  <Pressable
                    testID={`${cardTestId}-cancel`}
                    accessibilityRole="button"
                    accessibilityLabel={t("delegationCard.cancelAction")}
                    disabled={busyAction !== null}
                    onPress={() => {
                      setActionFeedback(null);
                      setConfirmCancelOpen(true);
                    }}
                    style={[styles.utilityBtn, busyAction !== null && styles.utilityBtnDisabled]}
                  >
                    <Icon name="Ban" size={12} color={theme.colors.statusDanger} />
                    <Text style={[styles.utilityBtnText, styles.utilityBtnDangerText]}>
                      {t("delegationCard.cancelAction")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <Pressable
                testID={`${cardTestId}-raw-toggle`}
                accessibilityRole="button"
                accessibilityLabel={
                  showRawCall
                    ? t("delegationCard.hideRawCallAction")
                    : t("delegationCard.viewRawCallAction")
                }
                onPress={() => setShowRawCall((prev) => !prev)}
                style={styles.utilityBtn}
              >
                <Icon name="Terminal" size={12} color={theme.colors.foregroundMuted} />
                <Text style={styles.utilityBtnText}>
                  {showRawCall
                    ? t("delegationCard.hideRawCallAction")
                    : t("delegationCard.viewRawCallAction")}
                </Text>
              </Pressable>
            </View>
          </View>

          {showRawCall ? (
            <View testID={`${cardTestId}-raw-call`} style={styles.rawBox}>
              <Text selectable style={styles.rawText}>
                {payload.rawCallJson || "{}"}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

export const BotDelegationTimelineCard = memo(function BotDelegationTimelineCard(
  props: BotDelegationTimelineCardProps,
) {
  // Strictly match index.client.tsx's normalizeHostKey(resolvedHostId) ("local" when null)
  // so first-frame renders never leak or read across sibling hosts in multi-host windows.
  const footerRegistryHostId = props.hostId?.trim() || "local";

  const payload = props.item.data;
  const isFooterPlacement = payload.placement === "footer";

  const getHostSnap = useCallback(
    () => getDelegationFooterRegistrySnapshot(footerRegistryHostId),
    [footerRegistryHostId],
  );
  useSyncExternalStore(subscribeDelegationFooterRegistry, getHostSnap, getHostSnap);

  useEffect(() => {
    if (!isFooterPlacement) {
      return;
    }
    registerMountedDelegationFooterCard({
      hostId: footerRegistryHostId,
      agentId: props.agentId,
      delegationId: payload.delegationId,
      callId: payload.callId,
      taskId: payload.taskId,
    });
  }, [
    footerRegistryHostId,
    isFooterPlacement,
    payload.callId,
    payload.delegationId,
    payload.taskId,
    props.agentId,
  ]);

  if (
    !isFooterPlacement &&
    isInlineDelegationCardSuperseded({
      hostId: footerRegistryHostId,
      agentId: props.agentId,
      delegationId: payload.delegationId,
      callId: payload.callId,
      taskId: payload.taskId,
    })
  ) {
    return null;
  }

  return <BotDelegationTimelineCardInner {...props} />;
});
