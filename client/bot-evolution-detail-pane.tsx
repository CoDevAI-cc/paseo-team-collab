import React, { useMemo } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import {
  computeProposalLineDiff,
  type BotEvolutionRiskTier,
  type BotEvolutionTarget,
} from "../shared/contracts.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import {
  resolvePendingConflictState,
  type HostBotEvolutionPendingItem,
} from "./bot-evolution-hooks.js";
import { formatProposalDiffLineText } from "./bot-evolution-proposals.js";
import { useTeamCollabTranslation } from "./messages.js";

type TeamCollabT = ReturnType<typeof useTeamCollabTranslation>["t"];

export type EvolutionDetailViewMode = "diff" | "edit";

export interface BotEvolutionDetailPaneProps {
  theme: PluginTheme;
  item: HostBotEvolutionPendingItem;
  canEdit: boolean;
  busy: boolean;
  showHostTag: boolean;
  viewMode: EvolutionDetailViewMode;
  draftMarkdown: string;
  showBaselinePanel: boolean;
  onChangeViewMode: (mode: EvolutionDetailViewMode) => void;
  onChangeDraftMarkdown: (text: string) => void;
  onResetDraft: () => void;
  onToggleBaselinePanel: () => void;
  onStartManualMerge: () => void;
  onAccept: (options: { editedMarkdown?: string; expectedCurrentSha256?: string }) => void;
  onRequestReject: () => void;
  onSupersede: () => void;
  onOpenBotWorkbench: (item: HostBotEvolutionPendingItem) => void;
  onOpenSourceThread: (item: HostBotEvolutionPendingItem) => void;
  onOpenSourceTask: (item: HostBotEvolutionPendingItem) => void;
}

export function resolveEvolutionRiskColor(
  riskTier: BotEvolutionRiskTier,
  theme: PluginTheme,
): string {
  switch (riskTier) {
    case "low":
      return theme.colors.statusSuccess;
    case "medium":
      return theme.colors.statusWarning;
    case "high":
      return theme.colors.statusDanger;
    default: {
      const _exhaustive: never = riskTier;
      return _exhaustive;
    }
  }
}

export function resolveEvolutionTargetLabel(
  target: BotEvolutionTarget,
  relPath: string,
  skillId: string | null | undefined,
  targetPath: string | null | undefined,
  t: TeamCollabT,
): string {
  switch (target) {
    case "soul":
      return t("bots.evolutionTargetSoul");
    case "agents":
      return t("bots.evolutionTargetAgents");
    case "user_override":
      return t("bots.evolutionTargetUserOverride");
    case "knowledge":
      return t("bots.evolutionTargetKnowledge", { path: targetPath ?? relPath });
    case "private_skill": {
      const suffix =
        targetPath && targetPath !== "SKILL.md"
          ? `${skillId ?? "skill"}/${targetPath}`
          : (skillId ?? "skill");
      return t("bots.evolutionTargetSkill", { skillId: suffix });
    }
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

export function formatShortTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

export interface EvolutionDiffLinesViewProps {
  theme: PluginTheme;
  testIdPrefix: string;
  proposalId: string;
  diffLines: ReturnType<typeof computeProposalLineDiff>;
  emptyCurrentHint?: string | null;
  monoFont?: string;
}

export function EvolutionDiffLinesView({
  theme,
  testIdPrefix,
  proposalId,
  diffLines,
  emptyCurrentHint,
  monoFont,
}: EvolutionDiffLinesViewProps) {
  const { t } = useTeamCollabTranslation();
  const resolvedMonoFont =
    monoFont ??
    Platform.select({
      ios: "Menlo",
      android: "monospace",
      default: "ui-monospace, SFMono-Regular, Menlo, monospace",
    });

  return (
    <View
      testID={`${testIdPrefix}-${proposalId}`}
      style={[
        styles.diffContainer,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {emptyCurrentHint ? (
        <Text style={[styles.diffHint, { color: theme.colors.foregroundMuted }]}>
          {emptyCurrentHint}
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
            testID={`evolution-diff-line-${proposalId}-${idx}`}
            style={[styles.diffLineRow, bg ? { backgroundColor: bg } : null]}
          >
            <Text
              testID={`evolution-diff-gutter-${proposalId}-${idx}`}
              style={[styles.diffGutter, { color: gutterColor, fontFamily: resolvedMonoFont }]}
            >
              {prefix}
            </Text>
            <Text
              selectable
              testID={`evolution-diff-text-${proposalId}-${idx}`}
              style={[styles.diffContent, { color: contentColor, fontFamily: resolvedMonoFont }]}
            >
              {formatProposalDiffLineText(line)}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

export function BotEvolutionDetailPane({
  theme,
  item,
  canEdit,
  busy,
  showHostTag,
  viewMode,
  draftMarkdown,
  showBaselinePanel,
  onChangeViewMode,
  onChangeDraftMarkdown,
  onResetDraft,
  onToggleBaselinePanel,
  onStartManualMerge,
  onAccept,
  onRequestReject,
  onSupersede,
  onOpenBotWorkbench,
  onOpenSourceThread,
  onOpenSourceTask,
}: BotEvolutionDetailPaneProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const webNoOutlineStyle: ViewStyle | undefined =
    Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
  const monoFont = Platform.select({
    ios: "Menlo",
    android: "monospace",
    default: "ui-monospace, SFMono-Regular, Menlo, monospace",
  });

  const conflictState = resolvePendingConflictState(item);
  const isConflicted = conflictState === "conflicted";
  const isUnverified = conflictState === "unverified";
  const isEdited = draftMarkdown !== item.proposedMarkdown;
  const riskColor = resolveEvolutionRiskColor(item.riskTier, theme);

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

  const diffLines = useMemo(
    () => computeProposalLineDiff(item.currentMarkdown, draftMarkdown),
    [draftMarkdown, item.currentMarkdown],
  );

  const renderDiffLines = (testIdPrefix: string) => (
    <EvolutionDiffLinesView
      theme={theme}
      testIdPrefix={testIdPrefix}
      proposalId={item.proposalId}
      diffLines={diffLines}
      emptyCurrentHint={item.currentMarkdown.length === 0 ? t("bots.learningNewFileHint") : null}
      monoFont={monoFont}
    />
  );

  const hasSourceTrace = Boolean(item.sourceThreadId || item.sourceTaskId || item.sourceAgentId);
  const canManualMergeSubmit =
    isConflicted && viewMode === "edit" && draftMarkdown.trim().length > 0;

  return (
    <View testID={`bot-learning-detail-${item.proposalId}`} style={styles.root}>
      {/* De-framed Header with 3px left risk bar */}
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
            testID="bot-learning-detail-title"
            style={[styles.title, { color: theme.colors.foreground }]}
          >
            {item.title}
          </Text>
          <Pressable
            testID="bot-learning-open-bot-btn"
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
          <View style={[styles.riskPill, { backgroundColor: withColorAlpha(riskColor, 0.14) }]}>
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
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {formatShortTimestamp(item.createdAt)}
          </Text>
        </View>

        <Text style={[styles.rationaleText, { color: theme.colors.foregroundMuted }]}>
          {item.rationale}
        </Text>

        {hasSourceTrace ? (
          <View testID="bot-learning-source-links" style={styles.sourceRow}>
            {item.sourceThreadId ? (
              <Pressable
                testID="bot-learning-source-thread-btn"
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
                testID="bot-learning-source-task-btn"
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

      {/* Conflict Banner */}
      {isConflicted ? (
        <View
          testID="bot-learning-conflict-banner"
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
              {t("bots.learningConflictTitle")}
            </Text>
          </View>
          <Text style={[styles.noticeBody, { color: theme.colors.foreground }]}>
            {t("bots.learningConflictDesc", { path: item.relPath })}
          </Text>
          <View style={styles.noticeActionsRow}>
            <Pressable
              testID="bot-learning-view-baseline-btn"
              accessibilityRole="button"
              onPress={onToggleBaselinePanel}
              style={[
                styles.secondaryActionBtn,
                webNoOutlineStyle,
                { backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="FileText" size={12} color={theme.colors.foreground} />
              <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}>
                {showBaselinePanel
                  ? t("bots.learningHideBaselineAction")
                  : t("bots.learningViewBaselineAction")}
              </Text>
            </Pressable>
            {canEdit ? (
              <>
                <Pressable
                  testID="bot-learning-manual-merge-btn"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={onStartManualMerge}
                  style={[
                    styles.secondaryActionBtn,
                    webNoOutlineStyle,
                    { backgroundColor: theme.colors.surface0, opacity: busy ? 0.5 : 1 },
                  ]}
                >
                  <Icon name="GitMerge" size={12} color={theme.colors.accent} />
                  <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                    {t("bots.learningManualMergeAction")}
                  </Text>
                </Pressable>
                <Pressable
                  testID="bot-learning-supersede-btn"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={onSupersede}
                  style={[
                    styles.secondaryActionBtn,
                    webNoOutlineStyle,
                    { backgroundColor: theme.colors.surface0, opacity: busy ? 0.5 : 1 },
                  ]}
                >
                  <Icon name="Ban" size={12} color={theme.colors.foregroundMuted} />
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("bots.learningSupersedeAction")}
                  </Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* Baseline Viewer Panel */}
      {isConflicted && showBaselinePanel ? (
        <View
          testID="bot-learning-baseline-panel"
          style={[styles.baselinePanel, { backgroundColor: theme.colors.surface1 }]}
        >
          <View style={styles.baselineHeaderRow}>
            <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
              {t("bots.learningLatestBaselineHeading")}
            </Text>
            {item.currentContentSha256 ? (
              <Text
                selectable
                style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontFamily: monoFont }}
              >
                sha256: {item.currentContentSha256.slice(0, 12)}
              </Text>
            ) : null}
          </View>
          <Text
            selectable
            style={[
              styles.baselineCode,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface0,
                fontFamily: monoFont,
              },
            ]}
          >
            {item.currentMarkdown || t("bots.learningDiffCurrentEmpty")}
          </Text>
        </View>
      ) : null}

      {/* Unverified Baseline Hint */}
      {isUnverified ? (
        <View
          testID="bot-learning-unverified-hint"
          style={[
            styles.noticeBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusWarning,
            },
          ]}
        >
          <View style={styles.noticeTitleRow}>
            <Icon name="Info" size={13} color={theme.colors.statusWarning} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }}>
              {t("bots.learningUnverifiedHint")}
            </Text>
          </View>
        </View>
      ) : null}

      {/* Mode Tabs: Diff Preview vs Edit */}
      <View style={[styles.modeBar, { borderBottomColor: theme.colors.border }]}>
        <View style={styles.modeTabsLeft}>
          <Pressable
            testID="bot-learning-mode-diff"
            accessibilityRole="button"
            accessibilityState={{ selected: viewMode === "diff" }}
            onPress={() => onChangeViewMode("diff")}
            style={[
              styles.modeTab,
              webNoOutlineStyle,
              {
                backgroundColor:
                  viewMode === "diff" ? theme.colors.surface2 : theme.colors.surface1,
              },
            ]}
          >
            <Icon
              name="FileCode"
              size={12}
              color={viewMode === "diff" ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text
              style={{
                fontSize: 11,
                fontWeight: viewMode === "diff" ? "600" : "400",
                color: viewMode === "diff" ? theme.colors.foreground : theme.colors.foregroundMuted,
              }}
            >
              {t("bots.learningModeDiff")}
            </Text>
          </Pressable>
          {canEdit ? (
            <Pressable
              testID="bot-learning-mode-edit"
              accessibilityRole="button"
              accessibilityState={{ selected: viewMode === "edit" }}
              onPress={() => onChangeViewMode("edit")}
              style={[
                styles.modeTab,
                webNoOutlineStyle,
                {
                  backgroundColor:
                    viewMode === "edit" ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Icon
                name="Pencil"
                size={12}
                color={viewMode === "edit" ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: viewMode === "edit" ? "600" : "400",
                  color:
                    viewMode === "edit" ? theme.colors.foreground : theme.colors.foregroundMuted,
                }}
              >
                {t("bots.learningModeEdit")}
              </Text>
            </Pressable>
          ) : null}
          {isEdited ? (
            <View
              testID="bot-learning-edited-badge"
              style={[
                styles.editedPill,
                { backgroundColor: withColorAlpha(theme.colors.accent, 0.14) },
              ]}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}>
                {t("bots.learningEditedBadge")}
              </Text>
            </View>
          ) : null}
        </View>

        {isEdited && canEdit ? (
          <Pressable
            testID="bot-learning-reset-draft-btn"
            accessibilityRole="button"
            onPress={onResetDraft}
            style={[styles.resetLink, webNoOutlineStyle]}
          >
            <Icon name="RotateCcw" size={11} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("bots.learningResetDraftAction")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Diff Preview or Editor + Live Diff */}
      {viewMode === "diff" ? (
        renderDiffLines("evolution-diff-body")
      ) : (
        <View style={styles.editorSection}>
          <TextInput
            testID="bot-learning-editor-input"
            multiline
            editable={canEdit && !busy}
            value={draftMarkdown}
            onChangeText={onChangeDraftMarkdown}
            style={[
              styles.editorInput,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                fontFamily: monoFont,
              },
            ]}
          />
          <Text style={[styles.liveDiffHeading, { color: theme.colors.foregroundMuted }]}>
            {t("bots.learningLiveDiffHeading")}
          </Text>
          {renderDiffLines("bot-learning-live-diff")}
        </View>
      )}

      {/* Action Footer */}
      {canEdit ? (
        <View style={[styles.actionFooter, { borderTopColor: theme.colors.border }]}>
          <View style={styles.actionFooterLeft}>
            <Pressable
              testID="bot-learning-detail-reject-btn"
              accessibilityRole="button"
              disabled={busy}
              onPress={onRequestReject}
              style={[
                styles.rejectBtn,
                webNoOutlineStyle,
                { backgroundColor: theme.colors.surface1, opacity: busy ? 0.5 : 1 },
              ]}
            >
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "500" }}>
                {t("bots.evolutionRejectAction")}
              </Text>
            </Pressable>
            <Pressable
              testID="bot-learning-detail-supersede-btn"
              accessibilityRole="button"
              disabled={busy}
              onPress={onSupersede}
              style={[
                styles.supersedeBtn,
                webNoOutlineStyle,
                { backgroundColor: theme.colors.surface1, opacity: busy ? 0.5 : 1 },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("bots.learningSupersedeAction")}
              </Text>
            </Pressable>
          </View>

          {canManualMergeSubmit ? (
            <Pressable
              testID="bot-learning-accept-merge-btn"
              accessibilityRole="button"
              disabled={busy}
              onPress={() =>
                onAccept({
                  editedMarkdown: draftMarkdown,
                  expectedCurrentSha256: item.currentContentSha256 ?? "",
                })
              }
              style={[
                styles.acceptBtn,
                webNoOutlineStyle,
                { backgroundColor: theme.colors.accent, opacity: busy ? 0.5 : 1 },
              ]}
            >
              <Icon name="GitMerge" size={13} color={accentFg} />
              <Text style={{ color: accentFg, fontSize: 12, fontWeight: "600" }}>
                {t("bots.learningSubmitMergeAction")}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              testID="bot-learning-detail-accept-btn"
              accessibilityRole="button"
              disabled={busy || isConflicted || !draftMarkdown.trim()}
              accessibilityState={{ disabled: busy || isConflicted || !draftMarkdown.trim() }}
              onPress={() => {
                if (busy || isConflicted || !draftMarkdown.trim()) return;
                onAccept({
                  ...(isEdited ? { editedMarkdown: draftMarkdown } : {}),
                  ...(typeof item.currentContentSha256 === "string"
                    ? { expectedCurrentSha256: item.currentContentSha256 }
                    : {}),
                });
              }}
              style={[
                styles.acceptBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: isConflicted ? theme.colors.surface2 : theme.colors.accent,
                  opacity: busy || !draftMarkdown.trim() ? 0.5 : 1,
                },
              ]}
            >
              <Icon
                name="Check"
                size={13}
                color={isConflicted ? theme.colors.foregroundMuted : accentFg}
              />
              <Text
                style={{
                  color: isConflicted ? theme.colors.foregroundMuted : accentFg,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {isConflicted
                  ? t("bots.learningBlockedByConflictAction")
                  : t("bots.learningAcceptAndWriteAction")}
              </Text>
            </Pressable>
          )}
        </View>
      ) : (
        <View style={[styles.readOnlyFooter, { backgroundColor: theme.colors.surface1 }]}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.readOnlyNotice")}
          </Text>
        </View>
      )}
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
  riskPill: {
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
  rationaleText: {
    fontSize: 12,
    lineHeight: 17,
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
  noticeActionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingTop: 2,
  },
  secondaryActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  baselinePanel: {
    borderRadius: 6,
    padding: 10,
    gap: 6,
  },
  baselineHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  baselineCode: {
    borderRadius: 5,
    padding: 8,
    fontSize: 11,
    lineHeight: 16,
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
  editedPill: {
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  resetLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  diffContainer: {
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 8,
    gap: 2,
  },
  diffHint: {
    fontSize: 11,
    fontStyle: "italic",
    marginBottom: 4,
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
    lineHeight: 16,
  },
  editorSection: {
    gap: 8,
  },
  editorInput: {
    minHeight: 180,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    fontSize: 12,
    lineHeight: 17,
    textAlignVertical: "top",
  },
  liveDiffHeading: {
    fontSize: 11,
    fontWeight: "600",
    marginTop: 2,
  },
  actionFooter: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  actionFooterLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  rejectBtn: {
    borderRadius: 6,
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  supersedeBtn: {
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  acceptBtn: {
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
