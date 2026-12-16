import { createElement, type ReactNode } from "react";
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
            maxWidth: 420,
            maxHeight: "85%",
            borderRadius: 12,
            borderWidth: 1,
            borderColor: "#323846",
            backgroundColor: "#1c202b",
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
                borderBottomColor: "#323846",
              }}
            >
              {icon ?? null}
              <Text style={{ flex: 1, color: "#e7e9ef", fontSize: 14, fontWeight: "600" }}>
                {title}
              </Text>
              {onOpenChange ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onOpenChange(false)}
                  style={{ padding: 4 }}
                >
                  <Icon name="X" size={14} color="#9aa4b2" />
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
      <RNScrollView style={style as never} contentContainerStyle={contentContainerStyle as never}>
        {children}
      </RNScrollView>
    );
  }
  return <View style={[style as never, contentContainerStyle as never]}>{children}</View>;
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
  color = "#94a3b8",
  backgroundColor = "rgba(148,163,184,0.14)",
}: {
  label: string;
  color?: string;
  backgroundColor?: string;
}) {
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 999,
        backgroundColor,
      }}
    >
      <Text style={{ color, fontSize: 11, fontWeight: "600" }}>{label}</Text>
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
        backgroundColor: active ? "#2d323b" : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        onPress={onPress}
        style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        {icon ? <Icon icon={icon} size={15} color="#a5acb9" /> : null}
        {label ? <Text style={{ color: "#e7e9ef", fontSize: 13 }}>{label}</Text> : null}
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
        borderColor: "#353b45",
        backgroundColor: "#23262d",
      }}
    >
      <Text style={{ color: "#e7e9ef", fontSize: 13 }}>{current}</Text>
    </Pressable>
  );
}

export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ gap: 10 }}>
      <Text style={{ color: "#a5acb9", fontSize: 12, fontWeight: "600" }}>{title}</Text>
      {children}
    </View>
  );
}

export function SettingsCard({ children }: { children: ReactNode }) {
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: "#353b45",
        borderRadius: 10,
        backgroundColor: "#23262d",
      }}
    >
      {children}
    </View>
  );
}

export function SettingsRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children?: ReactNode;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 14 }}>
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={{ color: "#e7e9ef", fontSize: 14 }}>{label}</Text>
        {hint ? <Text style={{ color: "#a5acb9", fontSize: 12 }}>{hint}</Text> : null}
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
  return (
    <SettingsRow label={label} hint={hint}>
      <Pressable
        onPress={onPress}
        style={{
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          backgroundColor: "#2d323b",
        }}
      >
        <Text style={{ color: "#e7e9ef", fontSize: 13 }}>{actionLabel ?? label}</Text>
      </Pressable>
    </SettingsRow>
  );
}

export function Loading({ label }: { label?: string; size?: "small" | "large" | number }) {
  return (
    <View style={{ padding: 12, justifyContent: "center", alignItems: "center" }}>
      <Text style={{ color: "#a5acb9", fontSize: 12 }}>{label ?? "Loading..."}</Text>
    </View>
  );
}

export function AgentChat({ agentId }: { agentId: string; composer?: unknown }) {
  return (
    <View style={{ flex: 1, padding: 16, justifyContent: "center", alignItems: "center" }}>
      <Text style={{ color: "#a5acb9", fontSize: 13 }}>Preview AgentChat ({agentId})</Text>
    </View>
  );
}
