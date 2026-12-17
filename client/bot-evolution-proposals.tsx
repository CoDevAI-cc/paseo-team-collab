import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import {
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  buildDefaultLearningSchedule,
  type BotDefinition,
  type BotEvolutionProposal,
} from "../shared/contracts.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { messages } from "./messages.js";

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
  const { t } = useTranslation(messages);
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
        if (proposal.target === "agents") {
          targetLabel = t("bots.evolutionTargetAgents");
        } else if (proposal.target === "knowledge") {
          targetLabel = t("bots.evolutionTargetKnowledge", {
            path: proposal.targetPath ?? "knowledge/note.md",
          });
        } else if (proposal.target === "private_skill") {
          const suffix =
            proposal.targetPath && proposal.targetPath !== "SKILL.md"
              ? `${proposal.skillId ?? "skill"}/${proposal.targetPath}`
              : (proposal.skillId ?? "skill");
          targetLabel = t("bots.evolutionTargetSkill", { skillId: suffix });
        }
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
                style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600", flex: 1 }}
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
            <Text numberOfLines={6} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {proposal.proposedMarkdown}
            </Text>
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

export async function enableBotPeriodicLearning(params: {
  bot: Pick<BotDefinition, "id" | "name" | "scope" | "schedules" | "memoryPolicy">;
  actorMemberId: string;
  hostEntry: TeamCollabHostEntry;
  locale: string;
}): Promise<boolean> {
  if (!params.hostEntry.updateBot) return false;
  const nextSchedule = buildDefaultLearningSchedule(params.bot, params.locale);
  await params.hostEntry.updateBot({
    botId: params.bot.id,
    actorMemberId: params.actorMemberId,
    schedules: [
      ...params.bot.schedules.filter((s) => s.id !== BOT_PERIODIC_LEARNING_SCHEDULE_ID),
      nextSchedule,
    ],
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
