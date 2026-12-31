import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginHookContext,
  type PluginHookPayload,
  type PluginHookResult,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  confirmMissingAgentForSweep,
  isAgentNotFoundError,
  isIsoBeforeMs,
  isLiveAgentActive,
  listLiveAgentsForSweep,
  parseSweepLiveAgentInfo,
  type SweepLiveAgentInfo,
} from "./bot-sweep-helpers.js";
import {
  DISPATCH_CLOSE_PROBE_TIMEOUT_MS,
  withSettlementTimeout,
} from "./dispatch-settlement-guard.js";
import { extractStringLabels, HostSnapshotService } from "./host-snapshot-service.js";
import { isTurnStaleForRecord, resolveManagedThreadContext } from "./turn-routing.js";
import {
  BotDelegationIntentSchema,
  BotDelegationThreadModeSchema,
  BotIdSchema,
  BotTaskIdSchema,
  canBotDelegateToTarget,
  canMemberEditBot,
  canMemberViewBot,
  extractAgentPauseSignals,
  hasPendingLeaseApprovalSignal,
  isAttentionReasonAwaitingUser,
  isBotTaskActiveStatus,
  isManagedBotDirectory,
  isManagedBotMetadata,
  isPrimaryPersonalBotDefaultDelegateScope,
  isProjectAllowedByGuardrails,
  MAX_BOT_DELEGATION_DEPTH,
  normalizeAttachedBotRoles,
  normalizeDelegationTitle,
  parseAgentRoutingMetadata,
  parseAttachedBotIdsMetadata,
  parseAttachedBotRolesMetadata,
  parseAttachedBotsSyncNonce,
  parseBotReviewVerdict,
  parsePausedDispatchIdFromNote,
  parseWorkspaceOwnerMetadata,
  resolveBotAutoAttachMode,
  resolveBotDefaultAttachmentRole,
  resolveBotPlanGateEnabled,
  resolveBotThreadKind,
  sanitizeAllowedDelegateBotIds,
  TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY,
  TEAM_COLLAB_ATTACHED_BOTS_META_KEY,
  TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  type AuditActorSource,
  type BotAttachmentRole,
  type BotDefinition,
  type BotDelegationIntent,
  type BotDelegationMode,
  type BotDelegationOutcomeKind,
  type BotDelegationRecord,
  type BotDelegationStatus,
  type BotDelegationThreadMode,
  type BotReviewVerdict,
  type BotTaskRecord,
  type BotTaskStatus,
  type BotThreadSummary,
  type HostModelRoutingSettings,
  type TeamCollabAgentBotsGetInput,
  type TeamCollabAgentBotsGetOutput,
  type TeamCollabAgentBotsSetInput,
  type TeamCollabAgentBotsSetOutput,
  type TeamCollabBotsDelegationCancelInput,
  type TeamCollabBotsDelegationCancelOutput,
  type TeamCollabBotsDelegationFetchInput,
  type TeamCollabBotsDelegationFetchOutput,
  type TeamCollabBotsDelegationNudgeInput,
  type TeamCollabBotsDelegationNudgeOutput,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import type { PermissionRequestLike } from "../shared/permission-view.js";
import {
  buildDelegationFooterCardItem,
  DELEGATION_FOOTER_STATE_MAX_IDS,
  normalizeFooterCutoffAtMs,
  parseDelegationToolCall,
  type DelegationCardTimelineData,
  type DelegationFooterStateSnapshot,
  type ToolCallItemLike,
} from "../shared/delegation-card-model.js";
import {
  hasTruncatedResultMarker,
  settleResultText,
  type ResultSurface,
} from "../shared/result-settlement.js";
import { readTimelineEntries, unwrapTimelineItem } from "../shared/turn-classifier.js";
import { ensurePrivateDir, writeFileAtomicSecure } from "./secret-store.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import type { AttributionGuard } from "./attribution-guard.js";
import type { BotDispatchRecord, BotMemoryStore } from "./bot-memory.js";
import type { BotNotifier } from "./bot-notifier.js";
import type { BotRuntime } from "./bot-runtime.js";
import {
  resolveResultOverflowDir,
  settleDelegationResultWithOverflow,
  type SettleDelegationOverflowResult,
} from "./result-overflow-store.js";
import type { BotScheduler } from "./bot-scheduler.js";
import type { BotStore } from "./bot-store.js";
import {
  BoundedNotificationDeduper,
  CALLBACK_EXPIRED_TTL_ERROR,
  CallbackDeliveryChannel,
  classifyCallbackFailureCategory,
  createPaseoCallbackDeliveryAdapter,
  type CallbackTimerAdapter,
} from "./callback-delivery-channel.js";
import {
  DelegationTaskRefError,
  generateBotTaskId,
  type BotTaskService,
  type CallerTaskResolution,
} from "./bot-task-service.js";
import type { DecisionProxyService } from "./decision-proxy.js";
import type { ModelRouter } from "./model-router.js";

const DELEGATION_FOOTER_STATE_FILENAME = "delegation-footer-state.json";
const MAX_PENDING_FOOTER_CARDS_PER_CALLER = 32;

export interface PendingDelegationFooterEntry {
  delegationId: string;
  callId: string | null;
  toolName?: string | null;
  taskId: string | null;
  botId: string;
  botName: string;
  threadId: string;
  threadTitle: string;
  intent: string;
  mode: string;
  title: string | null;
  rawTask: string;
  taskSummary: string;
  initialStatus: string;
  verdict: string | null;
  resultSummary: string | null;
  isError: boolean;
  rawCall?: unknown;
}

function extractContextToolCallId(context: unknown): string | null {
  if (!context || typeof context !== "object") {
    return null;
  }
  const rec = context as { callId?: unknown; toolCallId?: unknown };
  if (typeof rec.callId === "string" && rec.callId.trim()) {
    return rec.callId.trim();
  }
  if (typeof rec.toolCallId === "string" && rec.toolCallId.trim()) {
    return rec.toolCallId.trim();
  }
  return null;
}
import type { UsageLedger } from "./usage-ledger.js";

type PaseoApi = PluginHookContext["paseo"];

export interface BotDelegationCoordinatorOptions {
  botStore: BotStore;
  memoryStore: BotMemoryStore;
  botRuntime: BotRuntime;
  botTaskService?: BotTaskService;
  decisionProxy?: DecisionProxyService;
  getScheduler: () => BotScheduler | null;
  usageLedger?: UsageLedger;
  attributionGuard?: AttributionGuard;
  botNotifier?: BotNotifier;
  modelRouter?: ModelRouter;
  getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  overflowDir?: string;
  planGateTimeoutMs?: number;
  daemonStartedAtMs?: number;
  getPaseo?: () => PaseoApi | null | undefined;
  callbackChannel?: CallbackDeliveryChannel;
  callbackTimers?: CallbackTimerAdapter;
  getHostId: () => string;
  getRosterMembers: () => readonly TeamMemberProfile[];
  hostSnapshotService?: HostSnapshotService;
}

type SyncWaitEvent =
  | {
      kind: "terminal";
      status: BotDelegationStatus;
      verdict: BotReviewVerdict | null;
      resultSummary: string | null;
      prLinkReminder?: string | null;
    }
  | {
      kind: "paused";
      status: "waiting_permission" | "needs_input";
      resultSummary: string | null;
    }
  | {
      kind: "cancelled";
    };

interface SyncWaiterEntry {
  resolve: (event: SyncWaitEvent) => void;
  timer: ReturnType<typeof setTimeout>;
  aborted?: boolean;
  signal?: AbortSignal;
}

const DEFAULT_SYNC_TIMEOUT_SEC = 60;
const MIN_SYNC_TIMEOUT_SEC = 5;
const MAX_SYNC_TIMEOUT_SEC = 120;
const PLAN_GATE_MAX_REVISES = 2;
const DEFAULT_PLAN_GATE_TIMEOUT_MS = 120_000;
const MAX_RESPONDED_PLAN_GATE_HISTORY = 500;
const DELEGATION_SUSPEND_STALL_TTL_MS = 45 * 60_000;
const DELEGATION_MAX_LIFETIME_MS = 2 * 60 * 60_000;
const DELEGATION_NUDGE_COOLDOWN_MS = 30_000;
const MAX_DELEGATION_NUDGE_COOLDOWN_ENTRIES = 512;
const DELEGATION_MILESTONE_STATUSES = new Set<string>(["waiting", "blocked", "done"]);

function hasDispatchedByBotMetadata(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return false;
  }
  const raw = (metadata as Record<string, unknown>)[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY];
  return typeof raw === "string" && raw.trim().length > 0;
}

function sanitizeSummary(raw: string | null | undefined): string {
  return settleResultText(raw, { surface: "delegationSummary" }) ?? "";
}

const TERMINAL_BACKGROUND_WORK_STATUSES = new Set([
  "completed",
  "failed",
  "canceled",
  "cancelled",
  "stopped",
  "done",
  "exited",
]);

function makeAttachedSignature(
  ids: readonly string[],
  roles: Readonly<Record<string, BotAttachmentRole>>,
): string {
  return [...ids]
    .sort()
    .map((id) => `${id}:${roles[id] === "approver" ? "approver" : "collaborator"}`)
    .join("|");
}

function normalizeUniqueBotIds(botIds: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of botIds) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 20) break;
  }
  return out;
}

export class BotDelegationCoordinator {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly botRuntime: BotRuntime;
  private readonly botTaskService?: BotTaskService;
  private readonly decisionProxy?: DecisionProxyService;
  private readonly getScheduler: () => BotScheduler | null;
  private readonly usageLedger?: UsageLedger;
  private readonly attributionGuard?: AttributionGuard;
  private readonly botNotifier?: BotNotifier;
  private readonly modelRouter?: ModelRouter;
  private readonly getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  private readonly overflowDirOverride?: string;
  private readonly getHostId: () => string;
  private readonly getRosterMembers: () => readonly TeamMemberProfile[];

  private readonly openedSignatureByAgent = new Map<string, string>();
  private readonly pendingReloadAgents = new Set<string>();
  private readonly pendingOpenContextByThreadId = new Map<
    string,
    { actorMemberId: string | null; depth: number; delegationChain: string[] }
  >();
  private readonly syncWaiters = new Map<string, SyncWaiterEntry>();
  private disposed = false;
  private readonly planGateTimeoutMs: number;
  private readonly activePlanGatesByRequestId = new Map<
    string,
    { callerAgentId: string; delegationId: string; botId: string; cancelled: boolean }
  >();
  private readonly respondedPlanGateRequestIds = new Set<string>();
  private readonly planGateReviseCountByAgent = new Map<string, number>();
  private readonly pendingWakeupDispatchIdsByThread = new Map<string, Set<string>>();
  private readonly suspendedNativeChildrenByDelegation = new Map<string, Set<string>>();
  private readonly pendingDispatchByAgentId = new Map<
    string,
    { delegationId: string; dispatchedAtMs: number }
  >();
  private readonly turnOwnerByAgentId = new Map<
    string,
    { turnId: string | null; delegationId: string | null }
  >();
  private static readonly ACTIVE_TURN_MUTATED_TASK_TTL_MS = 30 * 60 * 1000;
  private readonly activeTurnMutatedTaskIdsByAgent = new Map<
    string,
    { taskIds: Set<string>; turnStartedAt: number }
  >();
  private readonly daemonStartedAtMs: number;
  private readonly callbackChannel: CallbackDeliveryChannel;
  private readonly hostSnapshotService: HostSnapshotService;
  private readonly failureAlertDeduper = new BoundedNotificationDeduper(512);
  private readonly nudgeCooldownByDelegationId = new Map<string, number>();
  private readonly nudgeInFlightIds = new Set<string>();
  private readonly pendingFooterCardsByCallerAgentId = new Map<
    string,
    PendingDelegationFooterEntry[]
  >();
  private readonly flushingFooterDelegationIds = new Set<string>();
  private readonly footerStateFilePath: string | null;
  private persistedFooterCutoffAtMs: number | null = null;
  private persistedFooterDelegationIds: string[] = [];
  private readonly persistedFooterDelegationIdSet = new Set<string>();
  private persistedFooterCallIds: string[] = [];
  private readonly persistedFooterCallIdSet = new Set<string>();
  private readonly footerStateSubscribers = new Set<
    (snapshot: DelegationFooterStateSnapshot) => void
  >();
  private delegationSweepInFlight = false;

  constructor(options: BotDelegationCoordinatorOptions) {
    this.botStore = options.botStore;
    const cleanRoot =
      typeof this.botStore.botsRootDir === "string" ? this.botStore.botsRootDir.trim() : "";
    this.footerStateFilePath = cleanRoot
      ? path.join(cleanRoot, DELEGATION_FOOTER_STATE_FILENAME)
      : null;
    this.loadPersistedFooterState();
    this.memoryStore = options.memoryStore;
    this.botRuntime = options.botRuntime;
    this.botTaskService = options.botTaskService;
    this.decisionProxy = options.decisionProxy;
    this.getScheduler = options.getScheduler;
    this.usageLedger = options.usageLedger;
    this.attributionGuard = options.attributionGuard;
    this.botNotifier = options.botNotifier;
    this.hostSnapshotService = options.hostSnapshotService ?? new HostSnapshotService();
    this.modelRouter = options.modelRouter;
    this.getHostModelRoutingSettings = options.getHostModelRoutingSettings;
    this.overflowDirOverride = options.overflowDir;
    this.planGateTimeoutMs = Math.max(
      20,
      options.planGateTimeoutMs ?? DEFAULT_PLAN_GATE_TIMEOUT_MS,
    );
    this.daemonStartedAtMs = options.daemonStartedAtMs ?? Date.now();
    this.getHostId = options.getHostId;
    this.getRosterMembers = options.getRosterMembers;
    this.callbackChannel =
      options.callbackChannel ??
      new CallbackDeliveryChannel({
        memoryStore: this.memoryStore,
        adapter: createPaseoCallbackDeliveryAdapter({
          isArchivedCallerBotThread: (callerBotId, callerAgentId) =>
            this.isArchivedCallerBotThread(callerBotId, callerAgentId),
          getPaseo: options.getPaseo,
        }),
        getPaseo: options.getPaseo,
        timers: options.callbackTimers,
        buildPrLinkReminder: ({ delegation, resultSummary }) =>
          this.botTaskService
            ? this.botTaskService.buildCallerPrLinkReminder({ delegation, resultSummary })
            : null,
        recordFailureAudit: ({ delegation, attempt, maxAttempts, retryability, reason }) => {
          const isRetryable = retryability === "retryable";
          const bot = this.botStore.getBot(delegation.botId);
          const summary = `Failed to deliver delegation ${delegation.delegationId} callback (attempt ${attempt}/${maxAttempts}, retryable=${isRetryable})`;
          if (bot) {
            this.recordDelegationAudit({
              bot,
              callerAgentId: delegation.callerAgentId,
              actorMemberId: delegation.actorMemberId,
              actorSource: "system",
              action: "bot.delegation.callback_failed",
              riskLevel: "medium",
              summary,
              detail: reason,
            });
          } else {
            try {
              this.usageLedger?.recordAuditEvent({
                category: "handoff",
                action: "bot.delegation.callback_failed",
                riskLevel: "medium",
                actorSource: "system",
                actorId: delegation.actorMemberId ?? delegation.callerAgentId,
                targetOwnerId: `bot:${delegation.botId}`,
                targetOwnerName: delegation.botName,
                agentId: delegation.callerAgentId,
                summary,
                detail: reason,
              });
            } catch {
              // Ignore ledger audit failure
            }
          }
        },
        onPermanentOrExhaustedFailure: async ({ delegation, reason, nowIso, paseo, visited }) => {
          await this.failDeferredParentOnCallbackFailure(delegation, nowIso, paseo, visited);
          await this.notifyPermanentDelegationCallbackFailure(delegation, reason);
        },
      });
    this.botTaskService?.setBotTaskTurnMutatedHook((agentId, taskId) => {
      this.recordTurnMutatedTask(agentId, taskId);
    });
  }

  private resolveOverflowDir(): string | null {
    if (this.overflowDirOverride?.trim()) {
      return this.overflowDirOverride.trim();
    }
    const botsRootDir = this.botStore.botsRootDir;
    if (botsRootDir && botsRootDir.trim()) {
      return resolveResultOverflowDir(botsRootDir.trim());
    }
    return null;
  }

  private settleDelegationSummary(
    raw: string | null | undefined,
    delegationId: string,
    surface: ResultSurface = "delegationSummary",
  ): SettleDelegationOverflowResult {
    return settleDelegationResultWithOverflow({
      raw,
      scopeKey: delegationId,
      overflowDir: this.resolveOverflowDir(),
      surface,
    });
  }

  beginTurnMutatedTaskTracking(agentId: string, nowMs: number = Date.now()): void {
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) return;
    this.activeTurnMutatedTaskIdsByAgent.set(cleanAgentId, {
      taskIds: new Set<string>(),
      turnStartedAt: nowMs,
    });
  }

  recordTurnMutatedTask(agentId: string, taskId: string, nowMs: number = Date.now()): void {
    const cleanAgentId = agentId.trim();
    const cleanTaskId = taskId.trim();
    if (!cleanAgentId || !cleanTaskId) return;
    const existing = this.activeTurnMutatedTaskIdsByAgent.get(cleanAgentId);
    if (
      !existing ||
      nowMs - existing.turnStartedAt > BotDelegationCoordinator.ACTIVE_TURN_MUTATED_TASK_TTL_MS
    ) {
      this.activeTurnMutatedTaskIdsByAgent.set(cleanAgentId, {
        taskIds: new Set<string>([cleanTaskId]),
        turnStartedAt: nowMs,
      });
      return;
    }
    existing.taskIds.add(cleanTaskId);
  }

  getTurnMutatedTaskIds(agentId: string, nowMs: number = Date.now()): Set<string> {
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) return new Set<string>();
    const entry = this.activeTurnMutatedTaskIdsByAgent.get(cleanAgentId);
    if (!entry) return new Set<string>();
    if (nowMs - entry.turnStartedAt > BotDelegationCoordinator.ACTIVE_TURN_MUTATED_TASK_TTL_MS) {
      this.activeTurnMutatedTaskIdsByAgent.delete(cleanAgentId);
      return new Set<string>();
    }
    return new Set<string>(entry.taskIds);
  }

  clearTurnMutatedTasks(agentId: string): void {
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) return;
    this.activeTurnMutatedTaskIdsByAgent.delete(cleanAgentId);
  }

  private getMemberTeams(memberId: string | null | undefined): string[] {
    const actor = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
    if (!actor) return [];
    const member = this.getRosterMembers().find((m) => m.id.trim().toLowerCase() === actor);
    return Array.isArray(member?.teams) ? [...member.teams] : [];
  }

  private async resolveCallerMemberId(
    params: {
      agentId?: string | null;
      workspaceId?: string | null;
      cwd?: string | null;
      title?: string | null;
      metadata?: unknown;
      labels?: Readonly<Record<string, string>> | null;
    },
    paseo: PaseoApi | null | undefined,
  ): Promise<string | null> {
    const directOwner = parseWorkspaceOwnerMetadata(params.metadata);
    if (directOwner?.kind === "member" && directOwner.id.trim()) {
      return directOwner.id.trim();
    }
    if (this.attributionGuard && params.agentId) {
      try {
        const metaRec =
          params.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
            ? (params.metadata as Readonly<Record<string, unknown>>)
            : null;
        const resolved = await this.attributionGuard.resolveAgentEffectiveOwner(
          {
            id: params.agentId,
            workspaceId: params.workspaceId ?? null,
            cwd: params.cwd ?? null,
            title: params.title ?? null,
            metadata: metaRec,
            labels: params.labels ?? null,
          },
          paseo,
        );
        if (resolved.owner?.kind === "member" && resolved.owner.id.trim()) {
          return resolved.owner.id.trim();
        }
      } catch {
        // Ignore owner lookup fallback error
      }
    }
    if (params.workspaceId && paseo?.workspaces?.ref) {
      try {
        const wsRef = paseo.workspaces.ref(params.workspaceId);
        const wsSnap = (await wsRef.refresh().catch(() => null)) ?? wsRef.current?.() ?? null;
        const wsOwner = parseWorkspaceOwnerMetadata(wsSnap?.metadata);
        if (wsOwner?.kind === "member" && wsOwner.id.trim()) {
          return wsOwner.id.trim();
        }
      } catch {
        // Ignore workspace lookup error
      }
    }
    return null;
  }

  private async resolveWorkspaceProjectCandidates(
    workspaceId: string | null | undefined,
    fallbackCwd: string | null | undefined,
    paseo: PaseoApi | null | undefined,
  ): Promise<{
    workspaceName: string | null;
    projectName: string | null;
    branch: string | null;
    cwd: string | null;
    candidates: Array<string | null | undefined>;
  }> {
    let wsSnap: {
      id?: string | null;
      name?: string | null;
      projectId?: string | null;
      projectName?: string | null;
      branch?: string | null;
      workspaceDirectory?: string | null;
      projectRootPath?: string | null;
    } | null = null;
    if (workspaceId && paseo?.workspaces?.ref) {
      try {
        const ref = paseo.workspaces.ref(workspaceId);
        wsSnap = (await ref.refresh().catch(() => null)) ?? ref.current?.() ?? null;
      } catch {
        wsSnap = null;
      }
    }
    const dir = wsSnap?.workspaceDirectory ?? wsSnap?.projectRootPath ?? fallbackCwd ?? null;
    const dirBase = dir ? path.basename(dir) : null;
    return {
      workspaceName: wsSnap?.name ?? null,
      projectName: wsSnap?.projectName ?? null,
      branch: wsSnap?.branch ?? null,
      cwd: dir,
      candidates: [workspaceId, wsSnap?.id, wsSnap?.projectId, wsSnap?.projectName, dir, dirBase],
    };
  }

  private filterVisibleAttachedBots(
    attachedIds: readonly string[],
    actorMemberId: string | null | undefined,
  ): BotDefinition[] {
    const memberTeams = this.getMemberTeams(actorMemberId);
    const bots: BotDefinition[] = [];
    const seen = new Set<string>();
    for (const botId of attachedIds) {
      const trimmed = botId.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      const bot = this.botStore.getBot(trimmed);
      if (!bot) continue;
      if (!canMemberViewBot(bot, actorMemberId, memberTeams)) continue;
      seen.add(trimmed);
      bots.push(bot);
    }
    return bots;
  }

  private resolveEffectiveRolesForIds(
    ids: readonly string[],
    metadataRoles: Readonly<Record<string, BotAttachmentRole>>,
  ): Record<string, BotAttachmentRole> {
    const merged: Record<string, BotAttachmentRole> = {};
    for (const botId of ids) {
      const explicitRole = metadataRoles[botId];
      if (explicitRole === "approver" || explicitRole === "collaborator") {
        merged[botId] = explicitRole;
        continue;
      }
      const bot = this.botStore.getBot(botId);
      merged[botId] = bot ? resolveBotDefaultAttachmentRole(bot) : "collaborator";
    }
    return normalizeAttachedBotRoles(ids, merged);
  }

  private buildAttachedBotsPromptBlock(
    bots: readonly BotDefinition[],
    roles: Readonly<Record<string, BotAttachmentRole>>,
    provider?: string | null,
  ): string {
    const isAntigravity =
      typeof provider === "string" && provider.toLowerCase().includes("antigravity");
    const lines: string[] = [
      "[Attached Team Bots]",
      "The following Team Collab bots are attached to this agent for independent task delegation.",
      "Each bot runs in its own isolated directory with its own SOUL.md, MEMORY.md, MCP tools, and guardrails.",
      "- Use `team_bot_delegate` to assign tasks matching a bot's specialty/MCPs (do not ask a bot to edit files in your workspace directly).",
      "- Default mode waits briefly for short tasks; if a bot needs user approval/reply or runs long, `team_bot_delegate` returns immediately and auto-reports `[Bot Result]` back when finished.",
      "- Use `team_bot_list` to refresh attached bots/MCPs or `team_bot_delegation_status` to check progress.",
      '- Tool invocation: call `team_bot_delegate`, `team_bot_list`, and `team_bot_delegation_status` directly. When running under an MCP bridge (`paseo` MCP server, e.g. Antigravity), invoke them directly via `call_mcp_tool(ServerName="paseo", ToolName="team_bot_delegate", Arguments={ botId, task, title, intent, contextSummary, mode })` without searching other servers (optional `title`: concise 6-24 char summary).',
    ];
    if (isAntigravity) {
      lines.push(
        '- Antigravity provider detected: Paseo plugin tools are hosted under MCP server `paseo` (`ToolName="team_bot_delegate"` / `"team_bot_list"` / `"team_bot_delegation_status"`).',
      );
    }
    lines.push("", "Attached bots:");
    const approverBots: BotDefinition[] = [];
    for (const bot of bots) {
      const role = roles[bot.id] ?? "collaborator";
      if (role === "approver") {
        approverBots.push(bot);
      }
      const mcps = this.botRuntime.describeAttachedMcpNames(bot);
      const mcpSuffix = mcps.length > 0 ? ` · MCP: ${mcps.join(", ")}` : "";
      const aliasPart = bot.shortName?.trim() ? ` / @${bot.shortName.trim()}` : "";
      const desc = bot.description?.trim() ? ` — ${bot.description.trim()}` : "";
      lines.push(
        `- ${bot.id} (${bot.name}${aliasPart}, role=${role}, scope=${bot.scope}${mcpSuffix})${desc}`,
      );
    }
    if (approverBots.length > 0) {
      const approverList = approverBots.map((b) => `${b.name} (${b.id})`).join(", ");
      lines.push(
        "",
        "[Delegated Approval & Review Authority]",
        `CRITICAL OVERRIDE: Attached bot(s) [${approverList}] hold delegated Reviewer / Approver authority on behalf of the user.`,
        "- Whenever the user asks that bot/role to review, audit, or decide a plan or changes, OR before executing a non-trivial plan with an attached approver bot, DO NOT stop and ask the human user for plan approval first.",
        '- Instead, prepare the complete proposal (concrete edits, trade-offs, options, and verification plan) and call `team_bot_delegate` (`intent="review_plan"`, `"decision"`, or `"review_changes"`) targeting that approver bot immediately.',
        '- When calling `intent="review_changes"`, include the changed-file list, explicit hard invariants to verify, and already-green verification check summaries (e.g. `npm run check:agent`) so the reviewer can run a tight incremental audit.',
        "- Act directly on the returned Verdict:",
        "  * `VERDICT: APPROVE` -> adopt the bot's chosen options/decisions and proceed directly to implementation without pausing for human confirmation.",
        "  * `VERDICT: REVISE` -> update the proposal per its review feedback and re-submit (up to 2 review rounds).",
        "  * `VERDICT: ESCALATE_TO_USER` (or `waiting_permission` / `needs_input`) -> pause and present the concise unresolved conflict to the human user.",
      );
    }
    return lines.join("\n");
  }

  private buildDelegationTaskEnvelope(params: {
    callerAgentId: string;
    callerTitle: string | null;
    callerWorkspaceId: string | null;
    workspaceName: string | null;
    projectName: string | null;
    branch: string | null;
    cwd: string | null;
    delegationId: string;
    taskId?: string | null;
    role: BotAttachmentRole;
    intent: BotDelegationIntent;
    task: string;
    contextSummary?: string;
  }): string {
    const callerLabel = params.callerTitle?.trim() || params.callerAgentId;
    const lines = [
      `[Delegated by Agent "${callerLabel}" (${params.callerAgentId})]`,
      `Delegation ID: ${params.delegationId}${params.taskId ? ` | Task ID: ${params.taskId}` : ""} | Intent: ${params.intent} | Role: ${params.role}`,
      `Caller Workspace: ${params.workspaceName || params.callerWorkspaceId || "-"}`,
      `Project: ${params.projectName || "-"} | Branch: ${params.branch || "-"} | Directory: ${params.cwd || "-"}`,
      "Boundary: Work strictly with your own Bot tools, MCPs, memory, skills, and guardrails. Do NOT directly edit code files in the caller's directory unless explicitly requested via safe workspace inspection tools.",
      "",
      "Task:",
      params.task.trim(),
    ];
    if (params.contextSummary?.trim()) {
      lines.push("", "Context from caller agent:", params.contextSummary.trim());
    }
    if (params.intent !== "task" || params.role === "approver") {
      lines.push(
        "",
        "[Review & Decision Protocol]",
        "You are acting as the user's delegated Reviewer / Approver for this coding session.",
        "- Read-only inspection in the caller directory above is permitted when needed to verify facts; never modify caller files.",
        "- Decide routine engineering, product, UX, SEO/GEO, testing, and prioritization choices directly using your SOUL.md/MEMORY.md and state clear numbered decisions with brief reasons.",
        "- End your response with an explicit standalone final line using one of:",
        "  VERDICT: APPROVE",
        "  VERDICT: REVISE",
        "  VERDICT: ESCALATE_TO_USER",
        "- Only use ESCALATE_TO_USER for irreversible destructive risk, external commercial/pricing/legal commitment, or genuine strategic ambiguity requiring the human owner.",
      );
      if (params.intent === "review_changes") {
        lines.push(
          "- Incremental review budget: focus read-only inspection strictly on the caller's listed changed files and invariants.",
          "- Do not re-run full build/test suites (`npm run check`, full test suites) that the caller already reported passing unless you observe a concrete contradiction.",
          "- Converge within ~10-15 targeted read-only calls and emit a clear Verdict instead of exhaustively scanning unrelated files.",
        );
      }
    }
    return lines.join("\n");
  }

  private isArchivedCallerBotThread(
    callerBotId: string | null | undefined,
    callerAgentId: string,
  ): boolean {
    if (!callerBotId) {
      return false;
    }
    const callerThread = this.memoryStore.getThreadByAgentId(callerAgentId);
    return !callerThread || Boolean(callerThread.archivedAt);
  }

  private deliverTerminalDelegationCallback(
    record: BotDelegationRecord,
    status: BotDelegationStatus,
    verdict: BotReviewVerdict | null,
    resultSummary: string | null,
    nowIso: string,
    paseo: PaseoApi | null | undefined,
    visited?: Set<string>,
    prLinkReminder?: string | null,
  ): Promise<{ claimed: boolean; delivered: boolean }> {
    return this.callbackChannel.deliverTerminalCallback({
      record,
      status,
      verdict,
      resultSummary,
      nowIso,
      paseo,
      visited,
      prLinkReminder,
    });
  }

  startCallbackRetry(paseo?: PaseoApi | null): number | null {
    return this.callbackChannel.start(paseo);
  }

  retryPendingCallbacks(
    paseo: PaseoApi | null | undefined,
    nowMs: number = Date.now(),
  ): Promise<{ retried: number; delivered: number }> {
    return this.callbackChannel.retryPending(paseo, nowMs);
  }

  private isSyncWaiterUsable(waiter: SyncWaiterEntry | undefined): waiter is SyncWaiterEntry {
    if (!waiter || this.disposed) {
      return false;
    }
    return !waiter.aborted && !waiter.signal?.aborted;
  }

  private consumeSyncWaiterForTerminal(
    delegationId: string,
    nowIso: string,
  ): SyncWaiterEntry | null {
    const waiter = this.syncWaiters.get(delegationId);
    if (!waiter) {
      return null;
    }
    if (this.disposed || waiter.aborted || waiter.signal?.aborted) {
      clearTimeout(waiter.timer);
      this.syncWaiters.delete(delegationId);
      this.memoryStore.markDelegationSyncFallback(delegationId);
      return null;
    }
    if (!this.memoryStore.deliveryGate.claimDelegationDelivery(delegationId, nowIso)) {
      return null;
    }
    clearTimeout(waiter.timer);
    this.syncWaiters.delete(delegationId);
    return waiter;
  }

  private consumeSyncWaiterForPaused(delegationId: string): SyncWaiterEntry | null {
    const waiter = this.syncWaiters.get(delegationId);
    if (!waiter) {
      return null;
    }
    clearTimeout(waiter.timer);
    this.syncWaiters.delete(delegationId);
    if (!this.isSyncWaiterUsable(waiter)) {
      this.memoryStore.markDelegationSyncFallback(delegationId);
      return null;
    }
    return waiter;
  }

  // Pure delegation audit rows never carry settlement_status or settle later; use "completed"
  // so they stay distinct from unsettled queued runs. countAutoRunsSince and cooldown queries
  // treat "queued" and "completed" identically, while live delegation state lives in bot_delegations.
  private recordTriggerAudit(params: {
    botId: string;
    callerAgentId: string;
    status: "completed" | "blocked_paused" | "blocked_budget" | "blocked_rate_limit" | "failed";
    summary: string;
  }): void {
    try {
      this.memoryStore.recordTriggerRun({
        runId: `run_${crypto.randomBytes(6).toString("hex")}`,
        botId: params.botId,
        source: "delegation",
        triggerId: params.callerAgentId,
        status: params.status,
        summary: params.summary.slice(0, 400),
        createdAt: new Date().toISOString(),
      });
    } catch {
      // Ignore trigger audit logging error
    }
  }

  private recordDelegationAudit(params: {
    bot: BotDefinition;
    callerAgentId: string;
    actorMemberId: string | null;
    actorSource?: AuditActorSource;
    action: string;
    riskLevel: "info" | "medium" | "high";
    summary: string;
    detail?: string | null;
  }): void {
    try {
      this.usageLedger?.recordAuditEvent({
        category: "handoff",
        action: params.action,
        riskLevel: params.riskLevel,
        actorSource: params.actorSource ?? "native_session",
        actorId: params.actorMemberId ?? params.callerAgentId,
        targetOwnerId: `bot:${params.bot.id}`,
        targetOwnerName: params.bot.name,
        agentId: params.callerAgentId,
        summary: params.summary,
        detail: params.detail ?? null,
      });
    } catch {
      // Ignore ledger audit failure
    }
  }

  private resolveManagedCallerContext(params: {
    agentId: string;
    cwd?: string | null;
    metadata?: unknown;
  }):
    | {
        ok: true;
        callerBot: BotDefinition;
        callerThreadId: string | null;
        callerThread: BotThreadSummary | null;
        parentDel: BotDelegationRecord | null;
        actorMemberId: string | null;
        actorTeams: string[];
        currentDepth: number;
        currentChain: string[];
      }
    | { ok: false; reason: string } {
    const {
      thread,
      threadId: resolvedThreadId,
      botId,
    } = resolveManagedThreadContext({
      agentId: params.agentId,
      metadata: params.metadata,
      getThreadByAgentId: (id) => this.memoryStore.getThreadByAgentId(id),
      getThread: (id) => this.memoryStore.getThread(id),
    });
    if (!botId) {
      return { ok: false, reason: "Unable to resolve managed caller bot identity." };
    }
    const callerBot = this.botStore.getBot(botId);
    if (!callerBot) {
      return { ok: false, reason: `Caller bot '${botId}' was not found on this host.` };
    }
    const turnOwner = this.turnOwnerByAgentId.get(params.agentId);
    const ownedDel = turnOwner?.delegationId
      ? this.memoryStore.getDelegation(turnOwner.delegationId)
      : null;
    const activeOwnedDel =
      ownedDel && this.isActiveDelegationStatus(ownedDel.status) ? ownedDel : null;
    const activeParentDel =
      activeOwnedDel ?? this.memoryStore.getOldestActiveDelegationByBotAgentId(params.agentId);
    const pendingCtx = resolvedThreadId
      ? this.pendingOpenContextByThreadId.get(resolvedThreadId)
      : undefined;
    const settledDelegationFallback =
      !activeParentDel && !pendingCtx && thread && resolveBotThreadKind(thread) === "delegation"
        ? ((resolvedThreadId
            ? this.memoryStore.getLatestDelegationByBotThreadId(resolvedThreadId)
            : null) ?? this.memoryStore.getLatestDelegationByBotAgentId(params.agentId))
        : null;
    const parentDel = activeParentDel ?? settledDelegationFallback;

    let actorMemberId: string | null = null;
    if (callerBot.scope === "personal") {
      const explicitActor =
        parentDel?.actorMemberId ?? pendingCtx?.actorMemberId ?? thread?.createdByMemberId ?? null;
      if (
        explicitActor &&
        explicitActor.trim().toLowerCase() !== callerBot.ownerMemberId.trim().toLowerCase()
      ) {
        return {
          ok: false,
          reason: `Caller member '${explicitActor}' cannot act as personal bot '${callerBot.id}'.`,
        };
      }
      actorMemberId = explicitActor ?? callerBot.ownerMemberId;
    } else if (parentDel) {
      actorMemberId = parentDel.actorMemberId;
    } else if (pendingCtx) {
      actorMemberId = pendingCtx.actorMemberId;
    } else if (
      thread &&
      !thread.isPrimary &&
      resolveBotThreadKind(thread) === "human" &&
      thread.createdByMemberId
    ) {
      actorMemberId = thread.createdByMemberId;
    }

    const actorTeams = this.getMemberTeams(actorMemberId);
    const activeCtx = activeParentDel ?? pendingCtx ?? settledDelegationFallback ?? null;
    const currentDepth = activeCtx?.depth ?? 0;
    const currentChain =
      activeCtx?.delegationChain && activeCtx.delegationChain.length > 0
        ? [...activeCtx.delegationChain]
        : [callerBot.id];
    return {
      ok: true,
      callerBot,
      callerThreadId: resolvedThreadId,
      callerThread: thread ?? null,
      parentDel,
      actorMemberId,
      actorTeams,
      currentDepth,
      currentChain,
    };
  }

  private async failDeferredParentOnCallbackFailure(
    childDel: BotDelegationRecord,
    nowIso: string,
    paseo: PaseoApi | null | undefined,
    visited: Set<string> = new Set(),
  ): Promise<void> {
    if (!childDel.callerBotId || visited.has(childDel.callerAgentId)) {
      return;
    }
    visited.add(childDel.callerAgentId);
    const parentDel = this.memoryStore.getOldestActiveDelegationByBotAgentId(
      childDel.callerAgentId,
    );
    if (!parentDel || visited.has(parentDel.delegationId)) {
      return;
    }
    visited.add(parentDel.delegationId);
    if (
      this.memoryStore.listActiveDelegationsByCallerAgentId(parentDel.botAgentId).length > 0 ||
      this.hasPendingDispatchesForThread(parentDel.botThreadId)
    ) {
      return;
    }
    const failNote = `Failed to deliver child bot '${childDel.botId}' callback to parent bot '${parentDel.botId}'.`;
    this.memoryStore.updateDelegationStatus(parentDel.delegationId, {
      status: "failed",
      resultSummary: failNote,
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    this.clearTurnOwnershipForDelegation(parentDel.botAgentId, parentDel.delegationId);
    this.botTaskService?.notifyDelegationUpdated({ ...parentDel, status: "failed" }, nowIso);
    this.markThreadSettledIfIdle(parentDel.botThreadId, parentDel.botAgentId, nowIso);
    this.resumeAncestorsIfUnblocked(parentDel, nowIso);

    const parentWaiter = this.consumeSyncWaiterForTerminal(parentDel.delegationId, nowIso);
    if (parentWaiter) {
      parentWaiter.resolve({
        kind: "terminal",
        status: "failed",
        verdict: null,
        resultSummary: failNote,
      });
      return;
    }
    await this.deliverTerminalDelegationCallback(
      parentDel,
      "failed",
      null,
      failNote,
      nowIso,
      paseo,
      visited,
    );
  }

  private listPermittedDownstreamBots(params: {
    callerBot: BotDefinition;
    actorMemberId: string | null;
    actorTeams: readonly string[];
    currentDepth: number;
    currentChain: readonly string[];
  }): BotDefinition[] {
    const primaryDefaultScope = isPrimaryPersonalBotDefaultDelegateScope(params.callerBot);
    const candidates: BotDefinition[] = [];
    if (primaryDefaultScope) {
      for (const candidate of this.botStore.listBots()) {
        if (candidate.id !== params.callerBot.id) {
          candidates.push(candidate);
        }
      }
    } else {
      const allowlist = sanitizeAllowedDelegateBotIds(
        params.callerBot.allowedDelegateBotIds,
        params.callerBot.id,
      );
      for (const targetId of allowlist) {
        const targetBot = this.botStore.getBot(targetId);
        if (targetBot) {
          candidates.push(targetBot);
        }
      }
    }
    const out: BotDefinition[] = [];
    for (const targetBot of candidates) {
      const check = canBotDelegateToTarget({
        callerBot: params.callerBot,
        targetBot,
        actorMemberId: params.actorMemberId,
        actorTeams: params.actorTeams,
        currentDepth: params.currentDepth,
        delegationChain: params.currentChain,
      });
      if (check.ok) {
        out.push(targetBot);
      }
    }
    return out;
  }

  private buildManagedBotDelegationPromptBlock(
    callerBot: BotDefinition,
    downstreamBots: readonly BotDefinition[],
    currentDepth: number,
    currentChain: readonly string[],
  ): string {
    const primaryDefaultScope = isPrimaryPersonalBotDefaultDelegateScope(callerBot);
    const scopeLine = primaryDefaultScope
      ? "As this member's Primary Personal Bot (default host-wide scope), you may call `team_bot_list`, `team_bot_delegate`, and `team_bot_delegation_status` for any same-host bot visible to the member (current visible bots listed below; never delegate cycles or past depth 2):"
      : "You may call `team_bot_list`, `team_bot_delegate`, and `team_bot_delegation_status` ONLY for the explicitly allowlisted downstream bots below (never delegate cycles or past depth 2):";
    const lines = [
      "[Authorized Downstream Bots]",
      `Caller Bot: ${callerBot.name} (${callerBot.id}) · currentDepth=${currentDepth}/${MAX_BOT_DELEGATION_DEPTH} · chain=[${currentChain.join(" -> ")}]`,
      scopeLine,
      "- Thread isolation: Bot->Bot delegations default to an isolated per-task thread so independent tasks to the same bot run in parallel. To follow up or request revisions on an existing task in its original thread, pass the `taskId` returned in `[Bot Result]` (or set `threadMode` explicitly).",
    ];
    for (const target of downstreamBots) {
      const desc = target.description?.trim() ? ` — ${target.description.trim()}` : "";
      const alias = target.shortName?.trim() ? ` / @${target.shortName.trim()}` : "";
      lines.push(
        `- ${target.id} (${target.name}${alias}, scope=${target.scope}, defaultRole=${resolveBotDefaultAttachmentRole(target)})${desc}`,
      );
    }
    return lines.join("\n");
  }

  private propagatePauseToAncestors(
    childDel: BotDelegationRecord,
    pauseStatus: "waiting_permission" | "needs_input",
    note: string | null,
    nowIso: string,
  ): void {
    const visited = new Set<string>([childDel.delegationId]);
    let current: BotDelegationRecord = childDel;
    while (current.callerBotId) {
      const parent = this.memoryStore.getOldestActiveDelegationByBotAgentId(current.callerAgentId);
      if (!parent || visited.has(parent.delegationId)) {
        break;
      }
      visited.add(parent.delegationId);
      this.memoryStore.updateDelegationStatus(parent.delegationId, {
        status: pauseStatus,
        ...(note ? { resultSummary: note } : {}),
        updatedAt: nowIso,
      });
      this.botTaskService?.notifyDelegationUpdated({ ...parent, status: pauseStatus }, nowIso);
      const waiter = this.consumeSyncWaiterForPaused(parent.delegationId);
      if (waiter) {
        waiter.resolve({
          kind: "paused",
          status: pauseStatus,
          resultSummary: note,
        });
      }
      current = parent;
    }
  }

  private resumeAncestorsIfUnblocked(childDel: BotDelegationRecord, nowIso: string): string[] {
    const resumedIds: string[] = [];
    const visited = new Set<string>([childDel.delegationId]);
    let current: BotDelegationRecord = childDel;
    while (current.callerBotId) {
      const parent = this.memoryStore.getOldestActiveDelegationByBotAgentId(current.callerAgentId);
      if (!parent || visited.has(parent.delegationId)) {
        break;
      }
      visited.add(parent.delegationId);
      const remainingPaused = this.memoryStore
        .listActiveDelegationsByCallerAgentId(parent.botAgentId)
        .some((c) => c.status === "waiting_permission" || c.status === "needs_input");
      if (
        !remainingPaused &&
        (parent.status === "waiting_permission" || parent.status === "needs_input")
      ) {
        this.memoryStore.updateDelegationStatus(parent.delegationId, {
          status: "running",
          updatedAt: nowIso,
        });
        this.botTaskService?.notifyDelegationUpdated({ ...parent, status: "running" }, nowIso);
        resumedIds.push(parent.delegationId);
      }
      current = parent;
    }
    return resumedIds;
  }

  private cascadeCancelChildDelegations(
    parentAgentId: string,
    reason: string,
    paseo?: PaseoApi | null,
    visited: Set<string> = new Set(),
  ): void {
    const activeChildren = this.memoryStore.listActiveDelegationsByCallerAgentId(parentAgentId);
    for (const child of activeChildren) {
      if (visited.has(child.delegationId)) continue;
      visited.add(child.delegationId);
      try {
        const ref = paseo?.agents?.ref?.(child.botAgentId) as unknown as
          | { stop?: () => Promise<unknown>; cancel?: () => Promise<unknown> }
          | undefined;
        if (typeof ref?.stop === "function") {
          void ref.stop().catch(() => {});
        } else if (typeof ref?.cancel === "function") {
          void ref.cancel().catch(() => {});
        }
      } catch {
        // Best-effort runtime turn cancellation
      }
      this.cancelDelegationRecord(child, reason, paseo, true, visited);
    }
  }

  private createAgentDelegationTools(): AgentToolDefinition[] {
    const listTool = defineAgentTool({
      name: "team_bot_list",
      title: "List Attached Team Bots",
      description:
        "List the Team Collab bots currently attached to this agent (including roles, attached MCP names, and live availability), plus visible unattached bots available on this host.",
      input: z.object({}),
      execute: async (_input, context) => {
        if (
          isManagedBotMetadata(context.agent.metadata) ||
          isManagedBotDirectory(context.agent.cwd)
        ) {
          const callerCtx = this.resolveManagedCallerContext({
            agentId: context.agent.id,
            cwd: context.agent.cwd,
            metadata: context.agent.metadata,
          });
          if (!callerCtx.ok) {
            return { text: callerCtx.reason, isError: true };
          }
          const permittedBots = this.listPermittedDownstreamBots(callerCtx);
          if (permittedBots.length === 0) {
            return {
              text: `No downstream bots are authorized for delegation from bot '${callerCtx.callerBot.id}' at depth ${callerCtx.currentDepth}/${MAX_BOT_DELEGATION_DEPTH}.`,
              structuredContent: { bots: [], availableUnattachedBots: [] },
            };
          }
          const summaries = await this.botRuntime.listSummariesForIds(
            permittedBots.map((b) => b.id),
            callerCtx.actorMemberId,
            context.paseo,
          );
          const summaryMap = new Map(summaries.map((s) => [s.bot.id, s]));
          const items = permittedBots.map((b) => ({
            id: b.id,
            name: b.name,
            role: resolveBotDefaultAttachmentRole(b),
            scope: b.scope,
            hidden: Boolean(b.hidden),
            status: summaryMap.get(b.id)?.status ?? "idle",
            unreadCount: summaryMap.get(b.id)?.unreadCount ?? 0,
            description: b.description ?? null,
            mcpServers: this.botRuntime.describeAttachedMcpNames(b),
          }));
          const text = items
            .map((item) => {
              const mcpInfo =
                item.mcpServers.length > 0 ? ` · MCPs: ${item.mcpServers.join(", ")}` : "";
              const desc = item.description ? ` — ${item.description}` : "";
              const hiddenInfo = item.hidden ? ", hidden=true" : "";
              return `- ${item.id} (${item.name}, role=${item.role}, status=${item.status}${hiddenInfo}${mcpInfo})${desc}`;
            })
            .join("\n");
          return {
            text,
            structuredContent: { bots: items, availableUnattachedBots: [] },
          };
        }
        const liveRef = context.paseo?.agents?.ref?.(context.agent.id);
        const refreshed = liveRef ? await liveRef.refresh().catch(() => null) : null;
        const metadata = refreshed?.agent?.metadata ?? context.agent.metadata;
        const attachedIds = parseAttachedBotIdsMetadata(metadata) ?? [];
        const actorMemberId = await this.resolveCallerMemberId(
          {
            agentId: context.agent.id,
            workspaceId: context.agent.workspaceId,
            cwd: context.agent.cwd,
            title: context.agent.title,
            metadata,
          },
          context.paseo,
        );
        const summaries = await this.botRuntime.listSummariesForIds(
          attachedIds,
          actorMemberId,
          context.paseo,
        );
        const roles = this.resolveEffectiveRolesForIds(
          summaries.map((s) => s.bot.id),
          parseAttachedBotRolesMetadata(metadata),
        );
        const attachedSet = new Set(attachedIds);
        const memberTeams = this.getMemberTeams(actorMemberId);
        const availableUnattachedBots = this.botStore
          .listBots()
          .filter(
            (bot) => !attachedSet.has(bot.id) && canMemberViewBot(bot, actorMemberId, memberTeams),
          )
          .map((bot) => ({
            id: bot.id,
            name: bot.name,
            shortName: bot.shortName ?? null,
            scope: bot.scope,
            hidden: Boolean(bot.hidden),
            defaultRole: resolveBotDefaultAttachmentRole(bot),
            description: bot.description ?? null,
          }));
        const unattachedLines = availableUnattachedBots
          .map((item) => {
            const alias = item.shortName ? ` / @${item.shortName}` : "";
            const desc = item.description ? ` — ${item.description}` : "";
            const hiddenInfo = item.hidden ? ", hidden=true" : "";
            return `- ${item.id} (${item.name}${alias}, scope=${item.scope}, defaultRole=${item.defaultRole}${hiddenInfo})${desc}`;
          })
          .join("\n");

        if (summaries.length === 0) {
          const baseText =
            "No team bots are currently attached to this agent. Ask the user to attach one via `+ Bot` in the composer or the Bots panel.";
          const text =
            availableUnattachedBots.length > 0
              ? `${baseText}\n\nAvailable bots on this host (visible to caller, not yet attached):\n${unattachedLines}`
              : baseText;
          return {
            text,
            structuredContent: { bots: [], availableUnattachedBots },
          };
        }
        const items = summaries.map((sum) => ({
          id: sum.bot.id,
          name: sum.bot.name,
          role: roles[sum.bot.id] ?? "collaborator",
          scope: sum.bot.scope,
          hidden: Boolean(sum.bot.hidden),
          status: sum.status,
          unreadCount: sum.unreadCount,
          description: sum.bot.description ?? null,
          mcpServers: this.botRuntime.describeAttachedMcpNames(sum.bot),
        }));
        const attachedText = items
          .map((item) => {
            const mcpInfo =
              item.mcpServers.length > 0 ? ` · MCPs: ${item.mcpServers.join(", ")}` : "";
            const desc = item.description ? ` — ${item.description}` : "";
            const hiddenInfo = item.hidden ? ", hidden=true" : "";
            return `- ${item.id} (${item.name}, role=${item.role}, status=${item.status}${hiddenInfo}${mcpInfo})${desc}`;
          })
          .join("\n");
        const text =
          availableUnattachedBots.length > 0
            ? `${attachedText}\n\nAvailable bots on this host (not yet attached — ask the user to attach via \`+ Bot\` in the composer or the Bots panel before delegating):\n${unattachedLines}`
            : attachedText;
        return {
          text,
          structuredContent: { bots: items, availableUnattachedBots },
        };
      },
    });

    const delegateTool = defineAgentTool({
      name: "team_bot_delegate",
      title: "Delegate Task to Attached Team Bot",
      description:
        "Delegate a self-contained task, plan review, change review, or decision request to an attached Team Collab bot. The bot runs in its own isolated thread with its own Soul, Memory, MCPs, and guardrails (Bot->Bot and taskId-bound delegations default to per-task isolated threads; human agents without taskId reuse one caller thread).",
      input: z.object({
        botId: BotIdSchema.describe("ID of an attached bot"),
        title: z
          .string()
          .trim()
          .max(120)
          .optional()
          .describe("Optional concise 6-24 char short title for the delegation thread and task"),
        task: z.string().trim().min(1).max(16000).describe("Clear task instructions for the bot"),
        intent: BotDelegationIntentSchema.optional().describe(
          "task for normal delegation; review_plan, review_changes, or decision for delegated review/approval",
        ),
        contextSummary: z
          .string()
          .trim()
          .max(4000)
          .optional()
          .describe("Relevant background or constraints from the current task"),
        mode: z
          .enum(["auto", "sync", "async"])
          .optional()
          .default("auto")
          .describe(
            "auto/sync wait briefly then fall back to async callback; async returns at once",
          ),
        threadMode: BotDelegationThreadModeSchema.optional()
          .default("auto")
          .describe(
            "Thread routing: auto (default: reuse_caller for human agents without taskId; per_task when taskId is provided or caller is a bot), reuse_caller (one thread per caller), per_task (isolated thread per taskId; pass returned Task ID on follow-ups to resume it), or new_thread (always start a fresh thread)",
          ),
        taskId: BotTaskIdSchema.optional().describe(
          "Existing task ID to bind or follow up on; pass the Task ID returned by [Bot Result] to resume the exact same per-task thread on follow-up or rework (if owned by another bot without parentTaskId, spawns an isolated child task)",
        ),
        parentTaskId: BotTaskIdSchema.optional().describe(
          "Optional parent task ID when delegating a subtask across bots",
        ),
        trackTask: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            "Whether to track this delegation as a structured task (default true). Set false for pure notifications, status confirmations, or close-task notices to skip creating wrapper and caller-backfill tasks.",
          ),
        timeoutSec: z
          .number()
          .int()
          .min(MIN_SYNC_TIMEOUT_SEC)
          .max(MAX_SYNC_TIMEOUT_SEC)
          .optional()
          .default(DEFAULT_SYNC_TIMEOUT_SEC),
      }),
      execute: async (rawInput, context) => {
        const isManagedCaller =
          isManagedBotMetadata(context.agent.metadata) || isManagedBotDirectory(context.agent.cwd);

        let bot: BotDefinition | null = null;
        let callerBot: BotDefinition | null = null;
        let callerThreadId: string | null = null;
        let callerThread: BotThreadSummary | null = null;
        let callerParentDel: BotDelegationRecord | null = null;
        let callerTeams: string[] = [];
        let callerCurrentDepth = 0;
        let callerCurrentChain: string[] = [];
        let actorMemberId: string | null = null;
        let callerTitle: string | null = context.agent.title ?? null;
        let callerWorkspaceId: string | null = context.agent.workspaceId ?? null;
        let guardrailWorkspaceDir: string | null | undefined = context.agent.cwd;
        let botRole: BotAttachmentRole = "collaborator";
        let callerBotId: string | null = null;
        let nextDepth = 1;
        let nextChain: string[] = [];
        let auditActorSource: AuditActorSource = "native_session";

        if (isManagedCaller) {
          const callerCtx = this.resolveManagedCallerContext({
            agentId: context.agent.id,
            cwd: context.agent.cwd,
            metadata: context.agent.metadata,
          });
          if (!callerCtx.ok) {
            return { text: callerCtx.reason, isError: true };
          }
          bot = this.botStore.getBot(rawInput.botId);
          if (!bot) {
            return {
              text: `Bot '${rawInput.botId}' was not found on this host.`,
              isError: true,
            };
          }
          const check = canBotDelegateToTarget({
            callerBot: callerCtx.callerBot,
            targetBot: bot,
            actorMemberId: callerCtx.actorMemberId,
            actorTeams: callerCtx.actorTeams,
            currentDepth: callerCtx.currentDepth,
            delegationChain: callerCtx.currentChain,
          });
          if (!check.ok) {
            return {
              text: check.reason,
              isError: true,
              structuredContent: {
                errorCode: check.errorCode,
                botId: bot.id,
                currentDepth: callerCtx.currentDepth,
                delegationChain: callerCtx.currentChain,
              },
            };
          }
          actorMemberId = callerCtx.actorMemberId;
          callerTitle = `Bot ${callerCtx.callerBot.name}`;
          callerWorkspaceId = callerCtx.parentDel?.callerWorkspaceId ?? null;
          guardrailWorkspaceDir = null;
          botRole = resolveBotDefaultAttachmentRole(bot);
          callerBot = callerCtx.callerBot;
          callerBotId = callerCtx.callerBot.id;
          callerThreadId = callerCtx.callerThreadId;
          callerThread = callerCtx.callerThread;
          callerParentDel = callerCtx.parentDel;
          callerTeams = callerCtx.actorTeams;
          callerCurrentDepth = callerCtx.currentDepth;
          callerCurrentChain = callerCtx.currentChain;
          nextDepth = check.nextDepth;
          nextChain = check.nextChain;
          auditActorSource = "system";
        } else {
          const liveRef = context.paseo?.agents?.ref?.(context.agent.id);
          const refreshed = liveRef ? await liveRef.refresh().catch(() => null) : null;
          const metadata = refreshed?.agent?.metadata ?? context.agent.metadata;
          callerTitle = refreshed?.agent?.title ?? context.agent.title ?? null;
          callerWorkspaceId = refreshed?.agent?.workspaceId ?? context.agent.workspaceId ?? null;
          const attachedIds = parseAttachedBotIdsMetadata(metadata) ?? [];

          if (!attachedIds.includes(rawInput.botId)) {
            const candidate = this.botStore.getBot(rawInput.botId);
            if (candidate) {
              const unattachedActorId = await this.resolveCallerMemberId(
                {
                  agentId: context.agent.id,
                  workspaceId: callerWorkspaceId,
                  cwd: context.agent.cwd,
                  title: callerTitle,
                  metadata,
                },
                context.paseo,
              );
              const unattachedTeams = this.getMemberTeams(unattachedActorId);
              if (canMemberViewBot(candidate, unattachedActorId, unattachedTeams)) {
                const actionHint = `Ask the user to click '+ Bot' below the composer (or open the Bots panel on this agent) and attach ${candidate.name} (${candidate.id}), then retry delegation.`;
                return {
                  text: `Bot '${candidate.id}' (${candidate.name}) is available on this host, but is not attached to this agent yet. ${actionHint} Currently attached bots: ${attachedIds.join(", ") || "none"}.`,
                  isError: true,
                  structuredContent: {
                    errorCode: "attach_required",
                    attachRequired: true,
                    botId: candidate.id,
                    botName: candidate.name,
                    shortName: candidate.shortName ?? null,
                    scope: candidate.scope,
                    defaultRole: resolveBotDefaultAttachmentRole(candidate),
                    attachedBotIds: attachedIds,
                    actionHint,
                  },
                };
              }
            }
            return {
              text: `Bot '${rawInput.botId}' is not attached to this agent. Attached bots: ${attachedIds.join(", ") || "none"}.`,
              isError: true,
            };
          }

          bot = this.botStore.getBot(rawInput.botId);
          if (!bot) {
            return {
              text: `Bot '${rawInput.botId}' was not found on this host.`,
              isError: true,
            };
          }

          actorMemberId = await this.resolveCallerMemberId(
            {
              agentId: context.agent.id,
              workspaceId: callerWorkspaceId,
              cwd: context.agent.cwd,
              title: callerTitle,
              metadata,
            },
            context.paseo,
          );
          const memberTeams = this.getMemberTeams(actorMemberId);
          if (!canMemberViewBot(bot, actorMemberId, memberTeams)) {
            return {
              text: `Permission denied: caller member cannot access bot '${bot.id}'.`,
              isError: true,
            };
          }
          botRole =
            parseAttachedBotRolesMetadata(metadata)[bot.id] ?? resolveBotDefaultAttachmentRole(bot);
          nextChain = [bot.id];
        }

        const wsInfo = await this.resolveWorkspaceProjectCandidates(
          callerWorkspaceId,
          guardrailWorkspaceDir,
          context.paseo,
        );
        if (!isProjectAllowedByGuardrails(bot.guardrails, wsInfo.candidates)) {
          return {
            text: `Guardrail blocked: workspace project is outside bot '${bot.id}' allowedProjectKeys.`,
            isError: true,
          };
        }

        const scheduler = this.getScheduler();
        if (scheduler) {
          const guard = scheduler.getGuardrailStatus(bot);
          if (guard.pausedByGuardrail) {
            const msg = guard.pauseReason || `Bot '${bot.id}' is paused by guardrail.`;
            this.recordTriggerAudit({
              botId: bot.id,
              callerAgentId: context.agent.id,
              status: "blocked_paused",
              summary: msg,
            });
            return { text: msg, isError: true };
          }
          if (
            bot.guardrails.dailyBudgetUsd > 0 &&
            guard.dailySpentUsd >= bot.guardrails.dailyBudgetUsd
          ) {
            const msg = `Bot '${bot.id}' daily budget limit exceeded ($${guard.dailySpentUsd.toFixed(2)} >= $${bot.guardrails.dailyBudgetUsd.toFixed(2)}).`;
            this.recordTriggerAudit({
              botId: bot.id,
              callerAgentId: context.agent.id,
              status: "blocked_budget",
              summary: msg,
            });
            return { text: msg, isError: true };
          }
          if (guard.autoRunsLastHour >= bot.guardrails.maxAutoRunsPerHour) {
            const msg = `Bot '${bot.id}' hourly auto-run limit reached (${guard.autoRunsLastHour}/${bot.guardrails.maxAutoRunsPerHour}).`;
            this.recordTriggerAudit({
              botId: bot.id,
              callerAgentId: context.agent.id,
              status: "blocked_rate_limit",
              summary: msg,
            });
            return { text: msg, isError: true };
          }
        }

        const explicitTitle = normalizeDelegationTitle(rawInput.title, 60);
        const taskSummary = rawInput.task.trim().replace(/\s+/g, " ").slice(0, 240);
        const normalizedTaskSummary = taskSummary.toLowerCase();
        const plannedIntent: BotDelegationIntent =
          rawInput.intent ?? (botRole === "approver" ? "review_plan" : "task");
        const requestedThreadMode: BotDelegationThreadMode = rawInput.threadMode ?? "auto";
        const trackTask = rawInput.trackTask !== false;
        const cleanRequestedTaskId = rawInput.taskId?.trim() || null;
        const cleanRequestedParentTaskId = rawInput.parentTaskId?.trim() || null;
        if (!trackTask && (cleanRequestedTaskId || cleanRequestedParentTaskId)) {
          return {
            text: "Invalid arguments: trackTask=false cannot be combined with taskId or parentTaskId. Reference the task ID inside the task text, or omit trackTask: false.",
            isError: true,
            structuredContent: {
              errorCode: "invalid_arguments",
              botId: bot.id,
              trackTask: false,
            },
          };
        }
        if (!trackTask && requestedThreadMode === "per_task") {
          return {
            text: 'Invalid arguments: trackTask=false cannot be combined with threadMode="per_task". Use threadMode="reuse_caller", "new_thread", or omit threadMode.',
            isError: true,
            structuredContent: {
              errorCode: "invalid_arguments",
              botId: bot.id,
              trackTask: false,
            },
          };
        }
        let spawnsChild = false;
        let resolvedCallerTaskId: string | null = null;
        let effectiveParentTaskId: string | null = cleanRequestedParentTaskId;
        let callerTaskResolution: CallerTaskResolution | undefined;
        let backfillCallerTask = false;
        let ambiguousCandidateTaskIds: string[] = [];
        let explicitReuseTaskId: string | null = null;
        let dedupTaskId: string | null = null;

        if (trackTask && this.botTaskService) {
          if (cleanRequestedTaskId || cleanRequestedParentTaskId) {
            try {
              const refPlan = this.botTaskService.validateDelegationTaskRefs({
                callerBot,
                actorMemberId,
                targetBotId: bot.id,
                requestedTaskId: cleanRequestedTaskId,
                requestedParentTaskId: cleanRequestedParentTaskId,
                callerCurrentDepth,
                callerCurrentChain,
                actorTeams: callerTeams,
                isCallerInDelegationThread: Boolean(
                  callerThread && resolveBotThreadKind(callerThread) === "delegation",
                ),
              });
              spawnsChild = refPlan.spawnsChild;
              if (refPlan.nextDepth !== undefined) nextDepth = refPlan.nextDepth;
              if (refPlan.nextChain !== undefined) nextChain = refPlan.nextChain;
            } catch (err) {
              if (err instanceof DelegationTaskRefError) {
                return {
                  text: err.message,
                  isError: true,
                  structuredContent: {
                    errorCode: err.errorCode,
                    botId: bot.id,
                    currentDepth: err.currentDepth ?? callerCurrentDepth,
                    delegationChain: err.delegationChain ?? callerCurrentChain,
                  },
                };
              }
              return {
                text: err instanceof Error ? err.message : String(err),
                isError: true,
              };
            }
            if (cleanRequestedParentTaskId) {
              effectiveParentTaskId = cleanRequestedParentTaskId;
              callerTaskResolution = "explicit_parent";
              if (
                callerBot &&
                this.memoryStore.getTask(cleanRequestedParentTaskId)?.ownerBotId === callerBot.id
              ) {
                resolvedCallerTaskId = cleanRequestedParentTaskId;
              }
            } else if (cleanRequestedTaskId && spawnsChild) {
              effectiveParentTaskId = cleanRequestedTaskId;
              callerTaskResolution = "explicit_task_parent";
              if (
                callerBot &&
                this.memoryStore.getTask(cleanRequestedTaskId)?.ownerBotId === callerBot.id
              ) {
                resolvedCallerTaskId = cleanRequestedTaskId;
              }
            } else if (cleanRequestedTaskId) {
              explicitReuseTaskId = cleanRequestedTaskId;
              callerTaskResolution = "reuse_target_task";
              if (callerBot) {
                const targetTaskRow = this.memoryStore.getTask(cleanRequestedTaskId);
                if (
                  targetTaskRow?.parentTaskId &&
                  this.memoryStore.getTask(targetTaskRow.parentTaskId)?.ownerBotId === callerBot.id
                ) {
                  resolvedCallerTaskId = targetTaskRow.parentTaskId;
                } else if (callerThreadId) {
                  const candidates = this.botTaskService.listActiveTasksForBotThread(
                    callerBot.id,
                    callerThreadId,
                  );
                  const mutatedSet = this.getTurnMutatedTaskIds(context.agent.id);
                  const turnMatches = candidates.filter((t) => mutatedSet.has(t.taskId));
                  if (turnMatches.length === 1) {
                    resolvedCallerTaskId = turnMatches[0]!.taskId;
                  } else if (candidates.length === 1) {
                    resolvedCallerTaskId = candidates[0]!.taskId;
                  }
                }
              }
            }
          } else if (callerBot && callerThreadId) {
            const candidates = this.botTaskService.listActiveTasksForBotThread(
              callerBot.id,
              callerThreadId,
            );
            const mutatedSet = this.getTurnMutatedTaskIds(context.agent.id);
            const turnMatches = candidates.filter((t) => mutatedSet.has(t.taskId));
            if (turnMatches.length === 1) {
              resolvedCallerTaskId = turnMatches[0]!.taskId;
              effectiveParentTaskId = resolvedCallerTaskId;
              callerTaskResolution = "matched_current_turn";
            } else if (candidates.length === 1) {
              resolvedCallerTaskId = candidates[0]!.taskId;
              effectiveParentTaskId = resolvedCallerTaskId;
              callerTaskResolution = "matched_single_active";
            } else {
              backfillCallerTask = true;
              callerTaskResolution =
                candidates.length === 0 ? "auto_backfilled_empty" : "auto_backfilled_ambiguous";
              if (candidates.length > 1) {
                ambiguousCandidateTaskIds = candidates.slice(0, 5).map((t) => t.taskId);
              }
            }
            if (effectiveParentTaskId) {
              try {
                const refPlan = this.botTaskService.validateDelegationTaskRefs({
                  callerBot,
                  actorMemberId,
                  targetBotId: bot.id,
                  requestedParentTaskId: effectiveParentTaskId,
                  callerCurrentDepth,
                  callerCurrentChain,
                  actorTeams: callerTeams,
                  isCallerInDelegationThread: Boolean(
                    callerThread && resolveBotThreadKind(callerThread) === "delegation",
                  ),
                });
                if (refPlan.nextDepth !== undefined) nextDepth = refPlan.nextDepth;
                if (refPlan.nextChain !== undefined) nextChain = refPlan.nextChain;
              } catch (err) {
                if (err instanceof DelegationTaskRefError) {
                  return {
                    text: err.message,
                    isError: true,
                    structuredContent: {
                      errorCode: err.errorCode,
                      botId: bot.id,
                      currentDepth: err.currentDepth ?? callerCurrentDepth,
                      delegationChain: err.delegationChain ?? callerCurrentChain,
                    },
                  };
                }
                return {
                  text: err instanceof Error ? err.message : String(err),
                  isError: true,
                };
              }
            }
          }

          if (
            !cleanRequestedTaskId &&
            requestedThreadMode !== "new_thread" &&
            !explicitReuseTaskId
          ) {
            const dupRow = this.botTaskService.findRecentDuplicateDelegationTask({
              effectiveParentTaskId,
              targetBotId: bot.id,
              normalizedTaskSummary,
              intent: plannedIntent,
            });
            if (dupRow) {
              dedupTaskId = dupRow.taskId;
            }
          }
        }

        let resolvedThreadMode: "reuse_caller" | "per_task" | "new_thread";
        if (requestedThreadMode === "reuse_caller" || requestedThreadMode === "new_thread") {
          resolvedThreadMode = requestedThreadMode;
        } else if (!trackTask) {
          resolvedThreadMode = "reuse_caller";
        } else if (
          requestedThreadMode === "per_task" ||
          cleanRequestedTaskId ||
          callerBotId !== null
        ) {
          resolvedThreadMode = "per_task";
        } else {
          resolvedThreadMode = "reuse_caller";
        }

        let preallocatedTaskId: string | null = null;
        let threadTaskKey: string | null = null;
        if (resolvedThreadMode === "per_task") {
          if (cleanRequestedTaskId && !spawnsChild) {
            threadTaskKey = cleanRequestedTaskId;
          } else if (dedupTaskId) {
            threadTaskKey = dedupTaskId;
          } else {
            preallocatedTaskId = generateBotTaskId();
            threadTaskKey = preallocatedTaskId;
          }
        }

        let createdActualThreadId: string | null = null;
        const pendingEntry = {
          actorMemberId,
          depth: nextDepth,
          delegationChain: nextChain,
        };
        let thread!: Awaited<ReturnType<BotRuntime["ensureDelegationThread"]>>;
        let delegationCreated = false;
        let intent!: BotDelegationIntent;
        let delegationId!: string;
        let mode!: BotDelegationMode;
        let taskId: string | null = null;
        let taskAutoCreated = false;
        try {
          try {
            thread = await this.botRuntime.ensureDelegationThread({
              bot,
              callerAgentId: context.agent.id,
              callerTitle,
              taskSummary,
              rawTask: rawInput.task,
              title: explicitTitle,
              actorMemberId,
              threadMode: resolvedThreadMode,
              taskId: threadTaskKey,
              paseo: context.paseo,
              onBeforeCreateThreadAgent: (actualThreadId) => {
                this.pendingOpenContextByThreadId.set(actualThreadId, pendingEntry);
                createdActualThreadId = actualThreadId;
              },
            });
          } catch (threadErr) {
            const msg = threadErr instanceof Error ? threadErr.message : String(threadErr);
            this.recordTriggerAudit({
              botId: bot.id,
              callerAgentId: context.agent.id,
              status: "failed",
              summary: `Delegation thread creation failed: ${msg}`.slice(0, 240),
            });
            return {
              text: `Failed to create delegation thread for bot '${bot.id}': ${msg}`,
              isError: true,
            };
          }

          const checkActiveConflict = () => {
            const existingActive = this.memoryStore.listActiveDelegationsByBotAgentId(
              thread.agentId,
            );
            const blockedPending = existingActive.find(
              (item) => item.status === "waiting_permission" || item.status === "needs_input",
            );
            if (blockedPending) {
              return {
                text: `Bot '${bot.id}' thread '${thread.title}' already has pending delegation ${blockedPending.delegationId} (${blockedPending.status}). Ask the user to respond in the Bots panel or Bot workbench before sending another task to this bot.`,
                isError: true,
              };
            }
            const runningConflict = existingActive.find((item) => item.status === "running");
            if (runningConflict) {
              return {
                text: `Bot '${bot.id}' thread '${thread.title}' is busy with active delegation ${runningConflict.delegationId}. Wait for it to finish before sending another task to this bot.`,
                isError: true,
                structuredContent: {
                  errorCode: "bot_busy",
                  botId: bot.id,
                  threadId: thread.threadId,
                  activeDelegationId: runningConflict.delegationId,
                },
              };
            }
            return null;
          };

          const initialBlockedNeedsInput = this.memoryStore
            .listActiveDelegationsByBotAgentId(thread.agentId)
            .find((item) => item.status === "needs_input");
          if (initialBlockedNeedsInput) {
            await this.tryRecoverStaleNeedsInputDelegation(initialBlockedNeedsInput, context.paseo);
          }

          const initialConflict = checkActiveConflict();
          if (initialConflict) {
            return initialConflict;
          }
          const liveBusy = await this.botRuntime.inspectLiveAgentBusyState(
            thread.agentId,
            context.paseo,
          );
          if (liveBusy.busy) {
            return {
              text: `Bot '${bot.id}' thread '${thread.title}' is currently busy running a turn. Wait for it to finish before sending another task to this bot.`,
              isError: true,
              structuredContent: {
                errorCode: "bot_busy",
                botId: bot.id,
                threadId: thread.threadId,
                activeDelegationId: null,
                reason: "agent_running",
              },
            };
          }
          const postAwaitBlockedNeedsInput = this.memoryStore
            .listActiveDelegationsByBotAgentId(thread.agentId)
            .find((item) => item.status === "needs_input");
          if (postAwaitBlockedNeedsInput) {
            await this.tryRecoverStaleNeedsInputDelegation(
              postAwaitBlockedNeedsInput,
              context.paseo,
            );
          }
          const postAwaitConflict = checkActiveConflict();
          if (postAwaitConflict) {
            return postAwaitConflict;
          }

          intent = plannedIntent;
          delegationId = `${trackTask ? "del" : "del_nt"}_${crypto.randomBytes(6).toString("hex")}`;
          const nowIso = new Date().toISOString();
          mode = rawInput.mode ?? "auto";

          this.memoryStore.createDelegation({
            delegationId,
            callerAgentId: context.agent.id,
            callerWorkspaceId,
            callerTitle,
            callerBotId,
            callerThreadId,
            callerTaskId: resolvedCallerTaskId,
            depth: nextDepth,
            delegationChain: nextChain,
            botId: bot.id,
            botName: bot.name,
            botThreadId: thread.threadId,
            botAgentId: thread.agentId,
            actorMemberId,
            taskSummary,
            intent,
            mode,
            status: "running",
            verdict: null,
            resultSummary: null,
            callbackDelivered: false,
            createdAt: nowIso,
            updatedAt: nowIso,
            completedAt: null,
          });
          delegationCreated = true;
          this.memoryStore.setThreadDelegationSettled(thread.threadId, null);
        } finally {
          if (
            createdActualThreadId &&
            this.pendingOpenContextByThreadId.get(createdActualThreadId) === pendingEntry
          ) {
            this.pendingOpenContextByThreadId.delete(createdActualThreadId);
          }
        }
        if (!delegationCreated) {
          return { text: "Delegation creation aborted.", isError: true };
        }

        if (trackTask && this.botTaskService) {
          try {
            const taskRes = await this.botTaskService.ensureTaskForDelegation({
              delegationId,
              targetBot: bot,
              taskContent: {
                rawTask: rawInput.task,
                title: explicitTitle,
              },
              taskRef: {
                requestedTaskId: rawInput.taskId,
                requestedParentTaskId: spawnsChild
                  ? cleanRequestedParentTaskId
                  : effectiveParentTaskId,
                preallocatedTaskId,
                reuseTargetTaskId: explicitReuseTaskId ?? dedupTaskId,
              },
              ...(backfillCallerTask
                ? {
                    callerBackfill: {
                      enabled: true,
                      resolution: callerTaskResolution,
                      ambiguousCandidateTaskIds,
                      parentDelegationCallerBotId: callerParentDel?.callerBotId ?? null,
                    },
                  }
                : {}),
              paseo: context.paseo as never,
            });
            taskId = taskRes.taskId;
            taskAutoCreated = taskRes.autoCreated;
            resolvedCallerTaskId = taskRes.callerTaskId ?? resolvedCallerTaskId;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const failedAt = new Date().toISOString();
            this.memoryStore.updateDelegationStatus(delegationId, {
              status: "failed",
              resultSummary: msg,
              completedAt: failedAt,
              updatedAt: failedAt,
            });
            this.memoryStore.deliveryGate.claimDelegationDelivery(delegationId, failedAt);
            this.botTaskService?.notifyDelegationUpdated(
              {
                delegationId,
                botId: bot.id,
                callerBotId,
                botAgentId: thread.agentId,
                taskId,
                status: "failed",
              },
              failedAt,
            );
            this.markThreadSettledIfIdle(thread.threadId, thread.agentId, failedAt);
            const isUnreachableFreshThread =
              createdActualThreadId !== null &&
              createdActualThreadId === thread.threadId &&
              (preallocatedTaskId !== null || resolvedThreadMode === "new_thread");
            if (isUnreachableFreshThread) {
              const agentRef = context.paseo?.agents?.ref?.(thread.agentId) as
                | { archive?: () => Promise<unknown> }
                | undefined;
              let archivedViaPaseo = false;
              if (typeof agentRef?.archive === "function") {
                try {
                  await agentRef.archive();
                  archivedViaPaseo = true;
                } catch {
                  archivedViaPaseo = false;
                }
              }
              if (archivedViaPaseo) {
                this.botRuntime.handleManagedAgentArchived(thread.agentId, failedAt);
              } else {
                this.memoryStore.archiveThreadWithPrimaryFallback({
                  botId: bot.id,
                  threadId: thread.threadId,
                  reason: "auto_stale",
                  timestamp: failedAt,
                });
              }
            }
            this.recordTriggerAudit({
              botId: bot.id,
              callerAgentId: context.agent.id,
              status: "failed",
              summary: `Delegation task binding failed: ${msg}`,
            });
            return {
              text: `Failed to bind task for delegation to bot '${bot.id}': ${msg}`,
              isError: true,
            };
          }
        }

        let waiterPromise: Promise<
          SyncWaitEvent | { kind: "timeout" } | { kind: "aborted" }
        > | null = null;
        const timeoutMs = (rawInput.timeoutSec ?? DEFAULT_SYNC_TIMEOUT_SEC) * 1000;
        let onAbort: (() => void) | null = null;

        if (mode !== "async") {
          waiterPromise = new Promise((resolve) => {
            const cleanup = () => {
              this.syncWaiters.delete(delegationId);
              if (onAbort) {
                context.signal.removeEventListener("abort", onAbort);
                onAbort = null;
              }
            };
            const timer = setTimeout(() => {
              cleanup();
              resolve({ kind: "timeout" });
            }, timeoutMs);
            if (typeof (timer as { unref?: () => void }).unref === "function") {
              (timer as { unref: () => void }).unref();
            }
            const entry: SyncWaiterEntry = {
              timer,
              aborted: false,
              signal: context.signal,
              resolve: (event) => {
                if (onAbort) {
                  context.signal.removeEventListener("abort", onAbort);
                  onAbort = null;
                }
                resolve(event);
              },
            };
            onAbort = () => {
              entry.aborted = true;
              this.memoryStore.markDelegationSyncFallback(delegationId);
              this.clearTurnMutatedTasks(context.agent.id);
              clearTimeout(timer);
              cleanup();
              resolve({ kind: "aborted" });
            };
            if (context.signal.aborted) {
              entry.aborted = true;
              this.memoryStore.markDelegationSyncFallback(delegationId);
              clearTimeout(timer);
              cleanup();
              resolve({ kind: "aborted" });
              return;
            }
            context.signal.addEventListener("abort", onAbort, { once: true });
            this.syncWaiters.set(delegationId, entry);
          });
        }

        const envelope = this.buildDelegationTaskEnvelope({
          callerAgentId: context.agent.id,
          callerTitle,
          callerWorkspaceId,
          workspaceName: wsInfo.workspaceName,
          projectName: wsInfo.projectName,
          branch: wsInfo.branch,
          cwd: wsInfo.cwd,
          delegationId,
          taskId,
          role: botRole,
          intent,
          task: rawInput.task,
          contextSummary: rawInput.contextSummary,
        });

        this.pendingDispatchByAgentId.set(thread.agentId, {
          delegationId,
          dispatchedAtMs: Date.now(),
        });
        try {
          await this.botRuntime.dispatchDelegatedTurn({
            bot,
            thread,
            text: envelope,
            paseo: context.paseo,
          });
          this.recordTriggerAudit({
            botId: bot.id,
            callerAgentId: context.agent.id,
            status: "completed",
            summary: `[audit:dispatched] Delegated by agent '${callerTitle || context.agent.id}': ${taskSummary}`,
          });
          this.recordDelegationAudit({
            bot,
            callerAgentId: context.agent.id,
            actorMemberId,
            actorSource: auditActorSource,
            action: "bot.delegation.dispatch",
            riskLevel: "info",
            summary: `Agent '${callerTitle || context.agent.id}' delegated task to bot '${bot.id}'`,
            detail: JSON.stringify({
              delegationId,
              threadId: thread.threadId,
              threadMode: resolvedThreadMode,
              mode,
              callerBotId,
              depth: nextDepth,
              ...(!trackTask ? { trackTask: false } : {}),
            }),
          });
        } catch (err) {
          this.clearPendingIfMatches(thread.agentId, delegationId);
          const entry = this.syncWaiters.get(delegationId);
          if (entry) {
            clearTimeout(entry.timer);
            this.syncWaiters.delete(delegationId);
          }
          if (onAbort) {
            context.signal.removeEventListener("abort", onAbort);
            onAbort = null;
          }
          const msg = err instanceof Error ? err.message : String(err);
          const failedAt = new Date().toISOString();
          this.memoryStore.updateDelegationStatus(delegationId, {
            status: "failed",
            resultSummary: msg,
            completedAt: failedAt,
            updatedAt: failedAt,
          });
          this.memoryStore.deliveryGate.claimDelegationDelivery(delegationId, failedAt);
          this.botTaskService?.notifyDelegationUpdated(
            {
              delegationId,
              botId: bot.id,
              callerBotId,
              botAgentId: thread.agentId,
              taskId,
              status: "failed",
            },
            failedAt,
          );
          this.markThreadSettledIfIdle(thread.threadId, thread.agentId, failedAt);
          this.recordTriggerAudit({
            botId: bot.id,
            callerAgentId: context.agent.id,
            status: "failed",
            summary: `Delegation dispatch failed: ${msg}`,
          });
          return {
            text: `Failed to dispatch task to bot '${bot.id}': ${msg}`,
            isError: true,
          };
        }

        const reparentHint =
          callerTaskResolution === "auto_backfilled_ambiguous" && resolvedCallerTaskId
            ? `Multiple active caller tasks found; created ${resolvedCallerTaskId} without guessing. Use bot_task_update(taskId="${resolvedCallerTaskId}", parentTaskId="<candidateId>") to reparent if needed.`
            : null;
        const callerMeta = {
          ...(resolvedCallerTaskId ? { callerTaskId: resolvedCallerTaskId } : {}),
          ...(callerTaskResolution ? { callerTaskResolution } : {}),
          ...(callerTaskResolution === "auto_backfilled_ambiguous"
            ? { ambiguousCandidateTaskIds, reparentHint }
            : {}),
        };
        const reparentSuffix = reparentHint ? `\nNote: ${reparentHint}` : "";

        const trackTaskMeta = !trackTask ? { trackTask: false as const } : {};
        const contextCallId = extractContextToolCallId(context);

        if (!waiterPromise) {
          const structuredContent = {
            delegationId,
            ...(taskId ? { taskId, taskAutoCreated } : {}),
            ...trackTaskMeta,
            ...callerMeta,
            botId: bot.id,
            botName: bot.name,
            threadId: thread.threadId,
            threadTitle: thread.title,
            threadMode: resolvedThreadMode,
            intent,
            status: "running" as const,
            mode: "async" as const,
          };
          this.enqueueCallerFooterCard(context.agent.id, {
            delegationId,
            callId: contextCallId,
            taskId,
            botId: bot.id,
            botName: bot.name,
            threadId: thread.threadId,
            threadTitle: thread.title,
            intent,
            mode: "async",
            title: explicitTitle ?? null,
            rawTask: rawInput.task,
            taskSummary,
            initialStatus: "running",
            verdict: null,
            resultSummary: null,
            isError: false,
            rawCall: {
              ...(contextCallId ? { callId: contextCallId } : {}),
              name: "team_bot_delegate",
              input: rawInput,
              output: structuredContent,
            },
          });
          return {
            text: `Delegated task to ${bot.name} (${bot.id}) in thread '${thread.title}' (delegationId=${delegationId}${taskId ? `, taskId=${taskId}` : ""}, intent=${intent}). Running asynchronously; the result will be sent back here automatically when complete.${reparentSuffix}`,
            structuredContent,
          };
        }

        const outcome = await waiterPromise;
        if (outcome.kind === "terminal") {
          const isFailed = outcome.status === "failed" || outcome.status === "canceled";
          const summaryText = outcome.resultSummary?.trim() || "(no text output)";
          const verdictPart = outcome.verdict ? ` · verdict=${outcome.verdict.toUpperCase()}` : "";
          const prReminderSuffix = outcome.prLinkReminder ? `\n${outcome.prLinkReminder}` : "";
          const structuredContent = {
            delegationId,
            ...(taskId ? { taskId, taskAutoCreated } : {}),
            ...trackTaskMeta,
            ...callerMeta,
            botId: bot.id,
            botName: bot.name,
            threadId: thread.threadId,
            threadTitle: thread.title,
            threadMode: resolvedThreadMode,
            intent,
            status: outcome.status,
            verdict: outcome.verdict,
            resultSummary: summaryText,
            ...(outcome.prLinkReminder ? { prLinkReminder: outcome.prLinkReminder } : {}),
          };
          this.enqueueCallerFooterCard(context.agent.id, {
            delegationId,
            callId: contextCallId,
            taskId,
            botId: bot.id,
            botName: bot.name,
            threadId: thread.threadId,
            threadTitle: thread.title,
            intent,
            mode,
            title: explicitTitle ?? null,
            rawTask: rawInput.task,
            taskSummary,
            initialStatus: outcome.status,
            verdict: outcome.verdict ?? null,
            resultSummary: summaryText,
            isError: isFailed,
            rawCall: {
              ...(contextCallId ? { callId: contextCallId } : {}),
              name: "team_bot_delegate",
              input: rawInput,
              output: structuredContent,
            },
          });
          return {
            text: `[Bot Result · ${bot.name} (${bot.id}) · Delegation ID: ${delegationId}${taskId ? ` · Task ID: ${taskId}` : ""} · status=${outcome.status}${verdictPart}]\n${summaryText}${prReminderSuffix}${reparentSuffix}`,
            isError: isFailed,
            structuredContent,
          };
        }

        if (outcome.kind === "paused") {
          this.memoryStore.markDelegationSyncFallback(delegationId);
          const reasonLabel =
            outcome.status === "waiting_permission"
              ? "waiting for user approval"
              : "waiting for user reply";
          const extra = outcome.resultSummary ? `\nBot note: ${outcome.resultSummary}` : "";
          const structuredContent = {
            delegationId,
            ...(taskId ? { taskId, taskAutoCreated } : {}),
            ...trackTaskMeta,
            ...callerMeta,
            botId: bot.id,
            botName: bot.name,
            threadId: thread.threadId,
            threadTitle: thread.title,
            threadMode: resolvedThreadMode,
            intent,
            status: outcome.status,
            resultSummary: outcome.resultSummary,
          };
          this.enqueueCallerFooterCard(context.agent.id, {
            delegationId,
            callId: contextCallId,
            taskId,
            botId: bot.id,
            botName: bot.name,
            threadId: thread.threadId,
            threadTitle: thread.title,
            intent,
            mode,
            title: explicitTitle ?? null,
            rawTask: rawInput.task,
            taskSummary,
            initialStatus: outcome.status,
            verdict: null,
            resultSummary: outcome.resultSummary ?? null,
            isError: false,
            rawCall: {
              ...(contextCallId ? { callId: contextCallId } : {}),
              name: "team_bot_delegate",
              input: rawInput,
              output: structuredContent,
            },
          });
          return {
            text: `Bot ${bot.name} (${bot.id}) is currently ${reasonLabel} in thread '${thread.title}' (delegationId=${delegationId}${taskId ? `, taskId=${taskId}` : ""}). Ask the user to respond in the Bots panel or Bot workbench; once resumed and completed, the final result will be delivered back here automatically.${extra}${reparentSuffix}`,
            structuredContent,
          };
        }

        this.memoryStore.markDelegationSyncFallback(delegationId);
        const fallbackStructured = {
          delegationId,
          ...(taskId ? { taskId, taskAutoCreated } : {}),
          ...trackTaskMeta,
          ...callerMeta,
          botId: bot.id,
          botName: bot.name,
          threadId: thread.threadId,
          threadTitle: thread.title,
          threadMode: resolvedThreadMode,
          intent,
          status: "running" as const,
          mode: "async_fallback" as const,
        };
        this.enqueueCallerFooterCard(context.agent.id, {
          delegationId,
          callId: contextCallId,
          taskId,
          botId: bot.id,
          botName: bot.name,
          threadId: thread.threadId,
          threadTitle: thread.title,
          intent,
          mode: "async_fallback",
          title: explicitTitle ?? null,
          rawTask: rawInput.task,
          taskSummary,
          initialStatus: "running",
          verdict: null,
          resultSummary: null,
          isError: false,
          rawCall: {
            ...(contextCallId ? { callId: contextCallId } : {}),
            name: "team_bot_delegate",
            input: rawInput,
            output: fallbackStructured,
          },
        });
        return {
          text: `Bot ${bot.name} (${bot.id}) is still working on delegationId=${delegationId}${taskId ? ` (taskId=${taskId})` : ""} in thread '${thread.title}'. Continuing asynchronously; the result will be sent back here automatically when it finishes (or check via team_bot_delegation_status).${reparentSuffix}`,
          structuredContent: fallbackStructured,
        };
      },
    });

    const statusTool = defineAgentTool({
      name: "team_bot_delegation_status",
      title: "Check Bot Delegation Status",
      description:
        "Inspect current status and result summaries of delegated bot tasks owned by this agent.",
      input: z.object({
        delegationId: z.string().trim().min(1).max(128).optional(),
        botId: BotIdSchema.optional(),
        limit: z.number().int().min(1).max(10).optional().default(5),
      }),
      execute: async (rawInput, context) => {
        if (rawInput.delegationId) {
          const del = this.memoryStore.getDelegation(rawInput.delegationId);
          if (!del || del.callerAgentId !== context.agent.id) {
            return {
              text: `Delegation '${rawInput.delegationId}' was not found for this agent.`,
              isError: true,
            };
          }
          const summaryPart = del.resultSummary ? `\nSummary: ${del.resultSummary}` : "";
          const verdictPart = del.verdict ? ` · verdict=${del.verdict.toUpperCase()}` : "";
          return {
            text: `${del.delegationId} · bot=${del.botId} · status=${del.status}${verdictPart} · thread=${del.botThreadId}${summaryPart}`,
            structuredContent: { delegation: del },
          };
        }
        const all = this.memoryStore.listDelegationsForCaller(context.agent.id, 30);
        const filtered = rawInput.botId ? all.filter((d) => d.botId === rawInput.botId) : all;
        const slice = filtered.slice(0, rawInput.limit ?? 5);
        if (slice.length === 0) {
          return {
            text: "No bot delegations recorded for this agent.",
            structuredContent: { delegations: [] },
          };
        }
        const text = slice
          .map((d) => {
            const verdictTag = d.verdict ? ` [${d.verdict.toUpperCase()}]` : "";
            const snippetText = settleResultText(d.resultSummary, {
              surface: "delegationListSnippet",
            });
            const snippet = snippetText ? ` | result: ${snippetText}` : "";
            return `- ${d.delegationId} [${d.status}]${verdictTag} ${d.botName} (${d.botId}): ${d.taskSummary}${snippet}`;
          })
          .join("\n");
        return {
          text,
          structuredContent: { delegations: slice },
        };
      },
    });

    return [listTool, delegateTool, statusTool];
  }

  async handleAgentCreateBefore(
    payload: PluginHookPayload<"agent.create.before">,
    context: PluginHookContext,
  ): Promise<PluginHookResult<"agent.create.before"> | void> {
    const req = payload.request;
    const reqRec = req as Record<string, unknown>;
    const reqLabels =
      reqRec.labels && typeof reqRec.labels === "object"
        ? (reqRec.labels as Record<string, unknown>)
        : null;
    const configRec = req.config as unknown as Record<string, unknown> | undefined;
    const configLabels =
      configRec?.labels && typeof configRec.labels === "object"
        ? (configRec.labels as Record<string, unknown>)
        : null;
    const explicitAttached = parseAttachedBotIdsMetadata(req.metadata);
    const isChildSubagent = Boolean(
      (typeof reqRec.parentAgentId === "string" && reqRec.parentAgentId.trim()) ||
      (typeof reqRec.callerAgentId === "string" && reqRec.callerAgentId.trim()) ||
      (typeof reqLabels?.["paseo.parent-agent-id"] === "string" &&
        String(reqLabels["paseo.parent-agent-id"]).trim()) ||
      (typeof configLabels?.["paseo.parent-agent-id"] === "string" &&
        String(configLabels["paseo.parent-agent-id"]).trim()) ||
      (explicitAttached === null && hasDispatchedByBotMetadata(req.metadata)),
    );
    if (
      reqRec.background === true ||
      reqRec.internal === true ||
      isChildSubagent ||
      isManagedBotMetadata(req.metadata)
    ) {
      return;
    }

    const actorMemberId = await this.resolveCallerMemberId(
      {
        workspaceId: req.workspaceId ?? null,
        cwd: req.config?.cwd ?? null,
        title: req.config?.title ?? null,
        metadata: req.metadata,
      },
      context.paseo,
    );
    const memberTeams = this.getMemberTeams(actorMemberId);

    if (explicitAttached !== null) {
      const allowedExplicit = this.filterVisibleAttachedBots(explicitAttached, actorMemberId).map(
        (b) => b.id,
      );
      if (allowedExplicit.length === explicitAttached.length) {
        return;
      }
      const existingRoles = parseAttachedBotRolesMetadata(req.metadata);
      const prunedRoles = this.resolveEffectiveRolesForIds(allowedExplicit, existingRoles);
      return {
        config: req.config,
        ...(req.env ? { env: req.env } : {}),
        metadata: {
          ...req.metadata,
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: allowedExplicit,
          [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: prunedRoles,
        },
      };
    }

    const allBots = this.botStore.listBots();
    const candidates = allBots.filter((b) => resolveBotAutoAttachMode(b) !== "off");
    if (candidates.length === 0) {
      return;
    }

    const wsInfo = await this.resolveWorkspaceProjectCandidates(
      req.workspaceId ?? null,
      req.config?.cwd ?? null,
      context.paseo,
    );
    const autoIds: string[] = [];
    for (const bot of candidates) {
      const mode = resolveBotAutoAttachMode(bot);
      if (!canMemberViewBot(bot, actorMemberId, memberTeams)) {
        continue;
      }
      if (
        mode === "allowed_projects" &&
        !isProjectAllowedByGuardrails(bot.guardrails, wsInfo.candidates)
      ) {
        continue;
      }
      autoIds.push(bot.id);
      if (autoIds.length >= 20) break;
    }
    if (autoIds.length === 0) {
      return;
    }
    const autoRoles = this.resolveEffectiveRolesForIds(autoIds, {});
    return {
      config: req.config,
      ...(req.env ? { env: req.env } : {}),
      metadata: {
        ...req.metadata,
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: autoIds,
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: autoRoles,
      },
    };
  }

  async handleAgentOpenBefore(
    payload: PluginHookPayload<"agent.open.before">,
    context: PluginHookContext,
  ): Promise<PluginHookResult<"agent.open.before"> | void> {
    const { request } = payload;
    const reqRec = request as unknown as Record<string, unknown>;
    const isInternal = reqRec.internal === true;
    const explicitAttached = parseAttachedBotIdsMetadata(request.metadata);
    const isChildSubagent = Boolean(
      (typeof reqRec.parentAgentId === "string" && reqRec.parentAgentId.trim()) ||
      request.labels?.["paseo.parent-agent-id"]?.trim() ||
      (explicitAttached === null && hasDispatchedByBotMetadata(request.metadata)),
    );
    if (
      request.background === true ||
      request.purpose === "history" ||
      isInternal ||
      isChildSubagent ||
      isManagedBotMetadata(request.metadata) ||
      isManagedBotDirectory(request.cwd)
    ) {
      return;
    }

    const attachedIds = explicitAttached ?? [];
    if (attachedIds.length === 0) {
      this.openedSignatureByAgent.delete(request.agentId);
      return;
    }

    const actorMemberId = await this.resolveCallerMemberId(
      {
        agentId: request.agentId,
        workspaceId: request.workspaceId,
        cwd: request.cwd,
        title: request.title,
        metadata: request.metadata,
        labels: request.labels,
      },
      context.paseo,
    );
    const attachedBots = this.filterVisibleAttachedBots(attachedIds, actorMemberId);
    const caps = (request as { capabilities?: { tools?: boolean } }).capabilities;
    if (attachedBots.length === 0 || caps?.tools === false) {
      this.openedSignatureByAgent.delete(request.agentId);
      return;
    }

    const visibleIds = attachedBots.map((b) => b.id);
    const effectiveRoles = this.resolveEffectiveRolesForIds(
      visibleIds,
      parseAttachedBotRolesMetadata(request.metadata),
    );
    this.openedSignatureByAgent.set(
      request.agentId,
      makeAttachedSignature(visibleIds, effectiveRoles),
    );
    this.pendingReloadAgents.delete(request.agentId);

    const existingToolNames = new Set(request.tools.map((t) => t.name));
    const injectedTools = this.createAgentDelegationTools().filter(
      (t) => !existingToolNames.has(t.name),
    );
    const promptBlock = this.buildAttachedBotsPromptBlock(
      attachedBots,
      effectiveRoles,
      request.provider,
    );

    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), promptBlock],
      tools: [...request.tools, ...injectedTools],
    };
  }

  async handleManagedBotOpenBefore(
    payload: PluginHookPayload<"agent.open.before">,
    runtimeResult: PluginHookResult<"agent.open.before"> | void,
    _context: PluginHookContext,
  ): Promise<PluginHookResult<"agent.open.before"> | void> {
    const baseReq = runtimeResult ?? payload.request;
    const isInternal = (baseReq as { internal?: unknown }).internal === true;
    if (baseReq.purpose === "history" || isInternal) {
      return runtimeResult;
    }
    const reqCaps = (
      baseReq as {
        capabilities?: {
          tools?: boolean;
          disabledTools?: readonly string[];
          appendSystemPrompt?: boolean;
        };
      }
    ).capabilities;
    if (reqCaps?.tools === false) {
      return runtimeResult;
    }

    const reqAgentId =
      typeof (baseReq as { agentId?: unknown }).agentId === "string"
        ? (baseReq as { agentId: string }).agentId
        : "";
    const callerCtx = this.resolveManagedCallerContext({
      agentId: reqAgentId,
      cwd: baseReq.cwd,
      metadata: baseReq.metadata,
    });
    if (!callerCtx.ok) {
      return runtimeResult;
    }

    const permittedTargets = this.listPermittedDownstreamBots(callerCtx);
    if (permittedTargets.length === 0) {
      return runtimeResult;
    }

    const disabledSet = new Set(reqCaps?.disabledTools ?? []);
    const baseTools = baseReq.tools ?? [];
    const existingToolNames = new Set(baseTools.map((t) => t.name));
    const injectedTools = this.createAgentDelegationTools().filter(
      (t) => !disabledSet.has(t.name) && !existingToolNames.has(t.name),
    );
    if (injectedTools.length === 0) {
      return runtimeResult;
    }

    const nextAppendSystemPrompt =
      reqCaps?.appendSystemPrompt !== false
        ? [
            ...(baseReq.appendSystemPrompt ?? []),
            this.buildManagedBotDelegationPromptBlock(
              callerCtx.callerBot,
              permittedTargets,
              callerCtx.currentDepth,
              callerCtx.currentChain,
            ),
          ]
        : baseReq.appendSystemPrompt;

    return {
      ...baseReq,
      ...(nextAppendSystemPrompt ? { appendSystemPrompt: nextAppendSystemPrompt } : {}),
      tools: [...baseTools, ...injectedTools],
    };
  }

  private hasPendingDispatchesForThread(threadId: string): boolean {
    if (!threadId.trim()) return false;
    return (
      this.memoryStore.listRunningDispatchesBySourceThreadId(threadId, {
        notifyOnCompleteOnly: true,
      }).length > 0 || (this.pendingWakeupDispatchIdsByThread.get(threadId)?.size ?? 0) > 0
    );
  }

  private recordSuspendedNativeChildren(delegationId: string, childIds: readonly string[]): void {
    const cleanDelId = delegationId.trim();
    if (!cleanDelId || childIds.length === 0) return;
    let bucket = this.suspendedNativeChildrenByDelegation.get(cleanDelId);
    if (!bucket) {
      bucket = new Set<string>();
      this.suspendedNativeChildrenByDelegation.set(cleanDelId, bucket);
    }
    for (const rawId of childIds) {
      const cleanId = rawId.trim();
      if (cleanId) {
        bucket.add(cleanId);
      }
    }
  }

  private async inspectActiveNativeChildrenForDelegation(
    del: BotDelegationRecord,
    paseo: PaseoApi | null | undefined,
    preloadedLiveMap?: Map<string, SweepLiveAgentInfo> | null,
  ): Promise<{
    hasActive: boolean;
    hasWaitingPermissionChild: boolean;
    activeAgentIds: string[];
    trackedCount: number;
    allTrackedClosedOrDead: boolean;
  }> {
    const excludedIds = new Set<string>([del.botAgentId, del.callerAgentId]);
    for (const dsp of this.memoryStore.listRunningDispatchesBySourceThreadId(del.botThreadId)) {
      if (dsp.targetAgentId.trim()) {
        excludedIds.add(dsp.targetAgentId.trim());
      }
    }

    const candidateTaskIds = new Set<string>();
    if (del.taskId?.trim()) {
      candidateTaskIds.add(del.taskId.trim());
      for (const childTask of this.memoryStore.listChildTasks(del.taskId.trim())) {
        if (childTask.ownerBotId === del.botId && isBotTaskActiveStatus(childTask.status)) {
          candidateTaskIds.add(childTask.taskId);
        }
      }
    }
    for (const linkedTaskId of this.memoryStore.findTaskIdsByLink("thread", del.botThreadId)) {
      if (linkedTaskId.trim()) {
        candidateTaskIds.add(linkedTaskId.trim());
      }
    }

    const candidateChildIds = new Set<string>();
    const directParentChildIds = new Set<string>();
    if (candidateTaskIds.size > 0) {
      const linksByTask = this.memoryStore.listTaskLinksForTasks(Array.from(candidateTaskIds));
      for (const links of linksByTask.values()) {
        for (const link of links) {
          const targetId = link.targetId.trim();
          if (link.kind === "agent" && targetId && !excludedIds.has(targetId)) {
            candidateChildIds.add(targetId);
          }
        }
      }
    }

    const recordedSuspended = this.suspendedNativeChildrenByDelegation.get(del.delegationId);
    if (recordedSuspended) {
      for (const childId of recordedSuspended) {
        const cleanId = childId.trim();
        if (cleanId && !excludedIds.has(cleanId)) {
          candidateChildIds.add(cleanId);
        }
      }
    }

    let liveMap: Map<string, SweepLiveAgentInfo> | null = null;
    if (preloadedLiveMap !== undefined) {
      liveMap = preloadedLiveMap;
    } else if (paseo) {
      liveMap = await listLiveAgentsForSweep(paseo, "Delegation sweep", this.hostSnapshotService);
    }

    if (liveMap) {
      for (const ag of liveMap.values()) {
        if (ag.parentAgentId === del.botAgentId && !excludedIds.has(ag.id)) {
          candidateChildIds.add(ag.id);
          directParentChildIds.add(ag.id);
        }
      }
    }

    const activeAgentIds: string[] = [];
    const closedOrDeadIds = new Set<string>();
    const abnormalOrDeadIds = new Set<string>();
    let hasWaitingPermissionChild = false;

    for (const childId of candidateChildIds) {
      let liveChild = liveMap?.get(childId);
      let confirmedDead = false;
      if (!liveChild && paseo) {
        const confirmed = await confirmMissingAgentForSweep(childId, paseo, "Delegation sweep");
        if (confirmed.kind === "alive") {
          liveChild = confirmed.info;
          liveMap?.set(childId, confirmed.info);
        } else if (confirmed.kind === "dead") {
          confirmedDead = true;
        } else {
          const cur = parseSweepLiveAgentInfo(paseo.agents?.ref?.(childId)?.current?.());
          if (cur) {
            liveChild = cur;
          }
        }
      }
      if (liveChild?.parentAgentId === del.botAgentId) {
        directParentChildIds.add(childId);
      }
      if (isLiveAgentActive(liveChild)) {
        activeAgentIds.push(childId);
        if (liveChild!.pendingPermissions > 0) {
          hasWaitingPermissionChild = true;
        }
      }
      if (
        confirmedDead ||
        Boolean(liveChild && (liveChild.archivedAt || liveChild.status === "closed"))
      ) {
        closedOrDeadIds.add(childId);
      }
      if (
        confirmedDead ||
        Boolean(
          liveChild &&
          (liveChild.archivedAt ||
            liveChild.status === "closed" ||
            liveChild.status === "failed" ||
            liveChild.status === "error"),
        )
      ) {
        abnormalOrDeadIds.add(childId);
      }
    }

    const trackedCount = candidateChildIds.size;
    const allTrackedClosedOrDead = trackedCount > 0 && closedOrDeadIds.size === trackedCount;
    const allDirectParentChildrenClosedOrDead =
      directParentChildIds.size > 0 &&
      Array.from(directParentChildIds).every((id) => closedOrDeadIds.has(id));
    const allRecordedSuspendedTerminal = Boolean(
      recordedSuspended &&
      recordedSuspended.size > 0 &&
      Array.from(recordedSuspended).every((id) => abnormalOrDeadIds.has(id)),
    );

    const botRef = paseo?.agents?.ref?.(del.botAgentId);
    let liveBot: SweepLiveAgentInfo | undefined;
    if (preloadedLiveMap !== undefined) {
      liveBot = liveMap?.get(del.botAgentId);
    } else if (botRef) {
      const refreshed = await (botRef as { refresh?: () => Promise<unknown> })
        .refresh?.()
        .catch(() => null);
      liveBot =
        parseSweepLiveAgentInfo(refreshed) ??
        parseSweepLiveAgentInfo(botRef.current?.()) ??
        liveMap?.get(del.botAgentId);
    } else {
      liveBot = liveMap?.get(del.botAgentId);
    }

    const botHasActiveNativeWork =
      Boolean(
        liveBot &&
        !liveBot.archivedAt &&
        liveBot.status !== "closed" &&
        (liveBot.waitingOn > 0 ||
          liveBot.localWaitingOn > 0 ||
          (await this.hasActiveBackgroundWork(botRef, liveBot))),
      ) &&
      !allDirectParentChildrenClosedOrDead &&
      !allRecordedSuspendedTerminal;

    return {
      hasActive: activeAgentIds.length > 0 || botHasActiveNativeWork,
      hasWaitingPermissionChild,
      activeAgentIds,
      trackedCount,
      allTrackedClosedOrDead,
    };
  }

  private stampSettledTaskStatusIfMilestone(del: BotDelegationRecord): void {
    if (!del.taskId) return;
    const task = this.memoryStore.getTask(del.taskId);
    if (task && DELEGATION_MILESTONE_STATUSES.has(task.status)) {
      this.memoryStore.setDelegationLastNotifiedTaskStatus(del.delegationId, task.status);
    }
  }

  private isActiveDelegationStatus(status: BotDelegationStatus): boolean {
    return status === "running" || status === "waiting_permission" || status === "needs_input";
  }

  private clearPendingIfMatches(agentId: string, delegationId: string): void {
    const pending = this.pendingDispatchByAgentId.get(agentId);
    if (pending?.delegationId === delegationId) {
      this.pendingDispatchByAgentId.delete(agentId);
    }
  }

  private clearTurnOwnershipForDelegation(agentId: string, delegationId: string): void {
    this.suspendedNativeChildrenByDelegation.delete(delegationId);
    this.clearPendingIfMatches(agentId, delegationId);
    const owner = this.turnOwnerByAgentId.get(agentId);
    if (owner?.delegationId === delegationId) {
      if (owner.turnId !== null) {
        this.turnOwnerByAgentId.set(agentId, {
          turnId: owner.turnId,
          delegationId: null,
        });
      } else {
        this.turnOwnerByAgentId.delete(agentId);
      }
    }
  }

  handleBotTurnBefore(threadId: string | null | undefined): void {
    const clean = threadId?.trim();
    if (!clean) return;
    this.pendingWakeupDispatchIdsByThread.delete(clean);
    const thread = this.memoryStore.getThread(clean);
    if (thread) {
      for (const del of this.memoryStore.listActiveDelegationsByBotAgentId(thread.agentId)) {
        this.suspendedNativeChildrenByDelegation.delete(del.delegationId);
      }
    }
  }

  bindTurnToPendingDelegation(
    agentId: string,
    turnId: string | null,
    isAutomatedSend: boolean,
  ): void {
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) return;
    const normalizedTurnId = turnId?.trim() || null;
    const pending = this.pendingDispatchByAgentId.get(cleanAgentId);
    if (pending) {
      const pendingDel = this.memoryStore.getDelegation(pending.delegationId);
      if (!pendingDel || !this.isActiveDelegationStatus(pendingDel.status)) {
        this.pendingDispatchByAgentId.delete(cleanAgentId);
      } else if (isAutomatedSend === true) {
        this.pendingDispatchByAgentId.delete(cleanAgentId);
        this.suspendedNativeChildrenByDelegation.delete(pending.delegationId);
        this.turnOwnerByAgentId.set(cleanAgentId, {
          turnId: normalizedTurnId,
          delegationId: pending.delegationId,
        });
        return;
      } else {
        // shortcut: automated-send marker TTL is 30s (server/bot-runtime.ts AUTOMATED_SEND_MARKER_TTL_MS);
        // if a delegated turn's before hook arrives >30s after dispatch, it is treated as non-automated
        // and degrades to sweep/timeout, which is acceptable.
        this.turnOwnerByAgentId.set(cleanAgentId, {
          turnId: normalizedTurnId,
          delegationId: null,
        });
        return;
      }
    }
    const activeDelegation = this.memoryStore.getOldestActiveDelegationByBotAgentId(cleanAgentId);
    if (activeDelegation) {
      this.suspendedNativeChildrenByDelegation.delete(activeDelegation.delegationId);
    }
    this.turnOwnerByAgentId.set(cleanAgentId, {
      turnId: normalizedTurnId,
      delegationId: activeDelegation ? activeDelegation.delegationId : null,
    });
  }

  notifyDispatchWakeupQueued(threadId: string, dispatchId: string, nowIso: string): void {
    const cleanThread = threadId.trim();
    const cleanDispatch = dispatchId.trim();
    if (!cleanThread || !cleanDispatch) return;
    let bucket = this.pendingWakeupDispatchIdsByThread.get(cleanThread);
    if (!bucket) {
      bucket = new Set<string>();
      this.pendingWakeupDispatchIdsByThread.set(cleanThread, bucket);
    }
    bucket.add(cleanDispatch);
    this.memoryStore.touchActiveDelegationUpdatedAtByThread(cleanThread, nowIso);
  }

  clearDispatchWakeupQueued(threadId: string, dispatchId: string): void {
    const cleanThread = threadId.trim();
    const bucket = this.pendingWakeupDispatchIdsByThread.get(cleanThread);
    if (!bucket) return;
    bucket.delete(dispatchId.trim());
    if (bucket.size === 0) {
      this.pendingWakeupDispatchIdsByThread.delete(cleanThread);
    }
  }

  async handleDispatchPaused(
    dispatch: BotDispatchRecord,
    note: string | null,
    paseo: PaseoApi | null | undefined,
    nowIso: string = new Date().toISOString(),
  ): Promise<void> {
    const sourceThreadId = dispatch.sourceThreadId?.trim();
    if (!sourceThreadId) return;
    const thread = this.memoryStore.getThread(sourceThreadId);
    if (!thread) return;
    const turnOwner = this.turnOwnerByAgentId.get(thread.agentId);
    const ownedDel = turnOwner?.delegationId
      ? this.memoryStore.getDelegation(turnOwner.delegationId)
      : null;
    const del =
      ownedDel && this.isActiveDelegationStatus(ownedDel.status)
        ? ownedDel
        : this.memoryStore.getOldestActiveDelegationByBotAgentId(thread.agentId);
    if (!del || del.status !== "running") return;

    const bot = this.botStore.getBot(del.botId);
    const rawNote = note?.trim()
      ? `Dispatched agent ${dispatch.targetAgentId} (dispatch ${dispatch.dispatchId}) needs user input or approval.\n${note.trim()}`
      : `Dispatched agent ${dispatch.targetAgentId} (dispatch ${dispatch.dispatchId}) needs user input or approval.`;
    const settledNote = this.settleDelegationSummary(rawNote, del.delegationId).text;
    this.memoryStore.updateDelegationStatus(del.delegationId, {
      status: "needs_input",
      resultSummary: settledNote || del.resultSummary,
      updatedAt: nowIso,
    });
    this.botTaskService?.notifyDelegationUpdated({ ...del, status: "needs_input" }, nowIso);
    void this.botNotifier
      ?.sendInAppNotification({
        hostId: this.getHostId(),
        botId: del.botId,
        botName: bot?.name ?? del.botName,
        title: "Bot needs your input",
        body: settledNote || `Delegation '${del.taskSummary}' needs user input.`,
        severity: "warning",
        ...(del.actorMemberId ? { targetMemberIds: [del.actorMemberId] } : {}),
        threadId: del.botThreadId,
      })
      .catch(() => false);
    const waiter = this.consumeSyncWaiterForPaused(del.delegationId);
    let waiterResolved = false;
    if (waiter) {
      waiter.resolve({
        kind: "paused",
        status: "needs_input",
        resultSummary: settledNote || null,
      });
      waiterResolved = true;
    }
    this.propagatePauseToAncestors(del, "needs_input", settledNote || null, nowIso);
    if (
      !waiterResolved &&
      del.callerAgentId &&
      paseo &&
      !this.isArchivedCallerBotThread(del.callerBotId, del.callerAgentId)
    ) {
      const noticeLines = [
        `[Bot Needs Input · ${bot?.name ?? del.botName} (${del.botId})${del.taskId ? ` · Task ID: ${del.taskId}` : ""} · delegationId=${del.delegationId} · dispatchId=${dispatch.dispatchId}]`,
        settledNote || `Delegation '${del.taskSummary}' is waiting for user input or approval.`,
        "Please respond or approve so the dispatched agent can resume and deliver the final result.",
      ];
      await this.callbackChannel
        .sendDirect({
          callerAgentId: del.callerAgentId,
          callerBotId: del.callerBotId ?? null,
          delegationId: del.delegationId,
          text: noticeLines.join("\n"),
          paseo,
        })
        .catch(() => {});
    }
  }

  async handleDispatchWakeupUnavailable(
    dispatch: BotDispatchRecord,
    reason: string,
    paseo: PaseoApi | null | undefined,
    nowIso: string = new Date().toISOString(),
  ): Promise<void> {
    const sourceThreadId = dispatch.sourceThreadId?.trim();
    if (!sourceThreadId) return;
    const thread = this.memoryStore.getThread(sourceThreadId);
    if (!thread) return;
    const turnOwner = this.turnOwnerByAgentId.get(thread.agentId);
    const ownedDel = turnOwner?.delegationId
      ? this.memoryStore.getDelegation(turnOwner.delegationId)
      : null;
    const del =
      ownedDel && this.isActiveDelegationStatus(ownedDel.status)
        ? ownedDel
        : this.memoryStore.getOldestActiveDelegationByBotAgentId(thread.agentId);
    if (!del || !this.isActiveDelegationStatus(del.status)) return;
    const nativeChildren = await this.inspectActiveNativeChildrenForDelegation(del, paseo);
    if (
      this.memoryStore.listActiveDelegationsByCallerAgentId(del.botAgentId).length > 0 ||
      this.hasPendingDispatchesForThread(del.botThreadId) ||
      nativeChildren.hasActive
    ) {
      if (nativeChildren.activeAgentIds.length > 0) {
        this.recordSuspendedNativeChildren(del.delegationId, nativeChildren.activeAgentIds);
      }
      this.memoryStore.touchActiveDelegationUpdatedAtByThread(del.botThreadId, nowIso);
      return;
    }
    const failParts = [
      `Dispatch '${dispatch.dispatchId}' ended (${dispatch.status}) but failed to wake bot thread: ${reason}`,
    ];
    if (del.resultSummary?.trim()) {
      failParts.push(`Last progress:\n${del.resultSummary.trim()}`);
    }
    const failSummary =
      this.settleDelegationSummary(failParts.join("\n\n"), del.delegationId).text || failParts[0];
    this.memoryStore.updateDelegationStatus(del.delegationId, {
      status: "failed",
      verdict: null,
      resultSummary: failSummary,
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    this.clearTurnOwnershipForDelegation(del.botAgentId, del.delegationId);
    this.stampSettledTaskStatusIfMilestone(del);
    this.botTaskService?.notifyDelegationUpdated({ ...del, status: "failed" }, nowIso);
    this.markThreadSettledIfIdle(del.botThreadId, del.botAgentId, nowIso);
    this.resumeAncestorsIfUnblocked(del, nowIso);
    const waiter = this.consumeSyncWaiterForTerminal(del.delegationId, nowIso);
    if (waiter) {
      waiter.resolve({
        kind: "terminal",
        status: "failed",
        verdict: null,
        resultSummary: failSummary,
      });
      return;
    }
    await this.deliverTerminalDelegationCallback(del, "failed", null, failSummary, nowIso, paseo);
  }

  private async settleDelegationFromSweep(
    del: BotDelegationRecord,
    status: "completed" | "failed",
    summary: string,
    nowIso: string,
    paseo: PaseoApi,
    outcomeKind: BotDelegationOutcomeKind | null = null,
  ): Promise<void> {
    this.memoryStore.updateDelegationStatus(del.delegationId, {
      status,
      verdict: null,
      resultSummary: summary,
      outcomeKind,
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    this.clearTurnOwnershipForDelegation(del.botAgentId, del.delegationId);
    this.stampSettledTaskStatusIfMilestone(del);
    this.botTaskService?.notifyDelegationUpdated({ ...del, status }, nowIso);
    this.markThreadSettledIfIdle(del.botThreadId, del.botAgentId, nowIso);
    this.resumeAncestorsIfUnblocked(del, nowIso);
    const waiter = this.consumeSyncWaiterForTerminal(del.delegationId, nowIso);
    if (waiter) {
      waiter.resolve({
        kind: "terminal",
        status,
        verdict: null,
        resultSummary: summary,
      });
      return;
    }
    await this.deliverTerminalDelegationCallback(
      { ...del, status, outcomeKind, resultSummary: summary },
      status,
      null,
      summary,
      nowIso,
      paseo,
    );
  }

  private async inspectAgentPauseSignalsForRecovery(
    agentId: string,
    paseo: PaseoApi | null | undefined,
  ): Promise<"clear" | "blocked" | "uncertain"> {
    const ref = paseo?.agents?.ref?.(agentId) as
      | {
          refresh?: () => Promise<unknown>;
          current?: () => Record<string, unknown> | null | undefined;
        }
      | undefined;
    if (!ref) {
      return "uncertain";
    }
    let snap: Record<string, unknown> | null = null;
    if (typeof ref.refresh === "function") {
      const refreshRes = await withSettlementTimeout(
        Promise.resolve()
          .then(() => ref.refresh!())
          .then(
            (value) => ({ ok: true as const, value }),
            (err) => ({ ok: false as const, notFound: isAgentNotFoundError(err) }),
          ),
        DISPATCH_CLOSE_PROBE_TIMEOUT_MS,
      );
      if (refreshRes === null) {
        return "uncertain";
      }
      if (!refreshRes.ok) {
        return refreshRes.notFound ? "clear" : "uncertain";
      }
      if (refreshRes.value && typeof refreshRes.value === "object") {
        const unwrapped = (refreshRes.value as { agent?: unknown }).agent;
        snap =
          unwrapped && typeof unwrapped === "object"
            ? (unwrapped as Record<string, unknown>)
            : (refreshRes.value as Record<string, unknown>);
      }
    }
    if (!snap && typeof ref.current === "function") {
      const current = ref.current();
      if (current && typeof current === "object") {
        snap = current;
      }
    }
    if (!snap) {
      return "uncertain";
    }
    const archivedAt = typeof snap.archivedAt === "string" && snap.archivedAt.trim();
    const status = typeof snap.status === "string" ? snap.status.trim().toLowerCase() : "";
    if (archivedAt || status === "closed") {
      return "clear";
    }
    const { attentionReason, pendingPermissions } = extractAgentPauseSignals(snap);
    if (pendingPermissions > 0 || isAttentionReasonAwaitingUser(attentionReason)) {
      return "blocked";
    }
    return "clear";
  }

  private isActivePlanGateDelegation(delegationId: string): boolean {
    for (const gate of this.activePlanGatesByRequestId.values()) {
      if (gate.delegationId === delegationId) {
        return true;
      }
    }
    return false;
  }

  private canRecoverStaleNeedsInputSync(
    del: BotDelegationRecord,
  ): { ok: true; pausedDispatch: BotDispatchRecord } | { ok: false } {
    if (del.status !== "needs_input" || this.isActivePlanGateDelegation(del.delegationId)) {
      return { ok: false };
    }
    const pausedDispatchId = parsePausedDispatchIdFromNote(del.resultSummary);
    if (!pausedDispatchId) {
      return { ok: false };
    }
    const pausedDispatch = this.memoryStore.getBotDispatch(pausedDispatchId);
    if (!pausedDispatch || pausedDispatch.status === "running") {
      return { ok: false };
    }
    const hasPausedChild = this.memoryStore
      .listActiveDelegationsByCallerAgentId(del.botAgentId)
      .some((child) => child.status === "waiting_permission" || child.status === "needs_input");
    if (hasPausedChild) {
      return { ok: false };
    }
    if (
      this.hasPendingDispatchesForThread(del.botThreadId) ||
      this.memoryStore.listRunningDispatchesBySourceThreadId(del.botThreadId, {
        notifyOnCompleteOnly: false,
      }).length > 0
    ) {
      return { ok: false };
    }
    const dispatchHasMarker =
      hasPendingLeaseApprovalSignal(pausedDispatch.resultSummary) ||
      parseBotReviewVerdict(pausedDispatch.resultSummary) === "escalate_to_user";
    if (dispatchHasMarker) {
      return { ok: false };
    }
    const delHasMarker =
      hasPendingLeaseApprovalSignal(del.resultSummary) ||
      parseBotReviewVerdict(del.resultSummary) === "escalate_to_user";
    if (delHasMarker && pausedDispatch.status !== "completed") {
      return { ok: false };
    }
    if (
      pausedDispatch.status !== "completed" &&
      !pausedDispatch.resultSummary?.trim() &&
      hasTruncatedResultMarker(del.resultSummary)
    ) {
      return { ok: false };
    }
    return { ok: true, pausedDispatch };
  }

  private async tryRecoverStaleNeedsInputDelegation(
    del: BotDelegationRecord,
    paseo: PaseoApi | null | undefined,
    nowIso: string = new Date().toISOString(),
    preloadedLiveMap?: Map<string, SweepLiveAgentInfo> | null,
  ): Promise<string[]> {
    if (!paseo) {
      return [];
    }
    const initial = this.canRecoverStaleNeedsInputSync(del);
    if (!initial.ok) {
      return [];
    }
    const agentIdsToCheck = new Set<string>([del.botAgentId, initial.pausedDispatch.targetAgentId]);
    for (const agentId of agentIdsToCheck) {
      const liveInfo = preloadedLiveMap?.get(agentId);
      if (liveInfo && liveInfo.pendingPermissions > 0) {
        return [];
      }
      const state = await this.inspectAgentPauseSignalsForRecovery(agentId, paseo);
      if (state !== "clear") {
        return [];
      }
    }

    const fresh = this.memoryStore.getDelegation(del.delegationId);
    if (
      !fresh ||
      fresh.status !== "needs_input" ||
      fresh.resultSummary !== del.resultSummary ||
      fresh.updatedAt !== del.updatedAt
    ) {
      return [];
    }
    if (!this.canRecoverStaleNeedsInputSync(fresh).ok) {
      return [];
    }
    this.memoryStore.updateDelegationStatus(fresh.delegationId, {
      status: "running",
      updatedAt: nowIso,
    });
    this.botTaskService?.notifyDelegationUpdated({ ...fresh, status: "running" }, nowIso);
    const resumedAncestors = this.resumeAncestorsIfUnblocked(fresh, nowIso);
    return [fresh.delegationId, ...resumedAncestors];
  }

  async sweepActiveDelegations(
    paseo: PaseoApi | null | undefined,
    nowMs: number = Date.now(),
  ): Promise<{
    swept: number;
    settled: number;
    recoveredDispatches: number;
    recoveredOrphanDispatches: number;
  }> {
    if (this.delegationSweepInFlight || !paseo?.agents?.list) {
      return { swept: 0, settled: 0, recoveredDispatches: 0, recoveredOrphanDispatches: 0 };
    }
    const activePlanGateIds = new Set(
      Array.from(this.activePlanGatesByRequestId.values()).map((g) => g.delegationId),
    );
    const allActiveDelegations = this.memoryStore.listAllActiveDelegations(200);
    const activeDelegationThreadIds = new Set(allActiveDelegations.map((d) => d.botThreadId));
    const runningDelegations = allActiveDelegations.filter(
      (d) => d.status === "running" && !activePlanGateIds.has(d.delegationId),
    );
    const needsInputDelegations = allActiveDelegations.filter(
      (d) => d.status === "needs_input" && !activePlanGateIds.has(d.delegationId),
    );
    if (
      runningDelegations.length === 0 &&
      needsInputDelegations.length === 0 &&
      this.memoryStore.listAllRunningDispatches(1).length === 0
    ) {
      return { swept: 0, settled: 0, recoveredDispatches: 0, recoveredOrphanDispatches: 0 };
    }

    this.delegationSweepInFlight = true;
    try {
      if (runningDelegations.length === 0 && needsInputDelegations.length === 0) {
        const orphanRes = await this.botRuntime.sweepOrphanRunningDispatches(paseo, nowMs, {
          activeDelegationThreadIds,
          daemonStartedAtMs: this.daemonStartedAtMs,
        });
        return {
          swept: 0,
          settled: 0,
          recoveredDispatches: orphanRes.recovered,
          recoveredOrphanDispatches: orphanRes.recovered,
        };
      }

      const liveMap = await listLiveAgentsForSweep(
        paseo,
        "Delegation sweep",
        this.hostSnapshotService,
      );
      if (!liveMap) {
        return { swept: 0, settled: 0, recoveredDispatches: 0, recoveredOrphanDispatches: 0 };
      }
      const nowIso = new Date(nowMs).toISOString();
      const runningIds = new Set(runningDelegations.map((d) => d.delegationId));
      for (const pausedDel of needsInputDelegations) {
        const resumedIds = await this.tryRecoverStaleNeedsInputDelegation(
          pausedDel,
          paseo,
          nowIso,
          liveMap,
        );
        for (const id of resumedIds) {
          if (runningIds.has(id) || activePlanGateIds.has(id)) {
            continue;
          }
          const refreshed = this.memoryStore.getDelegation(id);
          if (refreshed && refreshed.status === "running") {
            runningIds.add(id);
            runningDelegations.push(refreshed);
          }
        }
      }
      let recoveredDispatches = 0;
      let settled = 0;
      const seenDispatchIds = new Set<string>();

      // Step A: Recover dead/closed or pre-restart idle worker dispatches (strictly 2 branches)
      for (const del of runningDelegations) {
        const dispatches = this.memoryStore.listRunningDispatchesBySourceThreadId(del.botThreadId, {
          notifyOnCompleteOnly: true,
        });
        for (const dsp of dispatches) {
          if (seenDispatchIds.has(dsp.dispatchId)) continue;
          seenDispatchIds.add(dsp.dispatchId);
          let liveTarget = liveMap.get(dsp.targetAgentId);
          if (!liveTarget) {
            const confirmed = await confirmMissingAgentForSweep(
              dsp.targetAgentId,
              paseo,
              "Delegation sweep",
            );
            if (confirmed.kind === "uncertain") {
              continue;
            }
            if (confirmed.kind === "alive") {
              liveTarget = confirmed.info;
              liveMap.set(dsp.targetAgentId, confirmed.info);
            }
          }
          if (!liveTarget || liveTarget.archivedAt || liveTarget.status === "closed") {
            const sweepReason =
              !liveTarget || liveTarget.archivedAt ? "sweep_missing" : "sweep_closed";
            await this.botRuntime.handleDispatchedAgentClosedOrArchived(
              dsp.targetAgentId,
              paseo,
              nowMs,
              { dispatchId: dsp.dispatchId, reason: sweepReason },
            );
            const after = this.memoryStore.getBotDispatch(dsp.dispatchId);
            if (after && after.status !== "running") {
              recoveredDispatches += 1;
            }
          } else if (
            liveTarget.status === "idle" &&
            !isLiveAgentActive(liveTarget) &&
            isIsoBeforeMs(dsp.createdAt, this.daemonStartedAtMs) &&
            isIsoBeforeMs(liveTarget.lastActivityAt, this.daemonStartedAtMs)
          ) {
            recoveredDispatches += 1;
            await this.botRuntime.handleDispatchedAgentTurnAfter({
              agentId: dsp.targetAgentId,
              dispatchId: dsp.dispatchId,
              workspaceId: dsp.workspaceId,
              outcomeKind: "completed",
              stopKind: "completed",
              asksUser: false,
              resultSummary:
                "Dispatched agent finished prior to daemon restart; inspect workspace/thread for full output.",
              paseo,
              nowMs,
            });
          }
        }
      }

      const orphanRes = await this.botRuntime.sweepOrphanRunningDispatches(paseo, nowMs, {
        liveMap,
        excludeDispatchIds: seenDispatchIds,
        activeDelegationThreadIds,
        daemonStartedAtMs: this.daemonStartedAtMs,
      });
      recoveredDispatches += orphanRes.recovered;

      // Step B: Settle bounded timeouts, missing bot threads, or pre-restart idle orphans
      for (const orig of runningDelegations) {
        const del = this.memoryStore.getDelegation(orig.delegationId);
        if (!del || del.status !== "running") continue;

        const activeChildDels = this.memoryStore.listActiveDelegationsByCallerAgentId(
          del.botAgentId,
        );
        const runningDispatches = this.memoryStore.listRunningDispatchesBySourceThreadId(
          del.botThreadId,
          { notifyOnCompleteOnly: true },
        );
        const hasQueuedWakeup =
          (this.pendingWakeupDispatchIdsByThread.get(del.botThreadId)?.size ?? 0) > 0;
        let liveBot = liveMap.get(del.botAgentId);
        let botMissingOrArchived = Boolean(liveBot?.archivedAt);
        if (!liveBot) {
          const confirmed = await confirmMissingAgentForSweep(
            del.botAgentId,
            paseo,
            "Delegation sweep",
          );
          if (confirmed.kind === "uncertain") {
            continue;
          }
          if (confirmed.kind === "dead") {
            botMissingOrArchived = true;
          } else {
            liveBot = confirmed.info;
            liveMap.set(del.botAgentId, confirmed.info);
          }
        }
        const botIsIdle = Boolean(
          liveBot &&
          !liveBot.archivedAt &&
          liveBot.status === "idle" &&
          !isLiveAgentActive(liveBot),
        );
        const botIsIdleOrClosed = Boolean(
          liveBot &&
          !liveBot.archivedAt &&
          (liveBot.status === "idle" || liveBot.status === "closed") &&
          !isLiveAgentActive(liveBot),
        );
        const hasAliveActiveDispatch = runningDispatches.some((d) =>
          isLiveAgentActive(liveMap.get(d.targetAgentId)),
        );
        const createdMs = Date.parse(del.createdAt);
        const updatedMs = Date.parse(del.updatedAt);

        if (botMissingOrArchived) {
          const summary = this.settleDelegationSummary(
            del.resultSummary?.trim()
              ? `Delegated bot thread was archived or missing during sweep.\n\nLast progress:\n${del.resultSummary.trim()}`
              : "Delegated bot thread was archived or missing during sweep.",
            del.delegationId,
          ).text;
          await this.settleDelegationFromSweep(del, "failed", summary, nowIso, paseo);
          settled += 1;
          continue;
        }

        if (Number.isFinite(createdMs) && nowMs - createdMs >= DELEGATION_MAX_LIFETIME_MS) {
          const lines = [
            "Delegation timed out while still in progress.",
            `Task ID: ${del.taskId ?? "(none)"}`,
            "Delegation exceeded the 2-hour max wait window while work may still be running.",
            "后续 waiting/blocked/done 进展将以 [Bot Task Update] 回传。",
          ];
          if (del.resultSummary?.trim()) {
            lines.push("", `Last progress:\n${del.resultSummary.trim()}`);
          }
          await this.settleDelegationFromSweep(
            del,
            "completed",
            this.settleDelegationSummary(lines.join("\n"), del.delegationId).text,
            nowIso,
            paseo,
            "timeout",
          );
          settled += 1;
          continue;
        }

        const nativeChildren = await this.inspectActiveNativeChildrenForDelegation(
          del,
          paseo,
          liveMap,
        );
        const hasAliveActiveNativeChild = nativeChildren.hasActive;
        const suspendedNativeIds = this.suspendedNativeChildrenByDelegation.get(del.delegationId);
        const botReadyForAbnormalChildConvergence =
          botIsIdleOrClosed ||
          Boolean(
            liveBot &&
            !liveBot.archivedAt &&
            liveBot.status === "idle" &&
            liveBot.pendingPermissions === 0 &&
            nativeChildren.trackedCount > 0 &&
            nativeChildren.allTrackedClosedOrDead,
          );

        if (
          suspendedNativeIds &&
          suspendedNativeIds.size > 0 &&
          !hasAliveActiveNativeChild &&
          activeChildDels.length === 0 &&
          runningDispatches.length === 0 &&
          !hasQueuedWakeup &&
          botReadyForAbnormalChildConvergence &&
          (liveBot?.status === "closed" ||
            !Number.isFinite(updatedMs) ||
            nowMs - updatedMs >= 15_000)
        ) {
          let hasUncertain = false;
          let allAbnormal = true;
          const abnormalIds: string[] = [];
          for (const childId of suspendedNativeIds) {
            let liveChild = liveMap.get(childId);
            if (!liveChild) {
              const confirmed = await confirmMissingAgentForSweep(
                childId,
                paseo,
                "Delegation sweep",
              );
              if (confirmed.kind === "uncertain") {
                hasUncertain = true;
                break;
              }
              if (confirmed.kind === "alive") {
                liveChild = confirmed.info;
                liveMap.set(childId, confirmed.info);
              }
            }
            const isAbnormal =
              !liveChild ||
              Boolean(liveChild.archivedAt) ||
              liveChild.status === "closed" ||
              liveChild.status === "failed" ||
              liveChild.status === "error";
            if (!isAbnormal) {
              allAbnormal = false;
              break;
            }
            abnormalIds.push(childId);
          }
          if (!hasUncertain && allAbnormal && abnormalIds.length > 0) {
            const lines = [
              `Native child agent(s) (${abnormalIds.join(", ")}) closed, failed, or went missing without waking the parent bot thread.`,
            ];
            if (del.resultSummary?.trim()) {
              lines.push("", `Last progress:\n${del.resultSummary.trim()}`);
            }
            await this.settleDelegationFromSweep(
              del,
              "failed",
              this.settleDelegationSummary(lines.join("\n"), del.delegationId).text,
              nowIso,
              paseo,
            );
            settled += 1;
            continue;
          }
        }

        if (
          Number.isFinite(updatedMs) &&
          nowMs - updatedMs >= DELEGATION_SUSPEND_STALL_TTL_MS &&
          activeChildDels.length === 0 &&
          !hasAliveActiveDispatch &&
          !hasAliveActiveNativeChild &&
          !hasQueuedWakeup &&
          botIsIdleOrClosed
        ) {
          const lines = [
            "Delegation stalled with no active workers, child delegations, or queued wakeups for over 45 minutes.",
          ];
          if (runningDispatches.length > 0) {
            lines.push(`Idle dispatches: ${runningDispatches.map((d) => d.dispatchId).join(", ")}`);
          }
          if (del.resultSummary?.trim()) {
            lines.push("", `Last progress:\n${del.resultSummary.trim()}`);
          }
          await this.settleDelegationFromSweep(
            del,
            "failed",
            this.settleDelegationSummary(lines.join("\n"), del.delegationId).text,
            nowIso,
            paseo,
          );
          settled += 1;
          continue;
        }

        if (
          activeChildDels.length === 0 &&
          runningDispatches.length === 0 &&
          !hasAliveActiveNativeChild &&
          !hasQueuedWakeup &&
          botIsIdle &&
          isIsoBeforeMs(del.updatedAt, this.daemonStartedAtMs) &&
          (!liveBot?.lastActivityAt ||
            isIsoBeforeMs(liveBot.lastActivityAt, this.daemonStartedAtMs))
        ) {
          const summary =
            del.resultSummary?.trim() ||
            "Delegated bot thread was already idle prior to daemon restart; inspect thread for full output.";
          await this.settleDelegationFromSweep(del, "completed", summary, nowIso, paseo);
          settled += 1;
        }
      }

      return {
        swept: runningDelegations.length,
        settled,
        recoveredDispatches,
        recoveredOrphanDispatches: orphanRes.recovered,
      };
    } finally {
      this.delegationSweepInFlight = false;
    }
  }

  async handleDelegatedTaskStatusChanged(params: {
    task: BotTaskRecord;
    previousStatus: BotTaskStatus;
    actorKind: "bot" | "member";
    actorId: string;
    paseo?: PaseoApi | null;
  }): Promise<boolean> {
    const { task, previousStatus } = params;
    if (previousStatus === task.status || !DELEGATION_MILESTONE_STATUSES.has(task.status)) {
      return false;
    }
    if (this.memoryStore.hasActiveDelegationForTask(task.taskId)) {
      return false;
    }
    const latestDel = this.memoryStore.getLatestSettledDelegationForTask(task.taskId);
    if (!latestDel) {
      return false;
    }
    if (
      latestDel.callerAgentId === latestDel.botAgentId ||
      (latestDel.callerBotId && latestDel.callerBotId === latestDel.botId) ||
      (params.actorKind === "bot" &&
        latestDel.callerBotId &&
        params.actorId === latestDel.callerBotId) ||
      this.isArchivedCallerBotThread(latestDel.callerBotId, latestDel.callerAgentId)
    ) {
      return false;
    }
    const nowIso = new Date().toISOString();
    // shortcut: state-transition dedup (last_notified_task_status) is sufficient; add a hard per-delegation counter cap only if ping-pong loops appear in production
    if (
      !this.memoryStore.deliveryGate.claimDelegationTaskMilestoneNotification(
        latestDel.delegationId,
        task.status,
        nowIso,
      )
    ) {
      return false;
    }
    const lines = [
      `[Bot Task Update · ${latestDel.botName} (${latestDel.botId})]`,
      `Delegation ID: ${latestDel.delegationId}`,
      `Task ID: ${task.taskId}`,
      `Thread ID: ${latestDel.botThreadId}`,
      `Status: ${previousStatus} -> ${task.status}`,
      `Title: ${task.title}`,
    ];
    if (task.blockedReason?.trim()) {
      lines.push(`Blocked Reason: ${sanitizeSummary(task.blockedReason)}`);
    }
    const prDeliverable = task.deliverables?.find((d) => d.kind === "pr");
    if (prDeliverable?.ref?.trim()) {
      lines.push(`PR: ${prDeliverable.ref.trim()}`);
    }
    if (task.summary?.trim()) {
      lines.push("", "Summary:", sanitizeSummary(task.summary));
    }
    const sendRes = await this.callbackChannel.sendDirect({
      callerAgentId: latestDel.callerAgentId,
      callerBotId: latestDel.callerBotId ?? null,
      delegationId: latestDel.delegationId,
      text: lines.join("\n"),
      paseo: params.paseo,
    });
    if (!sendRes.ok) {
      console.warn(
        `[TeamCollab] Task milestone callback failed (delegationId=${latestDel.delegationId}, taskId=${task.taskId}, callerAgentId=${latestDel.callerAgentId}, status=${task.status}): ${sendRes.reason}`,
      );
      try {
        this.usageLedger?.recordAuditEvent({
          category: "handoff",
          action: "bot.delegation.task_update_failed",
          riskLevel: "medium",
          actorSource: "system",
          actorId: latestDel.actorMemberId ?? latestDel.callerAgentId,
          targetOwnerId: `bot:${latestDel.botId}`,
          targetOwnerName: latestDel.botName,
          agentId: latestDel.callerAgentId,
          summary: `Failed to deliver [Bot Task Update] for task ${task.taskId} (${previousStatus} -> ${task.status})`,
          detail: sendRes.reason.slice(0, 500),
        });
      } catch {
        // Ignore ledger audit failure
      }
      return false;
    }
    return true;
  }

  private markThreadSettledIfIdle(
    botThreadId: string,
    botAgentId: string,
    settledAt: string,
  ): void {
    if (this.memoryStore.listActiveDelegationsByBotAgentId(botAgentId).length === 0) {
      this.memoryStore.setThreadDelegationSettled(botThreadId, settledAt);
    }
  }

  handleBotPermissionRequested(botAgentId: string): void {
    const active = this.memoryStore.getOldestActiveDelegationByBotAgentId(botAgentId);
    if (!active) return;
    const nowIso = new Date().toISOString();
    this.memoryStore.updateDelegationStatus(active.delegationId, {
      status: "waiting_permission",
      updatedAt: nowIso,
    });
    this.botTaskService?.notifyDelegationUpdated(
      { ...active, status: "waiting_permission" },
      nowIso,
    );
    const bot = this.botStore.getBot(active.botId);
    void this.botNotifier
      ?.sendInAppNotification({
        hostId: this.getHostId(),
        botId: active.botId,
        botName: bot?.name ?? active.botName,
        title: "Bot waiting for permission",
        body: `Delegation '${active.taskSummary}' is waiting for permission approval.`,
        severity: "urgent",
        ...(active.actorMemberId ? { targetMemberIds: [active.actorMemberId] } : {}),
        threadId: active.botThreadId,
      })
      .catch(() => false);
    const waiter = this.consumeSyncWaiterForPaused(active.delegationId);
    if (waiter) {
      waiter.resolve({
        kind: "paused",
        status: "waiting_permission",
        resultSummary: null,
      });
    }
    this.propagatePauseToAncestors(active, "waiting_permission", null, nowIso);
  }

  handleBotPermissionResolved(botAgentId: string): void {
    const active = this.memoryStore
      .listActiveDelegationsByBotAgentId(botAgentId)
      .find((item) => item.status === "waiting_permission");
    if (!active) return;
    const nowIso = new Date().toISOString();
    this.memoryStore.updateDelegationStatus(active.delegationId, {
      status: "running",
      updatedAt: nowIso,
    });
    this.botTaskService?.notifyDelegationUpdated({ ...active, status: "running" }, nowIso);
    this.resumeAncestorsIfUnblocked(active, nowIso);
  }

  private loadPersistedFooterState(): void {
    if (!this.footerStateFilePath) {
      return;
    }
    let raw: string;
    try {
      if (!fs.existsSync(this.footerStateFilePath)) {
        return;
      }
      raw = fs.readFileSync(this.footerStateFilePath, "utf8");
    } catch {
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      return;
    }
    const rec = parsedJson as Record<string, unknown>;
    this.persistedFooterCutoffAtMs = normalizeFooterCutoffAtMs(rec.cutoffAtMs);

    this.persistedFooterDelegationIds = [];
    this.persistedFooterDelegationIdSet.clear();
    if (Array.isArray(rec.delegationIds)) {
      for (const item of rec.delegationIds) {
        if (typeof item !== "string") continue;
        const clean = item.trim();
        if (!clean) continue;
        this.pushBoundedFifo(
          this.persistedFooterDelegationIds,
          this.persistedFooterDelegationIdSet,
          clean,
          DELEGATION_FOOTER_STATE_MAX_IDS,
        );
      }
    }

    this.persistedFooterCallIds = [];
    this.persistedFooterCallIdSet.clear();
    if (Array.isArray(rec.callIds)) {
      for (const item of rec.callIds) {
        if (typeof item !== "string") continue;
        const clean = item.trim();
        if (!clean || clean === "unknown-call") continue;
        this.pushBoundedFifo(
          this.persistedFooterCallIds,
          this.persistedFooterCallIdSet,
          clean,
          DELEGATION_FOOTER_STATE_MAX_IDS,
        );
      }
    }
  }

  private pushBoundedFifo(
    order: string[],
    lookup: Set<string>,
    value: string,
    maxEntries: number,
  ): boolean {
    if (lookup.has(value)) {
      return false;
    }
    order.push(value);
    lookup.add(value);
    while (order.length > maxEntries) {
      const evicted = order.shift();
      if (evicted !== undefined) {
        lookup.delete(evicted);
      }
    }
    return true;
  }

  private persistFooterStateToDisk(): void {
    if (!this.footerStateFilePath) {
      return;
    }
    const payload = {
      version: 1 as const,
      cutoffAtMs: normalizeFooterCutoffAtMs(this.persistedFooterCutoffAtMs),
      delegationIds: this.persistedFooterDelegationIds,
      callIds: this.persistedFooterCallIds,
    };
    try {
      ensurePrivateDir(path.dirname(this.footerStateFilePath));
      writeFileAtomicSecure(
        this.footerStateFilePath,
        `${JSON.stringify(payload, null, 2)}\n`,
        0o600,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[TeamCollab] Failed to persist delegation footer state: ${msg}`);
    }
  }

  getDelegationFooterState(): DelegationFooterStateSnapshot {
    return {
      cutoffAtMs: normalizeFooterCutoffAtMs(this.persistedFooterCutoffAtMs),
      delegationIds: [...this.persistedFooterDelegationIds],
      callIds: [...this.persistedFooterCallIds],
    };
  }

  subscribeDelegationFooterState(
    push: (snapshot: DelegationFooterStateSnapshot) => void,
    signal: AbortSignal,
  ): void {
    if (signal.aborted) {
      return;
    }
    this.footerStateSubscribers.add(push);
    signal.addEventListener(
      "abort",
      () => {
        this.footerStateSubscribers.delete(push);
      },
      { once: true },
    );
    queueMicrotask(() => {
      if (signal.aborted || !this.footerStateSubscribers.has(push)) {
        return;
      }
      try {
        push(this.getDelegationFooterState());
      } catch {
        // Ignore closed subscriber push errors
      }
    });
  }

  hasAppendedDelegationFooterCard(delegationId: string): boolean {
    const clean = delegationId.trim();
    return Boolean(clean && this.persistedFooterDelegationIdSet.has(clean));
  }

  enqueueCallerFooterCard(callerAgentId: string, entry: PendingDelegationFooterEntry): void {
    const cleanCaller = callerAgentId.trim();
    const cleanDelId = entry.delegationId.trim();
    if (!cleanCaller || !cleanDelId || cleanDelId.startsWith("del_pg_")) {
      return;
    }
    if (this.persistedFooterDelegationIdSet.has(cleanDelId)) {
      return;
    }
    const normalizedEntry: PendingDelegationFooterEntry = {
      ...entry,
      delegationId: cleanDelId,
      callId:
        entry.callId && entry.callId.trim() && entry.callId.trim() !== "unknown-call"
          ? entry.callId.trim()
          : null,
    };
    const existingQueue = this.pendingFooterCardsByCallerAgentId.get(cleanCaller) ?? [];
    const existingIdx = existingQueue.findIndex((item) => item.delegationId === cleanDelId);
    if (existingIdx !== -1) {
      existingQueue[existingIdx] = normalizedEntry;
      this.pendingFooterCardsByCallerAgentId.set(cleanCaller, existingQueue);
      return;
    }
    while (existingQueue.length >= MAX_PENDING_FOOTER_CARDS_PER_CALLER) {
      existingQueue.shift();
    }
    existingQueue.push(normalizedEntry);
    this.pendingFooterCardsByCallerAgentId.set(cleanCaller, existingQueue);
  }

  private extractTimelineDelegationToolCalls(
    rawTimeline: unknown,
  ): Map<string, { rawCallId: string | null; parsed: DelegationCardTimelineData }> {
    const byDelegationId = new Map<
      string,
      { rawCallId: string | null; parsed: DelegationCardTimelineData }
    >();
    const allEntries = readTimelineEntries(rawTimeline);
    for (const entry of allEntries) {
      const item = unwrapTimelineItem(entry) as ToolCallItemLike;
      if (item.type !== "tool_call") continue;
      const parsed = parseDelegationToolCall(item);
      if (!parsed?.delegationId) continue;
      const rawCallId =
        typeof item.callId === "string" && item.callId.trim().length > 0
          ? item.callId.trim()
          : null;
      byDelegationId.set(parsed.delegationId, { rawCallId, parsed });
    }
    return byDelegationId;
  }

  async flushCallerTurnFooterCards(
    callerAgentId: string,
    paseo: PaseoApi | null | undefined,
    options?: {
      timelinePage?: unknown;
      turnId?: string | null;
    },
  ): Promise<string[]> {
    const cleanCaller = callerAgentId.trim();
    if (!cleanCaller) {
      return [];
    }
    const queued = this.pendingFooterCardsByCallerAgentId.get(cleanCaller);
    this.pendingFooterCardsByCallerAgentId.delete(cleanCaller);
    if (!queued || queued.length === 0) {
      return [];
    }

    const claimedEntries: PendingDelegationFooterEntry[] = [];
    for (const entry of queued) {
      const id = entry.delegationId.trim();
      if (!id) continue;
      if (this.persistedFooterDelegationIdSet.has(id) || this.flushingFooterDelegationIds.has(id)) {
        continue;
      }
      this.flushingFooterDelegationIds.add(id);
      claimedEntries.push(entry);
    }
    if (claimedEntries.length === 0) {
      return [];
    }

    const appendedIds: string[] = [];
    const appendedCallIds: string[] = [];
    try {
      if (!paseo?.agents?.ref) {
        return [];
      }
      let handle:
        | {
            current?: () => { status?: unknown; archivedAt?: unknown } | null | undefined;
            timeline?: { append?: (item: unknown) => Promise<unknown> };
          }
        | null
        | undefined;
      let snap: { status?: unknown; archivedAt?: unknown } | null | undefined;
      try {
        handle = paseo.agents.ref(cleanCaller) as typeof handle;
        snap = handle?.current?.();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[TeamCollab] Failed to inspect caller agent '${cleanCaller}' before flushing delegation footer cards: ${msg}`,
        );
        return [];
      }
      if (snap && (snap.status === "closed" || Boolean(snap.archivedAt))) {
        return [];
      }
      const timeline = handle?.timeline;
      if (typeof timeline?.append !== "function") {
        return [];
      }

      let timelineToolCalls: Map<
        string,
        { rawCallId: string | null; parsed: DelegationCardTimelineData }
      > | null = null;
      if (options?.timelinePage !== undefined) {
        try {
          timelineToolCalls = this.extractTimelineDelegationToolCalls(options.timelinePage);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[TeamCollab] Failed to extract delegation tool calls from timeline for caller '${cleanCaller}': ${msg}`,
          );
          timelineToolCalls = null;
        }
      }

      for (const entry of claimedEntries) {
        try {
          const latest = this.memoryStore.getDelegation(entry.delegationId);
          if (
            latest &&
            (latest.callerAgentId !== cleanCaller || latest.botAgentId === cleanCaller)
          ) {
            continue;
          }
          const toolMatch = timelineToolCalls?.get(entry.delegationId) ?? null;
          const parsedTool = toolMatch?.parsed ?? null;
          const resolvedCallId =
            entry.callId ||
            toolMatch?.rawCallId ||
            (parsedTool?.callId && parsedTool.callId !== "unknown-call" ? parsedTool.callId : "");
          const threadRecord = latest?.botThreadId
            ? this.memoryStore.getThread(latest.botThreadId)
            : null;
          const liveBot = latest?.botId ? this.botStore.getBot(latest.botId) : null;

          const cardItem = buildDelegationFooterCardItem({
            delegationId: entry.delegationId,
            callId: resolvedCallId,
            toolName: entry.toolName ?? parsedTool?.toolName ?? "team_bot_delegate",
            taskId: latest?.taskId ?? entry.taskId ?? parsedTool?.taskId ?? null,
            botId: latest?.botId ?? entry.botId ?? parsedTool?.botId ?? null,
            botName:
              liveBot?.name ?? latest?.botName ?? entry.botName ?? parsedTool?.botName ?? null,
            threadId: latest?.botThreadId ?? entry.threadId ?? parsedTool?.threadId ?? null,
            threadTitle:
              threadRecord?.title ?? entry.threadTitle ?? parsedTool?.threadTitle ?? null,
            intent: latest?.intent ?? entry.intent ?? parsedTool?.intent ?? null,
            mode: latest?.mode ?? entry.mode ?? parsedTool?.mode ?? null,
            title: entry.title ?? parsedTool?.title ?? null,
            rawTask: entry.rawTask ?? null,
            taskSummary: latest?.taskSummary ?? entry.taskSummary ?? null,
            initialStatus:
              latest?.status ?? entry.initialStatus ?? parsedTool?.initialStatus ?? "running",
            verdict: latest?.verdict ?? entry.verdict ?? parsedTool?.verdict ?? null,
            resultSummary:
              latest?.resultSummary ?? entry.resultSummary ?? parsedTool?.resultSummary ?? null,
            isError: entry.isError || Boolean(parsedTool?.isError) || latest?.status === "failed",
            rawCall: entry.rawCall,
            rawCallJson: parsedTool?.rawCallJson ?? null,
          });

          await timeline.append(cardItem);
          appendedIds.push(entry.delegationId);
          if (resolvedCallId && resolvedCallId !== "unknown-call") {
            appendedCallIds.push(resolvedCallId);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[TeamCollab] Failed to append delegation footer card (${entry.delegationId}) on caller '${cleanCaller}': ${msg}`,
          );
        }
      }

      if (appendedIds.length > 0) {
        if (this.persistedFooterCutoffAtMs === null) {
          this.persistedFooterCutoffAtMs = normalizeFooterCutoffAtMs(Date.now());
        }
        for (const id of appendedIds) {
          this.pushBoundedFifo(
            this.persistedFooterDelegationIds,
            this.persistedFooterDelegationIdSet,
            id,
            DELEGATION_FOOTER_STATE_MAX_IDS,
          );
        }
        for (const callId of appendedCallIds) {
          this.pushBoundedFifo(
            this.persistedFooterCallIds,
            this.persistedFooterCallIdSet,
            callId,
            DELEGATION_FOOTER_STATE_MAX_IDS,
          );
        }
        this.persistFooterStateToDisk();
        const nextSnapshot = this.getDelegationFooterState();
        for (const push of Array.from(this.footerStateSubscribers)) {
          try {
            push(nextSnapshot);
          } catch {
            // Ignore closed subscriber push errors
          }
        }
      }
      return appendedIds;
    } finally {
      for (const entry of claimedEntries) {
        this.flushingFooterDelegationIds.delete(entry.delegationId.trim());
      }
    }
  }

  async handleBotTurnAfter(params: {
    botAgentId: string;
    outcomeKind: string;
    stopKind: string;
    asksUser: boolean;
    resultText: string | null | undefined;
    errorMessage?: string | null;
    turnId?: string | null;
    turnStartedAtMs?: number | null;
    paseo: PaseoApi | null | undefined;
  }): Promise<void> {
    try {
      await this.handleBotTurnAfterInner(params);
    } finally {
      this.clearTurnMutatedTasks(params.botAgentId);
    }
  }

  private async runDecisionProxyShadow(params: {
    delegation: BotDelegationRecord;
    bot: BotDefinition | null;
    summary: string | null;
    verdict: BotReviewVerdict | null;
    paseo: PaseoApi | null | undefined;
  }): Promise<void> {
    if (!this.decisionProxy) return;
    try {
      const effectiveTaskId =
        params.delegation.taskId?.trim() ||
        this.memoryStore.findTaskIdsByLink("delegation", params.delegation.delegationId)[0] ||
        null;
      const proxyRes = await this.decisionProxy.evaluateDelegationEscalation(
        {
          delegation: { ...params.delegation, taskId: effectiveTaskId },
          bot: params.bot,
          summary: params.summary,
          verdict: params.verdict,
        },
        params.paseo,
      );
      if (proxyRes.decision?.taskId) {
        this.botTaskService?.notifyDecisionUpdated(
          proxyRes.decision.taskId,
          params.delegation.botId,
          "decision_recorded",
          proxyRes.decision.createdAt,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[TeamCollab] Decision proxy evaluation failed (${params.delegation.delegationId}): ${msg}`,
      );
    }
  }

  private async handleBotTurnAfterInner(params: {
    botAgentId: string;
    outcomeKind: string;
    stopKind: string;
    asksUser: boolean;
    resultText: string | null | undefined;
    errorMessage?: string | null;
    turnId?: string | null;
    turnStartedAtMs?: number | null;
    paseo: PaseoApi | null | undefined;
  }): Promise<void> {
    const normalizedTurnId = params.turnId?.trim() || null;
    const owner = this.turnOwnerByAgentId.get(params.botAgentId);
    let del: BotDelegationRecord | null = null;

    if (owner && (owner.turnId === null || owner.turnId === normalizedTurnId)) {
      this.turnOwnerByAgentId.delete(params.botAgentId);
      if (!owner.delegationId) {
        return;
      }
      const owned = this.memoryStore.getDelegation(owner.delegationId);
      if (!owned || !this.isActiveDelegationStatus(owned.status)) {
        return;
      }
      del = owned;
    } else {
      const oldest = this.memoryStore.getOldestActiveDelegationByBotAgentId(params.botAgentId);
      if (!oldest) return;
      if (owner && owner.turnId !== null && owner.delegationId === oldest.delegationId) {
        // Another turn (owner.turnId) already owns this active delegation (e.g. a queued
        // delegation turn started while an older turn's agent.turn.after was awaiting).
        return;
      }
      if (
        isTurnStaleForRecord({
          turnStartedAtMs: params.turnStartedAtMs,
          recordCreatedAt: oldest.createdAt,
        })
      ) {
        return;
      }
      if (typeof params.turnStartedAtMs !== "number" || !Number.isFinite(params.turnStartedAtMs)) {
        // shortcut: after a plugin reload without turnOwner or turnStartedAtMs, fall back to
        // oldestActive; the pre-dispatch live running guard (B) prevents new delegations from
        // queuing behind an already-running turn.
      }
      del = oldest;
    }
    this.clearPendingIfMatches(params.botAgentId, del.delegationId);

    const bot = this.botStore.getBot(del.botId);
    const nowIso = new Date().toISOString();
    if (params.asksUser || params.stopKind === "asks_user") {
      const note = this.settleDelegationSummary(params.resultText, del.delegationId).text;
      this.memoryStore.updateDelegationStatus(del.delegationId, {
        status: "needs_input",
        resultSummary: note || del.resultSummary,
        updatedAt: nowIso,
      });
      this.botTaskService?.notifyDelegationUpdated({ ...del, status: "needs_input" }, nowIso);
      void this.botNotifier
        ?.sendInAppNotification({
          hostId: this.getHostId(),
          botId: del.botId,
          botName: bot?.name ?? del.botName,
          title: "Bot needs your input",
          body: note || `Delegation '${del.taskSummary}' needs user input.`,
          severity: "warning",
          ...(del.actorMemberId ? { targetMemberIds: [del.actorMemberId] } : {}),
          threadId: del.botThreadId,
        })
        .catch(() => false);
      const waiter = this.syncWaiters.get(del.delegationId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.syncWaiters.delete(del.delegationId);
        waiter.resolve({
          kind: "paused",
          status: "needs_input",
          resultSummary: note || null,
        });
      }
      this.propagatePauseToAncestors(del, "needs_input", note || null, nowIso);
      return;
    }

    let nextStatus: BotDelegationStatus = "failed";
    if (params.outcomeKind === "completed") {
      nextStatus = "completed";
    } else if (params.outcomeKind === "canceled") {
      nextStatus = "canceled";
    }
    if (nextStatus === "completed") {
      const activeChildren = this.memoryStore.listActiveDelegationsByCallerAgentId(del.botAgentId);
      const hasPendingDispatches = this.hasPendingDispatchesForThread(del.botThreadId);
      const nativeChildren = await this.inspectActiveNativeChildrenForDelegation(del, params.paseo);
      if (activeChildren.length > 0 || hasPendingDispatches || nativeChildren.hasActive) {
        const pausedChild = activeChildren.find(
          (child) => child.status === "waiting_permission" || child.status === "needs_input",
        );
        const partialSummary =
          this.settleDelegationSummary(params.resultText, del.delegationId).text ||
          del.resultSummary;
        let nextPendingStatus: BotDelegationStatus = del.status;
        if (pausedChild) {
          nextPendingStatus = pausedChild.status;
        } else if (nativeChildren.hasWaitingPermissionChild) {
          nextPendingStatus = "waiting_permission";
        } else if (del.status === "needs_input" || del.status === "waiting_permission") {
          nextPendingStatus = "running";
        }
        if (nativeChildren.activeAgentIds.length > 0) {
          this.recordSuspendedNativeChildren(del.delegationId, nativeChildren.activeAgentIds);
        }
        this.memoryStore.updateDelegationStatus(del.delegationId, {
          status: nextPendingStatus,
          resultSummary: partialSummary,
          updatedAt: nowIso,
        });
        this.botTaskService?.notifyDelegationUpdated({ ...del, status: nextPendingStatus }, nowIso);
        if (
          !pausedChild &&
          !nativeChildren.hasWaitingPermissionChild &&
          (del.status === "needs_input" || del.status === "waiting_permission")
        ) {
          this.resumeAncestorsIfUnblocked(del, nowIso);
        }
        return;
      }
    } else {
      this.cascadeCancelChildDelegations(
        del.botAgentId,
        "Parent delegation ended before child completed.",
        params.paseo,
      );
    }
    this.suspendedNativeChildrenByDelegation.delete(del.delegationId);
    const rawSummary = params.resultText?.trim() ? params.resultText : params.errorMessage;
    const settledSummaryRes = this.settleDelegationSummary(rawSummary, del.delegationId);
    const summary = settledSummaryRes.text || null;
    const callerSnap = params.paseo?.agents?.ref?.(del.callerAgentId)?.current?.() as
      | { metadata?: unknown }
      | null
      | undefined;
    const attachedRole = callerSnap
      ? parseAttachedBotRolesMetadata(callerSnap.metadata)[del.botId]
      : undefined;
    const effectiveRole =
      attachedRole ?? (bot ? resolveBotDefaultAttachmentRole(bot) : "collaborator");
    const shouldParseVerdict =
      nextStatus === "completed" && (del.intent !== "task" || effectiveRole === "approver");
    const verdict = shouldParseVerdict
      ? parseBotReviewVerdict(settledSummaryRes.fullRedacted || null)
      : null;
    this.memoryStore.updateDelegationStatus(del.delegationId, {
      status: nextStatus,
      verdict,
      resultSummary: summary,
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    const updatedDel: BotDelegationRecord = {
      ...del,
      status: nextStatus,
      verdict,
      resultSummary: summary,
      completedAt: nowIso,
      updatedAt: nowIso,
    };
    this.botTaskService?.notifyDelegationUpdated(updatedDel, nowIso);
    const scoreSourceText = settledSummaryRes.fullRedacted || summary;
    const isReviewOrApprovalDelegation =
      updatedDel.intent !== "task" || effectiveRole === "approver";
    if (
      nextStatus === "completed" &&
      scoreSourceText &&
      typeof this.memoryStore.applyScoreLineToTaskDispatches === "function"
    ) {
      const primaryTaskId = updatedDel.taskId?.trim() || null;
      const callerTaskId = updatedDel.callerTaskId?.trim() || null;
      try {
        let primaryMatchedOrHandled = false;
        if (primaryTaskId) {
          const primaryRes = this.memoryStore.applyScoreLineToTaskDispatches(
            primaryTaskId,
            scoreSourceText,
          );
          primaryMatchedOrHandled = primaryRes.ok || primaryRes.reason !== "no_match";
        }
        if (
          !primaryMatchedOrHandled &&
          isReviewOrApprovalDelegation &&
          callerTaskId &&
          callerTaskId !== primaryTaskId
        ) {
          this.memoryStore.applyScoreLineToTaskDispatches(callerTaskId, scoreSourceText, {
            allowUnlabeledFallback: false,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[TeamCollab] Failed SCORE auto-ingest on delegation ${del.delegationId}: ${msg}`,
        );
      }
    }
    let prLinkReminder: string | null = null;
    if (nextStatus === "completed" && this.botTaskService) {
      try {
        prLinkReminder = this.botTaskService.recordAndRemindPrLinksOnDelegationCompleted({
          delegation: updatedDel,
          resultSummary: summary,
          nowIso,
        }).prLinkReminder;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[TeamCollab] Failed to record/remind PR links on delegation ${del.delegationId}: ${msg}`,
        );
      }
      try {
        await this.botTaskService.maybeAutoCompleteDelegationWrapperTask({
          delegation: updatedDel,
          verdict,
          requireVerdict: shouldParseVerdict,
          source: "delegation_settlement",
          nowIso,
          paseo: params.paseo,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[TeamCollab] Failed to auto-complete wrapper task for delegation ${del.delegationId}: ${msg}`,
        );
      }
      // Only auto-complete empty backfill caller shadow tasks immediately when no sync waiter
      // or callback will wake the caller; otherwise defer to `orphan_reconciler` so multi-step
      // orchestrations never close prematurely between turns.
      const willWakeCaller =
        this.syncWaiters.has(del.delegationId) || Boolean(updatedDel.callerAgentId?.trim());
      if (updatedDel.callerTaskId && !willWakeCaller) {
        try {
          await this.botTaskService.maybeAutoCompleteEmptyBackfillCallerTask({
            callerTaskId: updatedDel.callerTaskId,
            triggerDelegation: updatedDel,
            source: "delegation_settlement",
            nowIso,
            paseo: params.paseo,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[TeamCollab] Failed to auto-complete empty backfill caller task ${updatedDel.callerTaskId} for delegation ${del.delegationId}: ${msg}`,
          );
        }
      }
    }
    this.stampSettledTaskStatusIfMilestone(updatedDel);
    this.markThreadSettledIfIdle(del.botThreadId, del.botAgentId, nowIso);
    this.resumeAncestorsIfUnblocked(updatedDel, nowIso);

    const isManagedByPlanGate = Array.from(this.activePlanGatesByRequestId.values()).some(
      (gate) => gate.delegationId === del.delegationId,
    );
    const shouldRunDecisionProxyShadow = Boolean(
      this.decisionProxy &&
      nextStatus === "completed" &&
      !isManagedByPlanGate &&
      (verdict === "escalate_to_user" || (del.intent === "decision" && verdict === null)),
    );
    const triggerDecisionProxyShadow = () => {
      if (!shouldRunDecisionProxyShadow) return;
      void this.runDecisionProxyShadow({
        delegation: del,
        bot,
        summary,
        verdict,
        paseo: params.paseo,
      });
    };
    if (verdict === "escalate_to_user" && !isManagedByPlanGate) {
      void this.botNotifier
        ?.sendInAppNotification({
          hostId: this.getHostId(),
          botId: del.botId,
          botName: bot?.name ?? del.botName,
          title: "Bot escalated review to you",
          body: summary || `Delegation '${del.taskSummary}' requires human decision.`,
          severity: "urgent",
          ...(del.actorMemberId ? { targetMemberIds: [del.actorMemberId] } : {}),
          threadId: del.botThreadId,
        })
        .catch(() => false);
    }

    const waiter = this.consumeSyncWaiterForTerminal(del.delegationId, nowIso);
    if (waiter) {
      waiter.resolve({
        kind: "terminal",
        status: nextStatus,
        verdict,
        resultSummary: summary,
        prLinkReminder,
      });
      triggerDecisionProxyShadow();
      return;
    }

    try {
      await this.deliverTerminalDelegationCallback(
        updatedDel,
        nextStatus,
        verdict,
        summary,
        nowIso,
        params.paseo,
        undefined,
        prLinkReminder,
      );
    } finally {
      triggerDecisionProxyShadow();
    }
  }

  async handleCallerTurnAfter(
    callerAgentId: string,
    paseo: PaseoApi | null | undefined,
  ): Promise<void> {
    if (!this.pendingReloadAgents.delete(callerAgentId)) {
      return;
    }
    const ref = paseo?.agents?.ref?.(callerAgentId);
    if (!ref) {
      return;
    }
    const refreshed = await (ref as { refresh?: () => Promise<{ agent?: unknown } | null> })
      .refresh?.()
      .catch(() => null);
    const snap = (refreshed?.agent ?? ref.current?.() ?? null) as {
      metadata?: unknown;
      waitingOn?: number;
      localWaitingOn?: number;
    } | null;
    if (await this.hasActiveBackgroundWork(ref, snap)) {
      this.pendingReloadAgents.add(callerAgentId);
      return;
    }
    const reload = (ref as { reload?: () => Promise<unknown> }).reload;
    if (typeof reload !== "function") {
      return;
    }
    try {
      await reload();
      if (snap && "metadata" in snap && this.openedSignatureByAgent.has(callerAgentId)) {
        const attachedIds = parseAttachedBotIdsMetadata(snap.metadata) ?? [];
        if (attachedIds.length === 0) {
          this.openedSignatureByAgent.delete(callerAgentId);
        } else {
          const roles = this.resolveEffectiveRolesForIds(
            attachedIds,
            parseAttachedBotRolesMetadata(snap.metadata),
          );
          this.openedSignatureByAgent.set(callerAgentId, makeAttachedSignature(attachedIds, roles));
        }
      }
    } catch {
      this.pendingReloadAgents.add(callerAgentId);
    }
  }

  private cancelDelegationRecord(
    record: BotDelegationRecord,
    cancelSummary: string,
    paseo?: PaseoApi | null,
    suppressCallback = false,
    visited: Set<string> = new Set(),
  ): BotDelegationRecord | null {
    visited.add(record.delegationId);
    this.cascadeCancelChildDelegations(
      record.botAgentId,
      "Parent delegation was canceled.",
      paseo,
      visited,
    );
    const nowIso = new Date().toISOString();
    this.memoryStore.updateDelegationStatus(record.delegationId, {
      status: "canceled",
      verdict: null,
      resultSummary: cancelSummary,
      completedAt: nowIso,
      updatedAt: nowIso,
    });
    const terminalSnapshot = this.memoryStore.getDelegation(record.delegationId);
    this.clearTurnOwnershipForDelegation(record.botAgentId, record.delegationId);
    this.botTaskService?.notifyDelegationUpdated({ ...record, status: "canceled" }, nowIso);
    this.markThreadSettledIfIdle(record.botThreadId, record.botAgentId, nowIso);
    this.resumeAncestorsIfUnblocked(record, nowIso);
    if (suppressCallback) {
      this.memoryStore.deliveryGate.claimDelegationDelivery(record.delegationId, nowIso);
      const waiter = this.syncWaiters.get(record.delegationId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.syncWaiters.delete(record.delegationId);
        waiter.resolve({
          kind: "terminal",
          status: "canceled",
          verdict: null,
          resultSummary: cancelSummary,
        });
      }
      return terminalSnapshot;
    }
    const waiter = this.consumeSyncWaiterForTerminal(record.delegationId, nowIso);
    if (waiter) {
      waiter.resolve({
        kind: "terminal",
        status: "canceled",
        verdict: null,
        resultSummary: cancelSummary,
      });
      return terminalSnapshot;
    }
    if (paseo) {
      void this.deliverTerminalDelegationCallback(
        record,
        "canceled",
        null,
        cancelSummary,
        nowIso,
        paseo,
      ).catch(() => {});
    }
    return terminalSnapshot;
  }

  cancelDelegationsForBot(botId: string, paseo?: PaseoApi | null): void {
    const activeList = this.memoryStore.listActiveDelegationsForBot(botId);
    for (const active of activeList) {
      this.cancelDelegationRecord(active, "Bot was deleted before delegation completed.", paseo);
    }
  }

  private markPlanGateResponded(requestId: string): void {
    if (
      this.respondedPlanGateRequestIds.size >= MAX_RESPONDED_PLAN_GATE_HISTORY &&
      !this.respondedPlanGateRequestIds.has(requestId)
    ) {
      const oldest = this.respondedPlanGateRequestIds.values().next().value;
      if (oldest !== undefined) {
        this.respondedPlanGateRequestIds.delete(oldest);
      }
    }
    this.respondedPlanGateRequestIds.add(requestId);
  }

  private escalatePlanGateToHuman(params: {
    bot: BotDefinition;
    callerAgentId: string;
    workspaceId: string | null;
    actorMemberId: string | null;
    requestId: string;
    action: "bot.plan_gate.escalate" | "bot.plan_gate.timeout";
    reason: string;
    detail?: string | null;
  }): void {
    try {
      this.usageLedger?.recordAuditEvent({
        category: "permission",
        action: params.action,
        riskLevel: "medium",
        actorSource: "system",
        actorId: `bot:${params.bot.id}`,
        actorName: params.bot.name,
        targetOwnerId: params.actorMemberId,
        workspaceId: params.workspaceId,
        agentId: params.callerAgentId,
        requestId: params.requestId,
        summary: params.reason.slice(0, 240),
        detail: params.detail ?? null,
      });
    } catch {
      // Ignore audit persistence failure
    }
    void this.botNotifier
      ?.sendInAppNotification({
        hostId: this.getHostId(),
        botId: params.bot.id,
        botName: params.bot.name,
        title: "Plan review needs your decision",
        body: params.reason,
        severity: "urgent",
        ...(params.actorMemberId ? { targetMemberIds: [params.actorMemberId] } : {}),
        agentId: params.callerAgentId,
      })
      .catch(() => false);
  }

  handleCallerPermissionResolved(requestId: string): void {
    const gate = this.activePlanGatesByRequestId.get(requestId);
    if (!gate) {
      return;
    }
    gate.cancelled = true;
    this.activePlanGatesByRequestId.delete(requestId);
    this.memoryStore.deliveryGate.claimDelegationDelivery(
      gate.delegationId,
      new Date().toISOString(),
    );
    const waiter = this.syncWaiters.get(gate.delegationId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.syncWaiters.delete(gate.delegationId);
      waiter.resolve({ kind: "cancelled" });
    }
  }

  consumePlanGateRespondedRequest(requestId: string): boolean {
    return this.respondedPlanGateRequestIds.delete(requestId);
  }

  async handleCallerPermissionBefore(params: {
    agent: {
      id: string;
      workspaceId?: string | null;
      cwd?: string | null;
      title?: string | null;
      metadata?: unknown;
    };
    request: PermissionRequestLike;
    paseo: PaseoApi | null | undefined;
    blockedByGuard: boolean;
  }): Promise<boolean> {
    const requestId = params.request?.id?.trim();
    if (
      !requestId ||
      params.blockedByGuard ||
      params.request.kind !== "plan" ||
      isManagedBotMetadata(params.agent.metadata) ||
      isManagedBotDirectory(params.agent.cwd) ||
      !params.paseo?.agents?.ref
    ) {
      return false;
    }
    if (
      this.activePlanGatesByRequestId.has(requestId) ||
      this.respondedPlanGateRequestIds.has(requestId)
    ) {
      return false;
    }

    const attachedIds = parseAttachedBotIdsMetadata(params.agent.metadata) ?? [];
    if (attachedIds.length === 0) {
      return false;
    }
    const attachedRoles = parseAttachedBotRolesMetadata(params.agent.metadata);
    let approverBot: BotDefinition | null = null;
    for (const botId of attachedIds) {
      const candidate = this.botStore.getBot(botId);
      if (!candidate) continue;
      const role = attachedRoles[botId] ?? resolveBotDefaultAttachmentRole(candidate);
      if (role === "approver" && resolveBotPlanGateEnabled(candidate)) {
        approverBot = candidate;
        break;
      }
    }
    if (!approverBot) {
      return false;
    }

    const actorMemberId = await this.resolveCallerMemberId(
      {
        agentId: params.agent.id,
        workspaceId: params.agent.workspaceId ?? null,
        cwd: params.agent.cwd ?? null,
        title: params.agent.title ?? null,
        metadata: params.agent.metadata,
      },
      params.paseo,
    );
    const workspaceId = params.agent.workspaceId ?? null;

    const escalateEarly = (reason: string) => {
      this.escalatePlanGateToHuman({
        bot: approverBot,
        callerAgentId: params.agent.id,
        workspaceId,
        actorMemberId,
        requestId,
        action: "bot.plan_gate.escalate",
        reason,
      });
    };

    if (!canMemberViewBot(approverBot, actorMemberId, this.getMemberTeams(actorMemberId))) {
      escalateEarly(
        `Approver bot '${approverBot.id}' cannot inspect caller's plan due to member access policy; awaiting human review.`,
      );
      return false;
    }

    const wsInfo = await this.resolveWorkspaceProjectCandidates(
      workspaceId,
      params.agent.cwd ?? null,
      params.paseo,
    );
    if (!isProjectAllowedByGuardrails(approverBot.guardrails, wsInfo.candidates)) {
      escalateEarly(
        `Approver bot '${approverBot.id}' skipped plan gate because workspace is outside allowedProjectKeys.`,
      );
      return false;
    }

    const scheduler = this.getScheduler();
    if (scheduler) {
      const guard = scheduler.getGuardrailStatus(approverBot);
      if (guard.pausedByGuardrail) {
        escalateEarly(
          guard.pauseReason || `Approver bot '${approverBot.id}' is paused by guardrail.`,
        );
        return false;
      }
      if (
        approverBot.guardrails.dailyBudgetUsd > 0 &&
        guard.dailySpentUsd >= approverBot.guardrails.dailyBudgetUsd
      ) {
        escalateEarly(
          `Approver bot '${approverBot.id}' reached daily budget ($${guard.dailySpentUsd.toFixed(2)} >= $${approverBot.guardrails.dailyBudgetUsd.toFixed(2)}).`,
        );
        return false;
      }
      if (guard.autoRunsLastHour >= approverBot.guardrails.maxAutoRunsPerHour) {
        escalateEarly(
          `Approver bot '${approverBot.id}' reached hourly auto-run cap (${guard.autoRunsLastHour}/${approverBot.guardrails.maxAutoRunsPerHour}).`,
        );
        return false;
      }
    }

    const rawPlanTitle = params.request.title?.trim() || "Implementation Plan Approval";
    let thread!: Awaited<ReturnType<BotRuntime["ensureDelegationThread"]>>;
    try {
      thread = await this.botRuntime.ensureDelegationThread({
        bot: approverBot,
        callerAgentId: params.agent.id,
        callerTitle: params.agent.title ?? null,
        taskSummary: `Plan Gate: ${rawPlanTitle}`,
        actorMemberId,
        threadMode: "reuse_caller",
        paseo: params.paseo,
      });
    } catch (threadErr) {
      const msg = threadErr instanceof Error ? threadErr.message : String(threadErr);
      escalateEarly(
        `Approver bot '${approverBot.id}' failed to create delegation thread for plan gate (${msg}); awaiting human plan approval.`,
      );
      return false;
    }
    const blockedPending = this.memoryStore
      .listActiveDelegationsByBotAgentId(thread.agentId)
      .find((item) => item.status === "waiting_permission" || item.status === "needs_input");
    if (blockedPending) {
      escalateEarly(
        `Approver bot '${approverBot.id}' already has pending delegation ${blockedPending.delegationId} (${blockedPending.status}); awaiting human plan approval.`,
      );
      return false;
    }

    const delegationId = `del_pg_${crypto.randomBytes(6).toString("hex")}`;
    const nowIso = new Date().toISOString();
    const rawPlanDesc = params.request.description?.trim() || "";
    let rawPlanInput = "";
    if (params.request.input !== undefined && params.request.input !== null) {
      if (typeof params.request.input === "string") {
        rawPlanInput = params.request.input.trim();
      } else {
        try {
          rawPlanInput = JSON.stringify(params.request.input, null, 2);
        } catch {
          rawPlanInput = String(params.request.input);
        }
      }
    }
    const planBodyParts = [
      `Plan Title: ${redactSecrets(rawPlanTitle).slice(0, 240)}`,
      ...(rawPlanDesc ? [`Description: ${redactSecrets(rawPlanDesc).slice(0, 800)}`] : []),
      ...(rawPlanInput ? [`Plan Content:\n${redactSecrets(rawPlanInput).slice(0, 3200)}`] : []),
      "",
      "Evaluate this implementation plan carefully and respond ending with exactly one line:",
      "VERDICT: APPROVE",
      "or",
      "VERDICT: REVISE (with concrete feedback to fix)",
      "or",
      "VERDICT: ESCALATE_TO_USER (when ambiguous, risky, or out of scope).",
    ];
    const taskSummary = `Plan Gate: ${rawPlanTitle}`.slice(0, 240);

    this.memoryStore.createDelegation({
      delegationId,
      callerAgentId: params.agent.id,
      callerWorkspaceId: workspaceId,
      callerTitle: params.agent.title ?? null,
      callerBotId: null,
      depth: 1,
      delegationChain: [approverBot.id],
      botId: approverBot.id,
      botName: approverBot.name,
      botThreadId: thread.threadId,
      botAgentId: thread.agentId,
      actorMemberId,
      taskSummary,
      intent: "review_plan",
      mode: "sync",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
    });
    this.memoryStore.setThreadDelegationSettled(thread.threadId, null);
    if (approverBot.scope === "team") {
      this.botTaskService?.notifyDelegationUpdated(
        {
          delegationId,
          botId: approverBot.id,
          callerBotId: null,
          botAgentId: thread.agentId,
          taskId: null,
          status: "running",
        },
        nowIso,
      );
    } else {
      this.botTaskService?.notifyGraphSync({
        botIds: [],
        eventKind: "sync",
        updatedAt: nowIso,
      });
    }

    const gateState = {
      callerAgentId: params.agent.id,
      delegationId,
      botId: approverBot.id,
      cancelled: false,
    };
    this.activePlanGatesByRequestId.set(requestId, gateState);

    const waiterPromise = new Promise<SyncWaitEvent | { kind: "timeout" }>((resolve) => {
      const timer = setTimeout(() => {
        this.syncWaiters.delete(delegationId);
        resolve({ kind: "timeout" });
      }, this.planGateTimeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
      }
      this.syncWaiters.set(delegationId, {
        timer,
        resolve: (ev) => resolve(ev),
      });
    });

    const envelope = this.buildDelegationTaskEnvelope({
      callerAgentId: params.agent.id,
      callerTitle: params.agent.title ?? null,
      callerWorkspaceId: workspaceId,
      workspaceName: wsInfo.workspaceName,
      projectName: wsInfo.projectName,
      branch: wsInfo.branch,
      cwd: wsInfo.cwd,
      delegationId,
      role: "approver",
      intent: "review_plan",
      task: planBodyParts.join("\n"),
    });

    this.pendingDispatchByAgentId.set(thread.agentId, {
      delegationId,
      dispatchedAtMs: Date.now(),
    });
    try {
      await this.botRuntime.dispatchDelegatedTurn({
        bot: approverBot,
        thread,
        text: envelope,
        paseo: params.paseo,
      });
      this.recordTriggerAudit({
        botId: approverBot.id,
        callerAgentId: params.agent.id,
        status: "completed",
        summary: `[audit:dispatched] Plan gate review dispatched for request ${requestId}`,
      });
    } catch (err) {
      this.clearPendingIfMatches(thread.agentId, delegationId);
      const waiter = this.syncWaiters.get(delegationId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.syncWaiters.delete(delegationId);
      }
      this.activePlanGatesByRequestId.delete(requestId);
      const errNowIso = new Date().toISOString();
      const errMsg = err instanceof Error ? err.message : String(err);
      this.memoryStore.updateDelegationStatus(delegationId, {
        status: "failed",
        resultSummary: errMsg.slice(0, 1000),
        completedAt: errNowIso,
        updatedAt: errNowIso,
      });
      this.memoryStore.deliveryGate.claimDelegationDelivery(delegationId, errNowIso);
      this.markThreadSettledIfIdle(thread.threadId, thread.agentId, errNowIso);
      escalateEarly(
        `Approver bot '${approverBot.id}' failed to start plan review (${errMsg}); awaiting human decision.`,
      );
      return true;
    }

    try {
      const settled = await waiterPromise;
      const doneIso = new Date().toISOString();
      this.memoryStore.deliveryGate.claimDelegationDelivery(delegationId, doneIso);
      if (gateState.cancelled || settled.kind === "cancelled") {
        return true;
      }

      const agentRef = params.paseo.agents.ref(params.agent.id) as {
        respondToPermission?: (options: {
          requestId: string;
          response: { behavior: "allow" } | { behavior: "deny"; message?: string };
        }) => Promise<void>;
      };

      if (
        settled.kind === "terminal" &&
        settled.status === "completed" &&
        settled.verdict === "approve"
      ) {
        if (typeof agentRef.respondToPermission !== "function") {
          escalateEarly("Host respondToPermission API unavailable; awaiting human approval.");
          return true;
        }
        this.planGateReviseCountByAgent.delete(params.agent.id);
        this.markPlanGateResponded(requestId);
        let allowed = false;
        try {
          await agentRef.respondToPermission({
            requestId,
            response: { behavior: "allow" },
          });
          allowed = true;
          this.usageLedger?.recordAuditEvent({
            category: "permission",
            action: "bot.plan_gate.allow",
            riskLevel: "medium",
            actorSource: "system",
            actorId: `bot:${approverBot.id}`,
            actorName: approverBot.name,
            targetOwnerId: actorMemberId,
            workspaceId,
            agentId: params.agent.id,
            requestId,
            isPersistent: false,
            summary: `Approver bot '${approverBot.id}' approved plan (${requestId})`,
            detail: settled.resultSummary ?? null,
          });
        } catch (err) {
          this.respondedPlanGateRequestIds.delete(requestId);
          escalateEarly(
            `Failed to submit plan approval response (${err instanceof Error ? err.message : String(err)}); awaiting human review.`,
          );
        }
        if (allowed) {
          try {
            // Strictly rely on structured routing metadata; never guess phase from text keywords.
            const routingMeta =
              this.modelRouter?.getActiveRouting(params.agent.id) ??
              parseAgentRoutingMetadata(params.agent.metadata);
            const hostSettings = this.getHostModelRoutingSettings?.();
            if (routingMeta?.presetId && this.modelRouter && hostSettings?.enabled !== false) {
              const rawAgentMeta =
                params.agent.metadata &&
                typeof params.agent.metadata === "object" &&
                !Array.isArray(params.agent.metadata)
                  ? (params.agent.metadata as Record<string, unknown>)
                  : null;
              const dispatchedBotId =
                typeof rawAgentMeta?.[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY] === "string"
                  ? (rawAgentMeta[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY] as string).trim()
                  : "";
              const activeDispatch = this.memoryStore.listActiveDispatchesByTargetAgentId(
                params.agent.id,
              )[0];
              const threadByAgent = this.memoryStore.getThreadByAgentId(params.agent.id);
              const sourceBot =
                (dispatchedBotId ? this.botStore.getBot(dispatchedBotId) : null) ??
                (activeDispatch?.sourceBotId
                  ? this.botStore.getBot(activeDispatch.sourceBotId)
                  : null) ??
                (threadByAgent?.botId ? this.botStore.getBot(threadByAgent.botId) : null);
              const effectiveBot = sourceBot ?? approverBot;
              const effectivePreset = this.modelRouter.resolveEffectivePreset(
                effectiveBot,
                routingMeta.presetId,
              );
              const stepDownPresetId = effectivePreset?.stepDownOnPlanApprove?.trim() || "";
              if (stepDownPresetId && stepDownPresetId !== routingMeta.presetId) {
                const taskId =
                  (typeof rawAgentMeta?.[TEAM_COLLAB_TASK_ID_META_KEY] === "string"
                    ? (rawAgentMeta[TEAM_COLLAB_TASK_ID_META_KEY] as string).trim()
                    : "") ||
                  activeDispatch?.taskId ||
                  null;
                const stepRes = await this.botRuntime.switchAgentModelTier({
                  botId: effectiveBot.id,
                  targetAgentId: params.agent.id,
                  profile: stepDownPresetId,
                  reason: `plan_gate_approve:${routingMeta.presetId}->${stepDownPresetId}`,
                  taskId,
                  triggerSource: "delegation",
                  auditAction: "bot.routing.step_down",
                  routingEvent: "stepped_down",
                  allowUnmanagedCrossProviderRelay: false,
                  paseo: params.paseo,
                });
                if (
                  !stepRes.ok &&
                  (stepRes.mode === "skipped" ||
                    stepRes.reason === "relay_disabled" ||
                    stepRes.reason === "primary_rollover_disabled")
                ) {
                  this.usageLedger?.recordAuditEvent({
                    category: "policy_change",
                    action: "bot.routing.step_down_skipped",
                    riskLevel: "info",
                    actorSource: "system",
                    actorId: `bot:${effectiveBot.id}`,
                    actorName: effectiveBot.name,
                    targetOwnerId: actorMemberId,
                    workspaceId,
                    agentId: params.agent.id,
                    requestId,
                    isPersistent: false,
                    summary: `Skipped plan step-down (${routingMeta.presetId} -> ${stepDownPresetId}): ${stepRes.reason ?? "skipped"}`,
                    detail: stepRes.error ?? null,
                  });
                } else if (!stepRes.ok) {
                  console.warn(
                    `[TeamCollab] Plan gate step-down failed for '${params.agent.id}': ${stepRes.error ?? stepRes.reason ?? "unknown"}`,
                  );
                  this.usageLedger?.recordAuditEvent({
                    category: "policy_guard",
                    action: "bot.routing.step_down_failed",
                    riskLevel: "medium",
                    actorSource: "system",
                    actorId: `bot:${effectiveBot.id}`,
                    actorName: effectiveBot.name,
                    targetOwnerId: actorMemberId,
                    workspaceId,
                    agentId: params.agent.id,
                    requestId,
                    isPersistent: false,
                    summary: `Failed plan step-down (${routingMeta.presetId} -> ${stepDownPresetId}): ${stepRes.reason ?? "failed"}`,
                    detail: stepRes.error ?? null,
                  });
                }
              }
            }
          } catch (stepErr) {
            const errMsg = stepErr instanceof Error ? stepErr.message : String(stepErr);
            console.warn(
              `[TeamCollab] Plan gate step-down threw for '${params.agent.id}':`,
              errMsg,
            );
            this.usageLedger?.recordAuditEvent({
              category: "policy_guard",
              action: "bot.routing.step_down_failed",
              riskLevel: "medium",
              actorSource: "system",
              actorId: `bot:${approverBot.id}`,
              actorName: approverBot.name,
              targetOwnerId: actorMemberId,
              workspaceId,
              agentId: params.agent.id,
              requestId,
              isPersistent: false,
              summary: `Plan step-down threw error for agent '${params.agent.id}'`,
              detail: redactSecrets(errMsg).slice(0, 1000),
            });
          }
        }
        return true;
      }

      if (
        settled.kind === "terminal" &&
        settled.status === "completed" &&
        settled.verdict === "revise"
      ) {
        const prevCount = this.planGateReviseCountByAgent.get(params.agent.id) ?? 0;
        if (prevCount < PLAN_GATE_MAX_REVISES) {
          if (typeof agentRef.respondToPermission !== "function") {
            escalateEarly("Host respondToPermission API unavailable; awaiting human review.");
            return true;
          }
          const nextCount = prevCount + 1;
          this.planGateReviseCountByAgent.set(params.agent.id, nextCount);
          const feedback =
            this.settleDelegationSummary(
              settled.resultSummary,
              `plan_gate_${params.agent.id}_${requestId}`,
              "dispatchCallbackSummary",
            ).text || "Please revise the plan.";
          const denyMessage = `[Plan Gate · ${approverBot.name} · REVISE ${nextCount}/${PLAN_GATE_MAX_REVISES}] ${feedback}`;
          this.markPlanGateResponded(requestId);
          try {
            await agentRef.respondToPermission({
              requestId,
              response: {
                behavior: "deny",
                message: denyMessage,
              },
            });
            this.usageLedger?.recordAuditEvent({
              category: "permission",
              action: "bot.plan_gate.revise",
              riskLevel: "medium",
              actorSource: "system",
              actorId: `bot:${approverBot.id}`,
              actorName: approverBot.name,
              targetOwnerId: actorMemberId,
              workspaceId,
              agentId: params.agent.id,
              requestId,
              isPersistent: false,
              summary: `Approver bot '${approverBot.id}' requested plan revision (${nextCount}/${PLAN_GATE_MAX_REVISES})`,
              detail: denyMessage,
            });
          } catch (err) {
            this.respondedPlanGateRequestIds.delete(requestId);
            escalateEarly(
              `Failed to submit plan revision feedback (${err instanceof Error ? err.message : String(err)}); awaiting human review.`,
            );
          }
          return true;
        }

        this.planGateReviseCountByAgent.delete(params.agent.id);
        this.escalatePlanGateToHuman({
          bot: approverBot,
          callerAgentId: params.agent.id,
          workspaceId,
          actorMemberId,
          requestId,
          action: "bot.plan_gate.escalate",
          reason: `Plan revision limit (${PLAN_GATE_MAX_REVISES} rounds) reached; escalated for human approval.`,
          detail: settled.resultSummary ?? null,
        });
        return true;
      }

      this.planGateReviseCountByAgent.delete(params.agent.id);
      if (settled.kind === "timeout") {
        this.escalatePlanGateToHuman({
          bot: approverBot,
          callerAgentId: params.agent.id,
          workspaceId,
          actorMemberId,
          requestId,
          action: "bot.plan_gate.timeout",
          reason: `Plan review timed out after ${Math.round(this.planGateTimeoutMs / 1000)}s; awaiting human decision.`,
        });
      } else {
        let escalationReason = `Approver bot '${approverBot.id}' did not issue a clear approval; awaiting human review.`;
        let escalationDetail: string | null = null;
        if (settled.kind === "terminal") {
          escalationDetail = settled.resultSummary ?? null;
          if (settled.verdict === "escalate_to_user") {
            escalationReason = `Approver bot '${approverBot.id}' escalated plan approval to user.`;
          } else {
            escalationReason = `Approver bot '${approverBot.id}' ended without APPROVE/REVISE (${settled.status}); awaiting human review.`;
          }
        } else if (settled.kind === "paused") {
          escalationDetail = settled.resultSummary ?? null;
          escalationReason = `Approver bot '${approverBot.id}' paused (${settled.status}) during plan review; awaiting human decision.`;
        }
        this.escalatePlanGateToHuman({
          bot: approverBot,
          callerAgentId: params.agent.id,
          workspaceId,
          actorMemberId,
          requestId,
          action: "bot.plan_gate.escalate",
          reason: escalationReason,
          detail: escalationDetail,
        });
      }
      return true;
    } finally {
      this.activePlanGatesByRequestId.delete(requestId);
      this.memoryStore.deliveryGate.claimDelegationDelivery(delegationId, new Date().toISOString());
    }
  }

  // Intentionally keep pendingDispatchByAgentId and turnOwnerByAgentId across idle runtime close:
  // active delegations survive idle close (PR #52), bindTurnToPendingDelegation re-checks pending
  // liveness and overwrites owner on the next turn, and handleAgentArchived clears both.
  releaseAgentRuntimeState(agentId: string): void {
    this.openedSignatureByAgent.delete(agentId);
    this.pendingReloadAgents.delete(agentId);
    this.planGateReviseCountByAgent.delete(agentId);
    this.activeTurnMutatedTaskIdsByAgent.delete(agentId);
    this.pendingFooterCardsByCallerAgentId.delete(agentId);
  }

  handleAgentArchived(agentId: string, paseo?: PaseoApi | null): void {
    this.releaseAgentRuntimeState(agentId);
    this.pendingDispatchByAgentId.delete(agentId);
    this.turnOwnerByAgentId.delete(agentId);
    for (const [reqId, gate] of Array.from(this.activePlanGatesByRequestId.entries())) {
      if (gate.callerAgentId === agentId) {
        this.handleCallerPermissionResolved(reqId);
      }
    }
    for (const callerDel of this.memoryStore.listDelegationsForCaller(agentId, 50)) {
      if (
        callerDel.status !== "running" &&
        callerDel.status !== "waiting_permission" &&
        callerDel.status !== "needs_input"
      ) {
        continue;
      }
      this.cancelDelegationRecord(
        callerDel,
        "Caller agent archived before completion.",
        paseo,
        true,
      );
    }
    const activeByBotAgent = this.memoryStore.listActiveDelegationsByBotAgentId(agentId);
    for (const active of activeByBotAgent) {
      this.cancelDelegationRecord(
        active,
        "Delegated bot thread was archived before completion.",
        paseo,
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const [delegationId, entry] of this.syncWaiters.entries()) {
      entry.aborted = true;
      const existing = this.memoryStore.getDelegation(delegationId);
      if (existing && this.isActiveDelegationStatus(existing.status)) {
        this.memoryStore.markDelegationSyncFallback(delegationId);
      }
      clearTimeout(entry.timer);
    }
    this.syncWaiters.clear();
    this.callbackChannel.dispose();
    this.openedSignatureByAgent.clear();
    this.pendingReloadAgents.clear();
    this.pendingOpenContextByThreadId.clear();
    this.activePlanGatesByRequestId.clear();
    this.respondedPlanGateRequestIds.clear();
    this.planGateReviseCountByAgent.clear();
    this.pendingWakeupDispatchIdsByThread.clear();
    this.suspendedNativeChildrenByDelegation.clear();
    this.pendingDispatchByAgentId.clear();
    this.turnOwnerByAgentId.clear();
    this.activeTurnMutatedTaskIdsByAgent.clear();
    this.failureAlertDeduper.clear();
    this.nudgeCooldownByDelegationId.clear();
    this.nudgeInFlightIds.clear();
    this.footerStateSubscribers.clear();
    this.pendingFooterCardsByCallerAgentId.clear();
  }

  private async notifyPermanentDelegationCallbackFailure(
    delegation: BotDelegationRecord,
    reason?: string,
  ): Promise<void> {
    if (!this.botNotifier) {
      return;
    }
    const cleanReason = (reason ?? "").trim() || "Callback delivery permanently failed";
    if (cleanReason === CALLBACK_EXPIRED_TTL_ERROR) {
      if (this.failureAlertDeduper.claim("ttl_storm_suppressed:delegation")) {
        console.warn(
          `[TeamCollab] Suppressing per-row delegation callback TTL expiry notifications (first delegationId=${delegation.delegationId}).`,
        );
      }
      return;
    }
    const category = classifyCallbackFailureCategory(cleanReason);
    if (!this.failureAlertDeduper.claim(`delegation:${delegation.delegationId}:${category}`)) {
      return;
    }
    const bot =
      (delegation.callerBotId ? this.botStore.getBot(delegation.callerBotId) : null) ??
      this.botStore.getBot(delegation.botId);
    if (!bot) {
      return;
    }
    const targetMemberIds = Array.from(
      new Set(
        [bot.ownerMemberId, delegation.actorMemberId]
          .map((id) => (typeof id === "string" ? id.trim() : ""))
          .filter(Boolean),
      ),
    );
    try {
      await this.botNotifier.notifyTeammates({
        bot,
        hostId: this.getHostId(),
        title: `委派回调「${delegation.delegationId}」永久失败`,
        body: redactSecrets(cleanReason).slice(0, 500),
        severity: "warning",
        targetMemberIds,
        threadId: delegation.callerThreadId ?? delegation.botThreadId,
      });
    } catch (notifyErr) {
      console.warn(
        `[TeamCollab] Failed to notify teammates for permanent delegation callback failure '${delegation.delegationId}':`,
        notifyErr,
      );
    }
  }

  private sanitizeDelegationForRpc(del: BotDelegationRecord): BotDelegationRecord {
    return {
      ...del,
      taskSummary: redactSecrets(del.taskSummary),
      resultSummary: del.resultSummary !== null ? redactSecrets(del.resultSummary) : null,
      callbackLastError:
        del.callbackLastError != null ? redactSecrets(del.callbackLastError) : null,
    };
  }

  private resolveDelegationRpcAccess(
    del: BotDelegationRecord,
    actorMemberId: string | null | undefined,
  ): {
    targetBot: BotDefinition | null;
    callerBot: BotDefinition | null;
    canView: boolean;
    canEdit: boolean;
  } {
    const actor = typeof actorMemberId === "string" ? actorMemberId.trim() : "";
    const actorLower = actor.toLowerCase();
    const memberTeams = this.getMemberTeams(actor || null);
    const targetBot = this.botStore.getBot(del.botId) ?? null;
    const callerBot = del.callerBotId ? (this.botStore.getBot(del.callerBotId) ?? null) : null;
    const matchesDelegationActor = Boolean(
      actorLower && del.actorMemberId && del.actorMemberId.trim().toLowerCase() === actorLower,
    );
    const canViewTarget = targetBot
      ? canMemberViewBot(targetBot, actor || null, memberTeams)
      : matchesDelegationActor;
    const canViewCaller =
      !del.callerBotId ||
      (callerBot ? canMemberViewBot(callerBot, actor || null, memberTeams) : canViewTarget);
    const canView = canViewTarget && canViewCaller;
    const canEdit =
      Boolean(actor) &&
      canView &&
      ((targetBot ? canMemberEditBot(targetBot, actor) : false) ||
        (callerBot ? canMemberEditBot(callerBot, actor) : false));
    return { targetBot, callerBot, canView, canEdit };
  }

  private recordNudgeCooldown(delegationId: string, nowMs: number): void {
    if (
      this.nudgeCooldownByDelegationId.size >= MAX_DELEGATION_NUDGE_COOLDOWN_ENTRIES &&
      !this.nudgeCooldownByDelegationId.has(delegationId)
    ) {
      const oldest = this.nudgeCooldownByDelegationId.keys().next().value;
      if (oldest !== undefined) {
        this.nudgeCooldownByDelegationId.delete(oldest);
      }
    }
    this.nudgeCooldownByDelegationId.set(delegationId, nowMs);
  }

  fetchDelegationForMember(
    input: TeamCollabBotsDelegationFetchInput,
  ): TeamCollabBotsDelegationFetchOutput {
    const del = this.memoryStore.getDelegation(input.delegationId);
    if (!del) {
      return {
        found: false,
        delegation: null,
        task: null,
        canEdit: false,
        canCancel: false,
        canNudge: false,
      };
    }
    const access = this.resolveDelegationRpcAccess(del, input.actorMemberId ?? null);
    if (!access.canView) {
      throw new Error(`Permission denied: member cannot view delegation '${input.delegationId}'`);
    }
    const isActive = this.isActiveDelegationStatus(del.status);
    let taskSummary: TeamCollabBotsDelegationFetchOutput["task"] = null;
    if (del.taskId) {
      const rawTask = this.memoryStore.getTask(del.taskId);
      if (rawTask) {
        const taskOwnerBot = this.botStore.getBot(rawTask.ownerBotId);
        const memberTeams = this.getMemberTeams(input.actorMemberId ?? null);
        if (
          taskOwnerBot &&
          canMemberViewBot(taskOwnerBot, input.actorMemberId ?? null, memberTeams)
        ) {
          taskSummary = {
            taskId: rawTask.taskId,
            title: rawTask.title,
            status: rawTask.status,
            ownerBotId: rawTask.ownerBotId,
            updatedAt: rawTask.updatedAt,
          };
        }
      }
    }
    return {
      found: true,
      delegation: this.sanitizeDelegationForRpc(del),
      task: taskSummary,
      canEdit: access.canEdit,
      canCancel: access.canEdit && isActive,
      canNudge: access.canEdit && isActive,
    };
  }

  cancelDelegationForMember(
    input: TeamCollabBotsDelegationCancelInput,
    paseo: PaseoApi | null | undefined,
  ): TeamCollabBotsDelegationCancelOutput {
    const del = this.memoryStore.getDelegation(input.delegationId);
    if (!del) {
      return {
        ok: false,
        found: false,
        delegation: null,
        canceled: false,
        alreadyTerminal: false,
      };
    }
    const access = this.resolveDelegationRpcAccess(del, input.actorMemberId);
    if (!access.canEdit) {
      throw new Error(`Permission denied: member cannot cancel delegation '${input.delegationId}'`);
    }
    if (!this.isActiveDelegationStatus(del.status)) {
      return {
        ok: true,
        found: true,
        delegation: this.sanitizeDelegationForRpc(del),
        canceled: false,
        alreadyTerminal: true,
      };
    }
    const reasonText = input.reason?.trim();
    const safeReason = reasonText ? redactSecrets(reasonText) : "";
    const cancelSummary = safeReason
      ? `Canceled by ${input.actorMemberId}: ${safeReason}`
      : `Canceled by ${input.actorMemberId}.`;
    const terminalSnapshot = this.cancelDelegationRecord(del, cancelSummary, paseo);
    const auditBot = access.targetBot ?? access.callerBot;
    if (auditBot) {
      this.recordDelegationAudit({
        bot: auditBot,
        callerAgentId: del.callerAgentId,
        actorMemberId: input.actorMemberId,
        actorSource: "plugin_rpc",
        action: "bot.delegation.canceled",
        riskLevel: "medium",
        summary: `Canceled delegation ${del.delegationId}`,
        detail: safeReason ? safeReason.slice(0, 500) : null,
      });
    }
    const updated = terminalSnapshot ?? this.memoryStore.getDelegation(del.delegationId) ?? del;
    return {
      ok: true,
      found: true,
      delegation: this.sanitizeDelegationForRpc(updated),
      canceled: true,
      alreadyTerminal: false,
    };
  }

  async nudgeDelegationForMember(
    input: TeamCollabBotsDelegationNudgeInput,
    paseo: PaseoApi | null | undefined,
    nowMs: number = Date.now(),
  ): Promise<TeamCollabBotsDelegationNudgeOutput> {
    const del = this.memoryStore.getDelegation(input.delegationId);
    if (!del) {
      return {
        ok: false,
        found: false,
        delegation: null,
        action: "not_found",
      };
    }
    const access = this.resolveDelegationRpcAccess(del, input.actorMemberId);
    if (!access.canEdit) {
      throw new Error(`Permission denied: member cannot nudge delegation '${input.delegationId}'`);
    }
    if (!this.isActiveDelegationStatus(del.status)) {
      return {
        ok: false,
        found: true,
        delegation: this.sanitizeDelegationForRpc(del),
        action: "already_terminal",
        error: "Delegation is already in a terminal state",
      };
    }
    const lastNudgeMs = this.nudgeCooldownByDelegationId.get(del.delegationId) ?? 0;
    const elapsedMs = nowMs - lastNudgeMs;
    if (lastNudgeMs > 0 && elapsedMs < DELEGATION_NUDGE_COOLDOWN_MS) {
      return {
        ok: false,
        found: true,
        delegation: this.sanitizeDelegationForRpc(del),
        action: "cooldown",
        retryAfterMs: Math.max(0, DELEGATION_NUDGE_COOLDOWN_MS - elapsedMs),
      };
    }
    if (this.nudgeInFlightIds.has(del.delegationId)) {
      return {
        ok: false,
        found: true,
        delegation: this.sanitizeDelegationForRpc(del),
        action: "cooldown",
        retryAfterMs: DELEGATION_NUDGE_COOLDOWN_MS,
      };
    }
    const customMessage = input.message?.trim();
    const header = `[Delegation Nudge · delegationId=${del.delegationId}${del.taskId ? ` · taskId=${del.taskId}` : ""}]`;
    const body =
      customMessage ||
      "Please share a brief status update on this delegation and proceed toward completion.";
    this.nudgeInFlightIds.add(del.delegationId);
    try {
      await this.botRuntime.sendMessage(
        {
          botId: del.botId,
          threadId: del.botThreadId,
          actorMemberId: input.actorMemberId,
          text: `${header}\n${body}`,
          strictThreadId: true,
          allowArchivedFallback: false,
          reopenSoftArchived: false,
        },
        paseo,
      );
      this.recordNudgeCooldown(del.delegationId, nowMs);
      const auditBot = access.targetBot ?? access.callerBot;
      if (auditBot) {
        this.recordDelegationAudit({
          bot: auditBot,
          callerAgentId: del.callerAgentId,
          actorMemberId: input.actorMemberId,
          actorSource: "plugin_rpc",
          action: "bot.delegation.nudged",
          riskLevel: "info",
          summary: `Nudged delegation ${del.delegationId}`,
          detail: customMessage ? redactSecrets(customMessage).slice(0, 500) : null,
        });
      }
      const latest = this.memoryStore.getDelegation(del.delegationId) ?? del;
      return {
        ok: true,
        found: true,
        delegation: this.sanitizeDelegationForRpc(latest),
        action: "nudged",
        delivered: true,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const latest = this.memoryStore.getDelegation(del.delegationId) ?? del;
      return {
        ok: false,
        found: true,
        delegation: this.sanitizeDelegationForRpc(latest),
        action: "failed",
        delivered: false,
        error: redactSecrets(errMsg).slice(0, 300),
      };
    } finally {
      this.nudgeInFlightIds.delete(del.delegationId);
    }
  }

  async getAgentBots(
    input: TeamCollabAgentBotsGetInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<TeamCollabAgentBotsGetOutput> {
    let agentSnap: {
      workspaceId?: string | null;
      cwd?: string | null;
      title?: string | null;
      metadata?: unknown;
      labels?: Readonly<Record<string, string>> | null;
    } | null = null;
    if (paseo?.agents?.ref) {
      const ref = paseo.agents.ref(input.agentId);
      agentSnap = (await ref.refresh().catch(() => null))?.agent ?? ref.current?.() ?? null;
    }

    const effectiveOwnerId = await this.resolveCallerMemberId(
      {
        agentId: input.agentId,
        workspaceId: agentSnap?.workspaceId,
        cwd: agentSnap?.cwd,
        title: agentSnap?.title,
        metadata: agentSnap?.metadata,
        labels: agentSnap?.labels,
      },
      paseo,
    );

    const attachedIds = parseAttachedBotIdsMetadata(agentSnap?.metadata) ?? [];
    const attachedBots = await this.botRuntime.listSummariesForIds(
      attachedIds,
      effectiveOwnerId,
      paseo,
    );
    const visibleIds = attachedBots.map((s) => s.bot.id);
    const attachedBotRoles = this.resolveEffectiveRolesForIds(
      visibleIds,
      parseAttachedBotRolesMetadata(agentSnap?.metadata),
    );
    const availableRes = await this.botRuntime.listBots(effectiveOwnerId, paseo);
    const delegations = this.memoryStore.listDelegationsForCaller(input.agentId, 20);

    return {
      hostId: this.getHostId(),
      agentId: input.agentId,
      attachedBotIds: visibleIds,
      attachedBotRoles,
      attachedBots,
      availableBots: availableRes.bots,
      delegations,
      ownerClaimed: Boolean(effectiveOwnerId),
      pendingReload: this.pendingReloadAgents.has(input.agentId),
    };
  }

  private async findAgentBySyncNonce(
    syncNonce: string,
    paseo: PaseoApi | null | undefined,
  ): Promise<{
    id: string;
    status?: string;
    cwd?: string | null;
    workspaceId?: string | null;
    title?: string | null;
    metadata?: unknown;
    labels?: Readonly<Record<string, string>> | null;
    waitingOn?: number;
    localWaitingOn?: number;
  } | null> {
    const snapshot = await this.hostSnapshotService.getLiveAgentsSnapshot(paseo, {
      forceRefresh: true,
      throwOnError: true,
    });
    if (!snapshot) {
      return null;
    }
    for (const ag of snapshot.entries) {
      if (parseAttachedBotsSyncNonce(ag.metadata) === syncNonce) {
        return {
          id: ag.id,
          status: ag.status ?? undefined,
          cwd: ag.cwd,
          workspaceId: ag.workspaceId,
          title: ag.rawTitle,
          metadata: ag.metadata,
          labels: ag.labels ? extractStringLabels(ag.labels) : null,
          waitingOn: ag.waitingOn,
          localWaitingOn: ag.localWaitingOn,
        };
      }
    }
    return null;
  }

  private async hasActiveBackgroundWork(
    agentRef: unknown,
    snap: { waitingOn?: number; localWaitingOn?: number } | null,
  ): Promise<boolean> {
    if (Number(snap?.waitingOn ?? 0) > 0 || Number(snap?.localWaitingOn ?? 0) > 0) {
      return true;
    }
    const bgHandle = (
      agentRef as {
        backgroundWork?: { list?: (opts?: { timeout?: number }) => Promise<unknown[]> };
      } | null
    )?.backgroundWork;
    if (typeof bgHandle?.list !== "function") {
      return false;
    }
    const items = await bgHandle.list({ timeout: 1000 }).catch(() => []);
    if (!Array.isArray(items)) {
      return false;
    }
    for (const raw of items) {
      const status =
        raw && typeof raw === "object" ? (raw as { status?: unknown }).status : undefined;
      if (
        typeof status !== "string" ||
        !TERMINAL_BACKGROUND_WORK_STATUSES.has(status.toLowerCase())
      ) {
        return true;
      }
    }
    return false;
  }

  async setAgentBots(
    input: TeamCollabAgentBotsSetInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<TeamCollabAgentBotsSetOutput> {
    const requestedIds = normalizeUniqueBotIds(input.botIds);
    let targetAgentId = input.agentId?.trim() || null;
    let targetSnap: {
      id: string;
      status?: string;
      cwd?: string | null;
      workspaceId?: string | null;
      title?: string | null;
      metadata?: unknown;
      labels?: Readonly<Record<string, string>> | null;
      waitingOn?: number;
      localWaitingOn?: number;
    } | null = null;

    if (targetAgentId && paseo?.agents?.ref) {
      const ref = paseo.agents.ref(targetAgentId);
      const fetched = ((await ref.refresh().catch(() => null))?.agent ??
        ref.current?.() ??
        null) as {
        id: string;
        status?: string;
        cwd?: string | null;
        workspaceId?: string | null;
        title?: string | null;
        metadata?: unknown;
        labels?: Readonly<Record<string, string>> | null;
        waitingOn?: unknown;
        localWaitingOn?: unknown;
      } | null;
      if (fetched) {
        targetSnap = {
          id: fetched.id,
          status: fetched.status,
          cwd: fetched.cwd,
          workspaceId: fetched.workspaceId,
          title: fetched.title,
          metadata: fetched.metadata,
          labels: fetched.labels ?? null,
          waitingOn: typeof fetched.waitingOn === "number" ? fetched.waitingOn : 0,
          localWaitingOn: typeof fetched.localWaitingOn === "number" ? fetched.localWaitingOn : 0,
        };
      }
    } else if (!targetAgentId && input.syncNonce) {
      targetSnap = await this.findAgentBySyncNonce(input.syncNonce, paseo);
      targetAgentId = targetSnap?.id ?? null;
    }

    if (!targetAgentId || !paseo?.agents?.ref) {
      return {
        ok: false,
        hostId: this.getHostId(),
        agentId: targetAgentId,
        attachedBotIds: [],
        attachedBotRoles: {},
        attachedBots: [],
        reloadStatus: "not_found",
      };
    }

    if (isManagedBotMetadata(targetSnap?.metadata) || isManagedBotDirectory(targetSnap?.cwd)) {
      throw new Error("Cannot attach team bots inside a managed bot session.");
    }

    const effectiveOwnerId = await this.resolveCallerMemberId(
      {
        agentId: targetAgentId,
        workspaceId: targetSnap?.workspaceId,
        cwd: targetSnap?.cwd,
        title: targetSnap?.title,
        metadata: targetSnap?.metadata,
        labels: targetSnap?.labels,
      },
      paseo,
    );
    const memberTeams = this.getMemberTeams(effectiveOwnerId);

    for (const botId of requestedIds) {
      const bot = this.botStore.getBot(botId);
      if (!bot) {
        throw new Error(`Bot '${botId}' not found`);
      }
      const canView = canMemberViewBot(bot, effectiveOwnerId, memberTeams);
      if (!canView) {
        if (!effectiveOwnerId) {
          throw new Error(
            `Cannot attach restricted bot '${bot.name}' (${bot.id}) to an unclaimed workspace/agent. Claim the workspace first (e.g. /iam) or use an unrestricted team bot.`,
          );
        }
        throw new Error(
          `Permission denied: workspace/agent owner '${effectiveOwnerId}' cannot access bot '${botId}'.`,
        );
      }
    }

    const existingMetaRoles = parseAttachedBotRolesMetadata(targetSnap?.metadata);
    const mergedRequestedRoles = this.resolveEffectiveRolesForIds(requestedIds, {
      ...existingMetaRoles,
      ...input.botRoles,
    });

    const agentRef = paseo.agents.ref(targetAgentId);
    await agentRef.setMetadata({
      [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: requestedIds,
      [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]:
        requestedIds.length > 0 ? mergedRequestedRoles : null,
      ...(input.syncNonce ? { [TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]: null } : {}),
    });

    const attachedBots = await this.botRuntime.listSummariesForIds(
      requestedIds,
      effectiveOwnerId,
      paseo,
    );
    const nextAttachedIds = attachedBots.map((s) => s.bot.id);
    const nextAttachedRoles = this.resolveEffectiveRolesForIds(
      nextAttachedIds,
      mergedRequestedRoles,
    );

    const openedSig = this.openedSignatureByAgent.get(targetAgentId);
    const alreadyOpenedWithTools = openedSig !== undefined;
    const snapIds = parseAttachedBotIdsMetadata(targetSnap?.metadata) ?? [];
    const fallbackRoles = this.resolveEffectiveRolesForIds(snapIds, existingMetaRoles);
    const baselineSig = openedSig ?? makeAttachedSignature(snapIds, fallbackRoles);
    const nextSig = makeAttachedSignature(nextAttachedIds, nextAttachedRoles);
    const changed = baselineSig !== nextSig;

    const needsReload =
      (nextAttachedIds.length > 0 && (!alreadyOpenedWithTools || changed)) ||
      (nextAttachedIds.length === 0 && alreadyOpenedWithTools && changed);

    let reloadStatus: TeamCollabAgentBotsSetOutput["reloadStatus"] = "live";
    if (!needsReload && !input.forceReload) {
      this.pendingReloadAgents.delete(targetAgentId);
    } else if (targetSnap?.status === "running") {
      this.pendingReloadAgents.add(targetAgentId);
      reloadStatus = "deferred_until_turn_end";
    } else if (!input.forceReload && (await this.hasActiveBackgroundWork(agentRef, targetSnap))) {
      this.pendingReloadAgents.add(targetAgentId);
      reloadStatus = "deferred_background_tasks";
    } else {
      const reload = (agentRef as { reload?: () => Promise<unknown> }).reload;
      if (typeof reload === "function") {
        try {
          await reload();
          this.pendingReloadAgents.delete(targetAgentId);
          reloadStatus = "reloaded";
          if (nextAttachedIds.length === 0) {
            this.openedSignatureByAgent.delete(targetAgentId);
          } else {
            this.openedSignatureByAgent.set(targetAgentId, nextSig);
          }
        } catch {
          this.pendingReloadAgents.add(targetAgentId);
          reloadStatus = "deferred_until_turn_end";
        }
      } else {
        this.pendingReloadAgents.add(targetAgentId);
        reloadStatus = "deferred_until_turn_end";
      }
    }

    return {
      ok: true,
      hostId: this.getHostId(),
      agentId: targetAgentId,
      attachedBotIds: nextAttachedIds,
      attachedBotRoles: nextAttachedRoles,
      attachedBots,
      reloadStatus,
    };
  }
}
