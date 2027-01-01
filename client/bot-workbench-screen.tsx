import React, {
  type ComponentType,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Keyboard,
  type LayoutChangeEvent,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from "react-native";
import { useHosts, type PluginScreenProps } from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { Icon, Loading, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_SETTINGS_SECTIONS,
  isBotFrontstageVisible,
  makeBotDockKey,
  resolveBotWorkbenchRoute,
  resolveDefaultBotThreadId,
  type BotRuntimeStatus,
  type BotRuntimeSummary,
  type BotSettingsSection,
  type BotThreadAutoArchivePauseReason,
  type BotThreadSummary,
  type TeamCollabBotsBrainReadOutput,
} from "../shared/contracts.js";
import { detectBotThreadModeDrift, splitBotProviderSpec } from "../shared/bots.js";
import { deepJsonEqual } from "../shared/sidebar-model.js";
import { detectBotThreadModelDrift, formatBotModelSummary } from "../shared/bot-model-picker.js";
import { pickReadableForeground } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import { BotGeneralSettingsPanel } from "./bot-general-settings-panel.js";
import {
  BotInspectorPanels,
  shouldClearBotDraftValue,
  type BotBrainDrafts,
  type BotDraftChangeOptions,
} from "./bot-inspector-panels.js";
import { BotWorkbenchQuickActions } from "./bot-workbench-quick-actions.js";
import { getBotTaskStatusTone } from "./bot-task-timeline-card.js";
import {
  cacheBotName,
  consumePendingFocusBotTaskRequest,
  getActiveTeamCollabBot,
  getLatestBotWorkbenchNavigation,
  getTeamCollabHostEntry,
  isNavHistoryEntryDispatchable,
  navigateToNavHistoryEntry,
  notifyTeamBotsChanged,
  openAgentWithHistory,
  openHostBotLearning,
  openHostBotTasks,
  openHostBotWorkbench,
  setActiveTeamCollabBot,
  subscribeBotTasksChanged,
  subscribeBotWorkbenchNavigation,
  subscribeFocusBotTask,
  subscribeTeamBotsChanged,
  useTeamCollabHosts,
  type HostProviderOption,
} from "./host-registry.js";
import { NavHistoryControls } from "./nav-history-controls.js";
import {
  getSharedNavHistory,
  isNavHistorySuppressed,
  makeNavHistoryKey,
  useNavHistory,
  type NavHistoryEntry,
} from "./sidebar-history.js";
import { ThreadPickerModal } from "./thread-picker.js";
import {
  getSidebarPreferences,
  isWebDocumentHidden,
  makeBotWorkbenchThreadDraftKey,
  subscribeNavHistoryShortcuts,
  subscribeWebVisibilityChange,
  updateBotWorkbenchDraft,
  updateBotWorkbenchInspectorTab,
  updateBotWorkbenchLastThread,
  updateBotWorkbenchSplitWidth,
  updateSidebarPreferences,
  useDefaultMemberId,
  useSidebarPreferences,
} from "./web.js";
import { useTeamCollabTranslation } from "./messages.js";

type WorkbenchMobileTab = "chat" | "tasks";

type CompactContextRibbonKind =
  | "archived"
  | "paused_guardrail"
  | "hidden"
  | "ready_to_archive"
  | "linked_tasks"
  | "model_drift"
  | null;

export const MAX_TOPBAR_BOT_ACTIONS = 4;
export const DESKTOP_OVERLAY_INSPECTOR_MAX_WIDTH = 820;
const WORKBENCH_EVENT_DEBOUNCE_MS = 200;
const WORKBENCH_EVENT_MAX_WAIT_MS = 1_000;

function resolveThreadStatusColor(
  status: BotRuntimeStatus | undefined,
  unread: boolean | undefined,
  theme: PluginScreenProps["theme"],
): string | null {
  if (status === "waiting_permission" || status === "needs_input") {
    return theme.colors.statusWarning;
  }
  if (status === "error") {
    return theme.colors.statusDanger;
  }
  if (status === "running") {
    return theme.colors.accent;
  }
  if (status === "delegation_waiting") {
    return theme.colors.foregroundMuted;
  }
  if (status === "unread" || unread === true) {
    return theme.colors.statusDanger;
  }
  return null;
}

function mergeThreadSummarySnapshot(
  prevThreads: readonly BotThreadSummary[],
  nextThreads: readonly BotThreadSummary[],
): BotThreadSummary[] {
  const prevById = new Map(prevThreads.map((thr) => [thr.threadId, thr]));
  return nextThreads.map((thr) => {
    const prev = prevById.get(thr.threadId);
    if (!prev) return thr;
    return {
      ...prev,
      ...thr,
      ...(thr.liveStatus === undefined && prev.liveStatus !== undefined
        ? { liveStatus: prev.liveStatus }
        : {}),
      ...(thr.unread === undefined && prev.unread !== undefined ? { unread: prev.unread } : {}),
      ...(thr.pendingPermissions === undefined && prev.pendingPermissions !== undefined
        ? { pendingPermissions: prev.pendingPermissions }
        : {}),
      ...(thr.waitingOnCount === undefined && prev.waitingOnCount !== undefined
        ? { waitingOnCount: prev.waitingOnCount }
        : {}),
    };
  });
}

function getAutoArchivePauseReasonLabelKey(reason: BotThreadAutoArchivePauseReason) {
  switch (reason) {
    case "running":
      return "bots.threadPauseReasonRunning" as const;
    case "waiting_on":
      return "bots.threadPauseReasonWaitingOn" as const;
    case "pending_permission":
      return "bots.threadPauseReasonPendingPermission" as const;
    case "requires_attention":
      return "bots.threadPauseReasonRequiresAttention" as const;
    case "active_delegation":
      return "bots.threadPauseReasonActiveDelegation" as const;
    case "asks_user":
      return "bots.threadPauseReasonAsksUser" as const;
  }
}

export function BotWorkbenchScreen({
  theme,
  host,
  layout,
  params,
  navigation,
  onOpenScreen,
}: PluginScreenProps & {
  onOpenScreen?: (target: { screenId: string; params?: Record<string, string> }) => void;
}) {
  const effectiveOpenScreen = onOpenScreen;
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const dangerFg = pickReadableForeground(theme.colors.statusDanger);
  const toast = useToast();
  const hosts = useTeamCollabHosts();
  const paseoHosts = useHosts();
  const [defaultMemberId, setDefaultMemberId] = useDefaultMemberId();
  const [sidebarPrefs] = useSidebarPreferences();
  const inspectorOpen = sidebarPrefs.botWorkbenchInspectorOpen;
  const setInspectorOpenPersisted = useCallback((nextOpen: boolean) => {
    updateSidebarPreferences({ botWorkbenchInspectorOpen: nextOpen });
  }, []);
  const paramActorMemberId =
    typeof params.actorMemberId === "string" && params.actorMemberId.trim()
      ? params.actorMemberId.trim()
      : null;
  const effectiveActorMemberId = defaultMemberId ?? paramActorMemberId;

  const targetHostId = params.hostId || host.id;
  const botId = params.botId || "";
  const workbenchBotKey = makeBotDockKey(targetHostId, botId);
  const requestedThreadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
  const requestedThreadIdRef = useRef<string>(requestedThreadId);
  requestedThreadIdRef.current = requestedThreadId;
  const initialNavSeqRef = useRef<number>(
    getLatestBotWorkbenchNavigation(targetHostId, botId)?.seq ?? 0,
  );
  const [navSeq, setNavSeq] = useState<number>(() => initialNavSeqRef.current);
  const handledNavResetSeqRef = useRef<number>(initialNavSeqRef.current);
  const prevRequestedThreadIdRef = useRef<string>(requestedThreadId);
  const requestedRoute = useMemo(
    () => resolveBotWorkbenchRoute(params.inspectorTab),
    [params.inspectorTab],
  );
  const requestedFocusTaskId =
    typeof params.focusTaskId === "string" && params.focusTaskId.trim()
      ? params.focusTaskId.trim()
      : "";
  const requestedTasksDirection: "received" | "outbound" | null =
    params.tasksDirection === "outbound" || params.tasksDirection === "received"
      ? params.tasksDirection
      : null;

  const targetHostSummary = useMemo(
    () => paseoHosts.find((entry) => entry.serverId === targetHostId) ?? null,
    [paseoHosts, targetHostId],
  );

  const hostDisplayName = useMemo(() => {
    if (targetHostSummary?.label?.trim()) {
      return targetHostSummary.label.trim();
    }
    if (host.id === targetHostId && host.label?.trim()) {
      return host.label.trim();
    }
    return targetHostId;
  }, [host.id, host.label, targetHostId, targetHostSummary]);

  const hostEntry = useMemo(
    () =>
      targetHostId
        ? (getTeamCollabHostEntry(targetHostId) ??
          hosts.find((h) => h.hostId === targetHostId) ??
          null)
        : (hosts.find((h) => typeof h.readBotBrain === "function") ?? null),
    [hosts, targetHostId],
  );

  const [loading, setLoading] = useState(true);
  const [loadRefreshing, setLoadRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<"permission_denied" | "not_found" | null>(null);
  const [summary, setSummary] = useState<BotRuntimeSummary | null>(null);
  const [brain, setBrain] = useState<TeamCollabBotsBrainReadOutput | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string>(() => requestedThreadId);
  const [mobileTab, setMobileTab] = useState<WorkbenchMobileTab>(() =>
    requestedFocusTaskId || requestedRoute?.kind === "tasks" ? "tasks" : "chat",
  );
  const [botOverviewOpen, setBotOverviewOpen] = useState(false);
  const [dismissedModelDriftKeys, setDismissedModelDriftKeys] = useState<Record<string, true>>({});
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  useEffect(() => {
    if (!layout.compact || layout.platform === "web" || mobileTab !== "chat") {
      setKeyboardVisible(false);
      return;
    }
    if (typeof Keyboard?.addListener !== "function") {
      return;
    }
    const subscriptions = [
      Keyboard.addListener("keyboardWillShow", () => setKeyboardVisible(true)),
      Keyboard.addListener("keyboardDidShow", () => setKeyboardVisible(true)),
      Keyboard.addListener("keyboardWillHide", () => setKeyboardVisible(false)),
      Keyboard.addListener("keyboardDidHide", () => setKeyboardVisible(false)),
    ];
    return () => {
      subscriptions.forEach((sub) => {
        sub?.remove?.();
      });
    };
  }, [layout.compact, layout.platform, mobileTab]);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(() =>
    Boolean(!requestedFocusTaskId && requestedRoute?.kind === "settings"),
  );
  const [settingsSection, setSettingsSection] = useState<BotSettingsSection>(() =>
    requestedRoute?.kind === "settings" ? requestedRoute.section : "general",
  );
  const [settingsFocusSection, setSettingsFocusSection] = useState<"quickActions" | null>(null);
  const [settingsContainerWidth, setSettingsContainerWidth] = useState<number | null>(null);
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(
    () => requestedFocusTaskId || null,
  );
  const [focusedTasksDirection, setFocusedTasksDirection] = useState<
    "received" | "outbound" | null
  >(() => requestedTasksDirection);
  const [desktopSplitWidth, setDesktopSplitWidth] = useState(
    () => sidebarPrefs.botWorkbenchUi.splitWidth,
  );
  const [hasMeasuredSplitLayout, setHasMeasuredSplitLayout] = useState(false);

  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [newThreadTitle, setNewThreadTitle] = useState("");
  const [threadPickerOpen, setThreadPickerOpen] = useState(false);
  const [renamingThread, setRenamingThread] = useState<BotThreadSummary | null>(null);
  const [renameTitleDraft, setRenameTitleDraft] = useState("");
  const [threadActionsOpen, setThreadActionsOpen] = useState(false);
  useEffect(() => {
    setThreadActionsOpen(false);
    setThreadPickerOpen(false);
    setRenamingThread(null);
    setBotOverviewOpen(false);
  }, [botId, targetHostId]);
  const [archivedModalOpen, setArchivedModalOpen] = useState(false);
  const [viewingArchivedThreadId, setViewingArchivedThreadId] = useState<string | null>(null);
  const [countdownNowMs, setCountdownNowMs] = useState(() => Date.now());
  const viewingArchivedThreadIdRef = useRef<string | null>(null);
  viewingArchivedThreadIdRef.current = viewingArchivedThreadId;
  const pendingSwitchThreadIdRef = useRef<string | null>(null);
  const [threadBusy, setThreadBusy] = useState(false);
  const [liveActiveTaskCountByBot, setLiveActiveTaskCountByBot] = useState<Record<string, number>>(
    {},
  );
  const [brainDraftsByBot, setBrainDraftsByBot] = useState<Record<string, BotBrainDrafts>>({});
  const tasksPanelMounted =
    !settingsOpen && (layout.compact ? mobileTab === "tasks" : inspectorOpen);
  const tasksPanelMountedRef = useRef(tasksPanelMounted);
  tasksPanelMountedRef.current = tasksPanelMounted;
  const lastSummaryActiveCountByBotRef = useRef<Record<string, number>>({});
  const [draftMessage, setDraftMessage] = useState("");
  const draftMessageRef = useRef(draftMessage);
  draftMessageRef.current = draftMessage;
  const composerInputRef = useRef<{ focus?: () => void } | null>(null);
  const sendInFlightRef = useRef(false);
  const [sending, setSending] = useState(false);
  const [unhiding, setUnhiding] = useState(false);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [hostProviders, setHostProviders] = useState<HostProviderOption[]>([]);

  useEffect(() => {
    if (!summary?.bot?.id || !summary.bot.name) return;
    cacheBotName(summary.hostId || targetHostId, summary.bot.id, summary.bot.name);
  }, [summary?.bot?.id, summary?.bot?.name, summary?.hostId, targetHostId]);

  const hostEntryRef = useRef(hostEntry);
  hostEntryRef.current = hostEntry;
  const resolvedHostId = hostEntry?.hostId ?? "";
  const botCountKey = `${resolvedHostId || targetHostId}:${botId}`;
  const botCountKeyRef = useRef(botCountKey);
  botCountKeyRef.current = botCountKey;
  const hasBotRpc = Boolean(hostEntry?.getBot && hostEntry?.readBotBrain);
  const targetKey = `${resolvedHostId}:${botId}:${effectiveActorMemberId ?? ""}`;
  const loadedTargetKeyRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const loadInFlightRef = useRef<{ targetKey: string; promise: Promise<void> } | null>(null);
  const loadDirtyRef = useRef(false);
  const threadMutationSeqRef = useRef(0);
  const summaryEpochRef = useRef(0);
  const providerSeqRef = useRef(0);
  const selfNotifyRef = useRef(false);
  const mountedRef = useRef(true);
  const activeTargetKeyRef = useRef(targetKey);
  activeTargetKeyRef.current = targetKey;
  const canEditRef = useRef(Boolean(brain?.canEdit));
  canEditRef.current = Boolean(brain?.canEdit);
  const prevTargetKeyRef = useRef(targetKey);
  const markedReadKeyRef = useRef("");
  const appliedReqThreadRef = useRef("");
  const settledMissingReqThreadRef = useRef("");
  const appliedReqInspectorRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevTargetKeyRef.current === targetKey) {
      return;
    }
    prevTargetKeyRef.current = targetKey;
    pendingSwitchThreadIdRef.current = null;
    loadInFlightRef.current = null;
    loadDirtyRef.current = false;
    threadMutationSeqRef.current += 1;
    summaryEpochRef.current += 1;
    setThreadBusy(false);
    setUnhiding(false);
    setSelectedThreadId(requestedThreadId);
    setViewingArchivedThreadId(null);
    if (!requestedRoute || requestedRoute.kind === "tasks") {
      setSettingsOpen(false);
    }
    setSettingsFocusSection(null);
  }, [targetKey, requestedThreadId, requestedRoute?.kind]);

  const handleActiveTaskCountChange = useCallback(
    (count: number) => {
      if (activeTargetKeyRef.current !== targetKey || !tasksPanelMountedRef.current) return;
      const key = botCountKeyRef.current;
      setLiveActiveTaskCountByBot((prev) =>
        prev[key] === count ? prev : { ...prev, [key]: count },
      );
    },
    [targetKey],
  );

  const handleChangeBotDraft = useCallback(
    (field: keyof BotBrainDrafts, value: string | undefined, options?: BotDraftChangeOptions) => {
      if (!mountedRef.current) return;
      const key = options?.targetBotKey ?? botCountKeyRef.current;
      setBrainDraftsByBot((prev) => {
        const current = prev[key] ?? {};
        if (value === undefined) {
          if (!(field in current)) return prev;
          if (!shouldClearBotDraftValue(current[field], options)) return prev;
          const nextBotDrafts = { ...current };
          delete nextBotDrafts[field];
          if (Object.keys(nextBotDrafts).length === 0) {
            const nextAll = { ...prev };
            delete nextAll[key];
            return nextAll;
          }
          return { ...prev, [key]: nextBotDrafts };
        }
        if (current[field] === value) return prev;
        return { ...prev, [key]: { ...current, [field]: value } };
      });
    },
    [],
  );

  const clearCachedLiveCountForBot = useCallback((key: string) => {
    setLiveActiveTaskCountByBot((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  useEffect(() => {
    return subscribeBotWorkbenchNavigation((req) => {
      if (req.botId !== botId) return;
      if (
        req.hostId &&
        req.hostId !== targetHostId &&
        (!resolvedHostId || req.hostId !== resolvedHostId)
      ) {
        return;
      }
      setNavSeq(req.seq);
    });
  }, [botId, resolvedHostId, targetHostId]);

  useEffect(() => {
    appliedReqThreadRef.current = "";
    settledMissingReqThreadRef.current = "";
    const navTriggered = navSeq > handledNavResetSeqRef.current;
    const threadParamChanged = prevRequestedThreadIdRef.current !== requestedThreadId;
    handledNavResetSeqRef.current = navSeq;
    prevRequestedThreadIdRef.current = requestedThreadId;
    if ((navTriggered || threadParamChanged) && requestedThreadId) {
      pendingSwitchThreadIdRef.current = null;
      if (requestedRoute?.kind !== "settings") {
        setSettingsOpen(false);
      }
      if (!requestedFocusTaskId && requestedRoute?.kind !== "tasks") {
        setMobileTab("chat");
      }
    }
  }, [targetKey, requestedThreadId, navSeq, requestedFocusTaskId, requestedRoute?.kind]);

  let requestedRouteKey = "";
  if (requestedRoute?.kind === "tasks") {
    requestedRouteKey = "tasks";
  } else if (requestedRoute?.kind === "settings") {
    requestedRouteKey = `settings:${requestedRoute.section}`;
  }

  useEffect(() => {
    appliedReqInspectorRef.current = "";
  }, [targetKey, requestedRouteKey]);

  const selectSettingsSection = useCallback(
    (section: BotSettingsSection) => {
      setSettingsSection(section);
      if (section !== "general") {
        setSettingsFocusSection(null);
        updateBotWorkbenchInspectorTab(workbenchBotKey, section);
      }
    },
    [workbenchBotKey],
  );

  const openSettingsSection = useCallback(
    (section: BotSettingsSection) => {
      setSettingsSection(section);
      setSettingsOpen(true);
      if (section !== "general") {
        setSettingsFocusSection(null);
        updateBotWorkbenchInspectorTab(workbenchBotKey, section);
      }
    },
    [workbenchBotKey],
  );

  const handleOpenQuickActionsSettings = useCallback(() => {
    setSettingsFocusSection("quickActions");
    openSettingsSection("general");
  }, [openSettingsSection]);

  const handleSettingsFocusSectionConsumed = useCallback(() => {
    setSettingsFocusSection(null);
  }, []);

  const openTasksPane = useCallback(() => {
    setSettingsOpen(false);
    setInspectorOpenPersisted(true);
    setMobileTab("tasks");
    updateBotWorkbenchInspectorTab(workbenchBotKey, "tasks");
  }, [setInspectorOpenPersisted, workbenchBotKey]);

  useEffect(() => {
    if (!requestedTasksDirection) return;
    setFocusedTasksDirection(requestedTasksDirection);
  }, [requestedTasksDirection]);

  useEffect(() => {
    if (!requestedFocusTaskId) return;
    setFocusedTaskId(requestedFocusTaskId);
    openTasksPane();
  }, [requestedFocusTaskId, openTasksPane]);

  useEffect(() => {
    const pending =
      consumePendingFocusBotTaskRequest(targetHostId, botId) ??
      (resolvedHostId && resolvedHostId !== targetHostId
        ? consumePendingFocusBotTaskRequest(resolvedHostId, botId)
        : null);
    if (pending) {
      setFocusedTaskId(pending.taskId);
      if (pending.direction === "received" || pending.direction === "outbound") {
        setFocusedTasksDirection(pending.direction);
      }
      openTasksPane();
    }
    return subscribeFocusBotTask((req) => {
      if (req.botId !== botId) return;
      if (req.hostId && req.hostId !== targetHostId && req.hostId !== resolvedHostId) {
        return;
      }
      setFocusedTaskId(req.taskId);
      if (req.direction === "received" || req.direction === "outbound") {
        setFocusedTasksDirection(req.direction);
      }
      openTasksPane();
    });
  }, [botId, openTasksPane, resolvedHostId, targetHostId]);

  useEffect(() => {
    if (!requestedRoute || !requestedRouteKey) return;
    const reqKey = `${targetKey}:${requestedRouteKey}`;
    if (appliedReqInspectorRef.current === reqKey) return;
    appliedReqInspectorRef.current = reqKey;
    if (requestedRoute.kind === "settings") {
      openSettingsSection(requestedRoute.section);
    } else {
      openTasksPane();
    }
  }, [openSettingsSection, openTasksPane, requestedRoute, requestedRouteKey, targetKey]);

  const handleDesktopSplitLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setHasMeasuredSplitLayout(true);
      setDesktopSplitWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      updateBotWorkbenchSplitWidth(nextWidth);
    }
  }, []);

  const emitTeamBotsChanged = useCallback(() => {
    selfNotifyRef.current = true;
    try {
      notifyTeamBotsChanged();
    } finally {
      selfNotifyRef.current = false;
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimers = () => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (maxWaitTimer !== null) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
    };
    const flushRefresh = () => {
      clearTimers();
      if (disposed) return;
      setRefreshSeq((n) => n + 1);
    };
    const scheduleRefresh = () => {
      if (disposed || selfNotifyRef.current) return;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(flushRefresh, WORKBENCH_EVENT_DEBOUNCE_MS);
      if (maxWaitTimer === null) {
        maxWaitTimer = setTimeout(flushRefresh, WORKBENCH_EVENT_MAX_WAIT_MS);
      }
    };
    const unsubBots = subscribeTeamBotsChanged(scheduleRefresh);
    const unsubTasks = subscribeBotTasksChanged(scheduleRefresh);
    return () => {
      disposed = true;
      clearTimers();
      unsubBots();
      unsubTasks();
    };
  }, []);

  const loadData = useCallback(async () => {
    if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) return;
    const inFlight = loadInFlightRef.current;
    if (inFlight && inFlight.targetKey === targetKey) {
      loadDirtyRef.current = true;
      return inFlight.promise;
    }
    const currentHostEntry = hostEntryRef.current;
    if (
      !resolvedHostId ||
      !hasBotRpc ||
      !currentHostEntry ||
      !botId ||
      !currentHostEntry.getBot ||
      !currentHostEntry.readBotBrain
    ) {
      const seq = ++loadSeqRef.current;
      if (
        !mountedRef.current ||
        seq !== loadSeqRef.current ||
        activeTargetKeyRef.current !== targetKey
      ) {
        return;
      }
      loadedTargetKeyRef.current = null;
      pendingSwitchThreadIdRef.current = null;
      delete lastSummaryActiveCountByBotRef.current[botCountKey];
      setSummary(null);
      clearCachedLiveCountForBot(botCountKey);
      setBrain(null);
      setLoadError("not_found");
      setLoading(false);
      setLoadRefreshing(false);
      return;
    }
    setLoadRefreshing(true);
    loadDirtyRef.current = false;
    const runLoadIteration = async (): Promise<"continue" | "stop"> => {
      loadDirtyRef.current = false;
      const seq = ++loadSeqRef.current;
      const iterHostEntry = hostEntryRef.current;
      if (
        !iterHostEntry?.getBot ||
        !iterHostEntry?.readBotBrain ||
        !mountedRef.current ||
        activeTargetKeyRef.current !== targetKey
      ) {
        return "stop";
      }
      let botResult: PromiseSettledResult<Awaited<ReturnType<typeof iterHostEntry.getBot>>>;
      let brainResult: PromiseSettledResult<Awaited<ReturnType<typeof iterHostEntry.readBotBrain>>>;
      if (effectiveActorMemberId) {
        [botResult, brainResult] = await Promise.allSettled([
          iterHostEntry.getBot({
            botId,
            actorMemberId: effectiveActorMemberId,
          }),
          iterHostEntry.readBotBrain({
            botId,
            actorMemberId: effectiveActorMemberId,
          }),
        ]);
      } else {
        try {
          const botResVal = await iterHostEntry.getBot({
            botId,
            actorMemberId: undefined,
          });
          botResult = { status: "fulfilled", value: botResVal };
        } catch (err) {
          botResult = { status: "rejected", reason: err };
        }
        if (
          !mountedRef.current ||
          seq !== loadSeqRef.current ||
          activeTargetKeyRef.current !== targetKey
        ) {
          return "continue";
        }
        if (botResult.status === "rejected") {
          throw botResult.reason;
        }
        if (!botResult.value.found || !botResult.value.summary) {
          loadedTargetKeyRef.current = null;
          pendingSwitchThreadIdRef.current = null;
          delete lastSummaryActiveCountByBotRef.current[botCountKey];
          setSummary(null);
          clearCachedLiveCountForBot(botCountKey);
          setBrain(null);
          setLoadError("not_found");
          return "continue";
        }
        try {
          const brainResVal = await iterHostEntry.readBotBrain({
            botId,
            actorMemberId: undefined,
          });
          brainResult = { status: "fulfilled", value: brainResVal };
        } catch (err) {
          brainResult = { status: "rejected", reason: err };
        }
      }
      if (
        !mountedRef.current ||
        seq !== loadSeqRef.current ||
        activeTargetKeyRef.current !== targetKey
      ) {
        return "continue";
      }
      if (botResult.status === "rejected") {
        throw botResult.reason;
      }
      const botRes = botResult.value;
      if (!botRes.found || !botRes.summary) {
        loadedTargetKeyRef.current = null;
        pendingSwitchThreadIdRef.current = null;
        delete lastSummaryActiveCountByBotRef.current[botCountKey];
        setSummary(null);
        clearCachedLiveCountForBot(botCountKey);
        setBrain(null);
        setLoadError("not_found");
        return "continue";
      }
      if (brainResult.status === "rejected") {
        throw brainResult.reason;
      }
      const brainRes = brainResult.value;
      setLoadError(null);
      const isSameLoadedTarget = loadedTargetKeyRef.current === targetKey;
      loadedTargetKeyRef.current = targetKey;
      summaryEpochRef.current += 1;
      const prevSummaryCount = lastSummaryActiveCountByBotRef.current[botCountKey];
      const nextSummaryCount = botRes.summary.activeTaskCount ?? 0;
      lastSummaryActiveCountByBotRef.current[botCountKey] = nextSummaryCount;
      setSummary(botRes.summary);
      if (!tasksPanelMountedRef.current && prevSummaryCount !== nextSummaryCount) {
        clearCachedLiveCountForBot(botCountKey);
      }
      setBrain(brainRes);
      const pendingSwitchId = pendingSwitchThreadIdRef.current;
      const pendingInActive = Boolean(
        pendingSwitchId && brainRes.threads.some((thr) => thr.threadId === pendingSwitchId),
      );
      const pendingInArchived = Boolean(
        pendingSwitchId &&
        !pendingInActive &&
        (brainRes.archivedThreads ?? []).some((thr) => thr.threadId === pendingSwitchId),
      );
      if (pendingSwitchId && (pendingInActive || pendingInArchived || !loadDirtyRef.current)) {
        pendingSwitchThreadIdRef.current = null;
      }
      const prevViewingArchivedId = viewingArchivedThreadIdRef.current;
      const liveRequestedThreadId = requestedThreadIdRef.current;
      const hasUnconsumedReqThread = Boolean(
        liveRequestedThreadId && appliedReqThreadRef.current !== liveRequestedThreadId,
      );
      if (pendingInActive && pendingSwitchId) {
        appliedReqThreadRef.current = liveRequestedThreadId;
        settledMissingReqThreadRef.current = "";
        setViewingArchivedThreadId(null);
        setSelectedThreadId(pendingSwitchId);
      } else if (pendingInArchived && pendingSwitchId) {
        appliedReqThreadRef.current = liveRequestedThreadId;
        settledMissingReqThreadRef.current = "";
        setViewingArchivedThreadId(pendingSwitchId);
      } else if (pendingSwitchId && loadDirtyRef.current) {
        // Keep awaiting target thread until the queued follow-up refresh finishes.
      } else if (
        !hasUnconsumedReqThread &&
        prevViewingArchivedId &&
        brainRes.threads.some((thr) => thr.threadId === prevViewingArchivedId)
      ) {
        // Thread auto-reopened while previewing it: switch seamlessly back to active view.
        setViewingArchivedThreadId(null);
        setSelectedThreadId(prevViewingArchivedId);
      } else {
        const reqInActive =
          hasUnconsumedReqThread &&
          brainRes.threads.some((thr) => thr.threadId === liveRequestedThreadId);
        const reqInArchived =
          hasUnconsumedReqThread &&
          !reqInActive &&
          (brainRes.archivedThreads ?? []).some((thr) => thr.threadId === liveRequestedThreadId);
        const canFinalizeMissingReq = hasUnconsumedReqThread && !loadDirtyRef.current;
        setSelectedThreadId((prev) => {
          if (reqInActive) {
            return liveRequestedThreadId;
          }
          if (hasUnconsumedReqThread && !reqInArchived && loadDirtyRef.current) {
            return prev;
          }
          if (isSameLoadedTarget && prev && brainRes.threads.some((thr) => thr.threadId === prev)) {
            return prev;
          }
          return (
            resolveDefaultBotThreadId({
              threads: brainRes.threads,
              requestedThreadId: liveRequestedThreadId,
              lastThreadId: getSidebarPreferences().botWorkbenchUi.lastThreadByBot[workbenchBotKey],
            }) ?? ""
          );
        });
        if (reqInActive) {
          appliedReqThreadRef.current = liveRequestedThreadId;
          settledMissingReqThreadRef.current = "";
          setViewingArchivedThreadId(null);
        } else if (reqInArchived) {
          appliedReqThreadRef.current = liveRequestedThreadId;
          settledMissingReqThreadRef.current = "";
          setViewingArchivedThreadId(liveRequestedThreadId);
        } else if (canFinalizeMissingReq) {
          settledMissingReqThreadRef.current = liveRequestedThreadId;
          setViewingArchivedThreadId((prev) => {
            if (prev && (brainRes.archivedThreads ?? []).some((thr) => thr.threadId === prev)) {
              return prev;
            }
            return null;
          });
        } else {
          setViewingArchivedThreadId((prev) => {
            if (prev && (brainRes.archivedThreads ?? []).some((thr) => thr.threadId === prev)) {
              return prev;
            }
            return null;
          });
        }
      }
      if (mountedRef.current && activeTargetKeyRef.current === targetKey && !loadDirtyRef.current) {
        setLoading(false);
      }
      return "continue";
    };
    let runPromise: Promise<void> | undefined;
    runPromise = (async () => {
      try {
        do {
          const outcome = await runLoadIteration();
          if (outcome === "stop") {
            return;
          }
        } while (
          loadDirtyRef.current &&
          mountedRef.current &&
          activeTargetKeyRef.current === targetKey
        );
      } catch (error) {
        if (mountedRef.current && activeTargetKeyRef.current === targetKey) {
          loadedTargetKeyRef.current = null;
          pendingSwitchThreadIdRef.current = null;
          const msg = error instanceof Error ? error.message : String(error);
          delete lastSummaryActiveCountByBotRef.current[botCountKey];
          setSummary(null);
          clearCachedLiveCountForBot(botCountKey);
          setBrain(null);
          setLoadError(/permission denied/i.test(msg) ? "permission_denied" : "not_found");
        }
      } finally {
        if (loadInFlightRef.current?.promise === runPromise) {
          loadInFlightRef.current = null;
        }
        if (mountedRef.current && activeTargetKeyRef.current === targetKey) {
          setLoading(false);
          setLoadRefreshing(false);
        }
      }
    })();
    loadInFlightRef.current = { targetKey, promise: runPromise };
    return runPromise;
  }, [
    resolvedHostId,
    hasBotRpc,
    botId,
    effectiveActorMemberId,
    requestedThreadId,
    targetKey,
    workbenchBotKey,
  ]);

  const refreshBrainAndNotifyDock = useCallback(async () => {
    await loadData();
    emitTeamBotsChanged();
  }, [loadData, emitTeamBotsChanged]);

  const handleFocusTaskConsumed = useCallback(() => {
    setFocusedTaskId(null);
  }, []);

  const handleFocusTasksDirectionConsumed = useCallback(() => {
    setFocusedTasksDirection(null);
  }, []);

  useEffect(() => {
    if (loadedTargetKeyRef.current !== targetKey) {
      setLoading(true);
    }
    void loadData();
  }, [loadData, navSeq, refreshSeq, targetKey]);

  useEffect(() => {
    const seq = ++providerSeqRef.current;
    const listProviders = hostEntry?.listProviders;
    if (!resolvedHostId || typeof listProviders !== "function") {
      setHostProviders([]);
      return;
    }
    void listProviders()
      .then((list) => {
        if (mountedRef.current && seq === providerSeqRef.current) {
          setHostProviders(list ?? []);
        }
      })
      .catch(() => {
        if (mountedRef.current && seq === providerSeqRef.current) {
          setHostProviders([]);
        }
      });
  }, [resolvedHostId, hostEntry, refreshSeq]);

  const threads = useMemo(() => {
    const baseThreads = brain?.threads ?? [];
    const liveById = new Map((summary?.threads ?? []).map((thr) => [thr.threadId, thr]));
    return baseThreads.map((thr) => {
      const live = liveById.get(thr.threadId);
      return live ? { ...thr, ...live, taskSummary: live.taskSummary } : thr;
    });
  }, [brain?.threads, summary?.threads]);

  const archivedThreads = useMemo(() => brain?.archivedThreads ?? [], [brain?.archivedThreads]);

  const recordThreadTransition = useCallback(
    (targetThreadId: string, opts?: { title?: string; archived?: boolean }) => {
      const clean = targetThreadId.trim();
      if (!clean || isNavHistorySuppressed() || !targetHostId || !botId) {
        return;
      }
      const inActive = threads.find((thr) => thr.threadId === clean);
      const inArchived = !inActive ? archivedThreads.find((thr) => thr.threadId === clean) : null;
      const isArchived = opts?.archived ?? Boolean(inArchived);
      const resolvedTitle = opts?.title ?? inActive?.title ?? inArchived?.title;
      const outgoingId = viewingArchivedThreadIdRef.current ?? selectedThreadId;
      const outgoingThread = viewingArchivedThreadIdRef.current
        ? archivedThreads.find((thr) => thr.threadId === viewingArchivedThreadIdRef.current)
        : threads.find((thr) => thr.threadId === selectedThreadId);
      const botDisplayName = summary?.bot?.name?.trim() || params.botName?.trim() || undefined;
      const navHistoryStore = getSharedNavHistory();
      if (outgoingId && outgoingId !== clean && !navHistoryStore.getCurrent()) {
        navHistoryStore.visit({
          kind: "bot-thread",
          hostId: targetHostId,
          botId,
          ...(botDisplayName ? { botName: botDisplayName } : {}),
          threadId: outgoingId,
          ...(outgoingThread?.title ? { title: outgoingThread.title } : {}),
          archived: Boolean(viewingArchivedThreadIdRef.current),
        });
      }
      navHistoryStore.visit({
        kind: "bot-thread",
        hostId: targetHostId,
        botId,
        ...(botDisplayName ? { botName: botDisplayName } : {}),
        threadId: clean,
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
        archived: isArchived,
      });
    },
    [
      archivedThreads,
      botId,
      params.botName,
      selectedThreadId,
      summary?.bot?.name,
      targetHostId,
      threads,
    ],
  );

  const handleSwitchToTaskThread = useCallback(
    (threadId: string) => {
      const clean = threadId.trim();
      if (!clean) return;
      const inActive = threads.some((thr) => thr.threadId === clean);
      const inArchived = !inActive && archivedThreads.some((thr) => thr.threadId === clean);
      recordThreadTransition(clean, { archived: inArchived });
      appliedReqThreadRef.current = requestedThreadIdRef.current;
      settledMissingReqThreadRef.current = "";
      pendingSwitchThreadIdRef.current = clean;
      if (inArchived) {
        setViewingArchivedThreadId(clean);
      } else {
        setViewingArchivedThreadId(null);
        setSelectedThreadId(clean);
      }
      if (layout.compact) {
        setMobileTab("chat");
      }
      void loadData();
    },
    [archivedThreads, layout.compact, loadData, recordThreadTransition, threads],
  );

  useEffect(() => {
    if (
      !requestedThreadId ||
      pendingSwitchThreadIdRef.current ||
      appliedReqThreadRef.current === requestedThreadId
    ) {
      return;
    }
    const available = threads.length > 0 ? threads : (summary?.threads ?? []);
    if (available.some((thr) => thr.threadId === requestedThreadId)) {
      appliedReqThreadRef.current = requestedThreadId;
      settledMissingReqThreadRef.current = "";
      setViewingArchivedThreadId(null);
      setSelectedThreadId(requestedThreadId);
    } else if (archivedThreads.some((thr) => thr.threadId === requestedThreadId)) {
      appliedReqThreadRef.current = requestedThreadId;
      settledMissingReqThreadRef.current = "";
      setViewingArchivedThreadId(requestedThreadId);
    }
  }, [archivedThreads, navSeq, requestedThreadId, threads, summary?.threads]);

  useEffect(() => {
    if (
      viewingArchivedThreadId &&
      threads.some((thr) => thr.threadId === viewingArchivedThreadId)
    ) {
      setViewingArchivedThreadId(null);
      setSelectedThreadId(viewingArchivedThreadId);
    }
  }, [threads, viewingArchivedThreadId]);

  const candidateThreads = useMemo(
    () => (threads.length > 0 ? threads : (summary?.threads ?? [])),
    [threads, summary?.threads],
  );
  const hasUnconsumedRequestedThread = Boolean(
    requestedThreadId && appliedReqThreadRef.current !== requestedThreadId,
  );
  const hasUnsettledRequestedThread = Boolean(
    hasUnconsumedRequestedThread && settledMissingReqThreadRef.current !== requestedThreadId,
  );
  const pendingTargetThreadId = hasUnsettledRequestedThread
    ? requestedThreadId
    : (pendingSwitchThreadIdRef.current || selectedThreadId || "").trim();
  const isTargetThreadMissing = Boolean(
    pendingTargetThreadId &&
    !candidateThreads.some((thr) => thr.threadId === pendingTargetThreadId) &&
    !archivedThreads.some((thr) => thr.threadId === pendingTargetThreadId),
  );
  const isAwaitingTargetThread =
    isTargetThreadMissing &&
    (hasUnsettledRequestedThread ||
      Boolean(pendingSwitchThreadIdRef.current) ||
      loading ||
      loadRefreshing ||
      threadBusy);

  const activeThread = useMemo(() => {
    if (isAwaitingTargetThread) return null;
    if (candidateThreads.length === 0) return null;
    const explicit = candidateThreads.find((thr) => thr.threadId === selectedThreadId);
    if (explicit) return explicit;
    const fallbackId = resolveDefaultBotThreadId({ threads: candidateThreads });
    return (
      (fallbackId ? candidateThreads.find((thr) => thr.threadId === fallbackId) : undefined) ??
      candidateThreads[0]
    );
  }, [candidateThreads, isAwaitingTargetThread, selectedThreadId]);

  const activeThreadId = activeThread?.threadId ?? null;
  const viewingArchivedThread: BotThreadSummary | null = useMemo(() => {
    if (isAwaitingTargetThread || !viewingArchivedThreadId) return null;
    return archivedThreads.find((thr) => thr.threadId === viewingArchivedThreadId) ?? null;
  }, [archivedThreads, isAwaitingTargetThread, viewingArchivedThreadId]);
  const displayedThread = isAwaitingTargetThread ? null : (viewingArchivedThread ?? activeThread);
  const displayedThreadId = isAwaitingTargetThread
    ? null
    : (displayedThread?.threadId ?? activeThreadId);
  const isViewingArchived = !isAwaitingTargetThread && Boolean(viewingArchivedThread);

  useEffect(() => {
    if (
      loadedTargetKeyRef.current !== targetKey ||
      loading ||
      loadError ||
      isAwaitingTargetThread ||
      !targetHostId ||
      !botId
    ) {
      return;
    }
    setActiveTeamCollabBot({
      hostId: targetHostId,
      botId,
      threadId: displayedThreadId,
      archived: isViewingArchived,
    });
    if (activeThreadId) {
      updateBotWorkbenchLastThread(workbenchBotKey, activeThreadId);
    }
  }, [
    activeThreadId,
    botId,
    displayedThreadId,
    isAwaitingTargetThread,
    isViewingArchived,
    loadError,
    loading,
    targetHostId,
    targetKey,
    workbenchBotKey,
  ]);

  const activeDraftKey = activeThreadId
    ? makeBotWorkbenchThreadDraftKey(targetHostId, botId, activeThreadId)
    : "";

  useEffect(() => {
    if (!activeDraftKey) {
      setDraftMessage("");
      return;
    }
    setDraftMessage(getSidebarPreferences().botWorkbenchUi.draftByThread[activeDraftKey] ?? "");
  }, [activeDraftKey]);

  const handleDraftChange = useCallback(
    (nextText: string) => {
      setDraftMessage(nextText);
      if (activeDraftKey) {
        updateBotWorkbenchDraft(activeDraftKey, nextText);
      }
    },
    [activeDraftKey],
  );

  useEffect(() => {
    return () => {
      const current = getActiveTeamCollabBot();
      if (current && current.hostId === targetHostId && current.botId === botId) {
        setActiveTeamCollabBot(null);
      }
    };
  }, [botId, targetHostId]);

  const isNavEntryAvailable = useCallback(
    (entry: NavHistoryEntry) =>
      isNavHistoryEntryDispatchable(entry, {
        navigation,
        openScreen: effectiveOpenScreen,
        canNavigateBotThread: (target) =>
          Boolean(target.botId === botId && (!target.hostId || target.hostId === targetHostId)),
      }),
    [botId, effectiveOpenScreen, navigation, targetHostId],
  );

  const navHistory = useNavHistory({ isAvailable: isNavEntryAvailable });

  useEffect(() => {
    if (
      loadedTargetKeyRef.current !== targetKey ||
      loading ||
      loadError ||
      !targetHostId ||
      !botId ||
      !displayedThread?.threadId
    ) {
      return;
    }
    const botDisplayName = summary?.bot?.name?.trim() || params.botName?.trim() || undefined;
    const isArchived = Boolean(viewingArchivedThread);
    const entryInput = {
      kind: "bot-thread" as const,
      hostId: targetHostId,
      botId,
      ...(botDisplayName ? { botName: botDisplayName } : {}),
      threadId: displayedThread.threadId,
      ...(displayedThread.title ? { title: displayedThread.title } : {}),
      archived: isArchived,
    };
    const key = makeNavHistoryKey(entryInput);
    const current = navHistory.history.getCurrent();
    if (
      current?.kind === "bot-thread" &&
      current.hostId === targetHostId &&
      current.botId === botId &&
      !current.threadId
    ) {
      // Initial bot navigation without threadId: replace current slot & canonical key in place without truncating forward entries.
      navHistory.history.replaceCurrent(entryInput);
      return;
    }
    if (current?.key === key) {
      navHistory.history.updateEntryMeta(key, {
        ...(botDisplayName ? { botName: botDisplayName } : {}),
        ...(displayedThread.title ? { title: displayedThread.title } : {}),
        archived: isArchived,
      });
      return;
    }
    // Never passively push from useEffect: user-driven thread switches record explicitly in event handlers
    // so async Back/Forward navigation cannot re-push the previous target and wipe the forward stack.
  }, [
    botId,
    displayedThread?.threadId,
    displayedThread?.title,
    loadError,
    loading,
    navHistory.history,
    params.botName,
    summary?.bot?.name,
    targetHostId,
    targetKey,
    viewingArchivedThread,
  ]);

  const applyNavHistoryEntry = useCallback(
    (entry: NavHistoryEntry | null) => {
      if (!entry) return;
      navigateToNavHistoryEntry(entry, {
        navigation: navigation
          ? {
              openWorkspace: (ref) => navigation.openWorkspace(ref as never),
              openAgent: (ref) => navigation.openAgent(ref),
            }
          : null,
        openScreen: effectiveOpenScreen,
        onNavigateBotThread: (target) => {
          if (
            target.botId === botId &&
            (!target.hostId ||
              target.hostId === targetHostId ||
              (resolvedHostId && target.hostId === resolvedHostId))
          ) {
            if (!target.threadId) return true;
            const clean = target.threadId.trim();
            const inActive = threads.some((thr) => thr.threadId === clean);
            const inArchived =
              !inActive &&
              (Boolean(target.archived) || archivedThreads.some((thr) => thr.threadId === clean));
            appliedReqThreadRef.current = requestedThreadIdRef.current;
            settledMissingReqThreadRef.current = "";
            pendingSwitchThreadIdRef.current = clean;
            if (inArchived) {
              setViewingArchivedThreadId(clean);
            } else {
              setViewingArchivedThreadId(null);
              setSelectedThreadId(clean);
            }
            if (layout.compact) {
              setMobileTab("chat");
            }
            return true;
          }
          return false;
        },
      });
    },
    [
      archivedThreads,
      botId,
      effectiveOpenScreen,
      layout.compact,
      navigation,
      resolvedHostId,
      targetHostId,
      threads,
    ],
  );

  const handleNavBack = useCallback(() => {
    const target = navHistory.back();
    applyNavHistoryEntry(target);
  }, [applyNavHistoryEntry, navHistory]);

  const handleNavForward = useCallback(() => {
    const target = navHistory.forward();
    applyNavHistoryEntry(target);
  }, [applyNavHistoryEntry, navHistory]);

  const handleNavGoTo = useCallback(
    (targetIndex: number) => {
      const target = navHistory.goTo(targetIndex);
      applyNavHistoryEntry(target);
    },
    [applyNavHistoryEntry, navHistory],
  );

  const latestNavHandlersRef = useRef({
    back: handleNavBack,
    forward: handleNavForward,
  });
  latestNavHandlersRef.current = {
    back: handleNavBack,
    forward: handleNavForward,
  };

  useEffect(() => {
    return subscribeNavHistoryShortcuts({
      useBracketShortcuts: true,
      priority: 20,
      onNavigateHistory: (dir) => {
        if (dir < 0) {
          latestNavHandlersRef.current.back();
        } else {
          latestNavHandlersRef.current.forward();
        }
      },
    });
  }, []);

  const shouldTickAutoArchiveCountdown = Boolean(
    !viewingArchivedThread &&
    activeThread?.taskSummary?.readyToArchive &&
    activeThread.taskSummary.autoArchiveAt &&
    !activeThread.taskSummary.autoArchivePausedReason,
  );
  useEffect(() => {
    if (!shouldTickAutoArchiveCountdown) return;
    setCountdownNowMs(Date.now());
    const timer = setInterval(() => {
      setCountdownNowMs(Date.now());
    }, 60_000);
    return () => clearInterval(timer);
  }, [shouldTickAutoArchiveCountdown, activeThread?.taskSummary?.autoArchiveAt]);

  const activeThreadIsUnread = Boolean(
    activeThread &&
    (activeThread.unread ||
      activeThread.liveStatus === "needs_input" ||
      activeThread.liveStatus === "unread"),
  );
  const activeThreadMarkKey = activeThread
    ? `${targetKey}:${activeThread.threadId}:${activeThread.lastTurnCompletedAt ?? ""}:${activeThread.liveStatus ?? ""}:${activeThread.unread ? "1" : "0"}`
    : "";

  useEffect(() => {
    if (
      loadedTargetKeyRef.current !== targetKey ||
      viewingArchivedThread ||
      !activeThread ||
      !activeThreadIsUnread ||
      !activeThreadMarkKey
    ) {
      return;
    }
    const markBotRead = hostEntryRef.current?.markBotRead;
    if (typeof markBotRead !== "function") {
      return;
    }
    if (markedReadKeyRef.current === activeThreadMarkKey) {
      return;
    }
    markedReadKeyRef.current = activeThreadMarkKey;
    const capturedTargetKey = targetKey;
    const capturedEpoch = summaryEpochRef.current;
    void markBotRead({
      botId,
      threadId: activeThread.threadId,
      actorMemberId: effectiveActorMemberId ?? undefined,
    })
      .then((res) => {
        if (
          !mountedRef.current ||
          activeTargetKeyRef.current !== capturedTargetKey ||
          loadedTargetKeyRef.current !== capturedTargetKey ||
          summaryEpochRef.current !== capturedEpoch
        ) {
          return;
        }
        if (res?.ok && res.summary) {
          const key = botCountKeyRef.current;
          const prevCount = lastSummaryActiveCountByBotRef.current[key];
          const nextCount = res.summary.activeTaskCount ?? 0;
          lastSummaryActiveCountByBotRef.current[key] = nextCount;
          setSummary(res.summary);
          if (!tasksPanelMountedRef.current && nextCount !== prevCount) {
            clearCachedLiveCountForBot(key);
          }
          emitTeamBotsChanged();
        }
      })
      .catch(() => {
        if (markedReadKeyRef.current === activeThreadMarkKey) {
          markedReadKeyRef.current = "";
        }
      });
  }, [
    viewingArchivedThread,
    activeThread,
    activeThreadIsUnread,
    activeThreadMarkKey,
    botId,
    effectiveActorMemberId,
    emitTeamBotsChanged,
    targetKey,
  ]);

  useEffect(() => {
    if (!resolvedHostId || !hasBotRpc || !botId) {
      return;
    }
    const capturedTargetKey = targetKey;
    const pollBotSummary = () => {
      if (isWebDocumentHidden()) {
        return;
      }
      const currentGetBot = hostEntryRef.current?.getBot;
      if (!currentGetBot) {
        return;
      }
      const capturedEpoch = summaryEpochRef.current;
      void currentGetBot({
        botId,
        actorMemberId: effectiveActorMemberId ?? undefined,
      })
        .then((res) => {
          const nextSummary = res?.found ? res.summary : null;
          if (
            !mountedRef.current ||
            activeTargetKeyRef.current !== capturedTargetKey ||
            summaryEpochRef.current !== capturedEpoch ||
            !nextSummary
          ) {
            return;
          }
          const key = botCountKeyRef.current;
          const prevCount = lastSummaryActiveCountByBotRef.current[key];
          const nextCount = nextSummary.activeTaskCount ?? 0;
          lastSummaryActiveCountByBotRef.current[key] = nextCount;
          if (!tasksPanelMountedRef.current && nextCount !== prevCount) {
            clearCachedLiveCountForBot(key);
          }
          setSummary((prev) => (prev && deepJsonEqual(prev, nextSummary) ? prev : nextSummary));
        })
        .catch(() => {
          // Ignore background status poll errors
        });
    };
    const timer = setInterval(pollBotSummary, 10_000);
    const unsubscribeVisibility = subscribeWebVisibilityChange(pollBotSummary);
    return () => {
      clearInterval(timer);
      unsubscribeVisibility();
    };
  }, [resolvedHostId, hasBotRpc, botId, effectiveActorMemberId, targetKey]);

  const candidateAgentChat = Reflect.get(PaseoUi, "AgentChat");
  const OptionalAgentChat =
    typeof candidateAgentChat === "function"
      ? (candidateAgentChat as ComponentType<{ agentId: string; composer?: unknown }>)
      : null;

  const sendMessageText = async (
    rawText: string,
    options?: { clearDraft?: boolean },
  ): Promise<boolean> => {
    const text = rawText.trim();
    if (
      isAwaitingTargetThread ||
      !text ||
      !hostEntry?.sendBotMessage ||
      !summary ||
      sendInFlightRef.current
    ) {
      return false;
    }
    const capturedTargetKey = targetKey;
    const capturedDraftKey = activeDraftKey;
    const capturedHostId = targetHostId;
    const capturedBotId = botId;
    const capturedThreadId = activeThread?.threadId;
    const capturedBotName = summary.bot.name;
    sendInFlightRef.current = true;
    setSending(true);
    try {
      const res = await hostEntry.sendBotMessage({
        botId: summary.bot.id,
        ...(capturedThreadId ? { threadId: capturedThreadId } : {}),
        actorMemberId: effectiveActorMemberId ?? undefined,
        text,
      });
      if (options?.clearDraft !== false) {
        if (mountedRef.current && activeTargetKeyRef.current === capturedTargetKey) {
          setDraftMessage("");
        }
        if (capturedDraftKey) {
          updateBotWorkbenchDraft(capturedDraftKey, "");
        }
        if (res.threadId) {
          updateBotWorkbenchDraft(
            makeBotWorkbenchThreadDraftKey(capturedHostId, capturedBotId, res.threadId),
            "",
          );
        }
      }
      if (mountedRef.current && activeTargetKeyRef.current === capturedTargetKey) {
        if (res.threadId && res.threadId !== capturedThreadId) {
          recordThreadTransition(res.threadId, { archived: false });
        }
        setSelectedThreadId(res.threadId);
        toast.show(t("bots.toastSent", { name: capturedBotName }), { variant: "success" });
        emitTeamBotsChanged();
        await loadData();
      } else {
        emitTeamBotsChanged();
      }
      return true;
    } catch (error) {
      if (mountedRef.current && activeTargetKeyRef.current === capturedTargetKey) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
      return false;
    } finally {
      sendInFlightRef.current = false;
      if (mountedRef.current) {
        setSending(false);
      }
    }
  };

  const handleSendMessage = () => sendMessageText(draftMessage, { clearDraft: true });

  const handleQuickPrefillDraft = useCallback(
    (text: string) => {
      const snippet = text.trim();
      if (!snippet) return;
      const current = draftMessageRef.current.trim();
      const next = current ? `${current}\n\n${snippet}` : snippet;
      handleDraftChange(next);
      composerInputRef.current?.focus?.();
      toast.show(t("bots.quickActionsPrefilledHint"));
    },
    [handleDraftChange, t, toast],
  );

  const handleQuickSwitchBot = useCallback(
    (target: { hostId: string; botId: string; botName?: string }) =>
      openHostBotWorkbench({
        hostId: target.hostId,
        botId: target.botId,
        ...(target.botName ? { botName: target.botName } : {}),
        ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
      }),
    [effectiveActorMemberId],
  );

  const isCurrentThreadMutation = (capturedTargetKey: string, mutationSeq: number): boolean =>
    mountedRef.current &&
    activeTargetKeyRef.current === capturedTargetKey &&
    mutationSeq === threadMutationSeqRef.current;

  const beginThreadMutation = () => {
    const capturedTargetKey = targetKey;
    const mutationSeq = ++threadMutationSeqRef.current;
    setThreadBusy(true);
    return {
      isCurrent: () => isCurrentThreadMutation(capturedTargetKey, mutationSeq),
      commitLocalEpoch: () => {
        summaryEpochRef.current += 1;
        loadSeqRef.current += 1;
      },
      handleError: (error: unknown) => {
        if (isCurrentThreadMutation(capturedTargetKey, mutationSeq)) {
          toast.error(
            t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
          );
        }
      },
      finish: () => {
        if (mountedRef.current && mutationSeq === threadMutationSeqRef.current) {
          setThreadBusy(false);
        }
      },
    };
  };

  const runCreateThread = async (options?: {
    title?: string;
    rolloverFromThreadId?: string;
    closeModal?: boolean;
    successToast?: string;
  }): Promise<boolean> => {
    if (threadBusy || !hostEntry?.createBotThread || !summary) return false;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return false;
    }
    const mutation = beginThreadMutation();
    try {
      const res = await hostEntry.createBotThread({
        botId: summary.bot.id,
        actorMemberId: effectiveActorMemberId,
        ...(options?.title?.trim() ? { title: options.title.trim() } : {}),
        ...(options?.rolloverFromThreadId
          ? { rolloverFromThreadId: options.rolloverFromThreadId }
          : {}),
      });
      if (!mutation.isCurrent()) {
        return false;
      }
      const nextThread = res.thread;
      setBrain((prev) =>
        prev
          ? {
              ...prev,
              threads: [
                nextThread,
                ...prev.threads.filter((thr) => thr.threadId !== nextThread.threadId),
              ],
              archivedThreads: (prev.archivedThreads ?? []).filter(
                (thr) => thr.threadId !== nextThread.threadId,
              ),
            }
          : prev,
      );
      setSummary((prev) => {
        if (!prev) return prev;
        const nextThreads = [
          nextThread,
          ...prev.threads.filter((thr) => thr.threadId !== nextThread.threadId),
        ];
        return {
          ...prev,
          threads: nextThreads,
          activeThreadCount: nextThreads.length,
        };
      });
      appliedReqThreadRef.current = requestedThreadIdRef.current;
      settledMissingReqThreadRef.current = "";
      pendingSwitchThreadIdRef.current = nextThread.threadId;
      updateBotWorkbenchLastThread(workbenchBotKey, nextThread.threadId);
      if (options?.closeModal) {
        setNewThreadTitle("");
        setNewThreadOpen(false);
      }
      mutation.commitLocalEpoch();
      recordThreadTransition(nextThread.threadId, {
        title: nextThread.title,
        archived: false,
      });
      setViewingArchivedThreadId(null);
      setSelectedThreadId(nextThread.threadId);
      if (options?.successToast) {
        toast.show(options.successToast, { variant: "success" });
      }
      emitTeamBotsChanged();
      await loadData();
      return true;
    } catch (error) {
      mutation.handleError(error);
      return false;
    } finally {
      mutation.finish();
    }
  };

  const handleCreateThread = () =>
    runCreateThread({
      title: newThreadTitle,
      closeModal: true,
    });

  const handleRolloverThread = () =>
    activeThread
      ? runCreateThread({
          rolloverFromThreadId: activeThread.threadId,
          successToast: t("bots.toastThreadRolledOver"),
        })
      : Promise.resolve(false);

  const handleRenameThreadSubmit = async () => {
    const targetThread = renamingThread ?? activeThread;
    if (!hostEntry?.updateBotThread || !summary || !targetThread) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const nextTitle = renameTitleDraft.trim();
    if (!nextTitle) return;
    const mutation = beginThreadMutation();
    try {
      await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: targetThread.threadId,
        actorMemberId: effectiveActorMemberId,
        title: nextTitle,
      });
      if (!mutation.isCurrent()) {
        return;
      }
      mutation.commitLocalEpoch();
      setRenamingThread(null);
      toast.show(t("bots.toastThreadRenamed", { title: nextTitle }), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      mutation.handleError(error);
    } finally {
      mutation.finish();
    }
  };

  const handleTogglePinThread = async (thread: BotThreadSummary) => {
    if (!hostEntry?.updateBotThread || !summary) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const mutation = beginThreadMutation();
    try {
      await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: thread.threadId,
        actorMemberId: effectiveActorMemberId,
        pinned: !thread.pinnedAt,
      });
      if (!mutation.isCurrent()) {
        return;
      }
      mutation.commitLocalEpoch();
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      mutation.handleError(error);
    } finally {
      mutation.finish();
    }
  };

  const handleSetPrimaryThread = async (thread: BotThreadSummary) => {
    if (!hostEntry?.updateBotThread || !summary || !brain?.canEdit) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const mutation = beginThreadMutation();
    try {
      const nextPrimary = !thread.isPrimary;
      const res = await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: thread.threadId,
        actorMemberId: effectiveActorMemberId,
        setPrimary: nextPrimary,
      });
      if (!mutation.isCurrent()) {
        return;
      }
      if (!res?.ok || res.thread?.isPrimary !== nextPrimary) {
        toast.error(t("bots.threadSetPrimaryUnsupported"));
        return;
      }
      mutation.commitLocalEpoch();
      const nextPrimaryAgentId = nextPrimary
        ? res.thread.agentId
        : (res.activeThreads.find((item) => item.isPrimary)?.agentId ?? null);
      updateBotWorkbenchLastThread(workbenchBotKey, res.thread.threadId);
      setBrain((prev) =>
        prev
          ? {
              ...prev,
              bot: { ...prev.bot, primaryAgentId: nextPrimaryAgentId },
              threads: mergeThreadSummarySnapshot(prev.threads, res.activeThreads),
              archivedThreads: res.archivedThreads,
            }
          : prev,
      );
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              bot: { ...prev.bot, primaryAgentId: nextPrimaryAgentId },
              threads: mergeThreadSummarySnapshot(prev.threads, res.activeThreads),
              activeThreadCount: res.activeThreads.length,
            }
          : prev,
      );
      toast.show(
        nextPrimary
          ? t("bots.toastThreadPrimarySet", { title: res.thread.title })
          : t("bots.toastThreadPrimaryUnset", { title: res.thread.title }),
        {
          variant: "success",
        },
      );
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      mutation.handleError(error);
    } finally {
      mutation.finish();
    }
  };

  const handleBatchArchiveThreads = async (
    mode: { kind: "ids"; threadIds: readonly string[] } | { kind: "settled" },
  ) => {
    if (!hostEntry?.batchArchiveBotThreads || !summary) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const mutation = beginThreadMutation();
    try {
      const res = await hostEntry.batchArchiveBotThreads({
        botId: summary.bot.id,
        actorMemberId: effectiveActorMemberId,
        mode:
          mode.kind === "ids"
            ? { kind: "ids", threadIds: [...mode.threadIds] }
            : { kind: "settled" },
        reason: "user",
      });
      if (!mutation.isCurrent()) {
        return;
      }
      mutation.commitLocalEpoch();
      if (selectedThreadId && res.archivedThreadIds.includes(selectedThreadId)) {
        setSelectedThreadId("");
      }
      if (res.failed.length > 0) {
        toast.show(
          t("bots.toastThreadsBatchPartial", {
            archived: res.archivedThreadIds.length,
            failed: res.failed.length,
          }),
          { variant: "warning" },
        );
      } else {
        toast.show(t("bots.toastThreadsBatchArchived", { count: res.archivedThreadIds.length }), {
          variant: "success",
        });
      }
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      mutation.handleError(error);
    } finally {
      mutation.finish();
    }
  };

  const handleArchiveThread = async (thread: BotThreadSummary) => {
    if (!hostEntry?.updateBotThread || !summary) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const mutation = beginThreadMutation();
    try {
      await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: thread.threadId,
        actorMemberId: effectiveActorMemberId,
        archived: true,
      });
      if (!mutation.isCurrent()) {
        return;
      }
      mutation.commitLocalEpoch();
      if (selectedThreadId === thread.threadId) {
        setSelectedThreadId("");
      }
      toast.show(t("bots.toastThreadArchived", { title: thread.title }), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      mutation.handleError(error);
    } finally {
      mutation.finish();
    }
  };

  const handleRestoreThread = async (thread: BotThreadSummary) => {
    if (!hostEntry?.updateBotThread || !summary) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const mutation = beginThreadMutation();
    try {
      const res = await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: thread.threadId,
        actorMemberId: effectiveActorMemberId,
        archived: false,
      });
      if (!mutation.isCurrent()) {
        return;
      }
      const restoredThread: BotThreadSummary = {
        ...(res?.thread ?? thread),
        archivedAt: null,
        archivedReason: null,
      };
      const hasResActiveWithThread =
        Array.isArray(res?.activeThreads) &&
        res.activeThreads.some((thr) => thr.threadId === thread.threadId);
      setBrain((prev) => {
        if (!prev) return prev;
        const nextThreads = hasResActiveWithThread
          ? mergeThreadSummarySnapshot(prev.threads, res.activeThreads)
          : [restoredThread, ...prev.threads.filter((thr) => thr.threadId !== thread.threadId)];
        const nextArchived = Array.isArray(res?.archivedThreads)
          ? res.archivedThreads
          : (prev.archivedThreads ?? []).filter((thr) => thr.threadId !== thread.threadId);
        return {
          ...prev,
          threads: nextThreads,
          archivedThreads: nextArchived,
        };
      });
      setSummary((prev) => {
        if (!prev) return prev;
        const nextThreads = hasResActiveWithThread
          ? mergeThreadSummarySnapshot(prev.threads, res.activeThreads)
          : [restoredThread, ...prev.threads.filter((thr) => thr.threadId !== thread.threadId)];
        return {
          ...prev,
          threads: nextThreads,
          activeThreadCount: nextThreads.length,
        };
      });
      appliedReqThreadRef.current = requestedThreadIdRef.current;
      settledMissingReqThreadRef.current = "";
      pendingSwitchThreadIdRef.current = thread.threadId;
      updateBotWorkbenchLastThread(workbenchBotKey, thread.threadId);
      mutation.commitLocalEpoch();
      setViewingArchivedThreadId(null);
      setArchivedModalOpen(false);
      setSelectedThreadId(thread.threadId);
      toast.show(t("bots.toastThreadRestored", { title: thread.title }), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      mutation.handleError(error);
    } finally {
      mutation.finish();
    }
  };

  const handleSyncActiveThreadMode = async () => {
    if (!brain?.canEdit || !canEditRef.current) return;
    if (!hostEntry?.updateBotThread || !summary || !activeThread) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const mutation = beginThreadMutation();
    try {
      await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: activeThread.threadId,
        actorMemberId: effectiveActorMemberId,
        syncWritePolicyMode: true,
      });
      if (!mutation.isCurrent()) {
        return;
      }
      mutation.commitLocalEpoch();
      toast.show(t("bots.toastThreadModeSynced"), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      mutation.handleError(error);
    } finally {
      mutation.finish();
    }
  };

  const knowledgeOwnerTeams = useMemo(() => {
    const members = hostEntry?.latestSnapshot?.members;
    const ownerMemberId = brain?.bot?.ownerMemberId;
    if (!members || members.length === 0 || !ownerMemberId) {
      return undefined;
    }
    const ownerKey = ownerMemberId.trim().toLowerCase();
    const owner = members.find((m) => m.id.trim().toLowerCase() === ownerKey);
    return owner && owner.enabled !== false ? (owner.teams ?? []) : [];
  }, [brain?.bot?.ownerMemberId, hostEntry?.latestSnapshot?.members]);

  const handlePopOutTasksScreen = useCallback(() => {
    openHostBotTasks({
      hostId: targetHostId || resolvedHostId,
      botId,
      ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
    });
  }, [botId, effectiveActorMemberId, resolvedHostId, targetHostId]);

  const handleOpenEvolutionCenter = useCallback(() => {
    openHostBotLearning({
      hostId: targetHostId || resolvedHostId,
      botId,
      ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
    });
  }, [botId, effectiveActorMemberId, resolvedHostId, targetHostId]);

  if (loading) {
    return (
      <View style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (!summary || !brain || !hostEntry) {
    if (!hostEntry) {
      const isHostConnecting = Boolean(
        targetHostSummary &&
        (targetHostSummary.status === "connecting" || targetHostSummary.status === "idle"),
      );
      if (isHostConnecting) {
        return (
          <View
            testID="bot-workbench-host-connecting"
            style={[styles.emptyScreen, { backgroundColor: theme.colors.surface0 }]}
          >
            <Loading />
            <Text
              style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" }}
            >
              {t("bots.workbenchHostConnecting", { host: hostDisplayName })}
            </Text>
          </View>
        );
      }
      if (targetHostId) {
        return (
          <View
            testID="bot-workbench-host-offline"
            style={[styles.emptyScreen, { backgroundColor: theme.colors.surface0 }]}
          >
            <Icon name="AlertTriangle" size={28} color={theme.colors.statusWarning} />
            <Text
              style={{ color: theme.colors.foregroundMuted, fontSize: 14, textAlign: "center" }}
            >
              {t("bots.workbenchHostOffline", { host: hostDisplayName })}
            </Text>
          </View>
        );
      }
    }
    const enabledMembers = (hostEntry?.latestSnapshot?.members ?? []).filter((m) => m.enabled);
    if (loadError === "permission_denied") {
      return (
        <View style={[styles.emptyScreen, { backgroundColor: theme.colors.surface0 }]}>
          <Icon name="Lock" size={28} color={theme.colors.statusWarning} />
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 15,
              fontWeight: "600",
              textAlign: "center",
            }}
          >
            {t("bots.permissionDeniedTitle")}
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12,
              textAlign: "center",
              maxWidth: 360,
            }}
          >
            {t("bots.permissionDeniedBody")}
          </Text>
          {enabledMembers.length > 0 ? (
            <View style={styles.identityPickerBlock}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.selectIdentityToView")}
              </Text>
              <View style={styles.identityPickerRow}>
                {enabledMembers.map((member) => (
                  <Pressable
                    key={member.id}
                    accessibilityRole="button"
                    onPress={() => setDefaultMemberId(member.id)}
                    style={[
                      styles.identityChip,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.accent,
                      },
                    ]}
                  >
                    <Text
                      style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}
                    >
                      {member.name} (@{member.id})
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      );
    }
    let notFoundHeader: React.ReactNode = null;
    if (layout.compact) {
      if (navHistory.canGoBack || navHistory.canGoForward) {
        notFoundHeader = (
          <View
            testID="bot-workbench-compact-control-bar"
            style={[
              styles.compactControlBar,
              { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
            ]}
          >
            <NavHistoryControls
              canGoBack={navHistory.canGoBack}
              canGoForward={navHistory.canGoForward}
              backEntry={navHistory.peekBack}
              forwardEntry={navHistory.peekForward}
              isEntryAvailable={isNavEntryAvailable}
              theme={theme}
              compact
              useBracketShortcuts
              testIDPrefix="bot-workbench-compact-nav"
              onBack={handleNavBack}
              onForward={handleNavForward}
            />
          </View>
        );
      }
    } else {
      notFoundHeader = (
        <View
          testID="bot-workbench-not-found-header"
          style={[
            styles.headerBar,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <NavHistoryControls
            canGoBack={navHistory.canGoBack}
            canGoForward={navHistory.canGoForward}
            backEntry={navHistory.peekBack}
            forwardEntry={navHistory.peekForward}
            entries={navHistory.snapshot.entries}
            currentIndex={navHistory.snapshot.index}
            currentHostId={targetHostId}
            currentHostLabel={hostDisplayName}
            currentBotId={botId}
            isEntryAvailable={isNavEntryAvailable}
            theme={theme}
            compact={false}
            showSourcePill={false}
            showHistoryMenu
            useBracketShortcuts
            testIDPrefix="bot-workbench-nav"
            onBack={handleNavBack}
            onForward={handleNavForward}
            onGoTo={handleNavGoTo}
          />
        </View>
      );
    }
    return (
      <View style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}>
        {notFoundHeader}
        <View style={[styles.emptyScreen, { backgroundColor: theme.colors.surface0 }]}>
          <Icon name="Bot" size={28} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
            {t("bots.workbenchNotFound")}
          </Text>
        </View>
      </View>
    );
  }

  const bot = brain.bot;
  const webNoOutlineStyle: ViewStyle | undefined =
    Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
  const canEditTasks = Boolean(effectiveActorMemberId && (brain.canEdit || bot.scope === "team"));
  const liveActiveTaskCount = liveActiveTaskCountByBot[botCountKey] ?? null;
  const displayActiveTaskCount = liveActiveTaskCount ?? summary.activeTaskCount ?? 0;
  const driftAlertTaskCount = summary.driftAlertTaskCount ?? 0;
  const waitingPermissionTaskCount = summary.waitingPermissionTaskCount ?? 0;
  const urgentTaskAlertCount = driftAlertTaskCount + waitingPermissionTaskCount;
  const evolutionProposals = brain.evolutionProposals ?? [];
  const pendingSetupCount = evolutionProposals.filter(
    (p) =>
      p.status === "pending" &&
      (p.target === "soul" || p.target === "agents" || p.target === "user_override"),
  ).length;
  const pendingKnowledgeCount = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "knowledge",
  ).length;
  const pendingSkillCount = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "private_skill",
  ).length;
  const pendingEvolutionTotal = evolutionProposals.filter((p) => p.status === "pending").length;
  const hideChromeForKeyboard = Boolean(
    !settingsOpen && keyboardVisible && layout.compact && mobileTab === "chat",
  );
  let statusLabel = t("bots.statusIdle");
  if (summary.status === "waiting_permission") {
    statusLabel = t("bots.statusWaitingPermission");
  } else if (summary.status === "needs_input") {
    statusLabel = t("bots.statusNeedsInput");
  } else if (summary.status === "error") {
    statusLabel = t("bots.statusError");
  } else if (summary.status === "running") {
    statusLabel =
      (summary.delegatedRunningCount ?? 0) > 0
        ? t("bots.statusDelegated")
        : t("bots.statusRunning");
  } else if ((summary.blockedByCalleeCount ?? 0) > 0) {
    statusLabel = t("bots.statusBlockedByCallee");
  } else if (summary.status === "delegation_waiting") {
    statusLabel = t("bots.statusDelegationWaiting");
  } else if (summary.status === "unread") {
    statusLabel =
      summary.unreadCount > 1
        ? t("bots.statusUnreadCount", { count: summary.unreadCount })
        : t("bots.statusUnread");
  } else if (summary.status === "paused") {
    statusLabel = t("bots.statusPaused");
  }
  let scopeLabel = t("bots.scopePersonal");
  if (bot.scope === "team") {
    scopeLabel = bot.teamSlug ? `${t("bots.scopeTeam")}: @${bot.teamSlug}` : t("bots.scopeTeam");
  }
  const splitConfiguredModel = splitBotProviderSpec(bot.provider, bot.model);
  const modelSummaryText = formatBotModelSummary({
    provider: splitConfiguredModel.provider ?? null,
    model: splitConfiguredModel.model ?? null,
    thinkingOptionId: bot.thinkingOptionId,
    catalog: hostProviders,
    defaultLabel: t("bots.workbenchModelDefault"),
  });
  const modelBadgeText = t("bots.workbenchModelBadgeLabel", { model: modelSummaryText });
  const activeThreadModelDrift =
    !viewingArchivedThread && activeThread
      ? detectBotThreadModelDrift({
          configuredProvider: bot.provider,
          configuredModel: bot.model,
          configuredThinkingOptionId: bot.thinkingOptionId,
          liveProvider: activeThread.liveProvider,
          liveModel: activeThread.liveModel,
          liveThinkingOptionId: activeThread.liveThinkingOptionId,
          catalog: hostProviders,
          defaultLabel: t("bots.workbenchModelDefault"),
        })
      : { drifted: false, configuredSummary: null, liveSummary: null };
  const activeThreadModeDrift =
    !viewingArchivedThread && activeThread
      ? detectBotThreadModeDrift({
          writePolicy: bot.guardrails.writePolicy,
          liveModeId: activeThread.liveModeId,
          availableModeIds: activeThread.liveAvailableModeIds,
        })
      : { drifted: false, direction: null, liveModeId: null };
  const hasModelDrift = Boolean(
    !viewingArchivedThread &&
    activeThread &&
    activeThreadModelDrift.drifted &&
    activeThreadModelDrift.liveSummary &&
    activeThreadModelDrift.configuredSummary,
  );
  const modelDriftDismissKey =
    activeThread && activeThreadModelDrift.configuredSummary
      ? `${activeThread.threadId}::${activeThreadModelDrift.configuredSummary}`
      : "";
  const hasUndismissedModelDrift = Boolean(
    hasModelDrift && (!modelDriftDismissKey || !dismissedModelDriftKeys[modelDriftDismissKey]),
  );
  const hasStricterModeDrift = Boolean(
    !viewingArchivedThread &&
    activeThreadModeDrift.drifted &&
    activeThreadModeDrift.direction === "stricter" &&
    activeThreadModeDrift.liveModeId,
  );
  const guardrail = brain.guardrailStatus ?? null;
  const isBotHidden = !isBotFrontstageVisible({ bot });
  let compactContextRibbonKind: CompactContextRibbonKind = null;
  if (viewingArchivedThread) {
    compactContextRibbonKind = "archived";
  } else if (guardrail?.pausedByGuardrail) {
    compactContextRibbonKind = "paused_guardrail";
  } else if (isBotHidden) {
    compactContextRibbonKind = "hidden";
  } else if (activeThread?.taskSummary?.readyToArchive === true) {
    compactContextRibbonKind = "ready_to_archive";
  } else if (activeThread?.taskSummary && activeThread.taskSummary.totalCount > 0) {
    compactContextRibbonKind = "linked_tasks";
  } else if (hasUndismissedModelDrift) {
    compactContextRibbonKind = "model_drift";
  }
  const showCompactMoreDriftDot = Boolean(
    layout.compact &&
    ((Boolean(brain?.canEdit) && hasStricterModeDrift) ||
      (hasUndismissedModelDrift && compactContextRibbonKind !== "model_drift")),
  );
  let compactAvatarStatusColor = theme.colors.foregroundMuted;
  if (summary.status === "running") {
    compactAvatarStatusColor = theme.colors.accent;
  } else if (summary.status === "error") {
    compactAvatarStatusColor = theme.colors.statusDanger;
  } else if (
    summary.status === "waiting_permission" ||
    summary.status === "needs_input" ||
    summary.status === "paused" ||
    (summary.blockedByCalleeCount ?? 0) > 0
  ) {
    compactAvatarStatusColor = theme.colors.statusWarning;
  } else if (summary.status === "delegation_waiting") {
    compactAvatarStatusColor = theme.colors.foregroundMuted;
  } else if (summary.status === "unread") {
    compactAvatarStatusColor = theme.colors.statusDanger;
  }
  let activePolicyLabel = t("bots.writePolicyAuto");
  if (bot.guardrails.writePolicy === "confirm") {
    activePolicyLabel = t("bots.writePolicyConfirm");
  } else if (bot.guardrails.writePolicy === "safe-auto") {
    activePolicyLabel = t("bots.writePolicySafeAuto");
  }
  const budgetRatio =
    guardrail && guardrail.dailyBudgetUsd > 0
      ? guardrail.dailySpentUsd / guardrail.dailyBudgetUsd
      : 0;
  let budgetColor = theme.colors.foregroundMuted;
  if (guardrail?.pausedByGuardrail || budgetRatio >= 1) {
    budgetColor = theme.colors.statusDanger;
  } else if (budgetRatio >= 0.75) {
    budgetColor = theme.colors.statusWarning;
  }
  const openTriggersInspector = () => {
    openSettingsSection("runtime");
  };

  const handleUnhideBot = async () => {
    if (unhiding || !hostEntry?.updateBot || !summary || !brain?.canEdit) {
      return;
    }
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const capturedTargetKey = targetKey;
    setUnhiding(true);
    try {
      const res = await hostEntry.updateBot({
        botId: summary.bot.id,
        actorMemberId: effectiveActorMemberId,
        hidden: false,
      });
      if (!mountedRef.current || activeTargetKeyRef.current !== capturedTargetKey) {
        return;
      }
      summaryEpochRef.current += 1;
      loadSeqRef.current += 1;
      const key = botCountKeyRef.current;
      const prevCount = lastSummaryActiveCountByBotRef.current[key];
      const nextCount = res.summary.activeTaskCount ?? 0;
      lastSummaryActiveCountByBotRef.current[key] = nextCount;
      if (!tasksPanelMountedRef.current && nextCount !== prevCount) {
        clearCachedLiveCountForBot(key);
      }
      setSummary(res.summary);
      setBrain((prev) => (prev ? { ...prev, bot: res.summary.bot } : prev));
      emitTeamBotsChanged();
      toast.show(t("bots.toastUpdated", { name: res.summary.bot.name }), { variant: "success" });
    } catch (error) {
      if (mountedRef.current && activeTargetKeyRef.current === capturedTargetKey) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (mountedRef.current && activeTargetKeyRef.current === capturedTargetKey) {
        setUnhiding(false);
      }
    }
  };

  const renderContextStatusStrip = (compactMode: boolean) => {
    if (viewingArchivedThread || !activeThread?.taskSummary) {
      return null;
    }
    const ts = activeThread.taskSummary;
    const hasLinkedTasks = ts.totalCount > 0;
    const hasReadyToArchive = Boolean(ts.readyToArchive);
    if (!hasLinkedTasks && !hasReadyToArchive) {
      return null;
    }
    const showLinked = compactMode ? hasLinkedTasks && !hasReadyToArchive : hasLinkedTasks;
    const showArchive = hasReadyToArchive;
    const isDual = showLinked && showArchive;
    const useConciseArchiveCopy = compactMode || isDual;

    let archiveSection: React.ReactNode = null;
    if (showArchive) {
      let remaining = t("bots.threadCountdownSoon");
      if (!ts.autoArchivePausedReason && ts.cooldownHours > 0 && ts.autoArchiveAt) {
        const targetMs = Date.parse(ts.autoArchiveAt);
        const diffMins = Number.isFinite(targetMs)
          ? Math.max(0, Math.floor((targetMs - countdownNowMs) / 60_000))
          : 0;
        if (diffMins >= 60) {
          remaining = t("bots.threadCountdownHoursMinutes", {
            hours: Math.floor(diffMins / 60),
            minutes: diffMins % 60,
          });
        } else if (diffMins >= 1) {
          remaining = t("bots.threadCountdownMinutes", { minutes: diffMins });
        }
      }
      let bannerText = useConciseArchiveCopy
        ? t("bots.threadReadyCompactManual")
        : t("bots.threadReadyBannerManual");
      if (ts.autoArchivePausedReason) {
        const reason = t(getAutoArchivePauseReasonLabelKey(ts.autoArchivePausedReason));
        bannerText = useConciseArchiveCopy
          ? t("bots.threadReadyCompactPaused", { reason })
          : t("bots.threadReadyBannerPaused", { reason });
      } else if (ts.cooldownHours > 0 && ts.autoArchiveAt) {
        bannerText = useConciseArchiveCopy
          ? t("bots.threadReadyCompactCountdown", { remaining })
          : t("bots.threadReadyBannerCountdown", { remaining });
      }

      let archiveSectionStyle: ViewStyle = styles.archiveSectionSolo;
      if (compactMode) archiveSectionStyle = styles.compactArchiveSection;
      else if (isDual) archiveSectionStyle = styles.archiveSectionDual;

      archiveSection = (
        <View testID="bot-workbench-ready-to-archive-banner" style={archiveSectionStyle}>
          <View style={isDual ? styles.archiveTextRowDual : styles.archiveTextRowSolo}>
            <Icon name="Clock" size={12} color={theme.colors.statusWarning} />
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foreground,
                fontSize: 11,
                flex: isDual ? undefined : 1,
                minWidth: 0,
              }}
            >
              {bannerText}
            </Text>
          </View>
          <View style={styles.readyBannerActions}>
            <Pressable
              testID="bot-workbench-archive-now-btn"
              accessibilityRole="button"
              disabled={threadBusy}
              hitSlop={4}
              onPress={() => void handleArchiveThread(activeThread)}
              style={[
                compactMode ? styles.compactRibbonBtn : styles.statusStripActionBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.statusWarning,
                  opacity: threadBusy ? 0.5 : 1,
                },
              ]}
            >
              {compactMode ? null : (
                <Icon name="Archive" size={11} color={theme.colors.statusWarning} />
              )}
              <Text
                numberOfLines={1}
                style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" }}
              >
                {compactMode
                  ? t("bots.threadArchiveCompactAction")
                  : t("bots.threadArchiveNowAction")}
              </Text>
            </Pressable>
            <Pressable
              testID="bot-workbench-pin-keep-btn"
              accessibilityRole="button"
              disabled={threadBusy}
              hitSlop={4}
              onPress={() => void handleTogglePinThread(activeThread)}
              style={[
                compactMode ? styles.compactRibbonBtn : styles.statusStripActionBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: threadBusy ? 0.5 : 1,
                },
              ]}
            >
              {compactMode ? null : <Icon name="Pin" size={11} color={theme.colors.foreground} />}
              <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 11 }}>
                {compactMode ? t("bots.threadKeepCompactAction") : t("bots.threadPinToKeepAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      );
    }

    let linkedSection: React.ReactNode = null;
    if (showLinked) {
      linkedSection = (
        <View testID="bot-workbench-linked-tasks-strip" style={styles.linkedTasksSection}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.linkedTasksScroll}
            contentContainerStyle={styles.linkedTasksStripContent}
          >
            {compactMode ? (
              <Icon name="List" size={12} color={theme.colors.foregroundMuted} />
            ) : (
              <Text
                style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foregroundMuted }}
              >
                {t("bots.threadLinkedTasksLabel")}
              </Text>
            )}
            {ts.directTasks.slice(0, 4).map((item) => {
              const dotColor = getBotTaskStatusTone(item.status, theme);
              return (
                <Pressable
                  key={item.taskId}
                  testID={`bot-workbench-linked-task-${item.taskId}`}
                  accessibilityRole="button"
                  hitSlop={4}
                  onPress={() => {
                    setFocusedTaskId(item.taskId);
                    openTasksPane();
                  }}
                  style={[
                    styles.linkedTaskChip,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <View style={[styles.linkedTaskDot, { backgroundColor: dotColor }]} />
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 11, color: theme.colors.foreground, maxWidth: 140 }}
                  >
                    {item.title}
                  </Text>
                </Pressable>
              );
            })}
            {ts.activeCount > 0 &&
            ts.directTasks.every(
              (item) => item.status === "done" || item.status === "cancelled",
            ) ? (
              <View
                testID="bot-workbench-subtasks-active-pill"
                style={[
                  styles.linkedTaskChip,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {t("bots.threadSubtasksActivePill")}
                </Text>
              </View>
            ) : null}
          </ScrollView>
          {ts.directTasks.length > 4 ? (
            <Pressable
              testID="bot-workbench-linked-tasks-overflow"
              accessibilityRole="button"
              hitSlop={4}
              onPress={() => {
                openTasksPane();
              }}
              style={[
                styles.linkedTaskChip,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {`+${ts.directTasks.length - 4}`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      );
    }

    return (
      <View
        testID="bot-workbench-status-strip"
        style={[
          compactMode ? styles.compactContextStatusStrip : styles.contextStatusStrip,
          { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
        ]}
      >
        {linkedSection}
        {isDual ? (
          <View style={[styles.statusStripDivider, { backgroundColor: theme.colors.border }]} />
        ) : null}
        {archiveSection}
      </View>
    );
  };

  const renderCompactContextRibbon = () => {
    if (!layout.compact || hideChromeForKeyboard || compactContextRibbonKind === null) {
      return null;
    }
    if (compactContextRibbonKind === "archived" && viewingArchivedThread) {
      let reasonBadge = "";
      if (viewingArchivedThread.archivedReason === "paseo_archived") {
        reasonBadge = ` · ${t("bots.threadPaseoArchivedBadge")}`;
      } else if (viewingArchivedThread.archivedReason === "tasks_completed") {
        reasonBadge = ` · ${t("bots.threadTasksCompletedBadge")}`;
      } else if (viewingArchivedThread.archivedReason === "auto_stale") {
        reasonBadge = ` · ${t("bots.threadAutoStaleBadge")}`;
      }
      return (
        <View
          testID="bot-workbench-compact-context-ribbon"
          style={[
            styles.compactRibbonRow,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <Icon name="Archive" size={12} color={theme.colors.statusWarning} />
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foreground, fontSize: 11, flex: 1, minWidth: 0 }}
          >
            {`${t("bots.threadArchivedBanner", { title: viewingArchivedThread.title })}${reasonBadge}`}
          </Text>
          {viewingArchivedThread.archivedReason !== "paseo_archived" ? (
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy}
              hitSlop={4}
              onPress={() => void handleRestoreThread(viewingArchivedThread)}
              style={[
                styles.compactRibbonBtn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Text numberOfLines={1} style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                {t("bots.restoreThreadAction")}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            hitSlop={4}
            onPress={() => setViewingArchivedThreadId(null)}
            style={[
              styles.compactRibbonBtn,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 11 }}>
              {t("bots.backToActiveCompactAction")}
            </Text>
          </Pressable>
        </View>
      );
    }
    if (compactContextRibbonKind === "paused_guardrail") {
      return (
        <View
          testID="bot-workbench-compact-context-ribbon"
          style={[
            styles.compactRibbonRow,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <Icon name="ShieldAlert" size={12} color={theme.colors.statusDanger} />
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.statusDanger, fontSize: 11, flex: 1, minWidth: 0 }}
          >
            {t("bots.pausedAutoOnlyCompactBanner")}
          </Text>
          <Pressable
            accessibilityRole="button"
            hitSlop={4}
            onPress={openTriggersInspector}
            style={[
              styles.compactRibbonBtn,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 11 }}>
              {t("bots.tabRuntime")}
            </Text>
          </Pressable>
        </View>
      );
    }
    if (compactContextRibbonKind === "hidden") {
      return (
        <View
          testID="bot-workbench-compact-context-ribbon"
          style={[
            styles.compactRibbonRow,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <View testID="bot-workbench-hidden-banner" style={styles.compactRibbonInnerRow}>
            <Icon name="Layers" size={12} color={theme.colors.foregroundMuted} />
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1, minWidth: 0 }}
            >
              {t("bots.workbenchHiddenCompactBanner")}
            </Text>
            {brain.canEdit && hostEntry?.updateBot ? (
              <Pressable
                testID="bot-workbench-unhide-btn"
                accessibilityRole="button"
                disabled={unhiding}
                hitSlop={4}
                onPress={() => void handleUnhideBot()}
                style={[
                  styles.compactRibbonBtn,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    opacity: unhiding ? 0.5 : 1,
                  },
                ]}
              >
                <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 11 }}>
                  {t("bots.workbenchUnhideCompactAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      );
    }
    if (
      compactContextRibbonKind === "ready_to_archive" ||
      compactContextRibbonKind === "linked_tasks"
    ) {
      return (
        <View testID="bot-workbench-compact-context-ribbon">{renderContextStatusStrip(true)}</View>
      );
    }
    if (compactContextRibbonKind === "model_drift") {
      return (
        <View
          testID="bot-workbench-compact-context-ribbon"
          style={[
            styles.compactRibbonRow,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <View testID="bot-workbench-model-drift-ribbon" style={styles.compactRibbonInnerRow}>
            <Icon name="Cpu" size={12} color={theme.colors.statusWarning} />
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1, minWidth: 0 }}
            >
              {t("bots.threadModelDriftCompactBanner", {
                live: activeThreadModelDrift.liveSummary!,
                configured: activeThreadModelDrift.configuredSummary!,
              })}
            </Text>
            <Pressable
              testID="bot-workbench-model-drift-switch-btn"
              accessibilityRole="button"
              disabled={threadBusy}
              hitSlop={4}
              onPress={() => void handleRolloverThread()}
              style={[
                styles.compactRibbonBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: threadBusy ? 0.5 : 1,
                },
              ]}
            >
              <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 11 }}>
                {t("bots.threadModelDriftSwitchCompact")}
              </Text>
            </Pressable>
            <Pressable
              testID="bot-workbench-model-drift-dismiss-btn"
              accessibilityRole="button"
              accessibilityLabel={t("bots.dismissAction")}
              hitSlop={4}
              onPress={() => {
                if (!modelDriftDismissKey) return;
                setDismissedModelDriftKeys((prev) => ({
                  ...prev,
                  [modelDriftDismissKey]: true,
                }));
              }}
              style={styles.compactRibbonDismissBtn}
            >
              <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
      );
    }
    return null;
  };

  const renderChatPane = () => (
    <View style={styles.chatPane}>
      {layout.compact ? (
        renderCompactContextRibbon()
      ) : (
        <>
          {!isBotFrontstageVisible({ bot }) ? (
            <View
              testID="bot-workbench-hidden-banner"
              style={[
                styles.archivedBanner,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              <Icon name="Layers" size={12} color={theme.colors.foregroundMuted} />
              <Text
                numberOfLines={2}
                style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }}
              >
                {t("bots.workbenchHiddenBanner")}
              </Text>
              {brain.canEdit && hostEntry?.updateBot ? (
                <Pressable
                  testID="bot-workbench-unhide-btn"
                  accessibilityRole="button"
                  disabled={unhiding}
                  onPress={() => void handleUnhideBot()}
                  style={[
                    styles.smallPillBtn,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                      opacity: unhiding ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                    {t("bots.workbenchUnhideAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {viewingArchivedThread ? (
            <View
              style={[
                styles.archivedBanner,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              <Icon name="Archive" size={12} color={theme.colors.statusWarning} />
              <Text
                numberOfLines={1}
                style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}
              >
                {(() => {
                  let reasonBadge = "";
                  if (viewingArchivedThread.archivedReason === "paseo_archived") {
                    reasonBadge = ` · ${t("bots.threadPaseoArchivedBadge")}`;
                  } else if (viewingArchivedThread.archivedReason === "tasks_completed") {
                    reasonBadge = ` · ${t("bots.threadTasksCompletedBadge")}`;
                  } else if (viewingArchivedThread.archivedReason === "auto_stale") {
                    reasonBadge = ` · ${t("bots.threadAutoStaleBadge")}`;
                  }
                  return `${t("bots.threadArchivedBanner", { title: viewingArchivedThread.title })}${reasonBadge}`;
                })()}
              </Text>
              {viewingArchivedThread.archivedReason !== "paseo_archived" ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => void handleRestoreThread(viewingArchivedThread)}
                  style={[
                    styles.smallPillBtn,
                    { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                  ]}
                >
                  <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                    {t("bots.restoreThreadAction")}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  if (activeThread?.threadId) {
                    recordThreadTransition(activeThread.threadId, {
                      title: activeThread.title,
                      archived: false,
                    });
                  }
                  setViewingArchivedThreadId(null);
                }}
                style={[
                  styles.smallPillBtn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                  {t("bots.backToActiveAction")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {!viewingArchivedThread && guardrail?.pausedByGuardrail ? (
            <View
              style={[
                styles.archivedBanner,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              <Icon name="ShieldAlert" size={12} color={theme.colors.statusDanger} />
              <Text
                numberOfLines={2}
                style={{ color: theme.colors.statusDanger, fontSize: 11, flex: 1 }}
              >
                {t("bots.pausedAutoOnlyBanner")}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={openTriggersInspector}
                style={[
                  styles.smallPillBtn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                  {t("bots.openTriggersAction")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {hasModelDrift ? (
            <View
              style={[
                styles.archivedBanner,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              <Icon name="Cpu" size={12} color={theme.colors.statusWarning} />
              <Text
                numberOfLines={3}
                style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}
              >
                {t("bots.threadModelDriftBanner", {
                  live: activeThreadModelDrift.liveSummary!,
                  configured: activeThreadModelDrift.configuredSummary!,
                })}
              </Text>
              <Pressable
                accessibilityRole="button"
                disabled={threadBusy}
                hitSlop={4}
                onPress={() => void handleRolloverThread()}
                style={[
                  styles.smallPillBtn,
                  styles.compactPillBtn,
                  {
                    backgroundColor: theme.colors.accent,
                    borderColor: theme.colors.accent,
                    opacity: threadBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                  {t("bots.threadModelDriftApply")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {hasStricterModeDrift ? (
            <View
              style={[
                styles.archivedBanner,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              <Icon name="ShieldAlert" size={12} color={theme.colors.statusWarning} />
              <Text
                numberOfLines={3}
                style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}
              >
                {t("bots.threadModeDriftBanner", {
                  live: activeThreadModeDrift.liveModeId!,
                  policy: activePolicyLabel,
                })}
              </Text>
              {brain.canEdit ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  hitSlop={4}
                  onPress={() => void handleSyncActiveThreadMode()}
                  style={[
                    styles.smallPillBtn,
                    styles.compactPillBtn,
                    {
                      backgroundColor: theme.colors.accent,
                      borderColor: theme.colors.accent,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                    {t("bots.threadModeDriftSync")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {!viewingArchivedThread && bot.scope === "team" ? (
            <View
              style={[
                styles.teamBanner,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              <Icon name="Users" size={12} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }}>
                {t("bots.teamAttributionHint", { id: effectiveActorMemberId ?? bot.ownerMemberId })}
              </Text>
            </View>
          ) : null}

          {renderContextStatusStrip(false)}
        </>
      )}

      <View style={[styles.chatBody, { backgroundColor: theme.colors.surface0 }]}>
        {(() => {
          if (isAwaitingTargetThread) {
            return (
              <View
                testID="bot-workbench-switching-thread"
                style={styles.chatFallback}
                accessibilityLabel={t("bots.switchingThreadTitle")}
              >
                <Loading />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                  {t("bots.switchingThreadTitle")}
                </Text>
              </View>
            );
          }
          if (OptionalAgentChat && displayedThread?.agentId) {
            return (
              <OptionalAgentChat
                key={displayedThread.agentId}
                agentId={displayedThread.agentId}
                composer={
                  bot.scope === "team" || Boolean(viewingArchivedThread) ? false : undefined
                }
              />
            );
          }
          return (
            <View style={styles.chatFallback}>
              <Icon name="MessageSquare" size={24} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {displayedThread
                  ? t("bots.chatFallbackTitle", { agentId: displayedThread.agentId })
                  : bot.name}
              </Text>
              {bot.description ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {bot.description}
                </Text>
              ) : null}
              {displayedThread?.agentId && navigation?.openAgent ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    openAgentWithHistory(navigation, {
                      agentId: displayedThread.agentId,
                      serverId: targetHostId,
                      label: displayedThread.title || bot.name,
                    })
                  }
                  style={[
                    styles.secondaryBtn,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    {t("bots.openNativeAgentAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          );
        })()}
      </View>

      {!isAwaitingTargetThread && !viewingArchivedThread ? (
        <BotWorkbenchQuickActions
          theme={theme}
          bot={bot}
          hostId={targetHostId}
          hostEntry={hostEntry}
          actorMemberId={effectiveActorMemberId}
          skills={brain.skills}
          sending={sending}
          compact={layout.compact}
          onPrefillDraft={handleQuickPrefillDraft}
          onConfirmSend={(text) => sendMessageText(text, { clearDraft: false })}
          onSwitchBot={handleQuickSwitchBot}
          onManageQuickActions={brain.canEdit ? handleOpenQuickActionsSettings : undefined}
        />
      ) : null}

      {!isAwaitingTargetThread &&
      !viewingArchivedThread &&
      (!OptionalAgentChat || !displayedThread?.agentId || bot.scope === "team") ? (
        <View
          style={[
            styles.composerBar,
            { backgroundColor: theme.colors.surface1, borderTopColor: theme.colors.border },
          ]}
        >
          <TextInput
            ref={composerInputRef as never}
            value={draftMessage}
            onChangeText={handleDraftChange}
            placeholder={t("bots.composerPlaceholder", { name: bot.name })}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.composerInput,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <Pressable
            accessibilityRole="button"
            disabled={sending || !draftMessage.trim()}
            onPress={() => void handleSendMessage()}
            style={[
              styles.sendBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: sending || !draftMessage.trim() ? 0.5 : 1,
              },
            ]}
          >
            <Text style={{ color: accentFg, fontSize: 12, fontWeight: "600" }}>
              {t("bots.sendAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  const modelBadgeNode = brain.canEdit ? (
    <Pressable
      testID="bot-workbench-model-pill"
      accessibilityRole="button"
      accessibilityLabel={modelBadgeText}
      hitSlop={6}
      onPress={() => openSettingsSection("general")}
      style={[
        styles.modelBadgeRow,
        webNoOutlineStyle,
        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
      ]}
    >
      <Icon name="Cpu" size={10} color={theme.colors.accent} />
      <Text
        numberOfLines={1}
        style={[styles.modelBadgeText, { color: theme.colors.foregroundMuted }]}
      >
        {modelSummaryText}
      </Text>
    </Pressable>
  ) : (
    <View
      testID="bot-workbench-model-pill"
      accessibilityLabel={modelBadgeText}
      style={[
        styles.modelBadgeRow,
        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
      ]}
    >
      <Icon name="Cpu" size={10} color={theme.colors.foregroundMuted} />
      <Text
        numberOfLines={1}
        style={[styles.modelBadgeText, { color: theme.colors.foregroundMuted }]}
      >
        {modelSummaryText}
      </Text>
    </View>
  );

  const renderHeaderIdentity = (compactMode: boolean, singleLine = false) => (
    <View style={compactMode ? styles.headerLeftCompact : styles.headerLeft}>
      <BotAvatar
        avatar={bot.avatar}
        avatarDataUri={summary.avatarDataUri}
        size={28}
        status={summary.status}
        scope={bot.scope}
        hostId={targetHostId}
        showBadges={false}
        theme={theme}
      />
      {singleLine && !compactMode ? (
        <View testID="bot-workbench-header-identity" style={styles.headerMetaSingleLine}>
          <Text
            numberOfLines={1}
            style={[styles.headerNameSingleLine, { color: theme.colors.foreground }]}
          >
            {bot.name}
          </Text>
          <Text
            numberOfLines={1}
            style={[styles.headerSubSingleLine, { color: theme.colors.foregroundMuted }]}
          >
            · {scopeLabel} · {hostDisplayName} · {statusLabel}
          </Text>
          {modelBadgeNode}
        </View>
      ) : (
        <View
          testID="bot-workbench-header-identity"
          style={compactMode ? styles.headerMetaCompact : styles.headerMeta}
        >
          <View style={styles.headerNameRow}>
            <Text numberOfLines={1} style={[styles.headerName, { color: theme.colors.foreground }]}>
              {bot.name}
            </Text>
            {modelBadgeNode}
          </View>
          <Text
            numberOfLines={1}
            style={[styles.headerSub, { color: theme.colors.foregroundMuted }]}
          >
            {scopeLabel} · {hostDisplayName} · {statusLabel}
          </Text>
        </View>
      )}
    </View>
  );

  const activeThreadLabel = displayedThread?.title ?? bot.name;
  const activeThreadDotColor = displayedThread
    ? resolveThreadStatusColor(displayedThread.liveStatus, displayedThread.unread, theme)
    : null;
  const otherThreadAttention = threads.some(
    (thr) =>
      thr.threadId !== activeThread?.threadId &&
      (thr.liveStatus === "waiting_permission" ||
        thr.liveStatus === "needs_input" ||
        thr.liveStatus === "error" ||
        thr.liveStatus === "unread" ||
        (thr.unread === true && thr.liveStatus !== "delegation_waiting") ||
        (thr.pendingPermissions ?? 0) > 0),
  );

  const renderThreadPickerTrigger = (compactMode: boolean) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("bots.threadPickerTriggerA11y", { title: activeThreadLabel })}
      hitSlop={compactMode ? 4 : undefined}
      onPress={() => setThreadPickerOpen(true)}
      style={[
        styles.threadPickerBtn,
        webNoOutlineStyle,
        compactMode ? styles.threadPickerBtnCompact : undefined,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: otherThreadAttention ? theme.colors.statusWarning : theme.colors.border,
        },
      ]}
    >
      {activeThreadDotColor ? (
        <View style={[styles.threadStatusDot, { backgroundColor: activeThreadDotColor }]} />
      ) : null}
      {displayedThread?.pinnedAt && !viewingArchivedThread ? (
        <Icon name="Pin" size={11} color={theme.colors.accent} />
      ) : null}
      <Text
        numberOfLines={1}
        style={{
          fontSize: compactMode ? 12 : 12,
          fontWeight: "500",
          flexShrink: 1,
          color: theme.colors.foreground,
        }}
      >
        {activeThreadLabel}
      </Text>
      {threads.length > 0 ? (
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
          ({threads.length})
        </Text>
      ) : null}
      {otherThreadAttention ? (
        <View style={[styles.threadStatusDot, { backgroundColor: theme.colors.statusWarning }]} />
      ) : null}
      <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
    </Pressable>
  );

  const budgetPillNode =
    guardrail && guardrail.dailyBudgetUsd > 0 ? (
      <Pressable
        key="budget"
        testID="bot-workbench-budget-pill"
        accessibilityRole="button"
        hitSlop={4}
        onPress={() => openSettingsSection("runtime")}
        style={[
          styles.headerBtn,
          webNoOutlineStyle,
          layout.compact ? styles.headerBtnCompact : undefined,
          { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
        ]}
      >
        <Text style={{ color: budgetColor, fontSize: 11, fontWeight: "600" }}>
          {t("bots.budgetPillLabel", {
            spent: guardrail.dailySpentUsd.toFixed(2),
            budget: guardrail.dailyBudgetUsd.toFixed(2),
          })}
        </Text>
      </Pressable>
    ) : (
      <Pressable
        key="budget"
        testID="bot-workbench-budget-pill"
        accessibilityRole="button"
        accessibilityLabel={t("bots.openTriggersAction")}
        hitSlop={4}
        onPress={() => openSettingsSection("runtime")}
        style={[
          styles.headerBtn,
          webNoOutlineStyle,
          layout.compact ? styles.headerBtnCompact : undefined,
          { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
        ]}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.tabRuntime")}
        </Text>
      </Pressable>
    );

  const settingsBtnNode = (
    <Pressable
      key="settings"
      testID="bot-workbench-settings-btn"
      accessibilityRole="button"
      accessibilityLabel={t("bots.settingsOpenA11y", { name: bot.name })}
      hitSlop={4}
      onPress={() => openSettingsSection("general")}
      style={[
        styles.headerBtn,
        styles.settingsIconBtn,
        webNoOutlineStyle,
        layout.compact ? styles.headerBtnCompact : undefined,
        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
      ]}
    >
      <Icon name="Settings" size={14} color={theme.colors.foreground} />
      {pendingEvolutionTotal > 0 ? (
        <View
          testID="bot-workbench-settings-evolution-dot"
          style={[
            styles.settingsEvolutionDot,
            {
              backgroundColor: theme.colors.statusDanger,
              borderColor: theme.colors.surface0,
            },
          ]}
        />
      ) : null}
    </Pressable>
  );

  const inspectorBtnLabel =
    displayActiveTaskCount > 0
      ? `${t("bots.tabTasks")} (${displayActiveTaskCount})`
      : t("bots.tabTasks");

  const inspectorBorderColor =
    urgentTaskAlertCount > 0 ? theme.colors.statusDanger : theme.colors.border;

  const inspectorToggleBtnNode = (
    <Pressable
      key="inspector"
      testID="bot-workbench-inspector-toggle"
      accessibilityRole="button"
      accessibilityLabel={inspectorBtnLabel}
      onPress={() => setInspectorOpenPersisted(!inspectorOpen)}
      style={[
        styles.headerBtn,
        webNoOutlineStyle,
        {
          backgroundColor: inspectorOpen ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: inspectorBorderColor,
        },
      ]}
    >
      <View style={styles.inspectorToggleInner}>
        <Icon
          name="PanelRight"
          size={13}
          color={inspectorOpen ? theme.colors.foreground : theme.colors.foregroundMuted}
        />
        {urgentTaskAlertCount > 0 ? (
          <View
            testID="bot-workbench-inspector-drift-dot"
            style={[styles.threadStatusDot, { backgroundColor: theme.colors.statusDanger }]}
          />
        ) : null}
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: 11,
            fontWeight: inspectorOpen ? "600" : "400",
          }}
        >
          {inspectorBtnLabel}
        </Text>
      </View>
    </Pressable>
  );

  const moreActionsBtnNode = (
    <Pressable
      key="more"
      testID="bot-workbench-more-btn"
      accessibilityRole="button"
      accessibilityLabel={t("bots.threadActionsMenu")}
      disabled={threadBusy}
      onPress={() => setThreadActionsOpen(true)}
      style={[
        styles.headerBtn,
        webNoOutlineStyle,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          opacity: threadBusy ? 0.5 : 1,
        },
      ]}
    >
      <Icon name="MoreHorizontal" size={14} color={theme.colors.foreground} />
    </Pressable>
  );

  const desktopBotActionNodes = [
    budgetPillNode,
    settingsBtnNode,
    inspectorToggleBtnNode,
    moreActionsBtnNode,
  ]
    .filter((node): node is React.ReactElement => node !== null)
    .slice(0, MAX_TOPBAR_BOT_ACTIONS);

  const renderHeader = () => {
    if (layout.compact) {
      return (
        <View
          testID="bot-workbench-compact-control-bar"
          style={[
            styles.compactControlBar,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <NavHistoryControls
            canGoBack={navHistory.canGoBack}
            canGoForward={navHistory.canGoForward}
            backEntry={navHistory.peekBack}
            forwardEntry={navHistory.peekForward}
            theme={theme}
            compact
            useBracketShortcuts
            testIDPrefix="bot-workbench-compact-nav"
            onBack={handleNavBack}
            onForward={handleNavForward}
          />
          <Pressable
            testID="bot-workbench-compact-avatar-btn"
            accessibilityRole="button"
            accessibilityLabel={t("bots.compactBotOverviewA11y", { name: bot.name })}
            hitSlop={4}
            onPress={() => setBotOverviewOpen(true)}
            style={styles.compactAvatarBtn}
          >
            <View style={styles.compactAvatarFrame}>
              <BotAvatar
                avatar={bot.avatar}
                avatarDataUri={summary.avatarDataUri}
                size={24}
                status={summary.status}
                scope={bot.scope}
                hostId={targetHostId}
                showBadges={false}
                theme={theme}
              />
              <View
                testID="bot-workbench-compact-avatar-status-dot"
                style={[
                  styles.compactAvatarStatusDot,
                  {
                    backgroundColor: compactAvatarStatusColor,
                    borderColor: theme.colors.surface1,
                  },
                ]}
              />
            </View>
          </Pressable>

          <View style={styles.compactThreadPickerWrap}>{renderThreadPickerTrigger(true)}</View>

          <View style={styles.compactRightActions}>
            <Pressable
              testID="bot-workbench-compact-new-thread-btn"
              accessibilityRole="button"
              accessibilityLabel={t("bots.newThreadAction")}
              hitSlop={4}
              onPress={() => setNewThreadOpen(true)}
              style={[
                styles.compactIconBtn,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Plus" size={15} color={theme.colors.foreground} />
            </Pressable>
            <Pressable
              testID="bot-workbench-compact-more-btn"
              accessibilityRole="button"
              accessibilityLabel={t("bots.threadActionsMenu")}
              hitSlop={4}
              disabled={threadBusy}
              onPress={() => setThreadActionsOpen(true)}
              style={[
                styles.compactIconBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: threadBusy ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="MoreHorizontal" size={15} color={theme.colors.foreground} />
              {showCompactMoreDriftDot ? (
                <View
                  testID="bot-workbench-compact-more-drift-dot"
                  style={[
                    styles.compactMoreDriftDot,
                    {
                      backgroundColor: theme.colors.statusDanger,
                      borderColor: theme.colors.surface0,
                    },
                  ]}
                />
              ) : null}
            </Pressable>
          </View>
        </View>
      );
    }

    const propLayoutWidth = (layout as { width?: number }).width ?? 0;
    let headerLayoutWidth = desktopSplitWidth;
    if (!hasMeasuredSplitLayout && propLayoutWidth > 0) {
      headerLayoutWidth = propLayoutWidth;
    }
    const isNarrowDesktopHeader = headerLayoutWidth > 0 && headerLayoutWidth < 1180;
    const isWideSingleLineHeader = headerLayoutWidth >= 1360;

    return (
      <View
        testID="bot-workbench-header-bar"
        style={[
          styles.headerBar,
          isNarrowDesktopHeader ? styles.headerBarWrap : styles.headerBarNoWrap,
          { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
        ]}
      >
        <View
          style={[
            styles.headerLeftCluster,
            isNarrowDesktopHeader ? styles.headerLeftClusterNarrow : undefined,
          ]}
        >
          <NavHistoryControls
            canGoBack={navHistory.canGoBack}
            canGoForward={navHistory.canGoForward}
            backEntry={navHistory.peekBack}
            forwardEntry={navHistory.peekForward}
            entries={navHistory.snapshot.entries}
            currentIndex={navHistory.snapshot.index}
            currentHostId={targetHostId}
            currentHostLabel={hostDisplayName}
            currentBotId={botId}
            isEntryAvailable={isNavEntryAvailable}
            theme={theme}
            compact={false}
            showSourcePill={false}
            showHistoryMenu
            useBracketShortcuts
            testIDPrefix="bot-workbench-nav"
            onBack={handleNavBack}
            onForward={handleNavForward}
            onGoTo={handleNavGoTo}
          />
          {renderHeaderIdentity(false, isWideSingleLineHeader)}
        </View>
        <View
          style={[
            styles.headerRight,
            isNarrowDesktopHeader ? styles.headerRightWrap : styles.headerRightNoWrap,
          ]}
        >
          {renderThreadPickerTrigger(false)}
          <View testID="bot-workbench-topbar-bot-actions" style={styles.headerRightActions}>
            {desktopBotActionNodes}
          </View>
        </View>
      </View>
    );
  };

  const getSettingsSectionMeta = (sectionId: BotSettingsSection) => {
    switch (sectionId) {
      case "general":
        return { label: t("bots.tabGeneral"), icon: "SlidersHorizontal" as const, badge: 0 };
      case "setup":
        return {
          label: t("bots.tabSetup"),
          icon: "FileText" as const,
          badge: pendingSetupCount,
        };
      case "knowledge":
        return {
          label: t("bots.tabKnowledge"),
          icon: "Layers" as const,
          badge: pendingKnowledgeCount,
        };
      case "memory":
        return { label: t("bots.tabMemory"), icon: "Database" as const, badge: 0 };
      case "capabilities":
        return {
          label: t("bots.tabCapabilities"),
          icon: "Zap" as const,
          badge: pendingSkillCount,
        };
      case "runtime":
        return { label: t("bots.tabRuntime"), icon: "Clock" as const, badge: 0 };
    }
  };

  const renderSettingsContent = () => {
    if (settingsSection === "general") {
      return (
        <BotGeneralSettingsPanel
          theme={theme}
          actorMemberId={effectiveActorMemberId}
          summary={summary}
          canEdit={brain.canEdit}
          initialFocusSection={settingsFocusSection}
          onFocusSectionConsumed={handleSettingsFocusSectionConsumed}
          onSaved={() => {
            void loadData();
          }}
        />
      );
    }
    return (
      <BotInspectorPanels
        activeTab={settingsSection}
        theme={theme}
        hostEntry={hostEntry}
        bot={bot}
        actorMemberId={effectiveActorMemberId}
        canEdit={brain.canEdit}
        soulMarkdown={brain.soulMarkdown}
        agentsMarkdown={brain.agentsMarkdown}
        agentsIsDefault={brain.agentsIsDefault}
        userMarkdown={brain.userMarkdown}
        inheritedProfileScope={brain.inheritedProfileScope}
        inheritedProfileId={brain.inheritedProfileId}
        inheritedProfileMarkdown={brain.inheritedProfileMarkdown}
        knowledgeDocs={brain.knowledgeDocs}
        writableKnowledgeTargets={brain.writableKnowledgeTargets}
        ownerTeams={knowledgeOwnerTeams}
        coreMemoryMarkdown={brain.coreMemoryMarkdown}
        coreMemoryBytes={brain.coreMemoryBytes}
        memoryDocs={brain.memoryDocs}
        mcpTemplates={brain.mcpTemplates}
        configuredSecretKeys={brain.configuredSecretKeys}
        skills={brain.skills}
        evolutionProposals={evolutionProposals}
        guardrailStatus={brain.guardrailStatus}
        recentRuns={brain.recentRuns}
        onRefreshBrain={refreshBrainAndNotifyDock}
        onRolloverThread={activeThread ? handleRolloverThread : undefined}
        threadBusy={threadBusy}
        canEditTasks={canEditTasks}
        threads={threads}
        archivedThreads={archivedThreads}
        sourceThreadId={activeThread?.threadId ?? null}
        focusedTaskId={focusedTaskId}
        focusedTasksDirection={focusedTasksDirection}
        onFocusTaskConsumed={handleFocusTaskConsumed}
        onFocusTasksDirectionConsumed={handleFocusTasksDirectionConsumed}
        onSwitchToThread={handleSwitchToTaskThread}
        onTasksChanged={emitTeamBotsChanged}
        onActiveTaskCountChange={handleActiveTaskCountChange}
        onOpenEvolutionCenter={handleOpenEvolutionCenter}
        botDraftKey={botCountKey}
        botDrafts={brainDraftsByBot[botCountKey]}
        onChangeBotDraft={handleChangeBotDraft}
      />
    );
  };

  const renderSettingsView = () => {
    const useCompactSettingsNav =
      layout.compact ||
      (settingsContainerWidth !== null &&
        settingsContainerWidth > 0 &&
        settingsContainerWidth < 640);
    return (
      <View
        testID="bot-workbench-settings-view"
        onLayout={(event) => {
          const nextWidth = event.nativeEvent.layout.width;
          if (Number.isFinite(nextWidth) && nextWidth > 0) {
            setSettingsContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
          }
        }}
        style={styles.settingsViewRoot}
      >
        <View
          testID="bot-workbench-settings-header"
          style={[
            styles.settingsHeaderBar,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <Pressable
            testID="bot-workbench-settings-back-btn"
            accessibilityRole="button"
            accessibilityLabel={t("bots.settingsBackToChat")}
            hitSlop={4}
            onPress={() => {
              setSettingsOpen(false);
              setSettingsFocusSection(null);
            }}
            style={[
              styles.settingsBackBtn,
              webNoOutlineStyle,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="ArrowLeft" size={14} color={theme.colors.foreground} />
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
              {t("bots.settingsBackToChat")}
            </Text>
          </Pressable>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>·</Text>
          <BotAvatar
            avatar={bot.avatar}
            avatarDataUri={summary.avatarDataUri}
            size={22}
            status={summary.status}
            scope={bot.scope}
            hostId={targetHostId}
            showBadges={false}
            theme={theme}
          />
          <Text
            numberOfLines={1}
            style={[styles.settingsHeaderTitle, { color: theme.colors.foreground }]}
          >
            {bot.name}
          </Text>
          <Pressable
            testID="bot-workbench-open-learning-btn"
            accessibilityRole="button"
            accessibilityLabel={t("bots.openInEvolutionCenterAction")}
            hitSlop={4}
            onPress={handleOpenEvolutionCenter}
            style={[
              styles.settingsBackBtn,
              webNoOutlineStyle,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: pendingEvolutionTotal > 0 ? theme.colors.accent : theme.colors.border,
              },
            ]}
          >
            <Icon name="Sparkles" size={12} color={theme.colors.accent} />
            {!useCompactSettingsNav ? (
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foreground,
                  fontSize: 11,
                  fontWeight: "500",
                  flexShrink: 1,
                }}
              >
                {t("bots.openInEvolutionCenterAction")}
              </Text>
            ) : null}
            {pendingEvolutionTotal > 0 ? (
              <View
                testID="bot-workbench-open-learning-badge"
                style={[styles.settingsNavBadge, { backgroundColor: theme.colors.statusDanger }]}
              >
                <Text style={{ fontSize: 10, fontWeight: "600", color: dangerFg }}>
                  {pendingEvolutionTotal}
                </Text>
              </View>
            ) : null}
          </Pressable>
        </View>

        <View
          style={useCompactSettingsNav ? styles.settingsCompactBody : styles.settingsDesktopBody}
        >
          {useCompactSettingsNav ? (
            <View
              key="settings-mobile-nav"
              testID="bot-workbench-settings-mobile-nav"
              accessibilityLabel={t("bots.settingsNavA11y")}
              style={[
                styles.settingsMobileNav,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              {BOT_SETTINGS_SECTIONS.map((sectionId) => {
                const active = settingsSection === sectionId;
                const meta = getSettingsSectionMeta(sectionId);
                const label = meta.badge > 0 ? `${meta.label} (${meta.badge})` : meta.label;
                return (
                  <Pressable
                    key={sectionId}
                    testID={`bot-workbench-settings-nav-${sectionId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => selectSettingsSection(sectionId)}
                    style={[
                      styles.settingsMobileNavChip,
                      webNoOutlineStyle,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Icon
                      name={meta.icon}
                      size={12}
                      color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : (
            <View
              key="settings-desktop-nav"
              testID="bot-workbench-settings-nav"
              accessibilityLabel={t("bots.settingsNavA11y")}
              style={[
                styles.settingsNavRail,
                { backgroundColor: theme.colors.surface1, borderRightColor: theme.colors.border },
              ]}
            >
              {BOT_SETTINGS_SECTIONS.map((sectionId) => {
                const active = settingsSection === sectionId;
                const meta = getSettingsSectionMeta(sectionId);
                return (
                  <Pressable
                    key={sectionId}
                    testID={`bot-workbench-settings-nav-${sectionId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => selectSettingsSection(sectionId)}
                    style={[
                      styles.settingsNavItem,
                      webNoOutlineStyle,
                      {
                        backgroundColor: active ? theme.colors.surface2 : "transparent",
                        borderColor: active ? theme.colors.border : "transparent",
                      },
                    ]}
                  >
                    <Icon
                      name={meta.icon}
                      size={14}
                      color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        fontSize: 12,
                        fontWeight: active ? "600" : "400",
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      }}
                    >
                      {meta.label}
                    </Text>
                    {meta.badge > 0 ? (
                      <View
                        style={[styles.settingsNavBadge, { backgroundColor: theme.colors.accent }]}
                      >
                        <Text style={{ fontSize: 10, fontWeight: "600", color: accentFg }}>
                          {meta.badge}
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          )}
          <View
            key="settings-content"
            testID="bot-workbench-settings-content"
            style={styles.settingsContentArea}
          >
            {renderSettingsContent()}
          </View>
        </View>
      </View>
    );
  };

  const renderDesktopInspectorInner = () => (
    <>
      <View
        testID="bot-workbench-tasks-drawer-header"
        style={[
          styles.inspectorHeaderRow,
          { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
        ]}
      >
        <View style={styles.tasksDrawerTitleWrap}>
          <Text
            numberOfLines={1}
            style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}
          >
            {displayActiveTaskCount > 0
              ? `${t("bots.tabTasks")} (${displayActiveTaskCount})`
              : t("bots.tabTasks")}
          </Text>
          {urgentTaskAlertCount > 0 ? (
            <View
              testID="bot-workbench-tasks-drift-dot"
              style={[styles.inspectorTabDot, { backgroundColor: theme.colors.statusDanger }]}
            />
          ) : null}
        </View>
        <Pressable
          testID="bot-workbench-tasks-popout-btn"
          accessibilityRole="button"
          accessibilityLabel={t("bots.tasksPopOutA11y")}
          hitSlop={4}
          onPress={handlePopOutTasksScreen}
          style={[
            styles.inspectorPopOutBtn,
            webNoOutlineStyle,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            },
          ]}
        >
          <Icon name="ArrowUpRight" size={11} color={theme.colors.accent} />
          <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}>
            {t("bots.tasksPopOutAction")}
          </Text>
        </Pressable>
        <Pressable
          testID="bot-workbench-tasks-close-btn"
          accessibilityRole="button"
          accessibilityLabel={t("bots.tasksDrawerCloseA11y")}
          hitSlop={4}
          onPress={() => setInspectorOpenPersisted(false)}
          style={[
            styles.inspectorCloseBtn,
            webNoOutlineStyle,
            { borderColor: theme.colors.border },
          ]}
        >
          <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      <BotInspectorPanels
        activeTab="tasks"
        theme={theme}
        hostEntry={hostEntry}
        bot={bot}
        actorMemberId={effectiveActorMemberId}
        canEdit={brain.canEdit}
        soulMarkdown={brain.soulMarkdown}
        agentsMarkdown={brain.agentsMarkdown}
        agentsIsDefault={brain.agentsIsDefault}
        userMarkdown={brain.userMarkdown}
        inheritedProfileScope={brain.inheritedProfileScope}
        inheritedProfileId={brain.inheritedProfileId}
        inheritedProfileMarkdown={brain.inheritedProfileMarkdown}
        knowledgeDocs={brain.knowledgeDocs}
        writableKnowledgeTargets={brain.writableKnowledgeTargets}
        ownerTeams={knowledgeOwnerTeams}
        coreMemoryMarkdown={brain.coreMemoryMarkdown}
        coreMemoryBytes={brain.coreMemoryBytes}
        memoryDocs={brain.memoryDocs}
        mcpTemplates={brain.mcpTemplates}
        configuredSecretKeys={brain.configuredSecretKeys}
        skills={brain.skills}
        evolutionProposals={evolutionProposals}
        guardrailStatus={brain.guardrailStatus}
        recentRuns={brain.recentRuns}
        onRefreshBrain={refreshBrainAndNotifyDock}
        onRolloverThread={activeThread ? handleRolloverThread : undefined}
        threadBusy={threadBusy}
        canEditTasks={canEditTasks}
        threads={threads}
        archivedThreads={archivedThreads}
        sourceThreadId={activeThread?.threadId ?? null}
        focusedTaskId={focusedTaskId}
        focusedTasksDirection={focusedTasksDirection}
        onFocusTaskConsumed={handleFocusTaskConsumed}
        onFocusTasksDirectionConsumed={handleFocusTasksDirectionConsumed}
        onSwitchToThread={handleSwitchToTaskThread}
        onTasksChanged={emitTeamBotsChanged}
        onActiveTaskCountChange={handleActiveTaskCountChange}
        onOpenEvolutionCenter={handleOpenEvolutionCenter}
        botDraftKey={botCountKey}
        botDrafts={brainDraftsByBot[botCountKey]}
        onChangeBotDraft={handleChangeBotDraft}
      />
    </>
  );

  const isOverlayInspector =
    desktopSplitWidth > 0 && desktopSplitWidth < DESKTOP_OVERLAY_INSPECTOR_MAX_WIDTH;
  const layoutWidth = (layout as { width?: number }).width ?? 0;
  let effectiveDesktopWidth = 1280;
  if (desktopSplitWidth > 0) {
    effectiveDesktopWidth = desktopSplitWidth;
  } else if (layoutWidth > 0) {
    effectiveDesktopWidth = layoutWidth;
  }
  const desktopDrawerWidth = effectiveDesktopWidth >= 1200 ? 380 : 340;

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}>
      {settingsOpen ? (
        renderSettingsView()
      ) : (
        <>
          {renderHeader()}

          {layout.compact ? (
            <>
              {!hideChromeForKeyboard ? (
                <View
                  testID="bot-workbench-mobile-primary-tabs"
                  style={[
                    styles.mobilePrimaryTabsRow,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderBottomColor: theme.colors.border,
                    },
                  ]}
                >
                  <Pressable
                    testID="bot-workbench-mobile-tab-chat"
                    accessibilityRole="button"
                    accessibilityState={{ selected: mobileTab === "chat" }}
                    onPress={() => setMobileTab("chat")}
                    style={[
                      styles.mobilePrimaryTabBtn,
                      webNoOutlineStyle,
                      mobileTab === "chat"
                        ? {
                            borderBottomColor: theme.colors.accent,
                            borderBottomWidth: 2,
                          }
                        : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 12,
                        fontWeight: mobileTab === "chat" ? "600" : "400",
                        color:
                          mobileTab === "chat"
                            ? theme.colors.foreground
                            : theme.colors.foregroundMuted,
                      }}
                    >
                      {t("bots.tabChat")}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="bot-workbench-mobile-tab-tasks"
                    accessibilityRole="button"
                    accessibilityState={{ selected: mobileTab === "tasks" }}
                    onPress={() => setMobileTab("tasks")}
                    style={[
                      styles.mobilePrimaryTabBtn,
                      webNoOutlineStyle,
                      mobileTab === "tasks"
                        ? {
                            borderBottomColor: theme.colors.accent,
                            borderBottomWidth: 2,
                          }
                        : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 12,
                        fontWeight: mobileTab === "tasks" ? "600" : "400",
                        color:
                          mobileTab === "tasks"
                            ? theme.colors.foreground
                            : theme.colors.foregroundMuted,
                      }}
                    >
                      {displayActiveTaskCount > 0
                        ? `${t("bots.tabTasks")} (${displayActiveTaskCount})`
                        : t("bots.tabTasks")}
                    </Text>
                    {urgentTaskAlertCount > 0 ? (
                      <View
                        testID="bot-workbench-mobile-tasks-drift-dot"
                        style={[
                          styles.inspectorTabDot,
                          { backgroundColor: theme.colors.statusDanger },
                        ]}
                      />
                    ) : null}
                  </Pressable>
                  <Pressable
                    testID="bot-workbench-mobile-settings-btn"
                    accessibilityRole="button"
                    accessibilityLabel={t("bots.settingsOpenA11y", { name: bot.name })}
                    hitSlop={4}
                    onPress={() => openSettingsSection("general")}
                    style={[
                      styles.mobileSettingsGearBtn,
                      webNoOutlineStyle,
                      { borderLeftColor: theme.colors.border },
                    ]}
                  >
                    <Icon name="Settings" size={15} color={theme.colors.foreground} />
                    {pendingEvolutionTotal > 0 ? (
                      <View
                        testID="bot-workbench-mobile-settings-evolution-dot"
                        style={[
                          styles.settingsEvolutionDot,
                          {
                            backgroundColor: theme.colors.statusDanger,
                            borderColor: theme.colors.surface1,
                          },
                        ]}
                      />
                    ) : null}
                  </Pressable>
                </View>
              ) : null}

              <View style={styles.bodyFlex}>
                {mobileTab === "chat" ? (
                  renderChatPane()
                ) : (
                  <BotInspectorPanels
                    activeTab="tasks"
                    theme={theme}
                    hostEntry={hostEntry}
                    bot={bot}
                    actorMemberId={effectiveActorMemberId}
                    canEdit={brain.canEdit}
                    soulMarkdown={brain.soulMarkdown}
                    agentsMarkdown={brain.agentsMarkdown}
                    agentsIsDefault={brain.agentsIsDefault}
                    userMarkdown={brain.userMarkdown}
                    inheritedProfileScope={brain.inheritedProfileScope}
                    inheritedProfileId={brain.inheritedProfileId}
                    inheritedProfileMarkdown={brain.inheritedProfileMarkdown}
                    knowledgeDocs={brain.knowledgeDocs}
                    writableKnowledgeTargets={brain.writableKnowledgeTargets}
                    ownerTeams={knowledgeOwnerTeams}
                    coreMemoryMarkdown={brain.coreMemoryMarkdown}
                    coreMemoryBytes={brain.coreMemoryBytes}
                    memoryDocs={brain.memoryDocs}
                    mcpTemplates={brain.mcpTemplates}
                    configuredSecretKeys={brain.configuredSecretKeys}
                    skills={brain.skills}
                    evolutionProposals={evolutionProposals}
                    guardrailStatus={brain.guardrailStatus}
                    recentRuns={brain.recentRuns}
                    onRefreshBrain={refreshBrainAndNotifyDock}
                    onRolloverThread={activeThread ? handleRolloverThread : undefined}
                    threadBusy={threadBusy}
                    canEditTasks={canEditTasks}
                    threads={threads}
                    archivedThreads={archivedThreads}
                    sourceThreadId={activeThread?.threadId ?? null}
                    focusedTaskId={focusedTaskId}
                    focusedTasksDirection={focusedTasksDirection}
                    onFocusTaskConsumed={handleFocusTaskConsumed}
                    onFocusTasksDirectionConsumed={handleFocusTasksDirectionConsumed}
                    onSwitchToThread={handleSwitchToTaskThread}
                    onTasksChanged={emitTeamBotsChanged}
                    onActiveTaskCountChange={handleActiveTaskCountChange}
                    onPopOutTasksScreen={layout.compact ? handlePopOutTasksScreen : undefined}
                    onOpenEvolutionCenter={handleOpenEvolutionCenter}
                    botDraftKey={botCountKey}
                    botDrafts={brainDraftsByBot[botCountKey]}
                    onChangeBotDraft={handleChangeBotDraft}
                  />
                )}
              </View>
            </>
          ) : (
            <View style={styles.desktopSplit} onLayout={handleDesktopSplitLayout}>
              <View style={styles.desktopLeft}>{renderChatPane()}</View>
              {inspectorOpen && isOverlayInspector ? (
                <View style={styles.inspectorOverlayLayer} pointerEvents="box-none">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("bots.tasksDrawerCloseA11y")}
                    onPress={() => setInspectorOpenPersisted(false)}
                    style={styles.inspectorBackdrop}
                  />
                  <View
                    style={[
                      styles.desktopRight,
                      styles.desktopRightOverlay,
                      {
                        width: desktopDrawerWidth,
                        borderLeftColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  >
                    {renderDesktopInspectorInner()}
                  </View>
                </View>
              ) : null}
              {inspectorOpen && !isOverlayInspector ? (
                <View
                  style={[
                    styles.desktopRight,
                    {
                      width: desktopDrawerWidth,
                      borderLeftColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  {renderDesktopInspectorInner()}
                </View>
              ) : null}
            </View>
          )}
        </>
      )}

      <Modal
        open={newThreadOpen}
        onOpenChange={(open) => {
          if (!threadBusy) {
            setNewThreadOpen(open);
          }
        }}
        title={t("bots.menuNewThread")}
        icon={<Icon name="MessageSquarePlus" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <TextInput
            value={newThreadTitle}
            onChangeText={setNewThreadTitle}
            editable={!threadBusy}
            placeholder={t("bots.newThreadPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.modalInput,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          />
          <View style={styles.modalActions}>
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy}
              onPress={() => setNewThreadOpen(false)}
              style={[
                styles.secondaryBtn,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                {t("bots.cancelAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy}
              onPress={() => void handleCreateThread()}
              style={[
                styles.sendBtn,
                { backgroundColor: theme.colors.accent, opacity: threadBusy ? 0.6 : 1 },
              ]}
            >
              <Text style={{ color: accentFg, fontSize: 13, fontWeight: "600" }}>
                {threadBusy ? t("bots.creatingThreadAction") : t("bots.createThreadAction")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>

      <ThreadPickerModal
        open={threadPickerOpen}
        onOpenChange={setThreadPickerOpen}
        theme={theme}
        threads={threads}
        archivedCount={archivedThreads.length}
        activeThreadId={activeThread?.threadId ?? null}
        viewingArchivedThread={viewingArchivedThread}
        isTeamBot={bot.scope === "team"}
        canEdit={brain.canEdit}
        busy={threadBusy}
        hasBatchArchive={typeof hostEntry.batchArchiveBotThreads === "function"}
        onSelectThread={(thr) => {
          if (activeThread?.threadId === thr.threadId && activeThreadIsUnread) {
            markedReadKeyRef.current = "";
          }
          recordThreadTransition(thr.threadId, { title: thr.title, archived: false });
          setViewingArchivedThreadId(null);
          setSelectedThreadId(thr.threadId);
          setThreadPickerOpen(false);
        }}
        onCreateThread={() => {
          setThreadPickerOpen(false);
          setNewThreadOpen(true);
        }}
        onTogglePin={(thr) => {
          void handleTogglePinThread(thr);
        }}
        onSetPrimaryThread={(thr) => {
          void handleSetPrimaryThread(thr);
        }}
        onRenameThread={(thr) => {
          setThreadPickerOpen(false);
          setRenameTitleDraft(thr.title);
          setRenamingThread(thr);
        }}
        onArchiveThread={(thr) => {
          void handleArchiveThread(thr);
        }}
        onBatchArchiveIds={(threadIds) => {
          void handleBatchArchiveThreads({ kind: "ids", threadIds });
        }}
        onBatchArchiveSettled={() => {
          void handleBatchArchiveThreads({ kind: "settled" });
        }}
        onOpenArchived={() => {
          setThreadPickerOpen(false);
          setArchivedModalOpen(true);
        }}
      />

      <Modal
        open={renamingThread !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRenamingThread(null);
          }
        }}
        title={t("bots.renameThreadTitle")}
        icon={<Icon name="Pencil" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <TextInput
            value={renameTitleDraft}
            onChangeText={setRenameTitleDraft}
            placeholder={t("bots.newThreadPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.modalInput,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          />
          <View style={styles.modalActions}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setRenamingThread(null)}
              style={[
                styles.secondaryBtn,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                {t("bots.cancelAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy || !renameTitleDraft.trim()}
              onPress={() => void handleRenameThreadSubmit()}
              style={[
                styles.sendBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: threadBusy || !renameTitleDraft.trim() ? 0.5 : 1,
                },
              ]}
            >
              <Text style={{ color: accentFg, fontSize: 13, fontWeight: "600" }}>
                {t("bots.renameThreadSave")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={botOverviewOpen}
        onOpenChange={setBotOverviewOpen}
        title={bot.name}
        icon={<Icon name="Bot" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <View testID="bot-workbench-overview-modal" style={styles.overviewBody}>
            <View style={styles.overviewHeader}>
              <BotAvatar
                avatar={bot.avatar}
                avatarDataUri={summary.avatarDataUri}
                size={36}
                status={summary.status}
                scope={bot.scope}
                hostId={targetHostId}
                showBadges={false}
                theme={theme}
              />
              <View style={styles.overviewMeta}>
                <Text
                  numberOfLines={1}
                  style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}
                >
                  {bot.name}
                </Text>
                <Text
                  numberOfLines={1}
                  style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
                >
                  {scopeLabel} · {hostDisplayName} · {statusLabel}
                </Text>
              </View>
            </View>

            <View
              style={[
                styles.overviewInfoCard,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <View style={styles.overviewInfoRow}>
                <Icon name="Cpu" size={13} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontSize: 12, flex: 1 }}>
                  {modelBadgeText}
                </Text>
              </View>
              {activeThreadModelDrift.drifted && activeThreadModelDrift.liveSummary ? (
                <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
                  {t("bots.compactOverviewLiveModel", {
                    model: activeThreadModelDrift.liveSummary,
                  })}
                </Text>
              ) : null}
            </View>

            {bot.scope === "team" ? (
              <View
                testID="bot-workbench-overview-team-hint"
                style={[
                  styles.overviewInfoCard,
                  styles.overviewInfoRow,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Users" size={13} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flex: 1 }}>
                  {t("bots.teamAttributionHint", {
                    id: effectiveActorMemberId ?? bot.ownerMemberId,
                  })}
                </Text>
              </View>
            ) : null}

            <View
              style={[
                styles.overviewInfoCard,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.compactOverviewBudgetLabel")}
              </Text>
              {guardrail && guardrail.dailyBudgetUsd > 0 ? (
                <Text style={{ color: budgetColor, fontSize: 14, fontWeight: "600" }}>
                  {t("bots.budgetDailyPillLabel", {
                    spent: guardrail.dailySpentUsd.toFixed(2),
                    budget: guardrail.dailyBudgetUsd.toFixed(2),
                  })}
                </Text>
              ) : (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {t("bots.compactOverviewRuntimeHint")}
                </Text>
              )}
            </View>

            <View style={styles.threadActionList}>
              {brain.canEdit ? (
                <Pressable
                  testID="bot-workbench-overview-edit-btn"
                  accessibilityRole="button"
                  onPress={() => {
                    setBotOverviewOpen(false);
                    openSettingsSection("general");
                  }}
                  style={[
                    styles.threadActionRow,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Icon name="Settings" size={14} color={theme.colors.accent} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {t("bots.compactEditBotAction")}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                testID="bot-workbench-overview-runtime-btn"
                accessibilityRole="button"
                onPress={() => {
                  setBotOverviewOpen(false);
                  openTriggersInspector();
                }}
                style={[
                  styles.threadActionRow,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Clock" size={14} color={theme.colors.foreground} />
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                  {t("bots.compactViewRuntimeAction")}
                </Text>
              </Pressable>
              {displayedThread?.agentId && navigation?.openAgent ? (
                <Pressable
                  testID="bot-workbench-overview-native-btn"
                  accessibilityRole="button"
                  onPress={() => {
                    setBotOverviewOpen(false);
                    openAgentWithHistory(navigation, {
                      agentId: displayedThread.agentId,
                      serverId: targetHostId,
                      label: displayedThread.title || bot.name,
                    });
                  }}
                  style={[
                    styles.threadActionRow,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Icon name="ExternalLink" size={14} color={theme.colors.accent} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {t("bots.openNativeAgentAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={threadActionsOpen}
        onOpenChange={setThreadActionsOpen}
        title={t("bots.threadActionsTitle")}
        icon={<Icon name="MoreHorizontal" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <View style={styles.threadActionList}>
            <Text
              style={[styles.threadActionSectionLabel, { color: theme.colors.foregroundMuted }]}
            >
              {t("bots.threadActionsSectionCurrent")}
            </Text>
            {hasModelDrift ? (
              <Pressable
                testID="bot-workbench-menu-model-drift-action"
                accessibilityRole="button"
                disabled={threadBusy}
                onPress={() => {
                  setThreadActionsOpen(false);
                  void handleRolloverThread();
                }}
                style={[
                  styles.threadActionRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.statusWarning,
                    opacity: threadBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="Cpu" size={14} color={theme.colors.statusWarning} />
                <View style={styles.threadActionRowText}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {t("bots.threadModelDriftSwitchCompact")}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                  >
                    {t("bots.threadModelDriftCompactBanner", {
                      live: activeThreadModelDrift.liveSummary!,
                      configured: activeThreadModelDrift.configuredSummary!,
                    })}
                  </Text>
                </View>
              </Pressable>
            ) : null}
            {hasStricterModeDrift && brain.canEdit ? (
              <Pressable
                testID="bot-workbench-menu-mode-drift-action"
                accessibilityRole="button"
                disabled={threadBusy}
                onPress={() => {
                  setThreadActionsOpen(false);
                  void handleSyncActiveThreadMode();
                }}
                style={[
                  styles.threadActionRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.statusWarning,
                    opacity: threadBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="ShieldAlert" size={14} color={theme.colors.statusWarning} />
                <View style={styles.threadActionRowText}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {t("bots.threadModeDriftSync")}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                  >
                    {t("bots.threadModeDriftBanner", {
                      live: activeThreadModeDrift.liveModeId!,
                      policy: activePolicyLabel,
                    })}
                  </Text>
                </View>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy}
              onPress={() => {
                setThreadActionsOpen(false);
                setNewThreadOpen(true);
              }}
              style={[
                styles.threadActionRow,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  opacity: threadBusy ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="Plus" size={14} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                {t("bots.newThreadAction")}
              </Text>
            </Pressable>
            {activeThread && !viewingArchivedThread ? (
              <>
                {brain.canEdit ? (
                  <Pressable
                    testID="bot-workbench-set-primary-action"
                    accessibilityRole="button"
                    accessibilityState={{ disabled: threadBusy }}
                    disabled={threadBusy}
                    onPress={() => {
                      setThreadActionsOpen(false);
                      void handleSetPrimaryThread(activeThread);
                    }}
                    style={[
                      styles.threadActionRow,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: activeThread.isPrimary
                          ? theme.colors.border
                          : theme.colors.accent,
                        opacity: threadBusy ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Icon
                      name="Sparkles"
                      size={14}
                      color={
                        activeThread.isPrimary ? theme.colors.foregroundMuted : theme.colors.accent
                      }
                    />
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 14,
                        fontWeight: "500",
                      }}
                    >
                      {activeThread.isPrimary
                        ? t("bots.threadUnsetPrimaryAction")
                        : t("bots.threadSetPrimaryAction")}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => {
                    setThreadActionsOpen(false);
                    void handleTogglePinThread(activeThread);
                  }}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon
                    name="Pin"
                    size={14}
                    color={activeThread.pinnedAt ? theme.colors.accent : theme.colors.foreground}
                  />
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {activeThread.pinnedAt
                      ? t("bots.threadUnpinAction")
                      : t("bots.threadPinAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => {
                    setThreadActionsOpen(false);
                    setRenameTitleDraft(activeThread.title);
                    setRenamingThread(activeThread);
                  }}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="Pencil" size={14} color={theme.colors.foreground} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {t("bots.renameThreadAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => {
                    setThreadActionsOpen(false);
                    void handleRolloverThread();
                  }}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {t("bots.rolloverThreadAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => {
                    setThreadActionsOpen(false);
                    void handleArchiveThread(activeThread);
                  }}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="Archive" size={14} color={theme.colors.statusWarning} />
                  <Text
                    style={{
                      color: theme.colors.statusWarning,
                      fontSize: 14,
                      fontWeight: "500",
                    }}
                  >
                    {t("bots.archiveThreadAction")}
                  </Text>
                </Pressable>
              </>
            ) : null}
            {archivedThreads.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setThreadActionsOpen(false);
                  setArchivedModalOpen(true);
                }}
                style={[
                  styles.threadActionRow,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Archive" size={14} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                  {t("bots.archivedThreadsAction", { count: archivedThreads.length })}
                </Text>
              </Pressable>
            ) : null}

            {displayedThread?.agentId && navigation?.openAgent ? (
              <Pressable
                testID="bot-workbench-open-native-action"
                accessibilityRole="button"
                onPress={() => {
                  setThreadActionsOpen(false);
                  openAgentWithHistory(navigation, {
                    agentId: displayedThread.agentId,
                    serverId: targetHostId,
                    label: displayedThread.title || bot.name,
                  });
                }}
                style={[
                  styles.threadActionRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="ExternalLink" size={14} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                  {t("bots.openNativeAgentAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={archivedModalOpen}
        onOpenChange={setArchivedModalOpen}
        title={t("bots.archivedThreadsTitle")}
        icon={<Icon name="Archive" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          {archivedThreads.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("bots.archivedThreadsEmpty")}
            </Text>
          ) : (
            <View style={styles.archivedList}>
              {archivedThreads.map((thr) => {
                const isPaseoArchived = thr.archivedReason === "paseo_archived";
                let subLabel = (thr.archivedAt ?? thr.lastActivityAt)
                  .slice(0, 16)
                  .replace("T", " ");
                if (isPaseoArchived) {
                  subLabel = t("bots.threadPaseoArchivedBadge");
                } else if (thr.archivedReason === "tasks_completed") {
                  subLabel = t("bots.threadTasksCompletedBadge");
                } else if (thr.archivedReason === "auto_stale") {
                  subLabel = t("bots.threadAutoStaleBadge");
                }
                return (
                  <View
                    key={thr.threadId}
                    style={[
                      styles.archivedRow,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <View style={styles.archivedRowMeta}>
                      <Text
                        numberOfLines={1}
                        style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
                      >
                        {thr.title}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                        {subLabel}
                      </Text>
                    </View>
                    <View style={styles.archivedRowActions}>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => {
                          recordThreadTransition(thr.threadId, {
                            title: thr.title,
                            archived: true,
                          });
                          setViewingArchivedThreadId(thr.threadId);
                          setArchivedModalOpen(false);
                        }}
                        style={[
                          styles.smallPillBtn,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                          {t("bots.viewThreadAction")}
                        </Text>
                      </Pressable>
                      {!isPaseoArchived ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={threadBusy}
                          onPress={() => void handleRestoreThread(thr)}
                          style={[
                            styles.smallPillBtn,
                            {
                              backgroundColor: theme.colors.accent,
                              borderColor: theme.colors.accent,
                            },
                          ]}
                        >
                          <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                            {t("bots.restoreThreadAction")}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </Modal.Content>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  emptyScreen: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    padding: 24,
  },
  identityPickerBlock: {
    alignItems: "center",
    gap: 8,
    marginTop: 6,
  },
  identityPickerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: 8,
  },
  identityChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  headerBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 48,
    minWidth: 0,
    maxWidth: "100%",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
    zIndex: 30,
  },
  headerBarWrap: {
    flexWrap: "wrap",
  },
  headerBarNoWrap: {
    flexWrap: "nowrap",
  },
  headerLeftCluster: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
    maxWidth: "100%",
    zIndex: 40,
  },
  headerLeftClusterNarrow: {
    flexBasis: 200,
    minWidth: 0,
    maxWidth: "100%",
  },
  headerBarCompact: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  headerTopRowCompact: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  headerLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
  },
  headerLeftCompact: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  headerMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  headerMetaSingleLine: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  headerNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  headerMetaCompact: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  headerCompactActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  headerName: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 1,
  },
  headerNameSingleLine: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 0,
  },
  headerSub: {
    fontSize: 11,
  },
  headerSubSingleLine: {
    fontSize: 11,
    flexShrink: 1,
    minWidth: 0,
  },
  modelBadgeRow: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "center",
    gap: 4,
    height: 22,
    maxWidth: 200,
    paddingHorizontal: 6,
    borderRadius: 6,
    borderWidth: 1,
    flexShrink: 1,
  },
  modelBadgeText: {
    fontSize: 10,
    flexShrink: 1,
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  headerRightWrap: {
    flexWrap: "wrap",
  },
  headerRightNoWrap: {
    flexWrap: "nowrap",
  },
  headerRightActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
    maxWidth: "100%",
  },
  mobileThreadsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  threadPickerBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 28,
    maxWidth: 220,
    minWidth: 0,
    flexShrink: 1,
    paddingHorizontal: 10,
    borderRadius: 7,
    borderWidth: 1,
  },
  compactControlBar: {
    height: 44,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 4,
    gap: 8,
    borderBottomWidth: 1,
  },
  compactAvatarBtn: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  compactAvatarFrame: {
    position: "relative",
    width: 24,
    height: 24,
  },
  compactAvatarStatusDot: {
    position: "absolute",
    right: -1,
    bottom: -1,
    width: 7,
    height: 7,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  compactThreadPickerWrap: {
    flex: 1,
    minWidth: 0,
  },
  compactRightActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  compactIconBtn: {
    position: "relative",
    width: 36,
    height: 36,
    borderRadius: 7,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  compactMoreDriftDot: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 7,
    height: 7,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  threadPickerBtnCompact: {
    flex: 1,
    maxWidth: "100%",
    height: 36,
    minHeight: 36,
    paddingVertical: 0,
  },
  mobilePrimaryTabsRow: {
    height: 36,
    flexDirection: "row",
    alignItems: "stretch",
    borderBottomWidth: 1,
  },
  mobilePrimaryTabBtn: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingHorizontal: 6,
  },
  mobileSettingsGearBtn: {
    width: 44,
    height: "100%",
    alignItems: "center",
    justifyContent: "center",
    borderLeftWidth: 1,
    flexShrink: 0,
    position: "relative",
  },
  settingsIconBtn: {
    position: "relative",
  },
  settingsEvolutionDot: {
    position: "absolute",
    top: 3,
    right: 3,
    width: 7,
    height: 7,
    borderRadius: 4,
    borderWidth: 1,
  },
  settingsViewRoot: {
    flex: 1,
    minHeight: 0,
  },
  settingsHeaderBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    flexShrink: 0,
  },
  settingsBackBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 7,
    borderWidth: 1,
    flexShrink: 0,
    maxWidth: "100%",
  },
  settingsHeaderTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 14,
    fontWeight: "600",
  },
  settingsCompactBody: {
    flex: 1,
    flexDirection: "column",
    minHeight: 0,
    minWidth: 0,
  },
  settingsDesktopBody: {
    flex: 1,
    flexDirection: "row",
    minHeight: 0,
    minWidth: 0,
  },
  settingsNavRail: {
    width: 180,
    borderRightWidth: 1,
    padding: 10,
    gap: 4,
    flexShrink: 0,
  },
  settingsNavItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  settingsNavBadge: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  settingsMobileNav: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    flexShrink: 0,
  },
  settingsMobileNavChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 7,
    borderWidth: 1,
  },
  settingsContentArea: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  compactRibbonRow: {
    height: 34,
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    paddingHorizontal: 10,
    gap: 6,
    borderBottomWidth: 1,
  },
  compactRibbonInnerRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: 6,
  },
  compactRibbonBtn: {
    height: 24,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  compactRibbonDismissBtn: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  overviewBody: {
    gap: 10,
  },
  overviewHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  overviewMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  overviewInfoCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4,
  },
  overviewInfoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  threadActionSectionDivider: {
    marginTop: 4,
    paddingTop: 10,
    borderTopWidth: 1,
  },
  threadActionSectionLabel: {
    fontSize: 11,
    fontWeight: "600",
    paddingHorizontal: 2,
  },
  threadActionRowText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  mobileThreadPinnedActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  threadStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  headerBtn: {
    height: 28,
    paddingHorizontal: 9,
    borderRadius: 7,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  inspectorToggleInner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  headerBtnCompact: {
    minWidth: 32,
    minHeight: 32,
    paddingHorizontal: 9,
    paddingVertical: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  mobileTabsRow: {
    flexGrow: 0,
    borderBottomWidth: 1,
  },
  mobileTabsContent: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 12,
    paddingRight: 24,
    gap: 6,
  },
  mobileTabBtn: {
    flexDirection: "row",
    gap: 5,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 40,
    paddingVertical: 10,
  },
  bodyFlex: {
    flex: 1,
    minHeight: 0,
  },
  desktopSplit: {
    flex: 1,
    flexDirection: "row",
    minHeight: 0,
    minWidth: 0,
    maxWidth: "100%",
    position: "relative",
  },
  desktopLeft: {
    flex: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  desktopRight: {
    width: 380,
    borderLeftWidth: 1,
    minHeight: 0,
  },
  inspectorOverlayLayer: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 20,
  },
  inspectorBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(0, 0, 0, 0.25)",
  },
  desktopRightOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: 340,
    maxWidth: "90%",
    zIndex: 21,
  },
  inspectorHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    borderBottomWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    gap: 6,
  },
  tasksDrawerTitleWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  inspectorCloseBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  inspectorPopOutBtn: {
    height: 24,
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 6,
    flexShrink: 0,
  },
  inspectorTabDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  chatPane: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    maxWidth: "100%",
  },
  teamBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  contextStatusStrip: {
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    minHeight: 34,
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 4,
    borderBottomWidth: 1,
  },
  compactContextStatusStrip: {
    height: 34,
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    paddingHorizontal: 10,
    gap: 6,
    borderBottomWidth: 1,
  },
  statusStripDivider: {
    width: 1,
    height: 16,
    flexShrink: 0,
  },
  linkedTasksSection: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  linkedTasksScroll: {
    flex: 1,
    minWidth: 0,
  },
  linkedTasksStripContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  linkedTaskChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
    flexShrink: 0,
  },
  linkedTaskDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  archiveSectionSolo: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  archiveSectionDual: {
    flexShrink: 0,
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: 8,
  },
  compactArchiveSection: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: 6,
  },
  archiveTextRowSolo: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  archiveTextRowDual: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  readyBannerActions: {
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  statusStripActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 24,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: 1,
    flexShrink: 0,
  },
  chatBody: {
    flex: 1,
    minHeight: 0,
  },
  chatFallback: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    padding: 24,
  },
  composerBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 10,
    borderTopWidth: 1,
  },
  composerInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  sendBtn: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 8,
  },
  secondaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  modalInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 10,
  },
  archivedBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderBottomWidth: 1,
  },
  smallPillBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  compactPillBtn: {
    minHeight: 28,
    paddingHorizontal: 10,
    justifyContent: "center",
  },
  threadActionList: {
    gap: 8,
  },
  threadActionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  archivedList: {
    gap: 8,
  },
  archivedRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  archivedRowMeta: {
    flex: 1,
    gap: 2,
  },
  archivedRowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
});
