import React, { memo, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type {
  BotGraphEdgeItemSummary,
  BotRuntimeStatus,
  BotTaskDeliverableKind,
  BotTaskLinkRuntimeStatus,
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

const BOT_TASK_STATUS_KEYS = {
  pending: "bots.tasksStatusPending",
  in_progress: "bots.tasksStatusInProgress",
  waiting: "bots.tasksStatusWaiting",
  blocked: "bots.tasksStatusBlocked",
  done: "bots.tasksStatusDone",
  cancelled: "bots.tasksStatusCancelled",
} as const satisfies Record<BotTaskStatus, string>;

const BOT_RUNTIME_STATUS_KEYS = {
  idle: "botGraph.runtimeStatusIdle",
  running: "botGraph.runtimeStatusRunning",
  waiting_permission: "botGraph.runtimeStatusWaitingPermission",
  needs_input: "botGraph.runtimeStatusNeedsInput",
  delegation_waiting: "botGraph.runtimeStatusDelegationWaiting",
  unread: "botGraph.runtimeStatusUnread",
  error: "botGraph.runtimeStatusError",
  paused: "botGraph.runtimeStatusPaused",
} as const satisfies Record<BotRuntimeStatus, string>;

const AGENT_RUNTIME_STATUS_KEYS = {
  initializing: "botGraph.runtimeStatusInitializing",
  running: "botGraph.runtimeStatusRunning",
  waiting_permission: "botGraph.runtimeStatusWaitingPermission",
  needs_input: "botGraph.runtimeStatusNeedsInput",
  idle: "botGraph.runtimeStatusIdle",
  completed: "botGraph.runtimeStatusCompleted",
  failed: "botGraph.runtimeStatusFailed",
  aborted: "botGraph.runtimeStatusAborted",
  canceled: "botGraph.runtimeStatusCanceled",
  closed: "botGraph.runtimeStatusClosed",
  archived: "botGraph.runtimeStatusArchived",
  unknown: "botGraph.runtimeStatusUnknown",
} as const satisfies Record<BotTaskLinkRuntimeStatus, string>;

const GRAPH_EDGE_ITEM_KIND_KEYS = {
  task: "botGraph.edgeItemKindTask",
  delegation: "botGraph.edgeItemKindDelegation",
  event: "botGraph.edgeItemKindEvent",
  handoff: "botGraph.edgeItemKindHandoff",
} as const satisfies Record<BotGraphEdgeItemSummary["kind"], string>;

const DELIVERABLE_KIND_KEYS = {
  pr: "bots.tasksDeliverableKindPr",
  commit: "bots.tasksDeliverableKindCommit",
  file: "bots.tasksDeliverableKindFile",
  openspec: "bots.tasksDeliverableKindOpenspec",
  url: "bots.tasksDeliverableKindUrl",
  artifact: "bots.tasksDeliverableKindArtifact",
  note: "bots.tasksDeliverableKindNote",
} as const satisfies Record<BotTaskDeliverableKind, string>;

const ANY_STATUS_LABEL_KEYS = {
  ...BOT_TASK_STATUS_KEYS,
  ...BOT_RUNTIME_STATUS_KEYS,
  ...AGENT_RUNTIME_STATUS_KEYS,
  ok: "botGraph.runtimeStatusCompleted",
  succeeded: "botGraph.runtimeStatusCompleted",
  handed_off: "handoff.statusHandedOff",
  claimed: "handoff.statusClaimed",
  changes_requested: "handoff.statusChangesRequested",
  queued: "botGraph.triggerStatusQueued",
  skipped: "botGraph.triggerStatusSkipped",
  skipped_quiet_hours: "botGraph.triggerStatusSkippedQuietHours",
  skipped_cooldown: "botGraph.triggerStatusSkippedCooldown",
  blocked_budget: "botGraph.triggerStatusBlockedBudget",
  blocked_rate_limit: "botGraph.triggerStatusBlockedRateLimit",
  blocked_paused: "botGraph.triggerStatusBlockedPaused",
} as const;

export function getBotTaskStatusLabelKey(status: BotTaskStatus) {
  return BOT_TASK_STATUS_KEYS[status];
}

export function getBotRuntimeStatusLabelKey(status: BotRuntimeStatus) {
  return BOT_RUNTIME_STATUS_KEYS[status];
}

export function getAgentRuntimeStatusLabelKey(status: BotTaskLinkRuntimeStatus) {
  return AGENT_RUNTIME_STATUS_KEYS[status];
}

export function getGraphEdgeItemKindLabelKey(kind: BotGraphEdgeItemSummary["kind"]) {
  return GRAPH_EDGE_ITEM_KIND_KEYS[kind];
}

export function getDeliverableKindLabelKey(kind: BotTaskDeliverableKind) {
  return DELIVERABLE_KIND_KEYS[kind];
}

export type AnyStatusLabelKey = (typeof ANY_STATUS_LABEL_KEYS)[keyof typeof ANY_STATUS_LABEL_KEYS];

export function getAnyBotOrTaskStatusLabelKey(status: string): AnyStatusLabelKey | null {
  const normalized = status.trim().toLowerCase();
  if (Object.hasOwn(ANY_STATUS_LABEL_KEYS, normalized)) {
    return ANY_STATUS_LABEL_KEYS[normalized as keyof typeof ANY_STATUS_LABEL_KEYS];
  }
  return null;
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
  if (action === "progress_note") return "bots.taskCardActionProgressNote" as const;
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
  const compactRowText =
    payload.action === "progress_note" && payload.summarySnippet?.trim()
      ? `${payload.title} · ${payload.summarySnippet.trim()}`
      : payload.title;

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          backgroundColor: theme.colors.surface1,
          borderWidth: 0,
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
        statusDot: {
          width: 7,
          height: 7,
          borderRadius: 4,
          backgroundColor: statusTone,
          flexShrink: 0,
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
      hostId?.trim() || active?.hostId || getTeamCollabHosts()[0]?.hostId || "local";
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
          <View style={styles.statusDot} />
          <Text style={styles.actionTag}>{actionLabel}</Text>
          <Text numberOfLines={1} style={styles.titleText}>
            {compactRowText}
          </Text>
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
            <Text style={styles.monoMeta}>{t(getBotTaskPriorityLabelKey(payload.priority))}</Text>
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
