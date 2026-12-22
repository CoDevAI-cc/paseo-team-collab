import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  getDefaultToneForEvent,
  getToneSpec,
  resolveDefaultMemberSoundPack,
  SOUND_ALERT_EVENT_KINDS,
  SOUND_PACK_IDS,
  SOUND_TONE_CATALOG,
  type HostSoundAlertSettings,
  type MemberSoundConfig,
  type RosterMemberStatus,
  type ShortTaskSoundMode,
  type SoundAlertEventKind,
  type SoundFocusPolicy,
  type SoundPackId,
  type SoundRule,
  type SoundRuleAction,
  type SoundRuleEventScope,
  type SoundScopeMode,
  type SoundSubagentPolicy,
  type SoundToneSpec,
  type SoundVoiceMode,
} from "../shared/contracts.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { ResponsiveSettingsRow, ResponsiveSettingsSelect } from "./settings-layout-primitives.js";
import { previewSoundPack, previewSoundTone } from "./sound-engine.js";
import {
  ActionButton,
  monoFontFamily,
  SegmentedTabs,
  type SegmentedOption,
} from "./ui-primitives.js";
import { isSoundDndActive, setSoundDndMinutes, useSoundPreferences } from "./web.js";

const VOLUME_PRESETS: readonly number[] = [0.25, 0.5, 0.75, 1.0];
const SHORT_TASK_THRESHOLD_MS_PRESETS: readonly number[] = [0, 15_000, 30_000, 60_000];
const LONG_TASK_THRESHOLD_MS_PRESETS: readonly number[] = [0, 60_000, 120_000, 300_000];

interface RuleDraftState {
  id: string | null;
  name: string;
  enabled: boolean;
  projects: string;
  labels: string;
  roles: string;
  keywords: string;
  minDurationSec: string;
  maxDurationSec: string;
  eventScope: SoundRuleEventScope;
  action: SoundRuleAction;
  toneId: string;
  packId: SoundPackId;
}

type TonePickerContext = {
  readonly kind: "memberEvent";
  readonly memberId: string;
  readonly eventKind: SoundAlertEventKind;
} | null;

export interface SoundSettingsSectionProps {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  members: readonly RosterMemberStatus[];
  defaultMemberId: string | null;
  hostSoundSettings: HostSoundAlertSettings;
  hostEditable: boolean;
  hostSaving: boolean;
  syncableSoundHosts: readonly TeamCollabHostEntry[];
  onSaveHostSoundSettings(next: HostSoundAlertSettings): Promise<boolean>;
}

function splitCommaInput(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

type SoundToneTranslationKey =
  | `sound.tone.${SoundAlertEventKind}`
  | "sound.tone.task.completed_short"
  | "sound.tone.task.completed_long";

function getToneSlotTranslationKey(spec: SoundToneSpec): SoundToneTranslationKey {
  const prefix = `${spec.packId}.`;
  const rawSlot = spec.id.startsWith(prefix) ? spec.id.slice(prefix.length) : spec.id;
  if (rawSlot === "task.completed.short") {
    return "sound.tone.task.completed_short";
  }
  if (rawSlot === "task.completed.long") {
    return "sound.tone.task.completed_long";
  }
  if (SOUND_ALERT_EVENT_KINDS.includes(rawSlot as SoundAlertEventKind)) {
    return `sound.tone.${rawSlot as SoundAlertEventKind}`;
  }
  return "sound.tone.task.completed";
}

function makeRuleId(): string {
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 7);
  return `rule_${timePart}_${randPart}`;
}

export const SoundSettingsSection = memo(function SoundSettingsSection({
  theme,
  layout,
  members,
  defaultMemberId,
  hostSoundSettings,
  hostEditable,
  hostSaving,
  syncableSoundHosts,
  onSaveHostSoundSettings,
}: SoundSettingsSectionProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);
  const [soundPrefs, updateSoundPrefs] = useSoundPreferences();

  const [nowMs, setNowMs] = useState(() => Date.now());
  const dndActive = isSoundDndActive(soundPrefs, nowMs);

  useEffect(() => {
    if (!dndActive) {
      return;
    }
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, [dndActive]);

  const dndRemainingMinutes = useMemo(() => {
    if (!isSoundDndActive(soundPrefs, nowMs) || typeof soundPrefs.dndUntil !== "number") {
      return 0;
    }
    return Math.max(1, Math.ceil((soundPrefs.dndUntil - nowMs) / 60_000));
  }, [nowMs, soundPrefs]);

  const enabledMembers = useMemo(() => members.filter((m) => m.enabled !== false), [members]);

  const voiceTargetChoices = useMemo(() => {
    const out: Array<{ id: string; label: string }> = enabledMembers.map((m) => ({
      id: m.id,
      label: `${m.name} (@${m.id})`,
    }));
    if (!out.some((item) => item.id === "system-bot")) {
      out.push({ id: "system-bot", label: t("sound.memberSystemBot") });
    }
    out.push({ id: "unclaimed", label: t("sound.memberUnclaimed") });
    return out;
  }, [enabledMembers, t]);

  const hasUserPickedVoiceMemberRef = useRef(false);
  const [selectedVoiceMemberId, setSelectedVoiceMemberId] = useState<string>(() => {
    if (defaultMemberId && voiceTargetChoices.some((c) => c.id === defaultMemberId)) {
      return defaultMemberId;
    }
    return voiceTargetChoices[0]?.id ?? "unclaimed";
  });

  useEffect(() => {
    const preferredId =
      defaultMemberId && voiceTargetChoices.some((c) => c.id === defaultMemberId)
        ? defaultMemberId
        : (enabledMembers[0]?.id ?? voiceTargetChoices[0]?.id ?? "unclaimed");

    if (!voiceTargetChoices.some((c) => c.id === selectedVoiceMemberId)) {
      setSelectedVoiceMemberId(preferredId);
      return;
    }
    if (
      !hasUserPickedVoiceMemberRef.current &&
      (selectedVoiceMemberId === "system-bot" || selectedVoiceMemberId === "unclaimed") &&
      preferredId !== selectedVoiceMemberId
    ) {
      setSelectedVoiceMemberId(preferredId);
    }
  }, [defaultMemberId, enabledMembers, selectedVoiceMemberId, voiceTargetChoices]);

  const [overridesExpanded, setOverridesExpanded] = useState(false);
  const [syncingAllHosts, setSyncingAllHosts] = useState(false);

  const [tonePickerContext, setTonePickerContext] = useState<TonePickerContext>(null);
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [ruleModalTonePickerOpen, setRuleModalTonePickerOpen] = useState(false);
  const [ruleDraft, setRuleDraft] = useState<RuleDraftState | null>(null);
  const [ruleFormError, setRuleFormError] = useState<string | null>(null);

  const volumePercent = Math.round(
    Math.max(0, Math.min(1, Number.isFinite(soundPrefs.volume) ? soundPrefs.volume : 0.7)) * 100,
  );

  const voiceModeOptions: readonly SegmentedOption<SoundVoiceMode>[] = useMemo(
    () => [
      { value: "self", label: t("sound.voiceModeSelf") },
      { value: "owner", label: t("sound.voiceModeOwner") },
    ],
    [t],
  );

  const focusPolicyOptions: readonly SegmentedOption<SoundFocusPolicy>[] = useMemo(
    () => [
      { value: "always", label: t("sound.focusAlways") },
      { value: "inactive_workspace", label: t("sound.focusInactiveWorkspace") },
      { value: "background_only", label: t("sound.focusBackgroundOnly") },
    ],
    [t],
  );

  const subagentPolicyOptions: readonly SegmentedOption<SoundSubagentPolicy>[] = useMemo(
    () => [
      { value: "all", label: t("sound.subagentAll") },
      { value: "waiting_only", label: t("sound.subagentWaitingOnly") },
      { value: "mute", label: t("sound.subagentMute") },
    ],
    [t],
  );

  const scopeModeOptions: readonly SegmentedOption<SoundScopeMode>[] = useMemo(
    () => [
      { value: "follow_notification_filter", label: t("sound.scopeFollowFilter") },
      { value: "custom", label: t("sound.scopeCustom") },
    ],
    [t],
  );

  const customScopeModeOptions: readonly SegmentedOption<"all" | "selected">[] = useMemo(
    () => [
      { value: "all", label: t("sound.customScopeModeAll") },
      { value: "selected", label: t("sound.customScopeModeSelected") },
    ],
    [t],
  );

  const shortTaskModeOptions: readonly SegmentedOption<ShortTaskSoundMode>[] = useMemo(
    () => [
      { value: "subtle", label: t("sound.shortModeSubtle") },
      { value: "mute", label: t("sound.shortModeMute") },
      { value: "normal", label: t("sound.shortModeNormal") },
    ],
    [t],
  );

  const shortThresholdOptions = useMemo(() => {
    const vals = new Set(SHORT_TASK_THRESHOLD_MS_PRESETS);
    vals.add(hostSoundSettings.shortTaskMaxMs);
    return Array.from(vals)
      .sort((a, b) => a - b)
      .map((msVal) => ({
        value: String(msVal),
        label:
          msVal <= 0
            ? t("sound.durationOff")
            : t("sound.durationSeconds", { seconds: Math.round(msVal / 1000) }),
      }));
  }, [hostSoundSettings.shortTaskMaxMs, t]);

  const longThresholdOptions = useMemo(() => {
    const vals = new Set(LONG_TASK_THRESHOLD_MS_PRESETS);
    vals.add(hostSoundSettings.longTaskMinMs);
    return Array.from(vals)
      .sort((a, b) => a - b)
      .map((msVal) => ({
        value: String(msVal),
        label:
          msVal <= 0
            ? t("sound.durationOff")
            : t("sound.durationSeconds", { seconds: Math.round(msVal / 1000) }),
      }));
  }, [hostSoundSettings.longTaskMinMs, t]);

  const ruleEventScopeOptions = useMemo(() => {
    const base: Array<{ value: SoundRuleEventScope; label: string }> = [
      { value: "all", label: t("sound.ruleScopeAll") },
      { value: "waiting", label: t("sound.ruleScopeWaiting") },
      { value: "task", label: t("sound.ruleScopeTask") },
    ];
    for (const kind of SOUND_ALERT_EVENT_KINDS) {
      base.push({ value: kind, label: t(`sound.tone.${kind}`) });
    }
    return base;
  }, [t]);

  const ruleActionOptions: readonly SegmentedOption<SoundRuleAction>[] = useMemo(
    () => [
      { value: "tone", label: t("sound.ruleActionKindTone") },
      { value: "pack", label: t("sound.ruleActionKindPack") },
      { value: "mute", label: t("sound.ruleActionKindMute") },
    ],
    [t],
  );

  const rulePackOptions = useMemo(
    () =>
      SOUND_PACK_IDS.map((packId) => ({
        value: packId,
        label: t(`sound.pack.${packId}.label`),
      })),
    [t],
  );

  const selectedMemberConfig: MemberSoundConfig = useMemo(() => {
    return (
      hostSoundSettings.memberConfigs?.[selectedVoiceMemberId] ?? {
        packId: null,
        eventTones: {},
      }
    );
  }, [hostSoundSettings.memberConfigs, selectedVoiceMemberId]);

  const autoMemberPack = resolveDefaultMemberSoundPack(selectedVoiceMemberId);
  const effectiveMemberPack: SoundPackId = selectedMemberConfig.packId ?? autoMemberPack;
  const overrideCount = useMemo(() => {
    const tones = selectedMemberConfig.eventTones ?? {};
    let count = 0;
    for (const kind of SOUND_ALERT_EVENT_KINDS) {
      if (tones[kind]) count += 1;
    }
    return count;
  }, [selectedMemberConfig.eventTones]);

  const formatToneLabel = useCallback(
    (toneId: string): string => {
      const spec = getToneSpec(toneId);
      if (!spec) {
        return toneId;
      }
      return t("sound.toneOptionFormat", {
        pack: t(`sound.pack.${spec.packId}.label`),
        event: t(getToneSlotTranslationKey(spec)),
      });
    },
    [t],
  );

  const commitHostSettings = useCallback(
    async (next: HostSoundAlertSettings): Promise<boolean> => {
      if (!hostEditable || hostSaving) {
        return false;
      }
      return onSaveHostSoundSettings(next);
    },
    [hostEditable, hostSaving, onSaveHostSoundSettings],
  );

  const updateMemberConfig = useCallback(
    (memberId: string, updater: (prev: MemberSoundConfig) => MemberSoundConfig) => {
      const prevCfg = hostSoundSettings.memberConfigs?.[memberId] ?? {
        packId: null,
        eventTones: {},
      };
      const nextCfg = updater(prevCfg);
      const nextConfigs = { ...hostSoundSettings.memberConfigs };
      const hasCustomTones = Object.keys(nextCfg.eventTones ?? {}).length > 0;
      if (!nextCfg.packId && !hasCustomTones) {
        delete nextConfigs[memberId];
      } else {
        nextConfigs[memberId] = nextCfg;
      }
      void commitHostSettings({
        ...DEFAULT_HOST_SOUND_ALERT_SETTINGS,
        ...hostSoundSettings,
        memberConfigs: nextConfigs,
      });
    },
    [commitHostSettings, hostSoundSettings],
  );

  const handleToggleCustomOwner = useCallback(
    (memberId: string) => {
      const set = new Set(soundPrefs.customScope.ownerIds);
      if (set.has(memberId)) {
        set.delete(memberId);
      } else {
        set.add(memberId);
      }
      updateSoundPrefs({
        customScope: {
          mode: "selected",
          ownerIds: Array.from(set).sort(),
        },
      });
    },
    [soundPrefs.customScope.ownerIds, updateSoundPrefs],
  );

  const customMemberChoices = useMemo(() => {
    const byId = new Map<string, string>();
    for (const m of members) {
      if (m.enabled === false && !soundPrefs.customScope.ownerIds.includes(m.id)) {
        continue;
      }
      byId.set(m.id, `${m.name} (@${m.id})`);
    }
    for (const selectedId of soundPrefs.customScope.ownerIds) {
      if (!byId.has(selectedId)) {
        byId.set(selectedId, `@${selectedId}`);
      }
    }
    return Array.from(byId.entries()).map(([id, label]) => ({ id, label }));
  }, [members, soundPrefs.customScope.ownerIds]);

  const handleOpenAddRule = useCallback(() => {
    setRuleFormError(null);
    setRuleModalTonePickerOpen(false);
    setTonePickerContext(null);
    setRuleDraft({
      id: null,
      name: "",
      enabled: true,
      projects: "",
      labels: "",
      roles: "",
      keywords: "",
      minDurationSec: "",
      maxDurationSec: "",
      eventScope: "all",
      action: "tone",
      toneId: getDefaultToneForEvent("chime", "task.completed").id,
      packId: "chime",
    });
    setRuleModalOpen(true);
  }, []);

  const handleOpenEditRule = useCallback((rule: SoundRule) => {
    setRuleFormError(null);
    setRuleModalTonePickerOpen(false);
    setTonePickerContext(null);
    setRuleDraft({
      id: rule.id,
      name: rule.name,
      enabled: rule.enabled,
      projects: (rule.projects ?? []).join(", "),
      labels: (rule.labels ?? []).join(", "),
      roles: (rule.roles ?? []).join(", "),
      keywords: (rule.keywords ?? []).join(", "),
      minDurationSec:
        rule.minDurationMs !== null && rule.minDurationMs !== undefined
          ? String(Math.round(rule.minDurationMs / 1000))
          : "",
      maxDurationSec:
        rule.maxDurationMs !== null && rule.maxDurationMs !== undefined
          ? String(Math.round(rule.maxDurationMs / 1000))
          : "",
      eventScope: rule.eventScope,
      action: rule.action,
      toneId: rule.toneId ?? getDefaultToneForEvent("chime", "task.completed").id,
      packId: rule.packId ?? "chime",
    });
    setRuleModalOpen(true);
  }, []);

  const handleSaveRule = useCallback(async () => {
    if (!ruleDraft) return;
    const trimmedName = ruleDraft.name.trim();
    if (!trimmedName) {
      setRuleFormError(t("sound.ruleValidationNameRequired"));
      return;
    }

    let minDurationMs: number | null = null;
    if (ruleDraft.minDurationSec.trim()) {
      const parsedMin = Number(ruleDraft.minDurationSec.trim());
      if (!Number.isFinite(parsedMin) || parsedMin < 0) {
        setRuleFormError(t("sound.ruleValidationDurationInvalid"));
        return;
      }
      minDurationMs = Math.round(parsedMin * 1000);
    }

    let maxDurationMs: number | null = null;
    if (ruleDraft.maxDurationSec.trim()) {
      const parsedMax = Number(ruleDraft.maxDurationSec.trim());
      if (!Number.isFinite(parsedMax) || parsedMax < 0) {
        setRuleFormError(t("sound.ruleValidationDurationInvalid"));
        return;
      }
      maxDurationMs = Math.round(parsedMax * 1000);
    }

    if (minDurationMs !== null && maxDurationMs !== null && maxDurationMs < minDurationMs) {
      setRuleFormError(t("sound.ruleValidationDurationInvalid"));
      return;
    }

    const nextRule: SoundRule = {
      id: ruleDraft.id ?? makeRuleId(),
      name: trimmedName,
      enabled: ruleDraft.enabled,
      projects: splitCommaInput(ruleDraft.projects),
      labels: splitCommaInput(ruleDraft.labels),
      roles: splitCommaInput(ruleDraft.roles),
      keywords: splitCommaInput(ruleDraft.keywords),
      minDurationMs,
      maxDurationMs,
      eventScope: ruleDraft.eventScope,
      action: ruleDraft.action,
      toneId: ruleDraft.action === "tone" ? ruleDraft.toneId : null,
      packId: ruleDraft.action === "pack" ? ruleDraft.packId : null,
    };

    const existingRules = hostSoundSettings.rules ?? [];
    const nextRules = ruleDraft.id
      ? existingRules.map((r) => (r.id === ruleDraft.id ? nextRule : r))
      : [...existingRules, nextRule];

    const saved = await commitHostSettings({
      ...hostSoundSettings,
      rules: nextRules,
    });
    if (saved) {
      setRuleModalOpen(false);
      setRuleDraft(null);
    }
  }, [commitHostSettings, hostSoundSettings, ruleDraft, t]);

  const handleMoveRule = useCallback(
    (index: number, delta: -1 | 1) => {
      const targetIdx = index + delta;
      const rules = [...(hostSoundSettings.rules ?? [])];
      if (targetIdx < 0 || targetIdx >= rules.length) return;
      const current = rules[index]!;
      rules[index] = rules[targetIdx]!;
      rules[targetIdx] = current;
      void commitHostSettings({
        ...hostSoundSettings,
        rules,
      });
    },
    [commitHostSettings, hostSoundSettings],
  );

  const handleDeleteRule = useCallback(
    (ruleId: string) => {
      const nextRules = (hostSoundSettings.rules ?? []).filter((r) => r.id !== ruleId);
      void commitHostSettings({
        ...hostSoundSettings,
        rules: nextRules,
      });
    },
    [commitHostSettings, hostSoundSettings],
  );

  const handleToggleRuleEnabled = useCallback(
    (ruleId: string, enabled: boolean) => {
      const nextRules = (hostSoundSettings.rules ?? []).map((r) =>
        r.id === ruleId ? { ...r, enabled } : r,
      );
      void commitHostSettings({
        ...hostSoundSettings,
        rules: nextRules,
      });
    },
    [commitHostSettings, hostSoundSettings],
  );

  const handleSyncAllHosts = useCallback(async () => {
    if (syncingAllHosts || syncableSoundHosts.length <= 1) {
      return;
    }
    setSyncingAllHosts(true);
    try {
      const settled = await Promise.allSettled(
        syncableSoundHosts.map((host) => host.syncSoundAlerts!(hostSoundSettings)),
      );
      let succeeded = 0;
      for (const item of settled) {
        if (item.status === "fulfilled" && item.value === true) {
          succeeded += 1;
        }
      }
      if (succeeded === syncableSoundHosts.length) {
        toast.show(t("sound.toastSyncedAll", { count: succeeded }), { variant: "success" });
      } else {
        toast.show(
          t("sound.toastSyncedPartial", {
            succeeded,
            total: syncableSoundHosts.length,
          }),
          { variant: "info" },
        );
      }
    } finally {
      setSyncingAllHosts(false);
    }
  }, [hostSoundSettings, syncableSoundHosts, syncingAllHosts, t, toast]);

  const formatRuleSummaryTags = useCallback(
    (rule: SoundRule): string[] => {
      const tags: string[] = [];
      if (rule.projects.length > 0) {
        tags.push(t("sound.ruleSummaryProjects", { value: rule.projects.join(", ") }));
      }
      if (rule.labels.length > 0) {
        tags.push(t("sound.ruleSummaryLabels", { value: rule.labels.join(", ") }));
      }
      if (rule.roles.length > 0) {
        tags.push(t("sound.ruleSummaryRoles", { value: rule.roles.join(", ") }));
      }
      if (rule.keywords.length > 0) {
        tags.push(t("sound.ruleSummaryKeywords", { value: rule.keywords.join(", ") }));
      }
      if (rule.minDurationMs !== null || rule.maxDurationMs !== null) {
        const minStr =
          rule.minDurationMs !== null ? `${Math.round(rule.minDurationMs / 1000)}s` : "0s";
        const maxStr =
          rule.maxDurationMs !== null ? `${Math.round(rule.maxDurationMs / 1000)}s` : "∞";
        tags.push(t("sound.ruleSummaryDuration", { value: `${minStr}–${maxStr}` }));
      }
      return tags;
    },
    [t],
  );

  const allToneChoices = useMemo(() => {
    return Object.values(SOUND_TONE_CATALOG);
  }, []);

  const handleSelectToneFromPicker = useCallback(
    (toneId: string | null) => {
      const ctx = tonePickerContext;
      setTonePickerContext(null);
      if (!ctx) return;
      updateMemberConfig(ctx.memberId, (prev) => {
        const nextTones = { ...prev.eventTones };
        if (!toneId) {
          delete nextTones[ctx.eventKind];
        } else {
          nextTones[ctx.eventKind] = toneId;
        }
        return { ...prev, eventTones: nextTones };
      });
    },
    [tonePickerContext, updateMemberConfig],
  );

  let ruleModalTitle = t("sound.ruleModalAddTitle");
  if (ruleModalTonePickerOpen) {
    ruleModalTitle = t("sound.ruleFieldTone");
  } else if (ruleDraft?.id) {
    ruleModalTitle = t("sound.ruleModalEditTitle");
  }

  return (
    <>
      <SettingsSection title={t("sound.sectionTitle")} info={t("sound.sectionInfo")}>
        <View style={styles.cardsStack}>
          <SettingsCard>
            <View style={styles.groupHeaderRow}>
              <Text style={[styles.groupHeaderTitle, { color: theme.colors.foreground }]}>
                {t("sound.deviceGroupHeading")}
              </Text>
            </View>

            <SettingsSwitch
              label={t("sound.enabledLabel")}
              hint={t("sound.enabledHint")}
              value={soundPrefs.enabled}
              onValueChange={(val) => updateSoundPrefs({ enabled: val })}
            />

            <SettingsSwitch
              label={t("sound.mutedLabel")}
              hint={t("sound.mutedHint")}
              value={soundPrefs.muted}
              onValueChange={(val) => updateSoundPrefs({ muted: val })}
            />

            <ResponsiveSettingsRow
              label={t("sound.dndLabel")}
              hint={
                dndActive
                  ? t("sound.dndActiveHint", { minutes: dndRemainingMinutes })
                  : t("sound.dndInactiveHint")
              }
              compact={layout.compact}
              theme={theme}
            >
              <View style={styles.inlineBtnGroup}>
                <ActionButton
                  label={t("sound.dnd30mAction")}
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => {
                    setSoundDndMinutes(30);
                    setNowMs(Date.now());
                  }}
                />
                <ActionButton
                  label={t("sound.dnd1hAction")}
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => {
                    setSoundDndMinutes(60);
                    setNowMs(Date.now());
                  }}
                />
                {dndActive ? (
                  <ActionButton
                    label={t("sound.dndResumeAction")}
                    variant="primary"
                    compactSize
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => {
                      setSoundDndMinutes(null);
                      setNowMs(Date.now());
                    }}
                  />
                ) : null}
              </View>
            </ResponsiveSettingsRow>

            <ResponsiveSettingsRow
              label={t("sound.volumeLabel")}
              hint={t("sound.volumeHint", { percent: volumePercent })}
              compact={layout.compact}
              theme={theme}
            >
              <View style={styles.inlineBtnGroup}>
                <ActionButton
                  accessibilityLabel={t("sound.volumeDownLabel")}
                  icon="Minus"
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() =>
                    updateSoundPrefs({
                      volume: Math.max(0, Math.round((soundPrefs.volume - 0.1) * 100) / 100),
                    })
                  }
                />
                {VOLUME_PRESETS.map((preset) => {
                  const pct = Math.round(preset * 100);
                  const selected = Math.abs(soundPrefs.volume - preset) < 0.03;
                  return (
                    <Pressable
                      key={pct}
                      accessibilityRole="button"
                      accessibilityLabel={`${pct}%`}
                      accessibilityState={{ selected }}
                      onPress={() => updateSoundPrefs({ volume: preset })}
                      style={({ pressed }) => [
                        styles.presetChip,
                        {
                          minHeight: layout.compact ? 36 : 28,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                        },
                        pressed && styles.pressedDim,
                      ]}
                    >
                      <Text
                        style={[
                          styles.presetChipText,
                          {
                            color: selected
                              ? theme.colors.foreground
                              : theme.colors.foregroundMuted,
                            fontFamily: mono,
                          },
                        ]}
                      >
                        {pct}%
                      </Text>
                    </Pressable>
                  );
                })}
                <ActionButton
                  accessibilityLabel={t("sound.volumeUpLabel")}
                  icon="Plus"
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() =>
                    updateSoundPrefs({
                      volume: Math.min(1, Math.round((soundPrefs.volume + 0.1) * 100) / 100),
                    })
                  }
                />
              </View>
            </ResponsiveSettingsRow>

            <ResponsiveSettingsRow
              label={t("sound.voiceModeLabel")}
              hint={t("sound.voiceModeHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<SoundVoiceMode>
                options={voiceModeOptions}
                value={soundPrefs.voiceMode}
                onChange={(val) => updateSoundPrefs({ voiceMode: val })}
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <ResponsiveSettingsRow
              label={t("sound.focusPolicyLabel")}
              hint={t("sound.focusPolicyHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<SoundFocusPolicy>
                options={focusPolicyOptions}
                value={soundPrefs.focusPolicy}
                onChange={(val) => updateSoundPrefs({ focusPolicy: val })}
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <ResponsiveSettingsRow
              label={t("sound.subagentPolicyLabel")}
              hint={t("sound.subagentPolicyHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<SoundSubagentPolicy>
                options={subagentPolicyOptions}
                value={soundPrefs.subagentPolicy}
                onChange={(val) => updateSoundPrefs({ subagentPolicy: val })}
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <ResponsiveSettingsRow
              label={t("sound.scopeModeLabel")}
              hint={t("sound.scopeModeHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<SoundScopeMode>
                options={scopeModeOptions}
                value={soundPrefs.scopeMode}
                onChange={(val) => updateSoundPrefs({ scopeMode: val })}
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            {soundPrefs.scopeMode === "custom" ? (
              <>
                <ResponsiveSettingsRow
                  label={t("sound.customScopeModeLabel")}
                  compact={layout.compact}
                  theme={theme}
                >
                  <SegmentedTabs<"all" | "selected">
                    options={customScopeModeOptions}
                    value={soundPrefs.customScope.mode}
                    onChange={(val) => updateSoundPrefs({ customScope: { mode: val } })}
                    theme={theme}
                    compactLayout={layout.compact}
                  />
                </ResponsiveSettingsRow>

                {soundPrefs.customScope.mode === "selected" ? (
                  <>
                    <View style={styles.chipsBlock}>
                      <View style={styles.chipsWrap}>
                        {customMemberChoices.map((choice) => {
                          const selected = soundPrefs.customScope.ownerIds.includes(choice.id);
                          return (
                            <Pressable
                              key={choice.id}
                              accessibilityRole="button"
                              accessibilityLabel={choice.label}
                              accessibilityState={{ selected }}
                              onPress={() => handleToggleCustomOwner(choice.id)}
                              style={({ pressed }) => [
                                styles.chipBtn,
                                {
                                  minHeight: layout.compact ? 36 : 28,
                                  backgroundColor: selected
                                    ? theme.colors.surface2
                                    : theme.colors.surface0,
                                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                                },
                                pressed && styles.pressedDim,
                              ]}
                            >
                              <Icon
                                name={selected ? "Check" : "UserCheck"}
                                size={12}
                                color={
                                  selected ? theme.colors.accent : theme.colors.foregroundMuted
                                }
                              />
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.chipText,
                                  {
                                    color: selected
                                      ? theme.colors.foreground
                                      : theme.colors.foregroundMuted,
                                  },
                                ]}
                              >
                                {choice.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>

                    <SettingsSwitch
                      label={t("sound.customScopeIncludeUnclaimed")}
                      value={soundPrefs.customScope.includeUnclaimed}
                      onValueChange={(val) =>
                        updateSoundPrefs({ customScope: { includeUnclaimed: val } })
                      }
                    />
                    <SettingsSwitch
                      label={t("sound.customScopeIncludeBot")}
                      value={soundPrefs.customScope.includeSystemBot}
                      onValueChange={(val) =>
                        updateSoundPrefs({ customScope: { includeSystemBot: val } })
                      }
                    />
                  </>
                ) : null}
              </>
            ) : null}
          </SettingsCard>

          {/* Host-scoped Member Voice Profiles */}
          <SettingsCard>
            <View
              style={[
                styles.groupHeaderRow,
                styles.groupHeaderBorder,
                { borderBottomColor: theme.colors.border },
              ]}
            >
              <View style={styles.groupHeaderTextCol}>
                <Text style={[styles.groupHeaderTitle, { color: theme.colors.foreground }]}>
                  {t("sound.memberVoiceHeading")}
                </Text>
                <Text style={[styles.groupHeaderHint, { color: theme.colors.foregroundMuted }]}>
                  {t("sound.memberVoiceHint")}
                </Text>
              </View>
            </View>

            <View style={styles.memberSectionBody}>
              {/* Member selector tabs */}
              <View style={styles.chipsWrap}>
                {voiceTargetChoices.map((choice) => {
                  const selected = choice.id === selectedVoiceMemberId;
                  return (
                    <Pressable
                      key={choice.id}
                      accessibilityRole="button"
                      accessibilityLabel={choice.label}
                      accessibilityState={{ selected }}
                      onPress={() => {
                        hasUserPickedVoiceMemberRef.current = true;
                        setSelectedVoiceMemberId(choice.id);
                      }}
                      style={({ pressed }) => [
                        styles.chipBtn,
                        {
                          minHeight: layout.compact ? 36 : 28,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                        },
                        pressed && styles.pressedDim,
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.chipText,
                          {
                            color: selected
                              ? theme.colors.foreground
                              : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {choice.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {/* Effective pack summary */}
              <View style={styles.effectivePackRow}>
                <Text style={[styles.effectivePackText, { color: theme.colors.foreground }]}>
                  {t("sound.memberEffectivePack", {
                    pack: `${t(`sound.pack.${effectiveMemberPack}.label`)}${
                      selectedMemberConfig.packId ? "" : ` · ${t("sound.memberDefaultPackSuffix")}`
                    }`,
                  })}
                </Text>
                {selectedMemberConfig.packId ? (
                  <ActionButton
                    label={t("sound.memberResetPackAction")}
                    variant="ghost"
                    compactSize
                    disabled={!hostEditable || hostSaving}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() =>
                      updateMemberConfig(selectedVoiceMemberId, (prev) => ({
                        ...prev,
                        packId: null,
                      }))
                    }
                  />
                ) : null}
              </View>

              {/* 6 Built-in Sound Packs */}
              <View style={styles.packGrid}>
                {SOUND_PACK_IDS.map((packId) => {
                  const packLabel = t(`sound.pack.${packId}.label`);
                  const packDesc = t(`sound.pack.${packId}.description`);
                  const isSelected = effectiveMemberPack === packId;
                  return (
                    <View
                      key={packId}
                      style={[
                        styles.packCard,
                        {
                          width: layout.compact ? "100%" : "48%",
                          backgroundColor: isSelected
                            ? theme.colors.surface2
                            : theme.colors.surface0,
                          borderColor: isSelected ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={packLabel}
                        accessibilityState={{ selected: isSelected, disabled: !hostEditable }}
                        disabled={!hostEditable || hostSaving}
                        onPress={() =>
                          updateMemberConfig(selectedVoiceMemberId, (prev) => ({
                            ...prev,
                            packId,
                          }))
                        }
                        style={({ pressed }) => [
                          styles.packCardMainBtn,
                          pressed && styles.pressedDim,
                        ]}
                      >
                        <View style={styles.packCardTitleRow}>
                          <Text
                            numberOfLines={1}
                            style={[styles.packCardTitle, { color: theme.colors.foreground }]}
                          >
                            {packLabel}
                          </Text>
                          {isSelected ? (
                            <Icon name="Check" size={14} color={theme.colors.accent} />
                          ) : null}
                        </View>
                        <Text
                          numberOfLines={2}
                          style={[styles.packCardDesc, { color: theme.colors.foregroundMuted }]}
                        >
                          {packDesc}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`${t("sound.previewAction")} ${packLabel}`}
                        onPress={() => void previewSoundPack(packId)}
                        style={({ pressed }) => [
                          styles.packPreviewBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface1,
                          },
                          pressed && styles.pressedDim,
                        ]}
                      >
                        <Icon name="Play" size={12} color={theme.colors.foregroundMuted} />
                        <Text style={[styles.packPreviewText, { color: theme.colors.foreground }]}>
                          {t("sound.previewAction")}
                        </Text>
                      </Pressable>
                    </View>
                  );
                })}
              </View>

              {/* Collapsible 11-Event Tone Overrides */}
              <View style={[styles.overridesBox, { borderColor: theme.colors.border }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: overridesExpanded }}
                  onPress={() => setOverridesExpanded((prev) => !prev)}
                  style={({ pressed }) => [styles.overridesHeaderBtn, pressed && styles.pressedDim]}
                >
                  <Icon
                    name={overridesExpanded ? "ChevronDown" : "ChevronRight"}
                    size={14}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text style={[styles.overridesHeaderText, { color: theme.colors.foreground }]}>
                    {t("sound.eventOverridesToggle", { count: overrideCount })}
                  </Text>
                </Pressable>

                {overridesExpanded ? (
                  <View style={styles.overridesList}>
                    {SOUND_ALERT_EVENT_KINDS.map((eventKind, idx) => {
                      const customToneId = selectedMemberConfig.eventTones?.[eventKind] ?? null;
                      const effectiveToneId =
                        customToneId ?? getDefaultToneForEvent(effectiveMemberPack, eventKind).id;
                      return (
                        <View
                          key={eventKind}
                          style={[
                            styles.overrideRow,
                            {
                              borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                              borderTopColor: theme.colors.border,
                            },
                          ]}
                        >
                          <View style={styles.overrideInfoCol}>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.overrideEventTitle,
                                { color: theme.colors.foreground },
                              ]}
                            >
                              {t(`sound.tone.${eventKind}`)}
                            </Text>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.overrideToneSub,
                                {
                                  color: customToneId
                                    ? theme.colors.accent
                                    : theme.colors.foregroundMuted,
                                },
                              ]}
                            >
                              {customToneId
                                ? formatToneLabel(customToneId)
                                : t("sound.toneFollowPack")}
                            </Text>
                          </View>

                          <View style={styles.overrideActions}>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t(`sound.tone.${eventKind}`)}
                              disabled={!hostEditable || hostSaving}
                              onPress={() =>
                                setTonePickerContext({
                                  kind: "memberEvent",
                                  memberId: selectedVoiceMemberId,
                                  eventKind,
                                })
                              }
                              style={({ pressed }) => [
                                styles.smallPillBtn,
                                {
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface0,
                                },
                                pressed && styles.pressedDim,
                              ]}
                            >
                              <Icon
                                name="SlidersHorizontal"
                                size={12}
                                color={theme.colors.foregroundMuted}
                              />
                              <Icon
                                name="ChevronDown"
                                size={12}
                                color={theme.colors.foregroundMuted}
                              />
                            </Pressable>

                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t("sound.tonePreviewLabel")}
                              onPress={() => void previewSoundTone(effectiveToneId)}
                              style={({ pressed }) => [
                                styles.smallIconBtn,
                                {
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface0,
                                },
                                pressed && styles.pressedDim,
                              ]}
                            >
                              <Icon name="Play" size={12} color={theme.colors.foreground} />
                            </Pressable>

                            {customToneId ? (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={t("sound.toneResetAction")}
                                disabled={!hostEditable || hostSaving}
                                onPress={() =>
                                  updateMemberConfig(selectedVoiceMemberId, (prev) => {
                                    const nextTones = { ...prev.eventTones };
                                    delete nextTones[eventKind];
                                    return { ...prev, eventTones: nextTones };
                                  })
                                }
                                style={({ pressed }) => [
                                  styles.smallPillBtn,
                                  {
                                    borderColor: theme.colors.border,
                                    backgroundColor: theme.colors.surface0,
                                  },
                                  pressed && styles.pressedDim,
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.smallPillBtnText,
                                    { color: theme.colors.foregroundMuted },
                                  ]}
                                >
                                  {t("sound.toneResetAction")}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            </View>
          </SettingsCard>

          {/* Duration Tiering */}
          <SettingsCard>
            <View
              style={[
                styles.groupHeaderRow,
                styles.groupHeaderBorder,
                { borderBottomColor: theme.colors.border },
              ]}
            >
              <View style={styles.groupHeaderTextCol}>
                <Text style={[styles.groupHeaderTitle, { color: theme.colors.foreground }]}>
                  {t("sound.durationHeading")}
                </Text>
                <Text style={[styles.groupHeaderHint, { color: theme.colors.foregroundMuted }]}>
                  {t("sound.durationHint")}
                </Text>
              </View>
            </View>

            <ResponsiveSettingsSelect
              label={t("sound.shortTaskMaxLabel")}
              hint={t("sound.shortTaskMaxHint")}
              value={String(hostSoundSettings.shortTaskMaxMs)}
              options={shortThresholdOptions}
              disabled={!hostEditable || hostSaving}
              compact={layout.compact}
              theme={theme}
              onValueChange={(val) => {
                const parsed = Number.parseInt(val, 10);
                if (Number.isFinite(parsed) && parsed >= 0) {
                  void commitHostSettings({
                    ...hostSoundSettings,
                    shortTaskMaxMs: parsed,
                  });
                }
              }}
            />

            <ResponsiveSettingsRow
              label={t("sound.shortTaskModeLabel")}
              hint={t("sound.shortTaskModeHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<ShortTaskSoundMode>
                options={shortTaskModeOptions}
                value={hostSoundSettings.shortTaskMode}
                disabled={!hostEditable || hostSaving}
                onChange={(val) =>
                  void commitHostSettings({
                    ...hostSoundSettings,
                    shortTaskMode: val,
                  })
                }
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <ResponsiveSettingsSelect
              label={t("sound.longTaskMinLabel")}
              hint={t("sound.longTaskMinHint")}
              value={String(hostSoundSettings.longTaskMinMs)}
              options={longThresholdOptions}
              disabled={!hostEditable || hostSaving}
              compact={layout.compact}
              theme={theme}
              onValueChange={(val) => {
                const parsed = Number.parseInt(val, 10);
                if (Number.isFinite(parsed) && parsed >= 0) {
                  void commitHostSettings({
                    ...hostSoundSettings,
                    longTaskMinMs: parsed,
                  });
                }
              }}
            />
          </SettingsCard>

          {/* Structured Task Rules */}
          <SettingsCard>
            <View
              style={[
                styles.groupHeaderRow,
                styles.groupHeaderBorder,
                { borderBottomColor: theme.colors.border },
              ]}
            >
              <View style={styles.groupHeaderTextCol}>
                <Text style={[styles.groupHeaderTitle, { color: theme.colors.foreground }]}>
                  {t("sound.rulesHeading")}
                </Text>
                <Text style={[styles.groupHeaderHint, { color: theme.colors.foregroundMuted }]}>
                  {t("sound.rulesHint")}
                </Text>
              </View>
              <ActionButton
                label={t("sound.addRuleAction")}
                icon="Plus"
                variant="secondary"
                compactSize
                disabled={!hostEditable || hostSaving}
                theme={theme}
                compactLayout={layout.compact}
                onPress={handleOpenAddRule}
              />
            </View>

            {(hostSoundSettings.rules ?? []).length === 0 ? (
              <View style={styles.emptyRulesBox}>
                <Text style={[styles.emptyRulesText, { color: theme.colors.foregroundMuted }]}>
                  {t("sound.rulesEmpty")}
                </Text>
              </View>
            ) : (
              (hostSoundSettings.rules ?? []).map((rule, index) => {
                const condTags = formatRuleSummaryTags(rule);
                let actionLabel = t("sound.ruleActionMute");
                if (rule.action === "pack" && rule.packId) {
                  actionLabel = t("sound.ruleActionPack", {
                    pack: t(`sound.pack.${rule.packId}.label`),
                  });
                } else if (rule.action === "tone" && rule.toneId) {
                  actionLabel = t("sound.ruleActionTone", {
                    tone: formatToneLabel(rule.toneId),
                  });
                }

                return (
                  <View
                    key={rule.id}
                    style={[
                      styles.ruleRow,
                      {
                        borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
                        borderTopColor: theme.colors.border,
                      },
                    ]}
                  >
                    <View style={styles.ruleMainCol}>
                      <View style={styles.ruleTopLine}>
                        <Switch
                          value={rule.enabled}
                          disabled={!hostEditable || hostSaving}
                          onValueChange={(val) => handleToggleRuleEnabled(rule.id, val)}
                        />
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.ruleNameText,
                            {
                              color: rule.enabled
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
                            },
                          ]}
                        >
                          {rule.name}
                        </Text>
                      </View>

                      <View style={styles.ruleTagsWrap}>
                        <View
                          style={[
                            styles.ruleTagChip,
                            {
                              backgroundColor: theme.colors.surface2,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Text style={[styles.ruleTagText, { color: theme.colors.foreground }]}>
                            {actionLabel}
                          </Text>
                        </View>
                        {condTags.map((tag) => (
                          <View
                            key={tag}
                            style={[
                              styles.ruleTagChip,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[styles.ruleTagText, { color: theme.colors.foregroundMuted }]}
                            >
                              {tag}
                            </Text>
                          </View>
                        ))}
                      </View>
                    </View>

                    <View style={styles.ruleBtnsCol}>
                      <ActionButton
                        accessibilityLabel={t("sound.ruleMoveUpLabel")}
                        icon="ArrowUp"
                        variant="ghost"
                        compactSize
                        disabled={!hostEditable || hostSaving || index === 0}
                        theme={theme}
                        compactLayout={layout.compact}
                        onPress={() => handleMoveRule(index, -1)}
                      />
                      <ActionButton
                        accessibilityLabel={t("sound.ruleMoveDownLabel")}
                        icon="ArrowDown"
                        variant="ghost"
                        compactSize
                        disabled={
                          !hostEditable ||
                          hostSaving ||
                          index >= (hostSoundSettings.rules?.length ?? 0) - 1
                        }
                        theme={theme}
                        compactLayout={layout.compact}
                        onPress={() => handleMoveRule(index, 1)}
                      />
                      <ActionButton
                        accessibilityLabel={t("sound.ruleEditAction")}
                        icon="Pencil"
                        variant="outline"
                        compactSize
                        disabled={!hostEditable || hostSaving}
                        theme={theme}
                        compactLayout={layout.compact}
                        onPress={() => handleOpenEditRule(rule)}
                      />
                      <ActionButton
                        accessibilityLabel={t("sound.ruleDeleteAction")}
                        icon="Trash2"
                        variant="ghost"
                        compactSize
                        disabled={!hostEditable || hostSaving}
                        theme={theme}
                        compactLayout={layout.compact}
                        onPress={() => handleDeleteRule(rule.id)}
                      />
                    </View>
                  </View>
                );
              })
            )}
          </SettingsCard>

          {/* Multi-host sync */}
          {syncableSoundHosts.length > 1 ? (
            <SettingsCard>
              <SettingsAction
                label={t("sound.syncHostsLabel")}
                hint={t("sound.syncHostsHint")}
                actionLabel={
                  syncingAllHosts ? t("sound.syncingHostsAction") : t("sound.syncHostsAction")
                }
                disabled={!hostEditable || hostSaving || syncingAllHosts}
                onPress={() => void handleSyncAllHosts()}
              />
            </SettingsCard>
          ) : null}
        </View>
      </SettingsSection>

      {/* Rule Editor Modal (single modal with inline tone picker subview) */}
      {ruleModalOpen && ruleDraft ? (
        <Modal
          title={ruleModalTitle}
          open={ruleModalOpen}
          onOpenChange={(open) => {
            if (!open && !hostSaving) {
              setRuleModalTonePickerOpen(false);
              setRuleModalOpen(false);
            }
          }}
        >
          <Modal.Content
            style={{ backgroundColor: theme.colors.surface0 }}
            contentContainerStyle={styles.modalContent}
          >
            {ruleModalTonePickerOpen ? (
              <>
                <ActionButton
                  label={t("sidebarRow.menuBackToActions")}
                  icon="ArrowLeft"
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => setRuleModalTonePickerOpen(false)}
                />
                <View style={styles.tonePickerList}>
                  {allToneChoices.map((spec) => (
                    <View
                      key={spec.id}
                      style={[
                        styles.tonePickerRow,
                        {
                          borderColor:
                            ruleDraft.toneId === spec.id
                              ? theme.colors.accent
                              : theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => {
                          setRuleDraft((prev) => (prev ? { ...prev, toneId: spec.id } : prev));
                          setRuleModalTonePickerOpen(false);
                        }}
                        style={({ pressed }) => [
                          styles.tonePickerRowBtn,
                          pressed && styles.pressedDim,
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.tonePickerText, { color: theme.colors.foreground }]}
                        >
                          {formatToneLabel(spec.id)}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("sound.tonePreviewLabel")}
                        onPress={() => void previewSoundTone(spec.id)}
                        style={({ pressed }) => [
                          styles.smallIconBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                          },
                          pressed && styles.pressedDim,
                        ]}
                      >
                        <Icon name="Play" size={12} color={theme.colors.foreground} />
                      </Pressable>
                    </View>
                  ))}
                </View>
              </>
            ) : (
              <>
                {ruleFormError ? (
                  <View
                    style={[
                      styles.errorBanner,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.statusDanger,
                      },
                    ]}
                  >
                    <Text style={[styles.errorBannerText, { color: theme.colors.statusDanger }]}>
                      {ruleFormError}
                    </Text>
                  </View>
                ) : null}

                <View style={styles.fieldBlock}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("sound.ruleFieldName")}
                  </Text>
                  <TextInput
                    value={ruleDraft.name}
                    onChangeText={(name) => {
                      setRuleFormError(null);
                      setRuleDraft((prev) => (prev ? { ...prev, name } : prev));
                    }}
                    placeholder={t("sound.ruleFieldNamePlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </View>

                <View style={styles.fieldBlock}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("sound.ruleFieldProjects")}
                  </Text>
                  <TextInput
                    value={ruleDraft.projects}
                    onChangeText={(projects) =>
                      setRuleDraft((prev) => (prev ? { ...prev, projects } : prev))
                    }
                    placeholder={t("sound.ruleFieldProjectsPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </View>

                <View style={layout.compact ? styles.twoColStack : styles.twoColRow}>
                  <View style={[styles.fieldBlock, !layout.compact && styles.colFlex]}>
                    <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                      {t("sound.ruleFieldLabels")}
                    </Text>
                    <TextInput
                      value={ruleDraft.labels}
                      onChangeText={(labels) =>
                        setRuleDraft((prev) => (prev ? { ...prev, labels } : prev))
                      }
                      placeholder={t("sound.ruleFieldLabelsPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                          color: theme.colors.foreground,
                        },
                      ]}
                    />
                  </View>
                  <View style={[styles.fieldBlock, !layout.compact && styles.colFlex]}>
                    <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                      {t("sound.ruleFieldRoles")}
                    </Text>
                    <TextInput
                      value={ruleDraft.roles}
                      onChangeText={(roles) =>
                        setRuleDraft((prev) => (prev ? { ...prev, roles } : prev))
                      }
                      placeholder={t("sound.ruleFieldRolesPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                          color: theme.colors.foreground,
                        },
                      ]}
                    />
                  </View>
                </View>

                <View style={styles.fieldBlock}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("sound.ruleFieldKeywords")}
                  </Text>
                  <TextInput
                    value={ruleDraft.keywords}
                    onChangeText={(keywords) =>
                      setRuleDraft((prev) => (prev ? { ...prev, keywords } : prev))
                    }
                    placeholder={t("sound.ruleFieldKeywordsPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </View>

                <View style={layout.compact ? styles.twoColStack : styles.twoColRow}>
                  <View style={[styles.fieldBlock, !layout.compact && styles.colFlex]}>
                    <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                      {t("sound.ruleFieldMinDuration")}
                    </Text>
                    <TextInput
                      value={ruleDraft.minDurationSec}
                      keyboardType="decimal-pad"
                      onChangeText={(minDurationSec) => {
                        setRuleFormError(null);
                        setRuleDraft((prev) => (prev ? { ...prev, minDurationSec } : prev));
                      }}
                      placeholder={t("sound.ruleFieldDurationPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                          color: theme.colors.foreground,
                          fontFamily: mono,
                        },
                      ]}
                    />
                  </View>
                  <View style={[styles.fieldBlock, !layout.compact && styles.colFlex]}>
                    <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                      {t("sound.ruleFieldMaxDuration")}
                    </Text>
                    <TextInput
                      value={ruleDraft.maxDurationSec}
                      keyboardType="decimal-pad"
                      onChangeText={(maxDurationSec) => {
                        setRuleFormError(null);
                        setRuleDraft((prev) => (prev ? { ...prev, maxDurationSec } : prev));
                      }}
                      placeholder={t("sound.ruleFieldDurationPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                          color: theme.colors.foreground,
                          fontFamily: mono,
                        },
                      ]}
                    />
                  </View>
                </View>

                <ResponsiveSettingsSelect
                  label={t("sound.ruleFieldEventScope")}
                  value={ruleDraft.eventScope}
                  options={ruleEventScopeOptions}
                  compact={layout.compact}
                  theme={theme}
                  onValueChange={(eventScope) =>
                    setRuleDraft((prev) => (prev ? { ...prev, eventScope } : prev))
                  }
                />

                <View style={styles.fieldBlock}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                    {t("sound.ruleFieldAction")}
                  </Text>
                  <SegmentedTabs<SoundRuleAction>
                    options={ruleActionOptions}
                    value={ruleDraft.action}
                    onChange={(action) =>
                      setRuleDraft((prev) => (prev ? { ...prev, action } : prev))
                    }
                    theme={theme}
                    compactLayout={layout.compact}
                  />
                </View>

                {ruleDraft.action === "tone" ? (
                  <View style={styles.fieldBlock}>
                    <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                      {t("sound.ruleFieldTone")}
                    </Text>
                    <View style={styles.toneSelectRow}>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setRuleModalTonePickerOpen(true)}
                        style={({ pressed }) => [
                          styles.tonePickerTrigger,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: theme.colors.border,
                          },
                          pressed && styles.pressedDim,
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.tonePickerText, { color: theme.colors.foreground }]}
                        >
                          {formatToneLabel(ruleDraft.toneId)}
                        </Text>
                        <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
                      </Pressable>
                      <ActionButton
                        label={t("sound.previewAction")}
                        icon="Play"
                        variant="secondary"
                        compactSize
                        theme={theme}
                        compactLayout={layout.compact}
                        onPress={() => void previewSoundTone(ruleDraft.toneId)}
                      />
                    </View>
                  </View>
                ) : null}

                {ruleDraft.action === "pack" ? (
                  <View style={styles.fieldBlock}>
                    <ResponsiveSettingsSelect
                      label={t("sound.ruleFieldPack")}
                      value={ruleDraft.packId}
                      options={rulePackOptions}
                      compact={layout.compact}
                      theme={theme}
                      onValueChange={(packId) =>
                        setRuleDraft((prev) => (prev ? { ...prev, packId } : prev))
                      }
                    />
                    <View style={styles.inlineBtnGroup}>
                      <ActionButton
                        label={t("sound.previewAction")}
                        icon="Play"
                        variant="secondary"
                        compactSize
                        theme={theme}
                        compactLayout={layout.compact}
                        onPress={() => void previewSoundPack(ruleDraft.packId)}
                      />
                    </View>
                  </View>
                ) : null}

                <View style={styles.modalActionsRow}>
                  <ActionButton
                    label={t("sound.ruleCancelAction")}
                    variant="secondary"
                    disabled={hostSaving}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => {
                      setRuleModalTonePickerOpen(false);
                      setRuleModalOpen(false);
                    }}
                    style={styles.modalBtnFlex}
                  />
                  <ActionButton
                    label={t("sound.ruleSaveAction")}
                    variant="primary"
                    disabled={hostSaving}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => void handleSaveRule()}
                    style={styles.modalBtnFlex}
                  />
                </View>
              </>
            )}
          </Modal.Content>
        </Modal>
      ) : null}

      {/* Member Event Tone Picker Modal (mutually exclusive with Rule Editor Modal) */}
      {!ruleModalOpen && tonePickerContext !== null ? (
        <Modal
          title={t(`sound.tone.${tonePickerContext.eventKind}`)}
          open={!ruleModalOpen && tonePickerContext !== null}
          onOpenChange={(open) => {
            if (!open) {
              setTonePickerContext(null);
            }
          }}
        >
          <Modal.Content
            style={{ backgroundColor: theme.colors.surface0 }}
            contentContainerStyle={styles.modalContent}
          >
            <ActionButton
              label={t("sound.toneFollowPack")}
              variant="outline"
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => handleSelectToneFromPicker(null)}
            />

            <View style={styles.tonePickerList}>
              {allToneChoices.map((spec) => (
                <View
                  key={spec.id}
                  style={[
                    styles.tonePickerRow,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => handleSelectToneFromPicker(spec.id)}
                    style={({ pressed }) => [styles.tonePickerRowBtn, pressed && styles.pressedDim]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.tonePickerText, { color: theme.colors.foreground }]}
                    >
                      {formatToneLabel(spec.id)}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("sound.tonePreviewLabel")}
                    onPress={() => void previewSoundTone(spec.id)}
                    style={({ pressed }) => [
                      styles.smallIconBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                      },
                      pressed && styles.pressedDim,
                    ]}
                  >
                    <Icon name="Play" size={12} color={theme.colors.foreground} />
                  </Pressable>
                </View>
              ))}
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
});

const styles = StyleSheet.create({
  cardsStack: {
    gap: 16,
  },
  groupHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  groupHeaderBorder: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  groupHeaderTextCol: {
    flex: 1,
    gap: 4,
  },
  groupHeaderTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  groupHeaderHint: {
    fontSize: 12,
    lineHeight: 16,
  },
  inlineBtnGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  presetChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  presetChipText: {
    fontSize: 12,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  chipsBlock: {
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  chipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  chipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  chipText: {
    fontSize: 12,
    fontWeight: "500",
  },
  memberSectionBody: {
    padding: 16,
    gap: 12,
  },
  effectivePackRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  effectivePackText: {
    fontSize: 12,
    fontWeight: "500",
    flex: 1,
  },
  packGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  packCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  packCardMainBtn: {
    gap: 4,
  },
  packCardTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  packCardTitle: {
    fontSize: 13,
    fontWeight: "600",
    flex: 1,
  },
  packCardDesc: {
    fontSize: 12,
    lineHeight: 16,
  },
  packPreviewBtn: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  packPreviewText: {
    fontSize: 11,
    fontWeight: "500",
  },
  overridesBox: {
    borderRadius: 10,
    borderWidth: 1,
    overflow: "hidden",
  },
  overridesHeaderBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  overridesHeaderText: {
    fontSize: 12,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  overridesList: {
    paddingHorizontal: 12,
  },
  overrideRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingVertical: 8,
  },
  overrideInfoCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  overrideEventTitle: {
    fontSize: 12,
    fontWeight: "500",
  },
  overrideToneSub: {
    fontSize: 11,
  },
  overrideActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  smallPillBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
  },
  smallPillBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  smallIconBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyRulesBox: {
    paddingHorizontal: 16,
    paddingVertical: 16,
  },
  emptyRulesText: {
    fontSize: 12,
  },
  ruleRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  ruleMainCol: {
    flex: 1,
    minWidth: 0,
    gap: 8,
  },
  ruleTopLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  ruleNameText: {
    fontSize: 13,
    fontWeight: "500",
    flex: 1,
  },
  ruleTagsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  ruleTagChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
  },
  ruleTagText: {
    fontSize: 11,
  },
  ruleBtnsCol: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  modalContent: {
    padding: 20,
    gap: 16,
  },
  errorBanner: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
  },
  errorBannerText: {
    fontSize: 12,
    lineHeight: 18,
  },
  fieldBlock: {
    gap: 8,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  input: {
    minHeight: 40,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
  },
  twoColRow: {
    flexDirection: "row",
    gap: 12,
  },
  twoColStack: {
    flexDirection: "column",
    gap: 12,
  },
  colFlex: {
    flex: 1,
    minWidth: 0,
  },
  toneSelectRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  tonePickerTrigger: {
    flex: 1,
    minHeight: 40,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  tonePickerText: {
    fontSize: 13,
    flex: 1,
  },
  tonePickerList: {
    gap: 8,
  },
  tonePickerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  tonePickerRowBtn: {
    flex: 1,
    paddingVertical: 4,
  },
  modalActionsRow: {
    flexDirection: "row",
    gap: 12,
    paddingTop: 4,
  },
  modalBtnFlex: {
    flex: 1,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
