import React, { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  buildDefaultLearningSchedule,
  computeProposalLineDiff,
  isLegacyDefaultLearningPrompt,
  refreshLegacyLearningSchedule,
  resolveEvolutionRiskTier,
  type BotDefinition,
  type BotEvolutionProposal,
  type BotEvolutionRiskTier,
  type BotSchedule,
} from "../shared/contracts.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

export type EvolutionProposalItemModel = Pick<
  BotEvolutionProposal,
  | "proposalId"
  | "botId"
  | "target"
  | "skillId"
  | "targetPath"
  | "title"
  | "rationale"
  | "proposedMarkdown"
> & {
  status?: BotEvolutionProposal["status"];
  createdAt?: string;
  riskTier?: BotEvolutionRiskTier;
  relPath?: string;
};

export function isEvolutionProposalPromotableToHub(
  proposal: Pick<BotEvolutionProposal, "status" | "target" | "skillId" | "targetPath">,
): boolean {
  if (proposal.status !== "accepted") {
    return false;
  }
  if (proposal.target === "private_skill") {
    return typeof proposal.skillId === "string" && proposal.skillId.trim().length > 0;
  }
  if (proposal.target === "knowledge") {
    if (typeof proposal.targetPath !== "string") {
      return false;
    }
    const normalized = proposal.targetPath
      .replace(/\\/g, "/")
      .trim()
      .replace(/^(?:\/+|\.\/)+/, "");
    if (!normalized || normalized.includes("..") || normalized.includes("\0")) {
      return false;
    }
    const lower = normalized.toLowerCase();
    if (
      lower === "memory.md" ||
      lower === "user.md" ||
      lower.startsWith("memory/") ||
      lower.startsWith("profiles/")
    ) {
      return false;
    }
    return lower.endsWith(".md");
  }
  return false;
}

export function formatProposalDiffLineText(line: {
  kind: "add" | "remove" | "context";
  text: string;
}): string {
  if (line.kind === "add" || line.kind === "remove") {
    return line.text.replace(/^(\s*)(?:[+-]\s+)+/, "$1");
  }
  return line.text;
}

export interface EvolutionProposalItemProps {
  theme: PluginTheme;
  proposal: EvolutionProposalItemModel;
  currentMarkdown?: string;
  canEdit: boolean;
  busy: boolean;
  compactLayout?: boolean;
  showRiskBadge?: boolean;
  requireDiffBeforeAccept?: boolean;
  expandLabelKey?: "bots.evolutionExpandAction" | "bots.evolutionExpandDiffAction";
  onResolve?: (proposal: EvolutionProposalItemModel, decision: "accept" | "reject") => void;
  onPromoteToHub?: (proposal: EvolutionProposalItemModel) => void;
}

export function EvolutionProposalItem({
  theme,
  proposal,
  currentMarkdown,
  canEdit,
  busy,
  compactLayout = false,
  showRiskBadge = false,
  requireDiffBeforeAccept = false,
  expandLabelKey = "bots.evolutionExpandAction",
  onResolve,
  onPromoteToHub,
}: EvolutionProposalItemProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const [expanded, setExpanded] = useState(false);
  const [hasExpandedDiff, setHasExpandedDiff] = useState(false);
  const [cardWidth, setCardWidth] = useState<number | null>(null);
  const isNarrowCard = Boolean(compactLayout) || (cardWidth !== null && cardWidth < 460);
  const monoFont = Platform.select({
    ios: "Menlo",
    android: "monospace",
    default: "ui-monospace, SFMono-Regular, Menlo, monospace",
  });

  useEffect(() => {
    setExpanded(false);
    setHasExpandedDiff(false);
  }, [proposal.proposalId, proposal.proposedMarkdown]);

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

  const riskTier = proposal.riskTier ?? resolveEvolutionRiskTier(proposal.target);
  let riskLabel = t("bots.learningRiskHigh");
  let riskColor = theme.colors.statusDanger;
  if (riskTier === "low") {
    riskLabel = t("bots.learningRiskLow");
    riskColor = theme.colors.accent;
  } else if (riskTier === "medium") {
    riskLabel = t("bots.learningRiskMedium");
    riskColor = theme.colors.statusWarning;
  }

  const hasCurrentMarkdown = currentMarkdown !== undefined;
  const isLongMarkdown =
    proposal.proposedMarkdown.length > 180 || proposal.proposedMarkdown.split("\n").length > 6;
  const showExpandButton = hasCurrentMarkdown || isLongMarkdown || requireDiffBeforeAccept;

  const diffLines = useMemo(() => {
    if (!expanded || !hasCurrentMarkdown) {
      return [];
    }
    return computeProposalLineDiff(currentMarkdown, proposal.proposedMarkdown);
  }, [expanded, hasCurrentMarkdown, currentMarkdown, proposal.proposedMarkdown]);

  const isPending = proposal.status === undefined || proposal.status === "pending";
  const showPromoteButton =
    canEdit &&
    Boolean(onPromoteToHub) &&
    proposal.status === "accepted" &&
    isEvolutionProposalPromotableToHub({
      status: proposal.status,
      target: proposal.target,
      skillId: proposal.skillId,
      targetPath: proposal.targetPath,
    });
  const isDiffGateLocked = requireDiffBeforeAccept && !hasExpandedDiff;
  const acceptDisabled = busy || isDiffGateLocked;

  const handleToggleExpand = () => {
    setExpanded((prev) => {
      const next = !prev;
      if (next) {
        setHasExpandedDiff(true);
      }
      return next;
    });
  };

  const handleCardLayout = (ev: LayoutChangeEvent) => {
    const nextWidth = ev.nativeEvent.layout.width;
    if (Number.isFinite(nextWidth) && nextWidth > 0) {
      setCardWidth(nextWidth);
    }
  };

  let bodyContent: React.ReactNode;
  if (hasCurrentMarkdown) {
    if (expanded) {
      bodyContent = (
        <View
          testID={`evolution-diff-body-${proposal.proposalId}`}
          style={[
            styles.diffBox,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          {currentMarkdown.length === 0 ? (
            <Text style={[styles.diffHint, { color: theme.colors.foregroundMuted }]}>
              {t("bots.learningNewFileHint")}
            </Text>
          ) : null}
          {diffLines.map((line, idx) => {
            if (line.kind === "ellipsis") {
              return (
                <Text
                  key={`el-${idx}`}
                  style={[styles.diffEllipsis, { color: theme.colors.foregroundMuted }]}
                >
                  {t("bots.learningDiffHiddenLines", { count: line.hiddenCount })}
                </Text>
              );
            }
            let prefix = " ";
            let gutterColor = theme.colors.foregroundMuted;
            let contentColor = theme.colors.foregroundMuted;
            let bg: string | undefined;
            if (line.kind === "add") {
              prefix = "+";
              gutterColor = theme.colors.statusSuccess;
              contentColor = theme.colors.foreground;
              bg = withColorAlpha(theme.colors.statusSuccess, 0.08);
            } else if (line.kind === "remove") {
              prefix = "-";
              gutterColor = theme.colors.statusDanger;
              contentColor = theme.colors.foreground;
              bg = withColorAlpha(theme.colors.statusDanger, 0.08);
            }
            return (
              <View
                key={`${line.kind}-${idx}`}
                testID={`evolution-diff-line-${proposal.proposalId}-${idx}`}
                style={[styles.diffLineRow, bg ? { backgroundColor: bg } : null]}
              >
                <Text
                  testID={`evolution-diff-gutter-${proposal.proposalId}-${idx}`}
                  style={[styles.diffGutter, { color: gutterColor, fontFamily: monoFont }]}
                >
                  {prefix}
                </Text>
                <Text
                  selectable
                  testID={`evolution-diff-text-${proposal.proposalId}-${idx}`}
                  style={[styles.diffContent, { color: contentColor, fontFamily: monoFont }]}
                >
                  {formatProposalDiffLineText(line)}
                </Text>
              </View>
            );
          })}
        </View>
      );
    } else {
      bodyContent = (
        <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {currentMarkdown.length === 0
            ? t("bots.learningDiffCurrentEmpty")
            : proposal.proposedMarkdown}
        </Text>
      );
    }
  } else if (expanded || !isLongMarkdown) {
    bodyContent = (
      <Text
        testID={expanded ? `evolution-diff-body-${proposal.proposalId}` : undefined}
        selectable
        style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
      >
        {proposal.proposedMarkdown}
      </Text>
    );
  } else {
    bodyContent = (
      <Text numberOfLines={6} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {proposal.proposedMarkdown}
      </Text>
    );
  }

  const acceptButtonBg = isDiffGateLocked ? theme.colors.surface2 : theme.colors.accent;
  const acceptButtonBorder = isDiffGateLocked ? theme.colors.border : theme.colors.accent;
  const acceptButtonTextColor = isDiffGateLocked ? theme.colors.foregroundMuted : accentFg;
  let acceptButtonOpacity = 1;
  if (busy) {
    acceptButtonOpacity = isDiffGateLocked ? 0.5 : 0.45;
  }

  return (
    <View
      testID={`evolution-item-${proposal.proposalId}`}
      onLayout={handleCardLayout}
      style={[
        styles.itemCard,
        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
      ]}
    >
      <View
        testID={`evolution-header-${proposal.proposalId}`}
        style={isNarrowCard ? styles.headerStacked : styles.headerRow}
      >
        <Text
          testID={`evolution-title-${proposal.proposalId}`}
          numberOfLines={2}
          style={[
            styles.proposalTitle,
            { color: theme.colors.foreground },
            isNarrowCard ? styles.proposalTitleStacked : styles.proposalTitleWide,
          ]}
        >
          {proposal.title}
        </Text>
        <View
          testID={`evolution-meta-row-${proposal.proposalId}`}
          style={isNarrowCard ? styles.badgesRowWrap : styles.badgesRow}
        >
          {showRiskBadge ? (
            <View
              testID={`evolution-risk-${proposal.proposalId}`}
              style={[styles.riskBadge, { borderColor: riskColor }]}
            >
              <Text style={{ color: riskColor, fontSize: 10, fontWeight: "600" }}>{riskLabel}</Text>
            </View>
          ) : null}
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600", flexShrink: 1 }}
          >
            {targetLabel}
          </Text>
        </View>
      </View>

      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {proposal.rationale}
      </Text>

      {bodyContent}

      {showExpandButton ? (
        <Pressable
          testID={`evolution-diff-toggle-${proposal.proposalId}`}
          accessibilityRole="button"
          onPress={handleToggleExpand}
          style={styles.expandBtn}
        >
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={12}
            color={theme.colors.accent}
          />
          <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "500" }}>
            {expanded ? t("bots.evolutionCollapseAction") : t(expandLabelKey)}
          </Text>
        </Pressable>
      ) : null}

      {canEdit && ((isPending && onResolve) || showPromoteButton) ? (
        <View style={styles.actionsWrap}>
          <View style={styles.actionsRow}>
            {isPending && onResolve ? (
              <>
                <Pressable
                  testID={`evolution-reject-${proposal.proposalId}`}
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => {
                    if (busy) return;
                    onResolve(proposal, "reject");
                  }}
                  style={[styles.rejectBtn, { borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                    {t("bots.evolutionRejectAction")}
                  </Text>
                </Pressable>
                <Pressable
                  testID={`evolution-accept-${proposal.proposalId}`}
                  accessibilityRole="button"
                  disabled={acceptDisabled}
                  accessibilityState={{ disabled: acceptDisabled }}
                  onPress={() => {
                    if (acceptDisabled) return;
                    onResolve(proposal, "accept");
                  }}
                  style={[
                    styles.acceptBtn,
                    {
                      backgroundColor: acceptButtonBg,
                      borderColor: acceptButtonBorder,
                      opacity: acceptButtonOpacity,
                    },
                  ]}
                >
                  <Text style={{ color: acceptButtonTextColor, fontSize: 11, fontWeight: "600" }}>
                    {t("bots.evolutionAcceptAction")}
                  </Text>
                </Pressable>
              </>
            ) : null}
            {showPromoteButton && onPromoteToHub ? (
              <Pressable
                testID={`evolution-promote-${proposal.proposalId}`}
                accessibilityRole="button"
                disabled={busy}
                onPress={() => {
                  if (busy) return;
                  onPromoteToHub(proposal);
                }}
                style={[
                  styles.promoteBtn,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.surface1,
                    opacity: busy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="GitPullRequest" size={12} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                  {t("bots.hubPromoteAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {isPending && onResolve && requireDiffBeforeAccept && !hasExpandedDiff ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
              {t("bots.learningExpandDiffRequiredHint")}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export interface BotEvolutionProposalsCardProps {
  theme: PluginTheme;
  proposals: readonly BotEvolutionProposal[];
  canEdit: boolean;
  busy: boolean;
  getCurrentMarkdown?: (proposal: BotEvolutionProposal) => string | undefined;
  onResolve: (proposal: BotEvolutionProposal, decision: "accept" | "reject") => void;
  onOpenEvolutionCenter?: () => void;
}

export function BotEvolutionProposalsCard({
  theme,
  proposals,
  canEdit,
  busy,
  getCurrentMarkdown,
  onResolve,
  onOpenEvolutionCenter,
}: BotEvolutionProposalsCardProps) {
  const { t } = useTeamCollabTranslation();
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
      <View style={styles.sectionHeaderRow}>
        <Text style={[styles.sectionTitle, { color: theme.colors.foreground, flex: 1 }]}>
          {t("bots.evolutionSectionTitle", { count: proposals.length })}
        </Text>
        {onOpenEvolutionCenter ? (
          <Pressable
            testID="bot-inspector-open-learning-btn"
            accessibilityRole="button"
            hitSlop={4}
            onPress={onOpenEvolutionCenter}
            style={styles.openCenterLink}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
              {t("bots.openInEvolutionCenterAction")}
            </Text>
            <Icon name="ArrowUpRight" size={11} color={theme.colors.accent} />
          </Pressable>
        ) : null}
      </View>
      {proposals.map((proposal) => (
        <EvolutionProposalItem
          key={proposal.proposalId}
          theme={theme}
          proposal={proposal}
          currentMarkdown={getCurrentMarkdown?.(proposal)}
          canEdit={canEdit}
          busy={busy}
          onResolve={(_item, decision) => onResolve(proposal, decision)}
        />
      ))}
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
  sectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  openCenterLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    flexShrink: 0,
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
  headerStacked: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 4,
  },
  proposalTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  proposalTitleWide: {
    flex: 1,
    minWidth: 0,
  },
  proposalTitleStacked: {
    width: "100%",
  },
  badgesRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  badgesRowWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  riskBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  diffBox: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 6,
    gap: 2,
  },
  diffHint: {
    fontSize: 10,
    fontStyle: "italic",
    marginBottom: 2,
  },
  diffEllipsis: {
    fontSize: 10,
    paddingVertical: 2,
  },
  diffLineRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 3,
  },
  diffGutter: {
    width: 14,
    flexShrink: 0,
    fontSize: 11,
    fontWeight: "600",
    textAlign: "center",
  },
  diffContent: {
    flex: 1,
    fontSize: 11,
  },
  actionsWrap: {
    gap: 4,
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  expandBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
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
  promoteBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
});
