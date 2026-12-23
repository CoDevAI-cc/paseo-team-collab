import React, { useMemo } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_ROUTING_PRESETS,
  type BotAttachmentRole,
  type BotAvatar as BotAvatarModel,
  type BotAvatarPresetId,
  type BotAutoAttachMode,
  type BotRoutingPresetOverride,
  type BotRuntimeSummary,
  type BotScope,
  type HostModelRoutingSettings,
  type IdentityColorName,
  type RoutingPreset,
} from "../shared/contracts.js";
import {
  filterProviderModels,
  findProviderModelOption,
  formatBotModelSummary,
  normalizeProviderModelOptions,
  type BotProviderModelOption,
} from "../shared/bot-model-picker.js";
import { IDENTITY_COLOR_NAMES, resolveIdentityBaseColor } from "../shared/identity-palette.js";
import { BOT_PRESET_SVGS, BotAvatar } from "./bot-avatars.js";
import type { HostProviderOption, TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { StatusTag } from "./ui-primitives.js";

export type RoutingTriState = "inherit" | "enabled" | "disabled";

export const BUILTIN_ROUTING_PRESET_IDS: readonly string[] = [
  "plan",
  "architect",
  "review",
  "impl",
  "scout",
  "scheduled",
  "peak",
];

export const LUCIDE_BOT_ICONS = [
  "Bot",
  "Sparkles",
  "ShieldCheck",
  "Megaphone",
  "Terminal",
  "Cpu",
] as const;

export function boolToRoutingTriState(value: boolean | undefined): RoutingTriState {
  if (value === true) return "enabled";
  if (value === false) return "disabled";
  return "inherit";
}

export function routingTriStateToBool(mode: RoutingTriState): boolean | undefined {
  if (mode === "enabled") return true;
  if (mode === "disabled") return false;
  return undefined;
}

export function sanitizePresetOverridesMap(
  raw: Record<string, BotRoutingPresetOverride | undefined> | undefined,
): Record<string, BotRoutingPresetOverride> | null {
  if (!raw) return null;
  const out: Record<string, BotRoutingPresetOverride> = {};
  Object.entries(raw).forEach(([key, override]) => {
    if (override && typeof override === "object") {
      out[key] = override;
    }
  });
  return Object.keys(out).length > 0 ? out : null;
}

export function upsertProviderModelsIntoCatalog(
  catalog: readonly HostProviderOption[],
  provider: string,
  fetchedModels: readonly BotProviderModelOption[],
): HostProviderOption[] {
  const idx = catalog.findIndex((item) => item.provider === provider);
  const existing = idx >= 0 ? catalog[idx] : undefined;
  const normalized = normalizeProviderModelOptions({
    provider,
    models: [],
    available: existing?.available ?? true,
    shownModels: existing?.shownModels,
    modelOptions: fetchedModels,
  });
  const nextEntry: HostProviderOption = existing
    ? {
        ...existing,
        modelOptions: normalized,
        models: normalized.map((m) => m.id),
      }
    : {
        provider,
        available: true,
        modelOptions: normalized,
        models: normalized.map((m) => m.id),
      };
  if (idx === -1) {
    return [...catalog, nextEntry];
  }
  return catalog.map((item, i) => (i === idx ? nextEntry : item));
}

function getWebNoOutlineStyle(): ViewStyle | undefined {
  return Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
}

function getStatusTagPlatform(): "ios" | "android" | "web" {
  if (Platform.OS === "ios" || Platform.OS === "android") {
    return Platform.OS;
  }
  return "web";
}

export interface BotAvatarPickerSectionProps {
  theme: PluginTheme;
  previewAvatar: BotAvatarModel;
  avatarKind: "preset" | "emoji" | "lucide" | "image";
  avatarPresetId: BotAvatarPresetId;
  avatarColor: IdentityColorName;
  emojiText: string;
  lucideName: string;
  avatarDataUri: string | null;
  scope: BotScope;
  hostId: string | null;
  disabled?: boolean;
  onChangeKind(kind: "preset" | "emoji" | "lucide" | "image"): void;
  onChangePresetId(presetId: BotAvatarPresetId): void;
  onChangeColor(color: IdentityColorName): void;
  onChangeEmoji(text: string): void;
  onChangeLucide(iconName: string): void;
  onUploadImage(): void;
  onClearImage(): void;
}

export function BotAvatarPickerSection({
  theme,
  previewAvatar,
  avatarKind,
  avatarPresetId,
  avatarColor,
  emojiText,
  lucideName,
  avatarDataUri,
  scope,
  hostId,
  disabled = false,
  onChangeKind,
  onChangePresetId,
  onChangeColor,
  onChangeEmoji,
  onChangeLucide,
  onUploadImage,
  onClearImage,
}: BotAvatarPickerSectionProps) {
  const { t } = useTeamCollabTranslation();
  const webNoOutlineStyle = getWebNoOutlineStyle();
  const kinds: ReadonlyArray<"preset" | "emoji" | "lucide" | "image"> =
    Platform.OS === "web" ? ["preset", "emoji", "lucide", "image"] : ["preset", "emoji", "lucide"];

  return (
    <View style={botFormStyles.section}>
      <Text style={[botFormStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
        {t("bots.avatarSection")}
      </Text>

      <View style={botFormStyles.previewRow}>
        <BotAvatar
          avatar={previewAvatar}
          avatarDataUri={avatarKind === "image" ? avatarDataUri : null}
          size={52}
          scope={scope}
          hostId={hostId}
          theme={theme}
        />
      </View>

      <View style={botFormStyles.chipRow}>
        {kinds.map((kind) => {
          const active = avatarKind === kind;
          let label = t("bots.avatarKindImage");
          if (kind === "preset") {
            label = t("bots.avatarKindPreset");
          } else if (kind === "emoji") {
            label = t("bots.avatarKindEmoji");
          } else if (kind === "lucide") {
            label = t("bots.avatarKindLucide");
          }
          return (
            <Pressable
              key={kind}
              accessibilityRole="button"
              disabled={disabled}
              onPress={() => onChangeKind(kind)}
              style={[
                botFormStyles.chipBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  opacity: disabled ? 0.6 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {avatarKind === "preset" ? (
        <View style={botFormStyles.chipRow}>
          {(["conductor", "ops", "messenger"] as const).map((presetGlyph, idx) => {
            const active = avatarPresetId === presetGlyph;
            return (
              <Pressable
                key={presetGlyph}
                testID={`bot-editor-avatar-preset-${presetGlyph}`}
                accessibilityRole="button"
                accessibilityLabel={t("bots.avatarPresetIconA11y", { index: idx + 1 })}
                accessibilityState={{ selected: active, disabled }}
                disabled={disabled}
                onPress={() => onChangePresetId(presetGlyph)}
                style={[
                  botFormStyles.chipBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              >
                <Icon
                  icon={{ svg: BOT_PRESET_SVGS[presetGlyph] }}
                  size={15}
                  color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
                />
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {avatarKind === "emoji" ? (
        <TextInput
          value={emojiText}
          onChangeText={onChangeEmoji}
          editable={!disabled}
          placeholder={t("bots.avatarEmojiPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            botFormStyles.input,
            {
              color: theme.colors.foreground,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              opacity: disabled ? 0.6 : 1,
            },
          ]}
        />
      ) : null}

      {avatarKind === "lucide" ? (
        <View style={botFormStyles.chipRow}>
          {LUCIDE_BOT_ICONS.map((icon) => {
            const active = lucideName === icon;
            return (
              <Pressable
                key={icon}
                accessibilityRole="button"
                disabled={disabled}
                onPress={() => onChangeLucide(icon)}
                style={[
                  botFormStyles.chipBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              >
                <Icon name={icon} size={14} color={theme.colors.foreground} />
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {avatarKind === "image" && Platform.OS === "web" ? (
        <View style={botFormStyles.chipRow}>
          <Pressable
            accessibilityRole="button"
            disabled={disabled}
            onPress={onUploadImage}
            style={[
              botFormStyles.chipBtn,
              webNoOutlineStyle,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.accent,
                opacity: disabled ? 0.6 : 1,
              },
            ]}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
              {t("bots.avatarUploadAction")}
            </Text>
          </Pressable>
          {avatarDataUri ? (
            <Pressable
              accessibilityRole="button"
              disabled={disabled}
              onPress={onClearImage}
              style={[
                botFormStyles.chipBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  opacity: disabled ? 0.6 : 1,
                },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("bots.avatarClearImageAction")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <View style={botFormStyles.colorRow}>
        {IDENTITY_COLOR_NAMES.map((colorName) => {
          const selected = avatarColor === colorName;
          return (
            <Pressable
              key={colorName}
              testID={`bot-editor-color-${colorName}`}
              accessibilityRole="button"
              accessibilityLabel={colorName}
              accessibilityState={{ selected, disabled }}
              disabled={disabled}
              onPress={() => onChangeColor(colorName)}
              style={[
                botFormStyles.colorSwatchRing,
                {
                  borderColor: selected ? theme.colors.foreground : "transparent",
                  opacity: disabled ? 0.6 : 1,
                },
              ]}
            >
              <View
                testID={`bot-editor-color-dot-${colorName}`}
                style={[
                  botFormStyles.colorSwatchDot,
                  {
                    backgroundColor: resolveIdentityBaseColor(colorName),
                  },
                ]}
              />
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export interface BotIdentityPolicySectionProps {
  theme: PluginTheme;
  name: string;
  shortName: string;
  scope: BotScope;
  teamSlug: string | null;
  availableTeams: readonly string[];
  hostChoices?: readonly TeamCollabHostEntry[];
  selectedHostId?: string;
  autoAttachToAgents: BotAutoAttachMode;
  defaultAttachmentRole: BotAttachmentRole;
  planGateEnabled: boolean;
  isPrimaryPersonalBot: boolean;
  hidden: boolean;
  delegateAllowlistMode: "all" | "specific";
  allowedDelegateBotIds: readonly string[];
  eligibleDelegateTargets: readonly BotRuntimeSummary[];
  afterDelegateSlot?: React.ReactNode;
  disabled?: boolean;
  onChangeName(text: string): void;
  onChangeShortName(text: string): void;
  onSelectScope(scope: BotScope): void;
  onChangeTeamSlug(teamSlug: string | null): void;
  onSelectHostId?(hostId: string): void;
  onChangeAutoAttach(mode: BotAutoAttachMode): void;
  onChangeDefaultRole(role: BotAttachmentRole): void;
  onChangePlanGate(enabled: boolean): void;
  onChangePrimaryPersonalBot(enabled: boolean): void;
  onChangeHidden(hidden: boolean): void;
  onChangeDelegateMode(mode: "all" | "specific"): void;
  onToggleDelegateTarget(botId: string): void;
}

export function BotIdentityPolicySection({
  theme,
  name,
  shortName,
  scope,
  teamSlug,
  availableTeams,
  hostChoices,
  selectedHostId,
  autoAttachToAgents,
  defaultAttachmentRole,
  planGateEnabled,
  isPrimaryPersonalBot,
  hidden,
  delegateAllowlistMode,
  allowedDelegateBotIds,
  eligibleDelegateTargets,
  afterDelegateSlot,
  disabled = false,
  onChangeName,
  onChangeShortName,
  onSelectScope,
  onChangeTeamSlug,
  onSelectHostId,
  onChangeAutoAttach,
  onChangeDefaultRole,
  onChangePlanGate,
  onChangePrimaryPersonalBot,
  onChangeHidden,
  onChangeDelegateMode,
  onToggleDelegateTarget,
}: BotIdentityPolicySectionProps) {
  const { t } = useTeamCollabTranslation();
  const webNoOutlineStyle = getWebNoOutlineStyle();
  const isPrimaryMode = scope === "personal" && isPrimaryPersonalBot;
  const showSpecificDelegateList =
    !isPrimaryMode || delegateAllowlistMode === "specific" || allowedDelegateBotIds.length > 0;

  return (
    <View style={botFormStyles.section}>
      <Text style={[botFormStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
        {t("bots.identitySection")}
      </Text>

      <View style={botFormStyles.fieldBlock}>
        <Text style={[botFormStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
          {t("bots.nameLabel")}
        </Text>
        <TextInput
          testID="bot-editor-name-input"
          accessibilityLabel={t("bots.nameLabel")}
          value={name}
          onChangeText={onChangeName}
          editable={!disabled}
          placeholder={t("bots.namePlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            botFormStyles.input,
            {
              color: theme.colors.foreground,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              opacity: disabled ? 0.6 : 1,
            },
          ]}
        />
      </View>

      <View style={botFormStyles.fieldBlock}>
        <Text style={[botFormStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
          {t("bots.shortNameLabel")}
        </Text>
        <TextInput
          testID="bot-editor-short-name-input"
          accessibilityLabel={t("bots.shortNameLabel")}
          value={shortName}
          onChangeText={onChangeShortName}
          editable={!disabled}
          placeholder={t("bots.shortNamePlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            botFormStyles.input,
            {
              color: theme.colors.foreground,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              opacity: disabled ? 0.6 : 1,
            },
          ]}
        />
      </View>

      <View style={botFormStyles.pickerSubBlock}>
        <Text
          testID="bot-editor-scope-label"
          style={[botFormStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}
        >
          {t("bots.scopeLabel")}
        </Text>
        <View style={botFormStyles.chipRow}>
          {(["personal", "team"] as const).map((nextScope) => {
            const active = scope === nextScope;
            return (
              <Pressable
                key={nextScope}
                accessibilityRole="button"
                accessibilityState={{ selected: active, disabled }}
                disabled={disabled}
                onPress={() => onSelectScope(nextScope)}
                style={[
                  botFormStyles.chipBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: active ? "600" : "400",
                  }}
                >
                  {nextScope === "personal" ? t("bots.scopePersonal") : t("bots.scopeTeam")}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {scope === "team" ? (
        <View style={botFormStyles.pickerSubBlock}>
          <Text
            testID="bot-editor-team-label"
            style={[botFormStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}
          >
            {t("bots.sharedTeamLabel")}
          </Text>
          <View style={botFormStyles.chipRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: teamSlug === null, disabled }}
              disabled={disabled}
              onPress={() => onChangeTeamSlug(null)}
              style={[
                botFormStyles.chipBtn,
                webNoOutlineStyle,
                {
                  backgroundColor:
                    teamSlug === null ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: teamSlug === null ? theme.colors.accent : theme.colors.border,
                  opacity: disabled ? 0.6 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: teamSlug === null ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                }}
              >
                {t("bots.scopeHostWide")}
              </Text>
            </Pressable>
            {availableTeams.map((team) => {
              const active = teamSlug === team;
              return (
                <Pressable
                  key={team}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active, disabled }}
                  disabled={disabled}
                  onPress={() => onChangeTeamSlug(team)}
                  style={[
                    botFormStyles.chipBtn,
                    webNoOutlineStyle,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      opacity: disabled ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
                    @{team}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {hostChoices && hostChoices.length > 0 && onSelectHostId ? (
        <View style={botFormStyles.pickerSubBlock}>
          <Text
            testID="bot-editor-host-label"
            style={[botFormStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}
          >
            {t("bots.hostSelectorLabel")}
          </Text>
          <View style={botFormStyles.chipRow}>
            {hostChoices.map((host) => {
              const hid = host.hostId ?? "";
              const active = selectedHostId === hid;
              return (
                <Pressable
                  key={hid}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active, disabled }}
                  disabled={disabled}
                  onPress={() => onSelectHostId(hid)}
                  style={[
                    botFormStyles.chipBtn,
                    webNoOutlineStyle,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      opacity: disabled ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
                    {hid}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {t("bots.autoAttachLabel")}
      </Text>
      <View style={botFormStyles.chipRow}>
        {(["off", "allowed_projects", "all"] as const).map((nextAutoMode) => {
          const active = autoAttachToAgents === nextAutoMode;
          let autoLabel = t("bots.autoAttachOff");
          if (nextAutoMode === "allowed_projects") {
            autoLabel = t("bots.autoAttachAllowedProjects");
          } else if (nextAutoMode === "all") {
            autoLabel = t("bots.autoAttachAll");
          }
          return (
            <Pressable
              key={nextAutoMode}
              accessibilityRole="button"
              accessibilityState={{ selected: active, disabled }}
              disabled={disabled}
              onPress={() => onChangeAutoAttach(nextAutoMode)}
              style={[
                botFormStyles.chipBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  opacity: disabled ? 0.6 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                }}
              >
                {autoLabel}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {t("bots.defaultRoleLabel")}
      </Text>
      <View style={botFormStyles.chipRow}>
        {(["collaborator", "approver"] as const).map((nextRoleOpt) => {
          const active = defaultAttachmentRole === nextRoleOpt;
          const roleLabel =
            nextRoleOpt === "approver" ? t("bots.roleApprover") : t("bots.roleCollaborator");
          return (
            <Pressable
              key={nextRoleOpt}
              accessibilityRole="button"
              accessibilityState={{ selected: active, disabled }}
              disabled={disabled}
              onPress={() => onChangeDefaultRole(nextRoleOpt)}
              style={[
                botFormStyles.chipBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  opacity: disabled ? 0.6 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                }}
              >
                {roleLabel}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {t("bots.planGateLabel")}
      </Text>
      <View style={botFormStyles.chipRow}>
        {([true, false] as const).map((nextGate) => {
          const active = planGateEnabled === nextGate;
          const gateLabel = nextGate ? t("bots.planGateEnabled") : t("bots.planGateDisabled");
          return (
            <Pressable
              key={nextGate ? "plan-gate-on" : "plan-gate-off"}
              accessibilityRole="button"
              accessibilityState={{ selected: active, disabled }}
              disabled={disabled}
              onPress={() => onChangePlanGate(nextGate)}
              style={[
                botFormStyles.chipBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  opacity: disabled ? 0.6 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                }}
              >
                {gateLabel}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
        {t("bots.planGateHint")}
      </Text>
      {defaultAttachmentRole === "collaborator" ? (
        <Text
          testID="bot-editor-plan-gate-collaborator-hint"
          style={{
            color: planGateEnabled ? theme.colors.statusWarning : theme.colors.foregroundMuted,
            fontSize: 10,
          }}
        >
          {t("bots.planGateCollaboratorDowngradeHint")}
        </Text>
      ) : null}

      {scope === "personal" ? (
        <View testID="bot-editor-primary-section" style={botFormStyles.pickerSubBlock}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.primaryBotToggleLabel")}
          </Text>
          <View style={botFormStyles.chipRow}>
            {([true, false] as const).map((nextPrimary) => {
              const active = isPrimaryPersonalBot === nextPrimary;
              return (
                <Pressable
                  key={nextPrimary ? "primary-personal-on" : "primary-personal-off"}
                  testID={nextPrimary ? "bot-editor-primary-on" : "bot-editor-primary-off"}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active, disabled }}
                  disabled={disabled}
                  onPress={() => onChangePrimaryPersonalBot(nextPrimary)}
                  style={[
                    botFormStyles.chipBtn,
                    webNoOutlineStyle,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      opacity: disabled ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
                    {nextPrimary
                      ? t("bots.primaryBotToggleEnabled")
                      : t("bots.primaryBotToggleDisabled")}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
            {t("bots.primaryBotToggleHint")}
          </Text>
          {isPrimaryPersonalBot ? (
            <Text
              testID="bot-editor-primary-cannot-hide-hint"
              style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}
            >
              {t("bots.primaryCannotHideHint")}
            </Text>
          ) : null}
        </View>
      ) : null}

      {!isPrimaryMode ? (
        <View testID="bot-editor-hidden-section" style={botFormStyles.pickerSubBlock}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.hiddenLabel")}
          </Text>
          <View style={botFormStyles.chipRow}>
            {([false, true] as const).map((nextHidden) => {
              const active = hidden === nextHidden;
              const optionLabel = nextHidden
                ? t("bots.hiddenOptionBackground")
                : t("bots.hiddenOptionVisible");
              return (
                <Pressable
                  key={nextHidden ? "hidden-mode-on" : "hidden-mode-off"}
                  testID={nextHidden ? "bot-editor-hidden-on" : "bot-editor-hidden-off"}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active, disabled }}
                  disabled={disabled}
                  onPress={() => onChangeHidden(nextHidden)}
                  style={[
                    botFormStyles.chipBtn,
                    webNoOutlineStyle,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      opacity: disabled ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
                    {optionLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
            {t("bots.hiddenHint")}
          </Text>
        </View>
      ) : null}

      <View style={botFormStyles.pickerSubBlock}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.delegateAllowlistLabel")}
        </Text>
        {isPrimaryMode ? (
          <View style={botFormStyles.chipRow}>
            {(["all", "specific"] as const).map((mode) => {
              const active =
                mode === "specific"
                  ? delegateAllowlistMode === "specific" || allowedDelegateBotIds.length > 0
                  : delegateAllowlistMode === "all" && allowedDelegateBotIds.length === 0;
              return (
                <Pressable
                  key={mode}
                  testID={
                    mode === "all"
                      ? "bot-editor-delegate-mode-all"
                      : "bot-editor-delegate-mode-specific"
                  }
                  accessibilityRole="button"
                  accessibilityState={{ selected: active, disabled }}
                  disabled={disabled}
                  onPress={() => onChangeDelegateMode(mode)}
                  style={[
                    botFormStyles.chipBtn,
                    webNoOutlineStyle,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      opacity: disabled ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: active ? "600" : "400",
                    }}
                  >
                    {mode === "all"
                      ? t("bots.delegateAllowlistModeAll")
                      : t("bots.delegateAllowlistModeSpecific")}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
        {showSpecificDelegateList && eligibleDelegateTargets.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
            {t("bots.delegateAllowlistEmpty")}
          </Text>
        ) : null}
        {showSpecificDelegateList && eligibleDelegateTargets.length > 0 ? (
          <View style={botFormStyles.chipRow}>
            {eligibleDelegateTargets.map((candidate) => {
              const checked = allowedDelegateBotIds.includes(candidate.bot.id);
              return (
                <Pressable
                  key={candidate.bot.id}
                  testID={`bot-editor-delegate-${candidate.bot.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: checked, disabled }}
                  disabled={disabled}
                  onPress={() => onToggleDelegateTarget(candidate.bot.id)}
                  style={[
                    botFormStyles.chipBtn,
                    webNoOutlineStyle,
                    {
                      backgroundColor: checked ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: checked ? theme.colors.accent : theme.colors.border,
                      opacity: disabled ? 0.6 : 1,
                    },
                  ]}
                >
                  {checked ? <Icon name="Check" size={11} color={theme.colors.accent} /> : null}
                  <Text
                    style={{
                      color: checked ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
                    {candidate.bot.name}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
        <Text
          testID="bot-editor-delegate-hint"
          style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}
        >
          {isPrimaryMode ? t("bots.delegateAllowlistPrimaryHint") : t("bots.delegateAllowlistHint")}
        </Text>
      </View>

      {afterDelegateSlot}
    </View>
  );
}

export interface BotModelPickerSectionProps {
  theme: PluginTheme;
  isEditing: boolean;
  hostProviders: readonly HostProviderOption[];
  modelMode: "auto" | "custom";
  selectedProvider: string;
  selectedModel: string;
  selectedThinkingOptionId: string;
  modelSearchQuery: string;
  showLegacyModels: boolean;
  showUnavailableProviders: boolean;
  showManualModelInput: boolean;
  refreshingProviders: boolean;
  loadingProviderModels: string | null;
  providerModelsError: { provider: string; message: string } | null;
  providerCatalogError: string | null;
  canRefreshCatalog: boolean;
  canRetryLoadModels: boolean;
  disabled?: boolean;
  onRefreshCatalog(): void;
  onSelectModelMode(mode: "auto" | "custom"): void;
  onSelectProvider(providerId: string): void;
  onToggleUnavailableProviders(): void;
  onRetryLoadModels(providerId: string): void;
  onChangeSearchQuery(text: string): void;
  onSelectModel(option: BotProviderModelOption): void;
  onToggleLegacyModels(): void;
  onChangeThinkingOption(id: string): void;
  onToggleManualInput(): void;
  onChangeManualProvider(text: string): void;
  onChangeManualModel(text: string): void;
}

export function BotModelPickerSection({
  theme,
  isEditing,
  hostProviders,
  modelMode,
  selectedProvider,
  selectedModel,
  selectedThinkingOptionId,
  modelSearchQuery,
  showLegacyModels,
  showUnavailableProviders,
  showManualModelInput,
  refreshingProviders,
  loadingProviderModels,
  providerModelsError,
  providerCatalogError,
  canRefreshCatalog,
  canRetryLoadModels,
  disabled = false,
  onRefreshCatalog,
  onSelectModelMode,
  onSelectProvider,
  onToggleUnavailableProviders,
  onRetryLoadModels,
  onChangeSearchQuery,
  onSelectModel,
  onToggleLegacyModels,
  onChangeThinkingOption,
  onToggleManualInput,
  onChangeManualProvider,
  onChangeManualModel,
}: BotModelPickerSectionProps) {
  const { t } = useTeamCollabTranslation();
  const webNoOutlineStyle = getWebNoOutlineStyle();

  const availableProviders = useMemo(
    () => hostProviders.filter((opt) => opt.available),
    [hostProviders],
  );
  const unavailableProviders = useMemo(
    () => hostProviders.filter((opt) => !opt.available),
    [hostProviders],
  );
  const trimmedProvider = selectedProvider.trim();
  const trimmedModel = selectedModel.trim();
  const trimmedThinking = selectedThinkingOptionId.trim();
  const selectedProviderEntry = useMemo(
    () => hostProviders.find((opt) => opt.provider === trimmedProvider) ?? null,
    [hostProviders, trimmedProvider],
  );
  const filteredModels = useMemo(
    () =>
      filterProviderModels({
        entry: selectedProviderEntry,
        selectedModelId: selectedModel,
        searchQuery: modelSearchQuery,
        showLegacy: showLegacyModels,
      }),
    [selectedProviderEntry, selectedModel, modelSearchQuery, showLegacyModels],
  );
  const activeModelOption = useMemo(
    () => findProviderModelOption(hostProviders, selectedProvider, selectedModel),
    [hostProviders, selectedProvider, selectedModel],
  );
  const thinkingOptions = activeModelOption?.thinkingOptions ?? [];

  const isProviderMissingFromCatalog = Boolean(
    modelMode === "custom" && trimmedProvider && hostProviders.length > 0 && !selectedProviderEntry,
  );
  const isProviderMarkedUnavailable = Boolean(
    modelMode === "custom" && selectedProviderEntry && !selectedProviderEntry.available,
  );
  const isLoadingSelectedModels = Boolean(
    trimmedProvider && loadingProviderModels === trimmedProvider,
  );
  const selectedProviderError =
    trimmedProvider && providerModelsError?.provider === trimmedProvider
      ? providerModelsError.message
      : null;
  const isEditingModelCustomOrUnavailable = Boolean(
    modelMode === "custom" &&
    isEditing &&
    trimmedProvider &&
    (isProviderMissingFromCatalog ||
      isProviderMarkedUnavailable ||
      Boolean(
        trimmedModel &&
        !isLoadingSelectedModels &&
        !selectedProviderError &&
        filteredModels.hasSelectedCustomModel,
      )),
  );
  const configuredSpecLabel = formatBotModelSummary({
    provider: trimmedProvider,
    model: trimmedModel,
    thinkingOptionId: trimmedThinking,
    catalog: hostProviders,
  });
  const displayedProviders = showUnavailableProviders
    ? hostProviders
    : [
        ...availableProviders,
        ...unavailableProviders.filter((opt) => opt.provider === trimmedProvider),
      ];
  const hiddenUnavailableCount = unavailableProviders.filter(
    (opt) => opt.provider !== trimmedProvider,
  ).length;
  const showModelSearch = filteredModels.totalCount > 6 || modelSearchQuery.trim().length > 0;
  const showLegacyToggle =
    filteredModels.hiddenLegacyCount > 0 || (showLegacyModels && filteredModels.legacyCount > 0);
  const forceManualSection = availableProviders.length === 0 && !isProviderMarkedUnavailable;
  const showManualSection = showManualModelInput || forceManualSection;

  return (
    <View style={botFormStyles.section}>
      <View style={botFormStyles.pickerHeaderRow}>
        <Text style={[botFormStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
          {t("bots.providerLabel")}
        </Text>
        {canRefreshCatalog ? (
          <Pressable
            accessibilityRole="button"
            disabled={disabled || refreshingProviders}
            onPress={onRefreshCatalog}
            style={[
              botFormStyles.smallActionBtn,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                opacity: disabled || refreshingProviders ? 0.5 : 1,
              },
            ]}
          >
            <Icon name="RefreshCw" size={11} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {refreshingProviders
                ? t("bots.modelRefreshingCatalog")
                : t("bots.modelRefreshCatalog")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={botFormStyles.chipRow}>
        {(["auto", "custom"] as const).map((nextMode) => {
          const active = modelMode === nextMode;
          const modeLabel =
            nextMode === "auto" ? t("bots.modelModeAuto") : t("bots.modelModeCustom");
          return (
            <Pressable
              key={nextMode}
              accessibilityRole="button"
              accessibilityState={{ selected: active, disabled }}
              disabled={disabled}
              onPress={() => onSelectModelMode(nextMode)}
              style={[
                botFormStyles.chipBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  opacity: disabled ? 0.6 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {modeLabel}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {providerCatalogError ? (
        <View
          style={[
            botFormStyles.errorBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 11, flex: 1 }}>
            {providerCatalogError}
          </Text>
        </View>
      ) : null}

      {modelMode === "auto" ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.modelModeAutoHint")}
        </Text>
      ) : (
        <View style={botFormStyles.pickerBody}>
          {displayedProviders.length > 0 || hiddenUnavailableCount > 0 ? (
            <>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.modelProvidersLabel")}
              </Text>
              <View style={botFormStyles.chipRow}>
                {displayedProviders.map((opt) => {
                  const active = trimmedProvider === opt.provider;
                  let chipOpacity = opt.available ? 1 : 0.72;
                  if (disabled) {
                    chipOpacity = 0.55;
                  }
                  return (
                    <Pressable
                      key={opt.provider}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active, disabled }}
                      disabled={disabled}
                      onPress={() => onSelectProvider(opt.provider)}
                      style={[
                        botFormStyles.chipBtn,
                        webNoOutlineStyle,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          opacity: chipOpacity,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontSize: 11,
                          fontWeight: active ? "600" : "400",
                        }}
                      >
                        {opt.label || opt.provider}
                      </Text>
                    </Pressable>
                  );
                })}
                {hiddenUnavailableCount > 0 || showUnavailableProviders ? (
                  <Pressable
                    testID="bot-editor-unavailable-providers-toggle"
                    accessibilityRole="button"
                    disabled={disabled}
                    onPress={onToggleUnavailableProviders}
                    style={[
                      botFormStyles.textLinkBtn,
                      webNoOutlineStyle,
                      { opacity: disabled ? 0.6 : 1 },
                    ]}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "500" }}>
                      {showUnavailableProviders
                        ? t("bots.modelUnavailableHide")
                        : t("bots.modelUnavailableShow", { count: hiddenUnavailableCount })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </>
          ) : null}

          {isEditingModelCustomOrUnavailable ? (
            <View
              style={[
                botFormStyles.noticeBox,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.statusWarning,
                },
              ]}
            >
              <Text style={[botFormStyles.noticeText, { color: theme.colors.statusWarning }]}>
                {t("bots.modelConfiguredUnavailable", { spec: configuredSpecLabel })}
              </Text>
            </View>
          ) : null}

          {trimmedProvider ? (
            <View style={botFormStyles.pickerSubBlock}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.modelSelectLabel")}
              </Text>

              {isLoadingSelectedModels ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {t("bots.modelLoadingModels")}
                </Text>
              ) : null}

              {!isLoadingSelectedModels && selectedProviderError ? (
                <View
                  style={[
                    botFormStyles.errorBanner,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.statusDanger,
                    },
                  ]}
                >
                  <Text
                    style={{ color: theme.colors.statusDanger, fontSize: 11, flex: 1 }}
                    numberOfLines={2}
                  >
                    {t("bots.modelLoadError", { error: selectedProviderError })}
                  </Text>
                  {canRetryLoadModels ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={disabled}
                      onPress={() => onRetryLoadModels(trimmedProvider)}
                      style={[
                        botFormStyles.smallActionBtn,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.accent,
                          opacity: disabled ? 0.6 : 1,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 11 }}>
                        {t("bots.modelRetryLoad")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}

              {!isLoadingSelectedModels && !selectedProviderError ? (
                <>
                  {showModelSearch ? (
                    <TextInput
                      value={modelSearchQuery}
                      onChangeText={onChangeSearchQuery}
                      editable={!disabled}
                      placeholder={t("bots.modelSearchPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        botFormStyles.input,
                        {
                          color: theme.colors.foreground,
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                          opacity: disabled ? 0.6 : 1,
                        },
                      ]}
                    />
                  ) : null}

                  {filteredModels.totalCount === 0 ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {t("bots.modelEmptyCatalog")}
                    </Text>
                  ) : null}

                  {filteredModels.totalCount > 0 && filteredModels.visible.length === 0 ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {t("bots.modelNoSearchMatches", { query: modelSearchQuery.trim() })}
                    </Text>
                  ) : null}

                  {filteredModels.visible.length > 0 ? (
                    <ScrollView
                      nestedScrollEnabled
                      style={[
                        botFormStyles.modelScroll,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                      contentContainerStyle={botFormStyles.modelScrollContent}
                    >
                      {filteredModels.visible.map((modelOpt) => {
                        const activeModel = trimmedModel === modelOpt.id;
                        const showRawIdSubline = Boolean(
                          modelOpt.label && modelOpt.label !== modelOpt.id,
                        );
                        return (
                          <Pressable
                            key={modelOpt.id}
                            accessibilityRole="button"
                            accessibilityState={{ selected: activeModel, disabled }}
                            disabled={disabled}
                            onPress={() => onSelectModel(modelOpt)}
                            style={[
                              botFormStyles.modelRow,
                              {
                                backgroundColor: activeModel
                                  ? theme.colors.surface2
                                  : theme.colors.surface1,
                                borderColor: activeModel
                                  ? theme.colors.accent
                                  : theme.colors.border,
                                opacity: disabled ? 0.6 : 1,
                              },
                            ]}
                          >
                            <View style={botFormStyles.modelRowTop}>
                              <Text
                                numberOfLines={1}
                                style={[
                                  botFormStyles.modelRowLabel,
                                  {
                                    color: activeModel
                                      ? theme.colors.foreground
                                      : theme.colors.foregroundMuted,
                                    fontWeight: activeModel ? "600" : "400",
                                  },
                                ]}
                              >
                                {modelOpt.label || modelOpt.id}
                              </Text>
                              <View style={botFormStyles.modelBadgeGroup}>
                                {modelOpt.isDefault ? (
                                  <View
                                    style={[
                                      botFormStyles.inlineTag,
                                      {
                                        backgroundColor: theme.colors.surface0,
                                        borderColor: theme.colors.accent,
                                      },
                                    ]}
                                  >
                                    <Text style={{ color: theme.colors.accent, fontSize: 10 }}>
                                      {t("bots.modelDefaultBadge")}
                                    </Text>
                                  </View>
                                ) : null}
                                {modelOpt.legacy ? (
                                  <View
                                    style={[
                                      botFormStyles.inlineTag,
                                      {
                                        backgroundColor: theme.colors.surface0,
                                        borderColor: theme.colors.border,
                                      },
                                    ]}
                                  >
                                    <Text
                                      style={{
                                        color: theme.colors.foregroundMuted,
                                        fontSize: 10,
                                      }}
                                    >
                                      {t("bots.modelLegacyBadge")}
                                    </Text>
                                  </View>
                                ) : null}
                                {activeModel ? (
                                  <Icon name="Check" size={12} color={theme.colors.accent} />
                                ) : null}
                              </View>
                            </View>
                            {showRawIdSubline ? (
                              <Text
                                numberOfLines={1}
                                style={{
                                  color: theme.colors.foregroundMuted,
                                  fontSize: 10,
                                }}
                              >
                                {modelOpt.id}
                              </Text>
                            ) : null}
                          </Pressable>
                        );
                      })}
                    </ScrollView>
                  ) : null}

                  {showLegacyToggle ? (
                    <View style={botFormStyles.chipRow}>
                      <Pressable
                        accessibilityRole="button"
                        disabled={disabled}
                        onPress={onToggleLegacyModels}
                        style={[
                          botFormStyles.smallActionBtn,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: theme.colors.border,
                            opacity: disabled ? 0.6 : 1,
                          },
                        ]}
                      >
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                          {showLegacyModels
                            ? t("bots.modelLegacyHide")
                            : t("bots.modelLegacyShow", {
                                count: filteredModels.hiddenLegacyCount,
                              })}
                        </Text>
                      </Pressable>
                    </View>
                  ) : null}
                </>
              ) : null}
            </View>
          ) : null}

          {trimmedProvider && thinkingOptions.length > 0 ? (
            <View style={botFormStyles.pickerSubBlock}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.modelThinkingLabel")}
              </Text>
              <View style={botFormStyles.chipRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: !trimmedThinking, disabled }}
                  disabled={disabled}
                  onPress={() => onChangeThinkingOption("")}
                  style={[
                    botFormStyles.chipBtn,
                    webNoOutlineStyle,
                    {
                      backgroundColor: !trimmedThinking
                        ? theme.colors.surface2
                        : theme.colors.surface1,
                      borderColor: !trimmedThinking ? theme.colors.accent : theme.colors.border,
                      opacity: disabled ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: !trimmedThinking
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: !trimmedThinking ? "600" : "400",
                    }}
                  >
                    {t("bots.modelThinkingDefault")}
                  </Text>
                </Pressable>
                {thinkingOptions.map((opt) => {
                  const active = trimmedThinking === opt.id;
                  return (
                    <Pressable
                      key={opt.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active, disabled }}
                      disabled={disabled}
                      onPress={() => onChangeThinkingOption(opt.id)}
                      style={[
                        botFormStyles.chipBtn,
                        webNoOutlineStyle,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          opacity: disabled ? 0.6 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontSize: 11,
                          fontWeight: active ? "600" : "400",
                        }}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {!forceManualSection ? (
            <View style={botFormStyles.chipRow}>
              <Pressable
                accessibilityRole="button"
                disabled={disabled}
                onPress={onToggleManualInput}
                style={[
                  botFormStyles.smallActionBtn,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              >
                <Icon name="SlidersHorizontal" size={11} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {showManualModelInput
                    ? t("bots.modelManualToggleHide")
                    : t("bots.modelManualToggleShow")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {showManualSection ? (
            <View style={botFormStyles.pickerSubBlock}>
              <TextInput
                value={selectedProvider}
                onChangeText={onChangeManualProvider}
                editable={!disabled}
                placeholder={t("bots.modelManualProviderPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  botFormStyles.input,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              />
              <TextInput
                value={selectedModel}
                onChangeText={onChangeManualModel}
                editable={!disabled}
                placeholder={t("bots.modelManualIdPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  botFormStyles.input,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              />
              {!trimmedProvider && trimmedModel ? (
                <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
                  {t("bots.modelManualProviderRequiredHint")}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

export interface BotRoutingPolicySectionProps {
  theme: PluginTheme;
  effectiveHostRouting: HostModelRoutingSettings;
  routingDefaultPresetId: string;
  routingEscalationMode: RoutingTriState;
  routingCrossProviderRelayMode: RoutingTriState;
  routingAutoRolloverMode: RoutingTriState;
  preservedPresetOverrides: Record<string, BotRoutingPresetOverride> | null;
  disabled?: boolean;
  onChangeDefaultPresetId(presetId: string): void;
  onChangeEscalationMode(mode: RoutingTriState): void;
  onChangeRelayMode(mode: RoutingTriState): void;
  onChangeRolloverMode(mode: RoutingTriState): void;
  onReset(): void;
}

export function BotRoutingPolicySection({
  theme,
  effectiveHostRouting,
  routingDefaultPresetId,
  routingEscalationMode,
  routingCrossProviderRelayMode,
  routingAutoRolloverMode,
  preservedPresetOverrides,
  disabled = false,
  onChangeDefaultPresetId,
  onChangeEscalationMode,
  onChangeRelayMode,
  onChangeRolloverMode,
  onReset,
}: BotRoutingPolicySectionProps) {
  const { t } = useTeamCollabTranslation();
  const webNoOutlineStyle = getWebNoOutlineStyle();
  const statusTagPlatform = getStatusTagPlatform();

  const routingPresetChoices = useMemo(() => {
    const extraHostIds = Object.keys(effectiveHostRouting.presets ?? {})
      .filter((id) => !BUILTIN_ROUTING_PRESET_IDS.includes(id))
      .sort();
    const list = ["", ...BUILTIN_ROUTING_PRESET_IDS, ...extraHostIds];
    const cleanSelected = routingDefaultPresetId.trim();
    if (cleanSelected && !list.includes(cleanSelected)) {
      list.push(cleanSelected);
    }
    return list;
  }, [effectiveHostRouting.presets, routingDefaultPresetId]);

  const effectiveRoutingPresetId = routingDefaultPresetId.trim() || "impl";
  const resolvedHostPreset: RoutingPreset | undefined =
    effectiveHostRouting.presets?.[effectiveRoutingPresetId] ??
    DEFAULT_ROUTING_PRESETS[effectiveRoutingPresetId];
  const resolvedBotPresetOverride = preservedPresetOverrides?.[effectiveRoutingPresetId];
  const effectivePresetReadonly =
    resolvedBotPresetOverride?.readonly ?? resolvedHostPreset?.readonly ?? false;
  const effectivePresetHeterogeneous =
    resolvedBotPresetOverride?.heterogeneous ?? resolvedHostPreset?.heterogeneous ?? false;
  const presetOverrideCount = preservedPresetOverrides
    ? Object.keys(preservedPresetOverrides).length
    : 0;
  const hasAnyRoutingSetting =
    Boolean(routingDefaultPresetId.trim()) ||
    routingEscalationMode !== "inherit" ||
    routingCrossProviderRelayMode !== "inherit" ||
    routingAutoRolloverMode !== "inherit" ||
    presetOverrideCount > 0;

  return (
    <View testID="bot-editor-routing-section" style={botFormStyles.section}>
      <View style={botFormStyles.pickerHeaderRow}>
        <Text style={[botFormStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
          {t("bots.routingSection")}
        </Text>
        {hasAnyRoutingSetting && !disabled ? (
          <Pressable
            testID="bot-editor-routing-reset"
            accessibilityRole="button"
            onPress={onReset}
            style={[
              botFormStyles.smallActionBtn,
              webNoOutlineStyle,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="RotateCcw" size={11} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("bots.routingResetAction")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View testID="bot-editor-routing-badges" style={botFormStyles.chipRow}>
        {effectivePresetReadonly ? (
          <StatusTag
            icon="Lock"
            label={t("bots.routingBadgeReadonly")}
            tone="warning"
            platform={statusTagPlatform}
            theme={theme}
          />
        ) : null}
        {effectivePresetHeterogeneous ? (
          <StatusTag
            icon={
              effectiveHostRouting.allowHeterogeneousDegradation !== false
                ? "ShieldCheck"
                : "ShieldAlert"
            }
            label={
              effectiveHostRouting.allowHeterogeneousDegradation !== false
                ? t("bots.routingBadgeHeteroDegradeOk")
                : t("bots.routingBadgeHeteroStrict")
            }
            tone={
              effectiveHostRouting.allowHeterogeneousDegradation !== false ? "accent" : "warning"
            }
            platform={statusTagPlatform}
            theme={theme}
          />
        ) : null}
        {presetOverrideCount > 0 ? (
          <StatusTag
            icon="SlidersHorizontal"
            label={t("bots.routingBadgePresetOverrides", { count: presetOverrideCount })}
            tone="neutral"
            platform={statusTagPlatform}
            theme={theme}
          />
        ) : null}
      </View>

      <View style={botFormStyles.pickerSubBlock}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.routingDefaultPresetLabel")}
        </Text>
        <View style={botFormStyles.chipRow}>
          {routingPresetChoices.map((presetId) => {
            const active = routingDefaultPresetId.trim() === presetId;
            const label = presetId || t("bots.routingPresetInherit");
            return (
              <Pressable
                key={presetId || "__inherit__"}
                testID={`bot-editor-routing-preset-${presetId || "inherit"}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active, disabled }}
                disabled={disabled}
                onPress={() => onChangeDefaultPresetId(presetId)}
                style={[
                  botFormStyles.chipBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: active ? "600" : "400",
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={botFormStyles.pickerSubBlock}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.routingEscalationLabel")}
        </Text>
        <View style={botFormStyles.chipRow}>
          {(["inherit", "enabled", "disabled"] as const).map((mode) => {
            const active = routingEscalationMode === mode;
            let label = t("bots.routingTriInherit");
            if (mode === "enabled") label = t("bots.routingTriEnabled");
            else if (mode === "disabled") label = t("bots.routingTriDisabled");
            return (
              <Pressable
                key={mode}
                testID={`bot-editor-routing-escalation-${mode}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active, disabled }}
                disabled={disabled}
                onPress={() => onChangeEscalationMode(mode)}
                style={[
                  botFormStyles.chipBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11,
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={botFormStyles.pickerSubBlock}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.routingRelayLabel")}
        </Text>
        <View style={botFormStyles.chipRow}>
          {(["inherit", "enabled", "disabled"] as const).map((mode) => {
            const active = routingCrossProviderRelayMode === mode;
            let label = t("bots.routingTriInherit");
            if (mode === "enabled") label = t("bots.routingTriAllow");
            else if (mode === "disabled") label = t("bots.routingTriDeny");
            return (
              <Pressable
                key={mode}
                testID={`bot-editor-routing-relay-${mode}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active, disabled }}
                disabled={disabled}
                onPress={() => onChangeRelayMode(mode)}
                style={[
                  botFormStyles.chipBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11,
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={botFormStyles.pickerSubBlock}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.routingRolloverLabel")}
        </Text>
        <View style={botFormStyles.chipRow}>
          {(["inherit", "enabled", "disabled"] as const).map((mode) => {
            const active = routingAutoRolloverMode === mode;
            let label = t("bots.routingTriInherit");
            if (mode === "enabled") label = t("bots.routingTriAllow");
            else if (mode === "disabled") label = t("bots.routingTriDeny");
            return (
              <Pressable
                key={mode}
                testID={`bot-editor-routing-rollover-${mode}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active, disabled }}
                disabled={disabled}
                onPress={() => onChangeRolloverMode(mode)}
                style={[
                  botFormStyles.chipBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    opacity: disabled ? 0.6 : 1,
                  },
                ]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11,
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

export const botFormStyles = StyleSheet.create({
  noticeBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
  },
  noticeText: {
    fontSize: 12,
  },
  section: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  fieldBlock: {
    gap: 4,
  },
  fieldLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  textLinkBtn: {
    paddingHorizontal: 4,
    paddingVertical: 4,
    borderWidth: 0,
    backgroundColor: "transparent",
  },
  previewRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  chipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  pickerHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  pickerBody: {
    gap: 8,
  },
  pickerSubBlock: {
    gap: 6,
  },
  smallActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  modelScroll: {
    maxHeight: 220,
    borderWidth: 1,
    borderRadius: 8,
  },
  modelScrollContent: {
    padding: 6,
    gap: 6,
  },
  modelRow: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 7,
    gap: 2,
  },
  modelRowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  modelRowLabel: {
    fontSize: 12,
    flex: 1,
  },
  modelBadgeGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  inlineTag: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  colorRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    paddingVertical: 2,
  },
  colorSwatchRing: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2,
    padding: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  colorSwatchDot: {
    width: 20,
    height: 20,
    borderRadius: 10,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  stickyFooterRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  footerBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
});
