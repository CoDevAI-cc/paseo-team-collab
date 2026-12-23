import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginButtonContentProps, PluginButtonIconProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  computeBotDockAlertSummary,
  type BotInboxNeedsInputItem,
  type BotTaskRecord,
} from "../shared/contracts.js";
import { deepJsonEqual } from "../shared/sidebar-model.js";
import { pickReadableForeground } from "./appearance.js";
import {
  getCachedBotName,
  openHostBotGraph,
  openHostBotTasks,
  openHostBotWorkbench,
  requestFocusBotTask,
  requestOpenBotInbox,
  useSharedBotSummaries,
  useTeamCollabHosts,
} from "./host-registry.js";
import { translateCount, useTeamCollabTranslation } from "./messages.js";
import {
  computeTasksHeaderBadgeCount,
  formatTasksHeaderBadgeLabel,
  sliceTasksHeaderPopoverItems,
  TASKS_HEADER_POPOVER_MAX_ITEMS,
} from "./tasks-header-badge.js";
import { ActionButton } from "./ui-primitives.js";
import { useDefaultMemberId } from "./web.js";

const IOS_SHEET_CLOSE_DELAY_MS = 250;
let pendingIosCloseNavTimer: ReturnType<typeof setTimeout> | null = null;

export function clearPendingTasksHeaderIosNavTimerForTests(): void {
  if (pendingIosCloseNavTimer !== null) {
    clearTimeout(pendingIosCloseNavTimer);
    pendingIosCloseNavTimer = null;
  }
}

export interface TasksHeaderInterventionItem extends BotInboxNeedsInputItem {
  hostId: string;
}

export interface TasksHeaderDriftTaskItem {
  hostId: string;
  task: BotTaskRecord;
}

function formatShortTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function interventionSeverityRank(status: BotInboxNeedsInputItem["status"]): number {
  if (status === "waiting_permission") return 0;
  if (status === "needs_input") return 1;
  return 2;
}

export interface TasksHeaderBadgeIconViewProps {
  size: number;
  color: string;
  theme: PluginTheme;
  badgeCount: number;
}

export function TasksHeaderBadgeIconView({
  size,
  color,
  theme,
  badgeCount,
}: TasksHeaderBadgeIconViewProps) {
  const badgeLabel = formatTasksHeaderBadgeLabel(badgeCount);
  if (!badgeLabel) {
    return <Icon name="ListChecks" size={size} color={color} />;
  }
  return (
    <View accessible={false} style={[styles.iconBadgeWrap, { width: size + 8, height: size + 4 }]}>
      <Icon name="ListChecks" size={size} color={color} />
      <View
        testID="tasks-header-badge"
        style={[
          styles.iconBadgePill,
          {
            backgroundColor: theme.colors.statusDanger,
            borderColor: theme.colors.surface0,
          },
        ]}
      >
        <Text
          style={[
            styles.iconBadgeText,
            { color: pickReadableForeground(theme.colors.statusDanger) },
          ]}
        >
          {badgeLabel}
        </Text>
      </View>
    </View>
  );
}

export function TasksHeaderButtonIcon({ size, color, theme }: PluginButtonIconProps) {
  const summaries = useSharedBotSummaries();
  const badgeCount = useMemo(
    () => computeTasksHeaderBadgeCount(computeBotDockAlertSummary(summaries)),
    [summaries],
  );
  return (
    <TasksHeaderBadgeIconView size={size} color={color} theme={theme} badgeCount={badgeCount} />
  );
}

export type TasksHeaderPopoverProps = PluginButtonContentProps & {
  initialInterventions?: readonly TasksHeaderInterventionItem[];
  initialDriftTasks?: readonly TasksHeaderDriftTaskItem[];
  skipAutoLoad?: boolean;
};

export function TasksHeaderPopover({
  theme,
  layout,
  host,
  close,
  initialInterventions,
  initialDriftTasks,
  skipAutoLoad = false,
}: TasksHeaderPopoverProps) {
  const { t } = useTeamCollabTranslation();
  const hosts = useTeamCollabHosts();
  const summaries = useSharedBotSummaries();
  const [defaultMemberId] = useDefaultMemberId();
  const actorMemberId = defaultMemberId ?? null;

  const [loading, setLoading] = useState(
    !skipAutoLoad && !initialInterventions && !initialDriftTasks,
  );
  const [interventions, setInterventions] = useState<TasksHeaderInterventionItem[]>(() =>
    initialInterventions ? [...initialInterventions] : [],
  );
  const [driftTasks, setDriftTasks] = useState<TasksHeaderDriftTaskItem[]>(() =>
    initialDriftTasks ? [...initialDriftTasks] : [],
  );

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const summariesRef = useRef(summaries);
  summariesRef.current = summaries;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const capableHosts = useMemo(
    () => hosts.filter((h) => h.hostId && typeof h.listBots === "function"),
    [hosts],
  );
  const capableHostsRef = useRef(capableHosts);
  capableHostsRef.current = capableHosts;
  const capableHostIdsKey = capableHosts.map((h) => h.hostId ?? "").join(",");

  const loadAlerts = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    const currentHosts = capableHostsRef.current;
    if (currentHosts.length === 0) {
      setInterventions([]);
      setDriftTasks([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const results = await Promise.all(
        currentHosts.map(async (entry) => {
          const hostId = entry.hostId ?? "";
          const driftPromise: Promise<TasksHeaderDriftTaskItem[]> =
            typeof entry.listBotTasks === "function"
              ? entry
                  .listBotTasks({
                    actorMemberId: actorMemberId ?? undefined,
                    onlyDriftAlert: true,
                    limit: 50,
                  })
                  .then((res) =>
                    (res.tasks ?? []).map((task) => ({
                      hostId: res.hostId || hostId,
                      task,
                    })),
                  )
                  .catch(() => [])
              : Promise.resolve([]);

          if (typeof entry.getBotInbox === "function") {
            try {
              const [inboxRes, driftList] = await Promise.all([
                entry.getBotInbox({
                  actorMemberId: actorMemberId ?? undefined,
                  sinceHours: 24,
                }),
                driftPromise,
              ]);
              const resolvedHostId = inboxRes.hostId || hostId;
              return {
                interventions: (inboxRes.needsInput ?? []).map((item) => ({
                  ...item,
                  hostId: resolvedHostId,
                })),
                driftTasks: driftList.map((d) => ({
                  hostId: d.hostId || resolvedHostId,
                  task: d.task,
                })),
              };
            } catch {
              // Fall back to summary-derived interventions below
            }
          }

          const driftList = await driftPromise;
          const fallbackInterventions: TasksHeaderInterventionItem[] = [];
          for (const summary of summariesRef.current) {
            if (summary.hostId !== hostId) continue;
            for (const thr of summary.threads) {
              if (
                !thr.archivedAt &&
                (thr.liveStatus === "waiting_permission" ||
                  thr.liveStatus === "needs_input" ||
                  thr.liveStatus === "error")
              ) {
                fallbackInterventions.push({
                  hostId,
                  botId: summary.bot.id,
                  botName: summary.bot.name,
                  threadId: thr.threadId,
                  threadTitle: thr.title,
                  status: thr.liveStatus,
                  pendingPermissions: thr.pendingPermissions ?? 0,
                  lastActivityAt: thr.lastActivityAt,
                });
              }
            }
          }
          return {
            interventions: fallbackInterventions,
            driftTasks: driftList,
          };
        }),
      );

      if (!mountedRef.current || seq !== fetchSeqRef.current) {
        return;
      }

      const mergedInterventions = results
        .flatMap((r) => r.interventions)
        .sort((a, b) => {
          const sevDiff = interventionSeverityRank(a.status) - interventionSeverityRank(b.status);
          if (sevDiff !== 0) return sevDiff;
          return b.lastActivityAt.localeCompare(a.lastActivityAt);
        });

      const mergedDriftTasks = results
        .flatMap((r) => r.driftTasks)
        .sort((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt));

      setInterventions((prev) =>
        deepJsonEqual(prev, mergedInterventions) ? prev : mergedInterventions,
      );
      setDriftTasks((prev) => (deepJsonEqual(prev, mergedDriftTasks) ? prev : mergedDriftTasks));
    } finally {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [actorMemberId]);

  useEffect(() => {
    if (skipAutoLoad) {
      return;
    }
    void loadAlerts();
  }, [skipAutoLoad, capableHostIdsKey, loadAlerts]);

  const runAfterClose = useCallback(
    (action: () => void) => {
      if (pendingIosCloseNavTimer !== null) {
        clearTimeout(pendingIosCloseNavTimer);
        pendingIosCloseNavTimer = null;
      }
      close();
      if (layout.platform === "ios") {
        pendingIosCloseNavTimer = setTimeout(() => {
          pendingIosCloseNavTimer = null;
          action();
        }, IOS_SHEET_CLOSE_DELAY_MS);
        return;
      }
      action();
    },
    [close, layout.platform],
  );

  const openInboxOrFallback = useCallback(
    (focusIntervention?: TasksHeaderInterventionItem) => {
      runAfterClose(() => {
        const focusInterventionKey = focusIntervention
          ? `${focusIntervention.hostId}:${focusIntervention.botId}:${focusIntervention.threadId}`
          : null;
        if (requestOpenBotInbox({ focusInterventionKey })) {
          return;
        }
        if (focusIntervention) {
          const interventionBotName =
            focusIntervention.botName?.trim() ||
            getCachedBotName(focusIntervention.hostId, focusIntervention.botId) ||
            undefined;
          openHostBotWorkbench({
            hostId: focusIntervention.hostId,
            botId: focusIntervention.botId,
            ...(interventionBotName ? { botName: interventionBotName } : {}),
            threadId: focusIntervention.threadId,
            ...(actorMemberId ? { actorMemberId } : {}),
          });
          return;
        }
        openHostBotGraph({
          hostId: host.id,
          ...(actorMemberId ? { actorMemberId } : {}),
        });
      });
    },
    [actorMemberId, host.id, runAfterClose],
  );

  const openDriftTask = useCallback(
    (entry: TasksHeaderDriftTaskItem) => {
      const ownerBotName =
        summariesRef.current
          .find((s) => s.hostId === entry.hostId && s.bot.id === entry.task.ownerBotId)
          ?.bot.name?.trim() ||
        getCachedBotName(entry.hostId, entry.task.ownerBotId) ||
        undefined;
      runAfterClose(() => {
        requestFocusBotTask({
          hostId: entry.hostId,
          botId: entry.task.ownerBotId,
          taskId: entry.task.taskId,
        });
        openHostBotWorkbench({
          hostId: entry.hostId,
          botId: entry.task.ownerBotId,
          ...(ownerBotName ? { botName: ownerBotName } : {}),
          inspectorTab: "tasks",
          focusTaskId: entry.task.taskId,
          ...(actorMemberId ? { actorMemberId } : {}),
        });
      });
    },
    [actorMemberId, runAfterClose],
  );

  const openAllTasksScreen = useCallback(() => {
    runAfterClose(() => {
      openHostBotTasks({
        hostId: host.id,
        ...(actorMemberId ? { actorMemberId } : {}),
      });
    });
  }, [actorMemberId, host.id, runAfterClose]);

  const sliced = useMemo(
    () => sliceTasksHeaderPopoverItems(interventions, driftTasks, TASKS_HEADER_POPOVER_MAX_ITEMS),
    [interventions, driftTasks],
  );
  const showHostTag = capableHosts.length > 1;

  return (
    <View style={styles.root}>
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Icon name="ListChecks" size={14} color={theme.colors.foregroundMuted} />
          <Text style={[styles.headerTitle, { color: theme.colors.foreground }]}>
            {t("header.tasksPopoverTitle")}
          </Text>
          {sliced.totalCount > 0 ? (
            <View
              accessibilityLabel={translateCount(
                t,
                sliced.totalCount,
                "header.tasksBadgeA11yOne",
                "header.tasksBadgeA11y",
              )}
              style={[
                styles.headerCountBadge,
                {
                  backgroundColor: theme.colors.statusDanger,
                },
              ]}
            >
              <Text
                style={[
                  styles.headerCountText,
                  { color: pickReadableForeground(theme.colors.statusDanger) },
                ]}
              >
                {formatTasksHeaderBadgeLabel(sliced.totalCount)}
              </Text>
            </View>
          ) : null}
        </View>
        {loading ? <Loading /> : null}
      </View>

      <ScrollView style={styles.bodyScroll} contentContainerStyle={styles.bodyContent}>
        {!loading && sliced.totalCount === 0 ? (
          <View
            style={[
              styles.emptyCard,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
              {t("header.tasksPopoverEmpty")}
            </Text>
          </View>
        ) : null}

        {sliced.visibleInterventions.length > 0 ? (
          <View style={styles.groupBlock}>
            <Text style={[styles.groupTitle, { color: theme.colors.foregroundMuted }]}>
              {t("header.tasksPopoverInterventionsGroup", { count: interventions.length })}
            </Text>
            <View style={styles.itemList}>
              {sliced.visibleInterventions.map((item) => {
                let badgeColor = theme.colors.statusWarning;
                let statusLabel = t("bots.statusNeedsInput");
                if (item.status === "waiting_permission") {
                  statusLabel = t("bots.statusWaitingPermission");
                } else if (item.status === "error") {
                  badgeColor = theme.colors.statusDanger;
                  statusLabel = t("bots.statusError");
                }
                return (
                  <Pressable
                    key={`hi:${item.hostId}:${item.botId}:${item.threadId}`}
                    testID={`tasks-header-intervention-${item.botId}-${item.threadId}`}
                    accessibilityRole="button"
                    onPress={() => openInboxOrFallback(item)}
                    style={({ pressed }) => [
                      styles.itemCard,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: badgeColor,
                      },
                      pressed ? styles.pressedDim : null,
                    ]}
                  >
                    <View style={styles.itemTopRow}>
                      <Text
                        numberOfLines={1}
                        style={[styles.itemPrimary, { color: theme.colors.foreground }]}
                      >
                        {item.botName} · {item.threadTitle}
                      </Text>
                      <View style={[styles.statusTag, { borderColor: badgeColor }]}>
                        <Text style={[styles.statusTagText, { color: badgeColor }]}>
                          {statusLabel}
                        </Text>
                      </View>
                    </View>
                    <Text style={[styles.itemMeta, { color: theme.colors.foregroundMuted }]}>
                      {showHostTag ? `${item.hostId} · ` : ""}
                      {formatShortTime(item.lastActivityAt)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {sliced.visibleDriftTasks.length > 0 ? (
          <View style={styles.groupBlock}>
            <Text style={[styles.groupTitle, { color: theme.colors.foregroundMuted }]}>
              {t("header.tasksPopoverDriftGroup", { count: driftTasks.length })}
            </Text>
            <View style={styles.itemList}>
              {sliced.visibleDriftTasks.map((entry) => {
                const task = entry.task;
                return (
                  <Pressable
                    key={`hd:${entry.hostId}:${task.taskId}`}
                    testID={`tasks-header-drift-${task.taskId}`}
                    accessibilityRole="button"
                    onPress={() => openDriftTask(entry)}
                    style={({ pressed }) => [
                      styles.itemCard,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.statusDanger,
                      },
                      pressed ? styles.pressedDim : null,
                    ]}
                  >
                    <View style={styles.itemTopRow}>
                      <Text
                        numberOfLines={1}
                        style={[styles.itemPrimary, { color: theme.colors.foreground }]}
                      >
                        {task.ownerBotName ?? task.ownerBotId} · {task.title}
                      </Text>
                      <View style={[styles.statusTag, { borderColor: theme.colors.statusDanger }]}>
                        <Text style={[styles.statusTagText, { color: theme.colors.statusDanger }]}>
                          {t("bots.inboxDriftTaskTag")}
                        </Text>
                      </View>
                    </View>
                    <Text style={[styles.itemMeta, { color: theme.colors.foregroundMuted }]}>
                      {showHostTag ? `${entry.hostId} · ` : ""}
                      {formatShortTime(task.updatedAt)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {sliced.overflowCount > 0 ? (
          <Pressable
            testID="tasks-header-overflow-more"
            accessibilityRole="button"
            onPress={() => openInboxOrFallback()}
            style={({ pressed }) => [styles.moreRow, pressed ? styles.pressedDim : null]}
          >
            <Text style={[styles.moreText, { color: theme.colors.accent }]}>
              {t("header.tasksPopoverMore", { count: sliced.overflowCount })}
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>

      <View style={styles.footerRow}>
        <ActionButton
          testID="tasks-header-open-tasks-screen"
          label={t("header.tasksPopoverOpenTasksScreen")}
          icon="ListChecks"
          variant="secondary"
          compactSize
          theme={theme}
          compactLayout={layout.compact}
          onPress={openAllTasksScreen}
          style={styles.footerBtn}
        />
        <ActionButton
          label={t("header.tasksPopoverOpenAll")}
          icon="Inbox"
          variant="secondary"
          compactSize
          theme={theme}
          compactLayout={layout.compact}
          onPress={() => openInboxOrFallback()}
          style={styles.footerBtn}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  iconBadgeWrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  iconBadgePill: {
    position: "absolute",
    top: -3,
    right: -4,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 3,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  iconBadgeText: {
    fontSize: 10,
    lineHeight: 11,
    fontWeight: "700",
  },
  root: {
    flex: 1,
    minHeight: 0,
    gap: 10,
    padding: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
    flexShrink: 1,
  },
  headerTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  headerCountBadge: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  headerCountText: {
    fontSize: 10,
    lineHeight: 12,
    fontWeight: "700",
  },
  bodyScroll: {
    flex: 1,
    minHeight: 0,
  },
  bodyContent: {
    gap: 10,
  },
  emptyCard: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 14,
  },
  emptyText: {
    fontSize: 12,
    lineHeight: 18,
  },
  groupBlock: {
    gap: 6,
  },
  groupTitle: {
    fontSize: 11,
    fontWeight: "600",
    paddingHorizontal: 2,
  },
  itemList: {
    gap: 6,
  },
  itemCard: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  itemTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  itemPrimary: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    fontWeight: "500",
  },
  statusTag: {
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  statusTagText: {
    fontSize: 10,
    lineHeight: 13,
    fontWeight: "600",
  },
  itemMeta: {
    fontSize: 11,
    lineHeight: 14,
  },
  moreRow: {
    paddingVertical: 4,
    alignItems: "center",
  },
  moreText: {
    fontSize: 12,
    fontWeight: "500",
  },
  footerRow: {
    flexDirection: "row",
    gap: 6,
    paddingTop: 2,
  },
  footerBtn: {
    flex: 1,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
