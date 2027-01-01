import React, { memo, useMemo, useState } from "react";
import {
  Animated,
  Easing,
  Pressable,
  StyleSheet,
  Text,
  View,
  type PressableProps,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { CacheWarmthEntry, CacheWarmthState } from "../shared/contracts.js";
import {
  isDarkSurface,
  resolveMergedStatusColor,
  resolveWorkspaceLabelColors,
  type IdentityColorName,
} from "../shared/identity-palette.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import { useReduceMotion, useSharedLoop } from "./motion.js";

export type DateRangePreset = "today" | "7d" | "30d" | "90d" | "all";

export function monoFontFamily(platform: PluginHostProps["layout"]["platform"]): string {
  if (platform === "ios") return "Menlo";
  if (platform === "android") return "monospace";
  return "ui-monospace, SFMono-Regular, Menlo, monospace";
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return `${m >= 10 ? m.toFixed(1) : m.toFixed(2)}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1)}k`;
  }
  return String(Math.round(value));
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0.00";
  if (value < 0.01) return `<$0.01`;
  if (value >= 100) {
    return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return `$${value.toFixed(2)}`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function formatCountdownMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0s";
  }
  const totalSec = Math.ceil(ms / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export interface CacheWarmthDisplayState {
  state: CacheWarmthState;
  remainingMs: number;
  countdownText: string;
  estimated: boolean;
  compacted: boolean;
}

export function computeCacheWarmthDisplay(
  entry: CacheWarmthEntry,
  nowMs: number,
): CacheWarmthDisplayState {
  if (entry.compacted || entry.state === "cold") {
    return {
      state: "cold",
      remainingMs: 0,
      countdownText: "0s",
      estimated: entry.estimated,
      compacted: entry.compacted,
    };
  }
  const expiresMs = Date.parse(entry.expiresAt);
  if (!Number.isFinite(expiresMs)) {
    return {
      state: "cold",
      remainingMs: 0,
      countdownText: "0s",
      estimated: entry.estimated,
      compacted: entry.compacted,
    };
  }
  const remainingMs = Math.max(0, expiresMs - nowMs);
  if (remainingMs <= 0) {
    return {
      state: "cold",
      remainingMs: 0,
      countdownText: "0s",
      estimated: entry.estimated,
      compacted: false,
    };
  }
  const warnThresholdMs = entry.ttlMs > 5 * 60_000 ? 5 * 60_000 : 60_000;
  const state: CacheWarmthState = remainingMs <= warnThresholdMs ? "expiring" : "warm";
  return {
    state,
    remainingMs,
    countdownText: formatCountdownMs(remainingMs),
    estimated: entry.estimated,
    compacted: false,
  };
}

export function formatShortTimestamp(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const mins = String(d.getMinutes()).padStart(2, "0");
  return `${month}-${day} ${hours}:${mins}`;
}

function toYmdLocal(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface ResolvedDateRangeWindow {
  fromDate?: string;
  toDate?: string;
  fromTimestamp?: string;
  toTimestamp?: string;
  utcOffsetMinutes?: number;
}

export function resolveDayTimestampWindow(
  ymd: string,
  referenceNow: Date = new Date(),
): ResolvedDateRangeWindow {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  const utcOffsetMinutes = -referenceNow.getTimezoneOffset();
  if (!match) {
    return { fromDate: ymd, toDate: ymd, utcOffsetMinutes };
  }
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const start = new Date(year, month, day, 0, 0, 0, 0);
  const end = new Date(year, month, day, 23, 59, 59, 999);
  return {
    fromDate: ymd,
    toDate: ymd,
    fromTimestamp: start.toISOString(),
    toTimestamp: end.toISOString(),
    utcOffsetMinutes,
  };
}

export function resolveHourTimestampWindow(
  hour: number,
  referenceNow: Date = new Date(),
): ResolvedDateRangeWindow {
  const safeHour = Math.max(0, Math.min(23, Math.trunc(hour)));
  const ymd = toYmdLocal(referenceNow);
  const start = new Date(
    referenceNow.getFullYear(),
    referenceNow.getMonth(),
    referenceNow.getDate(),
    safeHour,
    0,
    0,
    0,
  );
  const end = new Date(
    referenceNow.getFullYear(),
    referenceNow.getMonth(),
    referenceNow.getDate(),
    safeHour,
    59,
    59,
    999,
  );
  return {
    fromDate: ymd,
    toDate: ymd,
    fromTimestamp: start.toISOString(),
    toTimestamp: end.toISOString(),
    utcOffsetMinutes: -referenceNow.getTimezoneOffset(),
  };
}

export function resolveDateRangeFromPreset(
  preset: DateRangePreset,
  referenceNow: Date = new Date(),
): ResolvedDateRangeWindow {
  const utcOffsetMinutes = -referenceNow.getTimezoneOffset();
  if (preset === "all") {
    return { utcOffsetMinutes };
  }
  const toDate = toYmdLocal(referenceNow);
  if (preset === "today") {
    return resolveDayTimestampWindow(toDate, referenceNow);
  }
  let daysBack = 89;
  if (preset === "7d") {
    daysBack = 6;
  } else if (preset === "30d") {
    daysBack = 29;
  }
  const start = new Date(
    referenceNow.getFullYear(),
    referenceNow.getMonth(),
    referenceNow.getDate() - daysBack,
  );
  return {
    fromDate: toYmdLocal(start),
    toDate,
    utcOffsetMinutes,
  };
}

export type ActionButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";

export interface ActionButtonProps {
  testID?: string;
  label?: string;
  accessibilityLabel?: string;
  icon?: string;
  variant?: ActionButtonVariant;
  compactSize?: boolean;
  disabled?: boolean;
  hitSlop?: PressableProps["hitSlop"];
  theme: PluginTheme;
  compactLayout: boolean;
  onPress(): void;
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
}

export const ActionButton = memo(function ActionButton({
  testID,
  label,
  accessibilityLabel,
  icon,
  variant = "secondary",
  compactSize = false,
  disabled = false,
  hitSlop,
  theme,
  compactLayout,
  onPress,
  style,
  textStyle,
}: ActionButtonProps) {
  const [hovered, setHovered] = useState(false);

  let minHeight = 32;
  if (compactLayout) {
    minHeight = compactSize ? 36 : 44;
  } else if (compactSize) {
    minHeight = 28;
  }

  const palette = useMemo(() => {
    switch (variant) {
      case "primary":
        return {
          bg: theme.colors.accent,
          hoverBg: theme.colors.accent,
          border: theme.colors.accent,
          fg: pickReadableForeground(theme.colors.accent, theme.colors.accentForeground),
          hasBorder: true,
        };
      case "danger":
        return {
          bg: theme.colors.statusDanger,
          hoverBg: theme.colors.statusDanger,
          border: theme.colors.statusDanger,
          fg: pickReadableForeground(theme.colors.statusDanger),
          hasBorder: true,
        };
      case "outline":
        return {
          bg: "transparent",
          hoverBg: theme.colors.surface2,
          border: theme.colors.border,
          fg: theme.colors.foreground,
          hasBorder: true,
        };
      case "ghost":
        return {
          bg: "transparent",
          hoverBg: theme.colors.surface2,
          border: "transparent",
          fg: theme.colors.foregroundMuted,
          hasBorder: false,
        };
      case "secondary":
      default:
        return {
          bg: theme.colors.surface2,
          hoverBg: theme.colors.surface1,
          border: theme.colors.border,
          fg: theme.colors.foreground,
          hasBorder: true,
        };
    }
  }, [theme.colors, variant]);

  const iconOnly = Boolean(icon && !label);
  let horizontalPad = 16;
  if (iconOnly) {
    horizontalPad = 0;
  } else if (compactSize) {
    horizontalPad = 12;
  }

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label ?? icon ?? "Action"}
      disabled={disabled}
      hitSlop={hitSlop}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        uiStyles.buttonBase,
        {
          minHeight,
          minWidth: iconOnly ? minHeight : undefined,
          paddingHorizontal: horizontalPad,
          backgroundColor: hovered && !disabled ? palette.hoverBg : palette.bg,
          borderColor: palette.border,
          borderWidth: palette.hasBorder ? 1 : 0,
        },
        disabled && uiStyles.disabled,
        pressed && !disabled && uiStyles.pressed,
        style,
      ]}
    >
      {icon ? (
        <Icon
          name={icon}
          size={compactSize ? 14 : 16}
          color={variant === "ghost" && hovered && !disabled ? theme.colors.foreground : palette.fg}
        />
      ) : null}
      {label ? (
        <Text
          numberOfLines={1}
          style={[
            uiStyles.buttonLabel,
            {
              fontSize: compactSize ? 12 : 13,
              color:
                variant === "ghost" && hovered && !disabled ? theme.colors.foreground : palette.fg,
            },
            textStyle,
          ]}
        >
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
});

export interface SegmentedOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
  readonly badge?: number;
  readonly badgeTone?: "default" | "warning";
}

export interface SegmentedTabsProps<Value extends string> {
  options: readonly SegmentedOption<Value>[];
  value: Value;
  onChange(next: Value): void;
  theme: PluginTheme;
  compactLayout: boolean;
  disabled?: boolean;
  stretch?: boolean;
  testID?: string;
  itemTestIdPrefix?: string;
}

export function SegmentedTabs<Value extends string>({
  options,
  value,
  onChange,
  theme,
  compactLayout,
  disabled = false,
  stretch = false,
  testID,
  itemTestIdPrefix,
}: SegmentedTabsProps<Value>) {
  const minHeight = compactLayout ? 34 : 28;
  return (
    <View
      testID={testID}
      style={[
        uiStyles.segmentTrack,
        stretch && uiStyles.segmentTrackStretch,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          opacity: disabled ? 0.6 : 1,
        },
      ]}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const hasBadge = typeof opt.badge === "number" && opt.badge > 0;
        const a11yLabel = hasBadge ? `${opt.label} (${opt.badge})` : opt.label;
        return (
          <Pressable
            key={opt.value}
            testID={itemTestIdPrefix ? `${itemTestIdPrefix}-${opt.value}` : undefined}
            accessibilityRole="button"
            accessibilityLabel={a11yLabel}
            accessibilityState={{ selected: active, disabled }}
            disabled={disabled}
            onPress={() => {
              if (!disabled) {
                onChange(opt.value);
              }
            }}
            style={({ pressed }) => [
              uiStyles.segmentItem,
              compactLayout && !stretch && uiStyles.segmentItemCompact,
              stretch && uiStyles.segmentItemStretch,
              {
                minHeight,
                backgroundColor: active ? theme.colors.surface2 : "transparent",
                borderColor: active ? theme.colors.border : "transparent",
              },
              !disabled && pressed && uiStyles.pressed,
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                uiStyles.segmentLabel,
                compactLayout && !stretch && uiStyles.segmentLabelCompact,
                {
                  flexShrink: 1,
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontWeight: active ? "500" : "400",
                },
              ]}
            >
              {opt.label}
            </Text>
            {typeof opt.badge === "number" && opt.badge > 0 ? (
              <View
                style={{
                  borderRadius: 999,
                  paddingHorizontal: 4,
                  paddingVertical: 1,
                  backgroundColor:
                    opt.badgeTone === "warning"
                      ? withColorAlpha(theme.colors.statusWarning, active ? 0.2 : 0.14)
                      : theme.colors.surface2,
                }}
              >
                <Text
                  style={{
                    fontSize: 10,
                    fontWeight: "600",
                    fontVariant: ["tabular-nums"],
                    color:
                      opt.badgeTone === "warning"
                        ? theme.colors.statusWarning
                        : theme.colors.foregroundMuted,
                  }}
                >
                  {opt.badge}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export type DropdownTriggerTone = "default" | "accent" | "warning" | "danger";

export interface CompactDropdownTriggerProps {
  label: string;
  accessibilityLabel?: string;
  icon?: string;
  tone?: DropdownTriggerTone;
  compactLayout: boolean;
  disabled?: boolean;
  testID?: string;
  theme: PluginTheme;
  onPress(): void;
  style?: StyleProp<ViewStyle>;
}

function resolveDropdownToneColors(
  tone: DropdownTriggerTone,
  colors: PluginTheme["colors"],
): { bg: string; border: string; fg: string; iconColor: string } {
  switch (tone) {
    case "accent":
      return {
        bg: colors.surface2,
        border: colors.accent,
        fg: colors.foreground,
        iconColor: colors.accent,
      };
    case "warning":
      return {
        bg: colors.surface2,
        border: colors.statusWarning,
        fg: colors.statusWarning,
        iconColor: colors.statusWarning,
      };
    case "danger":
      return {
        bg: colors.surface2,
        border: colors.statusDanger,
        fg: colors.statusDanger,
        iconColor: colors.statusDanger,
      };
    case "default":
    default:
      return {
        bg: colors.surface2,
        border: colors.border,
        fg: colors.foreground,
        iconColor: colors.foregroundMuted,
      };
  }
}

export const CompactDropdownTrigger = memo(function CompactDropdownTrigger({
  label,
  accessibilityLabel,
  icon,
  tone = "default",
  compactLayout,
  disabled = false,
  testID,
  theme,
  onPress,
  style,
}: CompactDropdownTriggerProps) {
  const [hovered, setHovered] = useState(false);
  const palette = useMemo(
    () => resolveDropdownToneColors(tone, theme.colors),
    [theme.colors, tone],
  );
  const minHeight = compactLayout ? 34 : 28;

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        uiStyles.dropdownTrigger,
        {
          minHeight,
          backgroundColor: hovered && !disabled ? theme.colors.surface1 : palette.bg,
          borderColor: palette.border,
        },
        disabled && uiStyles.disabled,
        pressed && !disabled && uiStyles.pressed,
        style,
      ]}
    >
      <View style={uiStyles.dropdownLeft}>
        {icon ? <Icon name={icon} size={13} color={palette.iconColor} /> : null}
        <Text numberOfLines={1} style={[uiStyles.dropdownLabel, { color: palette.fg }]}>
          {label}
        </Text>
      </View>
      <Icon name="ChevronDown" size={12} color={palette.iconColor} />
    </Pressable>
  );
});

export type RunElapsedParts =
  | { readonly kind: "under_minute" }
  | { readonly kind: "minutes"; readonly mins: number }
  | { readonly kind: "hours"; readonly hours: number }
  | { readonly kind: "hours_minutes"; readonly hours: number; readonly mins: number };

export function computeRunElapsedParts(
  startedAtMs: number | null | undefined,
  nowMs: number,
): RunElapsedParts | null {
  if (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs) || startedAtMs <= 0) {
    return null;
  }
  const elapsedMs = Math.max(0, nowMs - startedAtMs);
  if (elapsedMs < 60_000) {
    return { kind: "under_minute" };
  }
  const totalMins = Math.floor(elapsedMs / 60_000);
  if (totalMins < 60) {
    return { kind: "minutes", mins: totalMins };
  }
  const hours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (remMins === 0) {
    return { kind: "hours", hours };
  }
  return { kind: "hours_minutes", hours, mins: remMins };
}

export type StatusTone = "neutral" | "success" | "warning" | "danger" | "accent" | "merged";

export const StatusTag = memo(function StatusTag({
  label,
  icon,
  tone = "neutral",
  mono = false,
  platform,
  theme,
}: {
  label: string;
  icon?: string;
  tone?: StatusTone;
  mono?: boolean;
  platform: PluginHostProps["layout"]["platform"];
  theme: PluginTheme;
}) {
  const fgColor = useMemo(() => {
    switch (tone) {
      case "success":
        return theme.colors.statusSuccess;
      case "warning":
        return theme.colors.statusWarning;
      case "danger":
        return theme.colors.statusDanger;
      case "accent":
        return theme.colors.accent;
      case "merged":
        return resolveMergedStatusColor(isDarkSurface(theme.colors.surface0));
      case "neutral":
      default:
        return theme.colors.foregroundMuted;
    }
  }, [theme.colors, tone]);

  return (
    <View
      style={[
        uiStyles.tag,
        {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {icon ? <Icon name={icon} size={12} color={fgColor} /> : null}
      <Text
        numberOfLines={1}
        style={[
          uiStyles.tagText,
          {
            color: fgColor,
            fontFamily: mono ? monoFontFamily(platform) : undefined,
          },
        ]}
      >
        {label}
      </Text>
    </View>
  );
});

export const WorkspaceLabelPill = memo(function WorkspaceLabelPill({
  label,
  catalog,
  isDark,
  monoFont,
  theme,
}: {
  label: string;
  catalog?: ReadonlyMap<string, IdentityColorName> | null;
  isDark: boolean;
  monoFont?: string;
  theme: PluginTheme;
}) {
  const resolved = catalog ? resolveWorkspaceLabelColors(label, catalog, isDark) : null;
  const bg = resolved ? resolved.backgroundColor : theme.colors.surface2;
  const fg = resolved ? resolved.foreground : theme.colors.foregroundMuted;
  const border = resolved ? "transparent" : theme.colors.border;

  return (
    <View
      style={[
        uiStyles.inlinePill,
        {
          backgroundColor: bg,
          borderColor: border,
        },
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          uiStyles.inlinePillText,
          {
            color: fg,
            fontFamily: monoFont,
          },
        ]}
      >
        {label}
      </Text>
    </View>
  );
});

export const InteractiveLinkChip = memo(function InteractiveLinkChip({
  label,
  accessibilityLabel,
  icon,
  iconColor,
  trailingIcon,
  trailingIconColor,
  textColor,
  monoFont,
  compactTouch = false,
  theme,
  onPress,
}: {
  label: string;
  accessibilityLabel?: string;
  icon?: string;
  iconColor?: string;
  trailingIcon?: string;
  trailingIconColor?: string;
  textColor: string;
  monoFont?: string;
  compactTouch?: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={accessibilityLabel ?? label}
      hitSlop={4}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        uiStyles.inlinePill,
        {
          minHeight: compactTouch ? 24 : 20,
          backgroundColor: hovered ? theme.colors.surface1 : theme.colors.surface2,
          borderColor: hovered ? textColor : theme.colors.border,
        },
        pressed && uiStyles.pressed,
      ]}
    >
      {icon ? <Icon name={icon} size={10} color={iconColor ?? textColor} /> : null}
      <Text
        numberOfLines={1}
        style={[
          uiStyles.inlinePillText,
          {
            color: textColor,
            fontFamily: monoFont,
          },
        ]}
      >
        {label}
      </Text>
      {trailingIcon ? (
        <Icon name={trailingIcon} size={10} color={trailingIconColor ?? textColor} />
      ) : null}
    </Pressable>
  );
});

export interface StatusSpinnerProps {
  size?: number;
  color: string;
  trackColor?: string;
  accessibilityLabel?: string;
}

export const StatusSpinner = memo(function StatusSpinner({
  size = 11,
  color,
  trackColor,
  accessibilityLabel,
}: StatusSpinnerProps) {
  const reduceMotion = useReduceMotion();
  const rotation = useSharedLoop("status-spinner", !reduceMotion, 900, 0, Easing.linear);

  const spin = useMemo(
    () =>
      rotation.interpolate({
        inputRange: [0, 1],
        outputRange: ["0deg", "360deg"],
      }),
    [rotation],
  );

  const dynamicRingStyle: ViewStyle = {
    width: size,
    height: size,
    borderRadius: size / 2,
    borderColor: trackColor ?? "transparent",
    borderTopColor: color,
    borderRightColor: color,
  };

  if (reduceMotion) {
    return (
      <View
        accessibilityRole="progressbar"
        accessibilityLabel={accessibilityLabel}
        style={[uiStyles.statusSpinnerRing, dynamicRingStyle]}
      />
    );
  }

  return (
    <Animated.View
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      style={[uiStyles.statusSpinnerRing, dynamicRingStyle, { transform: [{ rotate: spin }] }]}
    />
  );
});

const uiStyles = StyleSheet.create({
  statusSpinnerRing: {
    borderWidth: 1.75,
    flexShrink: 0,
  },
  buttonBase: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    borderRadius: 999,
  },
  buttonLabel: {
    fontWeight: "500",
  },
  disabled: {
    opacity: 0.5,
  },
  pressed: {
    opacity: 0.78,
  },
  segmentTrack: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    maxWidth: "100%",
    padding: 2,
    borderRadius: 8,
    borderWidth: 1,
    gap: 2,
  },
  segmentTrackStretch: {
    width: "100%",
  },
  segmentItem: {
    flexDirection: "row",
    gap: 5,
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  segmentItemStretch: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 3,
    gap: 3,
  },
  segmentItemCompact: {
    paddingHorizontal: 7,
    gap: 3,
  },
  segmentLabel: {
    fontSize: 12,
  },
  segmentLabelCompact: {
    fontSize: 11,
  },
  dropdownTrigger: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 5,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    minWidth: 0,
    flexShrink: 1,
  },
  dropdownLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
    flexShrink: 1,
  },
  dropdownLabel: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  tag: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tagText: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  inlinePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inlinePillText: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
});
