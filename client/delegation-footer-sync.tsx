import React, { useSyncExternalStore } from "react";
import type { PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import {
  DelegationFooterStateSnapshotSchema,
  isDelegationSupersededByFooterState,
  normalizeDelegationFooterCutoffAtMs,
} from "../shared/delegation-card-model.js";
import {
  BotDelegationTimelineCard,
  type BotDelegationTimelineCardProps,
} from "./bot-delegation-timeline-card.js";

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();
const DEFAULT_FOOTER_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_FOOTER_RECONNECT_DELAY_MS = 400;

export interface ClientDelegationFooterState {
  readonly revision: number;
  readonly footerCutoffAtMs: number | null;
  readonly footerDelegationIds: ReadonlySet<string>;
  readonly footerCallIds: ReadonlySet<string>;
}

const INITIAL_CLIENT_FOOTER_STATE: ClientDelegationFooterState = {
  revision: -1,
  footerCutoffAtMs: null,
  footerDelegationIds: EMPTY_STRING_SET,
  footerCallIds: EMPTY_STRING_SET,
};

function setsMatch(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  let allPresent = true;
  a.forEach((item) => {
    if (!b.has(item)) {
      allPresent = false;
    }
  });
  return allPresent;
}

function hasFooterStateFields(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  return (
    "revision" in rec ||
    "footerCutoffAtMs" in rec ||
    "footerDelegationIds" in rec ||
    "footerCallIds" in rec
  );
}

export interface CreateDelegationFooterStateControllerOptions {
  fetchFooterState?: () => Promise<unknown>;
  subscribeFooterEvents?: (
    onEvent: (event: unknown) => void,
    options: { signal: AbortSignal; onClosed: () => void },
  ) => PluginSubscriptionHandle | null | undefined;
  onStateChanged?: (next: ClientDelegationFooterState) => void;
  onHostId?: (hostId: string) => void;
  rpcTimeoutMs?: number;
  reconnectRefetchDelayMs?: number;
}

export interface DelegationFooterStateController {
  getState: () => ClientDelegationFooterState;
  getFooterCutoffAtMs: () => number | null;
  subscribe: (listener: () => void) => () => void;
  refresh: () => Promise<void>;
  applySnapshot: (raw: unknown) => boolean;
  dispose: () => void;
}

export function createDelegationFooterStateController(
  options: CreateDelegationFooterStateControllerOptions,
): DelegationFooterStateController {
  const rpcTimeoutMs = Math.max(100, options.rpcTimeoutMs ?? DEFAULT_FOOTER_RPC_TIMEOUT_MS);
  const reconnectDelayMs = Math.max(
    20,
    options.reconnectRefetchDelayMs ?? DEFAULT_FOOTER_RECONNECT_DELAY_MS,
  );

  let disposed = false;
  let state: ClientDelegationFooterState = INITIAL_CLIENT_FOOTER_STATE;
  let fetchSeq = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let subscriptionHandle: PluginSubscriptionHandle | null = null;
  const activeRpcTimers = new Set<ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();
  const abortController = new AbortController();

  const applySnapshot = (raw: unknown): boolean => {
    if (disposed || !hasFooterStateFields(raw)) {
      return false;
    }
    const parsed = DelegationFooterStateSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      return false;
    }
    if (parsed.data.hostId && parsed.data.hostId !== "local") {
      options.onHostId?.(parsed.data.hostId);
    }
    if (parsed.data.revision < state.revision) {
      return false;
    }

    const nextCutoff = normalizeDelegationFooterCutoffAtMs(parsed.data.footerCutoffAtMs);
    const nextDelegationSet = new Set<string>();
    parsed.data.footerDelegationIds.forEach((rawId) => {
      const clean = rawId.trim();
      if (clean) {
        nextDelegationSet.add(clean);
      }
    });
    const nextCallSet = new Set<string>();
    parsed.data.footerCallIds.forEach((rawId) => {
      const clean = rawId.trim();
      if (clean && clean !== "unknown-call") {
        nextCallSet.add(clean);
      }
    });

    const delegationChanged = !setsMatch(nextDelegationSet, state.footerDelegationIds);
    const callChanged = !setsMatch(nextCallSet, state.footerCallIds);
    const cutoffChanged = nextCutoff !== state.footerCutoffAtMs;
    const contentChanged = delegationChanged || callChanged || cutoffChanged;

    let nextDelegationRef: ReadonlySet<string> = state.footerDelegationIds;
    if (nextDelegationSet.size === 0) {
      nextDelegationRef = EMPTY_STRING_SET;
    } else if (delegationChanged) {
      nextDelegationRef = nextDelegationSet;
    }

    let nextCallRef: ReadonlySet<string> = state.footerCallIds;
    if (nextCallSet.size === 0) {
      nextCallRef = EMPTY_STRING_SET;
    } else if (callChanged) {
      nextCallRef = nextCallSet;
    }

    state = {
      revision: parsed.data.revision,
      footerCutoffAtMs: nextCutoff,
      footerDelegationIds: nextDelegationRef,
      footerCallIds: nextCallRef,
    };

    if (contentChanged && !disposed) {
      options.onStateChanged?.(state);
      listeners.forEach((listener) => {
        try {
          listener();
        } catch {
          // Ignore subscriber error
        }
      });
    }
    return contentChanged;
  };

  const refresh = async (): Promise<void> => {
    if (disposed || typeof options.fetchFooterState !== "function") {
      return;
    }
    const seq = ++fetchSeq;
    const baselineRevision = state.revision;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const result = await Promise.race([
        options.fetchFooterState(),
        new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            reject(new Error("Delegation footer state RPC timed out"));
          }, rpcTimeoutMs);
          activeRpcTimers.add(timeoutTimer);
        }),
      ]);
      if (disposed || (seq < fetchSeq && state.revision > baselineRevision)) {
        return;
      }
      applySnapshot(result);
    } catch {
      // Ignore transient RPC failure or timeout; subscription push or reconnect retries recover
    } finally {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        activeRpcTimers.delete(timeoutTimer);
      }
    }
  };

  const scheduleReconnectRefresh = () => {
    if (disposed || reconnectTimer !== null || typeof options.fetchFooterState !== "function") {
      return;
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!disposed) {
        void refresh();
      }
    }, reconnectDelayMs);
  };

  if (typeof options.subscribeFooterEvents === "function") {
    try {
      subscriptionHandle =
        options.subscribeFooterEvents(
          (event) => {
            if (!disposed) {
              applySnapshot(event);
            }
          },
          {
            signal: abortController.signal,
            onClosed: () => {
              scheduleReconnectRefresh();
            },
          },
        ) ?? null;
      void subscriptionHandle?.ready?.catch(() => {
        scheduleReconnectRefresh();
      });
    } catch {
      subscriptionHandle = null;
    }
  }

  void refresh();

  const subscribe = (listener: () => void): (() => void) => {
    if (disposed) {
      return () => {};
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    abortController.abort();
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    activeRpcTimers.forEach((timer) => {
      clearTimeout(timer);
    });
    activeRpcTimers.clear();
    if (subscriptionHandle) {
      try {
        subscriptionHandle();
      } catch {
        // Ignore unsubscribe error on closed stream
      }
      subscriptionHandle = null;
    }
    listeners.clear();
  };

  return {
    getState: () => state,
    getFooterCutoffAtMs: () => state.footerCutoffAtMs,
    subscribe,
    refresh,
    applySnapshot,
    dispose,
  };
}

export type GuardedBotDelegationTimelineCardProps = BotDelegationTimelineCardProps & {
  footerController: DelegationFooterStateController;
};

export function GuardedBotDelegationTimelineCard(props: GuardedBotDelegationTimelineCardProps) {
  const { footerController, ...cardProps } = props;
  const footerState = useSyncExternalStore(
    footerController.subscribe,
    footerController.getState,
    footerController.getState,
  );

  if (
    !cardProps.item.data.isFooterCard &&
    isDelegationSupersededByFooterState({
      delegationId: cardProps.item.data.delegationId,
      callId: cardProps.item.data.callId,
      footerDelegationIds: footerState.footerDelegationIds,
      footerCallIds: footerState.footerCallIds,
    })
  ) {
    return null;
  }

  return <BotDelegationTimelineCard {...cardProps} />;
}
