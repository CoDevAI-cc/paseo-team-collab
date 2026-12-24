import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  buildDefaultLearningSchedule,
  DEFAULT_BOT_KNOWLEDGE_POLICY,
  isLegacyDefaultLearningPrompt,
  normalizeBotInspectorTab,
  type BotDefinition,
  type BotEvolutionProposal,
  type BotGuardrailStatus,
  type BotKnowledgeDocSummary,
  type BotKnowledgeTarget,
  type BotMcpBinding,
  type BotMcpRole,
  type BotMcpServerEntry,
  type BotMcpTransport,
  type BotMemoryDocSummary,
  type BotMemoryMode,
  type BotProfileScope,
  type BotSkillSummary,
  type BotThreadSummary,
  type BotTriggerRunRecord,
  type BotWorkbenchInspectorTab,
  type TeamCollabMcpRegistryTestOutput,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import { AgentTextAssist } from "./agent-text-assist.js";
import {
  BotEvolutionProposalsCard,
  enableBotPeriodicLearning,
  refreshBotPeriodicLearningPrompt,
} from "./bot-evolution-proposals.js";
import { BotHubBlueprintPanel } from "./bot-hub-blueprint-panel.js";
import { BotKnowledgePanel } from "./bot-knowledge-panel.js";
import { BotSkillsTriggersPanels } from "./bot-skills-triggers-panels.js";
import { BotTasksPanel } from "./bot-tasks-panel.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

export type BotInspectorTab = BotWorkbenchInspectorTab;

export interface BotBrainDrafts {
  soul?: string;
  agents?: string;
  user?: string;
  sharedProfile?: string;
  core?: string;
}

export interface BotDraftChangeOptions {
  targetBotKey?: string;
  onlyIfMatches?: string | readonly string[] | undefined;
}

export function shouldClearBotDraftValue(
  currentValue: string | undefined,
  options?: BotDraftChangeOptions,
): boolean {
  if (!options || !("onlyIfMatches" in options)) return true;
  const expected = options.onlyIfMatches;
  if (expected === undefined) return false;
  if (typeof expected === "string") return currentValue === expected;
  return currentValue !== undefined && expected.includes(currentValue);
}

export interface BotInspectorPanelsProps {
  activeTab: BotInspectorTab;
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  canEdit: boolean;
  soulMarkdown: string;
  agentsMarkdown?: string;
  agentsIsDefault?: boolean;
  userMarkdown?: string;
  inheritedProfileScope?: BotProfileScope | null;
  inheritedProfileId?: string | null;
  inheritedProfileMarkdown?: string;
  knowledgeDocs?: readonly BotKnowledgeDocSummary[];
  writableKnowledgeTargets?: readonly BotKnowledgeTarget[];
  ownerTeams?: readonly string[];
  coreMemoryMarkdown: string;
  coreMemoryBytes: number;
  memoryDocs: BotMemoryDocSummary[];
  mcpTemplates: BotMcpServerEntry[];
  configuredSecretKeys: string[];
  skills?: BotSkillSummary[];
  evolutionProposals?: BotEvolutionProposal[];
  guardrailStatus?: BotGuardrailStatus;
  recentRuns?: BotTriggerRunRecord[];
  onRefreshBrain(): Promise<void>;
  onRolloverThread?: () => Promise<boolean | void> | boolean | void;
  threadBusy?: boolean;
  canEditTasks?: boolean;
  threads?: readonly BotThreadSummary[];
  archivedThreads?: readonly BotThreadSummary[];
  sourceThreadId?: string | null;
  focusedTaskId?: string | null;
  focusedTasksDirection?: "received" | "outbound" | null;
  onFocusTaskConsumed?: () => void;
  onFocusTasksDirectionConsumed?: () => void;
  onSwitchToThread?: (threadId: string) => void;
  onTasksChanged?: () => void;
  onActiveTaskCountChange?: (count: number) => void;
  onPopOutTasksScreen?: () => void;
  onOpenEvolutionCenter?: () => void;
  botDraftKey?: string;
  botDrafts?: BotBrainDrafts;
  onChangeBotDraft?: (
    field: keyof BotBrainDrafts,
    value: string | undefined,
    options?: BotDraftChangeOptions,
  ) => void;
}

export function BotInspectorPanels({
  activeTab,
  theme,
  hostEntry,
  bot,
  actorMemberId,
  canEdit,
  soulMarkdown,
  agentsMarkdown = "",
  agentsIsDefault = false,
  userMarkdown = "",
  inheritedProfileScope = null,
  inheritedProfileId = null,
  inheritedProfileMarkdown = "",
  knowledgeDocs = [],
  writableKnowledgeTargets,
  ownerTeams,
  coreMemoryMarkdown,
  coreMemoryBytes,
  memoryDocs,
  mcpTemplates,
  configuredSecretKeys,
  skills = [],
  evolutionProposals = [],
  guardrailStatus,
  recentRuns = [],
  onRefreshBrain,
  onRolloverThread,
  threadBusy = false,
  canEditTasks,
  threads = [],
  archivedThreads = [],
  sourceThreadId = null,
  focusedTaskId = null,
  focusedTasksDirection = null,
  onFocusTaskConsumed,
  onFocusTasksDirectionConsumed,
  onSwitchToThread,
  onTasksChanged,
  onActiveTaskCountChange,
  onPopOutTasksScreen,
  onOpenEvolutionCenter,
  botDraftKey,
  botDrafts,
  onChangeBotDraft,
}: BotInspectorPanelsProps) {
  const { t, locale } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();
  const normalizedTab = normalizeBotInspectorTab(activeTab);
  const resolvedTab = normalizedTab && normalizedTab !== "general" ? normalizedTab : "tasks";

  const [setupSubTab, setSetupSubTab] = useState<"soul" | "agents" | "profile">("soul");
  const draftBotKey = botDraftKey ?? `${hostEntry.hostId}:${bot.id}`;
  const currentBotKeyRef = useRef(draftBotKey);
  currentBotKeyRef.current = draftBotKey;
  const mountedRef = useRef(true);
  const searchSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [localDraftsByBot, setLocalDraftsByBot] = useState<Record<string, BotBrainDrafts>>({});
  const activeDrafts = botDrafts ?? localDraftsByBot[draftBotKey] ?? {};
  const soulDraft = activeDrafts.soul ?? soulMarkdown;
  const agentsDraft = activeDrafts.agents ?? agentsMarkdown;
  const userDraft = activeDrafts.user ?? userMarkdown;
  const sharedProfileDraft = activeDrafts.sharedProfile ?? inheritedProfileMarkdown;
  const coreDraft = activeDrafts.core ?? coreMemoryMarkdown;

  const setDraftValue = (
    field: keyof BotBrainDrafts,
    nextValue: string | undefined,
    options?: BotDraftChangeOptions,
  ) => {
    const targetKey = options?.targetBotKey ?? draftBotKey;
    if (onChangeBotDraft) {
      onChangeBotDraft(field, nextValue, { ...options, targetBotKey: targetKey });
      return;
    }
    if (!mountedRef.current) return;
    setLocalDraftsByBot((prev) => {
      const current = prev[targetKey] ?? {};
      if (nextValue === undefined) {
        if (!(field in current)) return prev;
        if (!shouldClearBotDraftValue(current[field], options)) return prev;
        const nextBot = { ...current };
        delete nextBot[field];
        if (Object.keys(nextBot).length === 0) {
          const nextAll = { ...prev };
          delete nextAll[targetKey];
          return nextAll;
        }
        return { ...prev, [targetKey]: nextBot };
      }
      if (current[field] === nextValue) return prev;
      return { ...prev, [targetKey]: { ...current, [field]: nextValue } };
    });
  };
  const setSoulDraft = (val: string) =>
    setDraftValue("soul", val === soulMarkdown ? undefined : val, { targetBotKey: draftBotKey });
  const setAgentsDraft = (val: string) =>
    setDraftValue("agents", val === agentsMarkdown ? undefined : val, {
      targetBotKey: draftBotKey,
    });
  const setUserDraft = (val: string) =>
    setDraftValue("user", val === userMarkdown ? undefined : val, { targetBotKey: draftBotKey });
  const setSharedProfileDraft = (val: string) =>
    setDraftValue("sharedProfile", val === inheritedProfileMarkdown ? undefined : val, {
      targetBotKey: draftBotKey,
    });
  const setCoreDraft = (val: string) =>
    setDraftValue("core", val === coreMemoryMarkdown ? undefined : val, {
      targetBotKey: draftBotKey,
    });

  const [memoryMode, setMemoryMode] = useState<BotMemoryMode>(bot.memoryPolicy.mode);
  const [autoExtract, setAutoExtract] = useState<boolean>(bot.memoryPolicy.autoExtractMemory);
  const [dailyAutoFold, setDailyAutoFold] = useState<boolean>(
    bot.memoryPolicy.dailyAutoFold ?? false,
  );
  const [recentDailyDays, setRecentDailyDays] = useState<number>(
    bot.memoryPolicy.recentDailyDays ?? 1,
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<Array<{
    relPath: string;
    snippet: string;
    updatedAt: string;
    bytes: number;
  }> | null>(null);
  const [noteFileName, setNoteFileName] = useState("");
  const [noteContent, setNoteContent] = useState("");
  const [savingCountByBot, setSavingCountByBot] = useState<Record<string, number>>({});
  const saving = (savingCountByBot[draftBotKey] ?? 0) > 0;
  const beginSaving = (targetKey: string) => {
    if (!mountedRef.current) return;
    setSavingCountByBot((prev) => ({ ...prev, [targetKey]: (prev[targetKey] ?? 0) + 1 }));
  };
  const endSaving = (targetKey: string) => {
    if (!mountedRef.current) return;
    setSavingCountByBot((prev) => {
      const current = prev[targetKey] ?? 0;
      if (current <= 1) {
        if (!(targetKey in prev)) return prev;
        const next = { ...prev };
        delete next[targetKey];
        return next;
      }
      return { ...prev, [targetKey]: current - 1 };
    });
  };
  const refreshIfStillRelevant = async (capturedBotKey: string) => {
    if (mountedRef.current && currentBotKeyRef.current !== capturedBotKey) {
      return;
    }
    await onRefreshBrain();
  };
  const [brainSaveNonce, setBrainSaveNonce] = useState(0);
  const [noteSaveNonce, setNoteSaveNonce] = useState(0);
  const prevBotKeyRef = useRef(draftBotKey);

  const [editingMcpId, setEditingMcpId] = useState<string | null>(null);
  const [bindNewMcpToBot, setBindNewMcpToBot] = useState(true);
  const [newMcpId, setNewMcpId] = useState("");
  const [newMcpName, setNewMcpName] = useState("");
  const [newMcpTransport, setNewMcpTransport] = useState<BotMcpTransport>("stdio");
  const [newMcpRole, setNewMcpRole] = useState<BotMcpRole>("general");
  const [newMcpAuthMode, setNewMcpAuthMode] = useState<"bearer" | "header">("bearer");
  const [newMcpCommand, setNewMcpCommand] = useState("");
  const [newMcpArgs, setNewMcpArgs] = useState("");
  const [newMcpUrl, setNewMcpUrl] = useState("");
  const [newMcpSecretEnvName, setNewMcpSecretEnvName] = useState("");
  const [newMcpSecretVal, setNewMcpSecretVal] = useState("");
  const [mcpRestartHint, setMcpRestartHint] = useState(false);
  const mcpTestSeqRef = useRef(0);
  const [testingMcpId, setTestingMcpId] = useState<string | null>(null);
  const [mcpTestResults, setMcpTestResults] = useState<
    Record<string, TeamCollabMcpRegistryTestOutput>
  >({});

  useEffect(() => {
    const botChanged = prevBotKeyRef.current !== draftBotKey;
    if (botChanged) {
      setMcpRestartHint(false);
      mcpTestSeqRef.current += 1;
      searchSeqRef.current += 1;
      setSearchHits(null);
      setTestingMcpId(null);
      setMcpTestResults({});
    }
    prevBotKeyRef.current = draftBotKey;
    setMemoryMode(bot.memoryPolicy.mode);
    setAutoExtract(bot.memoryPolicy.autoExtractMemory);
    setDailyAutoFold(bot.memoryPolicy.dailyAutoFold ?? false);
    setRecentDailyDays(bot.memoryPolicy.recentDailyDays ?? 1);
  }, [
    draftBotKey,
    bot.memoryPolicy.mode,
    bot.memoryPolicy.autoExtractMemory,
    bot.memoryPolicy.dailyAutoFold,
    bot.memoryPolicy.recentDailyDays,
  ]);

  const soulDirty = soulDraft !== soulMarkdown;
  const agentsDirty = agentsDraft !== agentsMarkdown;
  const userDirty = userDraft !== userMarkdown;
  const sharedProfileDirty = sharedProfileDraft !== inheritedProfileMarkdown;
  const coreDirty = coreDraft !== coreMemoryMarkdown;
  const memoryPolicyDirty =
    memoryMode !== bot.memoryPolicy.mode ||
    autoExtract !== bot.memoryPolicy.autoExtractMemory ||
    dailyAutoFold !== (bot.memoryPolicy.dailyAutoFold ?? false) ||
    recentDailyDays !== (bot.memoryPolicy.recentDailyDays ?? 1);
  const memorySaveDirty = coreDirty || memoryPolicyDirty;
  const canSaveBrain = Boolean(canEdit && actorMemberId && hostEntry.saveBotBrain);

  const persistBrainPatch = async (
    patch: {
      soulMarkdown?: string;
      agentsMarkdown?: string;
      userMarkdown?: string;
      coreMemoryMarkdown?: string;
      memoryPolicy?: BotDefinition["memoryPolicy"];
      archiveRelPath?: string;
      archiveContent?: string;
    },
    afterCommit?: (capturedBotKey: string) => void,
  ) => {
    if (!canEdit || !actorMemberId || !hostEntry.saveBotBrain) {
      return;
    }
    const capturedBotKey = draftBotKey;
    beginSaving(capturedBotKey);
    try {
      await hostEntry.saveBotBrain({
        botId: bot.id,
        actorMemberId,
        ...patch,
      });
      toast.show(t("bots.toastBrainSaved"), { variant: "success" });
      try {
        await refreshIfStillRelevant(capturedBotKey);
      } finally {
        afterCommit?.(capturedBotKey);
      }
    } finally {
      endSaving(capturedBotKey);
    }
  };

  const handleSaveBrain = async (opts?: { includeNote?: boolean }) => {
    const capturedTab = resolvedTab;
    const capturedSubTab = setupSubTab;
    const capturedSoulDraft = activeDrafts.soul;
    const capturedAgentsDraft = activeDrafts.agents;
    const capturedUserDraft = activeDrafts.user;
    const capturedCoreDraft = activeDrafts.core;
    const includeNote = Boolean(opts?.includeNote);
    try {
      let setupPatch: {
        soulMarkdown?: string;
        agentsMarkdown?: string;
        userMarkdown?: string;
      } = {};
      if (capturedTab === "setup") {
        if (capturedSubTab === "soul") {
          setupPatch = { soulMarkdown: soulDraft };
        } else if (capturedSubTab === "agents") {
          setupPatch = { agentsMarkdown: agentsDraft };
        } else {
          setupPatch = { userMarkdown: userDraft };
        }
      }
      await persistBrainPatch(
        {
          ...setupPatch,
          ...(capturedTab === "memory"
            ? {
                coreMemoryMarkdown: coreDraft,
                memoryPolicy: {
                  ...bot.memoryPolicy,
                  mode: memoryMode,
                  autoExtractMemory: autoExtract,
                  dailyAutoFold,
                  recentDailyDays,
                },
              }
            : {}),
          ...(includeNote && noteFileName.trim() && noteContent.trim()
            ? {
                archiveRelPath: noteFileName.trim(),
                archiveContent: noteContent,
              }
            : {}),
        },
        (committedBotKey) => {
          const isSameActiveBot =
            mountedRef.current && currentBotKeyRef.current === committedBotKey;
          if (includeNote) {
            if (isSameActiveBot) {
              setNoteFileName("");
              setNoteContent("");
              setNoteSaveNonce((n) => n + 1);
            }
          } else {
            if (capturedTab === "setup") {
              if (capturedSubTab === "soul") {
                setDraftValue("soul", undefined, {
                  targetBotKey: committedBotKey,
                  onlyIfMatches: capturedSoulDraft,
                });
              } else if (capturedSubTab === "agents") {
                setDraftValue("agents", undefined, {
                  targetBotKey: committedBotKey,
                  onlyIfMatches: capturedAgentsDraft,
                });
              } else {
                setDraftValue("user", undefined, {
                  targetBotKey: committedBotKey,
                  onlyIfMatches: capturedUserDraft,
                });
              }
            } else if (capturedTab === "memory") {
              setDraftValue("core", undefined, {
                targetBotKey: committedBotKey,
                onlyIfMatches: capturedCoreDraft,
              });
            }
            if (isSameActiveBot) {
              setBrainSaveNonce((n) => n + 1);
            }
          }
        },
      );
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const handleSaveSharedProfile = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.saveBotProfile) return;
    const capturedBotKey = draftBotKey;
    const capturedSharedDraft = activeDrafts.sharedProfile;
    const targetScope: BotProfileScope =
      inheritedProfileScope ?? (bot.scope === "personal" ? "member" : "team");
    const targetId =
      inheritedProfileId ??
      (bot.scope === "personal" ? bot.ownerMemberId : (bot.teamSlug ?? "default"));
    beginSaving(capturedBotKey);
    try {
      await hostEntry.saveBotProfile({
        scope: targetScope,
        targetId,
        actorMemberId,
        markdown: sharedProfileDraft,
      });
      if (mountedRef.current && currentBotKeyRef.current === capturedBotKey) {
        setBrainSaveNonce((n) => n + 1);
      }
      toast.show(t("bots.toastProfileSaved"), { variant: "success" });
      try {
        await refreshIfStillRelevant(capturedBotKey);
      } finally {
        setDraftValue("sharedProfile", undefined, {
          targetBotKey: capturedBotKey,
          onlyIfMatches: capturedSharedDraft,
        });
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      endSaving(capturedBotKey);
    }
  };

  const handleFoldDailyMemories = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.foldBotMemory) return;
    const capturedBotKey = draftBotKey;
    const capturedCoreDraft = activeDrafts.core;
    beginSaving(capturedBotKey);
    try {
      const res = await hostEntry.foldBotMemory({
        botId: bot.id,
        actorMemberId,
        days: 7,
        archiveFoldedDaily: true,
      });
      toast.show(
        t("bots.toastMemoryFolded", {
          files: res.foldedFiles.length,
          lines: res.appendedLines,
        }),
        { variant: "success" },
      );
      try {
        await refreshIfStillRelevant(capturedBotKey);
      } finally {
        setDraftValue("core", undefined, {
          targetBotKey: capturedBotKey,
          onlyIfMatches: capturedCoreDraft,
        });
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      endSaving(capturedBotKey);
    }
  };

  const handleSearchMemory = async (queryText: string) => {
    setSearchQuery(queryText);
    if (!hostEntry.searchBotMemory) return;
    const capturedBotKey = draftBotKey;
    const seq = ++searchSeqRef.current;
    if (!queryText.trim()) {
      setSearchHits(null);
      return;
    }
    try {
      const res = await hostEntry.searchBotMemory({
        botId: bot.id,
        actorMemberId: actorMemberId ?? undefined,
        query: queryText,
        limit: 20,
      });
      if (
        mountedRef.current &&
        seq === searchSeqRef.current &&
        currentBotKeyRef.current === capturedBotKey
      ) {
        setSearchHits(res.hits);
      }
    } catch {
      if (
        mountedRef.current &&
        seq === searchSeqRef.current &&
        currentBotKeyRef.current === capturedBotKey
      ) {
        setSearchHits([]);
      }
    }
  };

  const handleDeleteMemoryDoc = async (relPath: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.deleteBotMemory) return;
    const capturedBotKey = draftBotKey;
    try {
      await hostEntry.deleteBotMemory({
        botId: bot.id,
        actorMemberId,
        relPath,
      });
      await refreshIfStillRelevant(capturedBotKey);
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const handleToggleMcpTemplate = async (tpl: BotMcpServerEntry) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const isBound = bot.mcpBindings.some((b) => b.templateId === tpl.id && b.enabled);
    const nextBindings: BotMcpBinding[] = isBound
      ? bot.mcpBindings.filter((b) => b.templateId !== tpl.id)
      : [
          ...bot.mcpBindings.filter((b) => b.templateId !== tpl.id),
          { templateId: tpl.id, enabled: true },
        ];

    const boundTemplateIds = new Set(
      nextBindings.filter((b) => b.enabled && b.templateId).map((b) => b.templateId as string),
    );
    const nextExternalMemoryIds = mcpTemplates
      .filter((entry) => boundTemplateIds.has(entry.id) && entry.role === "memory")
      .map((entry) => entry.id);
    const nextExternalKnowledgeIds = mcpTemplates
      .filter((entry) => boundTemplateIds.has(entry.id) && entry.role === "knowledge")
      .map((entry) => entry.id);
    const currentKnowledgePolicy = bot.knowledgePolicy ?? DEFAULT_BOT_KNOWLEDGE_POLICY;

    const capturedBotKey = draftBotKey;
    beginSaving(capturedBotKey);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        mcpBindings: nextBindings,
        memoryPolicy: {
          ...bot.memoryPolicy,
          externalMcpIds: nextExternalMemoryIds,
        },
        knowledgePolicy: {
          ...currentKnowledgePolicy,
          externalMcpIds: nextExternalKnowledgeIds,
        },
      });
      if (mountedRef.current && currentBotKeyRef.current === capturedBotKey) {
        setMcpRestartHint(true);
      }
      await refreshIfStillRelevant(capturedBotKey);
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      endSaving(capturedBotKey);
    }
  };

  const resetMcpForm = () => {
    setEditingMcpId(null);
    setNewMcpId("");
    setNewMcpName("");
    setNewMcpTransport("stdio");
    setNewMcpRole("general");
    setNewMcpAuthMode("bearer");
    setNewMcpCommand("");
    setNewMcpArgs("");
    setNewMcpUrl("");
    setNewMcpSecretEnvName("");
    setNewMcpSecretVal("");
  };

  const startEditMcpTemplate = (tpl: BotMcpServerEntry) => {
    setEditingMcpId(tpl.id);
    setNewMcpId(tpl.id);
    setNewMcpName(tpl.name);
    setNewMcpTransport(tpl.transport);
    setNewMcpRole(tpl.role);
    setNewMcpCommand(tpl.command ?? "");
    setNewMcpArgs(tpl.args.join(" "));
    setNewMcpUrl(tpl.url ?? "");
    setNewMcpSecretVal("");

    const refKeys = Object.keys(tpl.secretRefs);
    const firstKey = refKeys[0] ?? "";
    if (tpl.transport === "stdio") {
      setNewMcpAuthMode("header");
      setNewMcpSecretEnvName(firstKey);
    } else if (
      !firstKey ||
      firstKey.toLowerCase() === "bearer" ||
      firstKey.toLowerCase() === "authorization"
    ) {
      setNewMcpAuthMode("bearer");
      setNewMcpSecretEnvName("Authorization");
    } else {
      setNewMcpAuthMode("header");
      setNewMcpSecretEnvName(firstKey);
    }
  };

  const handleAddMcpTemplate = async () => {
    const targetId = editingMcpId ?? newMcpId.trim().toLowerCase();
    if (!hostEntry.upsertMcpTemplate || !targetId || !newMcpName.trim()) {
      return;
    }
    const existingTpl = editingMcpId
      ? (mcpTemplates.find((tpl) => tpl.id === editingMcpId) ?? null)
      : null;
    const rawSecretVal = newMcpSecretVal.trim();
    let secretRefs: Record<string, string> = {};
    let secretValues: Record<string, string> = {};

    if (newMcpTransport === "stdio") {
      const envKey = newMcpSecretEnvName.trim();
      if (envKey) {
        const secretKeyRef = `mcp:${targetId}:${envKey}`;
        if (rawSecretVal) {
          secretRefs = {
            ...(existingTpl ? existingTpl.secretRefs : {}),
            [envKey]: secretKeyRef,
          };
          secretValues = { [secretKeyRef]: rawSecretVal };
        } else if (existingTpl?.secretRefs[envKey]) {
          secretRefs = { ...existingTpl.secretRefs };
        }
      } else if (!rawSecretVal && existingTpl) {
        secretRefs = { ...existingTpl.secretRefs };
      }
    } else if (newMcpAuthMode === "bearer") {
      const secretKeyRef = `mcp:${targetId}:Authorization`;
      if (rawSecretVal) {
        const normalizedToken = /^bearer\s+/i.test(rawSecretVal)
          ? rawSecretVal
          : `Bearer ${rawSecretVal}`;
        secretRefs = { Authorization: secretKeyRef };
        secretValues = { [secretKeyRef]: normalizedToken };
      } else if (existingTpl) {
        const legacyAuthKey = Object.keys(existingTpl.secretRefs).find((k) => {
          const lower = k.toLowerCase();
          return lower === "authorization" || lower === "bearer";
        });
        if (legacyAuthKey) {
          secretRefs = { ...existingTpl.secretRefs };
        }
      }
    } else {
      const headerKey = newMcpSecretEnvName.trim();
      if (headerKey) {
        const secretKeyRef = `mcp:${targetId}:${headerKey}`;
        if (rawSecretVal) {
          secretRefs = {
            ...(existingTpl ? existingTpl.secretRefs : {}),
            [headerKey]: secretKeyRef,
          };
          secretValues = { [secretKeyRef]: rawSecretVal };
        } else if (existingTpl?.secretRefs[headerKey]) {
          secretRefs = { ...existingTpl.secretRefs };
        }
      } else if (!rawSecretVal && existingTpl) {
        secretRefs = { ...existingTpl.secretRefs };
      }
    }

    const entry: BotMcpServerEntry = {
      id: targetId,
      name: newMcpName.trim(),
      transport: newMcpTransport,
      args: newMcpTransport === "stdio" ? newMcpArgs.trim().split(/\s+/).filter(Boolean) : [],
      ...(newMcpTransport === "stdio"
        ? {
            command: newMcpCommand.trim() || "npx",
          }
        : {
            url: newMcpUrl.trim() || "https://localhost",
          }),
      env: existingTpl ? { ...existingTpl.env } : {},
      headers: existingTpl ? { ...existingTpl.headers } : {},
      secretRefs,
      role: newMcpRole,
      enabled: existingTpl ? existingTpl.enabled : true,
    };

    const capturedBotKey = draftBotKey;
    beginSaving(capturedBotKey);
    let savedTemplate = false;
    try {
      await hostEntry.upsertMcpTemplate({
        template: entry,
        ...(Object.keys(secretValues).length > 0 ? { secretValues } : {}),
      });
      savedTemplate = true;

      const isAlreadyBound = bot.mcpBindings.some((b) => b.templateId === targetId && b.enabled);
      let didBind = false;
      const shouldAutoBind =
        !editingMcpId &&
        bindNewMcpToBot &&
        !isAlreadyBound &&
        canEdit &&
        Boolean(actorMemberId) &&
        Boolean(hostEntry.updateBot);
      const shouldSyncRoleOnEdit =
        Boolean(editingMcpId) &&
        isAlreadyBound &&
        canEdit &&
        Boolean(actorMemberId) &&
        Boolean(hostEntry.updateBot);

      if ((shouldAutoBind || shouldSyncRoleOnEdit) && actorMemberId && hostEntry.updateBot) {
        const nextBindings: BotMcpBinding[] = shouldAutoBind
          ? [
              ...bot.mcpBindings.filter((b) => b.templateId !== targetId),
              { templateId: targetId, enabled: true },
            ]
          : bot.mcpBindings;
        const boundIds = new Set(
          nextBindings.filter((b) => b.enabled && b.templateId).map((b) => b.templateId as string),
        );
        const mergedTemplates = [...mcpTemplates.filter((item) => item.id !== entry.id), entry];
        const nextExternalMemoryIds = mergedTemplates
          .filter((item) => boundIds.has(item.id) && item.role === "memory")
          .map((item) => item.id);
        const nextExternalKnowledgeIds = mergedTemplates
          .filter((item) => boundIds.has(item.id) && item.role === "knowledge")
          .map((item) => item.id);
        const currentKnowledgePolicy = bot.knowledgePolicy ?? DEFAULT_BOT_KNOWLEDGE_POLICY;
        const externalMemoryChanged =
          nextExternalMemoryIds.length !== bot.memoryPolicy.externalMcpIds.length ||
          nextExternalMemoryIds.some((id, idx) => bot.memoryPolicy.externalMcpIds[idx] !== id);
        const externalKnowledgeChanged =
          nextExternalKnowledgeIds.length !== currentKnowledgePolicy.externalMcpIds.length ||
          nextExternalKnowledgeIds.some(
            (id, idx) => currentKnowledgePolicy.externalMcpIds[idx] !== id,
          );

        if (shouldAutoBind || externalMemoryChanged || externalKnowledgeChanged) {
          await hostEntry.updateBot({
            botId: bot.id,
            actorMemberId,
            mcpBindings: nextBindings,
            memoryPolicy: {
              ...bot.memoryPolicy,
              externalMcpIds: nextExternalMemoryIds,
            },
            knowledgePolicy: {
              ...currentKnowledgePolicy,
              externalMcpIds: nextExternalKnowledgeIds,
            },
          });
          if (shouldAutoBind) {
            didBind = true;
          }
        }
      }

      if (didBind) {
        if (mountedRef.current && currentBotKeyRef.current === capturedBotKey) {
          setMcpRestartHint(true);
        }
        toast.show(t("bots.toastMcpSavedAndBound"), { variant: "success" });
      } else if (editingMcpId) {
        if (isAlreadyBound && mountedRef.current && currentBotKeyRef.current === capturedBotKey) {
          setMcpRestartHint(true);
        }
        toast.show(t("bots.toastMcpUpdated"), { variant: "success" });
      } else {
        toast.show(t("bots.toastMcpSaved"), { variant: "success" });
      }
      if (mountedRef.current && currentBotKeyRef.current === capturedBotKey) {
        resetMcpForm();
        mcpTestSeqRef.current += 1;
        setTestingMcpId(null);
        setMcpTestResults((prev) => {
          if (!(targetId in prev)) return prev;
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
      }
      await refreshIfStillRelevant(capturedBotKey);
    } catch (error) {
      if (savedTemplate) {
        await refreshIfStillRelevant(capturedBotKey).catch(() => {});
      }
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      endSaving(capturedBotKey);
    }
  };

  const handleRemoveMcpTemplate = async (templateId: string) => {
    if (!hostEntry.removeMcpTemplate) return;
    const capturedBotKey = draftBotKey;
    const wasBound = bot.mcpBindings.some((b) => b.templateId === templateId && b.enabled);
    try {
      await hostEntry.removeMcpTemplate({ templateId });
      if (mountedRef.current && currentBotKeyRef.current === capturedBotKey) {
        if (editingMcpId === templateId) {
          resetMcpForm();
        }
        if (wasBound) {
          setMcpRestartHint(true);
        }
        mcpTestSeqRef.current += 1;
        setTestingMcpId(null);
        setMcpTestResults((prev) => {
          if (!(templateId in prev)) return prev;
          const next = { ...prev };
          delete next[templateId];
          return next;
        });
      }
      await refreshIfStillRelevant(capturedBotKey);
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const handleTestMcpTemplate = async (tpl: BotMcpServerEntry) => {
    if (!canEdit || !hostEntry.testMcpTemplate || testingMcpId) return;
    const capturedBotKey = draftBotKey;
    const seq = ++mcpTestSeqRef.current;
    setTestingMcpId(tpl.id);
    try {
      const res = await hostEntry.testMcpTemplate({ templateId: tpl.id });
      if (
        !mountedRef.current ||
        seq !== mcpTestSeqRef.current ||
        currentBotKeyRef.current !== capturedBotKey
      ) {
        return;
      }
      setMcpTestResults((prev) => ({ ...prev, [tpl.id]: res }));
      if (res.ok) {
        const toastMsg =
          res.toolCount !== null
            ? t("bots.toastMcpTestOkTools", {
                count: res.toolCount,
                ms: res.latencyMs,
              })
            : t("bots.toastMcpTestOk", { ms: res.latencyMs });
        toast.show(toastMsg, { variant: "success" });
      } else {
        toast.error(res.error ?? t("bots.mcpTestFailed"));
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        seq !== mcpTestSeqRef.current ||
        currentBotKeyRef.current !== capturedBotKey
      ) {
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      setMcpTestResults((prev) => ({
        ...prev,
        [tpl.id]: {
          ok: false,
          transport: tpl.transport,
          statusCode: null,
          latencyMs: 0,
          serverName: null,
          protocolVersion: null,
          toolCount: null,
          toolNames: [],
          error: msg,
        },
      }));
      toast.error(t("bots.toastError", { error: msg }));
    } finally {
      if (
        mountedRef.current &&
        seq === mcpTestSeqRef.current &&
        currentBotKeyRef.current === capturedBotKey
      ) {
        setTestingMcpId(null);
      }
    }
  };

  const handleResolveEvolution = async (
    proposal: BotEvolutionProposal,
    decision: "accept" | "reject",
  ) => {
    if (!canEdit || !actorMemberId || !hostEntry.resolveBotEvolution) return;
    const capturedBotKey = draftBotKey;
    beginSaving(capturedBotKey);
    try {
      await hostEntry.resolveBotEvolution({
        botId: bot.id,
        proposalId: proposal.proposalId,
        actorMemberId,
        decision,
      });
      toast.show(
        decision === "accept"
          ? t("bots.toastEvolutionAccepted", { title: proposal.title })
          : t("bots.toastEvolutionRejected"),
        { variant: "success" },
      );
      await refreshIfStillRelevant(capturedBotKey);
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      endSaving(capturedBotKey);
    }
  };

  const learningSchedule =
    bot.schedules.find((s) => s.id === BOT_PERIODIC_LEARNING_SCHEDULE_ID) ?? null;

  const handleApplyAndSaveSoul = (nextText: string) => {
    const capturedPrevDraft = activeDrafts.soul;
    const onlyIfMatches =
      capturedPrevDraft !== undefined ? [capturedPrevDraft, nextText] : nextText;
    return persistBrainPatch({ soulMarkdown: nextText }, (committedBotKey) => {
      setDraftValue("soul", undefined, {
        targetBotKey: committedBotKey,
        onlyIfMatches,
      });
      if (mountedRef.current && currentBotKeyRef.current === committedBotKey) {
        setBrainSaveNonce((n) => n + 1);
      }
    });
  };

  const handleApplyAndSaveAgents = (nextText: string) => {
    const capturedPrevDraft = activeDrafts.agents;
    const onlyIfMatches =
      capturedPrevDraft !== undefined ? [capturedPrevDraft, nextText] : nextText;
    return persistBrainPatch({ agentsMarkdown: nextText }, (committedBotKey) => {
      setDraftValue("agents", undefined, {
        targetBotKey: committedBotKey,
        onlyIfMatches,
      });
      if (mountedRef.current && currentBotKeyRef.current === committedBotKey) {
        setBrainSaveNonce((n) => n + 1);
      }
    });
  };

  const handleApplyAndSaveUserOverride = (nextText: string) => {
    const capturedPrevDraft = activeDrafts.user;
    const onlyIfMatches =
      capturedPrevDraft !== undefined ? [capturedPrevDraft, nextText] : nextText;
    return persistBrainPatch({ userMarkdown: nextText }, (committedBotKey) => {
      setDraftValue("user", undefined, {
        targetBotKey: committedBotKey,
        onlyIfMatches,
      });
      if (mountedRef.current && currentBotKeyRef.current === committedBotKey) {
        setBrainSaveNonce((n) => n + 1);
      }
    });
  };

  const handleApplyAndSaveCore = (nextText: string) => {
    const capturedPrevDraft = activeDrafts.core;
    const onlyIfMatches =
      capturedPrevDraft !== undefined ? [capturedPrevDraft, nextText] : nextText;
    return persistBrainPatch(
      {
        coreMemoryMarkdown: nextText,
        memoryPolicy: {
          ...bot.memoryPolicy,
          mode: memoryMode,
          autoExtractMemory: autoExtract,
          dailyAutoFold,
          recentDailyDays,
        },
      },
      (committedBotKey) => {
        setDraftValue("core", undefined, {
          targetBotKey: committedBotKey,
          onlyIfMatches,
        });
        if (mountedRef.current && currentBotKeyRef.current === committedBotKey) {
          setBrainSaveNonce((n) => n + 1);
        }
      },
    );
  };

  const handleEnablePeriodicLearning = async () => {
    if (!canEdit || !actorMemberId) return;
    const capturedBotKey = draftBotKey;
    beginSaving(capturedBotKey);
    try {
      const updated = await enableBotPeriodicLearning({
        bot,
        actorMemberId,
        hostEntry,
        locale,
      });
      if (updated) {
        toast.show(
          bot.memoryPolicy.mode === "mcp"
            ? t("bots.toastLearningEnabled")
            : t("bots.toastLearningEnabledWithExtract"),
          { variant: "success" },
        );
        await refreshIfStillRelevant(capturedBotKey);
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      endSaving(capturedBotKey);
    }
  };

  const handleRunPeriodicLearningNow = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.triggerBotRun) return;
    const capturedBotKey = draftBotKey;
    beginSaving(capturedBotKey);
    try {
      const defaultLearning = learningSchedule ? null : buildDefaultLearningSchedule(bot, locale);
      const res = await hostEntry.triggerBotRun({
        botId: bot.id,
        actorMemberId,
        ...(learningSchedule
          ? { scheduleId: learningSchedule.id }
          : {
              prompt: defaultLearning!.prompt,
              threadMode: "dedicated",
              dedicatedTriggerId: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
              dedicatedTitle: defaultLearning!.name,
            }),
      });
      if (res.ok) {
        toast.show(t("bots.toastRunQueued"), { variant: "success" });
      } else {
        toast.error(res.run.summary);
      }
      await refreshIfStillRelevant(capturedBotKey);
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      endSaving(capturedBotKey);
    }
  };

  const handleRefreshPeriodicLearningPrompt = async () => {
    if (!canEdit || !actorMemberId) return;
    const capturedBotKey = draftBotKey;
    beginSaving(capturedBotKey);
    try {
      const updated = await refreshBotPeriodicLearningPrompt({
        bot,
        actorMemberId,
        hostEntry,
        locale,
      });
      if (updated) {
        toast.show(t("bots.toastLearningRefreshed"), { variant: "success" });
        await refreshIfStillRelevant(capturedBotKey);
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      endSaving(capturedBotKey);
    }
  };

  const isLegacyLearningSchedule = Boolean(
    learningSchedule && isLegacyDefaultLearningPrompt(learningSchedule.prompt),
  );

  const pendingSoulProposals = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "soul",
  );
  const pendingAgentsProposals = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "agents",
  );
  const pendingUserOverrideProposals = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "user_override",
  );

  const renderMcpSection = () => (
    <View style={styles.section}>
      <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
        {t("bots.mcpRegistryTitle")}
      </Text>

      {mcpRestartHint && onRolloverThread ? (
        <View
          style={[
            styles.noticeBox,
            styles.rowBetween,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.accent,
            },
          ]}
        >
          <Text style={[styles.noticeText, { flex: 1, color: theme.colors.foreground }]}>
            {t("bots.mcpRestartNotice")}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={threadBusy}
            onPress={async () => {
              const ok = await onRolloverThread();
              if (ok !== false) {
                setMcpRestartHint(false);
              }
            }}
            style={[
              styles.chipBtn,
              {
                backgroundColor: theme.colors.accent,
                borderColor: theme.colors.accent,
                opacity: threadBusy ? 0.6 : 1,
              },
            ]}
          >
            <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
              {t("bots.mcpRolloverNowAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {mcpTemplates.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {t("bots.mcpNone")}
        </Text>
      ) : (
        <View style={styles.list}>
          {mcpTemplates.map((tpl) => {
            const isBound = bot.mcpBindings.some((b) => b.templateId === tpl.id && b.enabled);
            const secretRefs = Object.values(tpl.secretRefs);
            const hasConfiguredSecret = secretRefs.some((ref) =>
              configuredSecretKeys.includes(ref),
            );
            const testResult = mcpTestResults[tpl.id] ?? null;
            const isTestingThis = testingMcpId === tpl.id;
            let testStatusLine = "";
            if (testResult) {
              if (testResult.ok) {
                const serverLabel = testResult.serverName ?? tpl.name;
                testStatusLine =
                  testResult.toolCount !== null
                    ? t("bots.mcpTestResultOkTools", {
                        server: serverLabel,
                        count: testResult.toolCount,
                        ms: testResult.latencyMs,
                      })
                    : t("bots.mcpTestResultOk", {
                        server: serverLabel,
                        ms: testResult.latencyMs,
                      });
              } else {
                testStatusLine = testResult.error ?? t("bots.mcpTestFailed");
              }
            }
            let roleLabel = t("bots.mcpRoleGeneral");
            if (tpl.role === "memory") {
              roleLabel = t("bots.mcpRoleMemory");
            } else if (tpl.role === "knowledge") {
              roleLabel = t("bots.mcpRoleKnowledge");
            }
            return (
              <View
                key={tpl.id}
                style={[
                  styles.mcpCard,
                  {
                    borderColor: isBound ? theme.colors.accent : theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <View style={styles.mcpCardHeader}>
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 12,
                        fontWeight: "600",
                      }}
                    >
                      {tpl.name} ({tpl.id})
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {tpl.transport} · {roleLabel}
                      {hasConfiguredSecret ? ` · ${t("bots.mcpSecretConfigured")}` : ""}
                    </Text>
                  </View>
                  {canEdit ? (
                    <View style={styles.mcpActions}>
                      {hostEntry.testMcpTemplate ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={saving || testingMcpId !== null}
                          onPress={() => void handleTestMcpTemplate(tpl)}
                          style={[
                            styles.chipBtn,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                              opacity: saving || testingMcpId !== null ? 0.55 : 1,
                            },
                          ]}
                        >
                          <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                            {isTestingThis ? t("bots.mcpTestingAction") : t("bots.mcpTestAction")}
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("bots.mcpEditTitle")}
                        onPress={() => startEditMcpTemplate(tpl)}
                        style={styles.iconBtn}
                      >
                        <Icon name="Pencil" size={13} color={theme.colors.foregroundMuted} />
                      </Pressable>
                      <Switch
                        testID={`bot-mcp-binding-switch-${tpl.id}`}
                        value={isBound}
                        disabled={saving}
                        onValueChange={() => void handleToggleMcpTemplate(tpl)}
                        accessibilityLabel={`${tpl.name} (${tpl.id})`}
                        trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                      />
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => void handleRemoveMcpTemplate(tpl.id)}
                        style={styles.iconBtn}
                      >
                        <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                      </Pressable>
                    </View>
                  ) : null}
                </View>
                {testResult ? (
                  <View style={[styles.mcpTestResultBox, { borderTopColor: theme.colors.border }]}>
                    <Text
                      style={{
                        fontSize: 11,
                        color: testResult.ok
                          ? theme.colors.statusSuccess
                          : theme.colors.statusDanger,
                      }}
                    >
                      {testStatusLine}
                    </Text>
                    {testResult.ok && testResult.toolNames.length > 0 ? (
                      <Text
                        numberOfLines={2}
                        style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                      >
                        {testResult.toolNames.join(", ")}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {canEdit ? (
        <View
          style={[
            styles.card,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
            {editingMcpId ? t("bots.mcpEditTitle") : t("bots.mcpAddTitle")}
          </Text>
          <TextInput
            value={newMcpId}
            onChangeText={setNewMcpId}
            editable={!editingMcpId}
            placeholder={t("bots.mcpIdPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: editingMcpId ? theme.colors.foregroundMuted : theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <TextInput
            value={newMcpName}
            onChangeText={setNewMcpName}
            placeholder={t("bots.mcpNamePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <View style={styles.chipRow}>
            {(["stdio", "http", "sse"] as const).map((tr) => {
              const active = newMcpTransport === tr;
              return (
                <Pressable
                  key={tr}
                  accessibilityRole="button"
                  onPress={() => {
                    setNewMcpTransport(tr);
                    if (
                      tr === "stdio" &&
                      newMcpSecretEnvName.trim().toLowerCase() === "authorization"
                    ) {
                      setNewMcpSecretEnvName("");
                    } else if (tr !== "stdio" && newMcpAuthMode === "bearer") {
                      setNewMcpSecretEnvName("Authorization");
                    }
                  }}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>{tr}</Text>
                </Pressable>
              );
            })}
            {(["general", "memory", "knowledge"] as const).map((role) => {
              const active = newMcpRole === role;
              let roleText = t("bots.mcpRoleGeneral");
              if (role === "memory") {
                roleText = t("bots.mcpRoleMemory");
              } else if (role === "knowledge") {
                roleText = t("bots.mcpRoleKnowledge");
              }
              return (
                <Pressable
                  key={role}
                  accessibilityRole="button"
                  onPress={() => setNewMcpRole(role)}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>{roleText}</Text>
                </Pressable>
              );
            })}
          </View>

          {newMcpTransport === "stdio" ? (
            <>
              <TextInput
                value={newMcpCommand}
                onChangeText={setNewMcpCommand}
                placeholder={t("bots.mcpCommandPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
              <TextInput
                value={newMcpArgs}
                onChangeText={setNewMcpArgs}
                placeholder={t("bots.mcpArgsPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
              <TextInput
                value={newMcpSecretEnvName}
                onChangeText={setNewMcpSecretEnvName}
                placeholder={t("bots.mcpSecretEnvPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
            </>
          ) : (
            <>
              <TextInput
                value={newMcpUrl}
                onChangeText={setNewMcpUrl}
                placeholder={t("bots.mcpUrlPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
              <View style={styles.chipRow}>
                {(["bearer", "header"] as const).map((authMode) => {
                  const active = newMcpAuthMode === authMode;
                  return (
                    <Pressable
                      key={authMode}
                      accessibilityRole="button"
                      onPress={() => {
                        setNewMcpAuthMode(authMode);
                        if (authMode === "bearer") {
                          setNewMcpSecretEnvName("Authorization");
                        } else if (newMcpSecretEnvName.toLowerCase() === "authorization") {
                          setNewMcpSecretEnvName("");
                        }
                      }}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {authMode === "bearer"
                          ? t("bots.mcpAuthBearer")
                          : t("bots.mcpAuthCustomHeader")}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              {newMcpAuthMode === "header" ? (
                <TextInput
                  value={newMcpSecretEnvName}
                  onChangeText={setNewMcpSecretEnvName}
                  placeholder={t("bots.mcpHeaderNamePlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.input,
                    {
                      color: theme.colors.foreground,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                />
              ) : null}
            </>
          )}

          <TextInput
            value={newMcpSecretVal}
            onChangeText={setNewMcpSecretVal}
            secureTextEntry
            placeholder={(() => {
              const editedTpl = editingMcpId
                ? mcpTemplates.find((tpl) => tpl.id === editingMcpId)
                : undefined;
              const hasStored = Boolean(
                editedTpl &&
                Object.values(editedTpl.secretRefs).some((ref) =>
                  configuredSecretKeys.includes(ref),
                ),
              );
              if (hasStored) {
                return t("bots.mcpSecretKeepPlaceholder");
              }
              if (newMcpTransport !== "stdio" && newMcpAuthMode === "bearer") {
                return t("bots.mcpBearerValPlaceholder");
              }
              return t("bots.mcpSecretValPlaceholder");
            })()}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />

          {!editingMcpId ? (
            <View style={styles.switchRow}>
              <Switch value={bindNewMcpToBot} onValueChange={setBindNewMcpToBot} />
              <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: 12 }}>
                {t("bots.mcpAutoBindToggle")}
              </Text>
            </View>
          ) : null}

          <View style={styles.rowBetween}>
            {editingMcpId ? (
              <Pressable
                accessibilityRole="button"
                disabled={saving}
                onPress={resetMcpForm}
                style={[
                  styles.chipBtn,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    paddingVertical: 8,
                    paddingHorizontal: 12,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  {t("bots.mcpCancelEditAction")}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={saving || !newMcpId.trim() || !newMcpName.trim()}
              onPress={() => void handleAddMcpTemplate()}
              style={[
                styles.primaryBtn,
                {
                  flex: 1,
                  backgroundColor: theme.colors.accent,
                  opacity: saving || !newMcpId.trim() || !newMcpName.trim() ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[styles.primaryBtnText, { color: accentFg }]}>
                {editingMcpId ? t("bots.mcpUpdateAction") : t("bots.mcpAddAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );

  const showReadOnlyNotice = resolvedTab === "tasks" ? !(canEditTasks ?? canEdit) : !canEdit;
  const pendingEvolutionTotal = evolutionProposals.filter((p) => p.status === "pending").length;

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.container}>
      {showReadOnlyNotice ? (
        <View
          style={[
            styles.noticeBox,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.readOnlyNotice")}
          </Text>
        </View>
      ) : null}

      {resolvedTab === "tasks" && pendingEvolutionTotal > 0 && onOpenEvolutionCenter ? (
        <Pressable
          testID="bot-inspector-tasks-open-learning-btn"
          accessibilityRole="button"
          onPress={onOpenEvolutionCenter}
          style={[
            styles.noticeBox,
            styles.rowBetween,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.accent,
            },
          ]}
        >
          <View style={styles.rowCenterGap}>
            <Icon name="Sparkles" size={13} color={theme.colors.accent} />
            <Text
              style={[styles.noticeText, { color: theme.colors.foreground, fontWeight: "500" }]}
            >
              {t("bots.inspectorPendingEvolutionBanner", { count: pendingEvolutionTotal })}
            </Text>
          </View>
          <View style={styles.rowCenterGap}>
            <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
              {t("bots.openInEvolutionCenterAction")}
            </Text>
            <Icon name="ArrowUpRight" size={12} color={theme.colors.accent} />
          </View>
        </Pressable>
      ) : null}

      {resolvedTab === "tasks" ? (
        <BotTasksPanel
          theme={theme}
          hostEntry={hostEntry}
          bot={bot}
          actorMemberId={actorMemberId}
          canEdit={canEditTasks ?? canEdit}
          threads={threads}
          archivedThreads={archivedThreads}
          sourceThreadId={sourceThreadId}
          focusedTaskId={focusedTaskId}
          focusedTasksDirection={focusedTasksDirection}
          onFocusTaskConsumed={onFocusTaskConsumed}
          onFocusTasksDirectionConsumed={onFocusTasksDirectionConsumed}
          onSwitchToThread={onSwitchToThread}
          onTasksChanged={onTasksChanged}
          onActiveTaskCountChange={onActiveTaskCountChange}
          onPopOutFullScreen={onPopOutTasksScreen}
        />
      ) : null}

      {resolvedTab === "setup" ? (
        <View style={styles.section}>
          <BotHubBlueprintPanel
            theme={theme}
            hostEntry={hostEntry}
            bot={bot}
            actorMemberId={actorMemberId}
            canEdit={canEdit}
            onRefreshBrain={onRefreshBrain}
          />
          <View style={styles.chipRow}>
            {(["soul", "agents", "profile"] as const).map((sub) => {
              const active = setupSubTab === sub;
              let subLabel = t("bots.setupSegSoul");
              if (sub === "soul" && pendingSoulProposals.length > 0) {
                subLabel = `${t("bots.setupSegSoul")} (${pendingSoulProposals.length})`;
              } else if (sub === "agents") {
                subLabel =
                  pendingAgentsProposals.length > 0
                    ? `${t("bots.setupSegAgents")} (${pendingAgentsProposals.length})`
                    : t("bots.setupSegAgents");
              } else if (sub === "profile") {
                subLabel =
                  pendingUserOverrideProposals.length > 0
                    ? `${t("bots.setupSegProfile")} (${pendingUserOverrideProposals.length})`
                    : t("bots.setupSegProfile");
              }
              return (
                <Pressable
                  key={sub}
                  accessibilityRole="button"
                  onPress={() => setSetupSubTab(sub)}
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
                    {subLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {setupSubTab === "soul" ? (
            <>
              <BotEvolutionProposalsCard
                theme={theme}
                proposals={pendingSoulProposals}
                canEdit={canEdit}
                busy={saving}
                getCurrentMarkdown={() => soulMarkdown}
                onResolve={(proposal, decision) => void handleResolveEvolution(proposal, decision)}
                onOpenEvolutionCenter={onOpenEvolutionCenter}
              />

              <AgentTextAssist
                theme={theme}
                fieldKind="bot_soul"
                value={soulDraft}
                onApply={setSoulDraft}
                onApplyAndSave={canSaveBrain ? handleApplyAndSaveSoul : undefined}
                onOptimize={hostEntry.optimizeText}
                botId={bot.id}
                actorMemberId={actorMemberId}
                resetKey={brainSaveNonce}
                disabled={!canEdit}
                label={
                  soulDirty
                    ? `${t("bots.soulLabel")} · ${t("bots.unsavedChangesBadge")}`
                    : t("bots.soulLabel")
                }
              />
              <TextInput
                value={soulDraft}
                onChangeText={setSoulDraft}
                editable={canEdit}
                multiline
                style={[
                  styles.codeArea,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
              {canEdit ? (
                <Pressable
                  testID="bot-inspector-save-soul"
                  accessibilityRole="button"
                  disabled={saving || !soulDirty}
                  onPress={() => void handleSaveBrain()}
                  style={[
                    styles.primaryBtn,
                    soulDirty
                      ? { backgroundColor: theme.colors.accent, opacity: saving ? 0.6 : 1 }
                      : {
                          backgroundColor: theme.colors.surface2,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          opacity: 0.6,
                        },
                  ]}
                >
                  <Text
                    style={[
                      styles.primaryBtnText,
                      { color: soulDirty ? accentFg : theme.colors.foregroundMuted },
                    ]}
                  >
                    {saving ? t("bots.savingAction") : t("bots.saveAction")}
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : null}

          {setupSubTab === "agents" ? (
            <>
              <BotEvolutionProposalsCard
                theme={theme}
                proposals={pendingAgentsProposals}
                canEdit={canEdit}
                busy={saving}
                getCurrentMarkdown={() => agentsMarkdown}
                onResolve={(proposal, decision) => void handleResolveEvolution(proposal, decision)}
                onOpenEvolutionCenter={onOpenEvolutionCenter}
              />

              {agentsIsDefault ? (
                <View
                  style={[
                    styles.noticeBox,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
                    {t("bots.agentsDefaultHint")}
                  </Text>
                </View>
              ) : null}

              <AgentTextAssist
                theme={theme}
                fieldKind="bot_agents"
                value={agentsDraft}
                onApply={setAgentsDraft}
                onApplyAndSave={canSaveBrain ? handleApplyAndSaveAgents : undefined}
                onOptimize={hostEntry.optimizeText}
                botId={bot.id}
                actorMemberId={actorMemberId}
                resetKey={brainSaveNonce}
                disabled={!canEdit}
                label={
                  agentsDirty
                    ? `${t("bots.agentsLabel")} · ${t("bots.unsavedChangesBadge")}`
                    : t("bots.agentsLabel")
                }
              />
              <TextInput
                value={agentsDraft}
                onChangeText={setAgentsDraft}
                editable={canEdit}
                multiline
                style={[
                  styles.codeArea,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
              {canEdit ? (
                <Pressable
                  testID="bot-inspector-save-agents"
                  accessibilityRole="button"
                  disabled={saving || !agentsDirty}
                  onPress={() => void handleSaveBrain()}
                  style={[
                    styles.primaryBtn,
                    agentsDirty
                      ? { backgroundColor: theme.colors.accent, opacity: saving ? 0.6 : 1 }
                      : {
                          backgroundColor: theme.colors.surface2,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          opacity: 0.6,
                        },
                  ]}
                >
                  <Text
                    style={[
                      styles.primaryBtnText,
                      { color: agentsDirty ? accentFg : theme.colors.foregroundMuted },
                    ]}
                  >
                    {saving ? t("bots.savingAction") : t("bots.saveAction")}
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : null}

          {setupSubTab === "profile" ? (
            <>
              <BotEvolutionProposalsCard
                theme={theme}
                proposals={pendingUserOverrideProposals}
                canEdit={canEdit}
                busy={saving}
                getCurrentMarkdown={() => userMarkdown}
                onResolve={(proposal, decision) => void handleResolveEvolution(proposal, decision)}
                onOpenEvolutionCenter={onOpenEvolutionCenter}
              />

              <View
                style={[
                  styles.card,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground }]}>
                  {inheritedProfileScope === "team" || bot.scope === "team"
                    ? t("bots.sharedProfileTeamTitle", {
                        id: inheritedProfileId ?? bot.teamSlug ?? "default",
                      })
                    : t("bots.sharedProfileMemberTitle", {
                        id: inheritedProfileId ?? bot.ownerMemberId,
                      })}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {t("bots.sharedProfileHint")}
                </Text>
                <AgentTextAssist
                  theme={theme}
                  fieldKind="bot_profile"
                  value={sharedProfileDraft}
                  onApply={setSharedProfileDraft}
                  onOptimize={hostEntry.optimizeText}
                  botId={bot.id}
                  actorMemberId={actorMemberId}
                  resetKey={brainSaveNonce}
                  contextHints={{
                    profileTarget:
                      inheritedProfileScope === "team" || bot.scope === "team"
                        ? "shared_team"
                        : "shared_member",
                    profileId:
                      inheritedProfileId ??
                      (bot.scope === "team" ? (bot.teamSlug ?? "default") : bot.ownerMemberId),
                  }}
                  disabled={!canEdit}
                  label={sharedProfileDirty ? t("bots.unsavedChangesBadge") : undefined}
                />
                <TextInput
                  value={sharedProfileDraft}
                  onChangeText={setSharedProfileDraft}
                  editable={canEdit}
                  multiline
                  style={[
                    styles.codeAreaSmall,
                    {
                      color: theme.colors.foreground,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                />
                {canEdit && hostEntry.saveBotProfile ? (
                  <Pressable
                    testID="bot-inspector-save-shared-profile"
                    accessibilityRole="button"
                    disabled={saving || !sharedProfileDirty}
                    onPress={() => void handleSaveSharedProfile()}
                    style={[
                      styles.primaryBtn,
                      sharedProfileDirty
                        ? { backgroundColor: theme.colors.accent, opacity: saving ? 0.6 : 1 }
                        : {
                            backgroundColor: theme.colors.surface2,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            opacity: 0.6,
                          },
                    ]}
                  >
                    <Text
                      style={[
                        styles.primaryBtnText,
                        { color: sharedProfileDirty ? accentFg : theme.colors.foregroundMuted },
                      ]}
                    >
                      {t("bots.saveSharedProfileAction")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              <AgentTextAssist
                theme={theme}
                fieldKind="bot_profile"
                value={userDraft}
                onApply={setUserDraft}
                onApplyAndSave={canSaveBrain ? handleApplyAndSaveUserOverride : undefined}
                onOptimize={hostEntry.optimizeText}
                botId={bot.id}
                actorMemberId={actorMemberId}
                resetKey={brainSaveNonce}
                contextHints={{ profileTarget: "bot_user_override" }}
                disabled={!canEdit}
                label={
                  userDirty
                    ? `${t("bots.userOverrideLabel")} · ${t("bots.unsavedChangesBadge")}`
                    : t("bots.userOverrideLabel")
                }
              />
              <TextInput
                value={userDraft}
                onChangeText={setUserDraft}
                editable={canEdit}
                multiline
                style={[
                  styles.codeAreaSmall,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
              {canEdit ? (
                <Pressable
                  testID="bot-inspector-save-user"
                  accessibilityRole="button"
                  disabled={saving || !userDirty}
                  onPress={() => void handleSaveBrain()}
                  style={[
                    styles.primaryBtn,
                    userDirty
                      ? { backgroundColor: theme.colors.accent, opacity: saving ? 0.6 : 1 }
                      : {
                          backgroundColor: theme.colors.surface2,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          opacity: 0.6,
                        },
                  ]}
                >
                  <Text
                    style={[
                      styles.primaryBtnText,
                      { color: userDirty ? accentFg : theme.colors.foregroundMuted },
                    ]}
                  >
                    {t("bots.saveUserOverrideAction")}
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}

      {resolvedTab === "knowledge" ? (
        <BotKnowledgePanel
          theme={theme}
          hostEntry={hostEntry}
          bot={bot}
          actorMemberId={actorMemberId}
          canEdit={canEdit}
          knowledgeDocs={knowledgeDocs}
          writableKnowledgeTargets={writableKnowledgeTargets}
          ownerTeams={ownerTeams}
          mcpTemplates={mcpTemplates}
          evolutionProposals={evolutionProposals}
          skills={skills}
          onRefreshBrain={onRefreshBrain}
          onResolveEvolution={handleResolveEvolution}
          onOpenEvolutionCenter={onOpenEvolutionCenter}
        />
      ) : null}

      {resolvedTab === "memory" ? (
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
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
                  disabled={!canEdit}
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

          <View style={styles.switchRow}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, flex: 1 }}>
              {t("bots.memoryAutoExtract")}
            </Text>
            <Switch value={autoExtract} onValueChange={setAutoExtract} disabled={!canEdit} />
          </View>

          <View style={styles.switchRow}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, flex: 1 }}>
              {t("bots.memoryDailyAutoFold")}
            </Text>
            <Switch value={dailyAutoFold} onValueChange={setDailyAutoFold} disabled={!canEdit} />
          </View>

          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
              {t("bots.memoryRecentDailyLabel")}
            </Text>
            <View style={styles.chipRow}>
              {[0, 1, 2, 3].map((days) => {
                const active = recentDailyDays === days;
                return (
                  <Pressable
                    key={days}
                    accessibilityRole="button"
                    disabled={!canEdit}
                    onPress={() => setRecentDailyDays(days)}
                    style={[
                      styles.chipBtn,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>{days}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View
            style={[
              styles.card,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground }]}>
              {t("bots.learningSectionTitle")}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {learningSchedule && learningSchedule.enabled
                ? t("bots.learningScheduleEnabled", {
                    schedule: learningSchedule.cronExpr ?? `${learningSchedule.intervalMinutes}m`,
                  })
                : t("bots.learningScheduleDisabled")}
            </Text>
            {isLegacyLearningSchedule ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
                {t("bots.learningLegacyPromptHint")}
              </Text>
            ) : null}
            {canEdit ? (
              <View style={styles.chipRow}>
                {!learningSchedule || !learningSchedule.enabled ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={saving}
                    onPress={() => void handleEnablePeriodicLearning()}
                    style={[
                      styles.chipBtn,
                      { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                    ]}
                  >
                    <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                      {t("bots.learningEnableAction")}
                    </Text>
                  </Pressable>
                ) : null}
                {isLegacyLearningSchedule ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={saving}
                    onPress={() => void handleRefreshPeriodicLearningPrompt()}
                    style={[
                      styles.chipBtn,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.statusWarning,
                      },
                    ]}
                  >
                    <Text
                      style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" }}
                    >
                      {t("bots.learningRefreshPromptAction")}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  disabled={saving}
                  onPress={() => void handleRunPeriodicLearningNow()}
                  style={[
                    styles.chipBtn,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                    {t("bots.learningRunNowAction")}
                  </Text>
                </Pressable>
                {hostEntry.foldBotMemory ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={saving}
                    onPress={() => void handleFoldDailyMemories()}
                    style={[
                      styles.chipBtn,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                      {t("bots.memoryFoldAction")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>

          <View style={styles.rowBetween}>
            <Text style={[styles.sectionSubTitle, { color: theme.colors.foregroundMuted }]}>
              {coreDirty
                ? `${t("bots.coreMemoryLabel")} · ${t("bots.unsavedChangesBadge")}`
                : t("bots.coreMemoryLabel")}
            </Text>
            <Text style={[styles.bytesLabel, { color: theme.colors.foregroundMuted }]}>
              {t("bots.coreMemoryBytes", {
                bytes: coreMemoryBytes,
                max: bot.memoryPolicy.coreMemoryMaxBytes,
              })}
            </Text>
          </View>

          <AgentTextAssist
            theme={theme}
            fieldKind="bot_core_memory"
            value={coreDraft}
            onApply={setCoreDraft}
            onApplyAndSave={canSaveBrain ? handleApplyAndSaveCore : undefined}
            onOptimize={hostEntry.optimizeText}
            botId={bot.id}
            actorMemberId={actorMemberId}
            resetKey={brainSaveNonce}
            contextHints={{ maxBytes: String(bot.memoryPolicy.coreMemoryMaxBytes) }}
            disabled={!canEdit}
          />

          <TextInput
            value={coreDraft}
            onChangeText={setCoreDraft}
            editable={canEdit}
            multiline
            style={[
              styles.codeAreaSmall,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          />

          {canEdit ? (
            <Pressable
              testID="bot-inspector-save-memory"
              accessibilityRole="button"
              disabled={saving || !memorySaveDirty}
              onPress={() => void handleSaveBrain()}
              style={[
                styles.primaryBtn,
                memorySaveDirty
                  ? { backgroundColor: theme.colors.accent, opacity: saving ? 0.6 : 1 }
                  : {
                      backgroundColor: theme.colors.surface2,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      opacity: 0.6,
                    },
              ]}
            >
              <Text
                style={[
                  styles.primaryBtnText,
                  { color: memorySaveDirty ? accentFg : theme.colors.foregroundMuted },
                ]}
              >
                {saving ? t("bots.savingAction") : t("bots.saveAction")}
              </Text>
            </Pressable>
          ) : null}

          <TextInput
            value={searchQuery}
            onChangeText={(txt) => void handleSearchMemory(txt)}
            placeholder={t("bots.memorySearchPlaceholder")}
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

          {searchHits !== null && searchHits.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("bots.memorySearchEmpty")}
            </Text>
          ) : null}

          {searchHits !== null && searchHits.length > 0 ? (
            <View style={styles.list}>
              {searchHits.map((hit) => (
                <View
                  key={hit.relPath}
                  style={[
                    styles.card,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                    {hit.relPath}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {hit.snippet}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          <Text style={[styles.sectionSubTitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.memoryDocsTitle")}
          </Text>
          <View style={styles.list}>
            {memoryDocs.map((doc) => {
              let scopeLabel = t("bots.memoryScopeShared");
              if (doc.scope === "core") {
                scopeLabel = t("bots.memoryScopeCore");
              } else if (doc.scope === "daily") {
                scopeLabel = t("bots.memoryScopeDaily");
              } else if (doc.scope === "topic") {
                scopeLabel = t("bots.memoryScopeTopic");
              } else if (doc.scope === "private") {
                scopeLabel = t("bots.memoryScopePrivate");
              }
              return (
                <View
                  key={doc.relPath}
                  style={[
                    styles.docRow,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <View style={styles.chipRow}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                        {doc.relPath}
                      </Text>
                      {doc.scope ? (
                        <Text
                          style={{
                            color: theme.colors.accent,
                            fontSize: 10,
                            fontWeight: "600",
                          }}
                        >
                          {scopeLabel}
                        </Text>
                      ) : null}
                    </View>
                    {doc.snippet ? (
                      <Text
                        numberOfLines={1}
                        style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                      >
                        {doc.snippet}
                      </Text>
                    ) : null}
                  </View>
                  {canEdit ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => void handleDeleteMemoryDoc(doc.relPath)}
                      style={[styles.smallDangerBtn, { borderColor: theme.colors.border }]}
                    >
                      <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                        {t("bots.memoryDeleteDoc")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </View>

          {canEdit ? (
            <View
              style={[
                styles.card,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                {t("bots.addNoteTitle")}
              </Text>
              <TextInput
                value={noteFileName}
                onChangeText={setNoteFileName}
                placeholder={t("bots.addNoteFilePlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
              <AgentTextAssist
                theme={theme}
                fieldKind="bot_memory_note"
                value={noteContent}
                onApply={setNoteContent}
                onOptimize={hostEntry.optimizeText}
                botId={bot.id}
                actorMemberId={actorMemberId}
                resetKey={noteSaveNonce}
                contextHints={noteFileName.trim() ? { fileName: noteFileName.trim() } : undefined}
                disabled={!canEdit}
              />
              <TextInput
                value={noteContent}
                onChangeText={setNoteContent}
                multiline
                placeholder={t("bots.addNoteContentPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.codeAreaSmall,
                  {
                    color: theme.colors.foreground,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
              <Pressable
                accessibilityRole="button"
                disabled={saving || !noteFileName.trim() || !noteContent.trim()}
                onPress={() => void handleSaveBrain({ includeNote: true })}
                style={[
                  styles.primaryBtn,
                  {
                    backgroundColor: theme.colors.accent,
                    opacity: saving || !noteFileName.trim() || !noteContent.trim() ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={[styles.primaryBtnText, { color: accentFg }]}>
                  {t("bots.addNoteAction")}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

      {resolvedTab === "capabilities" ? (
        <View style={styles.section}>
          <BotSkillsTriggersPanels
            activeTab="skills"
            theme={theme}
            hostEntry={hostEntry}
            bot={bot}
            actorMemberId={actorMemberId}
            canEdit={canEdit}
            skills={skills}
            evolutionProposals={evolutionProposals}
            configuredSecretKeys={configuredSecretKeys}
            guardrailStatus={guardrailStatus}
            recentRuns={recentRuns}
            onRefreshBrain={onRefreshBrain}
            onOpenEvolutionCenter={onOpenEvolutionCenter}
          />
          {renderMcpSection()}
        </View>
      ) : null}

      {resolvedTab === "runtime" ? (
        <BotSkillsTriggersPanels
          activeTab="triggers"
          theme={theme}
          hostEntry={hostEntry}
          bot={bot}
          actorMemberId={actorMemberId}
          canEdit={canEdit}
          skills={skills}
          evolutionProposals={evolutionProposals}
          configuredSecretKeys={configuredSecretKeys}
          guardrailStatus={guardrailStatus}
          recentRuns={recentRuns}
          onRefreshBrain={onRefreshBrain}
        />
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  container: {
    padding: 12,
    gap: 12,
  },
  noticeBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
  },
  noticeText: {
    fontSize: 12,
  },
  rowCenterGap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 1,
  },
  section: {
    gap: 10,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  sectionSubTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  bytesLabel: {
    fontSize: 11,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chipBtn: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12,
  },
  codeArea: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    minHeight: 220,
    fontSize: 12,
    textAlignVertical: "top",
  },
  codeAreaSmall: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    minHeight: 110,
    fontSize: 12,
    textAlignVertical: "top",
  },
  primaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: "center",
  },
  primaryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  list: {
    gap: 8,
  },
  card: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  docRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  smallDangerBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  mcpActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  mcpCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6,
  },
  mcpCardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  mcpTestResultBox: {
    borderTopWidth: 1,
    paddingTop: 6,
    gap: 2,
  },
  iconBtn: {
    padding: 4,
  },
  proposalPreview: {
    fontSize: 11,
  },
});
