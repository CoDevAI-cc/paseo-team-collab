import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useHosts } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { isDarkSurface } from "../shared/identity-palette.js";
import {
  TEAM_BOT_GRAPH_SCREEN_ID,
  TEAM_BOT_LEARNING_SCREEN_ID,
  TEAM_BOT_TASKS_SCREEN_ID,
  TEAM_LINKS_SCREEN_ID,
  TEAM_USAGE_SCREEN_ID,
  useTeamCollabTranslation,
} from "./messages.js";
import { getNavHistoryEntryLabel, useNavHistory, type NavHistoryEntry } from "./sidebar-history.js";
import { isNavHistoryEntryDispatchable, navigateToNavHistoryEntry } from "./host-registry.js";
import {
  getHistoryShortcutLabels,
  setWebElementTitle,
  subscribeNavHistoryShortcuts,
  subscribeWebOverlayDismiss,
} from "./web.js";

const RAW_SERVER_ID_RE = /^srv_[A-Za-z0-9_-]+$/;
const RAW_INTERNAL_ID_RE =
  /^(?:(?:srv|thr|wks|ws|ag|bot|dsp|tsk|mem)_[A-Za-z0-9_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function getWebNoOutlineStyle(): ViewStyle | undefined {
  return Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
}

function getWebPopoverStyle(theme: PluginTheme): ViewStyle | undefined {
  if (Platform.OS !== "web") {
    return undefined;
  }
  const shadowColor = isDarkSurface(theme.colors.surface1)
    ? "rgba(0, 0, 0, 0.45)"
    : "rgba(15, 23, 42, 0.14)";
  return {
    maxWidth: "min(340px, calc(100vw - 24px))",
    boxShadow: `0 8px 24px ${shadowColor}`,
  } as unknown as ViewStyle;
}

export function isRawServerId(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  return RAW_SERVER_ID_RE.test(value.trim());
}

export function resolveNavHistoryHostLabel(
  entryHostId: string | undefined,
  options?: {
    currentHostId?: string | null;
    hostLabels?: ReadonlyMap<string, string> | null;
  },
): string | null {
  const cleanEntryHost = entryHostId?.trim();
  if (!cleanEntryHost) return null;
  const cleanCurrentHost = options?.currentHostId?.trim();
  if (cleanCurrentHost && cleanEntryHost === cleanCurrentHost) {
    return null;
  }
  const mapped = options?.hostLabels?.get(cleanEntryHost)?.trim();
  if (mapped && !isRawServerId(mapped)) {
    return mapped;
  }
  return null;
}

type TranslateFn = ReturnType<typeof useTeamCollabTranslation>["t"];

function getNavHistoryFallbackLabel(entry: NavHistoryEntry, t: TranslateFn): string {
  switch (entry.kind) {
    case "bot-thread":
      return t("sidebarView.navFallbackBotThread");
    case "agent":
      return t("sidebarView.navFallbackAgent");
    case "workspace":
      return t("sidebarView.navFallbackWorkspace");
    case "screen":
      return t("sidebarView.navFallbackScreen");
  }
}

function isBareNavHistoryId(value: string, entry: NavHistoryEntry): boolean {
  const clean = value.trim();
  if (!clean) return true;
  if (
    clean === entry.key ||
    (entry.agentId && clean === entry.agentId) ||
    (entry.threadId && clean === entry.threadId) ||
    (entry.workspaceId && clean === entry.workspaceId) ||
    (entry.screenId && clean === entry.screenId) ||
    (entry.botId && clean === entry.botId && !entry.botName)
  ) {
    return true;
  }
  return RAW_INTERNAL_ID_RE.test(clean);
}

export function formatNavHistoryEntryLabel(
  entry: NavHistoryEntry | null,
  t: TranslateFn,
  options?: {
    includeArchivedSuffix?: boolean;
    currentBotId?: string | null;
    currentHostId?: string | null;
  },
): string | null {
  if (!entry) return null;
  const omitBotPrefix = Boolean(
    entry.kind === "bot-thread" &&
    options?.currentBotId &&
    entry.botId &&
    entry.botId === options.currentBotId &&
    (!options.currentHostId || !entry.hostId || entry.hostId === options.currentHostId),
  );
  let base: string | null = null;
  if (entry.kind === "screen" && !entry.label?.trim() && !entry.title?.trim()) {
    switch (entry.screenId) {
      case TEAM_BOT_GRAPH_SCREEN_ID:
        base =
          entry.params?.tab === "task_flow"
            ? t("sidebarView.navScreenTaskFlow")
            : t("sidebarView.navScreenBotGraph");
        break;
      case TEAM_BOT_LEARNING_SCREEN_ID:
        base = t("sidebarView.navScreenBotLearning");
        break;
      case TEAM_BOT_TASKS_SCREEN_ID:
        base = t("sidebarView.navScreenBotTasks");
        break;
      case TEAM_USAGE_SCREEN_ID:
        base = t("sidebarView.navScreenUsage");
        break;
      case TEAM_LINKS_SCREEN_ID:
        base = t("sidebarView.navScreenLinks");
        break;
      default:
        base = getNavHistoryEntryLabel(entry, { omitBotPrefix });
    }
  } else if (
    entry.kind === "bot-thread" &&
    entry.title?.trim() &&
    isBareNavHistoryId(entry.title, entry) &&
    !entry.label?.trim()
  ) {
    base = entry.botName?.trim() || getNavHistoryFallbackLabel(entry, t);
  } else {
    base = getNavHistoryEntryLabel(entry, { omitBotPrefix });
  }
  if (!base || isBareNavHistoryId(base, entry)) {
    base = getNavHistoryFallbackLabel(entry, t);
  }
  if (options?.includeArchivedSuffix !== false && entry.kind === "bot-thread" && entry.archived) {
    return `${base}${t("sidebarView.navArchivedSuffix")}`;
  }
  return base;
}

function getEntryKindIcon(kind: NavHistoryEntry["kind"]): string {
  switch (kind) {
    case "bot-thread":
      return "Bot";
    case "agent":
      return "Terminal";
    case "workspace":
      return "GitBranch";
    case "screen":
      return "Layers";
  }
}

const NavHistoryIconButton = memo(function NavHistoryIconButton({
  testID,
  icon,
  label,
  disabled = false,
  active = false,
  expanded,
  grouped = false,
  isWeb,
  webNoOutlineStyle,
  theme,
  onPress,
}: {
  testID: string;
  icon: string;
  label: string;
  disabled?: boolean;
  active?: boolean;
  expanded?: boolean;
  grouped?: boolean;
  isWeb: boolean;
  webNoOutlineStyle: ViewStyle | undefined;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const buttonRef = useRef<unknown>(null);

  useEffect(() => {
    if (!isWeb) return;
    setWebElementTitle(buttonRef.current, label);
    return () => {
      setWebElementTitle(buttonRef.current, undefined);
    };
  }, [isWeb, label]);

  return (
    <Pressable
      ref={buttonRef as never}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={expanded !== undefined ? { disabled, expanded } : { disabled }}
      disabled={disabled}
      hitSlop={4}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => {
        let opacity = 1;
        if (disabled) opacity = 0.36;
        else if (pressed) opacity = 0.72;
        const highlighted = active || (hovered && !disabled);
        let bgColor = theme.colors.surface0;
        if (highlighted) bgColor = theme.colors.surface2;
        else if (grouped) bgColor = "transparent";
        return [
          grouped ? styles.groupedIconBtn : styles.iconBtn,
          webNoOutlineStyle,
          {
            backgroundColor: bgColor,
            borderColor: grouped ? "transparent" : theme.colors.border,
            opacity,
          },
        ];
      }}
    >
      <Icon
        name={icon}
        size={13}
        color={!disabled ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
    </Pressable>
  );
});

const NavHistorySourcePill = memo(function NavHistorySourcePill({
  testID,
  label,
  text,
  compact = false,
  isWeb,
  webNoOutlineStyle,
  theme,
  onPress,
}: {
  testID: string;
  label: string;
  text: string;
  compact?: boolean;
  isWeb: boolean;
  webNoOutlineStyle: ViewStyle | undefined;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const pillRef = useRef<unknown>(null);

  useEffect(() => {
    if (!isWeb) return;
    setWebElementTitle(pillRef.current, label);
    return () => {
      setWebElementTitle(pillRef.current, undefined);
    };
  }, [isWeb, label]);

  return (
    <Pressable
      ref={pillRef as never}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.sourcePill,
        compact ? styles.sourcePillCompact : undefined,
        webNoOutlineStyle,
        {
          backgroundColor: hovered ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: theme.colors.border,
          opacity: pressed ? 0.76 : 1,
        },
      ]}
    >
      <Icon
        name="CornerUpLeft"
        size={12}
        color={hovered ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
      <Text numberOfLines={1} style={[styles.sourcePillText, { color: theme.colors.foreground }]}>
        {text}
      </Text>
    </Pressable>
  );
});

const NavHistoryMenuRow = memo(function NavHistoryMenuRow({
  entry,
  entryIndex,
  isCurrent,
  disabled = false,
  label,
  hostLabel,
  archivedTag,
  currentTag,
  webNoOutlineStyle,
  theme,
  onSelect,
}: {
  entry: NavHistoryEntry;
  entryIndex: number;
  isCurrent: boolean;
  disabled?: boolean;
  label: string;
  hostLabel?: string | null;
  archivedTag?: string | null;
  currentTag: string;
  webNoOutlineStyle: ViewStyle | undefined;
  theme: PluginTheme;
  onSelect(index: number): void;
}) {
  const [hovered, setHovered] = useState(false);

  let bg = "transparent";
  if (isCurrent) bg = theme.colors.surface2;
  else if (hovered && !disabled) bg = theme.colors.surface2;

  const hasMetaRow = Boolean(hostLabel || archivedTag);

  return (
    <Pressable
      testID={`nav-history-item-${entryIndex}`}
      accessibilityRole="button"
      accessibilityState={{ selected: isCurrent, disabled }}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={() => onSelect(entryIndex)}
      style={({ pressed }) => {
        let opacity = 1;
        if (disabled) opacity = 0.45;
        else if (pressed) opacity = 0.78;
        return [
          styles.menuRow,
          webNoOutlineStyle,
          {
            backgroundColor: bg,
            borderColor: isCurrent ? theme.colors.border : "transparent",
            opacity,
          },
        ];
      }}
    >
      <Icon
        name={getEntryKindIcon(entry.kind)}
        size={13}
        color={isCurrent ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
      <View style={styles.menuRowBody}>
        <Text
          numberOfLines={1}
          style={[
            styles.menuRowLabel,
            {
              color: disabled ? theme.colors.foregroundMuted : theme.colors.foreground,
              fontWeight: isCurrent ? "600" : "400",
            },
          ]}
        >
          {label}
        </Text>
        {hasMetaRow ? (
          <View style={styles.menuRowMetaLine}>
            {hostLabel ? (
              <Text
                numberOfLines={1}
                testID={`nav-history-host-${entryIndex}`}
                style={[styles.menuRowMeta, { color: theme.colors.foregroundMuted }]}
              >
                {hostLabel}
              </Text>
            ) : null}
            {archivedTag ? (
              <View
                testID={`nav-history-archived-badge-${entryIndex}`}
                style={[
                  styles.menuArchivedBadge,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={[styles.menuArchivedBadgeText, { color: theme.colors.foregroundMuted }]}
                >
                  {archivedTag}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
      {isCurrent ? (
        <View
          testID={`nav-history-current-badge-${entryIndex}`}
          style={[
            styles.menuCurrentBadgePill,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text style={[styles.menuCurrentBadge, { color: theme.colors.foreground }]}>
            {currentTag}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
});

export interface NavHistoryControlsProps {
  canGoBack: boolean;
  canGoForward: boolean;
  backEntry: NavHistoryEntry | null;
  forwardEntry: NavHistoryEntry | null;
  entries?: readonly NavHistoryEntry[];
  currentIndex?: number;
  currentHostId?: string | null;
  currentHostLabel?: string | null;
  currentBotId?: string | null;
  hostLabels?: ReadonlyMap<string, string> | null;
  isEntryAvailable?: (entry: NavHistoryEntry) => boolean;
  theme: PluginTheme;
  compact?: boolean;
  hideBackButton?: boolean;
  compactSourcePill?: boolean;
  showSourcePill?: boolean;
  showHistoryMenu?: boolean;
  useBracketShortcuts?: boolean;
  testIDPrefix?: string;
  onBack(): void;
  onForward(): void;
  onGoTo?(index: number): void;
}

export const NavHistoryControls = memo(function NavHistoryControls({
  canGoBack,
  canGoForward,
  backEntry,
  forwardEntry,
  entries,
  currentIndex = -1,
  currentHostId,
  currentHostLabel,
  currentBotId,
  hostLabels,
  isEntryAvailable,
  theme,
  compact = false,
  hideBackButton = false,
  compactSourcePill = false,
  showSourcePill = false,
  showHistoryMenu = false,
  useBracketShortcuts = true,
  testIDPrefix = "nav-history",
  onBack,
  onForward,
  onGoTo,
}: NavHistoryControlsProps) {
  const { t } = useTeamCollabTranslation();
  const paseoHosts = useHosts();
  const isWeb = Platform.OS === "web";
  const webNoOutlineStyle = isWeb ? getWebNoOutlineStyle() : undefined;
  const webPopoverStyle = isWeb ? getWebPopoverStyle(theme) : undefined;
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<unknown>(null);
  const menuPanelRef = useRef<unknown>(null);

  const resolvedHostLabels = useMemo(() => {
    const map = new Map<string, string>();
    paseoHosts.forEach((h) => {
      const label = h.label?.trim();
      if (h.serverId && label && !isRawServerId(label)) {
        map.set(h.serverId, label);
      }
    });
    const cleanCurrentId = currentHostId?.trim();
    const cleanCurrentLabel = currentHostLabel?.trim();
    if (cleanCurrentId && cleanCurrentLabel && !isRawServerId(cleanCurrentLabel)) {
      map.set(cleanCurrentId, cleanCurrentLabel);
    }
    if (hostLabels) {
      hostLabels.forEach((value, key) => {
        const cleanVal = value?.trim();
        if (key && cleanVal && !isRawServerId(cleanVal)) {
          map.set(key, cleanVal);
        }
      });
    }
    return map;
  }, [currentHostId, currentHostLabel, hostLabels, paseoHosts]);

  const shortcutLabels = useMemo(
    () => getHistoryShortcutLabels(useBracketShortcuts),
    [useBracketShortcuts],
  );

  const backTargetLabel = useMemo(
    () => formatNavHistoryEntryLabel(backEntry, t, { currentBotId, currentHostId }),
    [backEntry, currentBotId, currentHostId, t],
  );
  const forwardTargetLabel = useMemo(
    () => formatNavHistoryEntryLabel(forwardEntry, t, { currentBotId, currentHostId }),
    [currentBotId, currentHostId, forwardEntry, t],
  );

  const backLabel = useMemo(() => {
    if (backTargetLabel && shortcutLabels) {
      return t("sidebarView.navBackTo", { target: backTargetLabel, shortcut: shortcutLabels.back });
    }
    if (backTargetLabel) {
      return t("sidebarView.navBackToPlain", { target: backTargetLabel });
    }
    if (shortcutLabels) {
      return t("sidebarView.navBack", { shortcut: shortcutLabels.back });
    }
    return t("sidebarView.navBackPlain");
  }, [backTargetLabel, shortcutLabels, t]);

  const forwardLabel = useMemo(() => {
    if (forwardTargetLabel && shortcutLabels) {
      return t("sidebarView.navForwardTo", {
        target: forwardTargetLabel,
        shortcut: shortcutLabels.forward,
      });
    }
    if (forwardTargetLabel) {
      return t("sidebarView.navForwardToPlain", { target: forwardTargetLabel });
    }
    if (shortcutLabels) {
      return t("sidebarView.navForward", { shortcut: shortcutLabels.forward });
    }
    return t("sidebarView.navForwardPlain");
  }, [forwardTargetLabel, shortcutLabels, t]);

  const canShowMenu = Boolean(
    showHistoryMenu && !compact && onGoTo && entries && entries.length > 1,
  );
  const orderedEntries = useMemo(() => {
    if (!canShowMenu || !entries) return [];
    return entries.map((entry, idx) => ({ entry, idx })).reverse();
  }, [canShowMenu, entries]);

  useEffect(() => {
    if (!menuOpen || !isWeb || !canShowMenu) {
      return;
    }
    return subscribeWebOverlayDismiss({
      getInsideNodes: () => [rootRef.current, menuPanelRef.current],
      onDismiss: () => setMenuOpen(false),
    });
  }, [canShowMenu, isWeb, menuOpen]);

  useEffect(() => {
    if (!canShowMenu && menuOpen) {
      setMenuOpen(false);
    }
  }, [canShowMenu, menuOpen]);

  const renderMenuRows = () =>
    orderedEntries.length === 0 ? (
      <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
        {t("sidebarView.navHistoryEmpty")}
      </Text>
    ) : (
      orderedEntries.map(({ entry, idx }) => {
        const isCurrent = idx === currentIndex;
        const rowDisabled = Boolean(!isCurrent && isEntryAvailable && !isEntryAvailable(entry));
        const archivedTag =
          entry.kind === "bot-thread" && entry.archived
            ? t("sidebarView.navHistoryArchived")
            : null;
        const hostLabel = resolveNavHistoryHostLabel(entry.hostId, {
          currentHostId,
          hostLabels: resolvedHostLabels,
        });
        return (
          <NavHistoryMenuRow
            key={`${entry.key}:${idx}`}
            entry={entry}
            entryIndex={idx}
            isCurrent={isCurrent}
            disabled={rowDisabled}
            label={
              formatNavHistoryEntryLabel(entry, t, {
                includeArchivedSuffix: false,
                currentBotId,
                currentHostId,
              }) ?? getNavHistoryFallbackLabel(entry, t)
            }
            hostLabel={hostLabel}
            archivedTag={archivedTag}
            currentTag={t("sidebarView.navHistoryCurrent")}
            webNoOutlineStyle={webNoOutlineStyle}
            theme={theme}
            onSelect={(targetIdx) => {
              setMenuOpen(false);
              onGoTo?.(targetIdx);
            }}
          />
        );
      })
    );

  if (compact && (hideBackButton || !canGoBack) && !canGoForward) {
    return null;
  }

  return (
    <View
      ref={rootRef as never}
      testID={`${testIDPrefix}-controls`}
      style={[styles.root, menuOpen && isWeb ? styles.rootElevated : undefined]}
    >
      <View
        style={[
          styles.navGroup,
          {
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
          },
        ]}
      >
        {!hideBackButton && (!compact || canGoBack) ? (
          <NavHistoryIconButton
            testID={`${testIDPrefix}-back-btn`}
            icon="ArrowLeft"
            label={backLabel}
            disabled={!canGoBack}
            grouped
            isWeb={isWeb}
            webNoOutlineStyle={webNoOutlineStyle}
            theme={theme}
            onPress={onBack}
          />
        ) : null}

        {!compact || canGoForward ? (
          <NavHistoryIconButton
            testID={`${testIDPrefix}-forward-btn`}
            icon="ArrowRight"
            label={forwardLabel}
            disabled={!canGoForward}
            grouped
            isWeb={isWeb}
            webNoOutlineStyle={webNoOutlineStyle}
            theme={theme}
            onPress={onForward}
          />
        ) : null}

        {canShowMenu ? (
          <NavHistoryIconButton
            testID={`${testIDPrefix}-menu-btn`}
            icon="Clock"
            label={t("sidebarView.navHistoryListLabel")}
            active={menuOpen}
            expanded={menuOpen}
            grouped
            isWeb={isWeb}
            webNoOutlineStyle={webNoOutlineStyle}
            theme={theme}
            onPress={() => setMenuOpen((prev) => !prev)}
          />
        ) : null}
      </View>

      {showSourcePill && !compact && canGoBack && backTargetLabel ? (
        <NavHistorySourcePill
          testID={`${testIDPrefix}-source-pill`}
          label={backLabel}
          text={
            compactSourcePill
              ? t("sidebarView.navReturnShort")
              : t("sidebarView.navReturnToSource", { target: backTargetLabel })
          }
          compact={compactSourcePill}
          isWeb={isWeb}
          webNoOutlineStyle={webNoOutlineStyle}
          theme={theme}
          onPress={onBack}
        />
      ) : null}

      {canShowMenu && menuOpen && isWeb ? (
        <View
          ref={menuPanelRef as never}
          testID={`${testIDPrefix}-menu-popover`}
          accessibilityRole="menu"
          style={[
            styles.menuPopover,
            webPopoverStyle,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View style={[styles.menuHeader, { borderBottomColor: theme.colors.border }]}>
            <Text style={[styles.menuHeaderTitle, { color: theme.colors.foregroundMuted }]}>
              {t("sidebarView.navHistoryTitle")}
            </Text>
          </View>
          <ScrollView style={styles.menuScroll} contentContainerStyle={styles.menuContent}>
            {renderMenuRows()}
          </ScrollView>
        </View>
      ) : null}

      {canShowMenu && !isWeb ? (
        <Modal open={menuOpen} onOpenChange={setMenuOpen} title={t("sidebarView.navHistoryTitle")}>
          <Modal.Content scrollable={false} style={styles.nativeModalContent}>
            <ScrollView style={styles.menuScroll} contentContainerStyle={styles.menuContent}>
              {renderMenuRows()}
            </ScrollView>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
});

export interface BoundNavHistoryControlsProps {
  theme: PluginTheme;
  compact?: boolean;
  hideBackButton?: boolean;
  compactSourcePill?: boolean;
  showSourcePill?: boolean;
  showHistoryMenu?: boolean;
  currentHostId?: string | null;
  currentHostLabel?: string | null;
  currentBotId?: string | null;
  hostLabels?: ReadonlyMap<string, string> | null;
  testIDPrefix?: string;
  navigation?: {
    openWorkspace?(params: unknown): void;
    openAgent?(params: { agentId: string; serverId?: string }): void;
  } | null;
  openScreen?(target: { screenId: string; params?: Record<string, string> }): void;
  isAvailable?(entry: NavHistoryEntry): boolean;
  shortcutPriority?: number;
}

export const BoundNavHistoryControls = memo(function BoundNavHistoryControls({
  theme,
  compact = false,
  hideBackButton = false,
  compactSourcePill = false,
  showSourcePill = true,
  showHistoryMenu = true,
  currentHostId,
  currentHostLabel,
  currentBotId,
  hostLabels,
  testIDPrefix = "nav-history",
  navigation,
  openScreen,
  isAvailable,
  shortcutPriority = 15,
}: BoundNavHistoryControlsProps) {
  const effectiveIsAvailable = useCallback(
    (entry: NavHistoryEntry) => {
      if (!isNavHistoryEntryDispatchable(entry, { navigation, openScreen })) {
        return false;
      }
      return isAvailable ? isAvailable(entry) : true;
    },
    [isAvailable, navigation, openScreen],
  );

  const navHistory = useNavHistory({ isAvailable: effectiveIsAvailable });

  const applyEntry = useCallback(
    (entry: NavHistoryEntry | null) => {
      if (!entry) return;
      navigateToNavHistoryEntry(entry, {
        navigation,
        openScreen,
      });
    },
    [navigation, openScreen],
  );

  const handleBack = useCallback(() => {
    applyEntry(navHistory.back());
  }, [applyEntry, navHistory]);

  const handleForward = useCallback(() => {
    applyEntry(navHistory.forward());
  }, [applyEntry, navHistory]);

  const handleGoTo = useCallback(
    (targetIndex: number) => {
      applyEntry(navHistory.goTo(targetIndex));
    },
    [applyEntry, navHistory],
  );

  const latestRef = useRef({ back: handleBack, forward: handleForward });
  latestRef.current = { back: handleBack, forward: handleForward };

  useEffect(() => {
    return subscribeNavHistoryShortcuts({
      useBracketShortcuts: true,
      priority: shortcutPriority,
      onNavigateHistory: (dir) => {
        if (dir < 0) latestRef.current.back();
        else latestRef.current.forward();
      },
    });
  }, [shortcutPriority]);

  return (
    <NavHistoryControls
      canGoBack={navHistory.canGoBack}
      canGoForward={navHistory.canGoForward}
      backEntry={navHistory.peekBack}
      forwardEntry={navHistory.peekForward}
      entries={navHistory.snapshot.entries}
      currentIndex={navHistory.snapshot.index}
      currentHostId={currentHostId}
      currentHostLabel={currentHostLabel}
      currentBotId={currentBotId}
      hostLabels={hostLabels}
      isEntryAvailable={effectiveIsAvailable}
      theme={theme}
      compact={compact}
      hideBackButton={hideBackButton}
      compactSourcePill={compactSourcePill}
      showSourcePill={showSourcePill}
      showHistoryMenu={showHistoryMenu}
      useBracketShortcuts
      testIDPrefix={testIDPrefix}
      onBack={handleBack}
      onForward={handleForward}
      onGoTo={handleGoTo}
    />
  );
});

const styles = StyleSheet.create({
  root: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
    position: "relative",
  },
  rootElevated: {
    zIndex: 40,
  },
  navGroup: {
    flexDirection: "row",
    alignItems: "center",
    height: 28,
    padding: 1,
    gap: 2,
    borderRadius: 7,
    borderWidth: 1,
  },
  groupedIconBtn: {
    width: 24,
    height: 24,
    borderRadius: 5,
    borderWidth: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  iconBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  sourcePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 28,
    maxWidth: 160,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: 1,
    flexShrink: 1,
  },
  sourcePillCompact: {
    maxWidth: 96,
  },
  sourcePillText: {
    fontSize: 11,
    fontWeight: "500",
    flexShrink: 1,
  },
  menuPopover: {
    position: "absolute",
    top: 48,
    left: 0,
    width: 320,
    borderRadius: 10,
    borderWidth: 1,
    zIndex: 50,
    overflow: "hidden",
  },
  menuHeader: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  menuHeaderTitle: {
    fontSize: 11,
    fontWeight: "500",
  },
  nativeModalContent: {
    padding: 0,
  },
  menuScroll: {
    maxHeight: 360,
  },
  menuContent: {
    padding: 4,
    gap: 2,
  },
  menuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 36,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
  },
  menuRowBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  menuRowLabel: {
    fontSize: 12,
  },
  menuRowMetaLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  menuRowMeta: {
    fontSize: 10,
    flexShrink: 1,
  },
  menuArchivedBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    borderWidth: 1,
    flexShrink: 0,
  },
  menuArchivedBadgeText: {
    fontSize: 10,
    fontWeight: "400",
  },
  menuCurrentBadgePill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    flexShrink: 0,
  },
  menuCurrentBadge: {
    fontSize: 10,
    fontWeight: "500",
  },
  emptyText: {
    fontSize: 12,
    padding: 12,
    textAlign: "center",
  },
});
