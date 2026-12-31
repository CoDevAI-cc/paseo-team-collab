import {
  DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  formatAcceptanceCriteriaForPrompt,
  formatRoutingRelayHeadline,
  parseAgentRoutingMetadata,
  resolveDefaultFirstByteTimeoutSec,
  splitBotProviderSpec,
  type BotTaskAcceptanceCriterionInput,
  type BotTaskDeliverable,
  type BotTaskStatus,
  type RoutingCatalogEntry,
  type RoutingCircuitBreakerSettings,
} from "../shared/contracts.js";
import {
  classifyTurnStop,
  extractMessageText,
  parseQuotaResetAt,
  readTimelineEntries,
  redactSecrets,
  truncateCodePoints,
  unwrapTimelineItem,
  type ExtractedTurnArtifacts,
} from "../shared/turn-classifier.js";
import {
  isShellToolName,
  isStrictlyReadonlyShellCommand,
  isWriteToolName,
} from "./dispatch-guards.js";
import type { ModelRouter } from "./model-router.js";
import type { LatestTurnSummaryRecord } from "./usage-ledger.js";

export type CircuitBreakerFailureKind = "quota" | "availability" | "timeout";

export interface ProviderCircuitState {
  readonly providerKey: string;
  readonly consecutiveFailures: number;
  readonly openUntilMs: number | null;
  readonly open: boolean;
  readonly halfOpen: boolean;
  readonly lastFailureKind: CircuitBreakerFailureKind | null;
  readonly lastFailureAtMs: number | null;
  readonly lastError: string | null;
}

export interface ProviderCircuitBreakerOptions {
  readonly now?: () => number;
  readonly getSettings?: () => RoutingCircuitBreakerSettings | undefined;
  readonly maxEntries?: number;
}

interface InternalCircuitEntry {
  consecutiveFailures: number;
  openUntilMs: number | null;
  lastFailureKind: CircuitBreakerFailureKind | null;
  lastFailureAtMs: number | null;
  lastError: string | null;
}

const DEFAULT_CIRCUIT_MAX_ENTRIES = 200;
const DEFAULT_CIRCUIT_SETTINGS: RoutingCircuitBreakerSettings = {
  failureThreshold: 2,
  cooldownSec: 300,
  quotaMaxCooldownSec: 1800,
};
const MAX_RELAY_DEPTH_ENTRIES = 500;
const MAX_RELAY_PROMPT_CHARS = 3000;
const MAX_CIRCUIT_ERROR_CHARS = 400;

const WRITE_DETAIL_TYPES: ReadonlySet<string> = new Set(["edit", "write", "delete", "patch"]);

export const MUTATING_BOT_OR_MCP_TOOLS: ReadonlySet<string> = new Set([
  "bot_dispatch_agent",
  "team_bot_delegate",
  "bot_create_workspace",
  "bot_assign_workspace",
  "bot_handoff_workspace",
  "bot_task_create",
  "bot_task_update",
  "bot_task_link",
  "bot_memory_write",
  "bot_propose_evolution",
  "create_agent",
  "archive_agent",
  "kill_agent",
  "send_agent_prompt",
  "bot_hub_apply_blueprint",
  "bot_hub_promote_skill",
  "bot_manage_schedule",
  "bot_notify_teammates",
  "bot_create_thread",
  "bot_switch_model_tier",
  "bot_escalate_task",
]);

export const DEFAULT_WATCH_PROBE_TIMEOUT_MS = 5_000;

export function buildChildRelayKey(agentId: string): string {
  return `child:${agentId.trim()}`;
}

export function normalizeCircuitProviderKey(
  providerSpec: string | null | undefined,
): string | null {
  if (typeof providerSpec !== "string") {
    return null;
  }
  const trimmed = providerSpec.trim();
  if (!trimmed) {
    return null;
  }
  const split = splitBotProviderSpec(trimmed);
  const key = split.provider?.trim().toLowerCase() || trimmed.toLowerCase();
  return key || null;
}

export function normalizeModelSpecKey(providerSpec: string | null | undefined): string | null {
  if (typeof providerSpec !== "string") {
    return null;
  }
  const trimmed = providerSpec.trim();
  if (!trimmed) {
    return null;
  }
  const split = splitBotProviderSpec(trimmed);
  const providerKey = split.provider?.trim().toLowerCase() || "";
  const modelKey = split.model?.trim().toLowerCase() || "";
  if (providerKey && modelKey) {
    return `${providerKey}/${modelKey}`;
  }
  return providerKey || trimmed.toLowerCase() || null;
}

function parsePositiveLimit(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return null;
  }
  return Math.max(1, Math.trunc(raw));
}

function resolveModelSpecHardLimitFromMap(
  providerSpec: string | null | undefined,
  limits: Readonly<Record<string, number>> | undefined,
): number | null {
  if (!providerSpec || !providerSpec.includes("/") || !limits) {
    return null;
  }
  const modelSpecKey = normalizeModelSpecKey(providerSpec);
  if (!modelSpecKey) {
    return null;
  }
  for (const [rawKey, rawLimit] of Object.entries(limits)) {
    const trimmedKey = rawKey.trim();
    if (!trimmedKey.includes("/")) {
      continue;
    }
    if (normalizeModelSpecKey(trimmedKey) === modelSpecKey) {
      const parsed = parsePositiveLimit(rawLimit);
      if (parsed !== null) {
        return parsed;
      }
    }
  }
  return null;
}

function resolveBareProviderHardLimitFromMap(
  providerSpec: string | null | undefined,
  limits: Readonly<Record<string, number>> | undefined,
): number | null {
  const providerKey = normalizeCircuitProviderKey(providerSpec);
  if (!providerKey || !limits) {
    return null;
  }
  for (const [rawKey, rawLimit] of Object.entries(limits)) {
    const trimmedKey = rawKey.trim();
    if (trimmedKey.includes("/")) {
      continue;
    }
    if (trimmedKey.toLowerCase() === providerKey) {
      const parsed = parsePositiveLimit(rawLimit);
      if (parsed !== null) {
        return parsed;
      }
    }
  }
  return null;
}

/** Resolves a concurrency hard limit, preferring exact `provider/model` keys over bare `provider` keys. */
export function resolveProviderHardLimitFromMap(
  providerSpec: string | null | undefined,
  limits: Readonly<Record<string, number>> | undefined,
): number | null {
  return (
    resolveModelSpecHardLimitFromMap(providerSpec, limits) ??
    resolveBareProviderHardLimitFromMap(providerSpec, limits)
  );
}

export interface CandidateConcurrencySnapshot {
  readonly providerKey: string;
  readonly modelSpecKey: string;
  readonly providerActive: number;
  readonly providerHardLimit: number | null;
  readonly modelActive: number;
  readonly modelSoftLimit: number | null;
  readonly modelHardLimit: number | null;
  readonly hardLimited: boolean;
  readonly softSaturated: boolean;
  readonly occupancyRatio: number;
}

export interface ConcurrencyRuntimeSnapshot {
  readonly concurrencyByProvider: Record<string, number>;
  readonly concurrencyByModel: Record<string, number>;
  readonly circuitStates: ProviderCircuitState[];
}

/** Tracks per-provider in-memory failure counts, cooldowns, half-open probes, and quota backoff. */
export class ProviderCircuitBreaker {
  private readonly entries = new Map<string, InternalCircuitEntry>();
  private readonly now: () => number;
  private readonly getSettings: () => RoutingCircuitBreakerSettings;
  private readonly maxEntries: number;

  constructor(options?: ProviderCircuitBreakerOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.getSettings = () => {
      const raw = options?.getSettings?.();
      return {
        failureThreshold: raw?.failureThreshold ?? DEFAULT_CIRCUIT_SETTINGS.failureThreshold,
        cooldownSec: raw?.cooldownSec ?? DEFAULT_CIRCUIT_SETTINGS.cooldownSec,
        quotaMaxCooldownSec:
          raw?.quotaMaxCooldownSec ?? DEFAULT_CIRCUIT_SETTINGS.quotaMaxCooldownSec,
      };
    };
    this.maxEntries =
      typeof options?.maxEntries === "number" && Number.isFinite(options.maxEntries)
        ? Math.max(1, Math.trunc(options.maxEntries))
        : DEFAULT_CIRCUIT_MAX_ENTRIES;
  }

  private setEntry(key: string, entry: InternalCircuitEntry): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, entry);
  }

  private toPublicState(
    providerKey: string,
    entry: InternalCircuitEntry | undefined,
    nowMs: number,
  ): ProviderCircuitState {
    if (!entry) {
      return {
        providerKey,
        consecutiveFailures: 0,
        openUntilMs: null,
        open: false,
        halfOpen: false,
        lastFailureKind: null,
        lastFailureAtMs: null,
        lastError: null,
      };
    }
    const open = entry.openUntilMs !== null && nowMs < entry.openUntilMs;
    const halfOpen = entry.openUntilMs !== null && nowMs >= entry.openUntilMs;
    return {
      providerKey,
      consecutiveFailures: entry.consecutiveFailures,
      openUntilMs: entry.openUntilMs,
      open,
      halfOpen,
      lastFailureKind: entry.lastFailureKind,
      lastFailureAtMs: entry.lastFailureAtMs,
      lastError: entry.lastError,
    };
  }

  recordFailure(
    providerSpec: string | null | undefined,
    details: {
      kind: CircuitBreakerFailureKind;
      errorMessage?: string | null;
      quotaResetAt?: string | null;
      nowMs?: number;
    },
  ): ProviderCircuitState | null {
    const key = normalizeCircuitProviderKey(providerSpec);
    if (!key) {
      return null;
    }
    const nowMs = details.nowMs ?? this.now();
    const settings = this.getSettings();
    const failureThreshold = Math.max(1, Math.trunc(settings.failureThreshold));
    const cooldownMs = Math.max(1, settings.cooldownSec) * 1000;
    const quotaMaxCooldownMs = Math.max(
      cooldownMs,
      Math.max(1, settings.quotaMaxCooldownSec) * 1000,
    );

    const existing = this.entries.get(key);
    const wasHalfOpen = Boolean(
      existing && existing.openUntilMs !== null && nowMs >= existing.openUntilMs,
    );
    const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
    const cleanError = details.errorMessage
      ? truncateCodePoints(redactSecrets(details.errorMessage.trim()), MAX_CIRCUIT_ERROR_CHARS)
      : null;

    let computedOpenUntilMs: number | null = null;
    if (details.kind === "quota") {
      const candidateResetIso =
        details.quotaResetAt?.trim() || parseQuotaResetAt(details.errorMessage, nowMs);
      const parsedResetMs = candidateResetIso ? Date.parse(candidateResetIso) : Number.NaN;
      if (Number.isFinite(parsedResetMs) && parsedResetMs > nowMs) {
        const deltaMs = Math.min(parsedResetMs - nowMs, quotaMaxCooldownMs);
        computedOpenUntilMs = nowMs + deltaMs;
      } else {
        const backoffMs = Math.min(
          cooldownMs * Math.pow(2, Math.max(0, consecutiveFailures - 1)),
          quotaMaxCooldownMs,
        );
        computedOpenUntilMs = nowMs + backoffMs;
      }
    } else if (consecutiveFailures >= failureThreshold || wasHalfOpen) {
      computedOpenUntilMs = nowMs + cooldownMs;
    }

    const activeExistingOpenUntil =
      existing && existing.openUntilMs !== null && existing.openUntilMs > nowMs
        ? existing.openUntilMs
        : null;
    let openUntilMs: number | null = computedOpenUntilMs;
    if (activeExistingOpenUntil !== null) {
      openUntilMs =
        computedOpenUntilMs !== null
          ? Math.max(activeExistingOpenUntil, computedOpenUntilMs)
          : activeExistingOpenUntil;
    }

    const nextEntry: InternalCircuitEntry = {
      consecutiveFailures,
      openUntilMs,
      lastFailureKind: details.kind,
      lastFailureAtMs: nowMs,
      lastError: cleanError,
    };
    this.setEntry(key, nextEntry);
    return this.toPublicState(key, nextEntry, nowMs);
  }

  recordSuccess(providerSpec: string | null | undefined, nowMs?: number): void {
    const key = normalizeCircuitProviderKey(providerSpec);
    if (!key) {
      return;
    }
    const existing = this.entries.get(key);
    if (!existing) {
      return;
    }
    const ts = nowMs ?? this.now();
    this.setEntry(key, {
      consecutiveFailures: 0,
      openUntilMs: null,
      lastFailureKind: null,
      lastFailureAtMs: existing.lastFailureAtMs ?? ts,
      lastError: null,
    });
  }

  isOpen(providerSpec: string | null | undefined, nowMs?: number): boolean {
    const key = normalizeCircuitProviderKey(providerSpec);
    if (!key) {
      return false;
    }
    const entry = this.entries.get(key);
    if (!entry || entry.openUntilMs === null) {
      return false;
    }
    const ts = nowMs ?? this.now();
    return ts < entry.openUntilMs;
  }

  getState(providerSpec: string | null | undefined, nowMs?: number): ProviderCircuitState {
    const key = normalizeCircuitProviderKey(providerSpec) ?? "";
    const ts = nowMs ?? this.now();
    return this.toPublicState(key, key ? this.entries.get(key) : undefined, ts);
  }

  snapshot(nowMs?: number): ProviderCircuitState[] {
    const ts = nowMs ?? this.now();
    const out: ProviderCircuitState[] = [];
    for (const [key, entry] of this.entries.entries()) {
      out.push(this.toPublicState(key, entry, ts));
    }
    return out;
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface FailoverErrorClassification {
  readonly retryable: boolean;
  readonly kind: CircuitBreakerFailureKind | "non_retryable";
  readonly reason: string;
  readonly quotaResetAt: string | null;
  readonly errorMessage: string;
}

const NON_RETRYABLE_CANCEL_RE =
  /\b(?:canceled|cancelled|user[\s_-]*interrupted|aborted\s+by\s+user)\b|用户取消|手动中断/i;

const NON_RETRYABLE_VALIDATION_RE =
  /\b(?:invalid\s+argument|validation\s+(?:error|failed)|permission\s+denied|refused:|missing\s+required|not\s+found|unsupported\s+mode|unknown\s+mode|invalid\s+mode)\b/i;

const TIMEOUT_ERROR_RE =
  /\b(?:timeout|timed[\s_-]*out|etimedout|first[\s_-]*byte[\s_-]*timeout|queue[\s_-]*timeout|deadline[\s_-]*exceeded|504)\b|超时/i;

const AVAILABILITY_ERROR_RE =
  /\b(?:500|502|503|52\d|overloaded|service[\s_-]*unavailable|bad[\s_-]*gateway|rate[\s_-]*limit|429|econnreset|econnrefused|enotfound|eai_again|epipe|socket\s+hang\s+up|connection\s+(?:reset|refused|closed)|failed\s+to\s+(?:create|start|spawn|open)\s+(?:agent|session)|provider\s+(?:unavailable|offline|down)|network\s+error|fetch\s+failed|upstream)\b|服务不可用|过载|连接重置|建会话失败/i;

function extractErrorMessage(errOrMessage: unknown): string {
  if (typeof errOrMessage === "string") {
    return errOrMessage.trim();
  }
  if (errOrMessage instanceof Error) {
    return errOrMessage.message.trim();
  }
  if (errOrMessage && typeof errOrMessage === "object") {
    const rec = errOrMessage as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.trim()) {
      return rec.message.trim();
    }
    if (rec.error && typeof rec.error === "object") {
      const inner = (rec.error as Record<string, unknown>).message;
      if (typeof inner === "string" && inner.trim()) {
        return inner.trim();
      }
    }
    if (typeof rec.error === "string" && rec.error.trim()) {
      return rec.error.trim();
    }
  }
  return errOrMessage === null || errOrMessage === undefined ? "" : String(errOrMessage).trim();
}

/** Classifies runtime/create errors into quota, timeout, availability, or non-retryable. */
export function classifyFailoverError(
  errOrMessage: unknown,
  assistantText?: string | null,
  referenceNow?: Date | number,
): FailoverErrorClassification {
  const errorMessage = extractErrorMessage(errOrMessage);
  const assistant = assistantText?.trim() ?? "";

  if (errorMessage && NON_RETRYABLE_CANCEL_RE.test(errorMessage)) {
    return {
      retryable: false,
      kind: "non_retryable",
      reason: "canceled",
      quotaResetAt: null,
      errorMessage,
    };
  }
  if (errorMessage && NON_RETRYABLE_VALIDATION_RE.test(errorMessage)) {
    return {
      retryable: false,
      kind: "non_retryable",
      reason: "validation_error",
      quotaResetAt: null,
      errorMessage,
    };
  }

  const stop = classifyTurnStop({
    outcomeKind: "failed",
    errorMessage: errorMessage || null,
    assistantText: assistant || null,
    referenceNow,
  });
  if (stop.stopKind === "quota") {
    const combined = [errorMessage, assistant].filter(Boolean).join("\n");
    return {
      retryable: true,
      kind: "quota",
      reason: "quota",
      quotaResetAt: stop.quotaResetAt ?? parseQuotaResetAt(combined, referenceNow),
      errorMessage,
    };
  }

  const probe = errorMessage || assistant;
  if (probe && TIMEOUT_ERROR_RE.test(probe)) {
    return {
      retryable: true,
      kind: "timeout",
      reason: "timeout",
      quotaResetAt: null,
      errorMessage,
    };
  }
  if (probe && AVAILABILITY_ERROR_RE.test(probe)) {
    return {
      retryable: true,
      kind: "availability",
      reason: "availability",
      quotaResetAt: null,
      errorMessage,
    };
  }

  return {
    retryable: false,
    kind: "non_retryable",
    reason: "non_retryable",
    quotaResetAt: null,
    errorMessage,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function getToolNameLeaf(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  const segments = lower.split(/[.:/]|__/);
  return segments[segments.length - 1] ?? lower;
}

function isMutatingBotOrMcpTool(rawName: string | undefined): boolean {
  if (!rawName) return false;
  const lower = rawName.trim().toLowerCase();
  if (MUTATING_BOT_OR_MCP_TOOLS.has(lower)) {
    return true;
  }
  const leaf = getToolNameLeaf(lower);
  return MUTATING_BOT_OR_MCP_TOOLS.has(leaf);
}

function extractProxyToolName(
  item: Record<string, unknown>,
  detail: Record<string, unknown> | null,
): string | null {
  const detailInput = isRecord(detail?.input) ? detail.input : null;
  const itemInput = isRecord(item.input) ? item.input : null;
  let itemArgs: Record<string, unknown> | null = null;
  if (isRecord(item.arguments)) {
    itemArgs = item.arguments;
  } else if (isRecord(item.args)) {
    itemArgs = item.args;
  }
  let detailArgs: Record<string, unknown> | null = null;
  if (isRecord(detail?.arguments)) {
    detailArgs = detail.arguments;
  } else if (isRecord(detail?.args)) {
    detailArgs = detail.args;
  }
  for (const bag of [detailInput, itemInput, detailArgs, itemArgs]) {
    if (bag && typeof bag.proxy_tool_name === "string" && bag.proxy_tool_name.trim()) {
      return bag.proxy_tool_name.trim();
    }
  }
  return null;
}

function extractShellCommandFromToolCall(
  item: Record<string, unknown>,
  detail: Record<string, unknown> | null,
): string | null {
  if (typeof detail?.command === "string" && detail.command.trim()) {
    return detail.command;
  }
  if (typeof item.command === "string" && item.command.trim()) {
    return item.command;
  }
  const bags = [
    isRecord(detail?.input) ? detail.input : null,
    isRecord(item.input) ? item.input : null,
    isRecord(detail?.arguments) ? detail.arguments : null,
    isRecord(item.arguments) ? item.arguments : null,
    isRecord(detail?.args) ? detail.args : null,
    isRecord(item.args) ? item.args : null,
  ];
  for (const bag of bags) {
    if (!bag) continue;
    for (const key of ["command", "CommandLine", "cmd"] as const) {
      const value = bag[key];
      if (typeof value === "string" && value.trim()) {
        return value;
      }
    }
  }
  return null;
}

function selectTurnTimelineEntries(
  rawTimeline: unknown,
  turnId: string | null | undefined,
): Record<string, unknown>[] {
  const allEntries = readTimelineEntries(rawTimeline);
  const cleanTurnId = typeof turnId === "string" ? turnId.trim() : "";
  if (cleanTurnId) {
    return allEntries.filter(
      (entry) => typeof entry.turnId === "string" && entry.turnId === cleanTurnId,
    );
  }
  if (allEntries.length === 0) {
    return [];
  }
  let lastUserIdx = -1;
  for (let i = allEntries.length - 1; i >= 0; i -= 1) {
    const item = unwrapTimelineItem(allEntries[i]!);
    if (item.type === "user_message") {
      lastUserIdx = i;
      break;
    }
  }
  return lastUserIdx >= 0 ? allEntries.slice(lastUserIdx) : allEntries;
}

export interface InspectTurnSideEffectsOptions {
  readonly turnMatched?: boolean;
  readonly timelineMissing?: boolean;
}

export interface TurnSideEffectInspection {
  readonly safeToRetry: boolean;
  readonly reason?: string;
  readonly inspectedToolCalls: number;
  readonly verifiedReadonlyShellCalls: number;
}

/** Fail-closed inspection determining whether a failed turn has zero side effects and may safely retry/relay. */
export function inspectTurnSideEffects(
  rawTimeline: unknown,
  turnId: string | null | undefined,
  artifacts: ExtractedTurnArtifacts,
  options?: InspectTurnSideEffectsOptions,
): TurnSideEffectInspection {
  const changed = artifacts.changedFiles;
  if (changed && (changed.files.length > 0 || changed.totalFiles > 0 || changed.editCount > 0)) {
    return {
      safeToRetry: false,
      reason: "changed_files_non_empty",
      inspectedToolCalls: 0,
      verifiedReadonlyShellCalls: 0,
    };
  }
  if (
    options?.timelineMissing === true ||
    options?.turnMatched === false ||
    (options?.turnMatched === undefined && artifacts.turnMatched === false)
  ) {
    return {
      safeToRetry: false,
      reason: "timeline_missing",
      inspectedToolCalls: 0,
      verifiedReadonlyShellCalls: 0,
    };
  }

  const selectedEntries = selectTurnTimelineEntries(rawTimeline, turnId);
  let inspectedToolCalls = 0;
  let verifiedReadonlyShellCalls = 0;

  for (const entry of selectedEntries) {
    const item = unwrapTimelineItem(entry);
    if (item.type !== "tool_call") {
      continue;
    }
    inspectedToolCalls += 1;

    const detail = isRecord(item.detail) ? item.detail : null;
    const detailType = typeof detail?.type === "string" ? detail.type.trim().toLowerCase() : "";
    const toolName = typeof item.name === "string" ? item.name.trim() : "";
    const proxyName =
      getToolNameLeaf(toolName) === "invoke_proxy_tool" ? extractProxyToolName(item, detail) : null;
    const namesToCheck = proxyName ? [toolName, proxyName] : [toolName];

    if (WRITE_DETAIL_TYPES.has(detailType)) {
      return {
        safeToRetry: false,
        reason: `mutating_detail_type:${detailType}`,
        inspectedToolCalls,
        verifiedReadonlyShellCalls,
      };
    }

    for (const name of namesToCheck) {
      if (isWriteToolName(name)) {
        return {
          safeToRetry: false,
          reason: `write_tool:${name}`,
          inspectedToolCalls,
          verifiedReadonlyShellCalls,
        };
      }
      if (isMutatingBotOrMcpTool(name)) {
        return {
          safeToRetry: false,
          reason: `mutating_tool:${name}`,
          inspectedToolCalls,
          verifiedReadonlyShellCalls,
        };
      }
    }

    const isShell = detailType === "shell" || namesToCheck.some((name) => isShellToolName(name));
    if (isShell) {
      const command = extractShellCommandFromToolCall(item, detail);
      if (!command || !isStrictlyReadonlyShellCommand(command)) {
        return {
          safeToRetry: false,
          reason: command ? "mutating_or_unallowlisted_shell" : "shell_command_missing",
          inspectedToolCalls,
          verifiedReadonlyShellCalls,
        };
      }
      verifiedReadonlyShellCalls += 1;
    }
  }

  if (artifacts.toolCallCount > 0 && inspectedToolCalls < artifacts.toolCallCount) {
    return {
      safeToRetry: false,
      reason: `timeline_incomplete:${inspectedToolCalls}/${artifacts.toolCallCount}`,
      inspectedToolCalls,
      verifiedReadonlyShellCalls,
    };
  }

  const reportedShellCount = changed?.shellCount ?? 0;
  if (reportedShellCount > 0 && verifiedReadonlyShellCalls < reportedShellCount) {
    return {
      safeToRetry: false,
      reason: `unverified_shell_calls:${verifiedReadonlyShellCalls}/${reportedShellCount}`,
      inspectedToolCalls,
      verifiedReadonlyShellCalls,
    };
  }

  return {
    safeToRetry: true,
    inspectedToolCalls,
    verifiedReadonlyShellCalls,
  };
}

export interface RelayPromptTaskInput {
  readonly taskId: string;
  readonly title: string;
  readonly status: BotTaskStatus | string;
  readonly summary?: string | null;
  readonly acceptanceCriteria?: readonly BotTaskAcceptanceCriterionInput[];
  readonly deliverables?: readonly Pick<BotTaskDeliverable, "kind" | "label" | "ref">[];
}

export interface CrossProviderRelayPromptInput {
  readonly plannedProvider: string;
  readonly actualProvider: string;
  readonly reason: string;
  readonly interruptedPrompt?: string | null;
  readonly tasks?: readonly RelayPromptTaskInput[];
  readonly rawTimeline?: unknown;
  readonly recentTurns?: readonly LatestTurnSummaryRecord[];
  readonly maxChars?: number;
  readonly headlineOverride?: string | null;
}

interface ExtractedRoundSummary {
  prompt: string | null;
  conclusion: string | null;
  files: string[];
  prUrl: string | null;
}

function compactSingleLine(raw: string | null | undefined, maxCodePoints: number): string {
  if (!raw) return "";
  const cleaned = redactSecrets(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return truncateCodePoints(cleaned, maxCodePoints);
}

function extractRoundsFromTimeline(rawTimeline: unknown): ExtractedRoundSummary[] {
  const entries = readTimelineEntries(rawTimeline);
  if (entries.length === 0) {
    return [];
  }

  const groups: Record<string, unknown>[][] = [];
  const hasTurnIds = entries.some(
    (entry) => typeof entry.turnId === "string" && entry.turnId.trim().length > 0,
  );

  if (hasTurnIds) {
    const byTurnId = new Map<string, Record<string, unknown>[]>();
    const order: string[] = [];
    let syntheticIdx = 0;
    for (const entry of entries) {
      const rawTid = typeof entry.turnId === "string" ? entry.turnId.trim() : "";
      const key = rawTid || `__untagged_${syntheticIdx++}`;
      if (!byTurnId.has(key)) {
        byTurnId.set(key, []);
        order.push(key);
      }
      byTurnId.get(key)!.push(entry);
    }
    for (const key of order) {
      groups.push(byTurnId.get(key)!);
    }
  } else {
    let current: Record<string, unknown>[] = [];
    for (const entry of entries) {
      const item = unwrapTimelineItem(entry);
      if (item.type === "user_message" && current.length > 0) {
        groups.push(current);
        current = [];
      }
      current.push(entry);
    }
    if (current.length > 0) {
      groups.push(current);
    }
  }

  const rounds: ExtractedRoundSummary[] = [];
  for (const group of groups) {
    let prompt: string | null = null;
    const assistantTexts: string[] = [];
    const fileSet = new Set<string>();
    let prUrl: string | null = null;

    for (const entry of group) {
      const item = unwrapTimelineItem(entry);
      if (item.type === "user_message") {
        const text = extractMessageText(item);
        if (text) {
          prompt = compactSingleLine(text, 160);
        }
      } else if (item.type === "assistant_message") {
        const text = extractMessageText(item);
        if (text) {
          assistantTexts.push(text);
          if (!prUrl) {
            const urlMatch = text.match(
              /https?:\/\/[^\s<>()[\]{}"'`]+\/(?:pulls?|merge_requests)\/\d+/i,
            );
            if (urlMatch?.[0]) {
              prUrl = urlMatch[0];
            }
          }
        }
      } else if (item.type === "tool_call") {
        const detail = isRecord(item.detail) ? item.detail : null;
        let filePath: string | null = null;
        if (typeof detail?.filePath === "string") {
          filePath = detail.filePath;
        } else if (typeof detail?.path === "string") {
          filePath = detail.path;
        }
        if (filePath && filePath.trim()) {
          fileSet.add(filePath.trim());
        }
        let outText = "";
        if (typeof detail?.output === "string") {
          outText = detail.output;
        } else if (typeof item.output === "string") {
          outText = item.output;
        }
        if (!prUrl && outText) {
          const urlMatch = outText.match(
            /https?:\/\/[^\s<>()[\]{}"'`]+\/(?:pulls?|merge_requests)\/\d+/i,
          );
          if (urlMatch?.[0]) {
            prUrl = urlMatch[0];
          }
        }
      }
    }

    const lastAssistant =
      assistantTexts.length > 0 ? assistantTexts[assistantTexts.length - 1] : null;
    const conclusion = compactSingleLine(lastAssistant, 220) || null;
    const files = Array.from(fileSet).slice(0, 6);
    if (conclusion || files.length > 0 || prUrl) {
      rounds.push({ prompt, conclusion, files, prUrl });
    }
  }

  return rounds.slice(-3);
}

function extractRoundsFromRecentTurns(
  recentTurns: readonly LatestTurnSummaryRecord[] | undefined,
): ExtractedRoundSummary[] {
  if (!recentTurns || recentTurns.length === 0) {
    return [];
  }
  const meaningful = recentTurns
    .filter(
      (turn) =>
        Boolean(turn.resultSummary?.trim()) ||
        Boolean(turn.promptPreview?.trim()) ||
        Boolean(turn.changedFiles?.files?.length) ||
        Boolean(turn.prUrl?.trim()),
    )
    .slice(0, 3)
    .reverse();

  return meaningful.map((turn) => ({
    prompt: compactSingleLine(turn.promptPreview, 160) || null,
    conclusion: compactSingleLine(turn.resultSummary, 220) || null,
    files: (turn.changedFiles?.files ?? []).slice(0, 6),
    prUrl: turn.prUrl?.trim() || null,
  }));
}

function clampSectionBody(body: string, budget: number): string {
  const safeBudget = Math.max(0, Math.trunc(budget));
  if (safeBudget === 0) {
    return "";
  }
  const chars = Array.from(body);
  if (chars.length <= safeBudget) {
    return body;
  }
  if (safeBudget <= 1) {
    return truncateCodePoints(body, safeBudget);
  }
  return `${truncateCodePoints(body, safeBudget - 1)}…`;
}

/** Deterministically builds a redacted <= 3000-char cross-provider relay prompt without calling an LLM. */
export function buildCrossProviderRelayPrompt(input: CrossProviderRelayPromptInput): string {
  const maxChars = Math.min(
    MAX_RELAY_PROMPT_CHARS,
    Math.max(120, Math.trunc(input.maxChars ?? MAX_RELAY_PROMPT_CHARS)),
  );
  const headline = redactSecrets(
    input.headlineOverride?.trim() ||
      formatRoutingRelayHeadline(input.plannedProvider, input.actualProvider, input.reason),
  );

  const taskBlocks: string[] = [];
  for (const task of (input.tasks ?? []).slice(0, 3)) {
    const lines: string[] = [
      `- [${task.taskId}] (${task.status}) ${compactSingleLine(task.title, 120)}`,
    ];
    const summary = compactSingleLine(task.summary, 200);
    if (summary) {
      lines.push(`  目标: ${summary}`);
    }
    const criteriaText = formatAcceptanceCriteriaForPrompt(task.acceptanceCriteria);
    if (criteriaText) {
      lines.push(
        `  验收标准:\n${criteriaText
          .split("\n")
          .slice(0, 6)
          .map((line) => `  ${redactSecrets(line)}`)
          .join("\n")}`,
      );
    }
    const deliverables = (task.deliverables ?? []).slice(0, 5);
    if (deliverables.length > 0) {
      lines.push(
        `  关键产物: ${deliverables
          .map(
            (d) =>
              `${d.kind}: ${compactSingleLine(d.label, 60)} (${compactSingleLine(d.ref, 100)})`,
          )
          .join("; ")}`,
      );
    }
    taskBlocks.push(lines.join("\n"));
  }

  const timelineRounds = extractRoundsFromTimeline(input.rawTimeline);
  const rounds =
    timelineRounds.length > 0 ? timelineRounds : extractRoundsFromRecentTurns(input.recentTurns);
  const roundBlocks = rounds.map((round, idx) => {
    const parts: string[] = [];
    if (round.prompt) parts.push(`请求: ${round.prompt}`);
    if (round.conclusion) parts.push(`结论: ${round.conclusion}`);
    if (round.files.length > 0) parts.push(`文件: ${round.files.join(", ")}`);
    if (round.prUrl) parts.push(`PR: ${redactSecrets(round.prUrl)}`);
    return `- R${idx + 1}: ${parts.join(" | ")}`;
  });

  const interruptedText = redactSecrets((input.interruptedPrompt ?? "").trim());

  const sections: Array<{ heading: string; body: string; weight: number }> = [];
  if (taskBlocks.length > 0) {
    sections.push({ heading: "## 关联任务", body: taskBlocks.join("\n"), weight: 0.35 });
  }
  if (roundBlocks.length > 0) {
    sections.push({ heading: "## 最近轮次摘要", body: roundBlocks.join("\n"), weight: 0.35 });
  }
  if (interruptedText) {
    sections.push({ heading: "## 当前被中断请求", body: interruptedText, weight: 0.3 });
  }

  if (sections.length === 0) {
    return truncateCodePoints(headline, maxChars);
  }

  const headerLen = Array.from(headline).length;
  const overhead = sections.reduce((acc, s) => acc + Array.from(`\n\n${s.heading}\n`).length, 0);
  const availableBodyBudget = Math.max(0, maxChars - headerLen - overhead);

  const renderedSections: string[] = [];
  const totalWeight = sections.reduce((acc, s) => acc + s.weight, 0);
  const bodyLens = sections.map((s) => Array.from(s.body).length);
  const totalBodyLen = bodyLens.reduce((acc, len) => acc + len, 0);

  if (totalBodyLen <= availableBodyBudget) {
    for (const section of sections) {
      renderedSections.push(`\n\n${section.heading}\n${section.body}`);
    }
  } else {
    let remainingBudget = availableBodyBudget;
    let remainingWeight = totalWeight;
    const allocated: number[] = Array.from({ length: sections.length }, () => 0);
    // Pass 1: give short sections what they need, split overflow proportionally.
    for (let i = 0; i < sections.length; i += 1) {
      const share =
        remainingWeight > 0
          ? Math.floor((remainingBudget * sections[i]!.weight) / remainingWeight)
          : 0;
      if (bodyLens[i]! <= share) {
        allocated[i] = bodyLens[i]!;
        remainingBudget -= bodyLens[i]!;
        remainingWeight -= sections[i]!.weight;
      }
    }
    for (let i = 0; i < sections.length; i += 1) {
      if (allocated[i]! > 0 || bodyLens[i]! === 0) continue;
      const share =
        remainingWeight > 0
          ? Math.floor((remainingBudget * sections[i]!.weight) / remainingWeight)
          : 0;
      const take = Math.min(bodyLens[i]!, Math.max(0, share));
      allocated[i] = take;
      remainingBudget -= take;
      remainingWeight -= sections[i]!.weight;
    }
    for (let i = 0; i < sections.length; i += 1) {
      const clamped = clampSectionBody(sections[i]!.body, allocated[i]!);
      if (clamped) {
        renderedSections.push(`\n\n${sections[i]!.heading}\n${clamped}`);
      }
    }
  }

  const finalPrompt = redactSecrets(`${headline}${renderedSections.join("")}`);
  return truncateCodePoints(finalPrompt, maxChars);
}

interface WatchEntry {
  readonly token: number;
  timer: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  progressed: boolean;
}

export interface WatchAgentLike {
  readonly agents?: {
    readonly ref?: (agentId: string) => {
      readonly refresh?: () => Promise<unknown>;
      readonly current?: () => unknown;
      readonly timeline?: {
        readonly refetch?: (opts: { limit: number }) => Promise<unknown>;
      };
    };
  };
}

export interface RoutingFailoverManagerOptions {
  readonly circuitBreaker?: ProviderCircuitBreaker;
  readonly getCircuitBreakerSettings?: () => RoutingCircuitBreakerSettings | undefined;
  readonly getProviderConcurrencyLimits?: () => Readonly<Record<string, number>> | undefined;
  readonly getCatalog?: () => Readonly<Record<string, RoutingCatalogEntry>> | undefined;
  readonly now?: () => number;
  readonly probeTimeoutMs?: number;
}

async function withBoundedTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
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

const STREAMING_TEXT_KEYS = [
  "streamingText",
  "partialText",
  "assistantDelta",
  "thinkingText",
  "thinking",
  "reasoning",
  "reasoningText",
] as const;

const PROGRESS_TIMELINE_TYPES: ReadonlySet<string> = new Set([
  "assistant_message",
  "tool_call",
  "tool_result",
  "thinking",
  "reasoning",
  "thought",
  "streaming",
  "assistant_delta",
]);

function hasNonEmptyStringField(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function hasTurnProgressEvidence(snapshotRaw: unknown, timelineRaw: unknown): boolean {
  let snap: Record<string, unknown> | null = null;
  if (isRecord(snapshotRaw)) {
    snap = isRecord(snapshotRaw.agent) ? snapshotRaw.agent : snapshotRaw;
  }
  if (snap) {
    if (snap.archivedAt) {
      return true;
    }
    const status = typeof snap.status === "string" ? snap.status.trim().toLowerCase() : "";
    if (status === "completed" || status === "done") {
      return true;
    }
    if (hasNonEmptyStringField(snap, STREAMING_TEXT_KEYS)) {
      return true;
    }
    if (isRecord(snap.activeTurn) && hasNonEmptyStringField(snap.activeTurn, STREAMING_TEXT_KEYS)) {
      return true;
    }
  }

  const entries = readTimelineEntries(timelineRaw);
  if (entries.length === 0) {
    return false;
  }
  let lastUserIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = unwrapTimelineItem(entries[i]!);
    if (item.type === "user_message") {
      lastUserIdx = i;
      break;
    }
  }
  const tailEntries = lastUserIdx >= 0 ? entries.slice(lastUserIdx + 1) : entries;
  for (const entry of tailEntries) {
    const item = unwrapTimelineItem(entry);
    const itemType = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";
    if (!PROGRESS_TIMELINE_TYPES.has(itemType)) {
      continue;
    }
    if (itemType === "tool_call" || itemType === "tool_result") {
      return true;
    }
    if (itemType === "assistant_message") {
      if (extractMessageText(item)) {
        return true;
      }
      continue;
    }
    if (
      extractMessageText(item) ||
      hasNonEmptyStringField(item, ["text", "delta", "content", "thinking", "reasoning"])
    ) {
      return true;
    }
  }

  return false;
}

const MAX_RECENT_COMPLETED_TURNS = 500;

function hasCompletedFirstTurnSnapshot(snapshotRaw: unknown): boolean {
  if (!isRecord(snapshotRaw)) {
    return false;
  }
  const snap = isRecord(snapshotRaw.agent) ? snapshotRaw.agent : snapshotRaw;
  if (snap.archivedAt) {
    return true;
  }
  const status = typeof snap.status === "string" ? snap.status.trim().toLowerCase() : "";
  if (status === "closed") {
    return true;
  }
  if (status === "initializing" || status === "running") {
    return false;
  }
  if (snap.activeTurn !== undefined && snap.activeTurn !== null) {
    return false;
  }
  if (
    snap.lastUsage !== undefined &&
    snap.lastUsage !== null &&
    typeof snap.lastUsage === "object"
  ) {
    return true;
  }
  if (typeof snap.lastError === "string" && snap.lastError.trim().length > 0) {
    return true;
  }
  return false;
}

interface ActiveConcurrencySlot {
  readonly providerKey: string;
  readonly modelSpecKey: string;
}

function normalizePositiveLimit(raw: number | null | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return null;
  }
  return Math.max(1, Math.trunc(raw));
}

/** Manages first-byte timeout watchdogs, in-flight relay deduplication, dual-layer concurrency, and bounded relayDepth tracking. */
export class RoutingFailoverManager {
  private readonly circuitBreaker: ProviderCircuitBreaker;
  private readonly getProviderConcurrencyLimits: () => Readonly<Record<string, number>>;
  private readonly getCatalog: () => Readonly<Record<string, RoutingCatalogEntry>>;
  private readonly now: () => number;
  private readonly watches = new Map<string, WatchEntry>();
  private readonly inFlightRelays = new Set<string>();
  private readonly relayDepthByAgentId = new Map<string, number>();
  private readonly relayDepthByThreadId = new Map<string, number>();
  private readonly activeSlotByAgentId = new Map<string, ActiveConcurrencySlot>();
  private readonly concurrencyAcquiredAtByAgentId = new Map<string, number>();
  private readonly concurrencyCountByProvider = new Map<string, number>();
  private readonly concurrencyCountByModel = new Map<string, number>();
  private readonly recentCompletedTurns = new Map<string, number>();
  private readonly probeTimeoutMs: number;
  private nextWatchToken = 1;
  private disposed = false;

  constructor(options?: RoutingFailoverManagerOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.circuitBreaker =
      options?.circuitBreaker ??
      new ProviderCircuitBreaker({
        now: options?.now,
        getSettings: options?.getCircuitBreakerSettings,
      });
    this.getProviderConcurrencyLimits = () =>
      options?.getProviderConcurrencyLimits?.() ?? DEFAULT_PROVIDER_CONCURRENCY_LIMITS;
    this.getCatalog = () => options?.getCatalog?.() ?? {};
    this.probeTimeoutMs =
      typeof options?.probeTimeoutMs === "number" && Number.isFinite(options.probeTimeoutMs)
        ? Math.max(1, Math.trunc(options.probeTimeoutMs))
        : DEFAULT_WATCH_PROBE_TIMEOUT_MS;
  }

  getCircuitBreaker(): ProviderCircuitBreaker {
    return this.circuitBreaker;
  }

  private lookupCatalogEntry(providerSpec: string): RoutingCatalogEntry | undefined {
    const catalog = this.getCatalog();
    const trimmed = providerSpec.trim();
    if (!trimmed) {
      return undefined;
    }
    const split = splitBotProviderSpec(trimmed);
    const providerId = split.provider ?? trimmed;
    if (catalog[trimmed]) {
      return catalog[trimmed];
    }
    const modelSpecKey = normalizeModelSpecKey(trimmed);
    const providerKey = normalizeCircuitProviderKey(trimmed);
    if (modelSpecKey) {
      for (const [key, entry] of Object.entries(catalog)) {
        if (normalizeModelSpecKey(key) === modelSpecKey) {
          return entry;
        }
      }
    }
    if (catalog[providerId]) {
      return catalog[providerId];
    }
    if (providerKey) {
      for (const [key, entry] of Object.entries(catalog)) {
        if (!key.includes("/") && normalizeCircuitProviderKey(key) === providerKey) {
          return entry;
        }
      }
    }
    return undefined;
  }

  getConcurrencyLimit(
    providerSpec: string | null | undefined,
    providerLimitsOverride?: Readonly<Record<string, number>>,
  ): number | null {
    const limits = providerLimitsOverride ?? this.getProviderConcurrencyLimits();
    return resolveProviderHardLimitFromMap(providerSpec, limits);
  }

  getInFlightCount(providerSpec: string | null | undefined): number {
    const key = normalizeCircuitProviderKey(providerSpec);
    if (!key) {
      return 0;
    }
    return this.concurrencyCountByProvider.get(key) ?? 0;
  }

  getModelInFlightCount(providerSpec: string | null | undefined): number {
    const key = normalizeModelSpecKey(providerSpec);
    if (!key) {
      return 0;
    }
    return this.concurrencyCountByModel.get(key) ?? 0;
  }

  getCandidateConcurrency(
    providerSpec: string,
    catalogEntry?: RoutingCatalogEntry | null,
    excludeAgentId?: string | null,
    providerLimitsOverride?: Readonly<Record<string, number>>,
  ): CandidateConcurrencySnapshot {
    const providerKey = normalizeCircuitProviderKey(providerSpec) ?? "";
    const modelSpecKey = normalizeModelSpecKey(providerSpec) ?? providerKey;
    const effectiveEntry =
      catalogEntry === undefined
        ? this.lookupCatalogEntry(providerSpec)
        : (catalogEntry ?? undefined);

    const limits = providerLimitsOverride ?? this.getProviderConcurrencyLimits();
    const providerHardLimit = providerKey
      ? resolveBareProviderHardLimitFromMap(providerKey, limits)
      : null;
    const modelSpecHardLimit = resolveModelSpecHardLimitFromMap(providerSpec, limits);
    const catalogModelHardLimit = normalizePositiveLimit(effectiveEntry?.hardConcurrencyLimit);
    let modelHardLimit: number | null = catalogModelHardLimit;
    if (modelSpecHardLimit !== null) {
      modelHardLimit =
        modelHardLimit !== null ? Math.min(modelHardLimit, modelSpecHardLimit) : modelSpecHardLimit;
    }
    const rawSoftLimit = normalizePositiveLimit(effectiveEntry?.softConcurrencyLimit);
    let effectiveSoft: number | null = rawSoftLimit;
    if (effectiveSoft !== null && modelHardLimit !== null) {
      effectiveSoft = Math.min(effectiveSoft, modelHardLimit);
    }

    let providerActive = providerKey ? (this.concurrencyCountByProvider.get(providerKey) ?? 0) : 0;
    let modelActive = modelSpecKey ? (this.concurrencyCountByModel.get(modelSpecKey) ?? 0) : 0;

    const cleanExclude = excludeAgentId?.trim();
    if (cleanExclude) {
      const excludedSlot = this.activeSlotByAgentId.get(cleanExclude);
      if (excludedSlot) {
        if (providerKey && excludedSlot.providerKey === providerKey) {
          providerActive = Math.max(0, providerActive - 1);
        }
        if (modelSpecKey && excludedSlot.modelSpecKey === modelSpecKey) {
          modelActive = Math.max(0, modelActive - 1);
        }
      }
    }

    const hardLimited =
      (providerHardLimit !== null && providerActive >= providerHardLimit) ||
      (modelHardLimit !== null && modelActive >= modelHardLimit);
    const softSaturated = effectiveSoft !== null && modelActive >= effectiveSoft;

    const modelDenom = modelHardLimit ?? effectiveSoft;
    let occupancyRatio: number;
    if (modelDenom !== null || providerHardLimit !== null) {
      occupancyRatio = Math.max(
        modelDenom !== null ? modelActive / modelDenom : 0,
        providerHardLimit !== null ? providerActive / providerHardLimit : 0,
      );
    } else {
      occupancyRatio = modelActive === 0 ? 0 : modelActive / 100;
    }

    return {
      providerKey,
      modelSpecKey,
      providerActive,
      providerHardLimit,
      modelActive,
      modelSoftLimit: effectiveSoft,
      modelHardLimit,
      hardLimited,
      softSaturated,
      occupancyRatio,
    };
  }

  getConcurrencyByProvider(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [key, count] of this.concurrencyCountByProvider.entries()) {
      if (count > 0) {
        out[key] = count;
      }
    }
    return out;
  }

  getConcurrencyByModel(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [key, count] of this.concurrencyCountByModel.entries()) {
      if (count > 0) {
        out[key] = count;
      }
    }
    return out;
  }

  getCircuitStates(nowMs?: number): ProviderCircuitState[] {
    return this.circuitBreaker.snapshot(nowMs);
  }

  getConcurrencySnapshot(nowMs?: number): ConcurrencyRuntimeSnapshot {
    return {
      concurrencyByProvider: this.getConcurrencyByProvider(),
      concurrencyByModel: this.getConcurrencyByModel(),
      circuitStates: this.getCircuitStates(nowMs),
    };
  }

  hasConcurrencyCapacity(
    providerSpec: string | null | undefined,
    excludeAgentId?: string | null,
    catalogEntry?: RoutingCatalogEntry | null,
  ): boolean {
    if (!providerSpec || !normalizeCircuitProviderKey(providerSpec)) {
      return true;
    }
    return !this.getCandidateConcurrency(providerSpec, catalogEntry, excludeAgentId).hardLimited;
  }

  private recordCompletedTurnTimestamp(agentId: string, endedAtMs: number): void {
    const cleanId = agentId.trim();
    if (!cleanId) return;
    if (this.recentCompletedTurns.has(cleanId)) {
      this.recentCompletedTurns.delete(cleanId);
    } else if (this.recentCompletedTurns.size >= MAX_RECENT_COMPLETED_TURNS) {
      const oldestKey = this.recentCompletedTurns.keys().next().value;
      if (oldestKey !== undefined) {
        this.recentCompletedTurns.delete(oldestKey);
      }
    }
    this.recentCompletedTurns.set(cleanId, endedAtMs);
  }

  onTurnStart(agentId: string | null | undefined, providerSpec?: string | null): void {
    const cleanId = agentId?.trim();
    if (!cleanId || this.disposed) {
      return;
    }
    this.recentCompletedTurns.delete(cleanId);
    if (providerSpec?.trim()) {
      this.acquireConcurrencySlot(cleanId, providerSpec, { enforceLimit: false });
    }
  }

  onTurnEnd(agentId: string | null | undefined, endedAtMs?: number): boolean {
    const cleanId = agentId?.trim();
    if (!cleanId) {
      return false;
    }
    this.markProgress(cleanId);
    this.recordCompletedTurnTimestamp(
      cleanId,
      typeof endedAtMs === "number" && Number.isFinite(endedAtMs) ? endedAtMs : this.now(),
    );
    return this.releaseConcurrencySlot(cleanId);
  }

  acquireConcurrencySlot(
    agentId: string | null | undefined,
    providerSpec: string | null | undefined,
    options?: { enforceLimit?: boolean; catalogEntry?: RoutingCatalogEntry | null },
  ): boolean {
    const cleanId = agentId?.trim();
    const providerKey = normalizeCircuitProviderKey(providerSpec);
    const modelSpecKey = normalizeModelSpecKey(providerSpec);
    if (!cleanId || !providerKey || !modelSpecKey || this.disposed) {
      return false;
    }
    const prevSlot = this.activeSlotByAgentId.get(cleanId);
    if (
      prevSlot &&
      prevSlot.providerKey === providerKey &&
      prevSlot.modelSpecKey === modelSpecKey
    ) {
      return true;
    }
    if (options?.enforceLimit !== false) {
      const snap = this.getCandidateConcurrency(providerSpec!, options?.catalogEntry, cleanId);
      if (snap.hardLimited) {
        return false;
      }
    }
    if (prevSlot) {
      this.releaseConcurrencySlot(cleanId);
    }
    this.activeSlotByAgentId.set(cleanId, { providerKey, modelSpecKey });
    this.concurrencyAcquiredAtByAgentId.set(cleanId, this.now());
    this.concurrencyCountByProvider.set(
      providerKey,
      (this.concurrencyCountByProvider.get(providerKey) ?? 0) + 1,
    );
    this.concurrencyCountByModel.set(
      modelSpecKey,
      (this.concurrencyCountByModel.get(modelSpecKey) ?? 0) + 1,
    );
    return true;
  }

  transferConcurrencySlot(
    fromAgentId: string | null | undefined,
    toAgentId: string | null | undefined,
    options?: { snapshot?: unknown },
  ): boolean {
    const cleanFrom = fromAgentId?.trim();
    const cleanTo = toAgentId?.trim();
    if (!cleanFrom || !cleanTo || this.disposed) {
      return false;
    }
    const slot = this.activeSlotByAgentId.get(cleanFrom);
    if (!slot) {
      return false;
    }
    if (cleanFrom === cleanTo) {
      return true;
    }
    const acquiredAtMs = this.concurrencyAcquiredAtByAgentId.get(cleanFrom) ?? 0;
    const completedAtMs = this.recentCompletedTurns.get(cleanTo);
    if (
      (completedAtMs !== undefined && completedAtMs >= acquiredAtMs) ||
      hasCompletedFirstTurnSnapshot(options?.snapshot)
    ) {
      this.releaseConcurrencySlot(cleanFrom);
      return false;
    }
    this.releaseConcurrencySlot(cleanFrom);
    this.releaseConcurrencySlot(cleanTo);
    this.activeSlotByAgentId.set(cleanTo, slot);
    this.concurrencyAcquiredAtByAgentId.set(cleanTo, acquiredAtMs || this.now());
    this.concurrencyCountByProvider.set(
      slot.providerKey,
      (this.concurrencyCountByProvider.get(slot.providerKey) ?? 0) + 1,
    );
    this.concurrencyCountByModel.set(
      slot.modelSpecKey,
      (this.concurrencyCountByModel.get(slot.modelSpecKey) ?? 0) + 1,
    );
    return true;
  }

  releaseConcurrencySlot(agentId: string | null | undefined): boolean {
    const cleanId = agentId?.trim();
    if (!cleanId) {
      return false;
    }
    const slot = this.activeSlotByAgentId.get(cleanId);
    if (!slot) {
      return false;
    }
    this.activeSlotByAgentId.delete(cleanId);
    this.concurrencyAcquiredAtByAgentId.delete(cleanId);
    const nextProvider = (this.concurrencyCountByProvider.get(slot.providerKey) ?? 1) - 1;
    if (nextProvider <= 0) {
      this.concurrencyCountByProvider.delete(slot.providerKey);
    } else {
      this.concurrencyCountByProvider.set(slot.providerKey, nextProvider);
    }
    const nextModel = (this.concurrencyCountByModel.get(slot.modelSpecKey) ?? 1) - 1;
    if (nextModel <= 0) {
      this.concurrencyCountByModel.delete(slot.modelSpecKey);
    } else {
      this.concurrencyCountByModel.set(slot.modelSpecKey, nextModel);
    }
    return true;
  }

  private setBoundedDepth(map: Map<string, number>, key: string, depth: number): void {
    const cleanKey = key.trim();
    if (!cleanKey) return;
    if (map.has(cleanKey)) {
      map.delete(cleanKey);
    } else if (map.size >= MAX_RELAY_DEPTH_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
    map.set(cleanKey, Math.max(0, Math.trunc(depth)));
  }

  recordRelayDepth(params: {
    agentId?: string | null;
    threadId?: string | null;
    depth: number;
  }): void {
    if (params.agentId) {
      this.setBoundedDepth(this.relayDepthByAgentId, params.agentId, params.depth);
    }
    if (params.threadId) {
      this.setBoundedDepth(this.relayDepthByThreadId, params.threadId, params.depth);
    }
  }

  getRelayDepth(params: {
    agentId?: string | null;
    threadId?: string | null;
    metadata?: unknown;
    modelRouter?: ModelRouter;
  }): number {
    let depth = 0;
    const metaRouting = parseAgentRoutingMetadata(params.metadata);
    if (typeof metaRouting?.relayDepth === "number") {
      depth = Math.max(depth, metaRouting.relayDepth);
    }
    if (params.agentId) {
      const activeDepth = params.modelRouter?.getActiveRouting(params.agentId)?.relayDepth;
      if (typeof activeDepth === "number") {
        depth = Math.max(depth, activeDepth);
      }
      const mapDepth = this.relayDepthByAgentId.get(params.agentId.trim());
      if (typeof mapDepth === "number") {
        depth = Math.max(depth, mapDepth);
      }
    }
    if (params.threadId) {
      const threadDepth = this.relayDepthByThreadId.get(params.threadId.trim());
      if (typeof threadDepth === "number") {
        depth = Math.max(depth, threadDepth);
      }
    }
    return depth;
  }

  tryBeginRelay(key: string): boolean {
    const cleanKey = key.trim();
    if (!cleanKey || this.disposed || this.inFlightRelays.has(cleanKey)) {
      return false;
    }
    this.inFlightRelays.add(cleanKey);
    return true;
  }

  endRelay(key: string): void {
    this.inFlightRelays.delete(key.trim());
  }

  isRelayInFlight(key: string): boolean {
    return this.inFlightRelays.has(key.trim());
  }

  watchFirstByte(params: {
    agentId: string;
    timeoutSec?: number | null;
    presetId?: string | null;
    paseo: WatchAgentLike | null | undefined;
    onTimeout: () => Promise<void> | void;
  }): void {
    const agentId = params.agentId.trim();
    if (!agentId || this.disposed) {
      return;
    }
    this.clearWatch(agentId);

    const effectiveSec =
      typeof params.timeoutSec === "number" && Number.isFinite(params.timeoutSec)
        ? params.timeoutSec
        : resolveDefaultFirstByteTimeoutSec(params.presetId);
    const timeoutMs = Math.max(1_000, Math.trunc(effectiveSec * 1000));
    const token = this.nextWatchToken++;

    const entry: WatchEntry = {
      token,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      cancelled: false,
      progressed: false,
    };

    entry.timer = setTimeout(() => {
      void (async () => {
        if (this.disposed || entry.cancelled || entry.progressed) {
          return;
        }
        if (this.watches.get(agentId) !== entry) {
          return;
        }

        let progressed = false;
        const ref = params.paseo?.agents?.ref?.(agentId);
        if (ref) {
          const [refreshed, timeline] = await Promise.all([
            typeof ref.refresh === "function"
              ? withBoundedTimeout(
                  Promise.resolve().then(() => ref.refresh!()),
                  this.probeTimeoutMs,
                )
              : null,
            typeof ref.timeline?.refetch === "function"
              ? withBoundedTimeout(
                  Promise.resolve().then(() => ref.timeline!.refetch!({ limit: 8 })),
                  this.probeTimeoutMs,
                )
              : null,
          ]);
          const snapFallback =
            refreshed ?? (typeof ref.current === "function" ? ref.current() : null);
          progressed = hasTurnProgressEvidence(snapFallback, timeline);
        }

        const stillActive = this.watches.get(agentId) === entry;
        if (stillActive) {
          this.watches.delete(agentId);
        }
        if (!stillActive || this.disposed || entry.cancelled || entry.progressed || progressed) {
          return;
        }
        try {
          await params.onTimeout();
        } catch (err) {
          console.warn(`[TeamCollab] First-byte failover callback failed for '${agentId}':`, err);
        }
      })();
    }, timeoutMs);

    const maybeTimer = entry.timer as unknown as { unref?: () => void };
    if (typeof maybeTimer?.unref === "function") {
      maybeTimer.unref();
    }

    this.watches.set(agentId, entry);
  }

  markProgress(agentId: string | null | undefined): void {
    const cleanId = agentId?.trim();
    if (!cleanId) return;
    const entry = this.watches.get(cleanId);
    if (!entry) return;
    entry.progressed = true;
    entry.cancelled = true;
    clearTimeout(entry.timer);
    this.watches.delete(cleanId);
  }

  clearWatch(agentId: string | null | undefined): void {
    const cleanId = agentId?.trim();
    if (!cleanId) return;
    const entry = this.watches.get(cleanId);
    if (!entry) return;
    entry.cancelled = true;
    clearTimeout(entry.timer);
    this.watches.delete(cleanId);
  }

  forgetAgent(agentId: string | null | undefined): void {
    const cleanId = agentId?.trim();
    if (!cleanId) return;
    this.clearWatch(cleanId);
    this.relayDepthByAgentId.delete(cleanId);
    this.recordCompletedTurnTimestamp(cleanId, this.now());
    this.releaseConcurrencySlot(cleanId);
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.watches.values()) {
      entry.cancelled = true;
      clearTimeout(entry.timer);
    }
    this.watches.clear();
    this.inFlightRelays.clear();
    this.relayDepthByAgentId.clear();
    this.relayDepthByThreadId.clear();
    this.activeSlotByAgentId.clear();
    this.concurrencyAcquiredAtByAgentId.clear();
    this.concurrencyCountByProvider.clear();
    this.concurrencyCountByModel.clear();
    this.recentCompletedTurns.clear();
  }
}
