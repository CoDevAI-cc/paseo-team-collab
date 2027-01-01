import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import { resolveResultText } from "../shared/result-settlement.js";
import {
  extractAgentPauseSignals,
  extractDurablePreferenceCandidate,
  isInternalDecisionProxyAgentRecord,
  isInternalOptimizerAgentRecord,
  isManagedBotDirectory,
  isManagedBotMetadata,
  parseAgentRoutingMetadata,
  parseWorkspaceSoundOverrideMetadata,
  pickLatestReadonlyBaseline,
  resolveEffectiveAgentTitle,
  type BotDefinition,
  type TeamCollabSettings,
  type WorkspaceOwnerMetadata,
  type WorkspaceSoundOverride,
} from "../shared/contracts.js";
import { TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY } from "../shared/model-routing.js";
import { extractAgentHarnessSnapshot } from "../shared/flow-board-model.js";
import {
  classifyTurnStop,
  extractTurnArtifacts,
  redactSecrets,
  type TurnStopClassification,
} from "../shared/turn-classifier.js";

type ExtractedTurnArtifacts = ReturnType<typeof extractTurnArtifacts>;
import type { AttributionGuard } from "./attribution-guard.js";
import type { BotDelegationCoordinator } from "./bot-delegation.js";
import type { BotMemoryStore } from "./bot-memory.js";
import type { BotRuntime } from "./bot-runtime.js";
import type { BotScheduler } from "./bot-scheduler.js";
import type { BotStore } from "./bot-store.js";
import type { BotTaskService } from "./bot-task-service.js";
import {
  verifyReadonlyWorkingTree,
  type recordObservedTurnToolCalls as RecordObservedTurnToolCallsFn,
} from "./dispatch-guards.js";
import type { GitConfigurator } from "./git-configurator.js";
import type { ModelRouter } from "./model-router.js";
import type { NamingManager } from "./naming-manager.js";
import type { RoutingEscalationService } from "./routing-escalation.js";
import {
  classifyFailoverError,
  inspectTurnSideEffects,
  type ProviderCircuitBreaker,
  type RoutingFailoverManager,
} from "./routing-failover.js";
import type { SecretStore } from "./secret-store.js";
import type { SoundAlertHub } from "./sound-alert-hub.js";
import type { TriageMonitor } from "./triage-monitor.js";
import { isChildSubagentAgent, resolveManagedThreadContext } from "./turn-routing.js";
import type { UsageLedger } from "./usage-ledger.js";

export type AgentTurnAfterPayload = PluginHookPayload<"agent.turn.after">;
export type AgentTurnAfterContext = PluginHookContext;

export interface WorkspaceSnapshotForTurnAfter {
  id: string;
  name: string | null;
  title: string | null;
  projectName: string | null;
  labels: string[];
  workspaceDirectory: string | null;
  projectRootPath: string | null;
  branch: string | null;
  metadata: unknown;
}

export interface WorkspaceSoundMetaForTurnAfter {
  workspaceName: string | null;
  projectName: string | null;
  workspaceDir: string | null;
  branch: string | null;
  workspaceLabels: string[];
  owner: WorkspaceOwnerMetadata | null;
  workspaceOverride: WorkspaceSoundOverride | null;
}

export interface AgentTurnAfterDeps {
  resolveServicePaseo: (callerPaseo: PluginHookContext["paseo"]) => PluginHookContext["paseo"];
  capturePaseo: (paseo: PluginHookContext["paseo"] | null | undefined) => void;
  fetchTimelineForTurn: (
    handle: {
      timeline?: {
        refetch?: (opts: {
          direction: "tail";
          limit: number;
          wholeTurns: boolean;
        }) => Promise<unknown>;
      };
    },
    turnId: string | null | undefined,
  ) => Promise<unknown>;
  fetchWorkspaceSnapshot: (
    workspaceId: string,
    paseo: PluginHookContext["paseo"],
  ) => Promise<WorkspaceSnapshotForTurnAfter | null>;
  ensureHostIdentity: (
    paseo: PluginHookContext["paseo"],
  ) => Promise<{ hostId: string; hostLabel: string }>;
  getCachedHostId: () => string | null;
  getCachedSettings: () => TeamCollabSettings;
  getCachedSoundSettingsRevision: () => string | null;
  getWorkspaceSoundMeta: (workspaceId: string) => WorkspaceSoundMetaForTurnAfter | undefined;
  turnStartedAtMsByKey: Map<string, number>;
  markSnapshotBriefsDirty: () => void;
  invalidateSnapshotCache: () => void;
  recordObservedTurnToolCalls: (params: {
    agentId: string;
    turnId?: string | null;
    toolCallCount: number;
    maxToolCalls?: number | null;
    softMaxToolCalls?: number | null;
    maxTurns?: number | null;
    readonly?: boolean;
    presetId?: string | null;
    workspaceId?: string | null;
    usageLedger?: Pick<UsageLedger, "recordAuditEvent">;
  }) => ReturnType<typeof RecordObservedTurnToolCallsFn>;
  routingFailover: Pick<RoutingFailoverManager, "onTurnEnd">;
  botTaskService: Pick<BotTaskService, "hasLinkedTaskForAgent" | "handleLinkedAgentTurnAfter">;
  triageMonitor: Pick<
    TriageMonitor,
    | "markAgentLive"
    | "clearLiveIssueForAgent"
    | "consumeRecentUserInterrupt"
    | "evaluateAndNotifyBudgets"
    | "bumpRevision"
  >;
  attributionGuard: Pick<
    AttributionGuard,
    "resolveAgentEffectiveOwner" | "handleAgentTurnAfterReloadIfNeeded"
  >;
  botMemoryStore: Pick<
    BotMemoryStore,
    | "getThreadByAgentId"
    | "listThreads"
    | "recordThreadTurnCompletion"
    | "getThread"
    | "appendLearnedPreferenceIfNovel"
  > & {
    findDispatchIdForAgentTurn?: BotMemoryStore["findDispatchIdForAgentTurn"];
    bindUniqueUnboundCreateDispatchToTurn?: BotMemoryStore["bindUniqueUnboundCreateDispatchToTurn"];
    deliveryGate: Pick<BotMemoryStore["deliveryGate"], "claimEmittedPrEvent">;
  };
  botStore: Pick<BotStore, "getBot" | "upsertBot">;
  secretStore: Pick<SecretStore, "getEffectiveRoster">;
  usageLedger: Pick<UsageLedger, "registerRepoDirectory" | "recordTurnEnd" | "recordAuditEvent">;
  gitConfigurator: Pick<GitConfigurator, "inspectGitDirectory" | "listRemoteUrls">;
  modelRouter: Pick<ModelRouter, "getActiveRouting">;
  circuitBreaker: Pick<ProviderCircuitBreaker, "recordSuccess" | "recordFailure">;
  botRuntime: Pick<
    BotRuntime,
    | "rolloverThreadForProviderRelay"
    | "relayDispatchedChildAgent"
    | "maybeAutoNameThreadFromMessage"
    | "maybeAdoptHostThreadTitle"
    | "handleScheduledRunTurnAfter"
    | "handleDispatchedAgentTurnAfter"
  >;
  botDelegation: Pick<
    BotDelegationCoordinator,
    "handleBotTurnAfter" | "handleCallerTurnAfter" | "clearTurnMutatedTasks"
  > & {
    flushCallerTurnFooterCards?: BotDelegationCoordinator["flushCallerTurnFooterCards"];
  };
  botScheduler: Pick<BotScheduler, "evaluatePostTurnBudget" | "handlePluginEvent">;
  soundAlertHub: Pick<SoundAlertHub, "emitTurnStopAlert">;
  namingManager: Pick<NamingManager, "isInternalAgent" | "handleAgentTurnPrompt">;
  routingEscalation: Pick<RoutingEscalationService, "handleOuterTaskTurnOutcome">;
  now?: () => number;
}

export interface AgentTurnAfterTiming {
  turnDurationMs: number | null;
  explicitTurnDurationMs: number | null;
  explicitTurnStartMs: number | undefined;
  recordedStartMs: number | undefined;
}

interface AgentTurnAfterSnapshot {
  currentUsage: Parameters<UsageLedger["recordTurnEnd"]>[0]["currentUsage"];
  model: string | null;
  snapProvider: string | null;
  timelinePage: unknown;
  snapLabels: Readonly<Record<string, string>> | null;
  snapMetadata: Readonly<Record<string, unknown>> | null;
  snapTitle: string | null;
  snapSystemPrompt: string | null;
  attentionReason: string | null;
  pendingPermissions: number;
}

interface AgentTurnAfterOwnership {
  effectiveOwner: WorkspaceOwnerMetadata | null;
  effectiveWorkspaceId: string | null | undefined;
  effectiveCwd: string | null | undefined;
  branch: string | null;
  workspaceRemoteUrls: string[];
  isManagedBotAfter: boolean;
  managedThread: ReturnType<BotMemoryStore["getThreadByAgentId"]>;
  managedThreadId: string | null;
  managedBot: BotDefinition | null;
}

export function parseOptionalTurnTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
  }
  return undefined;
}

export function parseOptionalTurnDurationMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  return null;
}

export function resolveTurnTiming(params: {
  payload: AgentTurnAfterPayload;
  agentId: string;
  turnId: string | null | undefined;
  turnStartedAtMsByKey: Map<string, number>;
  nowMs: number;
}): AgentTurnAfterTiming {
  const rawTurnAfterPayload = params.payload as { startedAt?: unknown; durationMs?: unknown };
  const parsedStartedAtMs = parseOptionalTurnTimestampMs(rawTurnAfterPayload.startedAt);
  const payloadDurationMs = parseOptionalTurnDurationMs(rawTurnAfterPayload.durationMs);
  const exactStartKey = `${params.agentId}:${params.turnId ?? "__active__"}`;
  const activeStartKey = `${params.agentId}:__active__`;
  const recordedStartMs =
    params.turnStartedAtMsByKey.get(exactStartKey) ??
    params.turnStartedAtMsByKey.get(activeStartKey);
  params.turnStartedAtMsByKey.delete(exactStartKey);
  params.turnStartedAtMsByKey.delete(activeStartKey);

  let turnDurationMs: number | null = null;
  let explicitTurnDurationMs: number | null = null;
  if (payloadDurationMs !== null) {
    turnDurationMs = payloadDurationMs;
    explicitTurnDurationMs = payloadDurationMs;
  } else if (parsedStartedAtMs !== undefined) {
    turnDurationMs = Math.max(0, Math.round(params.nowMs - parsedStartedAtMs));
    explicitTurnDurationMs = turnDurationMs;
  } else if (recordedStartMs !== undefined) {
    turnDurationMs = Math.max(0, Math.round(params.nowMs - recordedStartMs));
  }

  return {
    turnDurationMs,
    explicitTurnDurationMs,
    explicitTurnStartMs: parsedStartedAtMs,
    recordedStartMs,
  };
}

async function inspectAgentSnapshotAndTimeline(
  agent: NonNullable<AgentTurnAfterPayload["agent"]>,
  turnId: string | null | undefined,
  contextPaseo: PluginHookContext["paseo"],
  fetchTimelineForTurn: AgentTurnAfterDeps["fetchTimelineForTurn"],
): Promise<AgentTurnAfterSnapshot> {
  const snapshot: AgentTurnAfterSnapshot = {
    currentUsage: undefined,
    model: null,
    snapProvider: null,
    timelinePage: null,
    snapLabels: null,
    snapMetadata: agent.metadata,
    snapTitle: agent.title,
    snapSystemPrompt: null,
    attentionReason: null,
    pendingPermissions: 0,
  };

  if (!contextPaseo?.agents?.ref) {
    return snapshot;
  }

  try {
    const handle = contextPaseo.agents.ref(agent.id);
    const [refreshed, fetchedTimeline] = await Promise.all([
      handle.refresh().catch(() => null),
      fetchTimelineForTurn(handle, turnId),
    ]);
    const snap = refreshed?.agent ?? handle.current?.() ?? null;
    snapshot.currentUsage = snap?.lastUsage ?? undefined;
    snapshot.model = snap?.model ?? snap?.runtimeInfo?.model ?? null;
    snapshot.snapProvider =
      typeof snap?.provider === "string" && snap.provider.trim().length > 0
        ? snap.provider.trim()
        : null;
    if (snap?.labels && Object.keys(snap.labels).length > 0) {
      snapshot.snapLabels = snap.labels;
    }
    if (snap?.metadata && Object.keys(snap.metadata).length > 0) {
      snapshot.snapMetadata = snap.metadata;
    }
    if (snap?.title) {
      snapshot.snapTitle = snap.title;
    }
    const rawSysPrompt = (snap as { config?: { systemPrompt?: unknown } } | null)?.config
      ?.systemPrompt;
    if (typeof rawSysPrompt === "string" && rawSysPrompt.trim().length > 0) {
      snapshot.snapSystemPrompt = rawSysPrompt.trim();
    }
    const pauseSignals = extractAgentPauseSignals(snap);
    snapshot.attentionReason = pauseSignals.attentionReason;
    snapshot.pendingPermissions = pauseSignals.pendingPermissions;
    snapshot.timelinePage = fetchedTimeline;
  } catch {
    // Ignore snapshot/timeline inspection errors
  }

  return snapshot;
}

async function resolveOwnershipAndGitContext(params: {
  agent: NonNullable<AgentTurnAfterPayload["agent"]>;
  snapshot: AgentTurnAfterSnapshot;
  isManagedBot: boolean;
  contextPaseo: PluginHookContext["paseo"];
  deps: AgentTurnAfterDeps;
}): Promise<AgentTurnAfterOwnership> {
  const { agent, snapshot, isManagedBot, contextPaseo, deps } = params;
  if (contextPaseo) {
    deps.capturePaseo(contextPaseo);
  }
  const { owner, workspaceId, cwd } = await deps.attributionGuard.resolveAgentEffectiveOwner(
    {
      id: agent.id,
      workspaceId: agent.workspaceId,
      cwd: agent.cwd,
      title: snapshot.snapTitle,
      parentAgentId: agent.parentAgentId,
      metadata: snapshot.snapMetadata,
      labels: snapshot.snapLabels,
    },
    contextPaseo,
  );

  const isManagedBotAfter = isManagedBot || isManagedBotMetadata(snapshot.snapMetadata);
  const managedThreadContext = isManagedBotAfter
    ? resolveManagedThreadContext({
        agentId: agent.id,
        metadata: snapshot.snapMetadata ?? agent.metadata,
        getThreadByAgentId: (id) => deps.botMemoryStore.getThreadByAgentId(id),
        getThread: (id) => deps.botMemoryStore.getThread(id),
        listThreadsForBot: (id) => deps.botMemoryStore.listThreads(id),
      })
    : { thread: null, threadId: null, botId: null };
  const managedBot = managedThreadContext.botId
    ? deps.botStore.getBot(managedThreadContext.botId)
    : null;

  let effectiveOwner = owner;
  let effectiveWorkspaceId = workspaceId ?? agent.workspaceId;
  if (managedBot) {
    effectiveWorkspaceId = `bot:${managedBot.id}`;
    if (managedBot.scope === "team") {
      effectiveOwner = {
        kind: "bot",
        id: `bot:${managedBot.id}`,
        name: managedBot.name,
        email: `${managedBot.id}@bot.local`,
        assignedAt: managedBot.createdAt,
      };
    } else {
      const roster = deps.secretStore.getEffectiveRoster(deps.getCachedSettings().members);
      const ownerMember = roster.find((m) => m.id === managedBot.ownerMemberId);
      effectiveOwner = {
        kind: "member",
        id: managedBot.ownerMemberId,
        name: ownerMember?.name ?? managedBot.ownerMemberId,
        email: ownerMember?.email?.trim() || `${managedBot.ownerMemberId}@team.local`,
        assignedAt: managedBot.createdAt,
      };
    }
  }

  const effectiveCwd = cwd || agent.cwd;
  let branch: string | null = null;
  let workspaceRemoteUrls: string[] = [];
  if (effectiveCwd && !isManagedBotAfter) {
    deps.usageLedger.registerRepoDirectory(effectiveCwd);
    const [gitInfo, remotes] = await Promise.all([
      deps.gitConfigurator.inspectGitDirectory(effectiveCwd),
      deps.gitConfigurator.listRemoteUrls(effectiveCwd).catch(() => []),
    ]);
    branch = gitInfo.currentBranch;
    workspaceRemoteUrls = remotes;
  }

  return {
    effectiveOwner,
    effectiveWorkspaceId,
    effectiveCwd,
    branch,
    workspaceRemoteUrls,
    isManagedBotAfter,
    managedThread: managedThreadContext.thread,
    managedThreadId: managedThreadContext.threadId,
    managedBot,
  };
}

async function evaluateCircuitBreakerAndRelay(params: {
  agent: NonNullable<AgentTurnAfterPayload["agent"]>;
  turnId: string | null | undefined;
  outcomeKind: "completed" | "failed" | "canceled";
  outcomeErrorMessage: string | null;
  classification: TurnStopClassification;
  artifacts: ExtractedTurnArtifacts;
  snapshot: AgentTurnAfterSnapshot;
  ownership: AgentTurnAfterOwnership;
  timelineMissing: boolean;
  userInterrupted: boolean;
  effectiveRoutingProvider: string | null;
  servicePaseo: PluginHookContext["paseo"];
  deps: AgentTurnAfterDeps;
}): Promise<boolean> {
  const {
    agent,
    turnId,
    outcomeKind,
    outcomeErrorMessage,
    classification,
    artifacts,
    snapshot,
    ownership,
    timelineMissing,
    userInterrupted,
    effectiveRoutingProvider,
    servicePaseo,
    deps,
  } = params;

  if (
    outcomeKind === "completed" &&
    classification.stopKind !== "quota" &&
    classification.stopKind !== "failed"
  ) {
    deps.circuitBreaker.recordSuccess(effectiveRoutingProvider);
    return false;
  }

  if (
    classification.stopKind !== "quota" &&
    !(outcomeKind === "failed" && classification.stopKind !== "canceled" && !userInterrupted)
  ) {
    return false;
  }

  const failoverErr = classifyFailoverError(outcomeErrorMessage, artifacts.assistantText);
  let failureKind: "quota" | "availability" | "timeout" | null = null;
  if (classification.stopKind === "quota") {
    failureKind = "quota";
  } else if (failoverErr.retryable && failoverErr.kind !== "non_retryable") {
    failureKind = failoverErr.kind;
  }
  if (!failureKind || !effectiveRoutingProvider) {
    return false;
  }

  deps.circuitBreaker.recordFailure(effectiveRoutingProvider, {
    kind: failureKind,
    errorMessage: outcomeErrorMessage || artifacts.assistantText,
    quotaResetAt: classification.quotaResetAt ?? failoverErr.quotaResetAt,
  });

  if (deps.getCachedSettings().modelRouting?.enabled === false) {
    return false;
  }

  const sideEffects = inspectTurnSideEffects(snapshot.timelinePage, turnId, artifacts, {
    turnMatched: artifacts.turnMatched,
    timelineMissing,
  });
  if (!sideEffects.safeToRetry) {
    console.info(
      `[TeamCollab] Skipped automatic failover for agent '${agent.id}' (${failureKind}): side effects guard blocked (${sideEffects.reason ?? "unsafe"}).`,
    );
    return false;
  }

  const afterLabelsRelay =
    snapshot.snapLabels ?? (agent as { labels?: Readonly<Record<string, string>> }).labels;
  const isChildRelay = isChildSubagentAgent(agent, afterLabelsRelay);
  if (ownership.managedBot && !isChildRelay) {
    const relayRes = await deps.botRuntime
      .rolloverThreadForProviderRelay({
        botId: ownership.managedBot.id,
        sourceThreadId: ownership.managedThreadId,
        sourceAgentId: agent.id,
        failedProvider: effectiveRoutingProvider,
        reason: `${failureKind}:${(outcomeErrorMessage || classification.stopKind).slice(0, 80)}`,
        interruptedPrompt: artifacts.promptExtractText ?? artifacts.promptPreview,
        rawTimeline: snapshot.timelinePage,
        sourceMetadata: snapshot.snapMetadata ?? agent.metadata,
        paseo: servicePaseo,
      })
      .catch((err) => {
        console.warn(`[TeamCollab] Thread relay failed for agent '${agent.id}':`, err);
        return { relayed: false as const };
      });
    return relayRes.relayed;
  }

  if (!ownership.isManagedBotAfter) {
    const relayRes = await deps.botRuntime
      .relayDispatchedChildAgent({
        agentId: agent.id,
        workspaceId: ownership.effectiveWorkspaceId ?? null,
        failedProvider: effectiveRoutingProvider,
        reason: `${failureKind}:${(outcomeErrorMessage || classification.stopKind).slice(0, 80)}`,
        interruptedPrompt: artifacts.promptExtractText ?? artifacts.promptPreview,
        rawTimeline: snapshot.timelinePage,
        metadata: snapshot.snapMetadata ?? agent.metadata,
        labels: afterLabelsRelay ?? null,
        title: snapshot.snapTitle,
        systemPrompt: snapshot.snapSystemPrompt,
        turnId: turnId ?? null,
        paseo: servicePaseo,
      })
      .catch((err) => {
        console.warn(`[TeamCollab] Dispatched child relay failed for agent '${agent.id}':`, err);
        return { relayed: false as const };
      });
    return relayRes.relayed;
  }

  return false;
}

async function settleManagedBotTurnAfter(params: {
  agent: NonNullable<AgentTurnAfterPayload["agent"]>;
  turnId: string | null | undefined;
  outcomeKind: "completed" | "failed" | "canceled";
  outcomeErrorMessage: string | null;
  classification: TurnStopClassification;
  artifacts: ExtractedTurnArtifacts;
  snapshot: AgentTurnAfterSnapshot;
  ownership: AgentTurnAfterOwnership;
  managedBot: BotDefinition;
  recordedStartMs: number | undefined;
  relayedAfterTurn: boolean;
  servicePaseo: PluginHookContext["paseo"];
  deps: AgentTurnAfterDeps;
}): Promise<void> {
  const {
    agent,
    turnId,
    outcomeKind,
    outcomeErrorMessage,
    classification,
    artifacts,
    snapshot,
    ownership,
    managedBot,
    recordedStartMs,
    relayedAfterTurn,
    servicePaseo,
    deps,
  } = params;

  const afterLabels =
    snapshot.snapLabels ?? (agent as { labels?: Readonly<Record<string, string>> }).labels;
  const isChildSubagent = isChildSubagentAgent(agent, afterLabels);
  if (!isChildSubagent) {
    const activeThreadId = ownership.managedThreadId;
    if (activeThreadId) {
      try {
        deps.botMemoryStore.recordThreadTurnCompletion(activeThreadId, {
          stopKind: classification.stopKind,
          asksUser: classification.asksUser,
        });
      } catch {
        // Ignore thread turn completion persistence errors
      }
      try {
        const activeThread = deps.botMemoryStore.getThread(activeThreadId);
        if (activeThread) {
          const named = await deps.botRuntime.maybeAutoNameThreadFromMessage({
            bot: managedBot,
            thread: activeThread,
            messageText: artifacts.promptExtractText ?? artifacts.promptPreview,
            paseo: servicePaseo,
          });
          deps.botRuntime.maybeAdoptHostThreadTitle({
            bot: managedBot,
            thread: named ?? activeThread,
            hostTitle: snapshot.snapTitle,
          });
        }
      } catch {
        // Ignore auto-naming / host title adoption errors
      }
    }
    const resolvedProvider =
      snapshot.snapProvider ??
      (typeof agent.provider === "string" && agent.provider.trim().length > 0
        ? agent.provider.trim()
        : null);
    try {
      const liveBot = deps.botStore.getBot(managedBot.id) ?? managedBot;
      if (!liveBot.provider && agent.id === liveBot.primaryAgentId && resolvedProvider) {
        deps.botStore.upsertBot({
          ...liveBot,
          provider: resolvedProvider,
          ...(snapshot.model ? { model: snapshot.model } : {}),
          updatedAt: new Date().toISOString(),
        });
      }
      if (
        liveBot.memoryPolicy.autoExtractMemory &&
        liveBot.memoryPolicy.mode !== "mcp" &&
        outcomeKind === "completed"
      ) {
        const candidate = extractDurablePreferenceCandidate(
          artifacts.promptExtractText ?? artifacts.promptPreview,
        );
        if (candidate) {
          deps.botMemoryStore.appendLearnedPreferenceIfNovel(liveBot.id, candidate);
        }
      }
    } catch {
      // Ignore provider sync / auto-extract failure
    }
    // When relayedAfterTurn === true, defer pending footer cards until the relay continuation
    // turn settles (or releaseAgentRuntimeState cleans them up if the agent closes).
    if (!relayedAfterTurn) {
      try {
        await deps.botDelegation.flushCallerTurnFooterCards?.(agent.id, servicePaseo, {
          timelinePage: snapshot.timelinePage,
          turnId: turnId ?? null,
        });
      } catch (err) {
        console.warn(
          `[TeamCollab] Failed to flush delegation footer cards for managed bot '${agent.id}':`,
          err,
        );
      }
      await deps.botDelegation.handleBotTurnAfter({
        botAgentId: agent.id,
        outcomeKind,
        stopKind: classification.stopKind,
        asksUser: classification.asksUser,
        resultText: resolveResultText(artifacts),
        errorMessage: outcomeErrorMessage,
        turnId: turnId ?? null,
        turnStartedAtMs: recordedStartMs ?? null,
        paseo: servicePaseo,
      });
      try {
        await deps.botRuntime.handleScheduledRunTurnAfter({
          botId: managedBot.id,
          botAgentId: agent.id,
          threadId: activeThreadId,
          outcomeKind,
          stopKind: classification.stopKind,
          asksUser: classification.asksUser,
          promptText: artifacts.promptExtractText ?? artifacts.promptPreview,
          resultSummary: resolveResultText(artifacts),
          errorMessage: outcomeErrorMessage,
        });
      } catch (error) {
        console.error("[TeamCollab] Failed to settle scheduled run after turn:", error);
      }
    }
  }
  void deps.botScheduler.evaluatePostTurnBudget(managedBot.id).catch(() => {});
}

function prependReadonlyViolationSummary(
  violationSummary: string | null | undefined,
  baseSummary: string | null | undefined,
): string | null | undefined {
  if (!violationSummary) {
    return baseSummary;
  }
  return baseSummary ? `${violationSummary}\n${baseSummary}` : violationSummary;
}

async function settleHumanOrDispatchedTurnAfter(params: {
  agent: NonNullable<AgentTurnAfterPayload["agent"]>;
  turnId: string | null | undefined;
  outcomeKind: "completed" | "failed" | "canceled";
  outcomeErrorMessage: string | null;
  classification: TurnStopClassification;
  artifacts: ExtractedTurnArtifacts;
  snapshot: AgentTurnAfterSnapshot;
  ownership: AgentTurnAfterOwnership;
  timing: AgentTurnAfterTiming;
  relayedAfterTurn: boolean;
  hardBreakerAbortReason?: string | null;
  readonlyViolationSummary?: string | null;
  contextPaseo: PluginHookContext["paseo"];
  servicePaseo: PluginHookContext["paseo"];
  deps: AgentTurnAfterDeps;
}): Promise<void> {
  const {
    agent,
    turnId,
    outcomeKind,
    outcomeErrorMessage,
    classification,
    artifacts,
    snapshot,
    ownership,
    timing,
    relayedAfterTurn,
    hardBreakerAbortReason,
    readonlyViolationSummary,
    contextPaseo,
    servicePaseo,
    deps,
  } = params;

  await deps.botDelegation.handleCallerTurnAfter(agent.id, servicePaseo);
  // When relayedAfterTurn === true, defer pending footer cards until the relay continuation
  // turn settles (or releaseAgentRuntimeState cleans them up if the agent closes).
  if (!relayedAfterTurn) {
    try {
      await deps.botDelegation.flushCallerTurnFooterCards?.(agent.id, servicePaseo, {
        timelinePage: snapshot.timelinePage,
        turnId: turnId ?? null,
      });
    } catch (err) {
      console.warn(
        `[TeamCollab] Failed to flush delegation footer cards for caller '${agent.id}':`,
        err,
      );
    }
  }

  // Async budget threshold evaluation (non-blocking)
  try {
    deps.triageMonitor.evaluateAndNotifyBudgets({
      ownerId: ownership.effectiveOwner?.id ?? null,
      ownerName: ownership.effectiveOwner?.name ?? null,
      workspaceId: ownership.effectiveWorkspaceId ?? null,
    });
  } catch {
    // Ignore budget alert evaluation failure
  }

  // Real-time sound alert emission (non-bot agents only; bots notify via BotNotifier)
  let resolvedWsSnap: WorkspaceSnapshotForTurnAfter | null = null;
  if (ownership.effectiveWorkspaceId) {
    resolvedWsSnap = await deps
      .fetchWorkspaceSnapshot(ownership.effectiveWorkspaceId, contextPaseo)
      .catch(() => null);
  }
  try {
    const host = await deps.ensureHostIdentity(contextPaseo);
    const wsSnap = resolvedWsSnap;
    const harness = extractAgentHarnessSnapshot(snapshot.snapMetadata);
    let wsSoundOverride: WorkspaceSoundOverride | null = null;
    if (wsSnap) {
      wsSoundOverride = parseWorkspaceSoundOverrideMetadata(wsSnap.metadata);
    } else if (ownership.effectiveWorkspaceId) {
      wsSoundOverride =
        deps.getWorkspaceSoundMeta(ownership.effectiveWorkspaceId)?.workspaceOverride ?? null;
    }
    deps.soundAlertHub.emitTurnStopAlert({
      agentId: agent.id,
      turnId,
      stopKind: classification.stopKind,
      prUrl: artifacts.prUrl,
      nudgeKind: classification.nudgeKind,
      durationMs: timing.turnDurationMs,
      hostId: host.hostId,
      hostLabel: host.hostLabel,
      workspaceId: ownership.effectiveWorkspaceId ?? null,
      workspaceName: wsSnap?.name ?? wsSnap?.title ?? null,
      projectName: wsSnap?.projectName ?? null,
      branch: ownership.branch ?? wsSnap?.branch ?? null,
      workspaceLabels: wsSnap?.labels ?? [],
      workspaceOverride: wsSoundOverride,
      hostSettingsRevision: deps.getCachedSoundSettingsRevision(),
      agentTitle: resolveEffectiveAgentTitle(snapshot.snapTitle, snapshot.snapMetadata),
      isSubagent: isChildSubagentAgent(agent, snapshot.snapLabels),
      isBackground: Boolean(agent.background),
      agentHarnessRole: harness?.role ?? null,
      owner: ownership.effectiveOwner,
    });
  } catch {
    // Ignore sound alert emission failure
  }

  deps.triageMonitor.bumpRevision();
  deps.markSnapshotBriefsDirty();

  const cachedMeta = ownership.effectiveWorkspaceId
    ? deps.getWorkspaceSoundMeta(ownership.effectiveWorkspaceId)
    : undefined;
  const eventProjectName = resolvedWsSnap?.projectName ?? cachedMeta?.projectName ?? null;
  const eventWorkspaceName =
    resolvedWsSnap?.name ??
    resolvedWsSnap?.title ??
    cachedMeta?.workspaceName ??
    snapshot.snapTitle;
  const eventWorkspaceDir =
    resolvedWsSnap?.workspaceDirectory ??
    resolvedWsSnap?.projectRootPath ??
    cachedMeta?.workspaceDir ??
    ownership.effectiveCwd ??
    null;

  if (outcomeKind === "failed" && !relayedAfterTurn) {
    void deps.botScheduler
      .handlePluginEvent(
        {
          kind: "turn.failed",
          hostId: deps.getCachedHostId() ?? "local",
          projectKey: eventProjectName ?? ownership.effectiveWorkspaceId ?? ownership.effectiveCwd,
          projectName: eventProjectName,
          workspaceId: ownership.effectiveWorkspaceId ?? null,
          workspaceName: eventWorkspaceName,
          workspaceDir: eventWorkspaceDir,
          agentId: agent.id,
          memberId: ownership.effectiveOwner?.id ?? null,
          summary: outcomeErrorMessage || `Agent ${agent.id} turn failed`,
          isBotOrigin: false,
        },
        servicePaseo,
      )
      .catch(() => {});
  } else if (artifacts.createdPrUrl && artifacts.createdPrKey) {
    let claimed = false;
    try {
      claimed = deps.botMemoryStore.deliveryGate.claimEmittedPrEvent({
        prKey: artifacts.createdPrKey,
        canonicalUrl: artifacts.createdPrUrl,
        workspaceId: ownership.effectiveWorkspaceId ?? null,
        agentId: agent.id,
        turnId: turnId ?? null,
      });
    } catch (error) {
      console.error("[TeamCollab] Failed to claim emitted PR event:", error);
      claimed = false;
    }
    if (claimed) {
      void deps.botScheduler
        .handlePluginEvent(
          {
            kind: "turn.pr_created",
            hostId: deps.getCachedHostId() ?? "local",
            projectKey:
              eventProjectName ?? ownership.effectiveWorkspaceId ?? ownership.effectiveCwd,
            projectName: eventProjectName,
            workspaceId: ownership.effectiveWorkspaceId ?? null,
            workspaceName: eventWorkspaceName,
            workspaceDir: eventWorkspaceDir,
            agentId: agent.id,
            memberId: ownership.effectiveOwner?.id ?? null,
            summary: `Created PR: ${artifacts.createdPrUrl}`,
            prUrl: artifacts.createdPrUrl,
            entityKey: artifacts.createdPrKey,
            isBotOrigin: false,
          },
          servicePaseo,
        )
        .catch(() => {});
    }
  }

  if (!relayedAfterTurn) {
    const baseResultSummary = hardBreakerAbortReason ?? resolveResultText(artifacts);
    const settledResultSummary = prependReadonlyViolationSummary(
      readonlyViolationSummary,
      baseResultSummary,
    );
    await deps.botRuntime.handleDispatchedAgentTurnAfter({
      agentId: agent.id,
      workspaceId: ownership.effectiveWorkspaceId ?? null,
      outcomeKind,
      stopKind: classification.stopKind,
      asksUser: classification.asksUser,
      asksUserSource: "heuristic",
      attentionReason: snapshot.attentionReason,
      pendingPermissions: snapshot.pendingPermissions,
      resultSummary: settledResultSummary,
      errorMessage: outcomeErrorMessage,
      prUrl: artifacts.prUrl,
      changedFiles: artifacts.changedFiles?.files ?? [],
      turnId: turnId ?? null,
      turnStartedAtMs: timing.recordedStartMs ?? null,
      paseo: servicePaseo,
    });
  }
  deps.invalidateSnapshotCache();
  deps.triageMonitor.bumpRevision();

  // If workspace owner changed while this turn was running, reload session now for the next turn
  await deps.attributionGuard.handleAgentTurnAfterReloadIfNeeded(agent.id, contextPaseo);

  // Trigger deferred naming for blank-created workspace/agent on first captured user prompt
  deps.namingManager.handleAgentTurnPrompt({
    agent: {
      id: agent.id,
      workspaceId: ownership.effectiveWorkspaceId ?? null,
      parentAgentId: agent.parentAgentId,
      cwd: ownership.effectiveCwd || agent.cwd,
      title: snapshot.snapTitle,
      background: Boolean(agent.background),
      metadata: (snapshot.snapMetadata ?? {}) as Record<string, unknown>,
    },
    prompt: artifacts.promptPreview,
    paseo: servicePaseo,
  });
}

async function settleLinkedTaskAndEscalation(params: {
  agent: NonNullable<AgentTurnAfterPayload["agent"]>;
  outcomeKind: "completed" | "failed" | "canceled";
  outcomeErrorMessage: string | null;
  classification: TurnStopClassification;
  artifacts: ExtractedTurnArtifacts;
  snapshot: AgentTurnAfterSnapshot;
  ownership: AgentTurnAfterOwnership;
  effectiveRoutingProvider: string | null;
  relayedAfterTurn: boolean;
  userInterrupted: boolean;
  hardBreakerAbortReason?: string | null;
  readonlyViolationSummary?: string | null;
  servicePaseo: PluginHookContext["paseo"];
  deps: AgentTurnAfterDeps;
}): Promise<void> {
  const {
    agent,
    outcomeKind,
    outcomeErrorMessage,
    classification,
    artifacts,
    snapshot,
    ownership,
    effectiveRoutingProvider,
    relayedAfterTurn,
    userInterrupted,
    hardBreakerAbortReason,
    readonlyViolationSummary,
    servicePaseo,
    deps,
  } = params;

  if (relayedAfterTurn) {
    return;
  }

  if (deps.botTaskService.hasLinkedTaskForAgent(agent.id)) {
    await deps.botTaskService.handleLinkedAgentTurnAfter({
      agentId: agent.id,
      workspaceId: ownership.effectiveWorkspaceId ?? null,
      cwd: ownership.effectiveCwd || agent.cwd || null,
      ...(ownership.workspaceRemoteUrls.length > 0
        ? { workspaceRemoteUrls: ownership.workspaceRemoteUrls }
        : {}),
      outcomeKind,
      prUrl: artifacts.prUrl,
      paseo: servicePaseo,
    });
  }

  try {
    const baseResultSummary = hardBreakerAbortReason ?? resolveResultText(artifacts);
    const settledResultSummary = prependReadonlyViolationSummary(
      readonlyViolationSummary,
      baseResultSummary,
    );
    await deps.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: agent.id,
      workspaceId: ownership.effectiveWorkspaceId ?? null,
      cwd: ownership.effectiveCwd || agent.cwd || null,
      outcomeKind,
      stopKind: classification.stopKind,
      errorMessage: outcomeErrorMessage,
      resultSummary: settledResultSummary,
      metadata: snapshot.snapMetadata ?? agent.metadata,
      provider: effectiveRoutingProvider,
      relayedAfterTurn,
      userInterrupted,
      paseo: servicePaseo,
    });
  } catch (escErr) {
    console.warn(
      `[TeamCollab] Routing escalation outer turn check failed for '${agent.id}':`,
      escErr,
    );
  }
}

async function abortAgentForHardBreaker(
  agentId: string,
  servicePaseo: PluginHookContext["paseo"],
  contextPaseo: PluginHookContext["paseo"],
): Promise<boolean> {
  const ref =
    (
      servicePaseo as { agents?: { ref?: (id: string) => unknown } } | null | undefined
    )?.agents?.ref?.(agentId) ??
    (
      contextPaseo as { agents?: { ref?: (id: string) => unknown } } | null | undefined
    )?.agents?.ref?.(agentId) ??
    null;
  const ctrl = ref as {
    stop?: () => Promise<unknown>;
    cancel?: () => Promise<unknown>;
    archive?: () => Promise<unknown>;
  } | null;
  let attempted = false;
  if (typeof ctrl?.stop === "function") {
    attempted = true;
    try {
      await ctrl.stop();
      return true;
    } catch (err) {
      console.error(`[TeamCollab] Hard breaker stop() failed for agent '${agentId}':`, err);
    }
  }
  if (typeof ctrl?.cancel === "function") {
    attempted = true;
    try {
      await ctrl.cancel();
      return true;
    } catch (err) {
      console.error(`[TeamCollab] Hard breaker cancel() failed for agent '${agentId}':`, err);
    }
  }
  if (typeof ctrl?.archive === "function") {
    attempted = true;
    try {
      await ctrl.archive();
      return true;
    } catch (err) {
      console.error(`[TeamCollab] Hard breaker archive() failed for agent '${agentId}':`, err);
    }
  }
  if (!attempted) {
    console.error(
      `[TeamCollab] Hard breaker could not abort agent '${agentId}': host agents API exposes no stop/cancel/archive method.`,
    );
  } else {
    console.error(
      `[TeamCollab] Hard breaker failed all abort methods (stop/cancel/archive) for agent '${agentId}'.`,
    );
  }
  return false;
}

export async function handleAgentTurnAfter(
  payload: AgentTurnAfterPayload,
  context: AgentTurnAfterContext,
  deps: AgentTurnAfterDeps,
): Promise<void> {
  const servicePaseo = deps.resolveServicePaseo(context?.paseo) ?? context.paseo;
  const { agent, turnId, outcome } = payload;
  if (!agent) return;
  if (
    isInternalOptimizerAgentRecord(agent) ||
    isInternalDecisionProxyAgentRecord(agent) ||
    deps.namingManager.isInternalAgent(agent)
  ) {
    return;
  }

  deps.routingFailover.onTurnEnd(agent.id);
  const isManagedBot = isManagedBotMetadata(agent.metadata) || isManagedBotDirectory(agent.cwd);
  if (!isManagedBot && agent.background) {
    if (deps.botTaskService.hasLinkedTaskForAgent(agent.id)) {
      await deps.botTaskService.handleLinkedAgentTurnAfter({
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        outcomeKind: outcome?.kind ?? "completed",
        paseo: servicePaseo,
      });
    }
    return;
  }

  try {
    const timing = resolveTurnTiming({
      payload,
      agentId: agent.id,
      turnId,
      turnStartedAtMsByKey: deps.turnStartedAtMsByKey,
      nowMs: deps.now ? deps.now() : Date.now(),
    });

    if (!isManagedBot) {
      deps.triageMonitor.markAgentLive(agent.id);
      deps.triageMonitor.clearLiveIssueForAgent(agent.id);
    }
    const userInterrupted = isManagedBot
      ? false
      : deps.triageMonitor.consumeRecentUserInterrupt(agent.id);

    const snapshot = await inspectAgentSnapshotAndTimeline(
      agent,
      turnId,
      context.paseo,
      deps.fetchTimelineForTurn,
    );

    const ownership = await resolveOwnershipAndGitContext({
      agent,
      snapshot,
      isManagedBot,
      contextPaseo: context.paseo,
      deps,
    });

    const artifacts = extractTurnArtifacts(
      snapshot.timelinePage,
      turnId,
      ownership.effectiveCwd,
      ownership.workspaceRemoteUrls.length > 0
        ? { workspaceRemoteUrls: ownership.workspaceRemoteUrls }
        : undefined,
    );
    const effectiveTurnRoutingMeta =
      parseAgentRoutingMetadata(snapshot.snapMetadata) ??
      parseAgentRoutingMetadata(agent.metadata) ??
      deps.modelRouter.getActiveRouting(agent.id);
    let hardBreakerAbortReason: string | null = null;
    const registryRouting = deps.modelRouter.getActiveRouting(agent.id);
    const metaReadonly = effectiveTurnRoutingMeta?.readonly;
    const registryReadonly = registryRouting?.readonly;
    const labelReadonly =
      snapshot.snapLabels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true" ||
      (agent as { labels?: Readonly<Record<string, string>> }).labels?.[
        TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY
      ] === "true";
    let effectiveReadonly: boolean | undefined;
    if (metaReadonly === true || registryReadonly === true || labelReadonly) {
      effectiveReadonly = true;
    } else if (metaReadonly === false || registryReadonly === false) {
      effectiveReadonly = false;
    }
    let readonlyViolationSummary: string | null = null;
    const readonlyBaseline = pickLatestReadonlyBaseline(
      effectiveTurnRoutingMeta?.readonlyBaseline,
      registryRouting?.readonlyBaseline,
    );
    if (effectiveReadonly === true && readonlyBaseline) {
      const readonlyCheck = await verifyReadonlyWorkingTree({
        agentId: agent.id,
        workspaceId: ownership.effectiveWorkspaceId ?? null,
        cwd: ownership.effectiveCwd || agent.cwd || null,
        baseline: readonlyBaseline,
        source: "turn_after",
        usageLedger: deps.usageLedger,
      });
      if (readonlyCheck.violated && readonlyCheck.summaryLine) {
        readonlyViolationSummary = readonlyCheck.summaryLine;
      }
    }
    if (
      effectiveTurnRoutingMeta?.maxToolCalls !== undefined ||
      effectiveTurnRoutingMeta?.maxTurns !== undefined
    ) {
      const budgetResult = deps.recordObservedTurnToolCalls({
        agentId: agent.id,
        turnId,
        toolCallCount: artifacts.toolCallCount,
        maxToolCalls: effectiveTurnRoutingMeta.maxToolCalls,
        softMaxToolCalls: effectiveTurnRoutingMeta.softMaxToolCalls,
        maxTurns: effectiveTurnRoutingMeta.maxTurns,
        readonly: effectiveReadonly,
        presetId: effectiveTurnRoutingMeta.presetId ?? null,
        workspaceId: ownership.effectiveWorkspaceId ?? null,
        usageLedger: deps.usageLedger,
      });
      if (budgetResult.shouldAbort) {
        const baseAbortReason = redactSecrets(
          budgetResult.abortReason ??
            "Hard breaker triggered. Review incomplete — NO_APPROVE / budget exceeded.",
        );
        const aborted = await abortAgentForHardBreaker(agent.id, servicePaseo, context.paseo);
        hardBreakerAbortReason = aborted
          ? baseAbortReason
          : `${baseAbortReason} (abort_unavailable)`;
      }
    }
    const timelineMissing = Boolean(turnId?.trim() && !artifacts.turnMatched);
    if (timelineMissing) {
      console.warn(
        `[TeamCollab] Timeline turn '${turnId}' not found for agent '${agent.id}' after tail window expansion; skipping silent fallback.`,
      );
    }
    const rawOutcomeKind = outcome?.kind ?? "completed";
    const outcomeKind = hardBreakerAbortReason ? "canceled" : rawOutcomeKind;
    const outcomeErrorMessage =
      hardBreakerAbortReason ??
      (outcome && outcome.kind === "failed"
        ? (outcome.error?.message ?? null)
        : artifacts.errorMessage);
    const rawClassification = classifyTurnStop({
      outcomeKind,
      errorMessage: outcomeErrorMessage,
      assistantText: artifacts.assistantText,
      toolCallCount: artifacts.toolCallCount,
      hasAssistantMessage: artifacts.hasAssistantMessage,
      timelineMissing,
      userInterrupted,
    });
    const classification: TurnStopClassification = hardBreakerAbortReason
      ? { ...rawClassification, stopKind: "canceled", asksUser: false }
      : rawClassification;

    const effectiveRoutingProvider =
      parseAgentRoutingMetadata(snapshot.snapMetadata ?? agent.metadata)?.actualProvider ??
      deps.modelRouter.getActiveRouting(agent.id)?.actualProvider ??
      snapshot.snapProvider ??
      (typeof agent.provider === "string" && agent.provider.trim().length > 0
        ? agent.provider.trim()
        : null);

    // Do not open provider circuit breaker or relay to another model on budget hard-breaker abort.
    const relayedAfterTurn = hardBreakerAbortReason
      ? false
      : await evaluateCircuitBreakerAndRelay({
          agent,
          turnId,
          outcomeKind,
          outcomeErrorMessage,
          classification,
          artifacts,
          snapshot,
          ownership,
          timelineMissing,
          userInterrupted,
          effectiveRoutingProvider,
          servicePaseo,
          deps,
        });

    let linkedDispatchId: string | null = null;
    if (!ownership.isManagedBotAfter && turnId) {
      if (deps.botMemoryStore.findDispatchIdForAgentTurn) {
        try {
          linkedDispatchId = deps.botMemoryStore.findDispatchIdForAgentTurn(agent.id, turnId);
        } catch (err) {
          console.warn("[TeamCollab] Failed to look up dispatchId for turn_events:", err);
        }
      }
      if (!linkedDispatchId && deps.botMemoryStore.bindUniqueUnboundCreateDispatchToTurn) {
        try {
          linkedDispatchId = deps.botMemoryStore.bindUniqueUnboundCreateDispatchToTurn(
            agent.id,
            turnId,
          );
        } catch (err) {
          console.warn(
            "[TeamCollab] Failed to bind unique unbound create dispatchId for turn_events:",
            err,
          );
        }
      }
    }

    try {
      deps.usageLedger.recordTurnEnd({
        agentId: agent.id,
        turnId,
        ...(linkedDispatchId ? { dispatchId: linkedDispatchId } : {}),
        ...(timing.explicitTurnStartMs !== undefined
          ? { startedAtMs: timing.explicitTurnStartMs }
          : {}),
        ...(timing.explicitTurnDurationMs !== null
          ? { durationMs: timing.explicitTurnDurationMs }
          : {}),
        owner: ownership.effectiveOwner,
        workspaceId: ownership.effectiveWorkspaceId,
        branch: ownership.branch,
        provider: agent.provider,
        model: snapshot.model,
        currentUsage: snapshot.currentUsage,
        outcome: outcomeKind,
        promptPreview: artifacts.promptPreview,
        resultSummary: prependReadonlyViolationSummary(
          readonlyViolationSummary,
          artifacts.resultSummary,
        ),
        changedFiles: artifacts.changedFiles,
        toolCallCount: artifacts.toolCallCount,
        prUrl: artifacts.prUrl,
        stopKind: classification.stopKind,
        asksUser: classification.asksUser,
        nudgeKind: classification.nudgeKind,
        nudgeQuote: classification.nudgeQuote,
        quotaResetAt: classification.quotaResetAt,
      });
    } catch (error) {
      console.error("[TeamCollab] Failed to record turn usage:", error);
    }

    if (ownership.managedBot) {
      await settleManagedBotTurnAfter({
        agent,
        turnId,
        outcomeKind,
        outcomeErrorMessage,
        classification,
        artifacts,
        snapshot,
        ownership,
        managedBot: ownership.managedBot,
        recordedStartMs: timing.recordedStartMs,
        relayedAfterTurn,
        servicePaseo,
        deps,
      });
    }

    if (!ownership.isManagedBotAfter) {
      await settleHumanOrDispatchedTurnAfter({
        agent,
        turnId,
        outcomeKind,
        outcomeErrorMessage,
        classification,
        artifacts,
        snapshot,
        ownership,
        timing,
        relayedAfterTurn,
        hardBreakerAbortReason,
        readonlyViolationSummary,
        contextPaseo: context.paseo,
        servicePaseo,
        deps,
      });
    }

    await settleLinkedTaskAndEscalation({
      agent,
      outcomeKind,
      outcomeErrorMessage,
      classification,
      artifacts,
      snapshot,
      ownership,
      effectiveRoutingProvider,
      relayedAfterTurn,
      userInterrupted,
      hardBreakerAbortReason,
      readonlyViolationSummary,
      servicePaseo,
      deps,
    });
  } finally {
    if (isManagedBot) {
      deps.botDelegation.clearTurnMutatedTasks(agent.id);
    }
  }
}

export function createAgentTurnAfterHandler(
  deps: AgentTurnAfterDeps,
): (payload: AgentTurnAfterPayload, context: AgentTurnAfterContext) => Promise<void> {
  return (payload, context) => handleAgentTurnAfter(payload, context, deps);
}
