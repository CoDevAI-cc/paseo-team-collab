import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  getPaseoClient,
  openExternalUrl,
  type PluginHostNavigationActions,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type {
  TeamCollabBotsTaskGetInput,
  TeamCollabBotsTaskGetOutput,
} from "../shared/bot-contracts.js";
import type { BotTaskChangeEvent, BotTaskDetail } from "../shared/bot-tasks.js";
import type { WorkspaceOwnerMetadata } from "../shared/contracts.js";
import {
  buildDelegationCardViewModel,
  sanitizeSafeHttpUrl,
  type DelegationCardStatus,
  type DelegationCardTimelineData,
  type DelegationRelativeTimeSpec,
} from "../shared/delegation-card-model.js";
import {
  buildTriagePermissionSummary,
  type PermissionRequestLike,
  type TriagePermissionSummary,
} from "../shared/permission-view.js";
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
  getDefaultMemberId,
  isWebDocumentHidden,
  subscribeWebVisibilityChange,
  useEnsureSidebarDeviceSettingsBridge,
} from "./web.js";

const ELAPSED_TICK_MS = 30_000;
const EVENT_REFETCH_DEBOUNCE_MS = 400;

export type DelegationTaskEventListener = (event: BotTaskChangeEvent) => void;
export type DelegationTaskEventSubscriber = (listener: DelegationTaskEventListener) => () => void;
export type DelegationTaskGetFn = (
  input: TeamCollabBotsTaskGetInput,
) => Promise<TeamCollabBotsTaskGetOutput>;

interface LiveAgentPermissionInfo {
  permission: TriagePermissionSummary | null;
  lastUserMessageAt: string | null;
  activeTurnId: string | null;
}

export type BotDelegationTimelineCardProps = PluginTimelineItemProps<DelegationCardTimelineData> & {
  hostId?: string | null;
  actorMemberId?: string | null;
  navigation?: PluginHostNavigationActions;
  subscribeTaskEvents?: DelegationTaskEventSubscriber;
  getBotTask?: DelegationTaskGetFn;
  onOpenThread?: (botId: string, threadId: string) => void;
  onOpenTask?: (botId: string, taskId: string) => void;
  initialTaskDetail?: BotTaskDetail | null;
  initialFetchError?: boolean;
  initialTaskMissing?: boolean;
  initialPermission?: TriagePermissionSummary | null;
  initialOwner?: WorkspaceOwnerMetadata | null;
  defaultExpanded?: boolean;
  defaultShowRawCall?: boolean;
  nowMsOverride?: number;
};

function resolveStatusColor(status: DelegationCardStatus, theme: PluginTheme): string {
  if (status === "completed") return theme.colors.statusSuccess;
  if (status === "failed") return theme.colors.statusDanger;
  if (status === "waiting_approval" || status === "waiting_input") {
    return theme.colors.statusWarning;
  }
  if (status === "running") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

function getStatusLabelKey(status: DelegationCardStatus) {
  if (status === "completed") return "delegationCard.statusCompleted" as const;
  if (status === "failed") return "delegationCard.statusFailed" as const;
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

export const BotDelegationTimelineCard = memo(function BotDelegationTimelineCard(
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
    onOpenThread,
    onOpenTask,
    initialTaskDetail = null,
    initialFetchError = false,
    initialTaskMissing = false,
    initialPermission = null,
    initialOwner,
    defaultExpanded,
    defaultShowRawCall = false,
    nowMsOverride,
  } = props;
  const payload = item.data;

  useEnsureSidebarDeviceSettingsBridge();
  const { t } = useTeamCollabTranslation();
  const mono = monoFontFamily(layout.platform);

  const [detail, setDetail] = useState<BotTaskDetail | null>(initialTaskDetail);
  const [fetchError, setFetchError] = useState(initialFetchError);
  const [taskMissing, setTaskMissing] = useState(initialTaskMissing);
  const [nowMs, setNowMs] = useState<number>(() => nowMsOverride ?? Date.now());
  const [showRawCall, setShowRawCall] = useState(defaultShowRawCall);
  const [quickReplyOpen, setQuickReplyOpen] = useState(false);
  const [permissionRefreshNonce, setPermissionRefreshNonce] = useState(0);
  const [liveInfo, setLiveInfo] = useState<LiveAgentPermissionInfo>({
    permission: initialPermission,
    lastUserMessageAt: null,
    activeTurnId: null,
  });

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevTerminalRef = useRef<boolean | null>(null);
  const waitingApprovalRef = useRef(false);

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

  const viewModel = useMemo(
    () =>
      buildDelegationCardViewModel(payload, detail, {
        nowMs: nowMsOverride ?? nowMs,
        fetchError,
        taskMissing,
        hasLivePendingPermission: Boolean(liveInfo.permission),
      }),
    [detail, fetchError, liveInfo.permission, nowMs, nowMsOverride, payload, taskMissing],
  );

  const [expanded, setExpanded] = useState<boolean>(() => {
    if (typeof defaultExpanded === "boolean") {
      return defaultExpanded;
    }
    return !viewModel.isTerminal;
  });

  waitingApprovalRef.current = viewModel.status === "waiting_approval";

  // Auto-collapse once when transitioning from non-terminal into terminal state.
  useEffect(() => {
    if (prevTerminalRef.current === false && viewModel.isTerminal && defaultExpanded !== true) {
      setExpanded(false);
      setQuickReplyOpen(false);
    }
    prevTerminalRef.current = viewModel.isTerminal;
  }, [defaultExpanded, viewModel.isTerminal]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  // Local 30s elapsed/activity tick (no RPC). Stops automatically when terminal or unmounted.
  useEffect(() => {
    if (viewModel.isTerminal || typeof nowMsOverride === "number") {
      return;
    }
    const timer = setInterval(() => {
      if (!mountedRef.current) return;
      setNowMs(Date.now());
    }, ELAPSED_TICK_MS);
    return () => {
      clearInterval(timer);
    };
  }, [nowMsOverride, viewModel.isTerminal]);

  const taskId = payload.taskId;

  const fetchTaskDetail = useCallback(async () => {
    if (!taskId || isWebDocumentHidden()) {
      return;
    }
    const fetcher = getBotTask ?? getTeamCollabHostEntry(resolvedHostId)?.getBotTask;
    if (!fetcher) {
      return;
    }
    const seq = ++fetchSeqRef.current;
    try {
      const res = await fetcher({
        actorMemberId: resolvedActorMemberId ?? undefined,
        taskId,
      });
      if (!mountedRef.current || fetchSeqRef.current !== seq) {
        return;
      }
      if (res.found && res.detail) {
        setDetail(res.detail);
        setFetchError(false);
        setTaskMissing(false);
      } else {
        setTaskMissing(true);
        setFetchError(false);
      }
    } catch {
      if (!mountedRef.current || fetchSeqRef.current !== seq) {
        return;
      }
      setFetchError(true);
    }
  }, [getBotTask, resolvedActorMemberId, resolvedHostId, taskId]);

  // Real-time task event subscription with 400ms debounce, visibility gating, and terminal unsubscribe.
  useEffect(() => {
    if (!taskId || viewModel.isTerminal) {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      return;
    }

    let cancelled = false;
    const clearDebounce = () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };

    const scheduleRefetch = () => {
      if (cancelled || isWebDocumentHidden()) {
        return;
      }
      clearDebounce();
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        if (!cancelled && !isWebDocumentHidden()) {
          void fetchTaskDetail();
        }
      }, EVENT_REFETCH_DEBOUNCE_MS);
    };

    // Initial hydration fetch (unless caller explicitly injected preview state without a fetcher).
    if (!initialTaskDetail && !initialFetchError && !initialTaskMissing) {
      void fetchTaskDetail();
    }

    const unsubscribeEvents = subscribeTaskEvents
      ? subscribeTaskEvents((event) => {
          if (cancelled || !event.taskId || event.taskId !== taskId) {
            return;
          }
          scheduleRefetch();
        })
      : undefined;

    const unsubscribeVisibility = subscribeWebVisibilityChange(() => {
      if (cancelled) {
        return;
      }
      clearDebounce();
      void fetchTaskDetail();
      if (waitingApprovalRef.current) {
        setPermissionRefreshNonce((n) => n + 1);
      }
    });

    return () => {
      cancelled = true;
      clearDebounce();
      unsubscribeEvents?.();
      unsubscribeVisibility();
    };
  }, [
    fetchTaskDetail,
    initialFetchError,
    initialTaskDetail,
    initialTaskMissing,
    subscribeTaskEvents,
    taskId,
    viewModel.isTerminal,
  ]);

  // Fetch live pending permission request when waiting for approval and no permission was injected.
  useEffect(() => {
    if (
      initialPermission ||
      viewModel.status !== "waiting_approval" ||
      !viewModel.targetAgentId ||
      isWebDocumentHidden()
    ) {
      return;
    }
    let cancelled = false;
    try {
      const handle = getPaseoClient(resolvedHostId)?.agents?.ref?.(viewModel.targetAgentId);
      if (!handle) {
        return;
      }
      void handle
        .refresh()
        .then((res) => {
          if (cancelled || !res?.agent) return;
          const pending =
            (res.agent as { pendingPermissions?: readonly PermissionRequestLike[] })
              .pendingPermissions ?? [];
          const first = pending[0] ?? null;
          const activeTurn = (
            res.agent as { activeTurn?: { id?: string | null; turnId?: string | null } | null }
          ).activeTurn;
          setLiveInfo({
            permission: first ? buildTriagePermissionSummary(first) : null,
            lastUserMessageAt:
              (res.agent as { lastUserMessageAt?: string | null }).lastUserMessageAt ?? null,
            activeTurnId: activeTurn?.turnId ?? activeTurn?.id ?? null,
          });
        })
        .catch(() => {});
    } catch {
      // Live client unavailable (e.g., preview sandbox); fall back to jump-to-thread affordance.
    }
    return () => {
      cancelled = true;
    };
  }, [
    initialPermission,
    permissionRefreshNonce,
    resolvedHostId,
    viewModel.status,
    viewModel.targetAgentId,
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

  const statusColor = resolveStatusColor(viewModel.status, theme);
  const statusLabel = t(getStatusLabelKey(viewModel.status));
  const verdictLabel = formatVerdictLabel(viewModel.verdict, t);
  const relativeActiveLabel = formatRelativeLabel(viewModel.lastActiveSpec, t);
  const displayBot = viewModel.botName || t("delegationCard.unknownBot");
  const displayTitle = viewModel.title || t("delegationCard.untitledTask");
  const cardTestId = `bot-delegation-card-${payload.delegationId ?? payload.taskId ?? payload.callId}`;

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

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderLeftWidth: 3,
          borderLeftColor: statusColor,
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
          backgroundColor: statusColor,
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
          color: statusColor,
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
        degradedText: {
          flex: 1,
          fontSize: 12,
          lineHeight: 17,
          color: theme.colors.foregroundMuted,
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
        actionsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
        },
        rawActionSpacer: {
          marginLeft: layout.compact ? 0 : "auto",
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
    [expanded, layout.compact, mono, statusColor, theme],
  );

  const isPermissionInlineVisible =
    viewModel.status === "waiting_approval" &&
    Boolean(viewModel.targetAgentId) &&
    Boolean(liveInfo.permission);

  const shouldShowQuickReply =
    !viewModel.isTerminal &&
    Boolean(viewModel.targetAgentId) &&
    (viewModel.status === "waiting_input" || quickReplyOpen);

  const useStackedMobileHeader = layout.compact && expanded;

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
                setLiveInfo((prev) => ({ ...prev, permission: null }));
                setPermissionRefreshNonce((n) => n + 1);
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

          <View style={styles.actionsRow}>
            {viewModel.hasTargetThread ? (
              <ActionButton
                label={t("delegationCard.openThreadAction")}
                icon="ExternalLink"
                variant={isPermissionInlineVisible ? "secondary" : "primary"}
                compactSize
                theme={theme}
                compactLayout={layout.compact}
                onPress={handleOpenThread}
              />
            ) : null}
            {viewModel.hasTaskDetail ? (
              <ActionButton
                label={t("delegationCard.openTaskAction")}
                icon="ListChecks"
                variant="secondary"
                compactSize
                theme={theme}
                compactLayout={layout.compact}
                onPress={handleOpenTask}
              />
            ) : null}
            {!viewModel.isTerminal &&
            viewModel.targetAgentId &&
            viewModel.status !== "waiting_input" ? (
              <ActionButton
                label={
                  quickReplyOpen
                    ? t("delegationCard.hideReplyAction")
                    : t("delegationCard.quickReplyAction")
                }
                icon="MessageSquare"
                variant="ghost"
                compactSize
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => setQuickReplyOpen((prev) => !prev)}
              />
            ) : null}
            <View style={styles.rawActionSpacer}>
              <ActionButton
                label={
                  showRawCall
                    ? t("delegationCard.hideRawCallAction")
                    : t("delegationCard.viewRawCallAction")
                }
                icon="Terminal"
                variant="ghost"
                compactSize
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => setShowRawCall((prev) => !prev)}
              />
            </View>
          </View>

          {showRawCall ? (
            <View testID={`${cardTestId}-raw-call`} style={styles.rawBox}>
              <Text selectable style={styles.rawText}>
                {payload.rawCallJson}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});
