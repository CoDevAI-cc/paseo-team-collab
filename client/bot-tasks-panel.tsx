import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Loading, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  type BotDefinition,
  type BotTaskListCounts,
  type BotTaskRecord,
} from "../shared/contracts.js";
import { BotTaskEditorModal } from "./bot-task-editor-modal.js";
import {
  getBotTaskPriorityLabelKey,
  getBotTaskStatusLabelKey,
  getBotTaskStatusTone,
} from "./bot-task-timeline-card.js";
import {
  notifyBotTasksChanged,
  openHostBotGraph,
  subscribeBotTasksChanged,
  type TeamCollabHostEntry,
} from "./host-registry.js";
import { translateCount, useTeamCollabTranslation } from "./messages.js";

export type BotTasksFilterKind = "active" | "drift" | "blocked_waiting" | "closed";

export interface BotTasksPanelProps {
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  canEdit: boolean;
  sourceThreadId?: string | null;
  focusedTaskId?: string | null;
  onFocusTaskConsumed?: () => void;
  onSwitchToThread?: (threadId: string) => void;
  onTasksChanged?: () => void;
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
};

const POLL_INTERVAL_MS = 10_000;

export function BotTasksPanel({
  theme,
  hostEntry,
  bot,
  actorMemberId,
  canEdit,
  sourceThreadId = null,
  focusedTaskId = null,
  onFocusTaskConsumed,
  onSwitchToThread,
  onTasksChanged,
}: BotTasksPanelProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();

  const [filter, setFilter] = useState<BotTasksFilterKind>("active");
  const [searchDraft, setSearchDraft] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [isComposing, setIsComposing] = useState(false);

  const [tasks, setTasks] = useState<BotTaskRecord[]>([]);
  const [counts, setCounts] = useState<BotTaskListCounts>(EMPTY_COUNTS);
  const [loading, setLoading] = useState(false);
  const [mutatingTaskId, setMutatingTaskId] = useState<string | null>(null);
  const [confirmForceDispatchId, setConfirmForceDispatchId] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<BotTaskRecord | null>(null);
  const [highlightedTaskId, setHighlightedTaskId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const selfNotifyRef = useRef(false);
  const prevBotIdRef = useRef(bot.id);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevBotIdRef.current !== bot.id) {
      prevBotIdRef.current = bot.id;
      setFilter("active");
      setSearchDraft("");
      setSearchQuery("");
      setConfirmForceDispatchId(null);
      setHighlightedTaskId(null);
    }
  }, [bot.id]);

  useEffect(() => {
    if (isComposing) return;
    const timer = setTimeout(() => {
      setSearchQuery(searchDraft.trim());
    }, 180);
    return () => clearTimeout(timer);
  }, [isComposing, searchDraft]);

  useEffect(() => {
    if (!focusedTaskId) return;
    setHighlightedTaskId(focusedTaskId);
    onFocusTaskConsumed?.();
  }, [focusedTaskId, onFocusTaskConsumed]);

  const loadTasks = useCallback(
    async (options?: { silent?: boolean }) => {
      const seq = ++loadSeqRef.current;
      if (!hostEntry.listBotTasks) {
        if (mountedRef.current && seq === loadSeqRef.current) {
          setTasks([]);
          setCounts(EMPTY_COUNTS);
          setLoading(false);
        }
        return;
      }
      if (!options?.silent) {
        setLoading(true);
      }
      try {
        let filterParams: Partial<Parameters<NonNullable<TeamCollabHostEntry["listBotTasks"]>>[0]>;
        if (filter === "drift") {
          filterParams = { onlyDriftAlert: true, includeClosed: false };
        } else if (filter === "blocked_waiting") {
          filterParams = { statuses: ["blocked", "waiting"], includeClosed: false };
        } else if (filter === "closed") {
          filterParams = { statuses: ["done", "cancelled"], includeClosed: true };
        } else {
          filterParams = { includeClosed: false };
        }
        const res = await hostEntry.listBotTasks({
          actorMemberId: actorMemberId ?? undefined,
          botId: bot.id,
          ...filterParams,
          ...(searchQuery ? { search: searchQuery } : {}),
          limit: 100,
        });
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setTasks(res.tasks);
        setCounts(res.counts);
      } catch {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [actorMemberId, bot.id, filter, hostEntry, searchQuery],
  );

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  useEffect(
    () =>
      subscribeBotTasksChanged(() => {
        if (selfNotifyRef.current) return;
        void loadTasks({ silent: true });
      }),
    [loadTasks],
  );

  useEffect(() => {
    const timer = setInterval(() => {
      void loadTasks({ silent: true });
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [loadTasks]);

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
    if (!canEdit || !actorMemberId || !hostEntry.updateBotTask || mutatingTaskId) return;
    setMutatingTaskId(task.taskId);
    try {
      const res = await hostEntry.updateBotTask({
        actorMemberId,
        taskId: task.taskId,
        status: nextStatus,
      });
      toast.show(t("bots.tasksToastSaved", { id: res.task.taskId }), { variant: "success" });
      emitChanged();
      await loadTasks({ silent: true });
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (mountedRef.current) {
        setMutatingTaskId(null);
      }
    }
  };

  const runDispatchNow = async (task: BotTaskRecord, ignoreDependencies: boolean) => {
    if (!canEdit || !actorMemberId || !hostEntry.dispatchBotTask || mutatingTaskId) return;
    if (!ignoreDependencies && task.unmetDependencies.length > 0) {
      setConfirmForceDispatchId(task.taskId);
      return;
    }
    setConfirmForceDispatchId(null);
    setMutatingTaskId(task.taskId);
    try {
      const res = await hostEntry.dispatchBotTask({
        actorMemberId,
        taskId: task.taskId,
        ...(sourceThreadId ? { threadId: sourceThreadId } : {}),
        ignoreDependencies,
      });
      toast.show(t("bots.tasksToastDispatched"), { variant: "success" });
      emitChanged();
      await loadTasks({ silent: true });
      if (res.threadId && onSwitchToThread) {
        onSwitchToThread(res.threadId);
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (mountedRef.current) {
        setMutatingTaskId(null);
      }
    }
  };

  const filterChips = useMemo(
    () => [
      { id: "active" as const, label: t("bots.tasksFilterActive") },
      {
        id: "drift" as const,
        label:
          counts.driftAlert > 0
            ? `${t("bots.tasksFilterDrift")} (${counts.driftAlert})`
            : t("bots.tasksFilterDrift"),
      },
      { id: "blocked_waiting" as const, label: t("bots.tasksFilterBlockedWaiting") },
      { id: "closed" as const, label: t("bots.tasksFilterClosed") },
    ],
    [counts.driftAlert, t],
  );

  return (
    <View testID="bot-tasks-panel" style={styles.root}>
      <View style={styles.headerRow}>
        <View style={styles.summaryRow}>
          <View
            style={[
              styles.countBadge,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
              {t("bots.tasksCountActive", { count: counts.active })}
            </Text>
          </View>
          {counts.driftAlert > 0 ? (
            <View
              style={[
                styles.countBadge,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.statusDanger,
                },
              ]}
            >
              <Icon name="AlertTriangle" size={11} color={theme.colors.statusDanger} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusDanger }}>
                {t("bots.tasksCountDrift", { count: counts.driftAlert })}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={styles.headerActions}>
          <Pressable
            testID="bot-tasks-open-graph-btn"
            accessibilityRole="button"
            accessibilityLabel={t("bots.openGraphAction")}
            onPress={() => {
              if (hostEntry.openBotGraph) {
                hostEntry.openBotGraph({
                  tab: "topology",
                  focusBotId: bot.id,
                  ...(actorMemberId ? { actorMemberId } : {}),
                });
              } else {
                openHostBotGraph({
                  hostId: hostEntry.hostId,
                  tab: "topology",
                  focusBotId: bot.id,
                  ...(actorMemberId ? { actorMemberId } : {}),
                });
              }
            }}
            style={[
              styles.smallBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="GitMerge" size={11} color={theme.colors.accent} />
            <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
              {t("bots.openGraphAction")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.tasksRefreshAction")}
            onPress={() => void loadTasks()}
            style={[
              styles.smallBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="RefreshCw" size={11} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {t("bots.tasksRefreshAction")}
            </Text>
          </Pressable>
          {canEdit && hostEntry.createBotTask ? (
            <Pressable
              testID="bot-tasks-new-btn"
              accessibilityRole="button"
              onPress={() => {
                setEditingTask(null);
                setEditorOpen(true);
              }}
              style={[
                styles.smallBtn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Icon name="Plus" size={11} color="#ffffff" />
              <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
                {t("bots.tasksNewAction")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={styles.filterRow}>
        {filterChips.map((chip) => {
          const active = filter === chip.id;
          const isDriftWarn = chip.id === "drift" && counts.driftAlert > 0;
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
              onPress={() => setFilter(chip.id)}
              style={[
                styles.chipBtn,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: chipBorderColor,
                },
              ]}
            >
              <Text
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

      {loading && tasks.length === 0 ? <Loading /> : null}

      {!loading && tasks.length === 0 ? (
        <View
          style={[
            styles.emptyBox,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
            {filter === "active" && !searchQuery
              ? t("bots.tasksEmptyActive")
              : t("bots.tasksEmptyFiltered")}
          </Text>
        </View>
      ) : null}

      {tasks.map((task) => {
        const isDrift = task.driftState === "needs_review";
        const isSettling = task.driftState === "settling";
        const isFocused = highlightedTaskId === task.taskId;
        const isBusy = mutatingTaskId === task.taskId;
        const isConfirmingForce = confirmForceDispatchId === task.taskId;
        const statusTone = getBotTaskStatusTone(task.status, theme);
        const isClosed = task.status === "done" || task.status === "cancelled";
        let cardBorderColor = theme.colors.border;
        if (isDrift) {
          cardBorderColor = theme.colors.statusDanger;
        } else if (isFocused) {
          cardBorderColor = theme.colors.accent;
        }

        return (
          <View
            key={task.taskId}
            testID={`bot-task-item-${task.taskId}`}
            style={[
              styles.taskCard,
              {
                backgroundColor: isFocused ? theme.colors.surface2 : theme.colors.surface1,
                borderColor: cardBorderColor,
              },
            ]}
          >
            <View style={styles.taskTopRow}>
              <Text
                numberOfLines={2}
                style={[styles.taskTitle, { color: theme.colors.foreground }]}
              >
                {task.title}
              </Text>
              <View style={styles.badgeGroup}>
                {task.autoCreated ? (
                  <View
                    style={[
                      styles.miniBadge,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                      {t("bots.tasksAutoBadge")}
                    </Text>
                  </View>
                ) : null}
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
              </View>
            </View>

            <View style={styles.metaRow}>
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {task.taskId}
              </Text>
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {t(getBotTaskPriorityLabelKey(task.priority))}
              </Text>
              {task.links.length > 0 ? (
                <View style={styles.metaInline}>
                  <Icon name="Link" size={11} color={theme.colors.foregroundMuted} />
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {translateCount(
                      t,
                      task.links.length,
                      "bots.tasksLinksCountOne",
                      "bots.tasksLinksCount",
                    )}
                  </Text>
                </View>
              ) : null}
              {task.deliverables.length > 0 ? (
                <View style={styles.metaInline}>
                  <Icon name="FileText" size={11} color={theme.colors.accent} />
                  <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                    {translateCount(
                      t,
                      task.deliverables.length,
                      "bots.tasksDeliverablesCountOne",
                      "bots.tasksDeliverablesCount",
                    )}
                  </Text>
                </View>
              ) : null}
              {task.acceptanceCriteria.length > 0 ? (
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("bots.tasksCriteriaCount", { count: task.acceptanceCriteria.length })}
                </Text>
              ) : null}
            </View>

            {task.summary ? (
              <Text numberOfLines={2} style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                {task.summary}
              </Text>
            ) : null}

            {task.blockedReason ? (
              <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
                {t("bots.tasksBlockedLabel", { reason: task.blockedReason })}
              </Text>
            ) : null}

            {task.unmetDependencies.length > 0 ? (
              <Text style={{ fontSize: 11, color: theme.colors.statusWarning }}>
                {translateCount(
                  t,
                  task.unmetDependencies.length,
                  "bots.tasksUnmetDepsLabelOne",
                  "bots.tasksUnmetDepsLabel",
                )}
              </Text>
            ) : null}

            {isSettling ? (
              <View
                style={[
                  styles.noticeStrip,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.statusWarning,
                  },
                ]}
              >
                <Icon name="Clock" size={12} color={theme.colors.statusWarning} />
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}>
                  {t("bots.tasksSettlingHint")}
                </Text>
              </View>
            ) : null}

            {isDrift ? (
              <View
                testID={`bot-task-drift-alert-${task.taskId}`}
                style={[
                  styles.driftBox,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.statusDanger,
                  },
                ]}
              >
                <View style={styles.driftTitleRow}>
                  <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: "600",
                      color: theme.colors.statusDanger,
                      flex: 1,
                    }}
                  >
                    {task.driftReason === "execution_failed_or_closed"
                      ? t("bots.tasksDriftFailedTitle")
                      : t("bots.tasksDriftTitle")}
                  </Text>
                </View>
                <View style={styles.actionRow}>
                  {canEdit ? (
                    <>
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
                        <Icon name="Check" size={11} color="#ffffff" />
                        <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
                          {t("bots.tasksMarkDoneAction")}
                        </Text>
                      </Pressable>
                      <Pressable
                        testID={`bot-task-drift-blocked-${task.taskId}`}
                        accessibilityRole="button"
                        disabled={isBusy}
                        onPress={() => void runTaskStatusUpdate(task, "blocked")}
                        style={[
                          styles.actionBtn,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: theme.colors.statusDanger,
                            opacity: isBusy ? 0.5 : 1,
                          },
                        ]}
                      >
                        <Icon name="Ban" size={11} color={theme.colors.statusDanger} />
                        <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
                          {t("bots.tasksMarkBlockedAction")}
                        </Text>
                      </Pressable>
                    </>
                  ) : null}
                  {task.sourceThreadId && onSwitchToThread ? (
                    <Pressable
                      testID={`bot-task-open-thread-${task.taskId}`}
                      accessibilityRole="button"
                      onPress={() => onSwitchToThread(task.sourceThreadId!)}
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

            {canEdit && isConfirmingForce ? (
              <View
                testID={`bot-task-force-confirm-${task.taskId}`}
                style={[
                  styles.driftBox,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.statusWarning,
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
                    <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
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

            {canEdit ? (
              <View style={styles.actionRow}>
                {!isClosed && hostEntry.dispatchBotTask ? (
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
                    <Icon name="Play" size={11} color="#ffffff" />
                    <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
                      {t("bots.tasksDispatchNowAction")}
                    </Text>
                  </Pressable>
                ) : null}

                {hostEntry.updateBotTask ? (
                  <Pressable
                    testID={`bot-task-edit-btn-${task.taskId}`}
                    accessibilityRole="button"
                    disabled={isBusy}
                    onPress={() => {
                      setEditingTask(task);
                      setEditorOpen(true);
                    }}
                    style={[
                      styles.actionBtn,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Icon name="Pencil" size={11} color={theme.colors.foreground} />
                    <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                      {t("bots.tasksEditAction")}
                    </Text>
                  </Pressable>
                ) : null}

                {!isClosed && !isDrift && hostEntry.updateBotTask ? (
                  <Pressable
                    testID={`bot-task-cancel-btn-${task.taskId}`}
                    accessibilityRole="button"
                    disabled={isBusy}
                    onPress={() => void runTaskStatusUpdate(task, "cancelled")}
                    style={[
                      styles.actionBtn,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t("bots.tasksCancelAction")}
                    </Text>
                  </Pressable>
                ) : null}

                {isClosed && hostEntry.updateBotTask ? (
                  <Pressable
                    testID={`bot-task-reopen-btn-${task.taskId}`}
                    accessibilityRole="button"
                    disabled={isBusy}
                    onPress={() => void runTaskStatusUpdate(task, "pending")}
                    style={[
                      styles.actionBtn,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Icon name="RotateCcw" size={11} color={theme.colors.foreground} />
                    <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                      {t("bots.tasksReopenAction")}
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  testID={`bot-task-flow-btn-${task.taskId}`}
                  accessibilityRole="button"
                  onPress={() => {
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
                  }}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                  <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                    {t("bots.tasksOpenFlowAction")}
                  </Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.actionRow}>
                <Pressable
                  testID={`bot-task-flow-btn-${task.taskId}`}
                  accessibilityRole="button"
                  onPress={() => {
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
                  }}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                  <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                    {t("bots.tasksOpenFlowAction")}
                  </Text>
                </Pressable>
              </View>
            )}
          </View>
        );
      })}

      {canEdit ? (
        <BotTaskEditorModal
          open={editorOpen}
          onOpenChange={setEditorOpen}
          theme={theme}
          hostEntry={hostEntry}
          bot={bot}
          actorMemberId={actorMemberId}
          editingTask={editingTask}
          sourceThreadId={sourceThreadId}
          onSaved={() => {
            emitChanged();
            void loadTasks({ silent: true });
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  summaryRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  countBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  filterRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chipBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 5,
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
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
  },
  taskCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 6,
  },
  taskTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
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
    gap: 5,
    flexShrink: 0,
  },
  miniBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  metaInline: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  noticeStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  driftBox: {
    borderWidth: 1,
    borderRadius: 8,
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
});
