import type {
  RoutingQualityDimension,
  RoutingQualityMetricEntry,
  RoutingQualitySignalSnapshot,
  RoutingQualityStatus,
  RoutingQualityWindow,
} from "../shared/contracts.js";
import type { BotMemoryStore } from "./bot-memory.js";
import type { DispatchTurnUsageRow, UsageLedger } from "./usage-ledger.js";

export const ROUTING_QUALITY_AUDIT_ACTION = "bot.routing.quality_degraded";
export const DEFAULT_QUALITY_MIN_SAMPLES = 5;
export const DEFAULT_QUALITY_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
export const DEFAULT_QUALITY_MAX_DISPATCHES = 1000;
export const DEFAULT_SILENT_ABNORMAL_RATE_THRESHOLD = 0.4;
export const DEFAULT_REWORK_FAILURE_RATE_THRESHOLD = 0.4;
export const DEFAULT_COMBINED_ABNORMAL_RATE_THRESHOLD = 0.5;
const MAX_ALERT_CACHE_ENTRIES = 500;

export const QUALITY_WINDOW_MS: Readonly<Record<RoutingQualityWindow, number>> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};

const SILENT_STOP_MARKER_PATTERN = /^\s*\[(?:silent_stop|unfinished_stop)\]/i;

export interface RoutingQualityThresholds {
  /** Minimum terminal dispatch sample count before emitting healthy/degraded. Enforces N >= 5 when >= 5. */
  readonly minSamples?: number;
  readonly silentAbnormalRateThreshold?: number;
  readonly reworkFailureRateThreshold?: number;
  readonly combinedAbnormalRateThreshold?: number;
}

export interface RoutingQualityDegradedAlert {
  readonly action: typeof ROUTING_QUALITY_AUDIT_ACTION;
  readonly window: RoutingQualityWindow;
  readonly dimension: RoutingQualityDimension;
  readonly key: string;
  readonly entry: RoutingQualityMetricEntry;
  readonly triggeredAt: string;
}

export interface RoutingQualityMemorySource {
  listTerminalDispatchesSince: BotMemoryStore["listTerminalDispatchesSince"];
}

export interface RoutingQualityUsageSource {
  lookupTurnEventsForDispatches: UsageLedger["lookupTurnEventsForDispatches"];
  recordAuditEvent?: UsageLedger["recordAuditEvent"];
}

export interface EvaluateRoutingQualityOptions {
  readonly memoryStore: RoutingQualityMemorySource;
  readonly usageLedger: RoutingQualityUsageSource;
  readonly window?: RoutingQualityWindow;
  readonly nowMs?: number;
  readonly maxDispatches?: number;
  readonly thresholds?: RoutingQualityThresholds;
  readonly sourceBotIds?: readonly string[];
}

export interface RoutingQualityMonitorOptions {
  readonly memoryStore: RoutingQualityMemorySource;
  readonly usageLedger: RoutingQualityUsageSource;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly maxDispatches?: number;
  readonly thresholds?: RoutingQualityThresholds;
  readonly onDegradedAlert?: (alert: RoutingQualityDegradedAlert) => void;
}

interface MetricAccumulator {
  dimension: RoutingQualityDimension;
  key: string;
  provider: string | null;
  model: string | null;
  recipeId: string | null;
  recipeVersion: string | null;
  sampleCount: number;
  silentAbnormalCount: number;
  reworkFailureCount: number;
  combinedAbnormalCount: number;
  turnCount: number;
  turnDurationSumMs: number;
  toolCallCountSum: number;
}

function roundRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

function formatPct(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}

function normalizeMaxDispatches(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1, Math.min(2000, Math.floor(value)))
    : DEFAULT_QUALITY_MAX_DISPATCHES;
}

function resolveThresholds(raw?: RoutingQualityThresholds): {
  minSamples: number;
  silentAbnormalRateThreshold: number;
  reworkFailureRateThreshold: number;
  combinedAbnormalRateThreshold: number;
} {
  // Floor minSamples at DEFAULT_QUALITY_MIN_SAMPLES (5) to prevent small-sample false alarms.
  const rawMinSamples =
    typeof raw?.minSamples === "number" && Number.isFinite(raw.minSamples)
      ? raw.minSamples
      : DEFAULT_QUALITY_MIN_SAMPLES;
  const minSamples = Math.max(DEFAULT_QUALITY_MIN_SAMPLES, Math.floor(rawMinSamples));
  const clampRate = (value: number | undefined, fallback: number) =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.max(0.01, Math.min(1, value))
      : fallback;
  return {
    minSamples,
    silentAbnormalRateThreshold: clampRate(
      raw?.silentAbnormalRateThreshold,
      DEFAULT_SILENT_ABNORMAL_RATE_THRESHOLD,
    ),
    reworkFailureRateThreshold: clampRate(
      raw?.reworkFailureRateThreshold,
      DEFAULT_REWORK_FAILURE_RATE_THRESHOLD,
    ),
    combinedAbnormalRateThreshold: clampRate(
      raw?.combinedAbnormalRateThreshold,
      DEFAULT_COMBINED_ABNORMAL_RATE_THRESHOLD,
    ),
  };
}

function buildModelKey(
  providerRaw: string,
  modelRaw: string | null,
): {
  key: string;
  provider: string;
  model: string | null;
} {
  const provider = providerRaw.trim() || "unknown";
  const model = modelRaw?.trim() || null;
  if (!model || provider.includes("/")) {
    return { key: provider, provider, model };
  }
  return { key: `${provider}/${model}`, provider, model };
}

function buildRecipeKey(recipeId: string, recipeVersion: string | null): string {
  return recipeVersion ? `${recipeId}@${recipeVersion}` : recipeId;
}

function isSilentAbnormalTurn(turn: DispatchTurnUsageRow): boolean {
  if (turn.asksUser === true) return false;
  return turn.stopKind === "silent" || turn.stopKind === "unfinished";
}

function isFailedTurn(turn: DispatchTurnUsageRow): boolean {
  return turn.outcome === "failed" || turn.stopKind === "failed";
}

function finalizeBucket(
  acc: MetricAccumulator,
  thresholds: ReturnType<typeof resolveThresholds>,
): RoutingQualityMetricEntry {
  const silentAbnormalRate = roundRate(acc.silentAbnormalCount, acc.sampleCount);
  const reworkFailureRate = roundRate(acc.reworkFailureCount, acc.sampleCount);
  const combinedAbnormalRate = roundRate(acc.combinedAbnormalCount, acc.sampleCount);
  const avgTurnDurationMs =
    acc.turnCount > 0 ? Math.round(acc.turnDurationSumMs / acc.turnCount) : null;
  const avgToolCallCount =
    acc.turnCount > 0 ? Math.round((acc.toolCallCountSum / acc.turnCount) * 100) / 100 : null;

  let status: RoutingQualityStatus;
  const reasons: string[] = [];
  if (acc.sampleCount < thresholds.minSamples) {
    status = "insufficient_data";
    reasons.push(`insufficient_samples (${acc.sampleCount}/${thresholds.minSamples})`);
  } else {
    if (silentAbnormalRate >= thresholds.silentAbnormalRateThreshold) {
      reasons.push(
        `silent_abnormal_rate ${formatPct(silentAbnormalRate)} (${acc.silentAbnormalCount}/${acc.sampleCount} >= ${formatPct(thresholds.silentAbnormalRateThreshold)})`,
      );
    }
    if (reworkFailureRate >= thresholds.reworkFailureRateThreshold) {
      reasons.push(
        `rework_failure_rate ${formatPct(reworkFailureRate)} (${acc.reworkFailureCount}/${acc.sampleCount} >= ${formatPct(thresholds.reworkFailureRateThreshold)})`,
      );
    }
    if (reasons.length === 0 && combinedAbnormalRate >= thresholds.combinedAbnormalRateThreshold) {
      reasons.push(
        `combined_abnormal_rate ${formatPct(combinedAbnormalRate)} (${acc.combinedAbnormalCount}/${acc.sampleCount} >= ${formatPct(thresholds.combinedAbnormalRateThreshold)})`,
      );
    }
    status = reasons.length > 0 ? "degraded" : "healthy";
  }

  return {
    dimension: acc.dimension,
    key: acc.key,
    ...(acc.dimension === "model" ? { provider: acc.provider, model: acc.model } : {}),
    ...(acc.dimension === "recipe"
      ? { recipeId: acc.recipeId, recipeVersion: acc.recipeVersion }
      : {}),
    status,
    sampleCount: acc.sampleCount,
    minSamples: thresholds.minSamples,
    silentAbnormalCount: acc.silentAbnormalCount,
    silentAbnormalRate,
    reworkFailureCount: acc.reworkFailureCount,
    reworkFailureRate,
    combinedAbnormalCount: acc.combinedAbnormalCount,
    combinedAbnormalRate,
    // `turn_events` only stores whole-turn `duration_ms` and `tool_call_count`, not per-tool latency.
    avgToolDurationMs: null,
    avgTurnDurationMs,
    avgToolCallCount,
    reasons,
  };
}

const STATUS_SORT_ORDER: Readonly<Record<RoutingQualityStatus, number>> = {
  degraded: 0,
  healthy: 1,
  insufficient_data: 2,
};

function compareMetricEntries(a: RoutingQualityMetricEntry, b: RoutingQualityMetricEntry): number {
  const statusDiff = STATUS_SORT_ORDER[a.status] - STATUS_SORT_ORDER[b.status];
  if (statusDiff !== 0) return statusDiff;
  if (b.combinedAbnormalRate !== a.combinedAbnormalRate) {
    return b.combinedAbnormalRate - a.combinedAbnormalRate;
  }
  if (b.sampleCount !== a.sampleCount) {
    return b.sampleCount - a.sampleCount;
  }
  return a.key.localeCompare(b.key);
}

/**
 * Computes read-only local routing quality health signals from `v18` `bot_dispatches`
 * joined with exact `turn_events` (`dispatch_id` first, then `(agent_id, turn_id)`).
 * Never guesses joins by timestamp window, never writes to SQLite, and never touches Hub.
 */
export function evaluateRoutingQualitySignals(
  options: EvaluateRoutingQualityOptions,
): RoutingQualitySignalSnapshot {
  const window: RoutingQualityWindow = options.window ?? "24h";
  const nowMs = options.nowMs ?? Date.now();
  const sinceIso = new Date(nowMs - QUALITY_WINDOW_MS[window]).toISOString();
  const generatedAt = new Date(nowMs).toISOString();
  const thresholds = resolveThresholds(options.thresholds);
  const maxDispatches = normalizeMaxDispatches(options.maxDispatches);

  const normalizedSourceBotIds =
    options.sourceBotIds !== undefined
      ? Array.from(
          new Set(
            options.sourceBotIds
              .filter((id): id is string => typeof id === "string")
              .map((id) => id.trim())
              .filter(Boolean),
          ),
        )
      : undefined;
  const emptySnapshot = (): RoutingQualitySignalSnapshot => ({
    generatedAt,
    window,
    sinceIso,
    minSamples: thresholds.minSamples,
    totalDispatches: 0,
    joinedDispatches: 0,
    models: [],
    recipes: [],
    degradedCount: 0,
  });

  if (normalizedSourceBotIds !== undefined && normalizedSourceBotIds.length === 0) {
    return emptySnapshot();
  }

  const dispatches =
    normalizedSourceBotIds !== undefined
      ? options.memoryStore.listTerminalDispatchesSince(sinceIso, maxDispatches, {
          sourceBotIds: normalizedSourceBotIds,
        })
      : options.memoryStore.listTerminalDispatchesSince(sinceIso, maxDispatches);
  if (dispatches.length === 0) {
    return emptySnapshot();
  }

  const dispatchIds = dispatches.map((d) => d.dispatchId).filter(Boolean);
  const primaryLookup = options.usageLedger.lookupTurnEventsForDispatches({ dispatchIds });

  const fallbackPairs: Array<{ agentId: string; turnId: string }> = [];
  for (const dispatch of dispatches) {
    const direct = primaryLookup.byDispatchId.get(dispatch.dispatchId);
    if (direct && direct.length > 0) continue;
    if (dispatch.targetAgentId && dispatch.turnId) {
      fallbackPairs.push({ agentId: dispatch.targetAgentId, turnId: dispatch.turnId });
    }
  }
  const fallbackLookup =
    fallbackPairs.length > 0
      ? options.usageLedger.lookupTurnEventsForDispatches({ agentTurns: fallbackPairs })
      : null;

  const modelBuckets = new Map<string, MetricAccumulator>();
  const recipeBuckets = new Map<string, MetricAccumulator>();
  let joinedDispatches = 0;

  const recordInto = (
    map: Map<string, MetricAccumulator>,
    init: Omit<
      MetricAccumulator,
      | "sampleCount"
      | "silentAbnormalCount"
      | "reworkFailureCount"
      | "combinedAbnormalCount"
      | "turnCount"
      | "turnDurationSumMs"
      | "toolCallCountSum"
    >,
    flags: { silentAbnormal: boolean; reworkFailure: boolean },
    turns: readonly DispatchTurnUsageRow[],
  ) => {
    let acc = map.get(init.key);
    if (!acc) {
      acc = {
        ...init,
        sampleCount: 0,
        silentAbnormalCount: 0,
        reworkFailureCount: 0,
        combinedAbnormalCount: 0,
        turnCount: 0,
        turnDurationSumMs: 0,
        toolCallCountSum: 0,
      };
      map.set(init.key, acc);
    }
    acc.sampleCount += 1;
    if (flags.silentAbnormal) acc.silentAbnormalCount += 1;
    if (flags.reworkFailure) acc.reworkFailureCount += 1;
    if (flags.silentAbnormal || flags.reworkFailure) acc.combinedAbnormalCount += 1;
    for (const turn of turns) {
      acc.turnCount += 1;
      acc.turnDurationSumMs += Math.max(0, turn.durationMs || 0);
      acc.toolCallCountSum += Math.max(0, turn.toolCallCount || 0);
    }
  };

  for (const dispatch of dispatches) {
    const directTurns = primaryLookup.byDispatchId.get(dispatch.dispatchId);
    const pairTurns =
      !directTurns?.length && fallbackLookup && dispatch.targetAgentId && dispatch.turnId
        ? fallbackLookup.byAgentTurn
            .get(`${dispatch.targetAgentId}\0${dispatch.turnId}`)
            ?.filter((row) => row.dispatchId === null || row.dispatchId === dispatch.dispatchId)
        : undefined;
    const turns = directTurns && directTurns.length > 0 ? directTurns : (pairTurns ?? []);
    if (turns.length > 0) {
      joinedDispatches += 1;
    }

    const silentAbnormal =
      (dispatch.status === "failed" &&
        dispatch.resultSummary !== null &&
        SILENT_STOP_MARKER_PATTERN.test(dispatch.resultSummary)) ||
      turns.some(isSilentAbnormalTurn);
    const reworkFailure =
      dispatch.reviewOutcome === "fail" ||
      dispatch.reviewOutcome === "rework" ||
      dispatch.status === "failed" ||
      turns.some(isFailedTurn);
    const flags = { silentAbnormal, reworkFailure };

    if (turns.length > 0) {
      const latestTurn = turns[turns.length - 1]!;
      const modelRef = buildModelKey(latestTurn.provider, latestTurn.model);
      recordInto(
        modelBuckets,
        {
          dimension: "model",
          key: modelRef.key,
          provider: modelRef.provider,
          model: modelRef.model,
          recipeId: null,
          recipeVersion: null,
        },
        flags,
        turns,
      );
    }

    if (dispatch.recipeId) {
      const recipeKey = buildRecipeKey(dispatch.recipeId, dispatch.recipeVersion);
      recordInto(
        recipeBuckets,
        {
          dimension: "recipe",
          key: recipeKey,
          provider: null,
          model: null,
          recipeId: dispatch.recipeId,
          recipeVersion: dispatch.recipeVersion,
        },
        flags,
        turns,
      );
    }
  }

  const models = Array.from(modelBuckets.values())
    .map((acc) => finalizeBucket(acc, thresholds))
    .sort(compareMetricEntries);
  const recipes = Array.from(recipeBuckets.values())
    .map((acc) => finalizeBucket(acc, thresholds))
    .sort(compareMetricEntries);
  const degradedCount =
    models.filter((entry) => entry.status === "degraded").length +
    recipes.filter((entry) => entry.status === "degraded").length;

  return {
    generatedAt,
    window,
    sinceIso,
    minSamples: thresholds.minSamples,
    totalDispatches: dispatches.length,
    joinedDispatches,
    models,
    recipes,
    degradedCount,
  };
}

/**
 * Stateful monitor wrapper that adds per-`(window, dimension, key)` alert debouncing
 * and emits `bot.routing.quality_degraded` via `usageLedger.recordAuditEvent` and/or callback.
 */
export class RoutingQualityMonitor {
  private readonly memoryStore: RoutingQualityMemorySource;
  private readonly usageLedger: RoutingQualityUsageSource;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly maxDispatches: number;
  private readonly thresholds?: RoutingQualityThresholds;
  private readonly onDegradedAlert?: (alert: RoutingQualityDegradedAlert) => void;
  private readonly lastAlertAtByKey = new Map<string, number>();

  constructor(options: RoutingQualityMonitorOptions) {
    this.memoryStore = options.memoryStore;
    this.usageLedger = options.usageLedger;
    this.now = options.now ?? (() => Date.now());
    this.cooldownMs =
      typeof options.cooldownMs === "number" && Number.isFinite(options.cooldownMs)
        ? Math.max(0, options.cooldownMs)
        : DEFAULT_QUALITY_ALERT_COOLDOWN_MS;
    this.maxDispatches = normalizeMaxDispatches(options.maxDispatches);
    this.thresholds = options.thresholds;
    this.onDegradedAlert = options.onDegradedAlert;
  }

  /** Strictly read-only evaluation with zero alert or audit side effects. */
  inspect(window: RoutingQualityWindow = "24h"): RoutingQualitySignalSnapshot {
    return evaluateRoutingQualitySignals({
      memoryStore: this.memoryStore,
      usageLedger: this.usageLedger,
      window,
      nowMs: this.now(),
      maxDispatches: this.maxDispatches,
      thresholds: this.thresholds,
    });
  }

  /** Evaluates quality signals and emits debounced `bot.routing.quality_degraded` alerts. */
  evaluateAndAlert(window: RoutingQualityWindow = "24h"): {
    snapshot: RoutingQualitySignalSnapshot;
    emittedAlerts: RoutingQualityDegradedAlert[];
  } {
    const nowMs = this.now();
    const snapshot = evaluateRoutingQualitySignals({
      memoryStore: this.memoryStore,
      usageLedger: this.usageLedger,
      window,
      nowMs,
      maxDispatches: this.maxDispatches,
      thresholds: this.thresholds,
    });

    const emittedAlerts: RoutingQualityDegradedAlert[] = [];
    const triggeredAt = new Date(nowMs).toISOString();

    for (const entry of [...snapshot.models, ...snapshot.recipes]) {
      if (entry.status !== "degraded") continue;
      const dedupeKey = `${window}:${entry.dimension}:${entry.key}`;
      const lastAt = this.lastAlertAtByKey.get(dedupeKey);
      if (lastAt !== undefined && nowMs - lastAt < this.cooldownMs) {
        continue;
      }
      this.rememberAlert(dedupeKey, nowMs);
      const alert: RoutingQualityDegradedAlert = {
        action: ROUTING_QUALITY_AUDIT_ACTION,
        window,
        dimension: entry.dimension,
        key: entry.key,
        entry,
        triggeredAt,
      };
      emittedAlerts.push(alert);

      try {
        this.usageLedger.recordAuditEvent?.({
          category: "policy_guard",
          action: ROUTING_QUALITY_AUDIT_ACTION,
          riskLevel: "medium",
          actorSource: "system",
          actorId: "routing-quality-signal",
          summary: `Routing quality degraded (${window} ${entry.dimension}:${entry.key}): ${entry.reasons.join("; ")}`,
          detail: JSON.stringify({
            window,
            dimension: entry.dimension,
            key: entry.key,
            sampleCount: entry.sampleCount,
            silentAbnormalCount: entry.silentAbnormalCount,
            silentAbnormalRate: entry.silentAbnormalRate,
            reworkFailureCount: entry.reworkFailureCount,
            reworkFailureRate: entry.reworkFailureRate,
            combinedAbnormalCount: entry.combinedAbnormalCount,
            combinedAbnormalRate: entry.combinedAbnormalRate,
            avgToolDurationMs: entry.avgToolDurationMs,
            avgTurnDurationMs: entry.avgTurnDurationMs,
            avgToolCallCount: entry.avgToolCallCount,
            reasons: entry.reasons,
          }),
          referenceNowMs: nowMs,
        });
      } catch {
        // Non-fatal: audit failures must not break routing inspection or caller loops.
      }
      this.onDegradedAlert?.(alert);
    }

    return { snapshot, emittedAlerts };
  }

  private rememberAlert(key: string, tsMs: number): void {
    this.lastAlertAtByKey.delete(key);
    this.lastAlertAtByKey.set(key, tsMs);
    while (this.lastAlertAtByKey.size > MAX_ALERT_CACHE_ENTRIES) {
      const oldest = this.lastAlertAtByKey.keys().next().value;
      if (oldest === undefined) break;
      this.lastAlertAtByKey.delete(oldest);
    }
  }
}

export interface RankCandidatesWithQualityOptions<T> {
  /** Opt-in switch; defaults to `false` so existing routing order is never altered unexpectedly. */
  readonly enabled?: boolean;
  readonly healthByKey:
    | ReadonlyMap<string, RoutingQualityStatus>
    | Readonly<Record<string, RoutingQualityStatus>>;
  readonly getKey?: (candidate: T) => string;
  readonly getTier?: (candidate: T) => string | undefined;
}

/**
 * Pure opt-in within-tier soft demotion helper.
 * - When `enabled !== true`: returns candidates in exact original order.
 * - When `enabled === true` and `candidates.length > 1`: moves `degraded` candidates after
 *   non-degraded ones strictly within each tier slot, preserving relative order and never
 *   blocking or removing a sole model.
 */
export function rankCandidatesWithQualitySignal<T>(
  candidates: readonly T[],
  options: RankCandidatesWithQualityOptions<T>,
): T[] {
  if (options.enabled !== true || candidates.length <= 1) {
    return [...candidates];
  }
  const getKey =
    options.getKey ??
    ((cand: T) =>
      typeof cand === "string"
        ? cand
        : String(
            (cand as { spec?: unknown; key?: unknown }).spec ??
              (cand as { key?: unknown }).key ??
              "",
          ));
  const getTier =
    options.getTier ??
    ((cand: T) =>
      typeof cand === "object" && cand !== null
        ? ((cand as { tier?: string | null }).tier ?? undefined)
        : undefined);
  const lookupStatus = (key: string): RoutingQualityStatus | undefined =>
    options.healthByKey instanceof Map
      ? options.healthByKey.get(key)
      : (options.healthByKey as Readonly<Record<string, RoutingQualityStatus>>)[key];

  const tierIndices = new Map<string, number[]>();
  for (let i = 0; i < candidates.length; i += 1) {
    const tierKey = getTier(candidates[i]!)?.trim() || "__default__";
    const list = tierIndices.get(tierKey);
    if (list) {
      list.push(i);
    } else {
      tierIndices.set(tierKey, [i]);
    }
  }

  const out = [...candidates];
  for (const indices of tierIndices.values()) {
    if (indices.length <= 1) continue;
    const healthyOrUnknown: T[] = [];
    const degraded: T[] = [];
    for (const idx of indices) {
      const cand = candidates[idx]!;
      if (lookupStatus(getKey(cand)) === "degraded") {
        degraded.push(cand);
      } else {
        healthyOrUnknown.push(cand);
      }
    }
    if (degraded.length === 0 || healthyOrUnknown.length === 0) continue;
    const reordered = [...healthyOrUnknown, ...degraded];
    for (let i = 0; i < indices.length; i += 1) {
      out[indices[i]!] = reordered[i]!;
    }
  }

  return out;
}
