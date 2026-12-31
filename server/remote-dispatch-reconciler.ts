import type { PluginHookContext } from "@getpaseo/plugin/server";
import { extractAgentPauseSignals, isAttentionReasonAwaitingUser } from "../shared/bots.js";
import {
  REMOTE_AGENT_CLOSED_PREFIX,
  REMOTE_STATE_UNKNOWN_PREFIX,
} from "../shared/remote-dispatch-guard.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import type { BotDispatchRecord, BotMemoryStore } from "./bot-memory.js";
import { withSettlementTimeout } from "./dispatch-settlement-guard.js";
import type { UsageLedger } from "./usage-ledger.js";

type PaseoApi = PluginHookContext["paseo"];

export const REMOTE_RECONCILE_DEFAULT_INTERVAL_MS = 10_000;
export const REMOTE_VERIFY_TIMEOUT_MS = 15 * 60_000;
export const REMOTE_MAX_CONSECUTIVE_FAILURES = 12;
export const REMOTE_PROBE_TIMEOUT_MS = 5_000;

const BACKOFF_SCHEDULE_MS = [10_000, 20_000, 40_000, 60_000] as const;

export type RemoteTimelineEvaluation =
  | {
      kind: "completed";
      turnId: string | null;
      resultSummary: string | null;
      prUrl: string | null;
      changedFiles: readonly string[];
      latestTimestampMs: number | null;
    }
  | { kind: "failed"; errorMessage: string }
  | { kind: "asks_user" }
  | { kind: "none" };

export interface RemoteDispatchReconcilerDeps {
  memoryStore: BotMemoryStore;
  usageLedger?: UsageLedger;
  getPaseo: () => PaseoApi | null | undefined;
  evaluateTimelineForDispatch: (
    dispatch: BotDispatchRecord,
    timelinePage: unknown,
    lastActivityAt: string | null,
  ) => RemoteTimelineEvaluation;
  isWithinClosedGrace: (
    dispatch: BotDispatchRecord,
    lastActivityAt: string | null,
    nowMs: number,
  ) => boolean;
  markDispatchPaused: (dispatchId: string) => void;
  clearDispatchPaused: (dispatchId: string) => void;
  onVerifiedCompleted: (params: {
    dispatch: BotDispatchRecord;
    turnId: string | null;
    resultSummary: string | null;
    prUrl: string | null;
    changedFiles: readonly string[];
    nowMs: number;
    paseo: PaseoApi | null | undefined;
  }) => Promise<void>;
  onVerifiedTerminal: (params: {
    dispatch: BotDispatchRecord;
    status: "failed" | "closed";
    resultSummary: string;
    nowMs: number;
    paseo: PaseoApi | null | undefined;
  }) => Promise<void>;
  intervalMs?: number;
  verifyTimeoutMs?: number;
  maxConsecutiveFailures?: number;
  probeTimeoutMs?: number;
}

interface RemoteFailureState {
  consecutiveFailures: number;
  firstFailureAtMs: number;
  nextAttemptAtMs: number;
}

interface RemoteAgentRefLike {
  refresh?: () => Promise<unknown>;
  current?: () => Record<string, unknown> | null | undefined;
  timeline?: {
    refetch?: (opts: { direction: "tail"; limit: number; wholeTurns: boolean }) => Promise<unknown>;
  };
}

interface RemoteDaemonClientLike {
  agents?: {
    ref?: (agentId: string) => RemoteAgentRefLike;
  };
  dispose?: () => Promise<void> | void;
}

function isConfirmedNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /not\s*found|unknown\s+agent|no\s+matching\s+agent|no\s+such|404/i.test(msg);
}

function unwrapAgentSnapshot(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const nested = (raw as { agent?: unknown }).agent;
  if (nested && typeof nested === "object") {
    return nested as Record<string, unknown>;
  }
  return raw as Record<string, unknown>;
}

function extractErrorText(snap: Record<string, unknown>): string | null {
  for (const field of ["errorMessage", "lastError", "error"] as const) {
    const val = snap[field];
    if (typeof val === "string" && val.trim()) {
      return redactSecrets(val.trim()).slice(0, 1500);
    }
    if (
      val &&
      typeof val === "object" &&
      typeof (val as { message?: unknown }).message === "string"
    ) {
      const msg = (val as { message: string }).message.trim();
      if (msg) return redactSecrets(msg).slice(0, 1500);
    }
  }
  return null;
}

export class RemoteDispatchReconciler {
  private readonly deps: RemoteDispatchReconcilerDeps;
  private readonly intervalMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly probeTimeoutMs: number;
  private readonly failuresByDispatch = new Map<string, RemoteFailureState>();
  private readonly hintedDispatchIds = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private disposed = false;

  constructor(deps: RemoteDispatchReconcilerDeps) {
    this.deps = deps;
    this.intervalMs = deps.intervalMs ?? REMOTE_RECONCILE_DEFAULT_INTERVAL_MS;
    this.verifyTimeoutMs = deps.verifyTimeoutMs ?? REMOTE_VERIFY_TIMEOUT_MS;
    this.maxConsecutiveFailures = deps.maxConsecutiveFailures ?? REMOTE_MAX_CONSECUTIVE_FAILURES;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? REMOTE_PROBE_TIMEOUT_MS;
  }

  start(): void {
    if (this.disposed || this.timer) return;
    this.timer = setInterval(() => {
      void this.reconcileOnce().catch(() => {});
    }, this.intervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.failuresByDispatch.clear();
    this.hintedDispatchIds.clear();
  }

  /**
   * Handles a remote subscription/disconnect/conservative `settled` hint.
   * NEVER marks a dispatch terminal directly; only clears backoff and triggers active verification.
   */
  notifyHint(dispatchId: string, paseoOverride?: PaseoApi | null): void {
    if (this.disposed || !dispatchId.trim()) return;
    const cleanId = dispatchId.trim();
    this.hintedDispatchIds.add(cleanId);
    const existing = this.failuresByDispatch.get(cleanId);
    if (existing) {
      existing.nextAttemptAtMs = 0;
    }
    void this.reconcileOnce(paseoOverride).catch(() => {});
  }

  private recordUnknownFailureAudit(dsp: BotDispatchRecord, failures: number): void {
    try {
      this.deps.usageLedger?.recordAuditEvent({
        category: "policy_guard",
        action: "bot.dispatch_agent.remote_verify_unknown",
        riskLevel: "high",
        actorSource: "system",
        actorId: `bot:${dsp.sourceBotId}`,
        actorName: dsp.sourceBotId,
        targetOwnerId: null,
        targetOwnerName: null,
        workspaceId: dsp.workspaceId,
        agentId: dsp.targetAgentId,
        summary: `Remote dispatch '${dsp.dispatchId}' on '${dsp.targetServerId}' settled as failed (${REMOTE_STATE_UNKNOWN_PREFIX}) after ${failures} failed verification attempts`,
        detail: JSON.stringify({
          dispatchId: dsp.dispatchId,
          originServerId: dsp.originServerId,
          targetServerId: dsp.targetServerId,
          targetAgentId: dsp.targetAgentId,
          consecutiveFailures: failures,
        }),
      });
    } catch {
      // Ignore audit persistence failure
    }
  }

  private async handleTransientFailure(
    dsp: BotDispatchRecord,
    nowMs: number,
    paseo: PaseoApi | null | undefined,
  ): Promise<"backoff" | "exhausted"> {
    const prev = this.failuresByDispatch.get(dsp.dispatchId);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const firstFailureAtMs = prev?.firstFailureAtMs ?? nowMs;
    const elapsedMs = Math.max(0, nowMs - firstFailureAtMs);

    if (consecutiveFailures >= this.maxConsecutiveFailures || elapsedMs >= this.verifyTimeoutMs) {
      this.failuresByDispatch.delete(dsp.dispatchId);
      this.deps.clearDispatchPaused(dsp.dispatchId);
      const summary = `${REMOTE_STATE_UNKNOWN_PREFIX} Unable to verify remote agent '${dsp.targetAgentId}' on host '${dsp.targetServerId}' after repeated attempts.`;
      this.recordUnknownFailureAudit(dsp, consecutiveFailures);
      await this.deps.onVerifiedTerminal({
        dispatch: dsp,
        status: "failed",
        resultSummary: summary,
        nowMs,
        paseo,
      });
      return "exhausted";
    }

    const backoffMs =
      BACKOFF_SCHEDULE_MS[Math.min(consecutiveFailures - 1, BACKOFF_SCHEDULE_MS.length - 1)]!;
    this.failuresByDispatch.set(dsp.dispatchId, {
      consecutiveFailures,
      firstFailureAtMs,
      nextAttemptAtMs: nowMs + backoffMs,
    });
    return "backoff";
  }

  private applyScoreLineIfPresent(dsp: BotDispatchRecord, summary: string | null): void {
    if (!summary || !summary.includes("SCORE:")) return;
    try {
      const exactRes = this.deps.memoryStore.applyScoreLineToDispatch(dsp.dispatchId, summary);
      if (exactRes.ok) {
        return;
      }
      if (dsp.taskId && exactRes.errorCode === "dispatch_not_found") {
        this.deps.memoryStore.applyScoreLineToTaskDispatches(dsp.taskId, summary);
      }
    } catch {
      // Ignore SCORE parse/apply errors during settlement
    }
  }

  async reconcileOnce(
    paseoOverride?: PaseoApi | null,
    nowMs: number = Date.now(),
  ): Promise<{
    scanned: number;
    completed: number;
    failed: number;
    closed: number;
    paused: number;
    backoff: number;
    running: number;
  }> {
    const stats = {
      scanned: 0,
      completed: 0,
      failed: 0,
      closed: 0,
      paused: 0,
      backoff: 0,
      running: 0,
    };
    if (this.disposed || this.inFlight) {
      return stats;
    }
    const paseo = paseoOverride ?? this.deps.getPaseo();
    if (!paseo?.hosts?.client) {
      return stats;
    }

    this.inFlight = true;
    try {
      const runningRemote = this.deps.memoryStore.listRunningRemoteDispatches(200);
      if (runningRemote.length === 0) {
        return stats;
      }

      const activeIds = new Set(runningRemote.map((d) => d.dispatchId));
      for (const id of this.failuresByDispatch.keys()) {
        if (!activeIds.has(id)) {
          this.failuresByDispatch.delete(id);
        }
      }

      const byHost = new Map<string, BotDispatchRecord[]>();
      for (const dsp of runningRemote) {
        if (!dsp.targetServerId) continue;
        const isHinted = this.hintedDispatchIds.has(dsp.dispatchId);
        this.hintedDispatchIds.delete(dsp.dispatchId);
        const failureState = this.failuresByDispatch.get(dsp.dispatchId);
        if (!isHinted && failureState && failureState.nextAttemptAtMs > nowMs) {
          continue;
        }
        let bucket = byHost.get(dsp.targetServerId);
        if (!bucket) {
          bucket = [];
          byHost.set(dsp.targetServerId, bucket);
        }
        bucket.push(dsp);
      }

      for (const [targetServerId, hostDispatches] of byHost) {
        if (this.disposed) break;
        stats.scanned += hostDispatches.length;

        let remoteClient: RemoteDaemonClientLike | null = null;
        try {
          const clientResult = await withSettlementTimeout(
            Promise.resolve().then(() => paseo.hosts.client(targetServerId)),
            this.probeTimeoutMs,
          );
          if (!clientResult || typeof clientResult !== "object") {
            for (const dsp of hostDispatches) {
              const res = await this.handleTransientFailure(dsp, nowMs, paseo);
              if (res === "exhausted") stats.failed += 1;
              else stats.backoff += 1;
            }
            continue;
          }
          remoteClient = clientResult as unknown as RemoteDaemonClientLike;

          for (const dsp of hostDispatches) {
            if (this.disposed) break;
            try {
              const ref = remoteClient.agents?.ref?.(dsp.targetAgentId);
              if (!ref || typeof ref.refresh !== "function") {
                const res = await this.handleTransientFailure(dsp, nowMs, paseo);
                if (res === "exhausted") stats.failed += 1;
                else stats.backoff += 1;
                continue;
              }

              let refreshErr: unknown = null;
              let timedOut = false;
              const refreshRaw = await withSettlementTimeout(
                Promise.resolve()
                  .then(() => ref.refresh!())
                  .catch((err) => {
                    refreshErr = err;
                    return null;
                  }),
                this.probeTimeoutMs,
              );
              if (refreshRaw === null && refreshErr === null) {
                timedOut = true;
              }

              if (refreshErr && isConfirmedNotFoundError(refreshErr)) {
                this.failuresByDispatch.delete(dsp.dispatchId);
                this.deps.clearDispatchPaused(dsp.dispatchId);
                await this.deps.onVerifiedTerminal({
                  dispatch: dsp,
                  status: "closed",
                  resultSummary: `${REMOTE_AGENT_CLOSED_PREFIX} Remote agent '${dsp.targetAgentId}' archived or removed on ${targetServerId}.`,
                  nowMs,
                  paseo,
                });
                stats.closed += 1;
                continue;
              }

              if (timedOut || refreshErr) {
                const res = await this.handleTransientFailure(dsp, nowMs, paseo);
                if (res === "exhausted") stats.failed += 1;
                else stats.backoff += 1;
                continue;
              }

              const snap = unwrapAgentSnapshot(refreshRaw);
              const status =
                typeof snap?.status === "string" && snap.status.trim()
                  ? snap.status.trim().toLowerCase()
                  : null;
              const archivedAt =
                typeof snap?.archivedAt === "string" && snap.archivedAt.trim()
                  ? snap.archivedAt.trim()
                  : null;
              const lastActivityAt =
                typeof snap?.lastActivityAt === "string" && snap.lastActivityAt.trim()
                  ? snap.lastActivityAt.trim()
                  : null;
              const hasActiveTurn = snap?.activeTurn != null;

              // Unknown/null status: NEVER call timeline.refetch; treat as transient failure.
              if (!snap || status === null) {
                const res = await this.handleTransientFailure(dsp, nowMs, paseo);
                if (res === "exhausted") stats.failed += 1;
                else stats.backoff += 1;
                continue;
              }

              // Archived remote agent: NEVER call timeline.refetch.
              if (archivedAt) {
                this.failuresByDispatch.delete(dsp.dispatchId);
                this.deps.clearDispatchPaused(dsp.dispatchId);
                await this.deps.onVerifiedTerminal({
                  dispatch: dsp,
                  status: "closed",
                  resultSummary: `${REMOTE_AGENT_CLOSED_PREFIX} Remote agent '${dsp.targetAgentId}' archived or removed on ${targetServerId}.`,
                  nowMs,
                  paseo,
                });
                stats.closed += 1;
                continue;
              }

              // Closed remote agent: NEVER call timeline.refetch; honor closed grace period.
              if (status === "closed") {
                if (this.deps.isWithinClosedGrace(dsp, lastActivityAt, nowMs)) {
                  this.failuresByDispatch.delete(dsp.dispatchId);
                  stats.running += 1;
                  continue;
                }
                this.failuresByDispatch.delete(dsp.dispatchId);
                this.deps.clearDispatchPaused(dsp.dispatchId);
                await this.deps.onVerifiedTerminal({
                  dispatch: dsp,
                  status: "closed",
                  resultSummary: `${REMOTE_AGENT_CLOSED_PREFIX} Remote agent '${dsp.targetAgentId}' closed on ${targetServerId}.`,
                  nowMs,
                  paseo,
                });
                stats.closed += 1;
                continue;
              }

              // Still running or active turn present.
              if (status === "running" || hasActiveTurn) {
                this.failuresByDispatch.delete(dsp.dispatchId);
                stats.running += 1;
                continue;
              }

              // Paused awaiting user / permissions.
              const { attentionReason, pendingPermissions } = extractAgentPauseSignals(snap);
              if (isAttentionReasonAwaitingUser(attentionReason) || pendingPermissions > 0) {
                this.failuresByDispatch.delete(dsp.dispatchId);
                this.deps.markDispatchPaused(dsp.dispatchId);
                stats.paused += 1;
                continue;
              }

              // Explicit error status.
              if (status === "error") {
                this.failuresByDispatch.delete(dsp.dispatchId);
                this.deps.clearDispatchPaused(dsp.dispatchId);
                const errText = extractErrorText(snap);
                await this.deps.onVerifiedTerminal({
                  dispatch: dsp,
                  status: "failed",
                  resultSummary:
                    errText ??
                    `Remote agent '${dsp.targetAgentId}' entered error state on ${targetServerId}.`,
                  nowMs,
                  paseo,
                });
                stats.failed += 1;
                continue;
              }

              // Idle (unarchived, no active turn): verify tail timeline before completing.
              if (status === "idle") {
                if (typeof ref.timeline?.refetch !== "function") {
                  const res = await this.handleTransientFailure(dsp, nowMs, paseo);
                  if (res === "exhausted") stats.failed += 1;
                  else stats.backoff += 1;
                  continue;
                }
                let timelineErr: unknown = null;
                const timelinePage = await withSettlementTimeout(
                  Promise.resolve()
                    .then(() =>
                      ref.timeline!.refetch!({
                        direction: "tail",
                        limit: 12,
                        wholeTurns: true,
                      }),
                    )
                    .catch((err) => {
                      timelineErr = err;
                      return null;
                    }),
                  this.probeTimeoutMs,
                );
                if (!timelinePage || timelineErr) {
                  const res = await this.handleTransientFailure(dsp, nowMs, paseo);
                  if (res === "exhausted") stats.failed += 1;
                  else stats.backoff += 1;
                  continue;
                }
                this.failuresByDispatch.delete(dsp.dispatchId);
                const evalRes = this.deps.evaluateTimelineForDispatch(
                  dsp,
                  timelinePage,
                  lastActivityAt,
                );
                if (evalRes.kind === "asks_user") {
                  this.deps.markDispatchPaused(dsp.dispatchId);
                  stats.paused += 1;
                  continue;
                }
                if (evalRes.kind === "failed") {
                  this.deps.clearDispatchPaused(dsp.dispatchId);
                  await this.deps.onVerifiedTerminal({
                    dispatch: dsp,
                    status: "failed",
                    resultSummary: evalRes.errorMessage,
                    nowMs,
                    paseo,
                  });
                  stats.failed += 1;
                  continue;
                }
                if (evalRes.kind === "completed") {
                  this.deps.clearDispatchPaused(dsp.dispatchId);
                  await this.deps.onVerifiedCompleted({
                    dispatch: dsp,
                    turnId: evalRes.turnId,
                    resultSummary: evalRes.resultSummary,
                    prUrl: evalRes.prUrl,
                    changedFiles: evalRes.changedFiles,
                    nowMs,
                    paseo,
                  });
                  this.applyScoreLineIfPresent(dsp, evalRes.resultSummary);
                  stats.completed += 1;
                  continue;
                }
                stats.running += 1;
                continue;
              }

              // Any other unrecognized status: keep running without calling timeline.refetch.
              stats.running += 1;
            } catch {
              const res = await this.handleTransientFailure(dsp, nowMs, paseo);
              if (res === "exhausted") stats.failed += 1;
              else stats.backoff += 1;
            }
          }
        } catch {
          for (const dsp of hostDispatches) {
            const res = await this.handleTransientFailure(dsp, nowMs, paseo);
            if (res === "exhausted") stats.failed += 1;
            else stats.backoff += 1;
          }
        } finally {
          if (remoteClient && typeof remoteClient.dispose === "function") {
            await Promise.resolve(remoteClient.dispose()).catch(() => {});
          }
        }
      }
      return stats;
    } finally {
      this.inFlight = false;
    }
  }
}
