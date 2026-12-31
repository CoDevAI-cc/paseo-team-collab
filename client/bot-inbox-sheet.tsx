import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Loading, Modal } from "@getpaseo/plugin/client/ui";
import {
  computeBotDockAlertSummary,
  isBotFrontstageVisible,
  makeBotDockKey,
  pickQuickJumpThreads,
  resolveEvolutionInspectorTab,
  sortBotsByUrgency,
  type BotDockScopeFilter,
  type BotInboxActivityItem,
  type BotInboxEvolutionItem,
  type BotInboxNeedsInputItem,
  type BotRuntimeStatus,
  type BotRuntimeSummary,
  type BotTaskRecord,
} from "../shared/contracts.js";
import { deepJsonEqual } from "../shared/sidebar-model.js";
import { BotAvatar } from "./bot-avatars.js";
import { fetchAcrossTeamCollabHosts } from "./bot-evolution-hooks.js";
import { getAnyBotOrTaskStatusLabelKey } from "./bot-task-timeline-card.js";
import {
  openHostBotLearning,
  requestFocusBotTask,
  useTeamCollabHosts,
  type ActiveTeamCollabBot,
  type BotWorkbenchInspectorTab,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { setWebElementTitle } from "./web.js";

export interface BotInboxSheetProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  theme: PluginTheme;
  actorMemberId: string | null;
  summaries: readonly BotRuntimeSummary[];
  pinnedBotKeys: readonly string[];
  botOrder: readonly string[];
  primaryDockKey?: string | null;
  activeBot: ActiveTeamCollabBot | null;
  scopeFilter: BotDockScopeFilter;
  onChangeScopeFilter(filter: BotDockScopeFilter): void;
  alertSignature: string;
  onOpenTarget(params: {
    hostId: string;
    botId: string;
    botName?: string;
    threadId?: string;
    inspectorTab?: BotWorkbenchInspectorTab;
    focusTaskId?: string;
  }): void;
  onTogglePin(item: BotRuntimeSummary): void;
  onMoveBot(item: BotRuntimeSummary, delta: -1 | 1): void;
  onOpenMenu(item: BotRuntimeSummary): void;
  onCreateBot(): void;
  onOpenLearningTab?: () => void;
  focusInterventionKey?: string | null;
}

interface HostInboxEvolutionItem extends BotInboxEvolutionItem {
  hostId: string;
}

interface HostInboxNeedsInputItem extends BotInboxNeedsInputItem {
  hostId: string;
}

interface HostInboxActivityItem extends BotInboxActivityItem {
  hostId: string;
}

interface HostInboxDriftTaskItem {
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

function resolveDotColor(
  status: BotRuntimeStatus | undefined,
  unread: boolean | undefined,
  theme: PluginTheme,
): string | null {
  if (status === "waiting_permission" || status === "needs_input") {
    return theme.colors.statusWarning;
  }
  if (status === "error") {
    return theme.colors.statusDanger;
  }
  if (status === "running") {
    return theme.colors.accent;
  }
  if (status === "delegation_waiting") {
    return theme.colors.foregroundMuted;
  }
  if (status === "unread" || unread) {
    return theme.colors.statusDanger;
  }
  return null;
}

export function BotInboxSheet({
  open,
  onOpenChange,
  theme,
  actorMemberId,
  summaries,
  pinnedBotKeys,
  botOrder,
  activeBot,
  scopeFilter,
  onChangeScopeFilter,
  alertSignature,
  primaryDockKey,
  onOpenTarget,
  onTogglePin,
  onMoveBot,
  onOpenMenu,
  onCreateBot,
  onOpenLearningTab,
  focusInterventionKey,
}: BotInboxSheetProps) {
  const { t } = useTeamCollabTranslation();
  const hosts = useTeamCollabHosts();

  const [sortMode, setSortMode] = useState<"urgency" | "dock">("urgency");
  const [openOverflowDockKey, setOpenOverflowDockKey] = useState<string | null>(null);
  const [loadingInbox, setLoadingInbox] = useState(false);
  const [needsInputItems, setNeedsInputItems] = useState<HostInboxNeedsInputItem[]>([]);
  const [evolutionItems, setEvolutionItems] = useState<HostInboxEvolutionItem[]>([]);
  const [activityItems, setActivityItems] = useState<HostInboxActivityItem[]>([]);
  const [driftTaskItems, setDriftTaskItems] = useState<HostInboxDriftTaskItem[]>([]);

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

  useEffect(() => {
    if (!open) {
      setOpenOverflowDockKey(null);
    }
  }, [open]);

  const capableHosts = useMemo(
    () => hosts.filter((h) => h.hostId && typeof h.listBots === "function"),
    [hosts],
  );
  const capableHostsRef = useRef(capableHosts);
  capableHostsRef.current = capableHosts;
  const capableHostIdsKey = capableHosts.map((h) => h.hostId ?? "").join(",");

  const loadInbox = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    const currentHosts = capableHostsRef.current;
    if (currentHosts.length === 0) {
      setNeedsInputItems([]);
      setEvolutionItems([]);
      setActivityItems([]);
      setDriftTaskItems([]);
      setLoadingInbox(false);
      return;
    }
    setLoadingInbox(true);
    try {
      const rawResults = await fetchAcrossTeamCollabHosts(currentHosts, async (host, hostId) => {
        const driftTasksPromise: Promise<HostInboxDriftTaskItem[]> =
          typeof host.listBotTasks === "function"
            ? host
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

        if (typeof host.getBotInbox === "function") {
          try {
            const [res, driftTasks] = await Promise.all([
              host.getBotInbox({
                actorMemberId: actorMemberId ?? undefined,
                sinceHours: 24,
              }),
              driftTasksPromise,
            ]);
            const resolvedHostId = res.hostId || hostId;
            return {
              needsInput: (res.needsInput ?? []).map((item) => ({
                ...item,
                hostId: resolvedHostId,
              })),
              pendingEvolution: (res.pendingEvolution ?? []).map((item) => ({
                ...item,
                hostId: resolvedHostId,
              })),
              activities: (res.activities ?? []).map((item) => ({
                ...item,
                hostId: resolvedHostId,
              })),
              driftTasks: driftTasks.map((entry) => ({
                hostId: entry.hostId || resolvedHostId,
                task: entry.task,
              })),
            };
          } catch {
            // Fall back to summary-derived interventions below
          }
        }

        const driftTasks = await driftTasksPromise;
        const fallbackNeedsInput: HostInboxNeedsInputItem[] = [];
        for (const summary of summariesRef.current) {
          if (summary.hostId !== hostId) continue;
          for (const thr of summary.threads) {
            if (
              !thr.archivedAt &&
              (thr.liveStatus === "waiting_permission" ||
                thr.liveStatus === "needs_input" ||
                thr.liveStatus === "error")
            ) {
              fallbackNeedsInput.push({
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
          needsInput: fallbackNeedsInput,
          pendingEvolution: [] as HostInboxEvolutionItem[],
          activities: [] as HostInboxActivityItem[],
          driftTasks,
        };
      });
      const results = rawResults
        .map((entry) => entry.value)
        .filter((val): val is NonNullable<typeof val> => Boolean(val));

      if (!mountedRef.current || seq !== fetchSeqRef.current) {
        return;
      }

      const sevRank = (status: HostInboxNeedsInputItem["status"]): number => {
        if (status === "waiting_permission") return 0;
        if (status === "needs_input") return 1;
        return 2;
      };

      const mergedNeedsInput = results
        .flatMap((r) => r.needsInput)
        .sort((a, b) => {
          const sevDiff = sevRank(a.status) - sevRank(b.status);
          if (sevDiff !== 0) return sevDiff;
          return b.lastActivityAt.localeCompare(a.lastActivityAt);
        })
        .slice(0, 200);

      const mergedEvolution = results
        .flatMap((r) => r.pendingEvolution)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 200);

      const mergedActivities = results
        .flatMap((r) => r.activities)
        .sort((a, b) => {
          const cmp = b.at.localeCompare(a.at);
          if (cmp !== 0) return cmp;
          return b.id.localeCompare(a.id);
        })
        .slice(0, 100);

      const mergedDriftTasks = results
        .flatMap((r) => r.driftTasks)
        .sort((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt))
        .slice(0, 100);

      setNeedsInputItems((prev) =>
        deepJsonEqual(prev, mergedNeedsInput) ? prev : mergedNeedsInput,
      );
      setEvolutionItems((prev) => (deepJsonEqual(prev, mergedEvolution) ? prev : mergedEvolution));
      setActivityItems((prev) => (deepJsonEqual(prev, mergedActivities) ? prev : mergedActivities));
      setDriftTaskItems((prev) =>
        deepJsonEqual(prev, mergedDriftTasks) ? prev : mergedDriftTasks,
      );
    } finally {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        setLoadingInbox(false);
      }
    }
  }, [actorMemberId]);

  useEffect(() => {
    if (!open) return;
    void loadInbox();
  }, [open, alertSignature, capableHostIdsKey, loadInbox]);

  const filteredSummaries = useMemo(() => {
    if (scopeFilter === "all") return summaries;
    if (scopeFilter === "team") {
      return summaries.filter((item) => item.bot.scope === "team");
    }
    return summaries.filter(
      (item) =>
        item.bot.scope === "personal" ||
        (actorMemberId && item.bot.ownerMemberId === actorMemberId),
    );
  }, [summaries, scopeFilter, actorMemberId]);

  const displayedBots = useMemo(() => {
    if (sortMode === "dock") {
      return [...filteredSummaries];
    }
    return sortBotsByUrgency(filteredSummaries, pinnedBotKeys, botOrder, primaryDockKey);
  }, [filteredSummaries, sortMode, pinnedBotKeys, botOrder, primaryDockKey]);

  const pinnedSet = useMemo(() => new Set(pinnedBotKeys), [pinnedBotKeys]);
  const showHostTag = capableHosts.length > 1;
  const attentionCount = needsInputItems.length + evolutionItems.length + driftTaskItems.length;

  const navigateAndClose = (params: {
    hostId: string;
    botId: string;
    botName?: string;
    threadId?: string;
    inspectorTab?: BotWorkbenchInspectorTab;
    focusTaskId?: string;
  }) => {
    onOpenChange(false);
    onOpenTarget(params);
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t("bots.inboxTitle")}
      icon={<Icon name="Bot" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content>
        <View style={styles.root}>
          <View style={styles.toolbarRow}>
            <View
              style={[
                styles.segment,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              {(["all", "team", "mine"] as const).map((nextFilter) => {
                const active = scopeFilter === nextFilter;
                let label = t("bots.filterMine");
                if (nextFilter === "all") label = t("bots.filterAll");
                else if (nextFilter === "team") label = t("bots.filterTeam");
                return (
                  <Pressable
                    key={nextFilter}
                    accessibilityRole="button"
                    onPress={() => onChangeScopeFilter(nextFilter)}
                    style={[
                      styles.segmentBtn,
                      active ? { backgroundColor: theme.colors.surface2 } : null,
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.toolbarRight}>
              <View
                style={[
                  styles.segment,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                {(["urgency", "dock"] as const).map((mode) => {
                  const active = sortMode === mode;
                  return (
                    <Pressable
                      key={mode}
                      accessibilityRole="button"
                      onPress={() => setSortMode(mode)}
                      style={[
                        styles.segmentBtn,
                        active ? { backgroundColor: theme.colors.surface2 } : null,
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: active ? "600" : "400",
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        }}
                      >
                        {mode === "urgency" ? t("bots.inboxSortUrgent") : t("bots.inboxSortDock")}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("bots.newBotTitle")}
                onPress={() => {
                  onOpenChange(false);
                  onCreateBot();
                }}
                style={[
                  styles.newBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Plus" size={12} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}>
                  {t("bots.newAction")}
                </Text>
              </Pressable>
            </View>
          </View>

          <View style={styles.sectionBlock}>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foregroundMuted }]}>
                {t("bots.inboxNeedsAttentionTitle", { count: attentionCount })}
              </Text>
              <View style={styles.sectionHeaderRight}>
                {evolutionItems.length === 0 && !loadingInbox ? (
                  <Pressable
                    testID="bot-inbox-evolution-view-all"
                    accessibilityRole="button"
                    onPress={() => {
                      onOpenChange(false);
                      if (onOpenLearningTab) {
                        onOpenLearningTab();
                      } else {
                        openHostBotLearning(actorMemberId ? { actorMemberId } : undefined);
                      }
                    }}
                    style={styles.viewAllBtn}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "500" }}>
                      {t("bots.inboxEvolutionViewAllAction")}
                    </Text>
                  </Pressable>
                ) : null}
                {loadingInbox ? <Loading /> : null}
              </View>
            </View>

            {attentionCount === 0 ? (
              <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
                {t("bots.inboxNeedsAttentionEmpty")}
              </Text>
            ) : (
              <View style={styles.cardList}>
                {needsInputItems.map((item) => {
                  let badgeColor = theme.colors.statusWarning;
                  let statusLabel = t("bots.statusNeedsInput");
                  if (item.status === "waiting_permission") {
                    statusLabel = t("bots.statusWaitingPermission");
                  } else if (item.status === "error") {
                    badgeColor = theme.colors.statusDanger;
                    statusLabel = t("bots.statusError");
                  }
                  const itemKey = `${item.hostId}:${item.botId}:${item.threadId}`;
                  const isFocused = Boolean(
                    focusInterventionKey && itemKey === focusInterventionKey,
                  );
                  return (
                    <Pressable
                      key={`ni:${itemKey}`}
                      testID={`bot-inbox-needs-input-${item.botId}-${item.threadId}`}
                      accessibilityRole="button"
                      accessibilityState={isFocused ? { selected: true } : undefined}
                      onPress={() =>
                        navigateAndClose({
                          hostId: item.hostId,
                          botId: item.botId,
                          ...(item.botName?.trim() ? { botName: item.botName.trim() } : {}),
                          threadId: item.threadId,
                        })
                      }
                      style={[
                        styles.inboxCard,
                        {
                          backgroundColor: isFocused
                            ? theme.colors.surface2
                            : theme.colors.surface1,
                          borderColor: isFocused ? theme.colors.accent : badgeColor,
                        },
                      ]}
                    >
                      <View style={styles.inboxCardTop}>
                        <Text
                          numberOfLines={1}
                          style={[styles.cardPrimary, { color: theme.colors.foreground }]}
                        >
                          {item.botName} · {item.threadTitle}
                        </Text>
                        <View style={[styles.statusBadge, { borderColor: badgeColor }]}>
                          <Text style={[styles.statusBadgeText, { color: badgeColor }]}>
                            {statusLabel}
                          </Text>
                        </View>
                      </View>
                      <Text style={[styles.cardMeta, { color: theme.colors.foregroundMuted }]}>
                        {showHostTag ? `${item.hostId} · ` : ""}
                        {formatShortTime(item.lastActivityAt)}
                      </Text>
                    </Pressable>
                  );
                })}

                {evolutionItems.length > 0 ? (
                  <View style={styles.sectionHeader}>
                    <Text style={[styles.sectionTitle, { color: theme.colors.foregroundMuted }]}>
                      {t("bots.inboxEvolutionSectionTitle", { count: evolutionItems.length })}
                    </Text>
                    <Pressable
                      testID="bot-inbox-evolution-view-all"
                      accessibilityRole="button"
                      onPress={() => {
                        onOpenChange(false);
                        if (onOpenLearningTab) {
                          onOpenLearningTab();
                        } else {
                          openHostBotLearning(actorMemberId ? { actorMemberId } : undefined);
                        }
                      }}
                      style={styles.viewAllBtn}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "500" }}>
                        {t("bots.inboxEvolutionViewAllAction")}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {evolutionItems.map((item) => {
                  const targetTab: BotWorkbenchInspectorTab = resolveEvolutionInspectorTab(
                    item.target,
                  );
                  let kindTag = t("bots.inboxEvolutionTagSoul");
                  switch (item.target) {
                    case "soul":
                      kindTag = t("bots.inboxEvolutionTagSoul");
                      break;
                    case "agents":
                      kindTag = t("bots.inboxEvolutionTagAgents");
                      break;
                    case "user_override":
                      kindTag = t("bots.inboxEvolutionTagUserOverride");
                      break;
                    case "knowledge":
                      kindTag = t("bots.inboxEvolutionTagKnowledge", {
                        path: item.targetPath ?? "knowledge/",
                      });
                      break;
                    case "private_skill":
                      kindTag = t("bots.inboxEvolutionTagSkill", {
                        skillId: item.skillId ?? "skill",
                      });
                      break;
                    default: {
                      const _exhaustive: never = item.target;
                      void _exhaustive;
                    }
                  }
                  return (
                    <Pressable
                      key={`ev:${item.hostId}:${item.proposalId}`}
                      accessibilityRole="button"
                      onPress={() =>
                        navigateAndClose({
                          hostId: item.hostId,
                          botId: item.botId,
                          ...(item.botName?.trim() ? { botName: item.botName.trim() } : {}),
                          inspectorTab: targetTab,
                        })
                      }
                      style={[
                        styles.inboxCard,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.accent,
                        },
                      ]}
                    >
                      <View style={styles.inboxCardTop}>
                        <Text
                          numberOfLines={1}
                          style={[styles.cardPrimary, { color: theme.colors.foreground }]}
                        >
                          {item.botName} · {item.title}
                        </Text>
                        <View style={[styles.statusBadge, { borderColor: theme.colors.accent }]}>
                          <Text style={[styles.statusBadgeText, { color: theme.colors.accent }]}>
                            {kindTag}
                          </Text>
                        </View>
                      </View>
                      <Text style={[styles.cardMeta, { color: theme.colors.foregroundMuted }]}>
                        {showHostTag ? `${item.hostId} · ` : ""}
                        {formatShortTime(item.createdAt)}
                      </Text>
                    </Pressable>
                  );
                })}

                {driftTaskItems.map((entry) => {
                  const task = entry.task;
                  return (
                    <Pressable
                      key={`dt:${entry.hostId}:${task.taskId}`}
                      testID={`bot-inbox-drift-task-${task.taskId}`}
                      accessibilityRole="button"
                      onPress={() => {
                        requestFocusBotTask({
                          hostId: entry.hostId,
                          botId: task.ownerBotId,
                          taskId: task.taskId,
                        });
                        const ownerBotName = summaries
                          .find((s) => s.hostId === entry.hostId && s.bot.id === task.ownerBotId)
                          ?.bot.name?.trim();
                        navigateAndClose({
                          hostId: entry.hostId,
                          botId: task.ownerBotId,
                          ...(ownerBotName ? { botName: ownerBotName } : {}),
                          inspectorTab: "tasks",
                          focusTaskId: task.taskId,
                        });
                      }}
                      style={[
                        styles.inboxCard,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.statusDanger,
                        },
                      ]}
                    >
                      <View style={styles.inboxCardTop}>
                        <Text
                          numberOfLines={1}
                          style={[styles.cardPrimary, { color: theme.colors.foreground }]}
                        >
                          {task.ownerBotName ?? task.ownerBotId} · {task.title}
                        </Text>
                        <View
                          style={[styles.statusBadge, { borderColor: theme.colors.statusDanger }]}
                        >
                          <Text
                            style={[styles.statusBadgeText, { color: theme.colors.statusDanger }]}
                          >
                            {t("bots.inboxDriftTaskTag")}
                          </Text>
                        </View>
                      </View>
                      <Text style={[styles.cardMeta, { color: theme.colors.foregroundMuted }]}>
                        {showHostTag ? `${entry.hostId} · ` : ""}
                        {formatShortTime(task.updatedAt)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>

          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foregroundMuted }]}>
              {t("bots.inboxAllBotsTitle", { count: displayedBots.length })}
            </Text>
            <View style={styles.cardList}>
              {displayedBots.map((item) => {
                const dockKey = makeBotDockKey(item.hostId, item.bot.id);
                const isPinned = pinnedSet.has(dockKey);
                const isPrimary = Boolean(primaryDockKey && dockKey === primaryDockKey);
                const isActive =
                  activeBot?.hostId === item.hostId && activeBot?.botId === item.bot.id;
                const itemAlerts = computeBotDockAlertSummary([item]);
                const quickThreads = pickQuickJumpThreads(item.threads, 3);
                const overflowOpen = openOverflowDockKey === dockKey;
                return (
                  <View
                    key={dockKey}
                    style={[
                      styles.botCard,
                      {
                        backgroundColor: isActive ? theme.colors.surface2 : theme.colors.surface1,
                        borderColor: isActive ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <View style={styles.botRowTop}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={item.bot.name}
                        accessibilityState={{ selected: isActive }}
                        onPress={() =>
                          navigateAndClose({
                            hostId: item.hostId,
                            botId: item.bot.id,
                            ...(item.bot.name?.trim() ? { botName: item.bot.name.trim() } : {}),
                          })
                        }
                        style={styles.botRowMain}
                      >
                        <BotAvatar
                          avatar={item.bot.avatar}
                          avatarDataUri={item.avatarDataUri}
                          size={28}
                          status={item.status}
                          scope={item.bot.scope}
                          hostId={item.hostId}
                          unreadCount={item.unreadCount}
                          unreadMessageCount={itemAlerts.unreadMessageCount}
                          evolutionCount={itemAlerts.evolutionCount}
                          pinned={isPinned}
                          showBadges
                          theme={theme}
                        />
                        <View style={styles.botRowMeta}>
                          <View style={styles.botNameLine}>
                            {isPrimary ? (
                              <Icon name="Sparkles" size={11} color={theme.colors.accent} />
                            ) : null}
                            <Text
                              numberOfLines={1}
                              style={[styles.cardPrimary, { color: theme.colors.foreground }]}
                            >
                              {item.bot.name}
                            </Text>
                            {!isBotFrontstageVisible(item) ? (
                              <View
                                testID={`bot-inbox-hidden-badge-${item.bot.id}`}
                                style={[
                                  styles.currentTag,
                                  {
                                    borderColor: theme.colors.border,
                                    backgroundColor: theme.colors.surface0,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.currentTagText,
                                    { color: theme.colors.foregroundMuted },
                                  ]}
                                >
                                  {t("bots.hiddenBadge")}
                                </Text>
                              </View>
                            ) : null}
                            {isActive ? (
                              <View
                                style={[
                                  styles.currentTag,
                                  {
                                    borderColor: theme.colors.accent,
                                    backgroundColor: theme.colors.surface0,
                                  },
                                ]}
                              >
                                <Text
                                  style={[styles.currentTagText, { color: theme.colors.accent }]}
                                >
                                  {t("bots.inboxActiveTag")}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text
                            numberOfLines={1}
                            style={[styles.cardMeta, { color: theme.colors.foregroundMuted }]}
                          >
                            {item.bot.scope === "team"
                              ? t("bots.scopeTeam")
                              : t("bots.scopePersonal")}
                            {showHostTag ? ` · ${item.hostId}` : ""}
                            {item.activeThreadCount > 0
                              ? ` · ${t("bots.threadsLabel")} ${item.activeThreadCount}`
                              : ""}
                          </Text>
                        </View>
                      </Pressable>

                      <View style={styles.botRowActions}>
                        {!isPrimary ? (
                          <Pressable
                            testID={`bot-inbox-pin-${item.bot.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={isPinned ? t("bots.menuUnpin") : t("bots.menuPin")}
                            onPress={() => onTogglePin(item)}
                            hitSlop={4}
                            style={[
                              styles.miniActionBtn,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: isPinned ? theme.colors.accent : theme.colors.border,
                              },
                            ]}
                          >
                            <Icon
                              name="Pin"
                              size={14}
                              color={isPinned ? theme.colors.accent : theme.colors.foregroundMuted}
                            />
                          </Pressable>
                        ) : null}

                        <Pressable
                          testID={`bot-inbox-menu-${item.bot.id}`}
                          accessibilityRole="button"
                          accessibilityLabel={t("bots.tileActionsA11y", { name: item.bot.name })}
                          accessibilityState={!isPrimary ? { expanded: overflowOpen } : undefined}
                          onPress={() => {
                            if (isPrimary) {
                              onOpenChange(false);
                              onOpenMenu(item);
                              return;
                            }
                            setOpenOverflowDockKey((prev) => (prev === dockKey ? null : dockKey));
                          }}
                          hitSlop={4}
                          style={[
                            styles.miniActionBtn,
                            {
                              backgroundColor: overflowOpen
                                ? theme.colors.surface2
                                : theme.colors.surface0,
                              borderColor: overflowOpen ? theme.colors.accent : theme.colors.border,
                            },
                          ]}
                        >
                          <Icon
                            name="MoreHorizontal"
                            size={14}
                            color={
                              overflowOpen ? theme.colors.accent : theme.colors.foregroundMuted
                            }
                          />
                        </Pressable>
                      </View>
                    </View>

                    {!isPrimary && overflowOpen ? (
                      <View
                        testID={`bot-inbox-overflow-${item.bot.id}`}
                        style={[styles.overflowMenuRow, { borderTopColor: theme.colors.border }]}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("bots.inboxMoveEarlierA11y", {
                            name: item.bot.name,
                          })}
                          hitSlop={4}
                          onPress={() => {
                            setOpenOverflowDockKey(null);
                            onMoveBot(item, -1);
                          }}
                          style={[
                            styles.overflowMenuBtn,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Icon name="ArrowUp" size={12} color={theme.colors.foregroundMuted} />
                          <Text
                            style={[styles.overflowMenuText, { color: theme.colors.foreground }]}
                          >
                            {t("bots.inboxMoveEarlierAction")}
                          </Text>
                        </Pressable>

                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("bots.inboxMoveLaterA11y", {
                            name: item.bot.name,
                          })}
                          hitSlop={4}
                          onPress={() => {
                            setOpenOverflowDockKey(null);
                            onMoveBot(item, 1);
                          }}
                          style={[
                            styles.overflowMenuBtn,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Icon name="ArrowDown" size={12} color={theme.colors.foregroundMuted} />
                          <Text
                            style={[styles.overflowMenuText, { color: theme.colors.foreground }]}
                          >
                            {t("bots.inboxMoveLaterAction")}
                          </Text>
                        </Pressable>

                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("bots.inboxMoreBotActions")}
                          hitSlop={4}
                          onPress={() => {
                            setOpenOverflowDockKey(null);
                            onOpenChange(false);
                            onOpenMenu(item);
                          }}
                          style={[
                            styles.overflowMenuBtn,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Icon
                            name="MoreHorizontal"
                            size={12}
                            color={theme.colors.foregroundMuted}
                          />
                          <Text
                            style={[styles.overflowMenuText, { color: theme.colors.foreground }]}
                          >
                            {t("bots.inboxMoreBotActions")}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}

                    {quickThreads.length > 0 ? (
                      <View style={styles.quickThreadsRow}>
                        {quickThreads.map((thr) => {
                          const dotColor = resolveDotColor(thr.liveStatus, thr.unread, theme);
                          return (
                            <Pressable
                              key={thr.threadId}
                              accessibilityRole="button"
                              onPress={() =>
                                navigateAndClose({
                                  hostId: item.hostId,
                                  botId: item.bot.id,
                                  ...(item.bot.name?.trim()
                                    ? { botName: item.bot.name.trim() }
                                    : {}),
                                  threadId: thr.threadId,
                                })
                              }
                              style={[
                                styles.quickThreadPill,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: dotColor ?? theme.colors.border,
                                },
                              ]}
                            >
                              {dotColor ? (
                                <View style={[styles.threadDot, { backgroundColor: dotColor }]} />
                              ) : null}
                              <Text
                                numberOfLines={1}
                                style={[styles.quickThreadText, { color: theme.colors.foreground }]}
                              >
                                {thr.title}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </View>

          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foregroundMuted }]}>
              {t("bots.inboxActivitiesTitle", { count: activityItems.length })}
            </Text>
            {activityItems.length === 0 ? (
              <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
                {t("bots.inboxActivitiesEmpty")}
              </Text>
            ) : (
              <View style={styles.cardList}>
                {activityItems.slice(0, 20).map((act) => {
                  let kindLabel = t("bots.inboxActivityKindEvent");
                  if (act.kind === "delegation") kindLabel = t("bots.inboxActivityKindDelegation");
                  else if (act.kind === "schedule") kindLabel = t("bots.inboxActivityKindSchedule");
                  else if (act.kind === "manual") kindLabel = t("bots.inboxActivityKindManual");
                  const normalizedStatus =
                    act.status.trim().toLowerCase() === "success" ? "completed" : act.status;
                  const statusKey = getAnyBotOrTaskStatusLabelKey(normalizedStatus);
                  const statusLabel = statusKey ? t(statusKey) : act.status;
                  return (
                    <Pressable
                      key={`act:${act.hostId}:${act.id}`}
                      accessibilityRole="button"
                      onPress={() =>
                        navigateAndClose({
                          hostId: act.hostId,
                          botId: act.botId,
                          ...(act.botName?.trim() ? { botName: act.botName.trim() } : {}),
                          ...(act.threadId ? { threadId: act.threadId } : {}),
                        })
                      }
                      style={[
                        styles.inboxCard,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <View style={[styles.inboxCardTop, styles.activityCardTop]}>
                        <View style={styles.activityTitleRow}>
                          <Text
                            numberOfLines={1}
                            style={[styles.activityBotName, { color: theme.colors.foreground }]}
                          >
                            {act.botName}
                          </Text>
                          {act.delivery === "primary_fallback" ? (
                            <View
                              ref={
                                Platform.OS === "web"
                                  ? (node) => setWebElementTitle(node, act.fallbackReason)
                                  : undefined
                              }
                              testID={`bot-inbox-activity-fallback-${act.id}`}
                              accessibilityLabel={t("bots.deliveryPrimaryFallback")}
                              {...(act.fallbackReason
                                ? { accessibilityHint: act.fallbackReason }
                                : {})}
                              style={[
                                styles.statusBadge,
                                { borderColor: theme.colors.statusWarning },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.statusBadgeText,
                                  { color: theme.colors.statusWarning },
                                ]}
                              >
                                {t("bots.deliveryPrimaryFallback")}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <Text style={[styles.cardMeta, { color: theme.colors.foregroundMuted }]}>
                          {kindLabel} · {statusLabel} · {formatShortTime(act.at)}
                        </Text>
                      </View>
                      <Text
                        numberOfLines={2}
                        style={[styles.cardMeta, { color: theme.colors.foregroundMuted }]}
                      >
                        {act.summary}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 12,
  },
  toolbarRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  toolbarRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  segment: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 7,
    borderWidth: 1,
    overflow: "hidden",
  },
  segmentBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  newBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: 1,
  },
  sectionBlock: {
    gap: 6,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  sectionHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  viewAllBtn: {
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  emptyHint: {
    fontSize: 12,
  },
  cardList: {
    gap: 6,
  },
  inboxCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 3,
  },
  inboxCardTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  activityCardTop: {
    flexWrap: "wrap",
    rowGap: 4,
  },
  activityTitleRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  activityBotName: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
  },
  cardPrimary: {
    fontSize: 12,
    fontWeight: "600",
    flex: 1,
  },
  cardMeta: {
    fontSize: 11,
  },
  statusBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
    borderWidth: 1,
  },
  statusBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  botCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6,
  },
  botRowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  botRowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  botRowMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  botNameLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  currentTag: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 5,
    borderWidth: 1,
  },
  currentTagText: {
    fontSize: 10,
    fontWeight: "700",
  },
  botRowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  miniActionBtn: {
    width: 36,
    height: 36,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  overflowMenuRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  overflowMenuBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 36,
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: 1,
  },
  overflowMenuText: {
    fontSize: 11,
    fontWeight: "500",
  },
  quickThreadsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
  },
  quickThreadPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    maxWidth: 150,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
  },
  threadDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  quickThreadText: {
    fontSize: 10,
    fontWeight: "500",
    flexShrink: 1,
  },
});
