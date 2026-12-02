import React, { memo, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { GROUP_COLORS, resolveGroupColorHex, type Appearance } from "../shared/appearance.js";
import type { Group, GroupColor, GroupIcon } from "../shared/groups.js";
import { useGroups, type GroupDraft } from "./groups.js";
import { messages } from "./messages.js";
import { ActionButton } from "./ui-primitives.js";

export function groupColorValue(color: GroupColor | null | undefined, theme: PluginTheme): string {
  return resolveGroupColorHex(color, theme.colors.foregroundMuted);
}

/** Curated Lucide icons offered in the project & group appearance picker. */
const LUCIDE_CHOICES = [
  "Folder",
  "FolderGit2",
  "FolderOpen",
  "FolderCode",
  "FolderKanban",
  "FolderTree",
  "FolderArchive",
  "FolderCog",
  "Folders",
  "FileCode",
  "BookOpen",
  "Briefcase",
  "Building2",
  "Code2",
  "Terminal",
  "Rocket",
  "Star",
  "Pin",
  "Flame",
  "Zap",
  "Bug",
  "Wrench",
  "FlaskConical",
  "Globe",
  "Server",
  "Database",
  "Cloud",
  "Smartphone",
  "Layers",
  "Package",
  "Shield",
  "Users",
  "CreditCard",
  "MessageSquare",
  "Bot",
  "Sparkles",
  "GitBranch",
] as const;

const COLOR_LABEL_KEYS = {
  none: "groupEditor.colorNone",
  gray: "groupEditor.colorGray",
  red: "groupEditor.colorRed",
  orange: "groupEditor.colorOrange",
  yellow: "groupEditor.colorYellow",
  green: "groupEditor.colorGreen",
  teal: "groupEditor.colorTeal",
  blue: "groupEditor.colorBlue",
  purple: "groupEditor.colorPurple",
  pink: "groupEditor.colorPink",
} as const;

/** Renders a custom group/project icon (Lucide in heading color, or emoji). */
export const GroupIconView = memo(function GroupIconView({
  icon,
  color,
  size,
}: {
  icon: GroupIcon | null;
  color: string;
  size: number;
}) {
  if (!icon) return null;
  if (icon.kind === "lucide") {
    return <Icon name={icon.name} color={color} size={size} />;
  }
  return <Text style={{ fontSize: size, lineHeight: size + 4 }}>{icon.value}</Text>;
});

/** Leading mark for group and project headings: icon, else color dot, else optional fallback icon. */
export const HeadingMark = memo(function HeadingMark({
  appearance,
  theme,
  fontSize,
  fallbackIcon,
}: {
  appearance: Appearance;
  theme: PluginTheme;
  fontSize: number;
  fallbackIcon?: string | null;
}) {
  const color = groupColorValue(appearance.color, theme);
  if (appearance.icon) {
    return <GroupIconView icon={appearance.icon} color={color} size={fontSize + 1} />;
  }
  if (appearance.color) {
    return <View style={[styles.colorDot, { backgroundColor: color }]} />;
  }
  if (fallbackIcon) {
    return <Icon name={fallbackIcon} color={theme.colors.foregroundMuted} size={fontSize} />;
  }
  return null;
});

/** Heading title color: custom color when set, else fallback. */
export function headingNameColor(
  appearance: Appearance,
  theme: PluginTheme,
  fallback: string,
): string {
  return appearance.color ? groupColorValue(appearance.color, theme) : fallback;
}

const EMPTY_DRAFT: GroupDraft = { name: "", color: null, icon: null };
const SWATCH = 24;
const ICON_CELL = 32;

function FieldLabel({ title, theme }: { title: string; theme: PluginTheme }) {
  return <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>{title}</Text>;
}

/** Shared modal menu item row (single Pressable, native-safe). */
export const ModalMenuItem = memo(function ModalMenuItem({
  label,
  icon,
  danger = false,
  disabled = false,
  trailing,
  onPress,
  theme,
}: {
  label: string;
  icon: string;
  danger?: boolean;
  disabled?: boolean;
  trailing?: ReactNode;
  onPress(): void;
  theme: PluginTheme;
}) {
  const [hovered, setHovered] = useState(false);
  const fg = danger ? theme.colors.statusDanger : theme.colors.foreground;
  const iconColor = danger ? theme.colors.statusDanger : theme.colors.foregroundMuted;

  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.menuItem,
        {
          backgroundColor:
            (hovered || pressed) && !disabled ? theme.colors.surface2 : "transparent",
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      <Icon name={icon} size={15} color={iconColor} />
      <Text numberOfLines={1} style={[styles.menuItemLabel, { color: fg }]}>
        {label}
      </Text>
      {trailing ?? null}
    </Pressable>
  );
});

/** Back button shown inside modal headers when drilling into sub-sheets. */
export const ModalBackButton = memo(function ModalBackButton({
  onPress,
  theme,
}: {
  onPress(): void;
  theme: PluginTheme;
}) {
  const { t } = useTranslation(messages);
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("groupEditor.backAction")}
      hitSlop={6}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.backBtn,
        {
          backgroundColor: hovered || pressed ? theme.colors.surface2 : "transparent",
        },
      ]}
    >
      <Icon name="ChevronLeft" size={16} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
});

/** Color swatches and Lucide/emoji icon picker shared by group and project editors. */
export const AppearanceFields = memo(function AppearanceFields({
  value,
  onChange,
  emoji,
  onEmojiChange,
  theme,
}: {
  value: Appearance;
  onChange(next: Appearance): void;
  emoji: string;
  onEmojiChange(text: string): void;
  theme: PluginTheme;
}) {
  const { t } = useTranslation(messages);
  const accent = groupColorValue(value.color, theme);

  return (
    <>
      <View>
        <FieldLabel title={t("groupEditor.colorField")} theme={theme} />
        <View style={styles.swatchWrap}>
          {[null, ...GROUP_COLORS].map((color) => {
            const selected = value.color === color;
            const key = color ?? "none";
            const activeRingColor = color
              ? groupColorValue(color, theme)
              : theme.colors.foregroundMuted;
            return (
              <Pressable
                key={key}
                accessibilityRole="radio"
                accessibilityLabel={t(COLOR_LABEL_KEYS[key])}
                accessibilityState={{ selected }}
                onPress={() => onChange({ ...value, color })}
                style={[
                  styles.swatchRing,
                  {
                    borderColor: selected ? activeRingColor : "transparent",
                  },
                ]}
              >
                <View
                  style={[
                    styles.swatchDot,
                    {
                      backgroundColor: color ? groupColorValue(color, theme) : "transparent",
                      borderWidth: color ? 0 : 1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  {color ? null : (
                    <Icon name="Ban" color={theme.colors.foregroundMuted} size={14} />
                  )}
                </View>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View>
        <FieldLabel title={t("groupEditor.iconField")} theme={theme} />
        <View style={styles.iconGrid}>
          {[null, ...LUCIDE_CHOICES].map((iconName) => {
            const selected = iconName
              ? value.icon?.kind === "lucide" && value.icon.name === iconName
              : !value.icon;
            const key = iconName ?? "none";
            const activeCellColor = iconName ? accent : theme.colors.foregroundMuted;
            return (
              <Pressable
                key={key}
                accessibilityRole="radio"
                accessibilityLabel={iconName ?? t("groupEditor.noIcon")}
                accessibilityState={{ selected }}
                onPress={() => {
                  onEmojiChange("");
                  onChange({
                    ...value,
                    icon: iconName ? { kind: "lucide", name: iconName } : null,
                  });
                }}
                style={({ pressed }) => [
                  styles.iconCell,
                  {
                    borderColor: selected ? activeCellColor : "transparent",
                    backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                  },
                ]}
              >
                <Icon
                  name={iconName ?? "Ban"}
                  color={iconName ? accent : theme.colors.foregroundMuted}
                  size={16}
                />
              </Pressable>
            );
          })}
        </View>
        <View style={styles.emojiRow}>
          <Text style={[styles.emojiLabel, { color: theme.colors.foregroundMuted }]}>
            {t("groupEditor.orEmoji")}
          </Text>
          <TextInput
            value={emoji}
            onChangeText={(text) => {
              onEmojiChange(text);
              const typed = text.trim();
              let nextIcon = value.icon;
              if (typed) {
                nextIcon = { kind: "emoji", value: typed };
              } else if (value.icon?.kind === "emoji") {
                nextIcon = null;
              }
              onChange({
                ...value,
                icon: nextIcon,
              });
            }}
            placeholder="🚀"
            placeholderTextColor={theme.colors.foregroundMuted}
            maxLength={16}
            accessibilityLabel={t("groupEditor.emojiPlaceholder")}
            style={[
              styles.emojiInput,
              {
                borderColor:
                  value.icon?.kind === "emoji" ? theme.colors.foreground : theme.colors.border,
                backgroundColor: theme.colors.surface1,
                color: theme.colors.foreground,
              },
            ]}
          />
        </View>
      </View>
    </>
  );
});

/** Create or edit a top-level group or 1-level subgroup. */
export const GroupEditorModal = memo(function GroupEditorModal({
  open,
  group,
  parentId = null,
  assignProjectKey = null,
  memberId,
  compactLayout,
  onClose,
  theme,
}: {
  open: boolean;
  group: Group | null;
  parentId?: string | null;
  assignProjectKey?: string | null;
  memberId?: string | null;
  compactLayout: boolean;
  onClose(): void;
  theme: PluginTheme;
}) {
  const { t } = useTranslation(messages);
  const { state, scopeMemberId, createGroup, updateGroup } = useGroups(memberId);
  const [draft, setDraft] = useState<GroupDraft>(EMPTY_DRAFT);
  const [emoji, setEmoji] = useState("");
  const [busy, setBusy] = useState(false);
  const nameImeComposingRef = useRef(false);
  const wasOpenRef = useRef(false);
  const lastTargetIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      lastTargetIdRef.current = null;
      return;
    }
    const targetId = group?.id ?? null;
    if (wasOpenRef.current && targetId === lastTargetIdRef.current) {
      return;
    }
    wasOpenRef.current = true;
    lastTargetIdRef.current = targetId;
    nameImeComposingRef.current = false;
    const initial = group
      ? { name: group.name, color: group.color, icon: group.icon }
      : EMPTY_DRAFT;
    setDraft(initial);
    setEmoji(initial.icon?.kind === "emoji" ? initial.icon.value : "");
    setBusy(false);
  }, [open, group]);

  const ready = state.status === "ready";
  const trimmedName = draft.name.trim();
  const canSave = ready && !busy && trimmedName.length > 0;

  const handleSave = async () => {
    if (!canSave) return;
    setBusy(true);
    const payload: GroupDraft = { ...draft, name: trimmedName };
    if (group) {
      const ok = await updateGroup(group.id, payload);
      setBusy(false);
      if (ok) onClose();
      return;
    }
    const created = await createGroup(payload, parentId, assignProjectKey);
    setBusy(false);
    if (created.ok) onClose();
  };

  let modalTitle = t("groupEditor.newGroupTitle");
  if (group) {
    modalTitle = group.parentId
      ? t("groupEditor.editSubgroupTitle")
      : t("groupEditor.editGroupTitle");
  } else if (parentId) {
    modalTitle = t("groupEditor.newSubgroupTitle");
  }

  return (
    <Modal
      title={modalTitle}
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={styles.modalContent}>
        <View
          style={[
            styles.scopeBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon
            name={scopeMemberId ? "User" : "Users"}
            size={13}
            color={theme.colors.foregroundMuted}
          />
          <Text style={[styles.scopeBannerText, { color: theme.colors.foregroundMuted }]}>
            {scopeMemberId
              ? t("groupEditor.scopePersonalHint", { id: scopeMemberId })
              : t("groupEditor.scopeGlobalHint")}
          </Text>
        </View>

        <View>
          <FieldLabel title={t("groupEditor.nameField")} theme={theme} />
          <TextInput
            value={draft.name}
            onChangeText={(text) => setDraft((prev) => ({ ...prev, name: text }))}
            onKeyPress={(e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
              const native = e.nativeEvent as TextInputKeyPressEventData & {
                isComposing?: boolean;
              };
              if (native.isComposing !== undefined) {
                nameImeComposingRef.current = native.isComposing;
              }
            }}
            onSubmitEditing={() => {
              if (!nameImeComposingRef.current) {
                void handleSave();
              }
            }}
            {...(Platform.OS === "web"
              ? ({
                  onCompositionStart: () => {
                    nameImeComposingRef.current = true;
                  },
                  onCompositionEnd: () => {
                    nameImeComposingRef.current = false;
                  },
                } as object)
              : {})}
            placeholder={t("groupEditor.namePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            maxLength={80}
            autoFocus
            accessibilityLabel={t("groupEditor.namePlaceholder")}
            style={[
              styles.nameInput,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                color: theme.colors.foreground,
              },
            ]}
          />
        </View>

        <AppearanceFields
          value={draft}
          onChange={(next) => setDraft((prev) => ({ ...prev, color: next.color, icon: next.icon }))}
          emoji={emoji}
          onEmojiChange={setEmoji}
          theme={theme}
        />

        {state.saveError ? (
          <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
            {state.saveError}
          </Text>
        ) : null}

        <View style={styles.footerRow}>
          <View style={styles.flexSpacer} />
          <ActionButton
            label={t("groupEditor.cancelAction")}
            variant="ghost"
            compactSize
            theme={theme}
            compactLayout={compactLayout}
            onPress={onClose}
          />
          <ActionButton
            label={group ? t("groupEditor.saveAction") : t("groupEditor.createAction")}
            variant="primary"
            compactSize
            disabled={!canSave}
            theme={theme}
            compactLayout={compactLayout}
            onPress={() => void handleSave()}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
});

/** Edit a project heading's color and icon (Lucide or emoji). */
export const AppearanceEditorModal = memo(function AppearanceEditorModal({
  open,
  title,
  value,
  ready,
  saveError,
  compactLayout,
  onSave,
  onClose,
  theme,
}: {
  open: boolean;
  title: string;
  value: Appearance;
  ready: boolean;
  saveError: string | null | undefined;
  compactLayout: boolean;
  onSave(next: Appearance): Promise<boolean>;
  onClose(): void;
  theme: PluginTheme;
}) {
  const { t } = useTranslation(messages);
  const [draft, setDraft] = useState<Appearance>(value);
  const [emoji, setEmoji] = useState("");
  const [busy, setBusy] = useState(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) {
      return;
    }
    wasOpenRef.current = true;
    setDraft(value);
    setEmoji(value.icon?.kind === "emoji" ? value.icon.value : "");
    setBusy(false);
  }, [open, value]);

  const canSave = ready && !busy;
  const handleSave = async () => {
    if (!canSave) return;
    setBusy(true);
    const ok = await onSave(draft);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Modal
      title={title}
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={styles.modalContent}>
        <AppearanceFields
          value={draft}
          onChange={setDraft}
          emoji={emoji}
          onEmojiChange={setEmoji}
          theme={theme}
        />

        {saveError ? (
          <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{saveError}</Text>
        ) : null}

        <View style={styles.footerRow}>
          <View style={styles.flexSpacer} />
          <ActionButton
            label={t("groupEditor.cancelAction")}
            variant="ghost"
            compactSize
            theme={theme}
            compactLayout={compactLayout}
            onPress={onClose}
          />
          <ActionButton
            label={t("groupEditor.saveAction")}
            variant="primary"
            compactSize
            disabled={!canSave}
            theme={theme}
            compactLayout={compactLayout}
            onPress={() => void handleSave()}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
});

const styles = StyleSheet.create({
  colorDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  fieldLabel: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "600",
    marginBottom: 6,
  },
  modalContent: {
    paddingHorizontal: 20,
    paddingVertical: 16,
    gap: 16,
  },
  scopeBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scopeBannerText: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    lineHeight: 16,
  },
  nameInput: {
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    fontSize: 13,
  },
  swatchWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  swatchRing: {
    width: SWATCH + 6,
    height: SWATCH + 6,
    borderRadius: (SWATCH + 6) / 2,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  swatchDot: {
    width: SWATCH,
    height: SWATCH,
    borderRadius: SWATCH / 2,
    alignItems: "center",
    justifyContent: "center",
  },
  iconGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
  },
  iconCell: {
    width: ICON_CELL,
    height: ICON_CELL,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
  },
  emojiRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginTop: 10,
  },
  emojiLabel: {
    fontSize: 13,
  },
  emojiInput: {
    width: 64,
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    fontSize: 16,
    textAlign: "center",
  },
  errorText: {
    fontSize: 12,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
  flexSpacer: {
    flex: 1,
  },
  menuItem: {
    minHeight: 36,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 10,
    borderRadius: 8,
  },
  menuItemLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    lineHeight: 18,
  },
  backBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
});
