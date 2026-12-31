import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  openExternalUrl,
  type PluginHostProps,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  Loading,
  Modal,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  formatTaskDurationCompact,
  normalizeAcceptanceCriteria,
  resolveThreadWaitingDurationMs,
  SYSTEM_BOT_DEFAULT_EMAIL,
  type BotGraphPendingPermissionEntry,
  type BotGraphTaskFlowNode,
  type BotGraphTaskFlowPayload,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyHandoffTargetNode,
  type BotGraphTopologyMemberNode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyTaskNode,
  type BotGraphTopologyThreadNode,
  type BotGraphTopologyTriggerNode,
  type BotGraphTopologyWorkspaceGroup,
  type BotTaskCompletedItem,
  type BotTaskDelegationRun,
  type BotTaskDetail,
  type BotTaskExecutionProgress,
  type BotTaskExecutorKind,
  type BotTaskProgress,
  type TriagePermissionSummary,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import { truncateCodePoints } from "../shared/turn-classifier.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import { BotTaskDecisionsSection } from "./bot-task-decisions-section.js";
import {
  formatOutgoingSummaryLabel,
  formatScheduleClockBadge,
  filterCleanUpcomingSchedules,
  sanitizeLiveText,
} from "./bot-graph-live-model.js";
import {
  buildMemberLifecycleSegments,
  formatTriggerDisplayTitle,
  formatWorkspaceLabel,
  getGraphThreadKindLabelKey,
  getGraphThreadLifecycleLabelKey,
  getTopologyEdgeKindLabelKey,
  getTriggerSourceKindLabelKey,
  getTriggerStatusLabelKey,
} from "./bot-topology-view.js";
import {
  getAgentRuntimeStatusLabelKey,
  getAnyBotOrTaskStatusLabelKey,
  getBotRuntimeStatusLabelKey,
  getBotTaskStatusLabelKey,
  getBotTaskStatusTone,
  getGraphEdgeItemKindLabelKey,
} from "./bot-task-timeline-card.js";
import {
  getCachedBotName,
  getTeamCollabHostEntry,
  openAgentWithHistory,
  openHostBotWorkbench,
  openWorkspaceWithHistory,
} from "./host-registry.js";
import { InPlacePermissionPanel } from "./in-place-actions.js";
import { translateCount, useTeamCollabTranslation } from "./messages.js";

export type BotGraphSelection =
  | { kind: "member"; member: BotGraphTopologyMemberNode }
  | { kind: "trigger"; trigger: BotGraphTopologyTriggerNode }
  | { kind: "bot"; bot: BotGraphTopologyBotNode }
  | { kind: "bot_schedules"; bot: BotGraphTopologyBotNode }
  | { kind: "bot_blocked"; bot: BotGraphTopologyBotNode; focusRootTaskId?: string | null }
  | { kind: "thread"; thread: BotGraphTopologyThreadNode }
  | { kind: "topology_task"; task: BotGraphTopologyTaskNode }
  | { kind: "handoff_target"; target: BotGraphTopologyHandoffTargetNode }
  | { kind: "workspace"; workspace: BotGraphTopologyWorkspaceGroup }
  | { kind: "agent"; agent: BotGraphTopologyAgentSummary }
  | { kind: "archived_agents"; workspace: BotGraphTopologyWorkspaceGroup }
  | { kind: "edge"; edge: BotGraphTopologyEdge; sourceEdges?: readonly BotGraphTopologyEdge[] }
  | { kind: "task_node"; task: BotGraphTaskFlowNode };

export interface BotGraphDetailDrawerProps {
  selection: BotGraphSelection | null;
  hostId: string;
  actorMemberId: string | null;
  topology: BotGraphTopologyPayload | null;
  flow: BotGraphTaskFlowPayload | null;
  wideDesktop: boolean;
  theme: PluginHostProps["theme"];
  layout: PluginHostProps["layout"];
  navigation?: PluginScreenProps["navigation"];
  onClose(): void;
  onOpenTaskFlow(rootTaskId: string | readonly string[], taskId?: string | null): void;
  onLocateInTopology(params: {
    rootTaskId?: string | null;
    rootTaskIds?: readonly string[] | null;
    nodeKey?: string | null;
  }): void;
  onOpenTriggersTab?(): void;
  onPermissionCompleted(): void;
}

function isHttpUrl(ref: string): boolean {
  return /^https?:\/\//i.test(ref.trim());
}

interface BlockedHostBotOption {
  readonly botId: string;
  readonly name: string;
  readonly shortName: string | null;
  readonly scope: "personal" | "team";
  readonly canEdit: boolean | null;
}

interface PendingBlockedRetryEntry {
  readonly hostId: string;
  readonly taskId: string;
  readonly rootTaskId: string;
  readonly title: string;
  readonly originalOwnerBotId: string;
  readonly targetOwnerBotId: string;
  readonly retainedBlockedReason: string | null;
  readonly note: string;
  readonly errorMsg: string;
  readonly parentTaskCompleted: boolean;
  readonly drawerBotId: string;
}

interface DispatchedBlockedThreadEntry {
  readonly hostId: string;
  readonly taskId: string;
  readonly rootTaskId: string;
  readonly title: string;
  readonly botId: string;
  readonly botName: string;
  readonly threadId: string;
  readonly drawerBotId: string;
}

const MAX_BLOCKED_TASK_PERM_PREFETCH = 15;

function buildBlockedDispatchPromptNote(params: {
  blockedReason: string | null | undefined;
  note: string | null | undefined;
}): string | undefined {
  const parts: string[] = [];
  const reason = params.blockedReason?.trim();
  const userNote = params.note?.trim();
  if (reason) {
    parts.push(`Original blocked reason: ${reason}`);
  }
  if (userNote) {
    parts.push(`Note: ${userNote}`);
  }
  if (parts.length === 0) return undefined;
  return truncateCodePoints(parts.join("\n"), 2000);
}

function computeExecutionTotals(exec: BotTaskExecutionProgress | undefined): {
  active: number;
  done: number;
  failed: number;
  total: number;
} {
  if (!exec) {
    return { active: 0, done: 0, failed: 0, total: 0 };
  }
  const active = exec.agentActive + exec.delegationActive + exec.handoffActive;
  const done = exec.agentTerminal + exec.delegationSettled + exec.handoffSettled;
  const failed = exec.agentFailed + exec.delegationFailed;
  return { active, done, failed, total: active + done };
}

function getRatioPct(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

function getDrawerExecutorMeta(kind: BotTaskExecutorKind) {
  if (kind === "bot") {
    return { icon: "Bot" as const, labelKey: "bots.tasksExecutorBot" as const };
  }
  if (kind === "agent") {
    return { icon: "Terminal" as const, labelKey: "bots.tasksExecutorAgent" as const };
  }
  if (kind === "member") {
    return { icon: "Users" as const, labelKey: "bots.tasksExecutorMember" as const };
  }
  return { icon: "CheckSquare" as const, labelKey: "bots.tasksExecutorSelf" as const };
}

function getDrawerSecondaryExecutorLabelKey(kind: BotTaskExecutorKind) {
  if (kind === "agent") return "bots.tasksExecutorSecondaryAgent" as const;
  if (kind === "bot") return "bots.tasksExecutorSecondaryBot" as const;
  if (kind === "member") return "bots.tasksExecutorSecondaryMember" as const;
  return null;
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function resolveAgentWorkspaceOwnerMeta(params: {
  agent: BotGraphTopologyAgentSummary;
  workspace?: BotGraphTopologyWorkspaceGroup | null;
  topology: BotGraphTopologyPayload | null;
}): WorkspaceOwnerMetadata | null {
  const { agent, workspace, topology } = params;
  if (agent.ownerBotId) {
    const ownerBot = topology?.bots.find((b) => b.botId === agent.ownerBotId) ?? null;
    if (ownerBot) {
      return {
        id: `bot:${ownerBot.botId}`,
        kind: "bot",
        name: ownerBot.name,
        email: SYSTEM_BOT_DEFAULT_EMAIL,
        assignedAt: topology?.generatedAt ?? "",
      };
    }
  }
  if (workspace?.ownerId) {
    if (workspace.ownerId.startsWith("bot:")) {
      const botId = workspace.ownerId.slice(4);
      const bot = topology?.bots.find((b) => b.botId === botId) ?? null;
      return {
        id: workspace.ownerId,
        kind: "bot",
        name: bot?.name ?? workspace.ownerName ?? botId,
        email: SYSTEM_BOT_DEFAULT_EMAIL,
        assignedAt: topology?.generatedAt ?? "",
      };
    }
    return {
      id: workspace.ownerId,
      kind: "member",
      name: workspace.ownerName ?? workspace.ownerId,
      email: "",
      assignedAt: topology?.generatedAt ?? "",
    };
  }
  return null;
}

export function BotGraphDetailDrawer({
  selection,
  hostId,
  actorMemberId,
  topology,
  flow,
  wideDesktop,
  theme,
  layout,
  navigation,
  onClose,
  onOpenTaskFlow,
  onLocateInTopology,
  onOpenTriggersTab,
  onPermissionCompleted,
}: BotGraphDetailDrawerProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();

  const [taskDetail, setTaskDetail] = useState<BotTaskDetail | null>(null);
  const [taskCanEdit, setTaskCanEdit] = useState(false);
  const [taskDetailForKey, setTaskDetailForKey] = useState<string | null>(null);
  const [loadingTaskDetail, setLoadingTaskDetail] = useState(false);
  const [detailRefreshTick, setDetailRefreshTick] = useState(0);
  const [blockedShowAllForBot, setBlockedShowAllForBot] = useState(false);
  const [blockedHostBotsState, setBlockedHostBotsState] = useState<{
    key: string;
    items: BlockedHostBotOption[];
  }>({ key: "", items: [] });
  const [blockedTaskPermState, setBlockedTaskPermState] = useState<{
    key: string;
    canEditById: Record<string, boolean>;
    reasonById: Record<string, string | null>;
  }>({ key: "", canEditById: {}, reasonById: {} });
  const [blockedActionPanel, setBlockedActionPanel] = useState<{
    taskId: string;
    mode: "handoff" | "confirm_cancel";
  } | null>(null);
  const [handoffTargetBotId, setHandoffTargetBotId] = useState("");
  const [handoffNote, setHandoffNote] = useState("");
  const [blockedMutatingTaskId, setBlockedMutatingTaskId] = useState<string | null>(null);
  const [blockedInlineErrors, setBlockedInlineErrors] = useState<Record<string, string>>({});
  const [pendingBlockedRetries, setPendingBlockedRetries] = useState<
    Record<string, PendingBlockedRetryEntry>
  >({});
  const [dispatchedBlockedThreads, setDispatchedBlockedThreads] = useState<
    Record<string, DispatchedBlockedThreadEntry>
  >({});

  const mountedRef = useRef(true);
  const taskDetailSeqRef = useRef(0);
  const blockedBotsSeqRef = useRef(0);
  const blockedPermSeqRef = useRef(0);
  const prevTaskKeyRef = useRef<string | null>(null);
  const prevActorMemberIdRef = useRef<string | null>(actorMemberId);
  const prevBlockedContextKeyRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  let selectedTaskId: string | null = null;
  if (selection?.kind === "task_node" || selection?.kind === "topology_task") {
    selectedTaskId = selection.task.taskId;
  }
  const activeTaskKey = selectedTaskId ? `${hostId}:${selectedTaskId}` : null;

  useEffect(() => {
    const seq = ++taskDetailSeqRef.current;
    const isSameTaskKey = prevTaskKeyRef.current === activeTaskKey;
    const isSameActor = prevActorMemberIdRef.current === actorMemberId;
    prevTaskKeyRef.current = activeTaskKey;
    prevActorMemberIdRef.current = actorMemberId;
    if (!isSameTaskKey) {
      setTaskDetail(null);
      setTaskCanEdit(false);
      setTaskDetailForKey(null);
    } else if (!isSameActor) {
      setTaskCanEdit(false);
    }
    if (!selectedTaskId || !hostId) {
      setLoadingTaskDetail(false);
      return;
    }
    const hostEntry = getTeamCollabHostEntry(hostId);
    if (!hostEntry?.getBotTask) {
      setLoadingTaskDetail(false);
      return;
    }
    setLoadingTaskDetail(true);
    void hostEntry
      .getBotTask({
        actorMemberId: actorMemberId ?? undefined,
        taskId: selectedTaskId,
      })
      .then((res) => {
        if (!mountedRef.current || seq !== taskDetailSeqRef.current) return;
        setTaskDetail(res.found && res.detail ? res.detail : null);
        setTaskCanEdit(Boolean(res.found && res.canEdit));
        setTaskDetailForKey(activeTaskKey);
      })
      .catch(() => {
        if (!mountedRef.current || seq !== taskDetailSeqRef.current) return;
        setTaskDetail(null);
        setTaskCanEdit(false);
        setTaskDetailForKey(activeTaskKey);
      })
      .finally(() => {
        if (mountedRef.current && seq === taskDetailSeqRef.current) {
          setLoadingTaskDetail(false);
        }
      });
  }, [activeTaskKey, hostId, selectedTaskId, actorMemberId, detailRefreshTick]);

  const activeDetail = activeTaskKey && taskDetailForKey === activeTaskKey ? taskDetail : null;
  const activeTaskCanEdit =
    activeTaskKey && taskDetailForKey === activeTaskKey ? taskCanEdit : false;
  const activeHostEntry = hostId ? getTeamCollabHostEntry(hostId) : null;

  const isBlockedSelection = selection?.kind === "bot_blocked";
  const blockedDrawerBotId = isBlockedSelection ? selection.bot.botId : null;
  const blockedFocusRootTaskId = isBlockedSelection
    ? selection.focusRootTaskId?.trim() || null
    : null;
  const blockedContextKey = isBlockedSelection
    ? `${hostId}\0${actorMemberId ?? ""}\0${blockedDrawerBotId ?? ""}\0${blockedFocusRootTaskId ?? ""}`
    : null;
  const blockedActorKey = `${hostId}\0${actorMemberId ?? ""}`;

  useEffect(() => {
    if (prevBlockedContextKeyRef.current === blockedContextKey) return;
    prevBlockedContextKeyRef.current = blockedContextKey;
    setBlockedShowAllForBot(false);
    setBlockedActionPanel(null);
    setHandoffTargetBotId("");
    setHandoffNote("");
  }, [blockedContextKey]);

  useEffect(() => {
    const seq = ++blockedBotsSeqRef.current;
    if (!isBlockedSelection || !hostId || !actorMemberId?.trim()) {
      return;
    }
    const hostEntry = getTeamCollabHostEntry(hostId);
    if (!hostEntry?.listBots) {
      return;
    }
    void hostEntry
      .listBots({ actorMemberId })
      .then((res) => {
        if (!mountedRef.current || seq !== blockedBotsSeqRef.current) return;
        const items: BlockedHostBotOption[] = res.bots.map((item) => ({
          botId: item.bot.id,
          name: item.bot.name,
          shortName: item.bot.shortName ?? null,
          scope: item.bot.scope,
          canEdit: Boolean(item.canEdit),
        }));
        setBlockedHostBotsState({ key: blockedActorKey, items });
      })
      .catch(() => {
        if (!mountedRef.current || seq !== blockedBotsSeqRef.current) return;
        setBlockedHostBotsState({ key: blockedActorKey, items: [] });
      });
  }, [isBlockedSelection, hostId, actorMemberId, blockedActorKey]);

  const activeBlockedHostBots =
    blockedHostBotsState.key === blockedActorKey ? blockedHostBotsState.items : [];
  const activeBlockedHostBotById = new Map<string, BlockedHostBotOption>(
    activeBlockedHostBots.map((item) => [item.botId, item]),
  );
  const blockedTaskLookupKey = isBlockedSelection
    ? (topology?.tasks ?? [])
        .filter(
          (tk) =>
            tk.status === "blocked" &&
            (tk.ownerBotId === blockedDrawerBotId ||
              (blockedFocusRootTaskId !== null && tk.rootTaskId === blockedFocusRootTaskId)),
        )
        .slice(0, MAX_BLOCKED_TASK_PERM_PREFETCH)
        .map((tk) => `${tk.taskId}:${tk.ownerBotId}`)
        .join(",")
    : "";

  useEffect(() => {
    const seq = ++blockedPermSeqRef.current;
    if (!isBlockedSelection || !hostId || !actorMemberId?.trim() || !blockedTaskLookupKey) {
      return;
    }
    const hostEntry = getTeamCollabHostEntry(hostId);
    if (!hostEntry?.getBotTask) {
      return;
    }
    const pairs = blockedTaskLookupKey
      .split(",")
      .filter(Boolean)
      .map((entry) => {
        const idx = entry.indexOf(":");
        return { taskId: entry.slice(0, idx), ownerBotId: entry.slice(idx + 1) };
      });
    const hostBotMap = new Map<string, BlockedHostBotOption>(
      (blockedHostBotsState.key === blockedActorKey ? blockedHostBotsState.items : []).map(
        (item) => [item.botId, item],
      ),
    );
    const toFetch = pairs.filter((pair) => hostBotMap.get(pair.ownerBotId)?.canEdit !== true);
    if (toFetch.length === 0) {
      return;
    }
    void Promise.all(
      toFetch.map(async (pair) => {
        try {
          const res = await hostEntry.getBotTask!({
            actorMemberId,
            taskId: pair.taskId,
          });
          return {
            taskId: pair.taskId,
            canEdit: Boolean(res.found && res.canEdit),
            blockedReason: res.found && res.detail ? (res.detail.task.blockedReason ?? null) : null,
          };
        } catch {
          return { taskId: pair.taskId, canEdit: false, blockedReason: null };
        }
      }),
    ).then((results) => {
      if (!mountedRef.current || seq !== blockedPermSeqRef.current) return;
      setBlockedTaskPermState((prev) => {
        const baseCanEdit = prev.key === blockedActorKey ? { ...prev.canEditById } : {};
        const baseReasons = prev.key === blockedActorKey ? { ...prev.reasonById } : {};
        results.forEach((r) => {
          baseCanEdit[r.taskId] = r.canEdit;
          if (r.blockedReason !== null) {
            baseReasons[r.taskId] = r.blockedReason;
          }
        });
        return { key: blockedActorKey, canEditById: baseCanEdit, reasonById: baseReasons };
      });
    });
  }, [
    isBlockedSelection,
    hostId,
    actorMemberId,
    blockedActorKey,
    blockedTaskLookupKey,
    blockedHostBotsState,
  ]);

  const activeBlockedTaskCanEditById =
    blockedTaskPermState.key === blockedActorKey ? blockedTaskPermState.canEditById : {};
  const activeBlockedTaskReasonById =
    blockedTaskPermState.key === blockedActorKey ? blockedTaskPermState.reasonById : {};

  if (!selection) {
    return null;
  }

  const formatStatusText = (rawStatus: string): string => {
    const key = getAnyBotOrTaskStatusLabelKey(rawStatus);
    return key ? t(key) : rawStatus.replace(/_/g, " ");
  };

  let headerTitle = t("botGraph.drawerTitle");
  if (selection.kind === "bot") {
    headerTitle = selection.bot.name;
  } else if (selection.kind === "bot_schedules") {
    headerTitle = t("botGraph.liveSchedulesDrawerTitle", {
      name: selection.bot.shortName?.trim() || selection.bot.name,
    });
  } else if (selection.kind === "bot_blocked") {
    headerTitle = t("botGraph.liveBlockedDrawerTitle", {
      name: selection.bot.shortName?.trim() || selection.bot.name,
    });
  } else if (selection.kind === "thread") {
    headerTitle = selection.thread.title || t("botGraph.threadNodeTitle");
  } else if (selection.kind === "topology_task") {
    headerTitle = selection.task.title;
  } else if (selection.kind === "handoff_target") {
    headerTitle = selection.target.label;
  } else if (selection.kind === "member") {
    headerTitle = selection.member.name;
  } else if (selection.kind === "trigger") {
    headerTitle = formatTriggerDisplayTitle(selection.trigger, t);
  } else if (selection.kind === "workspace") {
    headerTitle = formatWorkspaceLabel(selection.workspace);
  } else if (selection.kind === "agent") {
    headerTitle = selection.agent.title;
  } else if (selection.kind === "archived_agents") {
    headerTitle = `${formatWorkspaceLabel(selection.workspace)} (+${selection.workspace.archivedCount})`;
  } else if (selection.kind === "edge") {
    const isHistEdge =
      selection.edge.layer === "history_30d" || selection.edge.kind === "bot_bot_history_30d";
    headerTitle = isHistEdge ? t("botGraph.edgeHistoryTitle") : t("botGraph.edgeActiveTitle");
  } else if (selection.kind === "task_node") {
    headerTitle = selection.task.title;
  }

  const renderPermissionEntries = (
    entries: readonly BotGraphPendingPermissionEntry[],
    workspaceId: string | null,
    owner: WorkspaceOwnerMetadata | null,
  ) => {
    if (entries.length === 0) return null;
    return (
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionTitle, { color: theme.colors.statusWarning }]}>
          {t("botGraph.pendingPermissionsSection", { count: entries.length })}
        </Text>
        {entries.map((entry) => (
          <View
            key={`${entry.agentId}:${entry.permission.requestId}`}
            style={[
              styles.permCard,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.statusWarning },
            ]}
          >
            <InPlacePermissionPanel
              hostId={hostId}
              agentId={entry.agentId}
              workspaceId={workspaceId}
              permission={entry.permission}
              owner={owner}
              actingMemberId={actorMemberId}
              navigation={navigation}
              theme={theme}
              layout={layout}
              onCompleted={onPermissionCompleted}
            />
          </View>
        ))}
      </View>
    );
  };

  const renderPermissionList = (
    agentId: string,
    workspaceId: string | null,
    owner: WorkspaceOwnerMetadata | null,
    permissions: readonly TriagePermissionSummary[],
  ) =>
    renderPermissionEntries(
      permissions.map((permission) => ({ agentId, permission })),
      workspaceId,
      owner,
    );

  const resolveBotName = (targetBotId: string): string | undefined => {
    const cleanId = targetBotId.trim();
    if (!cleanId) return undefined;
    const fromTopo = topology?.bots.find((x) => x.botId === cleanId)?.name?.trim();
    if (fromTopo) return fromTopo;
    const fromLane = flow?.lanes.find((l) => l.botId === cleanId)?.botName?.trim();
    if (fromLane) return fromLane;
    const fromFlowTask = flow?.tasks.find((tk) => tk.ownerBotId === cleanId)?.ownerBotName?.trim();
    if (fromFlowTask) return fromFlowTask;
    return getCachedBotName(hostId, cleanId) ?? undefined;
  };

  const resolveGraphNodeLabel = (nodeKey: string): string => {
    const matchedBot = topology?.bots.find((b) => b.nodeKey === nodeKey);
    if (matchedBot) return matchedBot.name;
    const matchedThread = (topology?.threads ?? []).find((thr) => thr.nodeKey === nodeKey);
    if (matchedThread) return matchedThread.title;
    const matchedTask = (topology?.tasks ?? []).find((tk) => tk.nodeKey === nodeKey);
    if (matchedTask) return matchedTask.title;
    const matchedHandoff = (topology?.handoffTargets ?? []).find((ht) => ht.nodeKey === nodeKey);
    if (matchedHandoff) return matchedHandoff.label;
    for (const wg of topology?.workspaceGroups ?? []) {
      if (wg.nodeKey === nodeKey) return formatWorkspaceLabel(wg);
      const activeAg = wg.activeAgents.find((ag) => ag.nodeKey === nodeKey);
      if (activeAg) return activeAg.title;
      const archivedAg = wg.archivedAgents.find((ag) => ag.nodeKey === nodeKey);
      if (archivedAg) return archivedAg.title;
    }
    const matchedMember = topology?.members.find((m) => m.nodeKey === nodeKey);
    if (matchedMember) return matchedMember.name;
    const matchedTrigger = topology?.triggers.find((tr) => tr.nodeKey === nodeKey);
    if (matchedTrigger) return formatTriggerDisplayTitle(matchedTrigger, t);
    return nodeKey;
  };

  const renderDelegationRuns = (
    runs: readonly BotTaskDelegationRun[],
    labelKey: "bots.tasksDelegationInboundLabel" | "bots.tasksDelegationOutboundLabel",
  ) =>
    runs.map((run) => {
      const isFailed = run.status === "failed" || run.status === "canceled";
      return (
        <View
          key={`${labelKey}:${run.delegationId}`}
          style={[
            styles.itemCard,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: isFailed ? theme.colors.statusDanger : theme.colors.border,
            },
          ]}
        >
          <View style={styles.metaChips}>
            <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foreground }}>
              {`${t(labelKey)} · ${t("bots.tasksDelegationAttempt", { index: run.attemptIndex })}`}
            </Text>
            <Text
              style={{
                fontSize: 10,
                color: isFailed ? theme.colors.statusDanger : theme.colors.foregroundMuted,
              }}
            >
              {formatStatusText(run.status)}
            </Text>
            {run.verdict ? (
              <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.accent }}>
                {run.verdict}
              </Text>
            ) : null}
            {run.durationMs !== null && run.durationMs !== undefined ? (
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {formatTaskDurationCompact(run.durationMs)}
              </Text>
            ) : null}
            <Text
              style={{
                fontSize: 10,
                color: run.callbackDelivered
                  ? theme.colors.statusSuccess
                  : theme.colors.foregroundMuted,
              }}
            >
              {t(
                run.callbackDelivered
                  ? "bots.tasksDelegationCallbackDelivered"
                  : "bots.tasksDelegationCallbackPending",
              )}
            </Text>
          </View>
          {run.resultSummary ? (
            <Text numberOfLines={2} style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {run.resultSummary}
            </Text>
          ) : null}
        </View>
      );
    });

  const renderThreeSectionProgress = (input: {
    progress: BotTaskProgress | undefined;
    isSubtreePendingRollup: boolean;
    criteriaItems: ReturnType<typeof normalizeAcceptanceCriteria>;
    progressNoteEvents: NonNullable<BotTaskDetail["events"]>;
    childRows: ReadonlyArray<{
      taskId: string;
      title: string;
      status: BotGraphTaskFlowNode["status"];
      ownerBotId: string;
      driftState?: BotGraphTaskFlowNode["driftState"];
    }>;
    completedItems: BotTaskCompletedItem[];
    inboundRuns: readonly BotTaskDelegationRun[];
    outboundRuns: readonly BotTaskDelegationRun[];
  }) => {
    const subtree = input.progress?.subtree;
    const execTotals = computeExecutionTotals(input.progress?.execution);
    return (
      <>
        {/* Fixed 3-Section Layout: 1. Self Progress */}
        <View
          testID="bot-graph-drawer-section-self"
          style={[
            styles.progressSectionCard,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <Icon name="ListChecks" size={12} color={theme.colors.accent} />
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.drawerSectionSelf")}
              </Text>
            </View>
            {(input.progress?.self.acceptanceTotal ?? input.criteriaItems.length) > 0 ? (
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {t("bots.tasksChecklistProgress", {
                  done:
                    input.progress?.self.acceptanceDone ??
                    input.criteriaItems.filter((c) => c.done).length,
                  total: input.progress?.self.acceptanceTotal ?? input.criteriaItems.length,
                })}
              </Text>
            ) : null}
          </View>

          {loadingTaskDetail && !activeDetail ? <Loading /> : null}

          {input.criteriaItems.length > 0 ? (
            <View style={styles.sectionListGap}>
              {input.criteriaItems.map((criterion) => (
                <View key={criterion.id} style={styles.criterionRow}>
                  <Icon
                    name={criterion.done ? "CheckSquare" : "Square"}
                    size={12}
                    color={
                      criterion.done ? theme.colors.statusSuccess : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    testID={`bot-graph-drawer-criterion-${criterion.id}`}
                    style={{
                      flex: 1,
                      fontSize: 11,
                      color: theme.colors.foreground,
                    }}
                  >
                    {criterion.text}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {input.progressNoteEvents.length > 0 ? (
            <View style={styles.sectionListGap}>
              {input.progressNoteEvents.map((ev) => (
                <View
                  key={ev.eventId}
                  style={[
                    styles.noteCard,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
                    {ev.summary}
                  </Text>
                  <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                    {formatShortTime(ev.createdAt)}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {input.progressNoteEvents.length === 0 && input.progress?.self.lastNote ? (
            <View
              style={[
                styles.noteCard,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
                {input.progress.self.lastNote.text}
              </Text>
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {formatShortTime(input.progress.self.lastNote.at)}
              </Text>
            </View>
          ) : null}

          {!loadingTaskDetail &&
          input.criteriaItems.length === 0 &&
          input.progressNoteEvents.length === 0 &&
          !input.progress?.self.lastNote ? (
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {t("bots.tasksDetailEmptySelf")}
            </Text>
          ) : null}
        </View>

        {/* Fixed 3-Section Layout: 2. Subtree Progress (PR #69 R1 LOW: strictly server-filtered) */}
        <View
          testID="bot-graph-drawer-section-subtree"
          style={[
            styles.progressSectionCard,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <Icon name="Layers" size={12} color={theme.colors.accent} />
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.drawerSectionSubtree")}
              </Text>
            </View>
            {input.isSubtreePendingRollup ? (
              <View
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.subtreePendingConfirmBadge")}
                </Text>
              </View>
            ) : null}
          </View>

          {subtree && subtree.total > 0 ? (
            <View style={styles.sectionListGap}>
              <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}>
                {t("bots.tasksProgressSummary", {
                  done: subtree.done,
                  total: subtree.effectiveTotal,
                  execDone: execTotals.done,
                  execTotal: execTotals.total,
                })}
              </Text>
              <View style={styles.dualTrackRow}>
                <View style={[styles.progressTrack, { backgroundColor: theme.colors.surface2 }]}>
                  <View
                    style={[
                      styles.progressFill,
                      {
                        width: `${getRatioPct(subtree.done, subtree.effectiveTotal)}%`,
                        backgroundColor:
                          subtree.blocked > 0
                            ? theme.colors.statusDanger
                            : theme.colors.statusSuccess,
                      },
                    ]}
                  />
                </View>
                <View style={[styles.progressTrack, { backgroundColor: theme.colors.surface2 }]}>
                  <View
                    style={[
                      styles.progressFill,
                      {
                        width: `${getRatioPct(execTotals.done, execTotals.total)}%`,
                        backgroundColor:
                          execTotals.failed > 0 ? theme.colors.statusDanger : theme.colors.accent,
                      },
                    ]}
                  />
                </View>
              </View>
              <View style={styles.metaChips}>
                {subtree.cancelled > 0 ? (
                  <View
                    style={[
                      styles.pill,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                      {t("bots.tasksProgressCancelledChip", { count: subtree.cancelled })}
                    </Text>
                  </View>
                ) : null}
                {subtree.truncated ? (
                  <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                    {t("bots.tasksSubtreeTruncatedHint")}
                  </Text>
                ) : null}
              </View>
            </View>
          ) : null}

          {subtree && subtree.blockedReasons.length > 0 ? (
            <View style={styles.sectionListGap}>
              {subtree.blockedReasons.map((blocker) => (
                <View
                  key={blocker.taskId}
                  testID={`bot-graph-drawer-subtree-blocker-${blocker.taskId}`}
                  style={[
                    styles.blockerCallout,
                    {
                      backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08),
                    },
                  ]}
                >
                  <Icon name="AlertTriangle" size={11} color={theme.colors.statusDanger} />
                  <Text style={{ fontSize: 11, color: theme.colors.statusDanger, flex: 1 }}>
                    {`${blocker.ownerBotName} · ${blocker.title}: ${blocker.reason}`}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {subtree && subtree.blocked > 0 && subtree.blockedReasons.length === 0 ? (
            <View
              testID="bot-graph-drawer-subtree-blocked-generic"
              style={[
                styles.blockerCallout,
                {
                  backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08),
                },
              ]}
            >
              <Icon name="AlertTriangle" size={11} color={theme.colors.statusDanger} />
              <Text style={{ fontSize: 11, color: theme.colors.statusDanger, flex: 1 }}>
                {t("bots.tasksSubtreeBlockedCount", { count: subtree.blocked })}
              </Text>
            </View>
          ) : null}

          {input.childRows.length > 0 ? (
            <View style={styles.sectionListGap}>
              {input.childRows.map((child) => {
                const childTone = getBotTaskStatusTone(child.status, theme);
                return (
                  <View
                    key={child.taskId}
                    style={[
                      styles.childRow,
                      { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                    ]}
                  >
                    <View style={[styles.statusDot, { backgroundColor: childTone }]} />
                    <Text
                      numberOfLines={1}
                      style={{ flex: 1, fontSize: 11, color: theme.colors.foreground }}
                    >
                      {child.title}
                    </Text>
                    <Text style={{ fontSize: 10, color: childTone }}>
                      {t(getBotTaskStatusLabelKey(child.status))}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}

          {(!subtree || subtree.total === 0) &&
          input.childRows.length === 0 &&
          !loadingTaskDetail ? (
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {t("bots.tasksDetailEmptySubtree")}
            </Text>
          ) : null}
        </View>

        {/* Fixed 3-Section Layout: 3. Completed Items */}
        <View
          testID="bot-graph-drawer-section-completed"
          style={[
            styles.progressSectionCard,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <Icon name="CheckSquare" size={12} color={theme.colors.statusSuccess} />
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.drawerSectionCompleted")}
              </Text>
            </View>
            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {`(${input.completedItems.length})`}
            </Text>
          </View>

          {loadingTaskDetail && !activeDetail && input.completedItems.length === 0 ? (
            <Loading />
          ) : null}

          {input.completedItems.length > 0 ? (
            <View style={styles.sectionListGap}>
              {input.completedItems.map((item) => {
                const isDelegation = item.source === "delegation";
                const url = !isDelegation && isHttpUrl(item.ref);
                let iconName: "ArrowRightLeft" | "GitPullRequest" | "FileText" = "FileText";
                if (isDelegation) {
                  iconName = "ArrowRightLeft";
                } else if (item.kind === "pr") {
                  iconName = "GitPullRequest";
                }
                return (
                  <View
                    key={item.id}
                    style={[
                      styles.itemCard,
                      { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                    ]}
                  >
                    <View style={styles.rowBetween}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1 }}>
                        <Icon name={iconName} size={11} color={theme.colors.accent} />
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 12,
                            fontWeight: "500",
                            color: theme.colors.foreground,
                            flex: 1,
                          }}
                        >
                          {item.label}
                        </Text>
                      </View>
                      {item.isPriorAttempt ? (
                        <View
                          style={[
                            styles.pill,
                            {
                              borderColor: theme.colors.statusWarning,
                              backgroundColor: theme.colors.surface0,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 10,
                              fontWeight: "600",
                              color: theme.colors.statusWarning,
                            }}
                          >
                            {t("bots.tasksPriorDeliveryBadge")}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    {!isDelegation && item.ref ? (
                      <View style={styles.rowBetween}>
                        <Text
                          numberOfLines={1}
                          style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}
                        >
                          {item.ref}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            if (url) {
                              void openExternalUrl(item.ref.trim());
                            } else {
                              copyText(item.ref);
                              toast.show(t("botGraph.copiedRefToast"), { variant: "success" });
                            }
                          }}
                          style={[
                            styles.smallBtn,
                            {
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface0,
                            },
                          ]}
                        >
                          <Icon
                            name={url ? "ExternalLink" : "Copy"}
                            size={11}
                            color={theme.colors.accent}
                          />
                          <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                            {url ? t("botGraph.openLinkAction") : t("botGraph.copyRefAction")}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}

          {input.completedItems.length === 0 && !loadingTaskDetail ? (
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {t("bots.tasksDetailEmptyCompleted")}
            </Text>
          ) : null}
        </View>

        {input.inboundRuns.length > 0 || input.outboundRuns.length > 0 ? (
          <View testID="bot-graph-drawer-delegation-runs" style={styles.sectionBlock}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("bots.tasksDelegationRunsSection")}
            </Text>
            {renderDelegationRuns(input.inboundRuns, "bots.tasksDelegationInboundLabel")}
            {renderDelegationRuns(input.outboundRuns, "bots.tasksDelegationOutboundLabel")}
          </View>
        ) : null}
      </>
    );
  };

  const renderBody = () => {
    if (selection.kind === "member") {
      const m = selection.member;
      const lifecycleSegments = buildMemberLifecycleSegments(m, t);
      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            {lifecycleSegments.map((seg) => {
              let borderColor = theme.colors.border;
              let textColor = theme.colors.foreground;
              if (seg.tone === "accent") {
                borderColor = theme.colors.accent;
                textColor = theme.colors.accent;
              } else if (seg.tone === "warning") {
                borderColor = theme.colors.statusWarning;
                textColor = theme.colors.statusWarning;
              } else if (seg.tone === "danger") {
                borderColor = theme.colors.statusDanger;
                textColor = theme.colors.statusDanger;
              } else if (seg.tone === "muted") {
                textColor = theme.colors.foregroundMuted;
              }
              return (
                <View
                  key={seg.key}
                  style={[styles.pill, { borderColor, backgroundColor: theme.colors.surface0 }]}
                >
                  <Text style={{ fontSize: 11, color: textColor }}>{seg.label}</Text>
                </View>
              );
            })}
          </View>
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>@{m.memberId}</Text>
        </View>
      );
    }

    if (selection.kind === "trigger") {
      const tr = selection.trigger;
      const runCount = tr.runs ?? tr.recentRunCount;
      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t(getTriggerSourceKindLabelKey(tr))}
              </Text>
            </View>
            {tr.status ? (
              <View
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t(getTriggerStatusLabelKey(tr.status))}
                </Text>
              </View>
            ) : null}
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  runCount,
                  "botGraph.recentRunsCountOne",
                  "botGraph.recentRunsCount",
                )}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  tr.activeTaskCount,
                  "botGraph.activeTasksCountOne",
                  "botGraph.activeTasksCount",
                )}
              </Text>
            </View>
          </View>
          {tr.botName || tr.schedule || tr.lastRunAt ? (
            <View style={styles.sectionBlock}>
              {tr.botName ? (
                <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                  {`${t("botGraph.triggerBotLabel")}: ${tr.botName}`}
                </Text>
              ) : null}
              {tr.schedule ? (
                <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                  {`${t("botGraph.triggerScheduleLabel")}: ${tr.schedule}`}
                </Text>
              ) : null}
              {tr.lastRunAt ? (
                <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                  {`${t("botGraph.triggerLastRunLabel")}: ${tr.lastRunAt}${tr.lastRunStatus ? ` · ${formatStatusText(tr.lastRunStatus)}` : ""}`}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      );
    }

    if (selection.kind === "bot_schedules") {
      const b = selection.bot;
      const schedules = filterCleanUpcomingSchedules(b.upcomingSchedules);
      return (
        <View testID={`bot-graph-schedules-drawer-${b.botId}`} style={styles.bodyStack}>
          {schedules.length === 0 ? (
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {t("botGraph.liveSchedulesDrawerEmpty")}
            </Text>
          ) : (
            <View style={styles.sectionBlock}>
              {schedules.map((sch) => {
                const { hhmm, dayOffset } = formatScheduleClockBadge(
                  sch.nextRunAt,
                  topology?.generatedAt,
                );
                let whenText = hhmm;
                if (dayOffset === 1) {
                  whenText = t("botGraph.liveScheduleTomorrow", { time: hhmm });
                } else if (dayOffset > 1) {
                  whenText = t("botGraph.liveScheduleInDays", { days: dayOffset, time: hhmm });
                }
                const cleanScheduleLabel = sanitizeLiveText(sch.label);
                const cleanScheduleSummary = sanitizeLiveText(sch.scheduleSummary);
                return (
                  <View
                    key={sch.id}
                    testID={`bot-graph-schedule-item-${sch.id}`}
                    style={[
                      styles.itemCard,
                      { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                    ]}
                  >
                    <View style={styles.rowBetween}>
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 12,
                          fontWeight: "600",
                          color: theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {cleanScheduleLabel || t("botGraph.triggerScheduleKind")}
                      </Text>
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: "600",
                          color: theme.colors.accent,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {whenText}
                      </Text>
                    </View>
                    {cleanScheduleSummary ? (
                      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                        {cleanScheduleSummary}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
          {onOpenTriggersTab ? (
            <View style={styles.actionRow}>
              <Pressable
                testID="bot-graph-drawer-open-triggers-btn"
                accessibilityRole="button"
                onPress={onOpenTriggersTab}
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                ]}
              >
                <Icon name="Clock" size={12} color={accentFg} />
                <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                  {t("botGraph.liveSchedulesDrawerOpenAll")}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      );
    }

    if (selection.kind === "bot_blocked") {
      const b = selection.bot;
      const focusRootId = selection.focusRootTaskId?.trim() || null;
      const allTopoTasks = topology?.tasks ?? [];
      const rootChoices = topology?.rootTaskChoices ?? [];
      const rootChoiceById = new Map(rootChoices.map((rc) => [rc.rootTaskId, rc]));
      const canMutateTask = Boolean(actorMemberId?.trim() && activeHostEntry?.updateBotTask);
      const canDispatchTask = Boolean(canMutateTask && activeHostEntry?.dispatchBotTask);

      const resolveBlockedTaskCanEdit = (tk: BotGraphTopologyTaskNode): boolean => {
        if (!canMutateTask) return false;
        const explicit = activeBlockedTaskCanEditById[tk.taskId];
        if (explicit !== undefined) return explicit;
        const botOpt = activeBlockedHostBotById.get(tk.ownerBotId);
        return botOpt?.canEdit === true;
      };

      const resolveBlockedTaskReason = (tk: BotGraphTopologyTaskNode): string | null => {
        const fromTopo = tk.blockedReason?.trim();
        if (fromTopo) return fromTopo;
        const fromDetail = activeBlockedTaskReasonById[tk.taskId]?.trim();
        return fromDetail || null;
      };

      const isTaskParentDone = (tk: BotGraphTopologyTaskNode): boolean => {
        if (tk.parentTaskCompleted === true) return true;
        const rootChoice = rootChoiceById.get(tk.rootTaskId);
        return Boolean(
          rootChoice && rootChoice.rootTaskId !== tk.taskId && rootChoice.status === "done",
        );
      };

      const targetBotOptions: BlockedHostBotOption[] =
        activeBlockedHostBots.length > 0
          ? activeBlockedHostBots
          : (topology?.bots ?? []).map((tb) => ({
              botId: tb.botId,
              name: tb.name,
              shortName: tb.shortName ?? null,
              scope: tb.scope,
              canEdit: null,
            }));

      const allPendingRetriesForHost = Object.values(pendingBlockedRetries).filter(
        (entry) => entry.hostId === hostId,
      );
      const allDispatchedForHost = Object.values(dispatchedBlockedThreads).filter(
        (entry) => entry.hostId === hostId,
      );

      const focusedBlockedTasks = focusRootId
        ? allTopoTasks.filter((tk) => tk.rootTaskId === focusRootId && tk.status === "blocked")
        : [];
      const focusedRetries = focusRootId
        ? allPendingRetriesForHost.filter((entry) => entry.rootTaskId === focusRootId)
        : [];
      const focusedDispatched = focusRootId
        ? allDispatchedForHost.filter((entry) => entry.rootTaskId === focusRootId)
        : [];
      const isFocusedView =
        Boolean(focusRootId) &&
        !blockedShowAllForBot &&
        (focusedBlockedTasks.length > 0 ||
          focusedRetries.length > 0 ||
          focusedDispatched.length > 0);

      const botBlockedTasks = allTopoTasks.filter(
        (tk) => tk.ownerBotId === b.botId && tk.status === "blocked",
      );
      const botRetries = allPendingRetriesForHost.filter(
        (entry) =>
          entry.drawerBotId === b.botId ||
          entry.originalOwnerBotId === b.botId ||
          entry.targetOwnerBotId === b.botId,
      );
      const botDispatched = allDispatchedForHost.filter(
        (entry) => entry.drawerBotId === b.botId || entry.botId === b.botId,
      );

      const activeRetries = isFocusedView ? focusedRetries : botRetries;
      const activeDispatched = isFocusedView ? focusedDispatched : botDispatched;
      const retryTaskIdSet = new Set(activeRetries.map((entry) => entry.taskId));
      const dispatchedTaskIdSet = new Set(activeDispatched.map((entry) => entry.taskId));
      const displayedTasks = (isFocusedView ? focusedBlockedTasks : botBlockedTasks).filter(
        (tk) => !retryTaskIdSet.has(tk.taskId) && !dispatchedTaskIdSet.has(tk.taskId),
      );

      const blockedRootIdsFromTasks = new Set([
        ...displayedTasks.map((tk) => tk.rootTaskId),
        ...activeRetries.map((entry) => entry.rootTaskId),
      ]);
      const blockedRoots = isFocusedView
        ? []
        : rootChoices
            .filter(
              (rc) =>
                rc.ownerBotId === b.botId &&
                (rc.status === "blocked" || rc.blockedTasks > 0) &&
                !blockedRootIdsFromTasks.has(rc.rootTaskId) &&
                !displayedTasks.some((tk) => tk.taskId === rc.rootTaskId),
            )
            .sort((aRc, bRc) => {
              if (focusRootId) {
                if (aRc.rootTaskId === focusRootId) return -1;
                if (bRc.rootTaskId === focusRootId) return 1;
              }
              return 0;
            });

      const handleBlockedHandoffSubmit = async (tk: BotGraphTopologyTaskNode) => {
        const actor = actorMemberId?.trim();
        if (!actor || !activeHostEntry?.updateBotTask || !activeHostEntry?.dispatchBotTask) {
          return;
        }
        if (blockedMutatingTaskId) return;
        const targetOwnerBotId = handoffTargetBotId.trim() || tk.ownerBotId;
        const trimmedNote = handoffNote.trim();
        const originalBlockedReason = resolveBlockedTaskReason(tk);
        const parentDone = isTaskParentDone(tk);
        const retryKey = `${hostId}:${tk.taskId}`;

        setBlockedMutatingTaskId(tk.taskId);
        setBlockedInlineErrors((prev) => {
          const next = { ...prev };
          delete next[retryKey];
          return next;
        });

        try {
          await activeHostEntry.updateBotTask({
            actorMemberId: actor,
            taskId: tk.taskId,
            ownerBotId: targetOwnerBotId,
            status: "pending",
            ...(trimmedNote ? { progressNote: trimmedNote } : {}),
          });
        } catch (err) {
          if (mountedRef.current) {
            const msg = err instanceof Error ? err.message : String(err);
            setBlockedInlineErrors((prev) => ({
              ...prev,
              [retryKey]: t("botGraph.liveBlockedUpdateFailedError", { error: msg }),
            }));
            setBlockedMutatingTaskId(null);
          }
          return;
        }

        const promptNote = buildBlockedDispatchPromptNote({
          blockedReason: originalBlockedReason,
          note: trimmedNote,
        });
        try {
          const dispatchRes = await activeHostEntry.dispatchBotTask({
            actorMemberId: actor,
            taskId: tk.taskId,
            ignoreDependencies: false,
            ...(promptNote ? { promptNote } : {}),
          });
          if (!mountedRef.current) return;
          const targetName =
            targetBotOptions.find((opt) => opt.botId === targetOwnerBotId)?.name ??
            resolveBotName(targetOwnerBotId) ??
            targetOwnerBotId;
          setPendingBlockedRetries((prev) => {
            const next = { ...prev };
            delete next[retryKey];
            return next;
          });
          setDispatchedBlockedThreads((prev) => ({
            ...prev,
            [retryKey]: {
              hostId,
              taskId: tk.taskId,
              rootTaskId: tk.rootTaskId,
              title: tk.title,
              botId: targetOwnerBotId,
              botName: targetName,
              threadId: dispatchRes.threadId,
              drawerBotId: b.botId,
            },
          }));
          setBlockedActionPanel(null);
          setHandoffNote("");
          toast.show(t("botGraph.liveBlockedDispatchedSuccess", { name: targetName }), {
            variant: "success",
          });
          onPermissionCompleted();
        } catch (err) {
          if (!mountedRef.current) return;
          const msg = err instanceof Error ? err.message : String(err);
          setPendingBlockedRetries((prev) => ({
            ...prev,
            [retryKey]: {
              hostId,
              taskId: tk.taskId,
              rootTaskId: tk.rootTaskId,
              title: tk.title,
              originalOwnerBotId: tk.ownerBotId,
              targetOwnerBotId,
              retainedBlockedReason: originalBlockedReason,
              note: trimmedNote,
              errorMsg: msg,
              parentTaskCompleted: parentDone,
              drawerBotId: b.botId,
            },
          }));
          setBlockedActionPanel(null);
          onPermissionCompleted();
        } finally {
          if (mountedRef.current) {
            setBlockedMutatingTaskId(null);
          }
        }
      };

      const handleBlockedRetryDispatch = async (entry: PendingBlockedRetryEntry) => {
        const actor = actorMemberId?.trim();
        if (!actor || !activeHostEntry?.dispatchBotTask || blockedMutatingTaskId) {
          return;
        }
        const retryKey = `${entry.hostId}:${entry.taskId}`;
        const promptNote = buildBlockedDispatchPromptNote({
          blockedReason: entry.retainedBlockedReason,
          note: entry.note,
        });
        setBlockedMutatingTaskId(entry.taskId);
        try {
          const dispatchRes = await activeHostEntry.dispatchBotTask({
            actorMemberId: actor,
            taskId: entry.taskId,
            ignoreDependencies: false,
            ...(promptNote ? { promptNote } : {}),
          });
          if (!mountedRef.current) return;
          const targetName =
            targetBotOptions.find((opt) => opt.botId === entry.targetOwnerBotId)?.name ??
            resolveBotName(entry.targetOwnerBotId) ??
            entry.targetOwnerBotId;
          setPendingBlockedRetries((prev) => {
            const next = { ...prev };
            delete next[retryKey];
            return next;
          });
          setDispatchedBlockedThreads((prev) => ({
            ...prev,
            [retryKey]: {
              hostId: entry.hostId,
              taskId: entry.taskId,
              rootTaskId: entry.rootTaskId,
              title: entry.title,
              botId: entry.targetOwnerBotId,
              botName: targetName,
              threadId: dispatchRes.threadId,
              drawerBotId: entry.drawerBotId,
            },
          }));
          toast.show(t("botGraph.liveBlockedDispatchedSuccess", { name: targetName }), {
            variant: "success",
          });
          onPermissionCompleted();
        } catch (err) {
          if (!mountedRef.current) return;
          const msg = err instanceof Error ? err.message : String(err);
          setPendingBlockedRetries((prev) => ({
            ...prev,
            [retryKey]: {
              ...entry,
              errorMsg: msg,
            },
          }));
        } finally {
          if (mountedRef.current) {
            setBlockedMutatingTaskId(null);
          }
        }
      };

      const handleBlockedSetStatus = async (
        tk: BotGraphTopologyTaskNode,
        nextStatus: "done" | "cancelled",
      ) => {
        const actor = actorMemberId?.trim();
        if (!actor || !activeHostEntry?.updateBotTask || blockedMutatingTaskId) {
          return;
        }
        const retryKey = `${hostId}:${tk.taskId}`;
        setBlockedMutatingTaskId(tk.taskId);
        setBlockedInlineErrors((prev) => {
          const next = { ...prev };
          delete next[retryKey];
          return next;
        });
        try {
          await activeHostEntry.updateBotTask({
            actorMemberId: actor,
            taskId: tk.taskId,
            status: nextStatus,
          });
          if (!mountedRef.current) return;
          setBlockedActionPanel(null);
          toast.show(
            t(
              nextStatus === "done"
                ? "botGraph.liveBlockedDoneToast"
                : "botGraph.liveBlockedCancelledToast",
            ),
            { variant: "success" },
          );
          onPermissionCompleted();
        } catch (err) {
          if (!mountedRef.current) return;
          const msg = err instanceof Error ? err.message : String(err);
          setBlockedInlineErrors((prev) => ({
            ...prev,
            [retryKey]: t("botGraph.liveBlockedUpdateFailedError", { error: msg }),
          }));
        } finally {
          if (mountedRef.current) {
            setBlockedMutatingTaskId(null);
          }
        }
      };

      const hasAnyVisibleCard =
        displayedTasks.length > 0 ||
        activeRetries.length > 0 ||
        activeDispatched.length > 0 ||
        blockedRoots.length > 0;

      return (
        <View testID={`bot-graph-blocked-drawer-${b.botId}`} style={styles.bodyStack}>
          {isFocusedView ? (
            <View
              testID="bot-graph-blocked-focus-banner"
              style={[
                styles.blockedFocusBanner,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}>
                {t("botGraph.liveBlockedFocusBanner")}
              </Text>
              <Pressable
                testID="bot-graph-blocked-show-all-btn"
                accessibilityRole="button"
                onPress={() => setBlockedShowAllForBot(true)}
                style={[
                  styles.smallBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}>
                  {t("botGraph.liveBlockedShowAllAction")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {!hasAnyVisibleCard ? (
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {t("botGraph.liveBlockedDrawerEmpty")}
            </Text>
          ) : null}

          {activeDispatched.map((entry) => (
            <View
              key={`dispatched:${entry.taskId}`}
              testID={`bot-graph-blocked-dispatched-card-${entry.taskId}`}
              style={[
                styles.itemCard,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: withColorAlpha(theme.colors.statusSuccess, 0.45),
                },
              ]}
            >
              <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                {entry.title}
              </Text>
              <Text style={{ fontSize: 11, color: theme.colors.statusSuccess }}>
                {t("botGraph.liveBlockedDispatchedSuccess", { name: entry.botName })}
              </Text>
              <View style={styles.actionRow}>
                <Pressable
                  testID={`bot-graph-blocked-open-thread-${entry.taskId}`}
                  accessibilityRole="button"
                  onPress={() =>
                    openHostBotWorkbench({
                      hostId,
                      botId: entry.botId,
                      ...(entry.botName ? { botName: entry.botName } : {}),
                      threadId: entry.threadId,
                      ...(actorMemberId ? { actorMemberId } : {}),
                    })
                  }
                  style={[
                    styles.smallBtn,
                    { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                    {t("botGraph.liveBlockedOpenThreadAction")}
                  </Text>
                </Pressable>
                <Pressable
                  testID={`bot-graph-blocked-task-flow-${entry.taskId}`}
                  accessibilityRole="button"
                  onPress={() => onOpenTaskFlow(entry.rootTaskId, entry.taskId)}
                  style={[
                    styles.smallBtn,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Icon name="GitBranch" size={11} color={theme.colors.foregroundMuted} />
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t("botGraph.viewTaskFlowAction")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ))}

          {activeRetries.map((entry) => {
            const isBusy = blockedMutatingTaskId === entry.taskId;
            return (
              <View
                key={`retry:${entry.taskId}`}
                testID={`bot-graph-blocked-retry-card-${entry.taskId}`}
                style={[
                  styles.itemCard,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: withColorAlpha(theme.colors.statusWarning, 0.55),
                  },
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: "600",
                      color: theme.colors.foreground,
                      flex: 1,
                    }}
                  >
                    {entry.title}
                  </Text>
                  {entry.parentTaskCompleted ? (
                    <View
                      style={[
                        styles.pill,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                        {t("botGraph.liveBlockedParentDoneBadge")}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <View
                  testID={`bot-graph-blocked-retry-error-${entry.taskId}`}
                  style={[
                    styles.blockerCallout,
                    { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08) },
                  ]}
                >
                  <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
                  <Text style={{ fontSize: 11, color: theme.colors.statusDanger, flex: 1 }}>
                    {t("botGraph.liveBlockedDispatchFailedError", { error: entry.errorMsg })}
                  </Text>
                </View>
                {entry.retainedBlockedReason ? (
                  <Text
                    testID={`bot-graph-blocked-retry-reason-${entry.taskId}`}
                    style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                  >
                    {t("botGraph.liveBlockedRetainedReasonLabel", {
                      reason: entry.retainedBlockedReason,
                    })}
                  </Text>
                ) : null}
                {entry.note ? (
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t("botGraph.liveBlockedRetainedNoteLabel", { note: entry.note })}
                  </Text>
                ) : null}
                <View style={styles.actionRow}>
                  <Pressable
                    testID={`bot-graph-blocked-retry-btn-${entry.taskId}`}
                    accessibilityRole="button"
                    disabled={isBusy || !canDispatchTask}
                    onPress={() => void handleBlockedRetryDispatch(entry)}
                    style={[
                      styles.smallBtn,
                      {
                        borderColor: theme.colors.accent,
                        backgroundColor: theme.colors.accent,
                        opacity: isBusy || !canDispatchTask ? 0.55 : 1,
                      },
                    ]}
                  >
                    <Icon name="RefreshCw" size={11} color={accentFg} />
                    <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                      {t("botGraph.liveBlockedDispatchRetryAction")}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID={`bot-graph-blocked-task-flow-${entry.taskId}`}
                    accessibilityRole="button"
                    onPress={() => onOpenTaskFlow(entry.rootTaskId, entry.taskId)}
                    style={[
                      styles.smallBtn,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Icon name="GitBranch" size={11} color={theme.colors.foregroundMuted} />
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t("botGraph.viewTaskFlowAction")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            );
          })}

          {displayedTasks.map((tk) => {
            const canEditThisTask = resolveBlockedTaskCanEdit(tk);
            const reasonText = resolveBlockedTaskReason(tk);
            const parentDone = isTaskParentDone(tk);
            const isBusy = blockedMutatingTaskId === tk.taskId;
            const retryKey = `${hostId}:${tk.taskId}`;
            const inlineErr = blockedInlineErrors[retryKey];
            const isHandoffOpen =
              blockedActionPanel?.taskId === tk.taskId && blockedActionPanel.mode === "handoff";
            const isCancelConfirmOpen =
              blockedActionPanel?.taskId === tk.taskId &&
              blockedActionPanel.mode === "confirm_cancel";
            const ownerLabel = resolveBotName(tk.ownerBotId) ?? tk.ownerBotId;
            let taskActionFooter: React.ReactNode;
            if (!canEditThisTask) {
              taskActionFooter = (
                <Text
                  testID={`bot-graph-blocked-readonly-${tk.taskId}`}
                  style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                >
                  {t("botGraph.liveBlockedReadonlyHint")}
                </Text>
              );
            } else if (isCancelConfirmOpen) {
              taskActionFooter = (
                <View
                  testID={`bot-graph-blocked-cancel-confirm-${tk.taskId}`}
                  style={[
                    styles.blockedInlinePanel,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: withColorAlpha(theme.colors.statusDanger, 0.35),
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                    {t("botGraph.liveBlockedCancelConfirmTitle")}
                  </Text>
                  <View style={styles.actionRow}>
                    <Pressable
                      testID={`bot-graph-blocked-cancel-confirm-btn-${tk.taskId}`}
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() => void handleBlockedSetStatus(tk, "cancelled")}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.statusDanger,
                          backgroundColor: theme.colors.statusDanger,
                          opacity: isBusy ? 0.55 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={{ fontSize: 11, fontWeight: "600", color: theme.colors.surface0 }}
                      >
                        {t("botGraph.liveBlockedCancelConfirmAction")}
                      </Text>
                    </Pressable>
                    <Pressable
                      testID={`bot-graph-blocked-cancel-back-btn-${tk.taskId}`}
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() => setBlockedActionPanel(null)}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                        {t("botGraph.liveBlockedBackAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            } else if (isHandoffOpen) {
              taskActionFooter = (
                <View
                  testID={`bot-graph-blocked-handoff-panel-${tk.taskId}`}
                  style={[
                    styles.blockedInlinePanel,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: "600",
                      color: theme.colors.foregroundMuted,
                    }}
                  >
                    {t("botGraph.liveBlockedHandoffTargetLabel")}
                  </Text>
                  <View style={styles.metaChips}>
                    {targetBotOptions.map((opt) => {
                      const selected = (handoffTargetBotId || tk.ownerBotId) === opt.botId;
                      const targetReadonly = opt.canEdit === false && opt.scope === "personal";
                      return (
                        <Pressable
                          key={opt.botId}
                          testID={`bot-graph-blocked-handoff-target-${tk.taskId}-${opt.botId}`}
                          accessibilityRole="button"
                          disabled={targetReadonly || isBusy}
                          onPress={() => setHandoffTargetBotId(opt.botId)}
                          style={[
                            styles.pill,
                            {
                              borderColor: selected ? theme.colors.accent : theme.colors.border,
                              backgroundColor: selected
                                ? withColorAlpha(theme.colors.accent, 0.12)
                                : theme.colors.surface0,
                              opacity: targetReadonly ? 0.45 : 1,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: selected ? "600" : "400",
                              color: selected ? theme.colors.accent : theme.colors.foreground,
                            }}
                          >
                            {opt.shortName?.trim() || opt.name}
                            {targetReadonly
                              ? ` · ${t("botGraph.liveBlockedHandoffReadonlyTag")}`
                              : ""}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: "600",
                      color: theme.colors.foregroundMuted,
                    }}
                  >
                    {t("botGraph.liveBlockedHandoffNoteLabel")}
                  </Text>
                  <TextInput
                    testID={`bot-graph-blocked-handoff-note-${tk.taskId}`}
                    value={handoffNote}
                    onChangeText={setHandoffNote}
                    placeholder={t("botGraph.liveBlockedHandoffNotePlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    editable={!isBusy}
                    style={[
                      styles.blockedNoteInput,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  />
                  <View style={styles.actionRow}>
                    <Pressable
                      testID={`bot-graph-blocked-handoff-submit-${tk.taskId}`}
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() => void handleBlockedHandoffSubmit(tk)}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.accent,
                          opacity: isBusy ? 0.55 : 1,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                        {t("botGraph.liveBlockedHandoffConfirmAction")}
                      </Text>
                    </Pressable>
                    <Pressable
                      testID={`bot-graph-blocked-handoff-back-${tk.taskId}`}
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() => {
                        setBlockedActionPanel(null);
                        setHandoffNote("");
                      }}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                        {t("botGraph.liveBlockedBackAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            } else {
              taskActionFooter = (
                <View style={styles.actionRow}>
                  {canDispatchTask ? (
                    <Pressable
                      testID={`bot-graph-blocked-handoff-btn-${tk.taskId}`}
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() => {
                        setBlockedActionPanel({ taskId: tk.taskId, mode: "handoff" });
                        setHandoffTargetBotId(tk.ownerBotId);
                        setHandoffNote("");
                      }}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="Send" size={11} color={theme.colors.accent} />
                      <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                        {t("botGraph.liveBlockedHandoffAction")}
                      </Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    testID={`bot-graph-blocked-done-btn-${tk.taskId}`}
                    accessibilityRole="button"
                    disabled={isBusy}
                    onPress={() => void handleBlockedSetStatus(tk, "done")}
                    style={[
                      styles.smallBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <Icon name="CheckSquare" size={11} color={theme.colors.statusSuccess} />
                    <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                      {t("botGraph.liveBlockedMarkDoneAction")}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID={`bot-graph-blocked-cancel-btn-${tk.taskId}`}
                    accessibilityRole="button"
                    disabled={isBusy}
                    onPress={() =>
                      setBlockedActionPanel({ taskId: tk.taskId, mode: "confirm_cancel" })
                    }
                    style={[
                      styles.smallBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t("botGraph.liveBlockedCancelAction")}
                    </Text>
                  </Pressable>
                </View>
              );
            }
            return (
              <View
                key={tk.taskId}
                testID={`bot-graph-blocked-task-${tk.taskId}`}
                style={[
                  styles.itemCard,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: withColorAlpha(theme.colors.statusDanger, 0.45),
                  },
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: "600",
                      color: theme.colors.foreground,
                      flex: 1,
                    }}
                  >
                    {tk.title}
                  </Text>
                  {parentDone ? (
                    <View
                      testID={`bot-graph-blocked-parent-done-${tk.taskId}`}
                      style={[
                        styles.pill,
                        {
                          borderColor: withColorAlpha(theme.colors.statusWarning, 0.45),
                          backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.08),
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                        {t("botGraph.liveBlockedParentDoneBadge")}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <Text
                  testID={`bot-graph-blocked-reason-${tk.taskId}`}
                  style={{
                    fontSize: 11,
                    color: reasonText ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {reasonText ?? t("botGraph.liveBlockedReasonEmpty")}
                </Text>

                <View style={styles.rowBetween}>
                  <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
                    {`${t(getBotTaskStatusLabelKey(tk.status))}${tk.ownerBotId !== b.botId ? ` · ${ownerLabel}` : ""}`}
                  </Text>
                  <Pressable
                    testID={`bot-graph-blocked-task-flow-${tk.taskId}`}
                    accessibilityRole="button"
                    onPress={() => onOpenTaskFlow(tk.rootTaskId, tk.taskId)}
                    style={[
                      styles.smallBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <Icon name="GitBranch" size={11} color={theme.colors.foreground} />
                    <Text
                      style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}
                    >
                      {t("botGraph.viewTaskFlowAction")}
                    </Text>
                  </Pressable>
                </View>

                {inlineErr ? (
                  <View
                    style={[
                      styles.blockerCallout,
                      { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08) },
                    ]}
                  >
                    <Icon name="AlertTriangle" size={11} color={theme.colors.statusDanger} />
                    <Text style={{ fontSize: 11, color: theme.colors.statusDanger, flex: 1 }}>
                      {inlineErr}
                    </Text>
                  </View>
                ) : null}

                {taskActionFooter}
              </View>
            );
          })}

          {blockedRoots.map((rc) => (
            <View
              key={`root:${rc.rootTaskId}`}
              testID={`bot-graph-blocked-root-${rc.rootTaskId}`}
              style={[
                styles.itemCard,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: withColorAlpha(theme.colors.statusDanger, 0.45),
                },
              ]}
            >
              <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                {rc.title}
              </Text>
              <View style={styles.rowBetween}>
                <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
                  {rc.blockedTasks > 0
                    ? `${t(getBotTaskStatusLabelKey(rc.status))} · ${t("botGraph.liveOutSummaryBlocked", { count: rc.blockedTasks })}`
                    : t(getBotTaskStatusLabelKey(rc.status))}
                </Text>
                <Pressable
                  testID={`bot-graph-blocked-root-flow-${rc.rootTaskId}`}
                  accessibilityRole="button"
                  onPress={() => onOpenTaskFlow(rc.rootTaskId, rc.rootTaskId)}
                  style={[
                    styles.smallBtn,
                    {
                      borderColor: theme.colors.accent,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                    {t("botGraph.viewTaskFlowAction")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ))}

          <View style={styles.actionRow}>
            <Pressable
              testID={`bot-graph-blocked-open-tasks-${b.botId}`}
              accessibilityRole="button"
              onPress={() =>
                openHostBotWorkbench({
                  hostId,
                  botId: b.botId,
                  ...(b.name?.trim() ? { botName: b.name.trim() } : {}),
                  inspectorTab: "tasks",
                  ...(actorMemberId ? { actorMemberId } : {}),
                })
              }
              style={[
                styles.btn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Icon name="ListChecks" size={12} color={accentFg} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                {t("botGraph.liveBlockedDrawerOpenAll")}
              </Text>
            </Pressable>
          </View>
        </View>
      );
    }

    if (selection.kind === "bot") {
      const b = selection.bot;
      const relatedRoots = (topology?.rootTaskChoices ?? []).filter(
        (r) => r.ownerBotId === b.botId,
      );
      const botOwner: WorkspaceOwnerMetadata = {
        id: `bot:${b.botId}`,
        kind: "bot",
        name: b.name,
        email: SYSTEM_BOT_DEFAULT_EMAIL,
        assignedAt: topology?.generatedAt ?? "",
      };
      return (
        <View style={styles.bodyStack}>
          <View style={styles.botHeaderRow}>
            <BotAvatar
              avatar={b.avatar}
              avatarDataUri={b.avatarDataUri}
              size={34}
              status={b.status}
              scope={b.scope}
              showBadges={false}
              theme={theme}
            />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, fontWeight: "600", color: theme.colors.foreground }}>
                {b.name}
              </Text>
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {b.scope === "team" ? t("botGraph.scopeTeam") : t("botGraph.scopePersonal")} ·{" "}
                {t(getBotRuntimeStatusLabelKey(b.status))}
              </Text>
            </View>
          </View>

          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  b.activeTaskCount,
                  "botGraph.activeTasksCountOne",
                  "botGraph.activeTasksCount",
                )}
              </Text>
            </View>
            {b.hidden ? (
              <View
                testID={`bot-graph-drawer-hidden-${b.botId}`}
                style={[
                  styles.pill,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("bots.hiddenBadge")}
                </Text>
              </View>
            ) : null}
            {b.driftAlertTaskCount > 0 ? (
              <View
                style={[
                  styles.pill,
                  {
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusDanger }}>
                  {translateCount(
                    t,
                    b.driftAlertTaskCount,
                    "botGraph.driftAlertCountOne",
                    "botGraph.driftAlertCount",
                  )}
                </Text>
              </View>
            ) : null}
            {(b.pendingConfirmTaskCount ?? 0) > 0 ? (
              <View
                testID={`bot-graph-drawer-pending-confirm-${b.botId}`}
                style={[
                  styles.pill,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {translateCount(
                    t,
                    b.pendingConfirmTaskCount ?? 0,
                    "botGraph.pendingConfirmCountOne",
                    "botGraph.pendingConfirmCount",
                  )}
                </Text>
              </View>
            ) : null}
          </View>

          {(() => {
            const cleanOutgoing = formatOutgoingSummaryLabel(b.outgoingSummary, {
              wsAgents: (ws, agents) =>
                t(
                  agents === 1
                    ? "botGraph.liveOutSummaryWsAgentsOne"
                    : "botGraph.liveOutSummaryWsAgents",
                  { ws, agents },
                ),
              agents: (agents) =>
                translateCount(
                  t,
                  agents,
                  "botGraph.liveOutSummaryAgentsOne",
                  "botGraph.liveOutSummaryAgents",
                ),
              blocked: (count) => t("botGraph.liveOutSummaryBlocked", { count }),
              activeTasks: (count) =>
                translateCount(
                  t,
                  count,
                  "botGraph.liveOutSummaryActiveTasksOne",
                  "botGraph.liveOutSummaryActiveTasks",
                ),
            });
            if (!cleanOutgoing) return null;
            return (
              <View
                testID={`bot-graph-drawer-outgoing-${b.botId}`}
                style={[
                  styles.itemCard,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Text
                  style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foregroundMuted }}
                >
                  {t("botGraph.liveOutgoingSection")}
                </Text>
                <Text style={{ fontSize: 12, color: theme.colors.foreground }}>
                  {cleanOutgoing}
                </Text>
              </View>
            );
          })()}

          <View style={styles.actionRow}>
            <Pressable
              testID="bot-graph-drawer-open-thread-btn"
              accessibilityRole="button"
              onPress={() =>
                openHostBotWorkbench({
                  hostId,
                  botId: b.botId,
                  ...(b.name?.trim() ? { botName: b.name.trim() } : {}),
                  ...(b.primaryThreadId ? { threadId: b.primaryThreadId } : {}),
                  ...(actorMemberId ? { actorMemberId } : {}),
                })
              }
              style={[
                styles.btn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Icon name="ExternalLink" size={12} color={accentFg} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                {t("botGraph.openThreadAction")}
              </Text>
            </Pressable>
            <Pressable
              testID="bot-graph-drawer-open-tasks-btn"
              accessibilityRole="button"
              onPress={() =>
                openHostBotWorkbench({
                  hostId,
                  botId: b.botId,
                  ...(b.name?.trim() ? { botName: b.name.trim() } : {}),
                  inspectorTab: "tasks",
                  ...(actorMemberId ? { actorMemberId } : {}),
                })
              }
              style={[
                styles.btn,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="ListChecks" size={12} color={theme.colors.foreground} />
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t("botGraph.openTasksAction")}
              </Text>
            </Pressable>
            {b.primaryAgentId && navigation?.openAgent ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  openAgentWithHistory(navigation, {
                    agentId: b.primaryAgentId!,
                    serverId: hostId,
                    ...(b.name?.trim() ? { label: b.name.trim() } : {}),
                  })
                }
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Terminal" size={12} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("botGraph.openAgentAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {(() => {
            let botPermissionEntries = b.pendingPermissionEntries;
            if (
              botPermissionEntries.length === 0 &&
              b.pendingPermissions.length > 0 &&
              b.primaryAgentId
            ) {
              const fallbackAgentId = b.primaryAgentId;
              botPermissionEntries = b.pendingPermissions.map((permission) => ({
                agentId: fallbackAgentId,
                permission,
              }));
            }
            return renderPermissionEntries(botPermissionEntries, null, botOwner);
          })()}

          {(() => {
            const allBotThreads = [...(b.threadSummaries ?? []), ...(b.extraThreads ?? [])];
            const hasLoadedThreads = allBotThreads.length > 0;
            // Never pair "Active Threads (N)" with "No active threads" / "0 / N".
            const threadSectionCount = hasLoadedThreads
              ? Math.max(b.activeThreadCount ?? 0, allBotThreads.length)
              : 0;
            const truncatedCount = hasLoadedThreads
              ? Math.max(0, threadSectionCount - allBotThreads.length)
              : 0;
            return (
              <View testID="bot-graph-drawer-bot-threads" style={styles.sectionBlock}>
                <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                  {t("botGraph.botThreadsSection", { count: threadSectionCount })}
                </Text>
                {allBotThreads.length === 0 ? (
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t("botGraph.botThreadsEmptyHint")}
                  </Text>
                ) : (
                  allBotThreads.map((thr) => {
                    const waitMs = resolveThreadWaitingDurationMs(thr, topology?.generatedAt);
                    let statusHint: string | null = null;
                    let statusColor = theme.colors.foregroundMuted;
                    if (thr.runtimeStatus === "waiting_permission") {
                      statusHint = t("botGraph.runtimeStatusWaitingPermission");
                      statusColor = theme.colors.statusDanger;
                    } else if (thr.needsReply || thr.runtimeStatus === "needs_input") {
                      statusHint = t("botGraph.runtimeStatusNeedsInput");
                      statusColor = theme.colors.statusWarning;
                    }
                    const lifecycleColor =
                      thr.lifecycleState === "ready_to_archive"
                        ? theme.colors.statusWarning
                        : theme.colors.accent;
                    return (
                      <View
                        key={thr.threadId}
                        style={[
                          styles.itemCard,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: thr.needsReply
                              ? theme.colors.statusWarning
                              : theme.colors.border,
                          },
                        ]}
                      >
                        <View style={styles.rowBetween}>
                          <View
                            style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1 }}
                          >
                            <Icon name="MessageSquare" size={11} color={lifecycleColor} />
                            <Text
                              numberOfLines={1}
                              style={{
                                fontSize: 12,
                                fontWeight: "500",
                                color: theme.colors.foreground,
                                flex: 1,
                              }}
                            >
                              {thr.title}
                            </Text>
                          </View>
                          {thr.isPrimary ? (
                            <View
                              style={[
                                styles.pill,
                                {
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface1,
                                },
                              ]}
                            >
                              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                                {t("botGraph.botThreadPrimaryBadge")}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <View style={styles.rowBetween}>
                          <View style={{ flex: 1, gap: 2 }}>
                            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                              {t(getGraphThreadKindLabelKey(thr.kind))} ·{" "}
                              <Text style={{ fontSize: 11, color: lifecycleColor }}>
                                {t(getGraphThreadLifecycleLabelKey(thr.lifecycleState))}
                              </Text>
                              {statusHint ? (
                                <Text style={{ fontSize: 11, color: statusColor }}>
                                  {" "}
                                  · {statusHint}
                                </Text>
                              ) : null}
                            </Text>
                            {waitMs !== null ? (
                              <Text style={{ fontSize: 10, color: statusColor }}>
                                {t("botGraph.botThreadWaitingFor", {
                                  duration: formatTaskDurationCompact(waitMs),
                                })}
                              </Text>
                            ) : null}
                          </View>
                          <Pressable
                            testID={`bot-graph-drawer-open-bot-thread-${thr.threadId}`}
                            accessibilityRole="button"
                            hitSlop={4}
                            onPress={() =>
                              openHostBotWorkbench({
                                hostId,
                                botId: b.botId,
                                ...(b.name?.trim() ? { botName: b.name.trim() } : {}),
                                threadId: thr.threadId,
                                ...(actorMemberId ? { actorMemberId } : {}),
                              })
                            }
                            style={[
                              styles.smallBtn,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                              },
                            ]}
                          >
                            <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                            <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                              {t("botGraph.openThreadAction")}
                            </Text>
                          </Pressable>
                        </View>
                      </View>
                    );
                  })
                )}
                {truncatedCount > 0 ? (
                  <Text
                    testID="bot-graph-drawer-bot-threads-truncated"
                    style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                  >
                    {t("botGraph.botThreadsTruncatedHint", {
                      shown: allBotThreads.length,
                      total: threadSectionCount,
                    })}
                  </Text>
                ) : null}
              </View>
            );
          })()}

          {relatedRoots.length > 0 ? (
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.relatedRootTasksSection")}
              </Text>
              {relatedRoots.slice(0, 6).map((rc) => (
                <View
                  key={rc.rootTaskId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                    {rc.title}
                  </Text>
                  <View style={styles.rowBetween}>
                    <Text
                      style={{
                        fontSize: 11,
                        color: getBotTaskStatusTone(rc.status, theme),
                      }}
                    >
                      {t(getBotTaskStatusLabelKey(rc.status))} · {rc.totalTasks}
                    </Text>
                    <Pressable
                      testID={`bot-graph-drawer-flow-btn-${rc.rootTaskId}`}
                      accessibilityRole="button"
                      onPress={() => onOpenTaskFlow(rc.rootTaskId, rc.rootTaskId)}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                      <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                        {t("botGraph.viewTaskFlowAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    if (selection.kind === "agent") {
      const ag = selection.agent;
      const parentWs =
        topology?.workspaceGroups.find((w) => w.workspaceId === ag.workspaceId) ?? null;
      const ownerMeta = resolveAgentWorkspaceOwnerMeta({
        agent: ag,
        workspace: parentWs,
        topology,
      });
      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))}
              </Text>
            </View>
            {ag.isArchived ? (
              <View
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.archivedBadgeLabel")}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={styles.actionRow}>
            {navigation?.openAgent ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  openAgentWithHistory(navigation, {
                    agentId: ag.agentId,
                    serverId: hostId,
                    ...(ag.title?.trim() ? { label: ag.title.trim() } : {}),
                  })
                }
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                ]}
              >
                <Icon name="Terminal" size={12} color={accentFg} />
                <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                  {t("botGraph.openAgentAction")}
                </Text>
              </Pressable>
            ) : null}
            {ag.workspaceId && navigation?.openWorkspace ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const wsName = topology?.workspaceGroups
                    .find((w) => w.workspaceId === ag.workspaceId)
                    ?.name?.trim();
                  openWorkspaceWithHistory(navigation, {
                    workspaceId: ag.workspaceId!,
                    serverId: hostId,
                    ...(wsName ? { label: wsName } : {}),
                  });
                }}
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Server" size={12} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("botGraph.openWorkspaceAction")}
                </Text>
              </Pressable>
            ) : null}
            {ag.relatedTaskIds[0] ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onOpenTaskFlow(ag.relatedTaskIds[0]!, ag.relatedTaskIds[0]!)}
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="GitBranch" size={12} color={theme.colors.accent} />
                <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                  {t("botGraph.viewTaskFlowAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {renderPermissionList(ag.agentId, ag.workspaceId, ownerMeta, ag.pendingPermissions)}
        </View>
      );
    }

    if (selection.kind === "workspace" || selection.kind === "archived_agents") {
      const wg = selection.workspace;
      const showingArchivedFirst = selection.kind === "archived_agents";
      return (
        <View style={styles.bodyStack}>
          {wg.branch && !wg.displayLabel?.includes(wg.branch) ? (
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{wg.branch}</Text>
          ) : null}
          {wg.workspaceId && navigation?.openWorkspace ? (
            <View style={styles.actionRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  openWorkspaceWithHistory(navigation, {
                    workspaceId: wg.workspaceId!,
                    serverId: hostId,
                    ...(wg.name?.trim() ? { label: wg.name.trim() } : {}),
                  })
                }
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                ]}
              >
                <Icon name="ExternalLink" size={12} color={accentFg} />
                <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                  {t("botGraph.openWorkspaceAction")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {!showingArchivedFirst && wg.activeAgents.length > 0 ? (
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.activeAgentsSection", { count: wg.activeAgents.length })}
              </Text>
              {wg.activeAgents.map((ag) => (
                <View
                  key={ag.agentId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                    {ag.title}
                  </Text>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))}
                    </Text>
                    {navigation?.openAgent ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          openAgentWithHistory(navigation, {
                            agentId: ag.agentId,
                            serverId: hostId,
                            ...(ag.title?.trim() ? { label: ag.title.trim() } : {}),
                          })
                        }
                        style={[
                          styles.smallBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                          {t("botGraph.openAgentAction")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {ag.pendingPermissions.length > 0
                    ? renderPermissionList(
                        ag.agentId,
                        ag.workspaceId,
                        resolveAgentWorkspaceOwnerMeta({
                          agent: ag,
                          workspace: wg,
                          topology,
                        }),
                        ag.pendingPermissions,
                      )
                    : null}
                </View>
              ))}
            </View>
          ) : null}

          {wg.archivedAgents.length > 0 ? (
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.archivedAgentsSection", { count: wg.archivedCount })}
              </Text>
              {wg.archivedAgents.map((ag) => (
                <View
                  key={ag.agentId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, color: theme.colors.foreground }}>{ag.title}</Text>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))}
                    </Text>
                    {navigation?.openAgent ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          openAgentWithHistory(navigation, {
                            agentId: ag.agentId,
                            serverId: hostId,
                            ...(ag.title?.trim() ? { label: ag.title.trim() } : {}),
                          })
                        }
                        style={[
                          styles.smallBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                          {t("botGraph.openAgentAction")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    if (selection.kind === "thread") {
      const thr = selection.thread;
      const waitMs = resolveThreadWaitingDurationMs(thr, topology?.generatedAt);
      const linkedTasks = (topology?.tasks ?? []).filter((tk) => tk.threadId === thr.threadId);
      const outboundEdges = (topology?.edges ?? []).filter(
        (e) => e.fromNodeKey === thr.nodeKey && e.kind !== "thread_task",
      );
      let triggerSourceKey:
        | "bots.tasksTriggerDelegation"
        | "bots.tasksTriggerSchedule"
        | "bots.tasksTriggerEvent"
        | "bots.tasksTriggerUser" = "bots.tasksTriggerUser";
      if (thr.triggerSource === "delegation") {
        triggerSourceKey = "bots.tasksTriggerDelegation";
      } else if (thr.triggerSource === "schedule") {
        triggerSourceKey = "bots.tasksTriggerSchedule";
      } else if (thr.triggerSource === "event") {
        triggerSourceKey = "bots.tasksTriggerEvent";
      }
      const lifecycleColor =
        thr.lifecycleState === "ready_to_archive"
          ? theme.colors.statusWarning
          : theme.colors.accent;
      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t(getGraphThreadKindLabelKey(thr.kind))}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: lifecycleColor, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: lifecycleColor }}>
                {t(getGraphThreadLifecycleLabelKey(thr.lifecycleState))}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t(getBotRuntimeStatusLabelKey(thr.runtimeStatus))}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {t(triggerSourceKey)}
              </Text>
            </View>
            {thr.isPrimary ? (
              <View
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.botThreadPrimaryBadge")}
                </Text>
              </View>
            ) : null}
            {waitMs !== null ? (
              <View
                style={[
                  styles.pill,
                  {
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Icon name="Clock" size={10} color={theme.colors.statusWarning} />
                <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                  {t("botGraph.botThreadWaitingFor", {
                    duration: formatTaskDurationCompact(waitMs),
                  })}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={styles.actionRow}>
            <Pressable
              testID="bot-graph-drawer-thread-open-workbench-btn"
              accessibilityRole="button"
              onPress={() => {
                const resolvedName = resolveBotName(thr.botId);
                openHostBotWorkbench({
                  hostId,
                  botId: thr.botId,
                  ...(resolvedName ? { botName: resolvedName } : {}),
                  threadId: thr.threadId,
                  ...(actorMemberId ? { actorMemberId } : {}),
                });
              }}
              style={[
                styles.btn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Icon name="ExternalLink" size={12} color={accentFg} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                {t("botGraph.openThreadAction")}
              </Text>
            </Pressable>
            {thr.agentId && navigation?.openAgent ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  openAgentWithHistory(navigation, {
                    agentId: thr.agentId,
                    serverId: hostId,
                    ...(thr.title?.trim() ? { label: thr.title.trim() } : {}),
                  })
                }
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Terminal" size={12} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("botGraph.openAgentAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {linkedTasks.length > 0 ? (
            <View testID="bot-graph-drawer-thread-tasks" style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.threadLinkedTasksSection", { count: linkedTasks.length })}
              </Text>
              {linkedTasks.map((tk) => (
                <View
                  key={tk.taskId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                    {tk.title}
                  </Text>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: getBotTaskStatusTone(tk.status, theme) }}>
                      {t(getBotTaskStatusLabelKey(tk.status))}
                    </Text>
                    <Pressable
                      testID={`bot-graph-drawer-thread-task-flow-${tk.taskId}`}
                      accessibilityRole="button"
                      onPress={() => onOpenTaskFlow(tk.rootTaskId, tk.taskId)}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                      <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                        {t("botGraph.viewTaskFlowAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {outboundEdges.length > 0 ? (
            <View testID="bot-graph-drawer-thread-outbound" style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.threadOutboundLinksSection", { count: outboundEdges.length })}
              </Text>
              {outboundEdges.map((edge) => (
                <View
                  key={edge.edgeKey}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 12,
                        fontWeight: "500",
                        color: theme.colors.foreground,
                        flex: 1,
                      }}
                    >
                      {resolveGraphNodeLabel(edge.toNodeKey)}
                    </Text>
                    <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                      {`${t(getTopologyEdgeKindLabelKey(edge.kind))} · ${edge.count}`}
                    </Text>
                  </View>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    if (selection.kind === "topology_task") {
      const task = selection.task;
      const ownerBot = topology?.bots.find((b) => b.botId === task.ownerBotId) ?? null;
      const statusColor = getBotTaskStatusTone(task.status, theme);
      const executorKind: BotTaskExecutorKind = task.executorKind ?? "self";
      const executorMeta = getDrawerExecutorMeta(executorKind);
      const secondaryExecutorKinds = (task.executorKinds ?? []).filter(
        (kind) => kind !== executorKind && kind !== "self",
      );
      const delegationRunCount =
        activeDetail?.task.delegationRunCount ?? task.delegationRunCount ?? 0;
      const reopenCount = activeDetail?.task.reopenCount ?? task.reopenCount ?? 0;
      const depthLimitReached = Boolean(
        activeDetail?.task.delegationDepthLimitReached ||
        task.delegationDepthLimitReached ||
        (activeDetail?.task.delegationDepth ?? task.delegationDepth ?? 0) >= 2,
      );
      const effectiveProgress = activeDetail?.task.progress;
      const subtree = effectiveProgress?.subtree;
      const effectiveDriftState = activeDetail?.task.driftState ?? task.driftState;
      const effectiveDriftReason = activeDetail?.task.driftReason ?? task.driftReason ?? null;
      const isSubtreePendingRollup =
        effectiveDriftState === "pending_confirm" &&
        (effectiveDriftReason === "subtree_finished_unconfirmed" ||
          Boolean(subtree && subtree.settled && !subtree.stuck && subtree.done > 0));
      const criteriaItems = normalizeAcceptanceCriteria(activeDetail?.task.acceptanceCriteria);
      const progressNoteEvents = (activeDetail?.events ?? []).filter(
        (ev) => ev.eventKind === "progress_note",
      );

      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                { borderColor: statusColor, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: statusColor }}>
                {t(getBotTaskStatusLabelKey(task.status))}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {ownerBot?.name ?? task.ownerBotId}
              </Text>
            </View>
            <View
              testID="bot-graph-drawer-executor-badge"
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name={executorMeta.icon} size={10} color={theme.colors.foregroundMuted} />
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t(executorMeta.labelKey)}
              </Text>
            </View>
            {secondaryExecutorKinds.map((kind) => {
              const labelKey = getDrawerSecondaryExecutorLabelKey(kind);
              if (!labelKey) return null;
              return (
                <View
                  key={`sec:${kind}`}
                  style={[
                    styles.pill,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                    {t(labelKey)}
                  </Text>
                </View>
              );
            })}
            {delegationRunCount > 0 ? (
              <View
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {translateCount(
                    t,
                    delegationRunCount,
                    "bots.tasksDelegationRunCountBadgeOne",
                    "bots.tasksDelegationRunCountBadge",
                  )}
                </Text>
              </View>
            ) : null}
            {reopenCount > 0 ? (
              <View
                style={[
                  styles.pill,
                  {
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                  {t("bots.tasksReopenHistoryCount", { count: reopenCount })}
                </Text>
              </View>
            ) : null}
            {depthLimitReached ? (
              <View
                testID="bot-graph-drawer-depth-limit"
                style={[
                  styles.pill,
                  {
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Icon name="ShieldAlert" size={10} color={theme.colors.statusWarning} />
                <Text
                  style={{ fontSize: 10, fontWeight: "600", color: theme.colors.statusWarning }}
                >
                  {t("bots.tasksDepthLimitBadge")}
                </Text>
              </View>
            ) : null}
          </View>

          {effectiveDriftState === "needs_review" ? (
            <View
              style={[
                styles.blockerCallout,
                { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08) },
              ]}
            >
              <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "600",
                  color: theme.colors.statusDanger,
                  flex: 1,
                }}
              >
                {effectiveDriftReason === "execution_failed_or_closed"
                  ? t("bots.tasksDriftFailedTitle")
                  : t("bots.tasksDriftTitle")}
              </Text>
            </View>
          ) : null}

          {effectiveDriftState === "pending_confirm" ? (
            <View
              testID={`bot-graph-drawer-pending-confirm-${task.taskId}`}
              style={[
                styles.alertBox,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="Clock" size={12} color={theme.colors.foregroundMuted} />
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}>
                {isSubtreePendingRollup
                  ? `${t("botGraph.subtreePendingConfirmBadge")} · ${t("bots.tasksPendingRollupConfirmTitle")}`
                  : t("bots.tasksPendingConfirmTitle")}
              </Text>
            </View>
          ) : null}

          <View style={styles.actionRow}>
            <Pressable
              testID="bot-graph-drawer-topology-task-flow-btn"
              accessibilityRole="button"
              onPress={() => onOpenTaskFlow(task.rootTaskId, task.taskId)}
              style={[
                styles.btn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Icon name="GitBranch" size={12} color={accentFg} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                {t("botGraph.viewTaskFlowAction")}
              </Text>
            </Pressable>
            <Pressable
              testID="bot-graph-drawer-topology-task-list-btn"
              accessibilityRole="button"
              onPress={() => {
                const resolvedName = ownerBot?.name?.trim() || resolveBotName(task.ownerBotId);
                openHostBotWorkbench({
                  hostId,
                  botId: task.ownerBotId,
                  ...(resolvedName ? { botName: resolvedName } : {}),
                  inspectorTab: "tasks",
                  focusTaskId: task.taskId,
                  ...(actorMemberId ? { actorMemberId } : {}),
                });
              }}
              style={[
                styles.btn,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="ListChecks" size={12} color={theme.colors.foreground} />
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t("botGraph.openTasksAction")}
              </Text>
            </Pressable>
            {task.threadId ? (
              <Pressable
                testID="bot-graph-drawer-topology-task-thread-btn"
                accessibilityRole="button"
                onPress={() => {
                  const resolvedName = ownerBot?.name?.trim() || resolveBotName(task.ownerBotId);
                  openHostBotWorkbench({
                    hostId,
                    botId: task.ownerBotId,
                    ...(resolvedName ? { botName: resolvedName } : {}),
                    threadId: task.threadId!,
                    ...(actorMemberId ? { actorMemberId } : {}),
                  });
                }}
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="MessageSquare" size={12} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("botGraph.openThreadAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <BotTaskDecisionsSection
            taskId={task.taskId}
            decisions={activeDetail?.decisions ?? []}
            canEdit={activeTaskCanEdit}
            actorMemberId={actorMemberId}
            hostEntry={activeHostEntry}
            theme={theme}
            onDecisionMutated={() => {
              setDetailRefreshTick((v) => v + 1);
            }}
          />

          {renderThreeSectionProgress({
            progress: effectiveProgress,
            isSubtreePendingRollup,
            criteriaItems,
            progressNoteEvents,
            // PR #69 R1 LOW: only server-filtered childTasks from getBotTask; never fallback to topology.tasks/flow.tasks
            childRows: activeDetail ? activeDetail.childTasks : [],
            completedItems: activeDetail?.completedItems ?? [],
            inboundRuns: activeDetail?.delegations ?? [],
            outboundRuns: activeDetail?.outboundDelegations ?? [],
          })}
        </View>
      );
    }

    if (selection.kind === "handoff_target") {
      const target = selection.target;
      const handoffEdges = (topology?.edges ?? []).filter(
        (e) => e.toNodeKey === target.nodeKey && e.kind === "handoff",
      );
      const handoffItems = handoffEdges.flatMap((e) => e.items);
      const rootIdSet = new Set(target.relatedRootTaskIds);
      const taskIdSet = new Set(target.relatedTaskIds);
      const relatedRoots = (topology?.rootTaskChoices ?? []).filter((rc) =>
        rootIdSet.has(rc.rootTaskId),
      );
      const relatedWorkspaces = (topology?.workspaceGroups ?? []).filter((wg) => {
        if (wg.ownerId && wg.ownerId === target.targetId) {
          return true;
        }
        return (
          wg.activeAgents.some((ag) =>
            ag.relatedTaskIds.some((id) => taskIdSet.has(id) || rootIdSet.has(id)),
          ) ||
          wg.archivedAgents.some((ag) =>
            ag.relatedTaskIds.some((id) => taskIdSet.has(id) || rootIdSet.has(id)),
          )
        );
      });
      const targetHandle =
        target.targetKind === "member" ? `@${target.targetId}` : `@team:${target.targetId}`;

      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                {
                  borderColor: theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Icon
                name={target.targetKind === "member" ? "UserCheck" : "Users"}
                size={11}
                color={theme.colors.statusWarning}
              />
              <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusWarning }}>
                {t(
                  target.targetKind === "member"
                    ? "botGraph.handoffTargetMember"
                    : "botGraph.handoffTargetTeam",
                )}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  target.activeCount,
                  "botGraph.activeTasksCountOne",
                  "botGraph.activeTasksCount",
                )}
              </Text>
            </View>
          </View>

          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{targetHandle}</Text>

          {handoffItems.length > 0 ? (
            <View testID="bot-graph-drawer-handoff-links" style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.handoffLinksSection", { count: handoffItems.length })}
              </Text>
              {handoffItems.map((item) => (
                <View
                  key={`${item.kind}:${item.id}`}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                    {item.title}
                  </Text>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t(getGraphEdgeItemKindLabelKey(item.kind))} · {formatStatusText(item.status)}
                    </Text>
                    {item.rootTaskId ? (
                      <Pressable
                        testID={`bot-graph-drawer-handoff-flow-${item.rootTaskId}`}
                        accessibilityRole="button"
                        onPress={() => onOpenTaskFlow(item.rootTaskId!, null)}
                        style={[
                          styles.smallBtn,
                          {
                            borderColor: theme.colors.accent,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                        <Text
                          style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}
                        >
                          {t("botGraph.viewTaskFlowAction")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {relatedRoots.length > 0 ? (
            <View testID="bot-graph-drawer-handoff-roots" style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.relatedRootTasksSection")}
              </Text>
              {relatedRoots.map((rc) => (
                <View
                  key={rc.rootTaskId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                    {rc.title}
                  </Text>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: getBotTaskStatusTone(rc.status, theme) }}>
                      {t(getBotTaskStatusLabelKey(rc.status))}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => onOpenTaskFlow(rc.rootTaskId, rc.rootTaskId)}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                      <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                        {t("botGraph.viewTaskFlowAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {relatedWorkspaces.length > 0 ? (
            <View testID="bot-graph-drawer-handoff-workspaces" style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.handoffRelatedWorkspacesSection", { count: relatedWorkspaces.length })}
              </Text>
              {relatedWorkspaces.map((wg) => (
                <View
                  key={wg.nodeKey}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text
                        numberOfLines={1}
                        style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}
                      >
                        {formatWorkspaceLabel(wg)}
                      </Text>
                      {wg.branch && !wg.displayLabel?.includes(wg.branch) ? (
                        <Text
                          numberOfLines={1}
                          style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                        >
                          {wg.branch}
                        </Text>
                      ) : null}
                    </View>
                    {wg.workspaceId && navigation?.openWorkspace ? (
                      <Pressable
                        testID={`bot-graph-drawer-handoff-ws-${wg.workspaceId}`}
                        accessibilityRole="button"
                        onPress={() =>
                          openWorkspaceWithHistory(navigation, {
                            workspaceId: wg.workspaceId!,
                            serverId: hostId,
                            ...(wg.name?.trim() ? { label: wg.name.trim() } : {}),
                          })
                        }
                        style={[
                          styles.smallBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                        <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                          {t("botGraph.openWorkspaceAction")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    if (selection.kind === "edge") {
      const edge = selection.edge;
      const sourceEdges = selection.sourceEdges;
      const isHist = edge.layer === "history_30d" || edge.kind === "bot_bot_history_30d";
      let edgeBody: React.ReactNode;
      if (edge.items.length > 0) {
        edgeBody = (
          <View style={styles.sectionBlock}>
            {edge.items.map((item) => (
              <View
                key={`${item.kind}:${item.id}`}
                style={[
                  styles.itemCard,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                  {item.title}
                </Text>
                <View style={styles.rowBetween}>
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t(getGraphEdgeItemKindLabelKey(item.kind))} · {formatStatusText(item.status)}
                  </Text>
                  {item.rootTaskId ? (
                    <Pressable
                      testID={`bot-graph-edge-item-flow-${item.rootTaskId}`}
                      accessibilityRole="button"
                      onPress={() =>
                        onOpenTaskFlow(item.rootTaskId!, item.kind === "task" ? item.id : null)
                      }
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                      <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                        {t("botGraph.viewTaskFlowAction")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ))}
            {edge.count > edge.items.length ? (
              <Text
                testID="bot-graph-drawer-edge-partial-note"
                style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
              >
                {t("botGraph.edgeItemsPartialNote", {
                  shown: edge.items.length,
                  total: edge.count,
                })}
              </Text>
            ) : null}
          </View>
        );
      } else if (sourceEdges && sourceEdges.length > 1) {
        edgeBody = (
          <View style={styles.sectionBlock}>
            {sourceEdges.map((se) => (
              <View
                key={se.edgeKey}
                style={[
                  styles.itemCard,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                  {t(getTopologyEdgeKindLabelKey(se.kind))}
                </Text>
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {translateCount(
                    t,
                    se.count,
                    "botGraph.edgeItemsCountOne",
                    "botGraph.edgeItemsCount",
                  )}
                </Text>
              </View>
            ))}
          </View>
        );
      } else {
        edgeBody = (
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
            {t("botGraph.edgeStructuralNote")}
          </Text>
        );
      }
      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                {
                  borderColor: isHist ? theme.colors.border : theme.colors.accent,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "600",
                  color: isHist ? theme.colors.foregroundMuted : theme.colors.accent,
                }}
              >
                {isHist ? t("botGraph.history30dBadge") : t("botGraph.activeEdgeBadge")}
              </Text>
            </View>
            <View
              testID="bot-graph-drawer-edge-kind-pill"
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t(getTopologyEdgeKindLabelKey(edge.kind))}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  edge.count,
                  "botGraph.edgeItemsCountOne",
                  "botGraph.edgeItemsCount",
                )}
              </Text>
            </View>
            {sourceEdges && sourceEdges.length > 1 ? (
              <View
                testID="bot-graph-drawer-edge-merged-pill"
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.aggregatedEdgeSummary", { count: sourceEdges.length })}
                </Text>
              </View>
            ) : null}
          </View>

          {edgeBody}
        </View>
      );
    }

    // selection.kind === "task_node"
    const task = selection.task;
    const ownerBot = topology?.bots.find((b) => b.botId === task.ownerBotId) ?? null;
    const taskOwner: WorkspaceOwnerMetadata | null = ownerBot
      ? {
          id: `bot:${ownerBot.botId}`,
          kind: "bot",
          name: ownerBot.name,
          email: SYSTEM_BOT_DEFAULT_EMAIL,
          assignedAt: flow?.generatedAt ?? topology?.generatedAt ?? "",
        }
      : {
          id: `bot:${task.ownerBotId}`,
          kind: "bot",
          name: task.ownerBotName,
          email: SYSTEM_BOT_DEFAULT_EMAIL,
          assignedAt: flow?.generatedAt ?? topology?.generatedAt ?? "",
        };
    const statusColor = getBotTaskStatusTone(task.status, theme);
    const executorKind: BotTaskExecutorKind = task.executorKind ?? "self";
    const executorMeta = getDrawerExecutorMeta(executorKind);
    const secondaryExecutorKinds = (task.executorKinds ?? []).filter(
      (kind) => kind !== executorKind && kind !== "self",
    );
    const delegationRunCount =
      activeDetail?.task.delegationRunCount ?? task.delegationRunCount ?? 0;
    const reopenCount = activeDetail?.task.reopenCount ?? task.reopenCount ?? 0;
    const depthLimitReached = Boolean(
      activeDetail?.task.delegationDepthLimitReached ||
      task.delegationDepthLimitReached ||
      (activeDetail?.task.delegationDepth ?? task.delegationDepth ?? 0) >= 2,
    );

    const effectiveProgress = activeDetail?.task.progress ?? task.progress;
    const subtree = effectiveProgress?.subtree;
    const isSubtreePendingRollup =
      task.driftState === "pending_confirm" &&
      (task.driftReason === "subtree_finished_unconfirmed" ||
        Boolean(subtree && subtree.settled && !subtree.stuck && subtree.done > 0));

    const criteriaItems = normalizeAcceptanceCriteria(activeDetail?.task.acceptanceCriteria);
    const progressNoteEvents = (activeDetail?.events ?? []).filter(
      (ev) => ev.eventKind === "progress_note",
    );

    const childRows = activeDetail
      ? activeDetail.childTasks
      : (flow?.tasks ?? [])
          .filter((item) => item.parentTaskId === task.taskId)
          .map((item) => ({
            taskId: item.taskId,
            title: item.title,
            status: item.status,
            ownerBotId: item.ownerBotId,
            driftState: item.driftState,
          }));

    const completedItems: BotTaskCompletedItem[] =
      activeDetail !== null
        ? (activeDetail.completedItems ?? [])
        : task.deliverables.map((del) => ({
            id: `deliv:${del.deliverableId}`,
            source: "deliverable",
            kind: del.kind,
            label: del.label,
            ref: del.ref,
            taskId: del.taskId,
            workspaceId: del.workspaceId ?? null,
            agentId: del.agentId ?? null,
            createdAt: del.createdAt,
          }));

    const inboundRuns = activeDetail?.delegations ?? [];
    const outboundRuns = activeDetail?.outboundDelegations ?? [];

    return (
      <View style={styles.bodyStack}>
        <View style={styles.metaChips}>
          <View
            style={[
              styles.pill,
              { borderColor: statusColor, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Text style={{ fontSize: 11, fontWeight: "600", color: statusColor }}>
              {t(getBotTaskStatusLabelKey(task.status))}
            </Text>
          </View>
          <View
            style={[
              styles.pill,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
              {task.ownerBotName}
            </Text>
          </View>
          <View
            style={[
              styles.pill,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="Clock" size={10} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {formatTaskDurationCompact(task.durationMs)}
            </Text>
          </View>
          <View
            testID="bot-graph-drawer-executor-badge"
            style={[
              styles.pill,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name={executorMeta.icon} size={10} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
              {task.executorTargetLabel
                ? `${t(executorMeta.labelKey)}: ${task.executorTargetLabel}`
                : t(executorMeta.labelKey)}
            </Text>
          </View>
          {secondaryExecutorKinds.map((kind) => {
            const labelKey = getDrawerSecondaryExecutorLabelKey(kind);
            if (!labelKey) return null;
            return (
              <View
                key={`sec:${kind}`}
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {t(labelKey)}
                </Text>
              </View>
            );
          })}
          {delegationRunCount > 0 ? (
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {translateCount(
                  t,
                  delegationRunCount,
                  "bots.tasksDelegationRunCountBadgeOne",
                  "bots.tasksDelegationRunCountBadge",
                )}
              </Text>
            </View>
          ) : null}
          {reopenCount > 0 ? (
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                {t("bots.tasksReopenHistoryCount", { count: reopenCount })}
              </Text>
            </View>
          ) : null}
          {depthLimitReached ? (
            <View
              testID="bot-graph-drawer-depth-limit"
              style={[
                styles.pill,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Icon name="ShieldAlert" size={10} color={theme.colors.statusWarning} />
              <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.statusWarning }}>
                {t("bots.tasksDepthLimitBadge")}
              </Text>
            </View>
          ) : null}
        </View>

        {task.summary ? (
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{task.summary}</Text>
        ) : null}

        {task.blockedReason ? (
          <View
            testID="bot-graph-drawer-blocked-reason"
            style={[
              styles.blockerCallout,
              { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08) },
            ]}
          >
            <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
            <Text style={{ fontSize: 11, color: theme.colors.statusDanger, flex: 1 }}>
              {task.blockedReason}
            </Text>
          </View>
        ) : null}

        {task.driftState === "needs_review" ? (
          <View
            style={[
              styles.blockerCallout,
              { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08) },
            ]}
          >
            <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
            <Text
              style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusDanger, flex: 1 }}
            >
              {task.driftReason === "execution_failed_or_closed"
                ? t("bots.tasksDriftFailedTitle")
                : t("bots.tasksDriftTitle")}
            </Text>
          </View>
        ) : null}

        {task.driftState === "pending_confirm" ? (
          <View
            testID={`bot-graph-drawer-pending-confirm-${task.taskId}`}
            style={[
              styles.alertBox,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="Clock" size={12} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}>
              {isSubtreePendingRollup
                ? `${t("botGraph.subtreePendingConfirmBadge")} · ${t("bots.tasksPendingRollupConfirmTitle")}`
                : t("bots.tasksPendingConfirmTitle")}
            </Text>
          </View>
        ) : null}

        {task.unmetDependencies.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionTitle, { color: theme.colors.statusWarning }]}>
              {t("botGraph.unmetDepsSection", { count: task.unmetDependencies.length })}
            </Text>
            {task.unmetDependencies.map((dep) => (
              <Text key={dep.taskId} style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                · {dep.title} ({t(getBotTaskStatusLabelKey(dep.status))})
              </Text>
            ))}
          </View>
        ) : null}

        <View style={styles.actionRow}>
          <Pressable
            testID="bot-graph-drawer-locate-topology-btn"
            accessibilityRole="button"
            onPress={() =>
              onLocateInTopology({
                rootTaskId: task.rootTaskId,
                rootTaskIds: [task.rootTaskId],
                nodeKey: `bot:${task.ownerBotId}`,
              })
            }
            style={[
              styles.btn,
              { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
            ]}
          >
            <Icon name="GitMerge" size={12} color={accentFg} />
            <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
              {t("botGraph.locateInTopologyAction")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              const resolvedName =
                task.ownerBotName?.trim() ||
                ownerBot?.name?.trim() ||
                resolveBotName(task.ownerBotId);
              openHostBotWorkbench({
                hostId,
                botId: task.ownerBotId,
                ...(resolvedName ? { botName: resolvedName } : {}),
                inspectorTab: "tasks",
                focusTaskId: task.taskId,
                ...(actorMemberId ? { actorMemberId } : {}),
              });
            }}
            style={[
              styles.btn,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="ListChecks" size={12} color={theme.colors.foreground} />
            <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
              {t("botGraph.openTasksAction")}
            </Text>
          </Pressable>
        </View>

        <BotTaskDecisionsSection
          taskId={task.taskId}
          decisions={activeDetail?.decisions ?? []}
          canEdit={activeTaskCanEdit}
          actorMemberId={actorMemberId}
          hostEntry={activeHostEntry}
          theme={theme}
          onDecisionMutated={() => {
            setDetailRefreshTick((v) => v + 1);
          }}
        />

        {renderThreeSectionProgress({
          progress: effectiveProgress,
          isSubtreePendingRollup,
          criteriaItems,
          progressNoteEvents,
          childRows,
          completedItems,
          inboundRuns,
          outboundRuns,
        })}

        {(task.linkedThreads?.length ?? 0) > 0 ? (
          <View testID="bot-graph-drawer-linked-threads" style={styles.sectionBlock}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("botGraph.linkedThreadsSection", { count: task.linkedThreads!.length })}
            </Text>
            {task.linkedThreads!.map((thr) => {
              let kindKey:
                | "bots.threadKindHuman"
                | "bots.threadKindDelegation"
                | "bots.threadKindSchedule" = "bots.threadKindHuman";
              if (thr.kind === "delegation") {
                kindKey = "bots.threadKindDelegation";
              } else if (thr.kind === "schedule") {
                kindKey = "bots.threadKindSchedule";
              }
              let lifecycleKey:
                | "bots.threadLifecycleActive"
                | "bots.threadLifecycleReady"
                | "bots.threadLifecycleArchived"
                | "bots.threadLifecycleUserArchived" = "bots.threadLifecycleActive";
              let lifecycleColor = theme.colors.accent;
              if (thr.lifecycleState === "ready_to_archive") {
                lifecycleKey = "bots.threadLifecycleReady";
                lifecycleColor = theme.colors.statusWarning;
              } else if (thr.lifecycleState === "archived") {
                lifecycleKey =
                  thr.archivedReason === "user"
                    ? "bots.threadLifecycleUserArchived"
                    : "bots.threadLifecycleArchived";
                lifecycleColor = theme.colors.foregroundMuted;
              }
              return (
                <View
                  key={thr.threadId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1 }}>
                      <Icon name="MessageSquare" size={11} color={lifecycleColor} />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 12,
                          fontWeight: "500",
                          color: theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {thr.title}
                      </Text>
                    </View>
                  </View>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t(kindKey)} ·{" "}
                      <Text style={{ fontSize: 11, color: lifecycleColor }}>{t(lifecycleKey)}</Text>
                    </Text>
                    <Pressable
                      testID={`bot-graph-drawer-open-thread-${thr.threadId}`}
                      accessibilityRole="button"
                      hitSlop={4}
                      onPress={() => {
                        const resolvedName = resolveBotName(thr.botId);
                        openHostBotWorkbench({
                          hostId,
                          botId: thr.botId,
                          ...(resolvedName ? { botName: resolvedName } : {}),
                          threadId: thr.threadId,
                          ...(actorMemberId ? { actorMemberId } : {}),
                        });
                      }}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                      <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                        {t("botGraph.openThreadAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}

        {task.mountedAgents.map((ag) => {
          const matchedWs = ag.workspaceId
            ? topology?.workspaceGroups.find((w) => w.workspaceId === ag.workspaceId)
            : undefined;
          return (
            <View key={ag.agentId} style={styles.sectionBlock}>
              <View
                style={[
                  styles.itemCard,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                  {ag.title} ({t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))})
                </Text>
                {matchedWs ? (
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                  >
                    {formatWorkspaceLabel(matchedWs)}
                  </Text>
                ) : null}
                {navigation?.openAgent ? (
                  <View style={styles.actionRow}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        openAgentWithHistory(navigation, {
                          agentId: ag.agentId,
                          serverId: hostId,
                          ...(ag.title?.trim() ? { label: ag.title.trim() } : {}),
                        })
                      }
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="Terminal" size={11} color={theme.colors.foreground} />
                      <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                        {t("botGraph.openAgentAction")}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
              {renderPermissionList(ag.agentId, ag.workspaceId, taskOwner, ag.pendingPermissions)}
            </View>
          );
        })}
      </View>
    );
  };

  if (!wideDesktop) {
    return (
      <Modal
        open={Boolean(selection)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
        title={headerTitle}
        icon={<Icon name="Layers" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <ScrollView style={{ maxHeight: 480 }}>{renderBody()}</ScrollView>
        </Modal.Content>
      </Modal>
    );
  }

  return (
    <View
      testID="bot-graph-detail-drawer"
      style={[
        styles.dockedDrawer,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={[styles.drawerHeader, { borderBottomColor: theme.colors.border }]}>
        <Text
          numberOfLines={1}
          style={{ fontSize: 14, fontWeight: "700", color: theme.colors.foreground, flex: 1 }}
        >
          {headerTitle}
        </Text>
        <Pressable
          testID="bot-graph-drawer-close-btn"
          accessibilityRole="button"
          accessibilityLabel={t("botGraph.closeDrawerA11y")}
          onPress={onClose}
          hitSlop={6}
          style={styles.closeBtn}
        >
          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      <ScrollView style={styles.drawerScroll} contentContainerStyle={styles.drawerScrollContent}>
        {renderBody()}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  dockedDrawer: {
    width: 380,
    borderLeftWidth: 1,
    flexShrink: 0,
  },
  drawerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  closeBtn: {
    padding: 4,
    borderRadius: 6,
  },
  drawerScroll: {
    flex: 1,
  },
  drawerScrollContent: {
    padding: 14,
  },
  bodyStack: {
    gap: 12,
  },
  botHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  metaChips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  sectionBlock: {
    gap: 6,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  itemCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 9,
    gap: 6,
  },
  permCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
  },
  alertBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 7,
    padding: 8,
  },
  blockerCallout: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 7,
    padding: 8,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  progressSectionCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 7,
  },
  sectionListGap: {
    gap: 5,
  },
  criterionRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  noteCard: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  dualTrackRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  progressTrack: {
    flex: 1,
    height: 4,
    borderRadius: 2,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 2,
  },
  childRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  blockedFocusBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  blockedInlinePanel: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 8,
  },
  blockedNoteInput: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 12,
  },
});
