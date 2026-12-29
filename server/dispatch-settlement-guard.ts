export type DispatchCloseReason = "close" | "archive" | "sweep_missing" | "sweep_closed";

export const DEFAULT_TURN_AFTER_WAIT_TIMEOUT_MS = 3_000;
export const DISPATCH_CLOSE_PROBE_TIMEOUT_MS = 2_000;
export const SWEEP_CLOSED_GRACE_MS = 15_000;
export const MAX_PAUSED_DISPATCH_IDS = 1_024;

export interface DispatchSettlementGuard {
  /** Serialize turn.after and close/archive settlement per agentId to eliminate TOCTOU races. */
  withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
  /** Track an in-flight agent.turn.after execution for agentId (supports concurrent re-entry). */
  trackTurnAfter<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
  /** Wait up to timeoutMs for all currently in-flight turn.after promises for agentId to settle. */
  waitForInFlightTurnAfter(agentId: string, timeoutMs?: number): Promise<void>;
  /** Track dispatches currently paused on asks_user so idle close / sweep_closed do not terminate them. */
  markDispatchPaused(dispatchId: string): void;
  clearDispatchPaused(dispatchId: string): void;
  isDispatchPaused(dispatchId: string): boolean;
  /** Clear tracked paused dispatch IDs (e.g., during runtime dispose). */
  clear(): void;
}

export async function withSettlementTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    promise.catch(() => {});
    return null;
  }
  const boundedMs = Math.max(1, Math.trunc(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          resolve(null);
        }, boundedMs);
        const maybeTimer = timer as unknown as { unref?: () => void };
        if (typeof maybeTimer?.unref === "function") {
          maybeTimer.unref();
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createDispatchSettlementGuard(options?: {
  maxPausedDispatchIds?: number;
}): DispatchSettlementGuard {
  const maxPausedDispatchIds =
    typeof options?.maxPausedDispatchIds === "number" &&
    Number.isFinite(options.maxPausedDispatchIds)
      ? Math.max(1, Math.trunc(options.maxPausedDispatchIds))
      : MAX_PAUSED_DISPATCH_IDS;
  const agentLocks = new Map<string, Promise<void>>();
  const inFlightTurnAfterByAgent = new Map<string, Set<Promise<void>>>();
  const pausedDispatchIds = new Set<string>();

  return {
    async withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
      const key = agentId.trim();
      if (!key) {
        return fn();
      }
      const prev = agentLocks.get(key) ?? Promise.resolve();
      const result = prev.then(fn, fn);
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      agentLocks.set(key, tail);
      try {
        return await result;
      } finally {
        if (agentLocks.get(key) === tail) {
          agentLocks.delete(key);
        }
      }
    },

    async trackTurnAfter<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
      const key = agentId.trim();
      if (!key) {
        return fn();
      }
      let active = inFlightTurnAfterByAgent.get(key);
      if (!active) {
        active = new Set();
        inFlightTurnAfterByAgent.set(key, active);
      }
      let resolveToken!: () => void;
      const token = new Promise<void>((resolve) => {
        resolveToken = resolve;
      });
      active.add(token);
      try {
        return await fn();
      } finally {
        active.delete(token);
        if (active.size === 0 && inFlightTurnAfterByAgent.get(key) === active) {
          inFlightTurnAfterByAgent.delete(key);
        }
        resolveToken();
      }
    },

    async waitForInFlightTurnAfter(
      agentId: string,
      timeoutMs: number = DEFAULT_TURN_AFTER_WAIT_TIMEOUT_MS,
    ): Promise<void> {
      const key = agentId.trim();
      if (!key) {
        return;
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return;
      }
      const boundedMs = Math.max(0, Math.trunc(timeoutMs));
      const deadline = Date.now() + boundedMs;
      while (true) {
        const active = inFlightTurnAfterByAgent.get(key);
        if (!active || active.size === 0) {
          return;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return;
        }
        const snapshot = Array.from(active);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remainingMs);
          const maybeTimer = timer as unknown as { unref?: () => void };
          if (typeof maybeTimer?.unref === "function") {
            maybeTimer.unref();
          }
        });
        try {
          await Promise.race([Promise.allSettled(snapshot).then(() => undefined), timeoutPromise]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
      }
    },

    markDispatchPaused(dispatchId: string): void {
      const key = dispatchId.trim();
      if (!key) {
        return;
      }
      if (!pausedDispatchIds.has(key) && pausedDispatchIds.size >= maxPausedDispatchIds) {
        const oldest = pausedDispatchIds.values().next().value;
        if (oldest !== undefined) {
          pausedDispatchIds.delete(oldest);
        }
      }
      pausedDispatchIds.add(key);
    },

    clearDispatchPaused(dispatchId: string): void {
      const key = dispatchId.trim();
      if (key) {
        pausedDispatchIds.delete(key);
      }
    },

    isDispatchPaused(dispatchId: string): boolean {
      const key = dispatchId.trim();
      return key ? pausedDispatchIds.has(key) : false;
    },

    clear(): void {
      pausedDispatchIds.clear();
    },
  };
}
