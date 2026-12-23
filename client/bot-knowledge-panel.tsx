import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_BOT_KNOWLEDGE_POLICY,
  type BotDefinition,
  type BotEvolutionProposal,
  type BotKnowledgeDocSummary,
  type BotKnowledgeMode,
  type BotKnowledgeScope,
  type BotMcpServerEntry,
  type BotSkillSummary,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import { AgentTextAssist } from "./agent-text-assist.js";
import {
  BotEvolutionProposalsCard,
  EvolutionProposalItem,
  isEvolutionProposalPromotableToHub,
} from "./bot-evolution-proposals.js";
import { BotHubPromoteModal } from "./bot-hub-promote-modal.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

export interface BotKnowledgePanelProps {
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  canEdit: boolean;
  knowledgeDocs: readonly BotKnowledgeDocSummary[];
  mcpTemplates: readonly BotMcpServerEntry[];
  evolutionProposals: readonly BotEvolutionProposal[];
  skills?: readonly BotSkillSummary[];
  onRefreshBrain(): Promise<void>;
  onResolveEvolution(proposal: BotEvolutionProposal, decision: "accept" | "reject"): Promise<void>;
}

export function BotKnowledgePanel({
  theme,
  hostEntry,
  bot,
  actorMemberId,
  canEdit,
  knowledgeDocs,
  mcpTemplates,
  evolutionProposals,
  skills,
  onRefreshBrain,
  onResolveEvolution,
}: BotKnowledgePanelProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();

  const initialPolicy = bot.knowledgePolicy ?? DEFAULT_BOT_KNOWLEDGE_POLICY;
  const [knowledgeMode, setKnowledgeMode] = useState<BotKnowledgeMode>(initialPolicy.mode);
  const [includeShared, setIncludeShared] = useState<boolean>(initialPolicy.includeHostShared);
  const [docScope, setDocScope] = useState<BotKnowledgeScope>("bot");
  const [docPath, setDocPath] = useState("");
  const [docContent, setDocContent] = useState("");
  const [resetNonce, setResetNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [promoteProposal, setPromoteProposal] = useState<BotEvolutionProposal | null>(null);
  const prevBotIdRef = useRef(bot.id);

  useEffect(() => {
    const policy = bot.knowledgePolicy ?? DEFAULT_BOT_KNOWLEDGE_POLICY;
    setKnowledgeMode(policy.mode);
    setIncludeShared(policy.includeHostShared);
    if (prevBotIdRef.current !== bot.id) {
      prevBotIdRef.current = bot.id;
      setDocScope("bot");
      setDocPath("");
      setDocContent("");
      setPromoteProposal(null);
      setResetNonce((n) => n + 1);
    }
  }, [bot.id, bot.knowledgePolicy]);

  const templatesById = new Map(mcpTemplates.map((tpl) => [tpl.id, tpl]));
  const connectedKnowledgeMcpNames: string[] = [];
  for (const binding of bot.mcpBindings) {
    if (!binding.enabled) continue;
    const base = binding.templateId ? templatesById.get(binding.templateId) : binding.inlineServer;
    if (!base || !base.enabled) continue;
    const effRole = binding.roleOverride ?? base.role;
    if (effRole === "knowledge") {
      connectedKnowledgeMcpNames.push(base.name || base.id);
    }
  }

  const pendingKnowledgeProposals = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "knowledge",
  );
  const showPromotableKnowledge =
    canEdit &&
    Boolean(actorMemberId) &&
    Boolean(hostEntry.promoteHubSkill) &&
    bot.hubBinding?.state !== "detached";
  const promotableKnowledgeProposals = showPromotableKnowledge
    ? evolutionProposals.filter(
        (p) => p.target === "knowledge" && isEvolutionProposalPromotableToHub(p),
      )
    : [];

  const persistKnowledgePolicy = async (nextMode: BotKnowledgeMode, nextIncludeShared: boolean) => {
    if (!canEdit || !actorMemberId || !hostEntry.saveBotBrain) return;
    setBusy(true);
    try {
      await hostEntry.saveBotBrain({
        botId: bot.id,
        actorMemberId,
        knowledgePolicy: {
          ...(bot.knowledgePolicy ?? DEFAULT_BOT_KNOWLEDGE_POLICY),
          mode: nextMode,
          externalMcpIds: bot.knowledgePolicy?.externalMcpIds ?? [],
          includeHostShared: nextIncludeShared,
        },
      });
      toast.show(t("bots.toastBrainSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleLoadKnowledgeDoc = async (doc: BotKnowledgeDocSummary) => {
    if (!hostEntry.readBotKnowledge) {
      setDocScope(doc.scope);
      setDocPath(doc.relPath);
      setDocContent(doc.snippet ?? "");
      return;
    }
    setBusy(true);
    try {
      const res = await hostEntry.readBotKnowledge({
        botId: bot.id,
        scope: doc.scope,
        relPath: doc.relPath,
        actorMemberId: actorMemberId ?? undefined,
      });
      setDocScope(res.scope);
      setDocPath(res.relPath);
      setDocContent(res.content);
      setResetNonce((n) => n + 1);
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSaveKnowledgeDoc = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.saveBotKnowledge) return;
    const trimmedPath = docPath.trim();
    if (!trimmedPath || !docContent.trim()) return;
    setBusy(true);
    try {
      await hostEntry.saveBotKnowledge({
        botId: bot.id,
        scope: docScope,
        relPath: trimmedPath,
        content: docContent,
        actorMemberId,
      });
      toast.show(t("bots.toastKnowledgeSaved"), { variant: "success" });
      setDocPath("");
      setDocContent("");
      setResetNonce((n) => n + 1);
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteKnowledgeDoc = async (doc: BotKnowledgeDocSummary) => {
    if (!canEdit || !actorMemberId || !hostEntry.deleteBotKnowledge) return;
    setBusy(true);
    try {
      await hostEntry.deleteBotKnowledge({
        botId: bot.id,
        scope: doc.scope,
        relPath: doc.relPath,
        actorMemberId,
      });
      toast.show(t("bots.toastKnowledgeDeleted"), { variant: "success" });
      if (docScope === doc.scope && docPath === doc.relPath) {
        setDocPath("");
        setDocContent("");
      }
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.section}>
      <BotEvolutionProposalsCard
        theme={theme}
        proposals={pendingKnowledgeProposals}
        canEdit={canEdit}
        busy={busy}
        onResolve={(proposal, decision) => void onResolveEvolution(proposal, decision)}
      />

      {promotableKnowledgeProposals.length > 0 ? (
        <View
          testID="hub-promotable-knowledge-section"
          style={[
            styles.card,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground }]}>
            {t("bots.hubPromotableSectionTitle", { count: promotableKnowledgeProposals.length })}
          </Text>
          {promotableKnowledgeProposals.map((proposal) => (
            <EvolutionProposalItem
              key={proposal.proposalId}
              theme={theme}
              proposal={proposal}
              canEdit={canEdit}
              busy={busy}
              onPromoteToHub={(item) => {
                const full = promotableKnowledgeProposals.find(
                  (p) => p.proposalId === item.proposalId,
                );
                if (full) setPromoteProposal(full);
              }}
            />
          ))}
        </View>
      ) : null}

      <BotHubPromoteModal
        open={promoteProposal !== null}
        theme={theme}
        hostEntry={hostEntry}
        bot={bot}
        actorMemberId={actorMemberId}
        proposal={promoteProposal}
        skills={skills}
        onClose={() => setPromoteProposal(null)}
      />

      <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
        {t("bots.knowledgePolicyTitle")}
      </Text>

      <View style={styles.chipRow}>
        {(["local", "hub", "hybrid"] as const).map((mode) => {
          const active = knowledgeMode === mode;
          let label = t("bots.knowledgeModeHybrid");
          if (mode === "local") {
            label = t("bots.knowledgeModeLocal");
          } else if (mode === "hub") {
            label = t("bots.knowledgeModeHub");
          }
          return (
            <Pressable
              key={mode}
              accessibilityRole="button"
              disabled={!canEdit || busy}
              onPress={() => {
                setKnowledgeMode(mode);
                void persistKnowledgePolicy(mode, includeShared);
              }}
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
          {t("bots.knowledgeIncludeShared")}
        </Text>
        <Switch
          value={includeShared}
          disabled={!canEdit || busy}
          onValueChange={(nextVal) => {
            setIncludeShared(nextVal);
            void persistKnowledgePolicy(knowledgeMode, nextVal);
          }}
        />
      </View>

      <View
        style={[
          styles.noticeBox,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.inlineHeader}>
          <Icon name="Database" size={13} color={theme.colors.accent} />
          <Text style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}>
            {connectedKnowledgeMcpNames.length > 0
              ? t("bots.knowledgeMcpConnected", { names: connectedKnowledgeMcpNames.join(", ") })
              : t("bots.knowledgeMcpHint")}
          </Text>
        </View>
      </View>

      <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground }]}>
        {t("bots.knowledgeDocsTitle")}
      </Text>

      {knowledgeDocs.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {t("bots.knowledgeDocsEmpty")}
        </Text>
      ) : (
        <View style={styles.list}>
          {knowledgeDocs.map((doc) => (
            <View
              key={`${doc.scope}:${doc.relPath}`}
              style={[
                styles.docRow,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Pressable
                accessibilityRole="button"
                onPress={() => void handleLoadKnowledgeDoc(doc)}
                style={styles.docMainBtn}
              >
                <View style={styles.inlineHeader}>
                  <Icon name="FileText" size={12} color={theme.colors.foregroundMuted} />
                  <Text
                    numberOfLines={1}
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 12,
                      fontWeight: "600",
                      flex: 1,
                    }}
                  >
                    {doc.title}
                  </Text>
                  <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}>
                    {doc.scope === "host"
                      ? t("bots.knowledgeScopeShared")
                      : t("bots.knowledgeScopeBot")}
                  </Text>
                </View>
                <Text
                  numberOfLines={1}
                  style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                >
                  {doc.relPath}
                  {doc.whenToUse ? ` · ${doc.whenToUse}` : ""}
                </Text>
              </Pressable>
              {canEdit ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void handleDeleteKnowledgeDoc(doc)}
                  style={styles.iconBtn}
                >
                  <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                </Pressable>
              ) : null}
            </View>
          ))}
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
            {t("bots.knowledgeFormAddTitle")}
          </Text>
          <View style={styles.chipRow}>
            {(["bot", "host"] as const).map((sc) => {
              const active = docScope === sc;
              return (
                <Pressable
                  key={sc}
                  accessibilityRole="button"
                  onPress={() => setDocScope(sc)}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                    {sc === "host" ? t("bots.knowledgeScopeShared") : t("bots.knowledgeScopeBot")}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <TextInput
            value={docPath}
            onChangeText={setDocPath}
            placeholder={t("bots.knowledgePathPlaceholder")}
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
            fieldKind="bot_knowledge"
            value={docContent}
            onApply={setDocContent}
            onOptimize={hostEntry.optimizeText}
            botId={bot.id}
            actorMemberId={actorMemberId}
            resetKey={resetNonce}
            contextHints={docPath.trim() ? { relPath: docPath.trim() } : undefined}
            disabled={!canEdit}
          />
          <TextInput
            value={docContent}
            onChangeText={setDocContent}
            multiline
            placeholder={t("bots.knowledgeContentPlaceholder")}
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
            disabled={busy || !docPath.trim() || !docContent.trim()}
            onPress={() => void handleSaveKnowledgeDoc()}
            style={[
              styles.primaryBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: busy || !docPath.trim() || !docContent.trim() ? 0.5 : 1,
              },
            ]}
          >
            <Text style={[styles.primaryBtnText, { color: accentFg }]}>
              {t("bots.knowledgeSaveAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 10 },
  sectionTitle: { fontSize: 13, fontWeight: "600" },
  sectionSubTitle: { fontSize: 12, fontWeight: "600" },
  chipRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chipBtn: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  switchRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  noticeBox: { borderWidth: 1, borderRadius: 8, padding: 8 },
  inlineHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  list: { gap: 8 },
  docRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  docMainBtn: { flex: 1, gap: 2 },
  iconBtn: { padding: 4 },
  card: { borderWidth: 1, borderRadius: 8, padding: 10, gap: 6 },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12,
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
  primaryBtnText: { fontSize: 12, fontWeight: "600" },
});
