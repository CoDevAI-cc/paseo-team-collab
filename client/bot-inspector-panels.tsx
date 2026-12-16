import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  buildDefaultLearningSchedule,
  type BotDefinition,
  type BotEvolutionProposal,
  type BotGuardrailStatus,
  type BotMcpBinding,
  type BotMcpRole,
  type BotMcpServerEntry,
  type BotMcpTransport,
  type BotMemoryDocSummary,
  type BotMemoryMode,
  type BotSkillSummary,
  type BotTriggerRunRecord,
  type TeamCollabMcpRegistryTestOutput,
} from "../shared/contracts.js";
import { AgentTextAssist } from "./agent-text-assist.js";
import { BotEvolutionProposalsCard, enableBotPeriodicLearning } from "./bot-evolution-proposals.js";
import { BotSkillsTriggersPanels } from "./bot-skills-triggers-panels.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { messages } from "./messages.js";

export type BotInspectorTab = "soul" | "memory" | "mcp" | "skills" | "triggers";

export interface BotInspectorPanelsProps {
  activeTab: BotInspectorTab;
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  canEdit: boolean;
  soulMarkdown: string;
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
}

export function BotInspectorPanels({
  activeTab,
  theme,
  hostEntry,
  bot,
  actorMemberId,
  canEdit,
  soulMarkdown,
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
}: BotInspectorPanelsProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();

  const [soulDraft, setSoulDraft] = useState(soulMarkdown);
  const [coreDraft, setCoreDraft] = useState(coreMemoryMarkdown);
  const [memoryMode, setMemoryMode] = useState<BotMemoryMode>(bot.memoryPolicy.mode);
  const [autoExtract, setAutoExtract] = useState<boolean>(bot.memoryPolicy.autoExtractMemory);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<Array<{
    relPath: string;
    snippet: string;
    updatedAt: string;
    bytes: number;
  }> | null>(null);
  const [noteFileName, setNoteFileName] = useState("");
  const [noteContent, setNoteContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [brainSaveNonce, setBrainSaveNonce] = useState(0);
  const [noteSaveNonce, setNoteSaveNonce] = useState(0);
  const prevBotIdRef = useRef(bot.id);
  const prevSoulRef = useRef(soulMarkdown);
  const prevCoreRef = useRef(coreMemoryMarkdown);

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
    const botChanged = prevBotIdRef.current !== bot.id;
    if (botChanged) {
      setSoulDraft(soulMarkdown);
      setCoreDraft(coreMemoryMarkdown);
      setMcpRestartHint(false);
      mcpTestSeqRef.current += 1;
      setTestingMcpId(null);
      setMcpTestResults({});
    } else {
      setSoulDraft((curr) => (curr === prevSoulRef.current ? soulMarkdown : curr));
      setCoreDraft((curr) => (curr === prevCoreRef.current ? coreMemoryMarkdown : curr));
    }
    prevBotIdRef.current = bot.id;
    prevSoulRef.current = soulMarkdown;
    prevCoreRef.current = coreMemoryMarkdown;
    setMemoryMode(bot.memoryPolicy.mode);
    setAutoExtract(bot.memoryPolicy.autoExtractMemory);
  }, [
    soulMarkdown,
    coreMemoryMarkdown,
    bot.id,
    bot.memoryPolicy.mode,
    bot.memoryPolicy.autoExtractMemory,
  ]);

  const soulDirty = soulDraft !== soulMarkdown;
  const coreDirty = coreDraft !== coreMemoryMarkdown;
  const canSaveBrain = Boolean(canEdit && actorMemberId && hostEntry.saveBotBrain);

  const persistBrainPatch = async (
    patch: {
      soulMarkdown?: string;
      coreMemoryMarkdown?: string;
      memoryPolicy?: BotDefinition["memoryPolicy"];
      archiveRelPath?: string;
      archiveContent?: string;
    },
    afterCommit?: () => void,
  ) => {
    if (!canEdit || !actorMemberId || !hostEntry.saveBotBrain) {
      return;
    }
    setSaving(true);
    try {
      await hostEntry.saveBotBrain({
        botId: bot.id,
        actorMemberId,
        ...patch,
      });
      afterCommit?.();
      toast.show(t("bots.toastBrainSaved"), { variant: "success" });
      await onRefreshBrain();
    } finally {
      setSaving(false);
    }
  };

  const handleSaveBrain = async (opts?: { includeNote?: boolean }) => {
    try {
      await persistBrainPatch(
        {
          ...(activeTab === "soul" ? { soulMarkdown: soulDraft } : {}),
          ...(activeTab === "memory"
            ? {
                coreMemoryMarkdown: coreDraft,
                memoryPolicy: {
                  ...bot.memoryPolicy,
                  mode: memoryMode,
                  autoExtractMemory: autoExtract,
                },
              }
            : {}),
          ...(opts?.includeNote && noteFileName.trim() && noteContent.trim()
            ? {
                archiveRelPath: noteFileName.trim(),
                archiveContent: noteContent,
              }
            : {}),
        },
        () => {
          if (opts?.includeNote) {
            setNoteFileName("");
            setNoteContent("");
            setNoteSaveNonce((n) => n + 1);
          } else {
            if (activeTab === "soul") {
              prevSoulRef.current = soulDraft;
            } else if (activeTab === "memory") {
              prevCoreRef.current = coreDraft;
            }
            setBrainSaveNonce((n) => n + 1);
          }
        },
      );
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const handleSearchMemory = async (queryText: string) => {
    setSearchQuery(queryText);
    if (!hostEntry.searchBotMemory) return;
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
      setSearchHits(res.hits);
    } catch {
      setSearchHits([]);
    }
  };

  const handleDeleteMemoryDoc = async (relPath: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.deleteBotMemory) return;
    try {
      await hostEntry.deleteBotMemory({
        botId: bot.id,
        actorMemberId,
        relPath,
      });
      await onRefreshBrain();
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

    setSaving(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        mcpBindings: nextBindings,
        memoryPolicy: {
          ...bot.memoryPolicy,
          externalMcpIds: nextExternalMemoryIds,
        },
      });
      setMcpRestartHint(true);
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSaving(false);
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

    setSaving(true);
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
        const externalMemoryChanged =
          nextExternalMemoryIds.length !== bot.memoryPolicy.externalMcpIds.length ||
          nextExternalMemoryIds.some((id, idx) => bot.memoryPolicy.externalMcpIds[idx] !== id);

        if (shouldAutoBind || externalMemoryChanged) {
          await hostEntry.updateBot({
            botId: bot.id,
            actorMemberId,
            mcpBindings: nextBindings,
            memoryPolicy: {
              ...bot.memoryPolicy,
              externalMcpIds: nextExternalMemoryIds,
            },
          });
          if (shouldAutoBind) {
            didBind = true;
          }
        }
      }

      if (didBind) {
        setMcpRestartHint(true);
        toast.show(t("bots.toastMcpSavedAndBound"), { variant: "success" });
      } else if (editingMcpId) {
        if (isAlreadyBound) {
          setMcpRestartHint(true);
        }
        toast.show(t("bots.toastMcpUpdated"), { variant: "success" });
      } else {
        toast.show(t("bots.toastMcpSaved"), { variant: "success" });
      }
      resetMcpForm();
      mcpTestSeqRef.current += 1;
      setTestingMcpId(null);
      setMcpTestResults((prev) => {
        if (!(targetId in prev)) return prev;
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      await onRefreshBrain();
    } catch (error) {
      if (savedTemplate) {
        await onRefreshBrain().catch(() => {});
      }
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveMcpTemplate = async (templateId: string) => {
    if (!hostEntry.removeMcpTemplate) return;
    const wasBound = bot.mcpBindings.some((b) => b.templateId === templateId && b.enabled);
    try {
      await hostEntry.removeMcpTemplate({ templateId });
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
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const handleTestMcpTemplate = async (tpl: BotMcpServerEntry) => {
    if (!canEdit || !hostEntry.testMcpTemplate || testingMcpId) return;
    const botIdAtStart = bot.id;
    const seq = ++mcpTestSeqRef.current;
    setTestingMcpId(tpl.id);
    try {
      const res = await hostEntry.testMcpTemplate({ templateId: tpl.id });
      if (seq !== mcpTestSeqRef.current || prevBotIdRef.current !== botIdAtStart) {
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
      if (seq !== mcpTestSeqRef.current || prevBotIdRef.current !== botIdAtStart) {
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
      if (seq === mcpTestSeqRef.current && prevBotIdRef.current === botIdAtStart) {
        setTestingMcpId(null);
      }
    }
  };

  const handleResolveEvolution = async (
    proposal: BotEvolutionProposal,
    decision: "accept" | "reject",
  ) => {
    if (!canEdit || !actorMemberId || !hostEntry.resolveBotEvolution) return;
    setSaving(true);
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
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSaving(false);
    }
  };

  const learningSchedule =
    bot.schedules.find((s) => s.id === BOT_PERIODIC_LEARNING_SCHEDULE_ID) ?? null;

  const handleApplyAndSaveSoul = (nextText: string) =>
    persistBrainPatch({ soulMarkdown: nextText }, () => {
      prevSoulRef.current = nextText;
      setSoulDraft(nextText);
    });

  const handleApplyAndSaveCore = (nextText: string) =>
    persistBrainPatch(
      {
        coreMemoryMarkdown: nextText,
        memoryPolicy: {
          ...bot.memoryPolicy,
          mode: memoryMode,
          autoExtractMemory: autoExtract,
        },
      },
      () => {
        prevCoreRef.current = nextText;
        setCoreDraft(nextText);
      },
    );

  const handleEnablePeriodicLearning = async () => {
    if (!canEdit || !actorMemberId) return;
    setSaving(true);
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
        await onRefreshBrain();
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleRunPeriodicLearningNow = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.triggerBotRun) return;
    setSaving(true);
    try {
      const prompt = learningSchedule?.prompt ?? buildDefaultLearningSchedule(bot, locale).prompt;
      const res = await hostEntry.triggerBotRun({
        botId: bot.id,
        actorMemberId,
        ...(learningSchedule ? { scheduleId: learningSchedule.id } : { prompt }),
      });
      if (res.ok) {
        toast.show(t("bots.toastRunQueued"), { variant: "success" });
      } else {
        toast.error(res.run.summary);
      }
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSaving(false);
    }
  };

  const pendingSoulProposals = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "soul",
  );

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.container}>
      {!canEdit ? (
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

      {activeTab === "soul" ? (
        <View style={styles.section}>
          <BotEvolutionProposalsCard
            theme={theme}
            proposals={pendingSoulProposals}
            canEdit={canEdit}
            busy={saving}
            onResolve={(proposal, decision) => void handleResolveEvolution(proposal, decision)}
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
              accessibilityRole="button"
              disabled={saving}
              onPress={() => void handleSaveBrain()}
              style={[
                styles.primaryBtn,
                { backgroundColor: theme.colors.accent, opacity: saving ? 0.6 : 1 },
              ]}
            >
              <Text style={styles.primaryBtnText}>
                {saving ? t("bots.savingAction") : t("bots.saveAction")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {activeTab === "memory" ? (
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
                    <Text style={{ color: "#ffffff", fontSize: 11, fontWeight: "600" }}>
                      {t("bots.learningEnableAction")}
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
              accessibilityRole="button"
              disabled={saving}
              onPress={() => void handleSaveBrain()}
              style={[
                styles.primaryBtn,
                { backgroundColor: theme.colors.accent, opacity: saving ? 0.6 : 1 },
              ]}
            >
              <Text style={styles.primaryBtnText}>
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
            {memoryDocs.map((doc) => (
              <View
                key={doc.relPath}
                style={[
                  styles.docRow,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    {doc.relPath}
                  </Text>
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
            ))}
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
                <Text style={styles.primaryBtnText}>{t("bots.addNoteAction")}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

      {activeTab === "mcp" ? (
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
                <Text style={{ color: "#ffffff", fontSize: 11, fontWeight: "600" }}>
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
                          {tpl.transport} ·{" "}
                          {tpl.role === "memory"
                            ? t("bots.mcpRoleMemory")
                            : t("bots.mcpRoleGeneral")}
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
                                {isTestingThis
                                  ? t("bots.mcpTestingAction")
                                  : t("bots.mcpTestAction")}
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
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => void handleToggleMcpTemplate(tpl)}
                            style={[
                              styles.chipBtn,
                              {
                                backgroundColor: isBound
                                  ? theme.colors.accent
                                  : theme.colors.surface0,
                                borderColor: isBound ? theme.colors.accent : theme.colors.border,
                              },
                            ]}
                          >
                            <Text
                              style={{
                                color: isBound ? "#ffffff" : theme.colors.foreground,
                                fontSize: 11,
                              }}
                            >
                              {isBound ? "ON" : "OFF"}
                            </Text>
                          </Pressable>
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
                      <View
                        style={[styles.mcpTestResultBox, { borderTopColor: theme.colors.border }]}
                      >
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
                {(["general", "memory"] as const).map((role) => {
                  const active = newMcpRole === role;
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
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {role === "memory" ? t("bots.mcpRoleMemory") : t("bots.mcpRoleGeneral")}
                      </Text>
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
                              backgroundColor: active
                                ? theme.colors.surface2
                                : theme.colors.surface0,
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
                  <Text style={styles.primaryBtnText}>
                    {editingMcpId ? t("bots.mcpUpdateAction") : t("bots.mcpAddAction")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {activeTab === "skills" || activeTab === "triggers" ? (
        <BotSkillsTriggersPanels
          activeTab={activeTab}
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
    color: "#ffffff",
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
