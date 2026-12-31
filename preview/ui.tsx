import { Children, createElement, isValidElement, type ReactNode } from "react";
import { findSvgIconProblem } from "@getpaseo/plugin";
import {
  Modal as RNModal,
  Pressable,
  ScrollView as RNScrollView,
  Switch,
  Text,
  TextInput as RNTextInput,
  View,
} from "react-native";
import { getPreviewTheme } from "./host";
import { PREVIEW_LUCIDE_ICONS } from "./lucide-icons";

function kebab(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([a-zA-Z])([0-9]+)/g, "$1-$2")
    .toLowerCase();
}

export function Icon({
  name,
  icon,
  size = 14,
  color = "currentColor",
}: {
  name?: string;
  icon?: { svg?: string } | string;
  size?: number;
  color?: string;
}) {
  const rawSvg =
    icon && typeof icon === "object" && "svg" in icon && typeof icon.svg === "string"
      ? icon.svg
      : null;
  if (rawSvg && findSvgIconProblem(rawSvg) === null) {
    return createElement("span", {
      "aria-hidden": true,
      style: { display: "inline-flex", width: size, height: size, color, flexShrink: 0 },
      dangerouslySetInnerHTML: {
        __html: rawSvg.replace(/<svg\b/, `<svg width="${size}" height="${size}"`),
      },
    });
  }
  const iconName = typeof icon === "string" ? icon : (name ?? "");
  const shapes = PREVIEW_LUCIDE_ICONS[kebab(iconName)] ?? [
    ["circle", { cx: "12", cy: "12", r: "3" }],
  ];
  return createElement(
    "svg",
    {
      "aria-hidden": true,
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: color,
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      style: { flexShrink: 0, display: "block" },
    },
    ...shapes.map(([tag, attrs], i) => createElement(tag, { key: i, ...attrs })),
  );
}

export const ScrollView = RNScrollView;
export const TextInput = RNTextInput;

function PreviewModalRoot({
  title,
  icon,
  open,
  visible,
  onOpenChange,
  children,
}: {
  title?: string;
  icon?: ReactNode;
  open?: boolean;
  visible?: boolean;
  onOpenChange?(next: boolean): void;
  children?: ReactNode;
}) {
  const isVisible = open ?? visible ?? false;
  if (!isVisible) return null;
  const hasModalContent = Children.toArray(children).some(
    (child) => isValidElement(child) && child.type === PreviewModalContent,
  );
  if (!hasModalContent) {
    console.error(
      "[PreviewModal] Modal children must be wrapped in <Modal.Content> to match Paseo host dialog rendering.",
    );
  }
  const theme = getPreviewTheme();
  return (
    <RNModal
      visible={isVisible}
      transparent
      animationType="fade"
      onRequestClose={() => onOpenChange?.(false)}
    >
      <View
        style={{
          flex: 1,
          backgroundColor: "rgba(0,0,0,0.55)",
          justifyContent: "center",
          alignItems: "center",
          padding: 20,
        }}
      >
        <View
          style={{
            width: "100%",
            maxWidth: 560,
            maxHeight: "85%",
            borderRadius: 12,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            overflow: "hidden",
          }}
        >
          {title ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 16,
                paddingVertical: 12,
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
              }}
            >
              {icon ?? null}
              <Text
                style={{ flex: 1, color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}
              >
                {title}
              </Text>
              {onOpenChange ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Close"
                  hitSlop={4}
                  onPress={() => onOpenChange(false)}
                  style={{
                    minWidth: 36,
                    minHeight: 36,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 6,
                  }}
                >
                  <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {children}
        </View>
      </View>
    </RNModal>
  );
}

function PreviewModalContent({
  children,
  style,
  contentContainerStyle,
  scrollable = true,
}: {
  children?: ReactNode;
  style?: unknown;
  contentContainerStyle?: unknown;
  scrollable?: boolean;
}) {
  if (scrollable) {
    return (
      <RNScrollView
        style={style as never}
        contentContainerStyle={[{ padding: 16, gap: 12 }, contentContainerStyle as never]}
      >
        {children}
      </RNScrollView>
    );
  }
  return (
    <View style={[{ flexShrink: 1, minHeight: 0 }, style as never, contentContainerStyle as never]}>
      {children}
    </View>
  );
}

export const Modal = Object.assign(PreviewModalRoot, {
  Content: PreviewModalContent,
});

const PREVIEW_TOAST = Object.freeze({
  show: () => {},
  success: () => {},
  error: () => {},
  info: () => {},
});

export function useToast() {
  return PREVIEW_TOAST;
}

export async function copyText(text: string): Promise<void> {
  const nav = Reflect.get(globalThis, "navigator") as
    | { clipboard?: { writeText?: (value: string) => Promise<void> } }
    | undefined;
  if (nav?.clipboard?.writeText) {
    await nav.clipboard.writeText(text).catch(() => {});
  }
}

export function WorkspaceRowBadge({
  label,
  color,
  backgroundColor,
}: {
  label: string;
  color?: string;
  backgroundColor?: string;
}) {
  const theme = getPreviewTheme();
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 999,
        backgroundColor: backgroundColor ?? theme.colors.surface2,
      }}
    >
      <Text
        style={{ color: color ?? theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}
      >
        {label}
      </Text>
    </View>
  );
}

export function SidebarRow({
  id,
  icon,
  label,
  onPress,
  active,
  trailing,
}: {
  id?: string;
  icon?: { svg?: string } | string;
  label?: string;
  onPress(): void;
  active?: boolean;
  trailing?: ReactNode;
}) {
  const theme = getPreviewTheme();
  return (
    <View
      testID={id}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: active ? theme.colors.surface2 : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        onPress={onPress}
        style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        {icon ? <Icon icon={icon} size={15} color={theme.colors.foregroundMuted} /> : null}
        {label ? (
          <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{label}</Text>
        ) : null}
      </Pressable>
      {trailing ?? null}
    </View>
  );
}

export function Select({
  value,
  options,
  onValueChange,
}: {
  value: string;
  options: Array<{ value: string; label: string }>;
  onValueChange: (val: string) => void;
}) {
  const theme = getPreviewTheme();
  const current = options.find((o) => o.value === value)?.label ?? value;
  return (
    <Pressable
      onPress={() => {
        const idx = options.findIndex((o) => o.value === value);
        const next = options[(idx + 1) % Math.max(1, options.length)];
        if (next) onValueChange(next.value);
      }}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        maxWidth: "100%",
        flexShrink: 1,
      }}
    >
      <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13 }}>
        {current}
      </Text>
    </Pressable>
  );
}

export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  const theme = getPreviewTheme();
  return (
    <View style={{ gap: 10 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
        {title}
      </Text>
      {children}
    </View>
  );
}

export function SettingsCard({ children }: { children: ReactNode }) {
  const theme = getPreviewTheme();
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
      }}
    >
      {children}
    </View>
  );
}

export function SettingsRow({
  label,
  hint,
  error,
  testID,
  children,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  testID?: string;
  children?: ReactNode;
}) {
  const theme = getPreviewTheme();
  return (
    <View
      testID={testID}
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: 12,
        padding: 14,
      }}
    >
      <View style={{ flex: 1, flexBasis: 120, minWidth: 0, gap: 3 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{label}</Text>
        {hint ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{hint}</Text>
        ) : null}
        {error ? (
          <Text
            testID={testID ? `${testID}-error` : undefined}
            style={{ color: theme.colors.statusDanger, fontSize: 12 }}
          >
            {error}
          </Text>
        ) : null}
      </View>
      {children}
    </View>
  );
}

export function SettingsSwitch({
  label,
  hint,
  value,
  onValueChange,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onValueChange: (val: boolean) => void;
}) {
  return (
    <SettingsRow label={label} hint={hint}>
      <Switch value={value} onValueChange={onValueChange} />
    </SettingsRow>
  );
}

export function SettingsSelect({
  label,
  hint,
  value,
  options,
  onValueChange,
}: {
  label: string;
  hint?: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onValueChange: (val: string) => void;
}) {
  return (
    <SettingsRow label={label} hint={hint}>
      <Select value={value} options={options} onValueChange={onValueChange} />
    </SettingsRow>
  );
}

export function SettingsAction({
  label,
  hint,
  actionLabel,
  onPress,
}: {
  label: string;
  hint?: string;
  actionLabel?: string;
  onPress: () => void;
}) {
  const theme = getPreviewTheme();
  return (
    <SettingsRow label={label} hint={hint}>
      <Pressable
        onPress={onPress}
        style={{
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          maxWidth: "100%",
          flexShrink: 1,
        }}
      >
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13 }}>
          {actionLabel ?? label}
        </Text>
      </Pressable>
    </SettingsRow>
  );
}

export function Loading({ label }: { label?: string; size?: "small" | "large" | number }) {
  const theme = getPreviewTheme();
  return (
    <View style={{ padding: 12, justifyContent: "center", alignItems: "center" }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {label ?? "Loading..."}
      </Text>
    </View>
  );
}

export function AgentChat({ agentId }: { agentId: string; composer?: unknown }) {
  const theme = getPreviewTheme();
  const c = {
    surface1: theme.colors.surface1,
    surface2: theme.colors.surface2,
    border: theme.colors.border,
    fg: theme.colors.foreground,
    muted: theme.colors.foregroundMuted,
    accent: theme.colors.accent,
    success: theme.colors.statusSuccess,
    warning: theme.colors.statusWarning,
  };

  const toolCalls = [
    {
      badge: "FTS5 Memory",
      badgeColor: c.accent,
      title: 'bot_memory_search("release runbook")',
      detail: "2 matches · memory/topics/release-runbook.md · knowledge/release-policy.md",
      status: "0.1s",
      statusColor: c.muted,
    },
    {
      badge: "Delegate -> @ops",
      badgeColor: c.warning,
      title: 'team_bot_delegate(botId="ops-sentry", intent="task")',
      detail: "CI green (63/63 suites). acme/billing-api PR #142 awaiting @bob merge.",
      status: "Done · 3.8s",
      statusColor: c.success,
    },
    {
      badge: "Delegate -> @cto",
      badgeColor: c.accent,
      title: 'team_bot_delegate(botId="cto-architect", intent="review_plan")',
      detail: "Schema backward-compatible; rollback path verified. Ready once #142 merges.",
      status: "VERDICT: APPROVE",
      statusColor: c.success,
    },
  ];

  return (
    <RNScrollView
      testID="preview-agent-chat"
      style={{ flex: 1 }}
      contentContainerStyle={{ padding: 16, gap: 12 }}
      accessibilityLabel={`Preview AgentChat (${agentId})`}
    >
      <View
        style={{
          alignSelf: "flex-end",
          maxWidth: "82%",
          borderRadius: 10,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface2,
          paddingHorizontal: 12,
          paddingVertical: 10,
          gap: 4,
        }}
      >
        <Text style={{ color: c.accent, fontSize: 11, fontWeight: "700" }}>
          [from @alice] · 2m ago
        </Text>
        <Text style={{ color: c.fg, fontSize: 13, lineHeight: 19 }}>
          @ops @cto Verify acme/storefront v2.4.0 release readiness and check if billing-api handoff
          has any blockers.
        </Text>
      </View>

      <View
        style={{
          borderRadius: 10,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          padding: 12,
          gap: 8,
        }}
      >
        <View
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
        >
          <Text style={{ color: c.fg, fontSize: 12, fontWeight: "700" }}>
            Release Conductor · Multi-Bot Orchestration
          </Text>
          <Text style={{ color: c.muted, fontSize: 11 }}>{agentId}</Text>
        </View>

        {toolCalls.map((call) => (
          <View
            key={call.title}
            style={{
              borderRadius: 8,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface2,
              paddingHorizontal: 10,
              paddingVertical: 8,
              gap: 3,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text style={{ color: call.badgeColor, fontSize: 11, fontWeight: "700" }}>
                {call.badge}
              </Text>
              <Text style={{ color: call.statusColor, fontSize: 10, fontWeight: "700" }}>
                {call.status}
              </Text>
            </View>
            <Text style={{ color: c.fg, fontSize: 11, fontWeight: "600" }}>{call.title}</Text>
            <Text style={{ color: c.muted, fontSize: 11 }}>{call.detail}</Text>
          </View>
        ))}

        <View style={{ paddingTop: 4, gap: 4 }}>
          <Text style={{ color: c.fg, fontSize: 13, fontWeight: "600" }}>
            Release v2.4.0 Status: 1 Blocker Remaining
          </Text>
          <Text style={{ color: c.fg, fontSize: 12, lineHeight: 18 }}>
            1. CI & packaging checks passed across mac-studio-01 and linux-runner-eu.{"\n"}
            2. Waiting on @bob to merge acme/billing-api PR #142 (approved by @cto).{"\n"}
            3. Ready to dispatch @team:release Feishu notice once #142 lands.
          </Text>
        </View>
      </View>
    </RNScrollView>
  );
}
