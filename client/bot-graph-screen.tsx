import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type LayoutChangeEvent, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  openExternalUrl,
  useHosts,
  useSettings,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  BOT_GRAPH_TASK_FLOW_DEFAULT_ROOTS,
  BOT_GRAPH_TASK_FLOW_MAX_ROOTS,
  BotGraphFutureViewModeSchema,
  dedupeCrossKindEdgeItems,
  buildPluginSurfaceWebUrl,
  computeTopologyNeedsReplySummary,
  computeTopologyWaitingPermissionSummary,
  getActiveTopologyTruncationKeys,
  isBotTaskActiveStatus,
  shouldShowOpenInBrowserButton,
  teamCollabSettings,
  type BotGraphFutureViewMode,
  type BotGraphRootTaskChoice,
  type BotGraphTaskFlowLayoutMode,
  type BotGraphTaskFlowPayload,
  type BotGraphTopologyMode,
  type BotGraphTopologyPayload,
  type BotGraphTruncationKey,
} from "../shared/contracts.js";
import { BotCommandCenterDelegateModal } from "./bot-command-center-delegate-modal.js";
import {
  buildCommandCenterCssVars,
  buildCommandCenterPalette,
  buildCommandCenterThemeOverride,
  resolveCommandCenterIsDark,
  type CommandCenterThemeMode,
} from "./bot-command-center-theme.js";
import {
  reconcileBlockedPendingRetries,
  reconcileDispatchedBlockedThreads,
  type DispatchedBlockedThreadEntry,
  type PendingBlockedRetryEntry,
} from "./bot-graph-blocked-drawer-body.js";
import { BotGraphDetailDrawer, type BotGraphSelection } from "./bot-graph-detail-drawer.js";
import {
  computeLiveRunningAgentCount,
  extractLiveP0Items,
  filterLiveWorkspaces,
  isSilentIdleBot,
} from "./bot-graph-live-model.js";
import { computeMergedEdgeCount, type CommandCenterGroupBy } from "./bot-command-center-model.js";
import { BotGraphLiveView, type MobileLivePane } from "./bot-graph-live-view.js";
import {
  BotHistoryTabView,
  BotTriggersTabView,
  type BotGraphHistoryEventCategory,
  type BotGraphHistorySubTab,
} from "./bot-graph-tabs.js";
import { BotTaskFlowView } from "./bot-task-flow-view.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import {
  getTeamCollabHostEntry,
  subscribeBotTasksChanged,
  subscribeTeamBotsChanged,
  useTeamCollabHosts,
} from "./host-registry.js";
import { TEAM_BOT_GRAPH_SCREEN_ID, useTeamCollabTranslation } from "./messages.js";
import { BoundNavHistoryControls } from "./nav-history-controls.js";
import { ActionButton, SegmentedTabs } from "./ui-primitives.js";
import {
  applyCommandCenterCssVars,
  getSidebarPreferences,
  isWebDocumentHidden,
  prefersReducedMotionWeb,
  subscribePrefersReducedMotionWeb,
  subscribeWebEscapeKey,
  subscribeWebKeyShortcut,
  subscribeWebVisibilityChange,
  updateSidebarPreferences,
  useDefaultMemberId,
  useSidebarPreferences,
} from "./web.js";

const COMPACT_HOST_PILL_HIT_SLOP = { top: 10, bottom: 10, left: 4, right: 4 } as const;
const COMPACT_TOGGLE_CHIP_HIT_SLOP = { top: 9, bottom: 9, left: 4, right: 4 } as const;
export const BOT_GRAPH_REFRESH_DEBOUNCE_MS = 400;
export const BOT_GRAPH_FALLBACK_POLL_MS = 20_000;
export const BOT_GRAPH_FALLBACK_POLL_JITTER_MS = 2_000;

const TRUNCATION_LABEL_KEYS: Readonly<
  Record<
    BotGraphTruncationKey,
    | "botGraph.truncatedTasks"
    | "botGraph.truncatedDispatches"
    | "botGraph.truncatedDelegations"
    | "botGraph.truncatedTriggerRuns"
    | "botGraph.truncatedTaskEvents"
  >
> = {
  tasks: "botGraph.truncatedTasks",
  dispatches: "botGraph.truncatedDispatches",
  delegations: "botGraph.truncatedDelegations",
  triggerRuns: "botGraph.truncatedTriggerRuns",
  taskEvents: "botGraph.truncatedTaskEvents",
};

export type BotGraphScreenTab = "topology" | "task_flow" | "triggers" | "history";

function parseInitialViewMode(raw: unknown): BotGraphScreenTab {
  if (raw === "task_flow") return "task_flow";
  if (raw === "triggers") return "triggers";
  if (raw === "history" || raw === "archived" || raw === "history_30d") return "history";
  return "topology";
}

export function buildTabCacheKey(
  hostId: string,
  viewerHostId: string | null,
  actorMemberId: string | null,
  mode: BotGraphTopologyMode,
  includeHidden: boolean,
): string {
  return `${hostId}\0${viewerHostId ?? ""}\0${actorMemberId ?? ""}\0${mode}\0${includeHidden ? "1" : "0"}`;
}

function normalizeRootIdList(
  ids: readonly string[] | null | undefined,
  cap: number = BOT_GRAPH_TASK_FLOW_MAX_ROOTS,
): string[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < ids.length && out.length < cap; i += 1) {
    const clean = typeof ids[i] === "string" ? ids[i]!.trim() : "";
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function parseParamRootTaskIds(params: PluginScreenProps["params"]): string[] {
  const collected: string[] = [];
  const rawList = params.rootTaskIds;
  if (Array.isArray(rawList)) {
    for (let i = 0; i < rawList.length; i += 1) {
      if (typeof rawList[i] === "string") {
        collected.push(rawList[i]!);
      }
    }
  } else if (typeof rawList === "string" && rawList.trim()) {
    const parts = rawList.split(",");
    for (let i = 0; i < parts.length; i += 1) {
      collected.push(parts[i]!);
    }
  }
  if (typeof params.rootTaskId === "string" && params.rootTaskId.trim()) {
    collected.push(params.rootTaskId);
  }
  return normalizeRootIdList(collected, BOT_GRAPH_TASK_FLOW_MAX_ROOTS);
}

function pickDefaultActiveRootTaskIds(choices: readonly BotGraphRootTaskChoice[]): string[] {
  const active = choices.filter((c) => c.activeTasks > 0 || isBotTaskActiveStatus(c.status));
  const pool = active.length > 0 ? active : choices;
  return pool.slice(0, BOT_GRAPH_TASK_FLOW_DEFAULT_ROOTS).map((c) => c.rootTaskId);
}

function mergeRootsWithLru(
  prevIds: readonly string[],
  incomingIds: readonly string[],
  tickMap: Map<string, number>,
  nextTick: () => number,
): string[] {
  const next = normalizeRootIdList(prevIds, BOT_GRAPH_TASK_FLOW_MAX_ROOTS);
  const incoming = normalizeRootIdList(incomingIds, BOT_GRAPH_TASK_FLOW_MAX_ROOTS);
  for (let i = 0; i < incoming.length; i += 1) {
    const id = incoming[i]!;
    if (next.includes(id)) {
      tickMap.set(id, nextTick());
      continue;
    }
    if (next.length < BOT_GRAPH_TASK_FLOW_MAX_ROOTS) {
      next.push(id);
      tickMap.set(id, nextTick());
      continue;
    }
    let lruIdx = 0;
    let minTick = tickMap.get(next[0]!) ?? 0;
    for (let j = 1; j < next.length; j += 1) {
      const candidateTick = tickMap.get(next[j]!) ?? j;
      if (candidateTick < minTick) {
        minTick = candidateTick;
        lruIdx = j;
      }
    }
    const evicted = next[lruIdx]!;
    tickMap.delete(evicted);
    next.splice(lruIdx, 1);
    next.push(id);
    tickMap.set(id, nextTick());
  }
  return next;
}

function getSelectionKey(selection: BotGraphSelection | null): string | null {
  if (!selection) return null;
  if (selection.kind === "edge") return selection.edge.edgeKey;
  if (selection.kind === "task_node") return selection.task.taskId;
  if (selection.kind === "thread") return selection.thread.nodeKey;
  if (selection.kind === "topology_task") return selection.task.nodeKey;
  if (selection.kind === "handoff_target") return selection.target.nodeKey;
  if (selection.kind === "workspace" || selection.kind === "archived_agents") {
    return selection.workspace.nodeKey;
  }
  if (selection.kind === "empty_workspaces") {
    return "empty_workspaces";
  }
  if (selection.kind === "member") return selection.member.nodeKey;
  if (selection.kind === "trigger") return selection.trigger.nodeKey;
  if (selection.kind === "bot") return selection.bot.nodeKey;
  if (selection.kind === "bot_schedules") return `${selection.bot.nodeKey}:schedules`;
  if (selection.kind === "bot_blocked") {
    return selection.focusRootTaskId
      ? `${selection.bot.nodeKey}:blocked:${selection.focusRootTaskId}`
      : `${selection.bot.nodeKey}:blocked`;
  }
  return selection.agent.nodeKey;
}

export function BotGraphScreen({
  theme: hostTheme,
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
  const [themeMode, setThemeMode] = useState<CommandCenterThemeMode>("auto");
  const effectiveIsDark = useMemo(
    () => resolveCommandCenterIsDark(hostTheme, themeMode),
    [hostTheme, themeMode],
  );
  const ccPalette = useMemo(() => buildCommandCenterPalette(effectiveIsDark), [effectiveIsDark]);
  const ccCssVars = useMemo(() => buildCommandCenterCssVars(ccPalette), [ccPalette]);
  const theme = useMemo(
    () => buildCommandCenterThemeOverride(hostTheme, ccPalette),
    [hostTheme, ccPalette],
  );
  const [delegateModalOpen, setDelegateModalOpen] = useState(false);
  const [toastState, setToastState] = useState<{
    tone: "ok" | "warn" | "bad";
    message: string;
  } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenRootRef = useRef<unknown>(null);

  const showCommandCenterToast = useCallback(
    (next: { tone: "ok" | "warn" | "bad"; message: string }) => {
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
      setToastState(next);
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = null;
        if (mountedRef.current) {
          setToastState(null);
        }
      }, 4200);
    },
    [],
  );

  useEffect(() => {
    applyCommandCenterCssVars(screenRootRef.current, ccCssVars, effectiveIsDark);
  }, [ccCssVars, effectiveIsDark]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  const hosts = useTeamCollabHosts();
  const paseoHosts = useHosts();
  const hostSettingsState = useSettings(teamCollabSettings);
  const [defaultMemberId] = useDefaultMemberId();
  const [sidebarPrefs] = useSidebarPreferences();

  const paramHostId =
    typeof params.hostId === "string" && params.hostId.trim() ? params.hostId.trim() : null;
  const paramActorMemberId =
    typeof params.actorMemberId === "string" && params.actorMemberId.trim()
      ? params.actorMemberId.trim()
      : null;
  const paramRootTaskIds = useMemo(() => parseParamRootTaskIds(params), [params]);
  const paramRootTaskIdsKey = paramRootTaskIds.join("\u0000");
  const paramTaskId =
    typeof params.taskId === "string" && params.taskId.trim() ? params.taskId.trim() : null;
  const paramFocusBotId =
    typeof params.focusBotId === "string" && params.focusBotId.trim()
      ? params.focusBotId.trim()
      : null;

  const effectiveActorMemberId = defaultMemberId ?? paramActorMemberId;
  const show30dOverlay = sidebarPrefs.botGraphShowHistory30d;

  const [selectedHostId, setSelectedHostId] = useState<string>(
    () => paramHostId ?? host?.id ?? hosts[0]?.hostId ?? "",
  );
  const [viewMode, setViewMode] = useState<BotGraphScreenTab>(() =>
    parseInitialViewMode(params.tab),
  );
  const [futureViewMode, setFutureViewMode] = useState<BotGraphFutureViewMode>(() =>
    BotGraphFutureViewModeSchema.catch("indicator").parse(params.viewMode),
  );
  const [ecoViewMode, setEcoViewMode] = useState<"map" | "list" | undefined>(() => {
    if (params.ecoView === "map") return "map";
    if (params.ecoView === "list") return "list";
    return undefined;
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(() => params.mobileMenu === "1");
  const [mobileTruncExpanded, setMobileTruncExpanded] = useState(true);
  useEffect(() => {
    return subscribeWebKeyShortcut("n", () => setDelegateModalOpen(true), {
      disabled: delegateModalOpen || mobileMenuOpen,
    });
  }, [delegateModalOpen, mobileMenuOpen]);
  const [mobileLivePane, setMobileLivePane] = useState<MobileLivePane>(() => {
    const raw = params.livePane;
    if (raw === "tasks") return "tasks";
    if (raw === "eco" || raw === "views") return "eco";
    if (raw === "flow" || raw === "hierarchy") return "flow";
    if (raw === "office") return "office";
    if (params.viewMode === "office") return "office";
    if (params.ecoView === "map" || params.ecoView === "list") return "eco";
    return "tasks";
  });
  const [liveGroupBy, setLiveGroupBy] = useState<CommandCenterGroupBy>("status");
  const [liveShowLegend, setLiveShowLegend] = useState(false);
  const [liveSystemReducedMotion, setLiveSystemReducedMotion] = useState<boolean>(() =>
    prefersReducedMotionWeb(),
  );
  const [liveUserMotionOverride, setLiveUserMotionOverride] = useState<boolean | null>(null);
  useEffect(() => {
    setLiveSystemReducedMotion(prefersReducedMotionWeb());
    return subscribePrefersReducedMotionWeb((reduced) => {
      setLiveSystemReducedMotion(reduced);
      if (reduced) {
        setLiveUserMotionOverride(null);
      }
    });
  }, []);
  const liveMotionEnabled = liveUserMotionOverride ?? !liveSystemReducedMotion;
  // Clear lingering toast when switching between Eco / Flow / Office views
  useEffect(() => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToastState(null);
  }, [futureViewMode, mobileLivePane]);
  const [historySubTab, setHistorySubTab] = useState<BotGraphHistorySubTab>(() =>
    params.tab === "archived" ? "archived" : "events_30d",
  );
  const [historyEventFilter, setHistoryEventFilter] = useState<BotGraphHistoryEventCategory>("all");
  const [selectedRootTaskIds, setSelectedRootTaskIds] = useState<string[]>(() => {
    const initHostId = paramHostId ?? host?.id ?? hosts[0]?.hostId ?? "";
    const saved = initHostId
      ? normalizeRootIdList(sidebarPrefs.botGraphLastRootTaskIdsByHost[initHostId])
      : [];
    if (paramRootTaskIds.length > 0) {
      let seedTick = 100;
      const seedMap = new Map<string, number>();
      saved.forEach((id, idx) => {
        seedMap.set(id, idx);
      });
      return mergeRootsWithLru(saved, paramRootTaskIds, seedMap, () => ++seedTick);
    }
    return saved;
  });
  const [maxRootsHintVisible, setMaxRootsHintVisible] = useState(false);
  const [layoutMode, setLayoutMode] = useState<BotGraphTaskFlowLayoutMode>("swimlane");
  const [focusRootTaskIds, setFocusRootTaskIds] = useState<string[]>(() => [...paramRootTaskIds]);
  const [pendingHighlightTaskId, setPendingHighlightTaskId] = useState<string | null>(paramTaskId);
  const [selection, setSelection] = useState<BotGraphSelection | null>(null);
  const [pendingBlockedRetries, setPendingBlockedRetries] = useState<
    Record<string, PendingBlockedRetryEntry>
  >({});
  const [dispatchedBlockedThreads, setDispatchedBlockedThreads] = useState<
    Record<string, DispatchedBlockedThreadEntry>
  >({});

  const [topology, setTopology] = useState<BotGraphTopologyPayload | null>(null);
  const topologyRef = useRef<BotGraphTopologyPayload | null>(null);
  topologyRef.current = topology;
  const [triggersTopology, setTriggersTopology] = useState<BotGraphTopologyPayload | null>(null);
  const [historyEventsState, setHistoryEventsState] = useState<{
    key: string;
    payload: BotGraphTopologyPayload;
  } | null>(null);
  const [archivedTopology, setArchivedTopology] = useState<BotGraphTopologyPayload | null>(null);
  const [flow, setFlow] = useState<BotGraphTaskFlowPayload | null>(null);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [showIdleBots, setShowIdleBots] = useState(false);
  const [showFilterPopover, setShowFilterPopover] = useState(false);
  const [showTruncatedPopover, setShowTruncatedPopover] = useState(false);
  const [loadingTopo, setLoadingTopo] = useState(false);
  const [loadingTab, setLoadingTab] = useState(false);
  const [loadingFlow, setLoadingFlow] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [tabErrorMsg, setTabErrorMsg] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(layout.compact ? 360 : 1200);

  const mountedRef = useRef(true);
  const topoSeqRef = useRef(0);
  const tabSeqRef = useRef(0);
  const flowSeqRef = useRef(0);
  const cacheEpochRef = useRef(0);
  const identityEpochRef = useRef(0);
  const inFlightRefreshCountRef = useRef(0);
  const pendingVisibleCatchUpRef = useRef(false);
  const refreshActiveTabRef = useRef<() => void>(() => {});
  const tabCacheRef = useRef<Map<string, BotGraphTopologyPayload>>(new Map());
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetFallbackTimerRef = useRef<() => void>(() => {});
  const clearFallbackTimerRef = useRef<() => void>(() => {});
  const rootFocusTickRef = useRef(100);
  const rootFocusTickByIdRef = useRef<Map<string, number>>(new Map());
  const userTouchedRootsRef = useRef(paramRootTaskIds.length > 0);
  const didMountParamsSyncRef = useRef(false);

  const selectedRootTaskIdsRef = useRef<string[]>(selectedRootTaskIds);
  selectedRootTaskIdsRef.current = selectedRootTaskIds;
  const focusRootTaskIdsRef = useRef<string[]>(focusRootTaskIds);
  focusRootTaskIdsRef.current = focusRootTaskIds;
  const paramRootTaskIdsRef = useRef<string[]>(paramRootTaskIds);
  paramRootTaskIdsRef.current = paramRootTaskIds;

  const selectedRootTaskIdsKey = selectedRootTaskIds.join("\u0000");
  const focusRootTaskIdsKey = focusRootTaskIds.join("\u0000");

  const nextFocusTick = useCallback(() => {
    rootFocusTickRef.current += 1;
    return rootFocusTickRef.current;
  }, []);

  const touchRootFocusTicks = useCallback(
    (ids: readonly string[]) => {
      ids.forEach((id) => {
        rootFocusTickByIdRef.current.set(id, nextFocusTick());
      });
    },
    [nextFocusTick],
  );

  const persistRootTaskIdsForHost = useCallback((hostId: string, ids: readonly string[]) => {
    const cleanHost = hostId.trim();
    if (!cleanHost) return;
    const cleanIds = normalizeRootIdList(ids, BOT_GRAPH_TASK_FLOW_MAX_ROOTS);
    updateSidebarPreferences((prev) => {
      const nextMap = { ...prev.botGraphLastRootTaskIdsByHost };
      if (cleanIds.length > 0) {
        nextMap[cleanHost] = cleanIds;
      } else {
        delete nextMap[cleanHost];
      }
      return { botGraphLastRootTaskIdsByHost: nextMap };
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (selectedRootTaskIdsRef.current.length > 0 && rootFocusTickByIdRef.current.size === 0) {
      selectedRootTaskIdsRef.current.forEach((id, idx) => {
        rootFocusTickByIdRef.current.set(id, idx);
      });
    }
    return () => {
      mountedRef.current = false;
      pendingVisibleCatchUpRef.current = false;
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      clearFallbackTimerRef.current();
    };
  }, []);

  useEffect(() => {
    if (paramHostId) {
      setSelectedHostId(paramHostId);
    }
  }, [paramHostId]);

  const resolvedHostId = useMemo(() => {
    if (selectedHostId && getTeamCollabHostEntry(selectedHostId)) {
      return selectedHostId;
    }
    if (host?.id && getTeamCollabHostEntry(host.id)) {
      return host.id;
    }
    return hosts[0]?.hostId ?? host?.id ?? "";
  }, [selectedHostId, host?.id, hosts]);

  const activeHostEntry = useMemo(
    () => (resolvedHostId ? getTeamCollabHostEntry(resolvedHostId) : null),
    [hosts, resolvedHostId],
  );

  const viewerHostId = useMemo(() => host?.id?.trim() || null, [host?.id]);
  const prevHostIdRef = useRef<string>(resolvedHostId);
  const prevActorMemberIdRef = useRef<string | null>(effectiveActorMemberId);
  const identityKey = `${resolvedHostId}\0${viewerHostId ?? ""}\0${effectiveActorMemberId ?? ""}`;
  const prevIdentityKeyRef = useRef<string>(identityKey);
  useEffect(() => {
    if (prevIdentityKeyRef.current === identityKey) {
      return;
    }
    const hostChanged = prevHostIdRef.current !== resolvedHostId;
    prevIdentityKeyRef.current = identityKey;
    prevHostIdRef.current = resolvedHostId;
    prevActorMemberIdRef.current = effectiveActorMemberId;
    identityEpochRef.current += 1;
    inFlightRefreshCountRef.current = 0;
    pendingVisibleCatchUpRef.current = false;
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    clearFallbackTimerRef.current();
    topoSeqRef.current += 1;
    tabSeqRef.current += 1;
    flowSeqRef.current += 1;
    cacheEpochRef.current += 1;
    tabCacheRef.current.clear();

    setSelection(null);
    setFlow(null);
    topologyRef.current = null;
    setTopology(null);
    setTriggersTopology(null);
    setHistoryEventsState(null);
    setArchivedTopology(null);
    setErrorMsg(null);
    setTabErrorMsg(null);
    setLoadingTab(false);
    setShowTruncatedPopover(false);
    setShowFilterPopover(false);
    setMaxRootsHintVisible(false);

    if (hostChanged) {
      userTouchedRootsRef.current = false;
      rootFocusTickByIdRef.current.clear();
      const matchesParamHost = Boolean(paramHostId && paramHostId === resolvedHostId);
      const savedForNext = resolvedHostId
        ? normalizeRootIdList(getSidebarPreferences().botGraphLastRootTaskIdsByHost[resolvedHostId])
        : [];
      let nextSelected = savedForNext;
      if (matchesParamHost && paramRootTaskIds.length > 0) {
        userTouchedRootsRef.current = true;
        savedForNext.forEach((id, idx) => {
          rootFocusTickByIdRef.current.set(id, idx);
        });
        nextSelected = mergeRootsWithLru(
          savedForNext,
          paramRootTaskIds,
          rootFocusTickByIdRef.current,
          nextFocusTick,
        );
      } else {
        touchRootFocusTicks(savedForNext);
      }
      setSelectedRootTaskIds(nextSelected);
      selectedRootTaskIdsRef.current = nextSelected;
      const nextFocus = matchesParamHost ? [...paramRootTaskIds] : [];
      setFocusRootTaskIds(nextFocus);
      focusRootTaskIdsRef.current = nextFocus;
      setPendingHighlightTaskId(matchesParamHost ? paramTaskId : null);
    }
  }, [
    identityKey,
    resolvedHostId,
    effectiveActorMemberId,
    paramHostId,
    paramRootTaskIds,
    paramFocusBotId,
    paramTaskId,
    nextFocusTick,
    touchRootFocusTicks,
  ]);

  // Sync device preferences hydrated asynchronously after mount
  const savedRootsForHost = useMemo(
    () =>
      resolvedHostId
        ? normalizeRootIdList(sidebarPrefs.botGraphLastRootTaskIdsByHost[resolvedHostId])
        : [],
    [resolvedHostId, sidebarPrefs.botGraphLastRootTaskIdsByHost],
  );
  const savedRootsKey = savedRootsForHost.join("\u0000");

  useEffect(() => {
    if (
      userTouchedRootsRef.current ||
      paramRootTaskIds.length > 0 ||
      savedRootsForHost.length === 0 ||
      savedRootsKey === selectedRootTaskIdsKey
    ) {
      return;
    }
    rootFocusTickByIdRef.current.clear();
    touchRootFocusTicks(savedRootsForHost);
    selectedRootTaskIdsRef.current = savedRootsForHost;
    setSelectedRootTaskIds(savedRootsForHost);
  }, [
    savedRootsForHost,
    savedRootsKey,
    selectedRootTaskIdsKey,
    paramRootTaskIds.length,
    touchRootFocusTicks,
  ]);

  // Sync external route param updates after mount
  useEffect(() => {
    if (!didMountParamsSyncRef.current) {
      didMountParamsSyncRef.current = true;
      return;
    }
    if (params.tab) {
      setViewMode(parseInitialViewMode(params.tab));
      if (params.tab === "archived") {
        setHistorySubTab("archived");
      } else if (params.tab === "history" || params.tab === "history_30d") {
        setHistorySubTab("events_30d");
      }
    }
    if (params.viewMode !== undefined) {
      const parsedViewMode = BotGraphFutureViewModeSchema.safeParse(params.viewMode);
      setFutureViewMode(parsedViewMode.success ? parsedViewMode.data : "indicator");
    }
    if (params.ecoView === "list" || params.ecoView === "map") {
      setEcoViewMode(params.ecoView);
    }
    const nextParamRoots = paramRootTaskIdsRef.current;
    if (nextParamRoots.length > 0) {
      userTouchedRootsRef.current = true;
      const merged = mergeRootsWithLru(
        selectedRootTaskIdsRef.current,
        nextParamRoots,
        rootFocusTickByIdRef.current,
        nextFocusTick,
      );
      selectedRootTaskIdsRef.current = merged;
      setSelectedRootTaskIds(merged);
      persistRootTaskIdsForHost(prevHostIdRef.current, merged);
      setFocusRootTaskIds([...nextParamRoots]);
      focusRootTaskIdsRef.current = [...nextParamRoots];
    }
    if (paramTaskId) {
      setPendingHighlightTaskId(paramTaskId);
    }
  }, [
    params.tab,
    params.viewMode,
    params.ecoView,
    paramRootTaskIdsKey,
    paramTaskId,
    nextFocusTick,
    persistRootTaskIdsForHost,
  ]);

  const loadTopology = useCallback(
    async (options?: { force?: boolean }) => {
      const seq = ++topoSeqRef.current;
      if (!activeHostEntry?.getBotTopology) {
        setTopology(null);
        setLoadingTopo(false);
        return;
      }
      const mode: BotGraphTopologyMode = "live";
      const curFocusRoots = focusRootTaskIdsRef.current;
      const cacheKey = buildTabCacheKey(
        resolvedHostId,
        viewerHostId,
        effectiveActorMemberId,
        mode,
        includeHidden,
      );
      const canUseCache = !options?.force && curFocusRoots.length === 0;
      if (canUseCache) {
        const cached = tabCacheRef.current.get(cacheKey);
        if (cached) {
          setTopology(cached);
          setLoadingTopo(false);
          setErrorMsg(null);
          return;
        }
      } else if (options?.force) {
        tabCacheRef.current.delete(cacheKey);
      }
      const hostAtStart = resolvedHostId;
      const actorAtStart = effectiveActorMemberId;
      const epochAtStart = cacheEpochRef.current;
      const identityEpochAtStart = identityEpochRef.current;
      inFlightRefreshCountRef.current += 1;
      setLoadingTopo(true);
      setErrorMsg(null);
      try {
        const payload = await activeHostEntry.getBotTopology({
          actorMemberId: effectiveActorMemberId,
          viewerHostId,
          mode,
          includeHidden,
          includeHistory30d: false,
          ...(curFocusRoots.length > 0
            ? { focusRootTaskId: curFocusRoots[0], focusRootTaskIds: [...curFocusRoots] }
            : {}),
        });
        if (!mountedRef.current || seq !== topoSeqRef.current) return;
        if (
          curFocusRoots.length === 0 &&
          epochAtStart === cacheEpochRef.current &&
          hostAtStart === prevHostIdRef.current &&
          actorAtStart === prevActorMemberIdRef.current
        ) {
          tabCacheRef.current.set(cacheKey, payload);
        }
        setTopology(payload);
        if (
          !userTouchedRootsRef.current &&
          selectedRootTaskIdsRef.current.length === 0 &&
          payload.rootTaskChoices.length > 0
        ) {
          const savedNow = normalizeRootIdList(
            getSidebarPreferences().botGraphLastRootTaskIdsByHost[resolvedHostId],
          );
          const autoIds =
            savedNow.length > 0 ? savedNow : pickDefaultActiveRootTaskIds(payload.rootTaskChoices);
          if (autoIds.length > 0) {
            touchRootFocusTicks(autoIds);
            selectedRootTaskIdsRef.current = autoIds;
            setSelectedRootTaskIds(autoIds);
          }
        }
      } catch (err) {
        if (!mountedRef.current || seq !== topoSeqRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (identityEpochAtStart === identityEpochRef.current) {
          inFlightRefreshCountRef.current = Math.max(0, inFlightRefreshCountRef.current - 1);
          if (inFlightRefreshCountRef.current === 0 && mountedRef.current) {
            if (pendingVisibleCatchUpRef.current && !isWebDocumentHidden()) {
              pendingVisibleCatchUpRef.current = false;
              refreshActiveTabRef.current();
            } else {
              resetFallbackTimerRef.current();
            }
          }
        }
        if (mountedRef.current && seq === topoSeqRef.current) {
          setLoadingTopo(false);
        }
      }
    },
    [
      activeHostEntry,
      effectiveActorMemberId,
      includeHidden,
      resolvedHostId,
      touchRootFocusTicks,
      viewerHostId,
    ],
  );

  const currentHistoryKey = useMemo(
    () =>
      buildTabCacheKey(
        resolvedHostId,
        viewerHostId,
        effectiveActorMemberId,
        "history_30d",
        includeHidden,
      ),
    [resolvedHostId, viewerHostId, effectiveActorMemberId, includeHidden],
  );
  const historyEventsTopology =
    historyEventsState?.key === currentHistoryKey ? historyEventsState.payload : null;

  const loadTabTopology = useCallback(
    async (mode: "triggers" | "history_30d" | "archived", options?: { force?: boolean }) => {
      const seq = ++tabSeqRef.current;
      const cacheKey = buildTabCacheKey(
        resolvedHostId,
        viewerHostId,
        effectiveActorMemberId,
        mode,
        includeHidden,
      );
      const setTarget = (payload: BotGraphTopologyPayload | null) => {
        if (mode === "triggers") {
          setTriggersTopology(payload);
        } else if (mode === "archived") {
          setArchivedTopology(payload);
        } else {
          setHistoryEventsState(payload ? { key: cacheKey, payload } : null);
        }
      };
      if (!activeHostEntry?.getBotTopology) {
        setTarget(null);
        setLoadingTab(false);
        return;
      }
      if (options?.force) {
        tabCacheRef.current.delete(cacheKey);
      } else {
        const cached = tabCacheRef.current.get(cacheKey);
        if (cached) {
          setTarget(cached);
          setLoadingTab(false);
          setTabErrorMsg(null);
          return;
        }
      }
      const hostAtStart = resolvedHostId;
      const actorAtStart = effectiveActorMemberId;
      const epochAtStart = cacheEpochRef.current;
      const identityEpochAtStart = identityEpochRef.current;
      inFlightRefreshCountRef.current += 1;
      setLoadingTab(true);
      setTabErrorMsg(null);
      try {
        const payload = await activeHostEntry.getBotTopology({
          actorMemberId: effectiveActorMemberId,
          viewerHostId,
          mode,
          includeHidden,
          includeHistory30d: mode === "history_30d" || mode === "archived",
        });
        if (!mountedRef.current || seq !== tabSeqRef.current) return;
        if (
          epochAtStart === cacheEpochRef.current &&
          hostAtStart === prevHostIdRef.current &&
          actorAtStart === prevActorMemberIdRef.current
        ) {
          tabCacheRef.current.set(cacheKey, payload);
        }
        setTarget(payload);
      } catch (err) {
        if (!mountedRef.current || seq !== tabSeqRef.current) return;
        setTabErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (identityEpochAtStart === identityEpochRef.current) {
          inFlightRefreshCountRef.current = Math.max(0, inFlightRefreshCountRef.current - 1);
          if (inFlightRefreshCountRef.current === 0 && mountedRef.current) {
            if (pendingVisibleCatchUpRef.current && !isWebDocumentHidden()) {
              pendingVisibleCatchUpRef.current = false;
              refreshActiveTabRef.current();
            } else {
              resetFallbackTimerRef.current();
            }
          }
        }
        if (mountedRef.current && seq === tabSeqRef.current) {
          setLoadingTab(false);
        }
      }
    },
    [activeHostEntry, effectiveActorMemberId, includeHidden, resolvedHostId, viewerHostId],
  );

  const loadTaskFlow = useCallback(
    async (rootIds: readonly string[]) => {
      const seq = ++flowSeqRef.current;
      const cleanIds = normalizeRootIdList(rootIds, BOT_GRAPH_TASK_FLOW_MAX_ROOTS);
      if (!activeHostEntry?.getBotTaskFlow || cleanIds.length === 0) {
        setFlow(null);
        setLoadingFlow(false);
        return;
      }
      const identityEpochAtStart = identityEpochRef.current;
      inFlightRefreshCountRef.current += 1;
      setLoadingFlow(true);
      setErrorMsg(null);
      try {
        const payload = await activeHostEntry.getBotTaskFlow({
          actorMemberId: effectiveActorMemberId,
          rootTaskId: cleanIds[0],
          rootTaskIds: cleanIds,
        });
        if (!mountedRef.current || seq !== flowSeqRef.current) return;
        setFlow(payload);
      } catch (err) {
        if (!mountedRef.current || seq !== flowSeqRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (identityEpochAtStart === identityEpochRef.current) {
          inFlightRefreshCountRef.current = Math.max(0, inFlightRefreshCountRef.current - 1);
          if (inFlightRefreshCountRef.current === 0 && mountedRef.current) {
            if (pendingVisibleCatchUpRef.current && !isWebDocumentHidden()) {
              pendingVisibleCatchUpRef.current = false;
              refreshActiveTabRef.current();
            } else {
              resetFallbackTimerRef.current();
            }
          }
        }
        if (mountedRef.current && seq === flowSeqRef.current) {
          setLoadingFlow(false);
        }
      }
    },
    [activeHostEntry, effectiveActorMemberId],
  );

  useEffect(() => {
    if (viewMode === "topology" || (viewMode === "task_flow" && !topologyRef.current)) {
      void loadTopology();
    }
  }, [viewMode, loadTopology, focusRootTaskIdsKey]);

  useEffect(() => {
    if (viewMode === "triggers") {
      void loadTabTopology("triggers");
    } else if (viewMode === "history") {
      void loadTabTopology(historySubTab === "archived" ? "archived" : "history_30d");
    } else if (viewMode === "topology" && show30dOverlay) {
      void loadTabTopology("history_30d");
    }
  }, [viewMode, historySubTab, show30dOverlay, loadTabTopology]);

  useEffect(() => {
    if (viewMode === "task_flow") {
      void loadTaskFlow(selectedRootTaskIdsRef.current);
    }
  }, [viewMode, selectedRootTaskIdsKey, loadTaskFlow]);

  const refreshActiveTab = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    clearFallbackTimerRef.current();
    tabCacheRef.current.clear();
    cacheEpochRef.current += 1;
    if (viewMode === "triggers") {
      void loadTabTopology("triggers", { force: true });
      return;
    }
    if (viewMode === "history") {
      void loadTabTopology(historySubTab === "archived" ? "archived" : "history_30d", {
        force: true,
      });
      return;
    }
    void loadTopology({ force: true });
    if (viewMode === "topology" && show30dOverlay) {
      void loadTabTopology("history_30d", { force: true });
    }
    if (viewMode === "task_flow" && selectedRootTaskIdsRef.current.length > 0) {
      void loadTaskFlow(selectedRootTaskIdsRef.current);
    }
  }, [viewMode, historySubTab, show30dOverlay, loadTabTopology, loadTopology, loadTaskFlow]);

  const hasTopologyApi = Boolean(activeHostEntry?.getBotTopology);

  useEffect(() => {
    if (viewMode !== "task_flow" || !pendingHighlightTaskId || !flow) {
      return;
    }
    const matched = flow.tasks.find((task) => task.taskId === pendingHighlightTaskId);
    if (matched) {
      setSelection({ kind: "task_node", task: matched });
      setPendingHighlightTaskId(null);
    }
  }, [viewMode, pendingHighlightTaskId, flow]);

  useEffect(() => {
    const clearFallbackTimer = () => {
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
    };
    const scheduleFallbackTimer = () => {
      clearFallbackTimer();
      if (!mountedRef.current || !hasTopologyApi || isWebDocumentHidden()) {
        return;
      }
      const jitterMs = Math.floor(Math.random() * (BOT_GRAPH_FALLBACK_POLL_JITTER_MS + 1));
      fallbackTimerRef.current = setTimeout(() => {
        fallbackTimerRef.current = null;
        if (!mountedRef.current || !hasTopologyApi || isWebDocumentHidden()) {
          return;
        }
        if (inFlightRefreshCountRef.current > 0) {
          scheduleFallbackTimer();
          return;
        }
        refreshActiveTab();
      }, BOT_GRAPH_FALLBACK_POLL_MS + jitterMs);
    };
    clearFallbackTimerRef.current = clearFallbackTimer;
    resetFallbackTimerRef.current = scheduleFallbackTimer;
    refreshActiveTabRef.current = refreshActiveTab;

    scheduleFallbackTimer();

    const scheduleRefresh = () => {
      if (!mountedRef.current || !hasTopologyApi || isWebDocumentHidden()) {
        return;
      }
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        if (!mountedRef.current || !hasTopologyApi || isWebDocumentHidden()) return;
        refreshActiveTab();
      }, BOT_GRAPH_REFRESH_DEBOUNCE_MS);
    };
    const unsubscribeTasks = subscribeBotTasksChanged(scheduleRefresh);
    const unsubscribeBots = subscribeTeamBotsChanged(scheduleRefresh);
    const unsubscribeVisibility = subscribeWebVisibilityChange(
      () => {
        if (!mountedRef.current || !hasTopologyApi) return;
        if (refreshTimerRef.current !== null) {
          clearTimeout(refreshTimerRef.current);
          refreshTimerRef.current = null;
        }
        if (inFlightRefreshCountRef.current === 0) {
          pendingVisibleCatchUpRef.current = false;
          refreshActiveTab();
          if (inFlightRefreshCountRef.current === 0) {
            scheduleFallbackTimer();
          }
        } else {
          pendingVisibleCatchUpRef.current = true;
        }
      },
      () => {
        clearFallbackTimer();
        if (refreshTimerRef.current !== null) {
          clearTimeout(refreshTimerRef.current);
          refreshTimerRef.current = null;
        }
      },
    );
    return () => {
      unsubscribeTasks();
      unsubscribeBots();
      unsubscribeVisibility();
      clearFallbackTimer();
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [hasTopologyApi, identityKey, refreshActiveTab]);

  const handleToggleRootTask = useCallback(
    (rootTaskId: string) => {
      const cleanId = rootTaskId.trim();
      if (!cleanId) return;
      userTouchedRootsRef.current = true;
      const prev = selectedRootTaskIdsRef.current;
      if (prev.includes(cleanId)) {
        const next = prev.filter((id) => id !== cleanId);
        rootFocusTickByIdRef.current.delete(cleanId);
        setMaxRootsHintVisible(false);
        selectedRootTaskIdsRef.current = next;
        setSelectedRootTaskIds(next);
        persistRootTaskIdsForHost(resolvedHostId, next);
        setPendingHighlightTaskId(null);
        setSelection((cur) =>
          cur?.kind === "task_node" && cur.task.rootTaskId === cleanId ? null : cur,
        );
        return;
      }
      if (prev.length >= BOT_GRAPH_TASK_FLOW_MAX_ROOTS) {
        setMaxRootsHintVisible(true);
        return;
      }
      const next = [...prev, cleanId];
      rootFocusTickByIdRef.current.set(cleanId, nextFocusTick());
      setMaxRootsHintVisible(false);
      selectedRootTaskIdsRef.current = next;
      setSelectedRootTaskIds(next);
      persistRootTaskIdsForHost(resolvedHostId, next);
      setPendingHighlightTaskId(null);
    },
    [resolvedHostId, persistRootTaskIdsForHost, nextFocusTick],
  );

  const handleRemoveRootTask = useCallback(
    (rootTaskId: string) => {
      const cleanId = rootTaskId.trim();
      if (!cleanId) return;
      userTouchedRootsRef.current = true;
      const prev = selectedRootTaskIdsRef.current;
      if (!prev.includes(cleanId)) return;
      const next = prev.filter((id) => id !== cleanId);
      rootFocusTickByIdRef.current.delete(cleanId);
      setMaxRootsHintVisible(false);
      selectedRootTaskIdsRef.current = next;
      setSelectedRootTaskIds(next);
      persistRootTaskIdsForHost(resolvedHostId, next);
      setPendingHighlightTaskId(null);
      setSelection((cur) =>
        cur?.kind === "task_node" && cur.task.rootTaskId === cleanId ? null : cur,
      );
    },
    [resolvedHostId, persistRootTaskIdsForHost],
  );

  const handleOpenTaskFlow = useCallback(
    (rootTaskIdOrIds: string | readonly string[], taskId?: string | null) => {
      const incoming = normalizeRootIdList(
        Array.isArray(rootTaskIdOrIds) ? rootTaskIdOrIds : [rootTaskIdOrIds],
        BOT_GRAPH_TASK_FLOW_MAX_ROOTS,
      );
      if (incoming.length === 0) return;
      userTouchedRootsRef.current = true;
      const next = mergeRootsWithLru(
        selectedRootTaskIdsRef.current,
        incoming,
        rootFocusTickByIdRef.current,
        nextFocusTick,
      );
      selectedRootTaskIdsRef.current = next;
      setSelectedRootTaskIds(next);
      persistRootTaskIdsForHost(resolvedHostId, next);
      setMaxRootsHintVisible(false);
      setPendingHighlightTaskId(taskId?.trim() || null);
      setViewMode("task_flow");
      setSelection(null);
    },
    [resolvedHostId, persistRootTaskIdsForHost, nextFocusTick],
  );

  const handleLocateInTopology = useCallback(
    (loc: {
      rootTaskId?: string | null;
      rootTaskIds?: readonly string[] | null;
      nodeKey?: string | null;
    }) => {
      let nextFocusRoots: string[] = [];
      if (loc.rootTaskIds && loc.rootTaskIds.length > 0) {
        nextFocusRoots = normalizeRootIdList(loc.rootTaskIds, BOT_GRAPH_TASK_FLOW_MAX_ROOTS);
      } else if (loc.rootTaskId?.trim()) {
        nextFocusRoots = [loc.rootTaskId.trim()];
      }
      setFocusRootTaskIds(nextFocusRoots);
      focusRootTaskIdsRef.current = nextFocusRoots;
      setPendingHighlightTaskId(null);
      setViewMode("topology");
      setMobileLivePane((cur) => (cur === "tasks" ? "eco" : cur));
      setSelection(null);
    },
    [],
  );

  const handleCanvasLayout = useCallback((ev: LayoutChangeEvent) => {
    const nextWidth = Math.round(ev.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setContainerWidth(nextWidth);
    }
  }, []);

  const needsReplySummary = useMemo(
    () => (topology ? computeTopologyNeedsReplySummary(topology) : null),
    [topology],
  );
  const waitingPermissionSummary = useMemo(
    () => (topology ? computeTopologyWaitingPermissionSummary(topology) : null),
    [topology],
  );
  const liveWorkspacesResult = useMemo(
    () =>
      topology ? filterLiveWorkspaces(topology.workspaceGroups) : { visible: [], omittedCount: 0 },
    [topology],
  );
  const liveRunningCount = useMemo(
    () => computeLiveRunningAgentCount(liveWorkspacesResult.visible),
    [liveWorkspacesResult.visible],
  );
  const liveRunningBotsCount = useMemo(
    () => (topology ? topology.bots.filter((b) => b.status === "running").length : 0),
    [topology],
  );
  const liveP0Items = useMemo(() => (topology ? extractLiveP0Items(topology) : []), [topology]);
  const liveIdleBotsCount = useMemo(
    () =>
      topology
        ? topology.bots.filter((b) => isSilentIdleBot(b, liveWorkspacesResult.visible)).length
        : 0,
    [topology, liveWorkspacesResult.visible],
  );
  const activeTruncationKeys = useMemo(
    () => getActiveTopologyTruncationKeys(topology?.truncated),
    [topology?.truncated],
  );
  const droppedCounts = topology?.droppedCounts;
  const droppedActiveCount = topology?.droppedActiveCount ?? 0;

  const isMobileCompact = layout.compact || containerWidth < 640;
  const viewOptions = useMemo(() => {
    const pendingBadge = needsReplySummary?.threadCount ?? 0;
    const flowBadge = topology?.rootTaskChoices.length ?? 0;
    const triggerPool = triggersTopology?.triggers ?? topology?.triggers ?? [];
    const triggersBadge = triggerPool.filter((tr) => tr.sourceKind !== "task_reconcile").length;
    // Do NOT borrow omittedEmptyWorkspaces before archivedTopology is loaded.
    const historyBadge = archivedTopology ? archivedTopology.workspaceGroups.length : 0;
    return [
      {
        value: "topology" as const,
        label: t(isMobileCompact ? "botGraph.tabTopologyShort" : "botGraph.tabTopology"),
        badge: pendingBadge > 0 ? pendingBadge : undefined,
        badgeTone: pendingBadge > 0 ? ("warning" as const) : ("default" as const),
      },
      {
        value: "task_flow" as const,
        label: t(isMobileCompact ? "botGraph.tabTaskFlowShort" : "botGraph.tabTaskFlow"),
        badge: flowBadge > 0 ? flowBadge : undefined,
      },
      {
        value: "triggers" as const,
        label: t(isMobileCompact ? "botGraph.tabTriggersShort" : "botGraph.tabTriggers"),
        badge: triggersBadge > 0 ? triggersBadge : undefined,
      },
      {
        value: "history" as const,
        label: t(isMobileCompact ? "botGraph.tabHistoryShort" : "botGraph.tabHistory"),
        badge: historyBadge > 0 ? historyBadge : undefined,
      },
    ];
  }, [
    t,
    isMobileCompact,
    needsReplySummary?.threadCount,
    topology,
    triggersTopology?.triggers,
    archivedTopology,
  ]);

  const handleJumpFromTruncation = useCallback(
    (key: BotGraphTruncationKey) => {
      setShowTruncatedPopover(false);
      setSelection(null);
      setPendingHighlightTaskId(null);
      if (key === "triggerRuns") {
        setViewMode("triggers");
        return;
      }
      if (key === "taskEvents") {
        setHistorySubTab("events_30d");
        setHistoryEventFilter("all");
        setViewMode("history");
        return;
      }
      if (key === "dispatches") {
        setHistorySubTab("events_30d");
        setHistoryEventFilter("dispatch");
        setViewMode("history");
        return;
      }
      if (key === "delegations") {
        setHistorySubTab("events_30d");
        setHistoryEventFilter("delegation");
        setViewMode("history");
        return;
      }
      setViewMode("task_flow");
      if (
        selectedRootTaskIdsRef.current.length === 0 &&
        topology &&
        topology.rootTaskChoices.length > 0
      ) {
        const autoIds = pickDefaultActiveRootTaskIds(topology.rootTaskChoices);
        if (autoIds.length > 0) {
          touchRootFocusTicks(autoIds);
          selectedRootTaskIdsRef.current = autoIds;
          setSelectedRootTaskIds(autoIds);
        }
      }
    },
    [topology, touchRootFocusTicks],
  );

  useEffect(() => {
    if (activeTruncationKeys.length === 0 && showTruncatedPopover) {
      setShowTruncatedPopover(false);
    }
  }, [activeTruncationKeys.length, showTruncatedPopover]);

  useEffect(() => {
    setShowTruncatedPopover(false);
    setShowFilterPopover(false);
  }, [viewMode]);

  useEffect(() => {
    if (!showTruncatedPopover && !showFilterPopover) {
      return;
    }
    return subscribeWebEscapeKey(() => {
      setShowTruncatedPopover(false);
      setShowFilterPopover(false);
    });
  }, [showTruncatedPopover, showFilterPopover]);

  useEffect(() => {
    if (isMobileCompact || mobileMenuOpen) {
      setShowTruncatedPopover(false);
      setShowFilterPopover(false);
    }
  }, [isMobileCompact, mobileMenuOpen]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    return subscribeWebEscapeKey(() => {
      setMobileMenuOpen(false);
    });
  }, [mobileMenuOpen]);

  useEffect(() => {
    if (
      !selection ||
      delegateModalOpen ||
      mobileMenuOpen ||
      showTruncatedPopover ||
      showFilterPopover
    ) {
      return;
    }
    return subscribeWebEscapeKey(() => {
      setSelection(null);
      setPendingHighlightTaskId(null);
    });
  }, [selection, delegateModalOpen, mobileMenuOpen, showTruncatedPopover, showFilterPopover]);

  const activeDrawerTopology = useMemo(() => {
    if (viewMode === "triggers") return triggersTopology ?? topology;
    if (viewMode === "history") {
      return (historySubTab === "archived" ? archivedTopology : historyEventsTopology) ?? topology;
    }
    return topology;
  }, [
    viewMode,
    historySubTab,
    triggersTopology,
    historyEventsTopology,
    archivedTopology,
    topology,
  ]);

  useEffect(() => {
    setPendingBlockedRetries((prev) =>
      reconcileBlockedPendingRetries(prev, {
        hostId: resolvedHostId,
        actorMemberId: effectiveActorMemberId,
        topology,
      }),
    );
    setDispatchedBlockedThreads((prev) =>
      reconcileDispatchedBlockedThreads(prev, {
        hostId: resolvedHostId,
        actorMemberId: effectiveActorMemberId,
        topology,
      }),
    );
  }, [resolvedHostId, effectiveActorMemberId, topology]);

  const activeActorPendingRetries = useMemo(() => {
    const actor = effectiveActorMemberId?.trim() ?? "";
    if (!resolvedHostId || !actor) return [];
    return Object.values(pendingBlockedRetries).filter(
      (entry) => entry.hostId === resolvedHostId && entry.actorMemberId === actor,
    );
  }, [pendingBlockedRetries, resolvedHostId, effectiveActorMemberId]);

  const historyOverlayEdges = useMemo(() => {
    if (!show30dOverlay || !historyEventsTopology) return undefined;
    return historyEventsTopology.edges.filter(
      (e) => e.layer === "history_30d" || e.kind === "bot_bot_history_30d",
    );
  }, [show30dOverlay, historyEventsTopology]);

  const resolvedSelection = useMemo<BotGraphSelection | null>(() => {
    if (!selection) return null;
    if (selection.kind === "task_node") {
      if (!flow) return null;
      const fresh = flow.tasks.find((item) => item.taskId === selection.task.taskId);
      return fresh ? { kind: "task_node", task: fresh } : null;
    }
    if (selection.kind === "agent") {
      if (viewMode === "task_flow" && flow) {
        for (const tNode of flow.tasks) {
          const foundInFlow = tNode.mountedAgents.find(
            (a) => a.agentId === selection.agent.agentId,
          );
          if (foundInFlow) {
            return { kind: "agent", agent: foundInFlow };
          }
        }
      }
      if (activeDrawerTopology) {
        for (const wg of activeDrawerTopology.workspaceGroups) {
          const found =
            wg.activeAgents.find((a) => a.agentId === selection.agent.agentId) ??
            wg.archivedAgents.find((a) => a.agentId === selection.agent.agentId);
          if (found) {
            return { kind: "agent", agent: found };
          }
        }
      }
      if (flow) {
        for (const tNode of flow.tasks) {
          const foundInFlow = tNode.mountedAgents.find(
            (a) => a.agentId === selection.agent.agentId,
          );
          if (foundInFlow) {
            return { kind: "agent", agent: foundInFlow };
          }
        }
      }
      return null;
    }
    if (!activeDrawerTopology) return selection;
    if (selection.kind === "member") {
      const fresh = activeDrawerTopology.members.find(
        (m) => m.nodeKey === selection.member.nodeKey,
      );
      return fresh ? { kind: "member", member: fresh } : null;
    }
    if (selection.kind === "trigger") {
      const fresh = activeDrawerTopology.triggers.find(
        (tr) => tr.nodeKey === selection.trigger.nodeKey,
      );
      return fresh ? { kind: "trigger", trigger: fresh } : null;
    }
    if (selection.kind === "bot") {
      const fresh = activeDrawerTopology.bots.find((b) => b.nodeKey === selection.bot.nodeKey);
      return fresh ? { kind: "bot", bot: fresh } : null;
    }
    if (selection.kind === "bot_schedules") {
      const fresh = activeDrawerTopology.bots.find((b) => b.nodeKey === selection.bot.nodeKey);
      return fresh ? { kind: "bot_schedules", bot: fresh } : null;
    }
    if (selection.kind === "bot_blocked") {
      const botPool = topology?.bots ?? activeDrawerTopology.bots;
      const fresh = botPool.find((b) => b.nodeKey === selection.bot.nodeKey);
      return fresh
        ? {
            kind: "bot_blocked",
            bot: fresh,
            ...(selection.focusRootTaskId ? { focusRootTaskId: selection.focusRootTaskId } : {}),
          }
        : null;
    }
    if (selection.kind === "thread") {
      const fresh = (activeDrawerTopology.threads ?? []).find(
        (thr) => thr.nodeKey === selection.thread.nodeKey,
      );
      return fresh ? { kind: "thread", thread: fresh } : null;
    }
    if (selection.kind === "topology_task") {
      const fresh = (activeDrawerTopology.tasks ?? []).find(
        (t) => t.nodeKey === selection.task.nodeKey,
      );
      return fresh ? { kind: "topology_task", task: fresh } : null;
    }
    if (selection.kind === "handoff_target") {
      const fresh = (activeDrawerTopology.handoffTargets ?? []).find(
        (ht) => ht.nodeKey === selection.target.nodeKey,
      );
      return fresh ? { kind: "handoff_target", target: fresh } : null;
    }
    if (selection.kind === "workspace" || selection.kind === "archived_agents") {
      const fresh = activeDrawerTopology.workspaceGroups.find(
        (wg) => wg.nodeKey === selection.workspace.nodeKey,
      );
      return fresh ? { kind: selection.kind, workspace: fresh } : null;
    }
    if (selection.kind === "empty_workspaces") {
      const pool = topology?.workspaceGroups ?? activeDrawerTopology.workspaceGroups;
      const freshEmpty = pool.filter((wg) => wg.activeAgents.length === 0);
      return { kind: "empty_workspaces", workspaces: freshEmpty };
    }
    const edgePool =
      viewMode === "topology" && show30dOverlay && historyOverlayEdges?.length
        ? [...activeDrawerTopology.edges, ...historyOverlayEdges]
        : activeDrawerTopology.edges;
    const fresh = edgePool.find((e) => e.edgeKey === selection.edge.edgeKey);
    if (selection.sourceEdges && selection.sourceEdges.length > 0) {
      const freshSources = selection.sourceEdges
        .map((se) => edgePool.find((e) => e.edgeKey === se.edgeKey))
        .filter((e): e is NonNullable<typeof e> => Boolean(e));
      if (freshSources.length === 0) return null;
      if (freshSources.length === 1) {
        return {
          kind: "edge",
          edge: freshSources[0]!,
          sourceEdges: freshSources,
        };
      }
      const deduped = dedupeCrossKindEdgeItems(freshSources);
      const sevRank = (sev: "normal" | "warning" | "danger") => {
        if (sev === "danger") return 2;
        if (sev === "warning") return 1;
        return 0;
      };
      let severity: "normal" | "warning" | "danger" = freshSources[0]!.severity;
      freshSources.forEach((src) => {
        if (sevRank(src.severity) > sevRank(severity)) {
          severity = src.severity;
        }
      });
      const mergedRootIds = Array.from(
        new Set([...freshSources.flatMap((src) => src.rootTaskIds), ...deduped.dedupedTaskIds]),
      );
      const resolvedCount = computeMergedEdgeCount(freshSources, deduped.dedupedCount);
      const firstSource = freshSources[0]!;
      return {
        kind: "edge",
        edge: {
          ...firstSource,
          edgeKey: selection.edge.edgeKey,
          fromNodeKey: selection.edge.fromNodeKey,
          toNodeKey: selection.edge.toNodeKey,
          count: resolvedCount,
          dedupedTaskCount: deduped.dedupedTaskCount,
          dedupedCount: deduped.dedupedCount,
          severity,
          rootTaskIds: mergedRootIds,
          items: [...deduped.items],
        },
        sourceEdges: freshSources,
      };
    }
    return fresh ? { kind: "edge", edge: fresh } : null;
  }, [
    selection,
    activeDrawerTopology,
    topology,
    flow,
    viewMode,
    show30dOverlay,
    historyOverlayEdges,
  ]);

  const hiddenActorPendingRetries = useMemo(() => {
    if (activeActorPendingRetries.length === 0) return [];
    if (resolvedSelection?.kind !== "bot_blocked") return activeActorPendingRetries;
    const focusRoot = resolvedSelection.focusRootTaskId?.trim() || null;
    const botId = resolvedSelection.bot.botId;
    const hasFocusedMatch = Boolean(
      focusRoot &&
      ((topology?.tasks ?? []).some(
        (tk) => tk.rootTaskId === focusRoot && tk.status === "blocked",
      ) ||
        activeActorPendingRetries.some((entry) => entry.rootTaskId === focusRoot)),
    );
    if (hasFocusedMatch && focusRoot) {
      return activeActorPendingRetries.filter((entry) => entry.rootTaskId !== focusRoot);
    }
    return activeActorPendingRetries.filter(
      (entry) =>
        entry.drawerBotId !== botId &&
        entry.originalOwnerBotId !== botId &&
        entry.targetOwnerBotId !== botId,
    );
  }, [activeActorPendingRetries, resolvedSelection, topology?.tasks]);

  const wideDesktop = containerWidth >= 1100;
  const isNarrowTopBar = layout.compact || containerWidth < 920;
  const isNativeCompact = Platform.OS !== "web" && layout.compact;
  const selectedKey = getSelectionKey(resolvedSelection);
  const selectableHostEntries = useMemo(
    () =>
      hosts
        .filter((h) => Boolean(h.hostId))
        .map((h) => {
          const hId = h.hostId!;
          const matchedHost = paseoHosts.find((p) => p.serverId === hId);
          let hostLabel = hId;
          if (matchedHost?.label?.trim()) {
            hostLabel = matchedHost.label.trim();
          } else if (host.id === hId && host.label?.trim()) {
            hostLabel = host.label.trim();
          }
          return { hId, hostLabel };
        }),
    [host.id, host.label, hosts, paseoHosts],
  );

  const renderHostPills = (compactWrap: boolean) => {
    if (selectableHostEntries.length <= 1) return null;
    return (
      <View
        testID={compactWrap ? "bot-graph-compact-host-row" : undefined}
        style={[styles.hostPills, compactWrap && styles.hostPillsCompactRow]}
      >
        {selectableHostEntries.map(({ hId, hostLabel }) => {
          const active = hId === resolvedHostId;
          return (
            <Pressable
              key={hId}
              testID={`bot-graph-host-pill-${hId}`}
              accessibilityRole="button"
              hitSlop={compactWrap ? COMPACT_HOST_PILL_HIT_SLOP : undefined}
              onPress={() => {
                if (hId !== resolvedHostId) {
                  setSelectedHostId(hId);
                }
              }}
              style={[
                styles.hostPill,
                {
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                  color: theme.colors.foreground,
                  flexShrink: 1,
                }}
              >
                {hostLabel}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  };

  const needsReplyLabel =
    needsReplySummary && (needsReplySummary.botCount > 0 || needsReplySummary.threadCount > 0)
      ? t(
          needsReplySummary.botCount === 1
            ? "botGraph.needsReplySummaryOneBot"
            : "botGraph.needsReplySummary",
          {
            bots: needsReplySummary.botCount,
            threads: needsReplySummary.threadCount,
          },
        )
      : null;

  const waitingPermissionLabel =
    waitingPermissionSummary && waitingPermissionSummary.permissionCount > 0
      ? t(
          waitingPermissionSummary.botCount === 1
            ? "botGraph.waitingPermissionSummaryOneBot"
            : "botGraph.waitingPermissionSummary",
          {
            bots: waitingPermissionSummary.botCount,
            count: waitingPermissionSummary.permissionCount,
          },
        )
      : null;

  const renderWaitingPermissionPill = (compact = false) =>
    waitingPermissionLabel ? (
      <Pressable
        testID="bot-graph-waiting-permission-summary"
        accessibilityRole="button"
        onPress={() => {
          setViewMode("topology");
          const permItem = liveP0Items.find((item) => item.kind === "permission");
          const targetBot =
            permItem?.bot ??
            topology?.bots.find(
              (b) => b.waitingPermissionCount > 0 || b.status === "waiting_permission",
            );
          if (targetBot) {
            setSelection({ kind: "bot", bot: targetBot });
          }
        }}
        style={[
          styles.summaryPill,
          compact && styles.summaryPillCompactWrap,
          {
            backgroundColor: theme.colors.statusWarning,
            borderColor: theme.colors.statusWarning,
          },
        ]}
      >
        <View style={[styles.summaryDot, { backgroundColor: theme.colors.surface0 }]} />
        <Text
          numberOfLines={compact ? 2 : 1}
          style={[
            styles.summaryPillText,
            compact && styles.summaryPillTextWrap,
            { color: pickReadableForeground(theme.colors.statusWarning) },
          ]}
        >
          {waitingPermissionLabel}
        </Text>
      </Pressable>
    ) : null;

  const renderNeedsReplyPill = (compact = false) =>
    needsReplyLabel ? (
      <Pressable
        testID="bot-graph-needs-reply-summary"
        accessibilityRole="button"
        onPress={() => {
          setViewMode("topology");
          if (liveP0Items[0]) {
            setSelection({ kind: "bot", bot: liveP0Items[0].bot });
          }
        }}
        style={[
          styles.summaryPill,
          compact && styles.summaryPillCompactWrap,
          {
            backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.12),
            borderColor: withColorAlpha(theme.colors.statusWarning, 0.45),
          },
        ]}
      >
        <View style={[styles.summaryDot, { backgroundColor: theme.colors.statusWarning }]} />
        <Text
          numberOfLines={compact ? 2 : 1}
          style={[
            styles.summaryPillText,
            compact && styles.summaryPillTextWrap,
            { color: theme.colors.statusWarning },
          ]}
        >
          {needsReplyLabel}
        </Text>
      </Pressable>
    ) : null;

  const renderRunningPill = (compact = false) => {
    const anyRunning = liveRunningBotsCount > 0 || liveRunningCount > 0;
    let runningKey:
      | "botGraph.runningSummary"
      | "botGraph.runningSummaryOneBot"
      | "botGraph.runningSummaryOneAgent"
      | "botGraph.runningSummaryOneBoth" = "botGraph.runningSummary";
    if (liveRunningBotsCount === 1 && liveRunningCount === 1) {
      runningKey = "botGraph.runningSummaryOneBoth";
    } else if (liveRunningBotsCount === 1) {
      runningKey = "botGraph.runningSummaryOneBot";
    } else if (liveRunningCount === 1) {
      runningKey = "botGraph.runningSummaryOneAgent";
    }
    return (
      <View
        testID="bot-graph-running-summary"
        style={[
          styles.summaryPill,
          compact && styles.summaryPillCompactWrap,
          {
            backgroundColor: anyRunning
              ? withColorAlpha(theme.colors.statusSuccess, 0.12)
              : theme.colors.surface2,
            borderColor: anyRunning
              ? withColorAlpha(theme.colors.statusSuccess, 0.45)
              : theme.colors.border,
          },
        ]}
      >
        <View
          style={[
            styles.summaryDot,
            {
              backgroundColor: anyRunning
                ? theme.colors.statusSuccess
                : theme.colors.foregroundMuted,
            },
          ]}
        />
        <Text
          numberOfLines={compact ? 2 : 1}
          style={[
            styles.summaryPillText,
            compact && styles.summaryPillTextWrap,
            {
              color: anyRunning ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
            },
          ]}
        >
          {t(runningKey, {
            bots: liveRunningBotsCount,
            agents: liveRunningCount,
            count: liveRunningCount,
          })}
        </Text>
      </View>
    );
  };

  const handleToggle30dOverlay = useCallback(() => {
    updateSidebarPreferences({ botGraphShowHistory30d: !show30dOverlay });
  }, [show30dOverlay]);

  const renderFilterPopoverButton = (compact: boolean, showBrowserAction = false) => (
    <View style={styles.filterAnchorWrap}>
      <Pressable
        testID="bot-graph-filter-btn"
        accessibilityRole="button"
        accessibilityLabel={t("botGraph.filterAction")}
        accessibilityState={{ expanded: showFilterPopover }}
        hitSlop={compact ? COMPACT_TOGGLE_CHIP_HIT_SLOP : undefined}
        onPress={() => {
          setShowTruncatedPopover(false);
          setShowFilterPopover((prev) => !prev);
        }}
        style={[
          styles.toggleChip,
          {
            backgroundColor:
              showFilterPopover || includeHidden || show30dOverlay || showIdleBots
                ? theme.colors.surface2
                : theme.colors.surface1,
            borderColor:
              showFilterPopover || includeHidden || show30dOverlay || showIdleBots
                ? theme.colors.accent
                : theme.colors.border,
          },
        ]}
      >
        <Icon
          name="SlidersHorizontal"
          size={12}
          color={
            showFilterPopover || includeHidden || show30dOverlay || showIdleBots
              ? theme.colors.accent
              : theme.colors.foregroundMuted
          }
        />
        {!compact ? (
          <Text
            numberOfLines={1}
            style={{
              fontSize: 11,
              fontWeight: showFilterPopover ? "600" : "500",
              color: theme.colors.foreground,
            }}
          >
            {t("botGraph.filterAction")}
          </Text>
        ) : null}
      </Pressable>
      {showFilterPopover ? (
        <View
          testID="bot-graph-filter-popover"
          style={[
            styles.truncatedPopover,
            compact && styles.truncatedPopoverCompact,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.truncatedPopoverHeader}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
              {t("botGraph.filterPopoverTitle")}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("botGraph.closeActionA11y")}
              onPress={() => setShowFilterPopover(false)}
            >
              <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
          <View style={styles.truncatedList}>
            {renderHiddenToggle(compact)}
            <Pressable
              testID="bot-graph-overlay-30d-toggle"
              accessibilityRole="button"
              accessibilityState={{ selected: show30dOverlay }}
              hitSlop={compact ? COMPACT_TOGGLE_CHIP_HIT_SLOP : undefined}
              onPress={handleToggle30dOverlay}
              style={[
                styles.toggleChip,
                {
                  backgroundColor: show30dOverlay ? theme.colors.surface2 : theme.colors.surface0,
                  borderColor: show30dOverlay ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Icon
                name="Layers"
                size={12}
                color={show30dOverlay ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 11,
                  fontWeight: show30dOverlay ? "600" : "400",
                  color: show30dOverlay ? theme.colors.foreground : theme.colors.foregroundMuted,
                }}
              >
                {t("botGraph.liveOverlay30d")}
              </Text>
            </Pressable>
            {liveIdleBotsCount > 0 ? (
              <Pressable
                testID="bot-graph-idle-bots-toggle"
                accessibilityRole="button"
                accessibilityState={{ selected: showIdleBots }}
                onPress={() => setShowIdleBots((prev) => !prev)}
                style={[
                  styles.toggleChip,
                  {
                    backgroundColor: showIdleBots ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor: showIdleBots ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Icon
                  name="Users"
                  size={12}
                  color={showIdleBots ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: showIdleBots ? "600" : "400",
                    color: showIdleBots ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {showIdleBots
                    ? t("botGraph.liveHideIdleBots", { count: liveIdleBotsCount })
                    : t("botGraph.liveShowIdleBots", { count: liveIdleBotsCount })}
                </Text>
              </Pressable>
            ) : null}
            {showBrowserAction && showOpenInBrowser ? (
              <Pressable
                testID="bot-graph-open-browser-btn"
                accessibilityRole="button"
                accessibilityLabel={t("botGraph.openInBrowserAction")}
                onPress={() => {
                  setShowFilterPopover(false);
                  handleOpenInBrowser();
                }}
                style={[
                  styles.toggleChip,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="ExternalLink" size={12} color={theme.colors.foregroundMuted} />
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: "500",
                    color: theme.colors.foreground,
                  }}
                >
                  {t("botGraph.openInBrowserAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );

  const blockedTasks = useMemo(
    () => (topology?.tasks ?? []).filter((tk) => tk.status === "blocked"),
    [topology?.tasks],
  );
  const blockedTaskCount = blockedTasks.length;
  const blockedRootTaskCount = useMemo(
    () => new Set(blockedTasks.map((tk) => tk.rootTaskId || tk.taskId)).size,
    [blockedTasks],
  );
  const needsReplyThreadCount = needsReplySummary?.threadCount ?? 0;
  const needsReplyBotCount = needsReplySummary?.botCount ?? 0;
  const alertPrimaryActionLabel =
    blockedTaskCount > 0
      ? t("botGraph.alertHandleBlockedAction")
      : t("botGraph.alertHandlePendingReplyAction");
  const handleOpenAlertDrawer = useCallback(() => {
    if (!topology || topology.bots.length === 0) return;
    // Prefer leaf blocked subtask (e.g. OPS holding the concrete blocker) over its parent root task (e.g. COO).
    const leafBlocked = (topology.tasks ?? []).find(
      (tk) => tk.status === "blocked" && tk.taskId !== tk.rootTaskId,
    );
    const blockedSubtask =
      leafBlocked ?? (topology.tasks ?? []).find((tk) => tk.status === "blocked");
    const replyThread = (topology.threads ?? []).find(
      (thr) => thr.needsReply || thr.runtimeStatus === "needs_input",
    );
    const permBot =
      liveP0Items.find((item) => item.kind === "permission")?.bot ??
      topology.bots.find((b) => b.waitingPermissionCount > 0 || b.status === "waiting_permission");
    // When only waiting-permission items exist (no blocked task or reply thread), open the bot drawer so InPlacePermissionPanel renders.
    if (!blockedSubtask && !replyThread && permBot) {
      setSelection({ kind: "bot", bot: permBot });
      return;
    }
    const targetBot =
      (blockedSubtask
        ? topology.bots.find((b) => b.botId === blockedSubtask.ownerBotId)
        : undefined) ??
      (replyThread ? topology.bots.find((b) => b.botId === replyThread.botId) : undefined) ??
      liveP0Items[0]?.bot ??
      topology.bots[0];
    if (targetBot) {
      setSelection({
        kind: "bot_blocked",
        bot: targetBot,
        ...(blockedSubtask ? { focusRootTaskId: blockedSubtask.rootTaskId } : {}),
      });
    }
  }, [topology, liveP0Items]);

  const upstreamWaitingBotCount = useMemo(
    () =>
      topology
        ? topology.bots.filter(
            (b) =>
              !b.hidden &&
              (b.status === "delegation_waiting" || (b.delegationWaitingCount ?? 0) > 0),
          ).length
        : 0,
    [topology],
  );
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const renderP0ActionStrip = (compact: boolean) => {
    if (liveP0Items.length === 0 && blockedTaskCount === 0 && needsReplyThreadCount === 0) {
      return (
        <View
          testID="bot-graph-p0-strip"
          style={[styles.p0StripRow, compact && styles.p0StripRowCompact]}
        >
          <View style={[styles.summaryDot, { backgroundColor: ccPalette.ok }]} />
          <Text
            testID="bot-graph-p0-empty"
            numberOfLines={compact ? 2 : 1}
            style={{ fontSize: 12, fontWeight: "500", color: ccPalette.ok }}
          >
            {t("botGraph.p0Empty")}
          </Text>
          {upstreamWaitingBotCount > 0 ? (
            <Text
              testID="bot-graph-p0-upstream-note"
              numberOfLines={compact ? 2 : 1}
              style={{ fontSize: 11, color: theme.colors.foregroundMuted, flexShrink: 1 }}
            >
              {`· ${t(
                upstreamWaitingBotCount === 1
                  ? "botGraph.p0EmptyUpstreamNoteOne"
                  : "botGraph.p0EmptyUpstreamNote",
                { count: upstreamWaitingBotCount },
              )}`}
            </Text>
          ) : null}
        </View>
      );
    }

    const alertAccentColor = blockedTaskCount > 0 ? ccPalette.bad : ccPalette.warn;
    const alertAccentSoft = blockedTaskCount > 0 ? ccPalette.badSoft : ccPalette.warnSoft;
    const alertAccentBorder = blockedTaskCount > 0 ? ccPalette.badBorder : ccPalette.warnBorder;

    const chips = liveP0Items.map((item) => {
      let summary = t("botGraph.p0ErrorSummary");
      if (item.kind === "permission") {
        summary = t(
          item.count === 1 ? "botGraph.p0WaitingPermissionOne" : "botGraph.p0WaitingPermission",
          { count: item.count },
        );
      } else if (item.kind === "reply") {
        summary = t(
          Number(item.count) === 1 ? "botGraph.p0ReplyCountOne" : "botGraph.p0ReplyCount",
          {
            count: item.count,
          },
        );
      } else if (item.kind === "review") {
        summary = t(item.count === 1 ? "botGraph.p0NeedsReviewOne" : "botGraph.p0NeedsReview", {
          count: item.count,
        });
      }
      return (
        <View
          key={item.botId}
          testID={`bot-graph-p0-item-${item.botId}`}
          style={[
            styles.p0Chip,
            {
              backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.08),
              borderColor: withColorAlpha(theme.colors.statusWarning, 0.42),
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}
          >
            {item.botLabel}
          </Text>
          <Text
            numberOfLines={1}
            style={{ fontSize: 12, color: theme.colors.foregroundMuted, flexShrink: 1 }}
          >
            {summary}
          </Text>
          <Pressable
            testID={`bot-graph-p0-action-${item.botId}`}
            accessibilityRole="button"
            onPress={() => setSelection({ kind: "bot", bot: item.bot })}
            style={[styles.p0GoBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
              {t("botGraph.p0GoAction")}
            </Text>
          </Pressable>
        </View>
      );
    });

    const hasBlockedOrReply = blockedTaskCount > 0 || needsReplyThreadCount > 0;
    let alertSummaryText = t("botGraph.liveP0LabelClean");
    const blockedRoots = Math.max(1, blockedRootTaskCount);
    const replyBots = Math.max(1, needsReplyBotCount);
    const formatBlockedSummary = () =>
      t("botGraph.alertSummaryComposedBlocked", {
        blockers: t(
          blockedTaskCount === 1 ? "botGraph.alertPartBlockersOne" : "botGraph.alertPartBlockers",
          { count: blockedTaskCount },
        ),
        roots: t(
          blockedRoots === 1 ? "botGraph.alertPartMainTasksOne" : "botGraph.alertPartMainTasks",
          { count: blockedRoots },
        ),
      });
    const formatReplySummary = () =>
      t("botGraph.alertSummaryComposedReply", {
        replies: t(
          needsReplyThreadCount === 1
            ? "botGraph.alertPartReplyThreadsOne"
            : "botGraph.alertPartReplyThreads",
          { count: needsReplyThreadCount },
        ),
        assistants: t(
          replyBots === 1 ? "botGraph.alertPartAssistantsOne" : "botGraph.alertPartAssistants",
          { count: replyBots },
        ),
      });
    if (blockedTaskCount > 0 && needsReplyThreadCount > 0) {
      alertSummaryText = t("botGraph.alertSummaryComposedBoth", {
        blockedSummary: formatBlockedSummary(),
        replySummary: formatReplySummary(),
      });
    } else if (blockedTaskCount > 0) {
      alertSummaryText = formatBlockedSummary();
    } else if (needsReplyThreadCount > 0) {
      alertSummaryText = formatReplySummary();
    }

    if (compact) {
      return (
        <View testID="bot-graph-p0-strip" style={styles.p0StripCompact}>
          <View style={styles.p0CompactHeaderRow}>
            <View style={styles.p0LabelWrap}>
              <View style={[styles.summaryDot, { backgroundColor: alertAccentColor }]} />
              <Text style={[styles.p0LabelText, { color: alertAccentColor }]}>
                {alertSummaryText}
              </Text>
            </View>
            {hasBlockedOrReply ? (
              <Pressable
                testID="cc-alert-primary-action-btn"
                accessibilityRole="button"
                accessibilityLabel={alertPrimaryActionLabel}
                onPress={handleOpenAlertDrawer}
                style={[
                  styles.alertPrimaryBtn,
                  {
                    backgroundColor: alertAccentSoft,
                    borderColor: alertAccentBorder,
                  },
                ]}
              >
                <Text style={[styles.alertPrimaryBtnText, { color: alertAccentColor }]}>
                  {alertPrimaryActionLabel}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {chips.length > 0 ? (
            <View testID="bot-graph-p0-compact-stack" style={styles.p0ChipsCompactStack}>
              {chips.map((chip) => (
                <View key={chip.key} style={styles.p0CompactChipSlot}>
                  {chip}
                </View>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    return (
      <View testID="bot-graph-p0-strip" style={styles.p0StripRow}>
        <View style={styles.p0LabelWrap}>
          <View style={[styles.summaryDot, { backgroundColor: alertAccentColor }]} />
          <Text style={[styles.p0LabelText, { color: alertAccentColor }]}>{alertSummaryText}</Text>
        </View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.p0ScrollFlex}
          contentContainerStyle={styles.p0ChipsScroll}
        >
          {chips}
        </ScrollView>
        {hasBlockedOrReply ? (
          <Pressable
            testID="cc-alert-primary-action-btn"
            accessibilityRole="button"
            accessibilityLabel={alertPrimaryActionLabel}
            onPress={handleOpenAlertDrawer}
            style={[
              styles.alertPrimaryBtn,
              {
                backgroundColor: alertAccentSoft,
                borderColor: alertAccentBorder,
              },
            ]}
          >
            <Text style={[styles.alertPrimaryBtnText, { color: alertAccentColor }]}>
              {alertPrimaryActionLabel}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const isEcoMode = futureViewMode === "indicator" || futureViewMode === "eco";
  const renderFutureViewModeToggle = (compact: boolean) => (
    <View
      testID="bot-graph-future-mode-toggle"
      style={[
        styles.futureModeWrap,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Pressable
        testID="bot-graph-future-mode-indicator"
        accessibilityRole="button"
        accessibilityState={{ selected: isEcoMode }}
        hitSlop={compact ? COMPACT_TOGGLE_CHIP_HIT_SLOP : undefined}
        onPress={() => setFutureViewMode("indicator")}
        style={[
          styles.futureModeBtn,
          isEcoMode && {
            backgroundColor: theme.colors.surface2,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            styles.futureModeText,
            {
              color: isEcoMode ? theme.colors.foreground : theme.colors.foregroundMuted,
              fontWeight: isEcoMode ? "600" : "400",
            },
          ]}
        >
          {t("botGraph.viewModeEco")}
        </Text>
      </Pressable>
      <Pressable
        testID="bot-graph-future-mode-flow"
        accessibilityRole="button"
        accessibilityState={{ selected: futureViewMode === "flow" }}
        hitSlop={compact ? COMPACT_TOGGLE_CHIP_HIT_SLOP : undefined}
        onPress={() => setFutureViewMode("flow")}
        style={[
          styles.futureModeBtn,
          futureViewMode === "flow" && {
            backgroundColor: theme.colors.surface2,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            styles.futureModeText,
            {
              color:
                futureViewMode === "flow" ? theme.colors.foreground : theme.colors.foregroundMuted,
              fontWeight: futureViewMode === "flow" ? "600" : "400",
            },
          ]}
        >
          {t("botGraph.viewModeFlow")}
        </Text>
      </Pressable>
      <Pressable
        testID="bot-graph-future-mode-office"
        accessibilityRole="button"
        accessibilityState={{ selected: futureViewMode === "office" }}
        hitSlop={compact ? COMPACT_TOGGLE_CHIP_HIT_SLOP : undefined}
        onPress={() => setFutureViewMode("office")}
        style={[
          styles.futureModeBtn,
          futureViewMode === "office" && {
            backgroundColor: theme.colors.surface2,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            styles.futureModeText,
            {
              color:
                futureViewMode === "office"
                  ? theme.colors.foreground
                  : theme.colors.foregroundMuted,
              fontWeight: futureViewMode === "office" ? "600" : "400",
            },
          ]}
        >
          {t("botGraph.viewModeOffice")}
        </Text>
      </Pressable>
    </View>
  );

  const renderTruncatedPopoverCard = (compact: boolean) =>
    showTruncatedPopover && activeTruncationKeys.length > 0 ? (
      <View
        testID="bot-graph-truncated-popover"
        style={[
          styles.truncatedPopover,
          compact && styles.truncatedPopoverCompact,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.truncatedPopoverHeader}>
          <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
            {t("botGraph.truncatedPopoverTitle")}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("botGraph.closeActionA11y")}
            onPress={() => setShowTruncatedPopover(false)}
          >
            <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
        <View style={styles.truncatedList}>
          {droppedActiveCount > 0 ? (
            <View
              testID="bot-graph-truncated-active-warning"
              style={[
                styles.truncatedItemRow,
                { backgroundColor: ccPalette.badSoft, borderColor: ccPalette.badBorder },
              ]}
            >
              <Text style={{ fontSize: 12, fontWeight: "600", color: ccPalette.bad, flex: 1 }}>
                {t("botGraph.truncatedActiveDroppedWarning", { count: droppedActiveCount })}
              </Text>
            </View>
          ) : null}
          {activeTruncationKeys.map((key) => {
            const droppedCount = droppedCounts?.[key];
            return (
              <View
                key={key}
                testID={`bot-graph-truncated-item-${key}`}
                style={[
                  styles.truncatedItemRow,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={2}
                  style={{
                    fontSize: 12,
                    fontWeight: "500",
                    color: ccPalette.warn,
                    flex: 1,
                    flexShrink: 1,
                  }}
                >
                  {typeof droppedCount === "number" && droppedCount > 0
                    ? `${t(TRUNCATION_LABEL_KEYS[key])} · ${t("botGraph.truncatedDroppedCount", {
                        count: droppedCount,
                      })}`
                    : t(TRUNCATION_LABEL_KEYS[key])}
                </Text>
                <Pressable
                  testID={`bot-graph-truncated-jump-${key}`}
                  accessibilityRole="button"
                  onPress={() => handleJumpFromTruncation(key)}
                  style={[
                    styles.truncatedJumpBtn,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.accent }}>
                    {t("botGraph.truncatedViewDetailAction")}
                  </Text>
                  <Icon name="ArrowRight" size={11} color={theme.colors.accent} />
                </Pressable>
              </View>
            );
          })}
        </View>
      </View>
    ) : null;

  const renderTruncatedPill = (compact: boolean = false) => {
    if (activeTruncationKeys.length === 0) return null;
    const droppedParts = activeTruncationKeys
      .map((key) => {
        const count = droppedCounts?.[key];
        if (typeof count === "number" && count > 0) {
          return `${t(TRUNCATION_LABEL_KEYS[key])} ${count}`;
        }
        return null;
      })
      .filter((part): part is string => Boolean(part));
    const baseLabel = t("botGraph.truncatedPillLabel", { count: activeTruncationKeys.length });
    let pillLabel = baseLabel;
    if (compact) {
      pillLabel = String(activeTruncationKeys.length);
    } else if (droppedParts.length > 0) {
      pillLabel = `${baseLabel} · ${droppedParts.join(" / ")}`;
    }
    return (
      <View style={styles.truncatedAnchorWrap}>
        <Pressable
          testID="bot-graph-truncated-pill"
          accessibilityRole="button"
          accessibilityLabel={baseLabel}
          accessibilityState={{ expanded: showTruncatedPopover }}
          hitSlop={compact ? COMPACT_TOGGLE_CHIP_HIT_SLOP : undefined}
          onPress={() => {
            setShowFilterPopover(false);
            setShowTruncatedPopover((prev) => !prev);
          }}
          style={[
            styles.summaryPill,
            compact && styles.summaryPillCompactBadge,
            {
              backgroundColor: showTruncatedPopover ? theme.colors.surface2 : theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Info" size={11} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={[styles.summaryPillText, { color: theme.colors.foregroundMuted }]}
          >
            {pillLabel}
          </Text>
        </Pressable>
        {renderTruncatedPopoverCard(compact)}
      </View>
    );
  };

  const renderHiddenToggle = (compact: boolean) => (
    <Pressable
      testID="bot-graph-hidden-toggle"
      accessibilityRole="button"
      accessibilityState={{ selected: includeHidden }}
      hitSlop={compact ? COMPACT_TOGGLE_CHIP_HIT_SLOP : undefined}
      onPress={() => setIncludeHidden((prev) => !prev)}
      style={[
        styles.toggleChip,
        {
          backgroundColor: includeHidden ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: includeHidden ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      <Icon
        name={includeHidden ? "EyeOff" : "Eye"}
        size={12}
        color={includeHidden ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <Text
        numberOfLines={1}
        style={{
          fontSize: 11,
          fontWeight: includeHidden ? "600" : "400",
          color: includeHidden ? theme.colors.foreground : theme.colors.foregroundMuted,
        }}
      >
        {includeHidden ? t("botGraph.hideHiddenToggle") : t("botGraph.includeHiddenToggle")}
      </Text>
    </Pressable>
  );

  const configuredWebBaseUrl =
    hostSettingsState?.status === "ready" ? hostSettingsState.values?.webBaseUrl : undefined;
  const hasConfiguredWebBaseUrl = Boolean(configuredWebBaseUrl?.trim());
  const openInBrowserUrl = useMemo(() => {
    if (!resolvedHostId) return null;
    return buildPluginSurfaceWebUrl({
      baseUrl: configuredWebBaseUrl,
      serverId: resolvedHostId,
      surfaceId: TEAM_BOT_GRAPH_SCREEN_ID,
      params: {
        hostId: resolvedHostId,
        tab: viewMode,
        viewMode: viewMode === "topology" ? futureViewMode : undefined,
        rootTaskIds: selectedRootTaskIds.length > 0 ? selectedRootTaskIds.join(",") : undefined,
        taskId: paramTaskId,
      },
    });
  }, [
    configuredWebBaseUrl,
    futureViewMode,
    paramTaskId,
    resolvedHostId,
    selectedRootTaskIds,
    viewMode,
  ]);
  const showOpenInBrowser = shouldShowOpenInBrowserButton({
    platformOs: Platform.OS,
    url: openInBrowserUrl,
    hasConfiguredWebBaseUrl,
  });
  const handleOpenInBrowser = useCallback(() => {
    if (!openInBrowserUrl) return;
    void openExternalUrl(openInBrowserUrl).catch((err: unknown) => {
      console.warn("[team-collab] Failed to open bot graph URL in browser:", err);
    });
  }, [openInBrowserUrl]);

  const openMobileMenu = useCallback(() => {
    setDelegateModalOpen(false);
    setShowTruncatedPopover(false);
    setShowFilterPopover(false);
    setMobileMenuOpen(true);
  }, []);

  const mobileStatusSummary = useMemo(() => {
    if (!activeHostEntry || (loadingTopo && !topology)) {
      return {
        text: "—",
        dotColor: theme.colors.foregroundMuted,
        hasAlert: false,
      };
    }
    if (errorMsg && !topology) {
      return {
        text: errorMsg,
        dotColor: ccPalette.bad,
        hasAlert: false,
      };
    }
    const parts: string[] = [];
    const permCount = waitingPermissionSummary?.permissionCount ?? 0;
    if (blockedTaskCount > 0) {
      parts.push(
        t(
          blockedTaskCount === 1
            ? "botGraph.mobileStatusBlockedCountOne"
            : "botGraph.mobileStatusBlockedCount",
          { count: blockedTaskCount },
        ),
      );
    }
    if (permCount > 0) {
      parts.push(t("botGraph.mobileStatusPermCount", { count: permCount }));
    }
    if (needsReplyThreadCount > 0) {
      parts.push(t("botGraph.mobileStatusPendingCount", { count: needsReplyThreadCount }));
    }
    if (liveRunningCount > 0) {
      parts.push(t("botGraph.mobileStatusRunningCount", { count: liveRunningCount }));
    }
    if (parts.length === 0) {
      return {
        text: t("botGraph.mobileStatusAllClear"),
        dotColor: ccPalette.ok,
        hasAlert: false,
      };
    }
    let dotColor = ccPalette.ok;
    if (blockedTaskCount > 0) dotColor = ccPalette.bad;
    else if (permCount > 0 || needsReplyThreadCount > 0) dotColor = ccPalette.warn;
    else if (liveRunningCount > 0) dotColor = ccPalette.run;
    return {
      text: parts.join(" · "),
      dotColor,
      hasAlert: blockedTaskCount > 0 || permCount > 0 || needsReplyThreadCount > 0,
    };
  }, [
    activeHostEntry,
    blockedTaskCount,
    ccPalette.bad,
    ccPalette.ok,
    ccPalette.run,
    ccPalette.warn,
    errorMsg,
    liveRunningCount,
    loadingTopo,
    needsReplyThreadCount,
    t,
    theme.colors.foregroundMuted,
    topology,
    waitingPermissionSummary?.permissionCount,
  ]);

  const renderMobileMenuModal = () => (
    <Modal
      open={mobileMenuOpen}
      onOpenChange={(nextOpen) => setMobileMenuOpen(nextOpen)}
      title={t("botGraph.mobileMenuTitle")}
      icon={<Icon name="SlidersHorizontal" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content>
        <View testID="bot-graph-mobile-menu-sheet" style={styles.mobileMenuBody}>
          {selectableHostEntries.length > 1 ? (
            <View style={styles.mobileMenuSection}>
              <Text
                style={[styles.mobileMenuSectionTitle, { color: theme.colors.foregroundMuted }]}
              >
                {t("botGraph.mobileMenuSectionHosts")}
              </Text>
              {renderHostPills(true)}
            </View>
          ) : null}

          {activeTruncationKeys.length > 0 ? (
            <View style={styles.mobileMenuSection}>
              <View style={styles.mobileMenuTruncHead}>
                <Pressable
                  testID="bot-graph-truncated-pill"
                  accessibilityRole="button"
                  accessibilityLabel={t("botGraph.truncatedPillLabel", {
                    count: activeTruncationKeys.length,
                  })}
                  accessibilityState={{ expanded: mobileTruncExpanded }}
                  hitSlop={COMPACT_TOGGLE_CHIP_HIT_SLOP}
                  onPress={() => setMobileTruncExpanded((prev) => !prev)}
                  style={[
                    styles.summaryPill,
                    styles.mobileMenuChip,
                    {
                      backgroundColor: mobileTruncExpanded
                        ? theme.colors.surface2
                        : theme.colors.surface0,
                      borderColor: ccPalette.warnBorder,
                    },
                  ]}
                >
                  <Icon name="Info" size={12} color={ccPalette.warn} />
                  <Text style={[styles.summaryPillText, { color: ccPalette.warn }]}>
                    {`${t("botGraph.truncatedPillLabel", { count: activeTruncationKeys.length })}`}
                  </Text>
                </Pressable>
              </View>
              {droppedActiveCount > 0 ? (
                <View
                  testID="bot-graph-truncated-active-warning"
                  style={[
                    styles.truncatedItemRow,
                    { backgroundColor: ccPalette.badSoft, borderColor: ccPalette.badBorder },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "600", color: ccPalette.bad, flex: 1 }}>
                    {t("botGraph.truncatedActiveDroppedWarning", { count: droppedActiveCount })}
                  </Text>
                </View>
              ) : null}
              {mobileTruncExpanded ? (
                <View testID="bot-graph-truncated-popover" style={styles.truncatedList}>
                  {activeTruncationKeys.map((key) => {
                    const droppedCount = droppedCounts?.[key];
                    return (
                      <View
                        key={key}
                        testID={`bot-graph-truncated-item-${key}`}
                        style={[
                          styles.truncatedItemRow,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={2}
                          style={{
                            fontSize: 12,
                            fontWeight: "500",
                            color: ccPalette.warn,
                            flex: 1,
                            flexShrink: 1,
                          }}
                        >
                          {typeof droppedCount === "number" && droppedCount > 0
                            ? `${t(TRUNCATION_LABEL_KEYS[key])} · ${t(
                                "botGraph.truncatedDroppedCount",
                                { count: droppedCount },
                              )}`
                            : t(TRUNCATION_LABEL_KEYS[key])}
                        </Text>
                        <Pressable
                          testID={`bot-graph-truncated-jump-${key}`}
                          accessibilityRole="button"
                          hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                          onPress={() => {
                            setMobileMenuOpen(false);
                            handleJumpFromTruncation(key);
                          }}
                          style={[
                            styles.truncatedJumpBtn,
                            styles.mobileMenuJumpBtn,
                            {
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        >
                          <Text
                            style={{ fontSize: 11, fontWeight: "500", color: theme.colors.accent }}
                          >
                            {t("botGraph.truncatedViewDetailAction")}
                          </Text>
                          <Icon name="ArrowRight" size={11} color={theme.colors.accent} />
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}

          {viewMode === "topology" ? (
            <View style={styles.mobileMenuSection}>
              <Text
                style={[styles.mobileMenuSectionTitle, { color: theme.colors.foregroundMuted }]}
              >
                {t("botGraph.mobileMenuSectionView")}
              </Text>
              <View style={styles.mobileMenuChipGrid}>
                <Pressable
                  testID="bot-graph-hidden-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ selected: includeHidden }}
                  hitSlop={COMPACT_TOGGLE_CHIP_HIT_SLOP}
                  onPress={() => setIncludeHidden((prev) => !prev)}
                  style={[
                    styles.toggleChip,
                    styles.mobileMenuChip,
                    {
                      backgroundColor: includeHidden
                        ? theme.colors.surface2
                        : theme.colors.surface0,
                      borderColor: includeHidden ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Icon
                    name={includeHidden ? "EyeOff" : "Eye"}
                    size={13}
                    color={includeHidden ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: includeHidden ? "600" : "400",
                      color: includeHidden ? theme.colors.foreground : theme.colors.foregroundMuted,
                    }}
                  >
                    {includeHidden
                      ? t("botGraph.hideHiddenToggle")
                      : t("botGraph.includeHiddenToggle")}
                  </Text>
                </Pressable>

                <Pressable
                  testID="bot-graph-overlay-30d-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ selected: show30dOverlay }}
                  hitSlop={COMPACT_TOGGLE_CHIP_HIT_SLOP}
                  onPress={handleToggle30dOverlay}
                  style={[
                    styles.toggleChip,
                    styles.mobileMenuChip,
                    {
                      backgroundColor: show30dOverlay
                        ? theme.colors.surface2
                        : theme.colors.surface0,
                      borderColor: show30dOverlay ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Icon
                    name="Layers"
                    size={13}
                    color={show30dOverlay ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: show30dOverlay ? "600" : "400",
                      color: show30dOverlay
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted,
                    }}
                  >
                    {t("botGraph.liveOverlay30d")}
                  </Text>
                </Pressable>

                {liveIdleBotsCount > 0 ? (
                  <Pressable
                    testID="bot-graph-idle-bots-toggle"
                    accessibilityRole="button"
                    accessibilityState={{ selected: showIdleBots }}
                    hitSlop={COMPACT_TOGGLE_CHIP_HIT_SLOP}
                    onPress={() => setShowIdleBots((prev) => !prev)}
                    style={[
                      styles.toggleChip,
                      styles.mobileMenuChip,
                      {
                        backgroundColor: showIdleBots
                          ? theme.colors.surface2
                          : theme.colors.surface0,
                        borderColor: showIdleBots ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Icon
                      name="Users"
                      size={13}
                      color={showIdleBots ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: showIdleBots ? "600" : "400",
                        color: showIdleBots
                          ? theme.colors.foreground
                          : theme.colors.foregroundMuted,
                      }}
                    >
                      {showIdleBots
                        ? t("botGraph.liveHideIdleBots", { count: liveIdleBotsCount })
                        : t("botGraph.liveShowIdleBots", { count: liveIdleBotsCount })}
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  testID="cc-legend-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: liveShowLegend }}
                  hitSlop={COMPACT_TOGGLE_CHIP_HIT_SLOP}
                  onPress={() => setLiveShowLegend((cur) => !cur)}
                  style={[
                    styles.toggleChip,
                    styles.mobileMenuChip,
                    {
                      backgroundColor: liveShowLegend
                        ? ccPalette.accentSoft
                        : theme.colors.surface0,
                      borderColor: liveShowLegend ? ccPalette.accentBorder : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: liveShowLegend ? "600" : "400",
                      color: liveShowLegend ? ccPalette.accent : theme.colors.foregroundMuted,
                    }}
                  >
                    {t("botGraph.ccLegendAction")}
                  </Text>
                </Pressable>

                <Pressable
                  testID="cc-motion-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ selected: liveMotionEnabled }}
                  hitSlop={COMPACT_TOGGLE_CHIP_HIT_SLOP}
                  onPress={() =>
                    setLiveUserMotionOverride((cur) => !(cur ?? !liveSystemReducedMotion))
                  }
                  style={[
                    styles.toggleChip,
                    styles.mobileMenuChip,
                    {
                      backgroundColor: liveMotionEnabled
                        ? ccPalette.accentSoft
                        : theme.colors.surface0,
                      borderColor: liveMotionEnabled ? ccPalette.accentBorder : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: liveMotionEnabled ? "600" : "400",
                      color: liveMotionEnabled ? ccPalette.accent : theme.colors.foregroundMuted,
                    }}
                  >
                    {liveMotionEnabled ? t("botGraph.ccMotionOn") : t("botGraph.ccMotionOff")}
                  </Text>
                </Pressable>
              </View>

              <View style={styles.mobileMenuGroupRow}>
                <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.ccGroupByLabel")}
                </Text>
                <View style={styles.mobileMenuGroupBtns}>
                  <Pressable
                    testID="cc-groupby-status"
                    accessibilityRole="button"
                    accessibilityState={{ selected: liveGroupBy === "status" }}
                    hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                    onPress={() => setLiveGroupBy("status")}
                    style={[
                      styles.toggleChip,
                      styles.mobileMenuChip,
                      {
                        backgroundColor:
                          liveGroupBy === "status" ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor:
                          liveGroupBy === "status" ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: liveGroupBy === "status" ? "600" : "400",
                        color:
                          liveGroupBy === "status"
                            ? theme.colors.foreground
                            : theme.colors.foregroundMuted,
                      }}
                    >
                      {t("botGraph.ccGroupByStatus")}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="cc-groupby-project"
                    accessibilityRole="button"
                    accessibilityState={{ selected: liveGroupBy === "project" }}
                    hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                    onPress={() => setLiveGroupBy("project")}
                    style={[
                      styles.toggleChip,
                      styles.mobileMenuChip,
                      {
                        backgroundColor:
                          liveGroupBy === "project" ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor:
                          liveGroupBy === "project" ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: liveGroupBy === "project" ? "600" : "400",
                        color:
                          liveGroupBy === "project"
                            ? theme.colors.foreground
                            : theme.colors.foregroundMuted,
                      }}
                    >
                      {t("botGraph.ccGroupByProject")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            </View>
          ) : null}

          <View style={styles.mobileMenuSection}>
            <Text style={[styles.mobileMenuSectionTitle, { color: theme.colors.foregroundMuted }]}>
              {t("botGraph.mobileMenuSectionActions")}
            </Text>
            <View style={styles.mobileMenuChipGrid}>
              <ActionButton
                accessibilityLabel={t("botGraph.refreshAction")}
                label={t("botGraph.refreshAction")}
                icon="RefreshCw"
                variant="outline"
                compactSize
                hitSlop={layout.compact ? 5 : undefined}
                theme={theme}
                compactLayout
                style={styles.mobileMenuActionBtn}
                onPress={() => {
                  refreshActiveTab();
                  setMobileMenuOpen(false);
                }}
              />
              <Pressable
                testID="cc-theme-toggle-btn"
                accessibilityRole="button"
                accessibilityLabel={
                  effectiveIsDark
                    ? t("botGraph.themeSwitchToLight")
                    : t("botGraph.themeSwitchToDark")
                }
                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                onPress={() => setThemeMode(effectiveIsDark ? "light" : "dark")}
                style={[
                  styles.toggleChip,
                  styles.mobileMenuChip,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon
                  name={effectiveIsDark ? "Sun" : "Moon"}
                  size={13}
                  color={theme.colors.foreground}
                />
                <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                  {effectiveIsDark ? t("botGraph.themeLightLabel") : t("botGraph.themeDarkLabel")}
                </Text>
              </Pressable>
              {showOpenInBrowser ? (
                <Pressable
                  testID="bot-graph-open-browser-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("botGraph.openInBrowserAction")}
                  hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                  onPress={() => {
                    setMobileMenuOpen(false);
                    handleOpenInBrowser();
                  }}
                  style={[
                    styles.toggleChip,
                    styles.mobileMenuChip,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="ExternalLink" size={13} color={theme.colors.foregroundMuted} />
                  <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                    {t("botGraph.openInBrowserAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );

  return (
    <View
      ref={screenRootRef as never}
      testID="bot-graph-screen"
      onLayout={handleCanvasLayout}
      style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}
    >
      <View
        testID="bot-graph-topbar"
        style={[
          styles.topBar,
          isMobileCompact ? styles.topBarMobileCompact : isNarrowTopBar && styles.topBarCompact,
          {
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        {isMobileCompact ? (
          <>
            {/* Layer 1: Native compact relies on host CompactHeader; narrow Web renders a minimal 1-line title + compact '+' */}
            {!isNativeCompact ? (
              <View testID="bot-graph-mobile-title-row" style={styles.mobileTitleRow}>
                <View style={styles.mobileTitleLeft}>
                  <Icon name="GitMerge" size={15} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    style={[styles.compactScreenTitleText, { color: theme.colors.foreground }]}
                  >
                    {t("botGraph.screenTitle")}
                  </Text>
                </View>
                {activeHostEntry ? (
                  <Pressable
                    testID="cc-delegate-open-btn"
                    accessibilityRole="button"
                    accessibilityLabel={t("botGraph.delegateOpenButton")}
                    hitSlop={4}
                    onPress={() => setDelegateModalOpen(true)}
                    style={[
                      styles.mobileHeaderPlusBtn,
                      { backgroundColor: ccPalette.text, borderColor: ccPalette.borderStrong },
                    ]}
                  >
                    <Icon name="Plus" size={16} color={ccPalette.bg} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {/* Layer 2: Primary 4 short tabs stretched across full width (+ inline '+' on native compact) */}
            <View
              testID="bot-graph-controls-row"
              style={[styles.mobileTabsRow, isNativeCompact && styles.mobileTabsRowWithPlus]}
            >
              <View style={styles.mobileTabsStretchWrap}>
                <SegmentedTabs<BotGraphScreenTab>
                  options={viewOptions}
                  value={viewMode}
                  onChange={(next) => {
                    setViewMode(next);
                    setSelection(null);
                    setPendingHighlightTaskId(null);
                  }}
                  theme={theme}
                  compactLayout
                  stretch
                />
              </View>
              {isNativeCompact && activeHostEntry ? (
                <Pressable
                  testID="cc-delegate-open-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("botGraph.delegateOpenButton")}
                  hitSlop={4}
                  onPress={() => setDelegateModalOpen(true)}
                  style={[
                    styles.mobileHeaderPlusBtn,
                    { backgroundColor: ccPalette.text, borderColor: ccPalette.borderStrong },
                  ]}
                >
                  <Icon name="Plus" size={16} color={ccPalette.bg} />
                </Pressable>
              ) : null}
            </View>

            {/* Layer 3: Single-row merged status strip + ⋯ overflow menu button */}
            <View testID="bot-graph-mobile-status-bar" style={styles.mobileStatusBar}>
              <Pressable
                testID="bot-graph-mobile-status-summary"
                accessibilityRole="button"
                hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                onPress={() => {
                  if (mobileStatusSummary.hasAlert) {
                    handleOpenAlertDrawer();
                  } else {
                    setViewMode("topology");
                    setMobileLivePane("tasks");
                  }
                }}
                style={styles.mobileStatusSummaryBtn}
              >
                <View
                  style={[styles.summaryDot, { backgroundColor: mobileStatusSummary.dotColor }]}
                />
                <Text
                  numberOfLines={1}
                  style={[styles.mobileStatusSummaryText, { color: theme.colors.foreground }]}
                >
                  {mobileStatusSummary.text}
                </Text>
              </Pressable>

              <View style={styles.mobileStatusRight}>
                {viewMode === "topology" && (blockedTaskCount > 0 || needsReplyThreadCount > 0) ? (
                  <Pressable
                    testID="cc-alert-primary-action-btn"
                    accessibilityRole="button"
                    accessibilityLabel={alertPrimaryActionLabel}
                    hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                    onPress={handleOpenAlertDrawer}
                    style={[
                      styles.mobileAlertChipBtn,
                      {
                        backgroundColor:
                          blockedTaskCount > 0 ? ccPalette.badSoft : ccPalette.warnSoft,
                        borderColor:
                          blockedTaskCount > 0 ? ccPalette.badBorder : ccPalette.warnBorder,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.alertPrimaryBtnText,
                        { color: blockedTaskCount > 0 ? ccPalette.bad : ccPalette.warn },
                      ]}
                    >
                      {alertPrimaryActionLabel}
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  testID="bot-graph-mobile-menu-btn"
                  accessibilityRole="button"
                  accessibilityLabel={
                    activeTruncationKeys.length > 0
                      ? t("botGraph.mobileMenuTruncatedBadgeA11y", {
                          count: activeTruncationKeys.length,
                        })
                      : t("botGraph.mobileMenuOpenA11y")
                  }
                  accessibilityState={{ expanded: mobileMenuOpen }}
                  hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                  onPress={openMobileMenu}
                  style={[
                    styles.mobileMenuBtn,
                    {
                      backgroundColor:
                        mobileMenuOpen || includeHidden || show30dOverlay
                          ? theme.colors.surface2
                          : theme.colors.surface0,
                      borderColor:
                        mobileMenuOpen || activeTruncationKeys.length > 0
                          ? theme.colors.accent
                          : theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="MoreHorizontal" size={16} color={theme.colors.foreground} />
                  {activeTruncationKeys.length > 0 ? (
                    <View
                      testID="bot-graph-mobile-menu-badge"
                      style={[
                        styles.mobileMenuBadgeDot,
                        { backgroundColor: ccPalette.warn, borderColor: theme.colors.surface1 },
                      ]}
                    />
                  ) : null}
                </Pressable>
              </View>
            </View>
          </>
        ) : null}
        {!isMobileCompact && isNarrowTopBar ? (
          <>
            <View testID="bot-graph-topbar-row-1" style={styles.compactTitleRow}>
              <View style={styles.compactTitleLeft}>
                <BoundNavHistoryControls
                  theme={theme}
                  compact
                  hideBackButton={isNativeCompact}
                  showSourcePill={false}
                  showHistoryMenu={false}
                  testIDPrefix="bot-graph-compact-nav"
                  navigation={navigation}
                  openScreen={effectiveOpenScreen}
                />
                <Icon name="GitMerge" size={16} color={theme.colors.accent} />
                <Text
                  numberOfLines={1}
                  style={[styles.compactScreenTitleText, { color: theme.colors.foreground }]}
                >
                  {t("botGraph.screenTitle")}
                </Text>
              </View>
              <View style={styles.compactHeaderActions}>
                {viewMode === "topology" ? renderTruncatedPill(true) : null}
                {viewMode === "topology" ? renderFilterPopoverButton(true, isNativeCompact) : null}
                {showOpenInBrowser && !(isNativeCompact && viewMode === "topology") ? (
                  <ActionButton
                    testID="bot-graph-open-browser-btn"
                    accessibilityLabel={t("botGraph.openInBrowserAction")}
                    icon="ExternalLink"
                    variant="outline"
                    compactSize
                    hitSlop={layout.compact ? 5 : undefined}
                    theme={theme}
                    compactLayout
                    style={styles.compactRefreshBtn}
                    onPress={handleOpenInBrowser}
                  />
                ) : null}
                <ActionButton
                  accessibilityLabel={t("botGraph.refreshAction")}
                  icon="RefreshCw"
                  variant="outline"
                  compactSize
                  hitSlop={layout.compact ? 5 : undefined}
                  theme={theme}
                  compactLayout
                  style={styles.compactRefreshBtn}
                  onPress={refreshActiveTab}
                />
                <ActionButton
                  testID="cc-theme-toggle-btn"
                  accessibilityLabel={
                    effectiveIsDark
                      ? t("botGraph.themeSwitchToLight")
                      : t("botGraph.themeSwitchToDark")
                  }
                  icon={effectiveIsDark ? "Sun" : "Moon"}
                  variant="outline"
                  compactSize
                  hitSlop={layout.compact ? 5 : undefined}
                  theme={theme}
                  compactLayout
                  style={styles.compactRefreshBtn}
                  onPress={() => setThemeMode(effectiveIsDark ? "light" : "dark")}
                />
                <ActionButton
                  testID="cc-delegate-open-btn"
                  accessibilityLabel={t("botGraph.delegateOpenButton")}
                  icon="Plus"
                  variant="primary"
                  compactSize
                  hitSlop={layout.compact ? 5 : undefined}
                  theme={theme}
                  compactLayout
                  style={styles.compactRefreshBtn}
                  onPress={() => setDelegateModalOpen(true)}
                />
              </View>
            </View>
            <View testID="bot-graph-controls-row" style={styles.controlsRowCompactScrollWrap}>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.compactTabsScroll}
                contentContainerStyle={styles.controlsTabsScrollContent}
              >
                <SegmentedTabs<BotGraphScreenTab>
                  options={viewOptions}
                  value={viewMode}
                  onChange={(next) => {
                    setViewMode(next);
                    setSelection(null);
                    setPendingHighlightTaskId(null);
                  }}
                  theme={theme}
                  compactLayout
                />
              </ScrollView>
              <View
                testID="bot-graph-tabs-scroll-fade"
                pointerEvents="none"
                style={styles.tabsScrollFadeRight}
              >
                <View
                  style={[
                    styles.tabsScrollFadeStep,
                    { backgroundColor: withColorAlpha(theme.colors.surface1, 0.3) },
                  ]}
                />
                <View
                  style={[
                    styles.tabsScrollFadeStep,
                    { backgroundColor: withColorAlpha(theme.colors.surface1, 0.65) },
                  ]}
                />
                <View
                  style={[
                    styles.tabsScrollFadeStep,
                    { backgroundColor: withColorAlpha(theme.colors.surface1, 0.94) },
                  ]}
                />
              </View>
            </View>
          </>
        ) : null}
        {!isMobileCompact && !isNarrowTopBar ? (
          <View style={styles.desktopTopBarStack}>
            <View testID="bot-graph-topbar-row-1" style={styles.desktopTopBarRow}>
              <View style={styles.titleBlock}>
                <BoundNavHistoryControls
                  theme={theme}
                  compact={false}
                  showSourcePill={false}
                  showHistoryMenu
                  currentHostId={resolvedHostId || host.id}
                  currentHostLabel={host.label}
                  testIDPrefix="bot-graph-nav"
                  navigation={navigation}
                  openScreen={effectiveOpenScreen}
                />
                <Icon name="GitMerge" size={16} color={theme.colors.accent} />
                <Text
                  numberOfLines={1}
                  style={[styles.screenTitleText, { color: theme.colors.foreground }]}
                >
                  {t("botGraph.screenTitle")}
                </Text>
                <SegmentedTabs<BotGraphScreenTab>
                  options={viewOptions}
                  value={viewMode}
                  onChange={(next) => {
                    setViewMode(next);
                    setSelection(null);
                    setPendingHighlightTaskId(null);
                  }}
                  theme={theme}
                  compactLayout={false}
                />
                {renderHostPills(false)}
              </View>

              <View style={styles.desktopRightCluster}>
                {viewMode === "topology" ? (
                  <>
                    {renderWaitingPermissionPill()}
                    {renderNeedsReplyPill()}
                    {renderRunningPill()}
                    {renderTruncatedPill(false)}
                    {renderFilterPopoverButton(false)}
                  </>
                ) : null}
                {showOpenInBrowser ? (
                  <ActionButton
                    testID="bot-graph-open-browser-btn"
                    accessibilityLabel={t("botGraph.openInBrowserAction")}
                    icon="ExternalLink"
                    variant="outline"
                    compactSize
                    theme={theme}
                    compactLayout={false}
                    onPress={handleOpenInBrowser}
                  />
                ) : null}
                <ActionButton
                  accessibilityLabel={t("botGraph.refreshAction")}
                  label={t("botGraph.refreshAction")}
                  icon="RefreshCw"
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={false}
                  onPress={refreshActiveTab}
                />
                <Pressable
                  testID="cc-theme-toggle-btn"
                  accessibilityRole="button"
                  accessibilityLabel={
                    effectiveIsDark
                      ? t("botGraph.themeSwitchToLight")
                      : t("botGraph.themeSwitchToDark")
                  }
                  onPress={() => setThemeMode(effectiveIsDark ? "light" : "dark")}
                  style={[
                    styles.headerToolBtn,
                    { backgroundColor: ccPalette.surface2, borderColor: ccPalette.border },
                  ]}
                >
                  <Icon name={effectiveIsDark ? "Sun" : "Moon"} size={13} color={ccPalette.text} />
                  <Text style={[styles.headerToolBtnText, { color: ccPalette.text }]}>
                    {effectiveIsDark ? t("botGraph.themeLightLabel") : t("botGraph.themeDarkLabel")}
                  </Text>
                </Pressable>
                <Pressable
                  testID="cc-delegate-open-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("botGraph.delegateOpenButton")}
                  onPress={() => setDelegateModalOpen(true)}
                  style={[
                    styles.delegatePrimaryBtn,
                    { backgroundColor: ccPalette.text, borderColor: ccPalette.text },
                  ]}
                >
                  <Icon name="Plus" size={13} color={ccPalette.bg} />
                  <Text style={[styles.delegatePrimaryBtnText, { color: ccPalette.bg }]}>
                    {t("botGraph.delegateOpenButton")}
                  </Text>
                  <View
                    style={[
                      styles.keycapBadge,
                      { borderColor: withColorAlpha(ccPalette.bg, 0.35) },
                    ]}
                  >
                    <Text style={[styles.keycapText, { color: ccPalette.bg }]}>N</Text>
                  </View>
                </Pressable>
              </View>
            </View>

            {viewMode === "topology" ? (
              <View
                testID="bot-graph-controls-row"
                style={[
                  styles.desktopSubRow,
                  {
                    borderTopColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <View style={styles.desktopSubLeft}>{renderP0ActionStrip(false)}</View>
                <View style={styles.desktopSubRight}>{renderFutureViewModeToggle(false)}</View>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {!isMobileCompact &&
      ((showTruncatedPopover && activeTruncationKeys.length > 0) || showFilterPopover) ? (
        <Pressable
          testID="bot-graph-truncated-backdrop"
          accessibilityRole="button"
          accessibilityLabel={t("botGraph.closeActionA11y")}
          onPress={() => {
            setShowTruncatedPopover(false);
            setShowFilterPopover(false);
          }}
          style={styles.popoverBackdrop}
        />
      ) : null}

      {errorMsg && (viewMode === "topology" || viewMode === "task_flow") ? (
        <View
          style={[
            styles.errorBanner,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
          <Text style={{ fontSize: 12, color: theme.colors.statusDanger, flex: 1 }}>
            {errorMsg}
          </Text>
        </View>
      ) : null}

      {hiddenActorPendingRetries.length > 0 ? (
        <View
          testID="bot-graph-pending-retries-banner"
          style={[
            styles.pendingRetriesBanner,
            {
              borderColor: withColorAlpha(theme.colors.statusWarning, 0.45),
              backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.08),
            },
          ]}
        >
          <Icon name="RefreshCw" size={12} color={theme.colors.statusWarning} />
          <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
            {hiddenActorPendingRetries.length === 1
              ? t("botGraph.liveBlockedPendingRetriesBannerOne")
              : t("botGraph.liveBlockedPendingRetriesBanner", {
                  count: hiddenActorPendingRetries.length,
                })}
          </Text>
          <Pressable
            testID="bot-graph-pending-retries-open-btn"
            accessibilityRole="button"
            onPress={() => {
              const first = hiddenActorPendingRetries[0]!;
              const botPool = topology?.bots ?? activeDrawerTopology?.bots ?? [];
              const targetBot =
                botPool.find((b) => b.botId === first.drawerBotId) ??
                botPool.find((b) => b.botId === first.targetOwnerBotId) ??
                botPool.find((b) => b.botId === first.originalOwnerBotId) ??
                botPool[0];
              if (targetBot) {
                setSelection({
                  kind: "bot_blocked",
                  bot: targetBot,
                  focusRootTaskId: first.rootTaskId,
                });
              }
            }}
            style={[
              styles.pendingRetriesBtn,
              {
                borderColor: withColorAlpha(theme.colors.statusWarning, 0.55),
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusWarning }}>
              {t("botGraph.liveBlockedViewRetriesAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {viewMode === "topology" && show30dOverlay && tabErrorMsg ? (
        <View
          testID="bot-graph-overlay-error"
          style={[
            styles.errorBanner,
            {
              borderColor: withColorAlpha(theme.colors.statusWarning, 0.55),
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Icon name="AlertCircle" size={13} color={theme.colors.statusWarning} />
          <Text style={{ fontSize: 12, color: theme.colors.statusWarning, flex: 1 }}>
            {tabErrorMsg}
          </Text>
        </View>
      ) : null}

      <View style={styles.mainBody}>
        <View style={[styles.canvasPane, isMobileCompact && styles.canvasPaneMobileCompact]}>
          {!isMobileCompact &&
          isNarrowTopBar &&
          (selectableHostEntries.length > 1 || viewMode === "topology") ? (
            <View style={styles.narrowTopMeta}>
              {renderHostPills(layout.compact)}
              {viewMode === "topology" ? (
                <>
                  <View style={styles.narrowFutureToggleRow}>
                    <View
                      testID="bot-graph-narrow-status-pills"
                      style={styles.narrowStatusPillsWrap}
                    >
                      {renderWaitingPermissionPill(true)}
                      {renderNeedsReplyPill(true)}
                      {renderRunningPill(true)}
                    </View>
                    {renderFutureViewModeToggle(true)}
                  </View>
                  {renderP0ActionStrip(true)}
                </>
              ) : null}
            </View>
          ) : null}

          {(() => {
            if (!activeHostEntry) {
              const targetHostSummary = resolvedHostId
                ? (paseoHosts.find((p) => p.serverId === resolvedHostId) ?? null)
                : null;
              const resolvedHostDisplayName =
                targetHostSummary?.label?.trim() ||
                (host?.id === resolvedHostId ? host.label?.trim() : undefined) ||
                resolvedHostId;
              const isHostUnreachable =
                targetHostSummary?.status === "offline" || targetHostSummary?.status === "error";
              const hasPendingHostRegistration = hosts.some((h) => h.hostId === null);
              const isHostConnecting = Boolean(
                resolvedHostId &&
                !isHostUnreachable &&
                (targetHostSummary?.status === "connecting" ||
                  targetHostSummary?.status === "idle" ||
                  hasPendingHostRegistration),
              );
              if (isHostConnecting) {
                return (
                  <View
                    testID="bot-graph-screen-host-connecting"
                    style={[
                      styles.emptyHostCard,
                      { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                    ]}
                  >
                    <Loading />
                    <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
                      {t("bots.tasksScreenHostConnecting", { host: resolvedHostDisplayName })}
                    </Text>
                  </View>
                );
              }
              if (resolvedHostId) {
                return (
                  <View
                    testID="bot-graph-screen-host-offline"
                    style={[
                      styles.emptyHostCard,
                      { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                    ]}
                  >
                    <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
                    <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
                      {t("bots.tasksScreenHostOffline", { host: resolvedHostDisplayName })}
                    </Text>
                  </View>
                );
              }
              return (
                <View
                  testID="bot-graph-screen-no-host"
                  style={[
                    styles.emptyHostCard,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Icon name="GitMerge" size={16} color={theme.colors.foregroundMuted} />
                  <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
                    {t("bots.tasksScreenNoHost")}
                  </Text>
                </View>
              );
            }
            return (
              <>
                {viewMode === "topology" && loadingTopo && !topology ? <Loading /> : null}
                {viewMode === "topology" && topology ? (
                  <View style={styles.visibleLiveViewWrap}>
                    <BotGraphLiveView
                      topology={topology}
                      historyOverlayEdges={historyOverlayEdges}
                      show30dOverlay={show30dOverlay}
                      showIdleBots={showIdleBots}
                      hideRightRail={Boolean(resolvedSelection) && containerWidth < 1720}
                      isActive
                      mobileCompact={isMobileCompact}
                      mobileLivePane={mobileLivePane}
                      onChangeMobileLivePane={setMobileLivePane}
                      groupBy={liveGroupBy}
                      onChangeGroupBy={setLiveGroupBy}
                      showLegend={liveShowLegend}
                      onToggleLegend={() => setLiveShowLegend((cur) => !cur)}
                      motionEnabled={liveMotionEnabled}
                      onToggleMotion={() =>
                        setLiveUserMotionOverride((cur) => !(cur ?? !liveSystemReducedMotion))
                      }
                      diagramMode={
                        futureViewMode === "office" || futureViewMode === "flow"
                          ? futureViewMode
                          : "eco"
                      }
                      ecoViewMode={ecoViewMode}
                      onChangeEcoViewMode={setEcoViewMode}
                      selectedKey={selectedKey}
                      containerWidth={
                        wideDesktop && resolvedSelection
                          ? containerWidth - 396
                          : containerWidth - (isMobileCompact ? 8 : 24)
                      }
                      theme={theme}
                      hostId={resolvedHostId}
                      actorMemberId={effectiveActorMemberId}
                      palette={ccPalette}
                      onToggle30dOverlay={handleToggle30dOverlay}
                      onToggleIdleBots={() => setShowIdleBots((prev) => !prev)}
                      onClearSelection={() => setSelection(null)}
                      onSelect={(nextSel) => setSelection(nextSel)}
                      onOpenBotSchedules={(bot) => setSelection({ kind: "bot_schedules", bot })}
                      onOpenBotBlockedTasks={(bot) => setSelection({ kind: "bot_blocked", bot })}
                      onOpenBlockedForRoot={(choice) => {
                        const blockedSubtask = (topology.tasks ?? []).find(
                          (tk) => tk.rootTaskId === choice.rootTaskId && tk.status === "blocked",
                        );
                        const replyThread = !blockedSubtask
                          ? (topology.threads ?? []).find(
                              (thr) =>
                                (thr.needsReply || thr.runtimeStatus === "needs_input") &&
                                (thr.relatedRootTaskIds ?? []).includes(choice.rootTaskId),
                            )
                          : undefined;
                        const targetBot =
                          (blockedSubtask
                            ? topology.bots.find((b) => b.botId === blockedSubtask.ownerBotId)
                            : undefined) ??
                          (replyThread
                            ? topology.bots.find((b) => b.botId === replyThread.botId)
                            : undefined) ??
                          topology.bots.find((b) => b.botId === choice.ownerBotId) ??
                          topology.bots[0];
                        if (targetBot) {
                          setSelection({
                            kind: "bot_blocked",
                            bot: targetBot,
                            focusRootTaskId: choice.rootTaskId,
                          });
                        }
                      }}
                      onOpenRootTask={(rootTaskId) => handleOpenTaskFlow(rootTaskId)}
                      onJumpToTriggers={() => {
                        setViewMode("triggers");
                        setSelection(null);
                      }}
                      onJumpToArchivedWorkspaces={() => {
                        setHistorySubTab("archived");
                        setViewMode("history");
                        setSelection(null);
                      }}
                      onOpenEmptyWorkspaces={() => {
                        const emptyWs = topology.workspaceGroups.filter(
                          (wg) => wg.activeAgents.length === 0,
                        );
                        setSelection({ kind: "empty_workspaces", workspaces: emptyWs });
                      }}
                      onTaskMutated={refreshActiveTab}
                      onToast={showCommandCenterToast}
                    />
                  </View>
                ) : null}

                {viewMode === "task_flow" ? (
                  <BotTaskFlowView
                    rootTaskChoices={topology?.rootTaskChoices ?? []}
                    selectedRootTaskIds={selectedRootTaskIds}
                    maxRootsHintVisible={maxRootsHintVisible}
                    flow={flow}
                    workspaceGroups={topology?.workspaceGroups}
                    topologyTruncated={topology?.truncated}
                    loading={loadingFlow}
                    layoutMode={layoutMode}
                    selectedTaskId={selectedKey ?? pendingHighlightTaskId}
                    containerWidth={
                      wideDesktop && resolvedSelection
                        ? containerWidth - 396
                        : containerWidth - (isMobileCompact ? 8 : 24)
                    }
                    compactLayout={layout.compact}
                    theme={theme}
                    onToggleRootTask={handleToggleRootTask}
                    onRemoveRootTask={handleRemoveRootTask}
                    onChangeLayoutMode={setLayoutMode}
                    onSelectTask={(task) => setSelection({ kind: "task_node", task })}
                    onLocateInTopology={handleLocateInTopology}
                    onSelectAgent={(ag) => setSelection({ kind: "agent", agent: ag })}
                  />
                ) : null}

                {viewMode === "triggers" ? (
                  <BotTriggersTabView
                    topology={triggersTopology}
                    loading={loadingTab}
                    errorMsg={tabErrorMsg}
                    containerWidth={
                      wideDesktop && resolvedSelection
                        ? containerWidth - 396
                        : containerWidth - (isMobileCompact ? 8 : 24)
                    }
                    theme={theme}
                    onRetry={() => void loadTabTopology("triggers", { force: true })}
                    onSelectTrigger={(trigger) => setSelection({ kind: "trigger", trigger })}
                  />
                ) : null}

                {viewMode === "history" ? (
                  <BotHistoryTabView
                    subTab={historySubTab}
                    eventFilter={historyEventFilter}
                    eventsTopology={historyEventsTopology}
                    archivedTopology={archivedTopology}
                    loading={loadingTab}
                    errorMsg={tabErrorMsg}
                    containerWidth={
                      wideDesktop && resolvedSelection
                        ? containerWidth - 396
                        : containerWidth - (isMobileCompact ? 8 : 24)
                    }
                    theme={theme}
                    onChangeSubTab={(next) => {
                      setHistorySubTab(next);
                      setSelection(null);
                    }}
                    onChangeEventFilter={setHistoryEventFilter}
                    onRetry={() =>
                      void loadTabTopology(
                        historySubTab === "archived" ? "archived" : "history_30d",
                        {
                          force: true,
                        },
                      )
                    }
                    onSelectEdge={(edge) => setSelection({ kind: "edge", edge })}
                    onSelectTrigger={(trigger) => setSelection({ kind: "trigger", trigger })}
                    onSelectAgent={(agent) => setSelection({ kind: "agent", agent })}
                    onSelectWorkspace={(workspace) =>
                      setSelection({ kind: "workspace", workspace })
                    }
                  />
                ) : null}
              </>
            );
          })()}
        </View>

        <BotGraphDetailDrawer
          selection={resolvedSelection}
          hostId={resolvedHostId}
          actorMemberId={effectiveActorMemberId}
          topology={
            resolvedSelection?.kind === "bot_blocked"
              ? (topology ?? activeDrawerTopology)
              : activeDrawerTopology
          }
          flow={flow}
          wideDesktop={wideDesktop}
          theme={theme}
          layout={layout}
          navigation={navigation}
          pendingBlockedRetries={pendingBlockedRetries}
          onChangePendingBlockedRetries={setPendingBlockedRetries}
          dispatchedBlockedThreads={dispatchedBlockedThreads}
          onChangeDispatchedBlockedThreads={setDispatchedBlockedThreads}
          onClose={() => {
            setSelection(null);
            setPendingHighlightTaskId(null);
          }}
          onOpenTaskFlow={handleOpenTaskFlow}
          onLocateInTopology={handleLocateInTopology}
          onOpenTriggersTab={() => {
            setViewMode("triggers");
            setSelection(null);
          }}
          onPermissionCompleted={refreshActiveTab}
          onToast={showCommandCenterToast}
        />
      </View>

      {isMobileCompact ? renderMobileMenuModal() : null}

      <BotCommandCenterDelegateModal
        open={delegateModalOpen}
        hostId={resolvedHostId}
        actorMemberId={effectiveActorMemberId}
        bots={topology?.bots ?? []}
        workspaces={topology?.workspaceGroups ?? []}
        palette={ccPalette}
        theme={theme}
        compact={isMobileCompact}
        onClose={() => setDelegateModalOpen(false)}
        onDelegated={(_result, meta) => {
          refreshActiveTab();
          showCommandCenterToast({
            tone: "ok",
            message: t("botGraph.delegateSuccessToast", { name: meta.targetBotName }),
          });
        }}
      />

      {toastState
        ? (() => {
            let toastBorder = ccPalette.okBorder;
            let toastDot = ccPalette.ok;
            if (toastState.tone === "bad") {
              toastBorder = ccPalette.badBorder;
              toastDot = ccPalette.bad;
            } else if (toastState.tone === "warn") {
              toastBorder = ccPalette.warnBorder;
              toastDot = ccPalette.warn;
            }
            return (
              <View
                testID="cc-toast-banner"
                style={[
                  styles.toastBottomLeft,
                  layout.compact &&
                    (Platform.OS === "web" ? styles.toastCompactWeb : styles.toastCompactNative),
                  {
                    backgroundColor: ccPalette.surfaceElevated,
                    borderColor: toastBorder,
                  },
                ]}
              >
                <View style={[styles.toastDot, { backgroundColor: toastDot }]} />
                <Text
                  style={[
                    styles.toastText,
                    layout.compact && styles.toastTextCompact,
                    { color: ccPalette.text },
                  ]}
                >
                  {toastState.message}
                </Text>
                <Pressable
                  testID="cc-toast-close-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("botGraph.closeActionA11y")}
                  hitSlop={16}
                  onPress={() => setToastState(null)}
                >
                  <Icon name="X" size={12} color={ccPalette.textMuted} />
                </Pressable>
              </View>
            );
          })()
        : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    position: "relative",
    minWidth: 0,
    maxWidth: "100%",
    overflow: "hidden",
  },
  topBar: {
    borderBottomWidth: 1,
    zIndex: 50,
    minWidth: 0,
    maxWidth: "100%",
  },
  topBarCompact: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  topBarMobileCompact: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  mobileTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    minHeight: 36,
  },
  mobileTitleLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  mobileHeaderPlusBtn: {
    minWidth: 36,
    minHeight: 36,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  mobileTabsRow: {
    flexDirection: "row",
    alignItems: "center",
    width: "100%",
    maxWidth: "100%",
    minWidth: 0,
    flexShrink: 1,
    flexWrap: "wrap",
  },
  mobileTabsRowWithPlus: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  mobileTabsStretchWrap: {
    flex: 1,
    minWidth: 0,
    alignSelf: "stretch",
  },
  mobileStatusBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    minHeight: 36,
  },
  mobileStatusSummaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
    minHeight: 32,
  },
  mobileStatusSummaryText: {
    fontSize: 12,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
  mobileStatusRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  mobileAlertChipBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    minHeight: 32,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  mobileMenuBtn: {
    position: "relative",
    minWidth: 36,
    minHeight: 36,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  mobileMenuBadgeDot: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  mobileMenuBody: {
    gap: 14,
    paddingBottom: 8,
  },
  mobileMenuSection: {
    gap: 8,
  },
  mobileMenuSectionTitle: {
    fontSize: 11,
    fontWeight: "600",
  },
  mobileMenuTruncHead: {
    flexDirection: "row",
    alignItems: "center",
  },
  mobileMenuChipGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
  },
  mobileMenuChip: {
    minHeight: 36,
    paddingHorizontal: 6,
    justifyContent: "center",
  },
  mobileMenuActionBtn: {
    minHeight: 36,
    paddingHorizontal: 10,
  },
  mobileMenuJumpBtn: {
    minHeight: 32,
    paddingHorizontal: 10,
  },
  mobileMenuGroupRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  mobileMenuGroupBtns: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  canvasPaneMobileCompact: {
    paddingHorizontal: 4,
    paddingVertical: 6,
  },
  desktopTopBarStack: {
    flexDirection: "column",
  },
  desktopTopBarRow: {
    position: "relative",
    zIndex: 80,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    rowGap: 8,
    columnGap: 12,
    paddingHorizontal: 16,
    paddingVertical: 8,
    minHeight: 48,
  },
  desktopRightCluster: {
    position: "relative",
    zIndex: 85,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flexShrink: 1,
    maxWidth: "100%",
  },
  desktopSubRow: {
    position: "relative",
    zIndex: 30,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 6,
    borderTopWidth: 1,
    maxWidth: "100%",
    flexShrink: 1,
  },
  desktopSubLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  desktopSubRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 0,
  },
  narrowFutureToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
    marginBottom: 4,
  },
  futureModeWrap: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 8,
    padding: 2,
    gap: 2,
    flexShrink: 0,
  },
  futureModeBtn: {
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  futureModeText: {
    fontSize: 11,
  },
  hiddenPreservedView: {
    display: "none",
  },
  visibleLiveViewWrap: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  compactTitleRow: {
    position: "relative",
    zIndex: 80,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    width: "100%",
  },
  compactTitleLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  compactHeaderActions: {
    position: "relative",
    zIndex: 85,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  compactScreenTitleText: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 1,
  },
  controlsRowCompactScrollWrap: {
    position: "relative",
    zIndex: 10,
    width: "100%",
    maxWidth: "100%",
    minWidth: 0,
    flexShrink: 1,
    flexWrap: "wrap",
    overflow: "hidden",
  },
  compactTabsScroll: {
    width: "100%",
    maxWidth: "100%",
  },
  controlsTabsScrollContent: {
    flexDirection: "row",
    alignItems: "center",
    paddingRight: 12,
  },
  tabsScrollFadeRight: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: 12,
    flexDirection: "row",
    zIndex: 5,
  },
  tabsScrollFadeStep: {
    width: 4,
    height: "100%",
  },
  narrowStatusPillsWrap: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    width: "100%",
    maxWidth: "100%",
    minWidth: 0,
  },
  compactRefreshBtn: {
    minWidth: 32,
    minHeight: 32,
    paddingHorizontal: 0,
    flexShrink: 0,
  },
  titleBlock: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flexShrink: 0,
    maxWidth: "100%",
    zIndex: 40,
  },
  screenTitleText: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 1,
  },
  summaryPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
    flexShrink: 0,
  },
  summaryPillCompactBadge: {
    paddingHorizontal: 6,
    paddingVertical: 3,
    gap: 3,
  },
  summaryPillCompactWrap: {
    flexShrink: 1,
    maxWidth: "100%",
  },
  summaryDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  summaryPillText: {
    fontSize: 11,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  summaryPillTextWrap: {
    flexShrink: 1,
  },
  truncatedAnchorWrap: {
    position: "relative",
    zIndex: 85,
  },
  filterAnchorWrap: {
    position: "relative",
    zIndex: 85,
  },
  narrowTopMeta: {
    gap: 6,
    marginBottom: 8,
  },
  p0StripRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "nowrap",
    gap: 8,
    width: "100%",
    minWidth: 0,
  },
  p0StripRowCompact: {
    flexWrap: "wrap",
    rowGap: 4,
  },
  p0ScrollFlex: {
    flex: 1,
    minWidth: 0,
  },
  p0StripCompact: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 6,
    width: "100%",
  },
  p0CompactHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  p0LabelWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  p0LabelText: {
    fontSize: 11,
    fontWeight: "600",
  },
  p0ChipsWrap: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  p0ChipsScroll: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  p0ChipsCompactStack: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 6,
    width: "100%",
  },
  p0CompactChipSlot: {
    width: "100%",
  },
  p0Chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingLeft: 10,
    paddingRight: 5,
    paddingVertical: 4,
    maxWidth: "100%",
  },
  p0GoBtn: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
    flexShrink: 0,
  },
  popoverBackdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 40,
  },
  truncatedPopover: {
    position: "absolute",
    top: "100%",
    right: 0,
    marginTop: 4,
    minWidth: 232,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
    zIndex: 90,
  },
  truncatedPopoverCompact: {
    right: 0,
    minWidth: 236,
    maxWidth: 320,
  },
  truncatedPopoverHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  truncatedList: {
    gap: 6,
  },
  truncatedItemRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  truncatedJumpBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
    flexShrink: 0,
  },
  hostPills: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    maxWidth: "100%",
  },
  hostPillsCompactRow: {
    maxWidth: "100%",
    flexShrink: 1,
  },
  hostPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
    maxWidth: "100%",
  },
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    maxWidth: "100%",
    flexShrink: 1,
  },
  controlsRowCompact: {
    width: "100%",
    justifyContent: "space-between",
  },
  toggleChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    marginHorizontal: 14,
    marginTop: 8,
    padding: 9,
  },
  pendingRetriesBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    marginHorizontal: 14,
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  pendingRetriesBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  mainBody: {
    flex: 1,
    flexDirection: "row",
    minWidth: 0,
    maxWidth: "100%",
    overflow: "hidden",
  },
  canvasPane: {
    flex: 1,
    padding: 12,
    minWidth: 0,
    maxWidth: "100%",
  },
  emptyHostCard: {
    margin: 4,
    padding: 16,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  headerToolBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  headerToolBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  delegatePrimaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  delegatePrimaryBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  keycapBadge: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  keycapText: {
    fontSize: 10,
    fontWeight: "600",
  },
  alertPrimaryBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    flexShrink: 0,
  },
  alertPrimaryBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  toastBottomLeft: {
    position: "absolute",
    left: 16,
    bottom: 92,
    zIndex: 120,
    maxWidth: 360,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  toastCompactWeb: {
    left: 12,
    right: 12,
    bottom: 16,
    maxWidth: "100%",
  },
  toastCompactNative: {
    left: 12,
    right: 12,
    bottom: 36,
    maxWidth: "100%",
  },
  toastDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    flexShrink: 0,
  },
  toastText: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  toastTextCompact: {
    flex: 1,
  },
});
