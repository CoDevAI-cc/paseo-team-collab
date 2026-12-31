import React, { memo } from "react";
import { Animated, Image, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type {
  BotAvatar as BotAvatarModel,
  BotAvatarPresetId,
  BotRuntimeStatus,
  BotScope,
} from "../shared/contracts.js";
import {
  isDarkSurface,
  resolveHostIdentityColor,
  resolveIdentityForeground,
  resolveIdentityTint,
} from "../shared/identity-palette.js";
import { pickReadableForeground } from "./appearance.js";
import { useReduceMotion, useSharedLoop } from "./motion.js";

export const BOT_PRESET_SVGS: Readonly<Record<BotAvatarPresetId, string>> = Object.freeze({
  conductor:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v3"/><circle cx="12" cy="2" r="1"/><rect x="5" y="6" width="14" height="12" rx="4"/><path d="M8.5 11.5h2M13.5 11.5h2"/><path d="M9 15c1 .9 2 1.2 3 1.2s2-.3 3-1.2"/><path d="M3 11v3M21 11v3"/></svg>',
  ops: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11a8 8 0 0 1 16 0"/><rect x="3" y="10" width="3" height="5" rx="1.5"/><rect x="18" y="10" width="3" height="5" rx="1.5"/><rect x="6" y="8" width="12" height="10" rx="3.5"/><path d="M9 12.5h6"/><path d="M10 15.5h4"/><path d="M12 3v3"/></svg>',
  messenger:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9l4-4 3 2 3-2 4 4"/><rect x="5" y="8" width="14" height="11" rx="4"/><circle cx="9.5" cy="13" r="1"/><circle cx="14.5" cy="13" r="1"/><path d="M10 16h4"/><path d="M19 6l2-2"/></svg>',
});

export interface BotAvatarProps {
  avatar: BotAvatarModel;
  avatarDataUri?: string | null;
  size?: number;
  status?: BotRuntimeStatus;
  scope?: BotScope;
  hostId?: string | null;
  showHostDot?: boolean;
  unreadCount?: number;
  unreadMessageCount?: number;
  needsInputCount?: number;
  blockedByCalleeCount?: number;
  evolutionCount?: number;
  pinned?: boolean;
  showBadges?: boolean;
  theme: PluginTheme;
  teamBadgeText?: string;
  personalBadgeText?: string;
}

export const BotAvatar = memo(function BotAvatar({
  avatar,
  avatarDataUri,
  size = 40,
  status = "idle",
  hostId,
  showHostDot = false,
  unreadCount = 0,
  unreadMessageCount,
  needsInputCount = 0,
  blockedByCalleeCount = 0,
  evolutionCount = 0,
  pinned = false,
  showBadges = true,
  theme,
}: BotAvatarProps) {
  const isDark = isDarkSurface(theme.colors.surface0);
  const reduceMotion = useReduceMotion();
  const pulse = useSharedLoop("bot-running", status === "running" && !reduceMotion, 1500);

  const colorName = avatar.color ?? "indigo";
  const fgColor = resolveIdentityForeground(colorName, isDark);
  const tintColor = resolveIdentityTint(colorName);

  const borderRadius = Math.round(size * 0.34);
  const iconSize = Math.round(size * 0.56);

  const ringColor = theme.colors.border;
  const borderWidth = StyleSheet.hairlineWidth;

  const hostDotColor = showHostDot && hostId ? resolveHostIdentityColor(hostId, isDark) : null;
  const animatedOpacity =
    status === "running" && !reduceMotion
      ? pulse.interpolate({
          inputRange: [0, 0.5, 1],
          outputRange: [0.55, 1, 0.55],
        })
      : 1;

  const renderGlyph = () => {
    if (avatar.kind === "image" && avatarDataUri) {
      return (
        <Image
          source={{ uri: avatarDataUri }}
          style={{
            width: size - 4,
            height: size - 4,
            borderRadius: Math.max(4, borderRadius - 2),
          }}
          resizeMode="cover"
        />
      );
    }
    if (avatar.kind === "emoji") {
      return (
        <Text
          style={{
            fontSize: Math.round(size * 0.48),
            lineHeight: Math.round(size * 0.58),
            color: fgColor,
          }}
        >
          {avatar.emoji}
        </Text>
      );
    }
    if (avatar.kind === "lucide") {
      return <Icon name={avatar.iconName} size={iconSize} color={fgColor} />;
    }
    const presetId: BotAvatarPresetId = avatar.kind === "preset" ? avatar.presetId : "conductor";
    return <Icon icon={{ svg: BOT_PRESET_SVGS[presetId] }} size={iconSize} color={fgColor} />;
  };

  const effectiveUnreadMessages = Math.max(
    0,
    unreadMessageCount !== undefined ? unreadMessageCount : unreadCount,
  );
  const effectiveEvolution = Math.max(0, evolutionCount);

  let statusPillText: string | null = null;
  let statusPillBg: string | null = null;
  let statusPillBorder: string = theme.colors.surface0;
  let statusPillTextColor: string = theme.colors.foreground;
  if (status === "waiting_permission") {
    statusPillText = "!";
    statusPillBg = theme.colors.statusWarning;
    statusPillTextColor = pickReadableForeground(statusPillBg);
  } else if (status === "needs_input" || (status === "running" && needsInputCount > 0)) {
    statusPillText = "?";
    statusPillBg = theme.colors.surface1;
    statusPillBorder = theme.colors.statusWarning;
    statusPillTextColor = theme.colors.statusWarning;
  } else if (status === "error") {
    statusPillText = "!";
    statusPillBg = theme.colors.statusDanger;
    statusPillTextColor = pickReadableForeground(statusPillBg);
  } else if (blockedByCalleeCount > 0) {
    statusPillText = blockedByCalleeCount > 9 ? "9+" : String(blockedByCalleeCount);
    statusPillBg = theme.colors.surface1;
    statusPillBorder = theme.colors.statusWarning;
    statusPillTextColor = theme.colors.statusWarning;
  } else if (effectiveUnreadMessages > 0 || (status === "unread" && effectiveEvolution === 0)) {
    const effectiveUnread = Math.max(1, effectiveUnreadMessages);
    statusPillText = effectiveUnread > 9 ? "9+" : String(effectiveUnread);
    statusPillBg = theme.colors.statusDanger;
    statusPillTextColor = pickReadableForeground(statusPillBg);
  } else if (effectiveEvolution > 0) {
    statusPillText = "✦";
    statusPillBg = theme.colors.surface1;
    statusPillBorder = theme.colors.accent;
    statusPillTextColor = theme.colors.accent;
  }
  const showRunningDot = status === "running" && !statusPillText;

  return (
    <View style={[styles.root, { width: size, height: size }]}>
      <Animated.View
        testID="bot-avatar-frame"
        style={[
          styles.avatarFrame,
          {
            width: size,
            height: size,
            borderRadius,
            backgroundColor: tintColor,
            borderColor: ringColor,
            borderWidth,
            opacity: status === "paused" ? 0.6 : animatedOpacity,
          },
        ]}
      >
        {renderGlyph()}
      </Animated.View>

      {showBadges && hostDotColor ? (
        <View
          testID="bot-avatar-host-dot"
          style={[
            styles.hostDot,
            {
              backgroundColor: hostDotColor,
              borderColor: theme.colors.surface0,
            },
          ]}
        />
      ) : null}

      {showBadges && pinned && !statusPillText && !showRunningDot ? (
        <View
          style={[
            styles.topRightBadge,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Pin" size={9} color={theme.colors.foregroundMuted} />
        </View>
      ) : null}

      {showBadges && showRunningDot ? (
        <View
          testID="bot-avatar-running-dot"
          style={[
            styles.runningDot,
            {
              backgroundColor: theme.colors.accent,
              borderColor: theme.colors.surface0,
            },
          ]}
        />
      ) : null}

      {showBadges && statusPillText && statusPillBg ? (
        <View
          style={[
            styles.topRightPill,
            {
              backgroundColor: statusPillBg,
              borderColor: statusPillBorder,
            },
          ]}
        >
          <Text style={[styles.topRightText, { color: statusPillTextColor }]}>
            {statusPillText}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  avatarFrame: {
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  hostDot: {
    position: "absolute",
    top: -2,
    left: -2,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  runningDot: {
    position: "absolute",
    top: -2,
    right: -2,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  topRightBadge: {
    position: "absolute",
    top: -3,
    right: -3,
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  topRightPill: {
    position: "absolute",
    top: -4,
    right: -4,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 4,
    borderRadius: 8,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  topRightText: {
    fontSize: 10,
    fontWeight: "700",
    lineHeight: 12,
  },
});
