import React, { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  openExternalUrl,
  type PluginHostProps,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatCronHumanReadable,
  formatTaskDurationCompact,
  normalizeAcceptanceCriteria,
  resolveThreadWaitingDurationMs,
  sanitizeRelatedPrUrl,
  SYSTEM_BOT_DEFAULT_EMAIL,
  type BotGraphPendingPermissionEntry,
  type BotGraphRecentDispatch,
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
  type BotGraphTriggerRunSummary,
  type BotTaskCompletedItem,
  type BotTaskDelegationRun,
  type BotTaskDetail,
  type BotTaskExecutionProgress,
  type BotTaskExecutorKind,
  type BotTaskProgress,
  type TriagePermissionSummary,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import {
  BotGraphBlockedDrawerBody,
  reconcileBlockedPendingRetries,
  reconcileDispatchedBlockedThreads,
  type DispatchedBlockedThreadEntry,
  type PendingBlockedRetryEntry,
} from "./bot-graph-blocked-drawer-body.js";
import {
  blendOpaqueColor,
  ensureContrastColor,
  pickReadableForeground,
  withColorAlpha,
} from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import { BotTaskDecisionsSection } from "./bot-task-decisions-section.js";
import {
  BotGraphDrawerThreadsSection,
  matchesThreadEdgeFilter,
  type BotGraphEdgeFilterState,
} from "./bot-graph-drawer-threads-section.js";
import { readLocalStorageItem, setWebElementTitle, writeLocalStorageItem } from "./web.js";
import {
  filterCleanUpcomingSchedules,
  formatCompactModelLabel,
  formatLiveElapsedDuration,
  formatScheduleClockBadge,
  formatTriggerFallbackReasonLabel,
  getBotDirectDispatchCounts,
  getWorkspaceHostStatusLabelKey,
  getWorkspacePrStateLabelKey,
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
import {
  getAgentCancelDisabledReasonLabelKey,
  WorkspaceAgentCancelModal,
  type WorkspaceAgentCancelTarget,
} from "./workspace-agent-cancel-modal.js";

export type BotGraphDrawerBotTab = "threads" | "schedules" | "workspaces" | "stats";

export const BOT_GRAPH_DRAWER_MIN_WIDTH = 380;
export const BOT_GRAPH_DRAWER_MAX_WIDTH = 560;
export const BOT_GRAPH_DRAWER_DEFAULT_WIDTH = 380;
export const BOT_GRAPH_DRAWER_WIDTH_STORAGE_KEY = "team-collab:bot-graph-drawer-width";

export function resolveEffectiveDrawerMaxWidth(maxViewportWidth?: number): number {
  const viewportCap =
    typeof maxViewportWidth === "number" &&
    Number.isFinite(maxViewportWidth) &&
    maxViewportWidth > 0
      ? Math.max(BOT_GRAPH_DRAWER_MIN_WIDTH, Math.floor(maxViewportWidth - 80))
      : BOT_GRAPH_DRAWER_MAX_WIDTH;
  return Math.min(BOT_GRAPH_DRAWER_MAX_WIDTH, viewportCap);
}

export function clampBotGraphDrawerWidth(raw: number, maxViewportWidth?: number): number {
  if (!Number.isFinite(raw)) return BOT_GRAPH_DRAWER_DEFAULT_WIDTH;
  const effectiveMax = resolveEffectiveDrawerMaxWidth(maxViewportWidth);
  return Math.max(BOT_GRAPH_DRAWER_MIN_WIDTH, Math.min(effectiveMax, Math.round(raw)));
}

function isTriggerFailureStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const norm = status.trim().toLowerCase();
  return (
    norm === "failed" ||
    norm === "error" ||
    norm === "blocked_budget" ||
    norm === "blocked_rate_limit" ||
    norm === "blocked_paused"
  );
}

export type BotGraphSelection =
  | { kind: "member"; member: BotGraphTopologyMemberNode }
  | { kind: "trigger"; trigger: BotGraphTopologyTriggerNode }
  | {
      kind: "bot";
      bot: BotGraphTopologyBotNode;
      initialTab?: BotGraphDrawerBotTab;
      tabRequestId?: number;
    }
  | { kind: "bot_schedules"; bot: BotGraphTopologyBotNode; tabRequestId?: number }
  | { kind: "bot_blocked"; bot: BotGraphTopologyBotNode; focusRootTaskId?: string | null }
  | { kind: "thread"; thread: BotGraphTopologyThreadNode }
  | { kind: "topology_task"; task: BotGraphTopologyTaskNode }
  | { kind: "handoff_target"; target: BotGraphTopologyHandoffTargetNode }
  | { kind: "workspace"; workspace: BotGraphTopologyWorkspaceGroup }
  | { kind: "empty_workspaces"; workspaces: readonly BotGraphTopologyWorkspaceGroup[] }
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
  viewportWidth?: number;
  edgeFilter?: BotGraphEdgeFilterState | null;
  fallbackTriggerRunSummary?: BotGraphTriggerRunSummary | null;
  fallbackTriggers?: readonly BotGraphTopologyTriggerNode[] | null;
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
  pendingBlockedRetries?: Record<string, PendingBlockedRetryEntry>;
  onChangePendingBlockedRetries?: React.Dispatch<
    React.SetStateAction<Record<string, PendingBlockedRetryEntry>>
  >;
  dispatchedBlockedThreads?: Record<string, DispatchedBlockedThreadEntry>;
  onChangeDispatchedBlockedThreads?: React.Dispatch<
    React.SetStateAction<Record<string, DispatchedBlockedThreadEntry>>
  >;
  onOpenTriggersTab?(): void;
  onViewAllBotThreads?(bot: BotGraphTopologyBotNode): void;
  onDrawerWidthChange?(width: number): void;
  onPermissionCompleted(): void;
  onClearEdgeFilter?(): void;
  onConfirmModalOpenChange?(open: boolean): void;
  onToast?(toast: { tone: "ok" | "warn" | "bad"; message: string }): void;
  pendingCancelTarget?: WorkspaceAgentCancelTarget | null;
  onConsumePendingCancelTarget?(): void;
}

function isHttpUrl(ref: string): boolean {
  return /^https?:\/\//i.test(ref.trim());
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

function getDrawerSelectionKey(selection: BotGraphSelection | null): string | null {
  if (!selection) return null;
  if (selection.kind === "edge") return selection.edge.edgeKey;
  if (selection.kind === "task_node") return selection.task.taskId;
  if (selection.kind === "thread") return selection.thread.nodeKey;
  if (selection.kind === "topology_task") return selection.task.nodeKey;
  if (selection.kind === "handoff_target") return selection.target.nodeKey;
  if (selection.kind === "workspace" || selection.kind === "archived_agents") {
    return `${selection.kind}:${selection.workspace.nodeKey}`;
  }
  if (selection.kind === "empty_workspaces") return "empty_workspaces";
  if (selection.kind === "member") return selection.member.nodeKey;
  if (selection.kind === "trigger") return selection.trigger.nodeKey;
  if (selection.kind === "bot") {
    return selection.initialTab
      ? `${selection.bot.nodeKey}:tab:${selection.initialTab}`
      : selection.bot.nodeKey;
  }
  if (selection.kind === "bot_schedules") return `${selection.bot.nodeKey}:schedules`;
  if (selection.kind === "bot_blocked") {
    return selection.focusRootTaskId
      ? `${selection.bot.nodeKey}:blocked:${selection.focusRootTaskId}`
      : `${selection.bot.nodeKey}:blocked`;
  }
  return selection.agent.nodeKey;
}

function extractScheduleActionErrorCode(err: unknown): string | null {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.trim()) {
      return code.trim();
    }
    const cause = (err as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string" && causeCode.trim()) {
        return causeCode.trim();
      }
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  for (const candidate of [
    "CONFLICT_STALE_VERSION",
    "PERMISSION_DENIED",
    "SCHEDULE_RERUN_COOLDOWN",
    "NON_SCHEDULE_TRIGGER",
    "TRIGGER_NOT_FAILED",
  ]) {
    if (msg.includes(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractCooldownUntilIso(err: unknown): string | null {
  if (err && typeof err === "object") {
    const raw = (err as { cooldownUntil?: unknown }).cooldownUntil;
    if (typeof raw === "string" && Number.isFinite(Date.parse(raw))) {
      return raw;
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const match = msg.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/);
  if (match && Number.isFinite(Date.parse(match[0]))) {
    return match[0];
  }
  return null;
}

let scheduleRerunIdempotencySeq = 0;
function makeScheduleRerunIdempotencyKey(triggerRunId: string): string {
  scheduleRerunIdempotencySeq += 1;
  return `sch_rerun_${triggerRunId}_${Date.now().toString(36)}_${scheduleRerunIdempotencySeq}`.slice(
    0,
    128,
  );
}

export function BotGraphDetailDrawer({
  selection,
  hostId,
  actorMemberId,
  topology,
  flow,
  wideDesktop,
  viewportWidth,
  edgeFilter,
  fallbackTriggerRunSummary,
  fallbackTriggers,
  theme,
  layout,
  navigation,
  onClose,
  onOpenTaskFlow,
  onLocateInTopology,
  pendingBlockedRetries: controlledPendingRetries,
  onChangePendingBlockedRetries: controlledSetPendingRetries,
  dispatchedBlockedThreads: controlledDispatchedThreads,
  onChangeDispatchedBlockedThreads: controlledSetDispatchedThreads,
  onOpenTriggersTab,
  onViewAllBotThreads,
  onDrawerWidthChange,
  onPermissionCompleted,
  onClearEdgeFilter,
  onConfirmModalOpenChange,
  onToast,
  pendingCancelTarget,
  onConsumePendingCancelTarget,
}: BotGraphDetailDrawerProps) {
  const { t, locale } = useTeamCollabTranslation();
  const accentBtnBg = ensureContrastColor(theme.colors.accent, theme.colors.accentForeground, 4.5);
  const accentFg = pickReadableForeground(accentBtnBg, theme.colors.accentForeground);
  const toast = useToast();

  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    if (Platform.OS !== "web") return BOT_GRAPH_DRAWER_DEFAULT_WIDTH;
    const saved = readLocalStorageItem(BOT_GRAPH_DRAWER_WIDTH_STORAGE_KEY);
    if (!saved) return BOT_GRAPH_DRAWER_DEFAULT_WIDTH;
    const parsed = Number(saved);
    return clampBotGraphDrawerWidth(parsed, viewportWidth);
  });
  const drawerWidthRef = useRef(drawerWidth);
  drawerWidthRef.current = drawerWidth;
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const [activeBotTab, setActiveBotTab] = useState<BotGraphDrawerBotTab>(() => {
    if (selection?.kind === "bot_schedules") return "schedules";
    if (selection?.kind === "bot" && selection.initialTab) return selection.initialTab;
    return "threads";
  });

  const [taskDetail, setTaskDetail] = useState<BotTaskDetail | null>(null);
  const [taskCanEdit, setTaskCanEdit] = useState(false);
  const [taskDetailForKey, setTaskDetailForKey] = useState<string | null>(null);
  const [loadingTaskDetail, setLoadingTaskDetail] = useState(false);
  const [detailRefreshTick, setDetailRefreshTick] = useState(0);
  const [localPendingRetries, setLocalPendingRetries] = useState<
    Record<string, PendingBlockedRetryEntry>
  >({});
  const [localDispatchedThreads, setLocalDispatchedThreads] = useState<
    Record<string, DispatchedBlockedThreadEntry>
  >({});
  const [toggleBusyBotKey, setToggleBusyBotKey] = useState<string | null>(null);
  const [toggleBusyScheduleKey, setToggleBusyScheduleKey] = useState<string | null>(null);
  const [rerunBusyKey, setRerunBusyKey] = useState<string | null>(null);
  const [scheduleError, setScheduleError] = useState<{
    botKey: string;
    message: string;
    isConflict: boolean;
  } | null>(null);
  const [confirmingRerunKey, setConfirmingRerunKey] = useState<string | null>(null);
  const [scheduleCooldowns, setScheduleCooldowns] = useState<Record<string, string>>({});
  const [scheduleUpdatedAtByBot, setScheduleUpdatedAtByBot] = useState<
    Record<string, { serverVersion: string; localVersion: string }>
  >({});
  const [scheduleEnabledOverride, setScheduleEnabledOverride] = useState<
    Record<string, { serverVersion: string | null; enabled: boolean }>
  >({});
  const [scheduleNowMs, setScheduleNowMs] = useState(() => Date.now());
  const [cancelTarget, setCancelTarget] = useState<WorkspaceAgentCancelTarget | null>(null);
  const toggleActionSeqRef = useRef(0);
  const rerunActionSeqRef = useRef(0);
  const rerunIdempotencyKeyRef = useRef<Map<string, string>>(new Map());
  const pendingBlockedRetries = controlledPendingRetries ?? localPendingRetries;
  const setPendingBlockedRetries = controlledSetPendingRetries ?? setLocalPendingRetries;
  const dispatchedBlockedThreads = controlledDispatchedThreads ?? localDispatchedThreads;
  const setDispatchedBlockedThreads = controlledSetDispatchedThreads ?? setLocalDispatchedThreads;

  const mountedRef = useRef(true);
  const taskDetailSeqRef = useRef(0);
  const prevTaskKeyRef = useRef<string | null>(null);
  const prevActorMemberIdRef = useRef<string | null>(actorMemberId);
  const scrollViewRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const drawerSelectionKey = getDrawerSelectionKey(selection);

  useEffect(() => {
    scrollViewRef.current?.scrollTo?.({ y: 0, animated: false });
  }, [drawerSelectionKey]);

  const selectionTabRequestId =
    selection?.kind === "bot" || selection?.kind === "bot_schedules"
      ? selection.tabRequestId
      : undefined;

  useEffect(() => {
    if (selection?.kind === "bot_schedules") {
      setActiveBotTab("schedules");
    } else if (selection?.kind === "bot") {
      setActiveBotTab(selection.initialTab ?? "threads");
    }
  }, [
    drawerSelectionKey,
    selection?.kind,
    selection?.kind === "bot" ? selection.initialTab : undefined,
    selectionTabRequestId,
  ]);

  useEffect(() => {
    if (!wideDesktop || !selection) {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    }
  }, [wideDesktop, selection]);

  useEffect(() => {
    if (Platform.OS !== "web" || !wideDesktop) return;
    setDrawerWidth((prev) => clampBotGraphDrawerWidth(prev, viewportWidth));
  }, [viewportWidth, wideDesktop]);

  useEffect(() => {
    if (wideDesktop) {
      onDrawerWidthChange?.(drawerWidth);
    }
  }, [drawerWidth, wideDesktop, onDrawerWidthChange]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const commitDrawerWidth = (nextRaw: number) => {
    const clamped = clampBotGraphDrawerWidth(nextRaw, viewportWidth);
    drawerWidthRef.current = clamped;
    setDrawerWidth(clamped);
    writeLocalStorageItem(BOT_GRAPH_DRAWER_WIDTH_STORAGE_KEY, String(clamped));
  };

  const handleResizePointerDown = (ev: {
    clientX?: number;
    preventDefault?: () => void;
    stopPropagation?: () => void;
  }) => {
    if (Platform.OS !== "web" || !wideDesktop) return;
    const startX = typeof ev.clientX === "number" ? ev.clientX : 0;
    const startWidth = drawerWidthRef.current;
    ev.preventDefault?.();
    ev.stopPropagation?.();
    dragCleanupRef.current?.();

    const g = globalThis as {
      addEventListener?: (type: string, fn: (e: { clientX?: number }) => void) => void;
      removeEventListener?: (type: string, fn: (e: { clientX?: number }) => void) => void;
      document?: { body?: { style?: { userSelect?: string } } };
    };
    const bodyStyle = g.document?.body?.style;
    const prevUserSelect = bodyStyle?.userSelect;
    if (bodyStyle) {
      bodyStyle.userSelect = "none";
    }

    const handleMove = (moveEv: { clientX?: number }) => {
      if (typeof moveEv.clientX !== "number") return;
      const delta = startX - moveEv.clientX;
      const clamped = clampBotGraphDrawerWidth(startWidth + delta, viewportWidth);
      drawerWidthRef.current = clamped;
      setDrawerWidth(clamped);
    };

    const finish = () => {
      g.removeEventListener?.("pointermove", handleMove);
      g.removeEventListener?.("pointerup", finish);
      g.removeEventListener?.("pointercancel", finish);
      g.removeEventListener?.("blur", finish);
      if (bodyStyle) {
        bodyStyle.userSelect = prevUserSelect ?? "";
      }
      writeLocalStorageItem(BOT_GRAPH_DRAWER_WIDTH_STORAGE_KEY, String(drawerWidthRef.current));
      dragCleanupRef.current = null;
    };

    g.addEventListener?.("pointermove", handleMove);
    g.addEventListener?.("pointerup", finish);
    g.addEventListener?.("pointercancel", finish);
    g.addEventListener?.("blur", finish);
    dragCleanupRef.current = finish;
  };

  const handleResizeKeyDown = (ev: {
    key?: string;
    shiftKey?: boolean;
    preventDefault?: () => void;
  }) => {
    if (Platform.OS !== "web" || !wideDesktop) return;
    const step = ev.shiftKey ? 32 : 16;
    if (ev.key === "ArrowLeft") {
      ev.preventDefault?.();
      commitDrawerWidth(drawerWidthRef.current + step);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault?.();
      commitDrawerWidth(drawerWidthRef.current - step);
    } else if (ev.key === "Home") {
      ev.preventDefault?.();
      commitDrawerWidth(BOT_GRAPH_DRAWER_MIN_WIDTH);
    } else if (ev.key === "End") {
      ev.preventDefault?.();
      commitDrawerWidth(BOT_GRAPH_DRAWER_MAX_WIDTH);
    }
  };

  let selectedTaskId: string | null = null;
  if (selection?.kind === "task_node" || selection?.kind === "topology_task") {
    selectedTaskId = selection.task.taskId;
  }
  const activeTaskKey = selectedTaskId ? `${hostId}:${selectedTaskId}` : null;

  const hasDrawerRunningWorkspaceTimer = Boolean(
    (selection?.kind === "workspace" &&
      selection.workspace.activeTurnStartedAt &&
      selection.workspace.activeAgents.some(
        (ag) => ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing",
      )) ||
    (selection?.kind === "bot" &&
      (topology?.workspaceGroups ?? []).some(
        (wg) =>
          (wg.ownerId === `bot:${selection.bot.botId}` ||
            wg.activeAgents.some((ag) => ag.ownerBotId === selection.bot.botId)) &&
          Boolean(wg.activeTurnStartedAt) &&
          wg.activeAgents.some(
            (ag) => ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing",
          ),
      )),
  );
  const [drawerNowMs, setDrawerNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!hasDrawerRunningWorkspaceTimer) return;
    setDrawerNowMs(Date.now());
    const timer = setInterval(() => {
      setDrawerNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, [hasDrawerRunningWorkspaceTimer]);

  const renderWorkspaceMetaSummary = (wg: BotGraphTopologyWorkspaceGroup) => {
    const hostStatusKey = getWorkspaceHostStatusLabelKey(wg.hostStatus);
    const prStateKey = getWorkspacePrStateLabelKey(wg.prState);
    const safePrUrl = sanitizeRelatedPrUrl(wg.relatedPrUrl);
    const dispatcherLabel = sanitizeLiveText(wg.requester ?? wg.callerBotId);
    const taskTitle = sanitizeLiveText(wg.activeTaskTitle);
    const isWsRunning = wg.activeAgents.some(
      (ag) => ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing",
    );
    const elapsed = isWsRunning
      ? formatLiveElapsedDuration(wg.activeTurnStartedAt, drawerNowMs)
      : null;
    const modelLabel = formatCompactModelLabel(wg.provider, wg.model, wg.thinkingOptionId);
    let concurrencyLabel: string | null = null;
    if (wg.concurrency && wg.concurrency.total > 0) {
      if (typeof wg.concurrency.globalRunning === "number") {
        concurrencyLabel = t("botGraph.liveWsConcurrencyGlobal", {
          running: wg.concurrency.running,
          total: wg.concurrency.total,
          global: wg.concurrency.globalRunning,
        });
      } else {
        concurrencyLabel = t("botGraph.liveWsConcurrency", {
          running: wg.concurrency.running,
          total: wg.concurrency.total,
        });
      }
    }

    const hasAnyMeta = Boolean(
      hostStatusKey ||
      dispatcherLabel ||
      wg.sourceThreadId ||
      wg.originServerId ||
      taskTitle ||
      elapsed ||
      modelLabel ||
      concurrencyLabel ||
      typeof wg.isDirty === "boolean" ||
      safePrUrl ||
      prStateKey,
    );
    if (!hasAnyMeta) return null;

    let hostColor = theme.colors.foregroundMuted;
    if (wg.hostStatus === "online") hostColor = theme.colors.statusSuccess;
    else if (wg.hostStatus === "error") hostColor = theme.colors.statusDanger;
    else if (wg.hostStatus === "connecting") hostColor = theme.colors.statusWarning;

    const normalizedHostId = wg.hostId?.trim().toLowerCase() || "";
    const normalizedOriginId = wg.originServerId?.trim().toLowerCase() || "";
    const originParts: string[] = [];
    if (dispatcherLabel) {
      originParts.push(t("botGraph.liveWsDispatcherPrefix", { caller: dispatcherLabel }));
    }
    if (wg.sourceThreadId) {
      originParts.push(t("botGraph.liveWsSourceThreadPrefix", { id: wg.sourceThreadId }));
    }
    if (wg.originServerId && normalizedOriginId !== normalizedHostId) {
      originParts.push(t("botGraph.liveWsOriginHostPrefix", { host: wg.originServerId }));
    }

    return (
      <View
        testID={`bot-graph-ws-meta-${wg.workspaceId ?? wg.nodeKey}`}
        style={{ gap: 4, paddingTop: 2 }}
      >
        {taskTitle ? (
          <Text
            numberOfLines={2}
            style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}
          >
            {`${t("botGraph.liveWsTaskLabel")}: ${taskTitle}`}
          </Text>
        ) : null}
        {originParts.length > 0 ? (
          <Text numberOfLines={2} style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
            {originParts.join(" · ")}
          </Text>
        ) : null}
        <View style={styles.metaChips}>
          {hostStatusKey ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <View style={[styles.statusDot, { backgroundColor: hostColor }]} />
              <Text style={{ fontSize: 10, color: hostColor }}>
                {wg.hostId ? `${wg.hostId} · ${t(hostStatusKey)}` : t(hostStatusKey)}
              </Text>
            </View>
          ) : null}
          {elapsed ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
              <Icon name="Clock" size={10} color={theme.colors.foregroundMuted} />
              <Text
                style={{
                  fontSize: 10,
                  color: theme.colors.foregroundMuted,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {t("botGraph.liveWsElapsedLabel", { duration: elapsed })}
              </Text>
            </View>
          ) : null}
          {modelLabel ? (
            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>{modelLabel}</Text>
          ) : null}
          {concurrencyLabel ? (
            <Text
              style={{
                fontSize: 10,
                color: theme.colors.foregroundMuted,
                fontVariant: ["tabular-nums"],
              }}
            >
              {concurrencyLabel}
            </Text>
          ) : null}
          {typeof wg.isDirty === "boolean" ? (
            <Text
              style={{
                fontSize: 10,
                fontWeight: wg.isDirty ? "600" : "400",
                color: wg.isDirty ? theme.colors.statusWarning : theme.colors.foregroundMuted,
              }}
            >
              {t(wg.isDirty ? "botGraph.liveWsDirtyBadge" : "botGraph.liveWsCleanBadge")}
            </Text>
          ) : null}
          {(() => {
            if (safePrUrl) {
              return (
                <Pressable
                  testID={`bot-graph-ws-pr-link-${wg.workspaceId ?? wg.nodeKey}`}
                  accessibilityRole="link"
                  accessibilityLabel={t("botGraph.liveWsOpenPrA11y")}
                  hitSlop={4}
                  onPress={() => {
                    void openExternalUrl(safePrUrl).catch(() => {});
                  }}
                  style={{ flexDirection: "row", alignItems: "center", gap: 3 }}
                >
                  <Icon
                    name={wg.prState === "merged" ? "GitMerge" : "GitPullRequest"}
                    size={10}
                    color={theme.colors.accent}
                  />
                  <Text style={{ fontSize: 10, fontWeight: "500", color: theme.colors.accent }}>
                    {prStateKey
                      ? `${t("botGraph.liveWsPrLink")} · ${t(prStateKey)}`
                      : t("botGraph.liveWsPrLink")}
                  </Text>
                </Pressable>
              );
            }
            if (prStateKey) {
              return (
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {`${t("botGraph.liveWsPrLink")} · ${t(prStateKey)}`}
                </Text>
              );
            }
            return null;
          })()}
        </View>
      </View>
    );
  };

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

  useEffect(() => {
    if (controlledPendingRetries !== undefined) return;
    setLocalPendingRetries((prev) =>
      reconcileBlockedPendingRetries(prev, { hostId, actorMemberId, topology }),
    );
  }, [controlledPendingRetries, hostId, actorMemberId, topology]);

  useEffect(() => {
    if (controlledDispatchedThreads !== undefined) return;
    setLocalDispatchedThreads((prev) =>
      reconcileDispatchedBlockedThreads(prev, { hostId, actorMemberId, topology }),
    );
  }, [controlledDispatchedThreads, hostId, actorMemberId, topology]);

  useEffect(() => {
    toggleActionSeqRef.current += 1;
    rerunActionSeqRef.current += 1;
    setToggleBusyBotKey(null);
    setToggleBusyScheduleKey(null);
    setRerunBusyKey(null);
    setConfirmingRerunKey(null);
    setScheduleError(null);
    setCancelTarget(null);
    rerunIdempotencyKeyRef.current.clear();
  }, [drawerSelectionKey, hostId, actorMemberId]);

  useEffect(() => {
    setConfirmingRerunKey(null);
    rerunIdempotencyKeyRef.current.clear();
  }, [activeBotTab, topology?.generatedAt]);

  useEffect(() => {
    if (!pendingCancelTarget) return;
    setCancelTarget(pendingCancelTarget);
    onConsumePendingCancelTarget?.();
  }, [pendingCancelTarget, onConsumePendingCancelTarget]);

  const renderWorkspaceAgentCancelControl = (
    wg: BotGraphTopologyWorkspaceGroup,
    ag: BotGraphTopologyAgentSummary,
  ) => {
    const isRunning = ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing";
    if (!isRunning) return null;
    const hostEntry = getTeamCollabHostEntry(hostId);
    const hasCancelApi = Boolean(hostEntry?.cancelWorkspaceAgent);
    const disabledReason = ag.cancelDisabledReason ?? null;
    const canCancelNow =
      hasCancelApi &&
      ag.canCancel === true &&
      !disabledReason &&
      Boolean(ag.activeTurnId) &&
      Boolean(wg.workspaceId) &&
      Boolean(actorMemberId);
    const disabledReasonKey =
      getAgentCancelDisabledReasonLabelKey(disabledReason) ??
      (!ag.activeTurnId ? "botGraph.wsAgentCancelDisabledMissingTurn" : null);
    const tooltipText = !canCancelNow && disabledReasonKey ? t(disabledReasonKey) : undefined;
    const warnBg = blendOpaqueColor(theme.colors.surface0, theme.colors.statusWarning, 0.12);
    const warnFg = ensureContrastColor(theme.colors.statusWarning, warnBg, 4.5);

    return (
      <Pressable
        testID={`ws-agent-cancel-btn-${ag.agentId}`}
        accessibilityRole="button"
        accessibilityLabel={
          tooltipText
            ? `${t("botGraph.wsAgentCancelAction")}: ${tooltipText}`
            : t("botGraph.wsAgentCancelAction")
        }
        accessibilityState={{ disabled: !canCancelNow }}
        disabled={!canCancelNow}
        hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : 4}
        ref={(node) => {
          if (Platform.OS === "web") {
            setWebElementTitle(node, tooltipText ?? undefined);
          }
        }}
        onPress={() => {
          setCancelTarget({ workspace: wg, agent: ag });
        }}
        style={[
          styles.smallBtn,
          !wideDesktop && styles.compactTouchBtn,
          {
            borderColor: canCancelNow
              ? withColorAlpha(theme.colors.statusWarning, 0.45)
              : theme.colors.border,
            backgroundColor: canCancelNow ? warnBg : theme.colors.surface1,
            opacity: canCancelNow ? 1 : 0.5,
          },
        ]}
      >
        <Icon
          name="Square"
          size={10}
          color={canCancelNow ? warnFg : theme.colors.foregroundMuted}
        />
        <Text
          style={{
            fontSize: 11,
            color: canCancelNow ? warnFg : theme.colors.foregroundMuted,
            fontWeight: canCancelNow ? "500" : "400",
          }}
        >
          {t("botGraph.wsAgentCancelAction")}
        </Text>
      </Pressable>
    );
  };

  const effectiveTriggerPool =
    topology?.triggers && topology.triggers.length > 0
      ? topology.triggers
      : (fallbackTriggers ?? []);

  const activeScheduleBotId =
    selection?.kind === "bot" || selection?.kind === "bot_schedules" ? selection.bot.botId : null;

  const activeCooldownMaxMs = (() => {
    if (!activeScheduleBotId) return 0;
    let maxMs = 0;
    const now = Date.now();
    effectiveTriggerPool.forEach((tr) => {
      if (tr.botId !== activeScheduleBotId) return;
      const localIso = scheduleCooldowns[`${hostId}:${tr.botId ?? ""}:${tr.triggerId ?? ""}`];
      const localMs = localIso ? Date.parse(localIso) : Number.NaN;
      const serverMs = tr.cooldownUntil ? Date.parse(tr.cooldownUntil) : Number.NaN;
      let candidateMs = Number.NaN;
      if (Number.isFinite(localMs) && Number.isFinite(serverMs)) {
        candidateMs = Math.max(localMs, serverMs);
      } else if (Number.isFinite(localMs)) {
        candidateMs = localMs;
      } else if (Number.isFinite(serverMs)) {
        candidateMs = serverMs;
      }
      if (Number.isFinite(candidateMs) && candidateMs > now && candidateMs > maxMs) {
        maxMs = candidateMs;
      }
    });
    return maxMs;
  })();

  useEffect(() => {
    if (!activeScheduleBotId || activeCooldownMaxMs <= 0) return;
    const pruneExpiredCooldowns = (now: number) => {
      setScheduleCooldowns((prev) => {
        let changed = false;
        const next: Record<string, string> = {};
        Object.entries(prev).forEach(([k, iso]) => {
          const ms = Date.parse(iso);
          if (Number.isFinite(ms) && ms > now) {
            next[k] = iso;
          } else {
            changed = true;
          }
        });
        return changed ? next : prev;
      });
    };
    const initialNow = Date.now();
    setScheduleNowMs(initialNow);
    pruneExpiredCooldowns(initialNow);
    const timer = setInterval(() => {
      const now = Date.now();
      setScheduleNowMs(now);
      pruneExpiredCooldowns(now);
      if (now >= activeCooldownMaxMs) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [activeScheduleBotId, activeCooldownMaxMs]);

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
  } else if (selection.kind === "empty_workspaces") {
    headerTitle = t("botGraph.emptyWorkspacesDrawerTitle", {
      count: selection.workspaces.length,
    });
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
                          hitSlop={
                            !wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined
                          }
                          style={[
                            styles.smallBtn,
                            !wideDesktop && styles.compactTouchBtn,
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

  const renderEdgeSourceFilterBar = (
    activeFilter: BotGraphEdgeFilterState,
    targetBot: BotGraphTopologyBotNode | null,
    matchedCount?: number,
  ) => {
    const targetName = targetBot?.shortName?.trim() || targetBot?.name || activeFilter.toLabel;
    return (
      <View
        testID="bot-graph-drawer-edge-filter-bar"
        style={[
          styles.edgeFilterBar,
          {
            borderColor: withColorAlpha(theme.colors.accent, 0.4),
            backgroundColor: withColorAlpha(theme.colors.accent, 0.08),
          },
        ]}
      >
        <View style={styles.edgeFilterLabelRow}>
          <Icon name="GitBranch" size={12} color={theme.colors.accent} />
          <View style={{ flex: 1, gap: 2 }}>
            <Text
              numberOfLines={1}
              style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}
            >
              {t("botGraph.edgeFilterSourceLabel", {
                from: activeFilter.fromLabel,
                to: activeFilter.toLabel,
              })}
            </Text>
            {typeof matchedCount === "number" ? (
              <Text
                testID="bot-graph-drawer-edge-filter-count-note"
                style={{
                  fontSize: 10,
                  color: theme.colors.foregroundMuted,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {t("botGraph.edgeFilterMatchedCountNote", { count: matchedCount })}
              </Text>
            ) : null}
          </View>
        </View>
        <View style={styles.edgeFilterActions}>
          <Pressable
            testID="bot-graph-drawer-edge-filter-clear"
            accessibilityRole="button"
            hitSlop={4}
            onPress={() => (onClearEdgeFilter ? onClearEdgeFilter() : onClose())}
            style={[
              styles.smallBtn,
              !wideDesktop && styles.compactTouchBtn,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
              {t("botGraph.edgeFilterClearAction")}
            </Text>
          </Pressable>
          {targetBot ? (
            <Pressable
              testID="bot-graph-drawer-edge-filter-view-all"
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => {
                if (onViewAllBotThreads) {
                  onViewAllBotThreads(targetBot);
                } else if (onClearEdgeFilter) {
                  onClearEdgeFilter();
                }
              }}
              style={[
                styles.smallBtn,
                !wideDesktop && styles.compactTouchBtn,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.accent }}>
                {t("botGraph.edgeFilterViewAllBotThreads", { name: targetName })}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  };

  const notifyScheduleFeedback = (tone: "ok" | "warn" | "bad", message: string) => {
    if (onToast) {
      onToast({ tone, message });
      return;
    }
    toast.show?.(message);
  };

  const renderBotSchedulesContent = (b: BotGraphTopologyBotNode) => {
    const cronLocale: "zh" | "en" = locale.toLowerCase().startsWith("zh") ? "zh" : "en";
    const botKey = `${hostId}:${b.botId}`;
    const botTriggers = effectiveTriggerPool.filter((tr) => tr.botId === b.botId);
    const seenIds = new Set(botTriggers.map((tr) => tr.triggerId || tr.nodeKey));
    const schedules = filterCleanUpcomingSchedules(b.upcomingSchedules).filter(
      (sch) => !seenIds.has(sch.id),
    );
    const hasAnyItem = botTriggers.length > 0 || schedules.length > 0;
    const canEditBot = b.canEdit === true;
    const versionEntry = scheduleUpdatedAtByBot[botKey];
    const effectiveBotUpdatedAt =
      b.updatedAt && versionEntry && versionEntry.serverVersion === b.updatedAt
        ? versionEntry.localVersion
        : (b.updatedAt ?? null);
    const hasToggleApi = Boolean(activeHostEntry?.toggleBotSchedule);
    const hasRerunApi = Boolean(activeHostEntry?.rerunBotSchedule);
    const activeError = scheduleError && scheduleError.botKey === botKey ? scheduleError : null;

    const resolveEffectiveEnabled = (scheduleId: string, serverEnabled: boolean): boolean => {
      const override = scheduleEnabledOverride[`${botKey}:${scheduleId}`];
      if (override && override.serverVersion === (b.updatedAt ?? null)) {
        return override.enabled;
      }
      return serverEnabled;
    };

    const resolveCooldownRemainingSec = (
      scheduleId: string,
      serverCooldownUntil: string | null | undefined,
    ): number => {
      const localIso = scheduleCooldowns[`${botKey}:${scheduleId}`];
      const serverMs = serverCooldownUntil ? Date.parse(serverCooldownUntil) : Number.NaN;
      const localMs = localIso ? Date.parse(localIso) : Number.NaN;
      let targetMs = Number.NaN;
      if (Number.isFinite(serverMs) && Number.isFinite(localMs)) {
        targetMs = Math.max(serverMs, localMs);
      } else if (Number.isFinite(localMs)) {
        targetMs = localMs;
      } else if (Number.isFinite(serverMs)) {
        targetMs = serverMs;
      }
      if (!Number.isFinite(targetMs) || targetMs <= scheduleNowMs) {
        return 0;
      }
      return Math.max(1, Math.ceil((targetMs - scheduleNowMs) / 1000));
    };

    const handleToggleSchedule = async (params: {
      scheduleId: string;
      displayName: string;
      nextEnabled: boolean;
    }) => {
      if (
        !canEditBot ||
        !actorMemberId ||
        !effectiveBotUpdatedAt ||
        !activeHostEntry?.toggleBotSchedule
      ) {
        return;
      }
      const busyKey = `toggle:${botKey}:${params.scheduleId}`;
      const seq = ++toggleActionSeqRef.current;
      setToggleBusyBotKey(botKey);
      setToggleBusyScheduleKey(busyKey);
      setScheduleError(null);
      try {
        const res = await activeHostEntry.toggleBotSchedule({
          botId: b.botId,
          actorMemberId,
          scheduleId: params.scheduleId,
          enabled: params.nextEnabled,
          expectedUpdatedAt: effectiveBotUpdatedAt,
        });
        if (!mountedRef.current || seq !== toggleActionSeqRef.current) return;
        setScheduleUpdatedAtByBot((prev) => ({
          ...prev,
          [botKey]: {
            serverVersion: b.updatedAt ?? res.updatedAt,
            localVersion: res.updatedAt,
          },
        }));
        setScheduleEnabledOverride((prev) => ({
          ...prev,
          [`${botKey}:${params.scheduleId}`]: {
            serverVersion: b.updatedAt ?? null,
            enabled: res.enabled,
          },
        }));
        notifyScheduleFeedback(
          "ok",
          t(
            res.enabled
              ? "botGraph.drawerSchedulesToggleEnabledToast"
              : "botGraph.drawerSchedulesTogglePausedToast",
            { name: params.displayName },
          ),
        );
        onPermissionCompleted();
      } catch (err) {
        if (!mountedRef.current || seq !== toggleActionSeqRef.current) return;
        const code = extractScheduleActionErrorCode(err);
        if (code === "CONFLICT_STALE_VERSION") {
          setScheduleUpdatedAtByBot((prev) => {
            const next = { ...prev };
            delete next[botKey];
            return next;
          });
          setScheduleError({
            botKey,
            message: t("botGraph.drawerSchedulesConflictError"),
            isConflict: true,
          });
        } else if (code === "PERMISSION_DENIED") {
          setScheduleError({
            botKey,
            message: t("botGraph.drawerSchedulesPermissionError"),
            isConflict: false,
          });
        } else {
          const msg = err instanceof Error ? err.message : String(err ?? "");
          setScheduleError({
            botKey,
            message: t("botGraph.drawerSchedulesActionFailed", { message: msg }),
            isConflict: false,
          });
        }
      } finally {
        if (mountedRef.current && seq === toggleActionSeqRef.current) {
          setToggleBusyBotKey(null);
          setToggleBusyScheduleKey(null);
        }
      }
    };

    const handleConfirmRerun = async (params: {
      scheduleId: string;
      triggerRunId: string;
      displayName: string;
      itemKey: string;
    }) => {
      if (!canEditBot || !actorMemberId || !activeHostEntry?.rerunBotSchedule) {
        return;
      }
      const busyKey = `rerun:${botKey}:${params.scheduleId}`;
      const idempCacheKey = `${botKey}:${params.triggerRunId}`;
      let idempotencyKey = rerunIdempotencyKeyRef.current.get(idempCacheKey);
      if (!idempotencyKey) {
        idempotencyKey = makeScheduleRerunIdempotencyKey(params.triggerRunId);
        rerunIdempotencyKeyRef.current.set(idempCacheKey, idempotencyKey);
      }
      const seq = ++rerunActionSeqRef.current;
      setRerunBusyKey(busyKey);
      setScheduleError(null);
      try {
        const res = await activeHostEntry.rerunBotSchedule({
          botId: b.botId,
          actorMemberId,
          triggerRunId: params.triggerRunId,
          idempotencyKey,
        });
        rerunIdempotencyKeyRef.current.delete(idempCacheKey);
        if (!mountedRef.current || seq !== rerunActionSeqRef.current) return;
        setConfirmingRerunKey(null);
        setScheduleCooldowns((prev) => ({
          ...prev,
          [`${botKey}:${params.scheduleId}`]: res.cooldownUntil,
        }));
        setScheduleNowMs(Date.now());
        if (!res.ok) {
          const blockedReason = res.run.summary?.trim() || res.run.status;
          const blockedMsg = t("botGraph.drawerSchedulesRerunBlockedError", {
            name: params.displayName,
            reason: blockedReason,
          });
          setScheduleError({
            botKey,
            message: blockedMsg,
            isConflict: false,
          });
          notifyScheduleFeedback("warn", blockedMsg);
          onPermissionCompleted();
          return;
        }
        notifyScheduleFeedback(
          "ok",
          t("botGraph.drawerSchedulesRerunOkToast", { name: params.displayName }),
        );
        onPermissionCompleted();
      } catch (err) {
        if (!mountedRef.current || seq !== rerunActionSeqRef.current) return;
        const code = extractScheduleActionErrorCode(err);
        if (code === "SCHEDULE_RERUN_COOLDOWN") {
          const untilIso = extractCooldownUntilIso(err);
          if (untilIso) {
            setScheduleCooldowns((prev) => ({
              ...prev,
              [`${botKey}:${params.scheduleId}`]: untilIso,
            }));
            setScheduleNowMs(Date.now());
            const remSec = Math.max(1, Math.ceil((Date.parse(untilIso) - Date.now()) / 1000));
            setScheduleError({
              botKey,
              message: t("botGraph.drawerSchedulesCooldownError", { seconds: remSec }),
              isConflict: false,
            });
          } else {
            setScheduleError({
              botKey,
              message: t("botGraph.drawerSchedulesCooldownError", { seconds: 30 }),
              isConflict: false,
            });
          }
          setConfirmingRerunKey(null);
          rerunIdempotencyKeyRef.current.delete(idempCacheKey);
        } else if (code === "NON_SCHEDULE_TRIGGER") {
          setScheduleError({
            botKey,
            message: t("botGraph.drawerSchedulesNonScheduleError"),
            isConflict: false,
          });
          setConfirmingRerunKey(null);
          rerunIdempotencyKeyRef.current.delete(idempCacheKey);
        } else if (code === "PERMISSION_DENIED") {
          setScheduleError({
            botKey,
            message: t("botGraph.drawerSchedulesPermissionError"),
            isConflict: false,
          });
          setConfirmingRerunKey(null);
          rerunIdempotencyKeyRef.current.delete(idempCacheKey);
        } else {
          const msg = err instanceof Error ? err.message : String(err ?? "");
          setScheduleError({
            botKey,
            message: t("botGraph.drawerSchedulesActionFailed", { message: msg }),
            isConflict: false,
          });
          rerunIdempotencyKeyRef.current.delete(idempCacheKey);
        }
      } finally {
        if (mountedRef.current && seq === rerunActionSeqRef.current) {
          setRerunBusyKey(null);
        }
      }
    };

    return (
      <View testID={`bot-graph-schedules-drawer-${b.botId}`} style={styles.bodyStack}>
        {hasAnyItem ? (
          <View
            testID={`bot-graph-schedules-pause-notice-${b.botId}`}
            style={[
              styles.alertBox,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="Info" size={12} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}>
              {t("botGraph.drawerSchedulesPauseNotice")}
            </Text>
          </View>
        ) : null}

        {hasAnyItem && !canEditBot ? (
          <View
            testID={`bot-graph-schedules-readonly-hint-${b.botId}`}
            style={[
              styles.alertBox,
              {
                backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.08),
                borderColor: withColorAlpha(theme.colors.statusWarning, 0.35),
              },
            ]}
          >
            <Icon name="Lock" size={12} color={theme.colors.statusWarning} />
            <Text style={{ fontSize: 11, color: theme.colors.statusWarning, flex: 1 }}>
              {t("botGraph.drawerSchedulesReadOnlyHint")}
            </Text>
          </View>
        ) : null}

        {activeError ? (
          <View
            testID={`bot-graph-schedules-error-${b.botId}`}
            style={[
              styles.alertBox,
              {
                backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08),
                borderColor: withColorAlpha(theme.colors.statusDanger, 0.45),
              },
            ]}
          >
            <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
            <Text style={{ fontSize: 11, color: theme.colors.statusDanger, flex: 1 }}>
              {activeError.message}
            </Text>
            {activeError.isConflict ? (
              <Pressable
                testID={`bot-graph-schedules-refresh-btn-${b.botId}`}
                accessibilityRole="button"
                onPress={() => {
                  setScheduleError(null);
                  onPermissionCompleted();
                }}
                style={[
                  styles.smallBtn,
                  !wideDesktop && styles.compactTouchBtn,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={10} color={theme.colors.foreground} />
                <Text style={{ fontSize: 10, color: theme.colors.foreground }}>
                  {t("botGraph.drawerSchedulesRefreshAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {!hasAnyItem ? (
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
            {t("botGraph.drawerSchedulesEmpty")}
          </Text>
        ) : (
          <View style={styles.sectionBlock}>
            {botTriggers.map((tr) => {
              const scheduleId = tr.triggerId?.trim() || "";
              const isScheduleTrigger =
                tr.isSchedule === true ||
                (tr.isSchedule === undefined && (tr.sourceKind ?? tr.kind) === "schedule");
              const serverEnabled = tr.enabled !== false && tr.status !== "paused";
              const isEnabled =
                isScheduleTrigger && scheduleId
                  ? resolveEffectiveEnabled(scheduleId, serverEnabled)
                  : serverEnabled;
              const isFailed = tr.status === "warning" || isTriggerFailureStatus(tr.lastRunStatus);
              let dotColor = theme.colors.foregroundMuted;
              if (isFailed) dotColor = theme.colors.statusDanger;
              else if (isEnabled) dotColor = theme.colors.statusSuccess;
              const rawSched = tr.schedule?.trim() || "";
              const humanSched = rawSched ? formatCronHumanReadable(rawSched, cronLocale) : null;
              const runs = tr.runs ?? tr.recentRunCount;
              const displayName = formatTriggerDisplayTitle(tr, t);
              const anyToggleBusyForBot = toggleBusyBotKey === botKey;
              const toggleBusy = toggleBusyScheduleKey === `toggle:${botKey}:${scheduleId}`;
              const rerunBusy = rerunBusyKey === `rerun:${botKey}:${scheduleId}`;
              const canToggleThis =
                isScheduleTrigger &&
                Boolean(scheduleId) &&
                canEditBot &&
                Boolean(effectiveBotUpdatedAt) &&
                hasToggleApi &&
                !anyToggleBusyForBot;
              const canRerunThis =
                isScheduleTrigger &&
                Boolean(scheduleId) &&
                isFailed &&
                Boolean(tr.lastRunId) &&
                tr.lastRunSource === "schedule";
              const cooldownSec = canRerunThis
                ? resolveCooldownRemainingSec(scheduleId, tr.cooldownUntil)
                : 0;
              const rerunDisabled = !canEditBot || !hasRerunApi || cooldownSec > 0 || rerunBusy;
              const itemKey = tr.triggerId ?? tr.nodeKey;
              const confirmKey = tr.lastRunId ? `${itemKey}:${tr.lastRunId}` : null;
              const isConfirming = Boolean(confirmKey && confirmingRerunKey === confirmKey);

              return (
                <View
                  key={tr.nodeKey}
                  testID={`bot-graph-drawer-trigger-item-${itemKey}`}
                  style={[
                    styles.itemCard,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: isFailed
                        ? withColorAlpha(theme.colors.statusDanger, 0.5)
                        : theme.colors.border,
                    },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                      <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 12,
                          fontWeight: "600",
                          color: theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {displayName}
                      </Text>
                    </View>
                    {isFailed ? (
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: "600",
                          color: theme.colors.statusDanger,
                        }}
                      >
                        {t("botGraph.drawerSchedulesFailedHint")}
                      </Text>
                    ) : (
                      <Text
                        style={{
                          fontSize: 10,
                          color: isEnabled
                            ? theme.colors.statusSuccess
                            : theme.colors.foregroundMuted,
                        }}
                      >
                        {t(
                          isEnabled
                            ? "botGraph.drawerSchedulesEnabledBadge"
                            : "botGraph.drawerSchedulesPausedBadge",
                        )}
                      </Text>
                    )}
                  </View>
                  <Text
                    style={{
                      fontSize: 11,
                      color: theme.colors.foregroundMuted,
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {[
                      humanSched || rawSched || t(getTriggerSourceKindLabelKey(tr)),
                      runs > 0
                        ? translateCount(
                            t,
                            runs,
                            "botGraph.drawerSchedulesRuns30dOne",
                            "botGraph.drawerSchedulesRuns30d",
                          )
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  {tr.lastRunAt ? (
                    <Text
                      style={{
                        fontSize: 10,
                        color: isFailed ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {t("botGraph.drawerSchedulesLastRun", {
                        time: formatShortTime(tr.lastRunAt) || tr.lastRunAt,
                        status: tr.lastRunStatus ? formatStatusText(tr.lastRunStatus) : "—",
                      })}
                    </Text>
                  ) : null}

                  {isScheduleTrigger && scheduleId ? (
                    <View style={styles.actionRow}>
                      <Pressable
                        testID={`bot-graph-schedule-toggle-${scheduleId}`}
                        accessibilityRole="button"
                        accessibilityState={{ disabled: !canToggleThis, busy: toggleBusy }}
                        disabled={!canToggleThis}
                        onPress={() => {
                          void handleToggleSchedule({
                            scheduleId,
                            displayName,
                            nextEnabled: !isEnabled,
                          });
                        }}
                        style={[
                          styles.smallBtn,
                          styles.scheduleActionBtn,
                          !wideDesktop && styles.compactTouchBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface1,
                            opacity: canToggleThis ? 1 : 0.48,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: "500",
                            color: theme.colors.foreground,
                          }}
                        >
                          {toggleBusy
                            ? t("botGraph.drawerSchedulesToggling")
                            : t(
                                isEnabled
                                  ? "botGraph.drawerSchedulesPauseAction"
                                  : "botGraph.drawerSchedulesEnableAction",
                              )}
                        </Text>
                      </Pressable>

                      {canRerunThis && tr.lastRunId && isConfirming ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Pressable
                            testID={`bot-graph-schedule-rerun-confirm-${scheduleId}`}
                            accessibilityRole="button"
                            accessibilityState={{ disabled: rerunDisabled, busy: rerunBusy }}
                            disabled={rerunDisabled}
                            onPress={() => {
                              void handleConfirmRerun({
                                scheduleId,
                                triggerRunId: tr.lastRunId!,
                                displayName,
                                itemKey,
                              });
                            }}
                            style={[
                              styles.smallBtn,
                              styles.scheduleActionBtn,
                              !wideDesktop && styles.compactTouchBtn,
                              {
                                borderColor: accentBtnBg,
                                backgroundColor: accentBtnBg,
                                opacity: rerunDisabled ? 0.5 : 1,
                              },
                            ]}
                          >
                            <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                              {rerunBusy
                                ? t("botGraph.drawerSchedulesRerunning")
                                : t("botGraph.drawerSchedulesRerunConfirm")}
                            </Text>
                          </Pressable>
                          <Pressable
                            testID={`bot-graph-schedule-rerun-cancel-${scheduleId}`}
                            accessibilityRole="button"
                            disabled={rerunBusy}
                            onPress={() => {
                              setConfirmingRerunKey(null);
                              rerunIdempotencyKeyRef.current.delete(`${botKey}:${tr.lastRunId}`);
                            }}
                            style={[
                              styles.smallBtn,
                              styles.scheduleActionBtn,
                              !wideDesktop && styles.compactTouchBtn,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                              },
                            ]}
                          >
                            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                              {t("botGraph.drawerSchedulesRerunCancel")}
                            </Text>
                          </Pressable>
                        </View>
                      ) : null}

                      {canRerunThis && tr.lastRunId && !isConfirming ? (
                        <Pressable
                          testID={`bot-graph-schedule-rerun-${scheduleId}`}
                          accessibilityRole="button"
                          accessibilityState={{ disabled: rerunDisabled }}
                          disabled={rerunDisabled}
                          onPress={() => setConfirmingRerunKey(confirmKey)}
                          style={[
                            styles.smallBtn,
                            styles.scheduleActionBtn,
                            !wideDesktop && styles.compactTouchBtn,
                            {
                              borderColor: withColorAlpha(theme.colors.statusDanger, 0.5),
                              backgroundColor: theme.colors.surface1,
                              opacity: rerunDisabled ? 0.48 : 1,
                            },
                          ]}
                        >
                          <Icon
                            name="RefreshCw"
                            size={11}
                            color={
                              cooldownSec > 0
                                ? theme.colors.foregroundMuted
                                : theme.colors.statusDanger
                            }
                          />
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: "500",
                              color:
                                cooldownSec > 0
                                  ? theme.colors.foregroundMuted
                                  : theme.colors.statusDanger,
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            {cooldownSec > 0
                              ? t("botGraph.drawerSchedulesRerunCooldown", {
                                  seconds: cooldownSec,
                                })
                              : t("botGraph.drawerSchedulesRerunAction")}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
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
              const cleanScheduleLabel =
                sanitizeLiveText(sch.label) || t("botGraph.triggerScheduleKind");
              const cleanScheduleSummary = sanitizeLiveText(sch.scheduleSummary);
              const humanScheduleSummary = cleanScheduleSummary
                ? formatCronHumanReadable(cleanScheduleSummary, cronLocale)
                : null;
              const hasReadableCron = Boolean(
                humanScheduleSummary && humanScheduleSummary !== cleanScheduleSummary,
              );
              const isEnabled = resolveEffectiveEnabled(sch.id, true);
              const statusBadgeBg = isEnabled
                ? blendOpaqueColor(theme.colors.surface0, theme.colors.statusSuccess, 0.14)
                : theme.colors.surface2;
              const statusBadgeBorder = isEnabled
                ? blendOpaqueColor(theme.colors.surface0, theme.colors.statusSuccess, 0.45)
                : theme.colors.border;
              const statusBadgeFg = isEnabled
                ? ensureContrastColor(theme.colors.statusSuccess, statusBadgeBg, 4.5)
                : ensureContrastColor(theme.colors.foregroundMuted, statusBadgeBg, 4.5);
              const anyToggleBusyForBot = toggleBusyBotKey === botKey;
              const toggleBusy = toggleBusyScheduleKey === `toggle:${botKey}:${sch.id}`;
              const canToggleThis =
                canEditBot &&
                Boolean(effectiveBotUpdatedAt) &&
                hasToggleApi &&
                !anyToggleBusyForBot;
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
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      <View
                        style={[
                          styles.statusDot,
                          {
                            backgroundColor: isEnabled
                              ? theme.colors.statusSuccess
                              : theme.colors.foregroundMuted,
                            flexShrink: 0,
                          },
                        ]}
                      />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 12,
                          fontWeight: "600",
                          color: theme.colors.foreground,
                          flex: 1,
                          minWidth: 0,
                        }}
                      >
                        {cleanScheduleLabel}
                      </Text>
                    </View>
                    <View
                      testID={`bot-graph-schedule-status-${sch.id}`}
                      style={{
                        backgroundColor: statusBadgeBg,
                        borderColor: statusBadgeBorder,
                        borderWidth: 1,
                        borderRadius: 999,
                        paddingHorizontal: 8,
                        paddingVertical: 2,
                        flexShrink: 0,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 10,
                          fontWeight: "600",
                          color: statusBadgeFg,
                        }}
                      >
                        {t(
                          isEnabled
                            ? "botGraph.drawerSchedulesEnabledBadge"
                            : "botGraph.drawerSchedulesPausedBadge",
                        )}
                      </Text>
                    </View>
                  </View>
                  {cleanScheduleSummary || (isEnabled && whenText) ? (
                    <View
                      ref={(node) => setWebElementTitle(node, cleanScheduleSummary || undefined)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        flexWrap: "wrap",
                        columnGap: 6,
                        rowGap: 2,
                      }}
                    >
                      {humanScheduleSummary ? (
                        <Text
                          testID={`bot-graph-schedule-cron-${sch.id}`}
                          style={{
                            fontSize: 11,
                            color: theme.colors.foregroundMuted,
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {humanScheduleSummary}
                        </Text>
                      ) : null}
                      {hasReadableCron ? (
                        <Text
                          testID={`bot-graph-schedule-raw-cron-${sch.id}`}
                          style={{
                            fontSize: 10,
                            color: theme.colors.foregroundMuted,
                            fontVariant: ["tabular-nums"],
                            opacity: 0.8,
                          }}
                        >
                          {cleanScheduleSummary}
                        </Text>
                      ) : null}
                      {isEnabled && whenText ? (
                        <Text
                          testID={`bot-graph-schedule-next-${sch.id}`}
                          style={{
                            fontSize: 10,
                            fontWeight: "500",
                            color: ensureContrastColor(
                              theme.colors.accent,
                              theme.colors.surface0,
                              4.5,
                            ),
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {humanScheduleSummary ? `· ${whenText}` : whenText}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                  <View style={styles.actionRow}>
                    <Pressable
                      testID={`bot-graph-schedule-toggle-${sch.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: !canToggleThis, busy: toggleBusy }}
                      disabled={!canToggleThis}
                      onPress={() => {
                        void handleToggleSchedule({
                          scheduleId: sch.id,
                          displayName: cleanScheduleLabel,
                          nextEnabled: !isEnabled,
                        });
                      }}
                      style={[
                        styles.smallBtn,
                        styles.scheduleActionBtn,
                        !wideDesktop && styles.compactTouchBtn,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                          opacity: canToggleThis ? 1 : 0.48,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: "500",
                          color: theme.colors.foreground,
                        }}
                      >
                        {toggleBusy
                          ? t("botGraph.drawerSchedulesToggling")
                          : t(
                              isEnabled
                                ? "botGraph.drawerSchedulesPauseAction"
                                : "botGraph.drawerSchedulesEnableAction",
                            )}
                      </Text>
                    </Pressable>
                  </View>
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
              hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
              style={[
                styles.btn,
                !wideDesktop && styles.compactTouchBtn,
                { backgroundColor: accentBtnBg, borderColor: accentBtnBg },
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
  };

  const renderBotWorkspacesContent = (b: BotGraphTopologyBotNode) => {
    const dispatchCounts = getBotDirectDispatchCounts(b);
    const recentDispatches = dispatchCounts.items;
    const workspaceNameById = new Map<string, string>();
    const liveAgentById = new Map<string, BotGraphTopologyAgentSummary>();
    (topology?.workspaceGroups ?? []).forEach((wg) => {
      if (wg.workspaceId) {
        workspaceNameById.set(wg.workspaceId, formatWorkspaceLabel(wg));
      }
      wg.activeAgents.forEach((ag) => {
        liveAgentById.set(ag.agentId, ag);
      });
    });
    const relatedWorkspaces = (topology?.workspaceGroups ?? []).filter(
      (wg) =>
        wg.ownerId === `bot:${b.botId}` || wg.activeAgents.some((ag) => ag.ownerBotId === b.botId),
    );
    const getDispatchStatusInfo = (
      status: BotGraphRecentDispatch["status"] | "waiting_permission",
    ) => {
      if (status === "waiting_permission") {
        return {
          label: t("botGraph.dispatchStatusWaitingPermission"),
          color: ensureContrastColor(theme.colors.statusWarning, theme.colors.surface0, 4.5),
          bg: withColorAlpha(theme.colors.statusWarning, 0.14),
        };
      }
      if (status === "running") {
        return {
          label: t("botGraph.dispatchStatusRunning"),
          color: ensureContrastColor(theme.colors.statusSuccess, theme.colors.surface0, 4.5),
          bg: withColorAlpha(theme.colors.statusSuccess, 0.12),
        };
      }
      if (status === "failed") {
        return {
          label: t("botGraph.dispatchStatusFailed"),
          color: ensureContrastColor(theme.colors.statusDanger, theme.colors.surface0, 4.5),
          bg: withColorAlpha(theme.colors.statusDanger, 0.12),
        };
      }
      if (status === "aborted") {
        return {
          label: t("botGraph.dispatchStatusAborted"),
          color: ensureContrastColor(theme.colors.statusDanger, theme.colors.surface0, 4.5),
          bg: withColorAlpha(theme.colors.statusDanger, 0.1),
        };
      }
      if (status === "completed") {
        return {
          label: t("botGraph.dispatchStatusCompleted"),
          color: theme.colors.foregroundMuted,
          bg: theme.colors.surface2,
        };
      }
      return {
        label: t("botGraph.dispatchStatusClosed"),
        color: theme.colors.foregroundMuted,
        bg: theme.colors.surface2,
      };
    };

    return (
      <View testID={`bot-graph-workspaces-drawer-${b.botId}`} style={styles.bodyStack}>
        {/* Pinned Top Section: Directly Dispatched Agents (includes running + recent terminal even in mode="live") */}
        <View testID={`bot-graph-direct-dispatches-${b.botId}`} style={{ gap: 8 }}>
          <View style={styles.rowBetween}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("botGraph.drawerDirectDispatchesTitle")}
            </Text>
            <View
              testID={`bot-graph-direct-dispatches-count-${b.botId}`}
              style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              {dispatchCounts.running > 0 ? (
                <View
                  style={{
                    borderRadius: 999,
                    paddingHorizontal: 8,
                    paddingVertical: 2,
                    backgroundColor: withColorAlpha(theme.colors.statusSuccess, 0.14),
                  }}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: "600",
                      color: ensureContrastColor(
                        theme.colors.statusSuccess,
                        theme.colors.surface1,
                        4.5,
                      ),
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {t("botGraph.drawerDirectDispatchesRunning", {
                      count: dispatchCounts.running,
                    })}
                  </Text>
                </View>
              ) : null}
              <View
                style={{
                  borderRadius: 999,
                  paddingHorizontal: 8,
                  paddingVertical: 2,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text
                  style={{
                    fontSize: 10,
                    fontWeight: "500",
                    color: theme.colors.foregroundMuted,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {t("botGraph.drawerDirectDispatchesTotal", { count: dispatchCounts.total })}
                </Text>
              </View>
            </View>
          </View>

          {recentDispatches.length === 0 ? (
            <View
              testID={`bot-graph-direct-dispatches-empty-${b.botId}`}
              style={[
                styles.itemCard,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                {t("botGraph.drawerDirectDispatchesEmpty")}
              </Text>
            </View>
          ) : (
            recentDispatches.map((d) => {
              const liveAgent = liveAgentById.get(d.targetAgentId);
              let effectiveStatus: BotGraphRecentDispatch["status"] | "waiting_permission" =
                d.status;
              if (d.status === "running" && liveAgent) {
                if (
                  liveAgent.pendingPermissions.length > 0 ||
                  liveAgent.runtimeStatus === "waiting_permission"
                ) {
                  effectiveStatus = "waiting_permission";
                } else if (liveAgent.runtimeStatus === "failed") {
                  effectiveStatus = "failed";
                }
              }
              const statusInfo = getDispatchStatusInfo(effectiveStatus);
              const title =
                sanitizeLiveText(d.taskTitle) || sanitizeLiveText(d.agentTitle) || d.targetAgentId;
              const wsLabel = d.workspaceId
                ? (workspaceNameById.get(d.workspaceId) ?? d.workspaceId)
                : null;
              const actionLabel =
                d.action === "create"
                  ? t("botGraph.dispatchActionCreate")
                  : t("botGraph.dispatchActionSend");
              const timeLabel = formatShortTime(d.completedAt ?? d.createdAt);
              const metaParts: string[] = [actionLabel];
              if (d.modelTier) metaParts.push(d.modelTier);
              if (wsLabel) metaParts.push(wsLabel);
              if (timeLabel) metaParts.push(timeLabel);
              return (
                <View
                  key={d.dispatchId}
                  testID={`bot-graph-direct-dispatch-item-${d.dispatchId}`}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      <View style={[styles.statusDot, { backgroundColor: statusInfo.color }]} />
                      <Text
                        numberOfLines={2}
                        style={{
                          fontSize: 12,
                          fontWeight: "500",
                          color: theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {title}
                      </Text>
                    </View>
                    <View
                      style={{
                        borderRadius: 999,
                        paddingHorizontal: 8,
                        paddingVertical: 2,
                        backgroundColor: statusInfo.bg,
                        flexShrink: 0,
                      }}
                    >
                      <Text style={{ fontSize: 10, fontWeight: "600", color: statusInfo.color }}>
                        {statusInfo.label}
                      </Text>
                    </View>
                  </View>
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 10,
                      color: theme.colors.foregroundMuted,
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {metaParts.join(" · ")}
                  </Text>
                </View>
              );
            })
          )}
          {dispatchCounts.total > recentDispatches.length ? (
            <Text
              testID={`bot-graph-direct-dispatches-truncated-${b.botId}`}
              style={{
                fontSize: 10,
                color: theme.colors.foregroundMuted,
                fontVariant: ["tabular-nums"],
                paddingHorizontal: 4,
              }}
            >
              {t("botGraph.drawerDirectDispatchesTruncated", {
                shown: recentDispatches.length,
                total: dispatchCounts.total,
              })}
            </Text>
          ) : null}
        </View>

        {/* Clear divider separating direct dispatches from workspace ownership */}
        <View
          style={{
            height: 1,
            backgroundColor: theme.colors.border,
            marginVertical: 4,
          }}
        />

        <View testID={`bot-graph-ws-ownership-section-${b.botId}`} style={{ gap: 8 }}>
          <View style={styles.rowBetween}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("botGraph.drawerWorkspacesSectionTitle")}
            </Text>
            <View
              style={{
                borderRadius: 999,
                paddingHorizontal: 8,
                paddingVertical: 2,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  fontSize: 10,
                  fontWeight: "500",
                  color: theme.colors.foregroundMuted,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {relatedWorkspaces.length}
              </Text>
            </View>
          </View>
          {relatedWorkspaces.length === 0 ? (
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {t("botGraph.drawerWorkspacesEmpty")}
            </Text>
          ) : (
            relatedWorkspaces.map((wg) => {
              const botAgents = wg.activeAgents.filter(
                (ag) => ag.ownerBotId === b.botId || wg.ownerId === `bot:${b.botId}`,
              );
              const runningCount = botAgents.filter(
                (ag) => ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing",
              ).length;
              return (
                <View
                  key={wg.nodeKey}
                  testID={`bot-graph-drawer-ws-item-${wg.workspaceId ?? wg.nodeKey}`}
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
                      {formatWorkspaceLabel(wg)}
                    </Text>
                    {runningCount > 0 ? (
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: "600",
                          color: theme.colors.statusSuccess,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {t("botGraph.drawerWorkspacesRunningCount", { count: runningCount })}
                      </Text>
                    ) : null}
                  </View>
                  {renderWorkspaceMetaSummary(wg)}
                  {botAgents.map((ag) => {
                    const isRunning =
                      ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing";
                    const isFailed = ag.runtimeStatus === "failed";
                    let agColor = theme.colors.foregroundMuted;
                    if (isFailed) agColor = theme.colors.statusDanger;
                    else if (isRunning) agColor = theme.colors.statusSuccess;
                    return (
                      <View key={ag.agentId} style={styles.rowBetween}>
                        <View
                          style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}
                        >
                          <View style={[styles.statusDot, { backgroundColor: agColor }]} />
                          <Text
                            numberOfLines={1}
                            style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}
                          >
                            {ag.title}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Text style={{ fontSize: 10, color: agColor }}>
                            {t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))}
                          </Text>
                          {renderWorkspaceAgentCancelControl(wg, ag)}
                        </View>
                      </View>
                    );
                  })}
                  {wg.workspaceId && navigation?.openWorkspace ? (
                    <View style={styles.actionRow}>
                      <Pressable
                        accessibilityRole="button"
                        hitSlop={4}
                        onPress={() =>
                          openWorkspaceWithHistory(navigation, {
                            workspaceId: wg.workspaceId!,
                            serverId: hostId,
                            ...(wg.name?.trim() ? { label: wg.name.trim() } : {}),
                          })
                        }
                        style={[
                          styles.smallBtn,
                          !wideDesktop && styles.compactTouchBtn,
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
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      </View>
    );
  };

  const renderBotStatsContent = (b: BotGraphTopologyBotNode) => {
    const cc = topology?.commandCenterSummary;
    const triggerSummary = topology?.triggerRunSummary ?? fallbackTriggerRunSummary ?? null;
    const botOwnership = cc?.crossBotOwnership.find((x) => x.ownerBotId === b.botId) ?? null;

    if (!cc && !triggerSummary) {
      return (
        <View testID={`bot-graph-stats-drawer-${b.botId}`} style={styles.bodyStack}>
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
            {t("botGraph.drawerStatsNoSummary")}
          </Text>
        </View>
      );
    }

    return (
      <View testID={`bot-graph-stats-drawer-${b.botId}`} style={styles.bodyStack}>
        {cc ? (
          <View
            style={[
              styles.progressSectionCard,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("botGraph.drawerStatsTitle")}
            </Text>
            <View style={styles.statsRow}>
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {t("botGraph.drawerStatsRootThreads")}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.colors.foreground,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {`${cc.rootThreads.settled}/${cc.rootThreads.total}`}
              </Text>
            </View>
            <View style={styles.statsRow}>
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {t("botGraph.drawerStatsRootTasks")}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.colors.foreground,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {`${t("botGraph.drawerStatsDone", { count: cc.rootTasks.done })} · ${t("botGraph.drawerStatsActive", { count: cc.rootTasks.inProgress })} · ${t("botGraph.drawerStatsBlocked", { count: cc.rootTasks.blocked })}`}
              </Text>
            </View>
            <View style={styles.statsRow}>
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {botOwnership
                  ? t("botGraph.drawerStatsAssistantSubtasks")
                  : t("botGraph.drawerStatsSubtasks")}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.colors.foreground,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {botOwnership
                  ? `${t("botGraph.drawerStatsDone", { count: botOwnership.done })} · ${t("botGraph.drawerStatsActive", { count: botOwnership.inProgress })} · ${t("botGraph.drawerStatsBlocked", { count: botOwnership.blocked })}`
                  : `${t("botGraph.drawerStatsDone", { count: cc.subtasks.done })} · ${t("botGraph.drawerStatsActive", { count: cc.subtasks.inProgress })} · ${t("botGraph.drawerStatsBlocked", { count: cc.subtasks.blocked })}`}
              </Text>
            </View>
          </View>
        ) : null}

        {triggerSummary ? (
          <View
            testID={`bot-graph-stats-triggers-${b.botId}`}
            style={[
              styles.progressSectionCard,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("botGraph.drawerStatsTriggersTitle")}
            </Text>
            <View testID={`bot-graph-stats-trigger-metrics-${b.botId}`} style={styles.metaChips}>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.colors.foregroundMuted,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {t("botGraph.liveFooterTriggerSucceeded", { count: triggerSummary.succeeded })}
              </Text>
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>·</Text>
              <Text
                style={{
                  fontSize: 11,
                  color:
                    triggerSummary.failed > 0
                      ? theme.colors.statusDanger
                      : theme.colors.foregroundMuted,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {t("botGraph.liveFooterTriggerFailed", { count: triggerSummary.failed })}
              </Text>
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>·</Text>
              <Text
                style={{
                  fontSize: 11,
                  color:
                    triggerSummary.fallbackCount > 0
                      ? theme.colors.statusWarning
                      : theme.colors.foregroundMuted,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {t("botGraph.liveFooterTriggerFallback", {
                  count: triggerSummary.fallbackCount,
                })}
              </Text>
            </View>
            {triggerSummary.topFallbackReasons.length > 0 ? (
              <View style={styles.sectionListGap}>
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.liveFooterTriggerReasonsTitle")}
                </Text>
                {triggerSummary.topFallbackReasons.map((entry) => (
                  <View
                    key={entry.reason}
                    testID={`bot-graph-stats-fallback-reason-${entry.reason}`}
                    style={styles.statsRow}
                  >
                    <Text style={{ fontSize: 11, color: theme.colors.statusWarning }}>
                      {formatTriggerFallbackReasonLabel(entry.reason, t)}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.colors.foregroundMuted,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {`×${entry.count}`}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  const renderBotTabbedDrawer = (b: BotGraphTopologyBotNode) => {
    const relatedRoots = (topology?.rootTaskChoices ?? []).filter((r) => r.ownerBotId === b.botId);
    const botOwner: WorkspaceOwnerMetadata = {
      id: `bot:${b.botId}`,
      kind: "bot",
      name: b.name,
      email: SYSTEM_BOT_DEFAULT_EMAIL,
      assignedAt: topology?.generatedAt ?? "",
    };

    const rawThreadsCount = Math.max(
      b.activeThreadCount,
      (b.threadSummaries?.length ?? 0) + (b.extraThreads?.length ?? 0),
    );
    const hasThreadAttention =
      (b.needsReplyThreadCount ?? 0) > 0 ||
      b.waitingPermissionCount > 0 ||
      b.status === "error" ||
      b.driftAlertTaskCount > 0;

    const botTriggers = effectiveTriggerPool.filter((tr) => tr.botId === b.botId);
    const seenTriggerIds = new Set(botTriggers.map((tr) => tr.triggerId || tr.nodeKey));
    const extraUpcoming = filterCleanUpcomingSchedules(b.upcomingSchedules).filter(
      (sch) => !seenTriggerIds.has(sch.id),
    );
    const enabledScheduleCount =
      botTriggers.filter((tr) => tr.enabled !== false && tr.status !== "paused").length +
      extraUpcoming.length;
    const hasScheduleFailure = botTriggers.some(
      (tr) => tr.status === "warning" || isTriggerFailureStatus(tr.lastRunStatus),
    );

    const relatedWorkspacesForTab = (topology?.workspaceGroups ?? []).filter(
      (wg) =>
        wg.ownerId === `bot:${b.botId}` || wg.activeAgents.some((ag) => ag.ownerBotId === b.botId),
    );
    const runningAgentCount = relatedWorkspacesForTab.reduce((sum, wg) => {
      const count = wg.activeAgents.filter(
        (ag) =>
          (ag.ownerBotId === b.botId || wg.ownerId === `bot:${b.botId}`) &&
          (ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing"),
      ).length;
      return sum + count;
    }, 0);

    const matchingEdgeFilter = edgeFilter && edgeFilter.toNodeKey === b.nodeKey ? edgeFilter : null;
    const matchingEdgeThreadCount = matchingEdgeFilter
      ? [...(b.threadSummaries ?? []), ...(b.extraThreads ?? [])].filter((thr) =>
          matchesThreadEdgeFilter(thr, matchingEdgeFilter),
        ).length
      : undefined;

    const tabs: ReadonlyArray<{
      key: BotGraphDrawerBotTab;
      label: string;
      badge: number | null;
      dotColor: string | null;
      dotTestID?: string;
    }> = [
      {
        key: "threads",
        label: t("botGraph.drawerTabThreads"),
        badge: rawThreadsCount,
        dotColor: hasThreadAttention ? theme.colors.statusWarning : null,
        dotTestID: "bot-graph-drawer-tab-threads-dot",
      },
      {
        key: "schedules",
        label: t("botGraph.drawerTabSchedules"),
        badge: enabledScheduleCount,
        dotColor: hasScheduleFailure ? theme.colors.statusDanger : null,
        dotTestID: "bot-graph-drawer-tab-schedules-dot",
      },
      {
        key: "workspaces",
        label: t("botGraph.drawerTabWorkspaces"),
        badge:
          relatedWorkspacesForTab.length > 0
            ? relatedWorkspacesForTab.length
            : getBotDirectDispatchCounts(b).total,
        dotColor:
          runningAgentCount > 0 || (b.runningDispatchCount ?? 0) > 0
            ? theme.colors.statusSuccess
            : null,
      },
      {
        key: "stats",
        label: t("botGraph.drawerTabStats"),
        badge: null,
        dotColor: null,
      },
    ];

    return (
      <View style={styles.bodyStack}>
        {matchingEdgeFilter
          ? renderEdgeSourceFilterBar(matchingEdgeFilter, b, matchingEdgeThreadCount)
          : null}

        <View
          testID="bot-graph-drawer-tabs"
          accessibilityRole="tablist"
          style={[
            styles.tabBar,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          {tabs.map((tab) => {
            const active = activeBotTab === tab.key;
            return (
              <Pressable
                key={tab.key}
                testID={`bot-graph-drawer-tab-${tab.key}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setActiveBotTab(tab.key)}
                style={[
                  styles.tabBtn,
                  active && {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: active ? "600" : "400",
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {tab.label}
                </Text>
                {tab.badge !== null ? (
                  <Text
                    testID={`bot-graph-drawer-tab-${tab.key}-badge`}
                    style={[
                      styles.tabBadgeText,
                      {
                        color:
                          tab.key === "schedules" && hasScheduleFailure
                            ? theme.colors.statusDanger
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {tab.badge}
                  </Text>
                ) : null}
                {tab.dotColor ? (
                  <View
                    testID={tab.dotTestID}
                    style={[styles.tabDot, { backgroundColor: tab.dotColor }]}
                  />
                ) : null}
              </Pressable>
            );
          })}
        </View>

        {activeBotTab === "threads" ? (
          <View testID="bot-graph-drawer-panel-threads" style={styles.bodyStack}>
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
                  {(b.blockedByCalleeCount ?? 0) > 0 &&
                  b.status !== "waiting_permission" &&
                  b.status !== "needs_input" &&
                  b.status !== "error" &&
                  b.status !== "running" &&
                  b.status !== "paused"
                    ? t("botGraph.blockedByCalleeCount", { count: b.blockedByCalleeCount ?? 0 })
                    : t(getBotRuntimeStatusLabelKey(b.status))}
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
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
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
                  <Text
                    style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusDanger }}
                  >
                    {translateCount(
                      t,
                      b.driftAlertTaskCount,
                      "botGraph.driftAlertCountOne",
                      "botGraph.driftAlertCount",
                    )}
                  </Text>
                </View>
              ) : null}
              {(b.blockedByCalleeCount ?? 0) > 0 ? (
                <View
                  testID={`bot-graph-drawer-blocked-downstream-${b.botId}`}
                  style={[
                    styles.pill,
                    {
                      borderColor: theme.colors.statusWarning,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Text
                    style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusWarning }}
                  >
                    {t("botGraph.blockedByCalleeCount", { count: b.blockedByCalleeCount ?? 0 })}
                  </Text>
                </View>
              ) : null}
              {(b.pendingConfirmTaskCount ?? 0) > 0 ? (
                <View
                  testID={`bot-graph-drawer-pending-confirm-${b.botId}`}
                  style={[
                    styles.pill,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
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
                hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.btn,
                  !wideDesktop && styles.compactTouchBtn,
                  { backgroundColor: accentBtnBg, borderColor: accentBtnBg },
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
                hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.btn,
                  !wideDesktop && styles.compactTouchBtn,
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
                  hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                  style={[
                    styles.btn,
                    !wideDesktop && styles.compactTouchBtn,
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

            <BotGraphDrawerThreadsSection
              bot={b}
              hostId={hostId}
              actorMemberId={actorMemberId}
              topology={topology}
              wideDesktop={wideDesktop}
              theme={theme}
              edgeFilter={matchingEdgeFilter}
              onClearEdgeFilter={onClearEdgeFilter}
              onViewAllThreads={() => {
                if (onViewAllBotThreads) {
                  onViewAllBotThreads(b);
                } else {
                  onClearEdgeFilter?.();
                }
              }}
              onMutated={onPermissionCompleted}
              onToast={onToast}
              onConfirmModalOpenChange={onConfirmModalOpenChange}
            />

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
                    <Text
                      style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}
                    >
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
                        hitSlop={
                          !wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined
                        }
                        style={[
                          styles.smallBtn,
                          !wideDesktop && styles.compactTouchBtn,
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
                    </View>
                  </View>
                ))}
              </View>
            ) : null}

            {enabledScheduleCount > 0 || hasScheduleFailure ? (
              <Pressable
                testID="bot-graph-drawer-trigger-strip"
                accessibilityRole="button"
                onPress={() => setActiveBotTab("schedules")}
                style={[
                  styles.triggerFooterStrip,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: hasScheduleFailure
                      ? withColorAlpha(theme.colors.statusDanger, 0.45)
                      : theme.colors.border,
                  },
                ]}
              >
                <Icon
                  name="Clock"
                  size={12}
                  color={
                    hasScheduleFailure ? theme.colors.statusDanger : theme.colors.foregroundMuted
                  }
                />
                <Text
                  style={{
                    fontSize: 11,
                    color: hasScheduleFailure ? theme.colors.statusDanger : theme.colors.foreground,
                    flex: 1,
                  }}
                >
                  {hasScheduleFailure
                    ? t("botGraph.drawerSchedulesFailedHint")
                    : t("botGraph.drawerSchedulesFooterLink")}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.colors.foregroundMuted,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {`${enabledScheduleCount} →`}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {activeBotTab === "schedules" ? renderBotSchedulesContent(b) : null}
        {activeBotTab === "workspaces" ? renderBotWorkspacesContent(b) : null}
        {activeBotTab === "stats" ? renderBotStatsContent(b) : null}
      </View>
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

    if (selection.kind === "bot_schedules" || selection.kind === "bot") {
      return renderBotTabbedDrawer(selection.bot);
    }

    if (selection.kind === "bot_blocked") {
      return (
        <BotGraphBlockedDrawerBody
          bot={selection.bot}
          focusRootTaskId={selection.focusRootTaskId}
          hostId={hostId}
          actorMemberId={actorMemberId}
          topology={topology}
          theme={theme}
          compactTouch={!wideDesktop}
          pendingBlockedRetries={pendingBlockedRetries}
          onChangePendingBlockedRetries={setPendingBlockedRetries}
          dispatchedBlockedThreads={dispatchedBlockedThreads}
          onChangeDispatchedBlockedThreads={setDispatchedBlockedThreads}
          resolveBotName={resolveBotName}
          onOpenTaskFlow={onOpenTaskFlow}
          onTaskMutated={onPermissionCompleted}
          onToast={onToast}
        />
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
                hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.btn,
                  !wideDesktop && styles.compactTouchBtn,
                  { backgroundColor: accentBtnBg, borderColor: accentBtnBg },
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
                hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.btn,
                  !wideDesktop && styles.compactTouchBtn,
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
                hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.btn,
                  !wideDesktop && styles.compactTouchBtn,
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

    if (selection.kind === "empty_workspaces") {
      return (
        <View testID="bot-graph-empty-workspaces-drawer" style={styles.bodyStack}>
          {selection.workspaces.length === 0 ? (
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {t("botGraph.emptyWorkspacesDrawerEmpty")}
            </Text>
          ) : (
            selection.workspaces.map((wg) => (
              <View
                key={wg.nodeKey}
                testID={`cc-empty-ws-item-${wg.workspaceId ?? wg.nodeKey}`}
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
                    {formatWorkspaceLabel(wg)}
                  </Text>
                  <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                    {t("botGraph.emptyWorkspacesArchivedCount", {
                      count: wg.archivedCount,
                    })}
                  </Text>
                </View>
                <View style={styles.rowBetween}>
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}
                  >
                    {wg.ownerName
                      ? t("botGraph.liveWsOwnerPrefix", { owner: wg.ownerName })
                      : wg.branch || "—"}
                  </Text>
                  {wg.workspaceId && navigation?.openWorkspace ? (
                    <Pressable
                      testID={`cc-empty-ws-open-${wg.workspaceId}`}
                      accessibilityRole="button"
                      onPress={() =>
                        openWorkspaceWithHistory(navigation, {
                          workspaceId: wg.workspaceId!,
                          serverId: hostId,
                          ...(wg.name?.trim() ? { label: wg.name.trim() } : {}),
                        })
                      }
                      hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                      style={[
                        styles.smallBtn,
                        !wideDesktop && styles.compactTouchBtn,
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
            ))
          )}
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
          {renderWorkspaceMetaSummary(wg)}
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
                hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.btn,
                  !wideDesktop && styles.compactTouchBtn,
                  { backgroundColor: accentBtnBg, borderColor: accentBtnBg },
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
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {renderWorkspaceAgentCancelControl(wg, ag)}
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
                          hitSlop={
                            !wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined
                          }
                          style={[
                            styles.smallBtn,
                            !wideDesktop && styles.compactTouchBtn,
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
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {renderWorkspaceAgentCancelControl(wg, ag)}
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
                          hitSlop={
                            !wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined
                          }
                          style={[
                            styles.smallBtn,
                            !wideDesktop && styles.compactTouchBtn,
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
              hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
              style={[
                styles.btn,
                !wideDesktop && styles.compactTouchBtn,
                { backgroundColor: accentBtnBg, borderColor: accentBtnBg },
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
                hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.btn,
                  !wideDesktop && styles.compactTouchBtn,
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
                      hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                      style={[
                        styles.smallBtn,
                        !wideDesktop && styles.compactTouchBtn,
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
              hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
              style={[
                styles.btn,
                !wideDesktop && styles.compactTouchBtn,
                { backgroundColor: accentBtnBg, borderColor: accentBtnBg },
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
              hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
              style={[
                styles.btn,
                !wideDesktop && styles.compactTouchBtn,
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
                hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.btn,
                  !wideDesktop && styles.compactTouchBtn,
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
                        hitSlop={
                          !wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined
                        }
                        style={[
                          styles.smallBtn,
                          !wideDesktop && styles.compactTouchBtn,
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
                      hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                      style={[
                        styles.smallBtn,
                        !wideDesktop && styles.compactTouchBtn,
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
                        hitSlop={
                          !wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined
                        }
                        style={[
                          styles.smallBtn,
                          !wideDesktop && styles.compactTouchBtn,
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
      const resolvedFilter: BotGraphEdgeFilterState = edgeFilter ?? {
        edgeKey: edge.edgeKey,
        fromNodeKey: edge.fromNodeKey,
        toNodeKey: edge.toNodeKey,
        fromLabel: resolveGraphNodeLabel(edge.fromNodeKey),
        toLabel: resolveGraphNodeLabel(edge.toNodeKey),
        ...(sourceEdges && sourceEdges.length > 0
          ? { sourceEdgeKeys: sourceEdges.map((se) => se.edgeKey) }
          : {}),
      };
      const targetBot = resolvedFilter.toNodeKey.startsWith("bot:")
        ? (topology?.bots.find((b) => b.nodeKey === resolvedFilter.toNodeKey) ?? null)
        : null;
      const matchedTargetThreadCount = targetBot
        ? [...(targetBot.threadSummaries ?? []), ...(targetBot.extraThreads ?? [])].filter((thr) =>
            matchesThreadEdgeFilter(thr, resolvedFilter),
          ).length
        : undefined;
      let edgeBody: React.ReactNode;
      if (edge.items.length > 0) {
        edgeBody = (
          <View style={styles.sectionBlock}>
            <View
              testID="bot-graph-drawer-edge-only-notice"
              style={[
                styles.alertBox,
                {
                  borderColor: withColorAlpha(theme.colors.accent, 0.4),
                  backgroundColor: withColorAlpha(theme.colors.accent, 0.08),
                  justifyContent: "space-between",
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "500",
                  color: theme.colors.foreground,
                  flex: 1,
                }}
              >
                {t("botGraph.edgeItemsOnlyNotice")}
              </Text>
              <Pressable
                testID="bot-graph-drawer-edge-show-all-btn"
                accessibilityRole="button"
                hitSlop={4}
                onPress={() => (onClearEdgeFilter ? onClearEdgeFilter() : onClose())}
                style={[
                  styles.smallBtn,
                  !wideDesktop && styles.compactTouchBtn,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.accent }}>
                  {t("botGraph.edgeItemsShowAllAction")}
                </Text>
              </Pressable>
            </View>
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
                      hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                      style={[
                        styles.smallBtn,
                        !wideDesktop && styles.compactTouchBtn,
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
          {renderEdgeSourceFilterBar(resolvedFilter, targetBot, matchedTargetThreadCount)}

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

          {targetBot ? (
            <View testID="bot-graph-drawer-edge-matched-threads" style={styles.sectionBlock}>
              <BotGraphDrawerThreadsSection
                bot={targetBot}
                hostId={hostId}
                actorMemberId={actorMemberId}
                topology={topology}
                wideDesktop={wideDesktop}
                theme={theme}
                edgeFilter={resolvedFilter}
                onClearEdgeFilter={onClearEdgeFilter}
                onViewAllThreads={() => {
                  if (onViewAllBotThreads) {
                    onViewAllBotThreads(targetBot);
                  } else {
                    onClearEdgeFilter?.();
                  }
                }}
                onMutated={onPermissionCompleted}
                onToast={onToast}
                onConfirmModalOpenChange={onConfirmModalOpenChange}
              />
            </View>
          ) : null}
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
            hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
            style={[
              styles.btn,
              !wideDesktop && styles.compactTouchBtn,
              { backgroundColor: accentBtnBg, borderColor: accentBtnBg },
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
            hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
            style={[
              styles.btn,
              !wideDesktop && styles.compactTouchBtn,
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
                      hitSlop={wideDesktop ? 4 : { top: 6, bottom: 6, left: 4, right: 4 }}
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
                        !wideDesktop && styles.compactTouchBtn,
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
                      hitSlop={!wideDesktop ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                      style={[
                        styles.smallBtn,
                        !wideDesktop && styles.compactTouchBtn,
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

  const cancelModal = (
    <WorkspaceAgentCancelModal
      target={cancelTarget}
      hostId={hostId}
      actorMemberId={actorMemberId}
      theme={theme}
      onClose={() => setCancelTarget(null)}
      onSuccess={() => {
        onPermissionCompleted();
      }}
      onRefreshRequested={() => {
        onPermissionCompleted();
      }}
      onToast={onToast}
      onOpenChange={onConfirmModalOpenChange}
    />
  );

  if (!wideDesktop) {
    return (
      <>
        <Modal
          open={Boolean(selection)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) onClose();
          }}
          title={headerTitle}
          icon={<Icon name="Layers" size={16} color={theme.colors.accent} />}
        >
          <Modal.Content scrollable={false} style={styles.mobileModalContent}>
            <KeyboardAvoidingView
              behavior={Platform.OS === "ios" ? "padding" : undefined}
              keyboardVerticalOffset={0}
              style={styles.mobileModalAvoiding}
            >
              <ScrollView
                key={drawerSelectionKey ?? "empty"}
                ref={scrollViewRef}
                contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : undefined}
                keyboardShouldPersistTaps="handled"
                style={styles.mobileModalScroll}
                contentContainerStyle={styles.mobileModalScrollContent}
              >
                {renderBody()}
              </ScrollView>
            </KeyboardAvoidingView>
          </Modal.Content>
        </Modal>
        {cancelModal}
      </>
    );
  }

  return (
    <>
      <View
        testID="bot-graph-detail-drawer"
        accessibilityViewIsModal
        accessibilityLabel={headerTitle}
        {...(Platform.OS === "web" ? ({ role: "dialog", "aria-modal": true } as object) : {})}
        style={[
          styles.dockedDrawer,
          {
            width: drawerWidth,
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        {Platform.OS === "web" ? (
          <View
            testID="bot-graph-drawer-resize-handle"
            accessibilityLabel={t("botGraph.drawerResizeHandleA11y")}
            {...({
              role: "separator",
              "aria-orientation": "vertical",
              "aria-valuemin": BOT_GRAPH_DRAWER_MIN_WIDTH,
              "aria-valuemax": resolveEffectiveDrawerMaxWidth(viewportWidth),
              "aria-valuenow": drawerWidth,
              tabIndex: 0,
              onPointerDown: handleResizePointerDown,
              onKeyDown: handleResizeKeyDown,
            } as object)}
            style={styles.resizeHandle}
          />
        ) : null}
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
            hitSlop={4}
            style={styles.closeBtn}
          >
            <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
        <ScrollView
          key={drawerSelectionKey ?? "empty"}
          ref={scrollViewRef}
          keyboardShouldPersistTaps="handled"
          style={styles.drawerScroll}
          contentContainerStyle={styles.drawerScrollContent}
        >
          {renderBody()}
        </ScrollView>
      </View>
      {cancelModal}
    </>
  );
}

const styles = StyleSheet.create({
  dockedDrawer: {
    width: BOT_GRAPH_DRAWER_DEFAULT_WIDTH,
    borderLeftWidth: 1,
    flexShrink: 0,
    minHeight: 0,
    overflow: "hidden",
    position: "relative",
  },
  resizeHandle: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    width: 6,
    zIndex: 10,
    ...(Platform.OS === "web" ? ({ cursor: "col-resize", touchAction: "none" } as object) : {}),
  },
  edgeFilterBar: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6,
  },
  edgeFilterLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  edgeFilterActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  tabBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 2,
    borderWidth: 1,
    borderRadius: 8,
    padding: 2,
  },
  tabBtn: {
    flexGrow: 0,
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    borderWidth: 1,
    borderColor: "transparent",
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 6,
    minHeight: 30,
  },
  tabBadgeText: {
    fontSize: 10,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  tabDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  triggerFooterStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  drawerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    flexShrink: 0,
  },
  closeBtn: {
    minWidth: 36,
    minHeight: 36,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 6,
  },
  mobileModalContent: {
    flexShrink: 1,
    minHeight: 0,
    padding: 0,
    overflow: "hidden",
  },
  mobileModalAvoiding: {
    flexShrink: 1,
    minHeight: 0,
  },
  mobileModalScroll: {
    flexShrink: 1,
    minHeight: 0,
  },
  mobileModalScrollContent: {
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: Platform.OS === "ios" ? 28 : 20,
  },
  compactTouchBtn: {
    minHeight: 36,
    paddingHorizontal: 10,
  },
  drawerScroll: {
    flex: 1,
    minHeight: 0,
  },
  drawerScrollContent: {
    padding: 16,
  },
  bodyStack: {
    gap: 12,
  },
  botHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flexShrink: 0,
  },
  metaChips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 0,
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
  scheduleActionBtn: {
    minHeight: 28,
    paddingHorizontal: 9,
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
});
