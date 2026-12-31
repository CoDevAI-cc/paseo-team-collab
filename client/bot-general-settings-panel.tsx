import React, { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
  makeBotDockKey,
  sanitizeAllowedDelegateBotIds,
  splitBotProviderSpec,
  teamCollabSettings,
  type BotAttachmentRole,
  type BotAvatar as BotAvatarModel,
  type BotAvatarPresetId,
  type BotAutoAttachMode,
  type BotQuickAction,
  type BotRoutingPolicy,
  type BotRoutingPresetOverride,
  type BotRuntimeSummary,
  type BotScope,
  type HostModelRoutingSettings,
  type IdentityColorName,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  buildBotModelSubmitPayload,
  findProviderModelOption,
  normalizeProviderModelOptions,
  resolveNextThinkingOptionId,
  resolveProviderSelectionTransition,
  type BotProviderModelOption,
} from "../shared/bot-model-picker.js";
import { pickReadableForeground } from "./appearance.js";
import {
  BotAvatarPickerSection,
  BotIdentityPolicySection,
  BotModelPickerSection,
  BotRoutingPolicySection,
  boolToRoutingTriState,
  botFormStyles,
  routingTriStateToBool,
  sanitizePresetOverridesMap,
  upsertProviderModelsIntoCatalog,
  type RoutingTriState,
} from "./bot-form-fields.js";
import {
  demoteOtherHostPrimaryPersonalBots,
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  useTeamCollabHosts,
  type HostProviderOption,
} from "./host-registry.js";
import {
  BotQuickActionsSettingsSection,
  normalizeBotQuickActionsDraft,
  validateBotQuickActionsDraft,
} from "./bot-quick-actions-settings-section.js";
import { publishPrimaryBotPreference } from "./member-prefs-sync.js";
import { useTeamCollabTranslation } from "./messages.js";
import { pickImageFileAsDataUri } from "./web.js";

const BOT_OFFICE_ROOM_MAX_LEN = 64;
const BOT_ROLE_LABEL_MAX_LEN = 40;

export interface BotGeneralSettingsPanelProps {
  theme: PluginTheme;
  actorMemberId: string | null;
  summary: BotRuntimeSummary;
  canEdit: boolean;
  hostModelRoutingSettings?: HostModelRoutingSettings;
  initialFocusSection?: "quickActions" | null;
  onFocusSectionConsumed?(): void;
  onSaved?(summary: BotRuntimeSummary): void;
}

export function BotGeneralSettingsPanel({
  theme,
  actorMemberId,
  summary,
  canEdit,
  hostModelRoutingSettings,
  initialFocusSection = null,
  onFocusSectionConsumed,
  onSaved,
}: BotGeneralSettingsPanelProps) {
  const { t } = useTeamCollabTranslation();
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

  const targetHostId = summary.hostId;
  const sessionKey = `edit:${summary.hostId}:${summary.bot.id}`;

  const [avatarKind, setAvatarKind] = useState<"preset" | "emoji" | "lucide" | "image">("lucide");
  const [avatarPresetId, setAvatarPresetId] = useState<BotAvatarPresetId>("conductor");
  const [avatarColor, setAvatarColor] = useState<IdentityColorName>("indigo");
  const [emojiText, setEmojiText] = useState("🤖");
  const [lucideName, setLucideName] = useState("Bot");
  const [avatarDataUri, setAvatarDataUri] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [shortName, setShortName] = useState("");
  const [officeRoom, setOfficeRoom] = useState("");
  const [roleLabel, setRoleLabel] = useState("");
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
  const [preservedPresetOverrides, setPreservedPresetOverrides] = useState<Record<
    string,
    BotRoutingPresetOverride
  > | null>(null);
  const [quickActions, setQuickActions] = useState<BotQuickAction[]>([]);
  const [quickActionsHighlighted, setQuickActionsHighlighted] = useState(false);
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
  const [hostProviders, setHostProviders] = useState<HostProviderOption[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const activeHostIdRef = useRef(targetHostId);
  activeHostIdRef.current = targetHostId;
  const activeSessionKeyRef = useRef(sessionKey);
  activeSessionKeyRef.current = sessionKey;
  const selectedProviderRef = useRef(selectedProvider);
  selectedProviderRef.current = selectedProvider;
  const selectedModelRef = useRef(selectedModel);
  selectedModelRef.current = selectedModel;
  const selectedThinkingRef = useRef(selectedThinkingOptionId);
  selectedThinkingRef.current = selectedThinkingOptionId;
  const hostProvidersRef = useRef(hostProviders);
  hostProvidersRef.current = hostProviders;
  const mountedRef = useRef(true);
  const initializedSessionKeyRef = useRef<string | null>(null);
  const providerReqSeqRef = useRef(0);
  const modelReqSeqRef = useRef(0);
  const attemptedOnDemandProvidersRef = useRef<Set<string>>(new Set());
  const autoSelectModelForProviderRef = useRef<string | null>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const quickActionsYRef = useRef<number | null>(null);
  const pendingFocusQuickActionsRef = useRef(false);
  const hasConsumedFocusRef = useRef(false);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  // Key form initialization strictly by edit:<hostId>:<botId> so background store updates never wipe user drafts.
  useEffect(() => {
    if (initializedSessionKeyRef.current === sessionKey) {
      return;
    }
    initializedSessionKeyRef.current = sessionKey;
    attemptedOnDemandProvidersRef.current.clear();
    autoSelectModelForProviderRef.current = null;
    setModelSearchQuery("");
    setShowLegacyModels(false);
    setShowUnavailableProviders(false);
    setShowManualModelInput(false);
    setProviderModelsError(null);
    setProviderCatalogError(null);
    setLoadingProviderModels(null);
    setSubmitting(false);

    const bot = summary.bot;
    const splitSpec = splitBotProviderSpec(bot.provider, bot.model);
    const initProvider = splitSpec.provider ?? "";
    const initModel = initProvider ? (splitSpec.model ?? "") : "";
    const initThinking = initProvider ? (bot.thinkingOptionId ?? "") : "";
    setAvatarKind(bot.avatar.kind);
    setAvatarPresetId(bot.avatar.kind === "preset" ? bot.avatar.presetId : "conductor");
    setAvatarColor(bot.avatar.color);
    setEmojiText(bot.avatar.kind === "emoji" ? bot.avatar.emoji : "🤖");
    setLucideName(bot.avatar.kind === "lucide" ? bot.avatar.iconName : "Bot");
    setAvatarDataUri(summary.avatarDataUri);
    setName(bot.name);
    setShortName(bot.shortName ?? "");
    setOfficeRoom(bot.officeRoom ?? "");
    setRoleLabel(bot.roleLabel ?? "");
    setScope(bot.scope);
    setTeamSlug(bot.teamSlug);
    setAutoAttachToAgents(bot.autoAttachToAgents ?? "off");
    setDefaultAttachmentRole(bot.defaultAttachmentRole ?? "collaborator");
    setPlanGateEnabled(bot.planGateEnabled !== false);
    setIsPrimaryPersonalBot(bot.scope === "personal" ? Boolean(bot.isPrimaryPersonalBot) : false);
    setHidden(
      Boolean(bot.hidden) && !(bot.scope === "personal" && Boolean(bot.isPrimaryPersonalBot)),
    );
    const initDelegateIds = sanitizeAllowedDelegateBotIds(bot.allowedDelegateBotIds, bot.id);
    setAllowedDelegateBotIds(initDelegateIds);
    setDelegateAllowlistMode(initDelegateIds.length > 0 ? "specific" : "all");
    setModelMode(initProvider ? "custom" : "auto");
    setSelectedProvider(initProvider);
    setSelectedModel(initModel);
    setSelectedThinkingOptionId(initThinking);
    const initRouting = bot.routingPolicy;
    setRoutingDefaultPresetId(initRouting?.defaultPresetId?.trim() ?? "");
    setRoutingEscalationMode(boolToRoutingTriState(initRouting?.escalationEnabled));
    setRoutingCrossProviderRelayMode(boolToRoutingTriState(initRouting?.allowCrossProviderRelay));
    setRoutingAutoRolloverMode(boolToRoutingTriState(initRouting?.autoRolloverPrimaryThreads));
    setPreservedPresetOverrides(sanitizePresetOverridesMap(initRouting?.presetOverrides));
    setQuickActions((bot.quickActions ?? []).map((item) => ({ ...item })));
    quickActionsYRef.current = null;
    pendingFocusQuickActionsRef.current = false;
    hasConsumedFocusRef.current = false;
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setQuickActionsHighlighted(false);
  }, [sessionKey, summary]);

  const consumeFocusSectionOnce = () => {
    if (hasConsumedFocusRef.current) return;
    hasConsumedFocusRef.current = true;
    onFocusSectionConsumed?.();
  };

  const triggerQuickActionsHighlight = () => {
    setQuickActionsHighlighted(true);
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      pendingFocusQuickActionsRef.current = false;
      if (mountedRef.current) {
        setQuickActionsHighlighted(false);
      }
      highlightTimerRef.current = null;
    }, 1800);
    consumeFocusSectionOnce();
  };

  const scrollToQuickActionsIfReady = () => {
    if (!pendingFocusQuickActionsRef.current) return;
    if (quickActionsYRef.current === null) return;
    pendingFocusQuickActionsRef.current = false;
    scrollRef.current?.scrollTo?.({
      y: Math.max(0, quickActionsYRef.current - 8),
      animated: true,
    });
    triggerQuickActionsHighlight();
  };

  useEffect(() => {
    if (initialFocusSection !== "quickActions") {
      return;
    }
    hasConsumedFocusRef.current = false;
    pendingFocusQuickActionsRef.current = true;
    if (quickActionsYRef.current !== null) {
      scrollToQuickActionsIfReady();
    } else {
      // Schedule auto-fade and consume focus even when layout measurement hasn't fired.
      // Keep pendingFocusQuickActionsRef true so a late onLayout after parent clears initialFocusSection still scrolls.
      triggerQuickActionsHighlight();
    }
  }, [initialFocusSection, sessionKey]);

  const targetHostEntry = useMemo(
    () => (targetHostId ? getTeamCollabHostEntry(targetHostId) : null),
    [targetHostId, hosts],
  );

  useEffect(() => {
    providerReqSeqRef.current += 1;
    modelReqSeqRef.current += 1;
    attemptedOnDemandProvidersRef.current.clear();
    autoSelectModelForProviderRef.current = null;
    setProviderModelsError(null);
    setProviderCatalogError(null);
    setLoadingProviderModels(null);
    setRefreshingProviders(false);

    if (!targetHostId) {
      setHostProviders([]);
      setSameHostBots([]);
      return;
    }

    const entry = getTeamCollabHostEntry(targetHostId);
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
        })
        .catch(() => {
          if (!active || reqSeq !== providerReqSeqRef.current) return;
          setHostProviders([]);
        });
    } else {
      setHostProviders([]);
    }

    return () => {
      active = false;
    };
  }, [targetHostId, actorMemberId]);

  const availableProviders = useMemo(
    () => hostProviders.filter((opt) => opt.available),
    [hostProviders],
  );
  const selectedProviderEntry = useMemo(
    () => hostProviders.find((opt) => opt.provider === selectedProvider.trim()) ?? null,
    [hostProviders, selectedProvider],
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
        reqSeq !== modelReqSeqRef.current ||
        activeHostIdRef.current !== targetHost ||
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
        if (
          !selectedModelRef.current.trim() &&
          optionsList.length > 0 &&
          autoSelectModelForProviderRef.current === providerId
        ) {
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
          const matchedModel = findProviderModelOption(
            nextCatalog,
            providerId,
            selectedModelRef.current,
          );
          if (matchedModel !== null) {
            const validThinking = resolveNextThinkingOptionId({
              nextProvider: providerId,
              nextModel: selectedModelRef.current,
              currentThinkingOptionId: selectedThinkingRef.current,
              catalog: nextCatalog,
            });
            setSelectedThinkingOptionId(validThinking ?? "");
          }
        }
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== modelReqSeqRef.current ||
        activeHostIdRef.current !== targetHost ||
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
    if (!targetHostId || modelMode !== "custom") {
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
    const attemptKey = `${targetHostId}:${providerId}`;
    if (attemptedOnDemandProvidersRef.current.has(attemptKey)) {
      return;
    }
    void loadModelsForProvider(targetHostId, providerId);
  }, [targetHostId, modelMode, selectedProvider, selectedProviderEntry, targetHostEntry]);

  const handleRefreshCatalog = async () => {
    if (!targetHostId || !targetHostEntry) return;
    const refreshFn = targetHostEntry.refreshProviders ?? targetHostEntry.listProviders;
    if (typeof refreshFn !== "function") return;
    const capturedHost = targetHostId;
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
        reqSeq !== providerReqSeqRef.current ||
        activeHostIdRef.current !== capturedHost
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
        reqSeq === providerReqSeqRef.current &&
        activeHostIdRef.current === capturedHost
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
      if (loadingProviderModels && targetHostId) {
        attemptedOnDemandProvidersRef.current.delete(`${targetHostId}:${loadingProviderModels}`);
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
      if (loadingProviderModels && targetHostId) {
        attemptedOnDemandProvidersRef.current.delete(`${targetHostId}:${loadingProviderModels}`);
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

  const eligibleDelegateTargets = useMemo(
    () =>
      sameHostBots.filter((item) => {
        if (item.bot.id === summary.bot.id) {
          return false;
        }
        if (scope === "team" && item.bot.scope !== "team") {
          return false;
        }
        return true;
      }),
    [summary.bot.id, sameHostBots, scope],
  );

  const handleToggleDelegateTarget = (targetBotId: string) => {
    if (!allowedDelegateBotIds.includes(targetBotId)) {
      setDelegateAllowlistMode("specific");
    }
    setAllowedDelegateBotIds((prev) => {
      if (prev.includes(targetBotId)) {
        return prev.filter((id) => id !== targetBotId);
      }
      return sanitizeAllowedDelegateBotIds([...prev, targetBotId], summary.bot.id);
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

  const handleUploadAvatar = async () => {
    const uri = await pickImageFileAsDataUri();
    if (!uri) {
      return;
    }
    setAvatarDataUri(uri);
    setAvatarKind("image");
  };

  const handleResetRoutingPolicy = () => {
    setRoutingDefaultPresetId("");
    setRoutingEscalationMode("inherit");
    setRoutingCrossProviderRelayMode("inherit");
    setRoutingAutoRolloverMode("inherit");
    setPreservedPresetOverrides(null);
  };

  const handleSubmit = async () => {
    if (!canEdit || submitting) return;
    if (!actorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName || !targetHostEntry?.updateBot) {
      return;
    }
    const quickActionsValidation = validateBotQuickActionsDraft(quickActions);
    if (!quickActionsValidation.valid) {
      return;
    }
    const trimmedOfficeRoom = officeRoom.trim();
    const trimmedRoleLabel = roleLabel.trim();
    if (
      trimmedOfficeRoom.length > BOT_OFFICE_ROOM_MAX_LEN ||
      trimmedRoleLabel.length > BOT_ROLE_LABEL_MAX_LEN
    ) {
      return;
    }
    const normalizedQuickActions = normalizeBotQuickActionsDraft(quickActions);
    const capturedSessionKey = sessionKey;
    setSubmitting(true);
    try {
      const modelPayload = buildBotModelSubmitPayload({
        mode: modelMode,
        provider: selectedProvider,
        model: selectedModel,
        thinkingOptionId: selectedThinkingOptionId,
        isEditing: true,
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
      if (preservedPresetOverrides && Object.keys(preservedPresetOverrides).length > 0) {
        nextRoutingPolicy.presetOverrides = preservedPresetOverrides;
      }
      const hasRoutingPolicy = Object.keys(nextRoutingPolicy).length > 0;

      const origSplit = splitBotProviderSpec(summary.bot.provider, summary.bot.model);
      const origProvider = origSplit.provider ?? null;
      const origModel = origProvider ? (origSplit.model ?? null) : null;
      const origThinking = origProvider ? (summary.bot.thinkingOptionId ?? null) : null;
      const modelConfigChanged =
        (modelPayload.provider ?? null) !== origProvider ||
        (modelPayload.model ?? null) !== origModel ||
        (modelPayload.thinkingOptionId ?? null) !== origThinking;

      // Intentionally omit memoryPolicy and mcpBindings so Memory and Capabilities sections stay authoritative.
      const res = await targetHostEntry.updateBot({
        botId: summary.bot.id,
        actorMemberId,
        name: trimmedName,
        shortName: shortName.trim() || null,
        officeRoom: trimmedOfficeRoom || null,
        roleLabel: trimmedRoleLabel || null,
        avatar: previewAvatar,
        scope,
        teamSlug: scope === "team" ? teamSlug : null,
        provider: modelPayload.provider ?? null,
        model: modelPayload.model ?? null,
        thinkingOptionId: modelPayload.thinkingOptionId ?? null,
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
          summary.bot.id,
        ),
        routingPolicy: hasRoutingPolicy ? nextRoutingPolicy : null,
        quickActions: normalizedQuickActions.length > 0 ? normalizedQuickActions : null,
      });

      let finalSummary = res.summary;
      if (
        avatarKind === "image" &&
        avatarDataUri &&
        avatarDataUri !== summary.avatarDataUri &&
        targetHostEntry.uploadBotAvatar
      ) {
        const uploadRes = await targetHostEntry.uploadBotAvatar({
          botId: summary.bot.id,
          actorMemberId,
          dataUri: avatarDataUri,
        });
        finalSummary = uploadRes.summary;
      }

      let demoteWarning = false;
      const wasPrimary = Boolean(
        summary.bot.scope === "personal" && summary.bot.isPrimaryPersonalBot,
      );
      const isNowPrimary = scope === "personal" && isPrimaryPersonalBot;
      if (isNowPrimary && actorMemberId) {
        const pub = await publishPrimaryBotPreference(
          actorMemberId,
          makeBotDockKey(targetHostId, finalSummary.bot.id),
          finalSummary.bot.updatedAt,
        );
        const demoteResult = await demoteOtherHostPrimaryPersonalBots({
          actorMemberId,
          promotedHostId: targetHostId,
          skipHostIds: pub.succeededHostIds,
        });
        const hasPrefSyncWarning = Array.from(pub.failedHostIds).some(
          (hid) => hid !== targetHostId,
        );
        demoteWarning = demoteResult.demoteWarning || hasPrefSyncWarning;
      } else if (wasPrimary && !isNowPrimary && actorMemberId) {
        await publishPrimaryBotPreference(actorMemberId, null, finalSummary.bot.updatedAt, {
          clearOnlyIfMatchesKey: makeBotDockKey(targetHostId, finalSummary.bot.id),
        });
      }

      notifyTeamBotsChanged();
      if (!mountedRef.current || activeSessionKeyRef.current !== capturedSessionKey) {
        return;
      }
      if (demoteWarning) {
        toast.show(t("bots.primaryCrossHostDemoteWarn", { name: trimmedName }), {
          variant: "warning",
        });
      } else {
        toast.show(
          modelConfigChanged
            ? t("bots.toastUpdatedModelNextThread", { name: trimmedName })
            : t("bots.toastUpdated", { name: trimmedName }),
          { variant: "success" },
        );
      }
      onSaved?.(finalSummary);
    } catch (error) {
      if (mountedRef.current && activeSessionKeyRef.current === capturedSessionKey) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (mountedRef.current && activeSessionKeyRef.current === capturedSessionKey) {
        setSubmitting(false);
      }
    }
  };

  const canRefreshCatalog = Boolean(
    targetHostId && (targetHostEntry?.refreshProviders || targetHostEntry?.listProviders),
  );
  const quickActionsValidation = useMemo(
    () => validateBotQuickActionsDraft(quickActions),
    [quickActions],
  );
  const officeRoomLen = officeRoom.trim().length;
  const roleLabelLen = roleLabel.trim().length;
  const officeRoomTooLong = officeRoomLen > BOT_OFFICE_ROOM_MAX_LEN;
  const roleLabelTooLong = roleLabelLen > BOT_ROLE_LABEL_MAX_LEN;
  const saveDisabled =
    submitting ||
    !actorMemberId ||
    !name.trim() ||
    !targetHostEntry?.updateBot ||
    !quickActionsValidation.valid ||
    officeRoomTooLong ||
    roleLabelTooLong;

  return (
    <View testID="bot-general-settings-panel" style={styles.root}>
      <ScrollView
        ref={scrollRef}
        testID="bot-general-settings-scroll"
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
      >
        {!canEdit ? (
          <View
            testID="bot-general-settings-readonly-notice"
            style={[
              botFormStyles.noticeBox,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Text style={[botFormStyles.noticeText, { color: theme.colors.foregroundMuted }]}>
              {t("bots.readOnlyNotice")}
            </Text>
          </View>
        ) : null}

        {canEdit && !actorMemberId ? (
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
          hostId={targetHostId || null}
          disabled={!canEdit}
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
          autoAttachToAgents={autoAttachToAgents}
          defaultAttachmentRole={defaultAttachmentRole}
          planGateEnabled={planGateEnabled}
          isPrimaryPersonalBot={isPrimaryPersonalBot}
          hidden={hidden}
          delegateAllowlistMode={delegateAllowlistMode}
          allowedDelegateBotIds={allowedDelegateBotIds}
          eligibleDelegateTargets={eligibleDelegateTargets}
          disabled={!canEdit}
          onChangeName={setName}
          onChangeShortName={setShortName}
          onSelectScope={handleSelectScope}
          onChangeTeamSlug={setTeamSlug}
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
        />

        <BotModelPickerSection
          theme={theme}
          isEditing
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
          canRetryLoadModels={Boolean(targetHostId && targetHostEntry?.listProviderModels)}
          disabled={!canEdit}
          onRefreshCatalog={() => void handleRefreshCatalog()}
          onSelectModelMode={handleSelectModelMode}
          onSelectProvider={handleSelectProvider}
          onToggleUnavailableProviders={() => setShowUnavailableProviders((prev) => !prev)}
          onRetryLoadModels={(providerId) => {
            void loadModelsForProvider(targetHostId, providerId, { force: true });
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
          preservedPresetOverrides={preservedPresetOverrides}
          disabled={!canEdit}
          onChangeDefaultPresetId={setRoutingDefaultPresetId}
          onChangeEscalationMode={setRoutingEscalationMode}
          onChangeRelayMode={setRoutingCrossProviderRelayMode}
          onChangeRolloverMode={setRoutingAutoRolloverMode}
          onReset={handleResetRoutingPolicy}
        />

        <BotQuickActionsSettingsSection
          theme={theme}
          items={quickActions}
          disabled={!canEdit || submitting}
          highlighted={quickActionsHighlighted}
          onChangeItems={setQuickActions}
          onLayout={(y) => {
            quickActionsYRef.current = y;
            if (pendingFocusQuickActionsRef.current) {
              scrollToQuickActionsIfReady();
            }
          }}
        />

        <View
          testID="bot-general-office-section"
          style={[
            botFormStyles.section,
            Platform.OS === "web" ? ({ scrollMarginBottom: 24 } as object) : undefined,
          ]}
        >
          <Text style={[botFormStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
            {t("bots.officeSection")}
          </Text>
          <Text style={[styles.officeHintText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.officeSectionHint")}
          </Text>

          <View style={botFormStyles.fieldBlock}>
            <View style={styles.officeFieldHeader}>
              <Text style={[botFormStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                {t("bots.officeRoomLabel")}
              </Text>
              <View style={styles.officeFieldMeta}>
                <Text
                  style={[
                    styles.officeCountText,
                    {
                      color: officeRoomTooLong
                        ? theme.colors.statusDanger
                        : theme.colors.foregroundMuted,
                    },
                  ]}
                >
                  {t("bots.officeCharCount", {
                    count: officeRoomLen,
                    max: BOT_OFFICE_ROOM_MAX_LEN,
                  })}
                </Text>
                {canEdit && officeRoom.length > 0 ? (
                  <Pressable
                    testID="bot-office-room-clear-btn"
                    accessibilityRole="button"
                    accessibilityLabel={`${t("bots.officeClearAction")} ${t("bots.officeRoomLabel")}`}
                    disabled={submitting}
                    onPress={() => setOfficeRoom("")}
                    style={[
                      botFormStyles.smallActionBtn,
                      Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : undefined,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        opacity: submitting ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                    <Text style={[styles.officeClearText, { color: theme.colors.foreground }]}>
                      {t("bots.officeClearAction")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
            <TextInput
              testID="bot-office-room-input"
              accessibilityLabel={t("bots.officeRoomLabel")}
              value={officeRoom}
              onChangeText={setOfficeRoom}
              editable={canEdit && !submitting}
              placeholder={t("bots.officeRoomPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                botFormStyles.input,
                Platform.OS === "web" ? ({ scrollMarginBottom: 24 } as object) : undefined,
                {
                  color: theme.colors.foreground,
                  borderColor: officeRoomTooLong ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: canEdit ? 1 : 0.6,
                },
              ]}
            />
            {officeRoomTooLong ? (
              <Text
                testID="bot-office-room-error"
                style={[styles.officeErrorText, { color: theme.colors.statusDanger }]}
              >
                {t("bots.officeRoomErrorTooLong", { max: BOT_OFFICE_ROOM_MAX_LEN })}
              </Text>
            ) : null}
          </View>

          <View style={botFormStyles.fieldBlock}>
            <View style={styles.officeFieldHeader}>
              <Text style={[botFormStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                {t("bots.officeRoleLabel")}
              </Text>
              <View style={styles.officeFieldMeta}>
                <Text
                  style={[
                    styles.officeCountText,
                    {
                      color: roleLabelTooLong
                        ? theme.colors.statusDanger
                        : theme.colors.foregroundMuted,
                    },
                  ]}
                >
                  {t("bots.officeCharCount", {
                    count: roleLabelLen,
                    max: BOT_ROLE_LABEL_MAX_LEN,
                  })}
                </Text>
                {canEdit && roleLabel.length > 0 ? (
                  <Pressable
                    testID="bot-role-label-clear-btn"
                    accessibilityRole="button"
                    accessibilityLabel={`${t("bots.officeClearAction")} ${t("bots.officeRoleLabel")}`}
                    disabled={submitting}
                    onPress={() => setRoleLabel("")}
                    style={[
                      botFormStyles.smallActionBtn,
                      Platform.OS === "web" ? ({ outlineStyle: "none" } as object) : undefined,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        opacity: submitting ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                    <Text style={[styles.officeClearText, { color: theme.colors.foreground }]}>
                      {t("bots.officeClearAction")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
            <TextInput
              testID="bot-role-label-input"
              accessibilityLabel={t("bots.officeRoleLabel")}
              value={roleLabel}
              onChangeText={setRoleLabel}
              editable={canEdit && !submitting}
              placeholder={t("bots.officeRolePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                botFormStyles.input,
                Platform.OS === "web" ? ({ scrollMarginBottom: 24 } as object) : undefined,
                {
                  color: theme.colors.foreground,
                  borderColor: roleLabelTooLong ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: canEdit ? 1 : 0.6,
                },
              ]}
            />
            {roleLabelTooLong ? (
              <Text
                testID="bot-role-label-error"
                style={[styles.officeErrorText, { color: theme.colors.statusDanger }]}
              >
                {t("bots.officeRoleErrorTooLong", { max: BOT_ROLE_LABEL_MAX_LEN })}
              </Text>
            ) : null}
          </View>
        </View>
      </ScrollView>

      {canEdit ? (
        <View
          testID="bot-general-settings-footer"
          style={[
            botFormStyles.stickyFooterRow,
            {
              borderTopColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Pressable
            testID="bot-general-settings-save-btn"
            accessibilityRole="button"
            disabled={saveDisabled}
            onPress={() => void handleSubmit()}
            style={[
              botFormStyles.footerBtn,
              {
                backgroundColor: theme.colors.accent,
                borderColor: theme.colors.accent,
                opacity: saveDisabled ? 0.5 : 1,
              },
            ]}
          >
            <Text style={{ color: accentFg, fontSize: 13, fontWeight: "600" }}>
              {submitting ? t("bots.savingAction") : t("bots.saveAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 24,
    gap: 16,
  },
  officeHintText: {
    fontSize: 11,
    lineHeight: 16,
  },
  officeFieldHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  officeFieldMeta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  officeCountText: {
    fontSize: 10,
    fontVariant: ["tabular-nums"],
  },
  officeClearText: {
    fontSize: 11,
    fontWeight: "500",
  },
  officeErrorText: {
    fontSize: 11,
    lineHeight: 15,
  },
});
