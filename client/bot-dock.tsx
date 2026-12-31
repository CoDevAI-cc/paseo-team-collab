import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_CREATE_STARTER_PRESETS,
  computeBotDockAlertSummary,
  computeBotDockDragDrop,
  computeBotDockReorder,
  computeBotDockTogglePin,
  isBotFrontstageVisible,
  makeBotDockKey,
  partitionBotsByVisibility,
  pickQuickJumpThreads,
  resolveDefaultBotThreadId,
  resolvePreferredPrimaryBotKey,
  resolvePrimaryPersonalBotSelection,
  sortBotsForDock,
  type BotCreateStarterPresetId,
  type BotDockScopeFilter,
  type BotRuntimeStatus,
  type BotRuntimeSummary,
} from "../shared/contracts.js";
import { deepJsonEqual } from "../shared/sidebar-model.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import { BotEditorModal } from "./bot-editor-modal.js";
import { BotInboxSheet } from "./bot-inbox-sheet.js";
import { translateCount, useTeamCollabTranslation } from "./messages.js";
import {
  demoteOtherHostPrimaryPersonalBots,
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  openHostBotGraph,
  openHostBotLearning,
  openHostBotTasks,
  openHostBotWorkbench,
  publishSharedBotSummaries,
  subscribeOpenBotInbox,
  subscribeTeamBotsChanged,
  useActiveTeamCollabBot,
  useTeamCollabHosts,
  type BotWorkbenchInspectorTab,
} from "./host-registry.js";
import { publishPrimaryBotPreference } from "./member-prefs-sync.js";
import {
  isWebDocumentHidden,
  readLocalHostIds,
  setWebElementTitle,
  subscribeWebVisibilityChange,
  updateBotDockOrder,
  updateBotWorkbenchShowHiddenBots,
  updateSidebarPreferences,
  useSidebarPreferenceSelector,
  useWebBotDockDragItem,
} from "./web.js";

export interface BotDockProps {
  theme: PluginTheme;
  actorMemberId: string | null;
  isCompactOrTouch: boolean;
  onOpenBot?(params: {
    hostId: string;
    botId: string;
    botName?: string;
    threadId?: string;
    actorMemberId?: string;
    inspectorTab?: BotWorkbenchInspectorTab;
    focusTaskId?: string;
  }): void;
}

type BotStatusTranslationKey =
  | "bots.dockStatusWaitingPermission"
  | "bots.dockStatusNeedsInput"
  | "bots.statusBlockedByCallee"
  | "bots.dockStatusDelegationWaiting"
  | "bots.statusError"
  | "bots.dockStatusDelegated"
  | "bots.statusRunning"
  | "bots.statusUnreadCount"
  | "bots.statusUnread"
  | "bots.dockStatusEvolution"
  | "bots.statusPaused"
  | "bots.statusIdle";

interface BotDockStatusMeta {
  label: string;
  color: string;
  pillText: string | null;
  pillBg: string | null;
  chipBorderColor: string;
  dotColor: string | null;
}

function estimateCompactChipWidth(item: {
  label: string;
  isPrimary?: boolean;
  hasStatusPill?: boolean;
  hasStatusDot?: boolean;
}): number {
  let units = 0;
  for (let i = 0; i < item.label.length; i += 1) {
    units += item.label.charCodeAt(i) > 0x7f ? 1.65 : 1;
  }
  let statusExtra = 0;
  if (item.hasStatusPill) {
    statusExtra = 23;
  } else if (item.hasStatusDot) {
    statusExtra = 12;
  }
  const base = 37 + (item.isPrimary ? 15 : 0) + statusExtra;
  return Math.min(136, Math.max(64, base + Math.ceil(units * 7)));
}

export function computeCompactVisibleBotCount(params: {
  chips: readonly {
    label: string;
    isPrimary?: boolean;
    hasStatusPill?: boolean;
    hasStatusDot?: boolean;
  }[];
  effectiveWidth: number;
  measuredStripWidth: number;
  alertPillCount: number;
  hasScopeChip: boolean;
  hasAnyAttention: boolean;
  hasExpandButton: boolean;
}): number {
  const {
    chips,
    effectiveWidth,
    measuredStripWidth,
    alertPillCount,
    hasScopeChip,
    hasAnyAttention,
    hasExpandButton,
  } = params;
  if (chips.length === 0) return 0;

  const chipGap = 6;
  const widths = chips.map(estimateCompactChipWidth);
  const totalChipsWidth =
    widths.reduce((acc, w) => acc + w, 0) + Math.max(0, chips.length - 1) * chipGap;

  const fallbackAvailable = (reserveOverflow: boolean) => {
    const chrome =
      44 + // title
      alertPillCount * 38 +
      (hasScopeChip ? 58 : 0) +
      (reserveOverflow ? 50 : 0) +
      32 + // more button
      (hasExpandButton ? 32 : 0) +
      12; // row gaps
    return Math.max(64, effectiveWidth - 24 - chrome);
  };

  const availableWithoutOverflow =
    measuredStripWidth > 0 ? measuredStripWidth : fallbackAvailable(hasAnyAttention);
  if (totalChipsWidth <= availableWithoutOverflow) {
    return chips.length;
  }

  const availableWithOverflow =
    measuredStripWidth > 0 ? measuredStripWidth : fallbackAvailable(true);
  let used = 0;
  let count = 0;
  for (let i = 0; i < widths.length; i += 1) {
    const next = count === 0 ? widths[i]! : used + chipGap + widths[i]!;
    if (next <= availableWithOverflow) {
      used = next;
      count += 1;
    } else {
      break;
    }
  }
  return Math.max(1, count);
}

function formatUnreadPillCount(count: number): string {
  const effective = Math.max(1, count);
  return effective > 9 ? "9+" : String(effective);
}

function resolveBotDockStatusMeta(
  item: BotRuntimeSummary,
  t: (key: BotStatusTranslationKey, params?: Record<string, string | number>) => string,
  theme: PluginTheme,
): BotDockStatusMeta {
  const alerts = computeBotDockAlertSummary([item]);
  if (item.status === "waiting_permission") {
    return {
      label: t("bots.dockStatusWaitingPermission"),
      color: theme.colors.statusWarning,
      pillText: "!",
      pillBg: theme.colors.statusWarning,
      chipBorderColor: theme.colors.statusWarning,
      dotColor: theme.colors.statusWarning,
    };
  }
  if (item.status === "needs_input") {
    return {
      label: t("bots.dockStatusNeedsInput"),
      color: theme.colors.statusWarning,
      pillText: "?",
      pillBg: theme.colors.statusWarning,
      chipBorderColor: theme.colors.statusWarning,
      dotColor: theme.colors.statusWarning,
    };
  }
  if (item.status === "error") {
    return {
      label: t("bots.statusError"),
      color: theme.colors.statusDanger,
      pillText: "!",
      pillBg: theme.colors.statusDanger,
      chipBorderColor: theme.colors.statusDanger,
      dotColor: theme.colors.statusDanger,
    };
  }
  if (item.status === "running") {
    const label =
      (item.delegatedRunningCount ?? 0) > 0
        ? t("bots.dockStatusDelegated")
        : t("bots.statusRunning");
    const hasNeedsInput = (item.needsInputCount ?? 0) > 0;
    const hasUnreadMsg = alerts.unreadMessageCount > 0;
    const hasEvolutionOnly = !hasUnreadMsg && alerts.evolutionCount > 0;
    let pillText: string | null = null;
    let pillBg: string | null = null;
    if (hasNeedsInput) {
      pillText = "?";
      pillBg = theme.colors.statusWarning;
    } else if (hasUnreadMsg) {
      pillText = formatUnreadPillCount(alerts.unreadMessageCount);
      pillBg = theme.colors.statusDanger;
    } else if (hasEvolutionOnly) {
      pillText = "✦";
      pillBg = theme.colors.accent;
    }
    return {
      label,
      color: theme.colors.accent,
      pillText,
      pillBg,
      chipBorderColor: theme.colors.accent,
      dotColor: theme.colors.accent,
    };
  }
  if (item.status !== "paused" && (item.blockedByCalleeCount ?? 0) > 0) {
    return {
      label: t("bots.statusBlockedByCallee"),
      color: theme.colors.statusWarning,
      pillText: null,
      pillBg: null,
      chipBorderColor: theme.colors.statusWarning,
      dotColor: theme.colors.statusWarning,
    };
  }
  if (item.status === "delegation_waiting") {
    return {
      label: t("bots.dockStatusDelegationWaiting"),
      color: theme.colors.foregroundMuted,
      pillText: null,
      pillBg: null,
      chipBorderColor: theme.colors.border,
      dotColor: theme.colors.foregroundMuted,
    };
  }
  if (alerts.unreadMessageCount > 0 || (item.status === "unread" && alerts.evolutionCount === 0)) {
    const count = Math.max(1, alerts.unreadMessageCount);
    const label = count > 1 ? t("bots.statusUnreadCount", { count }) : t("bots.statusUnread");
    return {
      label,
      color: theme.colors.statusDanger,
      pillText: formatUnreadPillCount(count),
      pillBg: theme.colors.statusDanger,
      chipBorderColor: theme.colors.statusDanger,
      dotColor: theme.colors.statusDanger,
    };
  }
  if (alerts.evolutionCount > 0) {
    return {
      label: t("bots.dockStatusEvolution", { count: alerts.evolutionCount }),
      color: theme.colors.accent,
      pillText: "✦",
      pillBg: theme.colors.accent,
      chipBorderColor: theme.colors.accent,
      dotColor: theme.colors.accent,
    };
  }
  if (item.status === "paused") {
    return {
      label: t("bots.statusPaused"),
      color: theme.colors.foregroundMuted,
      pillText: null,
      pillBg: null,
      chipBorderColor: theme.colors.border,
      dotColor: theme.colors.foregroundMuted,
    };
  }
  return {
    label: t("bots.statusIdle"),
    color: theme.colors.foregroundMuted,
    pillText: null,
    pillBg: null,
    chipBorderColor: theme.colors.border,
    dotColor: null,
  };
}

function resolveThreadDotColor(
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

interface BotDockTileProps {
  item: BotRuntimeSummary;
  dockKey: string;
  tileWidth: number;
  isPinned: boolean;
  isPrimary?: boolean;
  isActive: boolean;
  isMultiHost: boolean;
  dragEnabled: boolean;
  showMoreButton: boolean;
  theme: PluginTheme;
  statusMeta: BotDockStatusMeta;
  actionsA11yLabel: string;
  onPress(): void;
  onOpenMenu(): void;
  onDrop(fromDockKey: string, targetKey: string, position: "before" | "after"): void;
}

function BotDockTile({
  item,
  dockKey,
  tileWidth,
  isPinned,
  isPrimary = false,
  isActive,
  isMultiHost,
  dragEnabled,
  showMoreButton,
  theme,
  statusMeta,
  actionsA11yLabel,
  onPress,
  onOpenMenu,
  onDrop,
}: BotDockTileProps) {
  const dragItem = useWebBotDockDragItem({
    enabled: dragEnabled,
    dockKey,
    label: item.bot.name,
    onDrop: (fromDockKey, position) => onDrop(fromDockKey, dockKey, position),
  });
  const [moreFocused, setMoreFocused] = useState(false);
  const displayName = item.bot.shortName || item.bot.name;
  const itemAlerts = computeBotDockAlertSummary([item]);
  const revealMoreBtn = Platform.OS === "web" ? dragItem.isRevealed || moreFocused : showMoreButton;

  return (
    <View
      ref={dragItem.ref}
      style={[
        styles.botTileWrap,
        { width: tileWidth },
        isActive
          ? {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            }
          : {
              borderColor: "transparent",
            },
        dragItem.isDragging ? styles.tileDragging : null,
      ]}
    >
      {dragItem.dropIndicatorPosition === "before" ? (
        <View
          style={[
            styles.dropIndicator,
            styles.dropIndicatorLeft,
            { backgroundColor: theme.colors.accent },
          ]}
        />
      ) : null}
      {dragItem.dropIndicatorPosition === "after" ? (
        <View
          style={[
            styles.dropIndicator,
            styles.dropIndicatorRight,
            { backgroundColor: theme.colors.accent },
          ]}
        />
      ) : null}

      <Pressable
        ref={(node) => setWebElementTitle(node, `${item.bot.name} · ${statusMeta.label}`)}
        accessibilityRole="button"
        accessibilityLabel={item.bot.name}
        accessibilityHint={statusMeta.label}
        accessibilityState={{ selected: isActive }}
        onPress={onPress}
        onLongPress={onOpenMenu}
        style={({ pressed }) => [styles.botTileMain, pressed ? styles.pressedDim : null]}
      >
        <BotAvatar
          avatar={item.bot.avatar}
          avatarDataUri={item.avatarDataUri}
          size={32}
          status={item.status}
          hostId={item.hostId}
          showHostDot={isMultiHost}
          unreadCount={item.unreadCount}
          unreadMessageCount={itemAlerts.unreadMessageCount}
          needsInputCount={item.needsInputCount}
          blockedByCalleeCount={
            item.status === "running" || item.status === "paused" ? 0 : item.blockedByCalleeCount
          }
          evolutionCount={itemAlerts.evolutionCount}
          pinned={isPinned}
          theme={theme}
        />
        <View style={styles.botTileNameRow}>
          {isPrimary ? (
            <View testID={`bot-primary-badge-${item.bot.id}`} style={styles.primaryNameBadge}>
              <Icon name="Sparkles" size={10} color={theme.colors.accent} />
            </View>
          ) : null}
          <Text
            numberOfLines={1}
            style={[
              styles.botTileName,
              isPrimary ? styles.botTileNameShrink : null,
              { color: theme.colors.foreground },
            ]}
          >
            {displayName}
          </Text>
        </View>
        <Text numberOfLines={1} style={[styles.botTileStatus, { color: statusMeta.color }]}>
          {statusMeta.label}
        </Text>
      </Pressable>

      {isActive ? (
        <View
          testID="bot-tile-active-bar"
          style={[styles.activeIndicatorBar, { backgroundColor: theme.colors.accent }]}
        />
      ) : null}

      {showMoreButton ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={actionsA11yLabel}
          onPress={onOpenMenu}
          onFocus={() => setMoreFocused(true)}
          onBlur={() => setMoreFocused(false)}
          hitSlop={4}
          style={[
            styles.tileMoreBtn,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              opacity: revealMoreBtn ? 1 : 0,
            },
          ]}
        >
          <Icon name="MoreHorizontal" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

export function BotDock({ theme, actorMemberId, isCompactOrTouch, onOpenBot }: BotDockProps) {
  const { t } = useTeamCollabTranslation();
  const dangerFg = pickReadableForeground(theme.colors.statusDanger);
  const toast = useToast();
  const hosts = useTeamCollabHosts();
  const activeBot = useActiveTeamCollabBot();

  const botDockCollapsed = useSidebarPreferenceSelector((p) => p.botDockCollapsed);
  const botDockDismissed = useSidebarPreferenceSelector((p) => p.botDockDismissed);
  const scopeFilter = useSidebarPreferenceSelector((p) => p.botDockScopeFilter);
  const pinnedBotKeys = useSidebarPreferenceSelector((p) => p.pinnedBotKeys);
  const botOrder = useSidebarPreferenceSelector((p) => p.botOrder);
  const syncedPrimaryBotKey = useSidebarPreferenceSelector((p) => p.primaryBotKey);
  const syncedPrimaryBotUpdatedAt = useSidebarPreferenceSelector((p) => p.primaryBotUpdatedAt);
  const lastThreadByBot = useSidebarPreferenceSelector((p) => p.botWorkbenchUi.lastThreadByBot);
  const showHiddenBots = useSidebarPreferenceSelector((p) => p.botWorkbenchUi.showHiddenBots);
  const [backgroundGroupCollapsed, setBackgroundGroupCollapsed] = useState(false);

  const [summaries, setSummaries] = useState<BotRuntimeSummary[]>([]);
  const failedListHostIdsRef = useRef<Set<string>>(new Set());
  const promotingPrimaryRef = useRef(false);
  const [promotingPrimary, setPromotingPrimary] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [dockWidth, setDockWidth] = useState(0);
  const [compactStripWidth, setCompactStripWidth] = useState(0);

  const [inboxOpen, setInboxOpen] = useState(false);
  const [focusedInboxInterventionKey, setFocusedInboxInterventionKey] = useState<string | null>(
    null,
  );
  const [dockMenuOpen, setDockMenuOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorTemplateId, setEditorTemplateId] = useState<BotCreateStarterPresetId>("custom");
  const [menuTarget, setMenuTarget] = useState<BotRuntimeSummary | null>(null);
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<BotRuntimeSummary | null>(null);

  useEffect(() => subscribeTeamBotsChanged(() => setRefreshTick((n) => n + 1)), []);

  useEffect(
    () =>
      subscribeOpenBotInbox((req) => {
        setFocusedInboxInterventionKey(req.focusInterventionKey ?? null);
        setInboxOpen(true);
      }),
    [],
  );

  const capableHosts = useMemo(
    () => hosts.filter((h) => h.hostId && typeof h.listBots === "function"),
    [hosts],
  );
  const capableHostsRef = useRef(capableHosts);
  capableHostsRef.current = capableHosts;
  const capableHostIdsKey = capableHosts.map((h) => h.hostId ?? "").join(",");

  useEffect(() => {
    if (!capableHostIdsKey) {
      setSummaries([]);
      publishSharedBotSummaries([]);
      return;
    }
    let cancelled = false;
    const loadAll = async () => {
      const nextFailedHosts = new Set<string>();
      const results = await Promise.all(
        capableHostsRef.current.map(async (host) => {
          try {
            const res = await host.listBots!({ actorMemberId: actorMemberId ?? undefined });
            return res.bots ?? [];
          } catch {
            if (host.hostId) {
              nextFailedHosts.add(host.hostId);
            }
            return [];
          }
        }),
      );
      if (cancelled) return;
      failedListHostIdsRef.current = nextFailedHosts;
      const next = results.flat();
      publishSharedBotSummaries(next);
      setSummaries((prev) => (deepJsonEqual(prev, next) ? prev : next));
    };

    void loadAll();
    const pollIfVisible = () => {
      if (isWebDocumentHidden()) return;
      void loadAll();
    };
    const timer = setInterval(pollIfVisible, 10_000);
    const unsubscribeVisibility = subscribeWebVisibilityChange(pollIfVisible);

    return () => {
      cancelled = true;
      clearInterval(timer);
      unsubscribeVisibility();
    };
  }, [capableHostIdsKey, actorMemberId, refreshTick]);

  const preferredPrimaryBotKey = useMemo(
    () =>
      resolvePreferredPrimaryBotKey({
        primaryBotKey: syncedPrimaryBotKey,
        primaryBotUpdatedAt: syncedPrimaryBotUpdatedAt,
      }),
    [syncedPrimaryBotKey, syncedPrimaryBotUpdatedAt],
  );

  const selectedPrimaryBot = useMemo(
    () =>
      resolvePrimaryPersonalBotSelection(
        summaries,
        actorMemberId,
        readLocalHostIds(),
        preferredPrimaryBotKey,
      ),
    [summaries, actorMemberId, hosts, preferredPrimaryBotKey],
  );
  const selectedPrimaryDockKey = selectedPrimaryBot
    ? makeBotDockKey(selectedPrimaryBot.hostId, selectedPrimaryBot.bot.id)
    : null;

  const sortedBots = useMemo(
    () => sortBotsForDock(summaries, pinnedBotKeys, botOrder, selectedPrimaryDockKey),
    [summaries, pinnedBotKeys, botOrder, selectedPrimaryDockKey],
  );
  const primaryCapableHost = useMemo(() => {
    const withEnsure = capableHosts.filter((h) => typeof h.ensurePrimaryBot === "function");
    if (withEnsure.length === 0) return null;
    const localIds = readLocalHostIds();
    return withEnsure.find((h) => h.hostId && localIds.has(h.hostId)) ?? withEnsure[0]!;
  }, [capableHosts]);

  const scopeFilteredBots = useMemo(() => {
    if (scopeFilter === "all") return sortedBots;
    if (scopeFilter === "team") {
      return sortedBots.filter((item) => item.bot.scope === "team");
    }
    return sortedBots.filter(
      (item) =>
        item.bot.scope === "personal" ||
        (actorMemberId && item.bot.ownerMemberId === actorMemberId),
    );
  }, [sortedBots, scopeFilter, actorMemberId]);

  const { visible: visibleScopeBots, hidden: hiddenScopeBots } = useMemo(
    () => partitionBotsByVisibility(scopeFilteredBots),
    [scopeFilteredBots],
  );

  const filteredBots = useMemo(
    () => (showHiddenBots ? [...visibleScopeBots, ...hiddenScopeBots] : visibleScopeBots),
    [showHiddenBots, visibleScopeBots, hiddenScopeBots],
  );

  const alertSummary = useMemo(() => computeBotDockAlertSummary(summaries), [summaries]);
  const delegatedRunningTotal = useMemo(
    () => summaries.reduce((acc, s) => acc + (s.delegatedRunningCount ?? 0), 0),
    [summaries],
  );
  const threadTitleSignature = useMemo(
    () =>
      summaries
        .map((s) => `${s.bot.id}:${s.threads.map((t) => `${t.threadId}=${t.title}`).join(",")}`)
        .join("|"),
    [summaries],
  );
  const alertSignature = `${alertSummary.interventionCount}:${alertSummary.unreadMessageCount}:${alertSummary.evolutionCount}:${alertSummary.driftAlertTaskCount}:${delegatedRunningTotal}:${summaries.length}:${threadTitleSignature}`;

  const handleDockLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setDockWidth((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);
  const handleCompactStripLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setCompactStripWidth((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);

  const setScopeFilter = useCallback((nextFilter: BotDockScopeFilter) => {
    updateSidebarPreferences({ botDockScopeFilter: nextFilter });
  }, []);

  const cycleScopeFilter = useCallback(() => {
    let nextFilter: BotDockScopeFilter = "all";
    if (scopeFilter === "all") nextFilter = "team";
    else if (scopeFilter === "team") nextFilter = "mine";
    setScopeFilter(nextFilter);
  }, [scopeFilter, setScopeFilter]);

  const openBotTarget = useCallback(
    (params: {
      hostId: string;
      botId: string;
      botName?: string;
      threadId?: string;
      inspectorTab?: BotWorkbenchInspectorTab;
      focusTaskId?: string;
    }) => {
      const matchedItem = summaries.find(
        (s) => s.hostId === params.hostId && s.bot.id === params.botId,
      );
      const savedThreadId = lastThreadByBot[makeBotDockKey(params.hostId, params.botId)];
      const validSavedThreadId =
        savedThreadId &&
        (!matchedItem || matchedItem.threads.some((thr) => thr.threadId === savedThreadId))
          ? savedThreadId
          : undefined;
      const explicitThreadId = params.threadId?.trim() || "";
      let resolvedThreadId: string | undefined = explicitThreadId || undefined;
      if (!resolvedThreadId && matchedItem) {
        resolvedThreadId = resolveDefaultBotThreadId({
          threads: matchedItem.threads,
          lastThreadId: validSavedThreadId,
        });
      }
      const resolvedBotName = params.botName?.trim() || matchedItem?.bot.name?.trim() || undefined;
      const target = {
        hostId: params.hostId,
        botId: params.botId,
        ...(resolvedBotName ? { botName: resolvedBotName } : {}),
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        ...(actorMemberId ? { actorMemberId } : {}),
        ...(params.inspectorTab ? { inspectorTab: params.inspectorTab } : {}),
        ...(params.focusTaskId ? { focusTaskId: params.focusTaskId } : {}),
      };
      if (onOpenBot) {
        onOpenBot(target);
        return;
      }
      openHostBotWorkbench(target);
    },
    [actorMemberId, lastThreadByBot, onOpenBot, summaries],
  );

  const openBot = useCallback(
    (item: BotRuntimeSummary, threadId?: string) => {
      openBotTarget({
        hostId: item.hostId,
        botId: item.bot.id,
        botName: item.bot.name,
        ...(threadId ? { threadId } : {}),
      });
    },
    [openBotTarget],
  );

  const openCreateWizard = useCallback((templateId: BotCreateStarterPresetId = "custom") => {
    setEditorTemplateId(templateId);
    setEditorOpen(true);
  }, []);

  const sortedDockKeys = useMemo(
    () => sortedBots.map((s) => makeBotDockKey(s.hostId, s.bot.id)),
    [sortedBots],
  );
  const filteredDockKeys = useMemo(
    () => visibleScopeBots.map((s) => makeBotDockKey(s.hostId, s.bot.id)),
    [visibleScopeBots],
  );
  const reorderableSortedKeys = useMemo(
    () =>
      selectedPrimaryDockKey
        ? sortedDockKeys.filter((k) => k !== selectedPrimaryDockKey)
        : sortedDockKeys,
    [sortedDockKeys, selectedPrimaryDockKey],
  );
  const reorderableFilteredKeys = useMemo(
    () =>
      selectedPrimaryDockKey
        ? filteredDockKeys.filter((k) => k !== selectedPrimaryDockKey)
        : filteredDockKeys,
    [filteredDockKeys, selectedPrimaryDockKey],
  );

  const handleTogglePin = useCallback(
    (item: BotRuntimeSummary) => {
      const targetKey = makeBotDockKey(item.hostId, item.bot.id);
      if (targetKey === selectedPrimaryDockKey || !isBotFrontstageVisible(item)) {
        setMenuTarget(null);
        return;
      }
      const next = computeBotDockTogglePin({
        sortedKeys: reorderableSortedKeys,
        pinnedKeys: pinnedBotKeys,
        existingOrder: botOrder,
        targetKey,
      });
      updateBotDockOrder(next.pinnedBotKeys, next.botOrder);
      setMenuTarget(null);
    },
    [botOrder, pinnedBotKeys, reorderableSortedKeys, selectedPrimaryDockKey],
  );

  const handleMoveBot = useCallback(
    (item: BotRuntimeSummary, delta: -1 | 1) => {
      const targetKey = makeBotDockKey(item.hostId, item.bot.id);
      if (targetKey === selectedPrimaryDockKey || !isBotFrontstageVisible(item)) {
        setMenuTarget(null);
        return;
      }

      const fIdx = reorderableFilteredKeys.indexOf(targetKey);
      const neighborIdx = fIdx + delta;
      if (fIdx === -1 || neighborIdx < 0 || neighborIdx >= reorderableFilteredKeys.length) {
        return;
      }
      const neighborKey = reorderableFilteredKeys[neighborIdx]!;
      const next = computeBotDockDragDrop({
        sortedKeys: reorderableSortedKeys,
        pinnedKeys: pinnedBotKeys,
        existingOrder: botOrder,
        sourceKey: targetKey,
        targetKey: neighborKey,
        position: delta < 0 ? "before" : "after",
      });
      updateBotDockOrder(next.pinnedBotKeys, next.botOrder);
      setMenuTarget(null);
    },
    [
      botOrder,
      pinnedBotKeys,
      reorderableFilteredKeys,
      reorderableSortedKeys,
      selectedPrimaryDockKey,
    ],
  );

  const handleDropBot = useCallback(
    (sourceKey: string, targetKey: string, position: "before" | "after") => {
      if (sourceKey === selectedPrimaryDockKey) {
        return;
      }
      if (targetKey === selectedPrimaryDockKey) {
        const next = computeBotDockReorder({
          sortedKeys: reorderableSortedKeys,
          pinnedKeys: pinnedBotKeys,
          existingOrder: botOrder,
          targetKey: sourceKey,
          targetIndex: 0,
        });
        updateBotDockOrder(next.pinnedBotKeys, next.botOrder);
        return;
      }
      const next = computeBotDockDragDrop({
        sortedKeys: reorderableSortedKeys,
        pinnedKeys: pinnedBotKeys,
        existingOrder: botOrder,
        sourceKey,
        targetKey,
        position,
      });
      updateBotDockOrder(next.pinnedBotKeys, next.botOrder);
    },
    [botOrder, pinnedBotKeys, reorderableSortedKeys, selectedPrimaryDockKey],
  );

  const handleNewThreadFromMenu = useCallback(
    async (item: BotRuntimeSummary) => {
      const entry = getTeamCollabHostEntry(item.hostId);
      if (!entry?.createBotThread || !actorMemberId) {
        toast.error(t("bots.needActorNotice"));
        return;
      }
      try {
        const res = await entry.createBotThread({
          botId: item.bot.id,
          actorMemberId,
        });
        setMenuTarget(null);
        notifyTeamBotsChanged();
        openBot(item, res.thread.threadId);
      } catch (err) {
        toast.error(
          t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
        );
      }
    },
    [actorMemberId, openBot, t, toast],
  );

  const handleConfirmDelete = useCallback(async () => {
    const target = confirmDeleteTarget;
    if (!target || !actorMemberId) return;
    const entry = getTeamCollabHostEntry(target.hostId);
    if (!entry?.deleteBot) return;
    const deletedDockKey = makeBotDockKey(target.hostId, target.bot.id);
    const wasPrimary =
      selectedPrimaryDockKey !== null
        ? deletedDockKey === selectedPrimaryDockKey
        : target.bot.scope === "personal" && target.bot.isPrimaryPersonalBot === true;
    try {
      await entry.deleteBot({ botId: target.bot.id, actorMemberId });
      if (wasPrimary) {
        await publishPrimaryBotPreference(actorMemberId, null, undefined, {
          clearOnlyIfMatchesKey: deletedDockKey,
        });
      }
      setConfirmDeleteTarget(null);
      setMenuTarget(null);
      notifyTeamBotsChanged();
      toast.show(t("bots.toastDeleted", { name: target.bot.name }), { variant: "success" });
    } catch (err) {
      toast.error(
        t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
      );
    }
  }, [actorMemberId, confirmDeleteTarget, selectedPrimaryDockKey, t, toast]);

  const demoteOtherHostPrimariesAndNotify = useCallback(
    async (
      promotedHostId: string,
      promotedBotId: string,
      promotedName: string,
      created: boolean,
      preferredUpdatedAt?: string,
    ) => {
      if (!actorMemberId) return;
      const pub = await publishPrimaryBotPreference(
        actorMemberId,
        makeBotDockKey(promotedHostId, promotedBotId),
        preferredUpdatedAt,
      );
      const { demoteWarning } = await demoteOtherHostPrimaryPersonalBots({
        actorMemberId,
        promotedHostId,
        knownSummaries: summaries,
        failedListHostIds: failedListHostIdsRef.current,
        skipHostIds: pub.succeededHostIds,
      });
      const hasPrefSyncWarning = Array.from(pub.failedHostIds).some(
        (hid) => hid !== promotedHostId,
      );
      notifyTeamBotsChanged();
      if (demoteWarning || hasPrefSyncWarning) {
        toast.show(t("bots.primaryCrossHostDemoteWarn", { name: promotedName }), {
          variant: "warning",
        });
      } else {
        toast.show(
          created
            ? t("bots.primaryCreatedToast", { name: promotedName })
            : t("bots.primarySetToast", { name: promotedName }),
          { variant: "success" },
        );
      }
    },
    [actorMemberId, summaries, t, toast],
  );

  const handleClaimPrimaryBot = useCallback(
    async (target: BotRuntimeSummary) => {
      if (!actorMemberId) {
        toast.error(t("bots.needActorNotice"));
        return;
      }
      if (promotingPrimaryRef.current) {
        return;
      }
      const entry = getTeamCollabHostEntry(target.hostId);
      if (!entry?.ensurePrimaryBot) {
        return;
      }
      promotingPrimaryRef.current = true;
      setPromotingPrimary(true);
      try {
        const res = await entry.ensurePrimaryBot({
          actorMemberId,
          claimBotId: target.bot.id,
          createIfMissing: false,
        });
        setMenuTarget(null);
        await demoteOtherHostPrimariesAndNotify(
          target.hostId,
          res.summary?.bot.id ?? target.bot.id,
          res.summary?.bot.name ?? target.bot.name,
          false,
          res.summary?.bot.updatedAt,
        );
      } catch (err) {
        toast.error(
          t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
        );
      } finally {
        promotingPrimaryRef.current = false;
        setPromotingPrimary(false);
      }
    },
    [actorMemberId, demoteOtherHostPrimariesAndNotify, t, toast],
  );

  const handleCreatePrimaryBot = useCallback(async () => {
    if (!actorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    if (promotingPrimaryRef.current) {
      return;
    }
    const targetHost = primaryCapableHost;
    if (!targetHost?.hostId || !targetHost.ensurePrimaryBot) {
      return;
    }
    promotingPrimaryRef.current = true;
    setPromotingPrimary(true);
    try {
      const res = await targetHost.ensurePrimaryBot({
        actorMemberId,
        createIfMissing: true,
      });
      await demoteOtherHostPrimariesAndNotify(
        targetHost.hostId,
        res.summary?.bot.id ?? `${actorMemberId.trim().toLowerCase()}-chief`,
        res.summary?.bot.name ?? t("bots.primaryBadgeLabel"),
        res.created,
        res.summary?.bot.updatedAt,
      );
      if (res.summary) {
        openBot(res.summary);
      }
    } catch (err) {
      toast.error(
        t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
      );
    } finally {
      promotingPrimaryRef.current = false;
      setPromotingPrimary(false);
    }
  }, [actorMemberId, demoteOtherHostPrimariesAndNotify, openBot, primaryCapableHost, t, toast]);

  const isMultiHost = useMemo(
    () => capableHosts.length > 1 || new Set(summaries.map((s) => s.hostId)).size > 1,
    [capableHosts.length, summaries],
  );

  if (capableHosts.length === 0) {
    return null;
  }

  const pinnedSet = new Set(pinnedBotKeys);

  let scopeLabel = t("bots.filterAll");
  if (scopeFilter === "team") {
    scopeLabel = t("bots.filterTeam");
  } else if (scopeFilter === "mine") {
    scopeLabel = t("bots.filterMine");
  }

  const effectiveWidth = dockWidth > 0 ? dockWidth : 280;
  const availableWidth = Math.max(0, effectiveWidth - 24);
  const isWideDock = availableWidth >= 296;
  const tileWidth = isWideDock ? 64 : 61;
  const tileGap = 4;
  const slotCount = Math.max(1, Math.floor((availableWidth + tileGap) / (tileWidth + tileGap)));
  const maxVisibleSlots = slotCount * 2;
  const hasExpandedOverflow = visibleScopeBots.length > maxVisibleSlots;
  const visibleExpandedBots = hasExpandedOverflow
    ? visibleScopeBots.slice(0, Math.max(0, maxVisibleSlots - 1))
    : visibleScopeBots;
  const expandedOverflowCount = hasExpandedOverflow
    ? visibleScopeBots.length - visibleExpandedBots.length
    : 0;
  const showInlineNewTile = !hasExpandedOverflow && visibleScopeBots.length < maxVisibleSlots;

  const alertPillCount =
    (alertSummary.interventionCount > 0 ? 1 : 0) +
    (alertSummary.unreadMessageCount > 0 ? 1 : 0) +
    (alertSummary.evolutionCount > 0 ? 1 : 0) +
    (alertSummary.driftAlertTaskCount > 0 ? 1 : 0);
  const compactChipSpecs = visibleScopeBots.map((item) => {
    const dockKey = makeBotDockKey(item.hostId, item.bot.id);
    const statusMeta = resolveBotDockStatusMeta(item, t, theme);
    return {
      label: item.bot.shortName || item.bot.name,
      isPrimary: selectedPrimaryDockKey === dockKey,
      hasStatusPill: Boolean(statusMeta.pillText && statusMeta.pillBg),
      hasStatusDot: Boolean(!statusMeta.pillText && statusMeta.dotColor),
    };
  });
  const compactVisibleCount = computeCompactVisibleBotCount({
    chips: compactChipSpecs,
    effectiveWidth,
    measuredStripWidth: compactStripWidth,
    alertPillCount,
    hasScopeChip: scopeFilter !== "all",
    hasAnyAttention: alertSummary.totalAttentionCount > 0,
    hasExpandButton: !isCompactOrTouch,
  });
  const compactVisibleBots = visibleScopeBots.slice(0, compactVisibleCount);
  const compactOverflowCount = Math.max(0, visibleScopeBots.length - compactVisibleBots.length);

  const renderAlertBadges = () => {
    if (alertSummary.totalAttentionCount === 0) {
      return null;
    }
    return (
      <View style={styles.alertPillsRow}>
        {alertSummary.interventionCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.alertInterventionBadge", {
              count: alertSummary.interventionCount,
            })}
            onPress={() => setInboxOpen(true)}
            hitSlop={4}
            style={[
              styles.alertPill,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.statusWarning,
              },
            ]}
          >
            <Text style={[styles.alertPillText, { color: theme.colors.statusWarning }]}>
              ! {alertSummary.interventionCount}
            </Text>
          </Pressable>
        ) : null}

        {alertSummary.unreadMessageCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.alertUnreadBadge", {
              count: alertSummary.unreadMessageCount,
            })}
            onPress={() => setInboxOpen(true)}
            hitSlop={4}
            style={[
              styles.alertPill,
              {
                backgroundColor: theme.colors.statusDanger,
                borderColor: theme.colors.statusDanger,
              },
            ]}
          >
            <Text style={[styles.alertPillText, { color: dangerFg }]}>
              {alertSummary.unreadMessageCount > 9 ? "9+" : alertSummary.unreadMessageCount}
            </Text>
          </Pressable>
        ) : null}

        {alertSummary.evolutionCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.alertEvolutionBadge", {
              count: alertSummary.evolutionCount,
            })}
            onPress={() => setInboxOpen(true)}
            hitSlop={4}
            style={[
              styles.alertPill,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.accent,
              },
            ]}
          >
            <Text style={[styles.alertPillText, { color: theme.colors.accent }]}>
              ✦ {alertSummary.evolutionCount}
            </Text>
          </Pressable>
        ) : null}

        {alertSummary.driftAlertTaskCount > 0 ? (
          <Pressable
            testID="bot-dock-drift-alert-badge"
            accessibilityRole="button"
            accessibilityLabel={translateCount(
              t,
              alertSummary.driftAlertTaskCount,
              "bots.alertDriftTasksBadgeOne",
              "bots.alertDriftTasksBadge",
            )}
            onPress={() => setInboxOpen(true)}
            hitSlop={4}
            style={[
              styles.alertPill,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.statusDanger,
              },
            ]}
          >
            <Icon name="AlertTriangle" size={10} color={theme.colors.statusDanger} />
            <Text style={[styles.alertPillText, { color: theme.colors.statusDanger }]}>
              {alertSummary.driftAlertTaskCount}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const renderBackgroundBotsGroup = () => {
    if (!showHiddenBots || hiddenScopeBots.length === 0) {
      return null;
    }
    return (
      <View
        testID="bot-dock-background-group"
        style={[styles.backgroundGroupWrap, { borderTopColor: theme.colors.border }]}
      >
        <Pressable
          testID="bot-dock-background-group-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded: !backgroundGroupCollapsed }}
          onPress={() => setBackgroundGroupCollapsed((prev) => !prev)}
          style={styles.backgroundGroupHeader}
        >
          <Icon
            name={backgroundGroupCollapsed ? "ChevronRight" : "ChevronDown"}
            size={12}
            color={theme.colors.foregroundMuted}
          />
          <Text style={[styles.backgroundGroupTitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.backgroundBotsGroup")} ({hiddenScopeBots.length})
          </Text>
        </Pressable>
        {!backgroundGroupCollapsed ? (
          <View testID="bot-dock-background-list" style={styles.backgroundList}>
            {hiddenScopeBots.map((item) => {
              const dockKey = makeBotDockKey(item.hostId, item.bot.id);
              const statusMeta = resolveBotDockStatusMeta(item, t, theme);
              const isActive =
                activeBot?.hostId === item.hostId && activeBot?.botId === item.bot.id;
              const displayName = item.bot.shortName || item.bot.name;
              return (
                <View
                  key={dockKey}
                  testID={`bot-dock-background-item-${item.bot.id}`}
                  style={[
                    styles.backgroundRow,
                    {
                      backgroundColor: isActive ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: isActive ? theme.colors.accent : theme.colors.border,
                      opacity: isActive ? 0.92 : 0.78,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={item.bot.name}
                    accessibilityHint={statusMeta.label}
                    accessibilityState={{ selected: isActive }}
                    onPress={() => openBot(item)}
                    onLongPress={() => setMenuTarget(item)}
                    style={({ pressed }) => [
                      styles.backgroundRowMain,
                      pressed ? styles.pressedDim : null,
                    ]}
                  >
                    <BotAvatar
                      avatar={item.bot.avatar}
                      avatarDataUri={item.avatarDataUri}
                      size={22}
                      status={item.status}
                      hostId={item.hostId}
                      showHostDot={isMultiHost}
                      showBadges={false}
                      theme={theme}
                    />
                    <Text
                      numberOfLines={1}
                      style={[styles.backgroundRowName, { color: theme.colors.foregroundMuted }]}
                    >
                      {displayName}
                    </Text>
                    {statusMeta.dotColor ? (
                      <View
                        style={[
                          styles.backgroundStatusDot,
                          { backgroundColor: statusMeta.dotColor },
                        ]}
                      />
                    ) : null}
                    <View
                      testID={`bot-dock-hidden-badge-${item.bot.id}`}
                      style={[
                        styles.backgroundBadge,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.backgroundBadgeText,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("bots.hiddenBadge")}
                      </Text>
                    </View>
                  </Pressable>
                  {!isCompactOrTouch ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("bots.tileActionsA11y", { name: item.bot.name })}
                      onPress={() => setMenuTarget(item)}
                      hitSlop={4}
                      style={styles.backgroundRowMoreBtn}
                    >
                      <Icon name="MoreHorizontal" size={12} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}
      </View>
    );
  };

  const renderModals = () => {
    const menuQuickThreads = menuTarget ? pickQuickJumpThreads(menuTarget.threads, 3) : [];
    const isMenuPrimary = menuTarget
      ? makeBotDockKey(menuTarget.hostId, menuTarget.bot.id) === selectedPrimaryDockKey
      : false;
    const isMenuFrontstageVisible = menuTarget ? isBotFrontstageVisible(menuTarget) : false;
    return (
      <>
        <BotInboxSheet
          open={inboxOpen}
          onOpenChange={(nextOpen) => {
            setInboxOpen(nextOpen);
            if (!nextOpen) {
              setFocusedInboxInterventionKey(null);
            }
          }}
          focusInterventionKey={focusedInboxInterventionKey}
          theme={theme}
          actorMemberId={actorMemberId}
          summaries={sortedBots}
          pinnedBotKeys={pinnedBotKeys}
          botOrder={botOrder}
          primaryDockKey={selectedPrimaryDockKey}
          activeBot={activeBot}
          scopeFilter={scopeFilter}
          onChangeScopeFilter={setScopeFilter}
          alertSignature={alertSignature}
          onOpenTarget={openBotTarget}
          onTogglePin={handleTogglePin}
          onMoveBot={handleMoveBot}
          onOpenMenu={(item) => setMenuTarget(item)}
          onCreateBot={() => openCreateWizard("custom")}
        />

        <Modal
          open={dockMenuOpen}
          onOpenChange={setDockMenuOpen}
          title={t("bots.dockMenuTitle")}
          icon={<Icon name="SlidersHorizontal" size={16} color={theme.colors.foregroundMuted} />}
        >
          <Modal.Content>
            <View style={styles.menuList}>
              <Text style={[styles.menuSectionLabel, { color: theme.colors.foregroundMuted }]}>
                {t("bots.dockFilterSection")}
              </Text>
              <View style={styles.dockFilterRow}>
                {(["all", "team", "mine"] as const).map((nextFilter) => {
                  const active = scopeFilter === nextFilter;
                  let filterText = t("bots.filterMine");
                  if (nextFilter === "all") {
                    filterText = t("bots.filterAll");
                  } else if (nextFilter === "team") {
                    filterText = t("bots.filterTeam");
                  }
                  return (
                    <Pressable
                      key={nextFilter}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => {
                        setScopeFilter(nextFilter);
                        setDockMenuOpen(false);
                      }}
                      style={[
                        styles.dockFilterOptionBtn,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: active ? "600" : "500",
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        }}
                      >
                        {filterText}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Pressable
                testID="bot-dock-toggle-hidden-bots"
                accessibilityRole="button"
                accessibilityState={{ selected: showHiddenBots }}
                onPress={() => {
                  updateBotWorkbenchShowHiddenBots(!showHiddenBots);
                  setDockMenuOpen(false);
                }}
                style={[
                  styles.menuRow,
                  {
                    borderColor: showHiddenBots ? theme.colors.accent : theme.colors.border,
                    backgroundColor: showHiddenBots ? theme.colors.surface2 : theme.colors.surface1,
                  },
                ]}
              >
                <Icon
                  name="Layers"
                  size={14}
                  color={showHiddenBots ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground, flex: 1 }]}>
                  {showHiddenBots ? t("bots.hideHiddenBots") : t("bots.showHiddenBots")}
                </Text>
                {hiddenScopeBots.length > 0 ? (
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {hiddenScopeBots.length}
                  </Text>
                ) : null}
                {showHiddenBots ? (
                  <Icon name="Check" size={13} color={theme.colors.accent} />
                ) : null}
              </Pressable>

              <Text style={[styles.menuSectionLabel, { color: theme.colors.foregroundMuted }]}>
                {t("bots.dockActionsSection")}
              </Text>

              {!selectedPrimaryBot && actorMemberId && primaryCapableHost ? (
                <Pressable
                  testID="bot-dock-create-primary-action"
                  disabled={promotingPrimary}
                  accessibilityRole="button"
                  onPress={() => {
                    setDockMenuOpen(false);
                    void handleCreatePrimaryBot();
                  }}
                  style={[
                    styles.menuRow,
                    { borderColor: theme.colors.border, opacity: promotingPrimary ? 0.5 : 1 },
                  ]}
                >
                  <Icon name="Sparkles" size={14} color={theme.colors.accent} />
                  <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                    {t("bots.createPrimaryAction")}
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setDockMenuOpen(false);
                  openCreateWizard("custom");
                }}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon name="Plus" size={14} color={theme.colors.foreground} />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {t("bots.newBotTitle")}
                </Text>
              </Pressable>

              <Pressable
                testID="bot-dock-menu-open-learning"
                accessibilityRole="button"
                onPress={() => {
                  setDockMenuOpen(false);
                  openHostBotLearning(actorMemberId ? { actorMemberId } : undefined);
                }}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon
                  name="Sparkles"
                  size={14}
                  color={
                    alertSummary.evolutionCount > 0 ? theme.colors.accent : theme.colors.foreground
                  }
                />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {alertSummary.evolutionCount > 0
                    ? `${t("bots.dockOpenLearningAction")} (${alertSummary.evolutionCount})`
                    : t("bots.dockOpenLearningAction")}
                </Text>
              </Pressable>

              <Pressable
                testID="bot-dock-menu-open-tasks"
                accessibilityRole="button"
                onPress={() => {
                  setDockMenuOpen(false);
                  openHostBotTasks({
                    hostId: primaryCapableHost?.hostId ?? capableHosts[0]?.hostId,
                    ...(actorMemberId ? { actorMemberId } : {}),
                  });
                }}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon name="ListChecks" size={14} color={theme.colors.foreground} />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {t("bots.openAllTasksAction")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setDockMenuOpen(false);
                  setInboxOpen(true);
                }}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon name="Inbox" size={14} color={theme.colors.foreground} />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {t("bots.inboxOpenAllAction")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setDockMenuOpen(false);
                  updateSidebarPreferences({ botDockCollapsed: !botDockCollapsed });
                }}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon
                  name={botDockCollapsed ? "ChevronDown" : "ChevronUp"}
                  size={14}
                  color={theme.colors.foreground}
                />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {botDockCollapsed ? t("bots.expandDock") : t("bots.collapseDock")}
                </Text>
              </Pressable>
            </View>
          </Modal.Content>
        </Modal>

        <BotEditorModal
          open={editorOpen}
          onOpenChange={setEditorOpen}
          theme={theme}
          actorMemberId={actorMemberId}
          defaultHostId={capableHosts[0]?.hostId ?? null}
          initialTemplateId={editorTemplateId}
          onSaved={(summary) => {
            openBot(summary);
          }}
        />

        <Modal
          open={Boolean(menuTarget)}
          onOpenChange={(next) => {
            if (!next) setMenuTarget(null);
          }}
          title={menuTarget?.bot.name ?? t("bots.dockTitle")}
          icon={<Icon name="Bot" size={16} color={theme.colors.accent} />}
        >
          <Modal.Content>
            {menuTarget ? (
              <View style={styles.menuList}>
                {menuQuickThreads.length > 0 ? (
                  <View
                    style={[
                      styles.menuQuickThreadsBox,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.menuQuickThreadsTitle,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      {t("bots.quickJumpThreadsTitle")}
                    </Text>
                    <View style={styles.menuQuickThreadsRow}>
                      {menuQuickThreads.map((thr) => {
                        const dotColor = resolveThreadDotColor(thr.liveStatus, thr.unread, theme);
                        return (
                          <Pressable
                            key={thr.threadId}
                            accessibilityRole="button"
                            onPress={() => {
                              const target = menuTarget;
                              setMenuTarget(null);
                              openBot(target, thr.threadId);
                            }}
                            style={[
                              styles.menuQuickThreadChip,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: dotColor ?? theme.colors.border,
                              },
                            ]}
                          >
                            {dotColor ? (
                              <View
                                style={[styles.quickThreadDot, { backgroundColor: dotColor }]}
                              />
                            ) : null}
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.menuQuickThreadText,
                                { color: theme.colors.foreground },
                              ]}
                            >
                              {thr.title}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    const target = menuTarget;
                    setMenuTarget(null);
                    openBot(target);
                  }}
                  style={[styles.menuRow, { borderColor: theme.colors.border }]}
                >
                  <Icon name="MessageSquare" size={14} color={theme.colors.foreground} />
                  <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                    {t("bots.menuOpenWorkbench")}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  onPress={() => void handleNewThreadFromMenu(menuTarget)}
                  style={[styles.menuRow, { borderColor: theme.colors.border }]}
                >
                  <Icon name="PlusCircle" size={14} color={theme.colors.foreground} />
                  <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                    {t("bots.menuNewThread")}
                  </Text>
                </Pressable>

                {!isMenuPrimary && isMenuFrontstageVisible ? (
                  <>
                    <Pressable
                      testID={`bot-menu-pin-${menuTarget.bot.id}`}
                      accessibilityRole="button"
                      onPress={() => handleTogglePin(menuTarget)}
                      style={[styles.menuRow, { borderColor: theme.colors.border }]}
                    >
                      <Icon name="Pin" size={14} color={theme.colors.foreground} />
                      <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                        {pinnedSet.has(makeBotDockKey(menuTarget.hostId, menuTarget.bot.id))
                          ? t("bots.menuUnpin")
                          : t("bots.menuPin")}
                      </Text>
                    </Pressable>

                    <Pressable
                      testID={`bot-menu-move-left-${menuTarget.bot.id}`}
                      accessibilityRole="button"
                      onPress={() => handleMoveBot(menuTarget, -1)}
                      style={[styles.menuRow, { borderColor: theme.colors.border }]}
                    >
                      <Icon name="ArrowLeft" size={14} color={theme.colors.foreground} />
                      <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                        {t("bots.menuMoveLeft")}
                      </Text>
                    </Pressable>

                    <Pressable
                      testID={`bot-menu-move-right-${menuTarget.bot.id}`}
                      accessibilityRole="button"
                      onPress={() => handleMoveBot(menuTarget, 1)}
                      style={[styles.menuRow, { borderColor: theme.colors.border }]}
                    >
                      <Icon name="ArrowRight" size={14} color={theme.colors.foreground} />
                      <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                        {t("bots.menuMoveRight")}
                      </Text>
                    </Pressable>
                  </>
                ) : null}

                {menuTarget.canEdit &&
                menuTarget.bot.scope === "personal" &&
                actorMemberId &&
                menuTarget.bot.ownerMemberId.trim().toLowerCase() ===
                  actorMemberId.trim().toLowerCase() &&
                makeBotDockKey(menuTarget.hostId, menuTarget.bot.id) === selectedPrimaryDockKey ? (
                  <View
                    style={[
                      styles.menuRow,
                      {
                        borderColor: theme.colors.accent,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <Icon name="Sparkles" size={14} color={theme.colors.accent} />
                    <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                      {t("bots.menuPrimaryAlready")}
                    </Text>
                  </View>
                ) : null}

                {menuTarget.canEdit &&
                menuTarget.bot.scope === "personal" &&
                actorMemberId &&
                menuTarget.bot.ownerMemberId.trim().toLowerCase() ===
                  actorMemberId.trim().toLowerCase() &&
                makeBotDockKey(menuTarget.hostId, menuTarget.bot.id) !== selectedPrimaryDockKey &&
                getTeamCollabHostEntry(menuTarget.hostId)?.ensurePrimaryBot ? (
                  <Pressable
                    testID={`bot-menu-set-primary-${menuTarget.bot.id}`}
                    disabled={promotingPrimary}
                    accessibilityRole="button"
                    onPress={() => void handleClaimPrimaryBot(menuTarget)}
                    style={[
                      styles.menuRow,
                      { borderColor: theme.colors.border, opacity: promotingPrimary ? 0.5 : 1 },
                    ]}
                  >
                    <Icon name="Sparkles" size={14} color={theme.colors.accent} />
                    <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                      {t("bots.menuSetPrimary")}
                    </Text>
                  </Pressable>
                ) : null}

                {menuTarget.canEdit ? (
                  <>
                    <Pressable
                      testID={`bot-menu-edit-${menuTarget.bot.id}`}
                      accessibilityRole="button"
                      onPress={() => {
                        const target = menuTarget;
                        setMenuTarget(null);
                        openBotTarget({
                          hostId: target.hostId,
                          botId: target.bot.id,
                          botName: target.bot.name,
                          inspectorTab: "general",
                        });
                      }}
                      style={[styles.menuRow, { borderColor: theme.colors.border }]}
                    >
                      <Icon name="Settings" size={14} color={theme.colors.foreground} />
                      <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                        {t("bots.menuEdit")}
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        setConfirmDeleteTarget(menuTarget);
                        setMenuTarget(null);
                      }}
                      style={[styles.menuRow, { borderColor: theme.colors.border }]}
                    >
                      <Icon name="Trash2" size={14} color={theme.colors.statusDanger} />
                      <Text style={[styles.menuLabel, { color: theme.colors.statusDanger }]}>
                        {t("bots.menuDelete")}
                      </Text>
                    </Pressable>
                  </>
                ) : null}
              </View>
            ) : null}
          </Modal.Content>
        </Modal>

        <Modal
          open={Boolean(confirmDeleteTarget)}
          onOpenChange={(next) => {
            if (!next) setConfirmDeleteTarget(null);
          }}
          title={t("bots.menuDelete")}
          icon={<Icon name="Trash2" size={16} color={theme.colors.statusDanger} />}
        >
          <Modal.Content>
            <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>
              {t("bots.menuDeleteConfirm", { name: confirmDeleteTarget?.bot.name ?? "" })}
            </Text>
            <View style={styles.confirmRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setConfirmDeleteTarget(null)}
                style={[
                  styles.confirmBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                  {t("bots.cancelAction")}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => void handleConfirmDelete()}
                style={[
                  styles.confirmBtn,
                  {
                    backgroundColor: theme.colors.statusDanger,
                    borderColor: theme.colors.statusDanger,
                  },
                ]}
              >
                <Text style={{ color: dangerFg, fontSize: 13, fontWeight: "600" }}>
                  {t("bots.deleteAction")}
                </Text>
              </Pressable>
            </View>
          </Modal.Content>
        </Modal>
      </>
    );
  };

  // Empty state: compact starter bar (zero fixed slots; user creates any bot on demand)
  if (summaries.length === 0) {
    if (botDockDismissed) {
      return renderModals();
    }
    return (
      <View
        onLayout={handleDockLayout}
        style={[
          styles.dockContainer,
          {
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          },
        ]}
      >
        <View style={styles.emptyBarRow}>
          <Text style={[styles.dockHeaderTitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.dockTitle")}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.horizontalScroll}
            contentContainerStyle={styles.emptyChipsContent}
          >
            {BOT_CREATE_STARTER_PRESETS.filter((preset) => preset.id !== "custom").map((preset) => {
              let label = t("bots.starterPresetCoordinator");
              if (preset.id === "reviewer") {
                label = t("bots.starterPresetReviewer");
              } else if (preset.id === "ops") {
                label = t("bots.starterPresetOps");
              }
              return (
                <Pressable
                  key={preset.id}
                  testID={`bot-dock-starter-${preset.id}`}
                  accessibilityRole="button"
                  onPress={() => openCreateWizard(preset.id)}
                  style={[
                    styles.starterPill,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="Plus" size={11} color={theme.colors.accent} />
                  <Text style={[styles.starterPillText, { color: theme.colors.foreground }]}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          {actorMemberId && primaryCapableHost ? (
            <Pressable
              testID="bot-dock-create-primary-btn"
              disabled={promotingPrimary}
              accessibilityRole="button"
              accessibilityLabel={t("bots.createPrimaryAction")}
              onPress={() => void handleCreatePrimaryBot()}
              hitSlop={4}
              style={[
                styles.iconActionBtn,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  opacity: promotingPrimary ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="Sparkles" size={12} color={theme.colors.accent} />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.newBotTitle")}
            onPress={() => openCreateWizard("custom")}
            hitSlop={4}
            style={[
              styles.iconActionBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="Plus" size={12} color={theme.colors.foreground} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.dismissStarter")}
            onPress={() => updateSidebarPreferences({ botDockDismissed: true })}
            hitSlop={4}
            style={styles.iconActionBtnPlain}
          >
            <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
        {renderModals()}
      </View>
    );
  }

  // Collapsed or mobile compact 1-line strip
  if (isCompactOrTouch || botDockCollapsed) {
    return (
      <View
        onLayout={handleDockLayout}
        style={[
          styles.dockContainer,
          {
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          },
        ]}
      >
        <View style={styles.collapsedRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.openInboxA11y")}
            onPress={() => setInboxOpen(true)}
            hitSlop={4}
            style={styles.compactTitleBtn}
          >
            <Text style={[styles.dockHeaderTitle, { color: theme.colors.foregroundMuted }]}>
              {t("bots.dockTitle")}
            </Text>
          </Pressable>

          {renderAlertBadges()}

          {scopeFilter !== "all" ? (
            <Pressable
              accessibilityRole="button"
              onPress={cycleScopeFilter}
              hitSlop={4}
              style={[
                styles.scopeChip,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.scopeChipText, { color: theme.colors.foregroundMuted }]}>
                {scopeLabel}
              </Text>
            </Pressable>
          ) : null}

          <View
            testID="bot-dock-compact-chips"
            onLayout={handleCompactStripLayout}
            style={styles.compactChipsRow}
          >
            {compactVisibleBots.map((item) => {
              const dockKey = makeBotDockKey(item.hostId, item.bot.id);
              const label = item.bot.shortName || item.bot.name;
              const statusMeta = resolveBotDockStatusMeta(item, t, theme);
              const isActive =
                activeBot?.hostId === item.hostId && activeBot?.botId === item.bot.id;
              const singleChipMaxWidth =
                compactVisibleBots.length === 1 && compactStripWidth > 0
                  ? Math.min(136, Math.max(56, compactStripWidth))
                  : 136;
              return (
                <Pressable
                  key={dockKey}
                  accessibilityRole="button"
                  accessibilityLabel={item.bot.name}
                  accessibilityHint={statusMeta.label}
                  accessibilityState={{ selected: isActive }}
                  onPress={() => openBot(item)}
                  onLongPress={() => setMenuTarget(item)}
                  style={[
                    styles.compactChip,
                    {
                      maxWidth: singleChipMaxWidth,
                      backgroundColor: isActive ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: isActive ? theme.colors.accent : statusMeta.chipBorderColor,
                    },
                  ]}
                >
                  <BotAvatar
                    avatar={item.bot.avatar}
                    avatarDataUri={item.avatarDataUri}
                    size={18}
                    status={item.status}
                    showBadges={false}
                    theme={theme}
                  />
                  {selectedPrimaryDockKey === dockKey ? (
                    <View
                      testID={`bot-primary-badge-${item.bot.id}`}
                      style={styles.primaryNameBadge}
                    >
                      <Icon name="Sparkles" size={10} color={theme.colors.accent} />
                    </View>
                  ) : null}
                  <Text
                    numberOfLines={1}
                    style={[styles.compactChipLabel, { color: theme.colors.foreground }]}
                  >
                    {label}
                  </Text>
                  {statusMeta.pillText && statusMeta.pillBg ? (
                    <View
                      style={[styles.compactStatusPill, { backgroundColor: statusMeta.pillBg }]}
                    >
                      <Text
                        style={[
                          styles.compactStatusPillText,
                          { color: pickReadableForeground(statusMeta.pillBg) },
                        ]}
                      >
                        {statusMeta.pillText}
                      </Text>
                    </View>
                  ) : null}
                  {!statusMeta.pillText && statusMeta.dotColor ? (
                    <View
                      style={[styles.compactStatusDot, { backgroundColor: statusMeta.dotColor }]}
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </View>

          {compactOverflowCount > 0 || alertSummary.totalAttentionCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("bots.openInboxA11y")}
              onPress={() => setInboxOpen(true)}
              hitSlop={4}
              style={[
                styles.overflowPillBtn,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.overflowPillText, { color: theme.colors.foreground }]}>
                {compactOverflowCount > 0
                  ? t("bots.inboxOverflowMore", { count: compactOverflowCount })
                  : t("bots.inboxOpenAllAction")}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.dockMenuA11y")}
            onPress={() => setDockMenuOpen(true)}
            hitSlop={4}
            style={styles.iconActionBtnPlain}
          >
            <Icon name="MoreHorizontal" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>

          {!isCompactOrTouch ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("bots.expandDock")}
              onPress={() => updateSidebarPreferences({ botDockCollapsed: false })}
              hitSlop={4}
              style={styles.iconActionBtnPlain}
            >
              <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
        {isCompactOrTouch && !botDockCollapsed ? renderBackgroundBotsGroup() : null}
        {renderModals()}
      </View>
    );
  }

  return (
    <View
      onLayout={handleDockLayout}
      style={[
        styles.dockContainer,
        {
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
      ]}
    >
      <View style={styles.dockHeaderRow}>
        <View style={styles.dockHeaderLeft}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.openInboxA11y")}
            onPress={() => setInboxOpen(true)}
            hitSlop={4}
          >
            <Text style={[styles.dockHeaderTitle, { color: theme.colors.foregroundMuted }]}>
              {t("bots.dockCountTitle", { count: filteredBots.length })}
            </Text>
          </Pressable>
          {renderAlertBadges()}
          {scopeFilter !== "all" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("bots.dockClearFilterA11y", { scope: scopeLabel })}
              onPress={() => setScopeFilter("all")}
              hitSlop={4}
              style={[
                styles.scopeChip,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.scopeChipText, { color: theme.colors.foregroundMuted }]}>
                {scopeLabel}
              </Text>
              <Icon name="X" size={10} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
        <View style={styles.dockHeaderRight}>
          {capableHosts.length > 0 ? (
            <Pressable
              testID="bot-dock-open-learning-btn"
              accessibilityRole="button"
              accessibilityLabel={t("bots.dockOpenLearningA11y", {
                count: alertSummary.evolutionCount,
              })}
              onPress={() => openHostBotLearning(actorMemberId ? { actorMemberId } : undefined)}
              hitSlop={4}
              style={[
                styles.iconActionBtnPlain,
                styles.learningHeaderBtn,
                alertSummary.evolutionCount > 0
                  ? { backgroundColor: withColorAlpha(theme.colors.accent, 0.14) }
                  : null,
              ]}
            >
              <Icon
                name="Sparkles"
                size={13}
                color={
                  alertSummary.evolutionCount > 0
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted
                }
              />
              {alertSummary.evolutionCount > 0 ? (
                <View
                  testID="bot-dock-open-learning-badge"
                  style={[
                    styles.learningHeaderBadge,
                    {
                      backgroundColor: theme.colors.statusDanger,
                      borderColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Text style={[styles.learningHeaderBadgeText, { color: dangerFg }]}>
                    {alertSummary.evolutionCount > 9 ? "9+" : alertSummary.evolutionCount}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          ) : null}
          {capableHosts.length > 0 ? (
            <Pressable
              testID="bot-dock-open-tasks-btn"
              accessibilityRole="button"
              accessibilityLabel={t("bots.openAllTasksAction")}
              onPress={() =>
                openHostBotTasks({
                  hostId: primaryCapableHost?.hostId ?? capableHosts[0]?.hostId,
                  ...(actorMemberId ? { actorMemberId } : {}),
                })
              }
              hitSlop={4}
              style={styles.iconActionBtnPlain}
            >
              <Icon name="ListChecks" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
          {capableHosts.length > 0 ? (
            <Pressable
              testID="bot-dock-open-graph-btn"
              accessibilityRole="button"
              accessibilityLabel={t("bots.openGraphAction")}
              onPress={() =>
                openHostBotGraph({
                  hostId: primaryCapableHost?.hostId ?? capableHosts[0]?.hostId,
                  tab: "topology",
                  ...(actorMemberId ? { actorMemberId } : {}),
                })
              }
              hitSlop={4}
              style={styles.iconActionBtnPlain}
            >
              <Icon name="GitMerge" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
          {!selectedPrimaryBot && actorMemberId && primaryCapableHost ? (
            <Pressable
              testID="bot-dock-create-primary-btn"
              disabled={promotingPrimary}
              accessibilityRole="button"
              accessibilityLabel={t("bots.createPrimaryAction")}
              onPress={() => void handleCreatePrimaryBot()}
              hitSlop={4}
              style={[styles.iconActionBtnPlain, { opacity: promotingPrimary ? 0.5 : 1 }]}
            >
              <Icon name="Sparkles" size={14} color={theme.colors.accent} />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.dockMenuA11y")}
            onPress={() => setDockMenuOpen(true)}
            hitSlop={4}
            style={styles.iconActionBtnPlain}
          >
            <Icon name="MoreHorizontal" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.collapseDock")}
            onPress={() => updateSidebarPreferences({ botDockCollapsed: true })}
            hitSlop={4}
            style={styles.iconActionBtnPlain}
          >
            <Icon name="ChevronUp" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      <View testID="bot-dock-tiles-row" style={[styles.tilesRow, { gap: tileGap }]}>
        {visibleExpandedBots.map((item) => {
          const dockKey = makeBotDockKey(item.hostId, item.bot.id);
          const statusMeta = resolveBotDockStatusMeta(item, t, theme);
          const isActive = activeBot?.hostId === item.hostId && activeBot?.botId === item.bot.id;
          return (
            <BotDockTile
              key={dockKey}
              item={item}
              dockKey={dockKey}
              tileWidth={tileWidth}
              isPinned={pinnedSet.has(dockKey)}
              isPrimary={selectedPrimaryDockKey === dockKey}
              isActive={isActive}
              isMultiHost={isMultiHost}
              dragEnabled={
                Platform.OS === "web" && !isCompactOrTouch && selectedPrimaryDockKey !== dockKey
              }
              showMoreButton={!isCompactOrTouch}
              theme={theme}
              statusMeta={statusMeta}
              actionsA11yLabel={t("bots.tileActionsA11y", { name: item.bot.name })}
              onPress={() => openBot(item)}
              onOpenMenu={() => setMenuTarget(item)}
              onDrop={handleDropBot}
            />
          );
        })}

        {expandedOverflowCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.openInboxA11y")}
            onPress={() => setInboxOpen(true)}
            style={({ pressed }) => [
              styles.ghostTileWrap,
              {
                width: tileWidth,
                borderColor: theme.colors.border,
              },
              pressed ? styles.pressedDim : null,
            ]}
          >
            <View style={[styles.ghostTileIconBox, { backgroundColor: theme.colors.surface1 }]}>
              <Text style={[styles.ghostCountText, { color: theme.colors.foreground }]}>
                {t("bots.inboxOverflowMore", { count: expandedOverflowCount })}
              </Text>
            </View>
            <Text
              numberOfLines={1}
              style={[styles.botTileName, { color: theme.colors.foregroundMuted }]}
            >
              {t("bots.inboxOverflowSubLabel")}
            </Text>
            <Text style={[styles.botTileStatus, { color: theme.colors.foregroundMuted }]}> </Text>
          </Pressable>
        ) : null}

        {showInlineNewTile ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.newBotTitle")}
            onPress={() => openCreateWizard("custom")}
            style={({ pressed }) => [
              styles.ghostTileWrap,
              {
                width: tileWidth,
                borderColor: theme.colors.border,
              },
              pressed ? styles.pressedDim : null,
            ]}
          >
            <View style={[styles.ghostTileIconBox, { backgroundColor: theme.colors.surface1 }]}>
              <Icon name="Plus" size={14} color={theme.colors.foregroundMuted} />
            </View>
            <Text
              numberOfLines={1}
              style={[styles.botTileName, { color: theme.colors.foregroundMuted }]}
            >
              {t("bots.newAction")}
            </Text>
            <Text style={[styles.botTileStatus, { color: theme.colors.foregroundMuted }]}> </Text>
          </Pressable>
        ) : null}
      </View>

      {renderBackgroundBotsGroup()}

      {renderModals()}
    </View>
  );
}

const styles = StyleSheet.create({
  dockContainer: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    gap: 8,
  },
  emptyBarRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  emptyChipsContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingRight: 4,
  },
  starterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
  },
  starterPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  collapsedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  compactTitleBtn: {
    paddingVertical: 2,
    flexShrink: 0,
  },
  horizontalScroll: {
    flex: 1,
    minWidth: 0,
  },
  compactChipsRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    overflow: "hidden",
  },
  compactChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    maxWidth: 136,
    flexShrink: 1,
  },
  compactChipLabel: {
    fontSize: 11,
    fontWeight: "500",
    flexShrink: 1,
  },
  compactStatusPill: {
    minWidth: 16,
    height: 16,
    paddingHorizontal: 4,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  compactStatusPillText: {
    fontSize: 10,
    fontWeight: "700",
    lineHeight: 12,
  },
  compactStatusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  dockHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
  },
  dockHeaderLeft: {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  dockHeaderTitle: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.2,
  },
  dockHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingRight: 2,
    flexShrink: 0,
  },
  alertPillsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    flexShrink: 0,
  },
  alertPill: {
    flexDirection: "row",
    gap: 2,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  alertPillText: {
    fontSize: 10,
    fontWeight: "600",
    lineHeight: 13,
  },
  scopeChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
    flexShrink: 0,
  },
  scopeChipText: {
    fontSize: 10,
    fontWeight: "600",
    lineHeight: 13,
  },
  overflowPillBtn: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  overflowPillText: {
    fontSize: 11,
    fontWeight: "600",
  },
  iconActionBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  iconActionBtnPlain: {
    width: 22,
    height: 22,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  learningHeaderBtn: {
    position: "relative",
    overflow: "visible",
  },
  learningHeaderBadge: {
    position: "absolute",
    top: -3,
    right: -4,
    minWidth: 14,
    height: 14,
    paddingHorizontal: 3,
    borderRadius: 7,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  learningHeaderBadgeText: {
    fontSize: 10,
    fontWeight: "700",
    lineHeight: 11,
  },
  tilesRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "stretch",
  },
  botTileWrap: {
    position: "relative",
    height: 80,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 1,
    paddingTop: 6,
    paddingBottom: 8,
    alignItems: "center",
  },
  tileDragging: {
    opacity: 0.45,
  },
  dropIndicator: {
    position: "absolute",
    top: 6,
    bottom: 6,
    width: 2,
    borderRadius: 1,
  },
  dropIndicatorLeft: {
    left: -3,
  },
  dropIndicatorRight: {
    right: -3,
  },
  botTileMain: {
    width: "100%",
    alignItems: "center",
    gap: 2,
  },
  activeIndicatorBar: {
    position: "absolute",
    bottom: 4,
    width: 20,
    height: 2,
    borderRadius: 1,
    alignSelf: "center",
  },
  tileMoreBtn: {
    position: "absolute",
    top: 2,
    right: 2,
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  ghostTileWrap: {
    height: 80,
    borderRadius: 10,
    borderWidth: 1,
    borderStyle: "dashed",
    paddingHorizontal: 1,
    paddingTop: 6,
    paddingBottom: 8,
    alignItems: "center",
    gap: 2,
  },
  ghostTileIconBox: {
    width: 32,
    height: 32,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  ghostCountText: {
    fontSize: 11,
    fontWeight: "700",
    lineHeight: 14,
  },
  botTileNameRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
  },
  primaryNameBadge: {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  botTileName: {
    width: "100%",
    fontSize: 10,
    fontWeight: "600",
    lineHeight: 13,
    textAlign: "center",
  },
  botTileNameShrink: {
    width: "auto",
    flexShrink: 1,
  },
  botTileStatus: {
    width: "100%",
    fontSize: 10,
    fontWeight: "500",
    lineHeight: 13,
    textAlign: "center",
  },
  pressedDim: {
    opacity: 0.7,
  },
  menuList: {
    gap: 8,
  },
  menuSectionLabel: {
    fontSize: 11,
    fontWeight: "600",
    marginTop: 2,
  },
  dockFilterRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  dockFilterOptionBtn: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 8,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  menuQuickThreadsBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 6,
  },
  menuQuickThreadsTitle: {
    fontSize: 11,
    fontWeight: "600",
  },
  menuQuickThreadsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
  },
  menuQuickThreadChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    maxWidth: 140,
    paddingHorizontal: 7,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  quickThreadDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  menuQuickThreadText: {
    fontSize: 11,
    fontWeight: "500",
    flexShrink: 1,
  },
  menuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  menuLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  confirmRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 12,
  },
  confirmBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  backgroundGroupWrap: {
    borderTopWidth: 1,
    paddingTop: 6,
    gap: 6,
  },
  backgroundGroupHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 2,
  },
  backgroundGroupTitle: {
    fontSize: 10,
    fontWeight: "600",
  },
  backgroundList: {
    gap: 4,
  },
  backgroundRow: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 8,
    borderWidth: 1,
    paddingLeft: 6,
    paddingRight: 2,
    paddingVertical: 4,
    gap: 4,
  },
  backgroundRowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  backgroundRowName: {
    flex: 1,
    minWidth: 0,
    fontSize: 11,
    fontWeight: "500",
  },
  backgroundStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  backgroundBadge: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    flexShrink: 0,
  },
  backgroundBadgeText: {
    fontSize: 10,
    fontWeight: "600",
    lineHeight: 13,
  },
  backgroundRowMoreBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
});
