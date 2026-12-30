// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import {
  createDispatchSettlementGuard,
  SWEEP_CLOSED_GRACE_MS,
  type DispatchSettlementGuard,
} from "../server/dispatch-settlement-guard.js";
import { SecretStore } from "../server/secret-store.js";
import type { SweepLiveAgentInfo } from "../server/bot-sweep-helpers.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

type PaseoApi = PluginHookContext["paseo"];

/**
 * Pure TypeScript deterministic PRNG (mulberry32). Zero external dependencies.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

type AgentLiveStatus = "running" | "idle" | "closed" | "archived" | "missing";

interface MockAgentState {
  status: AgentLiveStatus;
  archivedAt: string | null;
  attentionReason: string | null;
  pendingPermissions: number;
  lastActivityAt: string;
}

type FuzzEvent =
  | {
      kind: "createDispatch";
      slot: number;
      agentSlot: number;
      action: "send" | "create";
      notifyOnComplete: boolean;
      queueBehindActive: boolean;
      dtMs: number;
    }
  | {
      kind: "turnBefore";
      agentSlot: number;
      turnSeq: number;
      dtMs: number;
    }
  | {
      kind: "turnAfter";
      agentSlot: number;
      turnMode: "bound" | "stale_old" | "none";
      staleTimestamp: boolean;
      outcomeKind: "completed" | "failed" | "canceled";
      asksUser: boolean;
      pauseViaSignal: "explicit" | "attention" | "permission";
      dtMs: number;
    }
  | {
      kind: "closeAfter";
      agentSlot: number;
      withPauseSignal: boolean;
      dtMs: number;
    }
  | {
      kind: "archiveAfter";
      agentSlot: number;
      dtMs: number;
    }
  | {
      kind: "orphanSweep";
      agentSlot: number;
      targetState: "closed" | "archived" | "missing" | "idle" | "running";
      afterGrace: boolean;
      beforeDaemonRestart: boolean;
      withPauseSignal: boolean;
      dtMs: number;
    }
  | {
      kind: "callbackRetry";
      failNextSend: boolean;
      dtMs: number;
    }
  | {
      kind: "concurrentRace";
      agentSlot: number;
      raceMode: "retry_vs_retry" | "turn_vs_archive";
      dtMs: number;
    }
  | {
      kind: "restart";
      dtMs: number;
    };

interface TrackedDispatch {
  dispatchId: string;
  agentId: string;
  slot: number;
  action: "send" | "create";
  notifyOnComplete: boolean;
  createdAtMs: number;
  boundTurnId: string | null;
  queuedBehindTurnId: string | null;
  paused: boolean;
  terminatedByArchive: boolean;
  replacedBySlot: number | null;
}

interface InvariantViolation {
  invariant:
    | "single-terminal-delivery"
    | "no-dangling-running-after-grace-sweep"
    | "stale-turn-never-settles-new-dispatch"
    | "paused-never-killed-by-orphan-sweep"
    | "converges-without-uncaught-exception";
  detail: string;
}

interface FuzzFaultMutants {
  breakOneShotClaim?: boolean;
  orphanSweepKillsPaused?: boolean;
  allowStaleTurnSettlement?: boolean;
}

const DISPATCH_ID_RE = /Dispatch ID:\s*([^\s\n]+)/;
const SOURCE_BOT_ID = "fuzz-bot";
const SOURCE_THREAD_ID = "thr_fuzz_source";
const SOURCE_AGENT_ID = "ag_fuzz_source";
const TARGET_AGENTS = ["ag_fuzz_target_0", "ag_fuzz_target_1"] as const;
const BASE_TIME_MS = Date.parse("2026-12-30T10:00:00.000Z");

const NOOP_TIMERS = {
  setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
  clearTimeout: () => {},
};

function generateEventSequence(seed: number): FuzzEvent[] {
  const rng = mulberry32(seed);
  const length = randInt(rng, 6, 12);
  const events: FuzzEvent[] = [];
  let nextSlot = 1;
  let nextTurnSeq = 1;

  // Always start with at least one dispatch so sequences are meaningful.
  events.push({
    kind: "createDispatch",
    slot: nextSlot++,
    agentSlot: randInt(rng, 0, 1),
    action: rng() < 0.7 ? "send" : "create",
    notifyOnComplete: rng() < 0.85,
    queueBehindActive: false,
    dtMs: randInt(rng, 10, 100),
  });

  for (let i = 1; i < length; i += 1) {
    const r = rng();
    const agentSlot = randInt(rng, 0, 1);
    if (r < 0.16 && nextSlot <= 4) {
      events.push({
        kind: "createDispatch",
        slot: nextSlot++,
        agentSlot,
        action: rng() < 0.75 ? "send" : "create",
        notifyOnComplete: rng() < 0.85,
        queueBehindActive: rng() < 0.65,
        dtMs: randInt(rng, 50, 400),
      });
    } else if (r < 0.3) {
      events.push({
        kind: "turnBefore",
        agentSlot,
        turnSeq: nextTurnSeq++,
        dtMs: randInt(rng, 10, 200),
      });
    } else if (r < 0.56) {
      events.push({
        kind: "turnAfter",
        agentSlot,
        turnMode: pick(rng, ["bound", "stale_old", "none"] as const),
        staleTimestamp: rng() < 0.45,
        outcomeKind: pick(rng, ["completed", "failed", "canceled"] as const),
        asksUser: rng() < 0.28,
        pauseViaSignal: pick(rng, ["explicit", "attention", "permission"] as const),
        dtMs: randInt(rng, 20, 300),
      });
    } else if (r < 0.65) {
      events.push({
        kind: "closeAfter",
        agentSlot,
        withPauseSignal: rng() < 0.25,
        dtMs: randInt(rng, 20, 300),
      });
    } else if (r < 0.71) {
      events.push({
        kind: "archiveAfter",
        agentSlot,
        dtMs: randInt(rng, 20, 300),
      });
    } else if (r < 0.85) {
      const afterGrace = rng() < 0.6;
      events.push({
        kind: "orphanSweep",
        agentSlot,
        targetState: pick(rng, ["closed", "archived", "missing", "idle", "running"] as const),
        afterGrace,
        beforeDaemonRestart: rng() < 0.3,
        withPauseSignal: rng() < 0.25,
        dtMs: afterGrace
          ? SWEEP_CLOSED_GRACE_MS + randInt(rng, 1_000, 5_000)
          : randInt(rng, 100, 2_000),
      });
    } else if (r < 0.89) {
      events.push({
        kind: "callbackRetry",
        failNextSend: rng() < 0.35,
        dtMs: randInt(rng, 1_000, 10_000),
      });
    } else if (r < 0.95) {
      events.push({
        kind: "concurrentRace",
        agentSlot,
        raceMode: rng() < 0.5 ? "retry_vs_retry" : "turn_vs_archive",
        dtMs: randInt(rng, 20, 500),
      });
    } else {
      events.push({
        kind: "restart",
        dtMs: randInt(rng, 200, 2_000),
      });
    }
  }

  return events;
}

function checkSingleDeliveryInvariant(deliveredCounts: Map<string, number>): InvariantViolation[] {
  const out: InvariantViolation[] = [];
  for (const [dispatchId, count] of deliveredCounts) {
    if (count > 1) {
      out.push({
        invariant: "single-terminal-delivery",
        detail: `dispatch ${dispatchId} delivered ${count} times`,
      });
    }
  }
  return out;
}

function isTerminalStatus(status: string | undefined): boolean {
  return (
    status === "completed" || status === "failed" || status === "aborted" || status === "closed"
  );
}

function wrapMutatedSettlementGuard(
  inner: DispatchSettlementGuard,
  mutants: FuzzFaultMutants,
): DispatchSettlementGuard {
  if (!mutants.orphanSweepKillsPaused) {
    return inner;
  }
  return {
    withAgentLock: (agentId, fn) => inner.withAgentLock(agentId, fn),
    trackTurnAfter: (agentId, fn) => inner.trackTurnAfter(agentId, fn),
    waitForInFlightTurnAfter: (agentId, timeoutMs) =>
      inner.waitForInFlightTurnAfter(agentId, timeoutMs),
    markDispatchPaused: (dispatchId) => inner.markDispatchPaused(dispatchId),
    clearDispatchPaused: (dispatchId) => inner.clearDispatchPaused(dispatchId),
    isDispatchPaused: () => false,
    clear: () => inner.clear(),
  };
}

function configureFastTempDb(memoryStore: BotMemoryStore): void {
  const rawDb = (memoryStore as unknown as { db: { exec: (sql: string) => void } }).db;
  rawDb.exec(
    "PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY; PRAGMA wal_autocheckpoint = 0; PRAGMA cache_size = -16000;",
  );
}

function resetFuzzTables(memoryStore: BotMemoryStore): void {
  const rawDb = (memoryStore as unknown as { db: { exec: (sql: string) => void } }).db;
  rawDb.exec("BEGIN IMMEDIATE; DELETE FROM bot_dispatches; DELETE FROM bot_trigger_runs; COMMIT;");
}

async function runFuzzSequence(params: {
  botStore: BotStore;
  dataDir: string;
  events: readonly FuzzEvent[];
  mutants?: FuzzFaultMutants;
  sharedMemoryStore?: BotMemoryStore;
  sharedSecretStore?: SecretStore;
  reopenDbOnRestart?: boolean;
}): Promise<{
  violations: InvariantViolation[];
  deliveredCounts: Map<string, number>;
  tracked: TrackedDispatch[];
}> {
  const mutants = params.mutants ?? {};
  const violations: InvariantViolation[] = [];
  const deliveredCounts = new Map<string, number>();
  const tracked: TrackedDispatch[] = [];
  const oldTurnIdsByAgent = new Map<string, Set<string>>();
  const pausedBeforeSweep = new Set<string>();
  const agentStates = new Map<string, MockAgentState>();

  let nowMs = BASE_TIME_MS;
  let daemonStartedAtMs = BASE_TIME_MS;
  let failNextSend = false;

  for (const agentId of TARGET_AGENTS) {
    agentStates.set(agentId, {
      status: "running",
      archivedAt: null,
      attentionReason: null,
      pendingPermissions: 0,
      lastActivityAt: new Date(nowMs).toISOString(),
    });
    oldTurnIdsByAgent.set(agentId, new Set());
  }

  let memoryStore = params.sharedMemoryStore ?? new BotMemoryStore(params.botStore);
  if (params.sharedMemoryStore) {
    resetFuzzTables(memoryStore);
  }
  const installedGateRestore: Array<() => void> = [];
  let readRealActive = memoryStore.listActiveDispatchesByTargetAgentId.bind(memoryStore);
  const installMemoryMutants = (store: BotMemoryStore): void => {
    readRealActive = store.listActiveDispatchesByTargetAgentId.bind(store);
    if (mutants.breakOneShotClaim) {
      const origClaim = store.deliveryGate.claimBotDispatchDelivery.bind(store.deliveryGate);
      store.deliveryGate.claimBotDispatchDelivery = () => true;
      installedGateRestore.push(() => {
        store.deliveryGate.claimBotDispatchDelivery = origClaim;
      });
    }
    if (mutants.allowStaleTurnSettlement) {
      const origList = store.listActiveDispatchesByTargetAgentId.bind(store);
      store.listActiveDispatchesByTargetAgentId = (agentId: string) =>
        origList(agentId).map((d) => ({
          ...d,
          turnId: null,
          queuedBehindTurnId: null,
          action: "create",
        }));
      installedGateRestore.push(() => {
        store.listActiveDispatchesByTargetAgentId = origList;
      });
    }
  };
  installMemoryMutants(memoryStore);

  let settlementGuard = wrapMutatedSettlementGuard(createDispatchSettlementGuard(), mutants);
  let runtime!: BotRuntime;

  const makeMockPaseo = (): PaseoApi =>
    ({
      agents: {
        list: async () => [],
        ref: (id: string) => ({
          id,
          current: () => {
            if (id === SOURCE_AGENT_ID) {
              return {
                id,
                status: "idle",
                archivedAt: null,
                lastActivityAt: new Date(nowMs).toISOString(),
              };
            }
            const state = agentStates.get(id);
            if (!state || state.status === "missing") {
              return null;
            }
            return {
              id,
              status: state.status === "archived" ? "idle" : state.status,
              archivedAt: state.archivedAt,
              attentionReason: state.attentionReason,
              pendingPermissions: state.pendingPermissions,
              lastActivityAt: state.lastActivityAt,
              workspaceId: "ws-fuzz",
            };
          },
          refresh: async () => {
            if (id === SOURCE_AGENT_ID) {
              return {
                agent: {
                  id,
                  status: "idle",
                  archivedAt: null,
                  lastActivityAt: new Date(nowMs).toISOString(),
                },
              };
            }
            const state = agentStates.get(id);
            if (!state || state.status === "missing") {
              throw new Error(`Agent not found: ${id}`);
            }
            return {
              agent: {
                id,
                status: state.status === "archived" ? "idle" : state.status,
                archivedAt: state.archivedAt,
                attentionReason: state.attentionReason,
                pendingPermissions: state.pendingPermissions,
                lastActivityAt: state.lastActivityAt,
                workspaceId: "ws-fuzz",
              },
            };
          },
          send: async (text: string) => {
            if (id === SOURCE_AGENT_ID) {
              if (failNextSend) {
                failNextSend = false;
                throw new Error("ETIMEDOUT simulated transient callback transport failure");
              }
              const match = text.match(DISPATCH_ID_RE);
              const dispatchId = match?.[1]?.trim();
              if (dispatchId) {
                const nextCount = (deliveredCounts.get(dispatchId) ?? 0) + 1;
                deliveredCounts.set(dispatchId, nextCount);
                if (nextCount > 1) {
                  violations.push({
                    invariant: "single-terminal-delivery",
                    detail: `dispatch ${dispatchId} delivered ${nextCount} times`,
                  });
                }
              }
            }
          },
          timeline: {
            refetch: async () => ({ entries: [] }),
          },
        }),
      },
    }) as unknown as PaseoApi;

  const mockPaseo = makeMockPaseo();

  const cachedBotStore = params.botStore;
  const secretStore = params.sharedSecretStore ?? new SecretStore({ dataDir: params.dataDir });

  const buildRuntime = (): BotRuntime =>
    new BotRuntime({
      botStore: cachedBotStore,
      memoryStore,
      secretStore,
      getHostId: () => "fuzz-host",
      getRosterMembers: () => [],
      daemonStartedAtMs,
      getPaseo: () => mockPaseo,
      settlementGuard,
      callbackTimers: NOOP_TIMERS,
    });

  runtime = buildRuntime();

  const buildLiveMap = (): Map<string, SweepLiveAgentInfo> => {
    const map = new Map<string, SweepLiveAgentInfo>();
    map.set(SOURCE_AGENT_ID, {
      id: SOURCE_AGENT_ID,
      parentAgentId: null,
      status: "idle",
      archivedAt: null,
      lastActivityAt: new Date(nowMs).toISOString(),
      pendingPermissions: 0,
      waitingOn: 0,
      localWaitingOn: 0,
    });
    for (const [id, st] of agentStates) {
      if (st.status === "missing") continue;
      map.set(id, {
        id,
        parentAgentId: null,
        status: st.status === "archived" ? "idle" : st.status,
        archivedAt: st.archivedAt,
        lastActivityAt: st.lastActivityAt,
        pendingPermissions: st.pendingPermissions,
        waitingOn: 0,
        localWaitingOn: 0,
      });
    }
    return map;
  };

  const checkSingleDelivery = () => {
    for (const v of checkSingleDeliveryInvariant(deliveredCounts)) {
      if (
        !violations.some(
          (existing) => existing.invariant === v.invariant && existing.detail === v.detail,
        )
      ) {
        violations.push(v);
      }
    }
  };

  const checkPausedNotKilled = () => {
    for (const item of tracked) {
      if (!pausedBeforeSweep.has(item.dispatchId) || item.terminatedByArchive) {
        continue;
      }
      const row = memoryStore.getBotDispatch(item.dispatchId);
      if (row && (row.status === "failed" || row.status === "aborted" || row.status === "closed")) {
        violations.push({
          invariant: "paused-never-killed-by-orphan-sweep",
          detail: `paused dispatch ${item.dispatchId} was transitioned to ${row.status} by orphanSweep/close`,
        });
      }
    }
  };

  const origWarn = console.warn;
  console.warn = () => {};

  try {
    for (const ev of params.events) {
      nowMs += ev.dtMs;
      const nowIso = new Date(nowMs).toISOString();

      switch (ev.kind) {
        case "createDispatch": {
          const agentId = TARGET_AGENTS[ev.agentSlot]!;
          const activeOnAgent = readRealActive(agentId);
          const latestActive = activeOnAgent.at(-1);
          const queuedBehindTurnId =
            ev.queueBehindActive && latestActive?.turnId ? latestActive.turnId : null;
          // In production, targeting an existing agent with an active dispatch uses action="send";
          // action="create" always allocates a fresh agent ID with no prior turns.
          const effectiveAction = activeOnAgent.length > 0 ? "send" : ev.action;
          const created = memoryStore.createBotDispatch({
            sourceBotId: SOURCE_BOT_ID,
            sourceThreadId: SOURCE_THREAD_ID,
            targetAgentId: agentId,
            workspaceId: "ws-fuzz",
            action: effectiveAction,
            queuedBehindTurnId,
            promptPreview: `fuzz slot ${ev.slot}`,
            notifyOnComplete: ev.notifyOnComplete,
            createdAt: nowIso,
          });
          // Mark any earlier unbound active dispatch on the same agent as replaced for tracking.
          for (const prev of tracked) {
            if (prev.agentId === agentId && prev.replacedBySlot === null) {
              const row = memoryStore.getBotDispatch(prev.dispatchId);
              if (row?.status !== "running") {
                prev.replacedBySlot = ev.slot;
              }
            }
          }
          const agentState = agentStates.get(agentId)!;
          if (
            agentState.status === "closed" ||
            agentState.status === "archived" ||
            agentState.status === "missing"
          ) {
            agentState.status = "running";
            agentState.archivedAt = null;
            agentState.attentionReason = null;
            agentState.pendingPermissions = 0;
          }
          agentState.lastActivityAt = nowIso;
          tracked.push({
            dispatchId: created.dispatchId,
            agentId,
            slot: ev.slot,
            action: effectiveAction,
            notifyOnComplete: ev.notifyOnComplete,
            createdAtMs: nowMs,
            boundTurnId: null,
            queuedBehindTurnId,
            paused: false,
            terminatedByArchive: false,
            replacedBySlot: null,
          });
          break;
        }

        case "turnBefore": {
          const agentId = TARGET_AGENTS[ev.agentSlot]!;
          const turnId = `t_fuzz_${ev.turnSeq}`;
          const bound = memoryStore.bindNextActiveDispatchToTurn(agentId, turnId);
          if (bound) {
            const meta = tracked.find((d) => d.dispatchId === bound.dispatchId);
            if (meta) {
              meta.boundTurnId = turnId;
            }
          }
          const st = agentStates.get(agentId)!;
          st.status = "running";
          st.archivedAt = null;
          st.lastActivityAt = nowIso;
          break;
        }

        case "turnAfter": {
          const agentId = TARGET_AGENTS[ev.agentSlot]!;
          const active = readRealActive(agentId);
          if (active.length === 0) break;

          const head = active[0]!;
          const headMeta = tracked.find((d) => d.dispatchId === head.dispatchId);
          const staleSet = oldTurnIdsByAgent.get(agentId)!;

          let turnId: string | null = null;
          let turnStartedAtMs: number | null = nowMs;
          let isStaleTurnAttempt = false;

          if (ev.turnMode === "bound") {
            turnId = head.turnId ?? null;
          } else if (ev.turnMode === "stale_old") {
            const activeTurnIds = new Set(active.map((d) => d.turnId).filter(Boolean));
            const settledOld = Array.from(staleSet).find((t) => !activeTurnIds.has(t));
            // Only emit a synthetic prior turn for action="send" (or when a real prior turn exists);
            // brand-new action="create" agents have no pre-creation turn in production.
            const candidateOld =
              head.queuedBehindTurnId ??
              settledOld ??
              (head.action === "send" ? `t_old_prev_${agentId}` : null);
            if (candidateOld && candidateOld !== head.turnId && !activeTurnIds.has(candidateOld)) {
              turnId = candidateOld;
              isStaleTurnAttempt = true;
              if (ev.staleTimestamp || !head.queuedBehindTurnId) {
                turnStartedAtMs = headMeta ? headMeta.createdAtMs - 1_000 : nowMs - 10_000;
              }
            } else {
              break;
            }
          } else {
            turnId = null;
            if (ev.staleTimestamp && head.action === "send" && !head.turnId) {
              turnStartedAtMs = headMeta ? headMeta.createdAtMs - 1_000 : nowMs - 10_000;
              isStaleTurnAttempt = true;
            }
          }

          // Snapshot active dispatches that must NOT be settled by a stale turn.
          const protectedIds = new Set<string>();
          if (isStaleTurnAttempt) {
            for (const d of active) {
              const dMeta = tracked.find((t) => t.dispatchId === d.dispatchId);
              const dCreatedAt = dMeta?.createdAtMs ?? Date.parse(d.createdAt);
              const blockedByQueued = Boolean(turnId && d.queuedBehindTurnId === turnId);
              const blockedByTurnMismatch = Boolean(turnId && d.turnId && d.turnId !== turnId);
              const blockedByStaleTs = Boolean(
                !d.turnId &&
                d.action === "send" &&
                turnStartedAtMs !== null &&
                turnStartedAtMs < dCreatedAt,
              );
              if (blockedByQueued || blockedByTurnMismatch || blockedByStaleTs) {
                protectedIds.add(d.dispatchId);
              }
            }
          }

          const effectiveTurnId = turnId;
          const effectiveTurnStartedAtMs = turnStartedAtMs;

          const st = agentStates.get(agentId)!;
          if (ev.asksUser && !isStaleTurnAttempt) {
            if (ev.pauseViaSignal === "attention") {
              st.attentionReason = "asks_user";
            } else if (ev.pauseViaSignal === "permission") {
              st.pendingPermissions = 1;
            }
          } else if (!ev.asksUser && !isStaleTurnAttempt) {
            st.attentionReason = null;
            st.pendingPermissions = 0;
          }
          st.lastActivityAt = nowIso;

          await runtime.handleDispatchedAgentTurnAfter({
            agentId,
            workspaceId: "ws-fuzz",
            outcomeKind: ev.asksUser ? "completed" : ev.outcomeKind,
            stopKind: ev.asksUser ? "asks_user" : ev.outcomeKind,
            asksUser: ev.asksUser,
            asksUserSource: ev.asksUser ? "explicit" : "heuristic",
            attentionReason: ev.asksUser && ev.pauseViaSignal === "attention" ? "asks_user" : null,
            pendingPermissions: ev.asksUser && ev.pauseViaSignal === "permission" ? 1 : 0,
            resultSummary: `turn outcome=${ev.outcomeKind} asksUser=${ev.asksUser}`,
            turnId: effectiveTurnId,
            turnStartedAtMs: effectiveTurnStartedAtMs,
            paseo: mockPaseo,
            nowMs,
          });

          if (isStaleTurnAttempt) {
            for (const id of protectedIds) {
              const after = memoryStore.getBotDispatch(id);
              if (after && after.status !== "running") {
                violations.push({
                  invariant: "stale-turn-never-settles-new-dispatch",
                  detail: `stale turn (turnId=${String(turnId)}, startedAt=${String(turnStartedAtMs)}) settled dispatch ${id} -> ${after.status}`,
                });
              }
            }
          } else if (headMeta) {
            const after = memoryStore.getBotDispatch(head.dispatchId);
            if (
              after?.status === "running" &&
              (ev.asksUser || settlementGuard.isDispatchPaused(head.dispatchId))
            ) {
              headMeta.paused = true;
              // Keep host-side pause signal consistent for restart resilience unless mutant strips it.
              if (
                !mutants.orphanSweepKillsPaused &&
                !st.attentionReason &&
                st.pendingPermissions === 0
              ) {
                st.attentionReason = "asks_user";
              }
            } else if (after && after.status !== "running") {
              headMeta.paused = false;
              pausedBeforeSweep.delete(head.dispatchId);
              if (headMeta.boundTurnId) {
                staleSet.add(headMeta.boundTurnId);
              }
            }
          }
          break;
        }

        case "closeAfter": {
          const agentId = TARGET_AGENTS[ev.agentSlot]!;
          const st = agentStates.get(agentId)!;
          st.status = "closed";
          st.archivedAt = null;
          if (ev.withPauseSignal) {
            st.attentionReason = "asks_user";
            for (const d of tracked) {
              if (d.agentId === agentId) {
                const row = memoryStore.getBotDispatch(d.dispatchId);
                if (row?.status === "running") {
                  pausedBeforeSweep.add(d.dispatchId);
                  d.paused = true;
                }
              }
            }
          } else {
            for (const d of tracked) {
              if (d.agentId === agentId && settlementGuard.isDispatchPaused(d.dispatchId)) {
                pausedBeforeSweep.add(d.dispatchId);
                d.paused = true;
              }
            }
          }
          await runtime.handleDispatchedAgentClosedOrArchived(agentId, mockPaseo, nowMs, {
            reason: "close",
          });
          checkPausedNotKilled();
          break;
        }

        case "archiveAfter": {
          const agentId = TARGET_AGENTS[ev.agentSlot]!;
          const st = agentStates.get(agentId)!;
          st.status = "archived";
          st.archivedAt = nowIso;
          for (const d of tracked) {
            if (d.agentId === agentId) {
              const row = memoryStore.getBotDispatch(d.dispatchId);
              if (row?.status === "running") {
                d.terminatedByArchive = true;
                d.paused = false;
              }
            }
          }
          await runtime.handleDispatchedAgentClosedOrArchived(agentId, mockPaseo, nowMs, {
            reason: "archive",
          });
          break;
        }

        case "orphanSweep": {
          const agentId = TARGET_AGENTS[ev.agentSlot]!;
          const st = agentStates.get(agentId)!;
          st.status = ev.targetState;
          st.archivedAt = ev.targetState === "archived" ? nowIso : null;

          if (
            ev.withPauseSignal &&
            ev.targetState === "closed" &&
            !mutants.orphanSweepKillsPaused
          ) {
            st.attentionReason = "asks_user";
          } else if (mutants.orphanSweepKillsPaused && ev.targetState === "closed") {
            st.attentionReason = null;
            st.pendingPermissions = 0;
          } else if (ev.targetState === "running") {
            st.lastActivityAt = nowIso;
          } else if (ev.afterGrace) {
            // Ensure lastActivityAt is also outside the grace window.
            st.lastActivityAt = new Date(nowMs - SWEEP_CLOSED_GRACE_MS - 1_000).toISOString();
            for (const d of tracked) {
              if (d.agentId === agentId && d.createdAtMs > nowMs - SWEEP_CLOSED_GRACE_MS) {
                nowMs = d.createdAtMs + SWEEP_CLOSED_GRACE_MS + 1_000;
              }
            }
          } else {
            st.lastActivityAt = new Date(nowMs - 500).toISOString();
          }

          if (ev.beforeDaemonRestart) {
            daemonStartedAtMs = nowMs + 1_000;
          }

          // Snapshot dispatches currently paused on this agent before sweeping.
          for (const d of tracked) {
            if (d.agentId !== agentId) continue;
            const row = memoryStore.getBotDispatch(d.dispatchId);
            if (row?.status !== "running") continue;
            if (
              d.paused ||
              settlementGuard.isDispatchPaused(d.dispatchId) ||
              st.attentionReason === "asks_user" ||
              st.pendingPermissions > 0
            ) {
              // Note: archive/missing are explicit host disappearance, not idle close.
              if (ev.targetState === "closed") {
                pausedBeforeSweep.add(d.dispatchId);
                d.paused = true;
              } else if (ev.targetState === "archived" || ev.targetState === "missing") {
                d.terminatedByArchive = true;
                d.paused = false;
              }
            }
          }

          await runtime.sweepOrphanRunningDispatches(mockPaseo, nowMs, {
            liveMap: buildLiveMap(),
            daemonStartedAtMs,
          });

          if (
            ev.targetState === "closed" ||
            ev.targetState === "archived" ||
            ev.targetState === "missing"
          ) {
            checkPausedNotKilled();
            if (ev.afterGrace) {
              for (const d of tracked) {
                if (d.agentId !== agentId) continue;
                const row = memoryStore.getBotDispatch(d.dispatchId);
                if (!row || row.status !== "running") continue;
                if (pausedBeforeSweep.has(d.dispatchId) && ev.targetState === "closed") {
                  continue;
                }
                if (
                  nowMs - Math.max(d.createdAtMs, Date.parse(st.lastActivityAt)) >=
                  SWEEP_CLOSED_GRACE_MS
                ) {
                  violations.push({
                    invariant: "no-dangling-running-after-grace-sweep",
                    detail: `dispatch ${d.dispatchId} stayed running after post-grace orphanSweep (targetState=${ev.targetState})`,
                  });
                }
              }
            }
          }
          break;
        }

        case "callbackRetry": {
          if (ev.failNextSend) {
            failNextSend = true;
          }
          await runtime.retryPendingDispatchCallbacks(mockPaseo, nowMs);
          break;
        }

        case "concurrentRace": {
          const agentId = TARGET_AGENTS[ev.agentSlot]!;
          if (ev.raceMode === "retry_vs_retry") {
            await Promise.all([
              runtime.retryPendingDispatchCallbacks(mockPaseo, nowMs),
              runtime.retryPendingDispatchCallbacks(mockPaseo, nowMs),
            ]);
          } else {
            const active = readRealActive(agentId);
            const head = active[0];
            if (!head) break;
            const st = agentStates.get(agentId)!;
            st.status = "archived";
            st.archivedAt = nowIso;
            for (const d of tracked) {
              if (d.agentId === agentId) {
                const row = memoryStore.getBotDispatch(d.dispatchId);
                if (row?.status === "running") {
                  d.terminatedByArchive = true;
                  d.paused = false;
                }
              }
            }
            await Promise.all([
              runtime.handleDispatchedAgentTurnAfter({
                agentId,
                workspaceId: "ws-fuzz",
                outcomeKind: "completed",
                stopKind: "completed",
                asksUser: false,
                resultSummary: "concurrent turn completion",
                turnId: head.turnId ?? null,
                turnStartedAtMs: nowMs,
                paseo: mockPaseo,
                nowMs,
              }),
              runtime.handleDispatchedAgentClosedOrArchived(agentId, mockPaseo, nowMs, {
                reason: "archive",
              }),
            ]);
          }
          break;
        }

        case "restart": {
          runtime.dispose();
          if (params.reopenDbOnRestart && !params.sharedMemoryStore) {
            while (installedGateRestore.length > 0) {
              installedGateRestore.pop()?.();
            }
            memoryStore.close();
            memoryStore = new BotMemoryStore(params.botStore);
            configureFastTempDb(memoryStore);
            installMemoryMutants(memoryStore);
          }
          settlementGuard = wrapMutatedSettlementGuard(createDispatchSettlementGuard(), mutants);
          daemonStartedAtMs = nowMs;
          runtime = buildRuntime();
          break;
        }
      }

      checkSingleDelivery();
    }

    // Final convergence phase: advance past grace, mark non-paused remaining agents closed,
    // and run orphanSweep. Every non-paused dispatch must converge to a terminal status.
    const stillRunning = memoryStore.listAllRunningDispatches(50);
    if (stillRunning.length > 0) {
      nowMs += SWEEP_CLOSED_GRACE_MS + 5_000;
      for (const agentId of TARGET_AGENTS) {
        const st = agentStates.get(agentId)!;
        const hasPaused = tracked.some(
          (d) =>
            d.agentId === agentId &&
            (d.paused || settlementGuard.isDispatchPaused(d.dispatchId)) &&
            memoryStore.getBotDispatch(d.dispatchId)?.status === "running",
        );
        if (hasPaused) {
          st.status = "closed";
          if (!mutants.orphanSweepKillsPaused) {
            st.attentionReason = "asks_user";
          }
          continue;
        }
        st.status = "closed";
        st.archivedAt = null;
        st.attentionReason = null;
        st.pendingPermissions = 0;
        st.lastActivityAt = new Date(nowMs - SWEEP_CLOSED_GRACE_MS - 1_000).toISOString();
      }
      await runtime.sweepOrphanRunningDispatches(mockPaseo, nowMs, {
        liveMap: buildLiveMap(),
        daemonStartedAtMs,
      });
    }
    // Retry any transiently failed callbacks once more.
    if (
      failNextSend ||
      tracked.some((d) => d.notifyOnComplete && (deliveredCounts.get(d.dispatchId) ?? 0) === 0)
    ) {
      if (memoryStore.listUndeliveredTerminalDispatches({ maxAttempts: 5, limit: 50 }).length > 0) {
        failNextSend = false;
        await runtime.retryPendingDispatchCallbacks(mockPaseo, nowMs + 60_000);
      }
    }

    checkSingleDelivery();
    checkPausedNotKilled();

    for (const item of tracked) {
      const row = memoryStore.getBotDispatch(item.dispatchId);
      if (!row) continue;
      if (item.paused || settlementGuard.isDispatchPaused(item.dispatchId)) {
        continue;
      }
      if (!isTerminalStatus(row.status)) {
        violations.push({
          invariant: "converges-without-uncaught-exception",
          detail: `dispatch ${item.dispatchId} did not converge to terminal status (got ${row.status})`,
        });
      }
    }
  } catch (err) {
    violations.push({
      invariant: "converges-without-uncaught-exception",
      detail: `uncaught exception: ${err instanceof Error ? err.stack || err.message : String(err)}`,
    });
  } finally {
    console.warn = origWarn;
    runtime.dispose();
    while (installedGateRestore.length > 0) {
      installedGateRestore.pop()?.();
    }
    if (memoryStore !== params.sharedMemoryStore) {
      memoryStore.close();
    }
  }

  return { violations, deliveredCounts, tracked };
}

/**
 * Deterministic greedy delta-debugging shrinker: removes single events from the end
 * backward while an invariant violation still reproduces.
 */
async function shrinkFailingSequence(params: {
  botStore: BotStore;
  dataDir: string;
  events: readonly FuzzEvent[];
  mutants?: FuzzFaultMutants;
  sharedMemoryStore?: BotMemoryStore;
  sharedSecretStore?: SecretStore;
}): Promise<{ minimized: FuzzEvent[]; violations: InvariantViolation[] }> {
  const replayParams = (events: readonly FuzzEvent[]) => ({
    botStore: params.botStore,
    dataDir: params.dataDir,
    events,
    mutants: params.mutants,
    sharedMemoryStore: params.sharedMemoryStore,
    sharedSecretStore: params.sharedSecretStore,
    reopenDbOnRestart: false,
  });

  let current = [...params.events];
  const initialViolations = (await runFuzzSequence(replayParams(current))).violations;
  const targetInvariants = new Set(initialViolations.map((v) => v.invariant));
  let lastViolations = initialViolations;

  let changed = true;
  while (changed && current.length > 1) {
    changed = false;
    for (let i = current.length - 1; i >= 0; i -= 1) {
      const candidate = [...current.slice(0, i), ...current.slice(i + 1)];
      const res = await runFuzzSequence(replayParams(candidate));
      const matched = res.violations.filter((v) => targetInvariants.has(v.invariant));
      if (matched.length > 0) {
        current = candidate;
        lastViolations = matched;
        changed = true;
        break;
      }
    }
  }

  return { minimized: current, violations: lastViolations };
}

describe("dispatch state machine deterministic fuzz & invariants", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let sharedMemoryStore: BotMemoryStore;
  let sharedSecretStore: SecretStore;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-dispatch-fuzz-"));
    botStore = new BotStore({ dataDir: tmpDir });
    sharedSecretStore = new SecretStore({ dataDir: tmpDir });
    botStore.upsertBot(
      makeBotDefinition({
        id: SOURCE_BOT_ID,
        name: "Fuzz Bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: SOURCE_AGENT_ID,
      }),
    );
    const rawGetBot = botStore.getBot.bind(botStore);
    const botCache = new Map<string, ReturnType<BotStore["getBot"]>>();
    botStore.getBot = (id: string) => {
      if (botCache.has(id)) {
        return botCache.get(id) ?? null;
      }
      const found = rawGetBot(id);
      botCache.set(id, found);
      return found;
    };
    sharedMemoryStore = new BotMemoryStore(botStore);
    configureFastTempDb(sharedMemoryStore);
    sharedMemoryStore.upsertThread({
      threadId: SOURCE_THREAD_ID,
      botId: SOURCE_BOT_ID,
      agentId: SOURCE_AGENT_ID,
      title: "Fuzz Source Thread",
      kind: "human",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: new Date(BASE_TIME_MS).toISOString(),
      lastActivityAt: new Date(BASE_TIME_MS).toISOString(),
    });
  });

  afterAll(() => {
    sharedMemoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("holds all 5 global invariants across >= 200 deterministic seeds (or FUZZ_SEED)", async () => {
    const envSeedRaw = process.env.FUZZ_SEED?.trim();
    if (envSeedRaw !== undefined && envSeedRaw !== "" && !/^-?\d+$/.test(envSeedRaw)) {
      throw new Error(`Invalid FUZZ_SEED=${envSeedRaw} (expected base-10 integer)`);
    }
    const seeds: number[] =
      envSeedRaw !== undefined && envSeedRaw !== ""
        ? [Number.parseInt(envSeedRaw, 10)]
        : Array.from({ length: 200 }, (_, i) => i + 1);

    const startedAt = Date.now();
    for (const seed of seeds) {
      const events = generateEventSequence(seed);
      const res = await runFuzzSequence({
        botStore,
        dataDir: tmpDir,
        events,
        sharedMemoryStore,
        sharedSecretStore,
        reopenDbOnRestart: false,
      });

      if (res.violations.length > 0) {
        const { minimized, violations } = await shrinkFailingSequence({
          botStore,
          dataDir: tmpDir,
          events,
          sharedMemoryStore,
          sharedSecretStore,
        });
        const formatted = violations.map((v) => `[${v.invariant}] ${v.detail}`).join("\n");
        throw new Error(
          `Dispatch state machine fuzz failed! Reproduce with FUZZ_SEED=${seed}\n` +
            `Violations:\n${formatted}\n` +
            `Minimized event sequence (${minimized.length}/${events.length}):\n` +
            JSON.stringify(minimized, null, 2),
        );
      }
    }

    const elapsedMs = Date.now() - startedAt;
    if (!envSeedRaw) {
      expect(seeds.length).toBeGreaterThanOrEqual(200);
      const budgetMs = process.env.CI ? 10_000 : 5_000;
      expect(elapsedMs).toBeLessThan(budgetMs);
    }
  });

  it("preserves dispatch state across full SQLite close-and-reopen restart", async () => {
    const restartDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-dispatch-reopen-"));
    let mem: BotMemoryStore | null = null;
    let rt1: BotRuntime | null = null;
    let rt2: BotRuntime | null = null;
    try {
      const rBotStore = new BotStore({ dataDir: restartDir });
      const rSecretStore = new SecretStore({ dataDir: restartDir });
      rBotStore.upsertBot(
        makeBotDefinition({
          id: SOURCE_BOT_ID,
          name: "Restart Bot",
          scope: "personal",
          ownerMemberId: "alice",
          teamSlug: null,
          primaryAgentId: SOURCE_AGENT_ID,
        }),
      );

      mem = new BotMemoryStore(rBotStore);
      mem.upsertThread({
        threadId: SOURCE_THREAD_ID,
        botId: SOURCE_BOT_ID,
        agentId: SOURCE_AGENT_ID,
        title: "Restart Source",
        kind: "human",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: new Date(BASE_TIME_MS).toISOString(),
        lastActivityAt: new Date(BASE_TIME_MS).toISOString(),
      });

      const delivered: string[] = [];
      const agentStatus: Record<string, { status: string; attentionReason: string | null }> = {
        ag_r_done: { status: "idle", attentionReason: null },
        ag_r_paused: { status: "closed", attentionReason: "asks_user" },
        ag_r_orphan: { status: "closed", attentionReason: null },
      };

      const makePaseo = (): PaseoApi =>
        ({
          agents: {
            list: async () => [],
            ref: (id: string) => ({
              id,
              current: () =>
                id === SOURCE_AGENT_ID
                  ? { id, status: "idle", archivedAt: null }
                  : {
                      id,
                      status: agentStatus[id]?.status ?? "closed",
                      archivedAt: null,
                      attentionReason: agentStatus[id]?.attentionReason ?? null,
                      pendingPermissions: 0,
                      lastActivityAt: new Date(BASE_TIME_MS).toISOString(),
                    },
              refresh: async () => ({
                agent:
                  id === SOURCE_AGENT_ID
                    ? { id, status: "idle", archivedAt: null }
                    : {
                        id,
                        status: agentStatus[id]?.status ?? "closed",
                        archivedAt: null,
                        attentionReason: agentStatus[id]?.attentionReason ?? null,
                        pendingPermissions: 0,
                        lastActivityAt: new Date(BASE_TIME_MS).toISOString(),
                      },
              }),
              send: async (text: string) => {
                const hit = text.match(DISPATCH_ID_RE);
                if (hit?.[1]) delivered.push(hit[1]);
              },
              timeline: { refetch: async () => ({ entries: [] }) },
            }),
          },
        }) as unknown as PaseoApi;

      const paseo = makePaseo();
      rt1 = new BotRuntime({
        botStore: rBotStore,
        memoryStore: mem,
        secretStore: rSecretStore,
        getHostId: () => "fuzz-host",
        getRosterMembers: () => [],
        daemonStartedAtMs: BASE_TIME_MS,
        getPaseo: () => paseo,
        settlementGuard: createDispatchSettlementGuard(),
        callbackTimers: NOOP_TIMERS,
      });

      const doneDsp = mem.createBotDispatch({
        sourceBotId: SOURCE_BOT_ID,
        sourceThreadId: SOURCE_THREAD_ID,
        targetAgentId: "ag_r_done",
        workspaceId: "ws-r",
        action: "send",
        promptPreview: "done before restart",
        notifyOnComplete: true,
        createdAt: new Date(BASE_TIME_MS).toISOString(),
      });
      const pausedDsp = mem.createBotDispatch({
        sourceBotId: SOURCE_BOT_ID,
        sourceThreadId: SOURCE_THREAD_ID,
        targetAgentId: "ag_r_paused",
        workspaceId: "ws-r",
        action: "send",
        promptPreview: "paused before restart",
        notifyOnComplete: true,
        createdAt: new Date(BASE_TIME_MS).toISOString(),
      });
      const orphanDsp = mem.createBotDispatch({
        sourceBotId: SOURCE_BOT_ID,
        sourceThreadId: SOURCE_THREAD_ID,
        targetAgentId: "ag_r_orphan",
        workspaceId: "ws-r",
        action: "send",
        promptPreview: "orphan across restart",
        notifyOnComplete: true,
        createdAt: new Date(BASE_TIME_MS).toISOString(),
      });

      await rt1.handleDispatchedAgentTurnAfter({
        agentId: "ag_r_done",
        dispatchId: doneDsp.dispatchId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "finished",
        paseo,
        nowMs: BASE_TIME_MS + 100,
      });
      await rt1.handleDispatchedAgentTurnAfter({
        agentId: "ag_r_paused",
        dispatchId: pausedDsp.dispatchId,
        outcomeKind: "completed",
        stopKind: "asks_user",
        asksUser: true,
        asksUserSource: "explicit",
        attentionReason: "asks_user",
        resultSummary: "waiting on human",
        paseo,
        nowMs: BASE_TIME_MS + 120,
      });

      // Full SQLite close & reopen.
      rt1.dispose();
      rt1 = null;
      mem.close();
      mem = null;

      mem = new BotMemoryStore(rBotStore);
      rt2 = new BotRuntime({
        botStore: rBotStore,
        memoryStore: mem,
        secretStore: rSecretStore,
        getHostId: () => "fuzz-host",
        getRosterMembers: () => [],
        daemonStartedAtMs: BASE_TIME_MS + 1_000,
        getPaseo: () => paseo,
        settlementGuard: createDispatchSettlementGuard(),
        callbackTimers: NOOP_TIMERS,
      });

      const liveMap = new Map<string, SweepLiveAgentInfo>([
        [
          SOURCE_AGENT_ID,
          {
            id: SOURCE_AGENT_ID,
            parentAgentId: null,
            status: "idle",
            archivedAt: null,
            lastActivityAt: new Date(BASE_TIME_MS + SWEEP_CLOSED_GRACE_MS + 5_000).toISOString(),
            pendingPermissions: 0,
            waitingOn: 0,
            localWaitingOn: 0,
          },
        ],
        [
          "ag_r_paused",
          {
            id: "ag_r_paused",
            parentAgentId: null,
            status: "closed",
            archivedAt: null,
            lastActivityAt: new Date(BASE_TIME_MS).toISOString(),
            pendingPermissions: 0,
            waitingOn: 0,
            localWaitingOn: 0,
          },
        ],
        [
          "ag_r_orphan",
          {
            id: "ag_r_orphan",
            parentAgentId: null,
            status: "closed",
            archivedAt: null,
            lastActivityAt: new Date(BASE_TIME_MS).toISOString(),
            pendingPermissions: 0,
            waitingOn: 0,
            localWaitingOn: 0,
          },
        ],
      ]);

      await rt2.sweepOrphanRunningDispatches(paseo, BASE_TIME_MS + SWEEP_CLOSED_GRACE_MS + 5_000, {
        liveMap,
      });
      await rt2.retryPendingDispatchCallbacks(paseo, BASE_TIME_MS + SWEEP_CLOSED_GRACE_MS + 60_000);

      expect(mem.getBotDispatch(doneDsp.dispatchId)?.status).toBe("completed");
      expect(delivered.filter((id) => id === doneDsp.dispatchId)).toHaveLength(1);
      expect(mem.getBotDispatch(pausedDsp.dispatchId)?.status).toBe("running");
      expect(mem.getBotDispatch(orphanDsp.dispatchId)?.status).toBe("closed");
    } finally {
      rt1?.dispose();
      rt2?.dispose();
      mem?.close();
      fs.rmSync(restartDir, { recursive: true, force: true });
    }
  });

  it("detects all 3 injected fault mutants via the 5 invariant validators", async () => {
    // Mutant 1: broken one-shot delivery deduplication (claimBotDispatchDelivery always returns true)
    // Driven directly through runFuzzSequence: initial delivery fails transiently, leaving
    // callback_delivered = 0, then two concurrent retryPendingDispatchCallbacks calls race.
    const duplicateDeliveryEvents: FuzzEvent[] = [
      {
        kind: "createDispatch",
        slot: 1,
        agentSlot: 0,
        action: "send",
        notifyOnComplete: true,
        queueBehindActive: false,
        dtMs: 50,
      },
      { kind: "turnBefore", agentSlot: 0, turnSeq: 1, dtMs: 20 },
      { kind: "callbackRetry", failNextSend: true, dtMs: 10 },
      {
        kind: "turnAfter",
        agentSlot: 0,
        turnMode: "bound",
        staleTimestamp: false,
        outcomeKind: "completed",
        asksUser: false,
        pauseViaSignal: "explicit",
        dtMs: 50,
      },
      {
        kind: "concurrentRace",
        agentSlot: 0,
        raceMode: "retry_vs_retry",
        dtMs: 60_000,
      },
    ];
    const mutant1Res = await runFuzzSequence({
      botStore,
      dataDir: tmpDir,
      events: duplicateDeliveryEvents,
      mutants: { breakOneShotClaim: true },
      sharedMemoryStore,
      sharedSecretStore,
    });
    expect(mutant1Res.violations.some((v) => v.invariant === "single-terminal-delivery")).toBe(
      true,
    );
    // Sanity check: unmodified sequence passes cleanly (and sharedMemoryStore claim gate was restored).
    const cleanM1 = await runFuzzSequence({
      botStore,
      dataDir: tmpDir,
      events: duplicateDeliveryEvents,
      sharedMemoryStore,
      sharedSecretStore,
    });
    expect(cleanM1.violations).toEqual([]);

    // Mutant 2: orphanSweep ignores paused state and kills paused dispatch
    const pausedSweepEvents: FuzzEvent[] = [
      {
        kind: "createDispatch",
        slot: 1,
        agentSlot: 0,
        action: "send",
        notifyOnComplete: true,
        queueBehindActive: false,
        dtMs: 50,
      },
      { kind: "turnBefore", agentSlot: 0, turnSeq: 1, dtMs: 20 },
      {
        kind: "turnAfter",
        agentSlot: 0,
        turnMode: "bound",
        staleTimestamp: false,
        outcomeKind: "completed",
        asksUser: true,
        pauseViaSignal: "explicit",
        dtMs: 50,
      },
      {
        kind: "orphanSweep",
        agentSlot: 0,
        targetState: "closed",
        afterGrace: true,
        beforeDaemonRestart: false,
        withPauseSignal: true,
        dtMs: SWEEP_CLOSED_GRACE_MS + 2_000,
      },
    ];
    const mutant2Res = await runFuzzSequence({
      botStore,
      dataDir: tmpDir,
      events: pausedSweepEvents,
      mutants: { orphanSweepKillsPaused: true },
      sharedMemoryStore,
      sharedSecretStore,
    });
    expect(
      mutant2Res.violations.some((v) => v.invariant === "paused-never-killed-by-orphan-sweep"),
    ).toBe(true);
    const cleanM2 = await runFuzzSequence({
      botStore,
      dataDir: tmpDir,
      events: pausedSweepEvents,
      sharedMemoryStore,
      sharedSecretStore,
    });
    expect(cleanM2.violations).toEqual([]);

    // Mutant 3: stale turnId settles newer queued dispatch (injected at memoryStore seam)
    const staleTurnEvents: FuzzEvent[] = [
      {
        kind: "createDispatch",
        slot: 1,
        agentSlot: 0,
        action: "send",
        notifyOnComplete: true,
        queueBehindActive: false,
        dtMs: 50,
      },
      { kind: "turnBefore", agentSlot: 0, turnSeq: 1, dtMs: 20 },
      {
        kind: "createDispatch",
        slot: 2,
        agentSlot: 0,
        action: "send",
        notifyOnComplete: true,
        queueBehindActive: true,
        dtMs: 50,
      },
      {
        kind: "turnAfter",
        agentSlot: 0,
        turnMode: "bound",
        staleTimestamp: false,
        outcomeKind: "completed",
        asksUser: false,
        pauseViaSignal: "explicit",
        dtMs: 50,
      },
      {
        kind: "turnAfter",
        agentSlot: 0,
        turnMode: "stale_old",
        staleTimestamp: true,
        outcomeKind: "completed",
        asksUser: false,
        pauseViaSignal: "explicit",
        dtMs: 50,
      },
    ];
    const mutant3Res = await runFuzzSequence({
      botStore,
      dataDir: tmpDir,
      events: staleTurnEvents,
      mutants: { allowStaleTurnSettlement: true },
      sharedMemoryStore,
      sharedSecretStore,
    });
    expect(
      mutant3Res.violations.some((v) => v.invariant === "stale-turn-never-settles-new-dispatch"),
    ).toBe(true);
    const cleanM3 = await runFuzzSequence({
      botStore,
      dataDir: tmpDir,
      events: staleTurnEvents,
      sharedMemoryStore,
      sharedSecretStore,
    });
    expect(cleanM3.violations).toEqual([]);

    // Shrinker self-test: redundant noise events around Mutant 2 are removed while locking target invariant.
    const noisyMutant2Events: FuzzEvent[] = [
      {
        kind: "createDispatch",
        slot: 9,
        agentSlot: 1,
        action: "create",
        notifyOnComplete: false,
        queueBehindActive: false,
        dtMs: 10,
      },
      pausedSweepEvents[0]!,
      { kind: "turnBefore", agentSlot: 1, turnSeq: 99, dtMs: 15 },
      pausedSweepEvents[1]!,
      { kind: "restart", dtMs: 100 },
      pausedSweepEvents[2]!,
      { kind: "callbackRetry", failNextSend: false, dtMs: 500 },
      pausedSweepEvents[3]!,
    ];
    const shrunk = await shrinkFailingSequence({
      botStore,
      dataDir: tmpDir,
      events: noisyMutant2Events,
      mutants: { orphanSweepKillsPaused: true },
      sharedMemoryStore,
      sharedSecretStore,
    });
    expect(shrunk.minimized.length).toBeLessThan(noisyMutant2Events.length);
    expect(
      shrunk.violations.every((v) => v.invariant === "paused-never-killed-by-orphan-sweep"),
    ).toBe(true);
  });
});
