import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type {
  BotGraphRootTaskChoice,
  BotGraphTopologyBotNode,
  BotGraphTopologyPayload,
  BotGraphTopologyTaskNode,
  CommandCenterTaskActionKind,
} from "../shared/contracts.js";
import { BotAvatar } from "./bot-avatars.js";
import {
  createCommandCenterIdempotencyKey,
  extractCommandCenterErrorCode,
  resolveCommandCenterErrorMessageKey,
  resolveTaskIconLucideName,
  type CommandCenterPalette,
} from "./bot-command-center-theme.js";
import {
  sanitizeLiveText,
  sortRootTasksByUrgency,
  type LiveBusinessStage,
} from "./bot-graph-live-model.js";
import { getBotTaskStatusLabelKey } from "./bot-task-timeline-card.js";
import { getTeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation, type TeamCollabTranslateFn } from "./messages.js";

export type TaskPanelStatusFilter =
  | "all"
  | "blocked"
  | "pending_review"
  | "in_progress"
  | "pending_confirm"
  | "done";

export interface BotCommandCenterTaskPanelProps {
  topology: BotGraphTopologyPayload;
  hostId: string;
  actorMemberId: string | null;
  palette: CommandCenterPalette;
  theme: PluginTheme;
  width?: number;
  compact?: boolean;
  onOpenRootTask(rootTaskId: string): void;
  onOpenBlockedForRoot?(choice: BotGraphRootTaskChoice): void;
  onTaskMutated(): void;
  onToast?(toast: { tone: "ok" | "warn" | "bad"; message: string }): void;
}

function resolveStageStyle(
  stage: LiveBusinessStage,
  hasReplyThread: boolean,
  palette: CommandCenterPalette,
  t: TeamCollabTranslateFn,
): { label: string; color: string; bg: string; border: string } {
  if (stage === "blocked") {
    return {
      label: t("botGraph.liveStageBlocked"),
      color: palette.bad,
      bg: palette.badSoft,
      border: palette.badBorder,
    };
  }
  if (hasReplyThread && stage !== "done") {
    return {
      label: t("botGraph.liveStagePendingConfirm"),
      color: palette.warn,
      bg: palette.warnSoft,
      border: palette.warnBorder,
    };
  }
  if (stage === "pending_confirm") {
    return {
      label: t("botGraph.taskPanelBadgePendingConfirm"),
      color: palette.warn,
      bg: palette.warnSoft,
      border: palette.warnBorder,
    };
  }
  if (stage === "pending_review") {
    return {
      label: t("botGraph.liveStagePendingReview"),
      color: palette.warn,
      bg: palette.warnSoft,
      border: palette.warnBorder,
    };
  }
  if (stage === "done") {
    return {
      label: t("botGraph.liveStageDone"),
      color: palette.ok,
      bg: palette.okSoft,
      border: palette.okBorder,
    };
  }
  return {
    label: t("botGraph.liveStageInProgress"),
    color: palette.run,
    bg: palette.runSoft,
    border: palette.runBorder,
  };
}

export function BotCommandCenterTaskPanel({
  topology,
  hostId,
  actorMemberId,
  palette,
  theme,
  width,
  compact = false,
  onOpenRootTask,
  onOpenBlockedForRoot,
  onTaskMutated,
  onToast,
}: BotCommandCenterTaskPanelProps) {
  const { t } = useTeamCollabTranslation();

  const [statusFilter, setStatusFilter] = useState<TaskPanelStatusFilter>("all");
  const [botFilter, setBotFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedRoots, setExpandedRoots] = useState<Record<string, boolean>>({});
  const [transferOpenTaskId, setTransferOpenTaskId] = useState<string | null>(null);
  const [transferTargetBotId, setTransferTargetBotId] = useState<string>("");
  const [busyTaskIds, setBusyTaskIds] = useState<Record<string, boolean>>({});
  const inFlightTaskIdsRef = useRef<Set<string>>(new Set());
  const actionIdempRef = useRef<Record<string, { sig: string; key: string }>>({});
  const mountedRef = useRef(true);
  const [inlineErrors, setInlineErrors] = useState<
    Record<string, { message: string; isStale: boolean }>
  >({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const botById = useMemo(
    () => new Map<string, BotGraphTopologyBotNode>(topology.bots.map((b) => [b.botId, b])),
    [topology.bots],
  );
  const visibleBots = useMemo(() => topology.bots.filter((b) => !b.hidden), [topology.bots]);

  const subtasksByRootId = useMemo(() => {
    const map = new Map<string, BotGraphTopologyTaskNode[]>();
    (topology.tasks ?? []).forEach((task) => {
      const list = map.get(task.rootTaskId) ?? [];
      if (task.taskId !== task.rootTaskId) {
        list.push(task);
      }
      map.set(task.rootTaskId, list);
    });
    return map;
  }, [topology.tasks]);

  const rootTaskNodeById = useMemo(() => {
    const map = new Map<string, BotGraphTopologyTaskNode>();
    (topology.tasks ?? []).forEach((task) => {
      if (task.taskId === task.rootTaskId) {
        map.set(task.rootTaskId, task);
      }
    });
    return map;
  }, [topology.tasks]);

  const replyRootTaskIds = useMemo(() => {
    const set = new Set<string>();
    (topology.threads ?? []).forEach((thr) => {
      if (thr.needsReply || thr.runtimeStatus === "needs_input") {
        (thr.relatedRootTaskIds ?? []).forEach((rootId) => {
          if (rootId) set.add(rootId);
        });
      }
    });
    return set;
  }, [topology.threads]);

  const sortedRootTasks = useMemo(() => {
    const rank = (stage: LiveBusinessStage): number => {
      if (stage === "blocked") return 0;
      if (stage === "pending_confirm") return 1;
      if (stage === "pending_review") return 2;
      if (stage === "in_progress") return 3;
      return 4;
    };
    return sortRootTasksByUrgency(topology.rootTaskChoices)
      .map((item) => {
        if (
          (item.choice.status === "done" || item.choice.status === "cancelled") &&
          item.choice.blockedTasks === 0
        ) {
          return { ...item, stage: "done" as LiveBusinessStage };
        }
        return item;
      })
      .sort((a, b) => rank(a.stage) - rank(b.stage));
  }, [topology.rootTaskChoices]);

  const stageCounts = useMemo(() => {
    const counts: Record<TaskPanelStatusFilter, number> = {
      all: sortedRootTasks.length,
      blocked: 0,
      pending_review: 0,
      in_progress: 0,
      pending_confirm: 0,
      done: 0,
    };
    sortedRootTasks.forEach((item) => {
      if (item.stage === "blocked") counts.blocked += 1;
      else if (item.stage === "pending_review") counts.pending_review += 1;
      else if (item.stage === "in_progress") counts.in_progress += 1;
      else if (item.stage === "pending_confirm") counts.pending_confirm += 1;
      else if (item.stage === "done") counts.done += 1;
    });
    return counts;
  }, [sortedRootTasks]);

  const filteredRootTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sortedRootTasks.filter(({ choice, stage }) => {
      if (statusFilter !== "all" && stage !== statusFilter) {
        return false;
      }
      if (botFilter !== "all") {
        const subs = subtasksByRootId.get(choice.rootTaskId) ?? [];
        const matchOwner = choice.ownerBotId === botFilter;
        const matchSub = subs.some((s) => s.ownerBotId === botFilter);
        if (!matchOwner && !matchSub) return false;
      }
      if (q) {
        const hay = [
          choice.title,
          choice.ownerBotName,
          choice.rootTaskId,
          ...(subtasksByRootId.get(choice.rootTaskId) ?? []).map((s) => s.title),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sortedRootTasks, statusFilter, botFilter, searchQuery, subtasksByRootId]);

  const summary = topology.commandCenterSummary;
  const rootThreadsDone = summary?.rootThreads.settled ?? 0;
  const rootThreadsTotal = summary?.rootThreads.total ?? 0;
  const subtasksDone = summary?.subtasks.done ?? 0;
  const subtasksTotal = summary?.subtasks.total ?? 0;

  const filterChips: Array<{
    key: TaskPanelStatusFilter;
    label: string;
    count: number;
    tone: "neutral" | "bad" | "warn" | "run" | "ok";
  }> = [
    {
      key: "all",
      label: t("botGraph.taskPanelFilterAll"),
      count: stageCounts.all,
      tone: "neutral",
    },
    {
      key: "blocked",
      label: t("botGraph.taskPanelFilterBlocked"),
      count: stageCounts.blocked,
      tone: "bad",
    },
    {
      key: "pending_review",
      label: t("botGraph.taskPanelFilterReview"),
      count: stageCounts.pending_review,
      tone: "warn",
    },
    {
      key: "in_progress",
      label: t("botGraph.taskPanelFilterInProgress"),
      count: stageCounts.in_progress,
      tone: "run",
    },
    {
      key: "pending_confirm",
      label: t("botGraph.taskPanelFilterPendingReply"),
      count: stageCounts.pending_confirm,
      tone: "warn",
    },
    {
      key: "done",
      label: t("botGraph.taskPanelFilterDone"),
      count: stageCounts.done,
      tone: "ok",
    },
  ];

  const handleTaskAction = async (params: {
    taskId: string;
    action: CommandCenterTaskActionKind;
    targetBotId?: string;
    expectedUpdatedAt?: string;
  }) => {
    if (inFlightTaskIdsRef.current.has(params.taskId)) {
      return;
    }
    const cleanActor = actorMemberId?.trim() || "";
    if (!cleanActor) {
      setInlineErrors((prev) => ({
        ...prev,
        [params.taskId]: { message: t("botGraph.errPermissionDenied"), isStale: false },
      }));
      return;
    }
    const hostEntry = hostId ? getTeamCollabHostEntry(hostId) : null;
    if (!hostEntry?.taskAction) {
      setInlineErrors((prev) => ({
        ...prev,
        [params.taskId]: { message: t("botGraph.taskPanelErrUnavailable"), isStale: false },
      }));
      return;
    }

    const sig = JSON.stringify({
      hostId,
      cleanActor,
      taskId: params.taskId,
      action: params.action,
      targetBotId: params.targetBotId ?? "",
      expectedUpdatedAt: params.expectedUpdatedAt ?? "",
    });
    const cachedIdemp = actionIdempRef.current[params.taskId];
    const idempotencyKey =
      cachedIdemp && cachedIdemp.sig === sig
        ? cachedIdemp.key
        : createCommandCenterIdempotencyKey(`cc_${params.action}`);
    actionIdempRef.current[params.taskId] = { sig, key: idempotencyKey };

    inFlightTaskIdsRef.current.add(params.taskId);
    setBusyTaskIds((prev) => ({ ...prev, [params.taskId]: true }));
    setInlineErrors((prev) => {
      const next = { ...prev };
      delete next[params.taskId];
      return next;
    });
    try {
      await hostEntry.taskAction({
        actorMemberId: cleanActor,
        taskId: params.taskId,
        action: params.action,
        ...(params.targetBotId ? { targetBotId: params.targetBotId } : {}),
        ...(params.expectedUpdatedAt ? { expectedUpdatedAt: params.expectedUpdatedAt } : {}),
        idempotencyKey,
      });
      delete actionIdempRef.current[params.taskId];
      if (!mountedRef.current) return;
      setTransferOpenTaskId((cur) => {
        if (cur === params.taskId) {
          setTransferTargetBotId("");
          return null;
        }
        return cur;
      });
      onTaskMutated();
      let toastKey = "botGraph.taskPanelToastClosed";
      if (params.action === "accept") toastKey = "botGraph.taskPanelToastAccepted";
      else if (params.action === "transfer") toastKey = "botGraph.taskPanelToastTransferred";
      onToast?.({ tone: "ok", message: t(toastKey as Parameters<typeof t>[0]) });
    } catch (err) {
      const errCode = extractCommandCenterErrorCode(err);
      if (
        errCode === "CONFLICT_ALREADY_SETTLED" ||
        errCode === "CONFLICT_STALE_VERSION" ||
        errCode === "CONFLICT_IDEMPOTENCY_MISMATCH"
      ) {
        delete actionIdempRef.current[params.taskId];
      }
      if (!mountedRef.current) return;
      const isStale = errCode === "CONFLICT_STALE_VERSION";
      const codeKey = resolveCommandCenterErrorMessageKey(err);
      let message: string;
      if (codeKey) {
        message = t(codeKey as Parameters<typeof t>[0]);
      } else if (err instanceof Error) {
        message = err.message;
      } else {
        message = t("botGraph.taskPanelErrGeneric");
      }
      setInlineErrors((prev) => ({
        ...prev,
        [params.taskId]: { message, isStale },
      }));
      onToast?.({ tone: isStale ? "warn" : "bad", message });
    } finally {
      inFlightTaskIdsRef.current.delete(params.taskId);
      if (mountedRef.current) {
        setBusyTaskIds((prev) => {
          if (!prev[params.taskId]) return prev;
          const next = { ...prev };
          delete next[params.taskId];
          return next;
        });
      }
    }
  };

  const renderTransferPicker = (
    taskId: string,
    currentOwnerBotId: string,
    expectedUpdatedAt?: string,
  ) => {
    const candidates = visibleBots.filter((b) => b.botId !== currentOwnerBotId);
    const selectedTarget =
      transferTargetBotId && candidates.some((b) => b.botId === transferTargetBotId)
        ? transferTargetBotId
        : (candidates[0]?.botId ?? "");
    const isBusy = Boolean(busyTaskIds[taskId]);
    const canConfirm = Boolean(selectedTarget) && selectedTarget !== currentOwnerBotId;
    return (
      <View
        testID={`cc-task-transfer-panel-${taskId}`}
        style={[
          styles.transferBox,
          { backgroundColor: palette.surface2, borderColor: palette.border },
        ]}
      >
        <Text style={[styles.transferLabel, { color: palette.textSecondary }]}>
          {t("botGraph.taskPanelTransferTargetLabel")}
        </Text>
        <View style={styles.transferTargetsWrap}>
          {candidates.map((bot) => {
            const active = selectedTarget === bot.botId;
            const shortName = bot.shortName?.trim() || sanitizeLiveText(bot.name) || bot.botId;
            return (
              <Pressable
                key={bot.botId}
                testID={`cc-task-transfer-opt-${taskId}-${bot.botId}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                disabled={isBusy}
                onPress={() => setTransferTargetBotId(bot.botId)}
                style={[
                  styles.transferChip,
                  compact && styles.transferChipCompact,
                  {
                    backgroundColor: active ? palette.accentSoft : palette.surface1,
                    borderColor: active ? palette.accent : palette.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.transferChipText,
                    { color: active ? palette.accent : palette.text },
                  ]}
                >
                  {shortName}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <View style={styles.transferFooter}>
          <Pressable
            testID={`cc-task-transfer-confirm-${taskId}`}
            accessibilityRole="button"
            disabled={isBusy || !canConfirm}
            onPress={() =>
              void handleTaskAction({
                taskId,
                action: "transfer",
                targetBotId: selectedTarget,
                expectedUpdatedAt,
              })
            }
            style={[
              styles.actionBtn,
              {
                backgroundColor: palette.accent,
                borderColor: palette.accent,
                opacity: isBusy || !canConfirm ? 0.55 : 1,
              },
            ]}
          >
            <Text style={[styles.actionBtnText, { color: palette.accentFg }]}>
              {t("botGraph.taskPanelTransferConfirm")}
            </Text>
          </Pressable>
          <Pressable
            testID={`cc-task-transfer-cancel-${taskId}`}
            accessibilityRole="button"
            disabled={isBusy}
            onPress={() => {
              setTransferOpenTaskId(null);
              setTransferTargetBotId("");
            }}
            style={[
              styles.actionBtn,
              { backgroundColor: palette.surface1, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.actionBtnText, { color: palette.textSecondary }]}>
              {t("botGraph.delegateCancelAction")}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  };

  const chipHitSlop = compact ? ({ top: 4, bottom: 4, left: 2, right: 2 } as const) : undefined;
  const actionHitSlop = compact ? ({ top: 4, bottom: 4, left: 2, right: 2 } as const) : undefined;

  return (
    <View
      testID="bot-live-right-rail"
      style={[
        styles.panel,
        width
          ? { flexGrow: 0, flexShrink: 0, width, minWidth: 320, maxWidth: 400 }
          : styles.panelFlex,
        { backgroundColor: palette.surface1, borderColor: palette.border },
      ]}
    >
      <View
        testID="bot-live-p1-panel"
        style={[
          styles.header,
          compact && styles.headerCompact,
          { borderBottomColor: palette.border },
        ]}
      >
        <View style={styles.headerTopRow}>
          <Text style={[styles.panelTitle, { color: palette.text }]}>
            {t("botGraph.taskPanelTitle")}
          </Text>
          <Text
            testID="cc-task-panel-count"
            style={[styles.countText, { color: palette.textMuted }]}
          >
            {`${filteredRootTasks.length} / ${sortedRootTasks.length}`}
          </Text>
        </View>

        <Text
          testID="cc-task-panel-summary"
          style={[styles.summaryLine, { color: palette.textMuted }]}
        >
          {t("botGraph.taskPanelGlobalSummary", {
            rootDone: rootThreadsDone,
            rootTotal: rootThreadsTotal,
            subDone: subtasksDone,
            subTotal: subtasksTotal,
          })}
        </Text>

        <View style={styles.searchRow}>
          <View
            style={[styles.searchBox, { backgroundColor: palette.bg, borderColor: palette.border }]}
          >
            <Icon name="Search" size={12} color={palette.textMuted} />
            <TextInput
              testID="cc-task-search-input"
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder={t("botGraph.taskPanelSearchPlaceholder")}
              placeholderTextColor={palette.textMuted}
              accessibilityLabel={t("botGraph.taskPanelSearchPlaceholder")}
              style={[styles.searchInput, { color: palette.text }]}
            />
          </View>
        </View>

        <View style={styles.filterRow}>
          {filterChips.map((chip) => {
            const active = statusFilter === chip.key;
            let activeBg = palette.surface2;
            let activeBorder = palette.borderStrong;
            let activeText = palette.text;
            if (chip.tone === "bad") {
              activeBg = palette.badSoft;
              activeBorder = palette.badBorder;
              activeText = palette.bad;
            } else if (chip.tone === "warn") {
              activeBg = palette.warnSoft;
              activeBorder = palette.warnBorder;
              activeText = palette.warn;
            } else if (chip.tone === "run") {
              activeBg = palette.runSoft;
              activeBorder = palette.runBorder;
              activeText = palette.run;
            } else if (chip.tone === "ok") {
              activeBg = palette.okSoft;
              activeBorder = palette.okBorder;
              activeText = palette.ok;
            }
            return (
              <Pressable
                key={chip.key}
                testID={`cc-task-filter-${chip.key}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                hitSlop={chipHitSlop}
                onPress={() => setStatusFilter(chip.key)}
                style={[
                  styles.filterChip,
                  compact && styles.filterChipCompact,
                  {
                    backgroundColor: active ? activeBg : palette.bg,
                    borderColor: active ? activeBorder : palette.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.filterChipText,
                    {
                      color: active ? activeText : palette.textSecondary,
                      fontWeight: active ? "600" : "400",
                    },
                  ]}
                >
                  {`${chip.label} ${chip.count}`}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {visibleBots.length > 1 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.botFilterRow}
          >
            <Pressable
              testID="cc-task-bot-filter-all"
              accessibilityRole="button"
              accessibilityState={{ selected: botFilter === "all" }}
              hitSlop={chipHitSlop}
              onPress={() => setBotFilter("all")}
              style={[
                styles.botFilterChip,
                compact && styles.botFilterChipCompact,
                {
                  backgroundColor: botFilter === "all" ? palette.accentSoft : palette.bg,
                  borderColor: botFilter === "all" ? palette.accent : palette.border,
                },
              ]}
            >
              <Text
                style={[
                  styles.botFilterText,
                  { color: botFilter === "all" ? palette.accent : palette.textMuted },
                ]}
              >
                {t("botGraph.taskPanelBotAll")}
              </Text>
            </Pressable>
            {visibleBots.map((bot) => {
              const active = botFilter === bot.botId;
              const shortName = bot.shortName?.trim() || sanitizeLiveText(bot.name) || bot.botId;
              return (
                <Pressable
                  key={bot.botId}
                  testID={`cc-task-bot-filter-${bot.botId}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  hitSlop={chipHitSlop}
                  onPress={() => setBotFilter(active ? "all" : bot.botId)}
                  style={[
                    styles.botFilterChip,
                    compact && styles.botFilterChipCompact,
                    {
                      backgroundColor: active ? palette.accentSoft : palette.bg,
                      borderColor: active ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.botFilterText,
                      { color: active ? palette.accent : palette.textMuted },
                    ]}
                  >
                    {shortName}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>

      {(() => {
        const listInner =
          filteredRootTasks.length === 0 ? (
            <View style={styles.emptyWrap}>
              <Text style={[styles.emptyText, { color: palette.textMuted }]}>
                {t("botGraph.taskPanelEmpty")}
              </Text>
            </View>
          ) : (
            filteredRootTasks.map(({ choice, stage, progress }) => {
              const hasReplyThread = replyRootTaskIds.has(choice.rootTaskId);
              const stageMeta = resolveStageStyle(stage, hasReplyThread, palette, t);
              const rootNode = rootTaskNodeById.get(choice.rootTaskId);
              const ownerBot = botById.get(choice.ownerBotId);
              const subs = subtasksByRootId.get(choice.rootTaskId) ?? [];
              const crossBotBlocker = subs.find(
                (s) => s.status === "blocked" && s.ownerBotId !== choice.ownerBotId,
              );
              const crossBotBlockerName = crossBotBlocker
                ? botById.get(crossBotBlocker.ownerBotId)?.shortName?.trim() ||
                  botById.get(crossBotBlocker.ownerBotId)?.name?.trim() ||
                  crossBotBlocker.ownerBotId
                : null;
              const expanded = Boolean(expandedRoots[choice.rootTaskId]);
              const iconName = resolveTaskIconLucideName(rootNode?.iconKey);
              const errInfo = inlineErrors[choice.rootTaskId];
              const isBusy = Boolean(busyTaskIds[choice.rootTaskId]);
              const isTerminal = choice.status === "done" || choice.status === "cancelled";
              const hasTransferCandidates = visibleBots.some((b) => b.botId !== choice.ownerBotId);
              const isNotStartedPending =
                choice.status === "pending" &&
                !hasReplyThread &&
                (choice.subtreePendingRollupTasks ?? 0) === 0 &&
                (choice.pendingConfirmTasks ?? 0) === 0;
              const showPrimaryAccept =
                !isTerminal &&
                stage !== "blocked" &&
                !hasReplyThread &&
                (stage === "pending_review" ||
                  (stage === "pending_confirm" && !isNotStartedPending));
              const showSecondaryAccept =
                !isTerminal &&
                stage !== "blocked" &&
                !hasReplyThread &&
                (stage === "in_progress" || isNotStartedPending);
              const showAcceptButton = showPrimaryAccept || showSecondaryAccept;

              const runsCaption = progress.hasRunCounts
                ? t("botGraph.taskPanelRootSubCaption", {
                    rootDone: progress.runsDone,
                    rootTotal: progress.runsTotal,
                    subDone: progress.tasksDone,
                    subTotal: progress.tasksTotal,
                  })
                : t("botGraph.liveTasksProgress", {
                    done: progress.tasksDone,
                    total: progress.tasksTotal,
                  });

              let barColor = palette.run;
              if (stage === "blocked") barColor = palette.bad;
              else if (
                stage === "pending_review" ||
                stage === "pending_confirm" ||
                (hasReplyThread && !isTerminal)
              ) {
                barColor = palette.warn;
              } else if (stage === "done") barColor = palette.ok;

              return (
                <View
                  key={choice.rootTaskId}
                  style={[
                    styles.card,
                    {
                      backgroundColor: palette.bg,
                      borderColor: stage === "blocked" ? palette.badBorder : palette.border,
                    },
                  ]}
                >
                  <Pressable
                    testID={`bot-live-root-card-${choice.rootTaskId}`}
                    accessibilityRole="button"
                    accessibilityLabel={sanitizeLiveText(choice.title)}
                    onPress={() => onOpenRootTask(choice.rootTaskId)}
                    style={styles.cardTopPress}
                  >
                    <View style={styles.cardTitleRow}>
                      <View
                        style={[
                          styles.taskIconBox,
                          { backgroundColor: palette.surface2, borderColor: palette.border },
                        ]}
                      >
                        <Icon
                          name={iconName}
                          size={13}
                          color={stage === "blocked" ? palette.bad : palette.textSecondary}
                        />
                      </View>
                      <Text numberOfLines={2} style={[styles.cardTitle, { color: palette.text }]}>
                        {sanitizeLiveText(choice.title) || t("botGraph.liveP1TitleClean")}
                      </Text>
                      <View
                        testID={`bot-live-root-stage-${choice.rootTaskId}`}
                        style={[
                          styles.stageBadge,
                          { backgroundColor: stageMeta.bg, borderColor: stageMeta.border },
                        ]}
                      >
                        <Text style={[styles.stageBadgeText, { color: stageMeta.color }]}>
                          {stageMeta.label}
                        </Text>
                      </View>
                    </View>

                    <View style={styles.metaRow}>
                      {ownerBot ? (
                        <BotAvatar
                          avatar={ownerBot.avatar}
                          avatarDataUri={ownerBot.avatarDataUri}
                          size={16}
                          showBadges={false}
                          theme={theme}
                        />
                      ) : null}
                      <Text
                        numberOfLines={1}
                        style={[styles.metaText, { color: palette.textMuted }]}
                      >
                        {sanitizeLiveText(choice.ownerBotName) || choice.ownerBotId}
                      </Text>
                      {crossBotBlockerName ? (
                        <View
                          style={[
                            styles.crossBlockerPill,
                            { backgroundColor: palette.badSoft, borderColor: palette.badBorder },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[styles.crossBlockerText, { color: palette.bad }]}
                          >
                            {t("botGraph.taskPanelCrossBotBlocker", {
                              bot: crossBotBlockerName,
                            })}
                          </Text>
                        </View>
                      ) : null}
                    </View>

                    <View style={styles.progressMetaRow}>
                      <Text
                        testID={`bot-live-root-runs-${choice.rootTaskId}`}
                        style={[styles.progressText, { color: palette.textMuted }]}
                      >
                        {runsCaption}
                      </Text>
                      <Text
                        testID={`bot-live-root-tasks-${choice.rootTaskId}`}
                        style={[styles.progressPctText, { color: palette.textSecondary }]}
                      >
                        {`${progress.taskPct}%`}
                      </Text>
                    </View>

                    <View style={[styles.progressTrack, { backgroundColor: palette.surface2 }]}>
                      <View
                        style={[
                          styles.progressFill,
                          { width: `${progress.taskPct}%`, backgroundColor: barColor },
                        ]}
                      />
                    </View>
                  </Pressable>

                  {errInfo ? (
                    <View
                      testID={`cc-task-error-${choice.rootTaskId}`}
                      style={[
                        styles.inlineErrorBox,
                        { backgroundColor: palette.badSoft, borderColor: palette.badBorder },
                      ]}
                    >
                      <Text style={[styles.inlineErrorText, { color: palette.bad }]}>
                        {errInfo.message}
                      </Text>
                      {errInfo.isStale ? (
                        <Pressable
                          testID={`cc-task-refresh-${choice.rootTaskId}`}
                          accessibilityRole="button"
                          onPress={() => {
                            setInlineErrors((prev) => {
                              const next = { ...prev };
                              delete next[choice.rootTaskId];
                              return next;
                            });
                            onTaskMutated();
                          }}
                          style={[
                            styles.inlineRefreshBtn,
                            { backgroundColor: palette.surface1, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.inlineRefreshText, { color: palette.accent }]}>
                            {t("botGraph.refreshAction")}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}

                  <View style={[styles.actionFooter, compact && styles.actionFooterCompact]}>
                    <View
                      style={[styles.quickActionsRow, compact && styles.quickActionsRowCompact]}
                    >
                      {stage === "blocked" && onOpenBlockedForRoot ? (
                        <Pressable
                          testID={`bot-live-root-handle-blocked-${choice.rootTaskId}`}
                          accessibilityRole="button"
                          hitSlop={actionHitSlop}
                          onPress={() => onOpenBlockedForRoot(choice)}
                          style={[
                            styles.actionBtn,
                            compact && styles.actionBtnCompact,
                            { backgroundColor: palette.badSoft, borderColor: palette.badBorder },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.actionBtnText,
                              compact && styles.actionBtnTextCompact,
                              { color: palette.bad },
                            ]}
                          >
                            {t("botGraph.liveBlockedHandleAction")}
                          </Text>
                        </Pressable>
                      ) : null}

                      {!isTerminal && stage !== "blocked" && hasReplyThread ? (
                        <Pressable
                          testID={`cc-task-reply-${choice.rootTaskId}`}
                          accessibilityRole="button"
                          hitSlop={actionHitSlop}
                          onPress={() =>
                            onOpenBlockedForRoot
                              ? onOpenBlockedForRoot(choice)
                              : onOpenRootTask(choice.rootTaskId)
                          }
                          style={[
                            styles.actionBtn,
                            compact && styles.actionBtnCompact,
                            { backgroundColor: palette.warnSoft, borderColor: palette.warnBorder },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.actionBtnText,
                              compact && styles.actionBtnTextCompact,
                              { color: palette.warn },
                            ]}
                          >
                            {t("botGraph.taskPanelReplyAction")}
                          </Text>
                        </Pressable>
                      ) : null}

                      {!isTerminal ? (
                        <>
                          {showAcceptButton ? (
                            <Pressable
                              testID={`cc-task-accept-${choice.rootTaskId}`}
                              accessibilityRole="button"
                              hitSlop={actionHitSlop}
                              disabled={isBusy}
                              onPress={() =>
                                void handleTaskAction({
                                  taskId: choice.rootTaskId,
                                  action: "accept",
                                  expectedUpdatedAt: choice.updatedAt,
                                })
                              }
                              style={[
                                styles.actionBtn,
                                compact && styles.actionBtnCompact,
                                {
                                  backgroundColor: showPrimaryAccept
                                    ? palette.okSoft
                                    : palette.surface2,
                                  borderColor: showPrimaryAccept
                                    ? palette.okBorder
                                    : palette.border,
                                  opacity: isBusy ? 0.6 : 1,
                                },
                              ]}
                            >
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.actionBtnText,
                                  compact && styles.actionBtnTextCompact,
                                  {
                                    color: showPrimaryAccept ? palette.ok : palette.textSecondary,
                                  },
                                ]}
                              >
                                {t("botGraph.taskPanelAcceptAction")}
                              </Text>
                            </Pressable>
                          ) : null}

                          <Pressable
                            testID={`cc-task-close-${choice.rootTaskId}`}
                            accessibilityRole="button"
                            hitSlop={actionHitSlop}
                            disabled={isBusy}
                            onPress={() =>
                              void handleTaskAction({
                                taskId: choice.rootTaskId,
                                action: "close",
                                expectedUpdatedAt: choice.updatedAt,
                              })
                            }
                            style={[
                              styles.actionBtn,
                              compact && styles.actionBtnCompact,
                              {
                                backgroundColor: palette.surface2,
                                borderColor: palette.border,
                                opacity: isBusy ? 0.6 : 1,
                              },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.actionBtnText,
                                compact && styles.actionBtnTextCompact,
                                { color: palette.textSecondary },
                              ]}
                            >
                              {t("botGraph.taskPanelCloseAction")}
                            </Text>
                          </Pressable>

                          <Pressable
                            testID={`cc-task-transfer-${choice.rootTaskId}`}
                            accessibilityRole="button"
                            hitSlop={actionHitSlop}
                            disabled={isBusy || !hasTransferCandidates}
                            onPress={() => {
                              if (!hasTransferCandidates) return;
                              if (transferOpenTaskId === choice.rootTaskId) {
                                setTransferOpenTaskId(null);
                                setTransferTargetBotId("");
                              } else {
                                setTransferOpenTaskId(choice.rootTaskId);
                                const nextBot =
                                  visibleBots.find((b) => b.botId !== choice.ownerBotId)?.botId ??
                                  "";
                                setTransferTargetBotId(nextBot);
                              }
                            }}
                            style={[
                              styles.actionBtn,
                              compact && styles.actionBtnCompact,
                              {
                                backgroundColor:
                                  transferOpenTaskId === choice.rootTaskId
                                    ? palette.accentSoft
                                    : palette.surface2,
                                borderColor:
                                  transferOpenTaskId === choice.rootTaskId
                                    ? palette.accent
                                    : palette.border,
                                opacity: isBusy || !hasTransferCandidates ? 0.5 : 1,
                              },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.actionBtnText,
                                compact && styles.actionBtnTextCompact,
                                {
                                  color:
                                    transferOpenTaskId === choice.rootTaskId
                                      ? palette.accent
                                      : palette.textSecondary,
                                },
                              ]}
                            >
                              {t("botGraph.taskPanelTransferAction")}
                            </Text>
                          </Pressable>
                        </>
                      ) : null}
                    </View>

                    {subs.length > 0 ? (
                      <Pressable
                        testID={`cc-task-expand-${choice.rootTaskId}`}
                        accessibilityRole="button"
                        accessibilityState={{ expanded }}
                        hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : undefined}
                        onPress={() =>
                          setExpandedRoots((prev) => ({
                            ...prev,
                            [choice.rootTaskId]: !prev[choice.rootTaskId],
                          }))
                        }
                        style={[styles.expandBtn, compact && styles.expandBtnCompact]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.expandBtnText,
                            compact && styles.expandBtnTextCompact,
                            { color: palette.textMuted },
                          ]}
                        >
                          {t("botGraph.taskPanelSubtasksCount", { count: subs.length })}
                        </Text>
                        <Icon
                          name={expanded ? "ChevronUp" : "ChevronDown"}
                          size={12}
                          color={palette.textMuted}
                        />
                      </Pressable>
                    ) : null}
                  </View>

                  {transferOpenTaskId === choice.rootTaskId
                    ? renderTransferPicker(choice.rootTaskId, choice.ownerBotId, choice.updatedAt)
                    : null}

                  {expanded && subs.length > 0 ? (
                    <View
                      testID={`cc-task-subtasks-${choice.rootTaskId}`}
                      style={[styles.subtaskList, { borderTopColor: palette.border }]}
                    >
                      {subs.map((sub) => {
                        const subOwner = botById.get(sub.ownerBotId);
                        const subIcon = resolveTaskIconLucideName(sub.iconKey);
                        let dotColor = palette.run;
                        if (sub.status === "blocked") dotColor = palette.bad;
                        else if (sub.status === "waiting") dotColor = palette.warn;
                        else if (sub.status === "done" || sub.status === "cancelled") {
                          dotColor = palette.ok;
                        }
                        const subErr = inlineErrors[sub.taskId];
                        return (
                          <View
                            key={sub.taskId}
                            testID={`cc-subtask-row-${sub.taskId}`}
                            style={[
                              styles.subtaskRow,
                              {
                                backgroundColor: palette.surface1,
                                borderColor: palette.border,
                              },
                            ]}
                          >
                            <View style={[styles.subtaskDot, { backgroundColor: dotColor }]} />
                            <Icon name={subIcon} size={11} color={palette.textMuted} />
                            <Text
                              numberOfLines={2}
                              style={[styles.subtaskTitle, { color: palette.text }]}
                            >
                              {sub.title}
                            </Text>
                            <Text
                              numberOfLines={1}
                              style={[styles.subtaskOwner, { color: palette.textMuted }]}
                            >
                              {subOwner?.shortName?.trim() || subOwner?.name || sub.ownerBotId}
                            </Text>
                            <Text style={[styles.subtaskStatus, { color: dotColor }]}>
                              {t(getBotTaskStatusLabelKey(sub.status))}
                            </Text>
                            {subErr ? (
                              <Text style={[styles.inlineErrorText, { color: palette.bad }]}>
                                {subErr.message}
                              </Text>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              );
            })
          );
        if (compact) {
          return (
            <View
              testID="cc-task-panel-list"
              style={[styles.listContent, styles.listContentCompact]}
            >
              {listInner}
            </View>
          );
        }
        return (
          <ScrollView
            testID="cc-task-panel-list"
            style={styles.listScroll}
            contentContainerStyle={styles.listContent}
          >
            {listInner}
          </ScrollView>
        );
      })()}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    borderWidth: 1,
    borderRadius: 12,
    overflow: "hidden",
    minHeight: 0,
    minWidth: 0,
  },
  panelFlex: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 10,
    gap: 8,
    borderBottomWidth: 1,
  },
  headerTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  panelTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  countText: {
    fontSize: 11,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  summaryLine: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchBox: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    height: 32,
  },
  searchInput: {
    flex: 1,
    fontSize: 12,
    paddingVertical: 0,
    minWidth: 0,
  },
  filterRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingVertical: 2,
  },
  headerCompact: {
    paddingHorizontal: 8,
    paddingTop: 8,
    paddingBottom: 8,
  },
  filterChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
    justifyContent: "center",
  },
  filterChipCompact: {
    minHeight: 36,
    paddingHorizontal: 10,
  },
  filterChipText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  botFilterRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  botFilterChip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    justifyContent: "center",
  },
  botFilterChipCompact: {
    minHeight: 36,
    paddingHorizontal: 10,
  },
  botFilterText: {
    fontSize: 10,
    fontWeight: "500",
  },
  listScroll: {
    flex: 1,
    minHeight: 0,
  },
  listContent: {
    padding: 10,
    gap: 8,
    paddingBottom: 20,
  },
  listContentCompact: {
    paddingHorizontal: 6,
    paddingTop: 8,
    paddingBottom: 24,
  },
  emptyWrap: {
    paddingVertical: 24,
    alignItems: "center",
  },
  emptyText: {
    fontSize: 12,
  },
  card: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 8,
  },
  cardTopPress: {
    gap: 6,
  },
  cardTitleRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  taskIconBox: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  cardTitle: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 16,
  },
  stageBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
    flexShrink: 0,
  },
  stageBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  metaText: {
    fontSize: 11,
  },
  crossBlockerPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  crossBlockerText: {
    fontSize: 10,
    fontWeight: "600",
  },
  progressMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  progressText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  progressPctText: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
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
  actionFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  actionFooterCompact: {
    gap: 4,
  },
  quickActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  quickActionsRowCompact: {
    gap: 4,
    flexShrink: 1,
  },
  actionBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    justifyContent: "center",
  },
  actionBtnCompact: {
    minHeight: 36,
    paddingHorizontal: 6,
  },
  actionBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  actionBtnTextCompact: {
    fontSize: 10,
  },
  expandBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  expandBtnCompact: {
    minHeight: 36,
    paddingHorizontal: 4,
    marginLeft: "auto",
  },
  expandBtnText: {
    fontSize: 11,
  },
  expandBtnTextCompact: {
    fontSize: 10,
  },
  transferBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 6,
  },
  transferLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  transferTargetsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  transferChip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
    justifyContent: "center",
  },
  transferChipCompact: {
    minHeight: 36,
    paddingHorizontal: 10,
  },
  transferChipText: {
    fontSize: 11,
    fontWeight: "500",
  },
  transferFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 6,
  },
  inlineErrorBox: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  inlineErrorText: {
    fontSize: 11,
    flex: 1,
  },
  inlineRefreshBtn: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  inlineRefreshText: {
    fontSize: 11,
    fontWeight: "600",
  },
  subtaskList: {
    borderTopWidth: 1,
    paddingTop: 8,
    gap: 6,
  },
  subtaskRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  subtaskDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  subtaskTitle: {
    flex: 1,
    fontSize: 11,
    fontWeight: "500",
    minWidth: 80,
  },
  subtaskOwner: {
    fontSize: 10,
  },
  subtaskStatus: {
    fontSize: 10,
    fontWeight: "600",
  },
});
