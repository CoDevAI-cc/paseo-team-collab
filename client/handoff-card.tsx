import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, type PluginHostProps } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import type { WorkspaceHandoffBrief } from "../shared/contracts.js";
import {
  hashIdentityColor,
  isDarkSurface,
  resolveIdentityForeground,
} from "../shared/identity-palette.js";
import { useTeamCollabTranslation } from "./messages.js";
import {
  ActionButton,
  formatShortTimestamp,
  monoFontFamily,
  StatusTag,
  type StatusTone,
} from "./ui-primitives.js";

export type HandoffCopyTranslationKey =
  | "handoff.copyHost"
  | "handoff.copyUnclaimed"
  | "handoff.copyPendingTeam"
  | "handoff.copyHandoffLine"
  | "handoff.copyBranchLine"
  | "handoff.copyDirtyCount"
  | "handoff.copyDirtyPlain"
  | "handoff.copyClean"
  | "handoff.copyBlockerLine"
  | "handoff.copySummaryLine"
  | "handoff.copySummaryByLine"
  | "handoff.copyLastPromptLine"
  | "handoff.copyChangedFilesLine"
  | "handoff.copyMoreFilesSuffix"
  | "handoff.copyPrLine"
  | "handoff.copyAnnotationsLine";

export type HandoffTranslateFn = (
  key: HandoffCopyTranslationKey,
  params?: Record<string, string | number>,
) => string;

const DEFAULT_HANDOFF_COPY_TEMPLATES: Record<HandoffCopyTranslationKey, string> = {
  "handoff.copyHost": "Host: {{host}}",
  "handoff.copyUnclaimed": "Unclaimed",
  "handoff.copyPendingTeam": "@team:{{team}} (pending)",
  "handoff.copyHandoffLine": "Handoff: {{from}} -> {{to}}",
  "handoff.copyBranchLine": "Branch: {{branch}}{{state}}",
  "handoff.copyDirtyCount": " ({{count}} uncommitted)",
  "handoff.copyDirtyPlain": " (uncommitted changes)",
  "handoff.copyClean": " (clean)",
  "handoff.copyBlockerLine": "Blocker: {{summary}}",
  "handoff.copySummaryLine": "Summary: {{summary}}",
  "handoff.copySummaryByLine": "Summary ({{name}}): {{summary}}",
  "handoff.copyLastPromptLine": "Last prompt: {{prompt}}",
  "handoff.copyChangedFilesLine": "Changed files ({{count}}): {{files}}{{extra}}",
  "handoff.copyMoreFilesSuffix": " (+{{count}} more)",
  "handoff.copyPrLine": "PR/MR: {{url}}",
  "handoff.copyAnnotationsLine": "Open annotations: {{total}} ({{actionRequired}} action required)",
};

function defaultHandoffTranslate(
  key: HandoffCopyTranslationKey,
  params?: Record<string, string | number>,
): string {
  const template = DEFAULT_HANDOFF_COPY_TEMPLATES[key];
  if (!params) {
    return template;
  }
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, name: string) =>
    params[name] !== undefined ? String(params[name]) : "",
  );
}

export interface FormatHandoffBriefOptions {
  hostLabel?: string | null;
  workspaceTitle?: string | null;
  t?: HandoffTranslateFn;
}

export function formatHandoffBriefText(
  brief: WorkspaceHandoffBrief,
  options?: FormatHandoffBriefOptions,
): string {
  const tr = options?.t ?? defaultHandoffTranslate;
  const lines: string[] = [];
  const headerParts: string[] = [];
  if (options?.workspaceTitle) {
    headerParts.push(options.workspaceTitle);
  }
  if (options?.hostLabel) {
    headerParts.push(tr("handoff.copyHost", { host: options.hostLabel }));
  }
  if (headerParts.length > 0) {
    lines.push(headerParts.join(" · "));
  }

  if (brief.previousOwnerName || brief.currentOwnerName || brief.pendingTeamId) {
    const unclaimed = tr("handoff.copyUnclaimed");
    let prev = unclaimed;
    if (brief.previousOwnerName) {
      prev = brief.previousOwnerId
        ? `${brief.previousOwnerName} (@${brief.previousOwnerId})`
        : brief.previousOwnerName;
    }
    let curr = unclaimed;
    if (brief.currentOwnerName) {
      curr = brief.currentOwnerId
        ? `${brief.currentOwnerName} (@${brief.currentOwnerId})`
        : brief.currentOwnerName;
    } else if (brief.pendingTeamId) {
      curr = tr("handoff.copyPendingTeam", { team: brief.pendingTeamId });
    }
    lines.push(tr("handoff.copyHandoffLine", { from: prev, to: curr }));
  }

  const openAnnTotal = Math.max(0, brief.openAnnotationCount ?? 0);
  const openActionReq = Math.max(0, brief.openActionRequiredCount ?? 0);
  if (openAnnTotal > 0) {
    lines.push(
      tr("handoff.copyAnnotationsLine", {
        total: openAnnTotal,
        actionRequired: openActionReq,
      }),
    );
  }

  if (brief.branch) {
    let statePart = "";
    if (brief.isDirty === true) {
      statePart =
        brief.dirtyFileCount !== null && brief.dirtyFileCount > 0
          ? tr("handoff.copyDirtyCount", { count: brief.dirtyFileCount })
          : tr("handoff.copyDirtyPlain");
    } else if (brief.isDirty === false) {
      statePart = tr("handoff.copyClean");
    }
    lines.push(tr("handoff.copyBranchLine", { branch: brief.branch, state: statePart }));
  }

  if (brief.blockingSummary) {
    lines.push(tr("handoff.copyBlockerLine", { summary: brief.blockingSummary }));
  }

  if (brief.resultSummary) {
    if (brief.lastTurnOwnerName) {
      lines.push(
        tr("handoff.copySummaryByLine", {
          name: brief.lastTurnOwnerName,
          summary: brief.resultSummary,
        }),
      );
    } else {
      lines.push(tr("handoff.copySummaryLine", { summary: brief.resultSummary }));
    }
  } else if (brief.promptPreview) {
    lines.push(tr("handoff.copyLastPromptLine", { prompt: brief.promptPreview }));
  }

  if (brief.changedFiles && brief.changedFiles.files.length > 0) {
    const total = Math.max(brief.changedFiles.totalFiles, brief.changedFiles.files.length);
    const extraCount = total - brief.changedFiles.files.length;
    const extra = extraCount > 0 ? tr("handoff.copyMoreFilesSuffix", { count: extraCount }) : "";
    lines.push(
      tr("handoff.copyChangedFilesLine", {
        count: total,
        files: brief.changedFiles.files.join(", "),
        extra,
      }),
    );
  }

  if (brief.prUrl) {
    lines.push(tr("handoff.copyPrLine", { url: brief.prUrl }));
  }

  return lines.join("\n");
}

export interface HandoffBriefCardProps {
  brief: WorkspaceHandoffBrief;
  hostLabel?: string | null;
  workspaceTitle?: string | null;
  compact?: boolean;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  onOpenUrl?: (url: string) => void;
  onOpenHandoff?: () => void;
  onClaim?: () => void;
  canClaim?: boolean;
  claimBusy?: boolean;
}

export const HandoffBriefCard = memo(function HandoffBriefCard({
  brief,
  hostLabel,
  workspaceTitle,
  compact = false,
  theme,
  layout,
  onOpenUrl,
  onOpenHandoff,
  onClaim,
  canClaim = false,
  claimBusy = false,
}: HandoffBriefCardProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);
  const isDark = isDarkSurface(theme.colors.surface0);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = useCallback(() => {
    const text = formatHandoffBriefText(brief, {
      hostLabel,
      workspaceTitle,
      t: (key, params) => t(key, params),
    });
    if (!text) {
      return;
    }
    void copyText(text).then(
      () => {
        setCopied(true);
        toast.show(t("handoff.toastCopied"), { variant: "success" });
        if (copiedTimerRef.current !== null) {
          clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = setTimeout(() => {
          copiedTimerRef.current = null;
          setCopied(false);
        }, 1800);
      },
      () => {
        toast.error(t("handoff.toastCopyFailed"));
      },
    );
  }, [brief, hostLabel, t, toast, workspaceTitle]);

  const handleOpenPr = useCallback(() => {
    if (!brief.prUrl) return;
    if (onOpenUrl) {
      onOpenUrl(brief.prUrl);
      return;
    }
    void openExternalUrl(brief.prUrl).catch(() => {
      toast.error(t("handoff.toastOpenLinkFailed"));
    });
  }, [brief.prUrl, onOpenUrl, t, toast]);

  const changedFilesList = brief.changedFiles?.files ?? [];
  const totalChangedFiles = brief.changedFiles
    ? Math.max(brief.changedFiles.totalFiles, changedFilesList.length)
    : 0;
  const visibleFiles = compact ? changedFilesList.slice(0, 4) : changedFilesList.slice(0, 8);
  const overflowCount = Math.max(0, totalChangedFiles - visibleFiles.length);

  let dirtyLabel: string | null = null;
  let dirtyTone: "warning" | "success" = "success";
  if (brief.isDirty === true) {
    dirtyTone = "warning";
    if (brief.dirtyFileCount && brief.dirtyFileCount > 0) {
      dirtyLabel = t("handoff.dirtyFilesCount", { count: brief.dirtyFileCount });
    } else {
      dirtyLabel = t("handoff.dirtyTag");
    }
  } else if (brief.isDirty === false) {
    dirtyLabel = t("handoff.cleanTag");
  }

  let ownerFlowText: string | null = null;
  const toDisplay =
    brief.currentOwnerName ??
    (brief.pendingTeamId ? t("handoff.pendingTeamTag", { team: brief.pendingTeamId }) : null);
  if (brief.previousOwnerName && toDisplay) {
    ownerFlowText = t("handoff.ownerTransition", {
      from: brief.previousOwnerName,
      to: toDisplay,
    });
  } else if (brief.previousOwnerName) {
    ownerFlowText = t("handoff.previousOwnerOnly", { from: brief.previousOwnerName });
  } else if (brief.lastTurnOwnerName) {
    ownerFlowText = t("handoff.lastContributor", { name: brief.lastTurnOwnerName });
  }

  const effectiveStatus = brief.pendingTeamStatus ?? brief.status ?? null;
  let statusBadgeLabel: string | null = null;
  let statusBadgeTone: StatusTone = "neutral";
  if (effectiveStatus === "changes_requested") {
    statusBadgeLabel = t("handoff.statusChangesRequested");
    statusBadgeTone = "danger";
  } else if (effectiveStatus === "handed_off") {
    statusBadgeLabel = t("handoff.statusHandedOff");
    statusBadgeTone = "warning";
  } else if (effectiveStatus === "claimed") {
    statusBadgeLabel = t("handoff.statusClaimed");
    statusBadgeTone = "success";
  }

  const openAnnotationCount = Math.max(0, brief.openAnnotationCount ?? 0);
  const openActionRequiredCount = Math.max(0, brief.openActionRequiredCount ?? 0);
  const pendingTeamColor = brief.pendingTeamId
    ? resolveIdentityForeground(hashIdentityColor(`team:${brief.pendingTeamId}`), isDark)
    : null;
  const hopCount = Math.max(0, brief.hopCount ?? 0);

  return (
    <View
      style={[
        styles.card,
        {
          padding: compact ? 12 : 16,
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Icon name="FileText" size={14} color={theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={[styles.title, { color: theme.colors.foreground }]}>
            {t("handoff.title")}
          </Text>
          {brief.lastTurnAt ? (
            <Text
              numberOfLines={1}
              style={[styles.timestamp, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
            >
              {formatShortTimestamp(brief.lastTurnAt)}
            </Text>
          ) : null}
        </View>

        <ActionButton
          label={copied ? t("handoff.copiedAction") : t("handoff.copyAction")}
          icon={copied ? "Check" : "Copy"}
          variant="outline"
          compactSize
          theme={theme}
          compactLayout={layout.compact}
          onPress={handleCopy}
        />
      </View>

      {ownerFlowText ? (
        <Text numberOfLines={1} style={[styles.ownerLine, { color: theme.colors.foregroundMuted }]}>
          {ownerFlowText}
        </Text>
      ) : null}

      {brief.pendingTeamId ||
      statusBadgeLabel ||
      openAnnotationCount > 0 ||
      hopCount > 0 ||
      brief.branch ||
      dirtyLabel ||
      hostLabel ? (
        <View style={styles.tagRow}>
          {brief.pendingTeamId && pendingTeamColor ? (
            <View
              style={[
                styles.teamPill,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="Users" size={12} color={pendingTeamColor} />
              <Text
                numberOfLines={1}
                style={[styles.teamPillText, { color: pendingTeamColor, fontFamily: mono }]}
              >
                {t("handoff.pendingTeamTag", { team: brief.pendingTeamId })}
              </Text>
            </View>
          ) : null}
          {statusBadgeLabel ? (
            <StatusTag
              label={statusBadgeLabel}
              tone={statusBadgeTone}
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {openActionRequiredCount > 0 ? (
            <StatusTag
              icon="CircleAlert"
              label={t("handoff.actionRequiredTag", { count: openActionRequiredCount })}
              tone="danger"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {openAnnotationCount > 0 ? (
            <StatusTag
              icon="MessageSquare"
              label={t("handoff.openAnnotationsTag", { count: openAnnotationCount })}
              tone={openActionRequiredCount > 0 ? "warning" : "neutral"}
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {hopCount > 1 ? (
            <StatusTag
              label={t("handoff.hopCountTag", { count: hopCount })}
              mono
              tone="neutral"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {hostLabel ? (
            <StatusTag
              icon="Server"
              label={hostLabel}
              tone="neutral"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {brief.branch ? (
            <StatusTag
              icon="GitBranch"
              label={brief.branch}
              tone="neutral"
              mono
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {dirtyLabel ? (
            <StatusTag
              label={dirtyLabel}
              tone={dirtyTone}
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
        </View>
      ) : null}

      {brief.note ? (
        <View style={styles.summaryBlock}>
          <Text style={[styles.subLabel, { color: theme.colors.foregroundMuted }]}>
            {t("handoff.noteLabel")}
          </Text>
          <Text
            numberOfLines={compact ? 2 : 4}
            style={[styles.summaryText, { color: theme.colors.foreground }]}
          >
            {brief.note}
          </Text>
        </View>
      ) : null}

      {brief.blockingSummary ? (
        <View
          style={[
            styles.blockerBox,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusWarning,
            },
          ]}
        >
          <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
          <Text style={[styles.blockerText, { color: theme.colors.foreground }]}>
            {brief.blockingSummary}
          </Text>
        </View>
      ) : null}

      {brief.resultSummary ? (
        <View style={styles.summaryBlock}>
          <Text style={[styles.subLabel, { color: theme.colors.foregroundMuted }]}>
            {t("handoff.resultSummaryLabel")}
          </Text>
          <Text
            numberOfLines={compact ? 3 : 6}
            style={[styles.summaryText, { color: theme.colors.foreground }]}
          >
            {brief.resultSummary}
          </Text>
        </View>
      ) : null}

      {!brief.resultSummary && brief.promptPreview ? (
        <View style={styles.summaryBlock}>
          <Text style={[styles.subLabel, { color: theme.colors.foregroundMuted }]}>
            {t("handoff.lastPromptLabel")}
          </Text>
          <Text
            numberOfLines={compact ? 2 : 4}
            style={[styles.summaryText, { color: theme.colors.foregroundMuted }]}
          >
            {brief.promptPreview}
          </Text>
        </View>
      ) : null}

      {visibleFiles.length > 0 ? (
        <View style={styles.summaryBlock}>
          <Text style={[styles.subLabel, { color: theme.colors.foregroundMuted }]}>
            {t("handoff.changedFilesLabel", { count: totalChangedFiles })}
          </Text>
          <View style={styles.tagRow}>
            {visibleFiles.map((file) => (
              <StatusTag
                key={file}
                label={file}
                mono
                tone="neutral"
                platform={layout.platform}
                theme={theme}
              />
            ))}
            {overflowCount > 0 ? (
              <StatusTag
                label={t("handoff.moreFilesBadge", { count: overflowCount })}
                mono
                tone="neutral"
                platform={layout.platform}
                theme={theme}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      {brief.prUrl ? (
        <View style={styles.prRow}>
          <ActionButton
            label={t("handoff.openPrAction")}
            icon="ExternalLink"
            variant="secondary"
            compactSize
            theme={theme}
            compactLayout={layout.compact}
            onPress={handleOpenPr}
          />
          <Text
            numberOfLines={1}
            style={[styles.prUrlText, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
          >
            {brief.prUrl}
          </Text>
        </View>
      ) : null}

      {(canClaim && onClaim) || onOpenHandoff ? (
        <View style={styles.actionsRow}>
          {canClaim && onClaim ? (
            <ActionButton
              label={claimBusy ? t("handoff.claimingAction") : t("handoff.claimAction")}
              icon="UserCheck"
              variant="primary"
              compactSize
              disabled={claimBusy}
              theme={theme}
              compactLayout={layout.compact}
              onPress={onClaim}
            />
          ) : null}
          {onOpenHandoff ? (
            <ActionButton
              label={t("handoff.openPanelAction")}
              icon="ArrowRightLeft"
              variant="outline"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={onOpenHandoff}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 12,
    borderWidth: 1,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  timestamp: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  ownerLine: {
    fontSize: 12,
  },
  tagRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  blockerBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  blockerText: {
    fontSize: 12,
    lineHeight: 18,
    flex: 1,
  },
  summaryBlock: {
    gap: 4,
  },
  subLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  summaryText: {
    fontSize: 12,
    lineHeight: 18,
  },
  prRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingTop: 2,
  },
  prUrlText: {
    fontSize: 11,
    flex: 1,
  },
  teamPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  teamPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  actionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    paddingTop: 4,
  },
});
