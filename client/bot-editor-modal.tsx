import React, { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_STARTER_TEMPLATES,
  getBotStarterTemplate,
  getRecommendedEventPresetsForTemplate,
  splitBotProviderSpec,
  type BotAttachmentRole,
  type BotAvatar as BotAvatarModel,
  type BotAutoAttachMode,
  type BotAvatarPresetId,
  type BotBuiltinToolGroup,
  type BotMcpBinding,
  type BotMcpServerEntry,
  type BotMemoryMode,
  type BotRuntimeSummary,
  type BotScope,
  type IdentityColorName,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  buildBotModelSubmitPayload,
  filterProviderModels,
  findProviderModelOption,
  formatBotModelSummary,
  normalizeProviderModelOptions,
  resolveHostSwitchModelState,
  resolveNextThinkingOptionId,
  resolveProviderSelectionTransition,
  type BotProviderModelOption,
} from "../shared/bot-model-picker.js";
import { IDENTITY_COLOR_NAMES, resolveIdentityBaseColor } from "../shared/identity-palette.js";
import { AgentTextAssist } from "./agent-text-assist.js";
import { BotAvatar } from "./bot-avatars.js";
import { messages } from "./messages.js";
import {
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  useTeamCollabHosts,
  type HostProviderOption,
} from "./host-registry.js";
import { pickImageFileAsDataUri } from "./web.js";

export interface BotEditorModalProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  theme: PluginTheme;
  actorMemberId: string | null;
  defaultHostId?: string | null;
  initialTemplateId?: BotAvatarPresetId;
  editingSummary?: BotRuntimeSummary | null;
  onSaved?(summary: BotRuntimeSummary): void;
}

const LUCIDE_BOT_ICONS = [
  "Bot",
  "Sparkles",
  "ShieldCheck",
  "Megaphone",
  "Terminal",
  "Cpu",
] as const;

const EDITOR_TOOL_GROUPS: readonly BotBuiltinToolGroup[] = ["orchestration", "ops", "notify"];

function getEditorToolGroupLabelKey(group: BotBuiltinToolGroup) {
  if (group === "orchestration") return "bots.toolGroupOrchestration" as const;
  if (group === "ops") return "bots.toolGroupOps" as const;
  return "bots.toolGroupNotify" as const;
}

function upsertProviderModelsIntoCatalog(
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

export function BotEditorModal({
  open,
  onOpenChange,
  theme,
  actorMemberId,
  defaultHostId,
  initialTemplateId = "conductor",
  editingSummary = null,
  onSaved,
}: BotEditorModalProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const hosts = useTeamCollabHosts();
  const isZh = locale.toLowerCase().startsWith("zh");

  const capableHosts = useMemo(
    () => hosts.filter((h) => h.hostId && typeof h.createBot === "function"),
    [hosts],
  );

  const isEditing = Boolean(editingSummary);
  const [selectedHostId, setSelectedHostId] = useState<string>("");
  const [templateId, setTemplateId] = useState<BotAvatarPresetId>(initialTemplateId);
  const [avatarKind, setAvatarKind] = useState<"preset" | "emoji" | "lucide" | "image">("preset");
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
  const [selectedToolGroups, setSelectedToolGroups] = useState<BotBuiltinToolGroup[]>([
    "orchestration",
    "notify",
  ]);
  const [selectedEventPresetIds, setSelectedEventPresetIds] = useState<string[]>([]);
  const [modelMode, setModelMode] = useState<"auto" | "custom">("auto");
  const [selectedProvider, setSelectedProvider] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedThinkingOptionId, setSelectedThinkingOptionId] = useState("");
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
  const [soulMarkdown, setSoulMarkdown] = useState("");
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
  const isEditingRef = useRef(isEditing);
  isEditingRef.current = isEditing;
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
      setRefreshingProviders(false);
      setProviderCatalogError(null);
      return;
    }
    const sessionKey = editingSummary
      ? `edit:${editingSummary.hostId}:${editingSummary.bot.id}`
      : `create:${initialTemplateId}`;
    if (initializedSessionKeyRef.current === sessionKey) {
      if (!editingSummary && !selectedHostIdRef.current && capableHosts.length > 0) {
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
    setModelSearchQuery("");
    setShowLegacyModels(false);
    setShowUnavailableProviders(false);
    setShowManualModelInput(false);
    setProviderModelsError(null);
    setProviderCatalogError(null);
    setLoadingProviderModels(null);
    if (editingSummary) {
      const bot = editingSummary.bot;
      const splitSpec = splitBotProviderSpec(bot.provider, bot.model);
      const initProvider = splitSpec.provider ?? "";
      const initModel = initProvider ? (splitSpec.model ?? "") : "";
      const initThinking = initProvider ? (bot.thinkingOptionId ?? "") : "";
      setSelectedHostId(editingSummary.hostId);
      setTemplateId(
        bot.templateId === "ops" || bot.templateId === "messenger" ? bot.templateId : "conductor",
      );
      setAvatarKind(bot.avatar.kind);
      setAvatarColor(bot.avatar.color);
      setEmojiText(bot.avatar.kind === "emoji" ? bot.avatar.emoji : "🤖");
      setLucideName(bot.avatar.kind === "lucide" ? bot.avatar.iconName : "Bot");
      setAvatarDataUri(editingSummary.avatarDataUri);
      setName(bot.name);
      setShortName(bot.shortName ?? "");
      setScope(bot.scope);
      setTeamSlug(bot.teamSlug);
      setAutoAttachToAgents(bot.autoAttachToAgents ?? "off");
      setDefaultAttachmentRole(bot.defaultAttachmentRole ?? "collaborator");
      setPlanGateEnabled(bot.planGateEnabled !== false);
      setSelectedToolGroups([...bot.enabledBuiltinToolGroups]);
      setSelectedEventPresetIds([]);
      setModelMode(initProvider ? "custom" : "auto");
      setSelectedProvider(initProvider);
      setSelectedModel(initModel);
      setSelectedThinkingOptionId(initThinking);
      setMemoryMode(bot.memoryPolicy.mode);
      setSelectedMcpIds(
        bot.mcpBindings.filter((b) => b.enabled && b.templateId).map((b) => b.templateId as string),
      );
      setSoulMarkdown("");
      return;
    }

    const tpl = getBotStarterTemplate(initialTemplateId) ?? BOT_STARTER_TEMPLATES[0];
    const resolvedDefaultHost =
      (defaultHostId && capableHosts.some((h) => h.hostId === defaultHostId)
        ? defaultHostId
        : capableHosts[0]?.hostId) ?? "";
    setSelectedHostId(resolvedDefaultHost);
    setTemplateId(tpl.id);
    setAvatarKind("preset");
    setAvatarColor(tpl.defaultColor);
    setEmojiText("🤖");
    setLucideName("Bot");
    setAvatarDataUri(null);
    setName(isZh ? tpl.defaultNameZh : tpl.defaultNameEn);
    setShortName("");
    setScope("personal");
    setTeamSlug(null);
    setAutoAttachToAgents("off");
    setDefaultAttachmentRole("collaborator");
    setPlanGateEnabled(true);
    setSelectedToolGroups([...tpl.recommendedToolGroups]);
    setSelectedEventPresetIds([]);
    setModelMode("auto");
    setSelectedProvider("");
    setSelectedModel("");
    setSelectedThinkingOptionId("");
    setMemoryMode("local");
    setSelectedMcpIds([]);
    setSoulMarkdown(isZh ? tpl.defaultSoulMarkdownZh : tpl.defaultSoulMarkdown);
  }, [open, editingSummary, initialTemplateId, defaultHostId, capableHosts, isZh]);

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
      return;
    }

    const hostSwitched =
      prevHostForSessionRef.current !== null && prevHostForSessionRef.current !== selectedHostId;
    prevHostForSessionRef.current = selectedHostId;

    if (hostSwitched) {
      setMcpTemplates([]);
      setHostProviders([]);
    }

    const entry = getTeamCollabHostEntry(selectedHostId);
    let active = true;
    const reqSeq = providerReqSeqRef.current;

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
          if (hostSwitched && !isEditingRef.current) {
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
          if (hostSwitched && !isEditingRef.current) {
            setSelectedProvider("");
            setSelectedModel("");
            setSelectedThinkingOptionId("");
          }
        });
    } else {
      setHostProviders([]);
      if (hostSwitched && !isEditingRef.current) {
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
  const unavailableProviders = useMemo(
    () => hostProviders.filter((opt) => !opt.available),
    [hostProviders],
  );
  const selectedProviderEntry = useMemo(
    () => hostProviders.find((opt) => opt.provider === selectedProvider.trim()) ?? null,
    [hostProviders, selectedProvider],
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
        const options = normalizeProviderModelOptions(provEntry);
        if (
          !selectedModelRef.current.trim() &&
          options.length > 0 &&
          (!isEditingRef.current || autoSelectModelForProviderRef.current === providerId)
        ) {
          const picked =
            options.find((m) => m.isDefault && !m.legacy) ??
            options.find((m) => !m.legacy) ??
            options[0];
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
          if (!isEditingRef.current || matchedModel !== null) {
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
    if (providerId !== prevTrimmed && !next.model) {
      autoSelectModelForProviderRef.current = nextProviderId;
    } else {
      autoSelectModelForProviderRef.current = null;
    }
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
    for (const member of members) {
      for (const team of member.teams ?? []) {
        if (team) set.add(team);
      }
    }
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
      presetId: templateId,
      color: avatarColor,
    };
  }, [avatarKind, emojiText, lucideName, avatarDataUri, templateId, avatarColor]);

  const handlePickTemplate = (nextId: BotAvatarPresetId) => {
    const tpl = getBotStarterTemplate(nextId);
    if (!tpl) return;
    setTemplateId(tpl.id);
    if (!isEditing) {
      setAvatarColor(tpl.defaultColor);
      setName(isZh ? tpl.defaultNameZh : tpl.defaultNameEn);
      setSoulMarkdown(isZh ? tpl.defaultSoulMarkdownZh : tpl.defaultSoulMarkdown);
      setSelectedToolGroups([...tpl.recommendedToolGroups]);
      setSelectedEventPresetIds([]);
      if (avatarKind === "preset") {
        setAvatarKind("preset");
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

  const handleSubmit = async () => {
    if (!actorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName || !targetHostEntry) {
      return;
    }
    setSubmitting(true);
    try {
      const templateBindings: BotMcpBinding[] = selectedMcpIds.map((id) => ({
        templateId: id,
        enabled: true,
      }));
      const preservedInlineBindings = editingSummary
        ? editingSummary.bot.mcpBindings.filter((b) => !b.templateId && Boolean(b.inlineServer))
        : [];
      const mcpBindings: BotMcpBinding[] = [...templateBindings, ...preservedInlineBindings];
      const externalMcpIds = mcpTemplates
        .filter((tpl) => selectedMcpIds.includes(tpl.id) && tpl.role === "memory")
        .map((tpl) => tpl.id);

      const modelPayload = buildBotModelSubmitPayload({
        mode: modelMode,
        provider: selectedProvider,
        model: selectedModel,
        thinkingOptionId: selectedThinkingOptionId,
        isEditing,
      });

      if (editingSummary && targetHostEntry.updateBot) {
        const origSplit = splitBotProviderSpec(
          editingSummary.bot.provider,
          editingSummary.bot.model,
        );
        const origProvider = origSplit.provider ?? null;
        const origModel = origProvider ? (origSplit.model ?? null) : null;
        const origThinking = origProvider ? (editingSummary.bot.thinkingOptionId ?? null) : null;
        const modelConfigChanged =
          (modelPayload.provider ?? null) !== origProvider ||
          (modelPayload.model ?? null) !== origModel ||
          (modelPayload.thinkingOptionId ?? null) !== origThinking;

        const res = await targetHostEntry.updateBot({
          botId: editingSummary.bot.id,
          actorMemberId,
          name: trimmedName,
          shortName: shortName.trim() || null,
          avatar: previewAvatar,
          scope,
          teamSlug: scope === "team" ? teamSlug : null,
          provider: modelPayload.provider ?? null,
          model: modelPayload.model ?? null,
          thinkingOptionId: modelPayload.thinkingOptionId ?? null,
          memoryPolicy: {
            ...editingSummary.bot.memoryPolicy,
            mode: memoryMode,
            externalMcpIds,
          },
          mcpBindings,
          autoAttachToAgents,
          defaultAttachmentRole,
          planGateEnabled,
        });
        let finalSummary = res.summary;
        if (
          avatarKind === "image" &&
          avatarDataUri &&
          avatarDataUri !== editingSummary.avatarDataUri &&
          targetHostEntry.uploadBotAvatar
        ) {
          const uploadRes = await targetHostEntry.uploadBotAvatar({
            botId: editingSummary.bot.id,
            actorMemberId,
            dataUri: avatarDataUri,
          });
          finalSummary = uploadRes.summary;
        }
        notifyTeamBotsChanged();
        toast.show(
          modelConfigChanged
            ? t("bots.toastUpdatedModelNextThread", { name: trimmedName })
            : t("bots.toastUpdated", { name: trimmedName }),
          { variant: "success" },
        );
        onSaved?.(finalSummary);
        onOpenChange(false);
      } else if (targetHostEntry.createBot) {
        const eventPresets = getRecommendedEventPresetsForTemplate(templateId);
        const eventSubscriptions = eventPresets
          .filter((preset) => selectedEventPresetIds.includes(preset.id))
          .map((preset) => ({
            id: preset.id,
            eventKind: preset.eventKind,
            promptTemplate: preset.promptTemplate,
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
          memoryPolicy: {
            mode: memoryMode,
            externalMcpIds,
            autoExtractMemory: false,
            coreMemoryMaxBytes: 8192,
          },
          mcpBindings,
          enabledBuiltinToolGroups: selectedToolGroups,
          ...(eventSubscriptions.length > 0 ? { eventSubscriptions } : {}),
          autoAttachToAgents,
          defaultAttachmentRole,
          planGateEnabled,
        });
        notifyTeamBotsChanged();
        toast.show(t("bots.toastCreated", { name: trimmedName }), { variant: "success" });
        onSaved?.(res.summary);
        onOpenChange(false);
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  let submitLabel = t("bots.createAction");
  if (submitting) {
    submitLabel = t("bots.savingAction");
  } else if (isEditing) {
    submitLabel = t("bots.saveAction");
  }

  const trimmedProvider = selectedProvider.trim();
  const trimmedModel = selectedModel.trim();
  const trimmedThinking = selectedThinkingOptionId.trim();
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
  const canRefreshCatalog = Boolean(
    selectedHostId && (targetHostEntry?.refreshProviders || targetHostEntry?.listProviders),
  );
  const showModelSearch = filteredModels.totalCount > 6 || modelSearchQuery.trim().length > 0;
  const showLegacyToggle =
    filteredModels.hiddenLegacyCount > 0 || (showLegacyModels && filteredModels.legacyCount > 0);
  const forceManualSection = availableProviders.length === 0 && !isProviderMarkedUnavailable;
  const showManualSection = showManualModelInput || forceManualSection;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={
        editingSummary
          ? t("bots.editBotTitle", { name: editingSummary.bot.name })
          : t("bots.newBotTitle")
      }
      icon={<Icon name="Bot" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content>
        {!actorMemberId ? (
          <View
            style={[
              styles.noticeBox,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
            ]}
          >
            <Text style={[styles.noticeText, { color: theme.colors.foreground }]}>
              {t("bots.needActorNotice")}
            </Text>
          </View>
        ) : null}

        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
            {t("bots.avatarSection")}
          </Text>

          <View style={styles.previewRow}>
            <BotAvatar
              avatar={previewAvatar}
              avatarDataUri={avatarKind === "image" ? avatarDataUri : null}
              size={52}
              scope={scope}
              hostId={selectedHostId || null}
              theme={theme}
            />
            <View style={styles.templateCardsRow}>
              {BOT_STARTER_TEMPLATES.map((tpl) => {
                const active = templateId === tpl.id;
                let label = t("bots.templateMessenger");
                if (tpl.id === "conductor") {
                  label = t("bots.templateConductor");
                } else if (tpl.id === "ops") {
                  label = t("bots.templateOps");
                }
                return (
                  <Pressable
                    key={tpl.id}
                    accessibilityRole="button"
                    onPress={() => handlePickTemplate(tpl.id)}
                    style={[
                      styles.chipBtn,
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
          </View>
          {isEditing ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("bots.editTemplateAppearanceOnlyHint")}
            </Text>
          ) : null}

          <View style={styles.chipRow}>
            {(
              (Platform.OS === "web"
                ? ["preset", "emoji", "lucide", "image"]
                : ["preset", "emoji", "lucide"]) as ReadonlyArray<
                "preset" | "emoji" | "lucide" | "image"
              >
            ).map((kind) => {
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
                  onPress={() => setAvatarKind(kind)}
                  style={[
                    styles.chipBtn,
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

          {avatarKind === "emoji" ? (
            <TextInput
              value={emojiText}
              onChangeText={setEmojiText}
              placeholder={t("bots.avatarEmojiPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            />
          ) : null}

          {avatarKind === "lucide" ? (
            <View style={styles.chipRow}>
              {LUCIDE_BOT_ICONS.map((icon) => {
                const active = lucideName === icon;
                return (
                  <Pressable
                    key={icon}
                    accessibilityRole="button"
                    onPress={() => setLucideName(icon)}
                    style={[
                      styles.chipBtn,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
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
            <View style={styles.chipRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() => void handleUploadAvatar()}
                style={[
                  styles.chipBtn,
                  { backgroundColor: theme.colors.surface2, borderColor: theme.colors.accent },
                ]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  {t("bots.avatarUploadAction")}
                </Text>
              </Pressable>
              {avatarDataUri ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setAvatarDataUri(null);
                    setAvatarKind("preset");
                  }}
                  style={[
                    styles.chipBtn,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {t("bots.avatarClearImageAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          <View style={styles.colorRow}>
            {IDENTITY_COLOR_NAMES.map((colorName) => {
              const selected = avatarColor === colorName;
              return (
                <Pressable
                  key={colorName}
                  accessibilityRole="button"
                  accessibilityLabel={colorName}
                  onPress={() => setAvatarColor(colorName)}
                  style={[
                    styles.colorSwatch,
                    {
                      backgroundColor: resolveIdentityBaseColor(colorName),
                      borderColor: selected ? theme.colors.foreground : "transparent",
                      borderWidth: selected ? 2 : 0,
                    },
                  ]}
                />
              );
            })}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
            {t("bots.identitySection")}
          </Text>

          <TextInput
            value={name}
            onChangeText={setName}
            placeholder={t("bots.namePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          />

          <TextInput
            value={shortName}
            onChangeText={setShortName}
            placeholder={t("bots.shortNamePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          />

          <View style={styles.chipRow}>
            {(["personal", "team"] as const).map((nextScope) => {
              const active = scope === nextScope;
              return (
                <Pressable
                  key={nextScope}
                  accessibilityRole="button"
                  onPress={() => setScope(nextScope)}
                  style={[
                    styles.chipBtn,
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
                    {nextScope === "personal" ? t("bots.scopePersonal") : t("bots.scopeTeam")}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {scope === "team" ? (
            <View style={styles.chipRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setTeamSlug(null)}
                style={[
                  styles.chipBtn,
                  {
                    backgroundColor:
                      teamSlug === null ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: teamSlug === null ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={{
                    color:
                      teamSlug === null ? theme.colors.foreground : theme.colors.foregroundMuted,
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
                    onPress={() => setTeamSlug(team)}
                    style={[
                      styles.chipBtn,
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
                      @{team}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {!isEditing && capableHosts.length > 0 ? (
            <View style={styles.chipRow}>
              {capableHosts.map((host) => {
                const hid = host.hostId ?? "";
                const active = selectedHostId === hid;
                return (
                  <Pressable
                    key={hid}
                    accessibilityRole="button"
                    onPress={() => setSelectedHostId(hid)}
                    style={[
                      styles.chipBtn,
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
                      {hid}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.autoAttachLabel")}
          </Text>
          <View style={styles.chipRow}>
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
                  onPress={() => setAutoAttachToAgents(nextAutoMode)}
                  style={[
                    styles.chipBtn,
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
                    {autoLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.defaultRoleLabel")}
          </Text>
          <View style={styles.chipRow}>
            {(["collaborator", "approver"] as const).map((nextRoleOpt) => {
              const active = defaultAttachmentRole === nextRoleOpt;
              const roleLabel =
                nextRoleOpt === "approver" ? t("bots.roleApprover") : t("bots.roleCollaborator");
              return (
                <Pressable
                  key={nextRoleOpt}
                  accessibilityRole="button"
                  onPress={() => setDefaultAttachmentRole(nextRoleOpt)}
                  style={[
                    styles.chipBtn,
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
                    {roleLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.planGateLabel")}
          </Text>
          <View style={styles.chipRow}>
            {([true, false] as const).map((nextGate) => {
              const active = planGateEnabled === nextGate;
              const gateLabel = nextGate ? t("bots.planGateEnabled") : t("bots.planGateDisabled");
              return (
                <Pressable
                  key={nextGate ? "plan-gate-on" : "plan-gate-off"}
                  accessibilityRole="button"
                  onPress={() => setPlanGateEnabled(nextGate)}
                  style={[
                    styles.chipBtn,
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
                    {gateLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
            {t("bots.planGateHint")}
          </Text>

          {!isEditing ? (
            <>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.toolGroupsLabel")}
              </Text>
              <View style={styles.chipRow}>
                {EDITOR_TOOL_GROUPS.map((group) => {
                  const active = selectedToolGroups.includes(group);
                  return (
                    <Pressable
                      key={group}
                      accessibilityRole="button"
                      onPress={() => handleToggleToolGroup(group)}
                      style={[
                        styles.chipBtn,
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

              {getRecommendedEventPresetsForTemplate(templateId).length > 0 ? (
                <View style={styles.pickerSubBlock}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("bots.recommendedEventsLabel")}
                  </Text>
                  <View style={styles.chipRow}>
                    {getRecommendedEventPresetsForTemplate(templateId).map((preset) => {
                      const checked = selectedEventPresetIds.includes(preset.id);
                      return (
                        <Pressable
                          key={preset.id}
                          accessibilityRole="button"
                          onPress={() => handleToggleEventPreset(preset.id)}
                          style={[
                            styles.chipBtn,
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
          ) : null}

          <View style={styles.pickerHeaderRow}>
            <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
              {t("bots.providerLabel")}
            </Text>
            {canRefreshCatalog ? (
              <Pressable
                accessibilityRole="button"
                disabled={refreshingProviders}
                onPress={() => void handleRefreshCatalog()}
                style={[
                  styles.smallActionBtn,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    opacity: refreshingProviders ? 0.5 : 1,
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

          <View style={styles.chipRow}>
            {(["auto", "custom"] as const).map((nextMode) => {
              const active = modelMode === nextMode;
              const modeLabel =
                nextMode === "auto" ? t("bots.modelModeAuto") : t("bots.modelModeCustom");
              return (
                <Pressable
                  key={nextMode}
                  accessibilityRole="button"
                  onPress={() => handleSelectModelMode(nextMode)}
                  style={[
                    styles.chipBtn,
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
                styles.errorBanner,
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
            <View style={styles.pickerBody}>
              {displayedProviders.length > 0 || hiddenUnavailableCount > 0 ? (
                <>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("bots.modelProvidersLabel")}
                  </Text>
                  <View style={styles.chipRow}>
                    {displayedProviders.map((opt) => {
                      const active = trimmedProvider === opt.provider;
                      return (
                        <Pressable
                          key={opt.provider}
                          accessibilityRole="button"
                          onPress={() => handleSelectProvider(opt.provider)}
                          style={[
                            styles.chipBtn,
                            {
                              backgroundColor: active
                                ? theme.colors.surface2
                                : theme.colors.surface1,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                              opacity: opt.available ? 1 : 0.72,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: active
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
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
                        accessibilityRole="button"
                        onPress={() => setShowUnavailableProviders((prev) => !prev)}
                        style={[
                          styles.chipBtn,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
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
                    styles.noticeBox,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.statusWarning,
                    },
                  ]}
                >
                  <Text style={[styles.noticeText, { color: theme.colors.statusWarning }]}>
                    {t("bots.modelConfiguredUnavailable", { spec: configuredSpecLabel })}
                  </Text>
                </View>
              ) : null}

              {trimmedProvider ? (
                <View style={styles.pickerSubBlock}>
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
                        styles.errorBanner,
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
                      {selectedHostId && targetHostEntry?.listProviderModels ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            void loadModelsForProvider(selectedHostId, trimmedProvider, {
                              force: true,
                            })
                          }
                          style={[
                            styles.smallActionBtn,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.accent,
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
                          onChangeText={setModelSearchQuery}
                          placeholder={t("bots.modelSearchPlaceholder")}
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={[
                            styles.input,
                            {
                              color: theme.colors.foreground,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface1,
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
                            styles.modelScroll,
                            {
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface0,
                            },
                          ]}
                          contentContainerStyle={styles.modelScrollContent}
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
                                onPress={() => handleSelectModel(modelOpt)}
                                style={[
                                  styles.modelRow,
                                  {
                                    backgroundColor: activeModel
                                      ? theme.colors.surface2
                                      : theme.colors.surface1,
                                    borderColor: activeModel
                                      ? theme.colors.accent
                                      : theme.colors.border,
                                  },
                                ]}
                              >
                                <View style={styles.modelRowTop}>
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.modelRowLabel,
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
                                  <View style={styles.modelBadgeGroup}>
                                    {modelOpt.isDefault ? (
                                      <View
                                        style={[
                                          styles.inlineTag,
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
                                          styles.inlineTag,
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
                        <View style={styles.chipRow}>
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => setShowLegacyModels((prev) => !prev)}
                            style={[
                              styles.smallActionBtn,
                              {
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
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
                <View style={styles.pickerSubBlock}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("bots.modelThinkingLabel")}
                  </Text>
                  <View style={styles.chipRow}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setSelectedThinkingOptionId("")}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: !trimmedThinking
                            ? theme.colors.surface2
                            : theme.colors.surface1,
                          borderColor: !trimmedThinking ? theme.colors.accent : theme.colors.border,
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
                          onPress={() => setSelectedThinkingOptionId(opt.id)}
                          style={[
                            styles.chipBtn,
                            {
                              backgroundColor: active
                                ? theme.colors.surface2
                                : theme.colors.surface1,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: active
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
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
                <View style={styles.chipRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setShowManualModelInput((prev) => !prev)}
                    style={[
                      styles.smallActionBtn,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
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
                <View style={styles.pickerSubBlock}>
                  <TextInput
                    value={selectedProvider}
                    onChangeText={handleManualProviderChange}
                    placeholder={t("bots.modelManualProviderPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      {
                        color: theme.colors.foreground,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  />
                  <TextInput
                    value={selectedModel}
                    onChangeText={handleManualModelChange}
                    placeholder={t("bots.modelManualIdPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      {
                        color: theme.colors.foreground,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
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

        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
            {t("bots.memorySection")}
          </Text>
          <View style={styles.chipRow}>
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
                    styles.chipBtn,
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
            <View style={styles.chipRow}>
              {mcpTemplates.map((tpl) => {
                const active = selectedMcpIds.includes(tpl.id);
                return (
                  <Pressable
                    key={tpl.id}
                    accessibilityRole="button"
                    onPress={() => handleToggleMcpTemplate(tpl.id)}
                    style={[
                      styles.chipBtn,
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

          {!isEditing ? (
            <>
              <AgentTextAssist
                theme={theme}
                fieldKind="bot_soul"
                value={soulMarkdown}
                onApply={setSoulMarkdown}
                onOptimize={targetHostEntry?.optimizeText}
                actorMemberId={actorMemberId}
                resetKey={`${open ? 1 : 0}:${templateId}`}
                contextHints={{
                  botName: name.trim(),
                  templateId,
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
            </>
          ) : null}
        </View>

        <View style={styles.footerRow}>
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenChange(false)}
            style={[
              styles.footerBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              {t("bots.cancelAction")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={submitting || !actorMemberId || !name.trim() || !targetHostEntry}
            onPress={() => void handleSubmit()}
            style={[
              styles.footerBtn,
              {
                backgroundColor: theme.colors.accent,
                borderColor: theme.colors.accent,
                opacity: submitting || !actorMemberId || !name.trim() || !targetHostEntry ? 0.5 : 1,
              },
            ]}
          >
            <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "600" }}>{submitLabel}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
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
  previewRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  templateCardsRow: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chipBtn: {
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
  colorSwatch: {
    width: 22,
    height: 22,
    borderRadius: 11,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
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
  footerRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 4,
  },
  footerBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
});
