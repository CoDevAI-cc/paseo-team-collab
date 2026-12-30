import crypto from "node:crypto";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { extractProviderSnapshotEntries } from "../shared/bot-model-picker.js";
import {
  formatRoutingRelayHeadline,
  formatRoutingSwitchHeadline,
  isProjectAllowedByGuardrails,
  parseAgentRoutingMetadata,
  parseManagedBotMetadata,
  resolveBotAgentModeCandidates,
  resolveBotThreadKind,
  resolveDefaultFirstByteTimeoutSec,
  splitBotProviderSpec,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_SCOPE_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  type AgentRoutingMetadata,
  type BotDefinition,
  type BotThreadSummary,
  type HostModelRoutingSettings,
  type RoutingTier,
  type RoutingTriggerSource,
  type UnattendedChildModeGuardResult,
} from "../shared/contracts.js";
import { settleResultText } from "../shared/result-settlement.js";
import {
  extractMessageText,
  readTimelineEntries,
  redactSecrets,
  truncateCodePoints,
  unwrapTimelineItem,
} from "../shared/turn-classifier.js";
import { TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY } from "./attribution-guard.js";
import type { BotMemoryStore, BotTrackedTriggerRunRow } from "./bot-memory.js";
import type { BotStore } from "./bot-store.js";
import type { BotTaskService } from "./bot-task-service.js";
import {
  appendToolCallBudgetSystemPrompt,
  clearDispatchToolCallBudget,
} from "./dispatch-guards.js";
import type { DispatchSettlementGuard } from "./dispatch-settlement-guard.js";
import {
  applySameProviderModelSwitch,
  type ModelRouter,
  type ModelRouteResolveResult,
  type ProviderParamAdaptResult,
  type SameProviderSwitchAgentRefLike,
} from "./model-router.js";
import {
  buildChildRelayKey,
  buildCrossProviderRelayPrompt,
  classifyFailoverError,
  normalizeCircuitProviderKey,
  type RelayPromptTaskInput,
  type RoutingFailoverManager,
} from "./routing-failover.js";
import type { UsageLedger } from "./usage-ledger.js";

type PaseoApi = PluginHookContext["paseo"];

const SCHEDULE_RUN_ACTIVE_WINDOW_MS = 24 * 60 * 60_000;

export function isUnsupportedModeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /\bmode(?:id)?\b[^.\n]*(?:unsupported|unknown|invalid|unrecognized|not\s+supported)/i.test(
      msg,
    ) || /(?:unsupported|unknown|invalid|unrecognized)\b[^.\n]*\bmode(?:id)?\b/i.test(msg)
  );
}

export function extractProviderModeIds(entry: unknown): readonly string[] | null {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const rec = entry as { modes?: unknown; availableModes?: unknown };
  let raw: unknown[] | null = null;
  if (Array.isArray(rec.availableModes)) {
    raw = rec.availableModes;
  } else if (Array.isArray(rec.modes)) {
    raw = rec.modes;
  }
  if (!raw) {
    return null;
  }
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      ids.push(item.trim());
    } else if (item && typeof item === "object") {
      const id = (item as { id?: unknown }).id;
      if (typeof id === "string" && id.trim()) {
        ids.push(id.trim());
      }
    }
  }
  return ids;
}

export async function resolveProviderSpec(
  bot: Pick<BotDefinition, "provider" | "model">,
  paseo: PaseoApi | null | undefined,
): Promise<string> {
  if (bot.provider) {
    const normalized = splitBotProviderSpec(bot.provider, bot.model);
    if (normalized.provider && normalized.model) {
      return `${normalized.provider}/${normalized.model}`;
    }
    return normalized.provider ?? bot.provider;
  }

  if (paseo?.providers?.snapshot) {
    try {
      const snap = await paseo.providers.snapshot();
      const entries = extractProviderSnapshotEntries(
        snap as Parameters<typeof extractProviderSnapshotEntries>[0],
      );
      if (bot.model) {
        const modelOwner =
          entries.find(
            (e) =>
              e.provider &&
              e.enabled !== false &&
              e.status !== "unavailable" &&
              e.models?.some((m) => m?.id === bot.model),
          ) ?? entries.find((e) => e.provider && e.models?.some((m) => m?.id === bot.model));
        if (modelOwner?.provider) {
          return modelOwner.provider.includes("/")
            ? modelOwner.provider
            : `${modelOwner.provider}/${bot.model}`;
        }
      }
      const availableEntry =
        entries.find((e) => e.provider && e.enabled !== false && e.status !== "unavailable") ??
        entries.find((e) => Boolean(e.provider));
      if (availableEntry?.provider) {
        const firstModel = availableEntry.models?.find((m) => m?.id)?.id;
        return firstModel && !availableEntry.provider.includes("/")
          ? `${availableEntry.provider}/${firstModel}`
          : availableEntry.provider;
      }
    } catch {
      // Fall through to empty provider string
    }
  }

  return "";
}

export async function resolveProviderAvailableModeIds(
  providerSpec: string,
  paseo: PaseoApi | null | undefined,
): Promise<readonly string[] | null> {
  if (!paseo?.providers?.snapshot) {
    return null;
  }
  const providerId = splitBotProviderSpec(providerSpec).provider ?? providerSpec.trim();
  if (!providerId) {
    return null;
  }
  try {
    const snap = await paseo.providers.snapshot();
    const entries = extractProviderSnapshotEntries(
      snap as Parameters<typeof extractProviderSnapshotEntries>[0],
    );
    const matched = entries.find(
      (entry) => entry.provider === providerId || entry.id === providerId,
    );
    return matched ? extractProviderModeIds(matched) : null;
  } catch {
    return null;
  }
}

export function normalizeBotProviderSpec(
  bot: Pick<BotDefinition, "provider" | "model">,
): string | undefined {
  if (!bot.provider) {
    return undefined;
  }
  const split = splitBotProviderSpec(bot.provider, bot.model);
  return split.provider && split.model
    ? `${split.provider}/${split.model}`
    : (split.provider ?? bot.provider);
}

/**
 * Merges `readonly` from routing metadata, in-memory registry, and dispatch labels.
 * Any explicit `true` wins; otherwise falls back to explicit `false`, then `undefined`.
 */
export function resolveEffectiveReadonlyFlag(params: {
  metaReadonly?: boolean;
  registryReadonly?: boolean;
  labels?: Readonly<Record<string, string | undefined>> | null;
}): boolean | undefined {
  const labelReadonly = params.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true";
  if (params.metaReadonly === true || params.registryReadonly === true || labelReadonly) {
    return true;
  }
  if (params.metaReadonly === false || params.registryReadonly === false) {
    return false;
  }
  return undefined;
}

export interface RoutingExecutionKernelDeps {
  readonly botStore: BotStore;
  readonly memoryStore: BotMemoryStore;
  readonly modelRouter?: ModelRouter;
  readonly routingFailover?: RoutingFailoverManager;
  readonly usageLedger?: UsageLedger;
  readonly botTaskService?: Pick<
    BotTaskService,
    "beginPluginDispatchCreate" | "endPluginDispatchCreate"
  >;
  readonly settlementGuard?: Pick<DispatchSettlementGuard, "clearDispatchPaused">;
  readonly getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  readonly getHostId: () => string;
  readonly now?: () => number;
}

export interface RoutedCreateAttemptContext {
  readonly hop: number;
  readonly plannedProvider: string;
  readonly actualProvider: string;
  readonly decision: AgentRoutingMetadata;
  readonly adapted: ProviderParamAdaptResult;
  readonly modeCandidates: readonly (string | undefined)[];
  readonly thinkingOptionId: string | undefined;
  readonly failoverReason: string | null;
  readonly failoverReasonCode?: string | null;
}

export interface ExecuteRoutedCreateInput<THandle extends { id: string }> {
  readonly bot: BotDefinition;
  readonly paseo: PaseoApi;
  readonly scope: "managed_thread" | "dispatched_child";
  readonly reservationPrefix: "managed" | "dispatch" | "relay" | "watch";
  readonly maxHops: number;
  readonly initialHop?: number;
  readonly initialTriedProviders?: readonly string[];
  readonly plannedProviderOverride?: string | null;
  readonly enforceConcurrencyLimit?: boolean;
  readonly resolveRoute: (ctx: {
    hop: number;
    triedProviders: readonly string[];
    plannedProvider: string | null;
  }) => Promise<ModelRouteResolveResult>;
  readonly resolveModeCandidates?: (
    routeRes: Extract<ModelRouteResolveResult, { ok: true }>,
  ) => Promise<readonly (string | undefined)[]>;
  readonly resolveThinkingOptionId?: (
    routeRes: Extract<ModelRouteResolveResult, { ok: true }>,
  ) => string | undefined;
  readonly buildAttemptDecision?: (
    routeRes: Extract<ModelRouteResolveResult, { ok: true }>,
    ctx: { hop: number; plannedProvider: string; candidateMode: string | undefined },
  ) => AgentRoutingMetadata;
  readonly createAgent: (
    attempt: RoutedCreateAttemptContext,
    candidateMode: string | undefined,
    attemptDecision: AgentRoutingMetadata,
  ) => Promise<THandle>;
  readonly beforeCreateWorkspaceId?: string | null;
  readonly isHardBreakerAbort?: (err: unknown) => boolean;
  readonly onRouteExhausted?: (ctx: {
    plannedProvider: string | null;
    triedProviders: readonly string[];
    failoverHops: number;
    reason: string;
    message: string;
  }) => void;
}

export type ExecuteRoutedCreateResult<THandle extends { id: string }> =
  | {
      readonly ok: true;
      readonly handle: THandle;
      readonly decision: AgentRoutingMetadata;
      readonly appliedMode: string | undefined;
      readonly hop: number;
      readonly triedProviders: readonly string[];
      readonly failoverReason: string | null;
      readonly failoverReasonCode?: string | null;
      readonly modeGuard: UnattendedChildModeGuardResult;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly message: string;
      readonly triedProviders: readonly string[];
      readonly failedAtHop: number;
      readonly routeResolutionFailed: boolean;
      readonly modeGuard?: UnattendedChildModeGuardResult;
      readonly rawError?: unknown;
    };

export interface CreateManagedThreadAgentInput {
  readonly bot: BotDefinition;
  readonly threadId: string;
  readonly title: string;
  readonly paseo: PaseoApi | null | undefined;
  readonly triggeredByMemberId?: string | null;
  readonly triggerSource?: RoutingTriggerSource;
  readonly routingOverride?: {
    readonly decision: AgentRoutingMetadata;
    readonly adapted: ProviderParamAdaptResult;
  };
  readonly excludeProviders?: readonly string[];
  readonly plannedProviderOverride?: string | null;
}

export interface ArmManagedThreadWatchInput {
  readonly bot: BotDefinition;
  readonly thread: BotThreadSummary;
  readonly promptText: string;
  readonly triggerSource: RoutingTriggerSource;
  readonly paseo: PaseoApi;
  readonly onRolloverHooks?: Pick<
    RolloverManagedThreadInput,
    "generateThreadId" | "isScheduledRunContext" | "onActiveRunTargetSynced" | "sendRelayPrompt"
  >;
}

export interface CollectTaskContextInput {
  readonly threadIds?: readonly (string | null | undefined)[];
  readonly agentIds?: readonly (string | null | undefined)[];
  readonly explicitTaskIds?: readonly (string | null | undefined)[];
}

export interface RolloverManagedThreadInput {
  readonly botId: string;
  readonly sourceThreadId?: string | null;
  readonly sourceAgentId: string;
  readonly failedProvider: string;
  readonly reason: string;
  readonly interruptedPrompt?: string | null;
  readonly rawTimeline?: unknown;
  readonly sourceMetadata?: unknown;
  readonly triggerSource?: RoutingTriggerSource;
  readonly excludeProviders?: readonly string[];
  readonly explicitProfile?: string | null;
  readonly explicitProvider?: string | null;
  readonly explicitTier?: RoutingTier | null;
  readonly explicitThinkingOptionId?: string | null;
  readonly bypassRelayDepthLimit?: boolean;
  readonly routingEvent?: "relayed" | "switched" | "stepped_down";
  readonly auditAction?: string;
  readonly headlineOverride?: string | null;
  readonly explicitTaskId?: string | null;
  readonly hardBreakerAbortReason?: string | null;
  readonly paseo: PaseoApi | null | undefined;
  readonly nowMs?: number;
  readonly generateThreadId?: (prefix: string) => string;
  readonly isScheduledRunContext?: (
    sourceThread: BotThreadSummary | null,
    threadId: string | null,
    agentId: string | null,
  ) => boolean;
  readonly onActiveRunTargetSynced?: (
    newThreadId: string,
    newAgentId: string,
    oldThreadId: string,
    oldAgentId: string,
    nowMs: number,
  ) => void;
  readonly sendRelayPrompt?: (agentId: string, text: string, paseo: PaseoApi) => Promise<void>;
}

export interface RolloverManagedThreadResult {
  readonly relayed: boolean;
  readonly reason?: string;
  readonly newThreadId?: string;
  readonly newAgentId?: string;
  readonly plannedProvider?: string;
  readonly actualProvider?: string;
  readonly relayDepth?: number;
  readonly headline?: string;
  readonly decision?: AgentRoutingMetadata;
}

export interface RelayDispatchedChildInput {
  readonly agentId: string;
  readonly workspaceId?: string | null;
  readonly failedProvider: string;
  readonly reason: string;
  readonly interruptedPrompt?: string | null;
  readonly rawTimeline?: unknown;
  readonly metadata?: unknown;
  readonly labels?: Readonly<Record<string, string | undefined>> | null;
  readonly title?: string | null;
  readonly systemPrompt?: string | null;
  readonly turnId?: string | null;
  readonly excludeProviders?: readonly string[];
  readonly explicitProfile?: string | null;
  readonly explicitProvider?: string | null;
  readonly explicitTier?: RoutingTier | null;
  readonly explicitThinkingOptionId?: string | null;
  readonly bypassRelayDepthLimit?: boolean;
  readonly routingEvent?: "relayed" | "switched" | "stepped_down";
  readonly auditAction?: string;
  readonly headlineOverride?: string | null;
  readonly explicitTaskId?: string | null;
  readonly triggerSource?: RoutingTriggerSource;
  readonly hardBreakerAbortReason?: string | null;
  readonly paseo: PaseoApi | null | undefined;
  readonly nowMs?: number;
  readonly onClearDispatchPaused?: (dispatchId: string) => void;
}

export interface RelayDispatchedChildResult {
  readonly relayed: boolean;
  readonly reason?: string;
  readonly newAgentId?: string;
  readonly newDispatchId?: string;
  readonly plannedProvider?: string;
  readonly actualProvider?: string;
  readonly relayDepth?: number;
  readonly failoverHops?: number;
  readonly headline?: string;
  readonly decision?: AgentRoutingMetadata;
}

export interface SwitchAgentModelTierInput {
  readonly botId: string;
  readonly targetAgentId: string;
  readonly profile?: string | null;
  readonly provider?: string | null;
  readonly tier?: RoutingTier | null;
  readonly thinkingOptionId?: string | null;
  readonly reason?: string | null;
  readonly taskId?: string | null;
  readonly triggerSource?: RoutingTriggerSource;
  readonly routingEvent?: "switched" | "stepped_down";
  readonly auditAction?: string;
  readonly allowUnmanagedCrossProviderRelay?: boolean;
  readonly paseo: PaseoApi | null | undefined;
  readonly nowMs?: number;
  readonly onRolloverHooks?: Pick<
    RolloverManagedThreadInput,
    "generateThreadId" | "isScheduledRunContext" | "onActiveRunTargetSynced" | "sendRelayPrompt"
  >;
  readonly onClearDispatchPaused?: (dispatchId: string) => void;
}

export interface SwitchAgentModelTierResult {
  readonly ok: boolean;
  readonly mode: "in_place" | "rollover" | "relay" | "skipped";
  readonly via?: "setModel" | "setOptions";
  readonly reason?: string;
  readonly error?: string;
  readonly fromAgentId?: string;
  readonly toAgentId?: string;
  readonly newThreadId?: string;
  readonly newDispatchId?: string;
  readonly fromProvider?: string;
  readonly toProvider?: string;
  readonly headline?: string;
  readonly decision?: AgentRoutingMetadata;
}

function buildDefaultThreadId(memoryStore: BotMemoryStore, prefix: string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
    if (!memoryStore.getThread(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Failed to allocate unique thread ID with prefix '${prefix}' after 8 attempts`);
}

function extractInstructionFromTimeline(
  rawTimeline: unknown,
  turnId?: string | null,
): string | null {
  const timelineEntries = readTimelineEntries(rawTimeline);
  const cleanTurnId = turnId?.trim() || "";
  if (cleanTurnId) {
    for (const entry of timelineEntries) {
      if (entry.turnId !== cleanTurnId) continue;
      const item = unwrapTimelineItem(entry);
      if (item.type === "user_message") {
        const text = extractMessageText(item);
        if (text && text.trim()) {
          return text.trim();
        }
      }
    }
  }
  for (const entry of timelineEntries) {
    const item = unwrapTimelineItem(entry);
    if (item.type === "user_message") {
      const text = extractMessageText(item);
      if (text && text.trim()) {
        return text.trim();
      }
    }
  }
  return null;
}

export class RoutingExecutionKernel {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly modelRouter?: ModelRouter;
  private readonly routingFailover?: RoutingFailoverManager;
  private readonly usageLedger?: UsageLedger;
  private botTaskService?: Pick<
    BotTaskService,
    "beginPluginDispatchCreate" | "endPluginDispatchCreate"
  >;
  private readonly settlementGuard?: Pick<DispatchSettlementGuard, "clearDispatchPaused">;
  private readonly getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  private readonly getHostId: () => string;
  private readonly now: () => number;
  private readonly rolloverArchivingAgentIds = new Set<string>();

  constructor(deps: RoutingExecutionKernelDeps) {
    this.botStore = deps.botStore;
    this.memoryStore = deps.memoryStore;
    this.modelRouter = deps.modelRouter;
    this.routingFailover = deps.routingFailover;
    this.usageLedger = deps.usageLedger;
    this.botTaskService = deps.botTaskService;
    this.settlementGuard = deps.settlementGuard;
    this.getHostModelRoutingSettings = deps.getHostModelRoutingSettings;
    this.getHostId = deps.getHostId;
    this.now = deps.now ?? (() => Date.now());
  }

  setBotTaskService(
    service:
      | Pick<BotTaskService, "beginPluginDispatchCreate" | "endPluginDispatchCreate">
      | undefined,
  ): void {
    this.botTaskService = service;
  }

  isRolloverArchiving(agentId: string): boolean {
    return this.rolloverArchivingAgentIds.has(agentId.trim());
  }

  private getCircuitBreaker() {
    return this.routingFailover?.getCircuitBreaker() ?? this.modelRouter?.getCircuitBreaker();
  }

  private syncBotPrimaryAgentId(
    botId: string,
    nextPrimaryAgentId: string | null,
    timestamp?: string,
  ): void {
    const latestBot = this.botStore.getBot(botId);
    if (!latestBot || latestBot.primaryAgentId === nextPrimaryAgentId) {
      return;
    }
    this.botStore.upsertBot({
      ...latestBot,
      primaryAgentId: nextPrimaryAgentId,
      updatedAt: timestamp ?? new Date(this.now()).toISOString(),
    });
  }

  hasAlternateFallbackCandidate(
    bot: BotDefinition,
    currentProvider: string,
    triggerSource: RoutingTriggerSource,
  ): boolean {
    const hostSettings = this.getHostModelRoutingSettings?.();
    if (!hostSettings || hostSettings.enabled === false) {
      return false;
    }
    let presetId = bot.routingPolicy?.defaultPresetId?.trim() || "impl";
    if (triggerSource === "scheduled" && hostSettings.presets.scheduled) {
      presetId = "scheduled";
    } else if (triggerSource === "background" && hostSettings.presets.background) {
      presetId = "background";
    }
    const basePreset = hostSettings.presets[presetId] ?? hostSettings.presets.impl;
    const override = bot.routingPolicy?.presetOverrides?.[presetId];
    const chain = override?.fallbackChain ?? basePreset?.fallbackChain ?? [];
    const currentKey = normalizeCircuitProviderKey(currentProvider);
    const breaker = this.getCircuitBreaker();
    for (const fb of chain) {
      const fbKey = normalizeCircuitProviderKey(fb.provider);
      if (fbKey && fbKey !== currentKey && !breaker?.isOpen(fb.provider)) {
        return true;
      }
    }
    for (const catalogKey of Object.keys(hostSettings.catalog ?? {})) {
      const catKey = normalizeCircuitProviderKey(catalogKey);
      if (catKey && catKey !== currentKey && !breaker?.isOpen(catalogKey)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Unified 9-step routed creation primitive:
   * route resolve -> slot reserve -> modeCandidates create loop -> slot transfer/release ->
   * retryable-only circuit breaker recording -> multi-hop failover or exhaustion callback.
   */
  async executeRoutedCreate<THandle extends { id: string }>(
    input: ExecuteRoutedCreateInput<THandle>,
  ): Promise<ExecuteRoutedCreateResult<THandle>> {
    const maxHops = Math.max(1, Math.trunc(input.maxHops));
    const initialHop = Math.max(0, Math.trunc(input.initialHop ?? 0));
    const triedProviders: string[] = [...(input.initialTriedProviders ?? [])];
    let plannedProvider: string | null = input.plannedProviderOverride?.trim() || null;
    let lastCreateErr: unknown = null;
    let lastModeGuard: UnattendedChildModeGuardResult | undefined;
    let lastFailoverReason: string | null = null;
    let lastFailoverReasonCode: string | null = null;
    const breaker = this.getCircuitBreaker();

    for (let offset = 0; offset < maxHops; offset += 1) {
      const hop = initialHop + offset;
      const isLastHop = offset === maxHops - 1;
      const routeRes = await input.resolveRoute({ hop, triedProviders, plannedProvider });
      if (!routeRes.ok) {
        input.onRouteExhausted?.({
          plannedProvider,
          triedProviders,
          failoverHops: hop,
          reason: routeRes.reason,
          message: routeRes.message,
        });
        return {
          ok: false,
          reason: routeRes.reason,
          message: routeRes.message,
          triedProviders,
          failedAtHop: hop,
          routeResolutionFailed: true,
          modeGuard: routeRes.modeGuard,
          ...(lastCreateErr !== null ? { rawError: lastCreateErr } : {}),
        };
      }

      if (!plannedProvider) {
        plannedProvider = routeRes.decision.plannedProvider;
      }
      const providerSpec = routeRes.decision.actualProvider;
      lastModeGuard = routeRes.adapted.modeGuard;

      const resolvedModeCandidates = input.resolveModeCandidates
        ? await input.resolveModeCandidates(routeRes)
        : routeRes.adapted.modeCandidates;
      const modeCandidates: readonly (string | undefined)[] =
        resolvedModeCandidates.length > 0 ? resolvedModeCandidates : [undefined];
      const thinkingOptionId = input.resolveThinkingOptionId
        ? input.resolveThinkingOptionId(routeRes)
        : routeRes.adapted.thinkingOptionId;

      const reservationKey = this.routingFailover
        ? `pending:${input.reservationPrefix}:${this.now()}:${Math.random().toString(36).slice(2, 8)}`
        : null;
      let acquiredSlot = false;
      if (reservationKey && this.routingFailover) {
        acquiredSlot = this.routingFailover.acquireConcurrencySlot(reservationKey, providerSpec, {
          enforceLimit: input.enforceConcurrencyLimit !== false,
        });
        if (!acquiredSlot && input.enforceConcurrencyLimit !== false) {
          triedProviders.push(providerSpec);
          lastFailoverReason = `concurrency_limit:${providerSpec}`;
          lastFailoverReasonCode = "concurrency_limit";
          if (isLastHop) {
            const message = `Routing concurrency limit reached for all ${input.scope === "managed_thread" ? "managed thread" : "dispatch"} candidates (${triedProviders.join(", ")}).`;
            input.onRouteExhausted?.({
              plannedProvider,
              triedProviders,
              failoverHops: hop,
              reason: "concurrency_limit",
              message,
            });
            return {
              ok: false,
              reason: "concurrency_limit",
              message,
              triedProviders,
              failedAtHop: hop,
              routeResolutionFailed: false,
              modeGuard: lastModeGuard,
            };
          }
          continue;
        }
      }

      let handle: THandle | null = null;
      let appliedMode: string | undefined;
      let modeErr: unknown = null;
      let lastAttemptDecision: AgentRoutingMetadata | null = null;
      const wsId = input.beforeCreateWorkspaceId?.trim() || "";
      let taskService: RoutingExecutionKernelDeps["botTaskService"] | undefined;
      let beganDispatchCreate = false;

      try {
        taskService = wsId ? this.botTaskService : undefined;
        if (taskService) {
          taskService.beginPluginDispatchCreate(wsId);
          beganDispatchCreate = true;
        }
        const attemptBase: RoutedCreateAttemptContext = {
          hop,
          plannedProvider,
          actualProvider: providerSpec,
          decision: routeRes.decision,
          adapted: routeRes.adapted,
          modeCandidates,
          thinkingOptionId,
          failoverReason: lastFailoverReason,
          failoverReasonCode: lastFailoverReasonCode,
        };
        for (let i = 0; i < modeCandidates.length; i += 1) {
          const candidateMode = modeCandidates[i];
          const attemptDecision: AgentRoutingMetadata = input.buildAttemptDecision
            ? input.buildAttemptDecision(routeRes, { hop, plannedProvider, candidateMode })
            : {
                ...routeRes.decision,
                plannedProvider,
                fallbackUsed: hop > 0 ? true : routeRes.decision.fallbackUsed,
                failoverHops: hop,
                relayDepth: routeRes.decision.relayDepth ?? 0,
                firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
              };
          if (candidateMode) {
            attemptDecision.modeId = candidateMode;
          } else {
            delete attemptDecision.modeId;
          }
          lastAttemptDecision = attemptDecision;
          try {
            handle = await input.createAgent(attemptBase, candidateMode, attemptDecision);
            appliedMode = candidateMode;
            break;
          } catch (err) {
            modeErr = err;
            if (!candidateMode || !isUnsupportedModeError(err) || i === modeCandidates.length - 1) {
              break;
            }
          }
        }
        if (handle && acquiredSlot && reservationKey && this.routingFailover) {
          this.routingFailover.transferConcurrencySlot(reservationKey, handle.id, {
            snapshot: (handle as { current?: () => unknown }).current?.(),
          });
          // Slot ownership moved to handle.id; do not release reservationKey in finally.
          acquiredSlot = false;
        }
      } finally {
        if (acquiredSlot && reservationKey && this.routingFailover) {
          this.routingFailover.releaseConcurrencySlot(reservationKey);
        }
        if (beganDispatchCreate && taskService) {
          taskService.endPluginDispatchCreate(wsId);
        }
      }

      if (handle && lastAttemptDecision) {
        return {
          ok: true,
          handle,
          decision: lastAttemptDecision,
          appliedMode,
          hop,
          triedProviders,
          failoverReason: lastFailoverReason,
          failoverReasonCode: lastFailoverReasonCode,
          modeGuard: routeRes.adapted.modeGuard,
        };
      }

      lastCreateErr = modeErr;
      if (input.isHardBreakerAbort?.(modeErr)) {
        const message =
          modeErr instanceof Error ? modeErr.message : "Hard breaker aborted routed create";
        input.onRouteExhausted?.({
          plannedProvider,
          triedProviders,
          failoverHops: hop,
          reason: "hard_breaker",
          message,
        });
        return {
          ok: false,
          reason: "hard_breaker",
          message,
          triedProviders,
          failedAtHop: hop,
          routeResolutionFailed: false,
          modeGuard: lastModeGuard,
          rawError: modeErr,
        };
      }

      const errClass = classifyFailoverError(modeErr);
      if (errClass.retryable && errClass.kind !== "non_retryable") {
        breaker?.recordFailure(providerSpec, {
          kind: errClass.kind,
          errorMessage: errClass.errorMessage,
          quotaResetAt: errClass.quotaResetAt,
        });
      }
      triedProviders.push(providerSpec);
      lastFailoverReason = errClass.errorMessage;
      lastFailoverReasonCode = errClass.reason;
      if (!errClass.retryable || isLastHop) {
        const message =
          modeErr instanceof Error
            ? modeErr.message
            : `Failed to create ${input.scope === "managed_thread" ? "managed thread" : "dispatched child"} agent`;
        input.onRouteExhausted?.({
          plannedProvider,
          triedProviders,
          failoverHops: hop,
          reason: errClass.retryable ? "create_failed" : "non_retryable",
          message,
        });
        return {
          ok: false,
          reason: errClass.retryable ? "create_failed" : "non_retryable",
          message,
          triedProviders,
          failedAtHop: hop,
          routeResolutionFailed: false,
          modeGuard: lastModeGuard,
          rawError: modeErr,
        };
      }
    }

    const fallbackMsg =
      lastCreateErr instanceof Error
        ? lastCreateErr.message
        : `Failed to create ${input.scope === "managed_thread" ? "managed thread" : "dispatched child"} agent`;
    return {
      ok: false,
      reason: "max_failover_hops_exceeded",
      message: fallbackMsg,
      triedProviders,
      failedAtHop: initialHop + maxHops - 1,
      routeResolutionFailed: false,
      modeGuard: lastModeGuard,
      ...(lastCreateErr !== null ? { rawError: lastCreateErr } : {}),
    };
  }

  async createManagedThreadAgent(input: CreateManagedThreadAgentInput): Promise<string | null> {
    const { bot, threadId, title, paseo } = input;
    if (!paseo?.agents?.create) {
      return null;
    }
    const botDir = this.botStore.ensureBotDir(bot.id);
    const baseLabels: Record<string, string> = {
      "team-collab.bot": bot.id,
      "team-collab.bot-scope": bot.scope,
    };
    const baseMetadata: Record<string, string> = {
      [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id,
      [TEAM_COLLAB_BOT_SCOPE_META_KEY]: bot.scope,
      [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: threadId,
    };
    const normalizedTriggeredBy =
      typeof input.triggeredByMemberId === "string" ? input.triggeredByMemberId.trim() : "";
    if (normalizedTriggeredBy && normalizedTriggeredBy !== SYSTEM_BOT_MEMBER_ID) {
      baseMetadata[TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY] = normalizedTriggeredBy;
    }
    const baseRequest = {
      cwd: botDir,
      title,
      background: true,
      labels: baseLabels,
      metadata: baseMetadata,
    };

    const finishWithHandle = async (
      handle: Awaited<ReturnType<NonNullable<PaseoApi["agents"]>["create"]>> | null,
      routingDecision: AgentRoutingMetadata | null,
      appliedMode?: string,
    ): Promise<string | null> => {
      const createdId = handle?.id ?? null;
      if (createdId && routingDecision && this.modelRouter) {
        const finalDecision: AgentRoutingMetadata = { ...routingDecision };
        if (appliedMode) {
          finalDecision.modeId = appliedMode;
        } else {
          delete finalDecision.modeId;
        }
        this.modelRouter.registerActiveRouting(createdId, finalDecision);
        if (typeof finalDecision.relayDepth === "number") {
          this.routingFailover?.recordRelayDepth({
            agentId: createdId,
            threadId,
            depth: finalDecision.relayDepth,
          });
        }
      }
      const createdWsId = (handle as { workspaceId?: string } | null)?.workspaceId;
      if (createdWsId && paseo.workspaces?.ref) {
        await paseo.workspaces
          .ref(createdWsId)
          .setMetadata({
            [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id,
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: bot.scope,
          })
          .catch(() => {});
      }
      return createdId;
    };

    if (input.routingOverride) {
      const { decision, adapted } = input.routingOverride;
      const execRes = await this.executeRoutedCreate({
        bot,
        paseo,
        scope: "managed_thread",
        reservationPrefix: "managed",
        maxHops: 1,
        enforceConcurrencyLimit: false,
        plannedProviderOverride: decision.plannedProvider,
        resolveRoute: async () => ({
          ok: true,
          decision,
          adapted,
          repoConfig: null,
          summary: "",
          firstByteTimeoutSec: decision.firstByteTimeoutSec ?? 0,
        }),
        buildAttemptDecision: (_routeRes, { candidateMode }) => {
          const next: AgentRoutingMetadata = { ...decision };
          if (candidateMode) {
            next.modeId = candidateMode;
          } else {
            delete next.modeId;
          }
          return next;
        },
        createAgent: async (_attempt, candidateMode, attemptDecision) =>
          paseo.agents.create({
            ...baseRequest,
            metadata: {
              ...baseMetadata,
              [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(attemptDecision),
            },
            config: {
              provider: decision.actualProvider,
              ...(candidateMode ? { modeId: candidateMode } : {}),
              ...(adapted.thinkingOptionId ? { thinkingOptionId: adapted.thinkingOptionId } : {}),
            },
          }),
      });
      if (!execRes.ok) {
        throw execRes.rawError instanceof Error
          ? execRes.rawError
          : new Error(execRes.message || "Failed to create relayed managed thread agent");
      }
      return finishWithHandle(execRes.handle, decision, execRes.appliedMode);
    }

    const hostRoutingEnabled = this.getHostModelRoutingSettings?.()?.enabled !== false;
    const shouldUseRouter =
      Boolean(this.modelRouter) &&
      (input.triggerSource === "scheduled" ||
        input.triggerSource === "background" ||
        hostRoutingEnabled);

    if (shouldUseRouter && this.modelRouter) {
      const modelRouter = this.modelRouter;
      let normalizedBotSpec: string | undefined = normalizeBotProviderSpec(bot);
      if (!normalizedBotSpec && bot.model && paseo?.providers?.snapshot) {
        try {
          const snap = await paseo.providers.snapshot();
          const entries = extractProviderSnapshotEntries(
            snap as Parameters<typeof extractProviderSnapshotEntries>[0],
          );
          const owner =
            entries.find(
              (e) =>
                e.provider &&
                e.enabled !== false &&
                e.status !== "unavailable" &&
                e.models?.some((m) => m?.id === bot.model),
            ) ?? entries.find((e) => e.provider && e.models?.some((m) => m?.id === bot.model));
          if (owner?.provider) {
            normalizedBotSpec = owner.provider.includes("/")
              ? owner.provider
              : `${owner.provider}/${bot.model}`;
          }
        } catch {
          // Leave normalizedBotSpec undefined when snapshot lookup fails
        }
      }

      const triggerSource = input.triggerSource ?? "manual";
      const preferBotExplicitProvider =
        (triggerSource === "manual" || triggerSource === "delegation") &&
        !bot.routingPolicy?.defaultPresetId?.trim() &&
        Boolean(normalizedBotSpec);

      const execRes = await this.executeRoutedCreate({
        bot,
        paseo,
        scope: "managed_thread",
        reservationPrefix: "managed",
        maxHops: 3,
        initialHop: 0,
        initialTriedProviders: input.excludeProviders,
        plannedProviderOverride: input.plannedProviderOverride,
        resolveRoute: ({ hop, triedProviders, plannedProvider }) =>
          modelRouter.resolve({
            bot,
            paseo: paseo as never,
            triggerSource,
            leaf: false,
            fallbackDefaultProvider: normalizedBotSpec,
            // Wave 0 #138: preserve explicit bot model on hop 0 when no defaultPresetId is set.
            ...(preferBotExplicitProvider && hop === 0 && normalizedBotSpec
              ? { explicitProvider: normalizedBotSpec }
              : {}),
            ...(triedProviders.length > 0 ? { excludeProviders: triedProviders } : {}),
            ...(plannedProvider ? { plannedProviderOverride: plannedProvider } : {}),
          }),
        resolveModeCandidates: async (routeRes) => {
          const availableModeIds = await resolveProviderAvailableModeIds(
            routeRes.decision.actualProvider,
            paseo,
          );
          return routeRes.adapted.modeStripped ||
            (Array.isArray(availableModeIds) && availableModeIds.length === 0)
            ? [undefined]
            : [
                ...resolveBotAgentModeCandidates(bot.guardrails.writePolicy, availableModeIds),
                undefined,
              ];
        },
        resolveThinkingOptionId: (routeRes) =>
          routeRes.adapted.thinkingOptionId ??
          (routeRes.decision.actualProvider === normalizedBotSpec &&
          !routeRes.adapted.thinkingStripped
            ? bot.thinkingOptionId
            : undefined),
        createAgent: async (attempt, candidateMode, attemptDecision) =>
          paseo.agents.create({
            ...baseRequest,
            metadata: {
              ...baseMetadata,
              [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(attemptDecision),
            },
            config: {
              provider: attempt.actualProvider,
              ...(candidateMode ? { modeId: candidateMode } : {}),
              ...(attempt.thinkingOptionId ? { thinkingOptionId: attempt.thinkingOptionId } : {}),
            },
          }),
      });

      if (execRes.ok) {
        return finishWithHandle(execRes.handle, execRes.decision, execRes.appliedMode);
      }

      const fallthroughToLegacy =
        execRes.routeResolutionFailed &&
        execRes.failedAtHop === 0 &&
        execRes.reason !== "circuit_open";
      if (!fallthroughToLegacy) {
        if (execRes.routeResolutionFailed) {
          throw new Error(
            execRes.rawError instanceof Error
              ? `${execRes.message} (last error: ${execRes.rawError.message})`
              : execRes.message,
          );
        }
        throw execRes.rawError instanceof Error
          ? execRes.rawError
          : new Error(execRes.message || "Failed to create managed thread agent");
      }
    }

    const providerSpec = await resolveProviderSpec(bot, paseo);
    if (!providerSpec) {
      throw new Error(
        "No available provider found for bot thread creation. Configure a provider or ensure the host reports available providers.",
      );
    }
    const availableModeIds = await resolveProviderAvailableModeIds(providerSpec, paseo);
    const modeCandidates = resolveBotAgentModeCandidates(
      bot.guardrails.writePolicy,
      availableModeIds,
    );
    let handle: Awaited<ReturnType<NonNullable<PaseoApi["agents"]>["create"]>> | null = null;
    for (const modeId of modeCandidates) {
      try {
        handle = await paseo.agents.create({
          ...baseRequest,
          config: {
            provider: providerSpec,
            modeId,
            ...(bot.thinkingOptionId ? { thinkingOptionId: bot.thinkingOptionId } : {}),
          },
        });
        break;
      } catch (err) {
        if (!isUnsupportedModeError(err)) {
          throw err;
        }
      }
    }
    if (!handle) {
      handle = await paseo.agents.create({
        ...baseRequest,
        config: {
          provider: providerSpec,
          ...(bot.thinkingOptionId ? { thinkingOptionId: bot.thinkingOptionId } : {}),
        },
      });
    }
    return finishWithHandle(handle, null);
  }

  armManagedThreadFirstByteWatch(input: ArmManagedThreadWatchInput): void {
    if (!this.routingFailover || !this.modelRouter) {
      return;
    }
    const hostSettings = this.getHostModelRoutingSettings?.();
    if (hostSettings?.enabled === false) {
      return;
    }
    if (input.bot.routingPolicy?.allowCrossProviderRelay === false) {
      return;
    }
    const isPrimary = input.thread.isPrimary || input.bot.primaryAgentId === input.thread.agentId;
    const allowPrimaryRollover =
      input.bot.routingPolicy?.autoRolloverPrimaryThreads ??
      hostSettings?.autoRolloverPrimaryThreads ??
      true;
    if (isPrimary && allowPrimaryRollover === false) {
      return;
    }
    const activeRouting = this.modelRouter.getActiveRouting(input.thread.agentId);
    const relayDepth = this.routingFailover.getRelayDepth({
      agentId: input.thread.agentId,
      threadId: input.thread.threadId,
      modelRouter: this.modelRouter,
    });
    if (relayDepth >= 1) {
      return;
    }
    let currentProvider = activeRouting?.actualProvider || "";
    if (!currentProvider && input.bot.provider) {
      if (input.bot.model && !input.bot.provider.includes("/")) {
        currentProvider = `${input.bot.provider}/${input.bot.model}`;
      } else {
        currentProvider = input.bot.provider;
      }
    }
    if (
      !currentProvider ||
      !this.hasAlternateFallbackCandidate(input.bot, currentProvider, input.triggerSource)
    ) {
      return;
    }
    const timeoutSec =
      activeRouting?.firstByteTimeoutSec ??
      resolveDefaultFirstByteTimeoutSec(activeRouting?.presetId);
    this.routingFailover.watchFirstByte({
      agentId: input.thread.agentId,
      timeoutSec,
      presetId: activeRouting?.presetId ?? null,
      paseo: input.paseo as never,
      onTimeout: async () => {
        this.routingFailover?.getCircuitBreaker().recordFailure(currentProvider, {
          kind: "timeout",
          errorMessage: `first_byte_timeout:${timeoutSec}s`,
        });
        await this.rolloverManagedThread({
          botId: input.bot.id,
          sourceThreadId: input.thread.threadId,
          sourceAgentId: input.thread.agentId,
          failedProvider: currentProvider,
          reason: `first_byte_timeout:${timeoutSec}s`,
          interruptedPrompt: input.promptText,
          triggerSource: input.triggerSource,
          paseo: input.paseo,
          ...input.onRolloverHooks,
        });
      },
    });
  }

  collectTaskContextForRelay(params: CollectTaskContextInput): {
    taskIds: string[];
    promptTasks: RelayPromptTaskInput[];
  } {
    const taskIdSet = new Set<string>();
    for (const raw of params.explicitTaskIds ?? []) {
      const clean = raw?.trim();
      if (clean) taskIdSet.add(clean);
    }
    for (const rawThreadId of params.threadIds ?? []) {
      const tid = rawThreadId?.trim();
      if (!tid) continue;
      for (const taskId of this.memoryStore.findTaskIdsByLink("thread", tid)) {
        taskIdSet.add(taskId);
      }
      for (const row of this.memoryStore.listThreadScopedTasks(tid)) {
        taskIdSet.add(row.taskId);
      }
    }
    for (const rawAgentId of params.agentIds ?? []) {
      const aid = rawAgentId?.trim();
      if (!aid) continue;
      for (const taskId of this.memoryStore.findTaskIdsByLink("agent", aid)) {
        taskIdSet.add(taskId);
      }
    }
    const taskIds = Array.from(taskIdSet);
    const promptTasks: RelayPromptTaskInput[] = [];
    for (const taskId of taskIds.slice(0, 3)) {
      const row = this.memoryStore.getTask(taskId);
      if (!row) continue;
      const deliverables = this.memoryStore.listTaskDeliverables(taskId);
      promptTasks.push({
        taskId: row.taskId,
        title: row.title,
        status: row.status,
        summary: row.summary,
        acceptanceCriteria: row.acceptanceCriteria,
        deliverables: deliverables.map((d) => ({ kind: d.kind, label: d.label, ref: d.ref })),
      });
    }
    return { taskIds, promptTasks };
  }

  async rolloverManagedThread(
    input: RolloverManagedThreadInput,
  ): Promise<RolloverManagedThreadResult> {
    if (input.hardBreakerAbortReason) {
      return { relayed: false, reason: "hard_breaker" };
    }
    if (!this.modelRouter) {
      return { relayed: false, reason: "router_unavailable" };
    }
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      return { relayed: false, reason: "bot_not_found" };
    }
    if (!input.paseo?.agents?.create || !input.paseo?.agents?.ref) {
      return { relayed: false, reason: "paseo_unavailable" };
    }
    const sourceThread =
      (input.sourceThreadId ? this.memoryStore.getThread(input.sourceThreadId) : null) ??
      this.memoryStore.getThreadByAgentId(input.sourceAgentId);
    if (!sourceThread || sourceThread.botId !== bot.id) {
      return { relayed: false, reason: "thread_not_found" };
    }
    if (bot.routingPolicy?.allowCrossProviderRelay === false) {
      return { relayed: false, reason: "relay_disabled" };
    }
    const isPrimary = sourceThread.isPrimary || bot.primaryAgentId === sourceThread.agentId;
    const hostSettings = this.getHostModelRoutingSettings?.();
    const allowPrimaryRollover =
      bot.routingPolicy?.autoRolloverPrimaryThreads ??
      hostSettings?.autoRolloverPrimaryThreads ??
      true;
    if (isPrimary && allowPrimaryRollover === false) {
      return { relayed: false, reason: "primary_rollover_disabled" };
    }
    const routingEvent = input.routingEvent ?? "relayed";
    const isExplicitSwitch = routingEvent !== "relayed";
    const currentRelayDepth =
      this.routingFailover?.getRelayDepth({
        agentId: input.sourceAgentId,
        threadId: sourceThread.threadId,
        metadata: input.sourceMetadata,
        modelRouter: this.modelRouter,
      }) ??
      Math.max(
        parseAgentRoutingMetadata(input.sourceMetadata)?.relayDepth ?? 0,
        this.modelRouter.getActiveRouting(input.sourceAgentId)?.relayDepth ?? 0,
      );
    const maxRelayDepth = isExplicitSwitch || input.bypassRelayDepthLimit ? 4 : 1;
    if (currentRelayDepth >= maxRelayDepth) {
      return { relayed: false, reason: "relay_depth_exceeded" };
    }

    const relayKey = `thread:${sourceThread.threadId}:${input.sourceAgentId}`;
    if (this.routingFailover && !this.routingFailover.tryBeginRelay(relayKey)) {
      return { relayed: false, reason: "relay_in_flight" };
    }
    this.routingFailover?.markProgress(input.sourceAgentId);

    const sourceAgentKey = input.sourceAgentId.trim();
    const prevPrimaryAgentId = bot.primaryAgentId ?? null;
    try {
      const existingMeta =
        parseAgentRoutingMetadata(input.sourceMetadata) ??
        this.modelRouter.getActiveRouting(input.sourceAgentId);
      const plannedProvider =
        existingMeta?.plannedProvider?.trim() || input.failedProvider.trim() || "unknown";
      const normalizedBotSpec = normalizeBotProviderSpec(bot);
      const effectiveTrigger =
        input.triggerSource ??
        existingMeta?.triggerSource ??
        (resolveBotThreadKind(sourceThread) === "schedule" ? "scheduled" : "manual");
      const explicitProviderKey = normalizeCircuitProviderKey(input.explicitProvider);
      const failedProviderKey = normalizeCircuitProviderKey(input.failedProvider);
      const excludeList = Array.from(
        new Set(
          [
            ...(explicitProviderKey && explicitProviderKey === failedProviderKey
              ? []
              : [input.failedProvider]),
            ...(input.excludeProviders ?? []),
          ].filter(Boolean),
        ),
      );
      const routeRes = await this.modelRouter.resolve({
        bot,
        paseo: input.paseo as never,
        profile:
          input.explicitProfile?.trim() ||
          existingMeta?.presetId ||
          (effectiveTrigger === "scheduled" ? "scheduled" : null),
        explicitProvider: input.explicitProvider ?? null,
        tierOverride: input.explicitTier ?? null,
        explicitThinkingOptionId: input.explicitThinkingOptionId ?? null,
        triggerSource: effectiveTrigger === "relay" ? "manual" : effectiveTrigger,
        leaf: false,
        fallbackDefaultProvider: normalizedBotSpec,
        excludeProviders: excludeList,
        plannedProviderOverride: plannedProvider,
      });
      if (!routeRes.ok) {
        return { relayed: false, reason: routeRes.reason };
      }

      const nextRelayDepth = isExplicitSwitch
        ? currentRelayDepth
        : Math.min(4, currentRelayDepth + 1);
      const nextDecision: AgentRoutingMetadata = {
        ...routeRes.decision,
        plannedProvider: isExplicitSwitch ? routeRes.decision.actualProvider : plannedProvider,
        fallbackUsed: isExplicitSwitch ? routeRes.decision.fallbackUsed : true,
        relayDepth: nextRelayDepth,
        relayFromAgentId: input.sourceAgentId,
        relayFromThreadId: sourceThread.threadId,
        firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
        ...(isExplicitSwitch ? { switchedFromProvider: input.failedProvider } : {}),
      };
      const newThreadId = input.generateThreadId
        ? input.generateThreadId("thr_relay")
        : buildDefaultThreadId(this.memoryStore, "thr_relay");
      const newTitle = sourceThread.title.slice(0, 120);
      const sourceIsScheduled = input.isScheduledRunContext
        ? input.isScheduledRunContext(
            sourceThread,
            sourceThread.threadId,
            sourceThread.agentId || input.sourceAgentId,
          )
        : resolveBotThreadKind(sourceThread) === "schedule" ||
          sourceThread.threadId.startsWith("thr_sched") ||
          sourceThread.threadId.startsWith("thr_evt");

      // Atomic rollover: create idle continuation agent FIRST (no prompt sent yet -> zero dual runs).
      // If creation fails, old agent, slot, routing, thread row, and primary binding remain untouched.
      let newAgentId: string | null = null;
      try {
        newAgentId = await this.createManagedThreadAgent({
          bot,
          threadId: newThreadId,
          title: newTitle,
          paseo: input.paseo,
          triggeredByMemberId: sourceIsScheduled ? null : sourceThread.createdByMemberId,
          triggerSource: "relay",
          routingOverride: { decision: nextDecision, adapted: routeRes.adapted },
        });
      } catch {
        return { relayed: false, reason: "create_failed" };
      }
      if (!newAgentId) {
        return { relayed: false, reason: "create_failed" };
      }
      this.routingFailover?.recordRelayDepth({
        agentId: newAgentId,
        threadId: newThreadId,
        depth: nextRelayDepth,
      });

      const nowMs = input.nowMs ?? this.now();
      const nowIso = new Date(nowMs).toISOString();
      const headline = redactSecrets(
        input.headlineOverride?.trim() ||
          formatRoutingRelayHeadline(plannedProvider, nextDecision.actualProvider, input.reason),
      );

      // Commit DB bindings atomically; roll back the newly created agent & DB mutations on error.
      let oldThreadArchivedInDb = false;
      let newThreadUpserted = false;
      let primarySynced = false;
      const patchedRuns: Array<{ runId: string; prev: BotTrackedTriggerRunRow }> = [];
      try {
        this.memoryStore.setThreadArchived(sourceThread.threadId, true, "user", nowIso);
        oldThreadArchivedInDb = true;

        const newThread: BotThreadSummary = {
          threadId: newThreadId,
          botId: bot.id,
          agentId: newAgentId,
          title: newTitle,
          isPrimary,
          kind: sourceIsScheduled ? "schedule" : resolveBotThreadKind(sourceThread),
          sourceAgentRef: sourceThread.sourceAgentRef ?? null,
          titleSource: sourceThread.titleSource ?? "user",
          createdByMemberId: sourceIsScheduled ? null : sourceThread.createdByMemberId,
          createdAt: nowIso,
          lastActivityAt: nowIso,
        };
        this.memoryStore.upsertThread(newThread);
        newThreadUpserted = true;

        if (isPrimary) {
          this.syncBotPrimaryAgentId(bot.id, newAgentId, nowIso);
          primarySynced = true;
        }

        const sinceIso = new Date(nowMs - SCHEDULE_RUN_ACTIVE_WINDOW_MS).toISOString();
        const activeRunsMap = new Map<string, BotTrackedTriggerRunRow>();
        for (const row of this.memoryStore.listActiveScheduleRunsByThreadId(
          sourceThread.threadId,
          sinceIso,
        )) {
          activeRunsMap.set(row.runId, row);
        }
        for (const row of this.memoryStore.listActiveScheduleRunsByAgentId(
          input.sourceAgentId,
          sinceIso,
        )) {
          activeRunsMap.set(row.runId, row);
        }
        for (const run of activeRunsMap.values()) {
          patchedRuns.push({ runId: run.runId, prev: run });
          this.memoryStore.patchTriggerRunDispatch(run.runId, {
            threadId: newThreadId,
            threadTitle: newTitle,
            agentId: newAgentId,
            fallbackReason: headline,
          });
        }
        if (activeRunsMap.size > 0) {
          input.onActiveRunTargetSynced?.(
            newThreadId,
            newAgentId,
            sourceThread.threadId,
            input.sourceAgentId,
            nowMs,
          );
        }
      } catch {
        for (const entry of patchedRuns) {
          try {
            this.memoryStore.patchTriggerRunDispatch(entry.runId, {
              threadId: entry.prev.threadId ?? null,
              threadTitle: entry.prev.threadTitle ?? null,
              agentId: entry.prev.agentId ?? null,
              fallbackReason: entry.prev.fallbackReason ?? null,
            });
          } catch {
            // Best-effort rollback
          }
        }
        if (newThreadUpserted) {
          try {
            this.memoryStore.deleteThreadWithPrimaryFallback(bot.id, newThreadId);
          } catch {
            // Best-effort rollback
          }
        }
        if (oldThreadArchivedInDb && !sourceThread.archivedAt) {
          try {
            this.memoryStore.setThreadArchived(sourceThread.threadId, false, undefined, nowIso);
          } catch {
            // Best-effort rollback
          }
        }
        if (sourceThread.isPrimary && !sourceThread.archivedAt) {
          try {
            this.memoryStore.setPrimaryThread(bot.id, sourceThread.threadId);
          } catch {
            // Best-effort rollback
          }
        }
        if (primarySynced) {
          try {
            this.syncBotPrimaryAgentId(bot.id, prevPrimaryAgentId, nowIso);
          } catch {
            // Best-effort rollback
          }
        }
        const newRef = input.paseo.agents.ref(newAgentId) as
          | { archive?: () => Promise<unknown> }
          | undefined;
        if (typeof newRef?.archive === "function") {
          this.rolloverArchivingAgentIds.add(newAgentId);
          try {
            await newRef.archive().catch(() => {});
          } finally {
            this.rolloverArchivingAgentIds.delete(newAgentId);
          }
        }
        this.routingFailover?.releaseConcurrencySlot(newAgentId);
        clearDispatchToolCallBudget(newAgentId);
        this.modelRouter.forgetActiveRouting(newAgentId);
        return { relayed: false, reason: "commit_failed" };
      }

      // Stop old managed agent AFTER DB commit and BEFORE sending relay prompt (no dual runs).
      this.rolloverArchivingAgentIds.add(sourceAgentKey);
      const oldRef = input.paseo.agents.ref(input.sourceAgentId) as
        | { archive?: () => Promise<unknown> }
        | undefined;
      if (typeof oldRef?.archive === "function") {
        await oldRef.archive().catch(() => {});
      }
      this.routingFailover?.releaseConcurrencySlot(input.sourceAgentId);
      clearDispatchToolCallBudget(input.sourceAgentId);
      this.modelRouter.forgetActiveRouting(input.sourceAgentId);

      // Propagate task links and append bot_task_events.
      const taskCtx = this.collectTaskContextForRelay({
        threadIds: [sourceThread.threadId],
        agentIds: [input.sourceAgentId],
        explicitTaskIds: input.explicitTaskId ? [input.explicitTaskId] : undefined,
      });
      const detailJson = redactSecrets(
        JSON.stringify({
          routingEvent,
          plannedProvider,
          actualProvider: nextDecision.actualProvider,
          fromThreadId: sourceThread.threadId,
          toThreadId: newThreadId,
          fromAgentId: input.sourceAgentId,
          toAgentId: newAgentId,
          relayDepth: nextRelayDepth,
          isPrimary,
          reason: input.reason,
        }),
      );
      for (const taskId of taskCtx.taskIds) {
        try {
          this.memoryStore.addTaskLink({
            taskId,
            kind: "thread",
            targetId: newThreadId,
            hostId: this.getHostId(),
            workspaceId: `bot:${bot.id}`,
            targetBotId: bot.id,
            relation: "origin",
            actorKind: "system",
            actorId: `bot:${bot.id}`,
            nowIso,
          });
          this.memoryStore.addTaskLink({
            taskId,
            kind: "agent",
            targetId: newAgentId,
            hostId: this.getHostId(),
            workspaceId: `bot:${bot.id}`,
            targetBotId: bot.id,
            relation: "executes",
            actorKind: "system",
            actorId: `bot:${bot.id}`,
            nowIso,
          });
          this.memoryStore.appendTaskEvent({
            taskId,
            eventKind: "updated",
            actorKind: "system",
            actorId: `bot:${bot.id}`,
            summary: settleResultText(headline, { surface: "triggerRunSummary" }) ?? "",
            detailJson,
            createdAt: nowIso,
          });
        } catch {
          // Best-effort task link/event update during relay
        }
      }

      const recentTurns = this.usageLedger
        ?.listRecentTurnsByAgentIds([input.sourceAgentId], 5)
        .get(input.sourceAgentId);
      const relayPrompt = buildCrossProviderRelayPrompt({
        plannedProvider,
        actualProvider: nextDecision.actualProvider,
        reason: input.reason,
        interruptedPrompt: input.interruptedPrompt,
        tasks: taskCtx.promptTasks,
        rawTimeline: input.rawTimeline,
        recentTurns,
        headlineOverride: headline,
      });
      try {
        if (input.sendRelayPrompt) {
          await input.sendRelayPrompt(newAgentId, relayPrompt, input.paseo);
        } else {
          await input.paseo.agents.ref(newAgentId).send(relayPrompt);
        }
      } catch (err) {
        this.routingFailover?.releaseConcurrencySlot(newAgentId);
        console.warn(
          `[TeamCollab] Failed to send relay prompt to continuation agent '${newAgentId}':`,
          err,
        );
        return {
          relayed: false,
          reason: "send_failed",
          newThreadId,
          newAgentId,
          plannedProvider,
          actualProvider: nextDecision.actualProvider,
          relayDepth: nextRelayDepth,
          headline,
          decision: nextDecision,
        };
      }

      try {
        this.usageLedger?.recordAuditEvent({
          timestamp: nowIso,
          category: routingEvent === "relayed" ? "policy_guard" : "policy_change",
          action: input.auditAction ?? "bot.routing.fallback",
          riskLevel: "medium",
          actorSource: "system",
          actorId: `bot:${bot.id}`,
          actorName: bot.name,
          workspaceId: `bot:${bot.id}`,
          agentId: newAgentId,
          summary: headline,
          detail: detailJson,
        });
      } catch {
        // Ignore audit persistence failure
      }

      return {
        relayed: true,
        newThreadId,
        newAgentId,
        plannedProvider,
        actualProvider: nextDecision.actualProvider,
        relayDepth: nextRelayDepth,
        headline,
        decision: nextDecision,
      };
    } finally {
      this.rolloverArchivingAgentIds.delete(sourceAgentKey);
      this.routingFailover?.endRelay(relayKey);
    }
  }

  async relayDispatchedChild(
    input: RelayDispatchedChildInput,
  ): Promise<RelayDispatchedChildResult> {
    if (input.hardBreakerAbortReason) {
      return { relayed: false, reason: "hard_breaker" };
    }
    if (!this.modelRouter) {
      return { relayed: false, reason: "router_unavailable" };
    }
    const modelRouter = this.modelRouter;
    if (!input.paseo?.workspaces?.ref) {
      return { relayed: false, reason: "paseo_unavailable" };
    }
    const activeDispatches = this.memoryStore.listActiveDispatchesByTargetAgentId(input.agentId);
    const primaryDispatch = activeDispatches[0] ?? null;
    const rawMeta =
      input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata)
        ? (input.metadata as Record<string, unknown>)
        : null;
    const metaBotId =
      typeof rawMeta?.[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY] === "string"
        ? (rawMeta[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY] as string).trim()
        : "";
    const botId = primaryDispatch?.sourceBotId ?? metaBotId;
    const workspaceId = input.workspaceId?.trim() || primaryDispatch?.workspaceId?.trim() || "";
    if (!botId || !workspaceId) {
      return { relayed: false, reason: "not_dispatched_child" };
    }
    const bot = this.botStore.getBot(botId);
    if (!bot) {
      return { relayed: false, reason: "bot_not_found" };
    }
    if (bot.routingPolicy?.allowCrossProviderRelay === false) {
      return { relayed: false, reason: "relay_disabled" };
    }

    const routingEvent = input.routingEvent ?? "relayed";
    const isExplicitSwitch = routingEvent !== "relayed";
    const metaRouting = parseAgentRoutingMetadata(input.metadata);
    const registryRouting = modelRouter.getActiveRouting(input.agentId);
    const existingRouting = metaRouting ?? registryRouting;
    const effectiveExistingReadonly = resolveEffectiveReadonlyFlag({
      metaReadonly: metaRouting?.readonly,
      registryReadonly: registryRouting?.readonly,
      labels: input.labels,
    });
    const currentRelayDepth =
      this.routingFailover?.getRelayDepth({
        agentId: input.agentId,
        metadata: input.metadata,
        modelRouter,
      }) ??
      existingRouting?.relayDepth ??
      0;
    const maxRelayDepth = isExplicitSwitch || input.bypassRelayDepthLimit ? 4 : 1;
    if (currentRelayDepth >= maxRelayDepth) {
      return { relayed: false, reason: "relay_depth_exceeded" };
    }
    const currentHop = existingRouting?.failoverHops ?? 0;
    if (!isExplicitSwitch && !input.bypassRelayDepthLimit && currentHop >= 2) {
      return { relayed: false, reason: "max_failover_hops_exceeded" };
    }

    const relayKey = buildChildRelayKey(input.agentId);
    if (this.routingFailover && !this.routingFailover.tryBeginRelay(relayKey)) {
      return { relayed: false, reason: "relay_in_flight" };
    }
    this.routingFailover?.clearWatch(input.agentId);

    try {
      const wsRef = input.paseo.workspaces.ref(workspaceId) as {
        agents?: {
          create?: (req: {
            config: {
              provider: string;
              modeId?: string;
              thinkingOptionId?: string;
              systemPrompt?: string;
            };
            prompt: string;
            background: boolean;
            labels?: Record<string, string>;
            metadata?: Record<string, string>;
            title?: string;
          }) => Promise<{ id: string }>;
        };
      };
      if (typeof wsRef?.agents?.create !== "function") {
        return { relayed: false, reason: "paseo_unavailable" };
      }

      const plannedProvider =
        existingRouting?.plannedProvider?.trim() || input.failedProvider.trim() || "unknown";
      const normalizedBotSpec = normalizeBotProviderSpec(bot);
      const metaTaskId =
        typeof rawMeta?.[TEAM_COLLAB_TASK_ID_META_KEY] === "string"
          ? (rawMeta[TEAM_COLLAB_TASK_ID_META_KEY] as string).trim()
          : "";
      const taskCtx = this.collectTaskContextForRelay({
        agentIds: [input.agentId],
        explicitTaskIds: [
          ...activeDispatches.map((d) => d.taskId),
          metaTaskId || null,
          input.explicitTaskId ?? null,
        ],
      });
      const primaryTaskId =
        input.explicitTaskId?.trim() || primaryDispatch?.taskId || taskCtx.taskIds[0] || null;
      const recentTurns = this.usageLedger
        ?.listRecentTurnsByAgentIds([input.agentId], 5)
        .get(input.agentId);
      const explicitProviderKey = normalizeCircuitProviderKey(input.explicitProvider);
      const failedProviderKey = normalizeCircuitProviderKey(input.failedProvider);
      const initialTriedProviders = Array.from(
        new Set(
          [
            ...(explicitProviderKey && explicitProviderKey === failedProviderKey
              ? []
              : [input.failedProvider]),
            ...(input.excludeProviders ?? []),
          ].filter(Boolean),
        ),
      );
      const nextRelayDepth = isExplicitSwitch
        ? currentRelayDepth
        : Math.min(4, currentRelayDepth + 1);
      const nowMs = input.nowMs ?? this.now();
      const nowIso = new Date(nowMs).toISOString();

      const allowInteractiveOverride =
        rawMeta?.[TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY] === "true" ||
        rawMeta?.[TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY] === true ||
        input.labels?.[TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY] === "true";
      const cleanTitle = input.title?.trim()
        ? truncateCodePoints(redactSecrets(input.title.trim()), 120)
        : undefined;
      const cleanSystemPrompt = input.systemPrompt?.trim()
        ? truncateCodePoints(redactSecrets(input.systemPrompt.trim()), 4000)
        : undefined;
      const effectiveInterruptedPrompt =
        extractInstructionFromTimeline(input.rawTimeline, input.turnId) ??
        input.interruptedPrompt ??
        primaryDispatch?.promptPreview ??
        null;

      const baseLabels: Record<string, string> = {};
      for (const [k, v] of Object.entries(input.labels ?? {})) {
        if (typeof v === "string") {
          baseLabels[k] = v;
        }
      }

      const startHop =
        isExplicitSwitch || input.bypassRelayDepthLimit ? Math.min(4, currentHop) : currentHop + 1;
      const endHop = isExplicitSwitch || input.bypassRelayDepthLimit ? startHop : 2;
      const hasExplicitProfile = Boolean(input.explicitProfile?.trim());
      let resolvedHeadline = "";

      const execRes = await this.executeRoutedCreate({
        bot,
        paseo: input.paseo,
        scope: "dispatched_child",
        reservationPrefix: "relay",
        initialHop: startHop,
        maxHops: endHop - startHop + 1,
        initialTriedProviders,
        plannedProviderOverride: plannedProvider,
        beforeCreateWorkspaceId: workspaceId,
        resolveRoute: ({ triedProviders }) =>
          modelRouter.resolve({
            bot,
            paseo: input.paseo as never,
            profile: input.explicitProfile?.trim() || existingRouting?.presetId || null,
            explicitProvider: input.explicitProvider ?? null,
            tierOverride: input.explicitTier ?? null,
            explicitThinkingOptionId: input.explicitThinkingOptionId ?? null,
            triggerSource: input.triggerSource ?? "relay",
            risk: existingRouting?.risk,
            producerProvider: existingRouting?.producerProvider ?? null,
            producerFamily: existingRouting?.producerFamily ?? null,
            ...(hasExplicitProfile
              ? {}
              : {
                  readonly: effectiveExistingReadonly,
                  leaf: existingRouting?.leaf,
                  lazyToolConfig: existingRouting?.lazyToolConfig ?? null,
                }),
            allowInteractiveOverride,
            fallbackDefaultProvider: normalizedBotSpec,
            excludeProviders: triedProviders,
            plannedProviderOverride: plannedProvider,
          }),
        buildAttemptDecision: (routeRes, { hop }) => ({
          ...routeRes.decision,
          plannedProvider: isExplicitSwitch ? routeRes.decision.actualProvider : plannedProvider,
          fallbackUsed: isExplicitSwitch ? routeRes.decision.fallbackUsed : true,
          failoverHops: hop,
          relayDepth: nextRelayDepth,
          relayFromAgentId: input.agentId,
          firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
          ...(isExplicitSwitch ? { switchedFromProvider: input.failedProvider } : {}),
        }),
        createAgent: async (attempt, candidateMode, attemptDecision) => {
          const nextProvider = attempt.actualProvider;
          const headline = redactSecrets(
            input.headlineOverride?.trim() ||
              formatRoutingRelayHeadline(plannedProvider, nextProvider, input.reason),
          );
          resolvedHeadline = headline;
          const relayPrompt = buildCrossProviderRelayPrompt({
            plannedProvider,
            actualProvider: nextProvider,
            reason: input.reason,
            interruptedPrompt: effectiveInterruptedPrompt,
            tasks: taskCtx.promptTasks,
            rawTimeline: input.rawTimeline,
            recentTurns,
            headlineOverride: headline,
          });
          // Pass readonly through so budget guidance matches read-only vs read-write semantics.
          const attemptReadonly = hasExplicitProfile
            ? attempt.decision.readonly
            : (attempt.decision.readonly ?? effectiveExistingReadonly);
          const attemptSystemPrompt = appendToolCallBudgetSystemPrompt(
            cleanSystemPrompt || undefined,
            attempt.decision.maxToolCalls,
            {
              softMaxToolCalls: attempt.decision.softMaxToolCalls,
              maxTurns: attempt.decision.maxTurns,
              readonly: attemptReadonly,
              presetId: attempt.decision.presetId,
            },
          );
          const nextLabels: Record<string, string> = {
            ...baseLabels,
            ...(attempt.decision.leaf ? { [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true" } : {}),
            ...(attemptReadonly ? { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" } : {}),
          };
          if (hasExplicitProfile && !attempt.decision.readonly) {
            delete nextLabels[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY];
          }
          if (hasExplicitProfile && !attempt.decision.leaf) {
            delete nextLabels[TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY];
          }
          return wsRef.agents!.create!({
            config: {
              provider: nextProvider,
              ...(candidateMode ? { modeId: candidateMode } : {}),
              ...(attempt.thinkingOptionId ? { thinkingOptionId: attempt.thinkingOptionId } : {}),
              ...(attemptSystemPrompt ? { systemPrompt: attemptSystemPrompt } : {}),
            },
            prompt: relayPrompt,
            background: false,
            ...(Object.keys(nextLabels).length > 0 ? { labels: nextLabels } : {}),
            metadata: {
              [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: bot.id,
              ...(primaryTaskId ? { [TEAM_COLLAB_TASK_ID_META_KEY]: primaryTaskId } : {}),
              ...(allowInteractiveOverride
                ? { [TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]: "true" }
                : {}),
              [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(attemptDecision),
            },
            ...(cleanTitle ? { title: cleanTitle } : {}),
          });
        },
      });

      if (!execRes.ok) {
        return {
          relayed: false,
          reason: execRes.routeResolutionFailed ? execRes.reason : "create_failed",
        };
      }

      const created = execRes.handle;
      const nextProvider = execRes.decision.actualProvider;
      const nextHop = execRes.hop;
      const headline =
        resolvedHeadline ||
        redactSecrets(
          input.headlineOverride?.trim() ||
            formatRoutingRelayHeadline(plannedProvider, nextProvider, input.reason),
        );

      // Supersede the failed child only AFTER successor creation succeeds.
      const clearPaused =
        input.onClearDispatchPaused ??
        ((dispatchId: string) => this.settlementGuard?.clearDispatchPaused(dispatchId));
      for (const dsp of activeDispatches) {
        clearPaused(dsp.dispatchId);
        this.memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
          status: "aborted",
          resultSummary: redactSecrets(`Superseded by routing relay (${input.reason})`).slice(
            0,
            2000,
          ),
          completedAt: nowIso,
          updatedAt: nowIso,
        });
      }
      const oldRef = input.paseo?.agents?.ref?.(input.agentId) as
        | { archive?: () => Promise<unknown> }
        | undefined;
      if (typeof oldRef?.archive === "function") {
        await oldRef.archive().catch(() => {});
      }
      this.routingFailover?.releaseConcurrencySlot(input.agentId);
      clearDispatchToolCallBudget(input.agentId);
      modelRouter.forgetActiveRouting(input.agentId);

      const finalDecision: AgentRoutingMetadata = { ...execRes.decision };
      if (execRes.appliedMode) {
        finalDecision.modeId = execRes.appliedMode;
      } else {
        delete finalDecision.modeId;
      }
      modelRouter.registerActiveRouting(created.id, finalDecision);
      this.routingFailover?.recordRelayDepth({ agentId: created.id, depth: nextRelayDepth });

      const newDispatch = this.memoryStore.createBotDispatch({
        sourceBotId: bot.id,
        sourceThreadId: primaryDispatch?.sourceThreadId ?? null,
        targetAgentId: created.id,
        workspaceId,
        action: "create",
        notifyOnComplete: primaryDispatch?.notifyOnComplete ?? true,
        promptPreview: input.interruptedPrompt ?? primaryDispatch?.promptPreview ?? "",
        taskId: primaryTaskId,
        recipeId: primaryDispatch?.recipeId ?? null,
        recipeVersion: primaryDispatch?.recipeVersion ?? null,
        recipeDigest: primaryDispatch?.recipeDigest ?? null,
        modelTier: finalDecision.tier ?? primaryDispatch?.modelTier ?? null,
      });
      const detailJson = redactSecrets(
        JSON.stringify({
          routingEvent,
          plannedProvider,
          actualProvider: nextProvider,
          fromAgentId: input.agentId,
          toAgentId: created.id,
          workspaceId,
          relayDepth: nextRelayDepth,
          failoverHops: nextHop,
          reason: input.reason,
        }),
      );
      for (const taskId of taskCtx.taskIds) {
        try {
          this.memoryStore.addTaskLink({
            taskId,
            kind: "agent",
            targetId: created.id,
            hostId: this.getHostId(),
            workspaceId,
            targetBotId: bot.id,
            relation: "executes",
            actorKind: "system",
            actorId: `bot:${bot.id}`,
            nowIso,
          });
          this.memoryStore.addTaskLink({
            taskId,
            kind: "dispatch",
            targetId: newDispatch.dispatchId,
            hostId: this.getHostId(),
            workspaceId,
            targetBotId: bot.id,
            relation: "executes",
            actorKind: "system",
            actorId: `bot:${bot.id}`,
            nowIso,
          });
          this.memoryStore.appendTaskEvent({
            taskId,
            eventKind: "updated",
            actorKind: "system",
            actorId: `bot:${bot.id}`,
            summary: settleResultText(headline, { surface: "triggerRunSummary" }) ?? "",
            detailJson,
            createdAt: nowIso,
          });
        } catch {
          // Best-effort task link/event update
        }
      }
      try {
        this.usageLedger?.recordAuditEvent({
          timestamp: nowIso,
          category: routingEvent === "relayed" ? "policy_guard" : "policy_change",
          action: input.auditAction ?? "bot.routing.fallback",
          riskLevel: "medium",
          actorSource: "system",
          actorId: `bot:${bot.id}`,
          actorName: bot.name,
          workspaceId,
          agentId: created.id,
          summary: headline,
          detail: detailJson,
        });
      } catch {
        // Ignore audit persistence failure
      }

      return {
        relayed: true,
        newAgentId: created.id,
        newDispatchId: newDispatch.dispatchId,
        plannedProvider,
        actualProvider: nextProvider,
        relayDepth: nextRelayDepth,
        failoverHops: nextHop,
        headline,
        decision: finalDecision,
      };
    } finally {
      this.routingFailover?.endRelay(relayKey);
    }
  }

  async switchAgentModelTier(
    input: SwitchAgentModelTierInput,
  ): Promise<SwitchAgentModelTierResult> {
    if (!this.modelRouter) {
      return {
        ok: false,
        mode: "skipped",
        reason: "router_unavailable",
        error: "ModelRouter is unavailable.",
      };
    }
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      return {
        ok: false,
        mode: "skipped",
        reason: "bot_not_found",
        error: `Bot '${input.botId}' not found.`,
      };
    }
    const targetAgentId = input.targetAgentId.trim();
    if (!targetAgentId) {
      return {
        ok: false,
        mode: "skipped",
        reason: "invalid_target",
        error: "targetAgentId is required.",
      };
    }
    if (!input.profile?.trim() && !input.provider?.trim() && !input.tier) {
      return {
        ok: false,
        mode: "skipped",
        reason: "missing_target_spec",
        error: "Provide at least one of profile, provider, or tier.",
      };
    }
    if (!input.paseo?.agents?.ref) {
      return {
        ok: false,
        mode: "skipped",
        reason: "paseo_unavailable",
        error: "Host agents API is unavailable.",
      };
    }

    const targetRef = input.paseo.agents.ref(targetAgentId) as SameProviderSwitchAgentRefLike & {
      refresh?: () => Promise<unknown>;
      current?: () => unknown;
    };
    const refreshedRaw =
      typeof targetRef.refresh === "function" ? await targetRef.refresh().catch(() => null) : null;
    const refreshedAgent =
      refreshedRaw && typeof refreshedRaw === "object" && "agent" in refreshedRaw
        ? (refreshedRaw as { agent?: unknown }).agent
        : refreshedRaw;
    const targetSnap = (refreshedAgent ??
      (typeof targetRef.current === "function" ? targetRef.current() : null) ??
      null) as {
      id?: string;
      workspaceId?: string | null;
      cwd?: string | null;
      provider?: string | null;
      model?: string | null;
      metadata?: unknown;
      labels?: Readonly<Record<string, string | undefined>> | null;
      title?: string | null;
    } | null;

    const targetMeta = targetSnap?.metadata ?? null;
    const threadByAgent = this.memoryStore.getThreadByAgentId(targetAgentId);
    const managedMeta = parseManagedBotMetadata(targetMeta);

    // Request-level authorization before any switch or rollover side effect.
    if (threadByAgent && threadByAgent.botId !== bot.id) {
      return {
        ok: false,
        mode: "skipped",
        reason: "forbidden_other_bot",
        error: `Refused: thread agent '${targetAgentId}' belongs to another managed bot.`,
      };
    }
    if (managedMeta && managedMeta.botId !== bot.id) {
      return {
        ok: false,
        mode: "skipped",
        reason: "forbidden_other_bot",
        error: `Refused: agent '${targetAgentId}' belongs to another managed bot.`,
      };
    }

    const activeDispatches = this.memoryStore.listActiveDispatchesByTargetAgentId(targetAgentId);
    const rawMetaObj =
      targetMeta && typeof targetMeta === "object" && !Array.isArray(targetMeta)
        ? (targetMeta as Record<string, unknown>)
        : null;
    const dispatchedByBotMeta =
      typeof rawMetaObj?.[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY] === "string"
        ? (rawMetaObj[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY] as string).trim()
        : "";
    const workspaceId =
      targetSnap?.workspaceId?.trim() || activeDispatches[0]?.workspaceId?.trim() || null;

    if (
      !threadByAgent &&
      !managedMeta &&
      bot.guardrails.allowedProjectKeys.length > 0 &&
      !targetSnap &&
      !workspaceId
    ) {
      return {
        ok: false,
        mode: "skipped",
        reason: "forbidden_workspace",
        error: `Refused: cannot verify workspace allowlist for agent '${targetAgentId}'.`,
      };
    }

    if (!threadByAgent && !managedMeta && targetSnap) {
      let projectCandidates: Array<string | null | undefined> = [
        workspaceId,
        targetSnap.cwd,
        targetSnap.cwd ? targetSnap.cwd.split(/[\\/]/).filter(Boolean).pop() : null,
      ];
      if (workspaceId && input.paseo.workspaces?.ref) {
        const wsRef = input.paseo.workspaces.ref(workspaceId);
        const wsSnap = (await wsRef.refresh?.().catch(() => null)) ?? wsRef.current?.() ?? null;
        if (wsSnap) {
          const wsRec = wsSnap as {
            id?: string | null;
            projectId?: string | null;
            projectName?: string | null;
            projectDisplayName?: string | null;
            workspaceDirectory?: string | null;
            projectRootPath?: string | null;
          };
          const wsDir = wsRec.workspaceDirectory ?? wsRec.projectRootPath ?? targetSnap.cwd ?? null;
          projectCandidates = [
            wsRec.id ?? workspaceId,
            wsRec.projectId,
            wsRec.projectName,
            wsRec.projectDisplayName,
            wsDir,
            wsDir ? wsDir.split(/[\\/]/).filter(Boolean).pop() : null,
          ];
        }
      }
      if (!isProjectAllowedByGuardrails(bot.guardrails, projectCandidates)) {
        return {
          ok: false,
          mode: "skipped",
          reason: "forbidden_workspace",
          error: `Refused: agent '${targetAgentId}' is outside bot allowedProjectKeys.`,
        };
      }
    }

    const existingMeta =
      this.modelRouter.getActiveRouting(targetAgentId) ?? parseAgentRoutingMetadata(targetMeta);
    let currentProvider = existingMeta?.actualProvider?.trim() || "";
    if (!currentProvider && targetSnap?.provider?.trim()) {
      const splitCur = splitBotProviderSpec(
        targetSnap.provider.trim(),
        targetSnap.model ?? undefined,
      );
      currentProvider =
        splitCur.provider && splitCur.model
          ? `${splitCur.provider}/${splitCur.model}`
          : (splitCur.provider ?? targetSnap.provider.trim());
    }
    if (!currentProvider && bot.provider?.trim()) {
      const splitBot = splitBotProviderSpec(bot.provider.trim(), bot.model);
      currentProvider =
        splitBot.provider && splitBot.model
          ? `${splitBot.provider}/${splitBot.model}`
          : (splitBot.provider ?? bot.provider.trim());
    }

    const normalizedBotSpec = normalizeBotProviderSpec(bot);
    const hasExplicitProfile = Boolean(input.profile?.trim());
    const isManagedBotThread = Boolean(threadByAgent || managedMeta);
    const effectiveReadonly = resolveEffectiveReadonlyFlag({
      metaReadonly: parseAgentRoutingMetadata(targetMeta)?.readonly,
      registryReadonly: this.modelRouter.getActiveRouting(targetAgentId)?.readonly,
      labels: targetSnap?.labels,
    });
    const preservedMetaOverrides =
      !hasExplicitProfile && (existingMeta || effectiveReadonly !== undefined)
        ? {
            ...(effectiveReadonly !== undefined ? { readonly: effectiveReadonly } : {}),
            ...(existingMeta && !isManagedBotThread ? { leaf: existingMeta.leaf } : {}),
            ...(existingMeta ? { lazyToolConfig: existingMeta.lazyToolConfig ?? null } : {}),
          }
        : {};
    const routeRes = await this.modelRouter.resolve({
      bot,
      paseo: input.paseo as never,
      cwd: targetSnap?.cwd ?? null,
      profile: input.profile?.trim() || existingMeta?.presetId || null,
      explicitProvider: input.provider?.trim() || null,
      tierOverride: input.tier ?? null,
      explicitThinkingOptionId: input.thinkingOptionId ?? null,
      triggerSource: input.triggerSource ?? "manual",
      excludeAgentId: targetAgentId,
      ...(isManagedBotThread ? { leaf: false } : {}),
      ...preservedMetaOverrides,
      fallbackDefaultProvider: currentProvider || normalizedBotSpec,
      plannedProviderOverride: existingMeta?.plannedProvider ?? (currentProvider || undefined),
    });
    if (!routeRes.ok) {
      return {
        ok: false,
        mode: "skipped",
        reason: routeRes.reason,
        error: routeRes.message,
      };
    }

    const targetProvider = routeRes.decision.actualProvider;
    const currentProviderId = (
      splitBotProviderSpec(currentProvider).provider ?? currentProvider
    ).toLowerCase();
    const targetProviderId = (
      splitBotProviderSpec(targetProvider).provider ?? targetProvider
    ).toLowerCase();
    const isSameProvider =
      Boolean(currentProviderId && targetProviderId) && currentProviderId === targetProviderId;

    const routingEvent: "switched" | "stepped_down" = input.routingEvent ?? "switched";
    const auditAction =
      input.auditAction ??
      (routingEvent === "stepped_down" ? "bot.routing.step_down" : "bot.routing.switched");
    const reasonText =
      input.reason?.trim() ||
      (routingEvent === "stepped_down" ? "plan_step_down" : "manual_switch");
    const headline = redactSecrets(
      formatRoutingSwitchHeadline(currentProvider || "unknown", targetProvider, reasonText),
    );
    const nowIso = new Date(input.nowMs ?? this.now()).toISOString();

    if (isSameProvider) {
      const nextDecision: AgentRoutingMetadata = {
        ...routeRes.decision,
        plannedProvider: existingMeta?.plannedProvider ?? routeRes.decision.plannedProvider,
        ...(existingMeta?.relayDepth !== undefined ? { relayDepth: existingMeta.relayDepth } : {}),
        ...(existingMeta?.relayFromAgentId
          ? { relayFromAgentId: existingMeta.relayFromAgentId }
          : {}),
        ...(existingMeta?.relayFromThreadId
          ? { relayFromThreadId: existingMeta.relayFromThreadId }
          : {}),
        ...(existingMeta?.failoverHops !== undefined
          ? { failoverHops: existingMeta.failoverHops }
          : {}),
        switchedFromProvider: currentProvider,
      };
      const isManagedOrDispatched = Boolean(
        threadByAgent || managedMeta || activeDispatches.length > 0 || dispatchedByBotMeta,
      );
      const nextThinking =
        input.thinkingOptionId === null
          ? null
          : (routeRes.adapted.thinkingOptionId ??
            (existingMeta?.thinkingOptionId ? null : undefined));
      const applyRes = await applySameProviderModelSwitch(targetRef, {
        agentId: targetAgentId,
        modelId: routeRes.adapted.modelId ?? null,
        thinkingOptionId: nextThinking,
        modeId: isManagedOrDispatched ? (routeRes.adapted.modeId ?? null) : null,
        nextDecision,
        modelRouter: this.modelRouter,
      });
      if (!applyRes.ok) {
        return {
          ok: false,
          mode: "in_place",
          reason: "switch_failed",
          fromProvider: currentProvider,
          toProvider: targetProvider,
          error: applyRes.error,
        };
      }

      const taskCtx = this.collectTaskContextForRelay({
        threadIds: threadByAgent ? [threadByAgent.threadId] : undefined,
        agentIds: [targetAgentId],
        explicitTaskIds: input.taskId ? [input.taskId] : undefined,
      });
      const detailJson = redactSecrets(
        JSON.stringify({
          routingEvent,
          via: applyRes.via,
          metadataSynced: applyRes.metadataSynced,
          fromProvider: currentProvider,
          toProvider: targetProvider,
          presetId: nextDecision.presetId,
          tier: nextDecision.tier,
          agentId: targetAgentId,
          reason: reasonText,
        }),
      );
      for (const taskId of taskCtx.taskIds) {
        try {
          this.memoryStore.appendTaskEvent({
            taskId,
            eventKind: "updated",
            actorKind: "system",
            actorId: `bot:${bot.id}`,
            summary: settleResultText(headline, { surface: "triggerRunSummary" }) ?? "",
            detailJson,
            createdAt: nowIso,
          });
        } catch {
          // Best-effort task event persistence
        }
      }
      try {
        this.usageLedger?.recordAuditEvent({
          timestamp: nowIso,
          category: "policy_change",
          action: auditAction,
          riskLevel: "medium",
          actorSource: "system",
          actorId: `bot:${bot.id}`,
          actorName: bot.name,
          targetOwnerId: bot.ownerMemberId,
          workspaceId: workspaceId ?? `bot:${bot.id}`,
          agentId: targetAgentId,
          summary: headline,
          detail: detailJson,
        });
      } catch {
        // Ignore audit persistence failure
      }

      return {
        ok: true,
        mode: "in_place",
        via: applyRes.via,
        fromAgentId: targetAgentId,
        toAgentId: targetAgentId,
        fromProvider: currentProvider,
        toProvider: targetProvider,
        headline,
        decision: nextDecision,
      };
    }

    // Cross-provider path: never archive unmanaged interactive human sessions unless explicitly allowed.
    if (threadByAgent) {
      const relayRes = await this.rolloverManagedThread({
        botId: bot.id,
        sourceThreadId: threadByAgent.threadId,
        sourceAgentId: targetAgentId,
        failedProvider: currentProvider || targetProvider,
        reason: reasonText,
        sourceMetadata: targetMeta,
        explicitProfile: input.profile ?? null,
        explicitProvider: input.provider ?? null,
        explicitTier: input.tier ?? null,
        explicitThinkingOptionId: input.thinkingOptionId ?? null,
        bypassRelayDepthLimit: true,
        routingEvent,
        auditAction,
        headlineOverride: headline,
        explicitTaskId: input.taskId ?? null,
        triggerSource: input.triggerSource ?? "manual",
        paseo: input.paseo,
        nowMs: input.nowMs,
        ...input.onRolloverHooks,
      });
      if (!relayRes.relayed) {
        const isPolicySkip =
          relayRes.reason === "relay_disabled" || relayRes.reason === "primary_rollover_disabled";
        return {
          ok: false,
          mode: isPolicySkip ? "skipped" : "rollover",
          reason: relayRes.reason ?? "rollover_failed",
          fromProvider: currentProvider,
          toProvider: targetProvider,
          error: `Cross-provider thread rollover failed (${relayRes.reason ?? "unknown"}).`,
        };
      }
      return {
        ok: true,
        mode: "rollover",
        fromAgentId: targetAgentId,
        toAgentId: relayRes.newAgentId,
        newThreadId: relayRes.newThreadId,
        fromProvider: currentProvider,
        toProvider: relayRes.actualProvider ?? targetProvider,
        headline: relayRes.headline ?? headline,
        decision: relayRes.decision,
      };
    }

    if (activeDispatches.length > 0 || Boolean(dispatchedByBotMeta)) {
      const relayRes = await this.relayDispatchedChild({
        agentId: targetAgentId,
        workspaceId,
        failedProvider: currentProvider || targetProvider,
        reason: reasonText,
        metadata: targetMeta,
        labels: targetSnap?.labels ?? null,
        title: targetSnap?.title ?? null,
        explicitProfile: input.profile ?? null,
        explicitProvider: input.provider ?? null,
        explicitTier: input.tier ?? null,
        explicitThinkingOptionId: input.thinkingOptionId ?? null,
        bypassRelayDepthLimit: true,
        routingEvent,
        auditAction,
        headlineOverride: headline,
        explicitTaskId: input.taskId ?? null,
        triggerSource: input.triggerSource ?? "manual",
        paseo: input.paseo,
        nowMs: input.nowMs,
        onClearDispatchPaused: input.onClearDispatchPaused,
      });
      if (!relayRes.relayed) {
        const isPolicySkip =
          relayRes.reason === "relay_disabled" || relayRes.reason === "primary_rollover_disabled";
        return {
          ok: false,
          mode: isPolicySkip ? "skipped" : "relay",
          reason: relayRes.reason ?? "relay_failed",
          fromProvider: currentProvider,
          toProvider: targetProvider,
          error: `Cross-provider child relay failed (${relayRes.reason ?? "unknown"}).`,
        };
      }
      return {
        ok: true,
        mode: "relay",
        fromAgentId: targetAgentId,
        toAgentId: relayRes.newAgentId,
        newDispatchId: relayRes.newDispatchId,
        fromProvider: currentProvider,
        toProvider: relayRes.actualProvider ?? targetProvider,
        headline: relayRes.headline ?? headline,
        decision: relayRes.decision,
      };
    }

    if (input.allowUnmanagedCrossProviderRelay !== true) {
      return {
        ok: false,
        mode: "skipped",
        reason: "unmanaged_cross_provider_not_allowed",
        fromProvider: currentProvider,
        toProvider: targetProvider,
        error:
          "Cross-provider switch skipped for interactive non-managed session to avoid archiving an active human session.",
      };
    }

    return {
      ok: false,
      mode: "skipped",
      reason: "unmanaged_cross_provider_unsupported",
      fromProvider: currentProvider,
      toProvider: targetProvider,
      error: "Cross-provider relay requires a managed bot thread or dispatched child agent.",
    };
  }
}
