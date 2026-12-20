import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Loading, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  countBotTaskPendingPermissions,
  deriveBotTaskThreadLifecycleState,
  resolveBotThreadKind,
  type BotDefinition,
  type BotTaskLingeringAgent,
  type BotTaskListCounts,
  type BotTaskRecord,
  type BotTaskThreadBrief,
  type BotThreadSummary,
} from "../shared/contracts.js";
import { BotTaskEditorModal } from "./bot-task-editor-modal.js";
import { getBotTaskStatusLabelKey, getBotTaskStatusTone } from "./bot-task-timeline-card.js";
import {
  notifyBotTasksChanged,
  openHostBotGraph,
  openHostBotWorkbench,
  subscribeBotTasksChanged,
  type TeamCollabHostEntry,
} from "./host-registry.js";
import { translateCount, useTeamCollabTranslation } from "./messages.js";

export type BotTasksFilterKind = "active" | "drift" | "closed";

export interface BotTasksPanelProps {
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  canEdit: boolean;
  threads?: readonly BotThreadSummary[];
  archivedThreads?: readonly BotThreadSummary[];
  sourceThreadId?: string | null;
  focusedTaskId?: string | null;
  onFocusTaskConsumed?: () => void;
  onSwitchToThread?: (threadId: string) => void;
  onTasksChanged?: () => void;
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
};

const POLL_INTERVAL_MS = 10_000;

export function BotTasksPanel({
  theme,
  hostEntry,
  bot,
  actorMemberId,
  canEdit,
  threads = [],
  archivedThreads = [],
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
  const [openMenuTaskId, setOpenMenuTaskId] = useState<string | null>(null);
  const [lingeringNotice, setLingeringNotice] = useState<{
    taskId: string;
    taskTitle: string;
    agents: BotTaskLingeringAgent[];
  } | null>(null);
  const [archivingLingering, setArchivingLingering] = useState(false);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const lingeringSeqRef = useRef(0);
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
      lingeringSeqRef.current += 1;
      setFilter("active");
      setSearchDraft("");
      setSearchQuery("");
      setConfirmForceDispatchId(null);
      setHighlightedTaskId(null);
      setOpenMenuTaskId(null);
      setLingeringNotice(null);
      setArchivingLingering(false);
      setMutatingTaskId(null);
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
          filterParams = {
            driftStates: ["needs_review", "pending_confirm"],
            includeWaitingPermission: true,
            includeClosed: false,
          };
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
    const seq = ++lingeringSeqRef.current;
    const capturedBotId = bot.id;
    const isCurrent = () =>
      mountedRef.current &&
      seq === lingeringSeqRef.current &&
      prevBotIdRef.current === capturedBotId;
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
    } catch (error) {
      if (isCurrent()) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (mountedRef.current && prevBotIdRef.current === capturedBotId) {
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

  const handleOpenTopologyGraph = useCallback(() => {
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
  }, [actorMemberId, bot.id, hostEntry]);

  const openTaskThread = useCallback(
    (threadId: string, threadBotId?: string | null) => {
      if (threadBotId && threadBotId !== bot.id && hostEntry.hostId) {
        openHostBotWorkbench({
          hostId: hostEntry.hostId,
          botId: threadBotId,
          threadId,
          actorMemberId: actorMemberId ?? undefined,
        });
        return;
      }
      onSwitchToThread?.(threadId);
    },
    [actorMemberId, bot.id, hostEntry.hostId, onSwitchToThread],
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

  const urgentReviewCount = counts.driftAlert + (counts.waitingPermission ?? 0);
  const totalReviewCount = urgentReviewCount + (counts.pendingConfirm ?? 0);

  const filterChips = useMemo(
    () => [
      {
        id: "active" as const,
        label:
          counts.active > 0
            ? `${t("bots.tasksFilterActive")} (${counts.active})`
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
    [counts.active, totalReviewCount, t],
  );

  const showSearchBox = tasks.length > 5 || searchDraft.length > 0 || searchQuery.length > 0;

  return (
    <View testID="bot-tasks-panel" style={styles.root}>
      <View style={styles.topToolbar}>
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
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: chipBorderColor,
                    opacity: isQuietDrift ? 0.72 : 1,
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

        <View style={styles.headerActions}>
          <Pressable
            testID="bot-tasks-open-graph-btn"
            accessibilityRole="button"
            accessibilityLabel={t("bots.openGraphAction")}
            hitSlop={4}
            onPress={handleOpenTopologyGraph}
            style={[
              styles.iconBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="GitMerge" size={13} color={theme.colors.accent} />
          </Pressable>
          <Pressable
            testID="bot-tasks-refresh-btn"
            accessibilityRole="button"
            accessibilityLabel={t("bots.tasksRefreshAction")}
            hitSlop={4}
            onPress={() => void loadTasks()}
            style={[
              styles.iconBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
          {canEdit && hostEntry.createBotTask ? (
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
            if (!canEdit || !actorMemberId || !hostEntry.updateBotTask || eligibleCount === 0) {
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
                    const capturedBotId = bot.id;
                    const targetTaskId = lingeringNotice.taskId;
                    const targetTaskTitle = lingeringNotice.taskTitle;
                    const isCurrent = () =>
                      mountedRef.current &&
                      seq === lingeringSeqRef.current &&
                      prevBotIdRef.current === capturedBotId;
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

      {!loading && tasks.length === 0 && filter === "active" && !searchQuery ? (
        <View
          testID="bot-tasks-empty-onboarding"
          style={[
            styles.emptyBox,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, lineHeight: 17 }}>
            {t("bots.tasksEmptyActive")}
          </Text>
          <View style={styles.emptyActions}>
            {canEdit && hostEntry.createBotTask ? (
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
                <Icon name="Plus" size={11} color="#ffffff" />
                <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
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

      {!loading && tasks.length === 0 && (filter !== "active" || Boolean(searchQuery)) ? (
        <View
          style={[
            styles.emptyBox,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
            {t("bots.tasksEmptyFiltered")}
          </Text>
        </View>
      ) : null}

      {tasks.map((task) => {
        const isClosed = task.status === "done" || task.status === "cancelled";
        const isDriftAlert = !isClosed && task.driftState === "needs_review";
        const isPendingConfirm = !isClosed && task.driftState === "pending_confirm";
        const totalPendingPerms = !isClosed ? countBotTaskPendingPermissions(task) : 0;
        const hasPendingPermission = totalPendingPerms > 0;
        const isFocused = highlightedTaskId === task.taskId;
        const isBusy = mutatingTaskId === task.taskId;
        const isConfirmingForce = confirmForceDispatchId === task.taskId;
        const isMenuOpen = openMenuTaskId === task.taskId;
        const statusTone = getBotTaskStatusTone(task.status, theme);
        const resolvedThreads = resolveTaskLinkedThreads(task, threads, archivedThreads);
        const showBlocker =
          (task.status === "blocked" || task.status === "waiting") && Boolean(task.blockedReason);
        let cardBorderColor = theme.colors.border;
        if (isDriftAlert || hasPendingPermission) {
          cardBorderColor = theme.colors.statusDanger;
        } else if (isFocused) {
          cardBorderColor = theme.colors.accent;
        }

        const renderPrimaryAction = () => {
          if (isDriftAlert || isPendingConfirm || hasPendingPermission || isClosed) return null;

          if (task.status === "pending") {
            if (!canEdit || !hostEntry.dispatchBotTask) return null;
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
                  <Icon name="Play" size={11} color="#ffffff" />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
                    {t("bots.tasksDispatchNowAction")}
                  </Text>
                </Pressable>
              </View>
            );
          }

          if (
            task.sourceThreadId &&
            (onSwitchToThread ||
              (task.sourceThread?.botId &&
                task.sourceThread.botId !== bot.id &&
                Boolean(hostEntry.hostId))) &&
            resolvedThreads.length === 0
          ) {
            return (
              <View style={styles.actionRow}>
                <Pressable
                  testID={`bot-task-open-thread-${task.taskId}`}
                  accessibilityRole="button"
                  onPress={() => openTaskThread(task.sourceThreadId!, task.sourceThread?.botId)}
                  style={[
                    styles.actionBtn,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
                    {t("bots.tasksOpenThreadAction")}
                  </Text>
                </Pressable>
              </View>
            );
          }

          if (canEdit && hostEntry.updateBotTask) {
            return (
              <View style={styles.actionRow}>
                <Pressable
                  testID={`bot-task-primary-done-${task.taskId}`}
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
                  <Icon name="Check" size={11} color="#ffffff" />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
                    {t("bots.tasksMarkDoneAction")}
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

            {isMenuOpen ? (
              <View
                testID={`bot-task-more-menu-${task.taskId}`}
                style={[
                  styles.moreMenuRow,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                {canEdit && hostEntry.updateBotTask ? (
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

                {canEdit && hostEntry.updateBotTask ? (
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

                {canEdit && hostEntry.updateBotTask && !isClosed ? (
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

                {canEdit && hostEntry.updateBotTask && !isClosed && task.status !== "blocked" ? (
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

                {canEdit && hostEntry.updateBotTask && isClosed ? (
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

                {canEdit && hostEntry.updateBotTask && !isClosed ? (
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

            {resolvedThreads.length > 0
              ? (() => {
                  const primaryThr =
                    resolvedThreads.find((thr) => thr.relation === "source") ?? resolvedThreads[0]!;
                  const extraCount = resolvedThreads.length - 1;
                  const lifecycleMeta = getThreadLifecycleMeta(primaryThr, theme);
                  const threadRowBody = (
                    <>
                      <Icon name="MessageSquare" size={11} color={lifecycleMeta.color} />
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
                      {extraCount > 0 ? (
                        <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                          {`+${extraCount}`}
                        </Text>
                      ) : null}
                    </>
                  );
                  const isCrossBotThread = Boolean(primaryThr.botId !== bot.id && hostEntry.hostId);
                  return isCrossBotThread || onSwitchToThread ? (
                    <Pressable
                      testID={`bot-task-linked-thread-${task.taskId}`}
                      accessibilityRole="button"
                      hitSlop={4}
                      onPress={() => openTaskThread(primaryThr.threadId, primaryThr.botId)}
                      style={[
                        styles.linkedThreadBar,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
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
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      {threadRowBody}
                    </View>
                  );
                })()
              : null}

            {hasPendingPermission ? (
              <View
                testID={`bot-task-permission-alert-${task.taskId}`}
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
                    {translateCount(
                      t,
                      totalPendingPerms,
                      "bots.tasksPendingPermissionTitleOne",
                      "bots.tasksPendingPermissionTitle",
                    )}
                  </Text>
                </View>
                <View style={styles.actionRow}>
                  {task.sourceThreadId && onSwitchToThread ? (
                    <Pressable
                      testID={`bot-task-open-thread-${task.taskId}`}
                      accessibilityRole="button"
                      onPress={() => onSwitchToThread(task.sourceThreadId!)}
                      style={[
                        styles.actionBtn,
                        {
                          backgroundColor: theme.colors.statusDanger,
                          borderColor: theme.colors.statusDanger,
                        },
                      ]}
                    >
                      <Icon name="ExternalLink" size={11} color="#ffffff" />
                      <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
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
                  {canEdit && hostEntry.updateBotTask ? (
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
                  ) : null}
                  {task.sourceThreadId &&
                  (onSwitchToThread ||
                    (task.sourceThread?.botId &&
                      task.sourceThread.botId !== bot.id &&
                      Boolean(hostEntry.hostId))) ? (
                    <Pressable
                      testID={`bot-task-open-thread-${task.taskId}`}
                      accessibilityRole="button"
                      onPress={() => openTaskThread(task.sourceThreadId!, task.sourceThread?.botId)}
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
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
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
                    {t("bots.tasksPendingConfirmTitle")}
                  </Text>
                </View>
                <View style={styles.actionRow}>
                  {canEdit && hostEntry.updateBotTask ? (
                    <Pressable
                      testID={`bot-task-confirm-done-${task.taskId}`}
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() => void runTaskStatusUpdate(task, "done")}
                      style={[
                        styles.actionBtn,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                          opacity: isBusy ? 0.5 : 1,
                        },
                      ]}
                    >
                      <Icon name="Check" size={11} color={theme.colors.statusSuccess} />
                      <Text
                        style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}
                      >
                        {t("bots.tasksMarkDoneAction")}
                      </Text>
                    </Pressable>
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
                      <Icon name="ExternalLink" size={11} color={theme.colors.foregroundMuted} />
                      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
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

            {renderPrimaryAction()}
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
          threads={threads}
          archivedThreads={archivedThreads}
          sourceThreadId={sourceThreadId}
          onSaved={(savedTask, meta) => {
            if (
              savedTask.ownerBotId === bot.id &&
              prevBotIdRef.current === bot.id &&
              meta?.lingeringAgents &&
              meta.lingeringAgents.length > 0
            ) {
              lingeringSeqRef.current += 1;
              setLingeringNotice({
                taskId: savedTask.taskId,
                taskTitle: savedTask.title,
                agents: meta.lingeringAgents,
              });
            }
            emitChanged();
            void loadTasks({ silent: true });
            if (meta?.dispatchedThreadId && onSwitchToThread && savedTask.ownerBotId === bot.id) {
              onSwitchToThread(meta.dispatchedThreadId);
            }
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 8,
  },
  topToolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  filterGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
    flexShrink: 1,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginLeft: "auto",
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
    gap: 10,
  },
  emptyActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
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
    borderWidth: 1,
    borderRadius: 8,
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
  linkedThreadBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  threadStateChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
});
