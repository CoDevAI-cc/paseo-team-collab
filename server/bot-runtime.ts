import crypto from "node:crypto";
import type {
  PluginHookContext,
  PluginHookResult,
  PluginHookPayload,
} from "@getpaseo/plugin/server";
import type { AttributionGuard } from "./attribution-guard.js";
import {
  buildBotPromptInstructions,
  BotMemoryStore,
  type BotAttachedMcpSummary,
} from "./bot-memory.js";
import { probeMcpServer, type ProviderMcpServerConfig } from "./bot-mcp-probe.js";
import type { BotNotifier } from "./bot-notifier.js";
import type { BotScheduler } from "./bot-scheduler.js";
import { resolveBotSkills } from "./bot-skills.js";
import { BotStore } from "./bot-store.js";
import { createBotBuiltinTools } from "./bot-tools.js";
import type {
  AddWorkspaceHandoffAnnotationInput,
  AddWorkspaceHandoffAnnotationOutput,
  ExecuteWorkspaceHandoffInput,
} from "./handoff-executor.js";
import type { SecretStore } from "./secret-store.js";
import type { TriageMonitor } from "./triage-monitor.js";
import type { UsageLedger } from "./usage-ledger.js";

type PaseoApi = PluginHookContext["paseo"];
import { extractProviderSnapshotEntries } from "../shared/bot-model-picker.js";
import {
  BOT_ID_PATTERN,
  canMemberEditBot,
  canMemberViewBot,
  DEFAULT_BOT_AVATAR,
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_BOT_MEMORY_POLICY,
  formatBotTeamAttributedMessage,
  getBotStarterTemplate,
  isValidSimpleCronExpr,
  parseManagedBotMetadata,
  resolveBotAgentModeCandidates,
  resolveMcpSecretHeader,
  sanitizeMcpEndpointHint,
  shouldSyncBotThreadMode,
  splitBotProviderSpec,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_SCOPE_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  type BotAvatar,
  type BotDefinition,
  type BotMcpServerEntry,
  type BotRuntimeStatus,
  type BotRuntimeSummary,
  type BotSchedule,
  type BotThreadSummary,
  type TeamCollabBotsAvatarUploadInput,
  type TeamCollabBotsBrainReadOutput,
  type TeamCollabBotsBrainSaveInput,
  type TeamCollabBotsCreateInput,
  type TeamCollabBotsDeleteInput,
  type TeamCollabBotsEvolutionResolveInput,
  type TeamCollabBotsEvolutionResolveOutput,
  type TeamCollabBotsMarkReadInput,
  type TeamCollabBotsMarkReadOutput,
  type TeamCollabBotsMemoryDeleteInput,
  type TeamCollabBotsMemorySearchInput,
  type TeamCollabBotsSendInput,
  type TeamCollabBotsSkillDeleteInput,
  type TeamCollabBotsSkillSaveInput,
  type TeamCollabBotsThreadCreateInput,
  type TeamCollabBotsThreadUpdateInput,
  type TeamCollabBotsThreadUpdateOutput,
  type TeamCollabBotsUpdateInput,
  type TeamCollabBotsWebhookTestInput,
  type TeamCollabHandoffCreateOutput,
  type TeamCollabMcpRegistryRemoveInput,
  type TeamCollabMcpRegistryTestInput,
  type TeamCollabMcpRegistryTestOutput,
  type TeamCollabMcpRegistryUpsertInput,
  type TeamMemberProfile,
} from "../shared/contracts.js";

export interface BotRuntimeOptions {
  botStore: BotStore;
  memoryStore: BotMemoryStore;
  secretStore: SecretStore;
  getHostId: () => string;
  getRosterMembers: () => readonly TeamMemberProfile[];
  usageLedger?: UsageLedger;
  triageMonitor?: TriageMonitor;
  attributionGuard?: AttributionGuard;
  botNotifier?: BotNotifier;
  hostSkillRoots?: readonly string[];
  getScheduler?: () => BotScheduler | null;
  getPolicies?: () => { enforceWorktreeOnCreate: boolean };
  onWorkspaceAssigned?: (workspaceId: string, paseo: PaseoApi | null | undefined) => void;
  executeWorkspaceHandoff?: (
    input: ExecuteWorkspaceHandoffInput,
    paseo: PaseoApi,
  ) => Promise<TeamCollabHandoffCreateOutput>;
  addWorkspaceHandoffAnnotation?: (
    input: AddWorkspaceHandoffAnnotationInput,
    paseo: PaseoApi,
  ) => Promise<AddWorkspaceHandoffAnnotationOutput>;
}

function slugifyBotId(rawName: string, templateId?: string): string {
  const base = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/g, "")
    .slice(0, 48);
  const cleanedTemplate = (templateId ?? "").trim().toLowerCase();
  const templateFallback =
    cleanedTemplate && BOT_ID_PATTERN.test(cleanedTemplate) ? cleanedTemplate : "bot";
  const prefix = base && BOT_ID_PATTERN.test(base) ? base : templateFallback;
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${prefix.slice(0, 56)}-${suffix}`;
}

function isUnsupportedModeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /\bmode(?:id)?\b[^.\n]*(?:unsupported|unknown|invalid|unrecognized|not\s+supported)/i.test(
      msg,
    ) || /(?:unsupported|unknown|invalid|unrecognized)\b[^.\n]*\bmode(?:id)?\b/i.test(msg)
  );
}

function extractProviderModeIds(entry: unknown): readonly string[] | null {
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
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed.length > 0) ids.push(trimmed);
    } else if (item && typeof item === "object") {
      const id = pickNonEmptyString((item as { id?: unknown }).id);
      if (id) ids.push(id);
    }
  }
  return ids;
}

function buildStarterAvatar(templateId: string): BotAvatar {
  const tpl = getBotStarterTemplate(templateId);
  if (tpl) {
    return {
      kind: "preset",
      presetId: tpl.id,
      color: tpl.defaultColor,
    };
  }
  return { ...DEFAULT_BOT_AVATAR };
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

function pickNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

interface LiveAgentState {
  status?: string;
  pendingPermissions?: number;
  error?: boolean;
  archivedAt?: string | null;
  waitingOn?: number;
  localWaitingOn?: number;
  backgroundWorkCount?: number;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  currentModeId?: string | null;
  availableModeIds?: readonly string[] | null;
}

function toNonNegCount(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
}

function resolveBotReaderKey(
  bot: Pick<BotDefinition, "scope" | "ownerMemberId">,
  actorMemberId: string | null | undefined,
): string {
  const actor = typeof actorMemberId === "string" ? actorMemberId.trim().toLowerCase() : "";
  if (actor) {
    return actor;
  }
  if (bot.scope === "personal") {
    return bot.ownerMemberId.trim().toLowerCase();
  }
  return "__guest__";
}

function isIsoAfter(
  candidate: string | null | undefined,
  watermark: string | null | undefined,
): boolean {
  if (!candidate) return false;
  if (!watermark) return true;
  const candMs = Date.parse(candidate);
  const markMs = Date.parse(watermark);
  if (Number.isFinite(candMs) && Number.isFinite(markMs)) {
    return candMs > markMs;
  }
  return candidate > watermark;
}

const AUTOMATED_SEND_MARKER_TTL_MS = 30_000;
const AUTOMATED_SEND_MARKER_PRUNE_MS = 60_000;

export class BotRuntime {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly secretStore: SecretStore;
  private readonly getHostId: () => string;
  private readonly getRosterMembers: () => readonly TeamMemberProfile[];
  private readonly usageLedger?: UsageLedger;
  private readonly triageMonitor?: TriageMonitor;
  private readonly attributionGuard?: AttributionGuard;
  private readonly botNotifier?: BotNotifier;
  private readonly hostSkillRoots?: readonly string[];
  private readonly getScheduler?: () => BotScheduler | null;
  private readonly getPolicies?: () => { enforceWorktreeOnCreate: boolean };
  private readonly onWorkspaceAssigned?: (
    workspaceId: string,
    paseo: PaseoApi | null | undefined,
  ) => void;
  private readonly executeWorkspaceHandoff?: (
    input: ExecuteWorkspaceHandoffInput,
    paseo: PaseoApi,
  ) => Promise<TeamCollabHandoffCreateOutput>;
  private readonly addWorkspaceHandoffAnnotation?: (
    input: AddWorkspaceHandoffAnnotationInput,
    paseo: PaseoApi,
  ) => Promise<AddWorkspaceHandoffAnnotationOutput>;
  private readonly recentAutomatedSendAtByAgent = new Map<string, number>();
  private beforeDeleteBotHook:
    | ((botId: string, paseo: PaseoApi | null | undefined) => void)
    | null = null;

  setBeforeDeleteBotHook(
    hook: ((botId: string, paseo: PaseoApi | null | undefined) => void) | null,
  ): void {
    this.beforeDeleteBotHook = hook;
  }

  constructor(options: BotRuntimeOptions) {
    this.botStore = options.botStore;
    this.memoryStore = options.memoryStore;
    this.secretStore = options.secretStore;
    this.getHostId = options.getHostId;
    this.getRosterMembers = options.getRosterMembers;
    this.usageLedger = options.usageLedger;
    this.triageMonitor = options.triageMonitor;
    this.attributionGuard = options.attributionGuard;
    this.botNotifier = options.botNotifier;
    this.hostSkillRoots = options.hostSkillRoots;
    this.getScheduler = options.getScheduler;
    this.getPolicies = options.getPolicies;
    this.onWorkspaceAssigned = options.onWorkspaceAssigned;
    this.executeWorkspaceHandoff = options.executeWorkspaceHandoff;
    this.addWorkspaceHandoffAnnotation = options.addWorkspaceHandoffAnnotation;
  }

  private getMemberTeams(memberId: string | null | undefined): string[] {
    const actor = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
    if (!actor) return [];
    const member = this.getRosterMembers().find((m) => m.id.trim().toLowerCase() === actor);
    return Array.isArray(member?.teams) ? [...member.teams] : [];
  }

  private assertCanView(bot: BotDefinition, actorMemberId: string | null | undefined): void {
    if (!canMemberViewBot(bot, actorMemberId, this.getMemberTeams(actorMemberId))) {
      throw new Error(`Permission denied: member cannot access bot '${bot.id}'`);
    }
  }

  private assertCanEdit(bot: BotDefinition, actorMemberId: string | null | undefined): void {
    if (!canMemberEditBot(bot, actorMemberId)) {
      throw new Error(`Permission denied: member cannot modify bot '${bot.id}'`);
    }
  }

  private saveBotSecretsMap(
    values: Record<string, string> | undefined,
    requiredPrefix: string,
  ): void {
    if (!values) return;
    for (const [key, value] of Object.entries(values)) {
      if (!key.trim().startsWith(requiredPrefix)) {
        throw new Error(`Invalid secret key scope '${key}': must start with '${requiredPrefix}'`);
      }
      this.secretStore.setBotSecret(key, value);
    }
  }

  private assertValidSchedules(
    schedules?: ReadonlyArray<{ id: string; kind: string; cronExpr?: string }>,
  ): void {
    for (const sched of schedules ?? []) {
      if (sched.kind === "cron") {
        const expr = sched.cronExpr?.trim() ?? "";
        if (!expr || !isValidSimpleCronExpr(expr)) {
          throw new Error(`Invalid 5-field cron expression '${expr}' for schedule '${sched.id}'`);
        }
      }
    }
  }

  private async resolveProviderSpec(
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
        // Fall through to default provider string
      }
    }

    return bot.model ? `claude/${bot.model}` : "claude";
  }

  private async resolveProviderAvailableModeIds(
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

  private async applyAgentModeCandidates(
    ref: { setMode?: (modeId: string) => Promise<unknown> },
    candidates: readonly string[],
  ): Promise<string | null> {
    if (typeof ref.setMode !== "function" || candidates.length === 0) {
      return null;
    }
    for (const candidate of candidates) {
      try {
        await ref.setMode(candidate);
        return candidate;
      } catch (err) {
        if (!isUnsupportedModeError(err)) {
          throw err;
        }
      }
    }
    return null;
  }

  private async resolveThreadAvailableModeIds(params: {
    paseo: PaseoApi | null | undefined;
    snap: {
      provider?: unknown;
      availableModes?: unknown;
      runtimeInfo?: { provider?: unknown };
    } | null;
    getLiveState: () => Promise<LiveAgentState | null>;
    getFallbackModes: () => Promise<readonly string[] | null>;
  }): Promise<readonly string[] | null> {
    const snapModes = extractProviderModeIds(params.snap);
    if (snapModes) {
      return snapModes;
    }
    const liveState = await params.getLiveState();
    if (liveState?.availableModeIds) {
      return liveState.availableModeIds;
    }
    const threadProvider =
      liveState?.provider ??
      pickNonEmptyString(params.snap?.provider, params.snap?.runtimeInfo?.provider);
    if (threadProvider) {
      const providerModes = await this.resolveProviderAvailableModeIds(
        threadProvider,
        params.paseo,
      );
      if (providerModes) {
        return providerModes;
      }
    }
    return params.getFallbackModes();
  }

  private async createManagedThreadAgent(params: {
    bot: BotDefinition;
    threadId: string;
    title: string;
    paseo: PaseoApi | null | undefined;
  }): Promise<string | null> {
    const { bot, threadId, title, paseo } = params;
    if (!paseo?.agents?.create) {
      return null;
    }
    const botDir = this.botStore.ensureBotDir(bot.id);
    const providerSpec = await this.resolveProviderSpec(bot, paseo);
    const availableModeIds = await this.resolveProviderAvailableModeIds(providerSpec, paseo);
    const modeCandidates = resolveBotAgentModeCandidates(
      bot.guardrails.writePolicy,
      availableModeIds,
    );
    const baseRequest = {
      cwd: botDir,
      title,
      background: true,
      labels: {
        "team-collab.bot": bot.id,
        "team-collab.bot-scope": bot.scope,
      },
      metadata: {
        [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id,
        [TEAM_COLLAB_BOT_SCOPE_META_KEY]: bot.scope,
        [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: threadId,
      },
    };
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
    return handle?.id ?? null;
  }

  private async ensureThreadAgent(params: {
    bot: BotDefinition;
    requestedThreadId?: string;
    actorMemberId: string | null | undefined;
    paseo: PaseoApi | null | undefined;
  }): Promise<BotThreadSummary> {
    const { bot, requestedThreadId, actorMemberId, paseo } = params;
    const threads = this.memoryStore.listThreads(bot.id);
    if (requestedThreadId) {
      const matched = threads.find((t) => t.threadId === requestedThreadId);
      if (matched) {
        return matched;
      }
    }
    const primary = threads.find((t) => t.isPrimary) ?? threads[0];
    if (primary) {
      return primary;
    }

    const threadId = `thr_${crypto.randomBytes(6).toString("hex")}`;
    const title = bot.scope === "team" ? `${bot.name} · Team` : `${bot.name}`;
    const createdAgentId = await this.createManagedThreadAgent({
      bot,
      threadId,
      title,
      paseo,
    });
    if (!createdAgentId) {
      throw new Error("Paseo agents.create is unavailable on this host");
    }
    const now = new Date().toISOString();
    const record: BotThreadSummary = {
      threadId,
      botId: bot.id,
      agentId: createdAgentId,
      title,
      isPrimary: true,
      createdByMemberId: actorMemberId ?? bot.ownerMemberId,
      createdAt: now,
      lastActivityAt: now,
    };
    this.memoryStore.upsertThread(record);
    if (bot.primaryAgentId !== createdAgentId) {
      this.botStore.upsertBot({
        ...bot,
        primaryAgentId: createdAgentId,
        updatedAt: now,
      });
    }
    return record;
  }

  private markRecentAutomatedSend(agentId: string): void {
    const nowMs = Date.now();
    for (const [key, recordedAt] of this.recentAutomatedSendAtByAgent) {
      if (nowMs - recordedAt > AUTOMATED_SEND_MARKER_PRUNE_MS) {
        this.recentAutomatedSendAtByAgent.delete(key);
      }
    }
    this.recentAutomatedSendAtByAgent.set(agentId, nowMs);
  }

  consumeRecentAutomatedSend(agentId: string): boolean {
    const nowMs = Date.now();
    const recordedAt = this.recentAutomatedSendAtByAgent.get(agentId);
    this.recentAutomatedSendAtByAgent.delete(agentId);
    for (const [key, ts] of this.recentAutomatedSendAtByAgent) {
      if (nowMs - ts > AUTOMATED_SEND_MARKER_PRUNE_MS) {
        this.recentAutomatedSendAtByAgent.delete(key);
      }
    }
    return recordedAt !== undefined && nowMs - recordedAt <= AUTOMATED_SEND_MARKER_TTL_MS;
  }

  private evaluateThreadsAndRuntimeStatus(
    bot: BotDefinition,
    actorMemberId: string | null | undefined,
    rawThreads: readonly BotThreadSummary[],
    liveStates?: Map<string, LiveAgentState>,
  ): {
    status: BotRuntimeStatus;
    unreadCount: number;
    delegatedRunningCount: number;
    pendingEvolutionCount: number;
    needsInputCount: number;
    unreadThreadCount: number;
    threads: BotThreadSummary[];
  } {
    const readerKey = resolveBotReaderKey(bot, actorMemberId);
    const readMap = this.memoryStore.getThreadReadMap(bot.id, readerKey);
    const pendingEvolutionCount = this.memoryStore.countPendingEvolutionProposals(bot.id);

    let pendingPermissionTotal = 0;
    let delegatedRunningCount = 0;
    let unreadThreadCount = 0;
    let needsInputCount = 0;
    let hasPermission = false;
    let hasNeedsInput = false;
    let hasError = false;
    let hasRunning = false;
    let hasUnread = false;

    const enrichedThreads: BotThreadSummary[] = rawThreads.map((thread) => {
      const st = liveStates?.get(thread.agentId);
      const pendingPermissions = st?.pendingPermissions ?? 0;
      const waitingOnCount = Math.max(
        st?.waitingOn ?? 0,
        st?.localWaitingOn ?? 0,
        st?.backgroundWorkCount ?? 0,
      );
      const isLiveRunning = st?.status === "running" || waitingOnCount > 0;
      const isLiveError = Boolean(st?.error);
      const isCompletedUnread = isIsoAfter(
        thread.lastTurnCompletedAt ?? null,
        readMap.get(thread.threadId) ?? null,
      );
      const isAsksUser = Boolean(
        thread.lastTurnAsksUser || thread.lastTurnStopKind === "asks_user",
      );
      const isFailedStop =
        thread.lastTurnStopKind === "failed" || thread.lastTurnStopKind === "quota";
      const isAttentionPermission = Boolean(
        st?.requiresAttention && st.attentionReason === "permission",
      );
      const isAttentionNeedsInput = Boolean(
        st?.requiresAttention &&
        (st.attentionReason === "question" ||
          st.attentionReason === "asks_user" ||
          st.attentionReason === "input"),
      );

      let liveStatus: BotRuntimeStatus = "idle";
      if (pendingPermissions > 0 || isAttentionPermission) {
        liveStatus = "waiting_permission";
      } else if (isLiveRunning) {
        liveStatus = "running";
      } else if ((isCompletedUnread && isAsksUser) || isAttentionNeedsInput) {
        liveStatus = "needs_input";
      } else if (isLiveError || (isCompletedUnread && isFailedStop)) {
        liveStatus = "error";
      } else if (isCompletedUnread) {
        liveStatus = "unread";
      }

      if (pendingPermissions > 0) {
        pendingPermissionTotal += pendingPermissions;
      } else if (isAttentionPermission) {
        pendingPermissionTotal += 1;
      }
      delegatedRunningCount += waitingOnCount;
      if (isCompletedUnread) {
        unreadThreadCount += 1;
      }
      if (liveStatus === "needs_input") {
        needsInputCount += 1;
      }

      if (liveStatus === "waiting_permission") {
        hasPermission = true;
      } else if (liveStatus === "needs_input") {
        hasNeedsInput = true;
      } else if (liveStatus === "error") {
        hasError = true;
      } else if (liveStatus === "running") {
        hasRunning = true;
      } else if (liveStatus === "unread") {
        hasUnread = true;
      }

      return {
        ...thread,
        liveStatus,
        unread: isCompletedUnread,
        pendingPermissions,
        waitingOnCount,
        ...(st?.provider ? { liveProvider: st.provider } : {}),
        ...(st?.model ? { liveModel: st.model } : {}),
        ...(st?.thinkingOptionId ? { liveThinkingOptionId: st.thinkingOptionId } : {}),
        ...(st?.currentModeId ? { liveModeId: st.currentModeId } : {}),
        ...(st?.availableModeIds ? { liveAvailableModeIds: [...st.availableModeIds] } : {}),
      };
    });

    let status: BotRuntimeStatus = "idle";
    if (hasPermission) {
      status = "waiting_permission";
    } else if (hasNeedsInput) {
      status = "needs_input";
    } else if (hasError) {
      status = "error";
    } else if (hasRunning) {
      status = "running";
    } else if (hasUnread || pendingEvolutionCount > 0) {
      status = "unread";
    } else if (bot.guardrails.pausedByGuardrail) {
      status = "paused";
    }

    const unreadCount = pendingPermissionTotal + unreadThreadCount + pendingEvolutionCount;
    return {
      status,
      unreadCount,
      delegatedRunningCount,
      pendingEvolutionCount,
      needsInputCount,
      unreadThreadCount,
      threads: enrichedThreads,
    };
  }

  private async buildSummary(
    bot: BotDefinition,
    actorMemberId: string | null | undefined,
    paseo: PaseoApi | null | undefined,
    agentStates?: Map<string, LiveAgentState>,
  ): Promise<BotRuntimeSummary> {
    const rawThreads = this.memoryStore.listThreads(bot.id);
    const avatarDataUri =
      bot.avatar.kind === "image" ? this.botStore.readAvatarDataUri(bot.id) : null;

    let liveStates = agentStates;
    if (!liveStates && paseo?.agents?.list && rawThreads.length > 0) {
      liveStates = await this.fetchLiveAgentStatusMap(paseo);
    }

    const evaluated = this.evaluateThreadsAndRuntimeStatus(
      bot,
      actorMemberId,
      rawThreads,
      liveStates,
    );

    return {
      bot,
      hostId: this.getHostId(),
      avatarDataUri,
      status: evaluated.status,
      unreadCount: evaluated.unreadCount,
      activeThreadCount: evaluated.threads.length,
      delegatedRunningCount: evaluated.delegatedRunningCount,
      pendingEvolutionCount: evaluated.pendingEvolutionCount,
      needsInputCount: evaluated.needsInputCount,
      unreadThreadCount: evaluated.unreadThreadCount,
      threads: evaluated.threads,
      canEdit: canMemberEditBot(bot, actorMemberId),
    };
  }

  private async fetchLiveAgentStatusMap(
    paseo: PaseoApi | null | undefined,
  ): Promise<Map<string, LiveAgentState>> {
    const map = new Map<string, LiveAgentState>();
    if (!paseo?.agents?.list) {
      return map;
    }
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const res = await paseo.agents.list(
          cursor
            ? ({ includeBackground: true, page: { limit: 200, cursor } } as never)
            : ({ includeBackground: true, page: { limit: 200 } } as never),
        );
        const entries = (res as { entries?: unknown[] })?.entries ?? [];
        for (const raw of entries) {
          if (!raw || typeof raw !== "object") continue;
          const unwrapped = (raw as { agent?: unknown }).agent;
          const candidate = unwrapped && typeof unwrapped === "object" ? unwrapped : raw;
          const ag = candidate as {
            id?: unknown;
            status?: unknown;
            pendingPermissions?: unknown;
            lastError?: unknown;
            archivedAt?: unknown;
            waitingOn?: unknown;
            localWaitingOn?: unknown;
            backgroundWork?: unknown;
            requiresAttention?: unknown;
            attentionReason?: unknown;
            provider?: unknown;
            model?: unknown;
            thinkingOptionId?: unknown;
            effectiveThinkingOptionId?: unknown;
            currentModeId?: unknown;
            availableModes?: unknown;
            runtimeInfo?: unknown;
          };
          if (typeof ag.id !== "string") continue;
          const pendingCount = Array.isArray(ag.pendingPermissions)
            ? ag.pendingPermissions.length
            : 0;
          const archivedAt =
            typeof ag.archivedAt === "string" && ag.archivedAt.trim().length > 0
              ? ag.archivedAt.trim()
              : null;
          const backgroundWorkCount =
            ag.backgroundWork && typeof ag.backgroundWork === "object"
              ? toNonNegCount((ag.backgroundWork as { count?: unknown }).count)
              : 0;
          const runtimeInfo =
            ag.runtimeInfo && typeof ag.runtimeInfo === "object"
              ? (ag.runtimeInfo as {
                  provider?: unknown;
                  model?: unknown;
                  thinkingOptionId?: unknown;
                  effectiveThinkingOptionId?: unknown;
                  modeId?: unknown;
                })
              : null;
          const liveProvider = pickNonEmptyString(ag.provider, runtimeInfo?.provider);
          const liveModel = pickNonEmptyString(ag.model, runtimeInfo?.model);
          const liveThinkingOptionId = pickNonEmptyString(
            ag.thinkingOptionId,
            ag.effectiveThinkingOptionId,
            runtimeInfo?.thinkingOptionId,
            runtimeInfo?.effectiveThinkingOptionId,
          );
          const currentModeId = pickNonEmptyString(ag.currentModeId, runtimeInfo?.modeId);
          const availableModeIds = extractProviderModeIds(ag);
          map.set(ag.id, {
            status: typeof ag.status === "string" ? ag.status : undefined,
            pendingPermissions: pendingCount,
            error: Boolean(ag.lastError) || ag.status === "error",
            archivedAt,
            waitingOn: toNonNegCount(ag.waitingOn),
            localWaitingOn: toNonNegCount(ag.localWaitingOn),
            backgroundWorkCount,
            requiresAttention: ag.requiresAttention === true,
            attentionReason:
              typeof ag.attentionReason === "string"
                ? ag.attentionReason.trim().toLowerCase()
                : null,
            provider: liveProvider,
            model: liveModel,
            thinkingOptionId: liveThinkingOptionId,
            currentModeId,
            availableModeIds,
          });
        }
        const pageInfo = (
          res as { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } }
        )?.pageInfo;
        if (!pageInfo?.hasNextPage || !pageInfo.endCursor) {
          break;
        }
        cursor = pageInfo.endCursor;
      }
    } catch {
      // Ignore agent list failure when daemon is starting up
    }
    return map;
  }

  async listBots(
    actorMemberId: string | null | undefined,
    paseo: PaseoApi | null | undefined,
  ): Promise<{ hostId: string; bots: BotRuntimeSummary[] }> {
    const allBots = this.botStore.listBots();
    const visible = allBots.filter((bot) =>
      canMemberViewBot(bot, actorMemberId, this.getMemberTeams(actorMemberId)),
    );
    const liveMap = visible.length > 0 ? await this.fetchLiveAgentStatusMap(paseo) : new Map();
    const summaries = await Promise.all(
      visible.map((bot) => this.buildSummary(bot, actorMemberId, paseo, liveMap)),
    );
    return {
      hostId: this.getHostId(),
      bots: summaries,
    };
  }

  async getBot(
    botId: string,
    actorMemberId: string | null | undefined,
    paseo: PaseoApi | null | undefined,
  ): Promise<{ found: boolean; summary: BotRuntimeSummary | null }> {
    const bot = this.botStore.getBot(botId);
    if (!bot) {
      return { found: false, summary: null };
    }
    this.assertCanView(bot, actorMemberId);
    return {
      found: true,
      summary: await this.buildSummary(bot, actorMemberId, paseo),
    };
  }

  async createBot(
    input: TeamCollabBotsCreateInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<{ ok: boolean; summary: BotRuntimeSummary }> {
    const requestedId = input.id?.trim();
    const botId = requestedId || slugifyBotId(input.name, input.templateId);
    if (this.botStore.getBot(botId)) {
      throw new Error(`Bot '${botId}' already exists`);
    }

    this.assertValidSchedules(input.schedules);

    const template = getBotStarterTemplate(input.templateId);
    const now = new Date().toISOString();
    const avatar: BotAvatar = input.avatar ?? buildStarterAvatar(input.templateId);
    const resolvedDescription = input.description ?? template?.summaryZh;
    const normalizedSpec = splitBotProviderSpec(input.provider, input.model);

    this.saveBotSecretsMap(input.inlineSecretValues, `bot:${botId}:`);

    const bot: BotDefinition = {
      id: botId,
      name: input.name,
      ...(input.shortName ? { shortName: input.shortName } : {}),
      ...(resolvedDescription ? { description: resolvedDescription } : {}),
      templateId: input.templateId,
      avatar,
      scope: input.scope,
      ownerMemberId: input.actorMemberId,
      teamSlug: input.scope === "team" ? (input.teamSlug ?? null) : null,
      maintainerMemberIds: input.maintainerMemberIds ?? [],
      primaryAgentId: null,
      ...(normalizedSpec.provider ? { provider: normalizedSpec.provider } : {}),
      ...(normalizedSpec.provider && normalizedSpec.model ? { model: normalizedSpec.model } : {}),
      ...(normalizedSpec.provider && input.thinkingOptionId?.trim()
        ? { thinkingOptionId: input.thinkingOptionId.trim() }
        : {}),
      memoryPolicy: input.memoryPolicy ?? { ...DEFAULT_BOT_MEMORY_POLICY },
      mcpBindings: input.mcpBindings ?? [],
      enabledHostSkillIds: input.enabledHostSkillIds ?? [],
      enabledBuiltinToolGroups:
        input.enabledBuiltinToolGroups ??
        (template ? [...template.recommendedToolGroups] : ["orchestration"]),
      webhooks: input.webhooks ?? [],
      schedules: input.schedules ?? [],
      eventSubscriptions: input.eventSubscriptions ?? [],
      guardrails: input.guardrails ?? { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
      ...(input.autoAttachToAgents ? { autoAttachToAgents: input.autoAttachToAgents } : {}),
      ...(input.defaultAttachmentRole
        ? { defaultAttachmentRole: input.defaultAttachmentRole }
        : {}),
      planGateEnabled: input.planGateEnabled ?? true,
      createdAt: now,
      updatedAt: now,
    };

    const initialSoul =
      input.soulMarkdown ??
      template?.defaultSoulMarkdown ??
      `# Soul: ${bot.name}\n\nYou are ${bot.name}, a specialized Team Collab bot.`;
    const initialCoreMemory = input.coreMemoryMarkdown ?? "";

    this.botStore.ensureBotDir(bot.id, initialSoul, initialCoreMemory);
    if (initialCoreMemory.trim().length > 0) {
      this.memoryStore.indexMemoryDoc(bot.id, "MEMORY.md", initialCoreMemory, now);
    }

    if (input.avatarDataUri) {
      this.botStore.saveAvatarDataUri(bot.id, input.avatarDataUri);
      bot.avatar = {
        kind: "image",
        hasImage: true,
        updatedAt: now,
        color: avatar.color,
      };
    }

    this.botStore.upsertBot(bot);

    // Best-effort eager primary agent creation; falls back to lazy creation on first send.
    try {
      const threadId = `thr_${crypto.randomBytes(6).toString("hex")}`;
      const title = bot.scope === "team" ? `${bot.name} · Team` : bot.name;
      const agentId = await this.createManagedThreadAgent({
        bot,
        threadId,
        title,
        paseo,
      });
      if (agentId) {
        const updatedBot: BotDefinition = {
          ...bot,
          primaryAgentId: agentId,
          updatedAt: new Date().toISOString(),
        };
        this.botStore.upsertBot(updatedBot);
        this.memoryStore.upsertThread({
          threadId,
          botId: bot.id,
          agentId,
          title,
          isPrimary: true,
          createdByMemberId: input.actorMemberId,
          createdAt: now,
          lastActivityAt: now,
        });
        return {
          ok: true,
          summary: await this.buildSummary(updatedBot, input.actorMemberId, paseo),
        };
      }
    } catch {
      // Leave primaryAgentId null when provider isn't configured yet
    }

    return {
      ok: true,
      summary: await this.buildSummary(bot, input.actorMemberId, paseo),
    };
  }

  async updateBot(
    input: TeamCollabBotsUpdateInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<{ ok: boolean; summary: BotRuntimeSummary }> {
    const existing = this.botStore.getBot(input.botId);
    if (!existing) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(existing, input.actorMemberId);
    this.assertValidSchedules(input.schedules);

    this.saveBotSecretsMap(input.inlineSecretValues, `bot:${existing.id}:`);

    if (input.avatar && input.avatar.kind !== "image" && existing.avatar.kind === "image") {
      this.botStore.saveAvatarDataUri(existing.id, null);
    }

    const nextScope = input.scope ?? existing.scope;
    const candidateTeamSlug = input.teamSlug !== undefined ? input.teamSlug : existing.teamSlug;
    const nextTeamSlug = nextScope === "team" ? candidateTeamSlug : null;

    let nextProvider = existing.provider;
    let nextModel = existing.model;
    if (input.provider === null) {
      nextProvider = undefined;
      nextModel = undefined;
    } else if (typeof input.provider === "string") {
      const split = splitBotProviderSpec(
        input.provider,
        typeof input.model === "string" ? input.model : undefined,
      );
      nextProvider = split.provider;
      if (split.model) {
        nextModel = split.model;
      } else if (
        input.model === null ||
        (split.provider !== existing.provider && input.model === undefined)
      ) {
        nextModel = undefined;
      }
    } else if (input.model === null) {
      nextModel = undefined;
    } else if (typeof input.model === "string") {
      nextModel = input.model.trim() || undefined;
    }

    if (!nextProvider) {
      nextModel = undefined;
    }
    const providerChanged = nextProvider !== existing.provider;
    const modelChanged = nextModel !== existing.model;
    let nextThinkingOptionId: string | undefined;
    if (!nextProvider) {
      nextThinkingOptionId = undefined;
    } else if (input.thinkingOptionId === null) {
      nextThinkingOptionId = undefined;
    } else if (typeof input.thinkingOptionId === "string") {
      nextThinkingOptionId = input.thinkingOptionId.trim() || undefined;
    } else {
      nextThinkingOptionId =
        providerChanged || modelChanged ? undefined : existing.thinkingOptionId;
    }

    const nextBot: BotDefinition = {
      ...existing,
      name: input.name ?? existing.name,
      ...(input.shortName === null ? {} : { shortName: input.shortName ?? existing.shortName }),
      ...(input.description === null
        ? {}
        : { description: input.description ?? existing.description }),
      avatar: input.avatar ?? existing.avatar,
      scope: nextScope,
      teamSlug: nextTeamSlug,
      maintainerMemberIds: input.maintainerMemberIds ?? existing.maintainerMemberIds,
      ...(nextProvider ? { provider: nextProvider } : {}),
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextThinkingOptionId ? { thinkingOptionId: nextThinkingOptionId } : {}),
      memoryPolicy: input.memoryPolicy ?? existing.memoryPolicy,
      mcpBindings: input.mcpBindings ?? existing.mcpBindings,
      enabledHostSkillIds: input.enabledHostSkillIds ?? existing.enabledHostSkillIds,
      enabledBuiltinToolGroups: input.enabledBuiltinToolGroups ?? existing.enabledBuiltinToolGroups,
      webhooks: input.webhooks ?? existing.webhooks,
      schedules: input.schedules ?? existing.schedules,
      eventSubscriptions: input.eventSubscriptions ?? existing.eventSubscriptions,
      guardrails: input.guardrails ?? existing.guardrails,
      ...(input.autoAttachToAgents !== undefined || existing.autoAttachToAgents !== undefined
        ? { autoAttachToAgents: input.autoAttachToAgents ?? existing.autoAttachToAgents }
        : {}),
      ...(input.defaultAttachmentRole !== undefined || existing.defaultAttachmentRole !== undefined
        ? { defaultAttachmentRole: input.defaultAttachmentRole ?? existing.defaultAttachmentRole }
        : {}),
      planGateEnabled: input.planGateEnabled ?? existing.planGateEnabled ?? true,
      updatedAt: new Date().toISOString(),
    };

    if (input.shortName === null) delete nextBot.shortName;
    if (input.description === null) delete nextBot.description;
    if (!nextProvider) delete nextBot.provider;
    if (!nextModel) delete nextBot.model;
    if (!nextThinkingOptionId) delete nextBot.thinkingOptionId;

    this.botStore.upsertBot(nextBot);
    if (nextBot.guardrails.writePolicy !== existing.guardrails.writePolicy && paseo?.agents?.ref) {
      const [liveStates, providerSpec] = await Promise.all([
        this.fetchLiveAgentStatusMap(paseo),
        this.resolveProviderSpec(nextBot, paseo),
      ]);
      let fallbackProviderModesPromise: Promise<readonly string[] | null> | null = null;
      const getFallbackProviderModes = () => {
        fallbackProviderModesPromise ??= this.resolveProviderAvailableModeIds(providerSpec, paseo);
        return fallbackProviderModesPromise;
      };
      const syncTasks: Promise<unknown>[] = [];
      for (const thread of this.memoryStore.listThreads(existing.id)) {
        const ref = paseo.agents.ref(thread.agentId) as {
          current?: () => {
            provider?: unknown;
            currentModeId?: unknown;
            availableModes?: unknown;
            runtimeInfo?: { provider?: unknown; modeId?: unknown };
          } | null;
          setMode?: (modeId: string) => Promise<unknown>;
        };
        if (typeof ref.setMode !== "function") {
          continue;
        }
        const st = liveStates?.get(thread.agentId) ?? null;
        const snap = typeof ref.current === "function" ? ref.current() : null;
        const currentModeId =
          st?.currentModeId ?? pickNonEmptyString(snap?.currentModeId, snap?.runtimeInfo?.modeId);
        const threadModeIds = await this.resolveThreadAvailableModeIds({
          paseo,
          snap,
          getLiveState: async () => st,
          getFallbackModes: getFallbackProviderModes,
        });
        const candidates = resolveBotAgentModeCandidates(
          nextBot.guardrails.writePolicy,
          threadModeIds,
        );
        if (
          shouldSyncBotThreadMode({
            nextPolicy: nextBot.guardrails.writePolicy,
            currentModeId,
            targetModeId: candidates[0] ?? null,
          })
        ) {
          syncTasks.push(this.applyAgentModeCandidates(ref, candidates).catch(() => {}));
        }
      }
      if (syncTasks.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(syncTasks),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2_000);
          }),
        ]).finally(() => {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        });
      }
    }
    return {
      ok: true,
      summary: await this.buildSummary(nextBot, input.actorMemberId, paseo),
    };
  }

  async deleteBot(
    input: TeamCollabBotsDeleteInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<{ ok: boolean; deleted: boolean; botId: string }> {
    const existing = this.botStore.getBot(input.botId);
    if (!existing) {
      return { ok: true, deleted: false, botId: input.botId };
    }
    this.assertCanEdit(existing, input.actorMemberId);
    this.beforeDeleteBotHook?.(existing.id, paseo);

    const threads = this.memoryStore.listThreads(existing.id, { includeArchived: true });
    if (paseo?.agents?.ref) {
      for (const thread of threads) {
        try {
          await paseo.agents.ref(thread.agentId).archive();
        } catch {
          // Best-effort cleanup of managed agents
        }
      }
    }

    const secretPrefix = `bot:${existing.id}:`;
    for (const secretKey of this.secretStore.listBotSecretKeys()) {
      if (secretKey.startsWith(secretPrefix)) {
        this.secretStore.deleteBotSecret(secretKey);
      }
    }
    this.memoryStore.deleteBotData(existing.id);
    this.botStore.deleteBotDir(existing.id);
    this.botStore.removeBotRecord(existing.id);
    return { ok: true, deleted: true, botId: existing.id };
  }

  handleManagedAgentArchived(agentId: string, archivedAt?: string): void {
    const archivedThread = this.memoryStore.markThreadArchivedByAgentId(agentId, archivedAt);
    if (!archivedThread) return;
    const bot = this.botStore.getBot(archivedThread.botId);
    if (bot && bot.primaryAgentId === agentId) {
      const remaining = this.memoryStore.listThreads(bot.id);
      const nextPrimary = remaining[0] ?? null;
      if (nextPrimary) {
        this.memoryStore.promotePrimaryThread(bot.id, nextPrimary.threadId);
      }
      this.botStore.upsertBot({
        ...bot,
        primaryAgentId: nextPrimary ? nextPrimary.agentId : null,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  async reconcileArchivedThreads(
    botId: string,
    paseo: PaseoApi | null | undefined,
  ): Promise<Map<string, LiveAgentState>> {
    if (!paseo) return new Map();
    const candidates = this.memoryStore
      .listThreads(botId, { includeArchived: true })
      .filter((thread) => thread.archivedReason !== "paseo_archived");
    if (candidates.length === 0) return new Map();

    const liveMap = await this.fetchLiveAgentStatusMap(paseo);
    for (const thread of candidates) {
      const listedState = liveMap.get(thread.agentId);
      if (listedState) {
        if (listedState.archivedAt) {
          this.handleManagedAgentArchived(thread.agentId, listedState.archivedAt);
        }
        continue;
      }
      if (!paseo.agents?.ref) continue;
      const refreshed = await paseo.agents
        .ref(thread.agentId)
        .refresh()
        .catch(() => null);
      const archivedAt = refreshed?.agent?.archivedAt ?? null;
      if (typeof archivedAt === "string" && archivedAt.trim().length > 0) {
        this.handleManagedAgentArchived(thread.agentId, archivedAt);
      }
    }
    return liveMap;
  }

  assertCanViewById(botId: string, actorMemberId?: string | null): void {
    const bot = this.botStore.getBot(botId);
    if (!bot) {
      throw new Error(`Bot '${botId}' not found`);
    }
    this.assertCanView(bot, actorMemberId);
  }

  readBrain(
    input: {
      botId: string;
      actorMemberId?: string | null;
    },
    liveStates?: Map<string, LiveAgentState>,
  ): TeamCollabBotsBrainReadOutput {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanView(bot, input.actorMemberId);

    this.botStore.ensureBotDir(bot.id);
    const soulMarkdown = this.botStore.readSoul(bot.id);
    const core = this.botStore.readCoreMemory(bot.id);
    const memoryDocs = this.botStore.listArchiveMemories(bot.id);
    const rawThreads = this.memoryStore.listThreads(bot.id);
    const evaluated = this.evaluateThreadsAndRuntimeStatus(
      bot,
      input.actorMemberId,
      rawThreads,
      liveStates,
    );
    const archivedThreads = this.memoryStore.listArchivedThreads(bot.id);
    const evolutionProposals = this.memoryStore.listEvolutionProposals(bot.id, { limit: 30 });
    const { summaries: skills } = resolveBotSkills(bot, this.botStore, this.hostSkillRoots);
    const scheduler = this.getScheduler?.() ?? null;
    const guardrailStatus = scheduler ? scheduler.getGuardrailStatus(bot) : undefined;
    const recentRuns = this.memoryStore.listTriggerRuns(bot.id, 25);

    return {
      bot,
      hostId: this.getHostId(),
      canEdit: canMemberEditBot(bot, input.actorMemberId),
      soulMarkdown,
      coreMemoryMarkdown: core.content,
      coreMemoryBytes: core.bytes,
      memoryDocs,
      mcpTemplates: this.botStore.listMcpTemplates(),
      configuredSecretKeys: this.secretStore.listBotSecretKeys(),
      threads: evaluated.threads,
      archivedThreads,
      evolutionProposals,
      skills,
      ...(guardrailStatus ? { guardrailStatus } : {}),
      recentRuns,
    };
  }

  async markRead(
    input: TeamCollabBotsMarkReadInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<TeamCollabBotsMarkReadOutput> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      return { ok: false, summary: null };
    }
    this.assertCanView(bot, input.actorMemberId);
    this.memoryStore.markThreadRead(
      bot.id,
      resolveBotReaderKey(bot, input.actorMemberId),
      input.threadId ?? null,
    );
    return {
      ok: true,
      summary: await this.buildSummary(bot, input.actorMemberId, paseo),
    };
  }

  resolveEvolutionProposal(
    input: TeamCollabBotsEvolutionResolveInput,
  ): TeamCollabBotsEvolutionResolveOutput {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);

    const existing = this.memoryStore.getEvolutionProposal(input.proposalId);
    if (!existing || existing.botId !== bot.id) {
      throw new Error(`Evolution proposal '${input.proposalId}' not found on bot '${bot.id}'`);
    }
    if (existing.status !== "pending") {
      throw new Error(`Evolution proposal '${input.proposalId}' is already ${existing.status}`);
    }

    const nowIso = new Date().toISOString();
    if (input.decision === "accept") {
      const finalMarkdown = input.editedMarkdown ?? existing.proposedMarkdown;
      if (existing.target === "soul") {
        this.botStore.writeSoul(bot.id, finalMarkdown);
      } else {
        if (!existing.skillId) {
          throw new Error(`Evolution proposal '${input.proposalId}' is missing skillId`);
        }
        this.botStore.writePrivateSkill(bot.id, existing.skillId, finalMarkdown);
      }
      const resolved = this.memoryStore.resolveEvolutionProposal({
        proposalId: existing.proposalId,
        status: "accepted",
        decidedByMemberId: input.actorMemberId,
        decisionNote: input.decisionNote ?? null,
        decidedAt: nowIso,
      })!;
      try {
        this.usageLedger?.recordAuditEvent({
          timestamp: nowIso,
          category: "policy_change",
          action: "bot.evolution.accept",
          riskLevel: "info",
          actorSource: "plugin_rpc",
          actorId: input.actorMemberId,
          summary: `Accepted ${existing.target} evolution proposal '${existing.title}' for bot '${bot.id}'`,
          detail: JSON.stringify({ proposalId: existing.proposalId, skillId: existing.skillId }),
        });
      } catch {
        // Ignore audit persistence failure
      }
      return {
        ok: true,
        proposal: resolved,
        proposals: this.memoryStore.listEvolutionProposals(bot.id, { limit: 30 }),
      };
    }

    const resolved = this.memoryStore.resolveEvolutionProposal({
      proposalId: existing.proposalId,
      status: "rejected",
      decidedByMemberId: input.actorMemberId,
      decisionNote: input.decisionNote ?? null,
      decidedAt: nowIso,
    })!;

    const antiPath = "memory/anti-preferences.md";
    const existingAnti = this.botStore.readArchiveMemory(bot.id, antiPath)?.content ?? "";
    const noteSuffix = input.decisionNote?.trim() ? ` — reason: ${input.decisionNote.trim()}` : "";
    const line = `- [${nowIso.slice(0, 10)}] Avoid ${existing.target} proposal "${existing.title}"${noteSuffix}`;
    const nextAnti =
      existingAnti.trim().length > 0
        ? `${existingAnti.trimEnd()}\n${line}\n`
        : `# Evolution Anti-Preferences\n\n${line}\n`;
    const saved = this.botStore.writeArchiveMemory(bot.id, antiPath, nextAnti);
    this.memoryStore.indexMemoryDoc(bot.id, saved.relPath, nextAnti, saved.updatedAt);

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: nowIso,
        category: "policy_change",
        action: "bot.evolution.reject",
        riskLevel: "info",
        actorSource: "plugin_rpc",
        actorId: input.actorMemberId,
        summary: `Rejected ${existing.target} evolution proposal '${existing.title}' for bot '${bot.id}'`,
        detail: input.decisionNote ?? null,
      });
    } catch {
      // Ignore audit persistence failure
    }
    return {
      ok: true,
      proposal: resolved,
      proposals: this.memoryStore.listEvolutionProposals(bot.id, { limit: 30 }),
    };
  }

  saveBrain(input: TeamCollabBotsBrainSaveInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);

    let updatedBot = bot;
    if (input.memoryPolicy) {
      updatedBot = {
        ...bot,
        memoryPolicy: input.memoryPolicy,
        updatedAt: new Date().toISOString(),
      };
      this.botStore.upsertBot(updatedBot);
    }

    if (input.soulMarkdown !== undefined) {
      this.botStore.writeSoul(bot.id, input.soulMarkdown);
    }
    if (input.coreMemoryMarkdown !== undefined) {
      const saved = this.botStore.writeCoreMemory(
        bot.id,
        input.coreMemoryMarkdown,
        updatedBot.memoryPolicy.coreMemoryMaxBytes,
      );
      this.memoryStore.indexMemoryDoc(
        bot.id,
        "MEMORY.md",
        input.coreMemoryMarkdown,
        saved.updatedAt,
      );
    }
    if (input.archiveRelPath && input.archiveContent !== undefined) {
      const saved = this.botStore.writeArchiveMemory(
        bot.id,
        input.archiveRelPath,
        input.archiveContent,
      );
      this.memoryStore.indexMemoryDoc(bot.id, saved.relPath, input.archiveContent, saved.updatedAt);
    }

    const coreAfter = this.botStore.readCoreMemory(bot.id);
    return {
      ok: true,
      bot: updatedBot,
      coreMemoryBytes: coreAfter.bytes,
      memoryDocs: this.botStore.listArchiveMemories(bot.id),
    };
  }

  searchMemory(input: TeamCollabBotsMemorySearchInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanView(bot, input.actorMemberId);
    return {
      hits: this.memoryStore.searchMemory(bot.id, input.query, input.limit),
    };
  }

  deleteMemory(input: TeamCollabBotsMemoryDeleteInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);
    if (input.relPath === "MEMORY.md") {
      const saved = this.botStore.writeCoreMemory(bot.id, "", bot.memoryPolicy.coreMemoryMaxBytes);
      this.memoryStore.indexMemoryDoc(bot.id, "MEMORY.md", "", saved.updatedAt);
      return {
        ok: true,
        deleted: true,
        memoryDocs: this.botStore.listArchiveMemories(bot.id),
      };
    }
    const deleted = this.botStore.deleteArchiveMemory(bot.id, input.relPath);
    if (deleted) {
      this.memoryStore.removeMemoryDoc(bot.id, input.relPath);
    }
    return {
      ok: true,
      deleted,
      memoryDocs: this.botStore.listArchiveMemories(bot.id),
    };
  }

  async uploadAvatar(input: TeamCollabBotsAvatarUploadInput, paseo: PaseoApi | null | undefined) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);

    const storedUri = this.botStore.saveAvatarDataUri(bot.id, input.dataUri);
    const now = new Date().toISOString();
    const nextAvatar: BotAvatar = storedUri
      ? {
          kind: "image",
          hasImage: true,
          updatedAt: now,
          color: bot.avatar.color,
        }
      : {
          kind: "preset",
          presetId:
            bot.templateId === "ops" || bot.templateId === "messenger"
              ? bot.templateId
              : "conductor",
          color: bot.avatar.color,
        };
    const nextBot: BotDefinition = {
      ...bot,
      avatar: nextAvatar,
      updatedAt: now,
    };
    this.botStore.upsertBot(nextBot);
    return {
      ok: true,
      avatarDataUri: storedUri,
      summary: await this.buildSummary(nextBot, input.actorMemberId, paseo),
    };
  }

  async listSummariesForIds(
    botIds: readonly string[],
    actorMemberId: string | null | undefined,
    paseo: PaseoApi | null | undefined,
  ): Promise<BotRuntimeSummary[]> {
    const memberTeams = this.getMemberTeams(actorMemberId);
    const resolvedBots: BotDefinition[] = [];
    const seen = new Set<string>();
    for (const rawId of botIds) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      const bot = this.botStore.getBot(id);
      if (!bot || !canMemberViewBot(bot, actorMemberId, memberTeams)) continue;
      seen.add(id);
      resolvedBots.push(bot);
    }
    if (resolvedBots.length === 0) {
      return [];
    }
    const liveMap = await this.fetchLiveAgentStatusMap(paseo);
    return Promise.all(
      resolvedBots.map((bot) => this.buildSummary(bot, actorMemberId, paseo, liveMap)),
    );
  }

  describeAttachedMcpNames(bot: BotDefinition): string[] {
    return this.resolveBotMcpServers(bot).attachedMcpServers.map((item) => item.name || item.id);
  }

  private async ensureIsolatedNamedThread(params: {
    bot: BotDefinition;
    deterministicId: string;
    title: string;
    randomPrefix: string;
    createdByMemberId: string;
    matchedThread?: BotThreadSummary;
    paseo: PaseoApi | null | undefined;
  }): Promise<BotThreadSummary> {
    if (params.matchedThread) {
      return params.matchedThread;
    }
    const existingRow = this.memoryStore.getThread(params.deterministicId);
    const threadId = existingRow
      ? `${params.randomPrefix}_${crypto.randomBytes(6).toString("hex")}`
      : params.deterministicId;
    const createdAgentId = await this.createManagedThreadAgent({
      bot: params.bot,
      threadId,
      title: params.title,
      paseo: params.paseo,
    });
    if (!createdAgentId) {
      return this.ensureThreadAgent({
        bot: params.bot,
        actorMemberId: params.createdByMemberId,
        paseo: params.paseo,
      });
    }
    const now = new Date().toISOString();
    const record: BotThreadSummary = {
      threadId,
      botId: params.bot.id,
      agentId: createdAgentId,
      title: params.title,
      isPrimary: false,
      createdByMemberId: params.createdByMemberId,
      createdAt: now,
      lastActivityAt: now,
    };
    this.memoryStore.upsertThread(record);
    return record;
  }

  async ensureDedicatedScheduleThread(
    bot: BotDefinition,
    schedule: BotSchedule,
    paseo: PaseoApi | null | undefined,
  ): Promise<BotThreadSummary> {
    const dedicatedTitle = `Auto · ${schedule.name}`.slice(0, 120);
    const deterministicId = `thr_sched_${crypto
      .createHash("sha256")
      .update(`${bot.id}:${schedule.id}`)
      .digest("hex")
      .slice(0, 12)}`;
    const activeThreads = this.memoryStore.listThreads(bot.id);
    const matchedThread = activeThreads.find(
      (t) => t.threadId === deterministicId || t.title === dedicatedTitle,
    );
    return this.ensureIsolatedNamedThread({
      bot,
      deterministicId,
      title: dedicatedTitle,
      randomPrefix: "thr_sched",
      createdByMemberId: bot.ownerMemberId,
      matchedThread,
      paseo,
    });
  }

  async ensureDelegationThread(params: {
    bot: BotDefinition;
    callerAgentId: string;
    callerTitle?: string | null;
    actorMemberId?: string | null;
    paseo: PaseoApi | null | undefined;
  }): Promise<BotThreadSummary> {
    const { bot, callerAgentId, callerTitle, actorMemberId, paseo } = params;
    const label = callerTitle?.trim() || callerAgentId.slice(0, 8);
    const delegationTitle = `Delegate · ${label}`.slice(0, 120);
    const deterministicId = `thr_del_${crypto
      .createHash("sha256")
      .update(`${bot.id}:${callerAgentId}`)
      .digest("hex")
      .slice(0, 12)}`;
    const activeThreads = this.memoryStore.listThreads(bot.id);
    const matchedThread = activeThreads.find(
      (t) => t.threadId === deterministicId || t.title === delegationTitle,
    );
    return this.ensureIsolatedNamedThread({
      bot,
      deterministicId,
      title: delegationTitle,
      randomPrefix: "thr_del",
      createdByMemberId: actorMemberId?.trim() || bot.ownerMemberId,
      matchedThread,
      paseo,
    });
  }

  async createThread(
    input: TeamCollabBotsThreadCreateInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<{ ok: boolean; thread: BotThreadSummary }> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanView(bot, input.actorMemberId);

    const activeThreads = this.memoryStore.listThreads(bot.id);
    const allThreads = this.memoryStore.listThreads(bot.id, { includeArchived: true });
    const threadId = `thr_${crypto.randomBytes(6).toString("hex")}`;
    const baseTitle = input.title?.trim() || `${bot.name} · #${allThreads.length + 1}`;
    const activeTitleKeys = new Set(activeThreads.map((t) => t.title.trim().toLowerCase()));
    let title = baseTitle.slice(0, 120);
    if (activeTitleKeys.has(title.toLowerCase())) {
      let suffix = 2;
      const formatTagged = (n: number): string => {
        const tag = ` #${n}`;
        return `${baseTitle.slice(0, 120 - tag.length)}${tag}`;
      };
      while (activeTitleKeys.has(formatTagged(suffix).toLowerCase())) {
        suffix += 1;
      }
      title = formatTagged(suffix);
    }

    const agentId = await this.createManagedThreadAgent({
      bot,
      threadId,
      title,
      paseo,
    });
    if (!agentId) {
      throw new Error("Paseo agents.create is unavailable on this host");
    }

    const now = new Date().toISOString();
    const rolloverTarget = input.rolloverFromThreadId
      ? this.memoryStore.getThread(input.rolloverFromThreadId)
      : null;
    let archivedSourcePrimary = false;
    if (rolloverTarget && rolloverTarget.botId === bot.id && !rolloverTarget.archivedAt) {
      archivedSourcePrimary =
        rolloverTarget.isPrimary || bot.primaryAgentId === rolloverTarget.agentId;
      this.memoryStore.setThreadArchived(rolloverTarget.threadId, true, "user", now);
    }

    const remainingActive = this.memoryStore.listThreads(bot.id);
    const isPrimary = remainingActive.length === 0 || archivedSourcePrimary;
    const thread: BotThreadSummary = {
      threadId,
      botId: bot.id,
      agentId,
      title,
      isPrimary,
      createdByMemberId: input.actorMemberId,
      createdAt: now,
      lastActivityAt: now,
    };
    this.memoryStore.upsertThread(thread);
    if (isPrimary) {
      this.memoryStore.promotePrimaryThread(bot.id, threadId);
      const latestBot = this.botStore.getBot(bot.id) ?? bot;
      this.botStore.upsertBot({
        ...latestBot,
        primaryAgentId: agentId,
        updatedAt: now,
      });
    }
    return { ok: true, thread };
  }

  async updateThread(
    input: TeamCollabBotsThreadUpdateInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<TeamCollabBotsThreadUpdateOutput> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanView(bot, input.actorMemberId);

    let thread = this.memoryStore.getThread(input.threadId);
    if (!thread || thread.botId !== bot.id) {
      throw new Error(`Thread '${input.threadId}' not found on bot '${bot.id}'`);
    }

    if (input.syncWritePolicyMode === true) {
      this.assertCanEdit(bot, input.actorMemberId);
    }

    if (input.title !== undefined) {
      thread = this.memoryStore.renameThread(thread.threadId, input.title) ?? thread;
      if (paseo?.agents?.ref) {
        const ref = paseo.agents.ref(thread.agentId) as {
          setTitle?: (title: string) => Promise<unknown>;
        };
        if (typeof ref?.setTitle === "function") {
          await ref.setTitle(input.title.trim()).catch(() => {});
        }
      }
    }

    if (input.archived === true && !thread.archivedAt) {
      thread = this.memoryStore.setThreadArchived(thread.threadId, true, "user") ?? thread;
      const latestBot = this.botStore.getBot(bot.id) ?? bot;
      if (latestBot.primaryAgentId === thread.agentId) {
        const remaining = this.memoryStore.listThreads(bot.id);
        const nextPrimary = remaining[0] ?? null;
        if (nextPrimary) {
          this.memoryStore.promotePrimaryThread(bot.id, nextPrimary.threadId);
        }
        this.botStore.upsertBot({
          ...latestBot,
          primaryAgentId: nextPrimary ? nextPrimary.agentId : null,
          updatedAt: new Date().toISOString(),
        });
      }
    } else if (input.archived === false && thread.archivedAt) {
      if (thread.archivedReason === "paseo_archived") {
        throw new Error(
          "Cannot restore a thread whose underlying Paseo agent was archived; open a new thread instead.",
        );
      }
      thread = this.memoryStore.setThreadArchived(thread.threadId, false, "user") ?? thread;
      const latestBot = this.botStore.getBot(bot.id) ?? bot;
      if (!latestBot.primaryAgentId) {
        this.memoryStore.promotePrimaryThread(bot.id, thread.threadId);
        this.botStore.upsertBot({
          ...latestBot,
          primaryAgentId: thread.agentId,
          updatedAt: new Date().toISOString(),
        });
        thread = this.memoryStore.getThread(thread.threadId) ?? thread;
      }
    }

    let syncedModeId: string | null = null;
    if (input.syncWritePolicyMode === true) {
      if (!paseo?.agents?.ref) {
        throw new Error("Paseo agents API is unavailable on this host");
      }
      const ref = paseo.agents.ref(thread.agentId) as {
        current?: () => {
          provider?: unknown;
          availableModes?: unknown;
          runtimeInfo?: { provider?: unknown };
        } | null;
        setMode?: (modeId: string) => Promise<unknown>;
      };
      if (typeof ref.setMode !== "function") {
        throw new Error(
          "Live permission mode switching is unavailable on this host; open a new thread to apply the bot write policy.",
        );
      }
      const snap = typeof ref.current === "function" ? ref.current() : null;
      const threadModeIds = await this.resolveThreadAvailableModeIds({
        paseo,
        snap,
        getLiveState: async () =>
          (await this.fetchLiveAgentStatusMap(paseo))?.get(thread.agentId) ?? null,
        getFallbackModes: async () => {
          const providerSpec = await this.resolveProviderSpec(bot, paseo);
          return this.resolveProviderAvailableModeIds(providerSpec, paseo);
        },
      });
      const candidates = resolveBotAgentModeCandidates(bot.guardrails.writePolicy, threadModeIds);
      if (candidates.length === 0) {
        throw new Error(
          "No compatible permission mode is supported by this thread's provider; open a new thread instead.",
        );
      }
      syncedModeId = await this.applyAgentModeCandidates(ref, candidates);
      if (!syncedModeId) {
        throw new Error(
          "Provider rejected all compatible permission modes for live switching; open a new thread instead.",
        );
      }
    }

    const enrichedThread = syncedModeId ? { ...thread, liveModeId: syncedModeId } : thread;
    const activeThreads = this.memoryStore
      .listThreads(bot.id)
      .map((item) =>
        syncedModeId && item.threadId === enrichedThread.threadId
          ? { ...item, liveModeId: syncedModeId }
          : item,
      );

    return {
      ok: true,
      thread: enrichedThread,
      activeThreads,
      archivedThreads: this.memoryStore.listArchivedThreads(bot.id),
    };
  }

  async sendMessage(
    input: TeamCollabBotsSendInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<{ ok: boolean; threadId: string; agentId: string }> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanView(bot, input.actorMemberId);
    if (!paseo?.agents?.ref) {
      throw new Error("Paseo agents API is unavailable on this host");
    }

    const thread = await this.ensureThreadAgent({
      bot,
      requestedThreadId: input.threadId,
      actorMemberId: input.actorMemberId,
      paseo,
    });

    const formatted = formatBotTeamAttributedMessage(input.actorMemberId, input.text, bot.scope);
    const agentRef = paseo.agents.ref(thread.agentId);
    try {
      await agentRef.send(formatted, { activeTurnBehavior: "queue" } as never);
    } catch (err) {
      if (isUnsupportedActiveTurnBehaviorError(err)) {
        await agentRef.send(formatted);
      } else {
        throw err;
      }
    }

    const now = new Date().toISOString();
    this.memoryStore.clearThreadTurnStop(thread.threadId, now);
    this.memoryStore.markThreadRead(
      bot.id,
      resolveBotReaderKey(bot, input.actorMemberId),
      thread.threadId,
      now,
    );
    return {
      ok: true,
      threadId: thread.threadId,
      agentId: thread.agentId,
    };
  }

  private async sendMarkedTextWithQueueFallback(
    agentId: string,
    text: string,
    paseo: PaseoApi,
  ): Promise<void> {
    if (!paseo.agents?.ref) {
      throw new Error("Paseo agents API is unavailable on this host");
    }
    const agentRef = paseo.agents.ref(agentId);
    this.markRecentAutomatedSend(agentId);
    try {
      await agentRef.send(text, { activeTurnBehavior: "queue" } as never);
    } catch (err) {
      if (isUnsupportedActiveTurnBehaviorError(err)) {
        try {
          await agentRef.send(text);
        } catch (fallbackErr) {
          this.recentAutomatedSendAtByAgent.delete(agentId);
          throw fallbackErr;
        }
      } else {
        this.recentAutomatedSendAtByAgent.delete(agentId);
        throw err;
      }
    }
  }

  async sendAutomatedMessage(
    botId: string,
    text: string,
    paseo: PaseoApi | null | undefined,
    options?: { schedule?: BotSchedule; threadId?: string | null },
  ): Promise<{ ok: boolean; threadId: string; agentId: string }> {
    const bot = this.botStore.getBot(botId);
    if (!bot) {
      throw new Error(`Bot '${botId}' not found`);
    }
    if (!paseo?.agents?.ref) {
      throw new Error("Paseo agents API is unavailable on this host");
    }

    const useDedicated =
      options?.schedule !== undefined &&
      (options.schedule.threadMode ?? "dedicated") === "dedicated";
    const requestedThreadId =
      options?.threadId &&
      this.memoryStore.listThreads(bot.id).some((thr) => thr.threadId === options.threadId)
        ? options.threadId
        : undefined;
    const thread = useDedicated
      ? await this.ensureDedicatedScheduleThread(bot, options.schedule!, paseo)
      : await this.ensureThreadAgent({
          bot,
          ...(requestedThreadId ? { requestedThreadId } : {}),
          actorMemberId: bot.ownerMemberId,
          paseo,
        });
    await this.sendMarkedTextWithQueueFallback(thread.agentId, text, paseo);

    const now = new Date().toISOString();
    this.memoryStore.clearThreadTurnStop(thread.threadId, now);
    return {
      ok: true,
      threadId: thread.threadId,
      agentId: thread.agentId,
    };
  }

  async handleDispatchedAgentTurnAfter(params: {
    agentId: string;
    workspaceId?: string | null;
    outcomeKind: string;
    stopKind: string;
    asksUser: boolean;
    resultSummary?: string | null;
    errorMessage?: string | null;
    prUrl?: string | null;
    changedFiles?: readonly string[];
    paseo: PaseoApi | null | undefined;
    nowMs?: number;
  }): Promise<void> {
    const active = this.memoryStore.listActiveDispatchesByTargetAgentId(params.agentId);
    if (active.length === 0) {
      return;
    }
    if (params.asksUser || params.stopKind === "asks_user") {
      return;
    }

    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let nextStatus: "completed" | "aborted" | "failed" = "failed";
    if (params.outcomeKind === "completed") {
      nextStatus = "completed";
    } else if (params.outcomeKind === "canceled") {
      nextStatus = "aborted";
    }
    const rawSummary = params.resultSummary?.trim() || params.errorMessage?.trim() || null;

    for (const dispatch of active) {
      this.memoryStore.updateBotDispatchStatus(dispatch.dispatchId, {
        status: nextStatus,
        resultSummary: rawSummary,
        completedAt: nowIso,
        updatedAt: nowIso,
      });
      if (!dispatch.notifyOnComplete || !params.paseo?.agents?.ref) {
        continue;
      }
      const bot = this.botStore.getBot(dispatch.sourceBotId);
      if (!bot) {
        continue;
      }
      const triggerId = `dispatch:${dispatch.dispatchId}`;
      const scheduler = this.getScheduler?.();
      if (scheduler) {
        const blocked = scheduler.checkAutoRunGuardrailsForSource(bot, "event", triggerId, nowMs);
        if (blocked) {
          continue;
        }
      } else if (bot.guardrails.pausedByGuardrail) {
        continue;
      }
      if (!this.memoryStore.claimBotDispatchDelivery(dispatch.dispatchId, nowIso)) {
        continue;
      }
      const filesList = (params.changedFiles ?? []).slice(0, 8);
      const workspaceId = params.workspaceId ?? dispatch.workspaceId;
      const lines = [
        "[Dispatched Agent Result]",
        `Dispatch ID: ${dispatch.dispatchId}`,
        `Agent ID: ${dispatch.targetAgentId}`,
        ...(workspaceId ? [`Workspace ID: ${workspaceId}`] : []),
        `Status: ${nextStatus}`,
        ...(params.prUrl ? [`PR: ${params.prUrl}`] : []),
        ...(filesList.length > 0 ? [`Changed Files: ${filesList.join(", ")}`] : []),
        `Summary:\n${(rawSummary ?? "(no summary)").slice(0, 1200)}`,
      ];
      try {
        await this.sendAutomatedMessage(bot.id, lines.join("\n"), params.paseo, {
          threadId: dispatch.sourceThreadId,
        });
        this.memoryStore.recordTriggerRun({
          runId: `run_${crypto.randomBytes(6).toString("hex")}`,
          botId: bot.id,
          source: "event",
          triggerId,
          status: "queued",
          summary: `Dispatch callback for agent ${dispatch.targetAgentId} (${nextStatus})`.slice(
            0,
            240,
          ),
          createdAt: nowIso,
        });
      } catch (err) {
        this.memoryStore.recordTriggerRun({
          runId: `run_${crypto.randomBytes(6).toString("hex")}`,
          botId: bot.id,
          source: "event",
          triggerId,
          status: "failed",
          summary: (err instanceof Error ? err.message : String(err)).slice(0, 240),
          createdAt: nowIso,
        });
      }
    }
  }

  async handleDispatchedAgentClosedOrArchived(
    agentId: string,
    paseo: PaseoApi | null | undefined,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const active = this.memoryStore.listActiveDispatchesByTargetAgentId(agentId);
    if (active.length === 0) {
      return;
    }
    const nowIso = new Date(nowMs).toISOString();
    for (const dispatch of active) {
      this.memoryStore.updateBotDispatchStatus(dispatch.dispatchId, {
        status: "closed",
        completedAt: nowIso,
        updatedAt: nowIso,
      });
      if (!dispatch.notifyOnComplete || !paseo?.agents?.ref) {
        continue;
      }
      const bot = this.botStore.getBot(dispatch.sourceBotId);
      if (!bot) {
        continue;
      }
      const triggerId = `dispatch:${dispatch.dispatchId}`;
      const scheduler = this.getScheduler?.();
      if (scheduler) {
        const blocked = scheduler.checkAutoRunGuardrailsForSource(bot, "event", triggerId, nowMs);
        if (blocked) {
          continue;
        }
      } else if (bot.guardrails.pausedByGuardrail) {
        continue;
      }
      if (!this.memoryStore.claimBotDispatchDelivery(dispatch.dispatchId, nowIso)) {
        continue;
      }
      const lines = [
        "[Dispatched Agent Closed]",
        `Dispatch ID: ${dispatch.dispatchId}`,
        `Agent ID: ${dispatch.targetAgentId}`,
        ...(dispatch.workspaceId ? [`Workspace ID: ${dispatch.workspaceId}`] : []),
        "Status: closed",
        "Summary: Target agent was closed or archived before completing its active turn.",
      ];
      try {
        await this.sendAutomatedMessage(bot.id, lines.join("\n"), paseo, {
          threadId: dispatch.sourceThreadId,
        });
        this.memoryStore.recordTriggerRun({
          runId: `run_${crypto.randomBytes(6).toString("hex")}`,
          botId: bot.id,
          source: "event",
          triggerId,
          status: "queued",
          summary: `Dispatched agent ${dispatch.targetAgentId} closed/archived`.slice(0, 240),
          createdAt: nowIso,
        });
      } catch {
        // Best-effort closed notification
      }
    }
  }

  async dispatchDelegatedTurn(params: {
    bot: BotDefinition;
    thread: BotThreadSummary;
    text: string;
    paseo: PaseoApi | null | undefined;
  }): Promise<void> {
    if (!params.paseo?.agents?.ref) {
      throw new Error("Paseo agents API is unavailable on this host");
    }
    await this.sendMarkedTextWithQueueFallback(params.thread.agentId, params.text, params.paseo);
    this.memoryStore.clearThreadTurnStop(params.thread.threadId);
  }

  savePrivateSkill(input: TeamCollabBotsSkillSaveInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);
    this.botStore.writePrivateSkill(bot.id, input.skillId, input.markdown);
    const { summaries } = resolveBotSkills(bot, this.botStore, this.hostSkillRoots);
    return { ok: true, skills: summaries };
  }

  deletePrivateSkill(input: TeamCollabBotsSkillDeleteInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);
    const deleted = this.botStore.deletePrivateSkill(bot.id, input.skillId);
    const { summaries } = resolveBotSkills(bot, this.botStore, this.hostSkillRoots);
    return { ok: true, deleted, skills: summaries };
  }

  async testWebhookChannel(input: TeamCollabBotsWebhookTestInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);
    const channel = bot.webhooks.find((ch) => ch.id === input.channelId);
    if (!channel) {
      throw new Error(`Webhook channel '${input.channelId}' not found on bot '${bot.id}'`);
    }
    if (!this.botNotifier) {
      throw new Error("BotNotifier is unavailable on this host");
    }
    const res = await this.botNotifier.sendWebhookChannel({
      bot,
      hostId: this.getHostId(),
      channel,
      title: "Webhook Connectivity Test",
      body: input.message?.trim() || "Test alert dispatched from Team Collab Bot settings.",
      severity: "info",
      targets: [`@${input.actorMemberId}`],
    });
    return {
      ok: res.ok,
      statusCode: res.statusCode,
      error: res.error,
    };
  }

  listMcpRegistry() {
    return {
      templates: this.botStore.listMcpTemplates(),
      configuredSecretKeys: this.secretStore.listBotSecretKeys(),
    };
  }

  upsertMcpTemplate(input: TeamCollabMcpRegistryUpsertInput) {
    this.saveBotSecretsMap(input.secretValues, `mcp:${input.template.id}:`);
    const templates = this.botStore.upsertMcpTemplate(input.template);
    return {
      ok: true,
      templates,
      configuredSecretKeys: this.secretStore.listBotSecretKeys(),
    };
  }

  removeMcpTemplate(input: TeamCollabMcpRegistryRemoveInput) {
    if (input.deleteSecretKeys) {
      const requiredPrefix = `mcp:${input.templateId}:`;
      for (const secretKey of input.deleteSecretKeys) {
        if (!secretKey.trim().startsWith(requiredPrefix)) {
          throw new Error(
            `Invalid secret key scope '${secretKey}': must start with '${requiredPrefix}'`,
          );
        }
        this.secretStore.deleteBotSecret(secretKey);
      }
    }
    const { removed, templates } = this.botStore.removeMcpTemplate(input.templateId);
    return {
      ok: true,
      removed,
      templates,
      configuredSecretKeys: this.secretStore.listBotSecretKeys(),
    };
  }

  private buildMcpServerConfig(baseEntry: BotMcpServerEntry): ProviderMcpServerConfig | null {
    const resolvedEnv: Record<string, string> = { ...baseEntry.env };
    const resolvedHeaders: Record<string, string> = { ...baseEntry.headers };

    for (const [targetName, secretKey] of Object.entries(baseEntry.secretRefs)) {
      const secretValue = this.secretStore.getBotSecret(secretKey);
      if (!secretValue) continue;
      if (baseEntry.transport === "stdio") {
        resolvedEnv[targetName] = secretValue;
      } else {
        const resolvedHeader = resolveMcpSecretHeader(targetName, secretValue);
        if (resolvedHeader) {
          resolvedHeaders[resolvedHeader.headerName] = resolvedHeader.headerValue;
        }
      }
    }

    if (baseEntry.transport === "stdio") {
      if (!baseEntry.command) return null;
      return {
        type: "stdio",
        command: baseEntry.command,
        ...(baseEntry.args.length > 0 ? { args: [...baseEntry.args] } : {}),
        ...(Object.keys(resolvedEnv).length > 0 ? { env: resolvedEnv } : {}),
      };
    }

    if (!baseEntry.url) return null;
    return {
      type: baseEntry.transport,
      url: baseEntry.url,
      ...(Object.keys(resolvedHeaders).length > 0 ? { headers: resolvedHeaders } : {}),
    };
  }

  async testMcpTemplate(
    input: TeamCollabMcpRegistryTestInput,
  ): Promise<TeamCollabMcpRegistryTestOutput> {
    const template = this.botStore.listMcpTemplates().find((item) => item.id === input.templateId);
    if (!template) {
      throw new Error(`MCP template '${input.templateId}' not found`);
    }
    const config = this.buildMcpServerConfig(template);
    if (!config) {
      return {
        ok: false,
        transport: template.transport,
        statusCode: null,
        latencyMs: 0,
        serverName: null,
        protocolVersion: null,
        toolCount: null,
        toolNames: [],
        error: "Missing command or endpoint URL",
      };
    }
    return probeMcpServer({ config });
  }

  private resolveBotMcpServers(bot: BotDefinition): {
    mcpServers: Record<string, ProviderMcpServerConfig>;
    externalMemoryMcpNames: string[];
    attachedMcpServers: BotAttachedMcpSummary[];
  } {
    const templatesById = new Map(this.botStore.listMcpTemplates().map((tpl) => [tpl.id, tpl]));
    const mcpServers: Record<string, ProviderMcpServerConfig> = {};
    const externalMemoryMcpNames: string[] = [];
    const attachedMcpServers: BotAttachedMcpSummary[] = [];

    for (const binding of bot.mcpBindings) {
      if (!binding.enabled) continue;
      const baseEntry = binding.templateId
        ? templatesById.get(binding.templateId)
        : binding.inlineServer;
      if (!baseEntry || !baseEntry.enabled) continue;

      const config = this.buildMcpServerConfig(baseEntry);
      if (!config) continue;

      const effectiveRole = binding.roleOverride ?? baseEntry.role;
      mcpServers[baseEntry.id] = config;

      const endpointHint = sanitizeMcpEndpointHint(baseEntry);
      attachedMcpServers.push({
        id: baseEntry.id,
        name: baseEntry.name || baseEntry.id,
        transport: baseEntry.transport,
        role: effectiveRole,
        ...(endpointHint ? { endpointHint } : {}),
      });

      const isDesignatedMemoryMcp =
        effectiveRole === "memory" ||
        (!binding.templateId && bot.memoryPolicy.externalMcpIds.includes(baseEntry.id));
      if (isDesignatedMemoryMcp) {
        externalMemoryMcpNames.push(baseEntry.name || baseEntry.id);
      }
    }

    return { mcpServers, externalMemoryMcpNames, attachedMcpServers };
  }

  async handleAgentOpenBefore(
    payload: PluginHookPayload<"agent.open.before">,
    _context: PluginHookContext,
  ): Promise<PluginHookResult<"agent.open.before">> {
    const botMeta = parseManagedBotMetadata(payload.request.metadata);
    if (!botMeta) {
      return undefined;
    }

    const bot = this.botStore.getBot(botMeta.botId);
    if (!bot) {
      return undefined;
    }

    this.botStore.ensureBotDir(bot.id);
    const soulMarkdown = this.botStore.readSoul(bot.id);
    const coreMemory = this.botStore.readCoreMemory(bot.id);
    const { mcpServers, externalMemoryMcpNames, attachedMcpServers } =
      this.resolveBotMcpServers(bot);

    const reqCapabilities = (
      payload.request as {
        capabilities?: {
          tools?: boolean;
          disabledTools?: readonly string[];
          appendSystemPrompt?: boolean;
          mcpServers?: boolean;
        };
      }
    ).capabilities;

    const allowPrompt = reqCapabilities?.appendSystemPrompt !== false;
    const allowTools = reqCapabilities?.tools !== false;
    const allowMcp = reqCapabilities?.mcpServers !== false;
    const disabledTools = new Set(reqCapabilities?.disabledTools ?? []);

    const { promptBlock: skillsPromptBlock } = allowPrompt
      ? resolveBotSkills(bot, this.botStore, this.hostSkillRoots)
      : { promptBlock: null };

    let writePolicyLine = "AUTO (autonomous workspace/agent orchestration permitted within scope)";
    if (bot.guardrails.writePolicy === "confirm") {
      writePolicyLine =
        "CONFIRM_REQUIRED (ask teammate approval before dispatching agents or handing off workspaces; set confirmed=true only after confirmation)";
    } else if (bot.guardrails.writePolicy === "safe-auto") {
      writePolicyLine =
        "SAFE_AUTO (audited workspace/schedule/memory/handoff tools run autonomously within scope, while destructive shell commands, SSH/credential files, user/account mutations, and process kills STILL require explicit user confirmation)";
    }
    const guardrailLines = [
      "[Bot Guardrails]",
      `Write policy: ${writePolicyLine}`,
      bot.guardrails.allowedProjectKeys.length > 0
        ? `Allowed project scope: ${bot.guardrails.allowedProjectKeys.join(", ")}`
        : "Allowed project scope: unrestricted across non-bot host workspaces",
    ];
    const guardrailPromptBlock = guardrailLines.join("\n");

    const nextPromptBlock = allowPrompt
      ? buildBotPromptInstructions({
          bot,
          soulMarkdown,
          coreMemoryMarkdown: coreMemory.content,
          externalMemoryMcpNames,
          attachedMcpServers: allowMcp ? attachedMcpServers : [],
          skillsPromptBlock,
          guardrailPromptBlock,
        })
      : null;

    const memoryTools = allowTools
      ? this.memoryStore
          .createBotMemoryTools(bot.id, bot.memoryPolicy)
          .filter((tool) => !disabledTools.has(tool.name))
      : [];

    const sourceThreadId =
      botMeta.threadId ??
      (typeof (payload.request as { agentId?: unknown }).agentId === "string"
        ? (this.memoryStore.getThreadByAgentId((payload.request as { agentId: string }).agentId)
            ?.threadId ?? null)
        : null);

    const builtinTools = allowTools
      ? createBotBuiltinTools({
          bot,
          hostId: this.getHostId(),
          botStore: this.botStore,
          memoryStore: this.memoryStore,
          usageLedger: this.usageLedger,
          triageMonitor: this.triageMonitor,
          attributionGuard: this.attributionGuard,
          botNotifier: this.botNotifier,
          getRosterMembers: this.getRosterMembers,
          getPolicies: this.getPolicies,
          onWorkspaceAssigned: this.onWorkspaceAssigned,
          sourceThreadId,
          executeWorkspaceHandoff: this.executeWorkspaceHandoff,
          addWorkspaceHandoffAnnotation: this.addWorkspaceHandoffAnnotation,
          disabledTools,
        })
      : [];

    const combinedInjectedTools = [...memoryTools, ...builtinTools];

    const nextEnv: Record<string, string> = {
      ...payload.request.env,
      TEAM_COLLAB_BOT_ID: bot.id,
      TEAM_COLLAB_BOT_SCOPE: bot.scope,
    };

    const nextAppendSystemPrompt = nextPromptBlock
      ? [...(payload.request.appendSystemPrompt ?? []), nextPromptBlock]
      : payload.request.appendSystemPrompt;

    const nextTools =
      combinedInjectedTools.length > 0
        ? [...(payload.request.tools ?? []), ...combinedInjectedTools]
        : payload.request.tools;

    const nextMcpServers =
      allowMcp && Object.keys(mcpServers).length > 0
        ? {
            ...payload.request.mcpServers,
            ...mcpServers,
          }
        : payload.request.mcpServers;

    return {
      ...payload.request,
      env: nextEnv,
      ...(nextAppendSystemPrompt ? { appendSystemPrompt: nextAppendSystemPrompt } : {}),
      tools: nextTools,
      mcpServers: nextMcpServers,
    };
  }
}
