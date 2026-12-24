import React, { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  computeProposalLineDiff,
  type BotEvolutionConflictDetail,
  type BotEvolutionHistoryStatus,
} from "../shared/contracts.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import {
  EvolutionDiffLinesView,
  formatShortTimestamp,
  resolveEvolutionRiskColor,
  resolveEvolutionTargetLabel,
} from "./bot-evolution-detail-pane.js";
import type { HostBotEvolutionHistoryItem } from "./bot-evolution-hooks.js";
import { useTeamCollabTranslation } from "./messages.js";

export type EvolutionHistoryDetailTab = "proposal" | "snapshot";

export interface BotEvolutionHistoryDetailPaneProps {
  theme: PluginTheme;
  item: HostBotEvolutionHistoryItem;
  canMutate: boolean;
  busy: boolean;
  showHostTag: boolean;
  conflictDetail: BotEvolutionConflictDetail | null;
  onRequestRollback: (item: HostBotEvolutionHistoryItem) => void;
  onOpenBotWorkbench: (item: HostBotEvolutionHistoryItem) => void;
  onOpenSourceThread: (item: HostBotEvolutionHistoryItem) => void;
  onOpenSourceTask: (item: HostBotEvolutionHistoryItem) => void;
}

export function resolveEvolutionHistoryStatusMeta(
  status: BotEvolutionHistoryStatus,
  theme: PluginTheme,
  t: ReturnType<typeof useTeamCollabTranslation>["t"],
): { label: string; color: string } {
  switch (status) {
    case "accepted":
      return { label: t("bots.learningHistoryStatusAccepted"), color: theme.colors.statusSuccess };
    case "rejected":
      return { label: t("bots.learningHistoryStatusRejected"), color: theme.colors.statusDanger };
    case "superseded":
      return {
        label: t("bots.learningHistoryStatusSuperseded"),
        color: theme.colors.foregroundMuted,
      };
    case "rolled_back":
      return {
        label: t("bots.learningHistoryStatusRolledBack"),
        color: theme.colors.statusWarning,
      };
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

export function BotEvolutionHistoryDetailPane({
  theme,
  item,
  canMutate,
  busy,
  showHostTag,
  conflictDetail,
  onRequestRollback,
  onOpenBotWorkbench,
  onOpenSourceThread,
  onOpenSourceTask,
}: BotEvolutionHistoryDetailPaneProps) {
  const { t } = useTeamCollabTranslation();
  const [detailTab, setDetailTab] = useState<EvolutionHistoryDetailTab>("proposal");
  useEffect(() => {
    setDetailTab("proposal");
  }, [item.proposalId]);
  const warningFg = pickReadableForeground(theme.colors.statusWarning);
  const webNoOutlineStyle: ViewStyle | undefined =
    Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
  const monoFont = Platform.select({
    ios: "Menlo",
    android: "monospace",
    default: "ui-monospace, SFMono-Regular, Menlo, monospace",
  });

  const riskColor = resolveEvolutionRiskColor(item.riskTier, theme);
  const statusMeta = resolveEvolutionHistoryStatusMeta(item.status, theme, t);

  let riskLabel = t("bots.learningRiskHigh");
  if (item.riskTier === "low") {
    riskLabel = t("bots.learningRiskLow");
  } else if (item.riskTier === "medium") {
    riskLabel = t("bots.learningRiskMedium");
  }

  const targetLabel = resolveEvolutionTargetLabel(
    item.target,
    item.relPath,
    item.skillId,
    item.targetPath,
    t,
  );

  const conflictDiffLines = useMemo(() => {
    if (!conflictDetail) return [];
    return computeProposalLineDiff(item.proposedMarkdown, conflictDetail.currentMarkdown);
  }, [conflictDetail, item.proposedMarkdown]);

  const createdNewDiffLines = useMemo(() => {
    if (item.preApplyExisted !== false) return [];
    return computeProposalLineDiff("", item.proposedMarkdown);
  }, [item.preApplyExisted, item.proposedMarkdown]);

  const hasSourceTrace = Boolean(item.sourceThreadId || item.sourceTaskId || item.sourceAgentId);
  const showRollbackAction =
    item.status === "accepted" && item.hasRollbackSnapshot && item.canRollback && canMutate;

  const decidedAtLabel = item.decidedAt
    ? formatShortTimestamp(item.decidedAt)
    : formatShortTimestamp(item.createdAt);

  return (
    <View testID={`bot-learning-history-detail-${item.proposalId}`} style={styles.root}>
      {/* De-framed Header */}
      <View
        style={[
          styles.headerCard,
          {
            backgroundColor: theme.colors.surface1,
            borderLeftWidth: 3,
            borderLeftColor: riskColor,
          },
        ]}
      >
        <View style={styles.headerTopRow}>
          <Text
            testID="bot-learning-history-detail-title"
            style={[styles.title, { color: theme.colors.foreground }]}
          >
            {item.title}
          </Text>
          <Pressable
            testID="bot-learning-history-open-bot-btn"
            accessibilityRole="button"
            onPress={() => onOpenBotWorkbench(item)}
            style={[styles.linkChip, webNoOutlineStyle, { backgroundColor: theme.colors.surface0 }]}
          >
            <Icon name="Bot" size={12} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}>
              {item.botName}
            </Text>
            <Icon name="ArrowUpRight" size={11} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        <View style={styles.metaRow}>
          <View
            testID="bot-learning-history-detail-status"
            style={[styles.pill, { backgroundColor: withColorAlpha(statusMeta.color, 0.14) }]}
          >
            <Text style={{ color: statusMeta.color, fontSize: 10, fontWeight: "600" }}>
              {statusMeta.label}
            </Text>
          </View>
          <View style={[styles.pill, { backgroundColor: withColorAlpha(riskColor, 0.14) }]}>
            <Text style={{ color: riskColor, fontSize: 10, fontWeight: "600" }}>{riskLabel}</Text>
          </View>
          <Text
            selectable
            style={[styles.relPathText, { color: theme.colors.accent, fontFamily: monoFont }]}
          >
            {item.relPath}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{targetLabel}</Text>
          {showHostTag ? (
            <View style={[styles.hostTag, { backgroundColor: theme.colors.surface0 }]}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                {item.hostId}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={styles.auditMetaRow}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.learningHistoryDecidedByMeta", {
              member: item.decidedByMemberId ?? "—",
              time: decidedAtLabel,
            })}
          </Text>
          {item.status === "rolled_back" && item.rolledBackAt ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "500" }}>
              {t("bots.learningHistoryRolledBackByMeta", {
                member: item.rolledBackByMemberId ?? "—",
                time: formatShortTimestamp(item.rolledBackAt),
              })}
            </Text>
          ) : null}
        </View>

        <Text style={[styles.rationaleText, { color: theme.colors.foregroundMuted }]}>
          {item.rationale}
        </Text>

        {item.decisionNote ? (
          <View
            testID="bot-learning-history-decision-note"
            style={[
              styles.noteCard,
              {
                backgroundColor: theme.colors.surface0,
                borderLeftWidth: 2,
                borderLeftColor:
                  item.status === "rejected" ? theme.colors.statusDanger : theme.colors.border,
              },
            ]}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
              {item.status === "rejected"
                ? t("bots.learningHistoryRejectionReasonLabel")
                : t("bots.learningHistoryDecisionNoteLabel")}
            </Text>
            <Text
              selectable
              style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 17 }}
            >
              {item.decisionNote}
            </Text>
          </View>
        ) : null}

        {hasSourceTrace ? (
          <View testID="bot-learning-history-source-links" style={styles.sourceRow}>
            {item.sourceThreadId ? (
              <Pressable
                testID="bot-learning-history-source-thread-btn"
                accessibilityRole="button"
                onPress={() => onOpenSourceThread(item)}
                style={[
                  styles.sourceChip,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Icon name="MessageSquare" size={11} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                  {t("bots.learningSourceThreadLink", { id: item.sourceThreadId })}
                </Text>
                <Icon name="ArrowUpRight" size={10} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
            {item.sourceTaskId ? (
              <Pressable
                testID="bot-learning-history-source-task-btn"
                accessibilityRole="button"
                onPress={() => onOpenSourceTask(item)}
                style={[
                  styles.sourceChip,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Icon name="ListChecks" size={11} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                  {t("bots.learningSourceTaskLink", { id: item.sourceTaskId })}
                </Text>
                <Icon name="ArrowUpRight" size={10} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
            {item.sourceAgentId ? (
              <View style={[styles.sourceChip, { backgroundColor: theme.colors.surface0 }]}>
                <Icon name="Terminal" size={11} color={theme.colors.foregroundMuted} />
                <Text
                  selectable
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 10,
                    fontFamily: monoFont,
                  }}
                >
                  {item.sourceAgentId}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Rollback / Snapshot Status Banner */}
      {item.status === "rolled_back" ? (
        <View
          testID="bot-learning-history-rolledback-banner"
          style={[
            styles.noticeBanner,
            {
              backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.1),
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusWarning,
            },
          ]}
        >
          <View style={styles.noticeTitleRow}>
            <Icon name="RotateCcw" size={13} color={theme.colors.statusWarning} />
            <Text style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}>
              {t("bots.learningHistoryRolledBackNotice", {
                member: item.rolledBackByMemberId ?? "—",
                time: item.rolledBackAt ? formatShortTimestamp(item.rolledBackAt) : "—",
              })}
            </Text>
          </View>
        </View>
      ) : null}

      {item.status === "accepted" && !item.hasRollbackSnapshot ? (
        <View
          testID="bot-learning-history-no-snapshot-banner"
          style={[
            styles.noticeBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.foregroundMuted,
            },
          ]}
        >
          <View style={styles.noticeTitleRow}>
            <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }}>
              {t("bots.learningHistoryNoSnapshotNotice")}
            </Text>
          </View>
        </View>
      ) : null}

      {item.status === "accepted" && item.hasRollbackSnapshot && !conflictDetail ? (
        <View
          testID="bot-learning-history-snapshot-banner"
          style={[
            styles.noticeBanner,
            {
              backgroundColor: withColorAlpha(theme.colors.statusSuccess, 0.08),
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusSuccess,
            },
          ]}
        >
          <View style={styles.noticeTitleRow}>
            <Icon name="ShieldCheck" size={13} color={theme.colors.statusSuccess} />
            <Text style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}>
              {item.preApplyExisted === false
                ? t("bots.learningHistorySnapshotCreatedFileHint", { path: item.relPath })
                : t("bots.learningHistorySnapshotRestoreFileHint", { path: item.relPath })}
            </Text>
          </View>
          {item.appliedContentSha256 ? (
            <Text
              selectable
              style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontFamily: monoFont }}
            >
              applied sha256: {item.appliedContentSha256.slice(0, 12)}
            </Text>
          ) : null}
        </View>
      ) : null}

      {/* Rollback CAS Conflict Degradation Banner */}
      {conflictDetail ? (
        <View
          testID="bot-learning-history-conflict-banner"
          style={[
            styles.noticeBanner,
            {
              backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.1),
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusDanger,
            },
          ]}
        >
          <View style={styles.noticeTitleRow}>
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
            <Text style={[styles.noticeTitle, { color: theme.colors.statusDanger }]}>
              {t("bots.learningRollbackConflictTitle")}
            </Text>
          </View>
          <Text style={[styles.noticeBody, { color: theme.colors.foreground }]}>
            {conflictDetail.currentExisted
              ? t("bots.learningRollbackConflictModifiedDesc", { path: conflictDetail.relPath })
              : t("bots.learningRollbackConflictDeletedDesc", { path: conflictDetail.relPath })}
          </Text>
          <View style={styles.shaGrid}>
            <Text
              selectable
              style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontFamily: monoFont }}
            >
              reason: {conflictDetail.reason}
            </Text>
            {conflictDetail.appliedContentSha256 ? (
              <Text
                selectable
                style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontFamily: monoFont }}
              >
                applied sha256: {conflictDetail.appliedContentSha256.slice(0, 12)}
              </Text>
            ) : null}
            <Text
              selectable
              style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontFamily: monoFont }}
            >
              disk:{" "}
              {conflictDetail.currentExisted
                ? `exists (sha256: ${conflictDetail.currentSha256.slice(0, 12)})`
                : t("bots.learningRollbackDiskMissing")}
            </Text>
          </View>
          <Text style={[styles.noticeBody, { color: theme.colors.foregroundMuted }]}>
            {t("bots.learningRollbackConflictGuidance")}
          </Text>
          {conflictDiffLines.length > 0 ? (
            <View style={styles.conflictPreviewWrap}>
              <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
                {t("bots.learningRollbackConflictDiffHeading")}
              </Text>
              <EvolutionDiffLinesView
                theme={theme}
                testIdPrefix="bot-learning-rollback-conflict-diff"
                proposalId={item.proposalId}
                diffLines={conflictDiffLines}
                monoFont={monoFont}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Content Mode Tabs: Proposal Content vs Snapshot / Baseline */}
      <View style={[styles.modeBar, { borderBottomColor: theme.colors.border }]}>
        <View style={styles.modeTabsLeft}>
          <Pressable
            testID="bot-learning-history-mode-proposal"
            accessibilityRole="button"
            accessibilityState={{ selected: detailTab === "proposal" }}
            onPress={() => setDetailTab("proposal")}
            style={[
              styles.modeTab,
              webNoOutlineStyle,
              {
                backgroundColor:
                  detailTab === "proposal" ? theme.colors.surface2 : theme.colors.surface1,
              },
            ]}
          >
            <Icon
              name="FileText"
              size={12}
              color={detailTab === "proposal" ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text
              style={{
                fontSize: 11,
                fontWeight: detailTab === "proposal" ? "600" : "400",
                color:
                  detailTab === "proposal" ? theme.colors.foreground : theme.colors.foregroundMuted,
              }}
            >
              {t("bots.learningHistoryModeProposal")}
            </Text>
          </Pressable>
          <Pressable
            testID="bot-learning-history-mode-snapshot"
            accessibilityRole="button"
            accessibilityState={{ selected: detailTab === "snapshot" }}
            onPress={() => setDetailTab("snapshot")}
            style={[
              styles.modeTab,
              webNoOutlineStyle,
              {
                backgroundColor:
                  detailTab === "snapshot" ? theme.colors.surface2 : theme.colors.surface1,
              },
            ]}
          >
            <Icon
              name="FileCode"
              size={12}
              color={detailTab === "snapshot" ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text
              style={{
                fontSize: 11,
                fontWeight: detailTab === "snapshot" ? "600" : "400",
                color:
                  detailTab === "snapshot" ? theme.colors.foreground : theme.colors.foregroundMuted,
              }}
            >
              {t("bots.learningHistoryModeSnapshot")}
            </Text>
          </Pressable>
        </View>
      </View>

      {detailTab === "proposal" ? (
        <View
          testID="bot-learning-history-proposed-content"
          style={[
            styles.codeCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text
            selectable
            style={[styles.codeText, { color: theme.colors.foreground, fontFamily: monoFont }]}
          >
            {item.proposedMarkdown}
          </Text>
        </View>
      ) : (
        <View testID="bot-learning-history-snapshot-panel" style={styles.snapshotPanel}>
          <View
            style={[
              styles.snapshotMetaCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
              {t("bots.learningHistorySnapshotMetaHeading")}
            </Text>
            <Text
              selectable
              style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: monoFont }}
            >
              baseExisted: {item.baseExisted === null ? "unverified" : String(item.baseExisted)} ·
              baseSha: {item.baseContentSha256 ? item.baseContentSha256.slice(0, 12) : "—"}
            </Text>
            <Text
              selectable
              style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: monoFont }}
            >
              preApplyExisted:{" "}
              {item.preApplyExisted === null ? "none" : String(item.preApplyExisted)} · appliedSha:{" "}
              {item.appliedContentSha256 ? item.appliedContentSha256.slice(0, 12) : "—"}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {item.hasRollbackSnapshot
                ? t("bots.learningHistorySnapshotAvailableYes")
                : t("bots.learningHistorySnapshotAvailableNo")}
            </Text>
          </View>

          {conflictDetail ? (
            <View
              testID="bot-learning-history-disk-preview"
              style={[
                styles.codeCard,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text
                style={{
                  color: theme.colors.statusDanger,
                  fontSize: 11,
                  fontWeight: "600",
                  marginBottom: 4,
                }}
              >
                {t("bots.learningLatestBaselineHeading")}
              </Text>
              <Text
                selectable
                style={[styles.codeText, { color: theme.colors.foreground, fontFamily: monoFont }]}
              >
                {conflictDetail.currentExisted
                  ? conflictDetail.currentMarkdown
                  : t("bots.learningRollbackDiskMissing")}
              </Text>
            </View>
          ) : null}
          {!conflictDetail && createdNewDiffLines.length > 0 ? (
            <EvolutionDiffLinesView
              theme={theme}
              testIdPrefix="bot-learning-history-newfile-diff"
              proposalId={item.proposalId}
              diffLines={createdNewDiffLines}
              emptyCurrentHint={t("bots.learningHistoryCreatedNewFileDiffHint")}
              monoFont={monoFont}
            />
          ) : null}
        </View>
      )}

      {/* Action Footer */}
      {item.status === "accepted" && item.hasRollbackSnapshot && showRollbackAction ? (
        <View style={[styles.actionFooter, { borderTopColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }}>
            {item.preApplyExisted === false
              ? t("bots.learningRollbackDeleteSummary")
              : t("bots.learningRollbackRestoreSummary")}
          </Text>
          <Pressable
            testID="bot-learning-rollback-btn"
            accessibilityRole="button"
            disabled={busy}
            onPress={() => onRequestRollback(item)}
            style={[
              styles.rollbackBtn,
              webNoOutlineStyle,
              {
                backgroundColor: theme.colors.statusWarning,
                opacity: busy ? 0.55 : 1,
              },
            ]}
          >
            <Icon name="RotateCcw" size={13} color={warningFg} />
            <Text style={{ color: warningFg, fontSize: 12, fontWeight: "600" }}>
              {t("bots.learningRollbackAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {item.status === "accepted" && item.hasRollbackSnapshot && !showRollbackAction ? (
        <View style={[styles.readOnlyFooter, { backgroundColor: theme.colors.surface1 }]}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.readOnlyNotice")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 12,
  },
  headerCard: {
    borderRadius: 6,
    padding: 12,
    gap: 8,
  },
  headerTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  title: {
    fontSize: 15,
    fontWeight: "700",
    flex: 1,
    minWidth: 0,
  },
  linkChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    flexShrink: 0,
  },
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  pill: {
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  relPathText: {
    fontSize: 11,
    fontWeight: "600",
  },
  hostTag: {
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  auditMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 10,
  },
  rationaleText: {
    fontSize: 12,
    lineHeight: 17,
  },
  noteCard: {
    borderRadius: 5,
    paddingHorizontal: 9,
    paddingVertical: 7,
    gap: 3,
  },
  sourceRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingTop: 2,
  },
  sourceChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  noticeBanner: {
    borderRadius: 6,
    padding: 10,
    gap: 6,
  },
  noticeTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  noticeTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  noticeBody: {
    fontSize: 11,
    lineHeight: 16,
  },
  shaGrid: {
    gap: 2,
  },
  conflictPreviewWrap: {
    gap: 5,
    paddingTop: 4,
  },
  modeBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modeTabsLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  modeTab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  codeCard: {
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
  },
  codeText: {
    fontSize: 12,
    lineHeight: 17,
  },
  snapshotPanel: {
    gap: 10,
  },
  snapshotMetaCard: {
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 4,
  },
  actionFooter: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  rollbackBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 6,
    paddingHorizontal: 13,
    paddingVertical: 7,
  },
  readOnlyFooter: {
    borderRadius: 6,
    padding: 10,
  },
});
