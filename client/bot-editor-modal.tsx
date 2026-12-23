import React, { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_CREATE_STARTER_PRESETS,
  DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
  getBotCreateStarterPreset,
  isBotCreateStarterDefaultName,
  makeBotDockKey,
  resolveCreateStarterPresetId,
  sanitizeAllowedDelegateBotIds,
  teamCollabSettings,
  type BotAttachmentRole,
  type BotAvatar as BotAvatarModel,
  type BotAvatarPresetId,
  type BotAutoAttachMode,
  type BotBuiltinToolGroup,
  type BotCreateStarterPresetId,
  type BotMcpBinding,
  type BotMcpServerEntry,
  type BotMemoryMode,
  type BotRoutingPolicy,
  type BotRuntimeSummary,
  type BotScope,
  type BotTemplateId,
  type HostModelRoutingSettings,
  type IdentityColorName,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  buildBotModelSubmitPayload,
  normalizeProviderModelOptions,
  resolveHostSwitchModelState,
  resolveNextThinkingOptionId,
  resolveProviderSelectionTransition,
  type BotProviderModelOption,
} from "../shared/bot-model-picker.js";
import { pickReadableForeground } from "./appearance.js";
import { AgentTextAssist } from "./agent-text-assist.js";
import {
  BotAvatarPickerSection,
  BotIdentityPolicySection,
  BotModelPickerSection,
  BotRoutingPolicySection,
  botFormStyles,
  routingTriStateToBool,
  upsertProviderModelsIntoCatalog,
  type RoutingTriState,
} from "./bot-form-fields.js";
import { useTeamCollabTranslation } from "./messages.js";
import {
  demoteOtherHostPrimaryPersonalBots,
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  useTeamCollabHosts,
  type HostProviderOption,
} from "./host-registry.js";
import { publishPrimaryBotPreference } from "./member-prefs-sync.js";
import { pickImageFileAsDataUri } from "./web.js";

export interface BotEditorModalProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  theme: PluginTheme;
  actorMemberId: string | null;
  defaultHostId?: string | null;
  initialTemplateId?: BotCreateStarterPresetId | BotAvatarPresetId;
  hostModelRoutingSettings?: HostModelRoutingSettings;
  onSaved?(summary: BotRuntimeSummary): void;
}

const EDITOR_TOOL_GROUPS: readonly BotBuiltinToolGroup[] = ["orchestration", "ops", "notify"];

function getEditorToolGroupLabelKey(group: BotBuiltinToolGroup) {
  if (group === "orchestration") return "bots.toolGroupOrchestration" as const;
  if (group === "ops") return "bots.toolGroupOps" as const;
  return "bots.toolGroupNotify" as const;
}

export function BotEditorModal({
  open,
  onOpenChange,
  theme,
  actorMemberId,
  defaultHostId,
  initialTemplateId = "custom",
  hostModelRoutingSettings,
  onSaved,
}: BotEditorModalProps) {
  const { t, locale } = useTeamCollabTranslation();
  const hostSettingsState = useSettings(teamCollabSettings);
  const effectiveHostRouting = useMemo<HostModelRoutingSettings>(() => {
    if (hostModelRoutingSettings) {
      return hostModelRoutingSettings;
    }
    if (hostSettingsState?.status === "ready" && hostSettingsState.values?.modelRouting) {
      return hostSettingsState.values.modelRouting;
    }
    return DEFAULT_HOST_MODEL_ROUTING_SETTINGS;
  }, [hostModelRoutingSettings, hostSettingsState]);
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();
  const hosts = useTeamCollabHosts();
  const isZh = locale.toLowerCase().startsWith("zh");
  const webNoOutlineStyle: ViewStyle | undefined =
    Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;

  const capableHosts = useMemo(
    () => hosts.filter((h) => h.hostId && typeof h.createBot === "function"),
    [hosts],
  );

  const [selectedHostId, setSelectedHostId] = useState<string>("");
  const [starterPresetId, setStarterPresetId] = useState<BotCreateStarterPresetId>(() =>
    resolveCreateStarterPresetId(initialTemplateId),
  );
  const [templateId, setTemplateId] = useState<BotTemplateId>("custom");
  const [avatarKind, setAvatarKind] = useState<"preset" | "emoji" | "lucide" | "image">("lucide");
  const [avatarPresetId, setAvatarPresetId] = useState<BotAvatarPresetId>("conductor");
  const [avatarColor, setAvatarColor] = useState<IdentityColorName>("indigo");
  const [emojiText, setEmojiText] = useState("🤖");
  const [lucideName, setLucideName] = useState("Bot");
  const [avatarDataUri, setAvatarDataUri] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [shortName, setShortName] = useState("");
  const [scope, setScope] = useState<BotScope>("personal");
  const [teamSlug, setTeamSlug] = useState<string | null>(null);
  const [autoAttachToAgents, setAutoAttachToAgents] = useState<BotAutoAttachMode>("off");
  const [defaultAttachmentRole, setDefaultAttachmentRole] =
    useState<BotAttachmentRole>("collaborator");
  const [planGateEnabled, setPlanGateEnabled] = useState(true);
  const [hidden, setHidden] = useState(false);
  const [isPrimaryPersonalBot, setIsPrimaryPersonalBot] = useState(false);
  const [allowedDelegateBotIds, setAllowedDelegateBotIds] = useState<string[]>([]);
  const [delegateAllowlistMode, setDelegateAllowlistMode] = useState<"all" | "specific">("all");
  const [sameHostBots, setSameHostBots] = useState<BotRuntimeSummary[]>([]);
  const [selectedToolGroups, setSelectedToolGroups] = useState<BotBuiltinToolGroup[]>([]);
  const [selectedEventPresetIds, setSelectedEventPresetIds] = useState<string[]>([]);
  const [modelMode, setModelMode] = useState<"auto" | "custom">("auto");
  const [selectedProvider, setSelectedProvider] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedThinkingOptionId, setSelectedThinkingOptionId] = useState("");
  const [routingDefaultPresetId, setRoutingDefaultPresetId] = useState("");
  const [routingEscalationMode, setRoutingEscalationMode] = useState<RoutingTriState>("inherit");
  const [routingCrossProviderRelayMode, setRoutingCrossProviderRelayMode] =
    useState<RoutingTriState>("inherit");
  const [routingAutoRolloverMode, setRoutingAutoRolloverMode] =
    useState<RoutingTriState>("inherit");
  const [modelSearchQuery, setModelSearchQuery] = useState("");
  const [showLegacyModels, setShowLegacyModels] = useState(false);
  const [showUnavailableProviders, setShowUnavailableProviders] = useState(false);
  const [showManualModelInput, setShowManualModelInput] = useState(false);
  const [refreshingProviders, setRefreshingProviders] = useState(false);
  const [loadingProviderModels, setLoadingProviderModels] = useState<string | null>(null);
  const [providerModelsError, setProviderModelsError] = useState<{
    provider: string;
    message: string;
  } | null>(null);
  const [providerCatalogError, setProviderCatalogError] = useState<string | null>(null);
  const [memoryMode, setMemoryMode] = useState<BotMemoryMode>("local");
  const [enablePeriodicLearning, setEnablePeriodicLearning] = useState(false);
  const [soulMarkdown, setSoulMarkdown] = useState("");
  const [agentsMarkdown, setAgentsMarkdown] = useState("");
  const [showAgentsEditor, setShowAgentsEditor] = useState(false);
  const [oneLinePrompt, setOneLinePrompt] = useState("");
  const [oneLineGenerating, setOneLineGenerating] = useState(false);
  const [soulAiDraft, setSoulAiDraft] = useState(false);
  const [agentsAiDraft, setAgentsAiDraft] = useState(false);
  const [mcpTemplates, setMcpTemplates] = useState<BotMcpServerEntry[]>([]);
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>([]);
  const [hostProviders, setHostProviders] = useState<HostProviderOption[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const selectedHostIdRef = useRef(selectedHostId);
  selectedHostIdRef.current = selectedHostId;
  const selectedProviderRef = useRef(selectedProvider);
  selectedProviderRef.current = selectedProvider;
  const selectedModelRef = useRef(selectedModel);
  selectedModelRef.current = selectedModel;
  const selectedThinkingRef = useRef(selectedThinkingOptionId);
  selectedThinkingRef.current = selectedThinkingOptionId;
  const hostProvidersRef = useRef(hostProviders);
  hostProvidersRef.current = hostProviders;
  const openRef = useRef(open);
  openRef.current = open;
  const mountedRef = useRef(true);
  const initializedSessionKeyRef = useRef<string | null>(null);
  const providerReqSeqRef = useRef(0);
  const modelReqSeqRef = useRef(0);
  const prevHostForSessionRef = useRef<string | null>(null);
  const attemptedOnDemandProvidersRef = useRef<Set<string>>(new Set());
  const autoSelectModelForProviderRef = useRef<string | null>(null);
  const oneLineReqSeqRef = useRef(0);
  const oneLineImeRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      initializedSessionKeyRef.current = null;
      prevHostForSessionRef.current = null;
      autoSelectModelForProviderRef.current = null;
      oneLineReqSeqRef.current += 1;
      setRefreshingProviders(false);
      setProviderCatalogError(null);
      setSameHostBots([]);
      setEnablePeriodicLearning(false);
      setShowAgentsEditor(false);
      setOneLinePrompt("");
      setOneLineGenerating(false);
      setSoulAiDraft(false);
      setAgentsAiDraft(false);
      return;
    }
    const sessionKey = `create:${initialTemplateId}`;
    if (initializedSessionKeyRef.current === sessionKey) {
      if (!selectedHostIdRef.current && capableHosts.length > 0) {
        const resolvedDefaultHost =
          (defaultHostId && capableHosts.some((h) => h.hostId === defaultHostId)
            ? defaultHostId
            : capableHosts[0]?.hostId) ?? "";
        if (resolvedDefaultHost) {
          setSelectedHostId(resolvedDefaultHost);
        }
      }
      return;
    }
    initializedSessionKeyRef.current = sessionKey;
    attemptedOnDemandProvidersRef.current.clear();
    autoSelectModelForProviderRef.current = null;
    oneLineReqSeqRef.current += 1;
    setModelSearchQuery("");
    setShowLegacyModels(false);
    setShowUnavailableProviders(false);
    setShowManualModelInput(false);
    setEnablePeriodicLearning(false);
    setShowAgentsEditor(false);
    setOneLinePrompt("");
    setOneLineGenerating(false);
    setSoulAiDraft(false);
    setAgentsAiDraft(false);
    setProviderModelsError(null);
    setProviderCatalogError(null);
    setLoadingProviderModels(null);

    const preset =
      getBotCreateStarterPreset(resolveCreateStarterPresetId(initialTemplateId)) ??
      BOT_CREATE_STARTER_PRESETS[0]!;
    const resolvedDefaultHost =
      (defaultHostId && capableHosts.some((h) => h.hostId === defaultHostId)
        ? defaultHostId
        : capableHosts[0]?.hostId) ?? "";
    setSelectedHostId(resolvedDefaultHost);
    setStarterPresetId(preset.id);
    setTemplateId(preset.baseTemplateId);
    setAvatarKind(preset.defaultAvatar.kind);
    setAvatarPresetId(
      preset.defaultAvatar.kind === "preset" ? preset.defaultAvatar.presetId : "conductor",
    );
    setAvatarColor(preset.defaultAvatar.color);
    setEmojiText(preset.defaultAvatar.kind === "emoji" ? preset.defaultAvatar.emoji : "🤖");
    setLucideName(preset.defaultAvatar.kind === "lucide" ? preset.defaultAvatar.iconName : "Bot");
    setAvatarDataUri(null);
    setName(isZh ? preset.defaultNameZh : preset.defaultNameEn);
    setShortName("");
    setScope("personal");
    setTeamSlug(null);
    setAutoAttachToAgents("off");
    setDefaultAttachmentRole(preset.defaultAttachmentRole);
    setPlanGateEnabled(preset.planGateEnabled);
    setHidden(preset.hidden);
    setIsPrimaryPersonalBot(false);
    setAllowedDelegateBotIds([]);
    setDelegateAllowlistMode("all");
    setSelectedToolGroups([...preset.recommendedToolGroups]);
    setSelectedEventPresetIds([]);
    setModelMode("auto");
    setSelectedProvider("");
    setSelectedModel("");
    setSelectedThinkingOptionId("");
    setRoutingDefaultPresetId("");
    setRoutingEscalationMode("inherit");
    setRoutingCrossProviderRelayMode("inherit");
    setRoutingAutoRolloverMode("inherit");
    setMemoryMode("local");
    setSelectedMcpIds([]);
    setSoulMarkdown(isZh ? preset.defaultSoulMarkdownZh : preset.defaultSoulMarkdown);
    setAgentsMarkdown(isZh ? preset.defaultAgentsMarkdownZh : preset.defaultAgentsMarkdown);
  }, [open, initialTemplateId, defaultHostId, capableHosts, isZh]);

  useEffect(() => {
    providerReqSeqRef.current += 1;
    modelReqSeqRef.current += 1;
    attemptedOnDemandProvidersRef.current.clear();
    autoSelectModelForProviderRef.current = null;
    setProviderModelsError(null);
    setProviderCatalogError(null);
    setLoadingProviderModels(null);
    setRefreshingProviders(false);

    if (!open || !selectedHostId) {
      setMcpTemplates([]);
      setHostProviders([]);
      setSameHostBots([]);
      return;
    }

    const hostSwitched =
      prevHostForSessionRef.current !== null && prevHostForSessionRef.current !== selectedHostId;
    prevHostForSessionRef.current = selectedHostId;

    if (hostSwitched) {
      oneLineReqSeqRef.current += 1;
      setOneLineGenerating(false);
      setMcpTemplates([]);
      setHostProviders([]);
    }
    setSameHostBots([]);

    const entry = getTeamCollabHostEntry(selectedHostId);
    let active = true;
    const reqSeq = providerReqSeqRef.current;

    if (entry?.listBots) {
      void entry
        .listBots({ actorMemberId: actorMemberId ?? undefined })
        .then((res) => {
          if (active && reqSeq === providerReqSeqRef.current) {
            setSameHostBots(res.bots ?? []);
          }
        })
        .catch(() => {
          if (active && reqSeq === providerReqSeqRef.current) {
            setSameHostBots([]);
          }
        });
    } else {
      setSameHostBots([]);
    }

    if (entry?.listMcpRegistry) {
      void entry
        .listMcpRegistry()
        .then((res) => {
          if (active && reqSeq === providerReqSeqRef.current) {
            setMcpTemplates(res.templates ?? []);
          }
        })
        .catch(() => {
          if (active && reqSeq === providerReqSeqRef.current) {
            setMcpTemplates([]);
          }
        });
    } else {
      setMcpTemplates([]);
    }

    if (entry?.listProviders) {
      void entry
        .listProviders()
        .then((list) => {
          if (!active || reqSeq !== providerReqSeqRef.current) return;
          const nextCatalog = list ?? [];
          setHostProviders(nextCatalog);
          if (nextCatalog.length > 0) {
            setProviderCatalogError(null);
          }
          if (hostSwitched) {
            const nextState = resolveHostSwitchModelState({
              isEditing: false,
              provider: selectedProviderRef.current,
              model: selectedModelRef.current,
              thinkingOptionId: selectedThinkingRef.current,
              nextCatalog,
            });
            setSelectedProvider(nextState.provider ?? "");
            setSelectedModel(nextState.model ?? "");
            setSelectedThinkingOptionId(nextState.thinkingOptionId ?? "");
          }
        })
        .catch(() => {
          if (!active || reqSeq !== providerReqSeqRef.current) return;
          setHostProviders([]);
          if (hostSwitched) {
            setSelectedProvider("");
            setSelectedModel("");
            setSelectedThinkingOptionId("");
          }
        });
    } else {
      setHostProviders([]);
      if (hostSwitched) {
        setSelectedProvider("");
        setSelectedModel("");
        setSelectedThinkingOptionId("");
      }
    }
    return () => {
      active = false;
    };
  }, [open, selectedHostId]);

  const availableProviders = useMemo(
    () => hostProviders.filter((opt) => opt.available),
    [hostProviders],
  );
  const selectedProviderEntry = useMemo(
    () => hostProviders.find((opt) => opt.provider === selectedProvider.trim()) ?? null,
    [hostProviders, selectedProvider],
  );
  const targetHostEntry = useMemo(
    () => (selectedHostId ? getTeamCollabHostEntry(selectedHostId) : null),
    [selectedHostId, hosts],
  );

  const loadModelsForProvider = async (
    targetHost: string,
    providerId: string,
    options?: { force?: boolean },
  ) => {
    const entry = getTeamCollabHostEntry(targetHost);
    if (!entry?.listProviderModels) {
      return;
    }
    const attemptKey = `${targetHost}:${providerId}`;
    if (!options?.force && attemptedOnDemandProvidersRef.current.has(attemptKey)) {
      return;
    }
    attemptedOnDemandProvidersRef.current.add(attemptKey);
    const reqSeq = ++modelReqSeqRef.current;
    setLoadingProviderModels(providerId);
    setProviderModelsError(null);
    try {
      const fetchedModels = await entry.listProviderModels(providerId);
      if (
        !mountedRef.current ||
        !openRef.current ||
        reqSeq !== modelReqSeqRef.current ||
        selectedHostIdRef.current !== targetHost ||
        selectedProviderRef.current.trim() !== providerId
      ) {
        attemptedOnDemandProvidersRef.current.delete(attemptKey);
        return;
      }
      const nextCatalog = upsertProviderModelsIntoCatalog(
        hostProvidersRef.current,
        providerId,
        fetchedModels,
      );
      setHostProviders((prev) => upsertProviderModelsIntoCatalog(prev, providerId, fetchedModels));
      if (selectedProviderRef.current.trim() === providerId) {
        const provEntry = nextCatalog.find((p) => p.provider === providerId);
        const optionsList = normalizeProviderModelOptions(provEntry);
        if (!selectedModelRef.current.trim() && optionsList.length > 0) {
          const picked =
            optionsList.find((m) => m.isDefault && !m.legacy) ??
            optionsList.find((m) => !m.legacy) ??
            optionsList[0];
          if (picked) {
            autoSelectModelForProviderRef.current = null;
            setSelectedModel(picked.id);
            setSelectedThinkingOptionId("");
          }
        } else if (selectedThinkingRef.current.trim()) {
          const validThinking = resolveNextThinkingOptionId({
            nextProvider: providerId,
            nextModel: selectedModelRef.current,
            currentThinkingOptionId: selectedThinkingRef.current,
            catalog: nextCatalog,
          });
          setSelectedThinkingOptionId(validThinking ?? "");
        }
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        !openRef.current ||
        reqSeq !== modelReqSeqRef.current ||
        selectedHostIdRef.current !== targetHost ||
        selectedProviderRef.current.trim() !== providerId
      ) {
        attemptedOnDemandProvidersRef.current.delete(attemptKey);
        return;
      }
      setProviderModelsError({
        provider: providerId,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (mountedRef.current && reqSeq === modelReqSeqRef.current) {
        setLoadingProviderModels((curr) => (curr === providerId ? null : curr));
      }
    }
  };

  useEffect(() => {
    if (!open || !selectedHostId || modelMode !== "custom") {
      return;
    }
    const providerId = selectedProvider.trim();
    if (!providerId || !selectedProviderEntry) {
      return;
    }
    if (normalizeProviderModelOptions(selectedProviderEntry).length > 0) {
      return;
    }
    if (typeof targetHostEntry?.listProviderModels !== "function") {
      return;
    }
    const attemptKey = `${selectedHostId}:${providerId}`;
    if (attemptedOnDemandProvidersRef.current.has(attemptKey)) {
      return;
    }
    void loadModelsForProvider(selectedHostId, providerId);
  }, [open, selectedHostId, modelMode, selectedProvider, selectedProviderEntry, targetHostEntry]);

  const handleRefreshCatalog = async () => {
    if (!selectedHostId || !targetHostEntry) return;
    const refreshFn = targetHostEntry.refreshProviders ?? targetHostEntry.listProviders;
    if (typeof refreshFn !== "function") return;
    const targetHost = selectedHostId;
    const reqSeq = ++providerReqSeqRef.current;
    modelReqSeqRef.current += 1;
    attemptedOnDemandProvidersRef.current.clear();
    setProviderModelsError(null);
    setProviderCatalogError(null);
    setLoadingProviderModels(null);
    setRefreshingProviders(true);
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const list = await Promise.race([
        Promise.resolve(refreshFn()),
        new Promise<never>((_, reject) => {
          safetyTimer = setTimeout(() => {
            reject(new Error("Timed out refreshing catalog"));
          }, 15_000);
        }),
      ]);
      if (
        !mountedRef.current ||
        !openRef.current ||
        reqSeq !== providerReqSeqRef.current ||
        selectedHostIdRef.current !== targetHost
      ) {
        return;
      }
      if (Array.isArray(list) && list.length > 0) {
        setHostProviders(list);
        setProviderCatalogError(null);
      } else {
        setHostProviders((prev) => (prev.length > 0 ? prev : []));
        setProviderCatalogError(t("bots.modelCatalogEmpty"));
      }
    } catch (err) {
      if (
        mountedRef.current &&
        openRef.current &&
        reqSeq === providerReqSeqRef.current &&
        selectedHostIdRef.current === targetHost
      ) {
        setProviderCatalogError(
          t("bots.modelCatalogRefreshFailed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    } finally {
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer);
      }
      if (mountedRef.current && reqSeq === providerReqSeqRef.current) {
        setRefreshingProviders(false);
      }
    }
  };

  const handleSelectModelMode = (nextMode: "auto" | "custom") => {
    setModelMode(nextMode);
    if (nextMode === "auto") {
      modelReqSeqRef.current += 1;
      autoSelectModelForProviderRef.current = null;
      if (loadingProviderModels && selectedHostId) {
        attemptedOnDemandProvidersRef.current.delete(`${selectedHostId}:${loadingProviderModels}`);
      }
      setLoadingProviderModels(null);
      return;
    }
    if (nextMode === "custom" && !selectedProvider.trim() && availableProviders.length > 0) {
      const next = resolveProviderSelectionTransition({
        prevProvider: null,
        prevModel: null,
        prevThinkingOptionId: null,
        nextProvider: availableProviders[0]!.provider,
        catalog: hostProviders,
      });
      const nextProviderId = next.provider ?? availableProviders[0]!.provider;
      autoSelectModelForProviderRef.current = next.model ? null : nextProviderId;
      setSelectedProvider(next.provider ?? "");
      setSelectedModel(next.model ?? "");
      setSelectedThinkingOptionId(next.thinkingOptionId ?? "");
      setModelSearchQuery("");
      setProviderModelsError(null);
    }
  };

  const handleSelectProvider = (providerId: string) => {
    const prevTrimmed = selectedProvider.trim();
    if (providerId !== prevTrimmed) {
      modelReqSeqRef.current += 1;
      if (loadingProviderModels && selectedHostId) {
        attemptedOnDemandProvidersRef.current.delete(`${selectedHostId}:${loadingProviderModels}`);
      }
      setLoadingProviderModels(null);
    }
    const next = resolveProviderSelectionTransition({
      prevProvider: selectedProvider,
      prevModel: selectedModel,
      prevThinkingOptionId: selectedThinkingOptionId,
      nextProvider: providerId,
      catalog: hostProviders,
    });
    const nextProviderId = next.provider ?? providerId;
    autoSelectModelForProviderRef.current =
      providerId !== prevTrimmed && !next.model ? nextProviderId : null;
    setModelMode("custom");
    setSelectedProvider(nextProviderId);
    setSelectedModel(next.model ?? "");
    setSelectedThinkingOptionId(next.thinkingOptionId ?? "");
    setModelSearchQuery("");
    setShowLegacyModels(false);
    setProviderModelsError(null);
  };

  const handleSelectModel = (modelOption: BotProviderModelOption) => {
    autoSelectModelForProviderRef.current = null;
    setModelMode("custom");
    setSelectedModel(modelOption.id);
    const validThinking = resolveNextThinkingOptionId({
      nextProvider: selectedProvider,
      nextModel: modelOption.id,
      currentThinkingOptionId: selectedThinkingOptionId,
      catalog: hostProviders,
    });
    setSelectedThinkingOptionId(validThinking ?? "");
  };

  const handleManualProviderChange = (nextText: string) => {
    autoSelectModelForProviderRef.current = null;
    setSelectedProvider(nextText);
    const validThinking = resolveNextThinkingOptionId({
      nextProvider: nextText,
      nextModel: selectedModel,
      currentThinkingOptionId: selectedThinkingOptionId,
      catalog: hostProviders,
    });
    setSelectedThinkingOptionId(validThinking ?? "");
  };

  const handleManualModelChange = (nextText: string) => {
    autoSelectModelForProviderRef.current = null;
    setSelectedModel(nextText);
    const validThinking = resolveNextThinkingOptionId({
      nextProvider: selectedProvider,
      nextModel: nextText,
      currentThinkingOptionId: selectedThinkingOptionId,
      catalog: hostProviders,
    });
    setSelectedThinkingOptionId(validThinking ?? "");
  };

  const availableTeams = useMemo(() => {
    const members: readonly TeamMemberProfile[] = targetHostEntry?.latestSnapshot?.members ?? [];
    const set = new Set<string>();
    members.forEach((member) => {
      (member.teams ?? []).forEach((team) => {
        if (team) set.add(team);
      });
    });
    return Array.from(set).sort();
  }, [targetHostEntry]);

  const previewAvatar: BotAvatarModel = useMemo(() => {
    if (avatarKind === "emoji") {
      return {
        kind: "emoji",
        emoji: emojiText.trim() || "🤖",
        color: avatarColor,
      };
    }
    if (avatarKind === "lucide") {
      return {
        kind: "lucide",
        iconName: lucideName.trim() || "Bot",
        color: avatarColor,
      };
    }
    if (avatarKind === "image") {
      return {
        kind: "image",
        hasImage: Boolean(avatarDataUri),
        color: avatarColor,
      };
    }
    return {
      kind: "preset",
      presetId: avatarPresetId,
      color: avatarColor,
    };
  }, [avatarKind, emojiText, lucideName, avatarDataUri, avatarPresetId, avatarColor]);

  const handlePickStarterPreset = (nextId: BotCreateStarterPresetId) => {
    const preset = getBotCreateStarterPreset(nextId);
    if (!preset) return;
    setStarterPresetId(preset.id);
    setTemplateId(preset.baseTemplateId);
    setAvatarKind(preset.defaultAvatar.kind);
    setAvatarColor(preset.defaultAvatar.color);
    if (preset.defaultAvatar.kind === "preset") {
      setAvatarPresetId(preset.defaultAvatar.presetId);
    } else if (preset.defaultAvatar.kind === "lucide") {
      setLucideName(preset.defaultAvatar.iconName);
    } else if (preset.defaultAvatar.kind === "emoji") {
      setEmojiText(preset.defaultAvatar.emoji);
    }
    if (isBotCreateStarterDefaultName(name)) {
      setName(isZh ? preset.defaultNameZh : preset.defaultNameEn);
    }
    setDefaultAttachmentRole(preset.defaultAttachmentRole);
    setPlanGateEnabled(preset.planGateEnabled);
    setHidden(preset.hidden);
    setSelectedToolGroups([...preset.recommendedToolGroups]);
    setSelectedEventPresetIds([]);
    oneLineReqSeqRef.current += 1;
    setOneLineGenerating(false);
    setSoulAiDraft(false);
    setAgentsAiDraft(false);
    setSoulMarkdown(isZh ? preset.defaultSoulMarkdownZh : preset.defaultSoulMarkdown);
    setAgentsMarkdown(isZh ? preset.defaultAgentsMarkdownZh : preset.defaultAgentsMarkdown);
  };

  const handleOneLineGenerate = async () => {
    const optimizeFn = targetHostEntry?.optimizeText;
    if (!optimizeFn || oneLineGenerating) return;
    const instruction = oneLinePrompt.trim();
    if (!instruction) return;
    const seq = ++oneLineReqSeqRef.current;
    setOneLineGenerating(true);
    const contextHints = {
      botName: name.trim(),
      templateId: starterPresetId,
      scope,
    };
    const resolvedLocale = isZh ? "zh-CN" : "en";
    const extractDraft = (
      result: PromiseSettledResult<{
        ok: boolean;
        optimizedText: string;
        error?: string | null;
      }>,
    ): { ok: true; text: string } | { ok: false; error: string } => {
      if (result.status === "rejected") {
        const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
        return { ok: false, error: msg || t("bots.aiOptimizeFailed") };
      }
      const value = result.value;
      if (!value.ok || value.optimizedText.trim().length === 0) {
        return { ok: false, error: value.error?.trim() || t("bots.aiOptimizeFailed") };
      }
      return { ok: true, text: value.optimizedText };
    };
    try {
      const [soulRes, agentsRes] = await Promise.allSettled([
        optimizeFn({
          fieldKind: "bot_soul",
          currentText: "",
          instruction,
          locale: resolvedLocale,
          ...(actorMemberId ? { actorMemberId } : {}),
          contextHints,
        }),
        optimizeFn({
          fieldKind: "bot_agents",
          currentText: "",
          instruction,
          locale: resolvedLocale,
          ...(actorMemberId ? { actorMemberId } : {}),
          contextHints,
        }),
      ]);
      if (!mountedRef.current || !openRef.current || seq !== oneLineReqSeqRef.current) {
        return;
      }
      const soulDraft = extractDraft(soulRes);
      const agentsDraft = extractDraft(agentsRes);
      const failures: string[] = [];
      if (soulDraft.ok) {
        setSoulMarkdown(soulDraft.text);
        setSoulAiDraft(true);
      } else {
        failures.push(t("bots.oneLineCreateSoulFailed", { error: soulDraft.error }));
      }
      if (agentsDraft.ok) {
        setAgentsMarkdown(agentsDraft.text);
        setAgentsAiDraft(true);
        setShowAgentsEditor(true);
      } else {
        failures.push(t("bots.oneLineCreateAgentsFailed", { error: agentsDraft.error }));
      }
      if (failures.length > 0) {
        toast.error(failures.join(" · "));
      }
    } finally {
      if (mountedRef.current && seq === oneLineReqSeqRef.current) {
        setOneLineGenerating(false);
      }
    }
  };

  const handleToggleToolGroup = (group: BotBuiltinToolGroup) => {
    setSelectedToolGroups((prev) =>
      prev.includes(group) ? prev.filter((item) => item !== group) : [...prev, group],
    );
  };

  const handleToggleEventPreset = (presetId: string) => {
    setSelectedEventPresetIds((prev) =>
      prev.includes(presetId) ? prev.filter((item) => item !== presetId) : [...prev, presetId],
    );
  };

  const handleUploadAvatar = async () => {
    const uri = await pickImageFileAsDataUri();
    if (!uri) {
      return;
    }
    setAvatarDataUri(uri);
    setAvatarKind("image");
  };

  const handleToggleMcpTemplate = (id: string) => {
    setSelectedMcpIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const eligibleDelegateTargets = useMemo(
    () =>
      sameHostBots.filter((item) => {
        if (scope === "team" && item.bot.scope !== "team") {
          return false;
        }
        return true;
      }),
    [sameHostBots, scope],
  );

  const handleToggleDelegateTarget = (targetBotId: string) => {
    if (!allowedDelegateBotIds.includes(targetBotId)) {
      setDelegateAllowlistMode("specific");
    }
    setAllowedDelegateBotIds((prev) => {
      if (prev.includes(targetBotId)) {
        return prev.filter((id) => id !== targetBotId);
      }
      return sanitizeAllowedDelegateBotIds([...prev, targetBotId], null);
    });
  };

  const handleSelectScope = (nextScope: BotScope) => {
    setScope(nextScope);
    if (nextScope === "team") {
      setIsPrimaryPersonalBot(false);
      setAllowedDelegateBotIds((prev) =>
        prev.filter(
          (id) => sameHostBots.find((item) => item.bot.id === id)?.bot.scope !== "personal",
        ),
      );
    }
  };

  const handleResetRoutingPolicy = () => {
    setRoutingDefaultPresetId("");
    setRoutingEscalationMode("inherit");
    setRoutingCrossProviderRelayMode("inherit");
    setRoutingAutoRolloverMode("inherit");
  };

  const handleSubmit = async () => {
    if (!actorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName || !targetHostEntry?.createBot) {
      return;
    }
    setSubmitting(true);
    try {
      const mcpBindings: BotMcpBinding[] = selectedMcpIds.map((id) => ({
        templateId: id,
        enabled: true,
      }));
      const externalMcpIds = mcpTemplates
        .filter((tpl) => selectedMcpIds.includes(tpl.id) && tpl.role === "memory")
        .map((tpl) => tpl.id);

      const modelPayload = buildBotModelSubmitPayload({
        mode: modelMode,
        provider: selectedProvider,
        model: selectedModel,
        thinkingOptionId: selectedThinkingOptionId,
        isEditing: false,
      });

      const effectiveIsPrimaryPersonalBot = scope === "personal" && isPrimaryPersonalBot;
      const effectiveHidden = effectiveIsPrimaryPersonalBot ? false : hidden;

      const nextRoutingPolicy: BotRoutingPolicy = {};
      const cleanPresetId = routingDefaultPresetId.trim();
      if (cleanPresetId) {
        nextRoutingPolicy.defaultPresetId = cleanPresetId;
      }
      const escBool = routingTriStateToBool(routingEscalationMode);
      if (escBool !== undefined) {
        nextRoutingPolicy.escalationEnabled = escBool;
      }
      const relayBool = routingTriStateToBool(routingCrossProviderRelayMode);
      if (relayBool !== undefined) {
        nextRoutingPolicy.allowCrossProviderRelay = relayBool;
      }
      const rolloverBool = routingTriStateToBool(routingAutoRolloverMode);
      if (rolloverBool !== undefined) {
        nextRoutingPolicy.autoRolloverPrimaryThreads = rolloverBool;
      }
      const hasRoutingPolicy = Object.keys(nextRoutingPolicy).length > 0;

      const eventPresets =
        getBotCreateStarterPreset(starterPresetId)?.recommendedEventSubscriptions ?? [];
      const eventSubscriptions = eventPresets
        .filter((preset) => selectedEventPresetIds.includes(preset.id))
        .map((preset) => ({
          id: preset.id,
          eventKind: preset.eventKind,
          promptTemplate: preset.promptTemplate,
          threadMode: "dedicated" as const,
          enabled: true,
        }));

      const res = await targetHostEntry.createBot({
        name: trimmedName,
        ...(shortName.trim() ? { shortName: shortName.trim() } : {}),
        templateId,
        avatar: previewAvatar,
        ...(avatarKind === "image" && avatarDataUri ? { avatarDataUri } : {}),
        scope,
        actorMemberId,
        teamSlug: scope === "team" ? teamSlug : null,
        ...(modelPayload.provider ? { provider: modelPayload.provider } : {}),
        ...(modelPayload.model ? { model: modelPayload.model } : {}),
        ...(modelPayload.thinkingOptionId
          ? { thinkingOptionId: modelPayload.thinkingOptionId }
          : {}),
        ...(soulMarkdown.trim() ? { soulMarkdown } : {}),
        ...(agentsMarkdown.trim() ? { agentsMarkdown } : {}),
        memoryPolicy: {
          mode: memoryMode,
          externalMcpIds,
          autoExtractMemory: false,
          coreMemoryMaxBytes: 8192,
        },
        mcpBindings,
        enabledBuiltinToolGroups: selectedToolGroups,
        ...(enablePeriodicLearning ? { enablePeriodicLearning: true } : {}),
        ...(eventSubscriptions.length > 0 ? { eventSubscriptions } : {}),
        autoAttachToAgents,
        defaultAttachmentRole,
        planGateEnabled,
        hidden: effectiveHidden,
        isPrimaryPersonalBot: effectiveIsPrimaryPersonalBot,
        allowedDelegateBotIds: sanitizeAllowedDelegateBotIds(
          scope === "team"
            ? allowedDelegateBotIds.filter(
                (id) => sameHostBots.find((b) => b.bot.id === id)?.bot.scope !== "personal",
              )
            : allowedDelegateBotIds,
          null,
        ),
        ...(hasRoutingPolicy ? { routingPolicy: nextRoutingPolicy } : {}),
      });

      let demoteWarning = false;
      const isNowPrimary = scope === "personal" && isPrimaryPersonalBot;
      if (isNowPrimary && actorMemberId) {
        const pub = await publishPrimaryBotPreference(
          actorMemberId,
          makeBotDockKey(selectedHostId, res.summary.bot.id),
          res.summary.bot.updatedAt,
        );
        const demoteResult = await demoteOtherHostPrimaryPersonalBots({
          actorMemberId,
          promotedHostId: selectedHostId,
          skipHostIds: pub.succeededHostIds,
        });
        const hasPrefSyncWarning = Array.from(pub.failedHostIds).some(
          (hid) => hid !== selectedHostId,
        );
        demoteWarning = demoteResult.demoteWarning || hasPrefSyncWarning;
      }
      notifyTeamBotsChanged();
      if (demoteWarning) {
        toast.show(t("bots.primaryCrossHostDemoteWarn", { name: trimmedName }), {
          variant: "warning",
        });
      } else {
        toast.show(t("bots.toastCreated", { name: trimmedName }), { variant: "success" });
      }
      onSaved?.(res.summary);
      onOpenChange(false);
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const canRefreshCatalog = Boolean(
    selectedHostId && (targetHostEntry?.refreshProviders || targetHostEntry?.listProviders),
  );
  const recommendedEventPresets =
    getBotCreateStarterPreset(starterPresetId)?.recommendedEventSubscriptions ?? [];

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t("bots.newBotTitle")}
      icon={<Icon name="Bot" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content scrollable={false} style={styles.modalContentWrap}>
        <ScrollView
          testID="bot-editor-scroll-body"
          style={styles.modalScroll}
          contentContainerStyle={styles.modalScrollContent}
        >
          {!actorMemberId ? (
            <View
              style={[
                botFormStyles.noticeBox,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
              ]}
            >
              <Text style={[botFormStyles.noticeText, { color: theme.colors.foreground }]}>
                {t("bots.needActorNotice")}
              </Text>
            </View>
          ) : null}

          <View testID="bot-editor-starter-presets" style={botFormStyles.section}>
            <Text style={[botFormStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
              {t("bots.starterPresetsLabel")}
            </Text>
            <View style={botFormStyles.chipRow}>
              {BOT_CREATE_STARTER_PRESETS.map((preset) => {
                const active = starterPresetId === preset.id;
                let label = t("bots.starterPresetCustom");
                if (preset.id === "reviewer") {
                  label = t("bots.starterPresetReviewer");
                } else if (preset.id === "ops") {
                  label = t("bots.starterPresetOps");
                } else if (preset.id === "conductor") {
                  label = t("bots.starterPresetCoordinator");
                }
                return (
                  <Pressable
                    key={preset.id}
                    testID={`bot-editor-starter-${preset.id}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => handlePickStarterPreset(preset.id)}
                    style={[
                      botFormStyles.chipBtn,
                      webNoOutlineStyle,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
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
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
              {t("bots.starterPresetsHint")}
            </Text>
          </View>

          <BotAvatarPickerSection
            theme={theme}
            previewAvatar={previewAvatar}
            avatarKind={avatarKind}
            avatarPresetId={avatarPresetId}
            avatarColor={avatarColor}
            emojiText={emojiText}
            lucideName={lucideName}
            avatarDataUri={avatarDataUri}
            scope={scope}
            hostId={selectedHostId || null}
            onChangeKind={setAvatarKind}
            onChangePresetId={setAvatarPresetId}
            onChangeColor={setAvatarColor}
            onChangeEmoji={setEmojiText}
            onChangeLucide={setLucideName}
            onUploadImage={() => void handleUploadAvatar()}
            onClearImage={() => {
              setAvatarDataUri(null);
              setAvatarKind("preset");
            }}
          />

          <BotIdentityPolicySection
            theme={theme}
            name={name}
            shortName={shortName}
            scope={scope}
            teamSlug={teamSlug}
            availableTeams={availableTeams}
            hostChoices={capableHosts}
            selectedHostId={selectedHostId}
            autoAttachToAgents={autoAttachToAgents}
            defaultAttachmentRole={defaultAttachmentRole}
            planGateEnabled={planGateEnabled}
            isPrimaryPersonalBot={isPrimaryPersonalBot}
            hidden={hidden}
            delegateAllowlistMode={delegateAllowlistMode}
            allowedDelegateBotIds={allowedDelegateBotIds}
            eligibleDelegateTargets={eligibleDelegateTargets}
            onChangeName={setName}
            onChangeShortName={setShortName}
            onSelectScope={handleSelectScope}
            onChangeTeamSlug={setTeamSlug}
            onSelectHostId={setSelectedHostId}
            onChangeAutoAttach={setAutoAttachToAgents}
            onChangeDefaultRole={setDefaultAttachmentRole}
            onChangePlanGate={setPlanGateEnabled}
            onChangePrimaryPersonalBot={(nextPrimary) => {
              setIsPrimaryPersonalBot(nextPrimary);
              if (nextPrimary) {
                setHidden(false);
              }
            }}
            onChangeHidden={setHidden}
            onChangeDelegateMode={(mode) => {
              setDelegateAllowlistMode(mode);
              if (mode === "all") {
                setAllowedDelegateBotIds([]);
              }
            }}
            onToggleDelegateTarget={handleToggleDelegateTarget}
            afterDelegateSlot={
              <>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {t("bots.toolGroupsLabel")}
                </Text>
                <View style={botFormStyles.chipRow}>
                  {EDITOR_TOOL_GROUPS.map((group) => {
                    const active = selectedToolGroups.includes(group);
                    return (
                      <Pressable
                        key={group}
                        accessibilityRole="button"
                        onPress={() => handleToggleToolGroup(group)}
                        style={[
                          botFormStyles.chipBtn,
                          webNoOutlineStyle,
                          {
                            backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                            fontSize: 11,
                          }}
                        >
                          {t(getEditorToolGroupLabelKey(group))}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {recommendedEventPresets.length > 0 ? (
                  <View style={botFormStyles.pickerSubBlock}>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {t("bots.recommendedEventsLabel")}
                    </Text>
                    <View style={botFormStyles.chipRow}>
                      {recommendedEventPresets.map((preset) => {
                        const checked = selectedEventPresetIds.includes(preset.id);
                        return (
                          <Pressable
                            key={preset.id}
                            accessibilityRole="button"
                            onPress={() => handleToggleEventPreset(preset.id)}
                            style={[
                              botFormStyles.chipBtn,
                              webNoOutlineStyle,
                              {
                                backgroundColor: checked
                                  ? theme.colors.surface2
                                  : theme.colors.surface1,
                                borderColor: checked ? theme.colors.accent : theme.colors.border,
                              },
                            ]}
                          >
                            {checked ? (
                              <Icon name="Check" size={11} color={theme.colors.accent} />
                            ) : null}
                            <Text
                              style={{
                                color: checked
                                  ? theme.colors.foreground
                                  : theme.colors.foregroundMuted,
                                fontSize: 11,
                              }}
                            >
                              {isZh ? preset.labelZh : preset.labelEn}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                      {t("bots.recommendedEventsHint")}
                    </Text>
                  </View>
                ) : null}
              </>
            }
          />

          <BotModelPickerSection
            theme={theme}
            isEditing={false}
            hostProviders={hostProviders}
            modelMode={modelMode}
            selectedProvider={selectedProvider}
            selectedModel={selectedModel}
            selectedThinkingOptionId={selectedThinkingOptionId}
            modelSearchQuery={modelSearchQuery}
            showLegacyModels={showLegacyModels}
            showUnavailableProviders={showUnavailableProviders}
            showManualModelInput={showManualModelInput}
            refreshingProviders={refreshingProviders}
            loadingProviderModels={loadingProviderModels}
            providerModelsError={providerModelsError}
            providerCatalogError={providerCatalogError}
            canRefreshCatalog={canRefreshCatalog}
            canRetryLoadModels={Boolean(selectedHostId && targetHostEntry?.listProviderModels)}
            onRefreshCatalog={() => void handleRefreshCatalog()}
            onSelectModelMode={handleSelectModelMode}
            onSelectProvider={handleSelectProvider}
            onToggleUnavailableProviders={() => setShowUnavailableProviders((prev) => !prev)}
            onRetryLoadModels={(providerId) => {
              void loadModelsForProvider(selectedHostId, providerId, { force: true });
            }}
            onChangeSearchQuery={setModelSearchQuery}
            onSelectModel={handleSelectModel}
            onToggleLegacyModels={() => setShowLegacyModels((prev) => !prev)}
            onChangeThinkingOption={setSelectedThinkingOptionId}
            onToggleManualInput={() => setShowManualModelInput((prev) => !prev)}
            onChangeManualProvider={handleManualProviderChange}
            onChangeManualModel={handleManualModelChange}
          />

          <BotRoutingPolicySection
            theme={theme}
            effectiveHostRouting={effectiveHostRouting}
            routingDefaultPresetId={routingDefaultPresetId}
            routingEscalationMode={routingEscalationMode}
            routingCrossProviderRelayMode={routingCrossProviderRelayMode}
            routingAutoRolloverMode={routingAutoRolloverMode}
            preservedPresetOverrides={null}
            onChangeDefaultPresetId={setRoutingDefaultPresetId}
            onChangeEscalationMode={setRoutingEscalationMode}
            onChangeRelayMode={setRoutingCrossProviderRelayMode}
            onChangeRolloverMode={setRoutingAutoRolloverMode}
            onReset={handleResetRoutingPolicy}
          />

          <View style={botFormStyles.section}>
            <Text style={[botFormStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
              {t("bots.memorySection")}
            </Text>
            <View style={botFormStyles.chipRow}>
              {(["local", "mcp", "hybrid"] as const).map((mode) => {
                const active = memoryMode === mode;
                let label = t("bots.memoryModeHybrid");
                if (mode === "local") {
                  label = t("bots.memoryModeLocal");
                } else if (mode === "mcp") {
                  label = t("bots.memoryModeMcp");
                }
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="button"
                    onPress={() => setMemoryMode(mode)}
                    style={[
                      botFormStyles.chipBtn,
                      webNoOutlineStyle,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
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

            {mcpTemplates.length > 0 ? (
              <View style={botFormStyles.chipRow}>
                {mcpTemplates.map((tpl) => {
                  const active = selectedMcpIds.includes(tpl.id);
                  return (
                    <Pressable
                      key={tpl.id}
                      accessibilityRole="button"
                      onPress={() => handleToggleMcpTemplate(tpl.id)}
                      style={[
                        botFormStyles.chipBtn,
                        webNoOutlineStyle,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontSize: 11,
                        }}
                      >
                        {tpl.name}
                        {tpl.role === "memory" ? ` (${t("bots.mcpRoleMemory")})` : ""}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            <Pressable
              testID="bot-editor-periodic-learning-toggle"
              accessibilityRole="checkbox"
              accessibilityState={{ checked: enablePeriodicLearning }}
              onPress={() => setEnablePeriodicLearning((prev) => !prev)}
              style={styles.checkboxRow}
            >
              <View
                style={[
                  styles.checkboxBox,
                  {
                    borderColor: enablePeriodicLearning ? theme.colors.accent : theme.colors.border,
                    backgroundColor: enablePeriodicLearning
                      ? theme.colors.accent
                      : theme.colors.surface1,
                  },
                ]}
              >
                {enablePeriodicLearning ? <Icon name="Check" size={11} color={accentFg} /> : null}
              </View>
              <Text style={{ color: theme.colors.foreground, fontSize: 12, flex: 1 }}>
                {t("bots.enablePeriodicLearningCheckbox")}
              </Text>
            </Pressable>
            {targetHostEntry?.optimizeText ? (
              <View
                style={[
                  styles.oneLineCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.oneLineHeader}>
                  <Icon name="Sparkles" size={12} color={theme.colors.accent} />
                  <Text style={[botFormStyles.sectionLabel, { color: theme.colors.foreground }]}>
                    {t("bots.oneLineCreateLabel")}
                  </Text>
                </View>
                <View style={styles.oneLineInputRow}>
                  <TextInput
                    testID="bot-editor-one-line-input"
                    value={oneLinePrompt}
                    onChangeText={setOneLinePrompt}
                    editable={!oneLineGenerating && !submitting}
                    placeholder={t("bots.oneLineCreatePlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    onSubmitEditing={() => {
                      if (
                        !oneLineImeRef.current &&
                        !oneLineGenerating &&
                        !submitting &&
                        oneLinePrompt.trim()
                      ) {
                        void handleOneLineGenerate();
                      }
                    }}
                    {...(Platform.OS === "web"
                      ? ({
                          onCompositionStart: () => {
                            oneLineImeRef.current = true;
                          },
                          onCompositionEnd: () => {
                            oneLineImeRef.current = false;
                          },
                        } as object)
                      : {})}
                    style={[
                      botFormStyles.input,
                      styles.oneLineInput,
                      {
                        color: theme.colors.foreground,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  />
                  <Pressable
                    testID="bot-editor-one-line-generate"
                    accessibilityRole="button"
                    disabled={oneLineGenerating || submitting || !oneLinePrompt.trim()}
                    onPress={() => void handleOneLineGenerate()}
                    style={[
                      styles.oneLineBtn,
                      {
                        backgroundColor: theme.colors.accent,
                        opacity:
                          oneLineGenerating || submitting || !oneLinePrompt.trim() ? 0.55 : 1,
                      },
                    ]}
                  >
                    <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                      {oneLineGenerating
                        ? t("bots.oneLineCreateRunning")
                        : t("bots.oneLineCreateAction")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
            {soulAiDraft ? (
              <View
                testID="bot-editor-soul-ai-draft-badge"
                style={[
                  botFormStyles.inlineTag,
                  { borderColor: theme.colors.accent, alignSelf: "flex-start" },
                ]}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}>
                  {t("bots.oneLineAiDraftBadge")}
                </Text>
              </View>
            ) : null}
            <AgentTextAssist
              theme={theme}
              fieldKind="bot_soul"
              value={soulMarkdown}
              onApply={setSoulMarkdown}
              onOptimize={targetHostEntry?.optimizeText}
              actorMemberId={actorMemberId}
              resetKey={`${open ? 1 : 0}:${starterPresetId}`}
              contextHints={{
                botName: name.trim(),
                templateId: starterPresetId,
                scope,
              }}
              label={t("bots.soulLabel")}
            />
            <TextInput
              value={soulMarkdown}
              onChangeText={setSoulMarkdown}
              multiline
              placeholder={t("bots.soulLabel")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.textarea,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            />
            <Pressable
              accessibilityRole="button"
              onPress={() => setShowAgentsEditor((prev) => !prev)}
              style={[
                botFormStyles.smallActionBtn,
                {
                  backgroundColor: showAgentsEditor ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: showAgentsEditor ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Text
                style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "500" }}
              >
                {`${showAgentsEditor ? "▾" : "▸"} ${t("bots.editorAgentsSectionToggle")}`}
              </Text>
            </Pressable>
            {showAgentsEditor ? (
              <>
                {agentsAiDraft ? (
                  <View
                    testID="bot-editor-agents-ai-draft-badge"
                    style={[
                      botFormStyles.inlineTag,
                      { borderColor: theme.colors.accent, alignSelf: "flex-start" },
                    ]}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}>
                      {t("bots.oneLineAiDraftBadge")}
                    </Text>
                  </View>
                ) : null}
                <AgentTextAssist
                  theme={theme}
                  fieldKind="bot_agents"
                  value={agentsMarkdown}
                  onApply={setAgentsMarkdown}
                  onOptimize={targetHostEntry?.optimizeText}
                  actorMemberId={actorMemberId}
                  resetKey={`${open ? 1 : 0}:${starterPresetId}`}
                  contextHints={{
                    botName: name.trim(),
                    templateId: starterPresetId,
                    scope,
                  }}
                  label={t("bots.agentsLabel")}
                />
                <TextInput
                  value={agentsMarkdown}
                  onChangeText={setAgentsMarkdown}
                  multiline
                  placeholder={t("bots.agentsLabel")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.textarea,
                    {
                      color: theme.colors.foreground,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                />
              </>
            ) : null}
          </View>
        </ScrollView>

        <View
          testID="bot-editor-sticky-footer"
          style={[
            botFormStyles.stickyFooterRow,
            {
              borderTopColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenChange(false)}
            style={[
              botFormStyles.footerBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              {t("bots.cancelAction")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={submitting || !actorMemberId || !name.trim() || !targetHostEntry?.createBot}
            onPress={() => void handleSubmit()}
            style={[
              botFormStyles.footerBtn,
              {
                backgroundColor: theme.colors.accent,
                borderColor: theme.colors.accent,
                opacity:
                  submitting || !actorMemberId || !name.trim() || !targetHostEntry?.createBot
                    ? 0.5
                    : 1,
              },
            ]}
          >
            <Text style={{ color: accentFg, fontSize: 13, fontWeight: "600" }}>
              {submitting ? t("bots.savingAction") : t("bots.createAction")}
            </Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modalContentWrap: {
    flex: 1,
    flexShrink: 1,
    minHeight: 0,
  },
  modalScroll: {
    flex: 1,
    flexShrink: 1,
    minHeight: 0,
  },
  modalScrollContent: {
    padding: 16,
    gap: 12,
  },
  textarea: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 88,
    fontSize: 12,
    textAlignVertical: "top",
  },
  oneLineCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 6,
  },
  oneLineHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  oneLineInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  oneLineInput: {
    flex: 1,
    paddingVertical: 6,
    fontSize: 12,
  },
  oneLineBtn: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 6,
  },
  checkboxRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  checkboxBox: {
    width: 16,
    height: 16,
    borderRadius: 4,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
});
