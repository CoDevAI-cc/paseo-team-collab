import type { DatabaseSync } from "node:sqlite";
import type { BotDelegationCallbackRetryability } from "../shared/bots.js";

export const PR_WATCH_FINGERPRINT_PREFIX = "pr_watch:" as const;

export interface ClaimEmittedPrEventInput {
  prKey: string;
  canonicalUrl: string;
  workspaceId?: string | null;
  agentId?: string | null;
  turnId?: string | null;
  nowIso?: string;
  retentionDays?: number;
}

export interface ReleaseDelegationDeliveryForRetryParams {
  attempts: number;
  lastError: string;
  retryability?: BotDelegationCallbackRetryability | null;
  nextRetryAt?: string | null;
  updatedAt?: string;
}

export interface RecordDelegationDeliverySuccessParams {
  attempts: number;
  deliveredAt?: string;
  updatedAt?: string;
}

export type ReleaseBotDispatchDeliveryForRetryParams = ReleaseDelegationDeliveryForRetryParams;
export type RecordBotDispatchDeliverySuccessParams = RecordDelegationDeliverySuccessParams;

/**
 * Single SQLite-backed one-shot delivery gate (v17 schema).
 *
 * Centralizes atomic claim / release / succeed transitions across bot dispatches,
 * trigger run notifications, delegation task milestones, delegation callbacks,
 * emitted PR events, and task reconcile nudges.
 *
 * Crash-window contract (no lease column): claims commit synchronously before any
 * async send. If the process dies between claim and send, the row remains claimed
 * (at-most-once; never double-delivered on restart). In-process send failures and
 * pre-send exceptions call `releaseDelegationDeliveryForRetry` or
 * `releaseBotDispatchDeliveryForRetry` to clear `callback_delivered` and
 * `callback_delivered_at` and record retry metadata; callers must wrap only the
 * post-claim pre-send block and never release after a successful send.
 */
export class OneShotDeliveryGate {
  constructor(
    private readonly db: DatabaseSync,
    private readonly isClosed: () => boolean,
  ) {}

  private runInImmediateTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error
      }
      throw error;
    }
  }

  claimBotDispatchDelivery(dispatchId: string, nowIso?: string): boolean {
    const id = dispatchId.trim();
    if (this.isClosed() || !id) return false;
    const updatedAt = nowIso?.trim() || new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE bot_dispatches
         SET callback_delivered = 1,
             callback_delivered_at = ?,
             updated_at = ?
         WHERE dispatch_id = ? AND callback_delivered = 0`,
      )
      .run(updatedAt, updatedAt, id);
    return Number(res.changes ?? 0) > 0;
  }

  releaseBotDispatchDeliveryForRetry(
    dispatchId: string,
    params: ReleaseBotDispatchDeliveryForRetryParams,
  ): boolean {
    const id = dispatchId.trim();
    if (this.isClosed() || !id) return false;
    const updatedAt = params.updatedAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE bot_dispatches
         SET callback_delivered = 0,
             callback_delivered_at = NULL,
             callback_attempts = ?,
             callback_last_error = ?,
             callback_retryability = ?,
             callback_next_retry_at = ?,
             updated_at = ?
         WHERE dispatch_id = ? AND callback_delivered = 1`,
      )
      .run(
        Math.max(0, Math.floor(params.attempts)),
        params.lastError.slice(0, 500),
        params.retryability ?? null,
        params.nextRetryAt ?? null,
        updatedAt,
        id,
      );
    return Number(res.changes ?? 0) > 0;
  }

  recordBotDispatchDeliverySuccess(
    dispatchId: string,
    params: RecordBotDispatchDeliverySuccessParams,
  ): void {
    const id = dispatchId.trim();
    if (this.isClosed() || !id) return;
    const updatedAt = params.updatedAt ?? new Date().toISOString();
    const explicitDeliveredAt = params.deliveredAt ?? null;
    this.db
      .prepare(
        `UPDATE bot_dispatches
         SET callback_delivered = 1,
             callback_attempts = ?,
             callback_last_error = NULL,
             callback_retryability = NULL,
             callback_next_retry_at = NULL,
             callback_delivered_at = COALESCE(?, callback_delivered_at, ?),
             updated_at = ?
         WHERE dispatch_id = ?`,
      )
      .run(Math.max(0, Math.floor(params.attempts)), explicitDeliveredAt, updatedAt, updatedAt, id);
  }

  claimTriggerRunNotification(runId: string, nowIso?: string): boolean {
    if (this.isClosed() || !runId.trim()) return false;
    const claimedAt = nowIso?.trim() || new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE bot_trigger_runs
         SET notified_at = ?
         WHERE run_id = ? AND notified_at IS NULL`,
      )
      .run(claimedAt, runId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  claimDelegationTaskMilestoneNotification(
    delegationId: string,
    nextStatus: string,
    updatedAt: string = new Date().toISOString(),
  ): boolean {
    if (this.isClosed() || !delegationId.trim()) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_delegations
         SET last_notified_task_status = ?, updated_at = ?
         WHERE delegation_id = ? AND COALESCE(last_notified_task_status, '') != ?`,
      )
      .run(nextStatus, updatedAt, delegationId.trim(), nextStatus);
    return Number(res.changes) > 0;
  }

  /**
   * Atomically claims a delegation callback for delivery and stamps `callback_delivered_at`.
   * Duplicate claims match zero rows (`AND callback_delivered = 0`), leaving the original
   * `callback_delivered_at` untouched.
   */
  claimDelegationDelivery(
    delegationId: string,
    updatedAt: string = new Date().toISOString(),
  ): boolean {
    const id = delegationId.trim();
    if (this.isClosed() || !id) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_delegations
         SET callback_delivered = 1,
             callback_delivered_at = ?,
             updated_at = ?
         WHERE delegation_id = ? AND callback_delivered = 0`,
      )
      .run(updatedAt, updatedAt, id);
    return Number(res.changes) > 0;
  }

  /**
   * Releases a claimed delegation callback after an in-process delivery failure so a
   * future retry can re-claim it (unless `retryability === "permanent"`).
   * Clears `callback_delivered_at` back to `NULL`.
   */
  releaseDelegationDeliveryForRetry(
    delegationId: string,
    params: ReleaseDelegationDeliveryForRetryParams,
  ): boolean {
    const id = delegationId.trim();
    if (this.isClosed() || !id) return false;
    const updatedAt = params.updatedAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE bot_delegations
         SET callback_delivered = 0,
             callback_delivered_at = NULL,
             callback_attempts = ?,
             callback_last_error = ?,
             callback_retryability = ?,
             callback_next_retry_at = ?,
             updated_at = ?
         WHERE delegation_id = ? AND callback_delivered = 1`,
      )
      .run(
        Math.max(0, Math.floor(params.attempts)),
        params.lastError.slice(0, 500),
        params.retryability ?? null,
        params.nextRetryAt ?? null,
        updatedAt,
        id,
      );
    return Number(res.changes) > 0;
  }

  /**
   * Marks a delegation callback delivered and clears error/retry metadata.
   * When `deliveredAt` is explicitly provided it updates `callback_delivered_at`;
   * when omitted it preserves any timestamp already set by `claimDelegationDelivery`
   * (falling back to `updatedAt` only if `callback_delivered_at` is `NULL`).
   */
  recordDelegationDeliverySuccess(
    delegationId: string,
    params: RecordDelegationDeliverySuccessParams,
  ): void {
    const id = delegationId.trim();
    if (this.isClosed() || !id) return;
    const updatedAt = params.updatedAt ?? new Date().toISOString();
    const explicitDeliveredAt = params.deliveredAt ?? null;
    this.db
      .prepare(
        `UPDATE bot_delegations
         SET callback_delivered = 1,
             callback_attempts = ?,
             callback_last_error = NULL,
             callback_retryability = NULL,
             callback_next_retry_at = NULL,
             callback_delivered_at = COALESCE(?, callback_delivered_at, ?),
             updated_at = ?
         WHERE delegation_id = ?`,
      )
      .run(Math.max(0, Math.floor(params.attempts)), explicitDeliveredAt, updatedAt, updatedAt, id);
  }

  claimEmittedPrEvent(input: ClaimEmittedPrEventInput): boolean {
    if (this.isClosed()) return false;
    const normalizedKey = input.prKey.trim().toLowerCase();
    const normalizedUrl = input.canonicalUrl.trim();
    if (!normalizedKey || !normalizedUrl) {
      return false;
    }
    const parsedNowMs = input.nowIso ? Date.parse(input.nowIso) : Number.NaN;
    const effectiveNowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();
    const createdAt = new Date(effectiveNowMs).toISOString();
    const retentionDays = input.retentionDays ?? 90;

    return this.runInImmediateTx(() => {
      if (Number.isFinite(retentionDays) && retentionDays > 0) {
        const cutoffIso = new Date(effectiveNowMs - retentionDays * 86_400_000).toISOString();
        this.db.prepare(`DELETE FROM bot_emitted_pr_events WHERE created_at < ?`).run(cutoffIso);
      }
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO bot_emitted_pr_events (
             pr_key, canonical_url, workspace_id, agent_id, turn_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          normalizedKey,
          normalizedUrl,
          input.workspaceId?.trim() || null,
          input.agentId?.trim() || null,
          input.turnId?.trim() || null,
          createdAt,
        );
      return Number(res.changes ?? 0) > 0;
    });
  }

  claimTaskReconcileNudge(taskId: string, fingerprint: string, nowIso: string): boolean {
    if (this.isClosed() || !taskId.trim() || !fingerprint.trim()) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_tasks
         SET last_reconcile_fingerprint = ?,
             last_reconcile_nudged_at = ?
         WHERE task_id = ?
           AND status = 'in_progress'
           AND (last_reconcile_fingerprint IS NULL OR last_reconcile_fingerprint != ?)`,
      )
      .run(fingerprint.trim(), nowIso.trim(), taskId.trim(), fingerprint.trim());
    return Number(res.changes ?? 0) === 1;
  }

  /**
   * Atomically claims a waiting PR activity watch wakeup using a `pr_watch:<digest>`
   * fingerprint in `bot_tasks.last_reconcile_fingerprint` and stamps
   * `last_reconcile_nudged_at`.
   *
   * Disjoint from `claimTaskReconcileNudge` by both row status (`waiting` vs
   * `in_progress`) and fingerprint prefix (`pr_watch:` vs raw hex digest).
   */
  claimWaitingPrWatchWakeup(taskId: string, digest: string, nowIso: string): boolean {
    const id = taskId.trim();
    const rawDigest = digest.trim();
    if (this.isClosed() || !id || !rawDigest) return false;
    const fingerprint = rawDigest.startsWith(PR_WATCH_FINGERPRINT_PREFIX)
      ? rawDigest
      : `${PR_WATCH_FINGERPRINT_PREFIX}${rawDigest}`;
    if (fingerprint === PR_WATCH_FINGERPRINT_PREFIX) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_tasks
         SET last_reconcile_fingerprint = ?,
             last_reconcile_nudged_at = ?
         WHERE task_id = ?
           AND status = 'waiting'
           AND (last_reconcile_fingerprint IS NULL OR last_reconcile_fingerprint != ?)`,
      )
      .run(fingerprint, nowIso.trim(), id, fingerprint);
    return Number(res.changes ?? 0) === 1;
  }
}
