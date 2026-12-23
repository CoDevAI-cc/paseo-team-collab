import React, { memo, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  sanitizeProgressPrUrl,
  type ProgressReportItem,
  type ProgressReportStatusTone,
  type ProgressReportTimelineCardData,
} from "../shared/contracts.js";
import {
  getActiveTeamCollabBot,
  getPreferredSnapshotActorMemberId,
  getTeamCollabHosts,
  openHostBotWorkbench,
  requestFocusBotTask,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { ProgressReportModal } from "./progress-report-modal.js";
import { getDefaultMemberId, useEnsureSidebarDeviceSettingsBridge } from "./web.js";

function formatCompactTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function resolveStatusToneColor(tone: ProgressReportStatusTone, theme: PluginTheme): string {
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "info") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

export type ProgressReportCardProps = PluginTimelineItemProps<ProgressReportTimelineCardData> & {
  hostId?: string | null;
  actorMemberId?: string | null;
  onOpenTasksBoard?: (botId: string, taskId: string | null) => void;
};

export const ProgressReportCard = memo(function ProgressReportCard(props: ProgressReportCardProps) {
  const { item, theme, hostId, actorMemberId, onOpenTasksBoard, layout } = props;
  const payload = item.data;
  useEnsureSidebarDeviceSettingsBridge();
  const { t } = useTeamCollabTranslation();
  const windowDims = useWindowDimensions();
  const [modalOpen, setModalOpen] = useState(false);

  const layoutWidth = (layout as { width?: number } | undefined)?.width;
  let effectiveWidth = 800;
  if (Number.isFinite(windowDims?.width) && windowDims.width > 0) {
    effectiveWidth = windowDims.width;
  } else if (typeof layoutWidth === "number" && Number.isFinite(layoutWidth) && layoutWidth > 0) {
    effectiveWidth = layoutWidth;
  }
  const isNarrow = effectiveWidth < 600;
  const mono = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

  const resolvedActorMemberId =
    actorMemberId ?? getPreferredSnapshotActorMemberId() ?? getDefaultMemberId() ?? null;
  const hasPendingDecisions = payload.pendingDecisionCount > 0;
  const timeLabel = formatCompactTime(payload.generatedAt);
  const mobileHeading = timeLabel
    ? t("progressReport.mobileHeaderWithTime", { time: timeLabel })
    : t("progressReport.mobileHeaderFallback");

  const desktopPendingLabel = (() => {
    if (!hasPendingDecisions) {
      return t("progressReport.pendingNone");
    }
    if (payload.pendingDecisionSummary) {
      return t("progressReport.pendingBadgeWithSummary", {
        count: payload.pendingDecisionCount,
        summary: payload.pendingDecisionSummary,
      });
    }
    return t("progressReport.pendingBadge", { count: payload.pendingDecisionCount });
  })();

  const handleOpenTasks = (taskId: string | null) => {
    if (onOpenTasksBoard) {
      onOpenTasksBoard(payload.botId, taskId);
      return;
    }
    const active = getActiveTeamCollabBot();
    const resolvedHostId =
      hostId?.trim() || active?.hostId || getTeamCollabHosts()[0]?.hostId || "local";
    if (taskId) {
      requestFocusBotTask({
        hostId: resolvedHostId,
        botId: payload.botId,
        taskId,
      });
    }
    openHostBotWorkbench({
      hostId: resolvedHostId,
      botId: payload.botId,
      inspectorTab: "tasks",
      ...(taskId ? { focusTaskId: taskId } : {}),
    });
  };

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: hasPendingDecisions ? theme.colors.statusWarning : theme.colors.border,
          borderLeftWidth: 3,
          borderLeftColor: hasPendingDecisions ? theme.colors.statusWarning : theme.colors.accent,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          marginVertical: 4,
          gap: 8,
        },
        headerRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        titleGroup: {
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        titleText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
          flexShrink: 1,
        },
        timeText: {
          fontFamily: mono,
          fontSize: 10,
          color: theme.colors.foregroundMuted,
          flexShrink: 0,
        },
        pendingBadge: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          borderWidth: 1,
          borderColor: hasPendingDecisions ? theme.colors.statusWarning : theme.colors.border,
          backgroundColor: theme.colors.surface0,
          borderRadius: 999,
          paddingHorizontal: 7,
          paddingVertical: 2,
          flexShrink: 1,
        },
        pendingBadgeText: {
          fontSize: 10,
          fontWeight: "600",
          color: hasPendingDecisions ? theme.colors.statusWarning : theme.colors.foregroundMuted,
          flexShrink: 1,
        },
        headerActions: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexShrink: 0,
        },
        actionBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          borderRadius: 6,
          paddingHorizontal: 8,
          paddingVertical: 4,
          flexShrink: 0,
        },
        actionBtnPrimary: {
          borderColor: theme.colors.accent,
        },
        actionBtnText: {
          fontSize: 11,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        mobileFooterRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        mobileFooterBtn: {
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          borderRadius: 6,
          paddingHorizontal: 8,
          paddingVertical: 6,
        },
        mobileItemsList: {
          gap: 6,
        },
        mobileItemCard: {
          backgroundColor: theme.colors.surface0,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          borderRadius: 6,
          paddingHorizontal: 9,
          paddingVertical: 7,
          gap: 3,
        },
        mobileItemTopRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        mobileItemTitlePress: {
          flex: 1,
          minWidth: 0,
        },
        mobileItemTitle: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        mobileItemMetaLine: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        statusPill: {
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 6,
          paddingVertical: 1,
          flexShrink: 0,
        },
        statusPillText: {
          fontSize: 10,
          fontWeight: "600",
        },
        prBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          borderRadius: 4,
          paddingHorizontal: 5,
          paddingVertical: 1,
          flexShrink: 0,
        },
        prBtnText: {
          fontSize: 10,
          fontWeight: "600",
          color: theme.colors.accent,
        },
        desktopTable: {
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          borderRadius: 6,
          overflow: "hidden",
        },
        tableHeaderRow: {
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: theme.colors.surface2,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
          paddingHorizontal: 8,
          paddingVertical: 5,
          gap: 8,
        },
        tableRow: {
          flexDirection: "row",
          alignItems: "center",
          backgroundColor: theme.colors.surface0,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.border,
          paddingHorizontal: 8,
          paddingVertical: 6,
          gap: 8,
        },
        colTitle: {
          flex: 1.2,
          minWidth: 0,
          gap: 2,
        },
        colStatus: {
          width: 84,
          flexShrink: 0,
          alignItems: "flex-start",
        },
        colDone: {
          flex: 1.2,
          minWidth: 0,
        },
        colCurrent: {
          flex: 1.3,
          minWidth: 0,
        },
        colNext: {
          flex: 1.1,
          minWidth: 0,
        },
        tableHeaderText: {
          fontSize: 10,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
        tableTitleText: {
          fontSize: 11,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        tableCellText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        tableCellPrimary: {
          fontSize: 11,
          color: theme.colors.foreground,
        },
        titleWithPr: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
      }),
    [hasPendingDecisions, mono, theme],
  );

  const renderPrButton = (entry: ProgressReportItem) => {
    const safeUrl = sanitizeProgressPrUrl(entry.prUrl);
    if (!safeUrl) return null;
    const label = entry.prLabel || t("progressReport.prFallbackLabel");
    return (
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={label}
        onPress={() => {
          void openExternalUrl(safeUrl);
        }}
        style={styles.prBtn}
      >
        <Icon name="GitPullRequest" size={10} color={theme.colors.accent} />
        <Text numberOfLines={1} style={styles.prBtnText}>
          {label}
        </Text>
      </Pressable>
    );
  };

  return (
    <View
      testID={isNarrow ? "progress-report-card-mobile" : "progress-report-card-desktop"}
      style={styles.card}
    >
      {isNarrow ? (
        <>
          <View style={styles.headerRow}>
            <View style={styles.titleGroup}>
              <Icon name="FileText" size={13} color={theme.colors.accent} />
              <Text numberOfLines={1} style={styles.titleText}>
                {mobileHeading}
              </Text>
            </View>
            <View testID="progress-report-pending-badge" style={styles.pendingBadge}>
              {hasPendingDecisions ? (
                <Icon name="AlertTriangle" size={10} color={theme.colors.statusWarning} />
              ) : null}
              <Text numberOfLines={1} style={styles.pendingBadgeText}>
                {hasPendingDecisions
                  ? t("progressReport.pendingBadge", { count: payload.pendingDecisionCount })
                  : t("progressReport.pendingNone")}
              </Text>
            </View>
          </View>

          <View style={styles.mobileItemsList}>
            {payload.items.map((entry, idx) => {
              const toneColor = resolveStatusToneColor(entry.statusTone, theme);
              const lineTwo = entry.current || entry.done || "";
              const lineThree = entry.current ? entry.next || entry.done || "" : entry.next || "";
              return (
                <View
                  key={`pr-m-${idx}-${entry.taskId ?? entry.title}`}
                  testID={`progress-report-mobile-item-${idx}`}
                  style={styles.mobileItemCard}
                >
                  <View style={styles.mobileItemTopRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={entry.title}
                      onPress={() => handleOpenTasks(entry.taskId ?? null)}
                      style={styles.mobileItemTitlePress}
                    >
                      <Text numberOfLines={1} style={styles.mobileItemTitle}>
                        {entry.title}
                      </Text>
                    </Pressable>
                    <View style={[styles.statusPill, { borderColor: toneColor }]}>
                      <Text numberOfLines={1} style={[styles.statusPillText, { color: toneColor }]}>
                        {entry.statusLabel}
                      </Text>
                    </View>
                    {renderPrButton(entry)}
                  </View>
                  {lineTwo ? (
                    <Text numberOfLines={1} style={styles.mobileItemMetaLine}>
                      {lineTwo}
                    </Text>
                  ) : null}
                  {lineThree ? (
                    <Text numberOfLines={1} style={styles.mobileItemMetaLine}>
                      {lineThree}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>

          <View style={styles.mobileFooterRow}>
            <Pressable
              testID="progress-report-open-md-btn"
              accessibilityRole="button"
              accessibilityLabel={t("progressReport.viewMarkdownAction")}
              onPress={() => setModalOpen(true)}
              style={[styles.mobileFooterBtn, styles.actionBtnPrimary]}
            >
              <Icon name="FileText" size={12} color={theme.colors.accent} />
              <Text numberOfLines={1} style={styles.actionBtnText}>
                {t("progressReport.viewMarkdownAction")}
              </Text>
            </Pressable>
            <Pressable
              testID="progress-report-open-tasks-btn"
              accessibilityRole="button"
              accessibilityLabel={t("progressReport.openTasksAction")}
              onPress={() => handleOpenTasks(null)}
              style={styles.mobileFooterBtn}
            >
              <Icon name="ListChecks" size={12} color={theme.colors.foregroundMuted} />
              <Text numberOfLines={1} style={styles.actionBtnText}>
                {t("progressReport.openTasksAction")}
              </Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <View style={styles.headerRow}>
            <View style={styles.titleGroup}>
              <Icon name="FileText" size={14} color={theme.colors.accent} />
              <Text numberOfLines={1} style={styles.titleText}>
                {payload.title}
              </Text>
              {timeLabel ? <Text style={styles.timeText}>{timeLabel}</Text> : null}
              <View testID="progress-report-pending-badge" style={styles.pendingBadge}>
                {hasPendingDecisions ? (
                  <Icon name="AlertTriangle" size={10} color={theme.colors.statusWarning} />
                ) : null}
                <Text numberOfLines={1} style={styles.pendingBadgeText}>
                  {desktopPendingLabel}
                </Text>
              </View>
            </View>

            <View style={styles.headerActions}>
              <Pressable
                testID="progress-report-open-md-btn"
                accessibilityRole="button"
                accessibilityLabel={t("progressReport.viewMarkdownAction")}
                onPress={() => setModalOpen(true)}
                style={[styles.actionBtn, styles.actionBtnPrimary]}
              >
                <Icon name="FileText" size={11} color={theme.colors.accent} />
                <Text style={styles.actionBtnText}>{t("progressReport.viewMarkdownAction")}</Text>
              </Pressable>
              <Pressable
                testID="progress-report-open-tasks-btn"
                accessibilityRole="button"
                accessibilityLabel={t("progressReport.openTasksAction")}
                onPress={() => handleOpenTasks(null)}
                style={styles.actionBtn}
              >
                <Icon name="ListChecks" size={11} color={theme.colors.foregroundMuted} />
                <Text style={styles.actionBtnText}>{t("progressReport.openTasksAction")}</Text>
              </Pressable>
            </View>
          </View>

          <View testID="progress-report-desktop-table" style={styles.desktopTable}>
            <View style={styles.tableHeaderRow}>
              <View style={styles.colTitle}>
                <Text numberOfLines={1} style={styles.tableHeaderText}>
                  {t("progressReport.colWorkstream")}
                </Text>
              </View>
              <View style={styles.colStatus}>
                <Text numberOfLines={1} style={styles.tableHeaderText}>
                  {t("progressReport.colStatus")}
                </Text>
              </View>
              <View style={styles.colDone}>
                <Text numberOfLines={1} style={styles.tableHeaderText}>
                  {t("progressReport.colDone")}
                </Text>
              </View>
              <View style={styles.colCurrent}>
                <Text numberOfLines={1} style={styles.tableHeaderText}>
                  {t("progressReport.colCurrent")}
                </Text>
              </View>
              <View style={styles.colNext}>
                <Text numberOfLines={1} style={styles.tableHeaderText}>
                  {t("progressReport.colNext")}
                </Text>
              </View>
            </View>

            {payload.items.map((entry, idx) => {
              const toneColor = resolveStatusToneColor(entry.statusTone, theme);
              return (
                <View
                  key={`pr-d-${idx}-${entry.taskId ?? entry.title}`}
                  testID={`progress-report-desktop-row-${idx}`}
                  style={styles.tableRow}
                >
                  <View style={styles.colTitle}>
                    <View style={styles.titleWithPr}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={entry.title}
                        onPress={() => handleOpenTasks(entry.taskId ?? null)}
                        style={{ flexShrink: 1, minWidth: 0 }}
                      >
                        <Text numberOfLines={1} style={styles.tableTitleText}>
                          {entry.title}
                        </Text>
                      </Pressable>
                      {renderPrButton(entry)}
                    </View>
                  </View>
                  <View style={styles.colStatus}>
                    <View style={[styles.statusPill, { borderColor: toneColor }]}>
                      <Text numberOfLines={1} style={[styles.statusPillText, { color: toneColor }]}>
                        {entry.statusLabel}
                      </Text>
                    </View>
                  </View>
                  <View style={styles.colDone}>
                    <Text numberOfLines={1} style={styles.tableCellText}>
                      {entry.done || "-"}
                    </Text>
                  </View>
                  <View style={styles.colCurrent}>
                    <Text numberOfLines={1} style={styles.tableCellPrimary}>
                      {entry.current || "-"}
                    </Text>
                  </View>
                  <View style={styles.colNext}>
                    <Text numberOfLines={1} style={styles.tableCellText}>
                      {entry.next || "-"}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>
        </>
      )}

      <ProgressReportModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        botId={payload.botId}
        fileName={payload.fileName}
        title={payload.title}
        hostId={hostId}
        actorMemberId={resolvedActorMemberId}
        theme={theme}
        layout={{ width: effectiveWidth }}
      />
    </View>
  );
});
