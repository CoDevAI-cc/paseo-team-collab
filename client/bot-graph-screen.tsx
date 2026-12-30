import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type LayoutChangeEvent, Pressable, StyleSheet, Text, View } from "react-native";
import { useHosts, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import {
  BOT_GRAPH_TASK_FLOW_DEFAULT_ROOTS,
  BOT_GRAPH_TASK_FLOW_MAX_ROOTS,
  aggregateFoldedTopologyEdges,
  computeTopologyNeedsReplySummary,
  getActiveTopologyTruncationKeys,
  isBotTaskActiveStatus,
  type BotGraphRootTaskChoice,
  type BotGraphTaskFlowLayoutMode,
  type BotGraphTaskFlowPayload,
  type BotGraphTopologyPayload,
  type BotGraphTruncationKey,
  type BotGraphViewMode,
} from "../shared/contracts.js";
import { BotGraphDetailDrawer, type BotGraphSelection } from "./bot-graph-detail-drawer.js";
import { BotTaskFlowView } from "./bot-task-flow-view.js";
import { BotTopologyView } from "./bot-topology-view.js";
import {
  getTeamCollabHostEntry,
  openHostBotWorkbench,
  subscribeBotTasksChanged,
  useTeamCollabHosts,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { BoundNavHistoryControls } from "./nav-history-controls.js";
import { ActionButton, SegmentedTabs } from "./ui-primitives.js";
import {
  getSidebarPreferences,
  subscribeWebEscapeKey,
  updateSidebarPreferences,
  useDefaultMemberId,
  useSidebarPreferences,
} from "./web.js";

const COMPACT_HOST_PILL_HIT_SLOP = { top: 10, bottom: 10, left: 4, right: 4 } as const;
const COMPACT_TOGGLE_CHIP_HIT_SLOP = { top: 9, bottom: 9, left: 4, right: 4 } as const;
const BOT_GRAPH_REFRESH_DEBOUNCE_MS = 400;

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

function parseInitialViewMode(raw: unknown): BotGraphViewMode {
  return raw === "task_flow" ? "task_flow" : "topology";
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
  if (selection.kind === "member") return selection.member.nodeKey;
  if (selection.kind === "trigger") return selection.trigger.nodeKey;
  if (selection.kind === "bot") return selection.bot.nodeKey;
  return selection.agent.nodeKey;
}

export function BotGraphScreen({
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
  const hosts = useTeamCollabHosts();
  const paseoHosts = useHosts();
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
  const showHistory30d = sidebarPrefs.botGraphShowHistory30d;

  const [selectedHostId, setSelectedHostId] = useState<string>(
    () => paramHostId ?? host?.id ?? hosts[0]?.hostId ?? "",
  );
  const [viewMode, setViewMode] = useState<BotGraphViewMode>(() =>
    parseInitialViewMode(params.tab),
  );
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
  const [focusNodeKey, setFocusNodeKey] = useState<string | null>(
    paramFocusBotId ? `bot:${paramFocusBotId}` : null,
  );
  const [pendingHighlightTaskId, setPendingHighlightTaskId] = useState<string | null>(paramTaskId);
  const [selection, setSelection] = useState<BotGraphSelection | null>(null);

  const [topology, setTopology] = useState<BotGraphTopologyPayload | null>(null);
  const [flow, setFlow] = useState<BotGraphTaskFlowPayload | null>(null);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [showTruncatedPopover, setShowTruncatedPopover] = useState(false);
  const [loadingTopo, setLoadingTopo] = useState(false);
  const [loadingFlow, setLoadingFlow] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(layout.compact ? 360 : 1200);

  const mountedRef = useRef(true);
  const topoSeqRef = useRef(0);
  const flowSeqRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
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
    [resolvedHostId],
  );

  const prevHostIdRef = useRef<string>(resolvedHostId);
  useEffect(() => {
    if (prevHostIdRef.current === resolvedHostId) {
      return;
    }
    prevHostIdRef.current = resolvedHostId;
    topoSeqRef.current += 1;
    flowSeqRef.current += 1;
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

    setSelection(null);
    setFlow(null);
    setTopology(null);
    setErrorMsg(null);
    setShowTruncatedPopover(false);
    setMaxRootsHintVisible(false);
    setSelectedRootTaskIds(nextSelected);
    selectedRootTaskIdsRef.current = nextSelected;
    const nextFocus = matchesParamHost ? [...paramRootTaskIds] : [];
    setFocusRootTaskIds(nextFocus);
    focusRootTaskIdsRef.current = nextFocus;
    setFocusNodeKey(matchesParamHost && paramFocusBotId ? `bot:${paramFocusBotId}` : null);
    setPendingHighlightTaskId(matchesParamHost ? paramTaskId : null);
  }, [
    resolvedHostId,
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
    if (paramFocusBotId) {
      setFocusNodeKey(`bot:${paramFocusBotId}`);
    }
  }, [
    params.tab,
    paramRootTaskIdsKey,
    paramTaskId,
    paramFocusBotId,
    nextFocusTick,
    persistRootTaskIdsForHost,
  ]);

  const loadTopology = useCallback(async () => {
    const seq = ++topoSeqRef.current;
    if (!activeHostEntry?.getBotTopology) {
      setTopology(null);
      setLoadingTopo(false);
      return;
    }
    const curFocusRoots = focusRootTaskIdsRef.current;
    setLoadingTopo(true);
    setErrorMsg(null);
    try {
      const payload = await activeHostEntry.getBotTopology({
        actorMemberId: effectiveActorMemberId,
        mode: showHistory30d ? "history_30d" : "live",
        includeHidden,
        includeHistory30d: showHistory30d,
        ...(curFocusRoots.length > 0
          ? { focusRootTaskId: curFocusRoots[0], focusRootTaskIds: [...curFocusRoots] }
          : {}),
      });
      if (!mountedRef.current || seq !== topoSeqRef.current) return;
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
      if (mountedRef.current && seq === topoSeqRef.current) {
        setLoadingTopo(false);
      }
    }
  }, [
    activeHostEntry,
    effectiveActorMemberId,
    includeHidden,
    showHistory30d,
    resolvedHostId,
    touchRootFocusTicks,
  ]);

  const loadTaskFlow = useCallback(
    async (rootIds: readonly string[]) => {
      const seq = ++flowSeqRef.current;
      const cleanIds = normalizeRootIdList(rootIds, BOT_GRAPH_TASK_FLOW_MAX_ROOTS);
      if (!activeHostEntry?.getBotTaskFlow || cleanIds.length === 0) {
        setFlow(null);
        setLoadingFlow(false);
        return;
      }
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
        if (mountedRef.current && seq === flowSeqRef.current) {
          setLoadingFlow(false);
        }
      }
    },
    [activeHostEntry, effectiveActorMemberId],
  );

  useEffect(() => {
    void loadTopology();
  }, [loadTopology, focusRootTaskIdsKey]);

  useEffect(() => {
    if (viewMode === "task_flow") {
      void loadTaskFlow(selectedRootTaskIdsRef.current);
    }
  }, [viewMode, selectedRootTaskIdsKey, loadTaskFlow]);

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
    const unsubscribe = subscribeBotTasksChanged(() => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        if (!mountedRef.current) return;
        void loadTopology();
        if (viewMode === "task_flow" && selectedRootTaskIdsRef.current.length > 0) {
          void loadTaskFlow(selectedRootTaskIdsRef.current);
        }
      }, BOT_GRAPH_REFRESH_DEBOUNCE_MS);
    });
    return () => {
      unsubscribe();
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [loadTopology, loadTaskFlow, viewMode]);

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
      setFocusNodeKey(loc.nodeKey ?? null);
      setPendingHighlightTaskId(null);
      setViewMode("topology");
      setSelection(null);
    },
    [],
  );

  const handleToggleTopologyFocusRoot = useCallback((rootTaskId: string) => {
    const cleanId = rootTaskId.trim();
    if (!cleanId) return;
    const prev = focusRootTaskIdsRef.current;
    let next: string[];
    if (prev.includes(cleanId)) {
      next = prev.filter((id) => id !== cleanId);
    } else if (prev.length >= BOT_GRAPH_TASK_FLOW_MAX_ROOTS) {
      next = [...prev.slice(1), cleanId];
    } else {
      next = [...prev, cleanId];
    }
    focusRootTaskIdsRef.current = next;
    setFocusRootTaskIds(next);
    setFocusNodeKey(null);
  }, []);

  const handleCanvasLayout = useCallback((ev: LayoutChangeEvent) => {
    const nextWidth = Math.round(ev.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setContainerWidth(nextWidth);
    }
  }, []);

  const viewOptions = useMemo(
    () => [
      { value: "topology" as const, label: t("botGraph.tabTopology") },
      { value: "task_flow" as const, label: t("botGraph.tabTaskFlow") },
    ],
    [t],
  );

  const needsReplySummary = useMemo(
    () => (topology ? computeTopologyNeedsReplySummary(topology) : null),
    [topology],
  );
  const activeTruncationKeys = useMemo(
    () => getActiveTopologyTruncationKeys(topology?.truncated),
    [topology?.truncated],
  );

  useEffect(() => {
    if (activeTruncationKeys.length === 0 && showTruncatedPopover) {
      setShowTruncatedPopover(false);
    }
  }, [activeTruncationKeys.length, showTruncatedPopover]);

  useEffect(() => {
    setShowTruncatedPopover(false);
  }, [viewMode]);

  useEffect(() => {
    if (!showTruncatedPopover) {
      return;
    }
    return subscribeWebEscapeKey(() => setShowTruncatedPopover(false));
  }, [showTruncatedPopover]);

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
      if (topology) {
        for (const wg of topology.workspaceGroups) {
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
    if (!topology) return selection;
    if (selection.kind === "member") {
      const fresh = topology.members.find((m) => m.nodeKey === selection.member.nodeKey);
      return fresh ? { kind: "member", member: fresh } : null;
    }
    if (selection.kind === "trigger") {
      const fresh = topology.triggers.find((tr) => tr.nodeKey === selection.trigger.nodeKey);
      return fresh ? { kind: "trigger", trigger: fresh } : null;
    }
    if (selection.kind === "bot") {
      const fresh = topology.bots.find((b) => b.nodeKey === selection.bot.nodeKey);
      return fresh ? { kind: "bot", bot: fresh } : null;
    }
    if (selection.kind === "thread") {
      const fresh = (topology.threads ?? []).find(
        (thr) => thr.nodeKey === selection.thread.nodeKey,
      );
      return fresh ? { kind: "thread", thread: fresh } : null;
    }
    if (selection.kind === "topology_task") {
      const fresh = (topology.tasks ?? []).find((t) => t.nodeKey === selection.task.nodeKey);
      return fresh ? { kind: "topology_task", task: fresh } : null;
    }
    if (selection.kind === "handoff_target") {
      const fresh = (topology.handoffTargets ?? []).find(
        (ht) => ht.nodeKey === selection.target.nodeKey,
      );
      return fresh ? { kind: "handoff_target", target: fresh } : null;
    }
    if (selection.kind === "workspace" || selection.kind === "archived_agents") {
      const fresh = topology.workspaceGroups.find(
        (wg) => wg.nodeKey === selection.workspace.nodeKey,
      );
      return fresh ? { kind: selection.kind, workspace: fresh } : null;
    }
    const fresh = topology.edges.find((e) => e.edgeKey === selection.edge.edgeKey);
    if (selection.sourceEdges && selection.sourceEdges.length > 0) {
      const freshSources = selection.sourceEdges
        .map((se) => topology.edges.find((e) => e.edgeKey === se.edgeKey))
        .filter((e): e is NonNullable<typeof e> => Boolean(e));
      if (freshSources.length === 0) return null;
      if (freshSources.length === 1) {
        return {
          kind: "edge",
          edge: freshSources[0]!,
          sourceEdges: freshSources,
        };
      }
      const recomputed = aggregateFoldedTopologyEdges(freshSources, (nodeKey) => {
        if (
          selection.sourceEdges?.some((se) => se.fromNodeKey === nodeKey) &&
          selection.edge.fromNodeKey !== nodeKey
        ) {
          return selection.edge.fromNodeKey;
        }
        if (
          selection.sourceEdges?.some((se) => se.toNodeKey === nodeKey) &&
          selection.edge.toNodeKey !== nodeKey
        ) {
          return selection.edge.toNodeKey;
        }
        return nodeKey;
      });
      const merged = recomputed[0];
      if (!merged) return null;
      return {
        kind: "edge",
        edge: {
          ...merged,
          edgeKey: selection.edge.edgeKey,
          fromNodeKey: selection.edge.fromNodeKey,
          toNodeKey: selection.edge.toNodeKey,
        },
        sourceEdges: freshSources,
      };
    }
    return fresh ? { kind: "edge", edge: fresh } : null;
  }, [selection, topology, flow, viewMode]);

  const wideDesktop = containerWidth >= 1100;
  const isNarrowTopBar = layout.compact || containerWidth < 760;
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

  const renderNeedsReplyPill = () =>
    needsReplyLabel ? (
      <View
        testID="bot-graph-needs-reply-summary"
        style={[
          styles.summaryPill,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.statusWarning,
          },
        ]}
      >
        <View style={[styles.summaryDot, { backgroundColor: theme.colors.statusWarning }]} />
        <Text
          numberOfLines={1}
          style={[styles.summaryPillText, { color: theme.colors.statusWarning }]}
        >
          {needsReplyLabel}
        </Text>
      </View>
    ) : null;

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
            accessibilityLabel={t("botGraph.closeDrawerA11y")}
            onPress={() => setShowTruncatedPopover(false)}
          >
            <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
        <View style={styles.truncatedChipsRow}>
          {activeTruncationKeys.map((key) => (
            <View
              key={key}
              style={[
                styles.truncatedItemChip,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.statusWarning,
                },
              ]}
            >
              <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.statusWarning }}>
                {t(TRUNCATION_LABEL_KEYS[key])}
              </Text>
            </View>
          ))}
        </View>
      </View>
    ) : null;

  const renderTruncatedPill = (compact: boolean = false) =>
    activeTruncationKeys.length > 0 ? (
      <View style={styles.truncatedAnchorWrap}>
        <Pressable
          testID="bot-graph-truncated-pill"
          accessibilityRole="button"
          accessibilityState={{ expanded: showTruncatedPopover }}
          onPress={() => setShowTruncatedPopover((prev) => !prev)}
          style={[
            styles.summaryPill,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.statusWarning,
            },
          ]}
        >
          <Icon name="AlertCircle" size={11} color={theme.colors.statusWarning} />
          <Text
            numberOfLines={1}
            style={[styles.summaryPillText, { color: theme.colors.statusWarning }]}
          >
            {t("botGraph.truncatedPillLabel", { count: activeTruncationKeys.length })}
          </Text>
        </Pressable>
        {renderTruncatedPopoverCard(compact)}
      </View>
    ) : null;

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
        name="EyeOff"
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
        {t("botGraph.includeHiddenToggle")}
      </Text>
    </Pressable>
  );

  const renderHistoryToggle = (compact: boolean) => (
    <Pressable
      testID="bot-graph-history-toggle"
      accessibilityRole="button"
      accessibilityState={{ selected: showHistory30d }}
      hitSlop={compact ? COMPACT_TOGGLE_CHIP_HIT_SLOP : undefined}
      onPress={() => updateSidebarPreferences({ botGraphShowHistory30d: !showHistory30d })}
      style={[
        styles.toggleChip,
        {
          backgroundColor: showHistory30d ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: showHistory30d ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      <Icon
        name="Clock"
        size={12}
        color={showHistory30d ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <Text
        numberOfLines={1}
        style={{
          fontSize: 11,
          fontWeight: showHistory30d ? "600" : "400",
          color: showHistory30d ? theme.colors.foreground : theme.colors.foregroundMuted,
        }}
      >
        {t("botGraph.historyToggleLabel")}
      </Text>
    </Pressable>
  );

  return (
    <View
      testID="bot-graph-screen"
      onLayout={handleCanvasLayout}
      style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}
    >
      <View
        testID="bot-graph-topbar"
        style={[
          styles.topBar,
          isNarrowTopBar && styles.topBarCompact,
          {
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        {isNarrowTopBar ? (
          <>
            <View style={styles.compactTitleRow}>
              <View style={styles.compactTitleLeft}>
                <BoundNavHistoryControls
                  theme={theme}
                  compact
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
              <ActionButton
                accessibilityLabel={t("botGraph.refreshAction")}
                icon="RefreshCw"
                variant="outline"
                compactSize
                hitSlop={layout.compact ? 5 : undefined}
                theme={theme}
                compactLayout
                style={styles.compactRefreshBtn}
                onPress={() => {
                  void loadTopology();
                  if (viewMode === "task_flow" && selectedRootTaskIdsRef.current.length > 0) {
                    void loadTaskFlow(selectedRootTaskIdsRef.current);
                  }
                }}
              />
            </View>
            {renderHostPills(layout.compact)}
            <View
              testID="bot-graph-controls-row"
              style={[styles.controlsRow, styles.controlsRowCompact]}
            >
              <SegmentedTabs<BotGraphViewMode>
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
              {viewMode === "topology" ? (
                <View style={styles.compactToggleGroup}>
                  {renderHiddenToggle(layout.compact)}
                  {renderHistoryToggle(layout.compact)}
                </View>
              ) : null}
            </View>
            {viewMode === "topology" && (needsReplyLabel || activeTruncationKeys.length > 0) ? (
              <View style={styles.compactSummaryRow}>
                {renderNeedsReplyPill()}
                {renderTruncatedPill(true)}
              </View>
            ) : null}
          </>
        ) : (
          <View style={styles.desktopTopBarStack}>
            <View style={styles.desktopTopBarRow}>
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
                <SegmentedTabs<BotGraphViewMode>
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
              </View>

              <View style={styles.desktopRightCluster}>
                {viewMode === "topology" ? (
                  <>
                    {renderNeedsReplyPill()}
                    {renderTruncatedPill(false)}
                  </>
                ) : null}
                <ActionButton
                  accessibilityLabel={t("botGraph.refreshAction")}
                  label={t("botGraph.refreshAction")}
                  icon="RefreshCw"
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={false}
                  onPress={() => {
                    void loadTopology();
                    if (viewMode === "task_flow" && selectedRootTaskIdsRef.current.length > 0) {
                      void loadTaskFlow(selectedRootTaskIdsRef.current);
                    }
                  }}
                />
              </View>
            </View>

            {viewMode === "topology" || selectableHostEntries.length > 1 ? (
              <View
                testID="bot-graph-controls-row"
                style={[styles.desktopSubRow, { borderTopColor: theme.colors.border }]}
              >
                <View style={styles.desktopSubLeft}>{renderHostPills(false)}</View>
                {viewMode === "topology" ? (
                  <View style={styles.desktopSubRight}>
                    {renderHiddenToggle(false)}
                    {renderHistoryToggle(false)}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        )}
      </View>

      {showTruncatedPopover && activeTruncationKeys.length > 0 ? (
        <Pressable
          testID="bot-graph-truncated-backdrop"
          accessibilityRole="button"
          accessibilityLabel={t("botGraph.closeDrawerA11y")}
          onPress={() => setShowTruncatedPopover(false)}
          style={styles.popoverBackdrop}
        />
      ) : null}

      {errorMsg ? (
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

      <View style={styles.mainBody}>
        <View style={styles.canvasPane}>
          {viewMode === "topology" && loadingTopo && !topology ? <Loading /> : null}
          {viewMode === "topology" && topology ? (
            <BotTopologyView
              topology={topology}
              showHistory30d={showHistory30d}
              focusRootTaskId={focusRootTaskIds[0] ?? null}
              focusRootTaskIds={focusRootTaskIds}
              focusNodeKey={focusNodeKey}
              selectedKey={selectedKey}
              containerWidth={
                wideDesktop && resolvedSelection ? containerWidth - 396 : containerWidth - 24
              }
              theme={theme}
              onSelect={(nextSel) => setSelection(nextSel)}
              onOpenThread={(botId, threadId, botName) => {
                const resolvedBotName =
                  botName?.trim() ||
                  topology.bots.find((b) => b.botId === botId)?.name?.trim() ||
                  undefined;
                openHostBotWorkbench({
                  hostId: resolvedHostId,
                  botId,
                  ...(resolvedBotName ? { botName: resolvedBotName } : {}),
                  threadId,
                  ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
                });
              }}
              onClearFocus={() => {
                setFocusRootTaskIds([]);
                focusRootTaskIdsRef.current = [];
                setFocusNodeKey(null);
              }}
              onToggleFocusRoot={handleToggleTopologyFocusRoot}
              onEnableHistory30d={() => updateSidebarPreferences({ botGraphShowHistory30d: true })}
            />
          ) : null}

          {viewMode === "task_flow" ? (
            <BotTaskFlowView
              rootTaskChoices={topology?.rootTaskChoices ?? []}
              selectedRootTaskIds={selectedRootTaskIds}
              maxRootsHintVisible={maxRootsHintVisible}
              flow={flow}
              loading={loadingFlow}
              layoutMode={layoutMode}
              selectedTaskId={selectedKey ?? pendingHighlightTaskId}
              containerWidth={
                wideDesktop && resolvedSelection ? containerWidth - 396 : containerWidth - 24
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
        </View>

        <BotGraphDetailDrawer
          selection={resolvedSelection}
          hostId={resolvedHostId}
          actorMemberId={effectiveActorMemberId}
          topology={topology}
          flow={flow}
          wideDesktop={wideDesktop}
          theme={theme}
          layout={layout}
          navigation={navigation}
          onClose={() => {
            setSelection(null);
            setPendingHighlightTaskId(null);
          }}
          onOpenTaskFlow={handleOpenTaskFlow}
          onLocateInTopology={handleLocateInTopology}
          onPermissionCompleted={() => {
            void loadTopology();
            if (selectedRootTaskIdsRef.current.length > 0) {
              void loadTaskFlow(selectedRootTaskIdsRef.current);
            }
          }}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    position: "relative",
  },
  topBar: {
    borderBottomWidth: 1,
    zIndex: 50,
  },
  topBarCompact: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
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
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 8,
    minHeight: 48,
  },
  desktopRightCluster: {
    position: "relative",
    zIndex: 85,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 0,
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
  compactTitleRow: {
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
  compactScreenTitleText: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 0,
  },
  compactSummaryRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    width: "100%",
    zIndex: 60,
  },
  compactToggleGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  compactRefreshBtn: {
    minWidth: 34,
    minHeight: 34,
    paddingHorizontal: 0,
    flexShrink: 0,
  },
  titleBlock: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flex: 1,
    minWidth: 0,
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
  summaryDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  summaryPillText: {
    fontSize: 11,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  truncatedAnchorWrap: {
    position: "relative",
    zIndex: 85,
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
    marginTop: 6,
    minWidth: 232,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
    zIndex: 90,
  },
  truncatedPopoverCompact: {
    right: undefined,
    left: 0,
    minWidth: 210,
  },
  truncatedPopoverHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  truncatedChipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  truncatedItemChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  hostPills: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    maxWidth: "100%",
  },
  hostPillsCompactRow: {
    width: "100%",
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
  mainBody: {
    flex: 1,
    flexDirection: "row",
  },
  canvasPane: {
    flex: 1,
    padding: 12,
  },
});
