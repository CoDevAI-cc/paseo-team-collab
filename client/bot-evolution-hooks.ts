import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  sortPendingEvolutionItems,
  type BotEvolutionConflictState,
  type BotEvolutionHistoryItem,
  type BotEvolutionHistoryStatus,
  type BotEvolutionPendingItem,
  type BotEvolutionRiskTier,
  type BotEvolutionTarget,
} from "../shared/contracts.js";
import { deepJsonEqual } from "../shared/sidebar-model.js";
import {
  subscribeTeamBotsChanged,
  useTeamCollabHosts,
  type TeamCollabHostEntry,
} from "./host-registry.js";

export interface HostEvolutionFetchResult<T> {
  hostId: string;
  value?: T;
  error?: string;
}

export async function fetchAcrossTeamCollabHosts<T>(
  hosts: readonly TeamCollabHostEntry[],
  fetcher: (host: TeamCollabHostEntry, hostId: string) => Promise<T>,
): Promise<Array<HostEvolutionFetchResult<T>>> {
  return Promise.all(
    hosts.map(async (host) => {
      const hostId = host.hostId ?? "";
      try {
        const value = await fetcher(host, hostId);
        return { hostId, value };
      } catch (err) {
        return {
          hostId,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
}

export interface HostBotEvolutionPendingItem extends BotEvolutionPendingItem {
  hostId: string;
}

export type EvolutionTargetFilter = "all" | BotEvolutionTarget;
export type EvolutionRiskFilter = "all" | BotEvolutionRiskTier;
export type EvolutionConflictFilter = "all" | BotEvolutionConflictState;

export interface EvolutionPendingFilterCriteria {
  hostId?: string | null;
  botId?: string | null;
  target?: EvolutionTargetFilter;
  risk?: EvolutionRiskFilter;
  conflict?: EvolutionConflictFilter;
  searchQuery?: string;
}

export function makeEvolutionItemKey(hostId: string, proposalId: string): string {
  return `${hostId}:${proposalId}`;
}

export function resolvePendingConflictState(
  item: Pick<BotEvolutionPendingItem, "conflictState">,
): BotEvolutionConflictState {
  return item.conflictState ?? "clean";
}

export function filterEvolutionPendingItems(
  items: readonly HostBotEvolutionPendingItem[],
  criteria: EvolutionPendingFilterCriteria,
): HostBotEvolutionPendingItem[] {
  const hostFilter = criteria.hostId?.trim() || null;
  const botFilter = criteria.botId?.trim() || null;
  const targetFilter = criteria.target ?? "all";
  const riskFilter = criteria.risk ?? "all";
  const conflictFilter = criteria.conflict ?? "all";
  const needle = criteria.searchQuery?.trim().toLowerCase() ?? "";

  return items.filter((item) => {
    if (hostFilter && item.hostId !== hostFilter) return false;
    if (botFilter && item.botId !== botFilter) return false;
    if (targetFilter !== "all" && item.target !== targetFilter) return false;
    if (riskFilter !== "all" && item.riskTier !== riskFilter) return false;
    if (conflictFilter !== "all" && resolvePendingConflictState(item) !== conflictFilter) {
      return false;
    }
    if (needle) {
      const hay = [
        item.title,
        item.rationale,
        item.botName,
        item.botId,
        item.relPath,
        item.hostId,
        item.proposedMarkdown,
      ]
        .join("\n")
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

export interface HostGroupedEvolutionItems {
  hostId: string;
  items: HostBotEvolutionPendingItem[];
}

export function groupEvolutionItemsByHost(
  items: readonly HostBotEvolutionPendingItem[],
): HostGroupedEvolutionItems[] {
  const byHost = new Map<string, HostBotEvolutionPendingItem[]>();
  items.forEach((item) => {
    const existing = byHost.get(item.hostId);
    if (existing) {
      existing.push(item);
    } else {
      byHost.set(item.hostId, [item]);
    }
  });
  return Array.from(byHost.entries()).map(([hostId, groupItems]) => ({
    hostId,
    items: groupItems,
  }));
}

export interface EvolutionSelectionSummary {
  totalCount: number;
  botCount: number;
  hostCount: number;
  allEditable: boolean;
  conflictedItems: HostBotEvolutionPendingItem[];
  nonKnowledgeItems: HostBotEvolutionPendingItem[];
  lowRiskItems: HostBotEvolutionPendingItem[];
}

export function summarizeSelectedEvolutions(
  items: readonly HostBotEvolutionPendingItem[],
): EvolutionSelectionSummary {
  const botKeys = new Set<string>();
  const hostIds = new Set<string>();
  const conflictedItems: HostBotEvolutionPendingItem[] = [];
  const nonKnowledgeItems: HostBotEvolutionPendingItem[] = [];
  const lowRiskItems: HostBotEvolutionPendingItem[] = [];
  let allEditable = true;

  items.forEach((item) => {
    botKeys.add(`${item.hostId}:${item.botId}`);
    hostIds.add(item.hostId);
    if (!item.canEdit) {
      allEditable = false;
    }
    if (resolvePendingConflictState(item) === "conflicted") {
      conflictedItems.push(item);
    }
    if (item.target !== "knowledge") {
      nonKnowledgeItems.push(item);
    } else {
      lowRiskItems.push(item);
    }
  });

  return {
    totalCount: items.length,
    botCount: botKeys.size,
    hostCount: hostIds.size,
    allEditable,
    conflictedItems,
    nonKnowledgeItems,
    lowRiskItems,
  };
}

export interface UseCrossHostPendingEvolutionsOptions {
  actorMemberId?: string | null;
  target?: BotEvolutionTarget;
  enabled?: boolean;
}

export interface UseCrossHostPendingEvolutionsResult {
  items: HostBotEvolutionPendingItem[];
  loading: boolean;
  error: string | null;
  hostCount: number;
  reload: () => Promise<void>;
}

export function useCrossHostPendingEvolutions({
  actorMemberId = null,
  target,
  enabled = true,
}: UseCrossHostPendingEvolutionsOptions = {}): UseCrossHostPendingEvolutionsResult {
  const hosts = useTeamCollabHosts();
  const [items, setItems] = useState<HostBotEvolutionPendingItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const capableHosts = useMemo(
    () => hosts.filter((h) => h.hostId && typeof h.listPendingBotEvolutions === "function"),
    [hosts],
  );
  const capableHostsRef = useRef(capableHosts);
  capableHostsRef.current = capableHosts;
  const capableHostIdsKey = capableHosts.map((h) => h.hostId ?? "").join(",");

  const reload = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    const currentHosts = capableHostsRef.current;
    if (currentHosts.length === 0) {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        setItems((prev) => (prev.length === 0 ? prev : []));
        setError(null);
        setLoading(false);
      }
      return;
    }

    setLoading(true);
    try {
      const results = await fetchAcrossTeamCollabHosts(currentHosts, async (host, hostId) => {
        const res = await host.listPendingBotEvolutions!({
          actorMemberId: actorMemberId ?? undefined,
          ...(target ? { target } : {}),
        });
        const resolvedHostId = res.hostId || hostId;
        return (res.items ?? []).map((item) => ({
          ...item,
          hostId: resolvedHostId,
        }));
      });

      if (!mountedRef.current || seq !== fetchSeqRef.current) {
        return;
      }

      const merged = sortPendingEvolutionItems(results.flatMap((entry) => entry.value ?? []));
      const errors = results
        .filter((entry) => typeof entry.error === "string" && entry.error.length > 0)
        .map((entry) => `${entry.hostId}: ${entry.error}`);

      setItems((prev) => (deepJsonEqual(prev, merged) ? prev : merged));
      setError(errors.length > 0 ? errors.join(" · ") : null);
    } finally {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [actorMemberId, target]);

  useEffect(() => {
    if (!enabled) return;
    void reload();
  }, [enabled, capableHostIdsKey, reload]);

  useEffect(() => {
    if (!enabled) return;
    return subscribeTeamBotsChanged(() => {
      void reload();
    });
  }, [enabled, reload]);

  return {
    items,
    loading,
    error,
    hostCount: capableHosts.length,
    reload,
  };
}

export type EvolutionCenterMode = "pending" | "history";
export type EvolutionHistoryStatusFilter = "all" | BotEvolutionHistoryStatus;
export type EvolutionHistoryTimeRangeFilter = "all" | "24h" | "7d" | "30d" | "custom";

export interface HostBotEvolutionHistoryItem extends BotEvolutionHistoryItem {
  hostId: string;
}

export interface EvolutionHistoryFilterCriteria {
  hostId?: string | null;
  botId?: string | null;
  status?: EvolutionHistoryStatusFilter;
  target?: EvolutionTargetFilter;
  risk?: EvolutionRiskFilter;
  timeRange?: EvolutionHistoryTimeRangeFilter;
  customFrom?: string;
  customTo?: string;
  searchQuery?: string;
  nowMs?: number;
}

function normalizeCustomDateBoundary(
  raw: string | undefined,
  boundary: "start" | "end",
): string | undefined {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return boundary === "start" ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

export function resolveHistoryTimeRangeWindow(
  timeRange: EvolutionHistoryTimeRangeFilter,
  customFrom?: string,
  customTo?: string,
  nowMs?: number,
): { from?: string; to?: string } {
  const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  switch (timeRange) {
    case "all":
      return {};
    case "24h":
      return { from: new Date(now - 24 * 3600 * 1000).toISOString() };
    case "7d":
      return { from: new Date(now - 7 * 24 * 3600 * 1000).toISOString() };
    case "30d":
      return { from: new Date(now - 30 * 24 * 3600 * 1000).toISOString() };
    case "custom": {
      const from = normalizeCustomDateBoundary(customFrom, "start");
      const to = normalizeCustomDateBoundary(customTo, "end");
      return {
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      };
    }
    default: {
      const _exhaustive: never = timeRange;
      return _exhaustive;
    }
  }
}

export function sortHistoryEvolutionItems<
  T extends Pick<
    BotEvolutionHistoryItem,
    "rolledBackAt" | "decidedAt" | "createdAt" | "proposalId"
  >,
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const aPrimary = a.rolledBackAt ?? a.decidedAt ?? a.createdAt;
    const bPrimary = b.rolledBackAt ?? b.decidedAt ?? b.createdAt;
    const primaryDiff = bPrimary.localeCompare(aPrimary);
    if (primaryDiff !== 0) return primaryDiff;
    const createdDiff = b.createdAt.localeCompare(a.createdAt);
    if (createdDiff !== 0) return createdDiff;
    return a.proposalId.localeCompare(b.proposalId);
  });
}

export function filterEvolutionHistoryItems(
  items: readonly HostBotEvolutionHistoryItem[],
  criteria: EvolutionHistoryFilterCriteria,
): HostBotEvolutionHistoryItem[] {
  const hostFilter = criteria.hostId?.trim() || null;
  const botFilter = criteria.botId?.trim() || null;
  const statusFilter = criteria.status ?? "all";
  const targetFilter = criteria.target ?? "all";
  const riskFilter = criteria.risk ?? "all";
  const timeRange = criteria.timeRange ?? "all";
  const window = resolveHistoryTimeRangeWindow(
    timeRange,
    criteria.customFrom,
    criteria.customTo,
    criteria.nowMs,
  );
  const needle = criteria.searchQuery?.trim().toLowerCase() ?? "";

  return items.filter((item) => {
    if (hostFilter && item.hostId !== hostFilter) return false;
    if (botFilter && item.botId !== botFilter) return false;
    if (statusFilter !== "all" && item.status !== statusFilter) return false;
    if (targetFilter !== "all" && item.target !== targetFilter) return false;
    if (riskFilter !== "all" && item.riskTier !== riskFilter) return false;

    const anchorIso = item.decidedAt ?? item.createdAt;
    if (window.from && anchorIso < window.from) return false;
    if (window.to && anchorIso > window.to) return false;

    if (needle) {
      const hay = [
        item.title,
        item.rationale,
        item.botName,
        item.botId,
        item.relPath,
        item.hostId,
        item.proposedMarkdown,
        item.decisionNote ?? "",
        item.decidedByMemberId ?? "",
        item.rolledBackByMemberId ?? "",
        item.status,
      ]
        .join("\n")
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

export interface UseCrossHostEvolutionHistoryOptions {
  actorMemberId?: string | null;
  botId?: string | null;
  status?: EvolutionHistoryStatusFilter;
  target?: EvolutionTargetFilter;
  risk?: EvolutionRiskFilter;
  from?: string;
  to?: string;
  limit?: number;
  enabled?: boolean;
}

export interface UseCrossHostEvolutionHistoryResult {
  items: HostBotEvolutionHistoryItem[];
  loading: boolean;
  error: string | null;
  hostCount: number;
  reload: () => Promise<void>;
}

export function useCrossHostEvolutionHistory({
  actorMemberId = null,
  botId = null,
  status = "all",
  target = "all",
  risk = "all",
  from,
  to,
  limit = 200,
  enabled = true,
}: UseCrossHostEvolutionHistoryOptions = {}): UseCrossHostEvolutionHistoryResult {
  const hosts = useTeamCollabHosts();
  const [items, setItems] = useState<HostBotEvolutionHistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const capableHosts = useMemo(
    () => hosts.filter((h) => h.hostId && typeof h.listBotEvolutionHistory === "function"),
    [hosts],
  );
  const capableHostsRef = useRef(capableHosts);
  capableHostsRef.current = capableHosts;
  const capableHostIdsKey = capableHosts.map((h) => h.hostId ?? "").join(",");

  const reload = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    const currentHosts = capableHostsRef.current;
    if (currentHosts.length === 0) {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        setItems((prev) => (prev.length === 0 ? prev : []));
        setError(null);
        setLoading(false);
      }
      return;
    }

    setLoading(true);
    try {
      const results = await fetchAcrossTeamCollabHosts(currentHosts, async (host, hostId) => {
        const res = await host.listBotEvolutionHistory!({
          actorMemberId: actorMemberId ?? undefined,
          ...(botId ? { botId } : {}),
          ...(status !== "all" ? { status } : {}),
          ...(target !== "all" ? { target } : {}),
          ...(risk !== "all" ? { risk } : {}),
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
          limit,
        });
        const resolvedHostId = res.hostId || hostId;
        return (res.items ?? []).map((item) => ({
          ...item,
          hostId: resolvedHostId,
        }));
      });

      if (!mountedRef.current || seq !== fetchSeqRef.current) {
        return;
      }

      const merged = sortHistoryEvolutionItems(results.flatMap((entry) => entry.value ?? []));
      const errors = results
        .filter((entry) => typeof entry.error === "string" && entry.error.length > 0)
        .map((entry) => `${entry.hostId}: ${entry.error}`);

      setItems((prev) => (deepJsonEqual(prev, merged) ? prev : merged));
      setError(errors.length > 0 ? errors.join(" · ") : null);
    } finally {
      if (mountedRef.current && seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [actorMemberId, botId, from, limit, risk, status, target, to]);

  useEffect(() => {
    if (!enabled) return;
    void reload();
  }, [enabled, capableHostIdsKey, reload]);

  useEffect(() => {
    if (!enabled) return;
    return subscribeTeamBotsChanged(() => {
      void reload();
    });
  }, [enabled, reload]);

  return {
    items,
    loading,
    error,
    hostCount: capableHosts.length,
    reload,
  };
}
