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
  BotEvolutionTargetSchema,
  type BotEvolutionConflictDetail,
  type BotEvolutionTarget,
} from "../shared/contracts.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import {
  BotEvolutionDetailPane,
  resolveEvolutionRiskColor,
  type EvolutionDetailViewMode,
} from "./bot-evolution-detail-pane.js";
import {
  filterEvolutionPendingItems,
  groupEvolutionItemsByHost,
  makeEvolutionItemKey,
  resolvePendingConflictState,
  summarizeSelectedEvolutions,
  useCrossHostPendingEvolutions,
  type EvolutionConflictFilter,
  type EvolutionRiskFilter,
  type EvolutionTargetFilter,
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

export function BotLearningTab({ theme, layout, params }: PluginScreenProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const dangerFg = pickReadableForeground(theme.colors.statusDanger);
  const toast = useToast();
  const [defaultMemberId] = useDefaultMemberId();

  const webNoOutlineStyle: ViewStyle | undefined =
    Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;

  const paramActorMemberId = parseTrimmedString(params.actorMemberId);
  const paramHostId = parseTrimmedString(params.hostId);
  const paramBotId = parseTrimmedString(params.botId);
  const paramProposalId = parseTrimmedString(params.proposalId);
  const paramTarget = parseInitialTargetFilter(params.target);
  const effectiveActorMemberId = defaultMemberId ?? paramActorMemberId;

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

  const [containerWidth, setContainerWidth] = useState<number>(() => {
    const rawW = (layout as { width?: number }).width;
    if (typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0) {
      return Math.round(rawW);
    }
    return layout.compact ? 390 : 1200;
  });

  const [activeKey, setActiveKey] = useState<string | null>(() =>
    paramHostId && paramProposalId ? makeEvolutionItemKey(paramHostId, paramProposalId) : null,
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

  const inFlightOpRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const prevParamsSigRef = useRef(
    `${paramHostId ?? ""}|${paramBotId ?? ""}|${params.target ?? ""}|${paramProposalId ?? ""}`,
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
    }) => {
      const nextHost = parseTrimmedString(nav.hostId);
      const nextBot = parseTrimmedString(nav.botId);
      const nextProposal = parseTrimmedString(nav.proposalId);
      setScopeHostId(nextHost);
      setScopeBotId(nextBot);
      setHostFilter(null);
      setBotFilter(null);
      if (nav.target) {
        setTargetFilter(parseInitialTargetFilter(nav.target));
      } else if (!nextProposal) {
        setTargetFilter("all");
      }
      if (nextProposal) {
        setPendingFocusProposalId(nextProposal);
        if (nextHost) {
          setActiveKey(makeEvolutionItemKey(nextHost, nextProposal));
        }
      } else if (nextBot) {
        setActiveKey(null);
        setPendingFocusProposalId(null);
      }
    },
    [],
  );

  useEffect(() => {
    const sig = `${paramHostId ?? ""}|${paramBotId ?? ""}|${params.target ?? ""}|${paramProposalId ?? ""}`;
    if (prevParamsSigRef.current === sig) return;
    prevParamsSigRef.current = sig;
    applyLearningNavigation({
      hostId: paramHostId,
      botId: paramBotId,
      target: typeof params.target === "string" ? (params.target as BotEvolutionTarget) : undefined,
      proposalId: paramProposalId,
    });
  }, [applyLearningNavigation, paramBotId, paramHostId, paramProposalId, params.target]);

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

  const {
    items: rawItems,
    loading,
    error,
    hostCount,
    reload,
  } = useCrossHostPendingEvolutions({
    actorMemberId: effectiveActorMemberId,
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
  }, [activeKey, allItems, filteredItems, layoutMode, pendingFocusProposalId, scopeHostId]);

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

  // Web keyboard shortcuts: j/k navigate, Space toggle select, e edit, a accept, r reject
  useEffect(() => {
    return subscribeEvolutionCenterShortcuts({
      disabled:
        highRiskModalOpen ||
        batchRejectModalOpen ||
        batchSupersedeModalOpen ||
        singleRejectTarget !== null ||
        filteredItems.length === 0,
      onNext: () => {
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
        if (!activeItem || !effectiveActorMemberId || !activeItem.canEdit) return;
        toggleSelectKey(makeEvolutionItemKey(activeItem.hostId, activeItem.proposalId));
      },
      onEdit: () => {
        if (!activeItem || !effectiveActorMemberId || !activeItem.canEdit) return;
        setViewModeByKey((prev) => ({
          ...prev,
          [makeEvolutionItemKey(activeItem.hostId, activeItem.proposalId)]: "edit",
        }));
      },
      onAccept: () => {
        if (!activeItem || !effectiveActorMemberId || !activeItem.canEdit || busyKey !== null) {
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
        if (!activeItem || !effectiveActorMemberId || !activeItem.canEdit || busyKey !== null) {
          return;
        }
        setSingleRejectTarget(activeItem);
        setSingleRejectNote("");
      },
    });
  }, [
    activeItem,
    batchRejectModalOpen,
    batchSupersedeModalOpen,
    busyKey,
    draftByKey,
    effectiveActorMemberId,
    filteredItems,
    handleOpenItemDetail,
    handleResolveSingle,
    highRiskModalOpen,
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

  const showHostTag = hostCount > 1 || distinctHosts.length > 1;
  const scopedBotName = useMemo(() => {
    if (!scopeBotId) return null;
    const matched = allItems.find(
      (item) => item.botId === scopeBotId && (!scopeHostId || item.hostId === scopeHostId),
    );
    return matched?.botName ?? scopeBotId;
  }, [allItems, scopeBotId, scopeHostId]);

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
    </>
  );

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
          <Icon name="Sparkles" size={16} color={theme.colors.accent} />
          <Text numberOfLines={1} style={[styles.title, { color: theme.colors.foreground }]}>
            {t("bots.learningTabTitle")}
          </Text>
          <View
            testID="bot-learning-pending-badge"
            style={[
              styles.countBadge,
              {
                backgroundColor:
                  scopedItems.length > 0 ? theme.colors.statusDanger : theme.colors.surface0,
              },
            ]}
          >
            <Text
              style={{
                color: scopedItems.length > 0 ? dangerFg : theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: "600",
              }}
            >
              {String(scopedItems.length)}
            </Text>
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
                }}
                style={[
                  styles.scopeAllBtn,
                  webNoOutlineStyle,
                  { backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                  {t("bots.learningViewAllBotsAction", { count: allItems.length })}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        <Pressable
          testID="bot-learning-refresh"
          accessibilityRole="button"
          accessibilityLabel={t("bots.learningRefreshAction")}
          disabled={loading}
          onPress={() => {
            if (loading) return;
            void reload();
          }}
          style={[
            styles.refreshBtn,
            webNoOutlineStyle,
            {
              backgroundColor: theme.colors.surface0,
              opacity: loading ? 0.55 : 1,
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
      {layoutMode === "split" ? (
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
      ) : (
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
      )}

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
  },
  titleRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 15,
    fontWeight: "600",
  },
  countBadge: {
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 1,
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
