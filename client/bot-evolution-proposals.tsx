import React, { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  buildDefaultLearningSchedule,
  isLegacyDefaultLearningPrompt,
  refreshLegacyLearningSchedule,
  type BotDefinition,
  type BotEvolutionProposal,
  type BotSchedule,
} from "../shared/contracts.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

export interface BotEvolutionProposalsCardProps {
  theme: PluginTheme;
  proposals: readonly BotEvolutionProposal[];
  canEdit: boolean;
  busy: boolean;
  onResolve: (proposal: BotEvolutionProposal, decision: "accept" | "reject") => void;
}

export function BotEvolutionProposalsCard({
  theme,
  proposals,
  canEdit,
  busy,
  onResolve,
}: BotEvolutionProposalsCardProps) {
  const { t } = useTeamCollabTranslation();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  if (proposals.length === 0) {
    return null;
  }

  return (
    <View
      style={[
        styles.sectionCard,
        { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 },
      ]}
    >
      <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
        {t("bots.evolutionSectionTitle", { count: proposals.length })}
      </Text>
      {proposals.map((proposal) => {
        let targetLabel = t("bots.evolutionTargetSoul");
        switch (proposal.target) {
          case "soul":
            targetLabel = t("bots.evolutionTargetSoul");
            break;
          case "agents":
            targetLabel = t("bots.evolutionTargetAgents");
            break;
          case "user_override":
            targetLabel = t("bots.evolutionTargetUserOverride");
            break;
          case "knowledge":
            targetLabel = t("bots.evolutionTargetKnowledge", {
              path: proposal.targetPath ?? "knowledge/note.md",
            });
            break;
          case "private_skill": {
            const suffix =
              proposal.targetPath && proposal.targetPath !== "SKILL.md"
                ? `${proposal.skillId ?? "skill"}/${proposal.targetPath}`
                : (proposal.skillId ?? "skill");
            targetLabel = t("bots.evolutionTargetSkill", { skillId: suffix });
            break;
          }
          default: {
            const _exhaustive: never = proposal.target;
            void _exhaustive;
          }
        }
        const isLongMarkdown =
          proposal.proposedMarkdown.length > 180 ||
          proposal.proposedMarkdown.split("\n").length > 6;
        const expanded = Boolean(expandedIds[proposal.proposalId]);
        return (
          <View
            key={proposal.proposalId}
            style={[
              styles.itemCard,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <View style={styles.headerRow}>
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12,
                  fontWeight: "600",
                  flex: 1,
                }}
              >
                {proposal.title}
              </Text>
              <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}>
                {targetLabel}
              </Text>
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {proposal.rationale}
            </Text>
            {expanded || !isLongMarkdown ? (
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {proposal.proposedMarkdown}
              </Text>
            ) : (
              <Text numberOfLines={6} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {proposal.proposedMarkdown}
              </Text>
            )}
            {isLongMarkdown ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  setExpandedIds((prev) => ({
                    ...prev,
                    [proposal.proposalId]: !expanded,
                  }))
                }
                style={styles.expandBtn}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "500" }}>
                  {expanded ? t("bots.evolutionCollapseAction") : t("bots.evolutionExpandAction")}
                </Text>
              </Pressable>
            ) : null}
            {canEdit ? (
              <View style={styles.actionsRow}>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => onResolve(proposal, "reject")}
                  style={[styles.rejectBtn, { borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                    {t("bots.evolutionRejectAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => onResolve(proposal, "accept")}
                  style={[
                    styles.acceptBtn,
                    { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                  ]}
                >
                  <Text style={{ color: "#ffffff", fontSize: 11, fontWeight: "600" }}>
                    {t("bots.evolutionAcceptAction")}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

export async function refreshBotPeriodicLearningPrompt(params: {
  bot: Pick<BotDefinition, "id" | "name" | "scope" | "schedules">;
  actorMemberId: string;
  hostEntry: TeamCollabHostEntry;
  locale: string;
}): Promise<boolean> {
  if (!params.hostEntry.updateBot) return false;
  const { schedules, refreshed } = refreshLegacyLearningSchedule(params.bot, params.locale);
  if (!refreshed) return false;
  await params.hostEntry.updateBot({
    botId: params.bot.id,
    actorMemberId: params.actorMemberId,
    schedules,
  });
  return true;
}

export async function enableBotPeriodicLearning(params: {
  bot: Pick<BotDefinition, "id" | "name" | "scope" | "schedules" | "memoryPolicy">;
  actorMemberId: string;
  hostEntry: TeamCollabHostEntry;
  locale: string;
}): Promise<boolean> {
  if (!params.hostEntry.updateBot) return false;
  const existing = params.bot.schedules.find((s) => s.id === BOT_PERIODIC_LEARNING_SCHEDULE_ID);
  const defaultSchedule = buildDefaultLearningSchedule(params.bot, params.locale);
  let nextSchedules: BotSchedule[];
  if (existing) {
    const shouldRefreshPrompt =
      !existing.prompt.trim() || isLegacyDefaultLearningPrompt(existing.prompt);
    const updatedExisting: BotSchedule = {
      ...existing,
      prompt: shouldRefreshPrompt ? defaultSchedule.prompt : existing.prompt,
      enabled: true,
    };
    nextSchedules = params.bot.schedules.map((s) =>
      s.id === BOT_PERIODIC_LEARNING_SCHEDULE_ID ? updatedExisting : s,
    );
  } else {
    nextSchedules = [...params.bot.schedules, defaultSchedule];
  }
  await params.hostEntry.updateBot({
    botId: params.bot.id,
    actorMemberId: params.actorMemberId,
    schedules: nextSchedules,
    ...(params.bot.memoryPolicy.mode !== "mcp" && !params.bot.memoryPolicy.autoExtractMemory
      ? {
          memoryPolicy: {
            ...params.bot.memoryPolicy,
            autoExtractMemory: true,
          },
        }
      : {}),
  });
  return true;
}

const styles = StyleSheet.create({
  sectionCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  itemCard: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 8,
    gap: 6,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  expandBtn: {
    alignSelf: "flex-start",
    paddingVertical: 4,
    paddingHorizontal: 4,
  },
  rejectBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  acceptBtn: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
});
