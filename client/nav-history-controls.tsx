import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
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
import { getHistoryShortcutLabels, subscribeNavHistoryShortcuts } from "./web.js";

function getWebNoOutlineStyle(): ViewStyle | undefined {
  return Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
}

type TranslateFn = ReturnType<typeof useTeamCollabTranslation>["t"];

export function formatNavHistoryEntryLabel(
  entry: NavHistoryEntry | null,
  t: TranslateFn,
  options?: { includeArchivedSuffix?: boolean },
): string | null {
  if (!entry) return null;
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
        base = getNavHistoryEntryLabel(entry);
    }
  } else {
    base = getNavHistoryEntryLabel(entry);
  }
  if (!base) return null;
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
  isWeb,
  webNoOutlineStyle,
  theme,
  onPress,
}: {
  testID: string;
  icon: string;
  label: string;
  disabled?: boolean;
  isWeb: boolean;
  webNoOutlineStyle: ViewStyle | undefined;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={4}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => {
        let opacity = 1;
        if (disabled) opacity = 0.4;
        else if (pressed) opacity = 0.72;
        return [
          styles.iconBtn,
          webNoOutlineStyle,
          {
            backgroundColor: hovered && !disabled ? theme.colors.surface2 : theme.colors.surface0,
            borderColor: theme.colors.border,
            opacity,
          },
        ];
      }}
      {...(isWeb ? ({ title: label } as Record<string, string>) : {})}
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
  isWeb,
  webNoOutlineStyle,
  theme,
  onPress,
}: {
  testID: string;
  label: string;
  text: string;
  isWeb: boolean;
  webNoOutlineStyle: ViewStyle | undefined;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.sourcePill,
        webNoOutlineStyle,
        {
          backgroundColor: hovered ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: theme.colors.border,
          opacity: pressed ? 0.76 : 1,
        },
      ]}
      {...(isWeb ? ({ title: label } as Record<string, string>) : {})}
    >
      <Icon name="CornerUpLeft" size={12} color={theme.colors.foregroundMuted} />
      <Text
        numberOfLines={1}
        style={[styles.sourcePillText, { color: theme.colors.foregroundMuted }]}
      >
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
  archivedTag?: string | null;
  currentTag: string;
  webNoOutlineStyle: ViewStyle | undefined;
  theme: PluginTheme;
  onSelect(index: number): void;
}) {
  const [hovered, setHovered] = useState(false);

  let bg = "transparent";
  if (isCurrent) bg = theme.colors.surface2;
  else if (hovered && !disabled) bg = theme.colors.surface1;

  const hasMetaRow = Boolean(entry.hostId || archivedTag);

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
            {entry.hostId ? (
              <Text
                numberOfLines={1}
                style={[styles.menuRowMeta, { color: theme.colors.foregroundMuted }]}
              >
                {entry.hostId}
              </Text>
            ) : null}
            {archivedTag ? (
              <View
                testID={`nav-history-archived-badge-${entryIndex}`}
                style={[
                  styles.menuArchivedBadge,
                  {
                    backgroundColor: isCurrent ? theme.colors.surface1 : theme.colors.surface0,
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
        <Text style={[styles.menuCurrentBadge, { color: theme.colors.foregroundMuted }]}>
          {currentTag}
        </Text>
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
  isEntryAvailable?: (entry: NavHistoryEntry) => boolean;
  theme: PluginTheme;
  compact?: boolean;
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
  isEntryAvailable,
  theme,
  compact = false,
  showSourcePill = false,
  showHistoryMenu = false,
  useBracketShortcuts = true,
  testIDPrefix = "nav-history",
  onBack,
  onForward,
  onGoTo,
}: NavHistoryControlsProps) {
  const { t } = useTeamCollabTranslation();
  const isWeb = Platform.OS === "web";
  const webNoOutlineStyle = isWeb ? getWebNoOutlineStyle() : undefined;
  const [menuOpen, setMenuOpen] = useState(false);

  const shortcutLabels = useMemo(
    () => getHistoryShortcutLabels(useBracketShortcuts),
    [useBracketShortcuts],
  );

  const backTargetLabel = useMemo(() => formatNavHistoryEntryLabel(backEntry, t), [backEntry, t]);
  const forwardTargetLabel = useMemo(
    () => formatNavHistoryEntryLabel(forwardEntry, t),
    [forwardEntry, t],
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

  if (compact && !canGoBack && !canGoForward) {
    return null;
  }

  return (
    <View testID={`${testIDPrefix}-controls`} style={styles.root}>
      <NavHistoryIconButton
        testID={`${testIDPrefix}-back-btn`}
        icon="ArrowLeft"
        label={backLabel}
        disabled={!canGoBack}
        isWeb={isWeb}
        webNoOutlineStyle={webNoOutlineStyle}
        theme={theme}
        onPress={onBack}
      />

      {!compact || canGoForward ? (
        <NavHistoryIconButton
          testID={`${testIDPrefix}-forward-btn`}
          icon="ArrowRight"
          label={forwardLabel}
          disabled={!canGoForward}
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
          isWeb={isWeb}
          webNoOutlineStyle={webNoOutlineStyle}
          theme={theme}
          onPress={() => setMenuOpen(true)}
        />
      ) : null}

      {showSourcePill && !compact && canGoBack && backTargetLabel ? (
        <NavHistorySourcePill
          testID={`${testIDPrefix}-source-pill`}
          label={backLabel}
          text={t("sidebarView.navReturnToSource", { target: backTargetLabel })}
          isWeb={isWeb}
          webNoOutlineStyle={webNoOutlineStyle}
          theme={theme}
          onPress={onBack}
        />
      ) : null}

      {canShowMenu ? (
        <Modal open={menuOpen} onOpenChange={setMenuOpen} title={t("sidebarView.navHistoryTitle")}>
          <ScrollView style={styles.menuScroll} contentContainerStyle={styles.menuContent}>
            {orderedEntries.length === 0 ? (
              <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                {t("sidebarView.navHistoryEmpty")}
              </Text>
            ) : (
              orderedEntries.map(({ entry, idx }) => {
                const isCurrent = idx === currentIndex;
                const rowDisabled = Boolean(
                  !isCurrent && isEntryAvailable && !isEntryAvailable(entry),
                );
                const archivedTag =
                  entry.kind === "bot-thread" && entry.archived
                    ? t("sidebarView.navHistoryArchived")
                    : null;
                return (
                  <NavHistoryMenuRow
                    key={`${entry.key}:${idx}`}
                    entry={entry}
                    entryIndex={idx}
                    isCurrent={isCurrent}
                    disabled={rowDisabled}
                    label={
                      formatNavHistoryEntryLabel(entry, t, { includeArchivedSuffix: false }) ??
                      entry.key
                    }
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
            )}
          </ScrollView>
        </Modal>
      ) : null}
    </View>
  );
});

export interface BoundNavHistoryControlsProps {
  theme: PluginTheme;
  compact?: boolean;
  showSourcePill?: boolean;
  showHistoryMenu?: boolean;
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
  showSourcePill = true,
  showHistoryMenu = true,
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
      isEntryAvailable={effectiveIsAvailable}
      theme={theme}
      compact={compact}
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
    gap: 4,
    flexShrink: 0,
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
    maxWidth: 184,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: 1,
  },
  sourcePillText: {
    fontSize: 11,
    fontWeight: "500",
    flexShrink: 1,
  },
  menuScroll: {
    maxHeight: 360,
  },
  menuContent: {
    padding: 8,
    gap: 4,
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
