import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

export type WorkspaceHistoryAvailability = (key: string) => boolean;

export interface WorkspaceHistorySnapshot {
  readonly entries: readonly string[];
  readonly index: number;
  readonly current: string | null;
}

export interface WorkspaceHistory {
  visit(key: string): void;
  back(isAvailable?: WorkspaceHistoryAvailability): string | null;
  forward(isAvailable?: WorkspaceHistoryAvailability): string | null;
  canGoBack(isAvailable?: WorkspaceHistoryAvailability): boolean;
  canGoForward(isAvailable?: WorkspaceHistoryAvailability): boolean;
  peekBack(isAvailable?: WorkspaceHistoryAvailability): string | null;
  peekForward(isAvailable?: WorkspaceHistoryAvailability): string | null;
  getSnapshot(): WorkspaceHistorySnapshot;
  subscribe(listener: () => void): () => void;
  clear(): void;
}

export function createWorkspaceHistory(maxEntries = 50): WorkspaceHistory {
  const capacity = Math.max(1, Math.trunc(maxEntries));
  let entries: string[] = [];
  let index = -1;
  const listeners = new Set<() => void>();

  let snapshot: WorkspaceHistorySnapshot = Object.freeze({
    entries: Object.freeze([]),
    index: -1,
    current: null,
  });

  const commit = (nextEntries: string[], nextIndex: number) => {
    entries = nextEntries;
    index = nextIndex;
    snapshot = Object.freeze({
      entries: Object.freeze([...entries]),
      index,
      current: index >= 0 && index < entries.length ? entries[index] : null,
    });
    for (const listener of listeners) {
      listener();
    }
  };

  const findBackIndex = (isAvailable?: WorkspaceHistoryAvailability): number => {
    for (let i = index - 1; i >= 0; i -= 1) {
      const candidate = entries[i];
      if (!isAvailable || isAvailable(candidate)) {
        return i;
      }
    }
    return -1;
  };

  const findForwardIndex = (isAvailable?: WorkspaceHistoryAvailability): number => {
    for (let i = index + 1; i < entries.length; i += 1) {
      const candidate = entries[i];
      if (!isAvailable || isAvailable(candidate)) {
        return i;
      }
    }
    return -1;
  };

  return {
    visit(key: string) {
      if (typeof key !== "string" || key.length === 0) {
        return;
      }
      if (index >= 0 && entries[index] === key) {
        return;
      }

      let nextEntries = entries.slice(0, index + 1);
      if (nextEntries.length > 0 && nextEntries[nextEntries.length - 1] === key) {
        commit(nextEntries, nextEntries.length - 1);
        return;
      }

      nextEntries.push(key);
      if (nextEntries.length > capacity) {
        nextEntries = nextEntries.slice(nextEntries.length - capacity);
      }
      commit(nextEntries, nextEntries.length - 1);
    },

    back(isAvailable?: WorkspaceHistoryAvailability): string | null {
      const targetIdx = findBackIndex(isAvailable);
      if (targetIdx < 0) {
        return null;
      }
      commit(entries, targetIdx);
      return entries[targetIdx];
    },

    forward(isAvailable?: WorkspaceHistoryAvailability): string | null {
      const targetIdx = findForwardIndex(isAvailable);
      if (targetIdx < 0) {
        return null;
      }
      commit(entries, targetIdx);
      return entries[targetIdx];
    },

    canGoBack(isAvailable?: WorkspaceHistoryAvailability): boolean {
      return findBackIndex(isAvailable) >= 0;
    },

    canGoForward(isAvailable?: WorkspaceHistoryAvailability): boolean {
      return findForwardIndex(isAvailable) >= 0;
    },

    peekBack(isAvailable?: WorkspaceHistoryAvailability): string | null {
      const targetIdx = findBackIndex(isAvailable);
      return targetIdx >= 0 ? entries[targetIdx] : null;
    },

    peekForward(isAvailable?: WorkspaceHistoryAvailability): string | null {
      const targetIdx = findForwardIndex(isAvailable);
      return targetIdx >= 0 ? entries[targetIdx] : null;
    },

    getSnapshot(): WorkspaceHistorySnapshot {
      return snapshot;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    clear(): void {
      if (entries.length === 0 && index === -1) {
        return;
      }
      commit([], -1);
    },
  };
}

export interface UseWorkspaceHistoryOptions {
  activeWorkspaceKey?: string | null;
  isAvailable?: WorkspaceHistoryAvailability;
  maxEntries?: number;
  history?: WorkspaceHistory;
}

export interface UseWorkspaceHistoryResult {
  readonly history: WorkspaceHistory;
  readonly currentKey: string | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly peekBack: string | null;
  readonly peekForward: string | null;
  visit(key: string): void;
  back(): string | null;
  forward(): string | null;
}

export function useWorkspaceHistory(
  options?: UseWorkspaceHistoryOptions,
): UseWorkspaceHistoryResult {
  const internalRef = useRef<WorkspaceHistory | null>(null);
  if (!internalRef.current) {
    internalRef.current = createWorkspaceHistory(options?.maxEntries ?? 50);
  }
  const history = options?.history ?? internalRef.current;
  const activeWorkspaceKey = options?.activeWorkspaceKey ?? null;
  const isAvailable = options?.isAvailable;

  const snap = useSyncExternalStore(history.subscribe, history.getSnapshot, history.getSnapshot);

  useEffect(() => {
    if (activeWorkspaceKey) {
      history.visit(activeWorkspaceKey);
    }
  }, [history, activeWorkspaceKey]);

  const visit = useCallback(
    (key: string) => {
      history.visit(key);
    },
    [history],
  );

  const back = useCallback(() => {
    return history.back(isAvailable);
  }, [history, isAvailable]);

  const forward = useCallback(() => {
    return history.forward(isAvailable);
  }, [history, isAvailable]);

  return {
    history,
    currentKey: snap.current,
    canGoBack: history.canGoBack(isAvailable),
    canGoForward: history.canGoForward(isAvailable),
    peekBack: history.peekBack(isAvailable),
    peekForward: history.peekForward(isAvailable),
    visit,
    back,
    forward,
  };
}
