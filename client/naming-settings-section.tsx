import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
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
  DETERMINISTIC_NAMING_VARS,
  MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS,
  MAX_NAMING_TEMPLATE_CHARS,
  NAMING_PRESET_IDS,
  NAMING_PRESETS,
  renderNamingTemplate,
  resolveEffectiveNamingRule,
  SEMANTIC_NAMING_SLOTS,
  teamCollabNamingPreviewRpc,
  teamCollabNamingStatusRpc,
  type HostNamingSettings,
  type NamingLanguage,
  type NamingModelOverride,
  type NamingPresetId,
  type NamingPresetOrCustom,
  type NamingProjectOverride,
  type NamingTargetKind,
  type NamingTargetLanguage,
  type TeamCollabNamingPreviewOutput,
  type TeamCollabNamingStatusOutput,
} from "../shared/contracts.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { ResponsiveSettingsRow, ResponsiveSettingsSelect } from "./settings-layout-primitives.js";
import {
  ActionButton,
  monoFontFamily,
  SegmentedTabs,
  StatusTag,
  type SegmentedOption,
} from "./ui-primitives.js";

export interface NamingSettingsSectionProps {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  hostNamingSettings: HostNamingSettings;
  hostEditable: boolean;
  hostSaving: boolean;
  syncableNamingHosts: readonly TeamCollabHostEntry[];
  onSaveHostNamingSettings(next: HostNamingSettings): Promise<boolean>;
}

type NamingSectionTab = "workspace" | "agent" | "projects";

const INHERIT_MODEL_VALUE = "__inherit__" as const;

function encodeModelChoice(override: NamingModelOverride | null | undefined): string {
  if (!override?.provider) return INHERIT_MODEL_VALUE;
  return override.model ? `${override.provider}/${override.model}` : override.provider;
}

function decodeModelChoice(raw: string): NamingModelOverride | null {
  if (!raw || raw === INHERIT_MODEL_VALUE) return null;
  const slashIdx = raw.indexOf("/");
  if (slashIdx <= 0) {
    return { provider: raw, model: null, thinkingOptionId: null };
  }
  return {
    provider: raw.slice(0, slashIdx),
    model: raw.slice(slashIdx + 1) || null,
    thinkingOptionId: null,
  };
}

interface ProjectOverrideDraft {
  id: string | null;
  projectId: string;
  projectName: string;
  rootPath: string;
  enabledMode: "inherit" | "enabled" | "disabled";
  language: NamingTargetLanguage;
  modelChoice: string;
  modelThinkingOptionId: string | null;
  wsEnabledMode: "inherit" | "enabled" | "disabled";
  wsLanguage: NamingTargetLanguage;
  wsTemplate: string;
  wsExtra: string;
  agEnabledMode: "inherit" | "enabled" | "disabled";
  agInheritWsMode: "inherit" | "yes" | "no";
  agLanguage: NamingTargetLanguage;
  agTemplate: string;
  agExtra: string;
  agSubagentsMode: "inherit" | "yes" | "no";
}

function matchNamingPresetId(template: string): NamingPresetOrCustom {
  const found = NAMING_PRESET_IDS.find((id) => NAMING_PRESETS[id].template === template);
  return found ?? "custom";
}

function boolToTriState(val: boolean | null | undefined): "inherit" | "enabled" | "disabled" {
  if (val === true) return "enabled";
  if (val === false) return "disabled";
  return "inherit";
}

function triStateToBool(mode: "inherit" | "enabled" | "disabled"): boolean | null {
  if (mode === "enabled") return true;
  if (mode === "disabled") return false;
  return null;
}

function boolToYesNoMode(val: boolean | null | undefined): "inherit" | "yes" | "no" {
  if (val === true) return "yes";
  if (val === false) return "no";
  return "inherit";
}

function yesNoModeToBool(mode: "inherit" | "yes" | "no"): boolean | null {
  if (mode === "yes") return true;
  if (mode === "no") return false;
  return null;
}

export const NamingSettingsSection = memo(function NamingSettingsSection({
  theme,
  layout,
  hostNamingSettings,
  hostEditable,
  hostSaving,
  syncableNamingHosts,
  onSaveHostNamingSettings,
}: NamingSettingsSectionProps) {
  const { t, locale } = useTeamCollabTranslation();
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);
  const fetchNamingStatus = useRpc(teamCollabNamingStatusRpc);
  const runNamingPreview = useRpc(teamCollabNamingPreviewRpc);

  const [activeTab, setActiveTab] = useState<NamingSectionTab>("workspace");
  const [runtimeStatus, setRuntimeStatus] = useState<TeamCollabNamingStatusOutput | null>(null);
  const [syncingAllHosts, setSyncingAllHosts] = useState(false);

  const [wsTemplateDraft, setWsTemplateDraft] = useState(hostNamingSettings.workspace.template);
  const [wsExtraDraft, setWsExtraDraft] = useState(hostNamingSettings.workspace.extraInstructions);
  const [agTemplateDraft, setAgTemplateDraft] = useState(hostNamingSettings.agent.template);
  const [agExtraDraft, setAgExtraDraft] = useState(hostNamingSettings.agent.extraInstructions);

  const isComposingRef = useRef(false);

  const [samplePrompt, setSamplePrompt] = useState(() =>
    locale === "zh-CN"
      ? "修复 OAuth 登录回调在刷新 token 时偶尔超时的问题"
      : "Fix OAuth login callback timeout when refreshing access token",
  );
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewOutput, setPreviewOutput] = useState<TeamCollabNamingPreviewOutput | null>(null);
  const [previewTarget, setPreviewTarget] = useState<NamingTargetKind>("workspace");

  const [overrideModalOpen, setOverrideModalOpen] = useState(false);
  const [overrideDraft, setOverrideDraft] = useState<ProjectOverrideDraft | null>(null);

  const prevRemoteDraftsRef = useRef({
    wsTemplate: hostNamingSettings.workspace.template,
    wsExtra: hostNamingSettings.workspace.extraInstructions,
    agTemplate: hostNamingSettings.agent.template,
    agExtra: hostNamingSettings.agent.extraInstructions,
  });

  useEffect(() => {
    const prev = prevRemoteDraftsRef.current;
    if (hostNamingSettings.workspace.template !== prev.wsTemplate) {
      prev.wsTemplate = hostNamingSettings.workspace.template;
      setWsTemplateDraft(hostNamingSettings.workspace.template);
    }
    if (hostNamingSettings.workspace.extraInstructions !== prev.wsExtra) {
      prev.wsExtra = hostNamingSettings.workspace.extraInstructions;
      setWsExtraDraft(hostNamingSettings.workspace.extraInstructions);
    }
    if (hostNamingSettings.agent.template !== prev.agTemplate) {
      prev.agTemplate = hostNamingSettings.agent.template;
      setAgTemplateDraft(hostNamingSettings.agent.template);
    }
    if (hostNamingSettings.agent.extraInstructions !== prev.agExtra) {
      prev.agExtra = hostNamingSettings.agent.extraInstructions;
      setAgExtraDraft(hostNamingSettings.agent.extraInstructions);
    }
  }, [hostNamingSettings]);

  useEffect(() => {
    let cancelled = false;
    void fetchNamingStatus({})
      .then((res) => {
        if (!cancelled && res && typeof res === "object") {
          setRuntimeStatus(res as TeamCollabNamingStatusOutput);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [fetchNamingStatus]);

  const tabOptions: readonly SegmentedOption<NamingSectionTab>[] = useMemo(
    () => [
      { value: "workspace", label: t("naming.tabWorkspace") },
      { value: "agent", label: t("naming.tabAgent") },
      {
        value: "projects",
        label: t("naming.tabProjects", { count: hostNamingSettings.projectOverrides.length }),
      },
    ],
    [hostNamingSettings.projectOverrides.length, t],
  );

  const languageOptions: readonly SegmentedOption<NamingLanguage>[] = useMemo(
    () => [
      { value: "zh-CN", label: t("naming.langZh") },
      { value: "en", label: t("naming.langEn") },
      { value: "auto", label: t("naming.langAuto") },
    ],
    [t],
  );

  const targetLanguageOptions: readonly SegmentedOption<NamingTargetLanguage>[] = useMemo(
    () => [
      { value: "inherit", label: t("naming.langInherit") },
      { value: "zh-CN", label: t("naming.langZh") },
      { value: "en", label: t("naming.langEn") },
      { value: "auto", label: t("naming.langAuto") },
    ],
    [t],
  );

  const modelOptions = useMemo(() => {
    const daemonDefault = runtimeStatus?.daemonProviders?.[0];
    const defaultLabel = daemonDefault
      ? t("naming.modelInheritWithName", {
          name: daemonDefault.model
            ? `${daemonDefault.provider}/${daemonDefault.model}`
            : daemonDefault.provider,
        })
      : t("naming.modelInheritDaemon");

    const opts: Array<{ value: string; label: string }> = [
      { value: INHERIT_MODEL_VALUE, label: defaultLabel },
    ];
    const seen = new Set<string>([INHERIT_MODEL_VALUE]);
    for (const m of runtimeStatus?.availableModels ?? []) {
      const value = `${m.provider}/${m.model}`;
      if (seen.has(value)) continue;
      seen.add(value);
      opts.push({
        value,
        label: `${m.providerLabel} · ${m.modelLabel}`,
      });
    }
    const curEncoded = encodeModelChoice(hostNamingSettings.modelOverride);
    if (curEncoded !== INHERIT_MODEL_VALUE && !seen.has(curEncoded)) {
      opts.push({ value: curEncoded, label: curEncoded });
    }
    return opts;
  }, [hostNamingSettings.modelOverride, runtimeStatus, t]);

  const controlsDisabled = !hostEditable || hostSaving;

  const commitNamingSettings = useCallback(
    async (next: HostNamingSettings): Promise<boolean> => {
      if (controlsDisabled) return false;
      return onSaveHostNamingSettings(next);
    },
    [controlsDisabled, onSaveHostNamingSettings],
  );

  const handleSyncAllHosts = useCallback(async () => {
    if (syncingAllHosts || syncableNamingHosts.length <= 1) return;
    setSyncingAllHosts(true);
    try {
      const results = await Promise.allSettled(
        syncableNamingHosts.map((h) => h.syncNamingSettings!(hostNamingSettings)),
      );
      const okCount = results.filter((r) => r.status === "fulfilled" && r.value).length;
      if (okCount === syncableNamingHosts.length) {
        toast.show(t("naming.toastSyncedAll", { count: okCount }), { variant: "success" });
      } else {
        toast.show(
          t("naming.toastSyncedPartial", {
            succeeded: okCount,
            total: syncableNamingHosts.length,
          }),
          { variant: "info" },
        );
      }
    } finally {
      setSyncingAllHosts(false);
    }
  }, [hostNamingSettings, syncableNamingHosts, syncingAllHosts, t, toast]);

  const currentRuleDraftSettings: HostNamingSettings = useMemo(
    () => ({
      ...hostNamingSettings,
      workspace: {
        ...hostNamingSettings.workspace,
        template: wsTemplateDraft,
        extraInstructions: wsExtraDraft,
      },
      agent: {
        ...hostNamingSettings.agent,
        template: agTemplateDraft,
        extraInstructions: agExtraDraft,
      },
    }),
    [agExtraDraft, agTemplateDraft, hostNamingSettings, wsExtraDraft, wsTemplateDraft],
  );

  const effectiveTargetForPreview: NamingTargetKind =
    activeTab === "agent" ? "agent" : previewTarget;

  const staticPreview = useMemo(() => {
    const rule = resolveEffectiveNamingRule(
      currentRuleDraftSettings,
      effectiveTargetForPreview,
      null,
      { ignoreHostEnabled: true, ignoreTargetEnabled: true },
    );
    const isZh = rule.language === "zh-CN" || (rule.language === "auto" && locale === "zh-CN");
    const sampleAction = isZh ? "修复 OAuth 回调超时" : "Fix OAuth callback timeout";
    const sampleModule = isZh ? "登录鉴权" : "Auth";
    const sampleSummary = isZh ? "处理令牌刷新超时异常" : "Resolve token refresh timeout";
    const sampleType = isZh ? "修复" : "Fix";

    const full = renderNamingTemplate(
      rule.template,
      {
        owner: "Alice",
        ownerId: "alice",
        team: "fe",
        project: "storefront",
        branch: "fix/oauth-timeout",
        issue: "#412",
        role: "architect",
        date: "2026-12-02",
        action: sampleAction,
        module: sampleModule,
        summary: sampleSummary,
        type: sampleType,
      },
      effectiveTargetForPreview,
    );

    const missing = renderNamingTemplate(
      rule.template,
      {
        owner: null,
        ownerId: null,
        team: null,
        project: "storefront",
        branch: null,
        issue: null,
        role: null,
        date: "2026-12-02",
        action: sampleAction,
        module: null,
        summary: sampleSummary,
        type: null,
      },
      effectiveTargetForPreview,
    );

    return { full, missing, template: rule.template };
  }, [currentRuleDraftSettings, effectiveTargetForPreview, locale]);

  const wsDraftDirty =
    wsTemplateDraft !== hostNamingSettings.workspace.template ||
    wsExtraDraft !== hostNamingSettings.workspace.extraInstructions;

  const agDraftDirty =
    agTemplateDraft !== hostNamingSettings.agent.template ||
    agExtraDraft !== hostNamingSettings.agent.extraInstructions;

  const handleApplyPreset = useCallback(
    (target: "workspace" | "agent", presetId: NamingPresetId) => {
      const tpl = NAMING_PRESETS[presetId].template;
      if (target === "workspace") {
        setWsTemplateDraft(tpl);
        void commitNamingSettings({
          ...hostNamingSettings,
          workspace: {
            ...hostNamingSettings.workspace,
            presetId,
            template: tpl,
          },
        });
      } else {
        setAgTemplateDraft(tpl);
        void commitNamingSettings({
          ...hostNamingSettings,
          agent: {
            ...hostNamingSettings.agent,
            presetId,
            template: tpl,
          },
        });
      }
    },
    [commitNamingSettings, hostNamingSettings],
  );

  const handleInsertVariable = useCallback((target: "workspace" | "agent", varName: string) => {
    const token = `{${varName}}`;
    if (target === "workspace") {
      setWsTemplateDraft((prev) => {
        const base = prev.trimEnd();
        return base ? `${base} ${token}` : token;
      });
    } else {
      setAgTemplateDraft((prev) => {
        const base = prev.trimEnd();
        return base ? `${base} ${token}` : token;
      });
    }
  }, []);

  const handleSaveTargetDraft = useCallback(
    async (target: "workspace" | "agent") => {
      if (target === "workspace") {
        const cleanTpl = wsTemplateDraft.trim() || "[{owner}] {action}";
        const cleanExtra = wsExtraDraft.trim();
        const matchedPreset = matchNamingPresetId(cleanTpl);
        const saved = await commitNamingSettings({
          ...hostNamingSettings,
          workspace: {
            ...hostNamingSettings.workspace,
            presetId: matchedPreset,
            template: cleanTpl,
            extraInstructions: cleanExtra,
          },
        });
        if (saved) {
          prevRemoteDraftsRef.current.wsTemplate = cleanTpl;
          prevRemoteDraftsRef.current.wsExtra = cleanExtra;
          setWsTemplateDraft(cleanTpl);
          setWsExtraDraft(cleanExtra);
        }
      } else {
        const cleanTpl = agTemplateDraft.trim() || "[{role}] {action}";
        const cleanExtra = agExtraDraft.trim();
        const matchedPreset = matchNamingPresetId(cleanTpl);
        const saved = await commitNamingSettings({
          ...hostNamingSettings,
          agent: {
            ...hostNamingSettings.agent,
            presetId: matchedPreset,
            template: cleanTpl,
            extraInstructions: cleanExtra,
          },
        });
        if (saved) {
          prevRemoteDraftsRef.current.agTemplate = cleanTpl;
          prevRemoteDraftsRef.current.agExtra = cleanExtra;
          setAgTemplateDraft(cleanTpl);
          setAgExtraDraft(cleanExtra);
        }
      }
    },
    [
      agExtraDraft,
      agTemplateDraft,
      commitNamingSettings,
      hostNamingSettings,
      wsExtraDraft,
      wsTemplateDraft,
    ],
  );

  const handleRunLivePreview = useCallback(async () => {
    if (previewLoading) return;
    setPreviewLoading(true);
    try {
      const res = (await runNamingPreview({
        target: effectiveTargetForPreview,
        prompt: samplePrompt,
        settingsDraft: currentRuleDraftSettings,
        projectName: "storefront",
        branch: "fix/oauth-timeout",
        issueText: "#412",
        ownerId: "alice",
        ownerName: "Alice",
        teamId: "fe",
        role: "architect",
      })) as TeamCollabNamingPreviewOutput;
      setPreviewOutput(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("naming.toastPreviewFailed", { error: msg }));
    } finally {
      setPreviewLoading(false);
    }
  }, [
    currentRuleDraftSettings,
    effectiveTargetForPreview,
    previewLoading,
    runNamingPreview,
    samplePrompt,
    t,
    toast,
  ]);

  const handleOpenAddOverrideModal = useCallback(
    (prefillProject?: { id: string; displayName: string; rootPath: string }) => {
      setOverrideDraft({
        id: null,
        projectId: prefillProject?.id ?? "",
        projectName: prefillProject?.displayName ?? "",
        rootPath: prefillProject?.rootPath ?? "",
        enabledMode: "inherit",
        language: "inherit",
        modelChoice: INHERIT_MODEL_VALUE,
        modelThinkingOptionId: null,
        wsEnabledMode: "inherit",
        wsLanguage: "inherit",
        wsTemplate: "",
        wsExtra: "",
        agEnabledMode: "inherit",
        agInheritWsMode: "inherit",
        agLanguage: "inherit",
        agTemplate: "",
        agExtra: "",
        agSubagentsMode: "inherit",
      });
      setOverrideModalOpen(true);
    },
    [],
  );

  const handleOpenEditOverrideModal = useCallback((ovr: NamingProjectOverride) => {
    setOverrideDraft({
      id: ovr.id,
      projectId: ovr.projectId ?? "",
      projectName: ovr.projectName ?? "",
      rootPath: ovr.rootPath ?? "",
      enabledMode: boolToTriState(ovr.enabled),
      language: ovr.language,
      modelChoice: encodeModelChoice(ovr.modelOverride),
      modelThinkingOptionId: ovr.modelOverride?.thinkingOptionId ?? null,
      wsEnabledMode: boolToTriState(ovr.workspace.enabled),
      wsLanguage: ovr.workspace.language,
      wsTemplate: ovr.workspace.template ?? "",
      wsExtra: ovr.workspace.extraInstructions ?? "",
      agEnabledMode: boolToTriState(ovr.agent.enabled),
      agInheritWsMode: boolToYesNoMode(ovr.agent.inheritWorkspaceRule),
      agLanguage: ovr.agent.language,
      agTemplate: ovr.agent.template ?? "",
      agExtra: ovr.agent.extraInstructions ?? "",
      agSubagentsMode: boolToYesNoMode(ovr.agent.includeSubagents),
    });
    setOverrideModalOpen(true);
  }, []);

  const handleSaveProjectOverride = useCallback(async () => {
    if (!overrideDraft) return;
    const cleanName = overrideDraft.projectName.trim();
    const cleanId = overrideDraft.projectId.trim();
    const cleanRoot = overrideDraft.rootPath.trim();
    if (!cleanName && !cleanId && !cleanRoot) {
      toast.error(t("naming.projectValidationRequired"));
      return;
    }

    const existing = hostNamingSettings.projectOverrides;
    const priorItem = overrideDraft.id
      ? existing.find((item) => item.id === overrideDraft.id)
      : undefined;
    const decodedModel = decodeModelChoice(overrideDraft.modelChoice);
    const preserveThinking =
      decodedModel &&
      priorItem?.modelOverride &&
      priorItem.modelOverride.provider === decodedModel.provider &&
      priorItem.modelOverride.model === decodedModel.model
        ? overrideDraft.modelThinkingOptionId
        : null;
    const cleanWsTemplate = overrideDraft.wsTemplate.trim();
    const cleanAgTemplate = overrideDraft.agTemplate.trim();

    const nextItem: NamingProjectOverride = {
      id:
        overrideDraft.id ??
        `ovr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      projectId: cleanId || null,
      projectName: cleanName || null,
      rootPath: cleanRoot || null,
      enabled: triStateToBool(overrideDraft.enabledMode),
      language: overrideDraft.language,
      modelOverride: decodedModel
        ? {
            ...decodedModel,
            thinkingOptionId: preserveThinking,
          }
        : null,
      workspace: {
        enabled: triStateToBool(overrideDraft.wsEnabledMode),
        language: overrideDraft.wsLanguage,
        presetId: cleanWsTemplate ? matchNamingPresetId(cleanWsTemplate) : null,
        template: cleanWsTemplate || null,
        extraInstructions: overrideDraft.wsExtra.trim() || null,
      },
      agent: {
        enabled: triStateToBool(overrideDraft.agEnabledMode),
        inheritWorkspaceRule: yesNoModeToBool(overrideDraft.agInheritWsMode),
        language: overrideDraft.agLanguage,
        presetId: cleanAgTemplate ? matchNamingPresetId(cleanAgTemplate) : null,
        template: cleanAgTemplate || null,
        extraInstructions: overrideDraft.agExtra.trim() || null,
        includeSubagents: yesNoModeToBool(overrideDraft.agSubagentsMode),
      },
    };

    const updatedList = overrideDraft.id
      ? existing.map((item) => (item.id === overrideDraft.id ? nextItem : item))
      : [...existing, nextItem];

    const saved = await commitNamingSettings({
      ...hostNamingSettings,
      projectOverrides: updatedList,
    });
    if (saved) {
      setOverrideModalOpen(false);
      setOverrideDraft(null);
    }
  }, [commitNamingSettings, hostNamingSettings, overrideDraft, t, toast]);

  const handleDeleteProjectOverride = useCallback(
    async (id: string) => {
      await commitNamingSettings({
        ...hostNamingSettings,
        projectOverrides: hostNamingSettings.projectOverrides.filter((item) => item.id !== id),
      });
    },
    [commitNamingSettings, hostNamingSettings],
  );

  const renderRuleEditor = (target: "workspace" | "agent") => {
    const isWs = target === "workspace";
    const rule = isWs ? hostNamingSettings.workspace : hostNamingSettings.agent;
    const templateDraft = isWs ? wsTemplateDraft : agTemplateDraft;
    const extraDraft = isWs ? wsExtraDraft : agExtraDraft;
    const isDirty = isWs ? wsDraftDirty : agDraftDirty;
    const inheritedFromWs = !isWs && hostNamingSettings.agent.inheritWorkspaceRule;

    return (
      <View style={styles.tabBody}>
        <SettingsSwitch
          label={isWs ? t("naming.wsEnabledLabel") : t("naming.agEnabledLabel")}
          hint={isWs ? t("naming.wsEnabledHint") : t("naming.agEnabledHint")}
          value={rule.enabled}
          disabled={controlsDisabled}
          onValueChange={(val) =>
            void commitNamingSettings({
              ...hostNamingSettings,
              ...(isWs
                ? { workspace: { ...hostNamingSettings.workspace, enabled: val } }
                : { agent: { ...hostNamingSettings.agent, enabled: val } }),
            })
          }
        />

        {!isWs ? (
          <>
            <SettingsSwitch
              label={t("naming.agInheritWsLabel")}
              hint={t("naming.agInheritWsHint")}
              value={hostNamingSettings.agent.inheritWorkspaceRule}
              disabled={controlsDisabled}
              onValueChange={(val) =>
                void commitNamingSettings({
                  ...hostNamingSettings,
                  agent: { ...hostNamingSettings.agent, inheritWorkspaceRule: val },
                })
              }
            />
            <SettingsSwitch
              label={t("naming.agIncludeSubagentsLabel")}
              hint={t("naming.agIncludeSubagentsHint")}
              value={hostNamingSettings.agent.includeSubagents}
              disabled={controlsDisabled}
              onValueChange={(val) =>
                void commitNamingSettings({
                  ...hostNamingSettings,
                  agent: { ...hostNamingSettings.agent, includeSubagents: val },
                })
              }
            />
          </>
        ) : null}

        {inheritedFromWs ? (
          <View
            style={[
              styles.noticeBox,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="Link" size={14} color={theme.colors.accent} />
            <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
              {t("naming.agInheritedNotice")}
            </Text>
          </View>
        ) : (
          <>
            <ResponsiveSettingsRow
              label={t("naming.targetLangLabel")}
              hint={t("naming.targetLangHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<NamingTargetLanguage>
                options={targetLanguageOptions}
                value={rule.language}
                onChange={(val) =>
                  void commitNamingSettings({
                    ...hostNamingSettings,
                    ...(isWs
                      ? { workspace: { ...hostNamingSettings.workspace, language: val } }
                      : { agent: { ...hostNamingSettings.agent, language: val } }),
                  })
                }
                theme={theme}
                compactLayout={layout.compact}
                disabled={controlsDisabled}
              />
            </ResponsiveSettingsRow>

            <View style={styles.blockPad}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("naming.presetsLabel")}
              </Text>
              <View style={styles.chipsWrap}>
                {NAMING_PRESET_IDS.map((pid) => {
                  const active = rule.presetId === pid;
                  return (
                    <Pressable
                      key={pid}
                      disabled={controlsDisabled}
                      onPress={() => handleApplyPreset(target, pid)}
                      style={({ pressed }) => [
                        styles.chip,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                        pressed && styles.pressedDim,
                      ]}
                    >
                      <Text
                        style={[
                          styles.chipTitle,
                          { color: active ? theme.colors.accent : theme.colors.foreground },
                        ]}
                      >
                        {t(`naming.preset.${pid}`)}
                      </Text>
                      <Text
                        style={[
                          styles.chipCode,
                          { color: theme.colors.foregroundMuted, fontFamily: mono },
                        ]}
                      >
                        {NAMING_PRESETS[pid].template}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.blockPad}>
              <View style={styles.labelRow}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("naming.templateLabel")}
                </Text>
                {isDirty ? (
                  <ActionButton
                    label={t("naming.saveDraftAction")}
                    variant="primary"
                    compactSize
                    disabled={controlsDisabled}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => void handleSaveTargetDraft(target)}
                  />
                ) : null}
              </View>
              <TextInput
                value={templateDraft}
                maxLength={MAX_NAMING_TEMPLATE_CHARS}
                editable={!controlsDisabled}
                onChangeText={(txt) => (isWs ? setWsTemplateDraft(txt) : setAgTemplateDraft(txt))}
                placeholder="[{owner}] {action}"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    fontFamily: mono,
                  },
                ]}
              />

              <Text style={[styles.varGroupLabel, { color: theme.colors.foregroundMuted }]}>
                {t("naming.deterministicVarsLabel")}
              </Text>
              <View style={styles.chipsWrap}>
                {DETERMINISTIC_NAMING_VARS.map((v) => (
                  <Pressable
                    key={v}
                    disabled={controlsDisabled}
                    onPress={() => handleInsertVariable(target, v)}
                    style={({ pressed }) => [
                      styles.varChip,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                      pressed && styles.pressedDim,
                    ]}
                  >
                    <Text
                      style={[
                        styles.varChipCode,
                        { color: theme.colors.foreground, fontFamily: mono },
                      ]}
                    >
                      {`{${v}}`}
                    </Text>
                    <Text style={[styles.varChipDesc, { color: theme.colors.foregroundMuted }]}>
                      {t(`naming.var.${v}`)}
                    </Text>
                  </Pressable>
                ))}
              </View>

              <Text style={[styles.varGroupLabel, { color: theme.colors.foregroundMuted }]}>
                {t("naming.semanticSlotsLabel")}
              </Text>
              <View style={styles.chipsWrap}>
                {SEMANTIC_NAMING_SLOTS.map((v) => (
                  <Pressable
                    key={v}
                    disabled={controlsDisabled}
                    onPress={() => handleInsertVariable(target, v)}
                    style={({ pressed }) => [
                      styles.varChip,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.accent,
                      },
                      pressed && styles.pressedDim,
                    ]}
                  >
                    <Text
                      style={[styles.varChipCode, { color: theme.colors.accent, fontFamily: mono }]}
                    >
                      {`{${v}}`}
                    </Text>
                    <Text style={[styles.varChipDesc, { color: theme.colors.foregroundMuted }]}>
                      {t(`naming.var.${v}`)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>

            <View style={styles.blockPad}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("naming.extraInstructionsLabel")}
              </Text>
              <TextInput
                value={extraDraft}
                maxLength={MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS}
                editable={!controlsDisabled}
                onChangeText={(txt) => (isWs ? setWsExtraDraft(txt) : setAgExtraDraft(txt))}
                placeholder={t("naming.extraInstructionsPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              />
            </View>
          </>
        )}
      </View>
    );
  };

  const agentChannelStatusTag = useMemo(() => {
    const ch = runtimeStatus?.agentRenameChannel;
    if (!ch) return null;
    if (ch === "native_sdk") {
      return { tone: "success" as const, label: t("naming.channelSdk") };
    }
    if (ch === "cli") {
      return { tone: "success" as const, label: t("naming.channelCli") };
    }
    return { tone: "warning" as const, label: t("naming.channelMetadataOnly") };
  }, [runtimeStatus, t]);

  return (
    <SettingsSection title={t("naming.sectionTitle")} info={t("naming.sectionInfo")}>
      <SettingsCard>
        <SettingsSwitch
          label={t("naming.enableLabel")}
          hint={t("naming.enableHint")}
          value={hostNamingSettings.enabled}
          disabled={controlsDisabled}
          onValueChange={(val) =>
            void commitNamingSettings({
              ...hostNamingSettings,
              enabled: val,
            })
          }
        />

        <ResponsiveSettingsRow
          label={t("naming.defaultLangLabel")}
          hint={t("naming.defaultLangHint")}
          compact={layout.compact}
          theme={theme}
        >
          <SegmentedTabs<NamingLanguage>
            options={languageOptions}
            value={hostNamingSettings.language}
            onChange={(val) =>
              void commitNamingSettings({
                ...hostNamingSettings,
                language: val,
              })
            }
            theme={theme}
            compactLayout={layout.compact}
            disabled={controlsDisabled}
          />
        </ResponsiveSettingsRow>

        <ResponsiveSettingsSelect
          testID="naming-model-select"
          label={t("naming.modelLabel")}
          hint={t("naming.modelHint")}
          value={encodeModelChoice(hostNamingSettings.modelOverride)}
          options={modelOptions}
          disabled={controlsDisabled}
          compact={layout.compact}
          theme={theme}
          onValueChange={(val) =>
            void commitNamingSettings({
              ...hostNamingSettings,
              modelOverride: decodeModelChoice(val),
            })
          }
        />

        {agentChannelStatusTag ? (
          <View
            style={[
              styles.statusBanner,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.statusBannerTop}>
              <Text style={[styles.statusBannerLabel, { color: theme.colors.foreground }]}>
                {t("naming.agentDeliveryLabel")}
              </Text>
              <StatusTag
                label={agentChannelStatusTag.label}
                tone={agentChannelStatusTag.tone}
                platform={layout.platform}
                theme={theme}
              />
            </View>
            {runtimeStatus?.agentRenameChannel === "metadata_only" ? (
              <Text style={[styles.statusBannerHint, { color: theme.colors.foregroundMuted }]}>
                {t("naming.channelMetadataOnlyHint")}
              </Text>
            ) : null}
            {runtimeStatus?.agentRenameChannel !== "metadata_only" &&
            runtimeStatus?.cliPathPreview ? (
              <Text
                style={[
                  styles.statusBannerHint,
                  { color: theme.colors.foregroundMuted, fontFamily: mono },
                ]}
              >
                {runtimeStatus.cliPathPreview}
              </Text>
            ) : null}
          </View>
        ) : null}

        {syncableNamingHosts.length > 1 ? (
          <SettingsAction
            label={t("naming.syncHostsLabel")}
            hint={t("naming.syncHostsHint", { count: syncableNamingHosts.length })}
            actionLabel={syncingAllHosts ? t("naming.syncingAction") : t("naming.syncHostsAction")}
            disabled={controlsDisabled || syncingAllHosts}
            onPress={() => void handleSyncAllHosts()}
          />
        ) : null}

        <View style={styles.blockPad}>
          <SegmentedTabs<NamingSectionTab>
            options={tabOptions}
            value={activeTab}
            onChange={(next) => {
              setActiveTab(next);
              if (next === "workspace" || next === "agent") {
                setPreviewTarget(next);
              }
            }}
            theme={theme}
            compactLayout={layout.compact}
          />
        </View>

        {activeTab === "workspace" ? renderRuleEditor("workspace") : null}
        {activeTab === "agent" ? renderRuleEditor("agent") : null}

        {activeTab === "projects" ? (
          <View style={styles.tabBody}>
            <SettingsAction
              label={t("naming.addProjectOverrideLabel")}
              hint={t("naming.addProjectOverrideHint")}
              actionLabel={t("naming.addProjectOverrideAction")}
              disabled={controlsDisabled}
              onPress={() => handleOpenAddOverrideModal()}
            />

            {(runtimeStatus?.projects ?? []).length > 0 ? (
              <View style={styles.blockPad}>
                <Text style={[styles.varGroupLabel, { color: theme.colors.foregroundMuted }]}>
                  {t("naming.discoveredProjectsLabel")}
                </Text>
                <View style={styles.chipsWrap}>
                  {(runtimeStatus?.projects ?? []).slice(0, 8).map((proj) => {
                    const already = hostNamingSettings.projectOverrides.some(
                      (o) => o.projectId === proj.id || o.rootPath === proj.rootPath,
                    );
                    return (
                      <Pressable
                        key={proj.id}
                        disabled={controlsDisabled || already}
                        onPress={() => handleOpenAddOverrideModal(proj)}
                        style={({ pressed }) => [
                          styles.varChip,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                            opacity: already ? 0.55 : 1,
                          },
                          pressed && styles.pressedDim,
                        ]}
                      >
                        <Text style={[styles.varChipCode, { color: theme.colors.foreground }]}>
                          {proj.displayName}
                        </Text>
                        {already ? (
                          <Text style={[styles.varChipDesc, { color: theme.colors.accent }]}>
                            ✓
                          </Text>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {hostNamingSettings.projectOverrides.length === 0 ? (
              <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                {t("naming.emptyProjectOverrides")}
              </Text>
            ) : (
              hostNamingSettings.projectOverrides.map((ovr) => {
                let stateLabel = t("naming.stateInherit");
                if (ovr.enabled === false) {
                  stateLabel = t("naming.stateDisabled");
                } else if (ovr.enabled === true) {
                  stateLabel = t("naming.stateEnabled");
                }
                let wsStateSummary: string | null = null;
                if (ovr.workspace.enabled === true) {
                  wsStateSummary = t("naming.summaryWsOn");
                } else if (ovr.workspace.enabled === false) {
                  wsStateSummary = t("naming.summaryWsOff");
                }
                let agStateSummary: string | null = null;
                if (ovr.agent.enabled === true) {
                  agStateSummary = t("naming.summaryAgOn");
                } else if (ovr.agent.enabled === false) {
                  agStateSummary = t("naming.summaryAgOff");
                }
                return (
                  <View
                    key={ovr.id}
                    style={[styles.overrideRow, { borderTopColor: theme.colors.border }]}
                  >
                    <View style={styles.overrideInfo}>
                      <Text style={[styles.overrideName, { color: theme.colors.foreground }]}>
                        {ovr.projectName || ovr.projectId || ovr.rootPath || ovr.id}
                      </Text>
                      <Text
                        style={[
                          styles.overrideMeta,
                          { color: theme.colors.foregroundMuted, fontFamily: mono },
                        ]}
                      >
                        {[
                          stateLabel,
                          ovr.language !== "inherit" ? ovr.language : null,
                          wsStateSummary,
                          agStateSummary,
                          ovr.agent.inheritWorkspaceRule ? t("naming.summaryAgReuseWs") : null,
                          ovr.agent.includeSubagents ? t("naming.summaryAgSubagents") : null,
                          ovr.workspace.template ? `WS: ${ovr.workspace.template}` : null,
                          ovr.agent.template ? `AG: ${ovr.agent.template}` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </View>
                    <View style={styles.overrideActions}>
                      <ActionButton
                        label={t("settings.editAction")}
                        variant="ghost"
                        compactSize
                        disabled={controlsDisabled}
                        theme={theme}
                        compactLayout={layout.compact}
                        onPress={() => handleOpenEditOverrideModal(ovr)}
                      />
                      <ActionButton
                        label={t("settings.removeAction")}
                        variant="danger"
                        compactSize
                        disabled={controlsDisabled}
                        theme={theme}
                        compactLayout={layout.compact}
                        onPress={() => void handleDeleteProjectOverride(ovr.id)}
                      />
                    </View>
                  </View>
                );
              })
            )}
          </View>
        ) : null}

        {/* Live & Static Preview Box */}
        <View
          style={[
            styles.previewBox,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <View style={styles.labelRow}>
            <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
              {t("naming.previewTitle")}
            </Text>
            <StatusTag
              label={
                effectiveTargetForPreview === "workspace"
                  ? t("naming.tabWorkspace")
                  : t("naming.tabAgent")
              }
              tone="accent"
              platform={layout.platform}
              theme={theme}
            />
          </View>
          <View style={styles.previewLine}>
            <Text style={[styles.previewKey, { color: theme.colors.foregroundMuted }]}>
              {t("naming.previewStaticFull")}
            </Text>
            <Text style={[styles.previewVal, { color: theme.colors.foreground }]}>
              {staticPreview.full}
            </Text>
          </View>
          <View style={styles.previewLine}>
            <Text style={[styles.previewKey, { color: theme.colors.foregroundMuted }]}>
              {t("naming.previewStaticMissing")}
            </Text>
            <Text style={[styles.previewVal, { color: theme.colors.foreground }]}>
              {staticPreview.missing}
            </Text>
          </View>

          <View style={styles.testRunRow}>
            <TextInput
              value={samplePrompt}
              onChangeText={setSamplePrompt}
              placeholder={t("naming.samplePromptPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              onSubmitEditing={() => {
                if (!isComposingRef.current && !previewLoading) {
                  void handleRunLivePreview();
                }
              }}
              {...(Platform.OS === "web"
                ? ({
                    onCompositionStart: () => {
                      isComposingRef.current = true;
                    },
                    onCompositionEnd: () => {
                      isComposingRef.current = false;
                    },
                  } as object)
                : {})}
              style={[
                styles.testPromptInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <ActionButton
              label={previewLoading ? t("naming.testRunningAction") : t("naming.testRunAction")}
              variant="secondary"
              compactSize
              disabled={previewLoading}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => void handleRunLivePreview()}
            />
          </View>

          {previewOutput ? (
            <View
              style={[
                styles.testResultBox,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.testResultTitle, { color: theme.colors.foreground }]}>
                {previewOutput.title}
              </Text>
              <Text
                style={[
                  styles.testResultMeta,
                  { color: theme.colors.foregroundMuted, fontFamily: mono },
                ]}
              >
                {[
                  previewOutput.sourceKind,
                  previewOutput.modelUsed ?? t("naming.noModelTag"),
                  `${previewOutput.durationMs}ms`,
                  previewOutput.degradedReason ? `(${previewOutput.degradedReason})` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
          ) : null}
        </View>
      </SettingsCard>

      {/* Project Override Editor Modal */}
      <Modal
        open={overrideModalOpen && overrideDraft !== null}
        title={
          overrideDraft?.id ? t("naming.modalEditOverrideTitle") : t("naming.modalAddOverrideTitle")
        }
        onOpenChange={(open) => {
          if (!open) {
            setOverrideModalOpen(false);
            setOverrideDraft(null);
          }
        }}
      >
        {overrideDraft ? (
          <Modal.Content contentContainerStyle={styles.modalContent}>
            <View style={styles.fieldBlock}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("naming.projectNameField")}
              </Text>
              <TextInput
                value={overrideDraft.projectName}
                editable={!controlsDisabled}
                onChangeText={(txt) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, projectName: txt } : prev))
                }
                placeholder="acme/storefront"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldBlock}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("naming.projectPathField")}
              </Text>
              <TextInput
                value={overrideDraft.rootPath}
                editable={!controlsDisabled}
                onChangeText={(txt) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, rootPath: txt } : prev))
                }
                placeholder="/path/to/repo"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    fontFamily: mono,
                  },
                ]}
              />
            </View>

            <ResponsiveSettingsRow
              label={t("naming.overrideEnableLabel")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<"inherit" | "enabled" | "disabled">
                options={[
                  { value: "inherit", label: t("naming.stateInherit") },
                  { value: "enabled", label: t("naming.stateEnabled") },
                  { value: "disabled", label: t("naming.stateDisabled") },
                ]}
                value={overrideDraft.enabledMode}
                disabled={controlsDisabled}
                onChange={(val) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, enabledMode: val } : prev))
                }
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <ResponsiveSettingsRow
              label={t("naming.targetLangLabel")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<NamingTargetLanguage>
                options={targetLanguageOptions}
                value={overrideDraft.language}
                disabled={controlsDisabled}
                onChange={(val) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, language: val } : prev))
                }
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <ResponsiveSettingsSelect
              label={t("naming.modelLabel")}
              value={overrideDraft.modelChoice}
              options={modelOptions}
              disabled={controlsDisabled}
              compact={layout.compact}
              theme={theme}
              onValueChange={(val) =>
                setOverrideDraft((prev) => (prev ? { ...prev, modelChoice: val } : prev))
              }
            />

            <ResponsiveSettingsRow
              label={t("naming.overrideWsEnabledLabel")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<"inherit" | "enabled" | "disabled">
                options={[
                  { value: "inherit", label: t("naming.stateInherit") },
                  { value: "enabled", label: t("naming.stateEnabled") },
                  { value: "disabled", label: t("naming.stateDisabled") },
                ]}
                value={overrideDraft.wsEnabledMode}
                disabled={controlsDisabled}
                onChange={(val) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, wsEnabledMode: val } : prev))
                }
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <View style={styles.fieldBlock}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("naming.overrideWsTemplateField")}
              </Text>
              <TextInput
                value={overrideDraft.wsTemplate}
                maxLength={MAX_NAMING_TEMPLATE_CHARS}
                editable={!controlsDisabled}
                onChangeText={(txt) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, wsTemplate: txt } : prev))
                }
                placeholder={t("naming.overrideLeaveBlankInherit")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    fontFamily: mono,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldBlock}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("naming.overrideWsExtraField")}
              </Text>
              <TextInput
                value={overrideDraft.wsExtra}
                maxLength={MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS}
                editable={!controlsDisabled}
                onChangeText={(txt) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, wsExtra: txt } : prev))
                }
                placeholder={t("naming.extraLeaveBlankInherit")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              />
            </View>

            <ResponsiveSettingsRow
              label={t("naming.overrideAgEnabledLabel")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<"inherit" | "enabled" | "disabled">
                options={[
                  { value: "inherit", label: t("naming.stateInherit") },
                  { value: "enabled", label: t("naming.stateEnabled") },
                  { value: "disabled", label: t("naming.stateDisabled") },
                ]}
                value={overrideDraft.agEnabledMode}
                disabled={controlsDisabled}
                onChange={(val) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, agEnabledMode: val } : prev))
                }
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <ResponsiveSettingsRow
              label={t("naming.overrideAgInheritWsLabel")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<"inherit" | "yes" | "no">
                options={[
                  { value: "inherit", label: t("naming.stateInherit") },
                  { value: "yes", label: t("naming.stateYes") },
                  { value: "no", label: t("naming.stateNo") },
                ]}
                value={overrideDraft.agInheritWsMode}
                disabled={controlsDisabled}
                onChange={(val) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, agInheritWsMode: val } : prev))
                }
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <ResponsiveSettingsRow
              label={t("naming.overrideAgSubagentsLabel")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<"inherit" | "yes" | "no">
                options={[
                  { value: "inherit", label: t("naming.stateInherit") },
                  { value: "yes", label: t("naming.stateYes") },
                  { value: "no", label: t("naming.stateNo") },
                ]}
                value={overrideDraft.agSubagentsMode}
                disabled={controlsDisabled}
                onChange={(val) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, agSubagentsMode: val } : prev))
                }
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>

            <View style={styles.fieldBlock}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("naming.overrideAgTemplateField")}
              </Text>
              <TextInput
                value={overrideDraft.agTemplate}
                maxLength={MAX_NAMING_TEMPLATE_CHARS}
                editable={!controlsDisabled}
                onChangeText={(txt) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, agTemplate: txt } : prev))
                }
                placeholder={t("naming.overrideLeaveBlankInherit")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    fontFamily: mono,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldBlock}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("naming.overrideAgExtraField")}
              </Text>
              <TextInput
                value={overrideDraft.agExtra}
                maxLength={MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS}
                editable={!controlsDisabled}
                onChangeText={(txt) =>
                  setOverrideDraft((prev) => (prev ? { ...prev, agExtra: txt } : prev))
                }
                placeholder={t("naming.extraLeaveBlankInherit")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              />
            </View>

            <View style={styles.modalActionsRow}>
              <ActionButton
                label={t("settings.cancelAction")}
                variant="ghost"
                theme={theme}
                compactLayout={layout.compact}
                style={styles.modalBtnFlex}
                onPress={() => {
                  setOverrideModalOpen(false);
                  setOverrideDraft(null);
                }}
              />
              <ActionButton
                label={t("naming.saveDraftAction")}
                variant="primary"
                disabled={controlsDisabled}
                theme={theme}
                compactLayout={layout.compact}
                style={styles.modalBtnFlex}
                onPress={() => void handleSaveProjectOverride()}
              />
            </View>
          </Modal.Content>
        ) : null}
      </Modal>
    </SettingsSection>
  );
});

const styles = StyleSheet.create({
  tabBody: {
    gap: 4,
  },
  blockPad: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
  },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  fieldBlock: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  varGroupLabel: {
    fontSize: 11,
    fontWeight: "500",
    marginTop: 4,
  },
  chipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    gap: 2,
  },
  chipTitle: {
    fontSize: 12,
    fontWeight: "500",
  },
  chipCode: {
    fontSize: 11,
  },
  varChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  varChipCode: {
    fontSize: 11,
    fontWeight: "500",
  },
  varChipDesc: {
    fontSize: 11,
  },
  input: {
    minHeight: 38,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 13,
  },
  noticeBox: {
    marginHorizontal: 16,
    marginVertical: 8,
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  noticeText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  statusBanner: {
    marginHorizontal: 16,
    marginVertical: 8,
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    gap: 4,
  },
  statusBannerTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  statusBannerLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  statusBannerHint: {
    fontSize: 11,
    lineHeight: 16,
  },
  emptyText: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    fontSize: 12,
  },
  overrideRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  overrideInfo: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  overrideName: {
    fontSize: 13,
    fontWeight: "500",
  },
  overrideMeta: {
    fontSize: 11,
  },
  overrideActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  previewBox: {
    marginHorizontal: 16,
    marginVertical: 12,
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    gap: 8,
  },
  previewLine: {
    gap: 2,
  },
  previewKey: {
    fontSize: 11,
  },
  previewVal: {
    fontSize: 13,
    fontWeight: "500",
  },
  testRunRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
  testPromptInput: {
    flex: 1,
    minWidth: 0,
    minHeight: 36,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 12,
  },
  testResultBox: {
    padding: 8,
    borderRadius: 6,
    borderWidth: 1,
    gap: 3,
  },
  testResultTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  testResultMeta: {
    fontSize: 11,
  },
  modalContent: {
    padding: 20,
    gap: 12,
  },
  modalActionsRow: {
    flexDirection: "row",
    gap: 10,
    paddingTop: 4,
  },
  modalBtnFlex: {
    flex: 1,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
