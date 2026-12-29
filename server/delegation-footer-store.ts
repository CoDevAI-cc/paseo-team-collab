import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  DELEGATION_FOOTER_STATE_MAX_IDS,
  normalizeDelegationFooterCutoffAtMs,
  type DelegationFooterStateSnapshot,
} from "../shared/delegation-card-model.js";
import { ensurePrivateDir, writeFileAtomicSecure } from "./secret-store.js";

const FOOTER_STATE_FILENAME = "delegation-footer-cards.json";
const MAX_PENDING_FOOTER_CARDS = 500;
const PENDING_RETENTION_MS = 7 * 24 * 60 * 60_000;

export interface AppendedDelegationFooterEntry {
  delegationId: string;
  callId: string | null;
  appendedAtMs: number;
}

export interface PendingDelegationFooterEntry {
  delegationId: string;
  callerAgentId: string;
  rawTask: string | null;
  title: string | null;
  createdAtMs: number;
}

const PersistedAppendedEntrySchema = z.object({
  delegationId: z.string().trim().min(1).max(256),
  callId: z.string().trim().min(1).max(512).nullable().catch(null).default(null),
  appendedAtMs: z.number().finite().positive(),
});

const PersistedPendingEntrySchema = z.object({
  delegationId: z.string().trim().min(1).max(256),
  callerAgentId: z.string().trim().min(1).max(256),
  rawTask: z.string().max(16_384).nullable().catch(null).default(null),
  title: z.string().max(512).nullable().catch(null).default(null),
  createdAtMs: z.number().finite().positive(),
});

const PersistedFooterFileSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative().catch(0).default(0),
  footerCutoffAtMs: z.number().nullable().catch(null).default(null),
  appended: z.array(PersistedAppendedEntrySchema).catch([]).default([]),
  pending: z.array(PersistedPendingEntrySchema).catch([]).default([]),
});

export interface CommitAppendedFooterEntryInput {
  delegationId: string;
  callId?: string | null;
  createdAtMs?: number | null;
  appendedAtMs?: number;
}

/**
 * Zero-migration persistent store for bottom delegation live cards (`dcard_<delegationId>`).
 *
 * Persists idempotency markers (`appended`), in-turn caller intents (`pending`), and
 * `footerCutoffAtMs` atomically to `<botsRootDir>/delegation-footer-cards.json` without
 * touching `bots.sqlite` (`user_version` stays untouched).
 */
export class DelegationFooterCardStore {
  readonly filePath: string | null;
  private revision = 0;
  private footerCutoffAtMs: number | null = null;
  private appendedOrder: AppendedDelegationFooterEntry[] = [];
  private readonly appendedByDelegationId = new Map<string, AppendedDelegationFooterEntry>();
  private readonly pendingByDelegationId = new Map<string, PendingDelegationFooterEntry>();
  private readonly inFlightDelegationIds = new Set<string>();
  private readonly subscribers = new Set<(snapshot: DelegationFooterStateSnapshot) => void>();

  constructor(botsRootDir: string | null | undefined) {
    const cleanRoot = typeof botsRootDir === "string" ? botsRootDir.trim() : "";
    this.filePath = cleanRoot ? path.join(cleanRoot, FOOTER_STATE_FILENAME) : null;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.filePath) {
      return;
    }
    let raw: string;
    try {
      if (!fs.existsSync(this.filePath)) {
        return;
      }
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch {
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = PersistedFooterFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }
    this.revision = parsed.data.revision;
    this.footerCutoffAtMs = normalizeDelegationFooterCutoffAtMs(parsed.data.footerCutoffAtMs);

    this.appendedOrder = [];
    this.appendedByDelegationId.clear();
    for (const entry of parsed.data.appended) {
      const cleanId = entry.delegationId.trim();
      if (!cleanId) continue;
      const normalizedCallId =
        entry.callId && entry.callId.trim() && entry.callId.trim() !== "unknown-call"
          ? entry.callId.trim()
          : null;
      const existingIdx = this.appendedOrder.findIndex((e) => e.delegationId === cleanId);
      if (existingIdx !== -1) {
        this.appendedOrder.splice(existingIdx, 1);
      }
      const normalized: AppendedDelegationFooterEntry = {
        delegationId: cleanId,
        callId: normalizedCallId,
        appendedAtMs: Math.round(entry.appendedAtMs),
      };
      this.appendedOrder.push(normalized);
      this.appendedByDelegationId.set(cleanId, normalized);
    }
    this.trimAppendedToMax();

    const nowMs = Date.now();
    this.pendingByDelegationId.clear();
    for (const pending of parsed.data.pending) {
      const cleanId = pending.delegationId.trim();
      if (!cleanId || this.appendedByDelegationId.has(cleanId)) {
        continue;
      }
      if (nowMs - pending.createdAtMs > PENDING_RETENTION_MS) {
        continue;
      }
      this.pendingByDelegationId.set(cleanId, {
        delegationId: cleanId,
        callerAgentId: pending.callerAgentId.trim(),
        rawTask: pending.rawTask ? pending.rawTask.slice(0, 16_384) : null,
        title: pending.title ? pending.title.slice(0, 512) : null,
        createdAtMs: Math.round(pending.createdAtMs),
      });
    }
    this.trimPendingToMax(nowMs);
  }

  private trimAppendedToMax(): void {
    while (this.appendedOrder.length > DELEGATION_FOOTER_STATE_MAX_IDS) {
      const evicted = this.appendedOrder.shift();
      if (evicted) {
        this.appendedByDelegationId.delete(evicted.delegationId);
      }
    }
  }

  private trimPendingToMax(nowMs: number = Date.now()): void {
    for (const [id, entry] of this.pendingByDelegationId.entries()) {
      if (nowMs - entry.createdAtMs > PENDING_RETENTION_MS) {
        this.pendingByDelegationId.delete(id);
      }
    }
    while (this.pendingByDelegationId.size > MAX_PENDING_FOOTER_CARDS) {
      const oldestKey = this.pendingByDelegationId.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingByDelegationId.delete(oldestKey);
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) {
      return;
    }
    const payload = {
      version: 1 as const,
      revision: this.revision,
      footerCutoffAtMs: normalizeDelegationFooterCutoffAtMs(this.footerCutoffAtMs),
      appended: this.appendedOrder,
      pending: Array.from(this.pendingByDelegationId.values()),
    };
    try {
      ensurePrivateDir(path.dirname(this.filePath));
      writeFileAtomicSecure(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[TeamCollab] Failed to persist delegation footer state: ${msg}`);
    }
  }

  hasAppended(delegationId: string): boolean {
    const clean = delegationId.trim();
    return Boolean(clean && this.appendedByDelegationId.has(clean));
  }

  registerPendingDelegation(input: {
    delegationId: string;
    callerAgentId: string;
    rawTask?: string | null;
    title?: string | null;
    createdAtMs?: number | null;
  }): void {
    const delegationId = input.delegationId.trim();
    const callerAgentId = input.callerAgentId.trim();
    if (!delegationId || !callerAgentId || delegationId.startsWith("del_pg_")) {
      return;
    }
    if (this.appendedByDelegationId.has(delegationId)) {
      return;
    }
    const nowMs = Date.now();
    const createdAtMs =
      typeof input.createdAtMs === "number" &&
      Number.isFinite(input.createdAtMs) &&
      input.createdAtMs > 0
        ? Math.round(input.createdAtMs)
        : nowMs;
    this.pendingByDelegationId.set(delegationId, {
      delegationId,
      callerAgentId,
      rawTask: typeof input.rawTask === "string" ? input.rawTask.slice(0, 16_384) : null,
      title: typeof input.title === "string" ? input.title.slice(0, 512) : null,
      createdAtMs,
    });
    this.trimPendingToMax(nowMs);
    this.persistToDisk();
  }

  listPendingForCaller(callerAgentId: string): PendingDelegationFooterEntry[] {
    const cleanCaller = callerAgentId.trim();
    if (!cleanCaller) {
      return [];
    }
    const matches: PendingDelegationFooterEntry[] = [];
    for (const entry of this.pendingByDelegationId.values()) {
      if (
        entry.callerAgentId === cleanCaller &&
        !this.appendedByDelegationId.has(entry.delegationId)
      ) {
        matches.push(entry);
      }
    }
    matches.sort((a, b) => a.createdAtMs - b.createdAtMs);
    return matches;
  }

  getPending(delegationId: string): PendingDelegationFooterEntry | null {
    const clean = delegationId.trim();
    if (!clean) return null;
    return this.pendingByDelegationId.get(clean) ?? null;
  }

  tryBeginAppend(delegationId: string): boolean {
    const clean = delegationId.trim();
    if (!clean || clean.startsWith("del_pg_")) {
      return false;
    }
    if (this.appendedByDelegationId.has(clean) || this.inFlightDelegationIds.has(clean)) {
      return false;
    }
    this.inFlightDelegationIds.add(clean);
    return true;
  }

  abortAppend(delegationId: string): void {
    const clean = delegationId.trim();
    if (!clean) return;
    this.inFlightDelegationIds.delete(clean);
  }

  commitAppendedBatch(
    entries: readonly CommitAppendedFooterEntryInput[],
    hostId: string,
  ): DelegationFooterStateSnapshot | null {
    if (entries.length === 0) {
      return null;
    }
    let committedAny = false;
    const nowMs = Date.now();
    for (const item of entries) {
      const cleanId = item.delegationId.trim();
      if (!cleanId) continue;
      this.inFlightDelegationIds.delete(cleanId);
      this.pendingByDelegationId.delete(cleanId);
      const cleanCallId =
        typeof item.callId === "string" &&
        item.callId.trim().length > 0 &&
        item.callId.trim() !== "unknown-call"
          ? item.callId.trim()
          : null;
      const appendedAtMs =
        typeof item.appendedAtMs === "number" &&
        Number.isFinite(item.appendedAtMs) &&
        item.appendedAtMs > 0
          ? Math.round(item.appendedAtMs)
          : nowMs;
      const existing = this.appendedByDelegationId.get(cleanId);
      if (existing) {
        if (!existing.callId && cleanCallId) {
          existing.callId = cleanCallId;
          committedAny = true;
        }
        continue;
      }
      const createdAtMs = normalizeDelegationFooterCutoffAtMs(item.createdAtMs);
      if (this.footerCutoffAtMs === null) {
        const anchorMs = createdAtMs !== null ? Math.min(createdAtMs, appendedAtMs) : appendedAtMs;
        this.footerCutoffAtMs = Math.max(1, anchorMs - 1);
      }
      const record: AppendedDelegationFooterEntry = {
        delegationId: cleanId,
        callId: cleanCallId,
        appendedAtMs,
      };
      this.appendedOrder.push(record);
      this.appendedByDelegationId.set(cleanId, record);
      committedAny = true;
    }

    if (!committedAny) {
      return null;
    }
    this.trimAppendedToMax();
    this.revision += 1;
    this.persistToDisk();

    const snapshot = this.getSnapshot(hostId);
    for (const push of Array.from(this.subscribers)) {
      try {
        push(snapshot);
      } catch {
        // Ignore closed subscriber push errors
      }
    }
    return snapshot;
  }

  getSnapshot(hostId: string): DelegationFooterStateSnapshot {
    const cleanHost = hostId.trim() || "local";
    const footerDelegationIds: string[] = [];
    const footerCallIds: string[] = [];
    const seenCallIds = new Set<string>();
    for (const entry of this.appendedOrder) {
      footerDelegationIds.push(entry.delegationId);
      if (
        entry.callId &&
        !seenCallIds.has(entry.callId) &&
        footerCallIds.length < DELEGATION_FOOTER_STATE_MAX_IDS
      ) {
        seenCallIds.add(entry.callId);
        footerCallIds.push(entry.callId);
      }
    }
    return {
      hostId: cleanHost,
      revision: this.revision,
      footerCutoffAtMs: normalizeDelegationFooterCutoffAtMs(this.footerCutoffAtMs),
      footerDelegationIds,
      footerCallIds,
    };
  }

  addSubscriber(
    getHostId: () => string,
    push: (snapshot: DelegationFooterStateSnapshot) => void,
    signal: AbortSignal,
  ): void {
    if (signal.aborted) {
      return;
    }
    this.subscribers.add(push);
    signal.addEventListener(
      "abort",
      () => {
        this.subscribers.delete(push);
      },
      { once: true },
    );
    queueMicrotask(() => {
      if (signal.aborted || !this.subscribers.has(push)) {
        return;
      }
      try {
        push(this.getSnapshot(getHostId()));
      } catch {
        // Ignore subscriber push failure
      }
    });
  }
}
