import React, { memo, useMemo } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { getNavHistoryEntryLabel, type NavHistoryEntry } from "./sidebar-history.js";
import { useTeamCollabTranslation } from "./messages.js";
import { getHistoryShortcutLabels } from "./web.js";

function getWebNoOutlineStyle(): ViewStyle | undefined {
  return Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
}

function formatEntryDisplayLabel(
  entry: NavHistoryEntry | null,
  archivedSuffix: string,
): string | null {
  const base = getNavHistoryEntryLabel(entry);
  if (!base) return null;
  if (entry?.kind === "bot-thread" && entry.archived) {
    return `${base}${archivedSuffix}`;
  }
  return base;
}

export interface NavHistoryControlsProps {
  canGoBack: boolean;
  canGoForward: boolean;
  backEntry: NavHistoryEntry | null;
  forwardEntry: NavHistoryEntry | null;
  theme: PluginTheme;
  compact?: boolean;
  showSourcePill?: boolean;
  useBracketShortcuts?: boolean;
  testIDPrefix?: string;
  onBack(): void;
  onForward(): void;
}

export const NavHistoryControls = memo(function NavHistoryControls({
  canGoBack,
  canGoForward,
  backEntry,
  forwardEntry,
  theme,
  compact = false,
  showSourcePill = false,
  useBracketShortcuts = true,
  testIDPrefix = "nav-history",
  onBack,
  onForward,
}: NavHistoryControlsProps) {
  const { t } = useTeamCollabTranslation();
  const isWeb = Platform.OS === "web";
  const webNoOutlineStyle = isWeb ? getWebNoOutlineStyle() : undefined;

  const shortcutLabels = useMemo(
    () => getHistoryShortcutLabels(useBracketShortcuts),
    [useBracketShortcuts],
  );

  const archivedSuffix = t("sidebarView.navArchivedSuffix");
  const backTargetLabel = useMemo(
    () => formatEntryDisplayLabel(backEntry, archivedSuffix),
    [backEntry, archivedSuffix],
  );
  const forwardTargetLabel = useMemo(
    () => formatEntryDisplayLabel(forwardEntry, archivedSuffix),
    [forwardEntry, archivedSuffix],
  );

  const backLabel = useMemo(() => {
    if (backTargetLabel) {
      return shortcutLabels
        ? t("sidebarView.navBackTo", { target: backTargetLabel, shortcut: shortcutLabels.back })
        : t("sidebarView.navBackToPlain", { target: backTargetLabel });
    }
    return shortcutLabels
      ? t("sidebarView.navBack", { shortcut: shortcutLabels.back })
      : t("sidebarView.navBackPlain");
  }, [backTargetLabel, shortcutLabels, t]);

  const forwardLabel = useMemo(() => {
    if (forwardTargetLabel) {
      return shortcutLabels
        ? t("sidebarView.navForwardTo", {
            target: forwardTargetLabel,
            shortcut: shortcutLabels.forward,
          })
        : t("sidebarView.navForwardToPlain", { target: forwardTargetLabel });
    }
    return shortcutLabels
      ? t("sidebarView.navForward", { shortcut: shortcutLabels.forward })
      : t("sidebarView.navForwardPlain");
  }, [forwardTargetLabel, shortcutLabels, t]);

  if (compact && !canGoBack && !canGoForward) {
    return null;
  }

  return (
    <View testID={`${testIDPrefix}-controls`} style={styles.root}>
      <Pressable
        testID={`${testIDPrefix}-back-btn`}
        accessibilityRole="button"
        accessibilityLabel={backLabel}
        accessibilityState={{ disabled: !canGoBack }}
        disabled={!canGoBack}
        hitSlop={4}
        onPress={onBack}
        style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => {
          let opacity = 1;
          if (!canGoBack) opacity = 0.4;
          else if (pressed) opacity = 0.72;
          return [
            compact ? styles.iconBtnCompact : styles.iconBtn,
            webNoOutlineStyle,
            {
              backgroundColor: hovered && canGoBack ? theme.colors.surface2 : theme.colors.surface0,
              borderColor: theme.colors.border,
              opacity,
            },
          ];
        }}
        {...(isWeb ? ({ title: backLabel } as Record<string, string>) : {})}
      >
        <Icon
          name="ArrowLeft"
          size={13}
          color={canGoBack ? theme.colors.foreground : theme.colors.foregroundMuted}
        />
      </Pressable>

      {!compact || canGoForward ? (
        <Pressable
          testID={`${testIDPrefix}-forward-btn`}
          accessibilityRole="button"
          accessibilityLabel={forwardLabel}
          accessibilityState={{ disabled: !canGoForward }}
          disabled={!canGoForward}
          hitSlop={4}
          onPress={onForward}
          style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => {
            let opacity = 1;
            if (!canGoForward) opacity = 0.4;
            else if (pressed) opacity = 0.72;
            return [
              compact ? styles.iconBtnCompact : styles.iconBtn,
              webNoOutlineStyle,
              {
                backgroundColor:
                  hovered && canGoForward ? theme.colors.surface2 : theme.colors.surface0,
                borderColor: theme.colors.border,
                opacity,
              },
            ];
          }}
          {...(isWeb ? ({ title: forwardLabel } as Record<string, string>) : {})}
        >
          <Icon
            name="ArrowRight"
            size={13}
            color={canGoForward ? theme.colors.foreground : theme.colors.foregroundMuted}
          />
        </Pressable>
      ) : null}

      {showSourcePill && !compact && canGoBack && backTargetLabel ? (
        <Pressable
          testID={`${testIDPrefix}-source-pill`}
          accessibilityRole="button"
          accessibilityLabel={backLabel}
          hitSlop={4}
          onPress={onBack}
          style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [
            styles.sourcePill,
            webNoOutlineStyle,
            {
              backgroundColor: hovered ? theme.colors.surface2 : theme.colors.surface0,
              borderColor: theme.colors.border,
              opacity: pressed ? 0.76 : 1,
            },
          ]}
          {...(isWeb ? ({ title: backLabel } as Record<string, string>) : {})}
        >
          <Icon name="CornerUpLeft" size={12} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={[styles.sourcePillText, { color: theme.colors.foregroundMuted }]}
          >
            {t("sidebarView.navReturnToSource", { target: backTargetLabel })}
          </Text>
        </Pressable>
      ) : null}
    </View>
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
  iconBtnCompact: {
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
});
