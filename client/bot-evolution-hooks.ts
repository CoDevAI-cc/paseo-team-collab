import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  sortPendingEvolutionItems,
  type BotEvolutionConflictState,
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
