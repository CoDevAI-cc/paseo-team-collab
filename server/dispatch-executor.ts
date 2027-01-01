import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import {
  createProviderModeCapabilitiesReader,
  extractProviderSnapshotEntries,
  type ProviderModeCapabilities,
} from "../shared/bot-model-picker.js";
import {
  evaluateUnattendedChildModeGuard,
  formatRoutingDecisionSummary,
  formatRoutingRelayHeadline,
  inferProviderFamily,
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  isManagedBotDirectory,
  isManagedBotMetadata,
  isProjectAllowedByGuardrails,
  isReadonlyModeCapability,
  isRemoteProjectAllowedByGuardrails,
  parseAgentRoutingMetadata,
  pickLatestReadonlyBaseline,
  REMOTE_DISPATCH_AUTHZ_PROBE_RPC,
  resolveDefaultFirstByteTimeoutSec,
  resolveReadonlyModeCandidates,
  TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_MODE_GUARD_META_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  type AgentRoutingMetadata,
  type BotDefinition,
  type HostModelRoutingSettings,
  type ReadonlyBaseline,
  type ReviewMode,
  type RoutingCapabilityRequirement,
  type RoutingRiskLevel,
  type TeamCollabDispatchRemoteAuthzProbeOutput,
  type UnattendedChildModeGuardResult,
} from "../shared/contracts.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import type { BotDispatchRecord, BotMemoryStore } from "./bot-memory.js";
import type { BotStore } from "./bot-store.js";
import type { BotTaskService } from "./bot-task-service.js";
import { getPluginRpcInvoker } from "./cross-host-handoff.js";
import {
  appendToolCallBudgetSystemPrompt,
  captureReadonlyBaseline,
  clearDispatchToolCallBudget,
} from "./dispatch-guards.js";
import { withSettlementTimeout } from "./dispatch-settlement-guard.js";
import {
  ModelRouter,
  resolveProviderReadonlyCapability,
  type ModelRouteResolveResult,
} from "./model-router.js";
import { isUnsupportedModeError, RoutingExecutionKernel } from "./routing-execution-kernel.js";
import { buildChildRelayKey, type RoutingFailoverManager } from "./routing-failover.js";
import type { UsageLedger } from "./usage-ledger.js";

type PaseoApi = PluginHookContext["paseo"];

function extractHandleActiveTurnId(handle: unknown): string | null {
  if (!handle || typeof handle !== "object") return null;
  const currentFn = (handle as { current?: unknown }).current;
  if (typeof currentFn !== "function") return null;
  let snap: unknown = null;
  try {
    snap = (currentFn as () => unknown).call(handle);
  } catch {
    return null;
  }
  const rawActiveTurn =
    snap && typeof snap === "object"
      ? (snap as { activeTurn?: { turnId?: unknown; id?: unknown } | null }).activeTurn
      : null;
  if (typeof rawActiveTurn?.turnId === "string" && rawActiveTurn.turnId.trim()) {
    return rawActiveTurn.turnId.trim();
  }
  if (typeof rawActiveTurn?.id === "string" && rawActiveTurn.id.trim()) {
    return rawActiveTurn.id.trim();
  }
  return null;
}

export const MAX_DISPATCH_FAILOVER_HOPS = 2;

export interface DispatchToolOutcome {
  text: string;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface DispatchExecutorDeps {
  readonly hostId: string;
  readonly botStore?: BotStore;
  readonly memoryStore?: BotMemoryStore;
  readonly usageLedger?: UsageLedger;
  readonly botTaskService?: BotTaskService;
  readonly modelRouter?: ModelRouter;
  readonly routingFailover?: RoutingFailoverManager;
  readonly routingKernel?: RoutingExecutionKernel;
  readonly getLiveBot: () => BotDefinition;
  readonly getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  readonly onRemoteDispatchCreated?: (dispatchId: string) => void;
}

export interface ExecuteRemoteDispatchSendInput {
  readonly serverId: string;
  readonly originServerId: string;
  readonly originMemberId: string;
  readonly originTeamSlug?: string | null;
  readonly originSharedGroupId?: number | null;
  readonly agentId?: string;
  readonly workspaceId?: string;
  readonly prompt: string;
  readonly title?: string;
  readonly taskId?: string | null;
  readonly taskTitle?: string | null;
  readonly notifyOnComplete: boolean;
  readonly sourceThreadId?: string | null;
  readonly readonly?: boolean;
  readonly confirmed?: boolean;
  readonly confirmServerId?: string;
  readonly paseo: PaseoApi;
}

export interface ExecuteRemoteDispatchCreateInput {
  readonly serverId: string;
  readonly originServerId: string;
  readonly originMemberId: string;
  readonly originTeamSlug?: string | null;
  readonly originSharedGroupId?: number | null;
  readonly workspaceId?: string;
  readonly prompt: string;
  readonly title?: string;
  readonly provider?: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
  readonly systemPrompt?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly allowInteractiveMode?: boolean;
  readonly readonly?: boolean;
  readonly taskId?: string | null;
  readonly taskTitle?: string | null;
  readonly notifyOnComplete: boolean;
  readonly sourceThreadId?: string | null;
  readonly recipeId?: string | null;
  readonly recipeVersion?: string | null;
  readonly recipeDigest?: string | null;
  readonly confirmed?: boolean;
  readonly confirmServerId?: string;
  readonly paseo: PaseoApi;
}

export interface DispatchSessionRoutingOptions {
  readonly explicitProvider?: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
  readonly allowInteractiveMode: boolean;
  readonly profile?: string;
  readonly scenario?: string;
  readonly risk?: RoutingRiskLevel;
  readonly targetPaths?: readonly string[];
  readonly producerProvider?: string;
  readonly producerFamily?: string;
  readonly readonly?: boolean;
  readonly leaf?: boolean;
  readonly lazyToolConfig?: string;
  readonly requiredCaps?: readonly RoutingCapabilityRequirement[];
  readonly reviewMode?: ReviewMode;
  readonly fallbackBotProvider?: string;
}

/** Structured session request context replacing the old 39-field flat watch object. */
export interface DispatchSessionRequest {
  readonly botId: string;
  readonly sourceThreadId: string | null;
  readonly parentAgentId: string | null;
  readonly workspaceId: string;
  readonly cwd: string | null;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly title?: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly notifyOnComplete: boolean;
  readonly taskId: string | null;
  readonly taskTitle?: string | null;
  readonly recipeId?: string | null;
  readonly recipeVersion?: string | null;
  readonly recipeDigest?: string | null;
  readonly modelTier?: string | null;
  readonly routing: DispatchSessionRoutingOptions;
}

/** Minimal per-hop watch attempt state (7 fields, zero dependency forwarding). */
export interface DispatchWatchAttemptState {
  readonly watchedAgentId: string;
  readonly currentProvider: string;
  readonly plannedProvider: string;
  readonly triedProviders: readonly string[];
  readonly hop: number;
  readonly timeoutSec: number;
  readonly dispatchId: string | null;
}

export interface ExecuteDispatchSendInput {
  readonly agentId?: string;
  readonly workspaceId?: string;
  readonly prompt: string;
  readonly title?: string;
  readonly taskId?: string | null;
  readonly taskTitle?: string | null;
  readonly notifyOnComplete: boolean;
  readonly sourceThreadId?: string | null;
  readonly paseo: PaseoApi;
}

export interface ExecuteDispatchCreateInput {
  readonly workspaceId?: string;
  readonly prompt: string;
  readonly title?: string;
  readonly provider?: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
  readonly systemPrompt?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly allowInteractiveMode?: boolean;
  readonly profile?: string;
  readonly scenario?: string;
  readonly risk?: RoutingRiskLevel;
  readonly targetPaths?: readonly string[];
  readonly producerProvider?: string;
  readonly producerFamily?: string;
  readonly readonly?: boolean;
  readonly leaf?: boolean;
  readonly lazyToolConfig?: string;
  readonly requiredCaps?: readonly RoutingCapabilityRequirement[];
  readonly reviewMode?: ReviewMode;
  readonly taskId?: string | null;
  readonly taskTitle?: string | null;
  readonly notifyOnComplete: boolean;
  readonly sourceThreadId?: string | null;
  readonly callerAgentId?: string | null;
  readonly recipeId?: string | null;
  readonly recipeVersion?: string | null;
  readonly recipeDigest?: string | null;
  readonly modelTier?: string | null;
  readonly paseo: PaseoApi;
}

interface WorkspaceLikeSnapshot {
  id?: string;
  projectId?: string;
  projectName?: string;
  projectDisplayName?: string;
  workspaceDirectory?: string;
  projectRootPath?: string;
  cwd?: string;
  metadata?: unknown;
}

interface CreateAgentHandle {
  id: string;
  current?: () => unknown;
}

interface WorkspaceAgentsCreateClient {
  agents: {
    create: (req: {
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
    }) => Promise<CreateAgentHandle>;
  };
}

function getWorkspaceDirPath(ws: {
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  cwd?: string | null;
}): string | null {
  return ws.workspaceDirectory ?? ws.projectRootPath ?? ws.cwd ?? null;
}

function getWorkspaceProjectCandidates(
  ws: WorkspaceLikeSnapshot,
): Array<string | null | undefined> {
  const dir = getWorkspaceDirPath(ws);
  const dirBase = dir ? path.basename(dir) : null;
  return [ws.id, ws.projectId, ws.projectName, ws.projectDisplayName, dir, dirBase];
}

function isUnsupportedActiveTurnBehaviorError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("activeTurnBehavior") ||
    msg.includes("Unknown") ||
    msg.includes("unsupported") ||
    msg.includes("Invalid")
  );
}

function isImplicitDefaultModeSelection(guardEval: UnattendedChildModeGuardResult): boolean {
  return (
    guardEval.requestedModeId === null &&
    (guardEval.reason === "default_mode_interactive" ||
      guardEval.reason === "implicit_default_mode_interactive")
  );
}

function buildModeGuardMetaJson(
  guardEval: UnattendedChildModeGuardResult,
  candidateMode: string | undefined,
  botId: string,
): string | null {
  if (guardEval.outcome === "coerce") {
    if (candidateMode) {
      return JSON.stringify({
        action: isImplicitDefaultModeSelection(guardEval) ? "default_selected" : "coerced",
        from: guardEval.requestedModeId ?? "default",
        to: candidateMode,
        botId,
      });
    }
    return JSON.stringify({
      action: "fallback",
      from: guardEval.requestedModeId ?? "default",
      reason: "all_candidates_unsupported",
      botId,
    });
  }
  if (guardEval.outcome === "warn") {
    return JSON.stringify({
      action: "warned",
      modeId: guardEval.requestedModeId ?? "default",
      botId,
    });
  }
  if (guardEval.outcome === "pass" && guardEval.reason === "readonly_mode_preserved") {
    return JSON.stringify({
      action: "readonly_preserved",
      modeId: candidateMode ?? guardEval.requestedModeId ?? "default",
      reason: guardEval.reason,
      botId,
    });
  }
  return null;
}

async function resolveDefaultDispatchProvider(
  explicitProvider: string | undefined,
  bot: BotDefinition,
  paseo: PaseoApi | null | undefined,
): Promise<string> {
  if (explicitProvider?.trim()) {
    return explicitProvider.trim();
  }
  if (bot.provider?.trim()) {
    if (bot.model?.trim() && !bot.provider.includes("/")) {
      return `${bot.provider.trim()}/${bot.model.trim()}`;
    }
    return bot.provider.trim();
  }
  if (paseo?.providers?.snapshot) {
    try {
      const snap = await paseo.providers.snapshot();
      const entries = extractProviderSnapshotEntries(
        snap as Parameters<typeof extractProviderSnapshotEntries>[0],
      );
      const available =
        entries.find((e) => e.provider && e.enabled !== false && e.status !== "unavailable") ??
        entries.find((e) => Boolean(e.provider));
      if (available?.provider) {
        const firstModel = available.models?.find((m) => m?.id)?.id;
        return firstModel && !available.provider.includes("/")
          ? `${available.provider}/${firstModel}`
          : available.provider;
      }
    } catch {
      // Ignore provider snapshot lookup errors
    }
  }
  return "claude";
}

function recordDispatchAudit(
  usageLedger: UsageLedger | undefined,
  bot: BotDefinition,
  params: {
    category: "workspace_lifecycle" | "policy_guard";
    action: string;
    riskLevel: "info" | "medium" | "high";
    actorSource?: "system" | "policy_guard";
    summary: string;
    workspaceId?: string | null;
    agentId?: string | null;
    detail?: string | null;
  },
): void {
  try {
    usageLedger?.recordAuditEvent({
      category: params.category,
      action: params.action,
      riskLevel: params.riskLevel,
      actorSource: params.actorSource ?? "system",
      actorId: `bot:${bot.id}`,
      actorName: bot.name,
      targetOwnerId: null,
      targetOwnerName: null,
      workspaceId: params.workspaceId ?? null,
      agentId: params.agentId ?? null,
      summary: params.summary,
      detail: params.detail ?? null,
    });
  } catch {
    // Ignore audit persistence failure
  }
}

function appendTaskRoutingEvent(
  memoryStore: BotMemoryStore | undefined,
  params: {
    taskId: string | null | undefined;
    botId: string;
    summary: string;
    detail: Record<string, unknown>;
  },
): void {
  const cleanTaskId = params.taskId?.trim();
  if (!memoryStore || !cleanTaskId) {
    return;
  }
  try {
    memoryStore.appendTaskEvent({
      taskId: cleanTaskId,
      eventKind: "updated",
      actorKind: "system",
      actorId: `bot:${params.botId}`,
      summary: redactSecrets(params.summary).slice(0, 400),
      detailJson: redactSecrets(JSON.stringify(params.detail)),
    });
  } catch {
    // Ignore task event persistence error during failover
  }
}

function resolveFallbackBotProvider(bot: BotDefinition): string | undefined {
  const trimmedBotProvider = bot.provider?.trim();
  if (!trimmedBotProvider) {
    return undefined;
  }
  const trimmedBotModel = bot.model?.trim();
  return trimmedBotModel && !trimmedBotProvider.includes("/")
    ? `${trimmedBotProvider}/${trimmedBotModel}`
    : trimmedBotProvider;
}

function hasExplicitDispatchRoutingParams(
  input: ExecuteDispatchCreateInput,
  hostSettings?: HostModelRoutingSettings,
): boolean {
  const hasScenarios = Boolean(
    hostSettings?.scenarios && Object.keys(hostSettings.scenarios).length > 0,
  );
  return Boolean(
    input.profile ||
    input.scenario ||
    (input.recipeId && hasScenarios) ||
    input.risk ||
    (input.targetPaths && input.targetPaths.length > 0) ||
    input.producerProvider ||
    input.producerFamily ||
    input.readonly !== undefined ||
    input.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true" ||
    input.leaf !== undefined ||
    input.lazyToolConfig !== undefined ||
    (input.requiredCaps && input.requiredCaps.length > 0),
  );
}

function mergeDispatchLabels(
  baseLabels: Readonly<Record<string, string>>,
  decision: Pick<AgentRoutingMetadata, "leaf" | "readonly"> | null | undefined,
): Record<string, string> {
  return {
    ...baseLabels,
    ...(decision?.leaf ? { [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true" } : {}),
    ...(decision?.readonly ? { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" } : {}),
  };
}

function resolveAttemptReadonly(
  decision: Pick<AgentRoutingMetadata, "readonly"> | null | undefined,
  labels: Readonly<Record<string, string>>,
): boolean | undefined {
  if (decision?.readonly === true || labels[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true") {
    return true;
  }
  return decision?.readonly;
}

function resolveReadonlyRequestedMode(
  requestedModeId: string | null | undefined,
  capabilities: ProviderModeCapabilities | null | undefined,
  isReadonly: boolean,
): {
  readonlyCandidates: readonly string[];
  requestedIsReadonly: boolean;
  effectiveRequestedMode: string | null;
} {
  const cleanRequested = requestedModeId?.trim() || null;
  const readonlyCandidates = isReadonly ? resolveReadonlyModeCandidates(capabilities) : [];
  const requestedCap = cleanRequested
    ? capabilities?.modes?.find((m) => m.id === cleanRequested)
    : undefined;
  const requestedIsReadonly = Boolean(
    cleanRequested && isReadonlyModeCapability(requestedCap ?? { id: cleanRequested }),
  );
  const effectiveRequestedMode =
    isReadonly && !requestedIsReadonly && readonlyCandidates.length > 0
      ? readonlyCandidates[0]!
      : cleanRequested;
  return { readonlyCandidates, requestedIsReadonly, effectiveRequestedMode };
}

function checkReadonlyProviderSupport(params: {
  usageLedger: UsageLedger | undefined;
  liveBot: BotDefinition;
  hostSettings: HostModelRoutingSettings | undefined;
  providerSpec: string;
  providerCaps: ProviderModeCapabilities | null | undefined;
  requestedModeId: string | null | undefined;
  workspaceId: string;
  scope: "unrouted" | "remote";
  serverId?: string;
}): DispatchToolOutcome | null {
  const {
    usageLedger,
    liveBot,
    hostSettings,
    providerSpec,
    providerCaps,
    requestedModeId,
    workspaceId,
    scope,
    serverId,
  } = params;
  const readonlyGuardMode = hostSettings?.readonlyGuardMode ?? "strict";
  const readonlyLevel = resolveProviderReadonlyCapability(
    providerSpec,
    hostSettings?.providerReadonlySupport,
    providerCaps,
    {
      writePolicy: liveBot.guardrails.writePolicy,
      unattendedGuardAction: liveBot.guardrails.unattendedChildModeGuard ?? "coerce",
      requestedModeId: requestedModeId ?? null,
    },
  );
  if ((readonlyLevel === "prompt_only" || readonlyLevel === null) && readonlyGuardMode !== "warn") {
    const targetSuffix = serverId ? ` to '${serverId}'` : "";
    recordDispatchAudit(usageLedger, liveBot, {
      category: "policy_guard",
      action: "bot.dispatch.readonly_blocked",
      riskLevel: "high",
      actorSource: "policy_guard",
      workspaceId,
      summary: `Blocked readonly ${scope} dispatch${targetSuffix} using unsupported provider '${providerSpec}' (readonlyLevel='${readonlyLevel ?? "unknown"}', readonlyGuardMode='${readonlyGuardMode}')`,
      detail: JSON.stringify({
        scope,
        ...(serverId ? { serverId } : {}),
        provider: providerSpec,
        readonlyLevel,
        readonlyGuardMode,
      }),
    });
    return {
      text: `Blocked readonly ${scope} dispatch${targetSuffix}: provider '${providerSpec}' lacks verified native read-only enforcement under readonlyGuardMode='${readonlyGuardMode}' (readonlyLevel='${readonlyLevel ?? "unknown"}').`,
      isError: true,
      structuredContent: {
        ok: false,
        errorCode: "readonly_unsupported",
        ...(serverId ? { serverId } : {}),
      },
    };
  }
  return null;
}

function buildUnroutedReadonlyRoutingMeta(params: {
  providerSpec: string;
  modeId?: string;
  thinkingOptionId?: string;
  leaf: boolean;
  risk?: RoutingRiskLevel;
  readonlyBaseline: ReadonlyBaseline | null;
}): AgentRoutingMetadata {
  return {
    presetId: "unrouted",
    tier: "standard",
    plannedProvider: params.providerSpec,
    actualProvider: params.providerSpec,
    providerFamily: inferProviderFamily(params.providerSpec),
    ...(params.thinkingOptionId ? { thinkingOptionId: params.thinkingOptionId } : {}),
    ...(params.modeId ? { modeId: params.modeId } : {}),
    readonly: true,
    ...(params.readonlyBaseline ? { readonlyBaseline: params.readonlyBaseline } : {}),
    leaf: params.leaf,
    heterogeneous: false,
    heterogeneousDegraded: false,
    fallbackUsed: false,
    reason: "unrouted_readonly_dispatch",
    triggerSource: "dispatch",
    risk: params.risk ?? "normal",
    decidedAt: new Date().toISOString(),
  };
}

function buildDispatchAttemptMetadata(params: {
  botId: string;
  taskId: string | null;
  allowInteractiveMode: boolean;
  modeGuardMeta: string | null;
  routingMeta: AgentRoutingMetadata | null;
}): Record<string, string> {
  return {
    [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: params.botId,
    ...(params.taskId ? { [TEAM_COLLAB_TASK_ID_META_KEY]: params.taskId } : {}),
    ...(params.allowInteractiveMode ? { [TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]: "true" } : {}),
    ...(params.modeGuardMeta ? { [TEAM_COLLAB_MODE_GUARD_META_KEY]: params.modeGuardMeta } : {}),
    ...(params.routingMeta
      ? { [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(params.routingMeta) }
      : {}),
  };
}

function recordPostCreateModeGuardAudit(
  usageLedger: UsageLedger | undefined,
  bot: BotDefinition,
  params: {
    guardEval: UnattendedChildModeGuardResult;
    appliedMode: string | undefined;
    workspaceId: string;
    agentId: string;
  },
): void {
  const { guardEval, appliedMode, workspaceId, agentId } = params;
  if (guardEval.outcome === "coerce") {
    if (!appliedMode || !isImplicitDefaultModeSelection(guardEval)) {
      recordDispatchAudit(usageLedger, bot, {
        category: "policy_guard",
        action: appliedMode ? "bot.child_mode_guard.coerced" : "bot.child_mode_guard.warned",
        riskLevel: "medium",
        workspaceId,
        agentId,
        summary: appliedMode
          ? `Coerced dispatch mode '${guardEval.requestedModeId ?? "default"}' -> '${appliedMode}' for bot '${bot.id}'`
          : `Fell back to provider default after unattended candidates were rejected for bot '${bot.id}' (requested '${guardEval.requestedModeId ?? "default"}')`,
      });
    }
  } else if (guardEval.outcome === "warn") {
    recordDispatchAudit(usageLedger, bot, {
      category: "policy_guard",
      action: "bot.child_mode_guard.warned",
      riskLevel: "medium",
      workspaceId,
      agentId,
      summary: `Warned on interactive dispatch mode '${guardEval.requestedModeId ?? "default"}' for bot '${bot.id}' (${guardEval.reason})`,
    });
  }
}

export class DispatchExecutor {
  private readonly deps: DispatchExecutorDeps;
  private readonly providerModeCapsReader = createProviderModeCapabilitiesReader();
  private fallbackModelRouter?: ModelRouter;

  constructor(deps: DispatchExecutorDeps) {
    this.deps = deps;
  }

  private getOrCreateFallbackModelRouter(): ModelRouter {
    if (!this.fallbackModelRouter) {
      this.fallbackModelRouter = new ModelRouter({
        getHostModelRoutingSettings: this.deps.getHostModelRoutingSettings,
        ...(this.deps.routingFailover ? { routingFailover: this.deps.routingFailover } : {}),
      });
    }
    return this.fallbackModelRouter;
  }

  private resolveRoutingKernel(activeModelRouter: ModelRouter | undefined): RoutingExecutionKernel {
    if (this.deps.routingKernel && activeModelRouter === this.deps.modelRouter) {
      return this.deps.routingKernel;
    }
    return new RoutingExecutionKernel({
      // botStore and memoryStore are only accessed on non-executeRoutedCreate kernel paths.
      botStore: this.deps.botStore as BotStore,
      memoryStore: this.deps.memoryStore as BotMemoryStore,
      modelRouter: activeModelRouter ?? this.deps.modelRouter,
      routingFailover: this.deps.routingFailover,
      usageLedger: this.deps.usageLedger,
      botTaskService: this.deps.botTaskService,
      getHostModelRoutingSettings: this.deps.getHostModelRoutingSettings,
      getHostId: () => this.deps.hostId,
    });
  }

  private async resolveAllowedWorkspace(
    paseo: PaseoApi | null | undefined,
    bot: BotDefinition,
    workspaceId: string,
  ): Promise<
    | { ok: true; wsRef: WorkspaceAgentsCreateClient; wsLike: WorkspaceLikeSnapshot }
    | { ok: false; error: DispatchToolOutcome }
  > {
    if (!paseo?.workspaces?.ref) {
      return {
        ok: false,
        error: { text: "Workspaces API is unavailable on this host.", isError: true },
      };
    }
    const wsRef = paseo.workspaces.ref(workspaceId);
    const wsSnap = (await wsRef.refresh().catch(() => null)) ?? wsRef.current?.() ?? null;
    if (!wsSnap) {
      return {
        ok: false,
        error: { text: `Workspace '${workspaceId}' not found.`, isError: true },
      };
    }
    const wsLike = wsSnap as unknown as WorkspaceLikeSnapshot;
    if (
      isManagedBotMetadata(wsSnap.metadata) ||
      isManagedBotDirectory(getWorkspaceDirPath(wsLike))
    ) {
      return {
        ok: false,
        error: { text: "Refused: cannot operate on a managed Team Bot workspace.", isError: true },
      };
    }
    if (!isProjectAllowedByGuardrails(bot.guardrails, getWorkspaceProjectCandidates(wsLike))) {
      return {
        ok: false,
        error: {
          text: `Refused: workspace '${workspaceId}' is outside bot allowedProjectKeys.`,
          isError: true,
        },
      };
    }
    return { ok: true, wsRef: wsRef as unknown as WorkspaceAgentsCreateClient, wsLike };
  }

  private async resolveRouteForRequest(params: {
    activeModelRouter: ModelRouter;
    liveBot: BotDefinition;
    paseo: PaseoApi;
    cwd: string | null;
    routing: DispatchSessionRoutingOptions;
    recipeId?: string | null;
    labels?: Readonly<Record<string, string>>;
    hop: number;
    triedProviders: readonly string[];
    plannedProvider: string | null;
    triggerSource: "dispatch" | "relay";
  }): Promise<ModelRouteResolveResult> {
    const {
      activeModelRouter,
      liveBot,
      paseo,
      cwd,
      routing,
      recipeId,
      labels,
      hop,
      triedProviders,
      plannedProvider,
      triggerSource,
    } = params;
    return activeModelRouter.resolve({
      bot: liveBot,
      paseo: paseo as never,
      cwd,
      explicitProvider:
        triggerSource === "dispatch" && hop === 0 ? (routing.explicitProvider ?? null) : null,
      explicitModeId: routing.modeId ?? null,
      explicitThinkingOptionId: routing.thinkingOptionId ?? null,
      allowInteractiveOverride: routing.allowInteractiveMode,
      profile: routing.profile ?? null,
      scenario: routing.scenario ?? null,
      recipeId: recipeId ?? null,
      labels: labels ?? null,
      triggerSource,
      risk: routing.risk,
      targetPaths: routing.targetPaths,
      producerProvider: routing.producerProvider ?? null,
      producerFamily: routing.producerFamily ?? null,
      readonly: routing.readonly,
      leaf: routing.leaf,
      lazyToolConfig: routing.lazyToolConfig,
      requiredCaps: routing.requiredCaps,
      reviewMode: routing.reviewMode ?? null,
      fallbackDefaultProvider: routing.fallbackBotProvider,
      ...(triggerSource === "relay" || hop > 0
        ? {
            excludeProviders: triedProviders,
            plannedProviderOverride: plannedProvider,
          }
        : {}),
    });
  }

  async executeSend(input: ExecuteDispatchSendInput): Promise<DispatchToolOutcome> {
    const liveBot = this.deps.getLiveBot();
    const { memoryStore, usageLedger, botTaskService, hostId } = this.deps;
    if (!input.agentId) {
      return { text: "agentId is required when action='send'.", isError: true };
    }
    if (!input.paseo?.agents?.ref) {
      return { text: "Agents API is unavailable on this host.", isError: true };
    }
    const ref = input.paseo.agents.ref(input.agentId);
    let refreshErr: unknown = null;
    const refreshed = await ref.refresh().catch((err) => {
      refreshErr = err;
      return null;
    });
    let refreshErrMsg = "";
    if (refreshErr instanceof Error) {
      refreshErrMsg = refreshErr.message;
    } else if (refreshErr) {
      refreshErrMsg = String(refreshErr);
    }
    const isNotFoundErr =
      refreshErrMsg.length > 0 && /not\s*found|unknown\s+agent|no\s+such|404/i.test(refreshErrMsg);
    const ag = refreshed?.agent ?? (isNotFoundErr ? null : (ref.current?.() ?? null));
    if (!ag) {
      const isUnavailable = refreshErrMsg.length > 0 && !isNotFoundErr;
      const errorCode = isUnavailable ? "agent_unavailable" : "agent_not_found";
      return {
        text: isUnavailable
          ? `Refused: unable to verify agent '${input.agentId}' (${redactSecrets(refreshErrMsg)}).`
          : `Refused: agent '${input.agentId}' was not found or has been removed. Start a new agent with action='create'.`,
        isError: true,
        structuredContent: {
          action: "send",
          agentId: input.agentId,
          ok: false,
          errorCode,
        },
      };
    }
    if ((ag as { archivedAt?: string | null }).archivedAt) {
      const archivedAt = String((ag as { archivedAt?: string | null }).archivedAt);
      return {
        text: `Refused: agent '${input.agentId}' is archived (${archivedAt}). Start a new agent with action='create'.`,
        isError: true,
        structuredContent: {
          action: "send",
          agentId: input.agentId,
          ok: false,
          errorCode: "agent_archived",
          archivedAt,
        },
      };
    }
    if (isInternalBotAgentRecord(ag)) {
      return {
        text: "Refused: cannot dispatch directly into another managed Team Bot.",
        isError: true,
      };
    }
    const dirBase = ag.cwd ? path.basename(ag.cwd) : null;
    if (!isProjectAllowedByGuardrails(liveBot.guardrails, [ag.workspaceId, ag.cwd, dirBase])) {
      return {
        text: `Refused: agent '${input.agentId}' is outside bot allowedProjectKeys.`,
        isError: true,
      };
    }
    const rawActiveTurn = (ag as { activeTurn?: { turnId?: unknown; id?: unknown } | null } | null)
      ?.activeTurn;
    let preexistingTurnId: string | null = null;
    if (typeof rawActiveTurn?.turnId === "string" && rawActiveTurn.turnId.trim()) {
      preexistingTurnId = rawActiveTurn.turnId.trim();
    } else if (typeof rawActiveTurn?.id === "string" && rawActiveTurn.id.trim()) {
      preexistingTurnId = rawActiveTurn.id.trim();
    }
    const metaRouting = parseAgentRoutingMetadata(ag.metadata);
    const registryRouting = this.deps.modelRouter?.getActiveRouting(input.agentId) ?? null;
    const existingRouting = metaRouting ?? registryRouting;
    const latestExistingBaseline = pickLatestReadonlyBaseline(
      metaRouting?.readonlyBaseline,
      registryRouting?.readonlyBaseline,
    );
    const isReadonlySend =
      metaRouting?.readonly === true ||
      registryRouting?.readonly === true ||
      (ag as { labels?: Readonly<Record<string, string>> }).labels?.[
        TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY
      ] === "true" ||
      (ag.metadata as Record<string, unknown> | null | undefined)?.[
        TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY
      ] === "true";
    let refreshedBaselineRollback: {
      previousRouting: AgentRoutingMetadata | null;
      updated: boolean;
    } | null = null;
    // Do not overwrite an existing baseline while a previous turn is still active,
    // otherwise unsettled dirty edits from the active turn would be masked.
    const shouldRefreshReadonlyBaseline =
      isReadonlySend && !(preexistingTurnId !== null && latestExistingBaseline !== null);
    if (shouldRefreshReadonlyBaseline) {
      const refreshedBaseline = await captureReadonlyBaseline(ag.cwd, {
        agentId: input.agentId,
        context: "executeSend",
      });
      if (refreshedBaseline) {
        const prevRoutingSnapshot = existingRouting
          ? {
              ...existingRouting,
              ...(latestExistingBaseline ? { readonlyBaseline: latestExistingBaseline } : {}),
            }
          : null;
        refreshedBaselineRollback = {
          previousRouting: prevRoutingSnapshot,
          updated: true,
        };
        const nextRouting: AgentRoutingMetadata = existingRouting
          ? { ...existingRouting, readonly: true, readonlyBaseline: refreshedBaseline }
          : buildUnroutedReadonlyRoutingMeta({
              providerSpec:
                (typeof ag.provider === "string" && ag.provider.trim()) ||
                liveBot.provider?.trim() ||
                "unknown",
              leaf:
                (ag as { labels?: Readonly<Record<string, string>> }).labels?.[
                  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY
                ] === "true",
              readonlyBaseline: refreshedBaseline,
            });
        this.deps.modelRouter?.registerActiveRouting(input.agentId, nextRouting);
        const setMetaFn = (
          ref as { setMetadata?: (meta: Record<string, unknown>) => Promise<unknown> }
        ).setMetadata;
        if (typeof setMetaFn === "function") {
          try {
            await setMetaFn.call(ref, {
              [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(nextRouting),
            });
          } catch (metaErr) {
            console.warn(
              `[TeamCollab] Failed to persist refreshed readonly baseline for agent '${input.agentId}':`,
              redactSecrets(metaErr instanceof Error ? metaErr.message : String(metaErr)),
            );
          }
        }
      }
    }
    const dispatch = memoryStore?.createBotDispatch({
      sourceBotId: liveBot.id,
      sourceThreadId: input.sourceThreadId ?? null,
      targetAgentId: input.agentId,
      workspaceId: ag?.workspaceId ?? null,
      action: "send",
      notifyOnComplete: input.notifyOnComplete,
      promptPreview: input.prompt,
      taskId: input.taskId ?? null,
      queuedBehindTurnId: preexistingTurnId,
    });
    const attributedPrompt = `[dispatched by bot:${liveBot.id}] ${input.prompt}`;
    try {
      try {
        await ref.send(attributedPrompt, { activeTurnBehavior: "queue" } as never);
      } catch (err) {
        if (isUnsupportedActiveTurnBehaviorError(err)) {
          await ref.send(attributedPrompt);
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (refreshedBaselineRollback?.updated) {
        const prev = refreshedBaselineRollback.previousRouting;
        if (prev) {
          this.deps.modelRouter?.registerActiveRouting(input.agentId, prev);
        } else {
          this.deps.modelRouter?.forgetActiveRouting(input.agentId);
        }
        const setMetaFn = (
          ref as { setMetadata?: (meta: Record<string, unknown>) => Promise<unknown> }
        ).setMetadata;
        if (typeof setMetaFn === "function") {
          try {
            await setMetaFn.call(ref, {
              [TEAM_COLLAB_ROUTING_META_KEY]: prev ? JSON.stringify(prev) : null,
            });
          } catch (rollbackErr) {
            console.warn(
              `[TeamCollab] Failed to roll back readonly baseline metadata for agent '${input.agentId}':`,
              redactSecrets(
                rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
              ),
            );
          }
        }
      }
      if (dispatch) {
        const failedAt = new Date().toISOString();
        const errMsg = err instanceof Error ? err.message : String(err);
        memoryStore?.updateBotDispatchStatus(dispatch.dispatchId, {
          status: "failed",
          resultSummary: errMsg.slice(0, 2000),
          completedAt: failedAt,
          updatedAt: failedAt,
        });
      }
      throw err;
    }
    // Reset per-dispatch tool budget only after ref.send succeeds so failures preserve prior budget/breaker state.
    clearDispatchToolCallBudget(input.agentId);
    recordDispatchAudit(usageLedger, liveBot, {
      category: "workspace_lifecycle",
      action: "bot.dispatch_agent.send",
      riskLevel: "medium",
      workspaceId: ag?.workspaceId ?? null,
      agentId: input.agentId,
      summary: `Bot '${liveBot.id}' sent task to agent ${input.agentId}`,
    });
    const taskRes =
      botTaskService && dispatch
        ? await botTaskService.ensureTaskForDispatch({
            bot: liveBot,
            dispatchId: dispatch.dispatchId,
            promptPreview: input.prompt,
            requestedTitle: input.taskTitle ?? input.title ?? null,
            paseo: input.paseo as never,
          })
        : null;
    if (ag?.workspaceId) {
      await botTaskService?.ensureWorkspaceDispatchedBotMetadata({
        workspaceId: ag.workspaceId,
        bot: liveBot,
        source: "dispatch",
        hostId,
        paseo: input.paseo as never,
      });
    }
    return {
      text: `Queued prompt on agent '${input.agentId}'${taskRes ? ` (taskId=${taskRes.taskId})` : ""}.`,
      structuredContent: {
        action: "send",
        agentId: input.agentId,
        ...(dispatch
          ? { dispatchId: dispatch.dispatchId, notifyOnComplete: dispatch.notifyOnComplete }
          : {}),
        ...(taskRes ? { taskId: taskRes.taskId, taskAutoCreated: taskRes.autoCreated } : {}),
      },
    };
  }

  private async executeUnroutedCreate(params: {
    liveBot: BotDefinition;
    session: DispatchSessionRequest;
    wsRef: WorkspaceAgentsCreateClient;
    paseo: PaseoApi;
  }): Promise<
    | {
        ok: true;
        handle: CreateAgentHandle;
        appliedMode: string | undefined;
        guardEval: UnattendedChildModeGuardResult;
      }
    | { ok: false; error: DispatchToolOutcome }
  > {
    const { liveBot, session, wsRef, paseo } = params;
    const { usageLedger, botTaskService, getHostModelRoutingSettings } = this.deps;
    const hostSettings = getHostModelRoutingSettings?.();
    const providerSpec = await resolveDefaultDispatchProvider(
      session.routing.explicitProvider,
      liveBot,
      paseo,
    );
    const providerCaps = await this.providerModeCapsReader.get(paseo as never, providerSpec);
    const isReadonly =
      session.routing.readonly === true || resolveAttemptReadonly(null, session.labels) === true;
    if (isReadonly) {
      const blocked = checkReadonlyProviderSupport({
        usageLedger,
        liveBot,
        hostSettings,
        providerSpec,
        providerCaps,
        requestedModeId: session.routing.modeId ?? null,
        workspaceId: session.workspaceId,
        scope: "unrouted",
      });
      if (blocked) {
        return { ok: false, error: blocked };
      }
    }
    const { readonlyCandidates, requestedIsReadonly, effectiveRequestedMode } =
      resolveReadonlyRequestedMode(session.routing.modeId ?? null, providerCaps, isReadonly);
    const guardEval = evaluateUnattendedChildModeGuard({
      writePolicy: liveBot.guardrails.writePolicy,
      guardAction: liveBot.guardrails.unattendedChildModeGuard ?? "coerce",
      requestedModeId: effectiveRequestedMode,
      capabilities: providerCaps,
      allowInteractiveOverride: session.routing.allowInteractiveMode,
      readonly: isReadonly,
    });
    if (guardEval.outcome === "block") {
      recordDispatchAudit(usageLedger, liveBot, {
        category: "policy_guard",
        action: "bot.child_mode_guard.blocked",
        riskLevel: "medium",
        workspaceId: session.workspaceId,
        summary: `Blocked interactive mode '${guardEval.requestedModeId ?? "default"}' for bot '${liveBot.id}' dispatch (${guardEval.reason})`,
      });
      return {
        ok: false,
        error: {
          text: `Blocked interactive mode '${guardEval.requestedModeId ?? "default"}' on unattended child agent (${guardEval.reason}). Supported unattended candidates: ${guardEval.candidates.join(", ") || "none"}. Set allowInteractiveMode=true only when human confirmation is required.`,
          isError: true,
        },
      };
    }
    let modeCandidates: readonly (string | undefined)[];
    if (isReadonly && (requestedIsReadonly || readonlyCandidates.length > 0)) {
      const preferredReadonly = effectiveRequestedMode ?? readonlyCandidates[0];
      modeCandidates = [
        ...(preferredReadonly ? [preferredReadonly] : []),
        ...readonlyCandidates.filter((id) => id !== preferredReadonly),
      ];
    } else if (guardEval.outcome === "coerce" && guardEval.effectiveModeId) {
      modeCandidates = [
        guardEval.effectiveModeId,
        ...guardEval.candidates.filter((id) => id !== guardEval.effectiveModeId),
        undefined,
      ];
    } else {
      modeCandidates = [effectiveRequestedMode ?? undefined];
    }

    const readonlyBaseline = isReadonly
      ? await captureReadonlyBaseline(session.cwd, {
          context: "executeUnroutedCreate",
        })
      : null;
    const mergedLabels = mergeDispatchLabels(
      session.labels,
      isReadonly ? { leaf: session.routing.leaf === true, readonly: true } : null,
    );
    const attemptPrompt = `[dispatched by bot:${liveBot.id}] ${session.prompt}`;
    const attemptSystemPrompt = appendToolCallBudgetSystemPrompt(session.systemPrompt, undefined, {
      readonly: isReadonly ? true : resolveAttemptReadonly(null, session.labels),
    });

    botTaskService?.beginPluginDispatchCreate(session.workspaceId);
    try {
      let lastModeErr: unknown;
      for (let i = 0; i < modeCandidates.length; i += 1) {
        const candidateMode = modeCandidates[i];
        const routingMeta = isReadonly
          ? buildUnroutedReadonlyRoutingMeta({
              providerSpec,
              modeId: candidateMode,
              thinkingOptionId: session.routing.thinkingOptionId,
              leaf: session.routing.leaf === true,
              risk: session.routing.risk,
              readonlyBaseline,
            })
          : null;
        const attemptMetadata = buildDispatchAttemptMetadata({
          botId: liveBot.id,
          taskId: session.taskId,
          allowInteractiveMode: session.routing.allowInteractiveMode,
          modeGuardMeta: buildModeGuardMetaJson(guardEval, candidateMode, liveBot.id),
          routingMeta,
        });
        try {
          const handle = await wsRef.agents.create({
            config: {
              provider: providerSpec,
              ...(candidateMode ? { modeId: candidateMode } : {}),
              ...(session.routing.thinkingOptionId
                ? { thinkingOptionId: session.routing.thinkingOptionId }
                : {}),
              ...(attemptSystemPrompt ? { systemPrompt: attemptSystemPrompt } : {}),
            },
            prompt: attemptPrompt,
            background: false,
            ...(Object.keys(mergedLabels).length > 0 ? { labels: mergedLabels } : {}),
            metadata: attemptMetadata,
            ...(session.title ? { title: session.title } : {}),
          });
          if (routingMeta) {
            this.deps.modelRouter?.registerActiveRouting(handle.id, routingMeta);
          }
          return { ok: true, handle, appliedMode: candidateMode, guardEval };
        } catch (err) {
          lastModeErr = err;
          if (!candidateMode || !isUnsupportedModeError(err) || i === modeCandidates.length - 1) {
            break;
          }
        }
      }
      throw lastModeErr ?? new Error("Failed to create dispatched agent");
    } finally {
      botTaskService?.endPluginDispatchCreate(session.workspaceId);
    }
  }

  async executeCreate(input: ExecuteDispatchCreateInput): Promise<DispatchToolOutcome> {
    const liveBot = this.deps.getLiveBot();
    const {
      memoryStore,
      usageLedger,
      botTaskService,
      modelRouter,
      routingFailover,
      getHostModelRoutingSettings,
      hostId,
    } = this.deps;

    if (!input.workspaceId) {
      return { text: "workspaceId is required when action='create'.", isError: true };
    }
    const resolvedWs = await this.resolveAllowedWorkspace(input.paseo, liveBot, input.workspaceId);
    if (!resolvedWs.ok) {
      return resolvedWs.error;
    }

    const activeModelRouter =
      modelRouter ??
      (hasExplicitDispatchRoutingParams(input, getHostModelRoutingSettings?.())
        ? this.getOrCreateFallbackModelRouter()
        : undefined);
    const cwdPath = getWorkspaceDirPath(resolvedWs.wsLike);
    const fallbackBotProvider = resolveFallbackBotProvider(liveBot);
    const sourceThreadId = input.sourceThreadId ?? null;
    const parentAgentId =
      input.callerAgentId?.trim() ||
      (sourceThreadId ? memoryStore?.getThread(sourceThreadId)?.agentId?.trim() : "") ||
      liveBot.primaryAgentId?.trim() ||
      null;
    const baseLabels: Record<string, string> = {
      ...input.labels,
      ...(parentAgentId ? { "paseo.parent-agent-id": parentAgentId } : {}),
    };

    const session: DispatchSessionRequest = {
      botId: liveBot.id,
      sourceThreadId,
      parentAgentId,
      workspaceId: input.workspaceId,
      cwd: cwdPath,
      prompt: input.prompt,
      systemPrompt: input.systemPrompt,
      title: input.title,
      labels: baseLabels,
      notifyOnComplete: input.notifyOnComplete,
      taskId: input.taskId ?? null,
      taskTitle: input.taskTitle ?? null,
      recipeId: input.recipeId ?? null,
      recipeVersion: input.recipeVersion ?? null,
      recipeDigest: input.recipeDigest ?? null,
      modelTier: input.modelTier ?? null,
      routing: {
        explicitProvider: input.provider,
        modeId: input.modeId,
        thinkingOptionId: input.thinkingOptionId,
        allowInteractiveMode: input.allowInteractiveMode === true,
        profile: input.profile,
        scenario: input.scenario,
        risk: input.risk,
        targetPaths: input.targetPaths,
        producerProvider: input.producerProvider,
        producerFamily: input.producerFamily,
        readonly: input.readonly,
        leaf: input.leaf,
        lazyToolConfig: input.lazyToolConfig,
        requiredCaps: input.requiredCaps,
        reviewMode: input.reviewMode,
        fallbackBotProvider,
      },
    };

    let handle: CreateAgentHandle;
    let appliedMode: string | undefined;
    let guardEval: UnattendedChildModeGuardResult;
    let finalRoutingDecision: AgentRoutingMetadata | null = null;
    let successfulHop = 0;
    let triedProviders: readonly string[] = [];
    let failoverReasonCode: string | null = null;

    if (activeModelRouter) {
      let readonlyBaselineCaptured = false;
      let capturedReadonlyBaseline: ReadonlyBaseline | null = null;
      const ensureReadonlyBaseline = async (): Promise<ReadonlyBaseline | null> => {
        if (!readonlyBaselineCaptured) {
          readonlyBaselineCaptured = true;
          capturedReadonlyBaseline = await captureReadonlyBaseline(session.cwd, {
            context: "executeCreate",
          });
        }
        return capturedReadonlyBaseline;
      };
      const kernel = this.resolveRoutingKernel(activeModelRouter);
      const execRes = await kernel.executeRoutedCreate<CreateAgentHandle>({
        bot: liveBot,
        paseo: input.paseo,
        scope: "dispatched_child",
        reservationPrefix: "dispatch",
        initialHop: 0,
        maxHops: MAX_DISPATCH_FAILOVER_HOPS + 1,
        beforeCreateWorkspaceId: session.workspaceId,
        resolveRoute: ({ hop, triedProviders: nextTried, plannedProvider }) =>
          this.resolveRouteForRequest({
            activeModelRouter,
            liveBot,
            paseo: input.paseo,
            cwd: session.cwd,
            routing: session.routing,
            recipeId: session.recipeId,
            labels: session.labels,
            hop,
            triedProviders: nextTried,
            plannedProvider,
            triggerSource: hop === 0 ? "dispatch" : "relay",
          }),
        buildAttemptDecision: (routeRes, { hop, plannedProvider }) => ({
          ...routeRes.decision,
          plannedProvider,
          fallbackUsed: hop > 0 ? true : routeRes.decision.fallbackUsed,
          failoverHops: hop,
          relayDepth: 0,
          firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
        }),
        createAgent: async (attempt, candidateMode, attemptDecision) => {
          const mergedLabels = mergeDispatchLabels(session.labels, attemptDecision);
          const attemptReadonly = resolveAttemptReadonly(attemptDecision, session.labels);
          const baseline = attemptReadonly === true ? await ensureReadonlyBaseline() : null;
          const decisionWithBaseline: AgentRoutingMetadata = baseline
            ? { ...attemptDecision, readonlyBaseline: baseline }
            : attemptDecision;
          const attemptReason =
            attempt.failoverReasonCode ?? attempt.failoverReason ?? "availability";
          const attemptPrompt =
            attempt.hop > 0
              ? `${redactSecrets(formatRoutingRelayHeadline(attempt.plannedProvider, attempt.actualProvider, attemptReason))}\n[dispatched by bot:${liveBot.id}] ${session.prompt}`
              : `[dispatched by bot:${liveBot.id}] ${session.prompt}`;
          const attemptSystemPrompt = appendToolCallBudgetSystemPrompt(
            session.systemPrompt,
            decisionWithBaseline.maxToolCalls,
            {
              softMaxToolCalls: decisionWithBaseline.softMaxToolCalls,
              maxTurns: decisionWithBaseline.maxTurns,
              readonly: attemptReadonly,
              presetId: decisionWithBaseline.presetId,
            },
          );
          const attemptMetadata = buildDispatchAttemptMetadata({
            botId: liveBot.id,
            taskId: session.taskId,
            allowInteractiveMode: session.routing.allowInteractiveMode,
            modeGuardMeta: buildModeGuardMetaJson(
              attempt.adapted.modeGuard,
              candidateMode,
              liveBot.id,
            ),
            routingMeta: decisionWithBaseline,
          });
          return resolvedWs.wsRef.agents.create({
            config: {
              provider: attempt.actualProvider,
              ...(candidateMode ? { modeId: candidateMode } : {}),
              ...(attempt.thinkingOptionId ? { thinkingOptionId: attempt.thinkingOptionId } : {}),
              ...(attemptSystemPrompt ? { systemPrompt: attemptSystemPrompt } : {}),
            },
            prompt: attemptPrompt,
            background: false,
            ...(Object.keys(mergedLabels).length > 0 ? { labels: mergedLabels } : {}),
            metadata: attemptMetadata,
            ...(session.title ? { title: session.title } : {}),
          });
        },
        onRouteExhausted: (ctx) => {
          if (ctx.reason === "non_retryable") {
            return;
          }
          if (ctx.failoverHops === 0 && ctx.triedProviders.length === 0) {
            return;
          }
          if (ctx.reason === "concurrency_limit" && ctx.failoverHops === 0) {
            return;
          }
          const exhaustedMsg = redactSecrets(
            `Routing failover exhausted after ${ctx.triedProviders.length} attempt(s) (${ctx.triedProviders.join(", ")}): ${ctx.message}`,
          );
          recordDispatchAudit(usageLedger, liveBot, {
            category: "policy_guard",
            action: "bot.routing.fallback",
            riskLevel: "medium",
            workspaceId: session.workspaceId,
            summary: exhaustedMsg,
            detail: redactSecrets(
              JSON.stringify({
                plannedProvider: ctx.plannedProvider,
                triedProviders: ctx.triedProviders,
                failoverHops: ctx.failoverHops,
                reason: ctx.reason,
                error: ctx.message,
              }),
            ),
          });
          appendTaskRoutingEvent(memoryStore, {
            taskId: session.taskId,
            botId: liveBot.id,
            summary: exhaustedMsg,
            detail: {
              plannedProvider: ctx.plannedProvider,
              triedProviders: ctx.triedProviders,
              failoverHops: ctx.failoverHops,
              reason: ctx.reason,
              error: ctx.message,
            },
          });
        },
      });

      if (!execRes.ok) {
        if (execRes.reason === "non_retryable" && execRes.rawError !== undefined) {
          throw execRes.rawError;
        }
        if (execRes.failedAtHop === 0 && execRes.routeResolutionFailed) {
          if (execRes.reason === "mode_blocked" && execRes.modeGuard) {
            recordDispatchAudit(usageLedger, liveBot, {
              category: "policy_guard",
              action: "bot.child_mode_guard.blocked",
              riskLevel: "medium",
              workspaceId: session.workspaceId,
              summary: `Blocked interactive mode '${execRes.modeGuard.requestedModeId ?? "default"}' for bot '${liveBot.id}' dispatch (${execRes.modeGuard.reason})`,
            });
          }
          return { text: redactSecrets(execRes.message), isError: true };
        }
        if (execRes.reason === "concurrency_limit" && execRes.failedAtHop === 0) {
          return { text: redactSecrets(execRes.message), isError: true };
        }
        const exhaustedMsg = redactSecrets(
          `Routing failover exhausted after ${execRes.triedProviders.length} attempt(s) (${execRes.triedProviders.join(", ")}): ${execRes.message}`,
        );
        return { text: exhaustedMsg, isError: true };
      }

      handle = execRes.handle;
      appliedMode = execRes.appliedMode;
      guardEval = execRes.modeGuard;
      successfulHop = execRes.hop;
      triedProviders = execRes.triedProviders;
      failoverReasonCode = execRes.failoverReasonCode ?? null;
      finalRoutingDecision = {
        ...execRes.decision,
        ...(capturedReadonlyBaseline ? { readonlyBaseline: capturedReadonlyBaseline } : {}),
        failoverHops: successfulHop,
        relayDepth: 0,
      };
      if (appliedMode) {
        finalRoutingDecision.modeId = appliedMode;
      } else {
        delete finalRoutingDecision.modeId;
      }
    } else {
      const unroutedRes = await this.executeUnroutedCreate({
        liveBot,
        session,
        wsRef: resolvedWs.wsRef,
        paseo: input.paseo,
      });
      if (!unroutedRes.ok) {
        return unroutedRes.error;
      }
      handle = unroutedRes.handle;
      appliedMode = unroutedRes.appliedMode;
      guardEval = unroutedRes.guardEval;
    }

    const initialActiveTurnId = extractHandleActiveTurnId(handle);
    const dispatch: BotDispatchRecord | undefined = memoryStore?.createBotDispatch({
      sourceBotId: liveBot.id,
      sourceThreadId: session.sourceThreadId,
      targetAgentId: handle.id,
      workspaceId: session.workspaceId,
      action: "create",
      notifyOnComplete: session.notifyOnComplete,
      promptPreview: session.prompt,
      taskId: session.taskId,
      ...(initialActiveTurnId ? { turnId: initialActiveTurnId } : {}),
      recipeId: session.recipeId ?? null,
      recipeVersion: session.recipeVersion ?? null,
      recipeDigest: session.recipeDigest ?? null,
      modelTier: finalRoutingDecision?.tier ?? session.modelTier ?? null,
    });

    if (finalRoutingDecision && activeModelRouter) {
      activeModelRouter.registerActiveRouting(handle.id, finalRoutingDecision);
      routingFailover?.recordRelayDepth({ agentId: handle.id, depth: 0 });
      recordDispatchAudit(usageLedger, liveBot, {
        category: "workspace_lifecycle",
        action: "bot.routing.selected",
        riskLevel: "info",
        workspaceId: session.workspaceId,
        agentId: handle.id,
        summary: redactSecrets(formatRoutingDecisionSummary(finalRoutingDecision)),
        detail: redactSecrets(JSON.stringify(finalRoutingDecision)),
      });
      if (finalRoutingDecision.fallbackUsed || finalRoutingDecision.heterogeneousDegraded) {
        recordDispatchAudit(usageLedger, liveBot, {
          category: "policy_guard",
          action: "bot.routing.fallback",
          riskLevel: "medium",
          workspaceId: session.workspaceId,
          agentId: handle.id,
          summary: redactSecrets(
            successfulHop > 0
              ? formatRoutingRelayHeadline(
                  finalRoutingDecision.plannedProvider,
                  finalRoutingDecision.actualProvider,
                  failoverReasonCode ?? finalRoutingDecision.reason,
                )
              : formatRoutingDecisionSummary(finalRoutingDecision),
          ),
          detail: redactSecrets(
            JSON.stringify({
              ...finalRoutingDecision,
              ...(triedProviders.length > 0 ? { triedProviders } : {}),
            }),
          ),
        });
      }
    }

    recordPostCreateModeGuardAudit(usageLedger, liveBot, {
      guardEval,
      appliedMode,
      workspaceId: session.workspaceId,
      agentId: handle.id,
    });
    recordDispatchAudit(usageLedger, liveBot, {
      category: "workspace_lifecycle",
      action: "bot.dispatch_agent.create",
      riskLevel: "medium",
      workspaceId: session.workspaceId,
      agentId: handle.id,
      summary: `Bot '${liveBot.id}' started new agent ${handle.id} in workspace ${session.workspaceId}`,
    });

    const taskRes =
      botTaskService && dispatch
        ? await botTaskService.ensureTaskForDispatch({
            bot: liveBot,
            dispatchId: dispatch.dispatchId,
            promptPreview: session.prompt,
            requestedTitle: session.taskTitle ?? session.title ?? null,
            paseo: input.paseo as never,
          })
        : null;
    const effectiveTaskId = taskRes?.taskId ?? session.taskId;
    if (finalRoutingDecision && successfulHop > 0 && effectiveTaskId) {
      appendTaskRoutingEvent(memoryStore, {
        taskId: effectiveTaskId,
        botId: liveBot.id,
        summary: formatRoutingRelayHeadline(
          finalRoutingDecision.plannedProvider,
          finalRoutingDecision.actualProvider,
          failoverReasonCode ?? "availability",
        ),
        detail: {
          plannedProvider: finalRoutingDecision.plannedProvider,
          actualProvider: finalRoutingDecision.actualProvider,
          agentId: handle.id,
          workspaceId: session.workspaceId,
          triedProviders,
          failoverHops: successfulHop,
          reason: failoverReasonCode ?? "availability",
        },
      });
    }
    await botTaskService?.ensureWorkspaceDispatchedBotMetadata({
      workspaceId: session.workspaceId,
      bot: liveBot,
      source: "dispatch",
      hostId,
      paseo: input.paseo as never,
    });

    if (
      routingFailover &&
      activeModelRouter &&
      finalRoutingDecision &&
      getHostModelRoutingSettings?.()?.enabled !== false &&
      successfulHop < MAX_DISPATCH_FAILOVER_HOPS
    ) {
      const watchSession: DispatchSessionRequest =
        effectiveTaskId !== session.taskId ? { ...session, taskId: effectiveTaskId } : session;
      const attempt: DispatchWatchAttemptState = {
        watchedAgentId: handle.id,
        currentProvider: finalRoutingDecision.actualProvider,
        plannedProvider: finalRoutingDecision.plannedProvider,
        triedProviders,
        hop: successfulHop,
        timeoutSec:
          finalRoutingDecision.firstByteTimeoutSec ??
          resolveDefaultFirstByteTimeoutSec(finalRoutingDecision.presetId),
        dispatchId: dispatch?.dispatchId ?? null,
      };
      this.armFirstByteWatch(watchSession, attempt, input.paseo);
    }

    const routingSummaryText = finalRoutingDecision
      ? `\n${formatRoutingDecisionSummary(finalRoutingDecision)}`
      : "";
    return {
      text: `Created agent '${handle.id}' in workspace '${session.workspaceId}'${taskRes ? ` (taskId=${taskRes.taskId})` : ""}.${routingSummaryText}`,
      structuredContent: {
        action: "create",
        agentId: handle.id,
        workspaceId: session.workspaceId,
        ...(dispatch
          ? { dispatchId: dispatch.dispatchId, notifyOnComplete: dispatch.notifyOnComplete }
          : {}),
        ...(taskRes ? { taskId: taskRes.taskId, taskAutoCreated: taskRes.autoCreated } : {}),
        ...(finalRoutingDecision ? { routing: finalRoutingDecision } : {}),
      },
    };
  }

  private armFirstByteWatch(
    session: DispatchSessionRequest,
    attempt: DispatchWatchAttemptState,
    paseo: PaseoApi,
  ): void {
    const routingFailover = this.deps.routingFailover;
    if (!routingFailover) {
      return;
    }

    routingFailover.watchFirstByte({
      agentId: attempt.watchedAgentId,
      timeoutSec: attempt.timeoutSec,
      presetId: session.routing.profile ?? null,
      paseo: paseo as never,
      onTimeout: async () => {
        const relayKey = buildChildRelayKey(attempt.watchedAgentId);
        if (!routingFailover.tryBeginRelay(relayKey)) {
          return;
        }
        try {
          if (attempt.hop >= MAX_DISPATCH_FAILOVER_HOPS) {
            return;
          }
          const liveBot = this.deps.botStore?.getBot(session.botId) ?? this.deps.getLiveBot();
          const { memoryStore, usageLedger, hostId } = this.deps;
          const activeModelRouter = this.deps.modelRouter ?? this.getOrCreateFallbackModelRouter();
          const activeCircuitBreaker =
            routingFailover.getCircuitBreaker() ?? activeModelRouter.getCircuitBreaker();
          const reasonTag = `first_byte_timeout:${attempt.timeoutSec}s`;
          activeCircuitBreaker?.recordFailure(attempt.currentProvider, {
            kind: "timeout",
            errorMessage: reasonTag,
          });

          const nextTried = Array.from(
            new Set([...attempt.triedProviders, attempt.currentProvider]),
          );
          let supersededOld = false;
          const supersedeOldAgent = async (
            nextStatus: "aborted" | "failed",
            resultSummary: string,
          ) => {
            if (supersededOld) return;
            supersededOld = true;
            const nowIso = new Date().toISOString();
            if (attempt.dispatchId) {
              memoryStore?.updateBotDispatchStatus(attempt.dispatchId, {
                status: nextStatus,
                resultSummary: redactSecrets(resultSummary).slice(0, 2000),
                completedAt: nowIso,
                updatedAt: nowIso,
              });
            }
            try {
              const oldRef = paseo.agents?.ref?.(attempt.watchedAgentId) as
                | { archive?: () => Promise<unknown> }
                | undefined;
              if (typeof oldRef?.archive === "function") {
                await oldRef.archive().catch(() => {});
              }
            } catch {
              // Best-effort archive of stalled child session
            }
            routingFailover.releaseConcurrencySlot(attempt.watchedAgentId);
            clearDispatchToolCallBudget(attempt.watchedAgentId);
            activeModelRouter.forgetActiveRouting(attempt.watchedAgentId);
          };

          const wsRef = paseo.workspaces?.ref?.(session.workspaceId) as unknown as
            | WorkspaceAgentsCreateClient
            | undefined;
          if (!wsRef?.agents?.create) {
            const failMsg = redactSecrets(
              `First-byte timeout failover aborted: workspace '${session.workspaceId}' agents API unavailable.`,
            );
            await supersedeOldAgent("failed", failMsg);
            return;
          }

          let relayBaselineCaptured = false;
          let capturedRelayBaseline: ReadonlyBaseline | null = null;
          const ensureRelayBaseline = async (): Promise<ReadonlyBaseline | null> => {
            if (!relayBaselineCaptured) {
              relayBaselineCaptured = true;
              capturedRelayBaseline = await captureReadonlyBaseline(session.cwd, {
                agentId: attempt.watchedAgentId,
                context: "armFirstByteWatch.relay",
              });
            }
            return capturedRelayBaseline;
          };
          const kernel = this.resolveRoutingKernel(activeModelRouter);
          const execRes = await kernel.executeRoutedCreate<CreateAgentHandle>({
            bot: liveBot,
            paseo,
            scope: "dispatched_child",
            reservationPrefix: "watch",
            initialHop: attempt.hop + 1,
            maxHops: MAX_DISPATCH_FAILOVER_HOPS - attempt.hop,
            initialTriedProviders: nextTried,
            plannedProviderOverride: attempt.plannedProvider,
            beforeCreateWorkspaceId: session.workspaceId,
            resolveRoute: ({ hop, triedProviders, plannedProvider }) =>
              this.resolveRouteForRequest({
                activeModelRouter,
                liveBot,
                paseo,
                cwd: session.cwd,
                routing: session.routing,
                recipeId: session.recipeId,
                labels: session.labels,
                hop,
                triedProviders,
                plannedProvider,
                triggerSource: "relay",
              }),
            buildAttemptDecision: (routeRes, { hop, plannedProvider }) => ({
              ...routeRes.decision,
              plannedProvider,
              fallbackUsed: true,
              failoverHops: hop,
              relayDepth: 0,
              relayFromAgentId: attempt.watchedAgentId,
              firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
            }),
            createAgent: async (attemptCtx, candidateMode, attemptDecision) => {
              const headline = redactSecrets(
                formatRoutingRelayHeadline(
                  attempt.plannedProvider,
                  attemptCtx.actualProvider,
                  reasonTag,
                ),
              );
              const attemptReadonly = resolveAttemptReadonly(attemptDecision, session.labels);
              const baseline = attemptReadonly === true ? await ensureRelayBaseline() : null;
              const decisionWithBaseline: AgentRoutingMetadata = baseline
                ? { ...attemptDecision, readonlyBaseline: baseline }
                : attemptDecision;
              const attemptSystemPrompt = appendToolCallBudgetSystemPrompt(
                session.systemPrompt,
                decisionWithBaseline.maxToolCalls,
                {
                  softMaxToolCalls: decisionWithBaseline.softMaxToolCalls,
                  maxTurns: decisionWithBaseline.maxTurns,
                  readonly: attemptReadonly,
                  presetId: decisionWithBaseline.presetId,
                },
              );
              const nextLabels = mergeDispatchLabels(session.labels, decisionWithBaseline);
              const attemptMetadata = buildDispatchAttemptMetadata({
                botId: liveBot.id,
                taskId: session.taskId,
                allowInteractiveMode: session.routing.allowInteractiveMode,
                modeGuardMeta: buildModeGuardMetaJson(
                  attemptCtx.adapted.modeGuard,
                  candidateMode,
                  liveBot.id,
                ),
                routingMeta: decisionWithBaseline,
              });
              return wsRef.agents.create({
                config: {
                  provider: attemptCtx.actualProvider,
                  ...(candidateMode ? { modeId: candidateMode } : {}),
                  ...(attemptCtx.thinkingOptionId
                    ? { thinkingOptionId: attemptCtx.thinkingOptionId }
                    : {}),
                  ...(attemptSystemPrompt ? { systemPrompt: attemptSystemPrompt } : {}),
                },
                prompt: `${headline}\n[dispatched by bot:${liveBot.id}] ${redactSecrets(session.prompt)}`,
                background: false,
                ...(Object.keys(nextLabels).length > 0 ? { labels: nextLabels } : {}),
                metadata: attemptMetadata,
                ...(session.title ? { title: session.title } : {}),
              });
            },
          });

          if (!execRes.ok) {
            const failMsg = redactSecrets(
              execRes.routeResolutionFailed
                ? `First-byte timeout failover exhausted after ${execRes.triedProviders.join(", ")}: ${execRes.message}`
                : `First-byte timeout failover failed after exhausting ${execRes.triedProviders.join(", ")}: ${execRes.message}`,
            );
            await supersedeOldAgent("failed", failMsg);
            const detail = {
              plannedProvider: attempt.plannedProvider,
              fromAgentId: attempt.watchedAgentId,
              triedProviders: execRes.triedProviders,
              reason: reasonTag,
              ...(execRes.routeResolutionFailed ? { error: execRes.reason } : {}),
            };
            appendTaskRoutingEvent(memoryStore, {
              taskId: session.taskId,
              botId: liveBot.id,
              summary: failMsg,
              detail,
            });
            recordDispatchAudit(usageLedger, liveBot, {
              category: "policy_guard",
              action: "bot.routing.fallback",
              riskLevel: "medium",
              workspaceId: session.workspaceId,
              agentId: attempt.watchedAgentId,
              summary: failMsg,
              detail: redactSecrets(JSON.stringify(detail)),
            });
            return;
          }

          await supersedeOldAgent("aborted", `Superseded by routing failover (${reasonTag})`);

          const finalDecision: AgentRoutingMetadata = {
            ...execRes.decision,
            ...(capturedRelayBaseline ? { readonlyBaseline: capturedRelayBaseline } : {}),
            plannedProvider: attempt.plannedProvider,
            fallbackUsed: true,
            failoverHops: execRes.hop,
            relayDepth: 0,
            relayFromAgentId: attempt.watchedAgentId,
          };
          if (execRes.appliedMode) {
            finalDecision.modeId = execRes.appliedMode;
          } else {
            delete finalDecision.modeId;
          }
          const nextProvider = finalDecision.actualProvider;
          const headline = redactSecrets(
            formatRoutingRelayHeadline(attempt.plannedProvider, nextProvider, reasonTag),
          );
          activeModelRouter.registerActiveRouting(execRes.handle.id, finalDecision);
          routingFailover.recordRelayDepth({ agentId: execRes.handle.id, depth: 0 });

          const failoverActiveTurnId = extractHandleActiveTurnId(execRes.handle);
          const newDispatch = memoryStore?.createBotDispatch({
            sourceBotId: liveBot.id,
            sourceThreadId: session.sourceThreadId,
            targetAgentId: execRes.handle.id,
            workspaceId: session.workspaceId,
            action: "create",
            notifyOnComplete: session.notifyOnComplete,
            promptPreview: session.prompt,
            taskId: session.taskId,
            ...(failoverActiveTurnId ? { turnId: failoverActiveTurnId } : {}),
            recipeId: session.recipeId ?? null,
            recipeVersion: session.recipeVersion ?? null,
            recipeDigest: session.recipeDigest ?? null,
            modelTier: finalDecision.tier ?? session.modelTier ?? null,
          });
          if (session.taskId && memoryStore) {
            try {
              memoryStore.addTaskLink({
                taskId: session.taskId,
                kind: "agent",
                targetId: execRes.handle.id,
                hostId,
                workspaceId: session.workspaceId,
                targetBotId: liveBot.id,
                relation: "executes",
                actorKind: "system",
                actorId: `bot:${liveBot.id}`,
              });
              if (newDispatch) {
                memoryStore.addTaskLink({
                  taskId: session.taskId,
                  kind: "dispatch",
                  targetId: newDispatch.dispatchId,
                  hostId,
                  workspaceId: session.workspaceId,
                  targetBotId: liveBot.id,
                  relation: "executes",
                  actorKind: "system",
                  actorId: `bot:${liveBot.id}`,
                });
              }
            } catch {
              // Best-effort task link propagation
            }
          }
          const detailPayload = {
            plannedProvider: attempt.plannedProvider,
            actualProvider: nextProvider,
            fromAgentId: attempt.watchedAgentId,
            toAgentId: execRes.handle.id,
            workspaceId: session.workspaceId,
            failoverHops: execRes.hop,
            reason: reasonTag,
          };
          appendTaskRoutingEvent(memoryStore, {
            taskId: session.taskId,
            botId: liveBot.id,
            summary: headline,
            detail: detailPayload,
          });
          recordDispatchAudit(usageLedger, liveBot, {
            category: "policy_guard",
            action: "bot.routing.fallback",
            riskLevel: "medium",
            workspaceId: session.workspaceId,
            agentId: execRes.handle.id,
            summary: headline,
            detail: redactSecrets(JSON.stringify(detailPayload)),
          });

          if (execRes.hop < MAX_DISPATCH_FAILOVER_HOPS) {
            this.armFirstByteWatch(
              session,
              {
                watchedAgentId: execRes.handle.id,
                currentProvider: nextProvider,
                plannedProvider: attempt.plannedProvider,
                triedProviders: execRes.triedProviders,
                hop: execRes.hop,
                timeoutSec: finalDecision.firstByteTimeoutSec ?? attempt.timeoutSec,
                dispatchId: newDispatch?.dispatchId ?? null,
              },
              paseo,
            );
          }
        } finally {
          routingFailover.endRelay(relayKey);
        }
      },
    });
  }

  private async ensureRemoteHostOnline(
    paseo: PaseoApi,
    serverId: string,
  ): Promise<{ ok: true } | { ok: false; error: DispatchToolOutcome }> {
    if (!paseo?.hosts?.list || !paseo?.hosts?.client) {
      return {
        ok: false,
        error: {
          text: `Refused: cross-host client API is unavailable on this daemon.`,
          isError: true,
          structuredContent: { ok: false, errorCode: "remote_host_offline", serverId },
        },
      };
    }
    try {
      const hostDir = await withSettlementTimeout(
        Promise.resolve().then(() => paseo.hosts.list!()),
        5_000,
      );
      if (!hostDir) {
        return {
          ok: false,
          error: {
            text: `Refused: timed out verifying online status of remote host '${serverId}'.`,
            isError: true,
            structuredContent: { ok: false, errorCode: "remote_host_offline", serverId },
          },
        };
      }
      const target = hostDir?.hosts?.find((h) => h?.serverId === serverId);
      if (!target || target.status !== "online") {
        return {
          ok: false,
          error: {
            text: `Refused: remote host '${serverId}' is offline or not connected.`,
            isError: true,
            structuredContent: { ok: false, errorCode: "remote_host_offline", serverId },
          },
        };
      }
      return { ok: true };
    } catch {
      return {
        ok: false,
        error: {
          text: `Refused: unable to verify online status of remote host '${serverId}'.`,
          isError: true,
          structuredContent: { ok: false, errorCode: "remote_host_offline", serverId },
        },
      };
    }
  }

  private async probeRemoteAuthz(params: {
    remoteClient: unknown;
    serverId: string;
    liveBot: BotDefinition;
    action: "create" | "send";
    workspaceId?: string;
    agentId?: string;
    originServerId: string;
    originMemberId: string;
    originTeamSlug?: string | null;
    originSharedGroupId?: number | null;
  }): Promise<
    | { ok: true; probe: TeamCollabDispatchRemoteAuthzProbeOutput }
    | { ok: false; error: DispatchToolOutcome }
  > {
    const invoker = getPluginRpcInvoker(params.remoteClient);
    if (!invoker) {
      recordDispatchAudit(this.deps.usageLedger, params.liveBot, {
        category: "policy_guard",
        action: "bot.dispatch_agent.remote_plugin_unavailable",
        riskLevel: "high",
        workspaceId: params.workspaceId ?? null,
        agentId: params.agentId ?? null,
        summary: `Blocked remote ${params.action} to '${params.serverId}': remote team-collab RPC unavailable`,
      });
      return {
        ok: false,
        error: {
          text: `Refused: remote host '${params.serverId}' does not expose team-collab authorization RPC.`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_plugin_unavailable",
            serverId: params.serverId,
          },
        },
      };
    }

    let rawProbe: unknown;
    try {
      rawProbe = await withSettlementTimeout(
        invoker("team-collab", REMOTE_DISPATCH_AUTHZ_PROBE_RPC, {
          action: params.action,
          ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
          ...(params.agentId ? { agentId: params.agentId } : {}),
          originServerId: params.originServerId,
          originMemberId: params.originMemberId,
          ...(params.originTeamSlug !== undefined ? { originTeamSlug: params.originTeamSlug } : {}),
          ...(params.originSharedGroupId !== undefined
            ? { originSharedGroupId: params.originSharedGroupId }
            : {}),
        }),
        10_000,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordDispatchAudit(this.deps.usageLedger, params.liveBot, {
        category: "policy_guard",
        action: "bot.dispatch_agent.remote_plugin_unavailable",
        riskLevel: "high",
        workspaceId: params.workspaceId ?? null,
        agentId: params.agentId ?? null,
        summary: `Blocked remote ${params.action} to '${params.serverId}': authz probe failed`,
        detail: redactSecrets(msg).slice(0, 400),
      });
      return {
        ok: false,
        error: {
          text: `Refused: remote authorization probe failed on '${params.serverId}' (${redactSecrets(msg)}).`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_plugin_unavailable",
            serverId: params.serverId,
          },
        },
      };
    }

    if (!rawProbe || typeof rawProbe !== "object") {
      return {
        ok: false,
        error: {
          text: `Refused: remote authorization probe timed out or returned empty response on '${params.serverId}'.`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_plugin_unavailable",
            serverId: params.serverId,
          },
        },
      };
    }
    const probe = rawProbe as TeamCollabDispatchRemoteAuthzProbeOutput;
    if (probe.isManagedBot) {
      recordDispatchAudit(this.deps.usageLedger, params.liveBot, {
        category: "policy_guard",
        action: "bot.dispatch_agent.remote_managed_bot_forbidden",
        riskLevel: "high",
        workspaceId: probe.workspaceId ?? params.workspaceId ?? null,
        agentId: params.agentId ?? null,
        summary: `Blocked remote ${params.action} to managed Team Bot target on '${params.serverId}'`,
      });
      return {
        ok: false,
        error: {
          text:
            probe.message ||
            "Refused: cannot dispatch to a remote managed Team Bot workspace or agent.",
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_managed_bot_forbidden",
            serverId: params.serverId,
          },
        },
      };
    }
    if (!probe.ok || !probe.authorized || !probe.authzSource) {
      const errorCode = probe.errorCode || "remote_authz_denied";
      recordDispatchAudit(this.deps.usageLedger, params.liveBot, {
        category: "policy_guard",
        action: "bot.dispatch_agent.remote_authz_denied",
        riskLevel: "high",
        workspaceId: probe.workspaceId ?? params.workspaceId ?? null,
        agentId: params.agentId ?? null,
        summary: `Blocked unauthorized remote ${params.action} to '${params.serverId}' (${errorCode})`,
        detail: JSON.stringify({
          originServerId: params.originServerId,
          targetServerId: params.serverId,
          originMemberId: params.originMemberId,
          errorCode,
        }),
      });
      return {
        ok: false,
        error: {
          text:
            probe.message ||
            `Refused: caller is not authorized on remote host '${params.serverId}'.`,
          isError: true,
          structuredContent: { ok: false, errorCode, serverId: params.serverId },
        },
      };
    }

    if (
      !isRemoteProjectAllowedByGuardrails(
        params.liveBot.guardrails,
        params.serverId,
        probe.projectCandidates ?? [],
      )
    ) {
      recordDispatchAudit(this.deps.usageLedger, params.liveBot, {
        category: "policy_guard",
        action: "bot.dispatch_agent.remote_project_denied",
        riskLevel: "high",
        workspaceId: probe.workspaceId ?? params.workspaceId ?? null,
        agentId: params.agentId ?? null,
        summary: `Blocked remote ${params.action} to '${params.serverId}': project not in allowedRemoteProjectKeys`,
        detail: JSON.stringify({
          originServerId: params.originServerId,
          targetServerId: params.serverId,
          projectCandidates: probe.projectCandidates ?? [],
        }),
      });
      return {
        ok: false,
        error: {
          text: `Refused: remote workspace on '${params.serverId}' is outside bot allowedRemoteProjectKeys.`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_project_not_allowed",
            serverId: params.serverId,
          },
        },
      };
    }

    return { ok: true, probe };
  }

  async executeRemoteSend(input: ExecuteRemoteDispatchSendInput): Promise<DispatchToolOutcome> {
    const liveBot = this.deps.getLiveBot();
    const { memoryStore, usageLedger, botTaskService } = this.deps;
    if (!input.agentId) {
      return { text: "agentId is required when action='send'.", isError: true };
    }
    const online = await this.ensureRemoteHostOnline(input.paseo, input.serverId);
    if (!online.ok) return online.error;

    type RemoteSendClient = {
      agents?: {
        ref?: (id: string) => {
          refresh?: () => Promise<unknown>;
          current?: () => Record<string, unknown> | null | undefined;
          send: (text: string, opts?: unknown) => Promise<unknown>;
        };
      };
      dispose?: () => Promise<void> | void;
    };
    let remoteClient: RemoteSendClient | null = null;

    try {
      const client = (await withSettlementTimeout(
        Promise.resolve().then(() => input.paseo.hosts.client(input.serverId)),
        5_000,
      )) as unknown as RemoteSendClient | null;
      if (!client) {
        return {
          text: `Refused: timed out connecting to remote host '${input.serverId}'.`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_host_offline",
            serverId: input.serverId,
          },
        };
      }
      remoteClient = client;
      const probeRes = await this.probeRemoteAuthz({
        remoteClient: client,
        serverId: input.serverId,
        liveBot,
        action: "send",
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        originServerId: input.originServerId,
        originMemberId: input.originMemberId,
        originTeamSlug: input.originTeamSlug,
        originSharedGroupId: input.originSharedGroupId,
      });
      if (!probeRes.ok) return probeRes.error;

      const ref = client?.agents?.ref?.(input.agentId);
      if (!ref || typeof ref.send !== "function") {
        return {
          text: `Refused: remote host '${input.serverId}' does not expose agent '${input.agentId}'.`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_agent_not_found",
            serverId: input.serverId,
          },
        };
      }
      const refreshed =
        typeof ref.refresh === "function"
          ? await withSettlementTimeout(
              Promise.resolve()
                .then(() => ref.refresh!())
                .catch(() => null),
              5_000,
            )
          : null;
      const unwrapped =
        refreshed && typeof refreshed === "object"
          ? ((refreshed as { agent?: unknown }).agent ?? refreshed)
          : (ref.current?.() ?? null);
      const ag =
        unwrapped && typeof unwrapped === "object" ? (unwrapped as Record<string, unknown>) : null;
      if (!ag) {
        return {
          text: `Refused: remote agent '${input.agentId}' was not found on '${input.serverId}'.`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_agent_not_found",
            serverId: input.serverId,
          },
        };
      }
      if (typeof ag.archivedAt === "string" && ag.archivedAt.trim()) {
        return {
          text: `Refused: remote agent '${input.agentId}' is archived on '${input.serverId}'.`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_agent_not_found",
            serverId: input.serverId,
          },
        };
      }
      if (
        isInternalBotAgentRecord(ag as Parameters<typeof isInternalBotAgentRecord>[0]) ||
        isManagedBotMetadata(ag.metadata)
      ) {
        return {
          text: "Refused: cannot dispatch into a remote managed Team Bot agent.",
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_managed_bot_forbidden",
            serverId: input.serverId,
          },
        };
      }

      const agLabels =
        ag.labels && typeof ag.labels === "object" ? (ag.labels as Record<string, unknown>) : null;
      const agMeta =
        ag.metadata && typeof ag.metadata === "object"
          ? (ag.metadata as Record<string, unknown>)
          : null;
      const isTargetAgentReadonly =
        agLabels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true" ||
        agMeta?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true";
      const isConfirmedMatch = input.confirmed === true && input.confirmServerId === input.serverId;

      const workspaceId =
        (typeof ag.workspaceId === "string" && ag.workspaceId.trim()) ||
        probeRes.probe.workspaceId ||
        null;

      // H2: Remote action="send" requires explicit confirmation unless target agent itself is marked readonly.
      if (!isConfirmedMatch && !isTargetAgentReadonly) {
        return {
          text: `Confirmation required: remote send dispatch to non-readonly agent '${input.agentId}' on '${input.serverId}' requires confirmed=true and confirmServerId='${input.serverId}'.`,
          structuredContent: {
            confirmationRequired: true,
            targetServerId: input.serverId,
            requiredConfirmServerId: input.serverId,
            action: "send",
            agentId: input.agentId,
            workspaceId,
            readonly: false,
          },
        };
      }

      const rawActiveTurn = ag.activeTurn as { turnId?: unknown; id?: unknown } | null | undefined;
      let preexistingTurnId: string | null = null;
      if (typeof rawActiveTurn?.turnId === "string" && rawActiveTurn.turnId.trim()) {
        preexistingTurnId = rawActiveTurn.turnId.trim();
      } else if (typeof rawActiveTurn?.id === "string" && rawActiveTurn.id.trim()) {
        preexistingTurnId = rawActiveTurn.id.trim();
      }

      const dispatch = memoryStore?.createBotDispatch({
        sourceBotId: liveBot.id,
        sourceThreadId: input.sourceThreadId ?? null,
        targetAgentId: input.agentId,
        workspaceId,
        targetServerId: input.serverId,
        originServerId: input.originServerId,
        action: "send",
        notifyOnComplete: input.notifyOnComplete,
        promptPreview: input.prompt,
        taskId: input.taskId ?? null,
        queuedBehindTurnId: preexistingTurnId,
      });

      const attributedPrompt = `[dispatched by bot:${liveBot.id}@${input.originServerId}] ${input.prompt}`;
      try {
        try {
          await ref.send(attributedPrompt, { activeTurnBehavior: "queue" } as never);
        } catch (err) {
          if (isUnsupportedActiveTurnBehaviorError(err)) {
            await ref.send(attributedPrompt);
          } else {
            throw err;
          }
        }
      } catch (err) {
        if (dispatch) {
          const failedAt = new Date().toISOString();
          const errMsg = err instanceof Error ? err.message : String(err);
          memoryStore?.updateBotDispatchStatus(dispatch.dispatchId, {
            status: "failed",
            resultSummary: redactSecrets(errMsg).slice(0, 2000),
            completedAt: failedAt,
            updatedAt: failedAt,
          });
        }
        return {
          text: `Failed to send prompt to remote agent '${input.agentId}' on '${input.serverId}': ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_dispatch_failed",
            serverId: input.serverId,
          },
        };
      }

      recordDispatchAudit(usageLedger, liveBot, {
        category: "workspace_lifecycle",
        action: "bot.dispatch_agent.remote_send",
        riskLevel: input.readonly === true && isTargetAgentReadonly ? "medium" : "high",
        workspaceId,
        agentId: input.agentId,
        summary: `Bot '${liveBot.id}' sent remote task to agent ${input.agentId} on '${input.serverId}'`,
        detail: JSON.stringify({
          originServerId: input.originServerId,
          targetServerId: input.serverId,
          originMemberId: input.originMemberId,
          workspaceId,
          agentId: input.agentId,
          authzSource: probeRes.probe.authzSource,
          confirmed: input.confirmed === true,
          confirmServerId: input.confirmServerId ?? null,
        }),
      });

      let taskRes: { taskId: string; autoCreated: boolean } | null = null;
      if (botTaskService && dispatch) {
        try {
          taskRes = await botTaskService.ensureTaskForDispatch({
            bot: liveBot,
            dispatchId: dispatch.dispatchId,
            promptPreview: input.prompt,
            requestedTitle: input.taskTitle ?? input.title ?? null,
            targetHostId: input.serverId,
            paseo: input.paseo as never,
          });
        } catch (taskErr) {
          console.warn(
            `[TeamCollab] ensureTaskForDispatch failed after remote send '${dispatch.dispatchId}':`,
            redactSecrets(taskErr instanceof Error ? taskErr.message : String(taskErr)),
          );
        }
      }

      if (dispatch) {
        this.deps.onRemoteDispatchCreated?.(dispatch.dispatchId);
      }

      return {
        text: `Queued prompt on remote agent '${input.agentId}' on '${input.serverId}'${taskRes ? ` (taskId=${taskRes.taskId})` : ""}.`,
        structuredContent: {
          action: "send",
          serverId: input.serverId,
          originServerId: input.originServerId,
          agentId: input.agentId,
          authzSource: probeRes.probe.authzSource,
          ...(dispatch
            ? { dispatchId: dispatch.dispatchId, notifyOnComplete: dispatch.notifyOnComplete }
            : {}),
          ...(taskRes ? { taskId: taskRes.taskId, taskAutoCreated: taskRes.autoCreated } : {}),
        },
      };
    } finally {
      const toDispose = remoteClient;
      if (toDispose && typeof toDispose.dispose === "function") {
        await Promise.resolve(toDispose.dispose()).catch(() => {});
      }
    }
  }

  async executeRemoteCreate(input: ExecuteRemoteDispatchCreateInput): Promise<DispatchToolOutcome> {
    const liveBot = this.deps.getLiveBot();
    const { memoryStore, usageLedger, botTaskService } = this.deps;
    if (!input.workspaceId) {
      return { text: "workspaceId is required when action='create'.", isError: true };
    }
    const online = await this.ensureRemoteHostOnline(input.paseo, input.serverId);
    if (!online.ok) return online.error;

    type RemoteCreateClient = {
      workspaces?: {
        ref?: (id: string) => WorkspaceAgentsCreateClient & {
          refresh?: () => Promise<unknown>;
          current?: () => Record<string, unknown> | null | undefined;
        };
      };
      providers?: PaseoApi["providers"];
      dispose?: () => Promise<void> | void;
    };
    let remoteClient: RemoteCreateClient | null = null;

    try {
      const client = (await withSettlementTimeout(
        Promise.resolve().then(() => input.paseo.hosts.client(input.serverId)),
        5_000,
      )) as unknown as RemoteCreateClient | null;
      if (!client) {
        return {
          text: `Refused: timed out connecting to remote host '${input.serverId}'.`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_host_offline",
            serverId: input.serverId,
          },
        };
      }
      remoteClient = client;
      const probeRes = await this.probeRemoteAuthz({
        remoteClient: client,
        serverId: input.serverId,
        liveBot,
        action: "create",
        workspaceId: input.workspaceId,
        originServerId: input.originServerId,
        originMemberId: input.originMemberId,
        originTeamSlug: input.originTeamSlug,
        originSharedGroupId: input.originSharedGroupId,
      });
      if (!probeRes.ok) return probeRes.error;

      const wsRef = client?.workspaces?.ref?.(input.workspaceId);
      if (!wsRef || typeof wsRef.agents?.create !== "function") {
        return {
          text: `Refused: remote workspace '${input.workspaceId}' is unavailable on '${input.serverId}'.`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_workspace_not_found",
            serverId: input.serverId,
          },
        };
      }
      const wsRefreshed =
        typeof wsRef.refresh === "function"
          ? await withSettlementTimeout(
              Promise.resolve()
                .then(() => wsRef.refresh!())
                .catch(() => null),
              5_000,
            )
          : null;
      const wsRaw =
        wsRefreshed && typeof wsRefreshed === "object"
          ? ((wsRefreshed as { workspace?: unknown }).workspace ?? wsRefreshed)
          : (wsRef.current?.() ?? null);
      if (wsRaw && typeof wsRaw === "object") {
        const wsObj = wsRaw as WorkspaceLikeSnapshot;
        if (
          isManagedBotMetadata(wsObj.metadata) ||
          isManagedBotDirectory(getWorkspaceDirPath(wsObj)) ||
          isInternalBotWorkspaceRecord(wsObj as Parameters<typeof isInternalBotWorkspaceRecord>[0])
        ) {
          return {
            text: "Refused: cannot operate on a remote managed Team Bot workspace.",
            isError: true,
            structuredContent: {
              ok: false,
              errorCode: "remote_managed_bot_forbidden",
              serverId: input.serverId,
            },
          };
        }
      }

      const providerSpec =
        (await withSettlementTimeout(
          resolveDefaultDispatchProvider(input.provider, liveBot, client as unknown as PaseoApi),
          5_000,
        )) ??
        input.provider?.trim() ??
        liveBot.provider?.trim() ??
        "claude";
      // Use an isolated per-request capabilities reader so remote capabilities never pollute local cache.
      const remoteModeCapsReader = createProviderModeCapabilitiesReader();
      const providerCaps = await withSettlementTimeout(
        remoteModeCapsReader.get(client as never, providerSpec),
        5_000,
      );
      const isReadonlyRemote =
        input.readonly === true ||
        input.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true";
      if (isReadonlyRemote) {
        const blocked = checkReadonlyProviderSupport({
          usageLedger,
          liveBot,
          hostSettings: this.deps.getHostModelRoutingSettings?.(),
          providerSpec,
          providerCaps,
          requestedModeId: input.modeId ?? null,
          workspaceId: input.workspaceId,
          scope: "remote",
          serverId: input.serverId,
        });
        if (blocked) return blocked;
      }
      const { readonlyCandidates, requestedIsReadonly, effectiveRequestedMode } =
        resolveReadonlyRequestedMode(input.modeId ?? null, providerCaps, isReadonlyRemote);
      const guardEval = evaluateUnattendedChildModeGuard({
        writePolicy: liveBot.guardrails.writePolicy,
        guardAction: liveBot.guardrails.unattendedChildModeGuard ?? "coerce",
        requestedModeId: effectiveRequestedMode,
        capabilities: providerCaps,
        allowInteractiveOverride: input.allowInteractiveMode === true,
        readonly: isReadonlyRemote,
      });
      if (guardEval.outcome === "block") {
        recordDispatchAudit(usageLedger, liveBot, {
          category: "policy_guard",
          action: "bot.child_mode_guard.blocked",
          riskLevel: "medium",
          workspaceId: input.workspaceId,
          summary: `Blocked interactive mode '${guardEval.requestedModeId ?? "default"}' for remote dispatch to '${input.serverId}' (${guardEval.reason})`,
        });
        return {
          text: `Blocked interactive mode '${guardEval.requestedModeId ?? "default"}' on remote unattended child agent (${guardEval.reason}).`,
          isError: true,
          structuredContent: {
            ok: false,
            errorCode: "remote_mode_blocked",
            serverId: input.serverId,
          },
        };
      }
      let appliedMode: string | undefined;
      if (isReadonlyRemote && (requestedIsReadonly || readonlyCandidates.length > 0)) {
        appliedMode = effectiveRequestedMode ?? readonlyCandidates[0];
      } else if (guardEval.outcome === "coerce" && guardEval.effectiveModeId) {
        appliedMode = guardEval.effectiveModeId;
      } else {
        appliedMode = effectiveRequestedMode || undefined;
      }

      const dispatchId = `dsp_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const remoteLabels: Record<string, string> = {
        ...input.labels,
        [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true",
      };
      if (isReadonlyRemote) {
        remoteLabels[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] = "true";
      } else {
        delete remoteLabels[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY];
      }
      const remoteModeGuardMeta = buildModeGuardMetaJson(guardEval, appliedMode, liveBot.id);
      const remoteMetadata: Record<string, string> = {
        [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: liveBot.id,
        "team-collab.origin-host-id": input.originServerId,
        "team-collab.dispatch-id": dispatchId,
        ...(isReadonlyRemote ? { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" } : {}),
        ...(input.taskId ? { [TEAM_COLLAB_TASK_ID_META_KEY]: input.taskId } : {}),
        ...(input.allowInteractiveMode === true
          ? { [TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]: "true" }
          : {}),
        ...(remoteModeGuardMeta ? { [TEAM_COLLAB_MODE_GUARD_META_KEY]: remoteModeGuardMeta } : {}),
      };
      const leafSystemPrompt = [
        input.systemPrompt?.trim(),
        "[Leaf Dispatch Guard]\nThis session is a leaf worker. Nested agent dispatch is strictly forbidden (including bot_dispatch_agent, create_agent, invoke_subagent, define_subagent, swarm, and run_workflow). Complete the assigned task directly in this session and return your result.",
      ]
        .filter(Boolean)
        .join("\n\n");
      const finalSystemPrompt = appendToolCallBudgetSystemPrompt(leafSystemPrompt, undefined, {
        readonly: isReadonlyRemote,
      });
      const attributedPrompt = `[dispatched by bot:${liveBot.id}@${input.originServerId}] ${input.prompt}`;

      const handle = await wsRef.agents.create({
        config: {
          provider: providerSpec,
          ...(appliedMode ? { modeId: appliedMode } : {}),
          ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
          ...(finalSystemPrompt ? { systemPrompt: finalSystemPrompt } : {}),
        },
        prompt: attributedPrompt,
        background: false,
        labels: remoteLabels,
        metadata: remoteMetadata,
        ...(input.title ? { title: input.title } : {}),
      });

      const createdTurnId = extractHandleActiveTurnId(handle);
      const dispatch = memoryStore?.createBotDispatch({
        dispatchId,
        sourceBotId: liveBot.id,
        sourceThreadId: input.sourceThreadId ?? null,
        targetAgentId: handle.id,
        workspaceId: input.workspaceId,
        targetServerId: input.serverId,
        originServerId: input.originServerId,
        action: "create",
        notifyOnComplete: input.notifyOnComplete,
        promptPreview: input.prompt,
        taskId: input.taskId ?? null,
        turnId: createdTurnId,
        recipeId: input.recipeId ?? null,
        recipeVersion: input.recipeVersion ?? null,
        recipeDigest: input.recipeDigest ?? null,
      });

      recordDispatchAudit(usageLedger, liveBot, {
        category: "workspace_lifecycle",
        action: "bot.dispatch_agent.remote_create",
        riskLevel: isReadonlyRemote ? "medium" : "high",
        workspaceId: input.workspaceId,
        agentId: handle.id,
        summary: `Bot '${liveBot.id}' created remote agent ${handle.id} in workspace '${input.workspaceId}' on '${input.serverId}'`,
        detail: JSON.stringify({
          originServerId: input.originServerId,
          targetServerId: input.serverId,
          originMemberId: input.originMemberId,
          workspaceId: input.workspaceId,
          agentId: handle.id,
          authzSource: probeRes.probe.authzSource,
          confirmed: input.confirmed === true,
          confirmServerId: input.confirmServerId ?? null,
        }),
      });

      let taskRes: { taskId: string; autoCreated: boolean } | null = null;
      if (botTaskService && dispatch) {
        try {
          taskRes = await botTaskService.ensureTaskForDispatch({
            bot: liveBot,
            dispatchId: dispatch.dispatchId,
            promptPreview: input.prompt,
            requestedTitle: input.taskTitle ?? input.title ?? null,
            targetHostId: input.serverId,
            paseo: input.paseo as never,
          });
        } catch (taskErr) {
          console.warn(
            `[TeamCollab] ensureTaskForDispatch failed after remote create '${dispatch.dispatchId}':`,
            redactSecrets(taskErr instanceof Error ? taskErr.message : String(taskErr)),
          );
        }
      }

      if (dispatch) {
        this.deps.onRemoteDispatchCreated?.(dispatch.dispatchId);
      }

      return {
        text: `Created remote agent '${handle.id}' in workspace '${input.workspaceId}' on '${input.serverId}'${taskRes ? ` (taskId=${taskRes.taskId})` : ""}.`,
        structuredContent: {
          action: "create",
          serverId: input.serverId,
          originServerId: input.originServerId,
          agentId: handle.id,
          workspaceId: input.workspaceId,
          authzSource: probeRes.probe.authzSource,
          ...(dispatch
            ? { dispatchId: dispatch.dispatchId, notifyOnComplete: dispatch.notifyOnComplete }
            : {}),
          ...(taskRes ? { taskId: taskRes.taskId, taskAutoCreated: taskRes.autoCreated } : {}),
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        text: `Failed to create remote agent on '${input.serverId}': ${redactSecrets(msg)}`,
        isError: true,
        structuredContent: {
          ok: false,
          errorCode: "remote_dispatch_failed",
          serverId: input.serverId,
        },
      };
    } finally {
      const toDispose = remoteClient;
      if (toDispose && typeof toDispose.dispose === "function") {
        await Promise.resolve(toDispose.dispose()).catch(() => {});
      }
    }
  }
}
