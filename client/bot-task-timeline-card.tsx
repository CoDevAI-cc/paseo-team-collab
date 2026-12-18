import React, { memo, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type {
  BotTaskPriority,
  BotTaskStatus,
  BotTaskTimelineCardAction,
  BotTaskTimelineCardData,
} from "../shared/contracts.js";
import {
  getActiveTeamCollabBot,
  getTeamCollabHosts,
  openHostBotWorkbench,
  requestFocusBotTask,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { useEnsureSidebarDeviceSettingsBridge } from "./web.js";

export function getBotTaskStatusLabelKey(status: BotTaskStatus) {
  if (status === "in_progress") return "bots.tasksStatusInProgress" as const;
  if (status === "waiting") return "bots.tasksStatusWaiting" as const;
  if (status === "blocked") return "bots.tasksStatusBlocked" as const;
  if (status === "done") return "bots.tasksStatusDone" as const;
  if (status === "cancelled") return "bots.tasksStatusCancelled" as const;
  return "bots.tasksStatusPending" as const;
}

export function getBotTaskPriorityLabelKey(priority: BotTaskPriority) {
  if (priority === "urgent") return "bots.tasksPriorityUrgent" as const;
  if (priority === "high") return "bots.tasksPriorityHigh" as const;
  if (priority === "low") return "bots.tasksPriorityLow" as const;
  return "bots.tasksPriorityNormal" as const;
}

export function getBotTaskStatusTone(status: BotTaskStatus, theme: PluginTheme): string {
  if (status === "done") return theme.colors.statusSuccess;
  if (status === "blocked") return theme.colors.statusDanger;
  if (status === "waiting") return theme.colors.statusWarning;
  if (status === "in_progress") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

function getActionLabelKey(action: BotTaskTimelineCardAction) {
  if (action === "auto_created") return "bots.taskCardActionAutoCreated" as const;
  if (action === "status_changed") return "bots.taskCardActionStatusChanged" as const;
  if (action === "reassigned") return "bots.taskCardActionReassigned" as const;
  if (action === "deliverable_added") return "bots.taskCardActionDeliverableAdded" as const;
  if (action === "dispatched_to_bot") return "bots.taskCardActionDispatched" as const;
  return "bots.taskCardActionCreated" as const;
}

function formatCompactTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export type BotTaskTimelineCardProps = PluginTimelineItemProps<BotTaskTimelineCardData> & {
  hostId?: string | null;
  onLocateTask?: (botId: string, taskId: string) => void;
};

export const BotTaskTimelineCard = memo(function BotTaskTimelineCard(
  props: BotTaskTimelineCardProps,
) {
  const { item, theme, hostId, onLocateTask } = props;
  const payload = item.data;
  useEnsureSidebarDeviceSettingsBridge();
  const { t } = useTeamCollabTranslation();
  const [expanded, setExpanded] = useState(false);

  const mono = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });
  const statusTone = getBotTaskStatusTone(payload.status, theme);
  const statusLabel = t(getBotTaskStatusLabelKey(payload.status));
  const prevStatusLabel = payload.previousStatus
    ? t(getBotTaskStatusLabelKey(payload.previousStatus))
    : null;
  const statusDisplay =
    prevStatusLabel && payload.previousStatus !== payload.status
      ? `${prevStatusLabel} -> ${statusLabel}`
      : statusLabel;
  const actionLabel = t(getActionLabelKey(payload.action));

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderLeftWidth: 3,
          borderLeftColor: statusTone,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          marginVertical: 3,
          gap: 6,
        },
        compactRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        toggleArea: {
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        actionTag: {
          fontSize: 11,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
          flexShrink: 0,
        },
        titleText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
          flex: 1,
          minWidth: 0,
        },
        statusPill: {
          borderWidth: 1,
          borderColor: statusTone,
          backgroundColor: theme.colors.surface0,
          borderRadius: 999,
          paddingHorizontal: 7,
          paddingVertical: 2,
          flexShrink: 0,
        },
        statusPillText: {
          fontSize: 10,
          fontWeight: "600",
          color: statusTone,
        },
        autoBadge: {
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 4,
          paddingHorizontal: 5,
          paddingVertical: 1,
          backgroundColor: theme.colors.surface0,
          flexShrink: 0,
        },
        autoBadgeText: {
          fontSize: 10,
          color: theme.colors.foregroundMuted,
        },
        locateBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          borderRadius: 6,
          paddingHorizontal: 7,
          paddingVertical: 3,
          flexShrink: 0,
        },
        locateBtnText: {
          fontSize: 11,
          fontWeight: "500",
          color: theme.colors.foreground,
        },
        detailBox: {
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.border,
          paddingTop: 6,
          gap: 4,
        },
        detailMetaRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        },
        monoMeta: {
          fontFamily: mono,
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        detailText: {
          fontSize: 12,
          color: theme.colors.foreground,
        },
        blockedText: {
          fontSize: 11,
          color: theme.colors.statusDanger,
        },
        deliverableRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        },
      }),
    [mono, statusTone, theme],
  );

  const handleLocate = () => {
    if (onLocateTask) {
      onLocateTask(payload.botId, payload.taskId);
      return;
    }
    const active = getActiveTeamCollabBot();
    const resolvedHostId =
      hostId?.trim() ||
      active?.hostId ||
      getTeamCollabHosts()[0]?.hostId ||
      "local";
    requestFocusBotTask({
      hostId: resolvedHostId,
      botId: payload.botId,
      taskId: payload.taskId,
    });
    if (!active || active.botId !== payload.botId || active.hostId !== resolvedHostId) {
      openHostBotWorkbench({
        hostId: resolvedHostId,
        botId: payload.botId,
        inspectorTab: "tasks",
        focusTaskId: payload.taskId,
      });
    }
  };

  return (
    <View testID={`bot-task-timeline-card-${payload.taskId}`} style={styles.card}>
      <View style={styles.compactRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={payload.title}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((prev) => !prev)}
          style={styles.toggleArea}
        >
          <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            size={12}
            color={theme.colors.foregroundMuted}
          />
          <Icon name="ListChecks" size={13} color={statusTone} />
          <Text style={styles.actionTag}>{actionLabel}</Text>
          <Text numberOfLines={1} style={styles.titleText}>
            {payload.title}
          </Text>
          {payload.autoCreated ? (
            <View style={styles.autoBadge}>
              <Text style={styles.autoBadgeText}>{t("bots.tasksAutoBadge")}</Text>
            </View>
          ) : null}
          <View style={styles.statusPill}>
            <Text style={styles.statusPillText}>{statusDisplay}</Text>
          </View>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("bots.taskCardLocateAction")}
          hitSlop={4}
          onPress={handleLocate}
          style={styles.locateBtn}
        >
          <Icon name="ExternalLink" size={11} color={theme.colors.foregroundMuted} />
          <Text style={styles.locateBtnText}>{t("bots.taskCardLocateAction")}</Text>
        </Pressable>
      </View>

      {expanded ? (
        <View testID={`bot-task-timeline-detail-${payload.taskId}`} style={styles.detailBox}>
          <View style={styles.detailMetaRow}>
            <Text style={styles.monoMeta}>{payload.taskId}</Text>
            <Text style={styles.monoMeta}>
              {t(getBotTaskPriorityLabelKey(payload.priority))}
            </Text>
            {payload.eventAt ? (
              <Text style={styles.monoMeta}>{formatCompactTime(payload.eventAt)}</Text>
            ) : null}
          </View>
          {payload.summarySnippet ? (
            <Text style={styles.detailText}>{payload.summarySnippet}</Text>
          ) : null}
          {payload.blockedReason ? (
            <Text style={styles.blockedText}>
              {t("bots.tasksBlockedLabel", { reason: payload.blockedReason })}
            </Text>
          ) : null}
          {payload.deliverablesPreview.map((deliv, index) => (
            <View key={`${deliv.kind}:${deliv.ref}:${index}`} style={styles.deliverableRow}>
              <Icon
                name={deliv.kind === "pr" ? "GitPullRequest" : "FileText"}
                size={11}
                color={theme.colors.accent}
              />
              <Text
                numberOfLines={1}
                style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}
              >
                {deliv.label !== deliv.ref ? `${deliv.label} (${deliv.ref})` : deliv.ref}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});
