import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  sortPendingEvolutionItems,
  type BotEvolutionPendingItem,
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
