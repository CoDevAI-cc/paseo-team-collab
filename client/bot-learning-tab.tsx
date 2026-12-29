import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView as RNScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type ViewStyle,
} from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  computeProposalLineDiff,
  BotEvolutionTargetSchema,
  type BotEvolutionConflictDetail,
  type BotEvolutionTarget,
} from "../shared/contracts.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import {
  BotEvolutionDetailPane,
  EvolutionDiffLinesView,
  formatShortTimestamp,
  resolveEvolutionRiskColor,
  type EvolutionDetailViewMode,
} from "./bot-evolution-detail-pane.js";
import {
  BotEvolutionHistoryDetailPane,
  resolveEvolutionHistoryStatusMeta,
} from "./bot-evolution-history-detail-pane.js";
import {
  filterEvolutionHistoryItems,
  filterEvolutionPendingItems,
  groupEvolutionItemsByHost,
  makeEvolutionItemKey,
  resolveHistoryTimeRangeWindow,
  resolvePendingConflictState,
  summarizeSelectedEvolutions,
  useCrossHostEvolutionHistory,
  useCrossHostPendingEvolutions,
  type EvolutionCenterMode,
  type EvolutionConflictFilter,
  type EvolutionHistoryStatusFilter,
  type EvolutionHistoryTimeRangeFilter,
  type EvolutionRiskFilter,
  type EvolutionTargetFilter,
  type HostBotEvolutionHistoryItem,
  type HostBotEvolutionPendingItem,
} from "./bot-evolution-hooks.js";
import {
  getLatestBotLearningNavigation,
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  openHostBotTasks,
  openHostBotWorkbench,
  subscribeBotLearningNavigation,
  type LearningNavigationRequest,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { BoundNavHistoryControls } from "./nav-history-controls.js";
import { subscribeEvolutionCenterShortcuts, useDefaultMemberId } from "./web.js";

const SPLIT_LAYOUT_MIN_WIDTH = 820;

const TARGET_FILTERS: readonly EvolutionTargetFilter[] = [
  "all",
  "knowledge",
  "private_skill",
  "user_override",
  "agents",
  "soul",
];

const RISK_FILTERS: readonly EvolutionRiskFilter[] = ["all", "low", "medium", "high"];
const CONFLICT_FILTERS: readonly EvolutionConflictFilter[] = [
  "all",
  "clean",
  "conflicted",
  "unverified",
];
const HISTORY_STATUS_FILTERS: readonly EvolutionHistoryStatusFilter[] = [
  "all",
  "accepted",
  "rejected",
  "superseded",
  "rolled_back",
];
const HISTORY_TIME_FILTERS: readonly EvolutionHistoryTimeRangeFilter[] = [
  "all",
  "24h",
  "7d",
  "30d",
  "custom",
];

function parseInitialCenterMode(raw: unknown): EvolutionCenterMode {
  return raw === "history" ? "history" : "pending";
}

function parseTrimmedString(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

function parseInitialTargetFilter(raw: unknown): EvolutionTargetFilter {
  const parsed = BotEvolutionTargetSchema.safeParse(raw);
  return parsed.success ? parsed.data : "all";
}

function formatShortTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function BotLearningTab({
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
  const warningFg = pickReadableForeground(theme.colors.statusWarning);
  const toast = useToast();
  const [defaultMemberId] = useDefaultMemberId();

  const webNoOutlineStyle: ViewStyle | undefined =
    Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;

  const paramActorMemberId = parseTrimmedString(params.actorMemberId);
  const paramHostId = parseTrimmedString(params.hostId);
  const paramBotId = parseTrimmedString(params.botId);
  const paramProposalId = parseTrimmedString(params.proposalId);
  const paramTarget = parseInitialTargetFilter(params.target);
  const paramMode = parseInitialCenterMode(params.mode);
  const effectiveActorMemberId = defaultMemberId ?? paramActorMemberId;

  const [centerMode, setCenterMode] = useState<EvolutionCenterMode>(() => paramMode);
  const [scopeHostId, setScopeHostId] = useState<string | null>(() => paramHostId);
  const [scopeBotId, setScopeBotId] = useState<string | null>(() => paramBotId);
  const [targetFilter, setTargetFilter] = useState<EvolutionTargetFilter>(() => paramTarget);
  const [riskFilter, setRiskFilter] = useState<EvolutionRiskFilter>("all");
  const [conflictFilter, setConflictFilter] = useState<EvolutionConflictFilter>("all");
  const [hostFilter, setHostFilter] = useState<string | null>(null);
  const [botFilter, setBotFilter] = useState<string | null>(null);
  const [searchDraft, setSearchDraft] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [isComposing, setIsComposing] = useState(false);

  const [historyStatusFilter, setHistoryStatusFilter] =
    useState<EvolutionHistoryStatusFilter>("all");
  const [historyTargetFilter, setHistoryTargetFilter] = useState<EvolutionTargetFilter>("all");
  const [historyRiskFilter, setHistoryRiskFilter] = useState<EvolutionRiskFilter>("all");
  const [historyTimeRange, setHistoryTimeRange] = useState<EvolutionHistoryTimeRangeFilter>("all");
  const [historyCustomFrom, setHistoryCustomFrom] = useState("");
  const [historyCustomTo, setHistoryCustomTo] = useState("");
  const [historyHostFilter, setHistoryHostFilter] = useState<string | null>(null);
  const [historyBotFilter, setHistoryBotFilter] = useState<string | null>(null);
  const [historySearchDraft, setHistorySearchDraft] = useState("");
  const [historySearchQuery, setHistorySearchQuery] = useState("");
  const [isHistoryComposing, setIsHistoryComposing] = useState(false);

  const [containerWidth, setContainerWidth] = useState<number>(() => {
    const rawW = (layout as { width?: number }).width;
    if (typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0) {
      return Math.round(rawW);
    }
    return layout.compact ? 390 : 1200;
  });

  const [activeKey, setActiveKey] = useState<string | null>(() =>
    paramHostId && paramProposalId && paramMode === "pending"
      ? makeEvolutionItemKey(paramHostId, paramProposalId)
      : null,
  );
  const [activeHistoryKey, setActiveHistoryKey] = useState<string | null>(() =>
    paramHostId && paramProposalId && paramMode === "history"
      ? makeEvolutionItemKey(paramHostId, paramProposalId)
      : null,
  );
  const [pendingFocusProposalId, setPendingFocusProposalId] = useState<string | null>(
    () => paramProposalId,
  );
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [inspectedDiffKeys, setInspectedDiffKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [viewModeByKey, setViewModeByKey] = useState<Record<string, EvolutionDetailViewMode>>({});
  const [draftByKey, setDraftByKey] = useState<Record<string, string>>({});
  const [baselineOpenByKey, setBaselineOpenByKey] = useState<Record<string, boolean>>({});
  const [conflictOverrides, setConflictOverrides] = useState<
    Record<string, BotEvolutionConflictDetail>
  >({});
  const [rollbackConflictsByKey, setRollbackConflictsByKey] = useState<
    Record<string, BotEvolutionConflictDetail>
  >({});

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [highRiskModalOpen, setHighRiskModalOpen] = useState(false);
  const [batchRejectModalOpen, setBatchRejectModalOpen] = useState(false);
  const [batchRejectNote, setBatchRejectNote] = useState("");
  const [batchSupersedeModalOpen, setBatchSupersedeModalOpen] = useState(false);
  const [batchSupersedeNote, setBatchSupersedeNote] = useState("");
  const [singleRejectTarget, setSingleRejectTarget] = useState<HostBotEvolutionPendingItem | null>(
    null,
  );
  const [singleRejectNote, setSingleRejectNote] = useState("");
  const [rollbackModalItem, setRollbackModalItem] = useState<HostBotEvolutionHistoryItem | null>(
    null,
  );
  const [rollbackNote, setRollbackNote] = useState("");
  const [rollbackConflictModalDetail, setRollbackConflictModalDetail] =
    useState<BotEvolutionConflictDetail | null>(null);

  const inFlightOpRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const prevParamsSigRef = useRef(
    `${paramHostId ?? ""}|${paramBotId ?? ""}|${params.target ?? ""}|${paramProposalId ?? ""}|${paramMode}`,
  );
  const lastNavSeqRef = useRef<number>(getLatestBotLearningNavigation()?.seq ?? 0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyLearningNavigation = useCallback(
    (nav: {
      hostId?: string | null;
      botId?: string | null;
      target?: BotEvolutionTarget;
      proposalId?: string | null;
      mode?: "pending" | "history";
    }) => {
      const nextHost = parseTrimmedString(nav.hostId);
      const nextBot = parseTrimmedString(nav.botId);
      const nextProposal = parseTrimmedString(nav.proposalId);
      const nextMode = nav.mode === "history" || nav.mode === "pending" ? nav.mode : null;
      if (nextMode) {
        setCenterMode(nextMode);
      }
      setScopeHostId(nextHost);
      setScopeBotId(nextBot);
      setHostFilter(null);
      setBotFilter(null);
      setHistoryHostFilter(null);
      setHistoryBotFilter(null);
      if (nav.target) {
        setTargetFilter(parseInitialTargetFilter(nav.target));
      } else if (!nextProposal) {
        setTargetFilter("all");
      }
      if (nextProposal) {
        setPendingFocusProposalId(nextProposal);
        if (nextHost) {
          if (nextMode === "history") {
            setActiveHistoryKey(makeEvolutionItemKey(nextHost, nextProposal));
          } else {
            setActiveKey(makeEvolutionItemKey(nextHost, nextProposal));
          }
        }
      } else if (nextBot) {
        setActiveKey(null);
        setActiveHistoryKey(null);
        setPendingFocusProposalId(null);
      }
    },
    [],
  );

  useEffect(() => {
    const sig = `${paramHostId ?? ""}|${paramBotId ?? ""}|${params.target ?? ""}|${paramProposalId ?? ""}|${paramMode}`;
    if (prevParamsSigRef.current === sig) return;
    prevParamsSigRef.current = sig;
    applyLearningNavigation({
      hostId: paramHostId,
      botId: paramBotId,
      target: typeof params.target === "string" ? (params.target as BotEvolutionTarget) : undefined,
      proposalId: paramProposalId,
      mode: paramMode,
    });
  }, [applyLearningNavigation, paramBotId, paramHostId, paramMode, paramProposalId, params.target]);

  useEffect(() => {
    return subscribeBotLearningNavigation((req: LearningNavigationRequest) => {
      if (req.seq <= lastNavSeqRef.current) return;
      lastNavSeqRef.current = req.seq;
      applyLearningNavigation(req);
    });
  }, [applyLearningNavigation]);

  useEffect(() => {
    if (isComposing) return;
    const timer = setTimeout(() => {
      setSearchQuery(searchDraft.trim());
    }, 150);
    return () => clearTimeout(timer);
  }, [isComposing, searchDraft]);

  useEffect(() => {
    if (isHistoryComposing) return;
    const timer = setTimeout(() => {
      setHistorySearchQuery(historySearchDraft.trim());
    }, 150);
    return () => clearTimeout(timer);
  }, [historySearchDraft, isHistoryComposing]);

  const {
    items: rawItems,
    loading,
    error,
    hostCount,
    reload,
  } = useCrossHostPendingEvolutions({
    actorMemberId: effectiveActorMemberId,
  });

  const historyTimeWindow = useMemo(() => {
    const nowMs = Date.now();
    return {
      nowMs,
      ...resolveHistoryTimeRangeWindow(historyTimeRange, historyCustomFrom, historyCustomTo, nowMs),
    };
  }, [historyCustomFrom, historyCustomTo, historyTimeRange]);

  const {
    items: rawHistoryItems,
    loading: historyLoading,
    error: historyError,
    hostCount: historyHostCount,
    reload: reloadHistory,
  } = useCrossHostEvolutionHistory({
    actorMemberId: effectiveActorMemberId,
    botId: scopeBotId,
    status: historyStatusFilter,
    target: historyTargetFilter,
    risk: historyRiskFilter,
    from: historyTimeWindow.from,
    to: historyTimeWindow.to,
    limit: 200,
    enabled: centerMode === "history",
  });

  // Merge fresh server items with any live CAS conflict snapshots discovered during an action.
  // Drop stale overrides once the server reports non-conflicted state or a newer disk SHA.
  const allItems = useMemo<HostBotEvolutionPendingItem[]>(
    () =>
      rawItems.map((item) => {
        const key = makeEvolutionItemKey(item.hostId, item.proposalId);
        const override = conflictOverrides[key];
        if (!override) return item;
        const serverResolved =
          item.conflictState !== undefined && item.conflictState !== "conflicted";
        const shaChanged =
          typeof item.currentContentSha256 === "string" &&
          item.currentContentSha256 !== override.currentSha256;
        if (serverResolved || shaChanged) {
          return item;
        }
        return {
          ...item,
          conflictState: "conflicted",
          currentMarkdown: override.currentMarkdown,
          currentContentSha256: override.currentSha256,
          currentExisted: override.currentExisted,
        };
      }),
    [conflictOverrides, rawItems],
  );

  // Prune resolved or superseded conflictOverrides when rawItems refresh
  useEffect(() => {
    setConflictOverrides((prev) => {
      const prevEntries = Object.entries(prev);
      if (prevEntries.length === 0) return prev;
      const byKey = new Map(
        rawItems.map((item) => [makeEvolutionItemKey(item.hostId, item.proposalId), item]),
      );
      let changed = false;
      const next: Record<string, BotEvolutionConflictDetail> = {};
      prevEntries.forEach(([key, override]) => {
        const live = byKey.get(key);
        if (!live) {
          changed = true;
          return;
        }
        const serverResolved =
          live.conflictState !== undefined && live.conflictState !== "conflicted";
        const shaChanged =
          typeof live.currentContentSha256 === "string" &&
          live.currentContentSha256 !== override.currentSha256;
        if (serverResolved || shaChanged) {
          changed = true;
          return;
        }
        next[key] = override;
      });
      return changed ? next : prev;
    });
  }, [rawItems]);

  // Scoped items for single-bot vs all-bots mode
  const scopedItems = useMemo(
    () =>
      allItems.filter((item) => {
        if (scopeBotId && item.botId !== scopeBotId) return false;
        if (scopeHostId && scopeBotId && item.hostId !== scopeHostId) return false;
        return true;
      }),
    [allItems, scopeBotId, scopeHostId],
  );

  const distinctHosts = useMemo(() => {
    const ids = new Set<string>();
    scopedItems.forEach((item) => {
      if (item.hostId) ids.add(item.hostId);
    });
    return Array.from(ids).sort();
  }, [scopedItems]);

  const distinctBots = useMemo(() => {
    const byId = new Map<string, { botId: string; botName: string; count: number }>();
    scopedItems.forEach((item) => {
      const existing = byId.get(item.botId);
      if (existing) {
        existing.count += 1;
      } else {
        byId.set(item.botId, { botId: item.botId, botName: item.botName, count: 1 });
      }
    });
    return Array.from(byId.values()).sort((a, b) => a.botName.localeCompare(b.botName));
  }, [scopedItems]);

  const filteredItems = useMemo(
    () =>
      filterEvolutionPendingItems(scopedItems, {
        hostId: hostFilter,
        botId: botFilter,
        target: targetFilter,
        risk: riskFilter,
        conflict: conflictFilter,
        searchQuery,
      }),
    [botFilter, conflictFilter, hostFilter, riskFilter, scopedItems, searchQuery, targetFilter],
  );

  const layoutMode: "split" | "drilldown" =
    layout.compact || containerWidth < SPLIT_LAYOUT_MIN_WIDTH ? "drilldown" : "split";

  const handleContainerLayout = useCallback((ev: LayoutChangeEvent) => {
    const w = Math.round(ev.nativeEvent.layout.width);
    if (w > 0) {
      setContainerWidth(w);
    }
  }, []);

  // Reconcile pending focus proposal or auto-select in split mode
  useEffect(() => {
    if (centerMode !== "pending") return;
    if (pendingFocusProposalId) {
      const match =
        (scopeHostId
          ? filteredItems.find(
              (item) => item.proposalId === pendingFocusProposalId && item.hostId === scopeHostId,
            )
          : undefined) ?? filteredItems.find((item) => item.proposalId === pendingFocusProposalId);
      if (match) {
        setActiveKey(makeEvolutionItemKey(match.hostId, match.proposalId));
        setPendingFocusProposalId(null);
        return;
      }
    }
    if (layoutMode === "split") {
      const stillVisible =
        activeKey !== null &&
        filteredItems.some(
          (item) => makeEvolutionItemKey(item.hostId, item.proposalId) === activeKey,
        );
      if (!stillVisible) {
        const first = filteredItems[0];
        setActiveKey(first ? makeEvolutionItemKey(first.hostId, first.proposalId) : null);
      }
    } else if (activeKey !== null) {
      const stillExists = allItems.some(
        (item) => makeEvolutionItemKey(item.hostId, item.proposalId) === activeKey,
      );
      if (!stillExists) {
        setActiveKey(null);
      }
    }
  }, [
    activeKey,
    allItems,
    centerMode,
    filteredItems,
    layoutMode,
    pendingFocusProposalId,
    scopeHostId,
  ]);

  // Prune resolved or removed rollbackConflictsByKey entries when rawHistoryItems refresh
  useEffect(() => {
    setRollbackConflictsByKey((prev) => {
      const prevKeys = Object.keys(prev);
      if (prevKeys.length === 0) return prev;
      const byKey = new Map(
        rawHistoryItems.map((item) => [makeEvolutionItemKey(item.hostId, item.proposalId), item]),
      );
      let changed = false;
      const next: Record<string, BotEvolutionConflictDetail> = {};
      prevKeys.forEach((key) => {
        const live = byKey.get(key);
        if (!live || live.status !== "accepted" || !live.canRollback) {
          changed = true;
          return;
        }
        next[key] = prev[key]!;
      });
      return changed ? next : prev;
    });
  }, [rawHistoryItems]);

  const scopedHistoryItems = useMemo(
    () =>
      rawHistoryItems.filter((item) => {
        if (scopeBotId && item.botId !== scopeBotId) return false;
        if (scopeHostId && scopeBotId && item.hostId !== scopeHostId) return false;
        return true;
      }),
    [rawHistoryItems, scopeBotId, scopeHostId],
  );

  const distinctHistoryHosts = useMemo(() => {
    const ids = new Set<string>();
    scopedHistoryItems.forEach((item) => {
      if (item.hostId) ids.add(item.hostId);
    });
    return Array.from(ids).sort();
  }, [scopedHistoryItems]);

  const distinctHistoryBots = useMemo(() => {
    const byId = new Map<string, { botId: string; botName: string; count: number }>();
    scopedHistoryItems.forEach((item) => {
      const existing = byId.get(item.botId);
      if (existing) {
        existing.count += 1;
      } else {
        byId.set(item.botId, { botId: item.botId, botName: item.botName, count: 1 });
      }
    });
    return Array.from(byId.values()).sort((a, b) => a.botName.localeCompare(b.botName));
  }, [scopedHistoryItems]);

  const filteredHistoryItems = useMemo(
    () =>
      filterEvolutionHistoryItems(scopedHistoryItems, {
        hostId: historyHostFilter,
        botId: historyBotFilter,
        status: historyStatusFilter,
        target: historyTargetFilter,
        risk: historyRiskFilter,
        timeRange: historyTimeRange,
        customFrom: historyCustomFrom,
        customTo: historyCustomTo,
        searchQuery: historySearchQuery,
        nowMs: historyTimeWindow.nowMs,
      }),
    [
      historyBotFilter,
      historyCustomFrom,
      historyCustomTo,
      historyHostFilter,
      historyRiskFilter,
      historySearchQuery,
      historyStatusFilter,
      historyTargetFilter,
      historyTimeRange,
      historyTimeWindow.nowMs,
      scopedHistoryItems,
    ],
  );

  useEffect(() => {
    if (centerMode !== "history") return;
    if (pendingFocusProposalId) {
      const match =
        (scopeHostId
          ? filteredHistoryItems.find(
              (item) => item.proposalId === pendingFocusProposalId && item.hostId === scopeHostId,
            )
          : undefined) ??
        filteredHistoryItems.find((item) => item.proposalId === pendingFocusProposalId);
      if (match) {
        setActiveHistoryKey(makeEvolutionItemKey(match.hostId, match.proposalId));
        setPendingFocusProposalId(null);
        return;
      }
    }
    if (layoutMode === "split") {
      const stillVisible =
        activeHistoryKey !== null &&
        filteredHistoryItems.some(
          (item) => makeEvolutionItemKey(item.hostId, item.proposalId) === activeHistoryKey,
        );
      if (!stillVisible) {
        const first = filteredHistoryItems[0];
        setActiveHistoryKey(first ? makeEvolutionItemKey(first.hostId, first.proposalId) : null);
      }
    } else if (activeHistoryKey !== null) {
      const stillExists = rawHistoryItems.some(
        (item) => makeEvolutionItemKey(item.hostId, item.proposalId) === activeHistoryKey,
      );
      if (!stillExists) {
        setActiveHistoryKey(null);
      }
    }
  }, [
    activeHistoryKey,
    centerMode,
    filteredHistoryItems,
    layoutMode,
    pendingFocusProposalId,
    rawHistoryItems,
    scopeHostId,
  ]);

  const activeHistoryItem = useMemo(() => {
    if (!activeHistoryKey) return null;
    return (
      filteredHistoryItems.find(
        (item) => makeEvolutionItemKey(item.hostId, item.proposalId) === activeHistoryKey,
      ) ??
      rawHistoryItems.find(
        (item) => makeEvolutionItemKey(item.hostId, item.proposalId) === activeHistoryKey,
      ) ??
      null
    );
  }, [activeHistoryKey, filteredHistoryItems, rawHistoryItems]);

  const activeItem = useMemo(() => {
    if (!activeKey) return null;
    return (
      filteredItems.find(
        (item) => makeEvolutionItemKey(item.hostId, item.proposalId) === activeKey,
      ) ??
      allItems.find((item) => makeEvolutionItemKey(item.hostId, item.proposalId) === activeKey) ??
      null
    );
  }, [activeKey, allItems, filteredItems]);

  // Mark diff as inspected whenever an item is opened in diff mode
  useEffect(() => {
    if (!activeItem) return;
    const key = makeEvolutionItemKey(activeItem.hostId, activeItem.proposalId);
    const mode = viewModeByKey[key] ?? "diff";
    if (mode === "diff") {
      setInspectedDiffKeys((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
    }
  }, [activeItem, viewModeByKey]);

  // Prune stale selection keys when items are decided/removed
  useEffect(() => {
    const liveKeys = new Set(
      allItems.map((item) => makeEvolutionItemKey(item.hostId, item.proposalId)),
    );
    setSelectedKeys((prev) => {
      let changed = false;
      const next = new Set<string>();
      prev.forEach((key) => {
        if (liveKeys.has(key)) {
          next.add(key);
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [allItems]);

  const selectedItems = useMemo(
    () =>
      allItems.filter((item) =>
        selectedKeys.has(makeEvolutionItemKey(item.hostId, item.proposalId)),
      ),
    [allItems, selectedKeys],
  );

  const selectionSummary = useMemo(
    () => summarizeSelectedEvolutions(selectedItems),
    [selectedItems],
  );

  const uninspectedNonKnowledgeItems = useMemo(
    () =>
      selectionSummary.nonKnowledgeItems.filter(
        (item) => !inspectedDiffKeys.has(makeEvolutionItemKey(item.hostId, item.proposalId)),
      ),
    [inspectedDiffKeys, selectionSummary.nonKnowledgeItems],
  );

  const selectableLowRiskItems = useMemo(
    () =>
      filteredItems.filter(
        (item) =>
          Boolean(effectiveActorMemberId) &&
          item.canEdit &&
          item.target === "knowledge" &&
          resolvePendingConflictState(item) !== "conflicted",
      ),
    [effectiveActorMemberId, filteredItems],
  );

  const toggleSelectKey = useCallback((key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const handleSelectAllLowRisk = useCallback(() => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      selectableLowRiskItems.forEach((item) => {
        next.add(makeEvolutionItemKey(item.hostId, item.proposalId));
      });
      return next;
    });
  }, [selectableLowRiskItems]);

  const handleClearSelection = useCallback(() => {
    setSelectedKeys(new Set());
  }, []);

  const handleOpenItemDetail = useCallback((item: HostBotEvolutionPendingItem) => {
    const key = makeEvolutionItemKey(item.hostId, item.proposalId);
    setActiveKey(key);
    setInspectedDiffKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const handleInspectNextUnviewed = useCallback(() => {
    const nextItem = uninspectedNonKnowledgeItems[0];
    if (!nextItem) return;
    const key = makeEvolutionItemKey(nextItem.hostId, nextItem.proposalId);
    setViewModeByKey((prev) => ({ ...prev, [key]: "diff" }));
    handleOpenItemDetail(nextItem);
  }, [handleOpenItemDetail, uninspectedNonKnowledgeItems]);

  const clearItemLocalState = useCallback((key: string) => {
    setSelectedKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setDraftByKey((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setConflictOverrides((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const handleResolveSingle = useCallback(
    async (
      item: HostBotEvolutionPendingItem,
      decision: "accept" | "reject" | "supersede",
      options?: {
        editedMarkdown?: string;
        expectedCurrentSha256?: string;
        decisionNote?: string;
      },
    ) => {
      if (!effectiveActorMemberId) {
        toast.error(t("bots.needActorNotice"));
        return;
      }
      if (!item.canEdit || inFlightOpRef.current !== null) return;
      const hostEntry = getTeamCollabHostEntry(item.hostId);
      if (!hostEntry?.resolveBotEvolution) return;

      const key = makeEvolutionItemKey(item.hostId, item.proposalId);
      const opKey = `single:${key}`;
      inFlightOpRef.current = opKey;
      setBusyKey(opKey);
      try {
        const res = await hostEntry.resolveBotEvolution({
          botId: item.botId,
          proposalId: item.proposalId,
          actorMemberId: effectiveActorMemberId,
          decision,
          ...(options?.editedMarkdown !== undefined
            ? { editedMarkdown: options.editedMarkdown }
            : {}),
          ...(options?.expectedCurrentSha256 !== undefined
            ? { expectedCurrentSha256: options.expectedCurrentSha256 }
            : {}),
          ...(options?.decisionNote?.trim() ? { decisionNote: options.decisionNote.trim() } : {}),
        });

        if (!res.ok) {
          if (mountedRef.current && res.conflict) {
            setConflictOverrides((prev) => ({
              ...prev,
              [key]: res.conflict!,
            }));
            setBaselineOpenByKey((prev) => ({ ...prev, [key]: true }));
          }
          if (mountedRef.current) {
            toast.error(t("bots.learningConflictBlockedToast", { path: item.relPath }));
          }
          await reload();
          return;
        }

        clearItemLocalState(key);
        setSingleRejectTarget(null);
        setSingleRejectNote("");
        notifyTeamBotsChanged();
        if (mountedRef.current) {
          let msg = t("bots.learningSupersedeSuccess");
          if (decision === "accept") {
            msg = t("bots.learningAcceptSuccess");
          } else if (decision === "reject") {
            msg = t("bots.learningRejectSuccess");
          }
          toast.show(msg, { variant: "success" });
        }
        await reload();
      } catch (err) {
        if (mountedRef.current) {
          toast.error(
            t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
          );
        }
      } finally {
        if (inFlightOpRef.current === opKey) {
          inFlightOpRef.current = null;
        }
        if (mountedRef.current) {
          setBusyKey((curr) => (curr === opKey ? null : curr));
        }
      }
    },
    [clearItemLocalState, effectiveActorMemberId, reload, t, toast],
  );

  const executeBatchDecide = useCallback(
    async (
      decision: "accept" | "reject" | "supersede",
      options?: { confirmHighRisk?: boolean; decisionNote?: string },
    ) => {
      if (!effectiveActorMemberId) {
        toast.error(t("bots.needActorNotice"));
        return;
      }
      if (selectedItems.length === 0 || inFlightOpRef.current !== null) return;
      if (!selectionSummary.allEditable) return;
      if (decision === "accept" && selectionSummary.conflictedItems.length > 0) return;

      const hostGroups = groupEvolutionItemsByHost(selectedItems);
      const opKey = `batch:${decision}:${selectedItems.length}`;
      inFlightOpRef.current = opKey;
      setBusyKey(opKey);
      let shouldReload = false;
      try {
        const decidedKeys: string[] = [];
        const newConflicts: Record<string, BotEvolutionConflictDetail> = {};
        const errors: string[] = [];

        await Promise.all(
          hostGroups.map(async (group) => {
            try {
              const hostEntry = getTeamCollabHostEntry(group.hostId);
              if (!hostEntry) {
                errors.push(`${group.hostId}: host unavailable`);
                return;
              }
              if (hostEntry.batchDecideBotEvolutions) {
                const res = await hostEntry.batchDecideBotEvolutions({
                  items: group.items.map((entry) => ({
                    botId: entry.botId,
                    proposalId: entry.proposalId,
                    ...(typeof entry.currentContentSha256 === "string"
                      ? { expectedCurrentSha256: entry.currentContentSha256 }
                      : {}),
                  })),
                  actorMemberId: effectiveActorMemberId,
                  decision,
                  ...(options?.confirmHighRisk ? { confirmHighRisk: true } : {}),
                  ...(options?.decisionNote?.trim()
                    ? { decisionNote: options.decisionNote.trim() }
                    : {}),
                });
                if (!res.ok) {
                  (res.conflicts ?? []).forEach((conflict) => {
                    newConflicts[makeEvolutionItemKey(group.hostId, conflict.proposalId)] =
                      conflict;
                  });
                  if ((res.conflicts ?? []).length === 0) {
                    errors.push(`${group.hostId}: batch decide rejected`);
                  }
                  return;
                }
                (res.decided ?? []).forEach((decidedProposal) => {
                  decidedKeys.push(makeEvolutionItemKey(group.hostId, decidedProposal.proposalId));
                });
                return;
              }

              // Fallback only for single-bot low-risk knowledge if host entry only exposes legacy batchAccept
              if (
                decision === "accept" &&
                hostEntry.batchAcceptBotEvolutions &&
                group.items.every((entry) => entry.target === "knowledge")
              ) {
                const byBot = new Map<string, HostBotEvolutionPendingItem[]>();
                group.items.forEach((entry) => {
                  const list = byBot.get(entry.botId);
                  if (list) list.push(entry);
                  else byBot.set(entry.botId, [entry]);
                });
                await Promise.all(
                  Array.from(byBot.entries()).map(async ([bId, botItems]) => {
                    try {
                      const res = await hostEntry.batchAcceptBotEvolutions!({
                        botId: bId,
                        proposalIds: botItems.map((entry) => entry.proposalId),
                        actorMemberId: effectiveActorMemberId,
                      });
                      const accepted = res.accepted ?? [];
                      if (!res.ok || accepted.length !== botItems.length) {
                        errors.push(
                          `${group.hostId}/${bId}: accepted ${accepted.length}/${botItems.length}`,
                        );
                      }
                      accepted.forEach((entry) => {
                        decidedKeys.push(makeEvolutionItemKey(group.hostId, entry.proposalId));
                      });
                    } catch (botErr) {
                      errors.push(
                        `${group.hostId}/${bId}: ${
                          botErr instanceof Error ? botErr.message : String(botErr)
                        }`,
                      );
                    }
                  }),
                );
                return;
              }

              errors.push(`${group.hostId}: batch decide RPC unavailable`);
            } catch (hostErr) {
              errors.push(
                `${group.hostId}: ${hostErr instanceof Error ? hostErr.message : String(hostErr)}`,
              );
            }
          }),
        );

        shouldReload = true;

        const conflictEntries = Object.entries(newConflicts);
        if (conflictEntries.length > 0 && mountedRef.current) {
          setConflictOverrides((prev) => ({ ...prev, ...newConflicts }));
          toast.error(t("bots.learningBatchConflictToast", { count: conflictEntries.length }));
        }

        if (errors.length > 0 && mountedRef.current) {
          toast.error(errors.join(" · "));
        }

        if (decidedKeys.length > 0) {
          decidedKeys.forEach((k) => clearItemLocalState(k));
          notifyTeamBotsChanged();
          if (mountedRef.current) {
            let msg = t("bots.learningBatchSupersedeSuccess", { count: decidedKeys.length });
            if (decision === "accept") {
              msg = t("bots.learningBatchAcceptSuccess", { count: decidedKeys.length });
            } else if (decision === "reject") {
              msg = t("bots.learningBatchRejectSuccess", { count: decidedKeys.length });
            }
            toast.show(msg, { variant: "success" });
          }
        }

        if (mountedRef.current) {
          setHighRiskModalOpen(false);
          setBatchRejectModalOpen(false);
          setBatchSupersedeModalOpen(false);
          if (decidedKeys.length > 0) {
            setBatchRejectNote("");
            setBatchSupersedeNote("");
          }
        }
      } catch (err) {
        shouldReload = true;
        if (mountedRef.current) {
          toast.error(
            t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
          );
        }
      } finally {
        if (shouldReload) {
          try {
            await reload();
          } catch {
            // reload updates hook error state
          }
        }
        if (inFlightOpRef.current === opKey) {
          inFlightOpRef.current = null;
        }
        if (mountedRef.current) {
          setBusyKey((curr) => (curr === opKey ? null : curr));
        }
      }
    },
    [
      clearItemLocalState,
      effectiveActorMemberId,
      reload,
      selectedItems,
      selectionSummary.allEditable,
      selectionSummary.conflictedItems.length,
      t,
      toast,
    ],
  );

  const handleBatchAcceptPress = useCallback(() => {
    if (
      !effectiveActorMemberId ||
      selectedItems.length === 0 ||
      !selectionSummary.allEditable ||
      selectionSummary.conflictedItems.length > 0 ||
      uninspectedNonKnowledgeItems.length > 0 ||
      busyKey !== null
    ) {
      return;
    }
    if (selectionSummary.nonKnowledgeItems.length > 0) {
      setHighRiskModalOpen(true);
      return;
    }
    void executeBatchDecide("accept", { confirmHighRisk: false });
  }, [
    busyKey,
    effectiveActorMemberId,
    executeBatchDecide,
    selectedItems.length,
    selectionSummary.allEditable,
    selectionSummary.conflictedItems.length,
    selectionSummary.nonKnowledgeItems.length,
    uninspectedNonKnowledgeItems.length,
  ]);

  const handleOpenRollbackModal = useCallback((item: HostBotEvolutionHistoryItem) => {
    setRollbackModalItem(item);
    setRollbackNote("");
    setRollbackConflictModalDetail(null);
  }, []);

  const handleCloseRollbackModal = useCallback(() => {
    setRollbackModalItem(null);
    setRollbackNote("");
    setRollbackConflictModalDetail(null);
  }, []);

  const handleConfirmRollback = useCallback(async () => {
    const item = rollbackModalItem;
    if (!item) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    if (!item.canRollback || inFlightOpRef.current !== null) return;
    const hostEntry = getTeamCollabHostEntry(item.hostId);
    if (!hostEntry?.rollbackBotEvolution) {
      toast.error(t("bots.toastError", { error: "Rollback RPC unavailable" }));
      return;
    }

    const key = makeEvolutionItemKey(item.hostId, item.proposalId);
    const opKey = `rollback:${key}`;
    inFlightOpRef.current = opKey;
    setBusyKey(opKey);
    try {
      const res = await hostEntry.rollbackBotEvolution({
        botId: item.botId,
        proposalId: item.proposalId,
        actorMemberId: effectiveActorMemberId,
        ...(rollbackNote.trim() ? { decisionNote: rollbackNote.trim() } : {}),
      });

      if (!res.ok) {
        if (mountedRef.current && res.conflict) {
          setRollbackConflictsByKey((prev) => ({
            ...prev,
            [key]: res.conflict!,
          }));
          setRollbackConflictModalDetail(res.conflict);
          toast.error(t("bots.learningRollbackConflictToast", { path: res.conflict.relPath }));
        } else if (mountedRef.current) {
          toast.error(t("bots.learningRollbackBlockedGeneric"));
        }
        await reloadHistory();
        return;
      }

      if (mountedRef.current) {
        setRollbackConflictsByKey((prev) => {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
        setRollbackModalItem(null);
        setRollbackNote("");
        setRollbackConflictModalDetail(null);
        toast.show(t("bots.learningRollbackSuccess"), { variant: "success" });
      }
      notifyTeamBotsChanged();
      await Promise.all([reloadHistory(), reload()]);
    } catch (err) {
      if (mountedRef.current) {
        toast.error(
          t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
        );
      }
    } finally {
      if (inFlightOpRef.current === opKey) {
        inFlightOpRef.current = null;
      }
      if (mountedRef.current) {
        setBusyKey((curr) => (curr === opKey ? null : curr));
      }
    }
  }, [effectiveActorMemberId, reload, reloadHistory, rollbackModalItem, rollbackNote, t, toast]);

  // Web keyboard shortcuts: j/k navigate, Space toggle select, e edit, a accept, r reject
  useEffect(() => {
    const activeListLength =
      centerMode === "history" ? filteredHistoryItems.length : filteredItems.length;
    return subscribeEvolutionCenterShortcuts({
      disabled:
        highRiskModalOpen ||
        batchRejectModalOpen ||
        batchSupersedeModalOpen ||
        singleRejectTarget !== null ||
        rollbackModalItem !== null ||
        activeListLength === 0,
      onNext: () => {
        if (centerMode === "history") {
          const currentIdx = activeHistoryItem
            ? filteredHistoryItems.findIndex(
                (entry) =>
                  entry.hostId === activeHistoryItem.hostId &&
                  entry.proposalId === activeHistoryItem.proposalId,
              )
            : -1;
          const nextIdx =
            currentIdx < 0 ? 0 : Math.min(filteredHistoryItems.length - 1, currentIdx + 1);
          const nextItem = filteredHistoryItems[nextIdx];
          if (nextItem) {
            setActiveHistoryKey(makeEvolutionItemKey(nextItem.hostId, nextItem.proposalId));
          }
          return;
        }
        const currentIdx = activeItem
          ? filteredItems.findIndex(
              (entry) =>
                entry.hostId === activeItem.hostId && entry.proposalId === activeItem.proposalId,
            )
          : -1;
        const nextIdx = currentIdx < 0 ? 0 : Math.min(filteredItems.length - 1, currentIdx + 1);
        const nextItem = filteredItems[nextIdx];
        if (nextItem) handleOpenItemDetail(nextItem);
      },
      onPrev: () => {
        if (centerMode === "history") {
          const currentIdx = activeHistoryItem
            ? filteredHistoryItems.findIndex(
                (entry) =>
                  entry.hostId === activeHistoryItem.hostId &&
                  entry.proposalId === activeHistoryItem.proposalId,
              )
            : -1;
          const prevIdx = currentIdx <= 0 ? 0 : currentIdx - 1;
          const prevItem = filteredHistoryItems[prevIdx];
          if (prevItem) {
            setActiveHistoryKey(makeEvolutionItemKey(prevItem.hostId, prevItem.proposalId));
          }
          return;
        }
        const currentIdx = activeItem
          ? filteredItems.findIndex(
              (entry) =>
                entry.hostId === activeItem.hostId && entry.proposalId === activeItem.proposalId,
            )
          : -1;
        const prevIdx = currentIdx <= 0 ? 0 : currentIdx - 1;
        const prevItem = filteredItems[prevIdx];
        if (prevItem) handleOpenItemDetail(prevItem);
      },
      onToggleSelect: () => {
        if (
          centerMode !== "pending" ||
          !activeItem ||
          !effectiveActorMemberId ||
          !activeItem.canEdit
        )
          return;
        toggleSelectKey(makeEvolutionItemKey(activeItem.hostId, activeItem.proposalId));
      },
      onEdit: () => {
        if (
          centerMode !== "pending" ||
          !activeItem ||
          !effectiveActorMemberId ||
          !activeItem.canEdit
        )
          return;
        setViewModeByKey((prev) => ({
          ...prev,
          [makeEvolutionItemKey(activeItem.hostId, activeItem.proposalId)]: "edit",
        }));
      },
      onAccept: () => {
        if (
          centerMode !== "pending" ||
          !activeItem ||
          !effectiveActorMemberId ||
          !activeItem.canEdit ||
          busyKey !== null
        ) {
          return;
        }
        if (resolvePendingConflictState(activeItem) === "conflicted") return;
        const itemKey = makeEvolutionItemKey(activeItem.hostId, activeItem.proposalId);
        const draft = draftByKey[itemKey] ?? activeItem.proposedMarkdown;
        if (!draft.trim()) return;
        const edited = draft !== activeItem.proposedMarkdown;
        void handleResolveSingle(activeItem, "accept", {
          ...(edited ? { editedMarkdown: draft } : {}),
          ...(typeof activeItem.currentContentSha256 === "string"
            ? { expectedCurrentSha256: activeItem.currentContentSha256 }
            : {}),
        });
      },
      onReject: () => {
        if (
          centerMode !== "pending" ||
          !activeItem ||
          !effectiveActorMemberId ||
          !activeItem.canEdit ||
          busyKey !== null
        ) {
          return;
        }
        setSingleRejectTarget(activeItem);
        setSingleRejectNote("");
      },
    });
  }, [
    activeHistoryItem,
    activeItem,
    batchRejectModalOpen,
    batchSupersedeModalOpen,
    busyKey,
    centerMode,
    draftByKey,
    effectiveActorMemberId,
    filteredHistoryItems,
    filteredItems,
    handleOpenItemDetail,
    handleResolveSingle,
    highRiskModalOpen,
    rollbackModalItem,
    singleRejectTarget,
    toggleSelectKey,
  ]);

  const getTargetLabel = (filter: EvolutionTargetFilter): string => {
    switch (filter) {
      case "all":
        return t("bots.learningFilterAll");
      case "knowledge":
        return t("bots.learningFilterKnowledge");
      case "private_skill":
        return t("bots.learningFilterSkill");
      case "user_override":
        return t("bots.learningFilterUserOverride");
      case "agents":
        return t("bots.learningFilterAgents");
      case "soul":
        return t("bots.learningFilterSoul");
      default: {
        const _exhaustive: never = filter;
        return _exhaustive;
      }
    }
  };

  const getRiskLabel = (filter: EvolutionRiskFilter): string => {
    switch (filter) {
      case "all":
        return t("bots.learningFilterRiskAll");
      case "low":
        return t("bots.learningRiskLow");
      case "medium":
        return t("bots.learningRiskMedium");
      case "high":
        return t("bots.learningRiskHigh");
      default: {
        const _exhaustive: never = filter;
        return _exhaustive;
      }
    }
  };

  const getConflictLabel = (filter: EvolutionConflictFilter): string => {
    switch (filter) {
      case "all":
        return t("bots.learningFilterConflictAll");
      case "clean":
        return t("bots.learningConflictClean");
      case "conflicted":
        return t("bots.learningConflictConflicted");
      case "unverified":
        return t("bots.learningConflictUnverified");
      default: {
        const _exhaustive: never = filter;
        return _exhaustive;
      }
    }
  };

  const getHistoryStatusLabel = (status: EvolutionHistoryStatusFilter): string => {
    switch (status) {
      case "all":
        return t("bots.learningHistoryFilterStatusAll");
      case "accepted":
        return t("bots.learningHistoryStatusAccepted");
      case "rejected":
        return t("bots.learningHistoryStatusRejected");
      case "superseded":
        return t("bots.learningHistoryStatusSuperseded");
      case "rolled_back":
        return t("bots.learningHistoryStatusRolledBack");
      default: {
        const _exhaustive: never = status;
        return _exhaustive;
      }
    }
  };

  const getHistoryTimeLabel = (range: EvolutionHistoryTimeRangeFilter): string => {
    switch (range) {
      case "all":
        return t("bots.learningHistoryTimeAll");
      case "24h":
        return t("bots.learningHistoryTime24h");
      case "7d":
        return t("bots.learningHistoryTime7d");
      case "30d":
        return t("bots.learningHistoryTime30d");
      case "custom":
        return t("bots.learningHistoryTimeCustom");
      default: {
        const _exhaustive: never = range;
        return _exhaustive;
      }
    }
  };

  const showHostTag =
    hostCount > 1 ||
    historyHostCount > 1 ||
    distinctHosts.length > 1 ||
    distinctHistoryHosts.length > 1;
  const scopedBotName = useMemo(() => {
    if (!scopeBotId) return null;
    const matched =
      allItems.find(
        (item) => item.botId === scopeBotId && (!scopeHostId || item.hostId === scopeHostId),
      ) ??
      rawHistoryItems.find(
        (item) => item.botId === scopeBotId && (!scopeHostId || item.hostId === scopeHostId),
      );
    return matched?.botName ?? scopeBotId;
  }, [allItems, rawHistoryItems, scopeBotId, scopeHostId]);

  const renderFilterControls = () => (
    <View style={[styles.controlsWrap, { borderBottomColor: theme.colors.border }]}>
      <View
        style={[
          styles.searchBox,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
        <TextInput
          testID="bot-learning-search-input"
          value={searchDraft}
          onChangeText={setSearchDraft}
          placeholder={t("bots.learningSearchPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            styles.searchInput,
            { color: theme.colors.foreground },
            webNoOutlineStyle as never,
          ]}
          {...(Platform.OS === "web"
            ? ({
                onCompositionStart: () => setIsComposing(true),
                onCompositionEnd: (e: { nativeEvent?: { text?: string } }) => {
                  setIsComposing(false);
                  const txt = e?.nativeEvent?.text;
                  if (typeof txt === "string") setSearchDraft(txt);
                },
              } as object)
            : {})}
        />
        {searchDraft.length > 0 ? (
          <Pressable
            testID="bot-learning-search-clear"
            accessibilityRole="button"
            onPress={() => {
              setSearchDraft("");
              setSearchQuery("");
            }}
            hitSlop={4}
          >
            <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      <RNScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterChipsScroll}
      >
        {TARGET_FILTERS.map((filter) => {
          const active = targetFilter === filter;
          return (
            <Pressable
              key={filter}
              testID={`bot-learning-filter-${filter}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setTargetFilter(filter)}
              style={[
                styles.filterChip,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {getTargetLabel(filter)}
              </Text>
            </Pressable>
          );
        })}
      </RNScrollView>

      <RNScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterChipsScroll}
      >
        {RISK_FILTERS.map((risk) => {
          const active = riskFilter === risk;
          return (
            <Pressable
              key={`risk:${risk}`}
              testID={`bot-learning-risk-filter-${risk}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setRiskFilter(risk)}
              style={[
                styles.filterChip,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {getRiskLabel(risk)}
              </Text>
            </Pressable>
          );
        })}
        <View style={[styles.chipDivider, { backgroundColor: theme.colors.border }]} />
        {CONFLICT_FILTERS.map((conflict) => {
          const active = conflictFilter === conflict;
          let conflictChipColor = theme.colors.foregroundMuted;
          if (active) {
            conflictChipColor =
              conflict === "conflicted" ? theme.colors.statusDanger : theme.colors.foreground;
          }
          return (
            <Pressable
              key={`conflict:${conflict}`}
              testID={`bot-learning-conflict-filter-${conflict}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setConflictFilter(conflict)}
              style={[
                styles.filterChip,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={{
                  color: conflictChipColor,
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {getConflictLabel(conflict)}
              </Text>
            </Pressable>
          );
        })}
      </RNScrollView>

      {(!scopeBotId && distinctBots.length > 1) || distinctHosts.length > 1 ? (
        <RNScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterChipsScroll}
        >
          {distinctHosts.length > 1
            ? distinctHosts.map((hId) => {
                const active = hostFilter === hId;
                return (
                  <Pressable
                    key={`host:${hId}`}
                    testID={`bot-learning-host-filter-${hId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setHostFilter((prev) => (prev === hId ? null : hId))}
                    style={[
                      styles.filterChip,
                      webNoOutlineStyle,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {hId}
                    </Text>
                  </Pressable>
                );
              })
            : null}
          {!scopeBotId && distinctBots.length > 1
            ? distinctBots.map((b) => {
                const active = botFilter === b.botId;
                return (
                  <Pressable
                    key={`bot:${b.botId}`}
                    testID={`bot-learning-bot-filter-${b.botId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setBotFilter((prev) => (prev === b.botId ? null : b.botId))}
                    style={[
                      styles.filterChip,
                      webNoOutlineStyle,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {b.botName} ({b.count})
                    </Text>
                  </Pressable>
                );
              })
            : null}
        </RNScrollView>
      ) : null}

      <View style={styles.selectionToolbar}>
        {selectableLowRiskItems.length > 0 ? (
          <Pressable
            testID="bot-learning-select-all-low-btn"
            accessibilityRole="button"
            onPress={handleSelectAllLowRisk}
            style={[styles.toolbarLinkBtn, webNoOutlineStyle]}
          >
            <Icon name="CheckSquare" size={12} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "500" }}>
              {t("bots.learningSelectAllLowAction", { count: selectableLowRiskItems.length })}
            </Text>
          </Pressable>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.learningQueueCountLabel", { count: filteredItems.length })}
          </Text>
        )}
        {selectedKeys.size > 0 ? (
          <Pressable
            testID="bot-learning-clear-selection-btn"
            accessibilityRole="button"
            onPress={handleClearSelection}
            style={[styles.toolbarLinkBtn, webNoOutlineStyle]}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("bots.learningClearSelectionAction")}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );

  const renderQueueList = () => {
    if (!effectiveActorMemberId) {
      return (
        <View
          style={[
            styles.noticeBox,
            {
              backgroundColor: theme.colors.surface1,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusWarning,
            },
          ]}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            {t("bots.needActorNotice")}
          </Text>
        </View>
      );
    }

    if (error) {
      return (
        <View
          testID="bot-learning-error"
          style={[
            styles.noticeBox,
            {
              backgroundColor: theme.colors.surface1,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>
        </View>
      );
    }

    if (loading && allItems.length === 0) {
      return (
        <View style={styles.centerBox}>
          <Loading />
        </View>
      );
    }

    if (!loading && scopedItems.length === 0) {
      return (
        <View
          testID="bot-learning-empty"
          style={[styles.emptyCard, { backgroundColor: theme.colors.surface1 }]}
        >
          <Icon name="Clock" size={20} color={theme.colors.foregroundMuted} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            {t("bots.learningEmptyTitle")}
          </Text>
          <Text style={[styles.emptySubtitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.learningEmptySubtitle")}
          </Text>
        </View>
      );
    }

    if (!loading && scopedItems.length > 0 && filteredItems.length === 0) {
      return (
        <View style={[styles.emptyCard, { backgroundColor: theme.colors.surface1 }]}>
          <Text style={[styles.emptySubtitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.learningEmptyFiltered")}
          </Text>
        </View>
      );
    }

    return (
      <View style={styles.queueListWrap}>
        {filteredItems.map((item) => {
          const itemKey = makeEvolutionItemKey(item.hostId, item.proposalId);
          const isActive = activeKey === itemKey;
          const isChecked = selectedKeys.has(itemKey);
          const canCheck = Boolean(effectiveActorMemberId) && item.canEdit;
          const riskColor = resolveEvolutionRiskColor(item.riskTier, theme);
          const conflictState = resolvePendingConflictState(item);
          const isConflicted = conflictState === "conflicted";
          const isUnverified = conflictState === "unverified";
          const isEdited = itemKey in draftByKey && draftByKey[itemKey] !== item.proposedMarkdown;

          let riskLabel = t("bots.learningRiskHigh");
          if (item.riskTier === "low") riskLabel = t("bots.learningRiskLow");
          else if (item.riskTier === "medium") riskLabel = t("bots.learningRiskMedium");

          return (
            <View
              key={itemKey}
              testID={`bot-learning-queue-item-${item.proposalId}`}
              style={[
                styles.queueRow,
                {
                  backgroundColor: isActive ? theme.colors.surface2 : theme.colors.surface1,
                  borderLeftWidth: 3,
                  borderLeftColor: riskColor,
                  borderBottomColor: theme.colors.border,
                },
              ]}
            >
              {canCheck ? (
                <Pressable
                  testID={`bot-learning-select-${item.proposalId}`}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: isChecked }}
                  accessibilityLabel={item.title}
                  hitSlop={6}
                  onPress={() => toggleSelectKey(itemKey)}
                  style={[styles.checkboxBtn, webNoOutlineStyle]}
                >
                  <Icon
                    name={isChecked ? "CheckSquare" : "Square"}
                    size={15}
                    color={isChecked ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                </Pressable>
              ) : null}

              <Pressable
                testID={`bot-learning-open-${item.proposalId}`}
                accessibilityRole="button"
                accessibilityState={{ selected: isActive }}
                onPress={() => handleOpenItemDetail(item)}
                style={[styles.queueRowMain, webNoOutlineStyle]}
              >
                <View style={styles.queueRowTop}>
                  <Text
                    numberOfLines={1}
                    style={[styles.queueTitle, { color: theme.colors.foreground }]}
                  >
                    {item.title}
                  </Text>
                  {isConflicted ? (
                    <View
                      testID={`bot-learning-conflict-pill-${item.proposalId}`}
                      style={[
                        styles.statePill,
                        { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.16) },
                      ]}
                    >
                      <Text
                        style={{
                          color: theme.colors.statusDanger,
                          fontSize: 10,
                          fontWeight: "600",
                        }}
                      >
                        {t("bots.learningConflictConflicted")}
                      </Text>
                    </View>
                  ) : null}
                  {isUnverified ? (
                    <View
                      testID={`bot-learning-unverified-pill-${item.proposalId}`}
                      style={[
                        styles.statePill,
                        { backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.14) },
                      ]}
                    >
                      <Text
                        style={{
                          color: theme.colors.statusWarning,
                          fontSize: 10,
                          fontWeight: "600",
                        }}
                      >
                        {t("bots.learningConflictUnverified")}
                      </Text>
                    </View>
                  ) : null}
                  {isEdited ? (
                    <View
                      style={[
                        styles.statePill,
                        { backgroundColor: withColorAlpha(theme.colors.accent, 0.15) },
                      ]}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}>
                        {t("bots.learningEditedBadge")}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <View style={styles.queueRowMeta}>
                  <Text
                    numberOfLines={1}
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                      flex: 1,
                      minWidth: 0,
                    }}
                  >
                    {item.botName}
                    {showHostTag ? ` · ${item.hostId}` : ""} · {item.relPath}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: riskColor, fontSize: 10, fontWeight: "600", flexShrink: 0 }}
                  >
                    {riskLabel}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 10, flexShrink: 0 }}
                  >
                    {formatShortTime(item.createdAt)}
                  </Text>
                </View>
              </Pressable>
            </View>
          );
        })}
      </View>
    );
  };

  const renderBatchActionBar = () => {
    if (selectedItems.length === 0) return null;
    const hasConflicts = selectionSummary.conflictedItems.length > 0;
    const needsDiffInspect = uninspectedNonKnowledgeItems.length > 0;
    const batchAcceptDisabled =
      !effectiveActorMemberId ||
      !selectionSummary.allEditable ||
      hasConflicts ||
      needsDiffInspect ||
      busyKey !== null;

    return (
      <View
        testID="bot-learning-batch-bar"
        style={[
          styles.batchBar,
          {
            backgroundColor: theme.colors.surface2,
            borderTopColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.batchBarTop}>
          <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
            {t("bots.learningBatchSelectedSummary", {
              count: selectionSummary.totalCount,
              bots: selectionSummary.botCount,
            })}
          </Text>
          {hasConflicts ? (
            <Text
              testID="bot-learning-batch-conflict-warning"
              style={{ color: theme.colors.statusDanger, fontSize: 11 }}
            >
              {t("bots.learningBatchConflictWarning", {
                count: selectionSummary.conflictedItems.length,
              })}
            </Text>
          ) : null}
          {!hasConflicts && needsDiffInspect ? (
            <View style={styles.batchGateRow}>
              <Text
                testID="bot-learning-batch-diff-gate-hint"
                style={{ color: theme.colors.statusWarning, fontSize: 11, flex: 1 }}
              >
                {t("bots.learningBatchNeedDiffInspect", {
                  count: uninspectedNonKnowledgeItems.length,
                })}
              </Text>
              <Pressable
                testID="bot-learning-batch-inspect-next-btn"
                accessibilityRole="button"
                onPress={handleInspectNextUnviewed}
                style={[styles.inspectNextBtn, { backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                  {t("bots.learningBatchInspectNextAction")}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        <View style={styles.batchActionsRow}>
          <Pressable
            testID="bot-learning-batch-reject-btn"
            accessibilityRole="button"
            disabled={!effectiveActorMemberId || !selectionSummary.allEditable || busyKey !== null}
            onPress={() => setBatchRejectModalOpen(true)}
            style={[
              styles.batchSecondaryBtn,
              webNoOutlineStyle,
              {
                backgroundColor: theme.colors.surface1,
                opacity:
                  !effectiveActorMemberId || !selectionSummary.allEditable || busyKey !== null
                    ? 0.5
                    : 1,
              },
            ]}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 11, fontWeight: "600" }}>
              {t("bots.learningBatchRejectAction")}
            </Text>
          </Pressable>

          <Pressable
            testID="bot-learning-batch-supersede-btn"
            accessibilityRole="button"
            disabled={!effectiveActorMemberId || !selectionSummary.allEditable || busyKey !== null}
            onPress={() => setBatchSupersedeModalOpen(true)}
            style={[
              styles.batchSecondaryBtn,
              webNoOutlineStyle,
              {
                backgroundColor: theme.colors.surface1,
                opacity:
                  !effectiveActorMemberId || !selectionSummary.allEditable || busyKey !== null
                    ? 0.5
                    : 1,
              },
            ]}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("bots.learningSupersedeAction")}
            </Text>
          </Pressable>

          <Pressable
            testID="bot-learning-batch-accept-btn"
            accessibilityRole="button"
            disabled={batchAcceptDisabled}
            accessibilityState={{ disabled: batchAcceptDisabled }}
            onPress={handleBatchAcceptPress}
            style={[
              styles.batchAcceptBtn,
              webNoOutlineStyle,
              {
                backgroundColor: batchAcceptDisabled ? theme.colors.surface1 : theme.colors.accent,
                opacity: busyKey !== null ? 0.55 : 1,
              },
            ]}
          >
            <Icon
              name="Check"
              size={12}
              color={batchAcceptDisabled ? theme.colors.foregroundMuted : accentFg}
            />
            <Text
              style={{
                color: batchAcceptDisabled ? theme.colors.foregroundMuted : accentFg,
                fontSize: 11,
                fontWeight: "600",
              }}
            >
              {selectionSummary.nonKnowledgeItems.length > 0
                ? t("bots.learningBatchAcceptWithRiskAction", {
                    count: selectionSummary.totalCount,
                  })
                : t("bots.learningBatchAcceptAction", { count: selectionSummary.totalCount })}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  };

  const renderHistoryFilterControls = () => (
    <View style={[styles.controlsWrap, { borderBottomColor: theme.colors.border }]}>
      <View
        style={[
          styles.searchBox,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
        <TextInput
          testID="bot-learning-history-search-input"
          value={historySearchDraft}
          onChangeText={setHistorySearchDraft}
          placeholder={t("bots.learningHistorySearchPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            styles.searchInput,
            { color: theme.colors.foreground },
            webNoOutlineStyle as never,
          ]}
          {...(Platform.OS === "web"
            ? ({
                onCompositionStart: () => setIsHistoryComposing(true),
                onCompositionEnd: (e: { nativeEvent?: { text?: string } }) => {
                  setIsHistoryComposing(false);
                  const txt = e?.nativeEvent?.text;
                  if (typeof txt === "string") setHistorySearchDraft(txt);
                },
              } as object)
            : {})}
        />
        {historySearchDraft.length > 0 ? (
          <Pressable
            testID="bot-learning-history-search-clear"
            accessibilityRole="button"
            onPress={() => {
              setHistorySearchDraft("");
              setHistorySearchQuery("");
            }}
            hitSlop={4}
          >
            <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      <RNScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterChipsScroll}
      >
        {HISTORY_STATUS_FILTERS.map((st) => {
          const active = historyStatusFilter === st;
          return (
            <Pressable
              key={`h-status:${st}`}
              testID={`bot-learning-history-status-${st}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setHistoryStatusFilter(st)}
              style={[
                styles.filterChip,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {getHistoryStatusLabel(st)}
              </Text>
            </Pressable>
          );
        })}
      </RNScrollView>

      <RNScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterChipsScroll}
      >
        {HISTORY_TIME_FILTERS.map((range) => {
          const active = historyTimeRange === range;
          return (
            <Pressable
              key={`h-time:${range}`}
              testID={`bot-learning-history-time-${range}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setHistoryTimeRange(range)}
              style={[
                styles.filterChip,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {getHistoryTimeLabel(range)}
              </Text>
            </Pressable>
          );
        })}
      </RNScrollView>

      {historyTimeRange === "custom" ? (
        <View testID="bot-learning-history-custom-range" style={styles.customRangeRow}>
          <TextInput
            testID="bot-learning-history-from-input"
            value={historyCustomFrom}
            onChangeText={setHistoryCustomFrom}
            placeholder={t("bots.learningHistoryFromPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.customDateInput,
              webNoOutlineStyle as never,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>→</Text>
          <TextInput
            testID="bot-learning-history-to-input"
            value={historyCustomTo}
            onChangeText={setHistoryCustomTo}
            placeholder={t("bots.learningHistoryToPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.customDateInput,
              webNoOutlineStyle as never,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          />
        </View>
      ) : null}

      <RNScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterChipsScroll}
      >
        {TARGET_FILTERS.map((filter) => {
          const active = historyTargetFilter === filter;
          return (
            <Pressable
              key={`h-target:${filter}`}
              testID={`bot-learning-history-target-${filter}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setHistoryTargetFilter(filter)}
              style={[
                styles.filterChip,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {getTargetLabel(filter)}
              </Text>
            </Pressable>
          );
        })}
        <View style={[styles.chipDivider, { backgroundColor: theme.colors.border }]} />
        {RISK_FILTERS.map((risk) => {
          const active = historyRiskFilter === risk;
          return (
            <Pressable
              key={`h-risk:${risk}`}
              testID={`bot-learning-history-risk-${risk}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setHistoryRiskFilter(risk)}
              style={[
                styles.filterChip,
                webNoOutlineStyle,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {getRiskLabel(risk)}
              </Text>
            </Pressable>
          );
        })}
      </RNScrollView>

      {(!scopeBotId && distinctHistoryBots.length > 1) || distinctHistoryHosts.length > 1 ? (
        <RNScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterChipsScroll}
        >
          {distinctHistoryHosts.length > 1
            ? distinctHistoryHosts.map((hId) => {
                const active = historyHostFilter === hId;
                return (
                  <Pressable
                    key={`h-host:${hId}`}
                    testID={`bot-learning-history-host-filter-${hId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setHistoryHostFilter((prev) => (prev === hId ? null : hId))}
                    style={[
                      styles.filterChip,
                      webNoOutlineStyle,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {hId}
                    </Text>
                  </Pressable>
                );
              })
            : null}
          {!scopeBotId && distinctHistoryBots.length > 1
            ? distinctHistoryBots.map((b) => {
                const active = historyBotFilter === b.botId;
                return (
                  <Pressable
                    key={`h-bot:${b.botId}`}
                    testID={`bot-learning-history-bot-filter-${b.botId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() =>
                      setHistoryBotFilter((prev) => (prev === b.botId ? null : b.botId))
                    }
                    style={[
                      styles.filterChip,
                      webNoOutlineStyle,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {b.botName} ({b.count})
                    </Text>
                  </Pressable>
                );
              })
            : null}
        </RNScrollView>
      ) : null}

      <View style={styles.selectionToolbar}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.learningHistoryCountLabel", { count: filteredHistoryItems.length })}
        </Text>
      </View>
    </View>
  );

  const renderHistoryQueueList = () => {
    if (!effectiveActorMemberId) {
      return (
        <View
          style={[
            styles.noticeBox,
            {
              backgroundColor: theme.colors.surface1,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusWarning,
            },
          ]}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
            {t("bots.needActorNotice")}
          </Text>
        </View>
      );
    }

    if (historyError) {
      return (
        <View
          testID="bot-learning-history-error"
          style={[
            styles.noticeBox,
            {
              backgroundColor: theme.colors.surface1,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{historyError}</Text>
        </View>
      );
    }

    if (historyLoading && rawHistoryItems.length === 0) {
      return (
        <View style={styles.centerBox}>
          <Loading />
        </View>
      );
    }

    if (!historyLoading && scopedHistoryItems.length === 0) {
      return (
        <View
          testID="bot-learning-history-empty"
          style={[styles.emptyCard, { backgroundColor: theme.colors.surface1 }]}
        >
          <Icon name="Clock" size={20} color={theme.colors.foregroundMuted} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            {t("bots.learningHistoryEmptyTitle")}
          </Text>
          <Text style={[styles.emptySubtitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.learningHistoryEmptySubtitle")}
          </Text>
        </View>
      );
    }

    if (!historyLoading && scopedHistoryItems.length > 0 && filteredHistoryItems.length === 0) {
      return (
        <View
          testID="bot-learning-history-empty-filtered"
          style={[styles.emptyCard, { backgroundColor: theme.colors.surface1 }]}
        >
          <Text style={[styles.emptySubtitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.learningHistoryEmptyFiltered")}
          </Text>
        </View>
      );
    }

    return (
      <View style={styles.queueListWrap}>
        {filteredHistoryItems.map((item) => {
          const itemKey = makeEvolutionItemKey(item.hostId, item.proposalId);
          const isActive = activeHistoryKey === itemKey;
          const riskColor = resolveEvolutionRiskColor(item.riskTier, theme);
          const statusMeta = resolveEvolutionHistoryStatusMeta(item.status, theme, t);
          const actorLabel =
            item.status === "rolled_back"
              ? (item.rolledBackByMemberId ?? item.decidedByMemberId ?? "—")
              : (item.decidedByMemberId ?? "—");
          const timeIso = item.rolledBackAt ?? item.decidedAt ?? item.createdAt;
          const hasConflict = itemKey in rollbackConflictsByKey;

          return (
            <Pressable
              key={`hist:${itemKey}`}
              testID={`bot-learning-history-open-${item.proposalId}`}
              accessibilityRole="button"
              accessibilityState={{ selected: isActive }}
              onPress={() => setActiveHistoryKey(itemKey)}
              style={[
                styles.queueRow,
                webNoOutlineStyle,
                {
                  backgroundColor: isActive ? theme.colors.surface2 : theme.colors.surface1,
                  borderLeftWidth: 3,
                  borderLeftColor: riskColor,
                  borderBottomColor: theme.colors.border,
                },
              ]}
            >
              <View style={styles.queueRowMain}>
                <View style={styles.queueRowTop}>
                  <Text
                    numberOfLines={1}
                    style={[styles.queueTitle, { color: theme.colors.foreground }]}
                  >
                    {item.title}
                  </Text>
                  <View
                    testID={`bot-learning-history-status-pill-${item.proposalId}`}
                    style={[
                      styles.statePill,
                      { backgroundColor: withColorAlpha(statusMeta.color, 0.16) },
                    ]}
                  >
                    <Text style={{ color: statusMeta.color, fontSize: 10, fontWeight: "600" }}>
                      {statusMeta.label}
                    </Text>
                  </View>
                  {item.canRollback ? (
                    <View
                      style={[
                        styles.statePill,
                        { backgroundColor: withColorAlpha(theme.colors.accent, 0.14) },
                      ]}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}>
                        {t("bots.learningHistorySnapshotChip")}
                      </Text>
                    </View>
                  ) : null}
                  {hasConflict ? (
                    <View
                      style={[
                        styles.statePill,
                        { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.16) },
                      ]}
                    >
                      <Text
                        style={{
                          color: theme.colors.statusDanger,
                          fontSize: 10,
                          fontWeight: "600",
                        }}
                      >
                        {t("bots.learningConflictConflicted")}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <View style={styles.queueRowMeta}>
                  <Text
                    numberOfLines={1}
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                      flex: 1,
                      minWidth: 0,
                    }}
                  >
                    {item.botName}
                    {showHostTag ? ` · ${item.hostId}` : ""} · {item.relPath}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 10, flexShrink: 0 }}
                  >
                    {actorLabel} · {formatShortTimestamp(timeIso)}
                  </Text>
                </View>

                {item.decisionNote ? (
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                  >
                    {item.decisionNote}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>
    );
  };

  const renderActiveHistoryDetailPane = () => {
    if (!activeHistoryItem) {
      return (
        <View
          testID="bot-learning-history-detail-empty"
          style={[styles.detailEmptyCard, { backgroundColor: theme.colors.surface1 }]}
        >
          <Icon name="Clock" size={18} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, textAlign: "center" }}>
            {t("bots.learningHistoryDetailEmptySelection")}
          </Text>
        </View>
      );
    }

    const itemKey = makeEvolutionItemKey(activeHistoryItem.hostId, activeHistoryItem.proposalId);
    return (
      <BotEvolutionHistoryDetailPane
        key={itemKey}
        theme={theme}
        item={activeHistoryItem}
        canMutate={Boolean(effectiveActorMemberId)}
        busy={busyKey !== null}
        showHostTag={showHostTag}
        conflictDetail={rollbackConflictsByKey[itemKey] ?? null}
        onRequestRollback={handleOpenRollbackModal}
        onOpenBotWorkbench={(targetItem) =>
          openHostBotWorkbench({
            hostId: targetItem.hostId,
            botId: targetItem.botId,
            ...(targetItem.botName?.trim() ? { botName: targetItem.botName.trim() } : {}),
            ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
          })
        }
        onOpenSourceThread={(targetItem) => {
          if (!targetItem.sourceThreadId) return;
          openHostBotWorkbench({
            hostId: targetItem.hostId,
            botId: targetItem.botId,
            ...(targetItem.botName?.trim() ? { botName: targetItem.botName.trim() } : {}),
            threadId: targetItem.sourceThreadId,
            ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
          });
        }}
        onOpenSourceTask={(targetItem) => {
          if (!targetItem.sourceTaskId) return;
          openHostBotTasks({
            hostId: targetItem.hostId,
            botId: targetItem.botId,
            focusTaskId: targetItem.sourceTaskId,
            ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
          });
        }}
      />
    );
  };

  const renderActiveDetailPane = () => {
    if (!activeItem) {
      return (
        <View
          testID="bot-learning-detail-empty"
          style={[styles.detailEmptyCard, { backgroundColor: theme.colors.surface1 }]}
        >
          <Icon name="Sparkles" size={18} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, textAlign: "center" }}>
            {t("bots.learningDetailEmptySelection")}
          </Text>
        </View>
      );
    }

    const itemKey = makeEvolutionItemKey(activeItem.hostId, activeItem.proposalId);
    const viewMode = viewModeByKey[itemKey] ?? "diff";
    const draftMarkdown = draftByKey[itemKey] ?? activeItem.proposedMarkdown;
    const showBaselinePanel = Boolean(baselineOpenByKey[itemKey]);
    const canEditItem = Boolean(effectiveActorMemberId) && activeItem.canEdit;

    return (
      <BotEvolutionDetailPane
        theme={theme}
        item={activeItem}
        canEdit={canEditItem}
        busy={busyKey !== null}
        showHostTag={showHostTag}
        viewMode={viewMode}
        draftMarkdown={draftMarkdown}
        showBaselinePanel={showBaselinePanel}
        onChangeViewMode={(nextMode) =>
          setViewModeByKey((prev) => ({ ...prev, [itemKey]: nextMode }))
        }
        onChangeDraftMarkdown={(nextText) =>
          setDraftByKey((prev) => ({ ...prev, [itemKey]: nextText }))
        }
        onResetDraft={() =>
          setDraftByKey((prev) => {
            if (!(itemKey in prev)) return prev;
            const next = { ...prev };
            delete next[itemKey];
            return next;
          })
        }
        onToggleBaselinePanel={() =>
          setBaselineOpenByKey((prev) => ({ ...prev, [itemKey]: !prev[itemKey] }))
        }
        onStartManualMerge={() => {
          setBaselineOpenByKey((prev) => ({ ...prev, [itemKey]: true }));
          setViewModeByKey((prev) => ({ ...prev, [itemKey]: "edit" }));
        }}
        onAccept={(opts) => void handleResolveSingle(activeItem, "accept", opts)}
        onRequestReject={() => {
          setSingleRejectTarget(activeItem);
          setSingleRejectNote("");
        }}
        onSupersede={() => void handleResolveSingle(activeItem, "supersede")}
        onOpenBotWorkbench={(targetItem) =>
          openHostBotWorkbench({
            hostId: targetItem.hostId,
            botId: targetItem.botId,
            ...(targetItem.botName?.trim() ? { botName: targetItem.botName.trim() } : {}),
            ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
          })
        }
        onOpenSourceThread={(targetItem) => {
          if (!targetItem.sourceThreadId) return;
          openHostBotWorkbench({
            hostId: targetItem.hostId,
            botId: targetItem.botId,
            ...(targetItem.botName?.trim() ? { botName: targetItem.botName.trim() } : {}),
            threadId: targetItem.sourceThreadId,
            ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
          });
        }}
        onOpenSourceTask={(targetItem) => {
          if (!targetItem.sourceTaskId) return;
          openHostBotTasks({
            hostId: targetItem.hostId,
            botId: targetItem.botId,
            focusTaskId: targetItem.sourceTaskId,
            ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
          });
        }}
      />
    );
  };

  const renderModals = () => (
    <>
      {/* High-Risk Batch Confirmation Modal */}
      <Modal
        open={highRiskModalOpen}
        onOpenChange={setHighRiskModalOpen}
        title={t("bots.learningHighRiskModalTitle")}
        icon={<Icon name="ShieldAlert" size={16} color={theme.colors.statusWarning} />}
      >
        <Modal.Content>
          <View testID="bot-learning-high-risk-modal" style={styles.modalBody}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
              {t("bots.learningHighRiskModalDesc", {
                count: selectionSummary.totalCount,
                bots: selectionSummary.botCount,
              })}
            </Text>
            <View style={styles.modalSummaryList}>
              {selectedItems.map((item) => {
                const riskColor = resolveEvolutionRiskColor(item.riskTier, theme);
                return (
                  <View
                    key={`hr:${item.hostId}:${item.proposalId}`}
                    style={[
                      styles.modalSummaryRow,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderLeftWidth: 3,
                        borderLeftColor: riskColor,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
                    >
                      {item.botName} · {item.relPath}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                    >
                      {item.title}
                    </Text>
                  </View>
                );
              })}
            </View>
            <View style={styles.modalActions}>
              <Pressable
                testID="bot-learning-high-risk-cancel-btn"
                accessibilityRole="button"
                onPress={() => setHighRiskModalOpen(false)}
                style={[styles.modalCancelBtn, { backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  {t("bots.cancelAction")}
                </Text>
              </Pressable>
              <Pressable
                testID="bot-learning-high-risk-confirm-btn"
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={() => void executeBatchDecide("accept", { confirmHighRisk: true })}
                style={[
                  styles.modalConfirmBtn,
                  { backgroundColor: theme.colors.accent, opacity: busyKey !== null ? 0.55 : 1 },
                ]}
              >
                <Text style={{ color: accentFg, fontSize: 12, fontWeight: "600" }}>
                  {t("bots.learningHighRiskConfirmAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Batch Reject Modal */}
      <Modal
        open={batchRejectModalOpen}
        onOpenChange={setBatchRejectModalOpen}
        title={t("bots.learningBatchRejectModalTitle", { count: selectionSummary.totalCount })}
        icon={<Icon name="AlertCircle" size={16} color={theme.colors.statusDanger} />}
      >
        <Modal.Content>
          <View testID="bot-learning-batch-reject-modal" style={styles.modalBody}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
              {t("bots.learningBatchRejectModalDesc")}
            </Text>
            <TextInput
              testID="bot-learning-batch-reject-note-input"
              multiline
              value={batchRejectNote}
              onChangeText={setBatchRejectNote}
              placeholder={t("bots.learningRejectNotePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.modalNoteInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <View style={styles.modalActions}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setBatchRejectModalOpen(false)}
                style={[styles.modalCancelBtn, { backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  {t("bots.cancelAction")}
                </Text>
              </Pressable>
              <Pressable
                testID="bot-learning-batch-reject-confirm-btn"
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={() => void executeBatchDecide("reject", { decisionNote: batchRejectNote })}
                style={[
                  styles.modalConfirmBtn,
                  {
                    backgroundColor: theme.colors.statusDanger,
                    opacity: busyKey !== null ? 0.55 : 1,
                  },
                ]}
              >
                <Text style={{ color: dangerFg, fontSize: 12, fontWeight: "600" }}>
                  {t("bots.learningBatchRejectConfirmAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Batch Supersede Confirmation Modal */}
      <Modal
        open={batchSupersedeModalOpen}
        onOpenChange={setBatchSupersedeModalOpen}
        title={t("bots.learningBatchSupersedeModalTitle", { count: selectionSummary.totalCount })}
        icon={<Icon name="Ban" size={16} color={theme.colors.statusWarning} />}
      >
        <Modal.Content>
          <View testID="bot-learning-batch-supersede-modal" style={styles.modalBody}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
              {t("bots.learningBatchSupersedeModalDesc", {
                count: selectionSummary.totalCount,
                bots: selectionSummary.botCount,
              })}
            </Text>
            <View style={styles.modalSummaryList}>
              {selectedItems.map((item) => {
                const riskColor = resolveEvolutionRiskColor(item.riskTier, theme);
                return (
                  <View
                    key={`bs:${item.hostId}:${item.proposalId}`}
                    style={[
                      styles.modalSummaryRow,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderLeftWidth: 3,
                        borderLeftColor: riskColor,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
                    >
                      {item.botName} · {item.relPath}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                    >
                      {item.title}
                    </Text>
                  </View>
                );
              })}
            </View>
            <TextInput
              testID="bot-learning-batch-supersede-note-input"
              multiline
              value={batchSupersedeNote}
              onChangeText={setBatchSupersedeNote}
              placeholder={t("bots.learningSupersedeNotePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.modalNoteInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <View style={styles.modalActions}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setBatchSupersedeModalOpen(false)}
                style={[styles.modalCancelBtn, { backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  {t("bots.cancelAction")}
                </Text>
              </Pressable>
              <Pressable
                testID="bot-learning-batch-supersede-confirm-btn"
                accessibilityRole="button"
                disabled={busyKey !== null}
                onPress={() =>
                  void executeBatchDecide("supersede", { decisionNote: batchSupersedeNote })
                }
                style={[
                  styles.modalConfirmBtn,
                  { backgroundColor: theme.colors.accent, opacity: busyKey !== null ? 0.55 : 1 },
                ]}
              >
                <Text style={{ color: accentFg, fontSize: 12, fontWeight: "600" }}>
                  {t("bots.learningBatchSupersedeConfirmAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Single Reject Modal */}
      <Modal
        open={singleRejectTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setSingleRejectTarget(null);
            setSingleRejectNote("");
          }
        }}
        title={t("bots.learningSingleRejectModalTitle")}
        icon={<Icon name="AlertCircle" size={16} color={theme.colors.statusDanger} />}
      >
        <Modal.Content>
          <View testID="bot-learning-single-reject-modal" style={styles.modalBody}>
            {singleRejectTarget ? (
              <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                {singleRejectTarget.botName} · {singleRejectTarget.title}
              </Text>
            ) : null}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("bots.learningBatchRejectModalDesc")}
            </Text>
            <TextInput
              testID="bot-learning-single-reject-note-input"
              multiline
              value={singleRejectNote}
              onChangeText={setSingleRejectNote}
              placeholder={t("bots.learningRejectNotePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.modalNoteInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <View style={styles.modalActions}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setSingleRejectTarget(null);
                  setSingleRejectNote("");
                }}
                style={[styles.modalCancelBtn, { backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  {t("bots.cancelAction")}
                </Text>
              </Pressable>
              <Pressable
                testID="bot-learning-single-reject-confirm-btn"
                accessibilityRole="button"
                disabled={busyKey !== null || !singleRejectTarget}
                onPress={() => {
                  if (!singleRejectTarget) return;
                  void handleResolveSingle(singleRejectTarget, "reject", {
                    decisionNote: singleRejectNote,
                  });
                }}
                style={[
                  styles.modalConfirmBtn,
                  {
                    backgroundColor: theme.colors.statusDanger,
                    opacity: busyKey !== null ? 0.55 : 1,
                  },
                ]}
              >
                <Text style={{ color: dangerFg, fontSize: 12, fontWeight: "600" }}>
                  {t("bots.evolutionRejectAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Rollback Confirmation & CAS Conflict Degradation Modal */}
      <Modal
        open={rollbackModalItem !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            handleCloseRollbackModal();
          }
        }}
        title={
          rollbackConflictModalDetail
            ? t("bots.learningRollbackConflictTitle")
            : t("bots.learningRollbackModalTitle")
        }
        icon={
          <Icon
            name={rollbackConflictModalDetail ? "AlertTriangle" : "RotateCcw"}
            size={16}
            color={
              rollbackConflictModalDetail ? theme.colors.statusDanger : theme.colors.statusWarning
            }
          />
        }
      >
        <Modal.Content>
          {rollbackModalItem && rollbackConflictModalDetail ? (
            <View testID="bot-learning-rollback-conflict-view" style={styles.modalBody}>
              <View
                style={[
                  styles.conflictAlertBox,
                  {
                    backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.1),
                    borderLeftWidth: 3,
                    borderLeftColor: theme.colors.statusDanger,
                  },
                ]}
              >
                <Text
                  style={{
                    color: theme.colors.statusDanger,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  {rollbackConflictModalDetail.relPath}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 17 }}>
                  {rollbackConflictModalDetail.currentExisted
                    ? t("bots.learningRollbackConflictModifiedDesc", {
                        path: rollbackConflictModalDetail.relPath,
                      })
                    : t("bots.learningRollbackConflictDeletedDesc", {
                        path: rollbackConflictModalDetail.relPath,
                      })}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  reason: {rollbackConflictModalDetail.reason}
                  {rollbackConflictModalDetail.appliedContentSha256
                    ? ` · applied: ${rollbackConflictModalDetail.appliedContentSha256.slice(0, 12)}`
                    : ""}
                  {" · "}
                  {rollbackConflictModalDetail.currentExisted
                    ? `disk: ${rollbackConflictModalDetail.currentSha256.slice(0, 12)}`
                    : t("bots.learningRollbackDiskMissing")}
                </Text>
              </View>

              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
                {t("bots.learningRollbackConflictGuidance")}
              </Text>

              <View style={styles.conflictPreviewSection}>
                <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
                  {t("bots.learningLatestBaselineHeading")}
                </Text>
                <View
                  testID="bot-learning-rollback-conflict-disk-content"
                  style={[
                    styles.conflictDiskBox,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text selectable style={{ color: theme.colors.foreground, fontSize: 11 }}>
                    {rollbackConflictModalDetail.currentExisted
                      ? rollbackConflictModalDetail.currentMarkdown
                      : t("bots.learningRollbackDiskMissing")}
                  </Text>
                </View>
              </View>

              <View style={styles.conflictPreviewSection}>
                <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
                  {t("bots.learningRollbackConflictDiffHeading")}
                </Text>
                <EvolutionDiffLinesView
                  theme={theme}
                  testIdPrefix="bot-learning-rollback-modal-diff"
                  proposalId={rollbackModalItem.proposalId}
                  diffLines={computeProposalLineDiff(
                    rollbackModalItem.proposedMarkdown,
                    rollbackConflictModalDetail.currentMarkdown,
                  )}
                />
              </View>

              <View style={styles.modalActions}>
                <Pressable
                  testID="bot-learning-rollback-conflict-open-bot-btn"
                  accessibilityRole="button"
                  onPress={() => {
                    const target = rollbackModalItem;
                    handleCloseRollbackModal();
                    openHostBotWorkbench({
                      hostId: target.hostId,
                      botId: target.botId,
                      ...(target.botName?.trim() ? { botName: target.botName.trim() } : {}),
                      ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
                    });
                  }}
                  style={[styles.modalCancelBtn, { backgroundColor: theme.colors.surface1 }]}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "500" }}>
                    {t("bots.learningOpenBotAction")}
                  </Text>
                </Pressable>
                <Pressable
                  testID="bot-learning-rollback-conflict-close-btn"
                  accessibilityRole="button"
                  onPress={handleCloseRollbackModal}
                  style={[styles.modalConfirmBtn, { backgroundColor: theme.colors.surface2 }]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                    {t("bots.cancelAction")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {rollbackModalItem && !rollbackConflictModalDetail ? (
            <View testID="bot-learning-rollback-confirm-view" style={styles.modalBody}>
              <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                {rollbackModalItem.botName} · {rollbackModalItem.title}
              </Text>
              <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                {rollbackModalItem.relPath}
                {rollbackModalItem.appliedContentSha256
                  ? ` (sha256: ${rollbackModalItem.appliedContentSha256.slice(0, 12)})`
                  : ""}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
                {rollbackModalItem.preApplyExisted === false
                  ? t("bots.learningRollbackConfirmDeleteDesc", {
                      path: rollbackModalItem.relPath,
                    })
                  : t("bots.learningRollbackConfirmRestoreDesc", {
                      path: rollbackModalItem.relPath,
                    })}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.learningRollbackAuditNotice")}
              </Text>
              <TextInput
                testID="bot-learning-rollback-note-input"
                multiline
                value={rollbackNote}
                onChangeText={setRollbackNote}
                placeholder={t("bots.learningRollbackNotePlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.modalNoteInput,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              />
              <View style={styles.modalActions}>
                <Pressable
                  testID="bot-learning-rollback-cancel-btn"
                  accessibilityRole="button"
                  onPress={handleCloseRollbackModal}
                  style={[styles.modalCancelBtn, { backgroundColor: theme.colors.surface1 }]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    {t("bots.cancelAction")}
                  </Text>
                </Pressable>
                <Pressable
                  testID="bot-learning-rollback-confirm-btn"
                  accessibilityRole="button"
                  disabled={busyKey !== null}
                  onPress={() => void handleConfirmRollback()}
                  style={[
                    styles.modalConfirmBtn,
                    {
                      backgroundColor: theme.colors.statusWarning,
                      opacity: busyKey !== null ? 0.55 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: warningFg, fontSize: 12, fontWeight: "600" }}>
                    {t("bots.learningRollbackConfirmAction")}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
    </>
  );

  const activeLoading = centerMode === "history" ? historyLoading : loading;
  const activeScopedTotal = centerMode === "history" ? rawHistoryItems.length : allItems.length;

  return (
    <View
      testID="bot-learning-screen"
      onLayout={handleContainerLayout}
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
    >
      {/* Top Bar */}
      <View
        testID="bot-learning-topbar"
        style={[
          styles.header,
          { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.titleRow}>
          <BoundNavHistoryControls
            theme={theme}
            compact={layout.compact}
            showSourcePill={false}
            showHistoryMenu={!layout.compact}
            currentHostId={scopeHostId || paramHostId || host?.id}
            currentHostLabel={host?.label}
            testIDPrefix="bot-learning-nav"
            navigation={navigation}
            openScreen={effectiveOpenScreen}
          />
          <Icon name="Sparkles" size={16} color={theme.colors.accent} />
          <Text numberOfLines={1} style={[styles.title, { color: theme.colors.foreground }]}>
            {t("bots.learningTabTitle")}
          </Text>

          <View
            testID="bot-learning-mode-switch"
            style={[styles.modeSwitch, { backgroundColor: theme.colors.surface0 }]}
          >
            <Pressable
              testID="bot-learning-tab-pending"
              accessibilityRole="button"
              accessibilityState={{ selected: centerMode === "pending" }}
              onPress={() => setCenterMode("pending")}
              style={[
                styles.modeSwitchBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: centerMode === "pending" ? theme.colors.surface2 : "transparent",
                },
              ]}
            >
              <Text
                style={{
                  color:
                    centerMode === "pending"
                      ? theme.colors.foreground
                      : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: centerMode === "pending" ? "600" : "400",
                }}
              >
                {t("bots.learningModePending")}
              </Text>
              <View
                testID="bot-learning-pending-badge"
                style={[
                  styles.countBadge,
                  {
                    backgroundColor:
                      scopedItems.length > 0 ? theme.colors.statusDanger : theme.colors.surface1,
                  },
                ]}
              >
                <Text
                  style={{
                    color: scopedItems.length > 0 ? dangerFg : theme.colors.foregroundMuted,
                    fontSize: 10,
                    fontWeight: "600",
                  }}
                >
                  {String(scopedItems.length)}
                </Text>
              </View>
            </Pressable>

            <Pressable
              testID="bot-learning-tab-history"
              accessibilityRole="button"
              accessibilityState={{ selected: centerMode === "history" }}
              onPress={() => setCenterMode("history")}
              style={[
                styles.modeSwitchBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: centerMode === "history" ? theme.colors.surface2 : "transparent",
                },
              ]}
            >
              <Icon
                name="Clock"
                size={11}
                color={
                  centerMode === "history" ? theme.colors.accent : theme.colors.foregroundMuted
                }
              />
              <Text
                style={{
                  color:
                    centerMode === "history"
                      ? theme.colors.foreground
                      : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: centerMode === "history" ? "600" : "400",
                }}
              >
                {t("bots.learningModeHistory")}
              </Text>
            </Pressable>
          </View>

          {scopeBotId ? (
            <View testID="bot-learning-scope-chip" style={styles.scopeWrap}>
              <View style={[styles.scopePill, { backgroundColor: theme.colors.surface0 }]}>
                <Icon name="Bot" size={11} color={theme.colors.accent} />
                <Text
                  numberOfLines={1}
                  style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}
                >
                  {scopedBotName}
                </Text>
              </View>
              <Pressable
                testID="bot-learning-scope-all-btn"
                accessibilityRole="button"
                onPress={() => {
                  setScopeBotId(null);
                  setScopeHostId(null);
                  setBotFilter(null);
                  setHostFilter(null);
                  setHistoryBotFilter(null);
                  setHistoryHostFilter(null);
                }}
                style={[
                  styles.scopeAllBtn,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                  {centerMode === "history"
                    ? t("bots.learningHistoryViewAllBotsAction")
                    : t("bots.learningViewAllBotsAction", { count: activeScopedTotal })}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        <Pressable
          testID="bot-learning-refresh"
          accessibilityRole="button"
          accessibilityLabel={t("bots.learningRefreshAction")}
          disabled={activeLoading}
          onPress={() => {
            if (activeLoading) return;
            if (centerMode === "history") {
              void reloadHistory();
            } else {
              void reload();
            }
          }}
          style={[
            styles.refreshBtn,
            webNoOutlineStyle,
            {
              backgroundColor: theme.colors.surface0,
              opacity: activeLoading ? 0.55 : 1,
            },
          ]}
        >
          <Icon name="RefreshCw" size={12} color={theme.colors.foregroundMuted} />
          {!layout.compact ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("bots.learningRefreshAction")}
            </Text>
          ) : null}
        </Pressable>
      </View>

      {/* Main Split or Drilldown Body */}
      {centerMode === "history" && layoutMode === "split" ? (
        <View testID="bot-learning-history-split-layout" style={styles.splitRoot}>
          <View
            testID="bot-learning-history-master-pane"
            style={[
              styles.splitMasterPane,
              {
                borderRightColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            {renderHistoryFilterControls()}
            <ScrollView
              style={styles.flexScroll}
              contentContainerStyle={styles.masterScrollContent}
            >
              {renderHistoryQueueList()}
            </ScrollView>
          </View>
          <View
            testID="bot-learning-history-detail-pane"
            style={[styles.splitDetailPane, { backgroundColor: theme.colors.surface0 }]}
          >
            <ScrollView
              style={styles.flexScroll}
              contentContainerStyle={styles.detailScrollContent}
            >
              {renderActiveHistoryDetailPane()}
            </ScrollView>
          </View>
        </View>
      ) : null}
      {centerMode === "history" && layoutMode !== "split" ? (
        <View testID="bot-learning-history-drilldown-layout" style={styles.drilldownRoot}>
          {activeHistoryItem ? (
            <>
              <View
                testID="bot-learning-history-drilldown-header"
                style={[
                  styles.drilldownHeader,
                  {
                    borderBottomColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Pressable
                  testID="bot-learning-history-drilldown-back-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("bots.learningBackToListAction")}
                  hitSlop={6}
                  onPress={() => setActiveHistoryKey(null)}
                  style={[
                    styles.drilldownBackBtn,
                    webNoOutlineStyle,
                    { backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Icon name="ArrowLeft" size={14} color={theme.colors.foreground} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
                    {t("bots.learningBackToListAction")}
                  </Text>
                </Pressable>
              </View>
              <ScrollView
                style={styles.flexScroll}
                contentContainerStyle={styles.detailScrollContent}
              >
                {renderActiveHistoryDetailPane()}
              </ScrollView>
            </>
          ) : (
            <>
              {renderHistoryFilterControls()}
              <ScrollView
                style={styles.flexScroll}
                contentContainerStyle={styles.masterScrollContent}
              >
                {renderHistoryQueueList()}
              </ScrollView>
            </>
          )}
        </View>
      ) : null}
      {centerMode === "pending" && layoutMode === "split" ? (
        <View testID="bot-learning-split-layout" style={styles.splitRoot}>
          <View
            testID="bot-learning-master-pane"
            style={[
              styles.splitMasterPane,
              {
                borderRightColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            {renderFilterControls()}
            <ScrollView
              style={styles.flexScroll}
              contentContainerStyle={styles.masterScrollContent}
            >
              {renderQueueList()}
            </ScrollView>
            {renderBatchActionBar()}
          </View>
          <View
            testID="bot-learning-detail-pane"
            style={[styles.splitDetailPane, { backgroundColor: theme.colors.surface0 }]}
          >
            <ScrollView
              style={styles.flexScroll}
              contentContainerStyle={styles.detailScrollContent}
            >
              {renderActiveDetailPane()}
            </ScrollView>
          </View>
        </View>
      ) : null}
      {centerMode === "pending" && layoutMode !== "split" ? (
        <View testID="bot-learning-drilldown-layout" style={styles.drilldownRoot}>
          {activeItem ? (
            <>
              <View
                testID="bot-learning-drilldown-header"
                style={[
                  styles.drilldownHeader,
                  {
                    borderBottomColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Pressable
                  testID="bot-learning-drilldown-back-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("bots.learningBackToListAction")}
                  hitSlop={6}
                  onPress={() => setActiveKey(null)}
                  style={[
                    styles.drilldownBackBtn,
                    webNoOutlineStyle,
                    { backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Icon name="ArrowLeft" size={14} color={theme.colors.foreground} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
                    {t("bots.learningBackToListAction")}
                  </Text>
                </Pressable>
              </View>
              <ScrollView
                style={styles.flexScroll}
                contentContainerStyle={styles.detailScrollContent}
              >
                {renderActiveDetailPane()}
              </ScrollView>
            </>
          ) : (
            <>
              {renderFilterControls()}
              <ScrollView
                style={styles.flexScroll}
                contentContainerStyle={styles.masterScrollContent}
              >
                {renderQueueList()}
              </ScrollView>
              {renderBatchActionBar()}
            </>
          )}
        </View>
      ) : null}

      {renderModals()}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
    zIndex: 30,
  },
  titleRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
    zIndex: 40,
  },
  title: {
    fontSize: 15,
    fontWeight: "600",
  },
  modeSwitch: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 6,
    padding: 2,
    gap: 2,
  },
  modeSwitchBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  countBadge: {
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  customRangeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  customDateInput: {
    flex: 1,
    minWidth: 0,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 4,
    fontSize: 11,
  },
  conflictAlertBox: {
    borderRadius: 6,
    padding: 10,
    gap: 4,
  },
  conflictPreviewSection: {
    gap: 4,
  },
  conflictDiskBox: {
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 8,
    maxHeight: 160,
  },
  scopeWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  scopePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  scopeAllBtn: {
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  refreshBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
    flexShrink: 0,
  },
  splitRoot: {
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
  },
  splitMasterPane: {
    width: "42%",
    minWidth: 320,
    maxWidth: 480,
    minHeight: 0,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  splitDetailPane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  drilldownRoot: {
    flex: 1,
    minHeight: 0,
  },
  drilldownHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  drilldownBackBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  flexScroll: {
    flex: 1,
    minHeight: 0,
  },
  masterScrollContent: {
    paddingBottom: 16,
  },
  detailScrollContent: {
    padding: 14,
  },
  controlsWrap: {
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 8,
    gap: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    paddingVertical: 0,
  },
  filterChipsScroll: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  filterChip: {
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  chipDivider: {
    width: StyleSheet.hairlineWidth,
    height: 14,
    marginHorizontal: 2,
  },
  selectionToolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 2,
  },
  toolbarLinkBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 2,
  },
  queueListWrap: {
    gap: 0,
  },
  queueRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  checkboxBtn: {
    padding: 2,
    flexShrink: 0,
  },
  queueRowMain: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  queueRowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  queueTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    fontWeight: "600",
  },
  statePill: {
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    flexShrink: 0,
  },
  queueRowMeta: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  batchBar: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  batchBarTop: {
    gap: 4,
  },
  batchGateRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  inspectNextBtn: {
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 3,
    flexShrink: 0,
  },
  batchActionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 6,
  },
  batchSecondaryBtn: {
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  batchAcceptBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: 6,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  noticeBox: {
    margin: 12,
    borderRadius: 6,
    padding: 10,
  },
  centerBox: {
    paddingVertical: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyCard: {
    margin: 12,
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 28,
    alignItems: "center",
    gap: 6,
  },
  emptyTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  emptySubtitle: {
    fontSize: 12,
    textAlign: "center",
  },
  detailEmptyCard: {
    borderRadius: 8,
    padding: 28,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  modalBody: {
    gap: 10,
  },
  modalSummaryList: {
    gap: 6,
  },
  modalSummaryRow: {
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    gap: 2,
  },
  modalNoteInput: {
    minHeight: 84,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 9,
    fontSize: 12,
    textAlignVertical: "top",
  },
  modalActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 4,
  },
  modalCancelBtn: {
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  modalConfirmBtn: {
    borderRadius: 6,
    paddingHorizontal: 13,
    paddingVertical: 7,
  },
});
