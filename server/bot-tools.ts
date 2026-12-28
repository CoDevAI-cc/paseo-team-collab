import crypto from "node:crypto";
import path from "node:path";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginHookContext,
} from "@getpaseo/plugin/server";
import { z } from "zod";

type PaseoApi = PluginHookContext["paseo"];
import {
  createProviderModeCapabilitiesReader,
  extractProviderSnapshotEntries,
} from "../shared/bot-model-picker.js";
import {
  AuditCategorySchema,
  AuditRiskLevelSchema,
  BotEvolutionStatusSchema,
  BotEvolutionTargetSchema,
  BotHubBindingSchema,
  BotIdSchema,
  BotKnowledgeScopeSchema,
  BotScheduleSchema,
  BotTaskIdSchema,
  TeamSlugSchema,
  type BotKnowledgeScope,
  computeScheduleNextRunAt,
  evaluateUnattendedChildModeGuard,
  formatRoutingDecisionSummary,
  formatRoutingRelayHeadline,
  getDefaultAgentsMarkdown,
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  isManagedBotDirectory,
  isManagedBotMetadata,
  isProjectAllowedByGuardrails,
  isValidIanaTimeZone,
  isValidSimpleCronExpr,
  normalizeBotKnowledgeScope,
  parseManagedBotMetadata,
  parseWorkspaceOwnerMetadata,
  resolveDefaultFirstByteTimeoutSec,
  resolveEffectiveTimeZone,
  resolveEvolutionProposalRelPath,
  ReviewModeSchema,
  RoutingCapabilityRequirementSchema,
  RoutingEscalationModeSchema,
  RoutingRiskLevelSchema,
  RoutingTierSchema,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_MODE_GUARD_META_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  type AgentRoutingMetadata,
  type BotDefinition,
  type BotKnowledgeScopeInput,
  type BotSchedule,
  type HostModelRoutingSettings,
  type ModelUsageDetail,
  type TeamCollabHandoffCreateOutput,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import type { AttributionGuard } from "./attribution-guard.js";
import {
  computeEvolutionConflictState,
  readEvolutionTargetDiskState,
} from "./bot-evolution-targets.js";
import type { BotDispatchRecord, BotMemoryStore } from "./bot-memory.js";
import type { BotNotifier } from "./bot-notifier.js";
import type { SwitchAgentModelTierInput, SwitchAgentModelTierResult } from "./bot-runtime.js";
import type { RoutingEscalationService } from "./routing-escalation.js";
import {
  buildMemberKnowledgeEvolutionTargetPath,
  formatKnowledgeDocLine,
  listAccessibleKnowledgeForBot,
  resolveBotKnowledgeAccess,
} from "./bot-knowledge-access.js";
import {
  normalizeKnowledgeRelPath,
  normalizeSkillReferenceRelPath,
  type BotStore,
} from "./bot-store.js";
import type { BotTaskService } from "./bot-task-service.js";
import {
  appendToolCallBudgetSystemPrompt,
  clearDispatchToolCallBudget,
  isCallerMarkedDispatchLeaf,
} from "./dispatch-guards.js";
import { ModelRouter } from "./model-router.js";
import {
  buildChildRelayKey,
  classifyFailoverError,
  type ProviderCircuitBreaker,
  type RoutingFailoverManager,
} from "./routing-failover.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import {
  addWorkspaceHandoffAnnotation as runSharedWorkspaceHandoffAnnotation,
  executeWorkspaceHandoff as runSharedWorkspaceHandoff,
  type AddWorkspaceHandoffAnnotationInput,
  type AddWorkspaceHandoffAnnotationOutput,
  type ExecuteWorkspaceHandoffInput,
} from "./handoff-executor.js";
import { doesHubMatchBinding, syncBaselineForBot } from "./hub-baseline-client.js";
import { applyBlueprintForBot, previewBlueprintForBot } from "./hub-blueprint-sync.js";
import { loadHubCredentials, toHubIdentitySummary } from "./hub-credentials.js";
import { promoteSkillForBot } from "./hub-skill-promoter.js";
import { createBotProgressReportTool } from "./progress-report.js";
import type { TriageMonitor } from "./triage-monitor.js";
import { formatLocalDate, type UsageLedger } from "./usage-ledger.js";

function isUnsupportedModeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /\bmode(?:id)?\b[^.\n]*(?:unsupported|unknown|invalid|unrecognized|not\s+supported)/i.test(
      msg,
    ) || /(?:unsupported|unknown|invalid|unrecognized)\b[^.\n]*\bmode(?:id)?\b/i.test(msg)
  );
}

export interface BotBuiltinToolsOptions {
  bot: BotDefinition;
  hostId: string;
  botStore?: BotStore;
  memoryStore?: BotMemoryStore;
  botTaskService?: BotTaskService;
  usageLedger?: UsageLedger;
  triageMonitor?: TriageMonitor;
  attributionGuard?: AttributionGuard;
  botNotifier?: BotNotifier;
  getRosterMembers?: () => readonly TeamMemberProfile[];
  getPolicies?: () => { enforceWorktreeOnCreate: boolean };
  onWorkspaceAssigned?: (workspaceId: string, paseo: PaseoApi | null | undefined) => void;
  sourceThreadId?: string | null;
  sourceAgentId?: string | null;
  sourceTaskId?: string | null;
  triggeredByMemberId?: string | null;
  executeWorkspaceHandoff?: (
    input: ExecuteWorkspaceHandoffInput,
    paseo: PaseoApi,
  ) => Promise<TeamCollabHandoffCreateOutput>;
  addWorkspaceHandoffAnnotation?: (
    input: AddWorkspaceHandoffAnnotationInput,
    paseo: PaseoApi,
  ) => Promise<AddWorkspaceHandoffAnnotationOutput>;
  disabledTools?: ReadonlySet<string>;
  modelRouter?: ModelRouter;
  routingFailover?: RoutingFailoverManager;
  routingEscalation?: RoutingEscalationService;
  switchAgentModelTier?: (
    input: Omit<SwitchAgentModelTierInput, "botId" | "paseo">,
    paseo: PaseoApi | null | undefined,
  ) => Promise<SwitchAgentModelTierResult>;
  getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
}

export function resolveLocalDateWindow(
  days: number,
  nowMs = Date.now(),
): { fromDate: string; toDate: string } {
  // UsageLedger buckets turns and audit events by local `date`; derive the window the same way
  // so today's partial-day entries are included and day boundaries stay aligned across tools.
  const safeDays = Number.isFinite(days) ? Math.max(1, Math.trunc(days)) : 1;
  const startDate = new Date(nowMs);
  startDate.setDate(startDate.getDate() - (safeDays - 1));
  return {
    fromDate: formatLocalDate(startDate),
    toDate: formatLocalDate(nowMs),
  };
}

function getWorkspaceDirPath(ws: {
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  cwd?: string | null;
}): string | null {
  return ws.workspaceDirectory ?? ws.projectRootPath ?? ws.cwd ?? null;
}

function getWorkspaceProjectCandidates(ws: {
  id?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  projectDisplayName?: string | null;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  cwd?: string | null;
}): Array<string | null | undefined> {
  const dir = getWorkspaceDirPath(ws);
  const dirBase = dir ? path.basename(dir) : null;
  return [ws.id, ws.projectId, ws.projectName, ws.projectDisplayName, dir, dirBase];
}

function getConfirmGateError(
  bot: BotDefinition,
  confirmed: boolean,
  botStore?: BotStore,
): { text: string; structuredContent: { confirmationRequired: true } } | null {
  const writePolicy =
    botStore?.getBot(bot.id)?.guardrails.writePolicy ?? bot.guardrails.writePolicy;
  if (writePolicy === "confirm" && !confirmed) {
    return {
      text: "Confirmation required: bot writePolicy is 'confirm'. Ask a teammate to confirm before re-calling with confirmed=true.",
      structuredContent: { confirmationRequired: true },
    };
  }
  return null;
}

function recordBotAudit(
  usageLedger: UsageLedger | undefined,
  bot: BotDefinition,
  params: {
    category: "workspace_lifecycle" | "handoff" | "policy_change" | "policy_guard";
    action: string;
    riskLevel: "info" | "medium" | "high";
    summary: string;
    workspaceId?: string | null;
    agentId?: string | null;
    targetOwnerId?: string | null;
    targetOwnerName?: string | null;
    detail?: string | null;
  },
): void {
  try {
    usageLedger?.recordAuditEvent({
      category: params.category,
      action: params.action,
      riskLevel: params.riskLevel,
      actorSource: "system",
      actorId: `bot:${bot.id}`,
      actorName: bot.name,
      targetOwnerId: params.targetOwnerId ?? null,
      targetOwnerName: params.targetOwnerName ?? null,
      workspaceId: params.workspaceId ?? null,
      agentId: params.agentId ?? null,
      summary: params.summary,
      detail: params.detail ?? null,
    });
  } catch {
    // Ignore audit persistence failure
  }
}

interface WorkspaceLikeSnapshot {
  id?: string;
  projectId?: string;
  projectName?: string;
  workspaceDirectory?: string;
  projectRootPath?: string;
  name?: string;
  branch?: string;
  metadata?: unknown;
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function resolveAllowedWorkspace(
  paseo: PaseoApi | null | undefined,
  bot: BotDefinition,
  workspaceId: string,
) {
  if (!paseo?.workspaces?.ref) {
    return {
      ok: false as const,
      error: { text: "Workspaces API is unavailable on this host.", isError: true },
    };
  }
  const wsRef = paseo.workspaces.ref(workspaceId);
  const wsSnap = (await wsRef.refresh().catch(() => null)) ?? wsRef.current?.() ?? null;
  if (!wsSnap) {
    return {
      ok: false as const,
      error: { text: `Workspace '${workspaceId}' not found.`, isError: true },
    };
  }
  const wsLike = wsSnap as unknown as WorkspaceLikeSnapshot;
  if (isManagedBotMetadata(wsSnap.metadata) || isManagedBotDirectory(getWorkspaceDirPath(wsLike))) {
    return {
      ok: false as const,
      error: { text: "Refused: cannot operate on a managed Team Bot workspace.", isError: true },
    };
  }
  if (!isProjectAllowedByGuardrails(bot.guardrails, getWorkspaceProjectCandidates(wsLike))) {
    return {
      ok: false as const,
      error: {
        text: `Refused: workspace '${workspaceId}' is outside bot allowedProjectKeys.`,
        isError: true,
      },
    };
  }
  return { ok: true as const, wsRef, wsSnap, wsLike };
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

export function normalizeNotifyMemberIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) {
    return [];
  }
  return Array.from(new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))).slice(0, 20);
}

export function sameNotifyMemberIds(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const na = normalizeNotifyMemberIds(a);
  const nb = normalizeNotifyMemberIds(b);
  if (na.length !== nb.length) {
    return false;
  }
  const setB = new Set(nb);
  return na.every((id) => setB.has(id));
}

export function assertValidScheduleNotifyMemberIds(
  notifyMemberIds: readonly string[] | undefined,
  roster: readonly TeamMemberProfile[],
  scheduleId: string,
  botContext?: { scope: "personal" | "team"; ownerMemberId?: string | null },
): void {
  if (!notifyMemberIds || notifyMemberIds.length === 0) {
    return;
  }
  if (botContext?.scope === "personal") {
    const ownerId = botContext.ownerMemberId?.trim() ?? "";
    if (!ownerId) {
      throw new Error(
        `Personal bot without ownerMemberId cannot configure notifyMemberIds for schedule '${scheduleId}'.`,
      );
    }
    for (const rawId of notifyMemberIds) {
      const memberId = rawId.trim();
      if (memberId !== ownerId) {
        throw new Error(
          `Personal bot schedule '${scheduleId}' can only notify its owner '${ownerId}', not '${rawId}'.`,
        );
      }
    }
  }
  const enabledMemberIds = new Set(
    roster
      .filter((m) => m.enabled !== false)
      .map((m) => m.id.trim())
      .filter((id) => id.length > 0),
  );
  for (const rawId of notifyMemberIds) {
    const memberId = rawId.trim();
    if (!memberId || !enabledMemberIds.has(memberId)) {
      throw new Error(
        `Unknown or disabled team member '${rawId}' in notifyMemberIds for schedule '${scheduleId}'.`,
      );
    }
  }
}

const MAX_DISPATCH_FAILOVER_HOPS = 2;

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

interface DispatchFirstByteWatchParams {
  watchedAgentId: string;
  currentProvider: string;
  plannedProvider: string;
  triedProviders: string[];
  hop: number;
  timeoutSec: number;
  dispatchId: string | null;
  taskId: string | null;
  workspaceId: string;
  cwd: string | null;
  wsRef: {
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
      }) => Promise<{ id: string }>;
    };
  };
  paseo: PaseoApi;
  getLiveBot: () => BotDefinition;
  sourceThreadId: string | null;
  prompt: string;
  systemPrompt?: string;
  labels: Record<string, string>;
  modeId?: string;
  thinkingOptionId?: string;
  allowInteractiveMode: boolean;
  profile?: string;
  risk?: z.infer<typeof RoutingRiskLevelSchema>;
  targetPaths?: readonly string[];
  producerProvider?: string;
  producerFamily?: string;
  readonly?: boolean;
  leaf?: boolean;
  lazyToolConfig?: string;
  requiredCaps?: readonly z.infer<typeof RoutingCapabilityRequirementSchema>[];
  title?: string;
  notifyOnComplete: boolean;
  fallbackBotProvider?: string;
  activeModelRouter: ModelRouter;
  activeCircuitBreaker?: ProviderCircuitBreaker;
  routingFailover: RoutingFailoverManager;
  memoryStore?: BotMemoryStore;
  usageLedger?: UsageLedger;
  botTaskService?: BotTaskService;
  hostId: string;
}

function armDispatchFirstByteWatch(params: DispatchFirstByteWatchParams): void {
  const {
    watchedAgentId,
    currentProvider,
    plannedProvider,
    triedProviders,
    hop,
    timeoutSec,
    dispatchId,
    taskId,
    workspaceId,
    cwd,
    wsRef,
    paseo,
    getLiveBot,
    sourceThreadId,
    prompt,
    systemPrompt,
    labels,
    modeId,
    thinkingOptionId,
    allowInteractiveMode,
    profile,
    risk,
    targetPaths,
    producerProvider,
    producerFamily,
    readonly,
    leaf,
    lazyToolConfig,
    requiredCaps,
    title,
    notifyOnComplete,
    fallbackBotProvider,
    activeModelRouter,
    activeCircuitBreaker,
    routingFailover,
    memoryStore,
    usageLedger,
    botTaskService,
    hostId,
  } = params;

  routingFailover.watchFirstByte({
    agentId: watchedAgentId,
    timeoutSec,
    presetId: profile ?? null,
    paseo: paseo as never,
    onTimeout: async () => {
      const relayKey = buildChildRelayKey(watchedAgentId);
      if (!routingFailover.tryBeginRelay(relayKey)) {
        return;
      }
      try {
        if (hop >= MAX_DISPATCH_FAILOVER_HOPS) {
          return;
        }
        const liveBot = getLiveBot();
        const reasonTag = `first_byte_timeout:${timeoutSec}s`;
        activeCircuitBreaker?.recordFailure(currentProvider, {
          kind: "timeout",
          errorMessage: reasonTag,
        });

        const nextTried = Array.from(new Set([...triedProviders, currentProvider]));
        let supersededOld = false;
        let lastErr: unknown = null;

        const supersedeOldAgent = async (
          nextStatus: "aborted" | "failed",
          resultSummary: string,
        ) => {
          if (supersededOld) return;
          supersededOld = true;
          const nowIso = new Date().toISOString();
          if (dispatchId) {
            memoryStore?.updateBotDispatchStatus(dispatchId, {
              status: nextStatus,
              resultSummary: redactSecrets(resultSummary).slice(0, 2000),
              completedAt: nowIso,
              updatedAt: nowIso,
            });
          }
          try {
            const oldRef = paseo.agents?.ref?.(watchedAgentId) as
              | { archive?: () => Promise<unknown> }
              | undefined;
            if (typeof oldRef?.archive === "function") {
              await oldRef.archive().catch(() => {});
            }
          } catch {
            // Best-effort archive of stalled child session
          }
          routingFailover.releaseConcurrencySlot(watchedAgentId);
          clearDispatchToolCallBudget(watchedAgentId);
          activeModelRouter.forgetActiveRouting(watchedAgentId);
        };

        for (let nextHop = hop + 1; nextHop <= MAX_DISPATCH_FAILOVER_HOPS; nextHop += 1) {
          const routeRes = await activeModelRouter.resolve({
            bot: liveBot,
            paseo: paseo as never,
            cwd,
            explicitProvider: null,
            explicitModeId: modeId ?? null,
            explicitThinkingOptionId: thinkingOptionId ?? null,
            allowInteractiveOverride: allowInteractiveMode,
            profile: profile ?? null,
            triggerSource: "relay",
            risk,
            targetPaths,
            producerProvider: producerProvider ?? null,
            producerFamily: producerFamily ?? null,
            readonly,
            leaf,
            lazyToolConfig,
            requiredCaps,
            fallbackDefaultProvider: fallbackBotProvider,
            excludeProviders: nextTried,
            plannedProviderOverride: plannedProvider,
          });
          if (!routeRes.ok) {
            const failMsg = redactSecrets(
              `First-byte timeout failover exhausted after ${nextTried.join(", ")}: ${routeRes.message}`,
            );
            await supersedeOldAgent("failed", failMsg);
            recordBotAudit(usageLedger, liveBot, {
              category: "policy_guard",
              action: "bot.routing.fallback",
              riskLevel: "medium",
              workspaceId,
              agentId: watchedAgentId,
              summary: failMsg,
              detail: redactSecrets(
                JSON.stringify({
                  plannedProvider,
                  fromAgentId: watchedAgentId,
                  triedProviders: nextTried,
                  reason: reasonTag,
                  error: routeRes.reason,
                }),
              ),
            });
            appendTaskRoutingEvent(memoryStore, {
              taskId,
              botId: liveBot.id,
              summary: failMsg,
              detail: {
                plannedProvider,
                fromAgentId: watchedAgentId,
                triedProviders: nextTried,
                reason: reasonTag,
                error: routeRes.reason,
              },
            });
            return;
          }

          const nextProvider = routeRes.decision.actualProvider;
          const reservationKey = `pending:watch:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
          if (!routingFailover.acquireConcurrencySlot(reservationKey, nextProvider)) {
            nextTried.push(nextProvider);
            if (nextHop === MAX_DISPATCH_FAILOVER_HOPS) {
              break;
            }
            continue;
          }
          const headline = redactSecrets(
            formatRoutingRelayHeadline(plannedProvider, nextProvider, reasonTag),
          );
          const attemptReadonly =
            routeRes.decision.readonly === true ||
            labels[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true"
              ? true
              : routeRes.decision.readonly;
          const attemptSystemPrompt = appendToolCallBudgetSystemPrompt(
            systemPrompt,
            routeRes.decision.maxToolCalls,
            {
              softMaxToolCalls: routeRes.decision.softMaxToolCalls,
              maxTurns: routeRes.decision.maxTurns,
              readonly: attemptReadonly,
            },
          );

          let created: { id: string } | null = null;
          let appliedMode: string | undefined;
          let lastModeErr: unknown;
          const nextLabels: Record<string, string> = {
            ...labels,
            ...(routeRes.decision.leaf ? { [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true" } : {}),
            ...(routeRes.decision.readonly
              ? { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" }
              : {}),
          };

          botTaskService?.beginPluginDispatchCreate(workspaceId);
          try {
            for (let i = 0; i < routeRes.adapted.modeCandidates.length; i += 1) {
              const candidateMode = routeRes.adapted.modeCandidates[i];
              const attemptRoutingMeta: AgentRoutingMetadata = {
                ...routeRes.decision,
                plannedProvider,
                fallbackUsed: true,
                failoverHops: nextHop,
                relayDepth: 0,
                relayFromAgentId: watchedAgentId,
                firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
              };
              if (candidateMode) {
                attemptRoutingMeta.modeId = candidateMode;
              } else {
                delete attemptRoutingMeta.modeId;
              }
              const attemptMeta: Record<string, string> = {
                [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: liveBot.id,
                ...(taskId ? { [TEAM_COLLAB_TASK_ID_META_KEY]: taskId } : {}),
                ...(allowInteractiveMode
                  ? { [TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]: "true" }
                  : {}),
                [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(attemptRoutingMeta),
              };
              try {
                created = await wsRef.agents.create({
                  config: {
                    provider: nextProvider,
                    ...(candidateMode ? { modeId: candidateMode } : {}),
                    ...(routeRes.adapted.thinkingOptionId
                      ? { thinkingOptionId: routeRes.adapted.thinkingOptionId }
                      : {}),
                    ...(attemptSystemPrompt ? { systemPrompt: attemptSystemPrompt } : {}),
                  },
                  prompt: `${headline}\n[dispatched by bot:${liveBot.id}] ${redactSecrets(prompt)}`,
                  background: false,
                  ...(Object.keys(nextLabels).length > 0 ? { labels: nextLabels } : {}),
                  metadata: attemptMeta,
                  ...(title ? { title } : {}),
                });
                appliedMode = candidateMode;
                break;
              } catch (err) {
                if (
                  !candidateMode ||
                  !isUnsupportedModeError(err) ||
                  i === routeRes.adapted.modeCandidates.length - 1
                ) {
                  lastModeErr = err;
                  break;
                }
                lastModeErr = err;
              }
            }
          } finally {
            if (created) {
              routingFailover.transferConcurrencySlot(reservationKey, created.id, {
                snapshot: (created as { current?: () => unknown }).current?.(),
              });
            } else {
              routingFailover.releaseConcurrencySlot(reservationKey);
            }
            botTaskService?.endPluginDispatchCreate(workspaceId);
          }

          if (!created) {
            lastErr = lastModeErr;
            const errClass = classifyFailoverError(lastModeErr);
            if (errClass.retryable && errClass.kind !== "non_retryable") {
              activeCircuitBreaker?.recordFailure(nextProvider, {
                kind: errClass.kind,
                errorMessage: errClass.errorMessage,
                quotaResetAt: errClass.quotaResetAt,
              });
            }
            nextTried.push(nextProvider);
            if (!errClass.retryable || nextHop === MAX_DISPATCH_FAILOVER_HOPS) {
              break;
            }
            continue;
          }

          await supersedeOldAgent("aborted", `Superseded by routing failover (${reasonTag})`);

          const finalDecision: AgentRoutingMetadata = {
            ...routeRes.decision,
            plannedProvider,
            fallbackUsed: true,
            failoverHops: nextHop,
            relayDepth: 0,
            relayFromAgentId: watchedAgentId,
            firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
          };
          if (appliedMode) {
            finalDecision.modeId = appliedMode;
          } else {
            delete finalDecision.modeId;
          }
          activeModelRouter.registerActiveRouting(created.id, finalDecision);
          routingFailover.recordRelayDepth({ agentId: created.id, depth: 0 });

          const newDispatch = memoryStore?.createBotDispatch({
            sourceBotId: liveBot.id,
            sourceThreadId,
            targetAgentId: created.id,
            workspaceId,
            action: "create",
            notifyOnComplete,
            promptPreview: prompt,
            taskId,
          });
          if (taskId && memoryStore) {
            try {
              memoryStore.addTaskLink({
                taskId,
                kind: "agent",
                targetId: created.id,
                hostId,
                workspaceId,
                targetBotId: liveBot.id,
                relation: "executes",
                actorKind: "system",
                actorId: `bot:${liveBot.id}`,
              });
              if (newDispatch) {
                memoryStore.addTaskLink({
                  taskId,
                  kind: "dispatch",
                  targetId: newDispatch.dispatchId,
                  hostId,
                  workspaceId,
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
            plannedProvider,
            actualProvider: nextProvider,
            fromAgentId: watchedAgentId,
            toAgentId: created.id,
            workspaceId,
            failoverHops: nextHop,
            reason: reasonTag,
          };
          appendTaskRoutingEvent(memoryStore, {
            taskId,
            botId: liveBot.id,
            summary: headline,
            detail: detailPayload,
          });
          recordBotAudit(usageLedger, liveBot, {
            category: "policy_guard",
            action: "bot.routing.fallback",
            riskLevel: "medium",
            workspaceId,
            agentId: created.id,
            summary: headline,
            detail: redactSecrets(JSON.stringify(detailPayload)),
          });

          if (nextHop < MAX_DISPATCH_FAILOVER_HOPS) {
            armDispatchFirstByteWatch({
              ...params,
              watchedAgentId: created.id,
              currentProvider: nextProvider,
              triedProviders: nextTried,
              hop: nextHop,
              timeoutSec: finalDecision.firstByteTimeoutSec ?? timeoutSec,
              dispatchId: newDispatch?.dispatchId ?? null,
            });
          }
          return;
        }

        const errText = redactSecrets(
          `First-byte timeout failover failed after exhausting ${nextTried.join(", ")}: ${lastErr instanceof Error ? lastErr.message : String(lastErr ?? "unknown error")}`,
        );
        await supersedeOldAgent("failed", errText);
        appendTaskRoutingEvent(memoryStore, {
          taskId,
          botId: liveBot.id,
          summary: errText,
          detail: {
            plannedProvider,
            fromAgentId: watchedAgentId,
            triedProviders: nextTried,
            reason: reasonTag,
          },
        });
        recordBotAudit(usageLedger, liveBot, {
          category: "policy_guard",
          action: "bot.routing.fallback",
          riskLevel: "medium",
          workspaceId,
          agentId: watchedAgentId,
          summary: errText,
          detail: redactSecrets(
            JSON.stringify({
              plannedProvider,
              fromAgentId: watchedAgentId,
              triedProviders: nextTried,
              reason: reasonTag,
            }),
          ),
        });
      } finally {
        routingFailover.endRelay(relayKey);
      }
    },
  });
}

export function createBotBuiltinTools(options: BotBuiltinToolsOptions): AgentToolDefinition[] {
  const {
    bot,
    hostId,
    botStore,
    memoryStore,
    botTaskService,
    usageLedger,
    triageMonitor,
    attributionGuard,
    botNotifier,
    getRosterMembers,
    getPolicies,
    onWorkspaceAssigned,
    sourceThreadId,
    sourceAgentId,
    sourceTaskId,
    executeWorkspaceHandoff,
    addWorkspaceHandoffAnnotation,
    disabledTools,
    modelRouter,
    routingFailover,
    routingEscalation,
    switchAgentModelTier,
    getHostModelRoutingSettings,
  } = options;
  const getLiveBot = () => botStore?.getBot(bot.id) ?? bot;
  const providerModeCapsReader = createProviderModeCapabilitiesReader();
  const enabledGroups = new Set(bot.enabledBuiltinToolGroups);
  const tools: AgentToolDefinition[] = [];

  if (botStore) {
    const normalizeScheduleForTool = (schedule: BotSchedule) => ({
      ...schedule,
      threadRotation: schedule.threadRotation ?? "none",
    });
    const enrichScheduleForTool = (liveBotId: string, schedule: BotSchedule, nowMs: number) => {
      const effectiveTimezone = resolveEffectiveTimeZone(schedule.timezone);
      const lastTriggerAt = memoryStore?.getLastTriggerRunAt(liveBotId, schedule.id) ?? null;
      const nextRunAt = computeScheduleNextRunAt(schedule, { nowMs, lastTriggerAt });
      return {
        ...normalizeScheduleForTool(schedule),
        effectiveTimezone,
        nextRunAt,
      };
    };

    const manageScheduleTool = defineAgentTool({
      name: "bot_manage_schedule",
      title: "Manage Bot Recurring Schedules",
      description:
        "List, create/update, pause, resume, or delete this bot's Team Collab schedules. Prefer this over Paseo create_heartbeat/create_schedule so runs respect bot budget, quiet hours, and rate limits. Optional notifyMemberIds and notifySeverity automatically notify teammates when a scheduled run finishes.",
      input: z.object({
        action: z.enum(["list", "upsert", "delete", "pause", "resume"]),
        scheduleId: z.string().trim().min(1).max(64).optional(),
        label: z.string().trim().min(1).max(80).optional(),
        kind: z.enum(["interval", "cron"]).optional(),
        intervalMinutes: z.number().int().min(5).max(10080).optional(),
        cron: z.string().trim().min(1).max(120).optional(),
        timezone: z.string().trim().max(64).nullable().optional(),
        prompt: z.string().trim().min(1).max(4000).optional(),
        quietHoursStart: z.string().trim().min(1).max(10).optional(),
        quietHoursEnd: z.string().trim().min(1).max(10).optional(),
        threadMode: z.enum(["primary", "dedicated"]).optional(),
        threadRotation: z.enum(["none", "per_run", "daily"]).optional(),
        notifyMemberIds: z.array(z.string().trim().min(1).max(64)).max(20).nullable().optional(),
        notifySeverity: z.enum(["info", "warning", "urgent"]).optional(),
        enabled: z.boolean().optional(),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input) => {
        const liveBot = botStore.getBot(bot.id) ?? bot;
        if (input.action === "list") {
          const nowMs = Date.now();
          const enrichedSchedules = liveBot.schedules.map((s) =>
            enrichScheduleForTool(liveBot.id, s, nowMs),
          );
          return {
            text: JSON.stringify(
              {
                schedules: enrichedSchedules,
                pausedByGuardrail: liveBot.guardrails.pausedByGuardrail,
                dailyBudgetUsd: liveBot.guardrails.dailyBudgetUsd,
                maxAutoRunsPerHour: liveBot.guardrails.maxAutoRunsPerHour,
              },
              null,
              2,
            ),
            structuredContent: {
              schedules: enrichedSchedules,
              pausedByGuardrail: liveBot.guardrails.pausedByGuardrail,
              dailyBudgetUsd: liveBot.guardrails.dailyBudgetUsd,
              maxAutoRunsPerHour: liveBot.guardrails.maxAutoRunsPerHour,
            },
          };
        }

        const gateErr = getConfirmGateError(liveBot, input.confirmed, botStore);
        if (gateErr) {
          return gateErr;
        }

        const nextSchedules = [...liveBot.schedules];
        if (input.action === "upsert") {
          const requestedId = input.scheduleId?.trim();
          const existingIdx = requestedId
            ? nextSchedules.findIndex((s) => s.id === requestedId)
            : -1;
          const existing = existingIdx >= 0 ? nextSchedules[existingIdx] : undefined;
          const resolvedId =
            requestedId || existing?.id || `sch_${crypto.randomBytes(4).toString("hex")}`;
          const resolvedKind = input.kind ?? existing?.kind ?? (input.cron ? "cron" : "interval");
          const resolvedCron = input.cron ?? existing?.cronExpr;
          if (resolvedKind === "cron") {
            const trimmedCron = resolvedCron?.trim() ?? "";
            if (!trimmedCron) {
              return {
                text: "cron expression is required when kind='cron'.",
                isError: true,
              };
            }
            if (!isValidSimpleCronExpr(trimmedCron)) {
              return {
                text: `Invalid 5-field cron expression '${trimmedCron}'. Expected 5 space-separated fields (minute hour day-of-month month day-of-week).`,
                isError: true,
              };
            }
          }
          const resolvedPrompt = input.prompt ?? existing?.prompt;
          if (!resolvedPrompt?.trim()) {
            return {
              text: "prompt is required when creating a new schedule.",
              isError: true,
            };
          }
          let resolvedTimezone = existing?.timezone;
          if (input.timezone === null) {
            resolvedTimezone = undefined;
          } else if (input.timezone !== undefined) {
            resolvedTimezone = input.timezone;
          }
          if (resolvedTimezone !== undefined && !isValidIanaTimeZone(resolvedTimezone)) {
            return {
              text: `Invalid IANA timezone '${resolvedTimezone}'. Expected a valid IANA time zone name such as 'Asia/Shanghai' or 'UTC'.`,
              isError: true,
            };
          }
          let resolvedNotifyMemberIds = existing?.notifyMemberIds;
          if (input.notifyMemberIds === null) {
            resolvedNotifyMemberIds = undefined;
          } else if (input.notifyMemberIds !== undefined) {
            const normalized = normalizeNotifyMemberIds(input.notifyMemberIds);
            resolvedNotifyMemberIds = normalized.length > 0 ? normalized : undefined;
          }
          const notifyChanged = !sameNotifyMemberIds(
            existing?.notifyMemberIds,
            resolvedNotifyMemberIds,
          );
          const resolvedNotifySeverity = input.notifySeverity ?? existing?.notifySeverity;
          const resolvedThreadRotation = input.threadRotation ?? existing?.threadRotation;
          if (resolvedNotifyMemberIds && resolvedNotifyMemberIds.length > 0 && notifyChanged) {
            if (input.notifyMemberIds !== undefined) {
              const liveEnabledGroups = new Set(liveBot.enabledBuiltinToolGroups);
              if (!liveEnabledGroups.has("notify")) {
                return {
                  text: "notify tool group is disabled for this bot.",
                  isError: true,
                };
              }
            }
            if (typeof getRosterMembers === "function") {
              try {
                assertValidScheduleNotifyMemberIds(
                  resolvedNotifyMemberIds,
                  getRosterMembers(),
                  resolvedId,
                  { scope: liveBot.scope, ownerMemberId: liveBot.ownerMemberId },
                );
              } catch (err) {
                return {
                  text: err instanceof Error ? err.message : String(err),
                  isError: true,
                };
              }
            } else if (liveBot.scope === "personal") {
              const ownerId = liveBot.ownerMemberId?.trim() ?? "";
              const invalid = resolvedNotifyMemberIds.find((id) => id !== ownerId);
              if (!ownerId || invalid) {
                return {
                  text: ownerId
                    ? `Personal bot schedule '${resolvedId}' can only notify its owner '${ownerId}', not '${invalid}'.`
                    : `Personal bot without ownerMemberId cannot configure notifyMemberIds for schedule '${resolvedId}'.`,
                  isError: true,
                };
              }
            }
          }
          const candidate: Record<string, unknown> = {
            id: resolvedId,
            name: input.label?.trim() || existing?.name || "Scheduled Check",
            kind: resolvedKind,
            intervalMinutes: input.intervalMinutes ?? existing?.intervalMinutes ?? 60,
            ...(resolvedCron?.trim() ? { cronExpr: resolvedCron.trim() } : {}),
            ...(resolvedTimezone ? { timezone: resolvedTimezone } : {}),
            prompt: resolvedPrompt.trim(),
            ...(input.quietHoursStart?.trim() || existing?.quietHoursStart
              ? { quietHoursStart: input.quietHoursStart?.trim() || existing?.quietHoursStart }
              : {}),
            ...(input.quietHoursEnd?.trim() || existing?.quietHoursEnd
              ? { quietHoursEnd: input.quietHoursEnd?.trim() || existing?.quietHoursEnd }
              : {}),
            threadMode: input.threadMode ?? existing?.threadMode ?? "dedicated",
            ...(resolvedThreadRotation ? { threadRotation: resolvedThreadRotation } : {}),
            ...(resolvedNotifyMemberIds && resolvedNotifyMemberIds.length > 0
              ? { notifyMemberIds: resolvedNotifyMemberIds }
              : {}),
            ...(resolvedNotifySeverity ? { notifySeverity: resolvedNotifySeverity } : {}),
            enabled: input.enabled ?? existing?.enabled ?? true,
          };
          const parsed = BotScheduleSchema.safeParse(candidate);
          if (!parsed.success) {
            return {
              text: `Invalid schedule: ${parsed.error.issues[0]?.message ?? parsed.error.message}`,
              isError: true,
            };
          }
          if (existingIdx >= 0) {
            nextSchedules[existingIdx] = parsed.data;
          } else {
            if (nextSchedules.length >= 20) {
              return {
                text: "Schedule limit reached (max 20 schedules per bot).",
                isError: true,
              };
            }
            nextSchedules.push(parsed.data);
          }
          botStore.upsertBot({
            ...liveBot,
            schedules: nextSchedules,
            updatedAt: new Date().toISOString(),
          });
          recordBotAudit(usageLedger, liveBot, {
            category: "policy_change",
            action: "bot.schedule.upsert",
            riskLevel: "info",
            summary: `Bot '${liveBot.id}' saved schedule '${parsed.data.id}' (${parsed.data.kind})`,
            detail: JSON.stringify(parsed.data),
          });
          const nowMs = Date.now();
          const enrichedSchedule = enrichScheduleForTool(liveBot.id, parsed.data, nowMs);
          const enrichedSchedules = nextSchedules.map((s) =>
            enrichScheduleForTool(liveBot.id, s, nowMs),
          );
          return {
            text: JSON.stringify(
              {
                ok: true,
                schedule: enrichedSchedule,
                effectiveTimezone: enrichedSchedule.effectiveTimezone,
                nextRunAt: enrichedSchedule.nextRunAt,
              },
              null,
              2,
            ),
            structuredContent: {
              ok: true,
              schedule: enrichedSchedule,
              effectiveTimezone: enrichedSchedule.effectiveTimezone,
              nextRunAt: enrichedSchedule.nextRunAt,
              schedules: enrichedSchedules,
            },
          };
        }

        if (!input.scheduleId) {
          return {
            text: `scheduleId is required when action='${input.action}'.`,
            isError: true,
          };
        }
        const targetIdx = nextSchedules.findIndex((s) => s.id === input.scheduleId);
        if (targetIdx === -1) {
          return {
            text: `Schedule '${input.scheduleId}' not found on bot '${liveBot.id}'.`,
            isError: true,
          };
        }

        let updatedSchedule: BotSchedule | null = null;
        if (input.action === "delete") {
          nextSchedules.splice(targetIdx, 1);
        } else {
          updatedSchedule = {
            ...nextSchedules[targetIdx],
            enabled: input.action === "resume",
          };
          nextSchedules[targetIdx] = updatedSchedule;
        }
        botStore.upsertBot({
          ...liveBot,
          schedules: nextSchedules,
          updatedAt: new Date().toISOString(),
        });
        recordBotAudit(usageLedger, liveBot, {
          category: "policy_change",
          action: `bot.schedule.${input.action}`,
          riskLevel: "info",
          summary: `Bot '${liveBot.id}' ${input.action}d schedule '${input.scheduleId}'`,
        });
        const normalizedUpdatedSchedule = updatedSchedule
          ? normalizeScheduleForTool(updatedSchedule)
          : null;
        const normalizedSchedules = nextSchedules.map(normalizeScheduleForTool);
        return {
          text: JSON.stringify(
            {
              ok: true,
              action: input.action,
              scheduleId: input.scheduleId,
              schedule: normalizedUpdatedSchedule,
            },
            null,
            2,
          ),
          structuredContent: {
            ok: true,
            action: input.action,
            scheduleId: input.scheduleId,
            schedule: normalizedUpdatedSchedule,
            schedules: normalizedSchedules,
          },
        };
      },
    });

    tools.push(manageScheduleTool);

    const hubStatusTool = defineAgentTool({
      name: "bot_hub_status",
      title: "Inspect Bot Hub Binding Status",
      description:
        "Inspect this bot's local Hub binding state and lazy credential availability without making any network requests or exposing credentials.",
      input: z.object({}),
      execute: async () => {
        const liveBot = botStore.getBot(bot.id) ?? bot;
        const binding = liveBot.hubBinding ?? null;
        const cred = loadHubCredentials();
        if (!cred.ok) {
          const payload = {
            mode: "standalone" as const,
            reason: cred.reason === "file_missing" ? "no_credentials" : "invalid_credentials",
            hub: null,
            binding,
          };
          return {
            text: JSON.stringify(payload, null, 2),
            structuredContent: payload,
          };
        }
        const hub = toHubIdentitySummary(cred.hub);
        if (!binding) {
          const payload = {
            mode: "standalone" as const,
            reason: "no_binding" as const,
            hub,
            binding: null,
          };
          return {
            text: JSON.stringify(payload, null, 2),
            structuredContent: payload,
          };
        }
        if (binding.state === "detached") {
          const payload = {
            mode: "detached" as const,
            hub,
            binding,
          };
          return {
            text: JSON.stringify(payload, null, 2),
            structuredContent: payload,
          };
        }
        if (!doesHubMatchBinding(cred.hub, binding)) {
          const payload = {
            mode: "standalone" as const,
            reason: "binding_mismatch" as const,
            hub,
            binding,
          };
          return {
            text: JSON.stringify(payload, null, 2),
            structuredContent: payload,
          };
        }
        const payload = {
          mode: "attached" as const,
          hub,
          binding,
        };
        return {
          text: JSON.stringify(payload, null, 2),
          structuredContent: payload,
        };
      },
    });

    const hubAttachTool = defineAgentTool({
      name: "bot_hub_attach",
      title: "Attach Bot to Hub Blueprint",
      description:
        "Attach this bot's local metadata to a Hub blueprint ID using the locally configured environment credential. Local metadata write only; makes no network request and never stores credentials.",
      input: z.object({
        blueprintId: z.string().trim().min(1).max(128),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input) => {
        const liveBot = botStore.getBot(bot.id);
        if (!liveBot) {
          return {
            text: `Bot '${bot.id}' not found.`,
            isError: true,
          };
        }
        const gateErr = getConfirmGateError(liveBot, input.confirmed === true, botStore);
        if (gateErr) {
          return gateErr;
        }
        const cred = loadHubCredentials();
        if (!cred.ok) {
          const reason = cred.reason === "file_missing" ? "no_credentials" : "invalid_credentials";
          return {
            text: `Cannot attach Hub blueprint: ${reason}.`,
            isError: true,
            structuredContent: { ok: false, reason },
          };
        }
        const binding = BotHubBindingSchema.parse({
          hubUrl: cred.hub.hubUrl,
          envId: cred.hub.envId,
          envSlug: cred.hub.envSlug,
          blueprintId: input.blueprintId,
          state: "attached",
          lastSyncedDigest: null,
          lastSyncedDetailDigest: null,
          lastSyncedAt: null,
          lastSeenDigest: null,
          lastSeenAt: null,
        });
        const updated = botStore.patchBot(liveBot.id, (current) => ({
          ...current,
          hubBinding: binding,
          updatedAt: new Date().toISOString(),
        }));
        if (!updated?.hubBinding) {
          return {
            text: `Bot '${bot.id}' not found.`,
            isError: true,
          };
        }
        recordBotAudit(usageLedger, liveBot, {
          category: "policy_change",
          action: "bot.hub.attach",
          riskLevel: "info",
          summary: `Bot '${liveBot.id}' attached to Hub blueprint '${updated.hubBinding.blueprintId}'`,
          detail: JSON.stringify({
            hubUrl: updated.hubBinding.hubUrl,
            envId: updated.hubBinding.envId,
            envSlug: updated.hubBinding.envSlug,
            blueprintId: updated.hubBinding.blueprintId,
          }),
        });
        const payload = { ok: true as const, binding: updated.hubBinding };
        return {
          text: JSON.stringify(payload, null, 2),
          structuredContent: payload,
        };
      },
    });

    const hubDetachTool = defineAgentTool({
      name: "bot_hub_detach",
      title: "Detach Bot from Hub Blueprint",
      description:
        "Detach this bot's Hub binding metadata without deleting or overwriting local SOUL.md, AGENTS.md, skills, knowledge, or memory files. Idempotent.",
      input: z.object({
        confirmed: z.boolean().default(false),
      }),
      execute: async (input) => {
        const liveBot = botStore.getBot(bot.id);
        if (!liveBot) {
          return {
            text: `Bot '${bot.id}' not found.`,
            isError: true,
          };
        }
        const gateErr = getConfirmGateError(liveBot, input.confirmed === true, botStore);
        if (gateErr) {
          return gateErr;
        }
        if (!liveBot.hubBinding) {
          const payload = { ok: true as const, detached: false, binding: null };
          return {
            text: JSON.stringify(payload, null, 2),
            structuredContent: payload,
          };
        }
        if (liveBot.hubBinding.state === "detached") {
          const payload = {
            ok: true as const,
            detached: true,
            alreadyDetached: true,
            binding: liveBot.hubBinding,
          };
          return {
            text: JSON.stringify(payload, null, 2),
            structuredContent: payload,
          };
        }
        const updated = botStore.patchBot(liveBot.id, (current) => {
          if (!current.hubBinding) {
            return current;
          }
          return {
            ...current,
            hubBinding: {
              ...current.hubBinding,
              state: "detached",
            },
            updatedAt: new Date().toISOString(),
          };
        });
        if (!updated) {
          return {
            text: `Bot '${bot.id}' not found.`,
            isError: true,
          };
        }
        recordBotAudit(usageLedger, liveBot, {
          category: "policy_change",
          action: "bot.hub.detach",
          riskLevel: "info",
          summary: `Bot '${liveBot.id}' detached from Hub blueprint binding`,
          detail: updated.hubBinding
            ? JSON.stringify({
                hubUrl: updated.hubBinding.hubUrl,
                envId: updated.hubBinding.envId,
                envSlug: updated.hubBinding.envSlug,
                blueprintId: updated.hubBinding.blueprintId,
              })
            : null,
        });
        const payload = {
          ok: true as const,
          detached: true,
          alreadyDetached: false,
          binding: updated.hubBinding ?? null,
        };
        return {
          text: JSON.stringify(payload, null, 2),
          structuredContent: payload,
        };
      },
    });

    const syncBaselineTool = defineAgentTool({
      name: "bot_sync_baseline",
      title: "Check Hub Blueprint Baseline Digest",
      description:
        "Fetch read-only Hub baseline summary digests for this bot's attached blueprint and update lastSeenDigest/lastSeenAt only. Intentionally does not require writePolicy confirmation (read-only fetch plus lastSeen* metadata write); never modifies SOUL.md, AGENTS.md, skills, knowledge, memory, or lastSyncedDigest.",
      input: z.object({
        memberId: z.string().trim().min(1).max(64).optional(),
      }),
      execute: async (input, context) => {
        const liveBot = botStore.getBot(bot.id);
        if (!liveBot) {
          return {
            text: `Bot '${bot.id}' not found.`,
            isError: true,
          };
        }
        const resolvedMemberId =
          input.memberId?.trim() || options.triggeredByMemberId?.trim() || liveBot.ownerMemberId;
        const result = await syncBaselineForBot({
          botId: liveBot.id,
          botStore,
          memberId: resolvedMemberId,
          signal: context?.signal,
        });
        return {
          text: JSON.stringify(result, null, 2),
          structuredContent: result,
        };
      },
    });

    const hubDiffBlueprintTool = defineAgentTool({
      name: "bot_hub_diff_blueprint",
      title: "Preview Hub Blueprint 3-Way Merge",
      description:
        "Fetch Hub H3a-detail blueprint content and preview a read-only three-way merge against local SOUL.md and AGENTS.md without writing any files or updating registry metadata.",
      input: z.object({
        memberId: z.string().trim().min(1).max(64).optional(),
        forceRefresh: z.boolean().optional(),
      }),
      execute: async (input, context) => {
        const liveBot = botStore.getBot(bot.id);
        if (!liveBot) {
          return {
            text: `Bot '${bot.id}' not found.`,
            isError: true,
          };
        }
        const resolvedMemberId =
          input.memberId?.trim() || options.triggeredByMemberId?.trim() || liveBot.ownerMemberId;
        const result = await previewBlueprintForBot({
          botId: liveBot.id,
          botStore,
          memberId: resolvedMemberId,
          forceRefresh: input.forceRefresh,
          signal: context?.signal,
        });
        return {
          text: JSON.stringify(result, null, 2),
          structuredContent: result,
        };
      },
    });

    const hubApplyBlueprintTool = defineAgentTool({
      name: "bot_hub_apply_blueprint",
      title: "Apply Hub Blueprint Merge",
      description:
        "Apply a previewed Hub blueprint to local SOUL.md and/or AGENTS.md and update the baseline snapshot. ALWAYS requires confirmed=true and expectedDetailDigest regardless of writePolicy. Never touches USER.md, MEMORY.md, memory/, profiles/, or guardrails.",
      input: z.object({
        expectedDetailDigest: z.string().trim().min(1).max(128),
        soulStrategy: z.enum(["merge", "keep_local", "use_remote"]).default("merge"),
        agentsStrategy: z.enum(["merge", "keep_local", "use_remote"]).default("merge"),
        resolvedSoulMarkdown: z.string().max(131072).optional(),
        resolvedAgentsMarkdown: z.string().max(131072).optional(),
        memberId: z.string().trim().min(1).max(64).optional(),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input, context) => {
        if (input.confirmed !== true) {
          return {
            text: "Confirmation required: bot_hub_apply_blueprint ALWAYS requires explicit human confirmation (confirmed=true) after reviewing bot_hub_diff_blueprint.",
            structuredContent: { confirmationRequired: true },
          };
        }
        const liveBot = botStore.getBot(bot.id);
        if (!liveBot) {
          return {
            text: `Bot '${bot.id}' not found.`,
            isError: true,
          };
        }
        const resolvedMemberId =
          input.memberId?.trim() || options.triggeredByMemberId?.trim() || liveBot.ownerMemberId;
        const result = await applyBlueprintForBot({
          botId: liveBot.id,
          botStore,
          usageLedger,
          memberId: resolvedMemberId,
          actorMemberId: options.triggeredByMemberId?.trim() || null,
          expectedDetailDigest: input.expectedDetailDigest,
          soulStrategy: input.soulStrategy,
          agentsStrategy: input.agentsStrategy,
          resolvedSoulMarkdown: input.resolvedSoulMarkdown,
          resolvedAgentsMarkdown: input.resolvedAgentsMarkdown,
          signal: context?.signal,
        });
        return {
          text: JSON.stringify(result, null, 2),
          structuredContent: result,
        };
      },
    });

    const hubPromoteSkillTool = defineAgentTool({
      name: "bot_hub_promote_skill",
      title: "Promote Bot Skill to Hub (PR-only)",
      description:
        "Run local secret/PII preflight and promote an accepted private_skill/knowledge evolution proposal or local private skill to Hub (pull_request-only, never direct_push). ALWAYS requires confirmed=true regardless of writePolicy.",
      input: z
        .object({
          proposalId: z.string().trim().min(1).max(64).optional(),
          skillId: BotIdSchema.optional(),
          skillSlug: z.string().trim().min(1).max(128).optional(),
          title: z.string().trim().max(200).optional(),
          summary: z.string().trim().max(2000).optional(),
          sourceId: z.number().int().positive().nullable().optional(),
          confirmScripts: z.boolean().default(false),
          prTitle: z.string().trim().max(256).optional(),
          prBody: z.string().trim().max(16000).optional(),
          idempotencyKey: z.string().trim().min(1).max(128).optional(),
          memberId: z.string().trim().min(1).max(64).optional(),
          confirmed: z.boolean().default(false),
        })
        .refine((v) => Boolean(v.proposalId) !== Boolean(v.skillId), {
          message: "Provide exactly one of proposalId or skillId",
        }),
      execute: async (input, context) => {
        if (input.confirmed !== true) {
          return {
            text: "Confirmation required: bot_hub_promote_skill ALWAYS requires explicit human confirmation (confirmed=true) before running promotion.",
            structuredContent: { confirmationRequired: true },
          };
        }
        const liveBot = botStore.getBot(bot.id);
        if (!liveBot) {
          return {
            text: `Bot '${bot.id}' not found.`,
            isError: true,
          };
        }
        const resolvedMemberId =
          input.memberId?.trim() || options.triggeredByMemberId?.trim() || liveBot.ownerMemberId;
        const result = await promoteSkillForBot({
          botId: liveBot.id,
          botStore,
          memoryStore: options.memoryStore,
          usageLedger,
          memberId: resolvedMemberId,
          actorMemberId: options.triggeredByMemberId?.trim() || null,
          proposalId: input.proposalId,
          skillId: input.skillId,
          skillSlug: input.skillSlug,
          title: input.title,
          summary: input.summary,
          sourceId: input.sourceId,
          confirmScripts: input.confirmScripts,
          prTitle: input.prTitle,
          prBody: input.prBody,
          idempotencyKey: input.idempotencyKey,
          signal: context?.signal,
        });
        return {
          text: JSON.stringify(result, null, 2),
          structuredContent: result,
        };
      },
    });

    tools.push(
      hubStatusTool,
      hubAttachTool,
      hubDetachTool,
      syncBaselineTool,
      hubDiffBlueprintTool,
      hubApplyBlueprintTool,
      hubPromoteSkillTool,
    );
  }

  if (enabledGroups.has("orchestration")) {
    const listWorkspacesTool = defineAgentTool({
      name: "bot_list_workspaces",
      title: "List Team Workspaces",
      description:
        "List non-bot Paseo workspaces visible to this bot within its project allowlist, including owners and branches.",
      input: z.object({
        limit: z.number().int().min(1).max(100).default(30),
      }),
      execute: async ({ limit }, context) => {
        if (!context.paseo?.workspaces?.list) {
          return { text: "Workspaces API is unavailable on this host.", isError: true };
        }
        const liveBot = getLiveBot();
        const collected: Array<{
          id: string;
          name: string | null;
          projectId: string | null;
          projectName: string | null;
          branch: string | null;
          cwd: string | null;
          ownerId: string | null;
        }> = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20 && collected.length < limit; page += 1) {
          const res = await context.paseo.workspaces.list(
            cursor ? { page: { limit: 200, cursor } } : { page: { limit: 200 } },
          );
          for (const raw of res.entries ?? []) {
            const ws = raw as unknown as {
              id: string;
              name?: string | null;
              title?: string | null;
              projectId?: string | null;
              projectName?: string | null;
              branch?: string | null;
              workspaceDirectory?: string | null;
              projectRootPath?: string | null;
              cwd?: string | null;
              background?: boolean;
              archivingAt?: string | null;
              metadata?: unknown;
            };
            if (ws.archivingAt || isInternalBotWorkspaceRecord(ws)) {
              continue;
            }
            if (
              !isProjectAllowedByGuardrails(liveBot.guardrails, getWorkspaceProjectCandidates(ws))
            ) {
              continue;
            }
            const owner = parseWorkspaceOwnerMetadata(ws.metadata);
            collected.push({
              id: ws.id,
              name: ws.name ?? ws.title ?? null,
              projectId: ws.projectId ?? null,
              projectName: ws.projectName ?? null,
              branch: ws.branch ?? null,
              cwd: ws.workspaceDirectory ?? ws.projectRootPath ?? ws.cwd ?? null,
              ownerId: owner?.id ?? null,
            });
            if (collected.length >= limit) {
              break;
            }
          }
          const pageInfo = res.pageInfo as
            | { hasNextPage?: boolean; endCursor?: string | null }
            | undefined;
          if (!pageInfo?.hasNextPage || !pageInfo.endCursor) {
            break;
          }
          cursor = pageInfo.endCursor;
        }

        return {
          text:
            collected.length > 0
              ? JSON.stringify(collected, null, 2)
              : "No matching workspaces found.",
          structuredContent: { workspaces: collected },
        };
      },
    });

    const listAgentsTool = defineAgentTool({
      name: "bot_list_agents",
      title: "List Active Agents",
      description:
        "List non-bot active agents within the bot's project allowlist, including status and workspaceId.",
      input: z.object({
        limit: z.number().int().min(1).max(100).default(30),
        workspaceId: z.string().trim().min(1).optional(),
      }),
      execute: async ({ limit, workspaceId }, context) => {
        if (!context.paseo?.agents?.list) {
          return { text: "Agents API is unavailable on this host.", isError: true };
        }
        const liveBot = getLiveBot();
        const collected: Array<{
          id: string;
          title: string | null;
          workspaceId: string | null;
          provider: string | null;
          status: string | null;
          cwd: string | null;
        }> = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20 && collected.length < limit; page += 1) {
          const res = await context.paseo.agents.list(
            cursor ? { page: { limit: 200, cursor } } : { page: { limit: 200 } },
          );
          for (const raw of res.entries ?? []) {
            const unwrapped = (raw as { agent?: unknown }).agent;
            const candidate = unwrapped && typeof unwrapped === "object" ? unwrapped : raw;
            const ag = candidate as {
              id?: string;
              title?: string | null;
              workspaceId?: string | null;
              provider?: string | null;
              status?: string | null;
              cwd?: string | null;
              background?: boolean;
              metadata?: unknown;
            };
            if (!ag.id || ag.status === "closed" || isInternalBotAgentRecord(ag)) {
              continue;
            }
            if (workspaceId && ag.workspaceId !== workspaceId) {
              continue;
            }
            const dirBase = ag.cwd ? path.basename(ag.cwd) : null;
            if (
              !isProjectAllowedByGuardrails(liveBot.guardrails, [ag.workspaceId, ag.cwd, dirBase])
            ) {
              continue;
            }
            collected.push({
              id: ag.id,
              title: ag.title ?? null,
              workspaceId: ag.workspaceId ?? null,
              provider: ag.provider ?? null,
              status: ag.status ?? null,
              cwd: ag.cwd ?? null,
            });
            if (collected.length >= limit) {
              break;
            }
          }
          const pageInfo = res.pageInfo as
            | { hasNextPage?: boolean; endCursor?: string | null }
            | undefined;
          if (!pageInfo?.hasNextPage || !pageInfo.endCursor) {
            break;
          }
          cursor = pageInfo.endCursor;
        }

        return {
          text:
            collected.length > 0 ? JSON.stringify(collected, null, 2) : "No matching agents found.",
          structuredContent: { agents: collected },
        };
      },
    });

    const dispatchAgentTool = defineAgentTool({
      name: "bot_dispatch_agent",
      title: "Dispatch Task to Workspace or Agent",
      description:
        "Send a prompt to an existing agent ('send') or start a new agent inside an allowed workspace ('create'). Respects guardrails writePolicy and allowedProjectKeys.",
      input: z.object({
        action: z.enum(["send", "create"]),
        agentId: z.string().trim().min(1).optional(),
        workspaceId: z.string().trim().min(1).optional(),
        prompt: z.string().trim().min(1).max(16384),
        title: z.string().trim().min(1).max(120).optional(),
        provider: z.string().trim().min(1).max(120).optional(),
        modeId: z.string().trim().min(1).max(64).optional(),
        thinkingOptionId: z.string().trim().min(1).max(120).optional(),
        systemPrompt: z.string().trim().min(1).max(16384).optional(),
        labels: z.record(z.string().trim().min(1).max(120), z.string().max(500)).optional(),
        allowInteractiveMode: z.boolean().optional(),
        profile: z.string().trim().min(1).max(64).optional(),
        risk: RoutingRiskLevelSchema.optional(),
        targetPaths: z.array(z.string().trim().min(1).max(400)).max(64).optional(),
        producerProvider: z.string().trim().min(1).max(160).optional(),
        producerFamily: z.string().trim().min(1).max(64).optional(),
        readonly: z.boolean().optional(),
        leaf: z.boolean().optional(),
        lazyToolConfig: z.string().max(256).optional(),
        requiredCaps: z.array(RoutingCapabilityRequirementSchema).max(8).optional(),
        reviewMode: ReviewModeSchema.optional(),
        taskId: BotTaskIdSchema.optional(),
        taskTitle: z.string().trim().min(1).max(160).optional(),
        notifyOnComplete: z.boolean().default(true),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input, context) => {
        const liveBot = getLiveBot();
        const callerId =
          context.agent?.id?.trim() ||
          (sourceThreadId ? memoryStore?.getThread(sourceThreadId)?.agentId?.trim() : "") ||
          null;
        const callerSnap =
          callerId && context.paseo?.agents?.ref
            ? (context.paseo.agents.ref(callerId).current?.() ?? null)
            : null;
        const callerRec = context.agent as
          | {
              env?: Readonly<Record<string, string | undefined>>;
              metadata?: unknown;
              labels?: Readonly<Record<string, string | undefined>>;
            }
          | undefined;
        if (
          isCallerMarkedDispatchLeaf({
            agentId: callerId,
            env:
              callerRec?.env ??
              (callerSnap as { env?: Readonly<Record<string, string | undefined>> } | null)?.env,
            metadata: callerRec?.metadata ?? callerSnap?.metadata,
            labels: callerRec?.labels ?? callerSnap?.labels,
            modelRouter,
          })
        ) {
          recordBotAudit(usageLedger, liveBot, {
            category: "policy_guard",
            action: "bot.dispatch.leaf_blocked",
            riskLevel: "medium",
            workspaceId: input.workspaceId ?? null,
            agentId: callerId,
            summary: `Blocked nested bot_dispatch_agent(${input.action}) from leaf agent '${callerId ?? "unknown"}'`,
          });
          return {
            text: "Refused: leaf dispatched agents are forbidden from calling bot_dispatch_agent.",
            isError: true,
          };
        }
        const gateErr = getConfirmGateError(liveBot, input.confirmed, botStore);
        if (gateErr) {
          return gateErr;
        }
        if (input.taskId && botTaskService) {
          try {
            botTaskService.assertBotCanBindTask(liveBot, input.taskId);
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        }

        if (input.action === "send") {
          if (!input.agentId) {
            return { text: "agentId is required when action='send'.", isError: true };
          }
          if (!context.paseo?.agents?.ref) {
            return { text: "Agents API is unavailable on this host.", isError: true };
          }
          const ref = context.paseo.agents.ref(input.agentId);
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
            refreshErrMsg.length > 0 &&
            /not\s*found|unknown\s+agent|no\s+such|404/i.test(refreshErrMsg);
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
          if (
            !isProjectAllowedByGuardrails(liveBot.guardrails, [ag.workspaceId, ag.cwd, dirBase])
          ) {
            return {
              text: `Refused: agent '${input.agentId}' is outside bot allowedProjectKeys.`,
              isError: true,
            };
          }
          const rawActiveTurn = (
            ag as { activeTurn?: { turnId?: unknown; id?: unknown } | null } | null
          )?.activeTurn;
          let preexistingTurnId: string | null = null;
          if (typeof rawActiveTurn?.turnId === "string" && rawActiveTurn.turnId.trim()) {
            preexistingTurnId = rawActiveTurn.turnId.trim();
          } else if (typeof rawActiveTurn?.id === "string" && rawActiveTurn.id.trim()) {
            preexistingTurnId = rawActiveTurn.id.trim();
          }
          const dispatch = memoryStore?.createBotDispatch({
            sourceBotId: liveBot.id,
            sourceThreadId: sourceThreadId ?? null,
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
          recordBotAudit(usageLedger, liveBot, {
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
                  paseo: context.paseo as never,
                })
              : null;
          if (ag?.workspaceId) {
            await botTaskService?.ensureWorkspaceDispatchedBotMetadata({
              workspaceId: ag.workspaceId,
              bot: liveBot,
              source: "dispatch",
              hostId,
              paseo: context.paseo as never,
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

        if (!input.workspaceId) {
          return { text: "workspaceId is required when action='create'.", isError: true };
        }
        const resolvedWs = await resolveAllowedWorkspace(context.paseo, liveBot, input.workspaceId);
        if (!resolvedWs.ok) {
          return resolvedWs.error;
        }

        const hasExplicitRoutingParams = Boolean(
          input.profile ||
          input.risk ||
          (input.targetPaths && input.targetPaths.length > 0) ||
          input.producerProvider ||
          input.producerFamily ||
          input.readonly !== undefined ||
          input.leaf !== undefined ||
          input.lazyToolConfig !== undefined ||
          (input.requiredCaps && input.requiredCaps.length > 0),
        );
        const activeModelRouter =
          modelRouter ??
          (hasExplicitRoutingParams
            ? new ModelRouter({
                getHostModelRoutingSettings,
                ...(routingFailover ? { routingFailover } : {}),
              })
            : undefined);
        const activeCircuitBreaker =
          routingFailover?.getCircuitBreaker() ?? activeModelRouter?.getCircuitBreaker();
        const cwdPath = getWorkspaceDirPath(resolvedWs.wsLike);
        let fallbackBotProvider: string | undefined;
        const trimmedBotProvider = liveBot.provider?.trim();
        if (trimmedBotProvider) {
          const trimmedBotModel = liveBot.model?.trim();
          fallbackBotProvider =
            trimmedBotModel && !trimmedBotProvider.includes("/")
              ? `${trimmedBotProvider}/${trimmedBotModel}`
              : trimmedBotProvider;
        }
        const parentAgentId =
          context.agent?.id?.trim() ||
          (sourceThreadId ? memoryStore?.getThread(sourceThreadId)?.agentId?.trim() : "") ||
          liveBot.primaryAgentId?.trim() ||
          null;

        const triedProviders: string[] = [];
        let plannedProvider: string | null = null;
        let failoverReason: string | null = null;
        let successfulHop = 0;

        let providerSpec = "";
        let guardEval: ReturnType<typeof evaluateUnattendedChildModeGuard> = {
          outcome: "pass",
          reason: "default",
          requestedModeId: null,
          candidates: [],
        };
        let modeCandidates: Array<string | undefined> = [undefined];
        let effectiveThinkingOptionId: string | undefined = input.thinkingOptionId;
        let routingDecision: AgentRoutingMetadata | null = null;
        let handle!: Awaited<ReturnType<typeof resolvedWs.wsRef.agents.create>>;
        let dispatch: BotDispatchRecord | undefined;
        let appliedMode: string | undefined;

        const maxHops = activeModelRouter ? MAX_DISPATCH_FAILOVER_HOPS : 0;
        for (let hop = 0; hop <= maxHops; hop += 1) {
          if (activeModelRouter) {
            const routeRes = await activeModelRouter.resolve({
              bot: liveBot,
              paseo: context.paseo as never,
              cwd: cwdPath,
              explicitProvider: hop === 0 ? (input.provider ?? null) : null,
              explicitModeId: input.modeId ?? null,
              explicitThinkingOptionId: input.thinkingOptionId ?? null,
              allowInteractiveOverride: input.allowInteractiveMode === true,
              profile: input.profile ?? null,
              triggerSource: hop === 0 ? "dispatch" : "relay",
              risk: input.risk,
              targetPaths: input.targetPaths,
              producerProvider: input.producerProvider ?? null,
              producerFamily: input.producerFamily ?? null,
              readonly: input.readonly,
              leaf: input.leaf,
              lazyToolConfig: input.lazyToolConfig,
              requiredCaps: input.requiredCaps,
              reviewMode: input.reviewMode ?? null,
              fallbackDefaultProvider: fallbackBotProvider,
              ...(hop > 0
                ? {
                    excludeProviders: triedProviders,
                    plannedProviderOverride: plannedProvider,
                  }
                : {}),
            });
            if (!routeRes.ok) {
              if (hop === 0) {
                if (routeRes.reason === "mode_blocked" && routeRes.modeGuard) {
                  recordBotAudit(usageLedger, liveBot, {
                    category: "policy_guard",
                    action: "bot.child_mode_guard.blocked",
                    riskLevel: "medium",
                    workspaceId: input.workspaceId,
                    summary: `Blocked interactive mode '${routeRes.modeGuard.requestedModeId ?? "default"}' for bot '${liveBot.id}' dispatch (${routeRes.modeGuard.reason})`,
                  });
                }
                return {
                  text: redactSecrets(routeRes.message),
                  isError: true,
                };
              }
              const exhaustedMsg = redactSecrets(
                `Routing failover exhausted after ${triedProviders.length} attempt(s) (${triedProviders.join(", ")}): ${routeRes.message}`,
              );
              recordBotAudit(usageLedger, liveBot, {
                category: "policy_guard",
                action: "bot.routing.fallback",
                riskLevel: "medium",
                workspaceId: input.workspaceId,
                summary: exhaustedMsg,
                detail: redactSecrets(
                  JSON.stringify({
                    plannedProvider,
                    triedProviders,
                    failoverHops: hop - 1,
                    reason: failoverReason ?? routeRes.reason,
                    error: routeRes.reason,
                  }),
                ),
              });
              appendTaskRoutingEvent(memoryStore, {
                taskId: input.taskId ?? null,
                botId: liveBot.id,
                summary: exhaustedMsg,
                detail: {
                  plannedProvider,
                  triedProviders,
                  failoverHops: hop - 1,
                  reason: failoverReason ?? routeRes.reason,
                  error: routeRes.reason,
                },
              });
              return {
                text: exhaustedMsg,
                isError: true,
              };
            }
            if (!plannedProvider) {
              plannedProvider = routeRes.decision.plannedProvider;
            }
            routingDecision = {
              ...routeRes.decision,
              plannedProvider,
              fallbackUsed: hop > 0 ? true : routeRes.decision.fallbackUsed,
              failoverHops: hop,
              relayDepth: 0,
              firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
            };
            providerSpec = routeRes.decision.actualProvider;
            guardEval = routeRes.adapted.modeGuard;
            modeCandidates = routeRes.adapted.modeCandidates;
            effectiveThinkingOptionId = routeRes.adapted.thinkingOptionId;
          } else {
            providerSpec = await resolveDefaultDispatchProvider(
              input.provider,
              liveBot,
              context.paseo,
            );
            const providerCaps = await providerModeCapsReader.get(
              context.paseo as never,
              providerSpec,
            );
            guardEval = evaluateUnattendedChildModeGuard({
              writePolicy: liveBot.guardrails.writePolicy,
              guardAction: liveBot.guardrails.unattendedChildModeGuard ?? "coerce",
              requestedModeId: input.modeId ?? null,
              capabilities: providerCaps,
              allowInteractiveOverride: input.allowInteractiveMode === true,
            });
            if (guardEval.outcome === "block") {
              recordBotAudit(usageLedger, liveBot, {
                category: "policy_guard",
                action: "bot.child_mode_guard.blocked",
                riskLevel: "medium",
                workspaceId: input.workspaceId,
                summary: `Blocked interactive mode '${guardEval.requestedModeId ?? "default"}' for bot '${liveBot.id}' dispatch (${guardEval.reason})`,
              });
              return {
                text: `Blocked interactive mode '${guardEval.requestedModeId ?? "default"}' on unattended child agent (${guardEval.reason}). Supported unattended candidates: ${guardEval.candidates.join(", ") || "none"}. Set allowInteractiveMode=true only when human confirmation is required.`,
                isError: true,
              };
            }
            modeCandidates =
              guardEval.outcome === "coerce" && guardEval.effectiveModeId
                ? [
                    guardEval.effectiveModeId,
                    ...guardEval.candidates.filter((id) => id !== guardEval.effectiveModeId),
                    undefined,
                  ]
                : [input.modeId?.trim() || undefined];
          }

          const mergedLabels: Record<string, string> = {
            ...input.labels,
            ...(parentAgentId ? { "paseo.parent-agent-id": parentAgentId } : {}),
            ...(routingDecision?.leaf ? { [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true" } : {}),
            ...(routingDecision?.readonly
              ? { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" }
              : {}),
          };
          const attemptPrompt =
            hop > 0 && plannedProvider
              ? `${redactSecrets(formatRoutingRelayHeadline(plannedProvider, providerSpec, failoverReason ?? "availability"))}\n[dispatched by bot:${liveBot.id}] ${input.prompt}`
              : `[dispatched by bot:${liveBot.id}] ${input.prompt}`;

          let createErr: unknown = null;
          let createdHandle: Awaited<ReturnType<typeof resolvedWs.wsRef.agents.create>> | null =
            null;
          let attemptAppliedMode: string | undefined;
          const reservationKey = routingFailover
            ? `pending:dispatch:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
            : null;
          if (
            reservationKey &&
            routingFailover &&
            activeModelRouter &&
            !routingFailover.acquireConcurrencySlot(reservationKey, providerSpec)
          ) {
            triedProviders.push(providerSpec);
            failoverReason = "concurrency_limit";
            if (hop < maxHops) {
              continue;
            }
            const exhaustedMsg = redactSecrets(
              `Routing concurrency limit reached for all candidates (${triedProviders.join(", ")}).`,
            );
            return {
              text: exhaustedMsg,
              isError: true,
            };
          }
          const attemptReadonly =
            routingDecision?.readonly === true ||
            input.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true"
              ? true
              : routingDecision?.readonly;
          const attemptSystemPrompt = appendToolCallBudgetSystemPrompt(
            input.systemPrompt,
            routingDecision?.maxToolCalls,
            {
              softMaxToolCalls: routingDecision?.softMaxToolCalls,
              maxTurns: routingDecision?.maxTurns,
              readonly: attemptReadonly,
            },
          );
          botTaskService?.beginPluginDispatchCreate(input.workspaceId);
          try {
            let lastModeErr: unknown;
            for (let i = 0; i < modeCandidates.length; i += 1) {
              const candidateMode = modeCandidates[i];
              let attemptModeGuardMeta: string | null = null;
              const isImplicitDefaultSelection =
                guardEval.requestedModeId === null &&
                (guardEval.reason === "default_mode_interactive" ||
                  guardEval.reason === "implicit_default_mode_interactive");
              if (guardEval.outcome === "coerce") {
                if (candidateMode) {
                  attemptModeGuardMeta = JSON.stringify({
                    action: isImplicitDefaultSelection ? "default_selected" : "coerced",
                    from: guardEval.requestedModeId ?? "default",
                    to: candidateMode,
                    botId: liveBot.id,
                  });
                } else {
                  attemptModeGuardMeta = JSON.stringify({
                    action: "fallback",
                    from: guardEval.requestedModeId ?? "default",
                    reason: "all_candidates_unsupported",
                    botId: liveBot.id,
                  });
                }
              } else if (guardEval.outcome === "warn") {
                attemptModeGuardMeta = JSON.stringify({
                  action: "warned",
                  modeId: guardEval.requestedModeId ?? "default",
                  botId: liveBot.id,
                });
              }
              const attemptRoutingMeta: AgentRoutingMetadata | null = routingDecision
                ? (() => {
                    const nextMeta: AgentRoutingMetadata = { ...routingDecision };
                    if (candidateMode) {
                      nextMeta.modeId = candidateMode;
                    } else {
                      delete nextMeta.modeId;
                    }
                    return nextMeta;
                  })()
                : null;
              const attemptMetadata: Record<string, string> = {
                [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: liveBot.id,
                ...(input.taskId ? { [TEAM_COLLAB_TASK_ID_META_KEY]: input.taskId } : {}),
                ...(input.allowInteractiveMode
                  ? { [TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]: "true" }
                  : {}),
                ...(attemptModeGuardMeta
                  ? { [TEAM_COLLAB_MODE_GUARD_META_KEY]: attemptModeGuardMeta }
                  : {}),
                ...(attemptRoutingMeta
                  ? { [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(attemptRoutingMeta) }
                  : {}),
              };
              try {
                createdHandle = await resolvedWs.wsRef.agents.create({
                  config: {
                    provider: providerSpec,
                    ...(candidateMode ? { modeId: candidateMode } : {}),
                    ...(effectiveThinkingOptionId
                      ? { thinkingOptionId: effectiveThinkingOptionId }
                      : {}),
                    ...(attemptSystemPrompt ? { systemPrompt: attemptSystemPrompt } : {}),
                  },
                  prompt: attemptPrompt,
                  background: false,
                  ...(Object.keys(mergedLabels).length > 0 ? { labels: mergedLabels } : {}),
                  metadata: attemptMetadata,
                  ...(input.title ? { title: input.title } : {}),
                });
                attemptAppliedMode = candidateMode;
                break;
              } catch (err) {
                if (
                  !candidateMode ||
                  !isUnsupportedModeError(err) ||
                  i === modeCandidates.length - 1
                ) {
                  lastModeErr = err;
                  break;
                }
                lastModeErr = err;
              }
            }
            if (!createdHandle) {
              createErr = lastModeErr ?? new Error("Failed to create dispatched agent");
            } else {
              if (reservationKey && routingFailover) {
                routingFailover.transferConcurrencySlot(reservationKey, createdHandle.id, {
                  snapshot: (createdHandle as { current?: () => unknown }).current?.(),
                });
              }
              handle = createdHandle;
              appliedMode = attemptAppliedMode;
              dispatch = memoryStore?.createBotDispatch({
                sourceBotId: liveBot.id,
                sourceThreadId: sourceThreadId ?? null,
                targetAgentId: handle.id,
                workspaceId: input.workspaceId,
                action: "create",
                notifyOnComplete: input.notifyOnComplete,
                promptPreview: input.prompt,
                taskId: input.taskId ?? null,
              });
            }
          } finally {
            if (!createdHandle && reservationKey && routingFailover) {
              routingFailover.releaseConcurrencySlot(reservationKey);
            }
            botTaskService?.endPluginDispatchCreate(input.workspaceId);
          }

          if (!createErr) {
            successfulHop = hop;
            break;
          }

          if (createdHandle?.id) {
            routingFailover?.releaseConcurrencySlot(createdHandle.id);
          }

          const errClass = classifyFailoverError(createErr);
          if (!activeModelRouter || !errClass.retryable) {
            throw createErr;
          }

          activeCircuitBreaker?.recordFailure(providerSpec, {
            kind: errClass.kind === "non_retryable" ? "availability" : errClass.kind,
            errorMessage: errClass.errorMessage,
            quotaResetAt: errClass.quotaResetAt,
          });
          if (createdHandle?.id) {
            const partialRef = context.paseo?.agents?.ref?.(createdHandle.id) as
              | { archive?: () => Promise<unknown> }
              | undefined;
            if (typeof partialRef?.archive === "function") {
              await partialRef.archive().catch(() => {});
            }
          }
          triedProviders.push(providerSpec);
          failoverReason = errClass.reason;

          if (hop === maxHops) {
            const exhaustedMsg = redactSecrets(
              `Routing failover exhausted after ${triedProviders.length} attempt(s) (${triedProviders.join(", ")}): ${errClass.errorMessage}`,
            );
            recordBotAudit(usageLedger, liveBot, {
              category: "policy_guard",
              action: "bot.routing.fallback",
              riskLevel: "medium",
              workspaceId: input.workspaceId,
              summary: exhaustedMsg,
              detail: redactSecrets(
                JSON.stringify({
                  plannedProvider,
                  triedProviders,
                  failoverHops: hop,
                  reason: failoverReason,
                  error: errClass.errorMessage,
                }),
              ),
            });
            appendTaskRoutingEvent(memoryStore, {
              taskId: input.taskId ?? null,
              botId: liveBot.id,
              summary: exhaustedMsg,
              detail: {
                plannedProvider,
                triedProviders,
                failoverHops: hop,
                reason: failoverReason,
                error: errClass.errorMessage,
              },
            });
            return {
              text: exhaustedMsg,
              isError: true,
            };
          }
        }

        const finalRoutingDecision: AgentRoutingMetadata | null = routingDecision
          ? (() => {
              const nextDecision: AgentRoutingMetadata = {
                ...routingDecision,
                failoverHops: successfulHop,
                relayDepth: 0,
              };
              if (appliedMode) {
                nextDecision.modeId = appliedMode;
              } else {
                delete nextDecision.modeId;
              }
              return nextDecision;
            })()
          : null;
        if (finalRoutingDecision && activeModelRouter) {
          activeModelRouter.registerActiveRouting(handle.id, finalRoutingDecision);
          routingFailover?.recordRelayDepth({ agentId: handle.id, depth: 0 });
          recordBotAudit(usageLedger, liveBot, {
            category: "workspace_lifecycle",
            action: "bot.routing.selected",
            riskLevel: "info",
            workspaceId: input.workspaceId,
            agentId: handle.id,
            summary: redactSecrets(formatRoutingDecisionSummary(finalRoutingDecision)),
            detail: redactSecrets(JSON.stringify(finalRoutingDecision)),
          });
          if (finalRoutingDecision.fallbackUsed || finalRoutingDecision.heterogeneousDegraded) {
            recordBotAudit(usageLedger, liveBot, {
              category: "policy_guard",
              action: "bot.routing.fallback",
              riskLevel: "medium",
              workspaceId: input.workspaceId,
              agentId: handle.id,
              summary: redactSecrets(
                successfulHop > 0
                  ? formatRoutingRelayHeadline(
                      finalRoutingDecision.plannedProvider,
                      finalRoutingDecision.actualProvider,
                      failoverReason ?? finalRoutingDecision.reason,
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
        if (guardEval.outcome === "coerce") {
          const isImplicitDefaultSelection =
            guardEval.requestedModeId === null &&
            (guardEval.reason === "default_mode_interactive" ||
              guardEval.reason === "implicit_default_mode_interactive");
          if (!appliedMode || !isImplicitDefaultSelection) {
            recordBotAudit(usageLedger, liveBot, {
              category: "policy_guard",
              action: appliedMode ? "bot.child_mode_guard.coerced" : "bot.child_mode_guard.warned",
              riskLevel: "medium",
              workspaceId: input.workspaceId,
              agentId: handle.id,
              summary: appliedMode
                ? `Coerced dispatch mode '${guardEval.requestedModeId ?? "default"}' -> '${appliedMode}' for bot '${liveBot.id}'`
                : `Fell back to provider default after unattended candidates were rejected for bot '${liveBot.id}' (requested '${guardEval.requestedModeId ?? "default"}')`,
            });
          }
        } else if (guardEval.outcome === "warn") {
          recordBotAudit(usageLedger, liveBot, {
            category: "policy_guard",
            action: "bot.child_mode_guard.warned",
            riskLevel: "medium",
            workspaceId: input.workspaceId,
            agentId: handle.id,
            summary: `Warned on interactive dispatch mode '${guardEval.requestedModeId ?? "default"}' for bot '${liveBot.id}' (${guardEval.reason})`,
          });
        }
        recordBotAudit(usageLedger, liveBot, {
          category: "workspace_lifecycle",
          action: "bot.dispatch_agent.create",
          riskLevel: "medium",
          workspaceId: input.workspaceId,
          agentId: handle.id,
          summary: `Bot '${liveBot.id}' started new agent ${handle.id} in workspace ${input.workspaceId}`,
        });
        const taskRes =
          botTaskService && dispatch
            ? await botTaskService.ensureTaskForDispatch({
                bot: liveBot,
                dispatchId: dispatch.dispatchId,
                promptPreview: input.prompt,
                requestedTitle: input.taskTitle ?? input.title ?? null,
                paseo: context.paseo as never,
              })
            : null;
        const effectiveTaskId = taskRes?.taskId ?? input.taskId ?? null;
        if (finalRoutingDecision && successfulHop > 0 && effectiveTaskId) {
          appendTaskRoutingEvent(memoryStore, {
            taskId: effectiveTaskId,
            botId: liveBot.id,
            summary: formatRoutingRelayHeadline(
              finalRoutingDecision.plannedProvider,
              finalRoutingDecision.actualProvider,
              failoverReason ?? "availability",
            ),
            detail: {
              plannedProvider: finalRoutingDecision.plannedProvider,
              actualProvider: finalRoutingDecision.actualProvider,
              agentId: handle.id,
              workspaceId: input.workspaceId,
              triedProviders,
              failoverHops: successfulHop,
              reason: failoverReason ?? "availability",
            },
          });
        }
        await botTaskService?.ensureWorkspaceDispatchedBotMetadata({
          workspaceId: input.workspaceId,
          bot: liveBot,
          source: "dispatch",
          hostId,
          paseo: context.paseo as never,
        });
        if (
          routingFailover &&
          activeModelRouter &&
          finalRoutingDecision &&
          getHostModelRoutingSettings?.()?.enabled !== false &&
          successfulHop < MAX_DISPATCH_FAILOVER_HOPS
        ) {
          armDispatchFirstByteWatch({
            watchedAgentId: handle.id,
            currentProvider: finalRoutingDecision.actualProvider,
            plannedProvider: finalRoutingDecision.plannedProvider,
            triedProviders,
            hop: successfulHop,
            timeoutSec:
              finalRoutingDecision.firstByteTimeoutSec ??
              resolveDefaultFirstByteTimeoutSec(finalRoutingDecision.presetId),
            dispatchId: dispatch?.dispatchId ?? null,
            taskId: effectiveTaskId,
            workspaceId: input.workspaceId,
            cwd: cwdPath,
            wsRef: resolvedWs.wsRef as unknown as DispatchFirstByteWatchParams["wsRef"],
            paseo: context.paseo,
            getLiveBot,
            sourceThreadId: sourceThreadId ?? null,
            prompt: input.prompt,
            systemPrompt: input.systemPrompt,
            labels: {
              ...input.labels,
              ...(parentAgentId ? { "paseo.parent-agent-id": parentAgentId } : {}),
            },
            modeId: input.modeId,
            thinkingOptionId: input.thinkingOptionId,
            allowInteractiveMode: input.allowInteractiveMode === true,
            profile: input.profile,
            risk: input.risk,
            targetPaths: input.targetPaths,
            producerProvider: input.producerProvider,
            producerFamily: input.producerFamily,
            readonly: input.readonly,
            leaf: input.leaf,
            lazyToolConfig: input.lazyToolConfig,
            requiredCaps: input.requiredCaps,
            title: input.title,
            notifyOnComplete: input.notifyOnComplete,
            fallbackBotProvider,
            activeModelRouter,
            activeCircuitBreaker,
            routingFailover,
            memoryStore,
            usageLedger,
            botTaskService,
            hostId,
          });
        }
        const routingSummaryText = finalRoutingDecision
          ? `\n${formatRoutingDecisionSummary(finalRoutingDecision)}`
          : "";
        return {
          text: `Created agent '${handle.id}' in workspace '${input.workspaceId}'${taskRes ? ` (taskId=${taskRes.taskId})` : ""}.${routingSummaryText}`,
          structuredContent: {
            action: "create",
            agentId: handle.id,
            workspaceId: input.workspaceId,
            ...(dispatch
              ? { dispatchId: dispatch.dispatchId, notifyOnComplete: dispatch.notifyOnComplete }
              : {}),
            ...(taskRes ? { taskId: taskRes.taskId, taskAutoCreated: taskRes.autoCreated } : {}),
            ...(finalRoutingDecision ? { routing: finalRoutingDecision } : {}),
          },
        };
      },
    });

    const handoffWorkspaceTool = defineAgentTool({
      name: "bot_handoff_workspace",
      title: "Handoff Workspace to Member or Team",
      description:
        "Assign or hand off a workspace to a @member or @team:<slug> pending pool with audit tracking.",
      input: z.object({
        workspaceId: z.string().trim().min(1),
        targetKind: z.enum(["member", "team"]),
        targetMemberId: z.string().trim().min(1).optional(),
        targetTeamSlug: z.string().trim().min(1).optional(),
        note: z.string().trim().max(500).optional(),
        taskId: BotTaskIdSchema.optional(),
        interruptRunning: z.boolean().default(false),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input, context) => {
        if (!attributionGuard || !usageLedger) {
          return { text: "Handoff subsystems are unavailable in this runtime.", isError: true };
        }
        const liveBot = getLiveBot();
        const gateErr = getConfirmGateError(liveBot, input.confirmed, botStore);
        if (gateErr) {
          return gateErr;
        }
        if (input.taskId && botTaskService) {
          try {
            botTaskService.assertBotCanBindTask(liveBot, input.taskId);
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        }
        if (input.targetKind === "member" && !input.targetMemberId) {
          return { text: "targetMemberId is required when targetKind='member'.", isError: true };
        }
        if (input.targetKind === "team" && !input.targetTeamSlug) {
          return { text: "targetTeamSlug is required when targetKind='team'.", isError: true };
        }

        const resolvedWs = await resolveAllowedWorkspace(context.paseo, liveBot, input.workspaceId);
        if (!resolvedWs.ok) {
          return resolvedWs.error;
        }
        const { wsLike } = resolvedWs;
        const previousOwner = parseWorkspaceOwnerMetadata(wsLike.metadata);
        const triggeredBy = options.triggeredByMemberId?.trim() || null;
        const mutatesMemberOwnership =
          previousOwner?.kind === "member" &&
          (input.targetKind === "team" || input.targetMemberId !== previousOwner.id);
        if (mutatesMemberOwnership && (!triggeredBy || triggeredBy !== previousOwner.id)) {
          const targetDesc =
            input.targetKind === "team"
              ? `@team:${input.targetTeamSlug}`
              : `@${input.targetMemberId}`;
          return {
            text: `Refusing to hand off workspace '${input.workspaceId}' owned by @${previousOwner.id} to ${targetDesc}: bot_handoff_workspace requires triggeredByMemberId === '${previousOwner.id}' (current trigger: ${triggeredBy ? `@${triggeredBy}` : "none"}). Rebinding or releasing another member's workspace via bot tools is forbidden.`,
            isError: true,
          };
        }

        const sharedExecutor =
          executeWorkspaceHandoff ??
          (triageMonitor
            ? (req: ExecuteWorkspaceHandoffInput, paseo: PaseoApi) =>
                runSharedWorkspaceHandoff(req, {
                  paseo,
                  attributionGuard,
                  usageLedger,
                  triageMonitor,
                  getRosterMembers: getRosterMembers ?? (() => []),
                  hostId,
                  onWorkspaceMutated: (wsId, p) => onWorkspaceAssigned?.(wsId, p),
                })
            : null);

        if (sharedExecutor) {
          let execRes: Awaited<ReturnType<typeof runSharedWorkspaceHandoff>>;
          try {
            execRes = await sharedExecutor(
              {
                workspaceId: input.workspaceId,
                targetKind: input.targetKind,
                targetMemberId: input.targetMemberId ?? null,
                targetTeamId: input.targetTeamSlug ?? null,
                note: input.note ?? null,
                actorMemberId: triggeredBy,
                interruptRunning: input.interruptRunning,
                actorBot: { id: liveBot.id, name: liveBot.name },
              },
              context.paseo,
            );
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
          if (!execRes.ok) {
            return {
              text: `Handoff blocked: ${execRes.conflict?.message ?? "running agents or lock conflict"}`,
              isError: true,
              structuredContent: execRes,
            };
          }
          const finalHandoffId = execRes.event?.handoffId ?? null;
          const taskRes = botTaskService
            ? await botTaskService.ensureTaskForHandoff({
                bot: liveBot,
                sourceThreadId: sourceThreadId ?? null,
                handoff: {
                  workspaceId: input.workspaceId,
                  handoffId: finalHandoffId,
                  targetLabel: input.targetMemberId || input.targetTeamSlug || null,
                  summary: input.note ?? `Handed off workspace ${input.workspaceId}`,
                },
                requestedTaskId: input.taskId,
                paseo: context.paseo as never,
              })
            : null;
          await botTaskService?.ensureWorkspaceDispatchedBotMetadata({
            workspaceId: input.workspaceId,
            bot: liveBot,
            source: "handoff",
            hostId,
            paseo: context.paseo as never,
          });
          return {
            text: `Handed off workspace '${input.workspaceId}' (handoffId: ${finalHandoffId ?? "-"}${taskRes ? `, taskId: ${taskRes.taskId}` : ""}).`,
            structuredContent: {
              ok: true,
              handoffId: finalHandoffId,
              ...(taskRes ? { taskId: taskRes.taskId, taskAutoCreated: taskRes.autoCreated } : {}),
              owner: execRes.owner,
              pendingTeam: execRes.pendingTeam,
              mirrorSynced: execRes.mirrorSynced,
              mirrorPath: execRes.mirrorPath,
              event: execRes.event,
            },
          };
        }

        const preservedFromOwnerId =
          previousOwner?.id && !previousOwner.id.startsWith("bot:") ? previousOwner.id : null;
        const preservedFromOwnerName = preservedFromOwnerId
          ? (previousOwner?.name ?? preservedFromOwnerId)
          : null;
        const handoffId = `hof_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
        let guardRes: Awaited<ReturnType<AttributionGuard["handoffWorkspace"]>>;
        try {
          guardRes = await attributionGuard.handoffWorkspace(
            {
              workspaceId: input.workspaceId,
              targetKind: input.targetKind,
              targetMemberId: input.targetMemberId ?? null,
              targetTeamId: input.targetTeamSlug ?? null,
              status: "handed_off",
              handoffId,
              fromOwnerId: preservedFromOwnerId,
              fromOwnerName: preservedFromOwnerName,
              fromTeamId: liveBot.teamSlug ?? null,
              actorMemberId: triggeredBy,
              interruptRunning: input.interruptRunning,
            },
            context.paseo,
          );
        } catch (err) {
          return {
            text: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
        if (!guardRes.ok) {
          return {
            text: `Handoff blocked: ${guardRes.conflict?.message ?? "running agents or lock conflict"}`,
            isError: true,
            structuredContent: guardRes,
          };
        }

        usageLedger.appendHandoffEvent({
          handoffId,
          workspaceId: input.workspaceId,
          actionKind: "handoff",
          status: "handed_off",
          fromOwnerId: preservedFromOwnerId,
          fromOwnerName: preservedFromOwnerName,
          fromTeamId: liveBot.teamSlug ?? null,
          toTargetKind: input.targetKind,
          toMemberId: input.targetKind === "member" ? (guardRes.owner?.id ?? null) : null,
          toMemberName: input.targetKind === "member" ? (guardRes.owner?.name ?? null) : null,
          toTeamId: input.targetKind === "team" ? (input.targetTeamSlug ?? null) : null,
          note: input.note ?? null,
          gitBranch: wsLike.branch ?? null,
        });

        usageLedger.recordAuditEvent({
          category: "handoff",
          action: "bot.handoff_workspace",
          riskLevel: input.interruptRunning ? "medium" : "info",
          actorSource: "system",
          actorId: `bot:${liveBot.id}`,
          actorName: liveBot.name,
          targetOwnerId: input.targetKind === "member" ? (guardRes.owner?.id ?? null) : null,
          workspaceId: input.workspaceId,
          summary: `Bot '${liveBot.id}' handed off workspace ${input.workspaceId}`,
          detail: input.note ?? null,
        });

        const taskRes = botTaskService
          ? await botTaskService.ensureTaskForHandoff({
              bot: liveBot,
              sourceThreadId: sourceThreadId ?? null,
              handoff: {
                workspaceId: input.workspaceId,
                handoffId,
                targetLabel: input.targetMemberId || input.targetTeamSlug || null,
                summary: input.note ?? `Handed off workspace ${input.workspaceId}`,
              },
              requestedTaskId: input.taskId,
              paseo: context.paseo as never,
            })
          : null;

        await botTaskService?.ensureWorkspaceDispatchedBotMetadata({
          workspaceId: input.workspaceId,
          bot: liveBot,
          source: "handoff",
          hostId,
          paseo: context.paseo as never,
        });

        return {
          text: `Handed off workspace '${input.workspaceId}' (handoffId: ${handoffId}${taskRes ? `, taskId: ${taskRes.taskId}` : ""}).`,
          structuredContent: {
            ok: true,
            handoffId,
            ...(taskRes ? { taskId: taskRes.taskId, taskAutoCreated: taskRes.autoCreated } : {}),
            owner: guardRes.owner,
          },
        };
      },
    });

    const createWorkspaceTool = defineAgentTool({
      name: "bot_create_workspace",
      title: "Create Team Workspace with Ownership",
      description:
        "Create a Paseo workspace (worktree or local directory) within the bot's project allowlist, assign initial owner via AttributionGuard, and write an audit log entry.",
      input: z.object({
        projectId: z.string().trim().min(1).optional(),
        path: z.string().trim().min(1).optional(),
        title: z.string().trim().min(1).max(120).optional(),
        isolation: z.enum(["worktree", "local"]).optional(),
        branchName: z.string().trim().min(1).max(120).optional(),
        baseBranch: z.string().trim().min(1).max(120).optional(),
        ownerMemberId: z.string().trim().min(1).nullable().optional(),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input, context) => {
        const liveBot = getLiveBot();
        const gateErr = getConfirmGateError(liveBot, input.confirmed, botStore);
        if (gateErr) {
          return gateErr;
        }
        if (!input.projectId && !input.path) {
          return { text: "Either projectId or path is required.", isError: true };
        }
        if (!context.paseo?.workspaces?.create) {
          return { text: "Workspaces API is unavailable on this host.", isError: true };
        }
        if (isManagedBotDirectory(input.path)) {
          return {
            text: "Refused: cannot create a workspace inside a managed Team Bot directory.",
            isError: true,
          };
        }

        let matchedProject:
          | { projectId: string; projectDisplayName?: string; projectRootPath?: string }
          | undefined;
        if (input.projectId && context.paseo.projects?.list) {
          const listed = await context.paseo.projects.list().catch(() => null);
          matchedProject = listed?.projects?.find((p) => p.projectId === input.projectId);
        }

        const candidatePath = input.path ?? matchedProject?.projectRootPath;
        if (isManagedBotDirectory(candidatePath)) {
          return {
            text: "Refused: cannot create a workspace inside a managed Team Bot directory.",
            isError: true,
          };
        }
        if (
          input.projectId &&
          !isProjectAllowedByGuardrails(liveBot.guardrails, [
            input.projectId,
            matchedProject?.projectDisplayName,
            matchedProject?.projectRootPath,
            matchedProject?.projectRootPath ? path.basename(matchedProject.projectRootPath) : null,
          ])
        ) {
          return {
            text: "Refused: target project or path is outside bot allowedProjectKeys.",
            isError: true,
          };
        }
        if (input.path) {
          if (matchedProject?.projectRootPath) {
            if (!isPathInsideRoot(input.path, matchedProject.projectRootPath)) {
              return {
                text: `Refused: path '${input.path}' is outside resolved project root '${matchedProject.projectRootPath}'.`,
                isError: true,
              };
            }
          } else if (
            !isProjectAllowedByGuardrails(liveBot.guardrails, [
              input.path,
              path.basename(input.path),
            ])
          ) {
            return {
              text: "Refused: target project or path is outside bot allowedProjectKeys.",
              isError: true,
            };
          }
        }

        let targetOwnerId: string | null = null;
        if (typeof input.ownerMemberId === "string" && input.ownerMemberId.trim()) {
          targetOwnerId = input.ownerMemberId.trim();
        } else if (liveBot.scope === "personal") {
          targetOwnerId = liveBot.ownerMemberId;
        } else if (liveBot.scope === "team") {
          const enabledMembers = (getRosterMembers?.() ?? [])
            .filter((m) => m.enabled !== false)
            .map((m) => m.id);
          const candidates = Array.from(new Set([...enabledMembers, SYSTEM_BOT_MEMBER_ID]));
          return {
            text: `ownerMemberId is required for team bots. Pass an explicit member ID or '${SYSTEM_BOT_MEMBER_ID}'. Allowed candidates: ${candidates.join(", ")}.`,
            isError: true,
          };
        }
        if (
          targetOwnerId &&
          attributionGuard &&
          targetOwnerId !== SYSTEM_BOT_MEMBER_ID &&
          typeof getRosterMembers === "function"
        ) {
          const roster = getRosterMembers();
          if (!roster.some((m) => m.id === targetOwnerId)) {
            return {
              text: `Unknown team member: ${targetOwnerId}`,
              isError: true,
            };
          }
        }

        const effectiveIsolation =
          input.isolation ?? (getPolicies?.().enforceWorktreeOnCreate ? "worktree" : "local");

        let source:
          | { kind: "directory"; path: string; projectId?: string }
          | {
              kind: "worktree";
              cwd?: string;
              projectId?: string;
              action?: "branch-off" | "checkout";
              refName?: string;
              baseBranch?: string;
              branchName?: string;
            };

        if (effectiveIsolation === "worktree") {
          source = {
            kind: "worktree",
            ...(input.projectId ? { projectId: input.projectId } : {}),
            ...(input.path ? { cwd: input.path } : {}),
            action: "branch-off",
            ...(input.branchName ? { branchName: input.branchName } : {}),
            ...(input.baseBranch
              ? { refName: input.baseBranch, baseBranch: input.baseBranch }
              : {}),
          };
        } else {
          const resolvedPath = candidatePath;
          if (!resolvedPath) {
            return {
              text: "Could not resolve local directory path from projectId; provide path explicitly or use isolation='worktree'.",
              isError: true,
            };
          }
          source = {
            kind: "directory",
            path: resolvedPath,
            ...(input.projectId ? { projectId: input.projectId } : {}),
          };
        }

        const handle = await context.paseo.workspaces.create({
          source,
          ...(input.title ? { title: input.title } : {}),
        });

        let assignedOwner: { id: string; name: string } | null = null;
        if (targetOwnerId && attributionGuard) {
          const assigned = await attributionGuard.assignWorkspaceOwner(
            { workspaceId: handle.id, memberId: targetOwnerId },
            context.paseo,
          );
          if (assigned.owner) {
            assignedOwner = { id: assigned.owner.id, name: assigned.owner.name };
            try {
              usageLedger?.recordWorkspaceHandoff({
                workspaceId: handle.id,
                previousOwner: null,
                currentOwner: assignedOwner,
                assignedAt: assigned.owner.assignedAt ?? new Date().toISOString(),
              });
            } catch {
              // Ignore handoff persistence error
            }
          }
          onWorkspaceAssigned?.(handle.id, context.paseo);
        }

        await botTaskService?.ensureWorkspaceDispatchedBotMetadata({
          workspaceId: handle.id,
          bot: liveBot,
          source: "create_workspace",
          hostId,
          paseo: context.paseo as never,
        });

        recordBotAudit(usageLedger, liveBot, {
          category: "workspace_lifecycle",
          action: "bot.create_workspace",
          riskLevel: "info",
          workspaceId: handle.id,
          targetOwnerId: assignedOwner?.id ?? null,
          targetOwnerName: assignedOwner?.name ?? null,
          summary: `Bot '${liveBot.id}' created ${effectiveIsolation} workspace ${handle.id}${
            assignedOwner ? ` for @${assignedOwner.id}` : ""
          }`,
        });

        return {
          text: JSON.stringify(
            {
              ok: true,
              workspaceId: handle.id,
              isolation: effectiveIsolation,
              owner: assignedOwner,
            },
            null,
            2,
          ),
          structuredContent: {
            ok: true,
            workspaceId: handle.id,
            isolation: effectiveIsolation,
            owner: assignedOwner,
          },
        };
      },
    });

    const assignWorkspaceTool = defineAgentTool({
      name: "bot_assign_workspace",
      title: "Assign Workspace Owner",
      description:
        "Assign or clear the owner of an existing non-bot Paseo workspace through AttributionGuard with Git identity configuration and audit logging.",
      input: z.object({
        workspaceId: z.string().trim().min(1),
        memberId: z.string().trim().min(1).nullable(),
        handoffFromMemberId: z.string().trim().min(1).nullable().optional(),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input, context) => {
        if (!attributionGuard) {
          return { text: "AttributionGuard is unavailable in this runtime.", isError: true };
        }
        const liveBot = getLiveBot();
        const gateErr = getConfirmGateError(liveBot, input.confirmed, botStore);
        if (gateErr) {
          return gateErr;
        }
        if (
          input.memberId &&
          input.memberId !== SYSTEM_BOT_MEMBER_ID &&
          typeof getRosterMembers === "function" &&
          !getRosterMembers().some((m) => m.id === input.memberId)
        ) {
          return {
            text: `Unknown team member: ${input.memberId}`,
            isError: true,
          };
        }
        const resolvedWs = await resolveAllowedWorkspace(context.paseo, liveBot, input.workspaceId);
        if (!resolvedWs.ok) {
          return resolvedWs.error;
        }
        const previousOwner = parseWorkspaceOwnerMetadata(resolvedWs.wsLike.metadata);
        const triggeredBy = options.triggeredByMemberId?.trim() || null;
        const explicitHandoffFrom = input.handoffFromMemberId?.trim() || null;
        if (explicitHandoffFrom !== null) {
          if (previousOwner?.kind === "member" && explicitHandoffFrom !== previousOwner.id) {
            return {
              text: `Refusing to assign workspace '${input.workspaceId}' owned by @${previousOwner.id}: handoffFromMemberId="${explicitHandoffFrom}" does not match current owner @${previousOwner.id}.`,
              isError: true,
            };
          }
          if (!previousOwner || previousOwner.kind !== "member") {
            const currentLabel = previousOwner ? `@${previousOwner.id}` : "unclaimed";
            return {
              text: `Refusing to assign workspace '${input.workspaceId}': handoffFromMemberId="${explicitHandoffFrom}" does not match current owner (${currentLabel}).`,
              isError: true,
            };
          }
        }
        if (previousOwner?.kind === "member" && previousOwner.id !== input.memberId) {
          if (!triggeredBy || triggeredBy !== previousOwner.id) {
            return {
              text: `Refusing to reassign workspace '${input.workspaceId}' owned by @${previousOwner.id}: bot_assign_workspace requires triggeredByMemberId === '${previousOwner.id}' (current trigger: ${triggeredBy ? `@${triggeredBy}` : "none"}). Rebinding another member's workspace to a third party is forbidden.`,
              isError: true,
            };
          }
        }
        let assigned: Awaited<ReturnType<AttributionGuard["assignWorkspaceOwner"]>>;
        try {
          assigned = await attributionGuard.assignWorkspaceOwner(
            {
              workspaceId: input.workspaceId,
              memberId: input.memberId,
              actorMemberId: triggeredBy,
              handoffFromMemberId:
                previousOwner?.kind === "member" && previousOwner.id === triggeredBy
                  ? (input.handoffFromMemberId ?? previousOwner.id)
                  : undefined,
              confirmed: input.confirmed,
            },
            context.paseo,
          );
        } catch (err) {
          return {
            text: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
        const prevId = previousOwner?.id ?? null;
        const nextId = assigned.owner?.id ?? null;
        if (prevId !== nextId) {
          try {
            usageLedger?.recordWorkspaceHandoff({
              workspaceId: input.workspaceId,
              previousOwner: previousOwner
                ? { id: previousOwner.id, name: previousOwner.name }
                : null,
              currentOwner: assigned.owner
                ? { id: assigned.owner.id, name: assigned.owner.name }
                : null,
              assignedAt: assigned.owner?.assignedAt ?? new Date().toISOString(),
            });
          } catch {
            // Ignore handoff persistence error
          }
        }
        const triggerLabel = triggeredBy ? ` (triggered by @${triggeredBy})` : "";
        recordBotAudit(usageLedger, liveBot, {
          category: "workspace_lifecycle",
          action: "bot.assign_workspace",
          riskLevel: prevId && prevId !== nextId ? "medium" : "info",
          workspaceId: input.workspaceId,
          targetOwnerId: nextId,
          targetOwnerName: assigned.owner?.name ?? null,
          summary: nextId
            ? `Bot '${liveBot.id}' assigned workspace ${input.workspaceId} from ${prevId ? `@${prevId}` : "unclaimed"} to @${nextId}${triggerLabel}`
            : `Bot '${liveBot.id}' cleared owner of workspace ${input.workspaceId} (was ${prevId ? `@${prevId}` : "unclaimed"})${triggerLabel}`,
        });
        onWorkspaceAssigned?.(input.workspaceId, context.paseo);

        return {
          text: JSON.stringify(
            {
              ok: true,
              workspaceId: input.workspaceId,
              owner: assigned.owner,
              gitConfigured: assigned.gitConfigured,
              isWorktree: assigned.isWorktree,
            },
            null,
            2,
          ),
          structuredContent: {
            ok: true,
            workspaceId: input.workspaceId,
            owner: assigned.owner,
            gitConfigured: assigned.gitConfigured,
            isWorktree: assigned.isWorktree,
          },
        };
      },
    });

    const stopAgentTool = defineAgentTool({
      name: "bot_stop_agent",
      title: "Stop Running Agent Turn",
      description:
        "Interrupt or cancel an active non-bot agent inside this bot's allowed workspace scope. Obeys writePolicy confirmation rules.",
      input: z.object({
        agentId: z.string().trim().min(1),
        reason: z.string().trim().max(500).optional(),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input, context) => {
        const liveBot = getLiveBot();
        const gateErr = getConfirmGateError(liveBot, input.confirmed, botStore);
        if (gateErr) {
          return gateErr;
        }
        if (!context.paseo?.agents?.ref) {
          return { text: "Agents API is unavailable on this host.", isError: true };
        }
        const ref = context.paseo.agents.ref(input.agentId);
        const refreshed = await ref.refresh().catch(() => null);
        const ag = refreshed?.agent ?? ref.current?.() ?? null;
        if (ag && isInternalBotAgentRecord(ag)) {
          return {
            text: "Refused: cannot stop another managed Team Bot.",
            isError: true,
          };
        }
        if (ag?.workspaceId) {
          const resolvedWs = await resolveAllowedWorkspace(context.paseo, liveBot, ag.workspaceId);
          if (!resolvedWs.ok) {
            return resolvedWs.error;
          }
          if (liveBot.scope === "personal") {
            const wsOwner = parseWorkspaceOwnerMetadata(resolvedWs.wsLike.metadata);
            if (wsOwner && wsOwner.id !== liveBot.ownerMemberId) {
              return {
                text: `Refused: workspace '${ag.workspaceId}' belongs to another member.`,
                isError: true,
              };
            }
          }
        } else if (ag) {
          const dirBase = ag.cwd ? path.basename(ag.cwd) : null;
          if (
            !isProjectAllowedByGuardrails(liveBot.guardrails, [ag.workspaceId, ag.cwd, dirBase])
          ) {
            return {
              text: `Refused: agent '${input.agentId}' is outside bot allowedProjectKeys.`,
              isError: true,
            };
          }
          if (liveBot.scope === "personal") {
            const agOwner = parseWorkspaceOwnerMetadata(ag.metadata);
            if (agOwner && agOwner.id !== liveBot.ownerMemberId) {
              return {
                text: `Refused: agent '${input.agentId}' belongs to another member.`,
                isError: true,
              };
            }
          }
        } else if (liveBot.guardrails.allowedProjectKeys.length > 0) {
          return {
            text: `Refused: cannot verify project scope for agent '${input.agentId}'.`,
            isError: true,
          };
        }

        const ctrl = ref as unknown as {
          stop?: () => Promise<unknown>;
          cancel?: () => Promise<unknown>;
        };
        if (typeof ctrl.stop === "function") {
          await ctrl.stop();
        } else if (typeof ctrl.cancel === "function") {
          await ctrl.cancel();
        } else {
          return {
            text: `Host agents API does not expose stop/cancel for agent '${input.agentId}'.`,
            isError: true,
          };
        }

        recordBotAudit(usageLedger, liveBot, {
          category: "workspace_lifecycle",
          action: "bot.stop_agent",
          riskLevel: "medium",
          workspaceId: ag?.workspaceId ?? null,
          agentId: input.agentId,
          summary: `Bot '${liveBot.id}' stopped agent ${input.agentId}`,
          detail: input.reason ?? null,
        });
        return {
          text: `Stopped agent '${input.agentId}'.`,
          structuredContent: {
            ok: true,
            agentId: input.agentId,
            workspaceId: ag?.workspaceId ?? null,
          },
        };
      },
    });

    const handoffAnnotateTool = defineAgentTool({
      name: "bot_handoff_annotate",
      title: "Add Workspace Handoff Annotation",
      description:
        "Attach a structured note, question, or action_required annotation to a workspace handoff and refresh .paseo/HANDOFF.md.",
      input: z.object({
        workspaceId: z.string().trim().min(1),
        anchorType: z.enum(["section", "file", "general"]).default("general"),
        anchorKey: z.string().trim().min(1).max(400).default("summary"),
        kind: z.enum(["action_required", "question", "note"]).default("note"),
        body: z.string().trim().min(1).max(1500),
        handoffId: z.string().trim().min(1).optional(),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input, context) => {
        if (!usageLedger || !triageMonitor) {
          return {
            text: "Handoff annotation subsystems are unavailable in this runtime.",
            isError: true,
          };
        }
        const liveBot = getLiveBot();
        const gateErr = getConfirmGateError(liveBot, input.confirmed, botStore);
        if (gateErr) {
          return gateErr;
        }
        const resolvedWs = await resolveAllowedWorkspace(context.paseo, liveBot, input.workspaceId);
        if (!resolvedWs.ok) {
          return resolvedWs.error;
        }
        const runAnnotate =
          addWorkspaceHandoffAnnotation ??
          ((req: AddWorkspaceHandoffAnnotationInput, paseo: PaseoApi) =>
            runSharedWorkspaceHandoffAnnotation(req, {
              paseo,
              attributionGuard,
              usageLedger,
              triageMonitor,
              getRosterMembers: getRosterMembers ?? (() => []),
              onWorkspaceMutated: (wsId, p) => onWorkspaceAssigned?.(wsId, p),
            }));
        const res = await runAnnotate(
          {
            workspaceId: input.workspaceId,
            handoffId: input.handoffId ?? null,
            anchorType: input.anchorType,
            anchorKey: input.anchorKey,
            kind: input.kind,
            body: input.body,
            authorId: `bot:${liveBot.id}`,
            authorName: liveBot.name,
            actorBot: { id: liveBot.id, name: liveBot.name },
          },
          context.paseo,
        );
        return {
          text: `Added ${res.annotation.kind} handoff annotation on workspace '${input.workspaceId}' (open action_required: ${res.openActionRequiredCount}).`,
          structuredContent: res,
        };
      },
    });

    const checkLeafBlocked = (
      toolName: string,
      liveBot: BotDefinition,
      context: { agent?: unknown; paseo?: PaseoApi | null },
      workspaceId?: string | null,
    ): { text: string; isError: true } | null => {
      const callerId =
        (context.agent as { id?: string } | undefined)?.id?.trim() ||
        (sourceThreadId ? memoryStore?.getThread(sourceThreadId)?.agentId?.trim() : "") ||
        null;
      const callerSnap =
        callerId && context.paseo?.agents?.ref
          ? (context.paseo.agents.ref(callerId).current?.() ?? null)
          : null;
      const callerRec = context.agent as
        | {
            env?: Readonly<Record<string, string | undefined>>;
            metadata?: unknown;
            labels?: Readonly<Record<string, string | undefined>>;
          }
        | undefined;
      if (
        isCallerMarkedDispatchLeaf({
          agentId: callerId,
          env:
            callerRec?.env ??
            (callerSnap as { env?: Readonly<Record<string, string | undefined>> } | null)?.env,
          metadata: callerRec?.metadata ?? callerSnap?.metadata,
          labels: callerRec?.labels ?? callerSnap?.labels,
          modelRouter,
        })
      ) {
        recordBotAudit(usageLedger, liveBot, {
          category: "policy_guard",
          action: "bot.dispatch.leaf_blocked",
          riskLevel: "medium",
          workspaceId: workspaceId ?? null,
          agentId: callerId,
          summary: `Blocked ${toolName} from leaf agent '${callerId ?? "unknown"}'`,
        });
        return {
          text: `Refused: leaf dispatched agents are forbidden from calling ${toolName}.`,
          isError: true,
        };
      }
      return null;
    };

    const switchModelTierTool = defineAgentTool({
      name: "bot_switch_model_tier",
      title: "Switch Agent Model Tier or Profile",
      description:
        "Switch a managed bot thread or dispatched child agent to a different profile, provider, or tier (in-place for same provider, rollover/relay across providers) without modifying BotDefinition defaults.",
      input: z.object({
        targetAgentId: z.string().trim().min(1).optional(),
        profile: z.string().trim().min(1).max(64).optional(),
        provider: z.string().trim().min(1).max(160).optional(),
        tier: RoutingTierSchema.optional(),
        thinkingOptionId: z.string().trim().min(1).max(64).nullable().optional(),
        reason: z.string().trim().max(240).optional(),
        taskId: BotTaskIdSchema.optional(),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input, context) => {
        const liveBot = getLiveBot();
        const leafErr = checkLeafBlocked("bot_switch_model_tier", liveBot, context);
        if (leafErr) {
          return leafErr;
        }
        const gateErr = getConfirmGateError(liveBot, input.confirmed, botStore);
        if (gateErr) {
          return gateErr;
        }
        if (!input.profile?.trim() && !input.provider?.trim() && !input.tier) {
          return {
            text: "Provide at least one of profile, provider, or tier.",
            isError: true,
          };
        }
        if (input.taskId && botTaskService) {
          try {
            botTaskService.assertBotCanBindTask(liveBot, input.taskId);
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        }
        if (!switchAgentModelTier) {
          return {
            text: "Model tier switching is unavailable in this runtime.",
            isError: true,
          };
        }
        const targetAgentId =
          input.targetAgentId?.trim() ||
          context.agent?.id?.trim() ||
          (sourceThreadId ? memoryStore?.getThread(sourceThreadId)?.agentId?.trim() : "") ||
          "";
        if (!targetAgentId) {
          return {
            text: "targetAgentId is required when no caller agent session is present.",
            isError: true,
          };
        }
        const res = await switchAgentModelTier(
          {
            targetAgentId,
            profile: input.profile ?? null,
            provider: input.provider ?? null,
            tier: input.tier ?? null,
            thinkingOptionId: input.thinkingOptionId,
            reason: input.reason ?? null,
            taskId: input.taskId ?? null,
          },
          context.paseo,
        );
        if (!res.ok) {
          return {
            text: res.error ?? `Model switch failed (${res.reason ?? "unknown"}).`,
            structuredContent: res,
            isError: true,
          };
        }
        return {
          text:
            res.headline ??
            `Switched agent '${targetAgentId}' (${res.mode}: ${res.fromProvider ?? "unknown"} -> ${res.toProvider ?? "unknown"}).`,
          structuredContent: res,
        };
      },
    });

    const escalateTaskTool = defineAgentTool({
      name: "bot_escalate_task",
      title: "Escalate Stuck Task",
      description:
        "Escalate a stuck or failing task within daily budget and maxAutoStepsPerTask guardrails using either a read-only 'advisor' session or a writable 'takeover' session (archives the old session first).",
      input: z.object({
        taskId: BotTaskIdSchema,
        mode: RoutingEscalationModeSchema.default("advisor"),
        targetAgentId: z.string().trim().min(1).optional(),
        targetProvider: z.string().trim().min(1).max(160).optional(),
        goalAndAcceptance: z.string().trim().max(2000).optional(),
        verifiedFacts: z.string().trim().max(2000).optional(),
        failedAttempts: z.string().trim().max(2000).optional(),
        currentBlocker: z.string().trim().min(1).max(1200),
        confirmed: z.boolean().default(false),
      }),
      execute: async (input, context) => {
        const liveBot = getLiveBot();
        const leafErr = checkLeafBlocked("bot_escalate_task", liveBot, context);
        if (leafErr) {
          return leafErr;
        }
        const gateErr = getConfirmGateError(liveBot, input.confirmed, botStore);
        if (gateErr) {
          return gateErr;
        }
        if (botTaskService) {
          try {
            botTaskService.assertBotCanBindTask(liveBot, input.taskId);
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        }
        if (!routingEscalation) {
          return {
            text: "Task escalation service is unavailable in this runtime.",
            isError: true,
          };
        }
        type EscalationSourceSnap = {
          workspaceId?: string | null;
          cwd?: string | null;
          metadata?: unknown;
          provider?: string | null;
        };
        const sourceAgentId = input.targetAgentId?.trim() || null;
        let sourceSnap: EscalationSourceSnap | null = null;
        if (sourceAgentId) {
          const threadByAgent = memoryStore?.getThreadByAgentId(sourceAgentId) ?? null;
          if (threadByAgent && threadByAgent.botId !== liveBot.id) {
            return {
              text: `Refused: targetAgentId '${sourceAgentId}' belongs to another managed bot.`,
              isError: true,
            };
          }
          if (context.paseo?.agents?.ref) {
            const ref = context.paseo.agents.ref(sourceAgentId);
            const refreshedRaw = await ref.refresh?.().catch(() => null);
            const refreshedAgent =
              refreshedRaw && typeof refreshedRaw === "object" && "agent" in refreshedRaw
                ? (refreshedRaw as { agent?: unknown }).agent
                : refreshedRaw;
            sourceSnap = (refreshedAgent ?? ref.current?.() ?? null) as EscalationSourceSnap | null;
          }
          const managedMeta = parseManagedBotMetadata(sourceSnap?.metadata);
          if (managedMeta && managedMeta.botId !== liveBot.id) {
            return {
              text: `Refused: targetAgentId '${sourceAgentId}' belongs to another managed bot.`,
              isError: true,
            };
          }
          if (!threadByAgent && !managedMeta && liveBot.guardrails.allowedProjectKeys.length > 0) {
            if (!sourceSnap) {
              return {
                text: `Refused: cannot verify workspace allowlist for targetAgentId '${sourceAgentId}'.`,
                isError: true,
              };
            }
            const wsId = sourceSnap.workspaceId?.trim() || null;
            let projectCandidates: Array<string | null | undefined> = [
              wsId,
              sourceSnap.cwd,
              sourceSnap.cwd ? path.basename(sourceSnap.cwd) : null,
            ];
            if (wsId && context.paseo?.workspaces?.ref) {
              const wsRef = context.paseo.workspaces.ref(wsId);
              const wsSnap =
                (await wsRef.refresh?.().catch(() => null)) ?? wsRef.current?.() ?? null;
              if (wsSnap) {
                const wsRec = wsSnap as {
                  id?: string | null;
                  projectId?: string | null;
                  projectName?: string | null;
                  projectDisplayName?: string | null;
                  workspaceDirectory?: string | null;
                  projectRootPath?: string | null;
                };
                const wsDir =
                  wsRec.workspaceDirectory ?? wsRec.projectRootPath ?? sourceSnap.cwd ?? null;
                projectCandidates = [
                  wsRec.id ?? wsId,
                  wsRec.projectId,
                  wsRec.projectName,
                  wsRec.projectDisplayName,
                  wsDir,
                  wsDir ? path.basename(wsDir) : null,
                ];
              }
            }
            if (!isProjectAllowedByGuardrails(liveBot.guardrails, projectCandidates)) {
              return {
                text: `Refused: targetAgentId '${sourceAgentId}' is outside bot allowedProjectKeys.`,
                isError: true,
              };
            }
          }
        }
        const res = await routingEscalation.escalateTask({
          taskId: input.taskId,
          mode: input.mode,
          trigger: "manual_tool",
          botId: liveBot.id,
          sourceAgentId,
          workspaceId: sourceSnap?.workspaceId ?? null,
          cwd: sourceSnap?.cwd ?? null,
          sourceMetadata: sourceSnap?.metadata ?? null,
          sourceProvider: sourceSnap?.provider ?? null,
          explicitTargetProvider: input.targetProvider ?? null,
          goalAndAcceptance: input.goalAndAcceptance ?? null,
          verifiedFacts: input.verifiedFacts ?? null,
          failedAttempts: input.failedAttempts ?? null,
          currentBlocker: input.currentBlocker,
          paseo: context.paseo,
        });
        if (!res.escalated) {
          return {
            text: res.message ?? `Escalation refused (${res.reason ?? "unknown"}).`,
            structuredContent: res,
            isError: true,
          };
        }
        return {
          text:
            res.headline ??
            `Escalated task '${input.taskId}' via ${res.mode} to agent '${res.newAgentId ?? "unknown"}'.`,
          structuredContent: res,
        };
      },
    });

    tools.push(
      listWorkspacesTool,
      listAgentsTool,
      dispatchAgentTool,
      stopAgentTool,
      handoffWorkspaceTool,
      handoffAnnotateTool,
      createWorkspaceTool,
      assignWorkspaceTool,
      switchModelTierTool,
      escalateTaskTool,
    );
  }

  const MAX_WORKSPACE_LIST_PAGES = 20;

  const collectWorkspaceCandidatesById = async (
    paseo: PaseoApi | null | undefined,
    liveBot: BotDefinition,
  ): Promise<{
    listed: boolean;
    candidatesByWsId: Map<string, Array<string | null | undefined>>;
    allowedWorkspaceIds: Set<string>;
  }> => {
    const candidatesByWsId = new Map<string, Array<string | null | undefined>>();
    const allowedWorkspaceIds = new Set<string>();
    if (!paseo?.workspaces?.list) {
      return { listed: false, candidatesByWsId, allowedWorkspaceIds };
    }
    try {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (let page = 0; page < MAX_WORKSPACE_LIST_PAGES; page += 1) {
        const listRes = await paseo.workspaces.list(
          cursor ? { page: { limit: 200, cursor } } : { page: { limit: 200 } },
        );
        const entries = listRes?.entries ?? [];
        for (const ws of entries) {
          if (!ws?.id || isInternalBotWorkspaceRecord(ws)) continue;
          const candidates = getWorkspaceProjectCandidates(ws);
          candidatesByWsId.set(ws.id, candidates);
          if (isProjectAllowedByGuardrails(liveBot.guardrails, candidates)) {
            allowedWorkspaceIds.add(ws.id);
          }
        }
        const pageInfo = listRes?.pageInfo as
          | { hasNextPage?: boolean; endCursor?: string | null }
          | undefined;
        const nextCursor = pageInfo?.endCursor ?? undefined;
        if (!pageInfo?.hasNextPage || !nextCursor || seenCursors.has(nextCursor)) {
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      return { listed: true, candidatesByWsId, allowedWorkspaceIds };
    } catch {
      return {
        listed: false,
        candidatesByWsId: new Map(),
        allowedWorkspaceIds: new Set(),
      };
    }
  };

  if (enabledGroups.has("ops")) {
    const triageSummaryTool = defineAgentTool({
      name: "bot_triage_summary",
      title: "Inspect Live Triage Queue",
      description:
        "Inspect pending permissions, looping/stuck live issues, failed turns, and open handoffs within the bot's project allowlist.",
      input: z.object({
        maxItems: z.number().int().min(1).max(100).default(25),
      }),
      execute: async ({ maxItems }, context) => {
        if (!triageMonitor) {
          return { text: "TriageMonitor is unavailable in this runtime.", isError: true };
        }
        const liveBot = getLiveBot();
        const [snap, wsScope] = await Promise.all([
          triageMonitor.getSnapshot(
            {
              includeIdle: false,
              readerKey: `bot:${liveBot.id}`,
              memberId: liveBot.ownerMemberId,
            },
            context.paseo,
            hostId,
          ),
          collectWorkspaceCandidatesById(context.paseo, liveBot),
        ]);
        const isPersonal = liveBot.scope === "personal";
        const hasProjectScope = liveBot.guardrails.allowedProjectKeys.length > 0;
        const allFilteredItems = snap.items.filter((item) => {
          if (hasProjectScope) {
            const candidates = [
              ...(item.workspaceId ? (wsScope.candidatesByWsId.get(item.workspaceId) ?? []) : []),
              item.workspaceId,
              item.title,
              item.branch,
            ];
            if (!isProjectAllowedByGuardrails(liveBot.guardrails, candidates)) {
              return false;
            }
          }
          if (isPersonal && item.owner?.id !== liveBot.ownerMemberId) {
            return false;
          }
          return true;
        });
        const filteredItems = allFilteredItems.slice(0, maxItems);
        const allFilteredHandoffs = snap.handoffs.filter((h) => {
          if (hasProjectScope) {
            const candidates = [
              ...(wsScope.candidatesByWsId.get(h.workspaceId) ?? []),
              h.workspaceId,
              h.branch,
            ];
            if (!isProjectAllowedByGuardrails(liveBot.guardrails, candidates)) {
              return false;
            }
          }
          if (isPersonal && h.currentOwnerId && h.currentOwnerId !== liveBot.ownerMemberId) {
            return false;
          }
          return true;
        });
        const filteredHandoffs = allFilteredHandoffs.slice(0, maxItems);
        const totalItems = allFilteredItems.length;
        const totalHandoffs = allFilteredHandoffs.length;
        const truncated =
          totalItems > filteredItems.length || totalHandoffs > filteredHandoffs.length;

        const scopedCounts =
          isPersonal || hasProjectScope
            ? {
                permission: allFilteredItems.filter((i) => i.stage === "permission").length,
                question: allFilteredItems.filter((i) => i.stage === "question").length,
                error: allFilteredItems.filter((i) => i.stage === "error").length,
                liveIssue: allFilteredItems.filter((i) => i.stage === "live_issue").length,
                handoff: allFilteredItems.filter((i) => i.stage === "handoff").length,
                unread: allFilteredItems.filter((i) => i.stage === "unread").length,
                running: allFilteredItems.filter((i) => i.stage === "running").length,
                delegatedRunning: allFilteredItems.filter((i) => i.stage === "delegated_running")
                  .length,
                totalActionable: allFilteredItems.filter(
                  (i) => i.stage !== "idle" && i.stage !== "running",
                ).length,
              }
            : snap.counts;

        return {
          text: JSON.stringify(
            {
              counts: scopedCounts,
              totalItems,
              totalHandoffs,
              truncated,
              items: filteredItems,
              handoffs: filteredHandoffs,
            },
            null,
            2,
          ),
          structuredContent: {
            counts: scopedCounts,
            totalItems,
            totalHandoffs,
            truncated,
            items: filteredItems,
            handoffs: filteredHandoffs,
          },
        };
      },
    });

    const usageSummaryTool = defineAgentTool({
      name: "bot_usage_summary",
      title: "Query Usage Ledger Summary",
      description:
        "Query recent token usage and estimated USD spend from Team Collab UsageLedger for the last N days.",
      input: z.object({
        days: z.number().int().min(1).max(30).default(7),
        memberId: z.string().trim().min(1).optional(),
        workspaceId: z.string().trim().min(1).optional(),
        groupBy: z.enum(["member", "bot", "model"]).default("member"),
      }),
      execute: async ({ days, memberId, workspaceId, groupBy }, context) => {
        if (!usageLedger) {
          return { text: "UsageLedger is unavailable in this runtime.", isError: true };
        }
        const liveBot = getLiveBot();
        if (liveBot.scope === "personal" && memberId && memberId !== liveBot.ownerMemberId) {
          return {
            text: `Refused: personal bot can only query usage for owner '${liveBot.ownerMemberId}'.`,
            isError: true,
          };
        }
        if (workspaceId) {
          const resolvedWs = await resolveAllowedWorkspace(context.paseo, liveBot, workspaceId);
          if (!resolvedWs.ok) {
            return resolvedWs.error;
          }
        }
        const effectiveMemberId = liveBot.scope === "personal" ? liveBot.ownerMemberId : memberId;
        const { fromDate, toDate } = resolveLocalDateWindow(days);
        const rosterMembers = getRosterMembers?.();

        const hasProjectScope = !workspaceId && liveBot.guardrails.allowedProjectKeys.length > 0;
        const wsScope = hasProjectScope
          ? await collectWorkspaceCandidatesById(context.paseo, liveBot)
          : null;
        if (hasProjectScope && !wsScope?.listed) {
          return {
            text: "Refused: unable to verify allowedProjectKeys because workspaces.list is unavailable.",
            isError: true,
          };
        }

        let result: Awaited<ReturnType<UsageLedger["queryUsage"]>>;
        if (wsScope && wsScope.listed) {
          const allowedWsIds = Array.from(
            new Set([
              ...Array.from(wsScope.allowedWorkspaceIds).slice(0, 200),
              `bot:${liveBot.id}`,
            ]),
          );
          if (allowedWsIds.length === 1) {
            result = await usageLedger.queryUsage(
              {
                fromDate,
                toDate,
                ...(effectiveMemberId ? { memberId: effectiveMemberId } : {}),
                workspaceId: allowedWsIds[0],
                limitTurns: 25,
              },
              { rosterMembers },
            );
          } else {
            const perWs = await Promise.all(
              allowedWsIds.map((wsId) =>
                usageLedger.queryUsage(
                  {
                    fromDate,
                    toDate,
                    ...(effectiveMemberId ? { memberId: effectiveMemberId } : {}),
                    workspaceId: wsId,
                    limitTurns: 25,
                  },
                  { rosterMembers },
                ),
              ),
            );
            const first = perWs[0]!;
            const totals = { ...first.totals };
            const byMemberMap = new Map(first.byMember.map((m) => [m.ownerId, { ...m }]));
            const recentTurns = [...first.recentTurns];
            const byWorkspace = [...(first.byWorkspace ?? [])];
            const byModelMap = new Map<string, ModelUsageDetail>(
              (first.byModel ?? []).map((m) => [`${m.provider}::${m.model}`, { ...m }]),
            );
            for (let i = 1; i < perWs.length; i++) {
              const part = perWs[i]!;
              totals.turns += part.totals.turns;
              totals.completedTurns += part.totals.completedTurns;
              totals.failedTurns += part.totals.failedTurns;
              totals.inputTokens += part.totals.inputTokens;
              totals.cachedInputTokens += part.totals.cachedInputTokens;
              totals.outputTokens += part.totals.outputTokens;
              totals.totalCostUsd =
                Math.round((totals.totalCostUsd + part.totals.totalCostUsd) * 1e8) / 1e8;
              totals.durationMs += part.totals.durationMs;
              totals.commitCount += part.totals.commitCount;
              for (const m of part.byMember) {
                const existing = byMemberMap.get(m.ownerId);
                if (existing) {
                  existing.turns += m.turns;
                  existing.completedTurns += m.completedTurns;
                  existing.failedTurns += m.failedTurns;
                  existing.inputTokens += m.inputTokens;
                  existing.cachedInputTokens += m.cachedInputTokens;
                  existing.outputTokens += m.outputTokens;
                  existing.totalCostUsd =
                    Math.round((existing.totalCostUsd + m.totalCostUsd) * 1e8) / 1e8;
                  existing.durationMs += m.durationMs;
                  existing.commitCount += m.commitCount;
                } else {
                  byMemberMap.set(m.ownerId, { ...m });
                }
              }
              for (const m of part.byModel ?? []) {
                const key = `${m.provider}::${m.model}`;
                const existing = byModelMap.get(key);
                if (existing) {
                  existing.turns += m.turns;
                  existing.completedTurns += m.completedTurns;
                  existing.failedTurns += m.failedTurns;
                  existing.inputTokens += m.inputTokens;
                  existing.cachedInputTokens += m.cachedInputTokens;
                  existing.outputTokens += m.outputTokens;
                  existing.totalCostUsd =
                    Math.round((existing.totalCostUsd + m.totalCostUsd) * 1e8) / 1e8;
                  existing.durationMs += m.durationMs;
                } else {
                  byModelMap.set(key, { ...m });
                }
              }
              recentTurns.push(...part.recentTurns);
              if (part.byWorkspace) {
                byWorkspace.push(...part.byWorkspace);
              }
            }
            recentTurns.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
            result = {
              ...first,
              totals,
              byMember: Array.from(byMemberMap.values()),
              recentTurns: recentTurns.slice(0, 25),
              byWorkspace,
              byModel: Array.from(byModelMap.values()).sort(
                (a, b) =>
                  b.totalCostUsd - a.totalCostUsd ||
                  b.turns - a.turns ||
                  a.model.localeCompare(b.model),
              ),
            };
          }
        } else {
          result = await usageLedger.queryUsage(
            {
              fromDate,
              toDate,
              ...(effectiveMemberId ? { memberId: effectiveMemberId } : {}),
              ...(workspaceId ? { workspaceId } : {}),
              limitTurns: 25,
            },
            { rosterMembers },
          );
        }

        if (groupBy === "bot") {
          const byBotMap = new Map<
            string,
            {
              botId: string;
              turns: number;
              failedTurns: number;
              inputTokens: number;
              cachedInputTokens: number;
              outputTokens: number;
              totalCostUsd: number;
            }
          >();
          for (const ws of result.byWorkspace ?? []) {
            const botId =
              ws.workspaceId.startsWith("bot:") && ws.workspaceId.length > 4
                ? ws.workspaceId.slice(4)
                : "non-bot";
            const existing = byBotMap.get(botId);
            if (existing) {
              existing.turns += ws.turns;
              existing.failedTurns += ws.failedTurns;
              existing.inputTokens += ws.inputTokens;
              existing.cachedInputTokens += ws.cachedInputTokens;
              existing.outputTokens += ws.outputTokens;
              existing.totalCostUsd =
                Math.round((existing.totalCostUsd + ws.totalCostUsd) * 1e8) / 1e8;
            } else {
              byBotMap.set(botId, {
                botId,
                turns: ws.turns,
                failedTurns: ws.failedTurns,
                inputTokens: ws.inputTokens,
                cachedInputTokens: ws.cachedInputTokens,
                outputTokens: ws.outputTokens,
                totalCostUsd: ws.totalCostUsd,
              });
            }
          }
          const byBot = Array.from(byBotMap.values()).sort(
            (a, b) =>
              b.totalCostUsd - a.totalCostUsd ||
              b.turns - a.turns ||
              a.botId.localeCompare(b.botId),
          );
          return {
            text: JSON.stringify(
              {
                fromDate,
                toDate,
                groupBy,
                totals: result.totals,
                byBot,
              },
              null,
              2,
            ),
            structuredContent: {
              ...result,
              groupBy,
              byBot,
            },
          };
        }

        if (groupBy === "model") {
          const byModel = result.byModel ?? [];
          return {
            text: JSON.stringify(
              {
                fromDate,
                toDate,
                groupBy,
                totals: result.totals,
                byModel,
              },
              null,
              2,
            ),
            structuredContent: {
              ...result,
              groupBy,
            },
          };
        }

        return {
          text: JSON.stringify(
            {
              fromDate,
              toDate,
              totals: result.totals,
              byMember: result.byMember,
            },
            null,
            2,
          ),
          structuredContent: result,
        };
      },
    });

    const usageTurnsTool = defineAgentTool({
      name: "bot_usage_turns",
      title: "Query Usage Turn Events",
      description:
        "Query turn-level usage and outcome records from UsageLedger ordered by cost descending.",
      input: z.object({
        days: z.number().int().min(1).max(30).default(7),
        limit: z.number().int().min(1).max(200).default(50),
        minCostUsd: z.number().min(0).optional(),
        failedOnly: z.boolean().optional(),
      }),
      execute: async ({ days, limit, minCostUsd, failedOnly }, context) => {
        if (!usageLedger) {
          return { text: "UsageLedger is unavailable in this runtime.", isError: true };
        }
        const liveBot = getLiveBot();
        const effectiveMemberId = liveBot.scope === "personal" ? liveBot.ownerMemberId : undefined;
        const hasProjectScope = liveBot.guardrails.allowedProjectKeys.length > 0;
        const wsScope = hasProjectScope
          ? await collectWorkspaceCandidatesById(context.paseo, liveBot)
          : null;
        if (hasProjectScope && !wsScope?.listed) {
          return {
            text: "Refused: unable to verify allowedProjectKeys because workspaces.list is unavailable.",
            isError: true,
          };
        }

        let allowedWsIds: string[] | undefined;
        if (wsScope && wsScope.listed) {
          const wsSet = new Set(Array.from(wsScope.allowedWorkspaceIds).slice(0, 200));
          wsSet.add(`bot:${liveBot.id}`);
          allowedWsIds = Array.from(wsSet);
        }

        const { fromDate, toDate } = resolveLocalDateWindow(days);
        const res = usageLedger.queryUsageTurns({
          fromDate,
          toDate,
          ...(effectiveMemberId ? { memberId: effectiveMemberId } : {}),
          ...(allowedWsIds ? { workspaceIds: allowedWsIds } : {}),
          ...(minCostUsd !== undefined ? { minCostUsd } : {}),
          ...(failedOnly !== undefined ? { failedOnly } : {}),
          limit,
        });
        const payload = {
          days,
          fromDate,
          toDate,
          total: res.total,
          truncated: res.total > res.turns.length,
          turns: res.turns,
        };
        return {
          text: JSON.stringify(payload, null, 2),
          structuredContent: payload,
        };
      },
    });

    const auditRecentTool = defineAgentTool({
      name: "bot_audit_recent",
      title: "Query Recent Security & Audit Events",
      description:
        "Query recent permission decisions, policy guard blocks, handoffs, and budget alerts from UsageLedger.",
      input: z.object({
        limit: z.number().int().min(1).max(500).default(20),
        category: AuditCategorySchema.optional(),
        days: z.number().int().min(1).max(30).optional(),
        riskLevel: AuditRiskLevelSchema.optional(),
      }),
      execute: async ({ limit, category, days, riskLevel }, context) => {
        if (!usageLedger) {
          return { text: "UsageLedger is unavailable in this runtime.", isError: true };
        }
        const liveBot = getLiveBot();
        const isPersonal = liveBot.scope === "personal";
        const personalOwnerId = isPersonal ? liveBot.ownerMemberId : null;
        if (isPersonal && !personalOwnerId) {
          return { text: "Personal bot has no owner member configured.", isError: true };
        }
        const hasProjectScope = liveBot.guardrails.allowedProjectKeys.length > 0;
        const wsScope = hasProjectScope
          ? await collectWorkspaceCandidatesById(context.paseo, liveBot)
          : null;
        if (hasProjectScope && !wsScope?.listed) {
          return {
            text: "Refused: unable to verify allowedProjectKeys because workspaces.list is unavailable.",
            isError: true,
          };
        }
        const ownBotActorId = `bot:${liveBot.id}`;
        const dateWindow = days !== undefined ? resolveLocalDateWindow(days) : null;
        const res = usageLedger.queryAuditEvents({
          ...(personalOwnerId
            ? { memberId: personalOwnerId, additionalActorIds: [ownBotActorId] }
            : {}),
          ...(wsScope && wsScope.listed
            ? {
                workspaceIds: Array.from(new Set([...wsScope.allowedWorkspaceIds, ownBotActorId])),
                nullWorkspaceActorId: ownBotActorId,
              }
            : {}),
          ...(dateWindow ? { fromDate: dateWindow.fromDate, toDate: dateWindow.toDate } : {}),
          limit,
          offset: 0,
          ...(category ? { category } : {}),
          ...(riskLevel ? { riskLevel } : {}),
        });
        const windowFields = dateWindow
          ? { fromDate: dateWindow.fromDate, toDate: dateWindow.toDate }
          : {};
        return {
          text: JSON.stringify(
            {
              ...windowFields,
              totalCount: res.totalCount,
              hasMore: res.hasMore,
              countsByRisk: res.countsByRisk,
              truncated: res.hasMore,
              events: res.events,
            },
            null,
            2,
          ),
          structuredContent: {
            ...windowFields,
            ...res,
            truncated: res.hasMore,
          },
        };
      },
    });

    const inspectAgentTool = defineAgentTool({
      name: "bot_inspect_agent",
      title: "Inspect Non-Bot Agent Status & Recent Turns",
      description:
        "Read live status, workspace attribution, pending permission count, and recent turns for a non-bot agent inside this bot's allowed scope.",
      input: z.object({
        agentId: z.string().trim().min(1),
        recentTurns: z.number().int().min(1).max(20).default(5),
      }),
      execute: async ({ agentId, recentTurns }, context) => {
        if (!context.paseo?.agents?.ref) {
          return { text: "Agents API is unavailable on this host.", isError: true };
        }
        const liveBot = getLiveBot();
        const ref = context.paseo.agents.ref(agentId);
        const refreshed = await ref.refresh().catch(() => null);
        const ag = refreshed?.agent ?? ref.current?.() ?? null;
        if (!ag) {
          return { text: `Agent '${agentId}' was not found.`, isError: true };
        }
        if (isInternalBotAgentRecord(ag)) {
          return {
            text: "Refused: cannot inspect internal Team Bot sessions via bot_inspect_agent.",
            isError: true,
          };
        }
        const wsScope = await collectWorkspaceCandidatesById(context.paseo, liveBot);
        if (liveBot.guardrails.allowedProjectKeys.length > 0) {
          const candidates = [
            ...(ag.workspaceId ? (wsScope.candidatesByWsId.get(ag.workspaceId) ?? []) : []),
            ag.workspaceId,
            ag.cwd,
            ag.cwd ? path.basename(ag.cwd) : null,
          ];
          if (!isProjectAllowedByGuardrails(liveBot.guardrails, candidates)) {
            return {
              text: `Refused: agent '${agentId}' is outside bot allowedProjectKeys.`,
              isError: true,
            };
          }
        }
        let owner = parseWorkspaceOwnerMetadata(ag.metadata);
        if (!owner && ag.workspaceId && context.paseo.workspaces?.ref) {
          const wsRef = context.paseo.workspaces.ref(ag.workspaceId);
          const wsSnap = (await wsRef.refresh?.().catch(() => null)) ?? wsRef.current?.() ?? null;
          owner = parseWorkspaceOwnerMetadata(wsSnap?.metadata);
        }
        if (liveBot.scope === "personal" && owner && owner.id !== liveBot.ownerMemberId) {
          return {
            text: `Refused: agent '${agentId}' belongs to another member.`,
            isError: true,
          };
        }

        const turns: Array<{
          turnId: string | null;
          timestamp: string;
          outcome: string;
          resultSummary: string | null | undefined;
          stopKind: string;
        }> = [];
        if (usageLedger) {
          const usage = await usageLedger.queryUsage(
            {
              ...(ag.workspaceId ? { workspaceId: ag.workspaceId } : {}),
              ...(liveBot.scope === "personal" ? { memberId: liveBot.ownerMemberId } : {}),
              limitTurns: 50,
            },
            { rosterMembers: getRosterMembers?.() },
          );
          for (const turn of usage.recentTurns) {
            if (turn.agentId === agentId) {
              turns.push({
                turnId: turn.turnId,
                timestamp: turn.timestamp,
                outcome: turn.outcome,
                resultSummary: turn.resultSummary,
                stopKind: turn.stopKind ?? "unknown",
              });
              if (turns.length >= recentTurns) break;
            }
          }
        }

        const agRec = ag as unknown as {
          status?: string | null;
          pendingPermissions?: unknown[];
        };
        const payload = {
          agentId: ag.id,
          title: ag.title ?? null,
          status: agRec.status ?? null,
          workspaceId: ag.workspaceId ?? null,
          cwd: ag.cwd ?? null,
          ownerId: owner?.id ?? null,
          pendingPermissionCount: Array.isArray(agRec.pendingPermissions)
            ? agRec.pendingPermissions.length
            : 0,
          recentTurns: turns,
        };
        return {
          text: JSON.stringify(payload, null, 2),
          structuredContent: payload,
        };
      },
    });

    const triageAckTool = defineAgentTool({
      name: "bot_triage_ack",
      title: "Acknowledge or Snooze Triage Item",
      description:
        "Acknowledge a live issue, mark a triage item read, or snooze alerts for 1 hour within this bot's allowed scope.",
      input: z.object({
        agentId: z.string().trim().min(1),
        workspaceId: z.string().trim().min(1).optional(),
        action: z.enum(["ack", "read", "snooze_1h", "clear_snooze"]).default("ack"),
        ackIssueKey: z.string().trim().min(1).max(200).optional(),
      }),
      execute: async (input, context) => {
        if (!triageMonitor) {
          return { text: "TriageMonitor is unavailable in this runtime.", isError: true };
        }
        const liveBot = getLiveBot();
        if (input.workspaceId) {
          const resolvedWs = await resolveAllowedWorkspace(
            context.paseo,
            liveBot,
            input.workspaceId,
          );
          if (!resolvedWs.ok) {
            return resolvedWs.error;
          }
          if (liveBot.scope === "personal") {
            const wsOwner = parseWorkspaceOwnerMetadata(resolvedWs.wsLike.metadata);
            if (wsOwner && wsOwner.id !== liveBot.ownerMemberId) {
              return {
                text: `Refused: workspace '${input.workspaceId}' belongs to another member.`,
                isError: true,
              };
            }
          }
        } else if (context.paseo?.agents?.ref) {
          const ref = context.paseo.agents.ref(input.agentId);
          const refreshed = await ref.refresh().catch(() => null);
          const ag = refreshed?.agent ?? ref.current?.() ?? null;
          if (ag && isInternalBotAgentRecord(ag)) {
            return { text: "Refused: cannot acknowledge internal Team Bot agent.", isError: true };
          }
          if (liveBot.guardrails.allowedProjectKeys.length > 0 && ag) {
            const wsScope = await collectWorkspaceCandidatesById(context.paseo, liveBot);
            const candidates = [
              ...(ag.workspaceId ? (wsScope.candidatesByWsId.get(ag.workspaceId) ?? []) : []),
              ag.workspaceId,
              ag.cwd,
              ag.cwd ? path.basename(ag.cwd) : null,
            ];
            if (!isProjectAllowedByGuardrails(liveBot.guardrails, candidates)) {
              return {
                text: `Refused: agent '${input.agentId}' is outside bot allowedProjectKeys.`,
                isError: true,
              };
            }
          }
          if (liveBot.scope === "personal" && ag) {
            const agOwner = parseWorkspaceOwnerMetadata(ag.metadata);
            if (agOwner && agOwner.id !== liveBot.ownerMemberId) {
              return {
                text: `Refused: agent '${input.agentId}' belongs to another member.`,
                isError: true,
              };
            }
          }
        }

        const res = await triageMonitor.markRead(
          {
            readerKey: `bot:${liveBot.id}`,
            memberId: liveBot.ownerMemberId,
            agentId: input.agentId,
            workspaceId: input.workspaceId ?? null,
            action: input.action,
            ...(input.ackIssueKey ? { ackIssueKey: input.ackIssueKey } : {}),
          },
          context.paseo,
        );
        recordBotAudit(usageLedger, liveBot, {
          category: "workspace_lifecycle",
          action: "bot.triage_ack",
          riskLevel: "info",
          workspaceId: input.workspaceId ?? null,
          agentId: input.agentId,
          summary: `Bot '${liveBot.id}' updated triage state (${input.action}) for agent ${input.agentId}`,
        });
        return {
          text: `Updated triage status (${input.action}) for agent '${input.agentId}'.`,
          structuredContent: res,
        };
      },
    });

    tools.push(
      triageSummaryTool,
      inspectAgentTool,
      triageAckTool,
      usageSummaryTool,
      usageTurnsTool,
      auditRecentTool,
    );
  }

  if (enabledGroups.has("notify")) {
    const notifyTeammatesTool = defineAgentTool({
      name: "bot_notify_teammates",
      title: "Notify Teammates (In-App & Webhooks)",
      description:
        "Send a targeted Paseo in-app notification + sound alert to members or teams, and optionally dispatch outbound Webhook notifications.",
      input: z.object({
        targetMemberIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
        targetTeamSlugs: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
        title: z.string().trim().min(1).max(120),
        body: z.string().trim().min(1).max(1000),
        severity: z.enum(["info", "warning", "urgent"]).default("info"),
        workspaceId: z.string().trim().min(1).optional(),
        agentId: z.string().trim().min(1).optional(),
        sendWebhooks: z.boolean().default(false),
        webhookChannelIds: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
      }),
      execute: async (input) => {
        if (!botNotifier) {
          return { text: "BotNotifier is unavailable in this runtime.", isError: true };
        }
        const liveBot = getLiveBot();
        const res = await botNotifier.notifyTeammates({
          bot: liveBot,
          hostId,
          title: input.title,
          body: input.body,
          severity: input.severity,
          targetMemberIds: input.targetMemberIds,
          targetTeamSlugs: input.targetTeamSlugs,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          sendWebhooks: input.sendWebhooks,
          webhookChannelIds: input.webhookChannelIds,
        });
        try {
          usageLedger?.recordAuditEvent({
            category: "handoff",
            action: "bot.notify_teammates",
            riskLevel: input.severity === "urgent" ? "medium" : "info",
            actorSource: "system",
            actorId: `bot:${liveBot.id}`,
            actorName: liveBot.name,
            summary: `Bot '${liveBot.id}' notified teammates: ${input.title}`,
            detail: JSON.stringify({
              targetMemberIds: input.targetMemberIds ?? [],
              targetTeamSlugs: input.targetTeamSlugs ?? [],
              inAppSent: res.inAppSent,
              webhookCount: res.webhookResults.length,
            }),
          });
        } catch {
          // Ignore audit persistence failure
        }
        return {
          text: JSON.stringify(res, null, 2),
          structuredContent: res,
        };
      },
    });

    tools.push(notifyTeammatesTool);
  }

  if (usageLedger) {
    const workDigestTool = defineAgentTool({
      name: "bot_recent_work_digest",
      title: "Query Recent Work & Q&A Learning Digest",
      description:
        "Inspect recent user-agent conversation turns, repeated user corrections/failures, and permission patterns within this bot's permitted scope for memory & learning distillation.",
      input: z.object({
        days: z.number().int().min(1).max(30).default(7),
        maxItems: z.number().int().min(1).max(500).default(25),
        includeBotTurns: z.boolean().default(false),
      }),
      execute: async ({ days, maxItems, includeBotTurns }, context) => {
        const liveBot = getLiveBot();
        const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();

        let ownerId: string | null = null;
        let allowedOwnerIds: string[] | null = null;
        if (liveBot.scope === "personal") {
          ownerId = liveBot.ownerMemberId;
        } else if (liveBot.teamSlug) {
          const teamNeedle = liveBot.teamSlug.trim().toLowerCase();
          allowedOwnerIds = (getRosterMembers?.() ?? [])
            .filter((m) => (m.teams ?? []).some((t) => t.trim().toLowerCase() === teamNeedle))
            .map((m) => m.id.trim())
            .filter((id) => id.length > 0);
        }

        const ownBotWorkspaceId = `bot:${liveBot.id}`;
        const hasProjectScope = liveBot.guardrails.allowedProjectKeys.length > 0;
        const wsScope = hasProjectScope
          ? await collectWorkspaceCandidatesById(context?.paseo, liveBot)
          : null;
        // Fail closed when allowedProjectKeys cannot be verified against workspaces.list.
        let allowedWorkspaceIds: string[] | null = null;
        if (hasProjectScope) {
          allowedWorkspaceIds = wsScope?.listed
            ? Array.from(new Set([...wsScope.allowedWorkspaceIds, ownBotWorkspaceId]))
            : [ownBotWorkspaceId];
        }
        const allowedWorkspaceIdSet = allowedWorkspaceIds ? new Set(allowedWorkspaceIds) : null;

        const digestScope = {
          sinceIso,
          ...(ownerId ? { ownerId } : {}),
          ...(allowedOwnerIds ? { allowedOwnerIds } : {}),
          includeBotTurns,
          allowedBotWorkspaceId: ownBotWorkspaceId,
          ...(allowedWorkspaceIds ? { workspaceIds: allowedWorkspaceIds } : {}),
        };
        const rawTurns = usageLedger.queryWorkDigest({ ...digestScope, limit: maxItems * 2 });
        const turnsInWindow = usageLedger.countWorkDigest(digestScope);

        const scopedCandidates = allowedWorkspaceIdSet
          ? rawTurns.filter((row) => {
              const wsId = row.workspaceId?.trim() ?? "";
              return wsId.length > 0 && allowedWorkspaceIdSet.has(wsId);
            })
          : rawTurns;
        const truncated = turnsInWindow > maxItems || scopedCandidates.length > maxItems;
        const scopedTurns = scopedCandidates.slice(0, maxItems);

        const correctionsAndFailures = scopedTurns.filter(
          (row) =>
            row.outcome === "failed" ||
            row.stopKind !== "completed" ||
            Boolean(row.nudgeKind) ||
            Boolean(row.nudgeQuote),
        );

        const recentHighlights = scopedTurns.filter(
          (row) => row.outcome === "completed" && !row.nudgeKind,
        );

        const allowedSet = allowedOwnerIds ? new Set(allowedOwnerIds) : null;
        // Push ownership/team and workspace scoping into SQL so the scan window is spent on
        // in-scope events instead of being starved by site-wide latest N.
        const auditActorScope: {
          memberId?: string;
          allowedMemberIds?: readonly string[];
          additionalActorIds?: readonly string[];
        } = {};
        if (ownerId) {
          auditActorScope.memberId = ownerId;
          auditActorScope.additionalActorIds = [ownBotWorkspaceId];
        } else if (allowedOwnerIds !== null) {
          auditActorScope.allowedMemberIds = allowedOwnerIds;
          auditActorScope.additionalActorIds = [ownBotWorkspaceId];
        }
        const auditScope = {
          ...auditActorScope,
          ...(allowedWorkspaceIds
            ? {
                workspaceIds: allowedWorkspaceIds,
                nullWorkspaceActorId: ownBotWorkspaceId,
              }
            : {}),
          limit: 200,
        };
        const permQuery = usageLedger.queryAuditEvents({
          fromTimestamp: sinceIso,
          category: "permission",
          ...auditScope,
          offset: 0,
        });
        const guardQuery = usageLedger.queryAuditEvents({
          fromTimestamp: sinceIso,
          category: "policy_guard",
          ...auditScope,
          offset: 0,
        });
        const permissionEventsInWindow = permQuery.totalCount + guardQuery.totalCount;
        const permissionAudit = [...permQuery.events, ...guardQuery.events]
          .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
          .filter((ev) => {
            if (allowedWorkspaceIdSet) {
              const wsId = ev.workspaceId?.trim() ?? "";
              if (
                wsId.length > 0
                  ? !allowedWorkspaceIdSet.has(wsId)
                  : ev.actorId !== ownBotWorkspaceId
              ) {
                return false;
              }
            }
            if (ownerId) {
              return (
                ev.actorId === ownerId ||
                ev.actorId === ownBotWorkspaceId ||
                ev.targetOwnerId === ownerId
              );
            }
            if (allowedSet) {
              return (
                ev.actorId === ownBotWorkspaceId ||
                (ev.actorId !== null && allowedSet.has(ev.actorId)) ||
                (ev.targetOwnerId !== null && allowedSet.has(ev.targetOwnerId))
              );
            }
            return true;
          })
          .slice(0, 15)
          .map((ev) => ({
            timestamp: ev.timestamp,
            action: ev.action,
            riskLevel: ev.riskLevel,
            summary: ev.summary,
            detail: ev.detail,
          }));
        const permissionEventsTruncated = permissionEventsInWindow > permissionAudit.length;

        const payload = {
          windowDays: days,
          sinceIso,
          scope: liveBot.scope,
          truncated,
          permissionEventsTruncated,
          counts: {
            turnsScanned: scopedTurns.length,
            turnsInWindow,
            correctionsOrFailures: correctionsAndFailures.length,
            permissionEvents: permissionAudit.length,
            permissionEventsInWindow,
          },
          correctionsAndFailures,
          recentHighlights: recentHighlights.slice(0, 15),
          permissionPatterns: permissionAudit,
        };

        return {
          text: JSON.stringify(payload, null, 2),
          structuredContent: payload,
        };
      },
    });

    tools.push(workDigestTool);
  }

  if (botStore) {
    const knowledgeListTool = defineAgentTool({
      name: "bot_knowledge_list",
      title: "List Read-Only Knowledge Docs",
      description:
        "List available read-only reference documents across accessible layers (host, team, member, bot) with scope tags, titles, and when_to_use hints.",
      input: z.object({
        scope: BotKnowledgeScopeSchema.optional().describe(
          "Optional scope filter: 'host' (alias 'shared'), 'team', 'member', or 'bot'.",
        ),
        teamSlug: TeamSlugSchema.optional().describe(
          "Optional team slug filter when listing team-scoped knowledge.",
        ),
      }),
      execute: ({ scope, teamSlug }) => {
        const liveBot = getLiveBot();
        const mode = liveBot.knowledgePolicy?.mode ?? "local";
        if (mode === "hub") {
          return {
            text: "Knowledge mode is set to 'hub'; query your external knowledge MCP instead.",
            structuredContent: { docs: [] },
          };
        }
        const normalizedScope =
          scope !== undefined
            ? normalizeBotKnowledgeScope(scope as BotKnowledgeScopeInput)
            : undefined;
        const normalizedTeamSlug = teamSlug?.trim().toLowerCase();
        if (normalizedTeamSlug && normalizedScope && normalizedScope !== "team") {
          return {
            isError: true,
            text: "teamSlug filter is only valid when scope is omitted or 'team'.",
          };
        }
        const roster = getRosterMembers?.() ?? [];
        const { access, docs: allDocs } = listAccessibleKnowledgeForBot({
          bot: liveBot,
          botStore,
          roster,
        });

        if (normalizedScope === "host" && !access.allowHost) {
          return {
            isError: true,
            text: "Shared host knowledge is disabled for this bot.",
          };
        }
        if (normalizedScope === "member") {
          if (liveBot.scope === "team") {
            return {
              isError: true,
              text: "Team bots cannot access member-scoped knowledge.",
            };
          }
          if (!access.memberId) {
            return {
              isError: true,
              text: "Member knowledge is disabled or unavailable for this bot.",
            };
          }
        }
        if (normalizedScope === "team") {
          if (liveBot.scope === "team" && !liveBot.teamSlug) {
            return {
              isError: true,
              text: "Host-wide team bots (teamSlug=null) cannot access team-scoped knowledge.",
            };
          }
          if (liveBot.knowledgePolicy?.includeTeamKnowledge === false) {
            return {
              isError: true,
              text: "Team knowledge is disabled for this bot.",
            };
          }
        }
        if (normalizedTeamSlug && !access.teamSlugs.includes(normalizedTeamSlug)) {
          return {
            isError: true,
            text: `Team knowledge scope '${normalizedTeamSlug}' is not accessible to this bot.`,
          };
        }

        const filteredDocs = allDocs.filter((doc) => {
          if (normalizedScope && doc.scope !== normalizedScope) {
            return false;
          }
          if (normalizedTeamSlug) {
            return doc.scope === "team" && doc.scopeId === normalizedTeamSlug;
          }
          return true;
        });

        if (filteredDocs.length === 0) {
          return {
            text: "No local read-only knowledge documents found.",
            structuredContent: { docs: filteredDocs },
          };
        }
        const summary = filteredDocs.map((doc) => formatKnowledgeDocLine(doc)).join("\n");
        return { text: summary, structuredContent: { docs: filteredDocs } };
      },
    });

    const knowledgeReadTool = defineAgentTool({
      name: "bot_knowledge_read",
      title: "Read Knowledge Document",
      description:
        "Read a read-only reference document. Omit scope to resolve by priority (bot -> member -> team -> host), or specify scope ('host'/'shared', 'team', 'member', 'bot') and optional teamSlug.",
      input: z.object({
        scope: BotKnowledgeScopeSchema.optional().describe(
          "Optional scope ('host'/'shared', 'team', 'member', 'bot'). Omit to resolve in order: bot -> member -> team -> host.",
        ),
        teamSlug: TeamSlugSchema.optional().describe(
          "Optional team slug when reading from 'team' scope (required if multiple teams match the same path).",
        ),
        relPath: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("Relative path such as 'knowledge/architecture.md'."),
      }),
      execute: ({ scope, teamSlug, relPath }) => {
        const liveBot = getLiveBot();
        if ((liveBot.knowledgePolicy?.mode ?? "local") === "hub") {
          return {
            isError: true,
            text: "Local knowledge is disabled when knowledgePolicy.mode is 'hub'.",
          };
        }

        let normalizedPath: string;
        try {
          normalizedPath = normalizeKnowledgeRelPath(relPath);
        } catch (err) {
          return {
            isError: true,
            text: err instanceof Error ? err.message : String(err),
          };
        }

        const roster = getRosterMembers?.() ?? [];
        const access = resolveBotKnowledgeAccess({
          bot: liveBot,
          roster,
        });
        const normalizedTeamSlug = teamSlug?.trim().toLowerCase();
        let explicitScope: BotKnowledgeScope | undefined;
        if (scope !== undefined) {
          explicitScope = normalizeBotKnowledgeScope(scope as BotKnowledgeScopeInput);
        } else if (normalizedTeamSlug) {
          explicitScope = "team";
        }

        if (normalizedTeamSlug && explicitScope && explicitScope !== "team") {
          return {
            isError: true,
            text: "teamSlug is only valid when reading 'team'-scoped knowledge.",
          };
        }

        const readFromTeamLayer = () => {
          if (liveBot.scope === "team" && !liveBot.teamSlug) {
            return {
              error: "Host-wide team bots (teamSlug=null) cannot access team-scoped knowledge.",
            };
          }
          if (liveBot.knowledgePolicy?.includeTeamKnowledge === false) {
            return {
              error: "Team knowledge is disabled for this bot.",
            };
          }
          if (normalizedTeamSlug) {
            if (!access.teamSlugs.includes(normalizedTeamSlug)) {
              return {
                error: `Team knowledge scope '${normalizedTeamSlug}' is not accessible to this bot.`,
              };
            }
            const teamDoc = botStore.readKnowledgeDoc("team", normalizedPath, normalizedTeamSlug);
            if (!teamDoc) {
              return {
                error: `Knowledge document not found: [team:${normalizedTeamSlug}] ${normalizedPath}`,
              };
            }
            return { doc: teamDoc };
          }
          const matches = access.teamSlugs
            .map((slug) => botStore.readKnowledgeDoc("team", normalizedPath, slug))
            .filter((item): item is NonNullable<typeof item> => item !== null);
          if (matches.length === 1) {
            return { doc: matches[0]! };
          }
          if (matches.length > 1) {
            return {
              ambiguous: matches,
            };
          }
          return {
            error: `Knowledge document not found in accessible teams: ${normalizedPath}`,
          };
        };

        if (explicitScope !== undefined) {
          if (explicitScope === "host") {
            if (!access.allowHost) {
              return {
                isError: true,
                text: "Shared host knowledge is disabled for this bot.",
              };
            }
            const doc = botStore.readKnowledgeDoc("host", normalizedPath);
            if (!doc) {
              return {
                isError: true,
                text: `Knowledge document not found: [host] ${normalizedPath}`,
              };
            }
            return { text: doc.content, structuredContent: doc };
          }
          if (explicitScope === "member") {
            if (liveBot.scope === "team") {
              return {
                isError: true,
                text: "Team bots cannot access member-scoped knowledge.",
              };
            }
            if (!access.memberId) {
              return {
                isError: true,
                text: "Member knowledge is disabled or unavailable for this bot.",
              };
            }
            const doc = botStore.readKnowledgeDoc("member", normalizedPath, access.memberId);
            if (!doc) {
              return {
                isError: true,
                text: `Knowledge document not found: [member:@${access.memberId}] ${normalizedPath}`,
              };
            }
            return { text: doc.content, structuredContent: doc };
          }
          if (explicitScope === "team") {
            const teamRes = readFromTeamLayer();
            if ("doc" in teamRes && teamRes.doc) {
              return { text: teamRes.doc.content, structuredContent: teamRes.doc };
            }
            if ("ambiguous" in teamRes && teamRes.ambiguous) {
              const candidates = teamRes.ambiguous.map((item) => ({
                scope: "team" as const,
                teamSlug: item.scopeId,
                relPath: item.relPath,
                title: item.title,
              }));
              return {
                isError: true,
                text: `Ambiguous team knowledge path '${normalizedPath}' found in multiple teams (${candidates.map((c) => c.teamSlug).join(", ")}). Re-run bot_knowledge_read with explicit scope='team' and teamSlug.`,
                structuredContent: {
                  ambiguous: true,
                  scope: "team",
                  relPath: normalizedPath,
                  candidates,
                },
              };
            }
            return { isError: true, text: teamRes.error ?? "Team knowledge document not found." };
          }
          const botDoc = botStore.readKnowledgeDoc("bot", normalizedPath, liveBot.id);
          if (!botDoc) {
            return {
              isError: true,
              text: `Knowledge document not found: [bot] ${normalizedPath}`,
            };
          }
          return { text: botDoc.content, structuredContent: botDoc };
        }

        // Default resolution priority: bot -> member -> team -> host
        const botHit = botStore.readKnowledgeDoc("bot", normalizedPath, liveBot.id);
        if (botHit) {
          return { text: botHit.content, structuredContent: botHit };
        }
        if (access.memberId) {
          const memberHit = botStore.readKnowledgeDoc("member", normalizedPath, access.memberId);
          if (memberHit) {
            return { text: memberHit.content, structuredContent: memberHit };
          }
        }
        if (access.teamSlugs.length > 0) {
          const teamRes = readFromTeamLayer();
          if ("doc" in teamRes && teamRes.doc) {
            return { text: teamRes.doc.content, structuredContent: teamRes.doc };
          }
          if ("ambiguous" in teamRes && teamRes.ambiguous) {
            const candidates = teamRes.ambiguous.map((item) => ({
              scope: "team" as const,
              teamSlug: item.scopeId,
              relPath: item.relPath,
              title: item.title,
            }));
            return {
              isError: true,
              text: `Ambiguous team knowledge path '${normalizedPath}' found in multiple teams (${candidates.map((c) => c.teamSlug).join(", ")}). Re-run bot_knowledge_read with explicit scope='team' and teamSlug.`,
              structuredContent: {
                ambiguous: true,
                scope: "team",
                relPath: normalizedPath,
                candidates,
              },
            };
          }
        }
        if (access.allowHost) {
          const hostHit = botStore.readKnowledgeDoc("host", normalizedPath);
          if (hostHit) {
            return { text: hostHit.content, structuredContent: hostHit };
          }
        }
        return {
          isError: true,
          text: `Knowledge document not found: ${normalizedPath}`,
        };
      },
    });

    const skillReadTool = defineAgentTool({
      name: "bot_skill_read",
      title: "Read Private Skill Package",
      description:
        "Read a private skill package's SKILL.md or references/*.md file on demand, and inspect its bundle file list.",
      input: z.object({
        skillId: BotIdSchema,
        relPath: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Defaults to 'SKILL.md'. Pass 'references/<file>.md' to read a reference."),
      }),
      execute: ({ skillId, relPath }) => {
        const liveBot = getLiveBot();
        const targetRel = relPath?.trim() || "SKILL.md";
        if (targetRel === "SKILL.md") {
          const content = botStore.readPrivateSkill(liveBot.id, skillId);
          if (content === null) {
            return { isError: true, text: `Private skill not found: ${skillId}` };
          }
          const bundle = botStore.listPrivateSkillBundleFiles(liveBot.id, skillId);
          return {
            text: content,
            structuredContent: {
              skillId,
              relPath: "SKILL.md",
              content,
              ...bundle,
            },
          };
        }
        const normalizedRef = normalizeSkillReferenceRelPath(targetRel);
        const content = botStore.readPrivateSkillReference(liveBot.id, skillId, normalizedRef);
        if (content === null) {
          return {
            isError: true,
            text: `Skill reference not found: ${skillId}/${normalizedRef}`,
          };
        }
        return {
          text: content,
          structuredContent: {
            skillId,
            relPath: normalizedRef,
            content,
          },
        };
      },
    });

    tools.push(knowledgeListTool, knowledgeReadTool, skillReadTool);
  }

  if (botStore && memoryStore) {
    const proposeEvolutionTool = defineAgentTool({
      name: "bot_propose_evolution",
      title: "Propose SOUL, AGENTS, USER Override, Skill, or Knowledge Evolution",
      description:
        "Submit a complete replacement improvement to one of the 5 protected bot layers for human approval: soul (SOUL.md: identity/tone/values), agents (AGENTS.md: boot/collaboration/tool/output rules), user_override (USER.md: bot-private supplement/override to the inherited shared profile ONLY — never duplicate shared profile facts), private_skill (skills/<skillId>/SKILL.md or references/*.md: repeatable multi-step SOP, requires skillId), or knowledge (knowledge/<slug>.md: static reference doc). Shared profiles (profiles/members|teams) are human-owned and forbidden.",
      input: z.object({
        target: BotEvolutionTargetSchema.describe(
          "Single target layer: 'soul' (identity/tone/values ONLY), 'agents' (operating/collaboration/tool/output manual ONLY), 'user_override' (bot-private USER.md supplement/override to shared profile ONLY), 'private_skill' (repeatable SOP, requires skillId), or 'knowledge' (static read-only reference doc). Shared profiles/ are human-owned — never propose them.",
        ),
        skillId: BotIdSchema.optional(),
        scope: BotKnowledgeScopeSchema.optional().describe(
          "For target='knowledge' ONLY: 'bot' (default) or 'member' (personal bot proposing to its owner's member knowledge after owner approval). 'host'/'shared' and 'team' are forbidden.",
        ),
        targetPath: z
          .string()
          .trim()
          .max(200)
          .optional()
          .describe(
            "Optional relative path for target='knowledge' (e.g. 'knowledge/runbook.md') or target='private_skill' (e.g. 'references/guide.md'). scripts/ and profiles/ are forbidden.",
          ),
        title: z.string().trim().min(1).max(120),
        rationale: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .describe(
            "Why this improvement belongs in the chosen layer. For target='user_override', state why it is specific to this bot rather than the shared profile and confirm it does not duplicate facts already in the shared profile.",
          ),
        proposedMarkdown: z
          .string()
          .trim()
          .min(1)
          .max(65536)
          .describe(
            "Complete updated Markdown content to replace the target file (never submit partial diff snippets).",
          ),
      }),
      execute: async (input, context) => {
        const liveBot = getLiveBot();
        const rawTargetPath = input.targetPath?.trim() ?? "";
        if (
          rawTargetPath &&
          (/\bscripts(?:[\\/]|$)/i.test(rawTargetPath) ||
            /\bprofiles(?:[\\/]|$)/i.test(rawTargetPath) ||
            rawTargetPath.includes("..") ||
            rawTargetPath.includes("\0"))
        ) {
          return {
            text: "Refused: proposals targeting scripts/, shared profiles/, or parent paths are prohibited.",
            isError: true,
          };
        }

        if (input.scope !== undefined && input.target !== "knowledge") {
          return {
            text: "Refused: 'scope' is only supported when target='knowledge'.",
            isError: true,
          };
        }

        if (input.target === "private_skill" && !input.skillId) {
          return {
            text: "skillId is required when target='private_skill'.",
            isError: true,
          };
        }

        let resolvedTargetPath: string | null = null;
        if (input.target === "knowledge") {
          const proposalScope =
            input.scope !== undefined
              ? normalizeBotKnowledgeScope(input.scope as BotKnowledgeScopeInput)
              : "bot";
          if (proposalScope === "host" || proposalScope === "team") {
            return {
              text: `Refused: bots cannot propose '${proposalScope}' knowledge evolutions. Only 'bot' or (for personal bots) 'member' scope is allowed.`,
              isError: true,
            };
          }
          if (proposalScope === "member") {
            if (liveBot.scope !== "personal") {
              return {
                text: "Refused: team bots cannot propose 'member'-scoped knowledge evolutions.",
                isError: true,
              };
            }
            if (liveBot.knowledgePolicy?.includeMemberKnowledge === false) {
              return {
                text: "Refused: member knowledge is disabled for this bot.",
                isError: true,
              };
            }
            const roster = getRosterMembers?.() ?? [];
            if (roster.length > 0) {
              const ownerKey = liveBot.ownerMemberId.trim().toLowerCase();
              const owner = roster.find((m) => m.id.trim().toLowerCase() === ownerKey);
              if (!owner || owner.enabled === false) {
                return {
                  text: `Refused: owner '@${liveBot.ownerMemberId}' is not an enabled roster member.`,
                  isError: true,
                };
              }
            }
          }
          const fallbackSlug = input.title
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 48);
          const candidate = rawTargetPath || `knowledge/proposed-${fallbackSlug || "note"}.md`;
          try {
            const normalizedRel = normalizeKnowledgeRelPath(candidate);
            const lowerRel = normalizedRel.toLowerCase();
            if (
              lowerRel.startsWith("knowledge/members/") ||
              lowerRel.startsWith("knowledge/teams/") ||
              lowerRel.startsWith("knowledge/host/") ||
              lowerRel.startsWith("knowledge/shared/")
            ) {
              return {
                text: "Refused: do not pass scoped directory prefixes (members/teams/host/shared) inside targetPath; use 'scope' instead.",
                isError: true,
              };
            }
            resolvedTargetPath =
              proposalScope === "member"
                ? buildMemberKnowledgeEvolutionTargetPath(liveBot.ownerMemberId, normalizedRel)
                : normalizedRel;
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        } else if (
          input.target === "private_skill" &&
          rawTargetPath &&
          rawTargetPath !== "SKILL.md"
        ) {
          try {
            resolvedTargetPath = normalizeSkillReferenceRelPath(rawTargetPath);
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        }

        const normalizeEvolutionMarkdown = (value: string): string =>
          value.replace(/\r\n/g, "\n").trim();
        const proposedNormalized = normalizeEvolutionMarkdown(input.proposedMarkdown);
        const normalizedSkillId = input.target === "private_skill" ? (input.skillId ?? null) : null;

        const diskState = readEvolutionTargetDiskState(botStore, liveBot, {
          target: input.target,
          skillId: normalizedSkillId,
          targetPath: resolvedTargetPath,
        });
        const currentContent = diskState.content;
        let matchesDefaultTemplate = false;
        if (input.target === "agents" && !diskState.existed) {
          const defaultEn = normalizeEvolutionMarkdown(
            getDefaultAgentsMarkdown(liveBot.templateId, "en"),
          );
          const defaultZh = normalizeEvolutionMarkdown(
            getDefaultAgentsMarkdown(liveBot.templateId, "zh-CN"),
          );
          matchesDefaultTemplate =
            proposedNormalized === defaultEn || proposedNormalized === defaultZh;
        }
        const currentNormalized = normalizeEvolutionMarkdown(currentContent);
        if (
          matchesDefaultTemplate ||
          (currentNormalized && currentNormalized === proposedNormalized)
        ) {
          return {
            text: "No-op proposal: proposedMarkdown matches the current file content.",
            isError: true,
          };
        }

        const existingPending = memoryStore
          .listEvolutionProposals(liveBot.id, { status: "pending", limit: 30 })
          .find(
            (p) =>
              p.target === input.target &&
              (p.skillId ?? null) === normalizedSkillId &&
              (p.targetPath ?? null) === resolvedTargetPath &&
              normalizeEvolutionMarkdown(p.proposedMarkdown) === proposedNormalized,
          );
        if (existingPending) {
          return {
            text: JSON.stringify(
              {
                ok: true,
                deduplicated: true,
                proposalId: existingPending.proposalId,
                status: existingPending.status,
                note: "An identical pending evolution proposal already exists.",
              },
              null,
              2,
            ),
            structuredContent: { ok: true, deduplicated: true, proposal: existingPending },
          };
        }

        const pendingCount = memoryStore.countPendingEvolutionProposals(liveBot.id);
        if (pendingCount >= 20) {
          return {
            text: "Pending evolution proposal limit reached (max 20 pending proposals per bot). Wait for user review first.",
            isError: true,
          };
        }
        const agentMeta = (context?.agent as { metadata?: Record<string, unknown> } | undefined)
          ?.metadata;
        const agentLabels = (context?.agent as { labels?: Record<string, unknown> } | undefined)
          ?.labels;
        const resolvedSourceThreadId =
          sourceThreadId?.trim() ||
          (typeof agentMeta?.[TEAM_COLLAB_BOT_THREAD_ID_META_KEY] === "string"
            ? agentMeta[TEAM_COLLAB_BOT_THREAD_ID_META_KEY].trim()
            : "") ||
          null;
        const resolvedSourceAgentId =
          sourceAgentId?.trim() ||
          context?.agent?.id?.trim() ||
          (resolvedSourceThreadId
            ? memoryStore.getThread(resolvedSourceThreadId)?.agentId?.trim()
            : "") ||
          null;
        const resolvedSourceTaskId =
          sourceTaskId?.trim() ||
          (typeof agentMeta?.[TEAM_COLLAB_TASK_ID_META_KEY] === "string"
            ? agentMeta[TEAM_COLLAB_TASK_ID_META_KEY].trim()
            : "") ||
          (typeof agentLabels?.[TEAM_COLLAB_TASK_ID_META_KEY] === "string"
            ? agentLabels[TEAM_COLLAB_TASK_ID_META_KEY].trim()
            : "") ||
          (resolvedSourceThreadId && botTaskService
            ? (botTaskService.listActiveTasksForBotThread(liveBot.id, resolvedSourceThreadId)[0]
                ?.taskId ?? "")
            : "") ||
          null;

        const proposal = memoryStore.createEvolutionProposal({
          proposalId: `evo_${crypto.randomBytes(6).toString("hex")}`,
          botId: liveBot.id,
          target: input.target,
          skillId: normalizedSkillId,
          targetPath: resolvedTargetPath,
          title: input.title,
          rationale: input.rationale,
          proposedMarkdown: input.proposedMarkdown,
          createdAt: new Date().toISOString(),
          baseExisted: diskState.existed,
          baseContentSha256: diskState.existed ? diskState.sha256 : "",
          sourceThreadId: resolvedSourceThreadId,
          sourceTaskId: resolvedSourceTaskId,
          sourceAgentId: resolvedSourceAgentId,
        });
        recordBotAudit(usageLedger, liveBot, {
          category: "policy_change",
          action: "bot.evolution.propose",
          riskLevel: "info",
          summary: `Bot '${liveBot.id}' submitted ${proposal.target} evolution proposal: ${proposal.title}`,
          detail: JSON.stringify({
            proposalId: proposal.proposalId,
            target: proposal.target,
            skillId: proposal.skillId,
            targetPath: proposal.targetPath ?? null,
            baseExisted: proposal.baseExisted ?? null,
            baseContentSha256: proposal.baseContentSha256 ?? null,
            sourceThreadId: proposal.sourceThreadId ?? null,
            sourceTaskId: proposal.sourceTaskId ?? null,
            sourceAgentId: proposal.sourceAgentId ?? null,
          }),
        });
        return {
          text: JSON.stringify(
            {
              ok: true,
              proposalId: proposal.proposalId,
              status: proposal.status,
              note: "Proposal queued for teammate approval in Bot Workbench.",
            },
            null,
            2,
          ),
          structuredContent: { ok: true, proposal },
        };
      },
    });

    const listEvolutionTool = defineAgentTool({
      name: "bot_evolution_list",
      title: "List Own Evolution Proposals",
      description:
        "Read-only list of this calling bot's own evolution proposals (pending, accepted, rejected, superseded, or rolled_back) with conflict status and decision metadata. Strictly scoped to the calling bot; never queries other bots or mutates proposals.",
      input: z.object({
        status: BotEvolutionStatusSchema.optional().describe(
          "Optional status filter: pending | accepted | rejected | superseded | rolled_back.",
        ),
        target: BotEvolutionTargetSchema.optional().describe(
          "Optional target layer filter: soul | agents | user_override | private_skill | knowledge.",
        ),
        limit: z.number().int().min(1).max(100).optional().default(30),
      }),
      execute: async (input) => {
        const liveBot = getLiveBot();
        const rows = memoryStore.listEvolutionProposals(liveBot.id, {
          status: input.status,
          target: input.target,
          limit: input.limit,
        });
        const items = rows.map((p) => {
          let conflictState = p.conflictState;
          if (p.status === "pending") {
            try {
              const disk = readEvolutionTargetDiskState(botStore, liveBot, p);
              conflictState = computeEvolutionConflictState(p, disk);
            } catch {
              conflictState = "unverified";
            }
          }
          return {
            proposalId: p.proposalId,
            botId: p.botId,
            target: p.target,
            skillId: p.skillId,
            targetPath: p.targetPath ?? null,
            relPath: resolveEvolutionProposalRelPath(p),
            title: p.title,
            status: p.status,
            ...(conflictState ? { conflictState } : {}),
            decisionNote: p.decisionNote,
            decidedByMemberId: p.decidedByMemberId,
            createdAt: p.createdAt,
            decidedAt: p.decidedAt,
            rolledBackAt: p.rolledBackAt ?? null,
            sourceThreadId: p.sourceThreadId ?? null,
            sourceTaskId: p.sourceTaskId ?? null,
            sourceAgentId: p.sourceAgentId ?? null,
          };
        });
        return {
          text: JSON.stringify({ botId: liveBot.id, count: items.length, items }, null, 2),
          structuredContent: { botId: liveBot.id, items },
        };
      },
    });

    tools.push(proposeEvolutionTool, listEvolutionTool);
  }

  if (botStore) {
    tools.push(
      createBotProgressReportTool({
        bot,
        botStore,
        memoryStore,
        sourceThreadId,
      }),
    );
  }

  return disabledTools ? tools.filter((tool) => !disabledTools.has(tool.name)) : tools;
}
