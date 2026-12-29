import crypto from "node:crypto";
import path from "node:path";
import type {
  PluginHookContext,
  PluginHookResult,
  PluginHookPayload,
} from "@getpaseo/plugin/server";
import {
  archiveWorkspaceWithOptions,
  verifyWorkspaceArchiveResult,
} from "../shared/batch-archive.js";
import {
  DEFAULT_GITEA_STRICT_HOST,
  stripGiteaAndCredEnv,
  type AttributionGuard,
  type ManagedBotPermissionActorInfo,
} from "./attribution-guard.js";
import type { GitConfigurator } from "./git-configurator.js";
import { formatApprovalRemainingLabel, formatGiteaLeaseAuthPrompt } from "./gitea-lease-prompt.js";
import {
  DEFAULT_BOT_MAIN_SCOPED_LEASE_PURPOSE,
  OPS_MAIN_GIT_LEASE_TTL_SEC,
  bootstrapGiteaSession,
  computeScopedGiteaRepoSlugs,
} from "./gitea-session-bootstrap.js";
import { parseRepoSlugFromRemoteUrl, type GiteaUdsServer } from "./gitea-uds-server.js";
import {
  buildBotPromptInstructions,
  BotMemoryStore,
  mapSettlementStatusToTriggerRunStatus,
  type BotAttachedMcpSummary,
  type BotDispatchRecord,
  type BotMemoryAccessContext,
  type BotTrackedTriggerRunRow,
  type ThreadTaskClosureRecord,
} from "./bot-memory.js";
import {
  computeEvolutionConflictState,
  computeEvolutionContentSha256,
  deleteEvolutionTargetFromDisk,
  readEvolutionTargetDiskState,
} from "./bot-evolution-targets.js";
import { probeMcpServer, type ProviderMcpServerConfig } from "./bot-mcp-probe.js";
import type { BotNotifier } from "./bot-notifier.js";
import type { BotScheduler } from "./bot-scheduler.js";
import { resolveBotSkills } from "./bot-skills.js";
import {
  BoundedNotificationDeduper,
  CALLBACK_EXPIRED_TTL_ERROR,
  classifyCallbackFailureCategory,
  classifyCallbackSendError,
  DispatchCallbackDeliveryChannel,
  type CallbackTimerAdapter,
} from "./callback-delivery-channel.js";
import {
  confirmMissingAgentForSweep,
  isAgentNotFoundError,
  isIsoBeforeMs,
  isLiveAgentActive,
  listLiveAgentsForSweep,
  type SweepLiveAgentInfo,
} from "./bot-sweep-helpers.js";
import { createBotTaskTools } from "./bot-task-tools.js";
import type { BotTaskService } from "./bot-task-service.js";
import {
  assertValidScheduleNotifyMemberIds,
  createBotBuiltinTools,
  sameNotifyMemberIds,
} from "./bot-tools.js";
import type {
  AddWorkspaceHandoffAnnotationInput,
  AddWorkspaceHandoffAnnotationOutput,
  ExecuteWorkspaceHandoffInput,
} from "./handoff-executor.js";
import {
  applyBlueprintForBot,
  previewBlueprintForBot,
  type ApplyBlueprintForBotResult,
  type PreviewBlueprintForBotResult,
} from "./hub-blueprint-sync.js";
import { type HubLeaseBroker, type HubLeaseResult } from "./hub-lease-broker.js";
import { promoteSkillForBot, type PromoteSkillForBotResult } from "./hub-skill-promoter.js";
import {
  appendToolCallBudgetSystemPrompt,
  clearDispatchToolCallBudget,
} from "./dispatch-guards.js";
import {
  createDispatchSettlementGuard,
  DEFAULT_TURN_AFTER_WAIT_TIMEOUT_MS,
  DISPATCH_CLOSE_PROBE_TIMEOUT_MS,
  SWEEP_CLOSED_GRACE_MS,
  withSettlementTimeout,
  type DispatchCloseReason,
  type DispatchSettlementGuard,
} from "./dispatch-settlement-guard.js";
import {
  applySameProviderModelSwitch,
  type ModelRouter,
  type ProviderParamAdaptResult,
  type SameProviderSwitchAgentRefLike,
} from "./model-router.js";
import type { RoutingEscalationService } from "./routing-escalation.js";
import {
  buildChildRelayKey,
  buildCrossProviderRelayPrompt,
  classifyFailoverError,
  normalizeCircuitProviderKey,
  type RelayPromptTaskInput,
  type RoutingFailoverManager,
} from "./routing-failover.js";
import {
  resolveResultOverflowDir,
  settleDelegationResultWithOverflow,
} from "./result-overflow-store.js";
import type { SecretStore } from "./secret-store.js";
import { isTurnStaleForRecord } from "./turn-routing.js";
import type { TriageMonitor } from "./triage-monitor.js";
import type { UsageLedger } from "./usage-ledger.js";
import {
  HostSnapshotService,
  MAX_HOST_LIST_MAX_PAGES,
  toLiveAgentState,
} from "./host-snapshot-service.js";
// Kept outside the top attribution-guard import block (lines 8-65) to avoid parallel branch conflict.
import { TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY } from "./attribution-guard.js";

type PaseoApi = PluginHookContext["paseo"];
import { extractProviderSnapshotEntries } from "../shared/bot-model-picker.js";
import { isManagedBotDirectory, normalizeHubBaseUrl } from "../shared/bots.js";
import { resolveResultText, settleResultText } from "../shared/result-settlement.js";
import {
  classifyTurnStop,
  extractMessageText,
  extractTurnArtifacts,
  parseIsoTimestampMs,
  readTimelineEntries,
  redactSecrets,
  truncateCodePoints,
  unwrapTimelineItem,
} from "../shared/turn-classifier.js";
import {
  BOT_ID_PATTERN,
  BOT_LEARNING_PROMPT_VERSION,
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  buildDefaultLearningSchedule,
  canMemberEditBot,
  canMemberViewBot,
  classifyMemoryRelPath,
  cloneDefaultBotKnowledgePolicy,
  computeDailyEventThreadId,
  computeDedicatedEventThreadId,
  computeThreadAutoArchiveAt,
  DEFAULT_BOT_AVATAR,
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_BOT_MEMORY_POLICY,
  DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  deriveBotTaskThreadLifecycleState,
  detectLegacyLearningPromptVersion,
  formatAutoThreadTitleFromMessage,
  formatBotTeamAttributedMessage,
  formatDelegationThreadTitle,
  formatRoutingRelayHeadline,
  formatRoutingSwitchHeadline,
  formatScheduleDateKeyInTimeZone,
  formatScheduleDateTimeTagInTimeZone,
  getBotStarterTemplate,
  getDefaultAgentsMarkdown,
  isBotThreadPlaceholderTitle,
  isLegacyDefaultLearningPrompt,
  isProjectAllowedByGuardrails,
  isThreadTaskCooldownElapsed,
  isValidIanaTimeZone,
  isValidSimpleCronExpr,
  makeBotDockKey,
  normalizeBotKnowledgeScope,
  parseAgentRoutingMetadata,
  parseManagedBotMetadata,
  parsePrimaryBotDockKey,
  pickLaterIsoTimestamp,
  pickPrimaryBotThreadId,
  refreshLegacyLearningSchedule,
  resolveBotAgentModeCandidates,
  resolveBotThreadKind,
  resolveDefaultFirstByteTimeoutSec,
  resolveEffectiveTaskAutoArchiveHours,
  resolveEvolutionProposalRelPath,
  resolveEvolutionRiskTier,
  resolveMcpSecretHeader,
  sanitizeAllowedDelegateBotIds,
  sanitizeMcpEndpointHint,
  shouldSyncBotThreadMode,
  sortPendingEvolutionItems,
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
  type BotAvatar,
  type BotDefinition,
  type BotEventSubscription,
  type BotEvolutionConflictDetail,
  type BotEvolutionHistoryItem,
  type BotEvolutionPendingItem,
  type BotEvolutionProposal,
  type BotInboxActivityItem,
  type BotInboxActivityKind,
  type BotInboxNeedsInputItem,
  type BotKnowledgeDocSummary,
  type BotKnowledgeScopeInput,
  type BotMcpServerEntry,
  type BotProfileScope,
  type BotRuntimeStatus,
  type BotRuntimeSummary,
  type BotSchedule,
  type BotScheduleThreadMode,
  type BotScheduleThreadRotation,
  type BotThreadArchivedReason,
  type BotThreadAutoArchivePauseReason,
  type BotThreadSummary,
  type BotThreadTaskBrief,
  type BotThreadTaskSummary,
  type BotThreadTitleSource,
  type BotTriggerRunDelivery,
  type BotTriggerSource,
  type HostModelRoutingSettings,
  type RoutingTier,
  type RoutingTriggerSource,
  type TeamCollabBotsAvatarUploadInput,
  type TeamCollabBotsBrainReadOutput,
  type TeamCollabBotsBrainSaveInput,
  type TeamCollabBotsCreateInput,
  type TeamCollabBotsDeleteInput,
  type TeamCollabBotsEnsurePrimaryInput,
  type TeamCollabBotsEnsurePrimaryOutput,
  type TeamCollabBotsEvolutionBatchAcceptInput,
  type TeamCollabBotsEvolutionBatchAcceptOutput,
  type TeamCollabBotsEvolutionBatchDecideInput,
  type TeamCollabBotsEvolutionBatchDecideOutput,
  type TeamCollabBotsEvolutionListHistoryInput,
  type TeamCollabBotsEvolutionListHistoryOutput,
  type TeamCollabBotsEvolutionListPendingInput,
  type TeamCollabBotsEvolutionListPendingOutput,
  type TeamCollabBotsEvolutionResolveInput,
  type TeamCollabBotsEvolutionResolveOutput,
  type TeamCollabBotsEvolutionRollbackInput,
  type TeamCollabBotsEvolutionRollbackOutput,
  type TeamCollabBotsHubDetachInput,
  type TeamCollabBotsHubDetachOutput,
  type TeamCollabBotsInboxInput,
  type TeamCollabBotsInboxOutput,
  type TeamCollabBotsKnowledgeDeleteInput,
  type TeamCollabBotsKnowledgeListInput,
  type TeamCollabBotsKnowledgeListOutput,
  type TeamCollabBotsKnowledgeMoveInput,
  type TeamCollabBotsKnowledgeReadInput,
  type TeamCollabBotsKnowledgeSaveInput,
  type TeamCollabBotsMarkReadInput,
  type TeamCollabBotsMarkReadOutput,
  type TeamCollabBotsMemoryDeleteInput,
  type TeamCollabBotsMemoryFoldInput,
  type TeamCollabBotsMemorySearchInput,
  type TeamCollabBotsProfileGetInput,
  type TeamCollabBotsProfileSaveInput,
  type TeamCollabBotsSendInput,
  type TeamCollabBotsSkillDeleteInput,
  type TeamCollabBotsSkillFileDeleteInput,
  type TeamCollabBotsSkillFileReadInput,
  type TeamCollabBotsSkillFileSaveInput,
  type TeamCollabBotsSkillSaveInput,
  type TeamCollabBotsThreadCreateInput,
  type TeamCollabBotsThreadsBatchArchiveInput,
  type TeamCollabBotsThreadsBatchArchiveOutput,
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
import {
  assertKnowledgeRpcScopeAccess,
  listAccessibleKnowledgeForBot,
  listKnowledgeForScopeRpc,
  parseKnowledgeEvolutionTargetPath,
  resolveKnowledgeActor,
  validateBotKnowledgePolicyForWrite,
} from "./bot-knowledge-access.js";
import {
  normalizeArchiveMemoryRelPath,
  normalizeKnowledgeRelPath,
  normalizeProfileId,
  normalizeSkillReferenceRelPath,
  BotStore,
} from "./bot-store.js";

export interface PrimaryPersonalBotChangeEvent {
  memberId: string;
  primaryBotKey: string | null;
  updatedAt: string;
  clearedBotKey: string | null;
}

export type ScheduledRunSettlementStatus =
  | "completed"
  | "failed"
  | "needs_input"
  | "waiting_permission"
  | "canceled";

const SCHEDULE_RUN_ACTIVE_WINDOW_MS = 24 * 60 * 60_000;

export interface ParsedTriggerPromptTag {
  kind: "scheduled" | "manual" | "event";
  name: string | null;
}

export function parseLeadingTriggerPromptTag(trimmedPrompt: string): ParsedTriggerPromptTag | null {
  if (!trimmedPrompt) {
    return null;
  }
  // Keep index-0 strict so Branch A `[Scheduled: <name>] [FALLBACK · ...]` keeps matching
  // while `[from @user] [Scheduled: ...]` or arbitrary leading prefixes are rejected.
  const scheduledMatch = /^\[Scheduled:\s*([^\]]+)\]/.exec(trimmedPrompt);
  if (scheduledMatch?.[1]) {
    const name = scheduledMatch[1].trim();
    if (name) {
      return { kind: "scheduled", name };
    }
  }
  const eventMatch = /^\[Event:\s*([^\]]+)\]/.exec(trimmedPrompt);
  if (eventMatch?.[1]) {
    const name = eventMatch[1].trim();
    if (name) {
      return { kind: "event", name };
    }
  }
  // Manual runs sent on team-scoped bots are prefixed by formatBotTeamAttributedMessage.
  const manualBody = trimmedPrompt.replace(/^\[from @[^\]]+\]\s+/, "");
  const namedManualMatch = /^\[Manual Run ·\s*([^\]]+)\]/.exec(manualBody);
  if (namedManualMatch?.[1]) {
    const name = namedManualMatch[1].trim();
    if (name) {
      return { kind: "manual", name };
    }
  }
  if (/^\[Manual Run\](?:\s|$)/.test(manualBody)) {
    return { kind: "manual", name: null };
  }
  return null;
}

export function formatSettledTriggerRunSummary(
  scheduleName: string,
  status: ScheduledRunSettlementStatus,
  detail?: string | null,
  source: BotTriggerSource = "schedule",
): string {
  const cleaned = settleResultText(detail, { surface: "triggerRunSummary" }) ?? "";
  let label = "Scheduled run";
  if (source === "manual") {
    label = "Manual run";
  } else if (source === "event") {
    label = "Event run";
  }
  const prefix = `${label} '${scheduleName}' · ${status}`;
  return (
    settleResultText(cleaned ? `${prefix}: ${cleaned}` : prefix, {
      surface: "triggerRunSummary",
    }) ?? prefix
  );
}

function formatScheduledRunStatusLabel(status: ScheduledRunSettlementStatus): string {
  switch (status) {
    case "completed":
      return "成功";
    case "failed":
      return "失败";
    case "needs_input":
      return "需介入";
    case "waiting_permission":
      return "等待权限";
    case "canceled":
      return "已取消";
  }
}

function truncateWithEllipsis(text: string, maxCodePoints: number, maxUtf16Units: number): string {
  if (maxCodePoints <= 0 || maxUtf16Units <= 0) {
    return "";
  }
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints && text.length <= maxUtf16Units) {
    return text;
  }
  const ellipsis = "...";
  if (maxCodePoints <= ellipsis.length || maxUtf16Units <= ellipsis.length) {
    const out: string[] = [];
    let units = 0;
    for (const ch of chars) {
      if (out.length >= maxCodePoints || units + ch.length > maxUtf16Units) break;
      out.push(ch);
      units += ch.length;
    }
    return out.join("");
  }
  const out: string[] = [];
  let units = 0;
  const limitCp = maxCodePoints - ellipsis.length;
  const limitUnits = maxUtf16Units - ellipsis.length;
  for (const ch of chars) {
    if (out.length >= limitCp || units + ch.length > limitUnits) break;
    out.push(ch);
    units += ch.length;
  }
  return `${out.join("")}${ellipsis}`;
}

function buildScheduledRunNotificationBody(params: {
  rawSummary?: string | null;
  fallbackLabel: string;
  threadTitle?: string | null;
  threadId?: string | null;
  targetMemberIds: readonly string[];
}): string {
  const targetPrefixLen =
    params.targetMemberIds.length > 0
      ? params.targetMemberIds.map((id) => `@${id}`).join(" ").length + 3
      : 0;
  const bodyBudget = Math.max(0, 400 - targetPrefixLen);

  const threadTitle = params.threadTitle?.trim() || "";
  const threadId = params.threadId?.trim() || "";
  let threadRef = "";
  if (threadTitle && threadId) {
    threadRef = `Thread: ${threadTitle} (${threadId})`;
  } else if (threadTitle) {
    threadRef = `Thread: ${threadTitle}`;
  } else if (threadId) {
    threadRef = `Thread: ${threadId}`;
  }
  if (threadRef.length > bodyBudget) {
    threadRef = truncateWithEllipsis(threadRef, bodyBudget, bodyBudget);
  }

  const tailCost = threadRef ? threadRef.length + 1 : 0;
  const summaryUtf16Budget = Math.max(0, bodyBudget - tailCost);
  const summaryCodePointBudget = Math.min(300, summaryUtf16Budget);
  const cleaned = params.rawSummary
    ? redactSecrets(params.rawSummary).replace(/\s+/g, " ").trim()
    : "";
  const summary = truncateWithEllipsis(
    cleaned || params.fallbackLabel,
    summaryCodePointBudget,
    summaryUtf16Budget,
  );
  if (!threadRef) {
    return summary;
  }
  return summary ? `${summary}\n${threadRef}` : threadRef;
}

export interface BotRuntimeOptions {
  botStore: BotStore;
  memoryStore: BotMemoryStore;
  secretStore: SecretStore;
  gitConfigurator?: GitConfigurator;
  hubLeaseBroker?: HubLeaseBroker;
  giteaUdsServer?: GiteaUdsServer;
  giteaStrictHosts?: readonly string[];
  getHubUrl?: () => string | null;
  gitLeaseOpenTimeoutMs?: number;
  modelRouter?: ModelRouter;
  routingFailover?: RoutingFailoverManager;
  routingEscalation?: RoutingEscalationService;
  getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  getHostId: () => string;
  getRosterMembers: () => readonly TeamMemberProfile[];
  usageLedger?: UsageLedger;
  botTaskService?: BotTaskService;
  triageMonitor?: TriageMonitor;
  hostSnapshotService?: HostSnapshotService;
  attributionGuard?: AttributionGuard;
  botNotifier?: BotNotifier;
  hostSkillRoots?: readonly string[];
  daemonStartedAtMs?: number;
  getPaseo?: () => PaseoApi | null | undefined;
  callbackTimers?: CallbackTimerAdapter;
  settlementGuard?: DispatchSettlementGuard;
  getScheduler?: () => BotScheduler | null;
  getPolicies?: () => {
    enforceWorktreeOnCreate: boolean;
    botThreadTaskAutoArchiveHours?: number;
    hostAdminMemberIds?: readonly string[];
  };
  onWorkspaceAssigned?: (workspaceId: string, paseo: PaseoApi | null | undefined) => void;
  onPrimaryPersonalBotChanged?: (event: PrimaryPersonalBotChangeEvent) => void;
  onBrainStateChanged?: (botId: string) => void;
  executeWorkspaceHandoff?: (
    input: ExecuteWorkspaceHandoffInput,
    paseo: PaseoApi,
  ) => Promise<TeamCollabHandoffCreateOutput>;
  addWorkspaceHandoffAnnotation?: (
    input: AddWorkspaceHandoffAnnotationInput,
    paseo: PaseoApi,
  ) => Promise<AddWorkspaceHandoffAnnotationOutput>;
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

export function computeDelegationThreadId(botId: string, callerAgentId: string): string {
  return `thr_del_${crypto
    .createHash("sha256")
    .update(`${botId}:${callerAgentId}`)
    .digest("hex")
    .slice(0, 12)}`;
}

export function computeTaskDelegationThreadId(botId: string, taskId: string): string {
  return `thr_del_tsk_${crypto
    .createHash("sha256")
    .update(`${botId}:task:${taskId}`)
    .digest("hex")
    .slice(0, 12)}`;
}

export function isTaskDelegationThreadId(threadId: string): boolean {
  return threadId.startsWith("thr_del_tsk_");
}

function extractTaskKeyFromSourceAgentRef(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const idx = ref.lastIndexOf("|task:");
  if (idx === -1) return null;
  const key = ref.slice(idx + "|task:".length).trim();
  return key || null;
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

function computeDedicatedScheduleThreadId(botId: string, scheduleId: string): string {
  return `thr_sched_${crypto
    .createHash("sha256")
    .update(`${botId}:${scheduleId}`)
    .digest("hex")
    .slice(0, 12)}`;
}

function computeDailyScheduleThreadId(botId: string, scheduleId: string, dateKey: string): string {
  return `thr_sched_${crypto
    .createHash("sha256")
    .update(`${botId}:${scheduleId}:daily:${dateKey}`)
    .digest("hex")
    .slice(0, 12)}`;
}

export const STALE_SCHEDULE_THREAD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function buildScheduleThreadTitle(name: string, suffix?: string): string {
  const prefix = "Auto · ";
  if (!suffix) {
    return `${prefix}${name}`.slice(0, 120);
  }
  const tail = ` (${suffix})`;
  const maxNameLen = Math.max(1, 120 - prefix.length - tail.length);
  return `${prefix}${name.slice(0, maxNameLen)}${tail}`.slice(0, 120);
}

function buildEventThreadTitle(subId: string, eventKind: string, suffix?: string): string {
  const base = `Event · ${subId} (${eventKind})`;
  if (!suffix) {
    return base.slice(0, 120);
  }
  const tail = ` (${suffix})`;
  const maxBaseLen = Math.max(1, 120 - tail.length);
  return `${base.slice(0, maxBaseLen)}${tail}`.slice(0, 120);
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

export const MAX_HOST_ARCHIVE_PER_TICK = 25;
const HOST_ARCHIVE_BACKOFF_BASE_MS = 20 * 60_000;
const HOST_ARCHIVE_BACKOFF_MAX_MS = 6 * 60 * 60_000;

function isAlreadyArchivedOrGoneError(err: unknown): boolean {
  if (isAgentNotFoundError(err)) {
    return true;
  }
  let msg = "";
  if (err instanceof Error) {
    msg = err.message;
  } else if (typeof err === "string") {
    msg = err;
  } else if (err && typeof err === "object" && "message" in err) {
    msg = String((err as { message?: unknown }).message ?? "");
  } else {
    msg = String(err ?? "");
  }
  return /\b(?:already\s+archived|not\s+found|404|does\s+not\s+exist|unknown\s+workspace|no\s+matching\s+workspace)\b/i.test(
    msg,
  );
}

interface LiveAgentState {
  title?: string | null;
  status?: string;
  pendingPermissions?: number;
  error?: boolean;
  archivedAt?: string | null;
  workspaceId?: string | null;
  parentAgentId?: string | null;
  cwd?: string | null;
  background?: boolean;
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

export function isLiveAgentBusy(
  state:
    | {
        status?: string | null;
        waitingOn?: number;
        localWaitingOn?: number;
        backgroundWorkCount?: number;
      }
    | null
    | undefined,
): boolean {
  if (!state) return false;
  const waitingOnCount = Math.max(
    toNonNegCount(state.waitingOn),
    toNonNegCount(state.localWaitingOn),
    toNonNegCount(state.backgroundWorkCount),
  );
  const normalizedStatus =
    typeof state.status === "string" ? state.status.trim().toLowerCase() : "";
  return normalizedStatus === "running" || waitingOnCount > 0;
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

export const DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON = "宿主不支持创建专属线程";

export function formatScheduleFallbackReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const withoutStack = firstLine.replace(
    /\s+at\s+(?:(?:(?:async|new)\s+)?[^\s(]+\s+\([^)]*:\d+:\d+\)|(?:file:\/\/|\/|[A-Za-z]:[\\/])\S*:\d+:\d+)[\s\S]*$/,
    "",
  );
  const cleaned = redactSecrets(withoutStack)
    .replace(/file:\/\/\/[^\s'"`()[\]{},;<>]+/gi, "<path>")
    .replace(
      /(?<=^|[\s'"`([=,:])(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]+\\)[^\s'"`()[\]{},;<>:]+/g,
      "<path>",
    )
    .replace(
      /(?<=^|[\s'"`([=,:])(?:~\/(?:[A-Za-z0-9._~@+-]+\/)*|\/(?:[A-Za-z0-9._~@+-]+\/)+)[A-Za-z0-9._~@+-]*/g,
      "<path>",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return "Unknown error";
  }
  return truncateCodePoints(cleaned, 200).trim();
}

export function applyScheduleFallbackPrefix(
  text: string,
  reason: string,
  scheduleName?: string,
): string {
  const notice = `[FALLBACK · 专属线程创建失败，本次回落主线程: ${reason}]`;
  if (scheduleName) {
    for (const prefix of [`[Scheduled: ${scheduleName}]`, `[Manual Run · ${scheduleName}]`]) {
      if (text.startsWith(`${prefix} `)) {
        return `${prefix} ${notice} ${text.slice(prefix.length + 1)}`;
      }
      if (text === prefix) {
        return `${prefix} ${notice}`;
      }
    }
  }
  const namedManualMatch = /^(\[Manual Run ·\s*[^\]]+\])(?:\s+(.*))?$/s.exec(text);
  if (namedManualMatch?.[1]) {
    const rest = namedManualMatch[2];
    return rest ? `${namedManualMatch[1]} ${notice} ${rest}` : `${namedManualMatch[1]} ${notice}`;
  }
  const manualPrefix = "[Manual Run]";
  if (text.startsWith(`${manualPrefix} `)) {
    return `${manualPrefix} ${notice} ${text.slice(manualPrefix.length + 1)}`;
  }
  if (text === manualPrefix) {
    return `${manualPrefix} ${notice}`;
  }
  return `${notice} ${text}`;
}

function getHttpMcpOrigin(config: unknown): string | null {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return null;
  }
  const rec = config as { type?: unknown; url?: unknown };
  if (rec.type === "stdio" || typeof rec.url !== "string") {
    return null;
  }
  try {
    const parsed = new URL(rec.url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function looksLikeHubMcp(
  entry: { id: string; name?: string; role?: string; url: string },
  kind: "knowledge" | "memory",
): boolean {
  if (entry.role === kind) {
    return true;
  }
  if (entry.id.toLowerCase().includes(kind)) {
    return true;
  }
  if ((entry.name ?? "").toLowerCase().includes(kind)) {
    return true;
  }
  try {
    return new URL(entry.url.trim()).pathname.toLowerCase().includes(kind);
  } catch {
    return false;
  }
}

function resolveHubLeaseScopesForBot(params: {
  bot: BotDefinition;
  boundHubOrigin: string;
  mcpServers: Record<string, ProviderMcpServerConfig>;
  attachedMcpServers: readonly BotAttachedMcpSummary[];
  requestMcpServers?: Record<string, unknown>;
}): string[] {
  const sameOriginEntries: Array<{ id: string; name?: string; role?: string; url: string }> = [];
  const attachedById = new Map(params.attachedMcpServers.map((item) => [item.id, item]));

  for (const [id, cfg] of Object.entries(params.mcpServers)) {
    if (getHttpMcpOrigin(cfg) !== params.boundHubOrigin || cfg.type === "stdio") {
      continue;
    }
    const summary = attachedById.get(id);
    sameOriginEntries.push({
      id,
      name: summary?.name,
      role: summary?.role,
      url: cfg.url,
    });
  }

  for (const [id, cfg] of Object.entries(params.requestMcpServers ?? {})) {
    if (getHttpMcpOrigin(cfg) !== params.boundHubOrigin) {
      continue;
    }
    const rec = cfg as { url: string; name?: unknown; role?: unknown };
    sameOriginEntries.push({
      id,
      name: typeof rec.name === "string" ? rec.name : undefined,
      role: typeof rec.role === "string" ? rec.role : undefined,
      url: rec.url,
    });
  }

  const scopes = new Set<string>();
  const knowledgeMode = params.bot.knowledgePolicy?.mode;
  if (
    knowledgeMode === "hub" ||
    knowledgeMode === "hybrid" ||
    sameOriginEntries.some((entry) => looksLikeHubMcp(entry, "knowledge"))
  ) {
    scopes.add("knowledge");
  }

  const memoryMode = params.bot.memoryPolicy?.mode;
  if (
    (memoryMode === "mcp" || memoryMode === "hybrid") &&
    sameOriginEntries.some((entry) => looksLikeHubMcp(entry, "memory"))
  ) {
    scopes.add("memory");
  }

  scopes.delete("hub_control");
  return Array.from(scopes).sort((a, b) => a.localeCompare(b));
}

function injectHubLeaseBearerHeader<T extends Record<string, unknown>>(
  mcpServers: T,
  boundHubOrigin: string,
  token: string,
): T {
  const cloned: Record<string, unknown> = {};
  let changed = false;
  for (const [key, entry] of Object.entries(mcpServers)) {
    if (getHttpMcpOrigin(entry) !== boundHubOrigin) {
      cloned[key] = entry;
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const rawHeaders =
      typeof rec.headers === "object" && rec.headers !== null && !Array.isArray(rec.headers)
        ? (rec.headers as Record<string, unknown>)
        : {};
    const nextHeaders: Record<string, string> = {};
    for (const [headerName, headerVal] of Object.entries(rawHeaders)) {
      if (headerName.toLowerCase() === "authorization") {
        continue;
      }
      if (typeof headerVal === "string") {
        nextHeaders[headerName] = headerVal;
      }
    }
    nextHeaders.Authorization = `Bearer ${token}`;
    cloned[key] = {
      ...rec,
      headers: nextHeaders,
    };
    changed = true;
  }
  return changed ? (cloned as T) : mcpServers;
}

function sanitizeLeaseStatusToken(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  return redactSecrets(raw)
    .replace(/cdah_env_\S*/gi, "[REDACTED]")
    .replace(/Bearer\s+\S+/gi, "[REDACTED]")
    .replace(/\s+/g, "_")
    .replace(/[\r\n]+/g, "")
    .slice(0, 80);
}

function formatHubLeaseDegradedStatusLine(
  result: Exclude<HubLeaseResult, { status: "not_needed" } | { status: "active" }>,
  nowMs: number = Date.now(),
): string {
  if (result.status === "pending_approval") {
    const approvalId = sanitizeLeaseStatusToken(result.approvalId) || "unknown";
    const provider = sanitizeLeaseStatusToken(result.provider) || "builtin_web";
    const expiryRaw = result.approvalExpiresAt?.trim() || result.expiresAt?.trim() || "";
    const expiryMs = expiryRaw ? Date.parse(expiryRaw) : Number.NaN;
    let expiryNote = "";
    if (expiryRaw && Number.isFinite(expiryMs)) {
      const safeExpiry = sanitizeLeaseStatusToken(expiryRaw);
      const remainingMs = expiryMs - nowMs;
      if (remainingMs > 0) {
        const remainingSec = Math.max(1, Math.round(remainingMs / 1000));
        const remainingCompact = formatApprovalRemainingLabel(remainingSec).split(" / ")[0];
        expiryNote = ` expires_at=${safeExpiry} remaining=${remainingCompact}`;
      } else {
        expiryNote = ` expires_at=${safeExpiry} remaining=expired`;
      }
    }
    return `[Hub Lease Status] status=pending_approval approval_id=${approvalId} provider=${provider}${expiryNote} (local capabilities remain active; approve in Hub console if needed)`;
  }
  if (result.status === "standalone") {
    const reason = sanitizeLeaseStatusToken(result.reason) || "no_credentials";
    return `[Hub Lease Status] status=standalone reason=${reason} (local capabilities remain active)`;
  }
  if (result.status === "cluster_mode_required") {
    return `[Hub Lease Status] status=cluster_mode_required code=CLUSTER_MODE_REQUIRED (local capabilities remain active)`;
  }
  const code = sanitizeLeaseStatusToken(result.code);
  return `[Hub Lease Status] status=${result.status}${code ? ` code=${code}` : ""} (local capabilities remain active)`;
}

function compareDelegationSweepCursor(
  a: { delegationSettledAt: string; threadId: string },
  b: { delegationSettledAt: string; threadId: string },
): number {
  if (a.delegationSettledAt !== b.delegationSettledAt) {
    return a.delegationSettledAt < b.delegationSettledAt ? -1 : 1;
  }
  if (a.threadId === b.threadId) return 0;
  return a.threadId < b.threadId ? -1 : 1;
}

export class BotRuntime {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly secretStore: SecretStore;
  private readonly gitConfigurator?: GitConfigurator;
  private readonly hubLeaseBroker?: HubLeaseBroker;
  private readonly giteaUdsServer?: GiteaUdsServer;
  private readonly giteaStrictHosts: ReadonlySet<string>;
  private readonly getHubUrl: () => string | null;
  private readonly gitLeaseOpenTimeoutMs: number;
  private readonly modelRouter?: ModelRouter;
  private readonly routingFailover?: RoutingFailoverManager;
  private routingEscalation?: RoutingEscalationService;
  private readonly getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  private readonly getHostId: () => string;
  private readonly getRosterMembers: () => readonly TeamMemberProfile[];
  private readonly usageLedger?: UsageLedger;
  private botTaskService?: BotTaskService;
  private readonly triageMonitor?: TriageMonitor;
  private readonly hostSnapshotService: HostSnapshotService;
  private readonly attributionGuard?: AttributionGuard;
  private readonly botNotifier?: BotNotifier;
  private readonly hostSkillRoots?: readonly string[];
  private readonly getScheduler?: () => BotScheduler | null;
  private readonly getPolicies?: () => {
    enforceWorktreeOnCreate: boolean;
    botThreadTaskAutoArchiveHours?: number;
    hostAdminMemberIds?: readonly string[];
  };
  private readonly onWorkspaceAssigned?: (
    workspaceId: string,
    paseo: PaseoApi | null | undefined,
  ) => void;
  private readonly onPrimaryPersonalBotChanged?: (event: PrimaryPersonalBotChangeEvent) => void;
  private readonly onBrainStateChanged?: (botId: string) => void;
  private readonly reconcileProbeCooldownUntilByBot = new Map<string, number>();
  private readonly reconcileProbeInFlightByBot = new Map<string, Promise<void>>();
  private readonly reconcileProbeCursorByBot = new Map<string, number>();
  private readonly activeReconcileCancels = new Set<() => void>();
  private disposed = false;
  private readonly executeWorkspaceHandoff?: (
    input: ExecuteWorkspaceHandoffInput,
    paseo: PaseoApi,
  ) => Promise<TeamCollabHandoffCreateOutput>;
  private readonly addWorkspaceHandoffAnnotation?: (
    input: AddWorkspaceHandoffAnnotationInput,
    paseo: PaseoApi,
  ) => Promise<AddWorkspaceHandoffAnnotationOutput>;
  private readonly recentAutomatedSendAtByAgent = new Map<string, number>();
  private readonly inFlightDelegationThreadById = new Map<string, Promise<BotThreadSummary>>();
  private readonly inFlightEventThreadById = new Map<string, Promise<BotThreadSummary>>();
  private readonly activeRunThreadIds = new Set<string>();
  private readonly activeRunAgentIds = new Set<string>();
  private readonly rolloverArchivingAgentIds = new Set<string>();
  private readonly hostSyncArchivingAgentIds = new Set<string>();
  private readonly hostArchiveBackoffByThreadId = new Map<
    string,
    { failures: number; nextRetryAtMs: number }
  >();
  private hostArchiveSyncInFlight = false;
  private activeRunTargetsHydrated = false;
  private readonly daemonStartedAtMs: number;
  private readonly getPaseo?: () => PaseoApi | null | undefined;
  readonly settlementGuard: DispatchSettlementGuard;
  private readonly dispatchCallbackChannel: DispatchCallbackDeliveryChannel;
  private readonly failureAlertDeduper = new BoundedNotificationDeduper(512);
  private orphanDispatchSweepInFlight = false;
  private lastOrphanSweepMs = 0;
  private orphanSweepCount = 0;
  private staleDelegationSweepCursor: {
    delegationSettledAt: string;
    threadId: string;
  } | null = null;
  private staleScheduleSweepCursor: {
    lastActivityAt: string;
    threadId: string;
  } | null = null;
  private beforeDeleteBotHook:
    | ((botId: string, paseo: PaseoApi | null | undefined) => void)
    | null = null;
  private dispatchWakeupHooks: {
    onQueued?: (threadId: string, dispatchId: string, nowIso: string) => void;
    onCleared?: (threadId: string, dispatchId: string) => void;
    onPaused?: (
      dispatch: BotDispatchRecord,
      note: string | null,
      paseo: PaseoApi | null | undefined,
      nowIso: string,
    ) => Promise<void> | void;
    onUnavailable?: (
      dispatch: BotDispatchRecord,
      reason: string,
      paseo: PaseoApi | null | undefined,
      nowIso: string,
    ) => Promise<void> | void;
  } | null = null;

  setBeforeDeleteBotHook(
    hook: ((botId: string, paseo: PaseoApi | null | undefined) => void) | null,
  ): void {
    this.beforeDeleteBotHook = hook;
  }

  setDispatchWakeupHooks(
    hooks: {
      onQueued?: (threadId: string, dispatchId: string, nowIso: string) => void;
      onCleared?: (threadId: string, dispatchId: string) => void;
      onPaused?: (
        dispatch: BotDispatchRecord,
        note: string | null,
        paseo: PaseoApi | null | undefined,
        nowIso: string,
      ) => Promise<void> | void;
      onUnavailable?: (
        dispatch: BotDispatchRecord,
        reason: string,
        paseo: PaseoApi | null | undefined,
        nowIso: string,
      ) => Promise<void> | void;
    } | null,
  ): void {
    this.dispatchWakeupHooks = hooks;
  }

  setBotTaskService(service: BotTaskService | undefined): void {
    this.botTaskService = service;
  }

  setRoutingEscalation(service: RoutingEscalationService | undefined): void {
    this.routingEscalation = service;
  }

  constructor(options: BotRuntimeOptions) {
    this.botStore = options.botStore;
    this.memoryStore = options.memoryStore;
    this.secretStore = options.secretStore;
    this.gitConfigurator = options.gitConfigurator;
    this.hubLeaseBroker = options.hubLeaseBroker;
    this.giteaUdsServer = options.giteaUdsServer;
    const strictHosts = (options.giteaStrictHosts ?? [DEFAULT_GITEA_STRICT_HOST])
      .map((h) => h.trim().toLowerCase().replace(/:\d+$/, ""))
      .filter(Boolean);
    this.giteaStrictHosts = new Set(
      strictHosts.length > 0 ? strictHosts : [DEFAULT_GITEA_STRICT_HOST],
    );
    this.getHubUrl = options.getHubUrl ?? (() => null);
    this.gitLeaseOpenTimeoutMs = Math.max(50, options.gitLeaseOpenTimeoutMs ?? 1_500);
    this.modelRouter = options.modelRouter;
    this.routingFailover = options.routingFailover;
    this.routingEscalation = options.routingEscalation;
    this.getHostModelRoutingSettings = options.getHostModelRoutingSettings;
    this.getHostId = options.getHostId;
    this.getRosterMembers = options.getRosterMembers;
    this.usageLedger = options.usageLedger;
    this.botTaskService = options.botTaskService;
    this.triageMonitor = options.triageMonitor;
    this.hostSnapshotService = options.hostSnapshotService ?? new HostSnapshotService();
    this.attributionGuard = options.attributionGuard;
    this.botNotifier = options.botNotifier;
    this.hostSkillRoots = options.hostSkillRoots;
    this.daemonStartedAtMs = options.daemonStartedAtMs ?? Date.now();
    this.getPaseo = options.getPaseo;
    this.settlementGuard = options.settlementGuard ?? createDispatchSettlementGuard();
    this.getScheduler = options.getScheduler;
    this.dispatchCallbackChannel = new DispatchCallbackDeliveryChannel({
      memoryStore: this.memoryStore,
      getPaseo: this.getPaseo,
      timers: options.callbackTimers,
      isAvailable: (paseo) => Boolean((paseo ?? this.getPaseo?.())?.agents?.ref),
      buildMessage: ({ dispatch, textOverride, nowMs }) =>
        this.prepareDispatchCallbackMessage(dispatch, textOverride, nowMs),
      send: async ({ dispatch, text, callbackThreadId, paseo }) => {
        const effectivePaseo = paseo ?? this.getPaseo?.();
        try {
          await this.sendAutomatedMessage(dispatch.sourceBotId, text, effectivePaseo, {
            threadId: callbackThreadId,
            strictThreadId: true,
          });
          return { ok: true };
        } catch (err) {
          const thread = this.memoryStore.getThread(callbackThreadId);
          const ref =
            effectivePaseo?.agents?.ref && thread?.agentId
              ? effectivePaseo.agents.ref(thread.agentId)
              : null;
          return classifyCallbackSendError(err, ref);
        }
      },
      onQueued: (threadId, dispatchId, nowIso) => {
        this.dispatchWakeupHooks?.onQueued?.(threadId, dispatchId, nowIso);
      },
      onCleared: (threadId, dispatchId) => {
        this.dispatchWakeupHooks?.onCleared?.(threadId, dispatchId);
      },
      onDelivered: ({ dispatch, callbackThreadId, nowIso }) => {
        const triggerId = `dispatch:${dispatch.dispatchId}`;
        const summary =
          dispatch.status === "closed"
            ? `Dispatched agent ${dispatch.targetAgentId} closed/archived`
            : `Dispatch callback for agent ${dispatch.targetAgentId} (${dispatch.status})`;
        this.memoryStore.recordTriggerRun(
          {
            runId: `run_${crypto.randomBytes(6).toString("hex")}`,
            botId: dispatch.sourceBotId,
            source: "event",
            triggerId,
            status: "completed",
            summary: settleResultText(summary, { surface: "triggerEventSummary" }) ?? "",
            threadId: callbackThreadId,
            ...(dispatch.taskId ? { taskId: dispatch.taskId } : {}),
            createdAt: nowIso,
          },
          {
            threadId: callbackThreadId,
            settlementStatus: "completed",
            settledAt: nowIso,
          },
        );
      },
      onAttemptFailed: ({ dispatch, callbackThreadId, retryability, reason, nowIso }) => {
        this.memoryStore.recordTriggerRun(
          {
            runId: `run_${crypto.randomBytes(6).toString("hex")}`,
            botId: dispatch.sourceBotId,
            source: "event",
            triggerId: `dispatch:${dispatch.dispatchId}`,
            status: "failed",
            summary: settleResultText(reason, { surface: "triggerEventSummary" }) ?? "",
            ...(callbackThreadId ? { threadId: callbackThreadId } : {}),
            ...(dispatch.taskId ? { taskId: dispatch.taskId } : {}),
            createdAt: nowIso,
          },
          retryability === "permanent"
            ? { settlementStatus: "failed", settledAt: nowIso }
            : undefined,
        );
      },
      onMissingThread: async ({ dispatch, reason }) => {
        const bot = this.botStore.getBot(dispatch.sourceBotId);
        if (bot) {
          await this.notifyMissingDispatchCallbackThread(bot, dispatch, reason);
        }
      },
      onPermanentOrExhaustedFailure: async ({
        dispatch,
        callbackThreadId,
        reason,
        nowIso,
        paseo,
      }) => {
        const target = callbackThreadId
          ? { ...dispatch, sourceThreadId: callbackThreadId }
          : dispatch;
        await this.dispatchWakeupHooks?.onUnavailable?.(target, reason, paseo, nowIso);
        await this.notifyPermanentDispatchCallbackFailure(target, reason);
      },
    });
    this.getPolicies = options.getPolicies;
    this.onWorkspaceAssigned = options.onWorkspaceAssigned;
    this.onPrimaryPersonalBotChanged = options.onPrimaryPersonalBotChanged;
    this.onBrainStateChanged = options.onBrainStateChanged;
    this.executeWorkspaceHandoff = options.executeWorkspaceHandoff;
    this.addWorkspaceHandoffAnnotation = options.addWorkspaceHandoffAnnotation;
  }

  private getMemberTeams(memberId: string | null | undefined): string[] {
    const actor = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
    if (!actor) return [];
    const member = this.getRosterMembers().find((m) => m.id.trim().toLowerCase() === actor);
    return Array.isArray(member?.teams) ? [...member.teams] : [];
  }

  private getHostAdminMemberIds(): readonly string[] {
    return this.getPolicies?.()?.hostAdminMemberIds ?? [];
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
    schedules?: ReadonlyArray<{
      id: string;
      kind: string;
      cronExpr?: string;
      timezone?: string;
      notifyMemberIds?: readonly string[];
    }>,
    options?: {
      existingSchedules?: ReadonlyArray<{ id: string; notifyMemberIds?: readonly string[] }>;
      scope?: "personal" | "team";
      existingScope?: "personal" | "team";
      ownerMemberId?: string | null;
    },
  ): void {
    const roster = this.getRosterMembers();
    const existingById = new Map((options?.existingSchedules ?? []).map((s) => [s.id, s]));
    const transitioningToPersonal =
      options?.scope === "personal" && options?.existingScope !== "personal";
    const botContext = options?.scope
      ? { scope: options.scope, ownerMemberId: options.ownerMemberId }
      : undefined;
    for (const sched of schedules ?? []) {
      if (sched.kind === "cron") {
        const expr = sched.cronExpr?.trim() ?? "";
        if (!expr || !isValidSimpleCronExpr(expr)) {
          throw new Error(`Invalid 5-field cron expression '${expr}' for schedule '${sched.id}'`);
        }
      }
      if (sched.timezone !== undefined) {
        const tz = sched.timezone.trim();
        if (!tz || !isValidIanaTimeZone(tz)) {
          throw new Error(
            `Invalid IANA timezone '${sched.timezone}' for schedule '${sched.id}'. Expected a valid IANA time zone name such as 'Asia/Shanghai' or 'UTC'.`,
          );
        }
      }
      const existingSched = existingById.get(sched.id);
      if (
        existingSched &&
        !transitioningToPersonal &&
        sameNotifyMemberIds(existingSched.notifyMemberIds, sched.notifyMemberIds)
      ) {
        continue;
      }
      assertValidScheduleNotifyMemberIds(sched.notifyMemberIds, roster, sched.id, botContext);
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
    triggeredByMemberId?: string | null;
    triggerSource?: RoutingTriggerSource;
    routingOverride?: { decision: AgentRoutingMetadata; adapted: ProviderParamAdaptResult };
    excludeProviders?: readonly string[];
    plannedProviderOverride?: string | null;
  }): Promise<string | null> {
    const { bot, threadId, title, paseo } = params;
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
      typeof params.triggeredByMemberId === "string" ? params.triggeredByMemberId.trim() : "";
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

    const circuitBreaker =
      this.routingFailover?.getCircuitBreaker() ?? this.modelRouter?.getCircuitBreaker();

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

    if (params.routingOverride) {
      const { decision, adapted } = params.routingOverride;
      const modeCandidates =
        adapted.modeCandidates.length > 0 ? adapted.modeCandidates : [undefined];
      let handle: Awaited<ReturnType<NonNullable<PaseoApi["agents"]>["create"]>> | null = null;
      let appliedMode: string | undefined;
      let lastModeErr: unknown;
      const reservationKey = this.routingFailover
        ? `pending:managed:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
        : null;
      if (reservationKey && this.routingFailover) {
        this.routingFailover.acquireConcurrencySlot(reservationKey, decision.actualProvider, {
          enforceLimit: false,
        });
      }
      try {
        for (let i = 0; i < modeCandidates.length; i += 1) {
          const candidateMode = modeCandidates[i];
          const attemptDecision: AgentRoutingMetadata = { ...decision };
          if (candidateMode) {
            attemptDecision.modeId = candidateMode;
          } else {
            delete attemptDecision.modeId;
          }
          try {
            handle = await paseo.agents.create({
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
            });
            appliedMode = candidateMode;
            break;
          } catch (err) {
            if (!candidateMode || !isUnsupportedModeError(err) || i === modeCandidates.length - 1) {
              throw err;
            }
            lastModeErr = err;
          }
        }
        if (handle && reservationKey && this.routingFailover) {
          this.routingFailover.transferConcurrencySlot(reservationKey, handle.id, {
            snapshot: handle.current?.(),
          });
        }
      } finally {
        if (!handle && reservationKey && this.routingFailover) {
          this.routingFailover.releaseConcurrencySlot(reservationKey);
        }
      }
      if (!handle) {
        throw lastModeErr instanceof Error
          ? lastModeErr
          : new Error("Failed to create relayed managed thread agent");
      }
      return finishWithHandle(handle, decision, appliedMode);
    }

    const hostRoutingEnabled = this.getHostModelRoutingSettings?.()?.enabled !== false;
    const shouldUseRouter =
      Boolean(this.modelRouter) &&
      (params.triggerSource === "scheduled" ||
        params.triggerSource === "background" ||
        hostRoutingEnabled);

    if (shouldUseRouter && this.modelRouter) {
      let normalizedBotSpec: string | undefined;
      if (bot.provider) {
        const split = splitBotProviderSpec(bot.provider, bot.model);
        if (split.provider && split.model) {
          normalizedBotSpec = `${split.provider}/${split.model}`;
        } else {
          normalizedBotSpec = split.provider ?? bot.provider;
        }
      } else if (bot.model && paseo?.providers?.snapshot) {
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
      const triedProviders: string[] = [...(params.excludeProviders ?? [])];
      let plannedProvider: string | null = params.plannedProviderOverride?.trim() || null;
      let lastCreateErr: unknown = null;
      let fallthroughToLegacy = false;

      const triggerSource = params.triggerSource ?? "manual";
      const preferBotExplicitProvider =
        (triggerSource === "manual" || triggerSource === "delegation") &&
        !bot.routingPolicy?.defaultPresetId?.trim() &&
        Boolean(normalizedBotSpec);

      for (let hop = 0; hop <= 2; hop += 1) {
        const routeRes = await this.modelRouter.resolve({
          bot,
          paseo: paseo as never,
          triggerSource,
          leaf: false,
          fallbackDefaultProvider: normalizedBotSpec,
          ...(preferBotExplicitProvider && hop === 0 && normalizedBotSpec
            ? { explicitProvider: normalizedBotSpec }
            : {}),
          ...(triedProviders.length > 0 ? { excludeProviders: triedProviders } : {}),
          ...(plannedProvider ? { plannedProviderOverride: plannedProvider } : {}),
        });
        if (!routeRes.ok) {
          if (hop === 0 && routeRes.reason !== "circuit_open") {
            fallthroughToLegacy = true;
            break;
          }
          throw new Error(
            lastCreateErr instanceof Error
              ? `${routeRes.message} (last error: ${lastCreateErr.message})`
              : routeRes.message,
          );
        }

        if (!plannedProvider) {
          plannedProvider = routeRes.decision.plannedProvider;
        }
        const providerSpec = routeRes.decision.actualProvider;
        const availableModeIds = await this.resolveProviderAvailableModeIds(providerSpec, paseo);
        const modeCandidates: Array<string | undefined> =
          routeRes.adapted.modeStripped ||
          (Array.isArray(availableModeIds) && availableModeIds.length === 0)
            ? [undefined]
            : [
                ...resolveBotAgentModeCandidates(bot.guardrails.writePolicy, availableModeIds),
                undefined,
              ];
        const thinkingOptionId =
          routeRes.adapted.thinkingOptionId ??
          (providerSpec === normalizedBotSpec && !routeRes.adapted.thinkingStripped
            ? bot.thinkingOptionId
            : undefined);

        const reservationKey = this.routingFailover
          ? `pending:managed:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
          : null;
        if (
          reservationKey &&
          this.routingFailover &&
          !this.routingFailover.acquireConcurrencySlot(reservationKey, providerSpec)
        ) {
          triedProviders.push(providerSpec);
          if (hop === 2) {
            throw new Error(
              `Routing concurrency limit reached for all managed thread candidates (${triedProviders.join(", ")}).`,
            );
          }
          continue;
        }
        let handle: Awaited<ReturnType<NonNullable<PaseoApi["agents"]>["create"]>> | null = null;
        let appliedMode: string | undefined;
        let modeErr: unknown = null;
        try {
          for (let i = 0; i < modeCandidates.length; i += 1) {
            const candidateMode = modeCandidates[i];
            const attemptDecision: AgentRoutingMetadata = {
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
            try {
              handle = await paseo.agents.create({
                ...baseRequest,
                metadata: {
                  ...baseMetadata,
                  [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(attemptDecision),
                },
                config: {
                  provider: providerSpec,
                  ...(candidateMode ? { modeId: candidateMode } : {}),
                  ...(thinkingOptionId ? { thinkingOptionId } : {}),
                },
              });
              appliedMode = candidateMode;
              break;
            } catch (err) {
              if (
                !candidateMode ||
                !isUnsupportedModeError(err) ||
                i === modeCandidates.length - 1
              ) {
                modeErr = err;
                break;
              }
              modeErr = err;
            }
          }
          if (handle && reservationKey && this.routingFailover) {
            this.routingFailover.transferConcurrencySlot(reservationKey, handle.id, {
              snapshot: handle.current?.(),
            });
          }
        } finally {
          if (!handle && reservationKey && this.routingFailover) {
            this.routingFailover.releaseConcurrencySlot(reservationKey);
          }
        }

        if (handle) {
          const finalDecision: AgentRoutingMetadata = {
            ...routeRes.decision,
            plannedProvider,
            fallbackUsed: hop > 0 ? true : routeRes.decision.fallbackUsed,
            failoverHops: hop,
            relayDepth: routeRes.decision.relayDepth ?? 0,
            firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
          };
          return finishWithHandle(handle, finalDecision, appliedMode);
        }

        lastCreateErr = modeErr;
        const errClass = classifyFailoverError(modeErr);
        if (errClass.retryable) {
          circuitBreaker?.recordFailure(providerSpec, {
            kind: errClass.kind === "non_retryable" ? "availability" : errClass.kind,
            errorMessage: errClass.errorMessage,
            quotaResetAt: errClass.quotaResetAt,
          });
        }
        if (!errClass.retryable || hop === 2) {
          throw modeErr instanceof Error
            ? modeErr
            : new Error("Failed to create managed thread agent");
        }
        triedProviders.push(providerSpec);
      }

      if (!fallthroughToLegacy) {
        throw lastCreateErr instanceof Error
          ? lastCreateErr
          : new Error("Failed to create managed thread agent");
      }
    }

    const providerSpec = await this.resolveProviderSpec(bot, paseo);
    if (!providerSpec) {
      throw new Error(
        "No available provider found for bot thread creation. Configure a provider or ensure the host reports available providers.",
      );
    }
    const availableModeIds = await this.resolveProviderAvailableModeIds(providerSpec, paseo);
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
      updatedAt: timestamp ?? new Date().toISOString(),
    });
  }

  private alignBotPrimaryAgentId(
    bot: BotDefinition,
    activeThreads?: readonly BotThreadSummary[],
  ): BotDefinition {
    const threads = activeThreads ?? this.memoryStore.listThreads(bot.id);
    const activePrimary = threads.find((thr) => thr.isPrimary) ?? null;
    if (activePrimary) {
      if (bot.primaryAgentId === activePrimary.agentId) {
        return bot;
      }
      try {
        this.syncBotPrimaryAgentId(bot.id, activePrimary.agentId);
      } catch {
        return { ...bot, primaryAgentId: activePrimary.agentId };
      }
      return this.botStore.getBot(bot.id) ?? { ...bot, primaryAgentId: activePrimary.agentId };
    }
    if (bot.primaryAgentId) {
      const tracked = this.memoryStore.getThreadByAgentId(bot.primaryAgentId);
      if (tracked && tracked.botId === bot.id && (tracked.archivedAt || !tracked.isPrimary)) {
        try {
          this.syncBotPrimaryAgentId(bot.id, null);
        } catch {
          return { ...bot, primaryAgentId: null };
        }
        return this.botStore.getBot(bot.id) ?? { ...bot, primaryAgentId: null };
      }
    }
    return bot;
  }

  reconcileBotPrimaryAgentIds(): number {
    let alignedCount = 0;
    for (const bot of this.botStore.listBots()) {
      const aligned = this.alignBotPrimaryAgentId(bot);
      if (aligned.primaryAgentId !== bot.primaryAgentId) {
        alignedCount += 1;
      }
    }
    return alignedCount;
  }

  private getHostTaskAutoArchiveHours(): number {
    const raw = this.getPolicies?.()?.botThreadTaskAutoArchiveHours;
    return typeof raw === "number" && Number.isFinite(raw)
      ? Math.max(0, Math.min(720, Math.trunc(raw)))
      : DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS;
  }

  private async inspectManagedAgentRefreshState(
    agentId: string,
    paseo: PaseoApi | null | undefined,
  ): Promise<{
    deleted: boolean;
    archivedAt: string | null;
    probeStatus: "confirmed_alive" | "confirmed_dead" | "transient_error" | "unavailable";
    errorMessage?: string;
  }> {
    const ref = paseo?.agents?.ref?.(agentId) as
      | { refresh?: () => Promise<{ agent?: { archivedAt?: unknown } | null } | null> }
      | undefined;
    if (typeof ref?.refresh !== "function") {
      return {
        deleted: false,
        archivedAt: null,
        probeStatus: "unavailable",
        errorMessage: "Paseo agents.ref().refresh is unavailable",
      };
    }
    let refreshed: { agent?: { archivedAt?: unknown } | null } | null = null;
    let refreshResolved = false;
    let agentNotFound = false;
    let transientErrorMessage: string | undefined;
    try {
      refreshed = await ref.refresh();
      refreshResolved = true;
    } catch (err) {
      if (isAgentNotFoundError(err)) {
        agentNotFound = true;
      } else {
        transientErrorMessage = err instanceof Error ? err.message : String(err);
      }
    }
    const deleted = agentNotFound || (refreshResolved && (!refreshed || !refreshed.agent));
    if (deleted) {
      return { deleted: true, archivedAt: null, probeStatus: "confirmed_dead" };
    }
    if (transientErrorMessage !== undefined) {
      return {
        deleted: false,
        archivedAt: null,
        probeStatus: "transient_error",
        errorMessage: transientErrorMessage,
      };
    }
    const rawArchivedAt = refreshed?.agent?.archivedAt;
    const archivedAt =
      typeof rawArchivedAt === "string" && rawArchivedAt.trim().length > 0 ? rawArchivedAt : null;
    return {
      deleted: false,
      archivedAt,
      probeStatus: archivedAt ? "confirmed_dead" : "confirmed_alive",
    };
  }

  async reopenThreadIfSoftArchived(params: {
    threadIds: readonly string[];
    expectedBotId?: string;
    allowedReasons: readonly BotThreadArchivedReason[];
    mode: "explicit" | "system";
    probeOnly?: boolean;
    skipProbe?: boolean;
    paseo?: PaseoApi | null;
    nowIso?: string;
  }): Promise<{
    reopenedThreadIds: string[];
    reopenedBotIds: string[];
    paseoArchivedThreadIds: string[];
  }> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const reopenedThreadIds: string[] = [];
    const reopenedBotIdSet = new Set<string>();
    const paseoArchivedThreadIds: string[] = [];
    const uniqueThreadIds = Array.from(
      new Set(params.threadIds.map((id) => id.trim()).filter(Boolean)),
    );

    for (const threadId of uniqueThreadIds) {
      const thread = this.memoryStore.getThread(threadId);
      if (!thread) {
        continue;
      }
      if (params.expectedBotId && thread.botId !== params.expectedBotId) {
        if (params.mode === "explicit") {
          throw new Error(
            `Thread '${threadId}' belongs to bot '${thread.botId}', not '${params.expectedBotId}'.`,
          );
        }
        continue;
      }
      if (!thread.archivedAt) {
        continue;
      }
      if (thread.archivedReason === "paseo_archived") {
        paseoArchivedThreadIds.push(thread.threadId);
        if (params.mode === "explicit") {
          throw new Error(
            `Cannot reopen thread '${thread.threadId}' because its underlying Paseo agent was archived; open a new thread instead.`,
          );
        }
        continue;
      }
      if (!thread.archivedReason || !params.allowedReasons.includes(thread.archivedReason)) {
        continue;
      }

      if (params.skipProbe !== true) {
        const refreshState = await this.inspectManagedAgentRefreshState(
          thread.agentId,
          params.paseo,
        );
        if (refreshState.probeStatus === "confirmed_dead") {
          this.handleManagedAgentArchived(thread.agentId, refreshState.archivedAt ?? nowIso);
          paseoArchivedThreadIds.push(thread.threadId);
          if (params.mode === "explicit") {
            throw new Error(
              `Cannot reopen thread '${thread.threadId}' because its underlying Paseo agent was archived; open a new thread instead.`,
            );
          }
          continue;
        }
        if (refreshState.probeStatus !== "confirmed_alive") {
          // Never flip archived_reason to paseo_archived on unavailable/transient probe errors.
          const detail = refreshState.errorMessage ?? refreshState.probeStatus;
          if (params.mode === "explicit") {
            throw new Error(
              `Unable to verify Paseo agent status for thread '${thread.threadId}' right now (${detail}); please retry.`,
            );
          }
          console.warn(
            `[TeamCollab] Skipping automatic reopen of thread '${thread.threadId}' because agent probe returned '${refreshState.probeStatus}': ${detail}`,
          );
          continue;
        }
      }

      if (params.probeOnly === true) {
        continue;
      }

      const res = this.memoryStore.reopenSoftArchivedThread(thread.threadId, {
        allowedReasons: params.allowedReasons,
        timestamp: nowIso,
      });
      if (res.reopened) {
        reopenedThreadIds.push(thread.threadId);
        reopenedBotIdSet.add(thread.botId);
      }
    }

    return {
      reopenedThreadIds,
      reopenedBotIds: Array.from(reopenedBotIdSet),
      paseoArchivedThreadIds,
    };
  }

  reopenSoftArchivedThreadOnLiveTurn(botId: string, threadId: string): boolean {
    const res = this.memoryStore.reopenSoftArchivedThread(threadId, {
      allowedReasons: ["tasks_completed", "user", "auto_stale"],
    });
    return res.reopened;
  }

  private async reloadManagedAgentIfIdle(
    agentId: string,
    paseo: PaseoApi | null | undefined,
  ): Promise<void> {
    const ref = paseo?.agents?.ref?.(agentId) as
      | {
          current?: () => {
            status?: unknown;
            waitingOn?: unknown;
            localWaitingOn?: unknown;
            backgroundWork?: { count?: unknown };
          } | null;
          refresh?: () => Promise<{
            agent?: {
              status?: unknown;
              waitingOn?: unknown;
              localWaitingOn?: unknown;
              backgroundWork?: { count?: unknown };
            } | null;
          } | null>;
          backgroundWork?: { list?: () => Promise<Array<{ status?: string }>> };
          reload?: () => Promise<unknown>;
        }
      | undefined;
    if (!ref || typeof ref.reload !== "function") {
      return;
    }
    try {
      const refreshed = await ref.refresh?.().catch(() => null);
      const snap = refreshed?.agent ?? ref.current?.() ?? null;
      if (!snap) {
        return;
      }
      const bgCount =
        snap?.backgroundWork && typeof snap.backgroundWork === "object"
          ? toNonNegCount(snap.backgroundWork.count)
          : 0;
      if (
        snap?.status === "running" ||
        toNonNegCount(snap?.waitingOn) > 0 ||
        toNonNegCount(snap?.localWaitingOn) > 0 ||
        bgCount > 0
      ) {
        return;
      }
      if (typeof ref.backgroundWork?.list === "function") {
        const items = await ref.backgroundWork.list().catch(() => []);
        const hasActiveBg =
          Array.isArray(items) &&
          items.some((item) => {
            const st = typeof item?.status === "string" ? item.status.trim().toLowerCase() : "";
            return (
              st !== "completed" &&
              st !== "failed" &&
              st !== "canceled" &&
              st !== "cancelled" &&
              st !== "stopped" &&
              st !== "done" &&
              st !== "exited"
            );
          });
        if (hasActiveBg) {
          return;
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        ref.reload(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1_500);
        }),
      ]).finally(() => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      });
    } catch {
      // Best-effort agent prompt/tool refresh on idle agent
    }
  }

  private async createReplacementHumanThread(params: {
    bot: BotDefinition;
    actorMemberId: string | null | undefined;
    title?: string;
    paseo: PaseoApi | null | undefined;
    reasonContext: string;
    triggerSource?: RoutingTriggerSource;
  }): Promise<BotThreadSummary> {
    const activeThreads = this.memoryStore.listThreads(params.bot.id);
    const allThreads = this.memoryStore.listThreads(params.bot.id, { includeArchived: true });
    const threadId = this.generateUniqueThreadId("thr");
    const explicitTitle = typeof params.title === "string" ? params.title.trim() : "";
    const baseTitle = explicitTitle || `${params.bot.name} · #${allThreads.length + 1}`;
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
    const replacementCreator =
      params.actorMemberId?.trim() ||
      (params.bot.scope === "team" ? null : params.bot.ownerMemberId);
    const createdAgentId = await this.createManagedThreadAgent({
      bot: params.bot,
      threadId,
      title,
      paseo: params.paseo,
      triggeredByMemberId: replacementCreator,
      triggerSource: params.triggerSource,
    });
    if (!createdAgentId) {
      throw new Error(
        `Failed to create replacement thread '${title}' (${threadId}) for bot '${params.bot.id}' (${params.reasonContext}): Paseo agents.create returned no agent ID`,
      );
    }
    const now = new Date().toISOString();
    const record: BotThreadSummary = {
      threadId,
      botId: params.bot.id,
      agentId: createdAgentId,
      title,
      isPrimary: false,
      kind: "human",
      titleSource: explicitTitle ? "user" : "auto",
      createdByMemberId: replacementCreator,
      createdAt: now,
      lastActivityAt: now,
    };
    this.memoryStore.upsertThread(record);
    return record;
  }

  private async ensureThreadAgent(params: {
    bot: BotDefinition;
    requestedThreadId?: string;
    actorMemberId: string | null | undefined;
    paseo: PaseoApi | null | undefined;
    reopenSoftArchived?: boolean;
    allowArchivedFallback?: boolean;
    fallbackThreadTitle?: string;
    strictThreadId?: boolean;
    triggerSource?: RoutingTriggerSource;
  }): Promise<BotThreadSummary> {
    const { bot, requestedThreadId, actorMemberId, paseo } = params;
    const threads = this.memoryStore.listThreads(bot.id);
    if (requestedThreadId) {
      const matched = threads.find((t) => t.threadId === requestedThreadId);
      if (matched) {
        return matched;
      }
      const archived = this.memoryStore.getThread(requestedThreadId);
      if (params.allowArchivedFallback) {
        if (
          archived &&
          archived.botId === bot.id &&
          archived.archivedAt &&
          archived.archivedReason === "tasks_completed" &&
          params.reopenSoftArchived
        ) {
          const reopenRes = await this.reopenThreadIfSoftArchived({
            threadIds: [archived.threadId],
            expectedBotId: bot.id,
            allowedReasons: ["tasks_completed"],
            mode: "system",
            paseo,
          });
          if (reopenRes.reopenedThreadIds.includes(archived.threadId)) {
            return this.memoryStore.getThread(archived.threadId) ?? archived;
          }
        }
        const reasonContext =
          archived && archived.botId === bot.id
            ? `source thread '${requestedThreadId}' archived (${archived.archivedReason ?? "unknown"})`
            : `source thread '${requestedThreadId}' unavailable`;
        return this.createReplacementHumanThread({
          bot,
          actorMemberId,
          title: params.fallbackThreadTitle?.trim() || archived?.title?.trim(),
          paseo,
          reasonContext,
          triggerSource: params.triggerSource,
        });
      }
      if (archived && archived.botId === bot.id && archived.archivedAt) {
        if (archived.archivedReason === "paseo_archived") {
          throw new Error(
            `Cannot send message to thread '${archived.threadId}' because its underlying Paseo agent was archived; open a new thread instead.`,
          );
        }
        if (params.reopenSoftArchived) {
          await this.reopenThreadIfSoftArchived({
            threadIds: [archived.threadId],
            expectedBotId: bot.id,
            allowedReasons: ["tasks_completed", "user", "auto_stale"],
            mode: "explicit",
            paseo,
          });
          return this.memoryStore.getThread(archived.threadId) ?? archived;
        }
      }
      if (params.strictThreadId) {
        throw new Error(
          `Target thread '${requestedThreadId}' is archived or unavailable for bot '${bot.id}'; refusing to fall back to primary thread.`,
        );
      }
    }
    const primary = threads.find((t) => t.isPrimary);
    if (primary) {
      return primary;
    }
    const recentHuman = this.memoryStore.findLatestActiveHumanThread(bot.id);
    if (recentHuman) {
      return recentHuman;
    }

    const threadId = `thr_${crypto.randomBytes(6).toString("hex")}`;
    const title = bot.scope === "team" ? `${bot.name} · Team` : `${bot.name}`;
    const threadCreator =
      actorMemberId?.trim() || (bot.scope === "team" ? null : bot.ownerMemberId);
    const createdAgentId = await this.createManagedThreadAgent({
      bot,
      threadId,
      title,
      paseo,
      triggeredByMemberId: threadCreator,
      triggerSource: params.triggerSource,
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
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: threadCreator,
      createdAt: now,
      lastActivityAt: now,
    };
    this.memoryStore.upsertThread(record);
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
    const taskClosures: Map<string, ThreadTaskClosureRecord> =
      rawThreads.length > 0
        ? this.memoryStore.queryThreadTaskClosures(rawThreads.map((t) => t.threadId))
        : new Map<string, ThreadTaskClosureRecord>();
    const hostDefaultHours = this.getHostTaskAutoArchiveHours();
    const cooldownHours = resolveEffectiveTaskAutoArchiveHours(bot.guardrails, hostDefaultHours);
    const botById =
      taskClosures.size > 0 ? new Map(this.botStore.listBots().map((b) => [b.id, b])) : null;
    const tombstones = taskClosures.size > 0 ? this.memoryStore.listBotTombstones() : null;
    const actorTeams = taskClosures.size > 0 ? this.getMemberTeams(actorMemberId) : [];
    const canViewTaskBot = (ownerBotId: string): boolean => {
      if (!botById || !tombstones) return false;
      const target = botById.get(ownerBotId);
      if (target) {
        return canMemberViewBot(target, actorMemberId, actorTeams);
      }
      const tombstone = tombstones.get(ownerBotId);
      if (!tombstone) return false;
      return canMemberViewBot(
        {
          scope: tombstone.scope,
          ownerMemberId: tombstone.ownerMemberId,
          teamSlug: tombstone.teamSlug,
          maintainerMemberIds: tombstone.maintainerMemberIds,
        },
        actorMemberId,
        actorTeams,
      );
    };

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
      const threadKind = resolveBotThreadKind(thread);
      const isHumanThread = threadKind === "human";
      const st = liveStates?.get(thread.agentId);
      const pendingPermissions = st?.pendingPermissions ?? 0;
      const waitingOnCount = Math.max(
        st?.waitingOn ?? 0,
        st?.localWaitingOn ?? 0,
        st?.backgroundWorkCount ?? 0,
      );
      const isLiveRunning = isLiveAgentBusy(st);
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
      } else if (isCompletedUnread && isHumanThread) {
        liveStatus = "unread";
      }

      const countsAsUnread =
        liveStatus === "unread" ||
        liveStatus === "needs_input" ||
        (liveStatus === "error" && isCompletedUnread);

      if (pendingPermissions > 0) {
        pendingPermissionTotal += pendingPermissions;
      } else if (isAttentionPermission) {
        pendingPermissionTotal += 1;
      }
      delegatedRunningCount += waitingOnCount;
      if (countsAsUnread) {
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

      let effectiveThread = thread;
      if (
        st?.title &&
        !thread.isPrimary &&
        isHumanThread &&
        (thread.titleSource === "auto" || thread.titleSource === "default")
      ) {
        effectiveThread =
          this.maybeAdoptHostThreadTitle({
            bot,
            thread,
            hostTitle: st.title,
          }) ?? thread;
      }

      let taskSummary: BotThreadTaskSummary | undefined;
      const closure = taskClosures.get(effectiveThread.threadId);
      if (closure && closure.totalCount > 0) {
        const lifecycleState = deriveBotTaskThreadLifecycleState({
          thread: { ...effectiveThread, kind: threadKind },
          allTasksTerminal: closure.allTasksTerminal,
        });
        const readyToArchive = lifecycleState === "ready_to_archive";
        const cooldownBaseAt = closure.allTasksTerminal
          ? pickLaterIsoTimestamp(closure.lastTaskActivityAt, effectiveThread.lastActivityAt)
          : null;
        const autoArchiveAt = readyToArchive
          ? computeThreadAutoArchiveAt(cooldownBaseAt, cooldownHours)
          : null;
        const pauseBlock = readyToArchive
          ? this.getThreadAutoArchiveBlockReason(
              { ...effectiveThread, kind: threadKind },
              liveStates,
              { respectPin: true, respectAsksUser: true },
            )
          : null;
        const visibleDirectTasks: BotThreadTaskBrief[] = closure.directTasks
          .filter((t) => canViewTaskBot(t.ownerBotId))
          .slice(0, 8)
          .map((t) => ({
            taskId: t.taskId,
            title: t.title,
            status: t.status,
            ownerBotId: t.ownerBotId,
            isDirect: true,
          }));
        taskSummary = {
          totalCount: closure.totalCount,
          activeCount: closure.activeCount,
          terminalCount: closure.terminalCount,
          allTasksTerminal: closure.allTasksTerminal,
          readyToArchive,
          cooldownBaseAt,
          cooldownHours,
          autoArchiveAt,
          autoArchivePausedReason: pauseBlock && pauseBlock !== "exempt" ? pauseBlock : null,
          directTasks: visibleDirectTasks,
        };
      }

      return {
        ...effectiveThread,
        kind: threadKind,
        liveStatus,
        unread: countsAsUnread,
        pendingPermissions,
        waitingOnCount,
        ...(taskSummary ? { taskSummary } : {}),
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
    precomputedTaskCounts?: {
      activeTaskCount: number;
      driftAlertTaskCount: number;
      pendingConfirmTaskCount?: number;
      waitingPermissionTaskCount?: number;
    },
  ): Promise<BotRuntimeSummary> {
    const rawThreads = this.memoryStore.listThreads(bot.id);
    const alignedBot = this.alignBotPrimaryAgentId(bot, rawThreads);
    const avatarDataUri =
      alignedBot.avatar.kind === "image" ? this.botStore.readAvatarDataUri(alignedBot.id) : null;

    let liveStates = agentStates;
    if (!liveStates && paseo?.agents?.list && rawThreads.length > 0) {
      liveStates = await this.fetchLiveAgentStatusMap(paseo);
    }

    const evaluated = this.evaluateThreadsAndRuntimeStatus(
      alignedBot,
      actorMemberId,
      rawThreads,
      liveStates,
    );

    const taskCounts =
      precomputedTaskCounts ??
      (this.botTaskService
        ? (await this.botTaskService.getBotTaskSummaryCountsMap([bot.id], paseo)).get(bot.id)
        : undefined);

    return {
      bot: alignedBot,
      hostId: this.getHostId(),
      avatarDataUri,
      status: evaluated.status,
      unreadCount: evaluated.unreadCount,
      activeThreadCount: evaluated.threads.length,
      delegatedRunningCount: evaluated.delegatedRunningCount,
      pendingEvolutionCount: evaluated.pendingEvolutionCount,
      needsInputCount: evaluated.needsInputCount,
      unreadThreadCount: evaluated.unreadThreadCount,
      ...(taskCounts
        ? {
            activeTaskCount: taskCounts.activeTaskCount,
            driftAlertTaskCount: taskCounts.driftAlertTaskCount,
            ...(taskCounts.pendingConfirmTaskCount !== undefined
              ? { pendingConfirmTaskCount: taskCounts.pendingConfirmTaskCount }
              : {}),
            ...(taskCounts.waitingPermissionTaskCount !== undefined
              ? { waitingPermissionTaskCount: taskCounts.waitingPermissionTaskCount }
              : {}),
          }
        : {}),
      threads: evaluated.threads,
      canEdit: canMemberEditBot(alignedBot, actorMemberId),
    };
  }

  private async fetchLiveAgentStatusMap(
    paseo: PaseoApi | null | undefined,
    options?: { throwOnError?: boolean },
  ): Promise<Map<string, LiveAgentState>> {
    const { map } = await this.fetchLiveAgentStatusSnapshot(paseo, options);
    return map;
  }

  private async fetchLiveAgentStatusSnapshot(
    paseo: PaseoApi | null | undefined,
    options?: { throwOnError?: boolean; includeArchived?: boolean; forceRefresh?: boolean },
  ): Promise<{ map: Map<string, LiveAgentState>; complete: boolean }> {
    const map = new Map<string, LiveAgentState>();
    const snapshot = await this.hostSnapshotService.getLiveAgentsSnapshot(paseo, {
      throwOnError: options?.throwOnError,
      includeArchived: options?.includeArchived,
      forceRefresh: options?.forceRefresh,
      maxPages: MAX_HOST_LIST_MAX_PAGES,
    });
    if (!snapshot) {
      return { map, complete: false };
    }
    for (const ag of snapshot.entries) {
      map.set(ag.id, toLiveAgentState(ag));
    }
    return { map, complete: snapshot.complete };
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
    const taskCountsMap =
      visible.length > 0 && this.botTaskService
        ? await this.botTaskService.getBotTaskSummaryCountsMap(
            visible.map((b) => b.id),
            paseo,
          )
        : null;
    const summaries = await Promise.all(
      visible.map((bot) =>
        this.buildSummary(bot, actorMemberId, paseo, liveMap, taskCountsMap?.get(bot.id)),
      ),
    );
    return {
      hostId: this.getHostId(),
      bots: summaries,
    };
  }

  async getBotInbox(
    input: Partial<TeamCollabBotsInboxInput> | undefined,
    paseo: PaseoApi | null | undefined,
  ): Promise<TeamCollabBotsInboxOutput> {
    const hostId = this.getHostId();
    const actorMemberId = input?.actorMemberId ?? null;
    const sinceHours = Math.max(1, Math.min(72, Math.trunc(input?.sinceHours ?? 24)));
    const sinceIso = new Date(Date.now() - sinceHours * 3_600_000).toISOString();

    const memberTeams = this.getMemberTeams(actorMemberId);
    const visible = this.botStore
      .listBots()
      .filter((bot) => canMemberViewBot(bot, actorMemberId, memberTeams));

    if (visible.length === 0) {
      return { hostId, pendingEvolution: [], needsInput: [], activities: [] };
    }

    const botById = new Map(visible.map((bot) => [bot.id, bot]));
    const botIds = visible.map((bot) => bot.id);
    const liveStates = await this.fetchLiveAgentStatusMap(paseo);

    const activeThreadsByBot = new Map<string, BotThreadSummary[]>();
    const activeThreadIdSetByBot = new Map<string, Set<string>>();
    const needsInputRaw: BotInboxNeedsInputItem[] = [];

    for (const bot of visible) {
      const rawThreads = this.memoryStore.listThreads(bot.id);
      const evaluated = this.evaluateThreadsAndRuntimeStatus(
        bot,
        actorMemberId,
        rawThreads,
        liveStates,
      );
      activeThreadsByBot.set(bot.id, evaluated.threads);
      activeThreadIdSetByBot.set(bot.id, new Set(evaluated.threads.map((thr) => thr.threadId)));

      for (const thr of evaluated.threads) {
        if (
          thr.liveStatus === "waiting_permission" ||
          thr.liveStatus === "needs_input" ||
          thr.liveStatus === "error"
        ) {
          needsInputRaw.push({
            botId: bot.id,
            botName: bot.name,
            threadId: thr.threadId,
            threadTitle: thr.title,
            status: thr.liveStatus,
            pendingPermissions: thr.pendingPermissions ?? 0,
            lastActivityAt: thr.lastActivityAt,
          });
        }
      }
    }

    const severityRank = (status: BotInboxNeedsInputItem["status"]): number => {
      if (status === "waiting_permission") return 0;
      if (status === "needs_input") return 1;
      return 2;
    };
    needsInputRaw.sort((a, b) => {
      const sevDiff = severityRank(a.status) - severityRank(b.status);
      if (sevDiff !== 0) return sevDiff;
      return b.lastActivityAt.localeCompare(a.lastActivityAt);
    });
    const needsInput = needsInputRaw.slice(0, 200);

    const pendingEvolution = this.memoryStore
      .listPendingEvolutionSummariesForBots(botIds, 200)
      .map((item) => ({
        ...item,
        botName: botById.get(item.botId)?.name ?? item.botId,
      }))
      .slice(0, 200);

    const delegations = this.memoryStore.listRecentDelegationsForBots(botIds, sinceIso, 100);
    const triggerRuns = this.memoryStore.listRecentTriggerRunsForBots(botIds, sinceIso, 100);

    const delegationActivities: BotInboxActivityItem[] = delegations.map((del) => {
      const botName = botById.get(del.botId)?.name ?? del.botId;
      const activeIds = activeThreadIdSetByBot.get(del.botId);
      const summaryText =
        settleResultText(del.resultSummary?.trim() || del.taskSummary, {
          surface: "triggerEventSummary",
        }) ?? "";
      return {
        id: del.delegationId,
        botId: del.botId,
        botName,
        kind: "delegation",
        status: del.status,
        summary: summaryText,
        at: del.completedAt || del.updatedAt || del.createdAt,
        threadId: activeIds?.has(del.botThreadId) ? del.botThreadId : null,
        triggerRunId: null,
      };
    });

    const triggerActivities: BotInboxActivityItem[] = triggerRuns.map((run) => {
      const bot = botById.get(run.botId);
      const botName = bot?.name ?? run.botId;
      let kind: BotInboxActivityKind = "event";
      if (run.source === "schedule") {
        kind = "schedule";
      } else if (run.source === "manual") {
        kind = "manual";
      }

      let resolvedThreadId: string | null = null;
      const activeIds = activeThreadIdSetByBot.get(run.botId);
      const botThreads = activeThreadsByBot.get(run.botId) ?? [];
      if (run.threadId && activeIds?.has(run.threadId)) {
        resolvedThreadId = run.threadId;
      } else if (run.delivery === "primary_fallback") {
        resolvedThreadId = pickPrimaryBotThreadId(botThreads) ?? null;
      } else if (kind === "schedule" && run.triggerId) {
        const sched = bot?.schedules.find((s) => s.id === run.triggerId);
        const usesDedicated = !sched || (sched.threadMode ?? "dedicated") === "dedicated";
        const rotation = sched?.threadRotation ?? "none";
        if (usesDedicated && rotation === "none") {
          const deterministicId = computeDedicatedScheduleThreadId(run.botId, run.triggerId);
          const dedicatedTitle = sched ? buildScheduleThreadTitle(sched.name) : null;
          const matched = botThreads.find(
            (thr) =>
              thr.threadId === deterministicId ||
              (dedicatedTitle !== null && thr.title === dedicatedTitle),
          );
          if (matched) {
            resolvedThreadId = matched.threadId;
          }
        } else if (usesDedicated && rotation === "daily" && sched) {
          const runMs = Date.parse(run.createdAt);
          const dateKey = formatScheduleDateKeyInTimeZone(
            Number.isFinite(runMs) ? runMs : Date.now(),
            sched.timezone,
          );
          const dailyId = computeDailyScheduleThreadId(run.botId, run.triggerId, dateKey);
          const dailyTitle = buildScheduleThreadTitle(sched.name, dateKey);
          const matched = botThreads.find(
            (thr) =>
              thr.threadId === dailyId ||
              (resolveBotThreadKind(thr) === "schedule" && thr.title === dailyTitle),
          );
          if (matched) {
            resolvedThreadId = matched.threadId;
          }
        }
      } else if (kind === "event" && run.triggerId) {
        const sub = bot?.eventSubscriptions.find((s) => s.id === run.triggerId);
        const usesDedicated = !sub || (sub.threadMode ?? "dedicated") === "dedicated";
        const rotation = sub?.threadRotation ?? "none";
        if (usesDedicated && rotation === "none") {
          const deterministicId = computeDedicatedEventThreadId(run.botId, run.triggerId);
          const dedicatedTitle = sub ? buildEventThreadTitle(sub.id, sub.eventKind) : null;
          const matched = botThreads.find(
            (thr) =>
              thr.threadId === deterministicId ||
              (dedicatedTitle !== null &&
                resolveBotThreadKind(thr) === "schedule" &&
                thr.title === dedicatedTitle),
          );
          if (matched) {
            resolvedThreadId = matched.threadId;
          }
        } else if (usesDedicated && rotation === "daily" && sub) {
          const runMs = Date.parse(run.createdAt);
          const dateKey = formatScheduleDateKeyInTimeZone(
            Number.isFinite(runMs) ? runMs : Date.now(),
          );
          const dailyId = computeDailyEventThreadId(run.botId, run.triggerId, dateKey);
          const dailyTitle = buildEventThreadTitle(sub.id, sub.eventKind, dateKey);
          const matched = botThreads.find(
            (thr) =>
              thr.threadId === dailyId ||
              (resolveBotThreadKind(thr) === "schedule" && thr.title === dailyTitle),
          );
          if (matched) {
            resolvedThreadId = matched.threadId;
          }
        }
      }

      return {
        id: run.runId,
        botId: run.botId,
        botName,
        kind,
        status: run.status,
        summary: run.summary,
        ...(run.delivery ? { delivery: run.delivery } : {}),
        ...(run.fallbackReason ? { fallbackReason: run.fallbackReason } : {}),
        at: run.createdAt,
        threadId: resolvedThreadId,
        triggerRunId: run.runId,
      };
    });

    const activities = [...delegationActivities, ...triggerActivities]
      .sort((a, b) => {
        const timeCmp = b.at.localeCompare(a.at);
        if (timeCmp !== 0) return timeCmp;
        return b.id.localeCompare(a.id);
      })
      .slice(0, 100);

    return {
      hostId,
      pendingEvolution,
      needsInput,
      activities,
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
    locale?: string,
  ): Promise<{ ok: boolean; summary: BotRuntimeSummary }> {
    const actorMemberId = input.actorMemberId.trim();
    const requestedId = input.id?.trim();
    const botId = requestedId || slugifyBotId(input.name, input.templateId);
    if (this.botStore.getBot(botId)) {
      throw new Error(`Bot '${botId}' already exists`);
    }

    const resolvedSchedules = input.enablePeriodicLearning
      ? [buildDefaultLearningSchedule({ id: botId, name: input.name, scope: input.scope }, locale)]
      : (input.schedules ?? []);
    this.assertValidSchedules(resolvedSchedules, {
      scope: input.scope,
      ownerMemberId: actorMemberId,
    });

    const template = getBotStarterTemplate(input.templateId);
    const now = new Date().toISOString();
    const avatar: BotAvatar = input.avatar ?? buildStarterAvatar(input.templateId);
    const resolvedDescription = input.description ?? template?.summaryZh;
    const normalizedSpec = splitBotProviderSpec(input.provider, input.model);

    this.saveBotSecretsMap(input.inlineSecretValues, `bot:${botId}:`);

    const nextIsPrimaryPersonalBot =
      input.scope === "personal" ? Boolean(input.isPrimaryPersonalBot) : false;

    const nextTeamSlug = input.scope === "team" ? (input.teamSlug ?? null) : null;
    const rawKnowledgePolicy = input.knowledgePolicy ?? cloneDefaultBotKnowledgePolicy();
    const validatedTeamSlugs = validateBotKnowledgePolicyForWrite({
      scope: input.scope,
      teamSlug: nextTeamSlug,
      ownerMemberId: actorMemberId,
      knowledgePolicy: rawKnowledgePolicy,
      roster: this.getRosterMembers(),
    });
    const knowledgePolicy = {
      ...rawKnowledgePolicy,
      teamSlugs: validatedTeamSlugs,
    };

    const bot: BotDefinition = {
      id: botId,
      name: input.name,
      ...(input.shortName ? { shortName: input.shortName } : {}),
      ...(resolvedDescription ? { description: resolvedDescription } : {}),
      templateId: input.templateId,
      avatar,
      scope: input.scope,
      ownerMemberId: actorMemberId,
      teamSlug: nextTeamSlug,
      maintainerMemberIds: input.maintainerMemberIds ?? [],
      primaryAgentId: null,
      ...(normalizedSpec.provider ? { provider: normalizedSpec.provider } : {}),
      ...(normalizedSpec.provider && normalizedSpec.model ? { model: normalizedSpec.model } : {}),
      ...(normalizedSpec.provider && input.thinkingOptionId?.trim()
        ? { thinkingOptionId: input.thinkingOptionId.trim() }
        : {}),
      memoryPolicy: input.memoryPolicy ?? { ...DEFAULT_BOT_MEMORY_POLICY },
      knowledgePolicy,
      mcpBindings: input.mcpBindings ?? [],
      enabledHostSkillIds: input.enabledHostSkillIds ?? [],
      enabledBuiltinToolGroups:
        input.enabledBuiltinToolGroups ??
        (template ? [...template.recommendedToolGroups] : ["orchestration"]),
      webhooks: input.webhooks ?? [],
      schedules: resolvedSchedules,
      eventSubscriptions: input.eventSubscriptions ?? [],
      guardrails: input.guardrails ?? { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
      ...(input.autoAttachToAgents ? { autoAttachToAgents: input.autoAttachToAgents } : {}),
      ...(input.defaultAttachmentRole
        ? { defaultAttachmentRole: input.defaultAttachmentRole }
        : {}),
      planGateEnabled: input.planGateEnabled ?? true,
      hidden: nextIsPrimaryPersonalBot ? false : Boolean(input.hidden ?? false),
      isPrimaryPersonalBot: nextIsPrimaryPersonalBot,
      allowedDelegateBotIds: sanitizeAllowedDelegateBotIds(input.allowedDelegateBotIds, botId),
      ...(input.routingPolicy ? { routingPolicy: input.routingPolicy } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const initialSoul =
      input.soulMarkdown ??
      template?.defaultSoulMarkdown ??
      `# Soul: ${bot.name}\n\nYou are ${bot.name}, a specialized Team Collab bot.`;
    const initialAgents = input.agentsMarkdown ?? getDefaultAgentsMarkdown(input.templateId);
    const initialCoreMemory = input.coreMemoryMarkdown ?? "";

    this.botStore.ensureBotDir(bot.id, initialSoul, initialCoreMemory, initialAgents);
    if (input.userMarkdown !== undefined && input.userMarkdown.trim().length > 0) {
      this.botStore.writeUserOverride(bot.id, input.userMarkdown);
    }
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

    this.botStore.upsertBotWithPrimaryExclusivity(bot);
    this.memoryStore.clearBotTombstone(bot.id);
    if (bot.scope === "personal" && bot.isPrimaryPersonalBot === true) {
      this.onPrimaryPersonalBotChanged?.({
        memberId: bot.ownerMemberId,
        primaryBotKey: makeBotDockKey(this.getHostId(), bot.id),
        updatedAt: bot.updatedAt,
        clearedBotKey: null,
      });
    }

    // Best-effort eager primary agent creation; falls back to lazy creation on first send.
    try {
      const threadId = `thr_${crypto.randomBytes(6).toString("hex")}`;
      const title = bot.scope === "team" ? `${bot.name} · Team` : bot.name;
      const agentId = await this.createManagedThreadAgent({
        bot,
        threadId,
        title,
        paseo,
        triggeredByMemberId: actorMemberId,
      });
      if (agentId) {
        const updatedBot: BotDefinition = {
          ...bot,
          primaryAgentId: agentId,
          updatedAt: new Date().toISOString(),
        };
        this.botStore.upsertBotWithPrimaryExclusivity(updatedBot);
        this.memoryStore.upsertThread({
          threadId,
          botId: bot.id,
          agentId,
          title,
          isPrimary: true,
          createdByMemberId: actorMemberId,
          createdAt: now,
          lastActivityAt: now,
        });
        return {
          ok: true,
          summary: await this.buildSummary(updatedBot, actorMemberId, paseo),
        };
      }
    } catch {
      // Leave primaryAgentId null when provider isn't configured yet
    }

    return {
      ok: true,
      summary: await this.buildSummary(bot, actorMemberId, paseo),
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
    const nextScope = input.scope ?? existing.scope;
    const schedulesToValidate =
      input.schedules ??
      (nextScope === "personal" && existing.scope !== "personal" ? existing.schedules : undefined);
    this.assertValidSchedules(schedulesToValidate, {
      existingSchedules: existing.schedules,
      scope: nextScope,
      existingScope: existing.scope,
      ownerMemberId: existing.ownerMemberId,
    });

    this.saveBotSecretsMap(input.inlineSecretValues, `bot:${existing.id}:`);

    if (input.avatar && input.avatar.kind !== "image" && existing.avatar.kind === "image") {
      this.botStore.saveAvatarDataUri(existing.id, null);
    }

    const candidateTeamSlug = input.teamSlug !== undefined ? input.teamSlug : existing.teamSlug;
    const nextTeamSlug = nextScope === "team" ? candidateTeamSlug : null;
    let nextIsPrimaryPersonalBot = false;
    if (nextScope === "personal") {
      nextIsPrimaryPersonalBot =
        input.isPrimaryPersonalBot !== undefined
          ? Boolean(input.isPrimaryPersonalBot)
          : Boolean(existing.isPrimaryPersonalBot);
    }
    let nextHidden = false;
    if (!nextIsPrimaryPersonalBot) {
      nextHidden = input.hidden !== undefined ? Boolean(input.hidden) : Boolean(existing.hidden);
    }
    const nextAllowedDelegateBotIds =
      input.allowedDelegateBotIds !== undefined
        ? sanitizeAllowedDelegateBotIds(input.allowedDelegateBotIds, existing.id)
        : sanitizeAllowedDelegateBotIds(existing.allowedDelegateBotIds, existing.id);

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

    let nextRoutingPolicy = existing.routingPolicy;
    if (input.routingPolicy === null) {
      nextRoutingPolicy = undefined;
    } else if (input.routingPolicy !== undefined) {
      nextRoutingPolicy = input.routingPolicy;
    }

    const rawKnowledgePolicy =
      input.knowledgePolicy ?? existing.knowledgePolicy ?? cloneDefaultBotKnowledgePolicy();
    let validatedKnowledgePolicy = rawKnowledgePolicy;
    if (input.knowledgePolicy !== undefined) {
      const validatedTeamSlugs = validateBotKnowledgePolicyForWrite({
        scope: nextScope,
        teamSlug: nextTeamSlug,
        ownerMemberId: existing.ownerMemberId,
        knowledgePolicy: rawKnowledgePolicy,
        roster: this.getRosterMembers(),
      });
      validatedKnowledgePolicy = {
        ...rawKnowledgePolicy,
        teamSlugs: validatedTeamSlugs,
      };
    } else if (nextScope === "team") {
      const botTeam = typeof nextTeamSlug === "string" ? nextTeamSlug.trim().toLowerCase() : "";
      const existingSlugs = rawKnowledgePolicy.teamSlugs ?? [];
      if (!botTeam && existingSlugs.length > 0) {
        validatedKnowledgePolicy = { ...rawKnowledgePolicy, teamSlugs: [] };
      } else if (botTeam && existingSlugs.some((slug) => slug.trim().toLowerCase() !== botTeam)) {
        validatedKnowledgePolicy = {
          ...rawKnowledgePolicy,
          teamSlugs: existingSlugs.filter((slug) => slug.trim().toLowerCase() === botTeam),
        };
      }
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
      knowledgePolicy: validatedKnowledgePolicy,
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
      hidden: nextHidden,
      isPrimaryPersonalBot: nextIsPrimaryPersonalBot,
      allowedDelegateBotIds: nextAllowedDelegateBotIds,
      ...(nextRoutingPolicy !== undefined ? { routingPolicy: nextRoutingPolicy } : {}),
      updatedAt: new Date().toISOString(),
    };

    if (input.shortName === null) delete nextBot.shortName;
    if (input.description === null) delete nextBot.description;
    if (input.routingPolicy === null) delete nextBot.routingPolicy;
    if (!nextProvider) delete nextBot.provider;
    if (!nextModel) delete nextBot.model;
    if (!nextThinkingOptionId) delete nextBot.thinkingOptionId;

    const wasPrimary = existing.scope === "personal" && existing.isPrimaryPersonalBot === true;
    const isNowPrimary = nextBot.scope === "personal" && nextBot.isPrimaryPersonalBot === true;

    this.botStore.upsertBotWithPrimaryExclusivity(nextBot);
    if (isNowPrimary && !wasPrimary) {
      this.onPrimaryPersonalBotChanged?.({
        memberId: nextBot.ownerMemberId,
        primaryBotKey: makeBotDockKey(this.getHostId(), nextBot.id),
        updatedAt: nextBot.updatedAt,
        clearedBotKey: null,
      });
    } else if (wasPrimary && !isNowPrimary) {
      this.onPrimaryPersonalBotChanged?.({
        memberId: existing.ownerMemberId,
        primaryBotKey: null,
        updatedAt: nextBot.updatedAt,
        clearedBotKey: makeBotDockKey(this.getHostId(), existing.id),
      });
    }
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

  async ensurePrimaryBot(
    input: TeamCollabBotsEnsurePrimaryInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<TeamCollabBotsEnsurePrimaryOutput> {
    const actor = input.actorMemberId.trim();
    const actorKey = actor.toLowerCase();

    if (input.claimBotId) {
      const target = this.botStore.getBot(input.claimBotId);
      if (!target) {
        throw new Error(`Bot '${input.claimBotId}' not found`);
      }
      if (target.scope !== "personal") {
        throw new Error("Only personal bots can be claimed as your primary personal bot");
      }
      this.assertCanEdit(target, actor);
      const promoted: BotDefinition = {
        ...target,
        isPrimaryPersonalBot: true,
        hidden: false,
        updatedAt: new Date().toISOString(),
      };
      const { bot: saved } = this.botStore.upsertBotWithPrimaryExclusivity(promoted);
      this.onPrimaryPersonalBotChanged?.({
        memberId: saved.ownerMemberId,
        primaryBotKey: makeBotDockKey(this.getHostId(), saved.id),
        updatedAt: saved.updatedAt,
        clearedBotKey: null,
      });
      return {
        ok: true,
        created: false,
        summary: await this.buildSummary(saved, actor, paseo),
      };
    }

    const existingPrimary = this.botStore
      .listBots()
      .find(
        (bot) =>
          bot.scope === "personal" &&
          bot.ownerMemberId.trim().toLowerCase() === actorKey &&
          bot.isPrimaryPersonalBot,
      );
    if (existingPrimary) {
      return {
        ok: true,
        created: false,
        summary: await this.buildSummary(existingPrimary, actor, paseo),
      };
    }

    if (input.createIfMissing === false) {
      return {
        ok: true,
        created: false,
        summary: null,
      };
    }

    const baseSlug = slugifyBotId(`${actorKey}-chief`, "conductor");
    let candidateId = baseSlug;
    let suffix = 2;
    while (this.botStore.getBot(candidateId)) {
      if (suffix > 20) {
        candidateId = `chief-${crypto.randomBytes(3).toString("hex")}`;
        break;
      }
      candidateId = `${baseSlug.slice(0, 56)}-${suffix}`;
      suffix += 1;
    }

    const template = getBotStarterTemplate("conductor");
    const created = await this.createBot(
      {
        id: candidateId,
        name: "大秘书",
        shortName: "主Bot",
        description: "个人主 Bot · 负责任务协调、汇总与可控下游委派",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: actor,
        isPrimaryPersonalBot: true,
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
        enabledBuiltinToolGroups: template
          ? [...template.recommendedToolGroups]
          : ["orchestration", "notify"],
        enabledHostSkillIds: [],
        webhooks: [],
        schedules: [],
        eventSubscriptions: [],
        guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
        allowedDelegateBotIds: [],
      },
      paseo,
    );

    return {
      ok: true,
      created: true,
      summary: created.summary,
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
    void this.hubLeaseBroker?.revokeBotLeases(existing.id).catch(() => {});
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
    this.memoryStore.deleteBotData(existing.id, existing);
    this.botStore.deleteBotDir(existing.id);
    this.botStore.removeBotRecord(existing.id);
    this.reconcileProbeCooldownUntilByBot.delete(existing.id);
    this.reconcileProbeCursorByBot.delete(existing.id);
    this.reconcileProbeInFlightByBot.delete(existing.id);
    if (existing.scope === "personal" && existing.isPrimaryPersonalBot === true) {
      this.onPrimaryPersonalBotChanged?.({
        memberId: existing.ownerMemberId,
        primaryBotKey: null,
        updatedAt: new Date().toISOString(),
        clearedBotKey: makeBotDockKey(this.getHostId(), existing.id),
      });
    }
    return { ok: true, deleted: true, botId: existing.id };
  }

  reconcilePrimaryPersonalBotFromPrefs(
    memberId: string,
    primaryBotKey: string | null,
    updatedAt?: string,
  ): { changed: boolean; demotedBotIds: string[]; promotedBotId: string | null } {
    const memberKey = memberId.trim().toLowerCase();
    if (!memberKey) {
      return { changed: false, demotedBotIds: [], promotedBotId: null };
    }
    const thisHostId = this.getHostId();
    const parsed = parsePrimaryBotDockKey(primaryBotKey);
    if (parsed && parsed.hostId === thisHostId) {
      const target = this.botStore.getBot(parsed.botId);
      if (
        target &&
        target.scope === "personal" &&
        target.ownerMemberId.trim().toLowerCase() === memberKey
      ) {
        const otherPrimaries = this.botStore
          .listBots()
          .filter(
            (b) =>
              b.id !== target.id &&
              b.scope === "personal" &&
              b.ownerMemberId.trim().toLowerCase() === memberKey &&
              b.isPrimaryPersonalBot === true,
          );
        if (target.isPrimaryPersonalBot === true && otherPrimaries.length === 0) {
          return { changed: false, demotedBotIds: [], promotedBotId: null };
        }
        const { demotedBotIds } = this.botStore.upsertBotWithPrimaryExclusivity({
          ...target,
          isPrimaryPersonalBot: true,
          updatedAt: updatedAt ?? new Date().toISOString(),
        });
        return { changed: true, demotedBotIds, promotedBotId: target.id };
      }
    }
    const demotedBotIds = this.botStore.clearPrimaryPersonalBotForMember(memberKey, updatedAt);
    return {
      changed: demotedBotIds.length > 0,
      demotedBotIds,
      promotedBotId: null,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.dispatchCallbackChannel.dispose();
    this.settlementGuard.clear();
    this.failureAlertDeduper.clear();
    for (const cancel of Array.from(this.activeReconcileCancels)) {
      cancel();
    }
    this.activeReconcileCancels.clear();
    this.reconcileProbeInFlightByBot.clear();
    this.reconcileProbeCooldownUntilByBot.clear();
    this.reconcileProbeCursorByBot.clear();
  }

  private async inspectManagedAgentRefreshStateWithTimeout(
    agentId: string,
    paseo: PaseoApi | null | undefined,
    timeoutMs: number,
  ): Promise<{
    deleted: boolean;
    archivedAt: string | null;
    probeStatus: "confirmed_alive" | "confirmed_dead" | "transient_error" | "unavailable";
    errorMessage?: string;
  }> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancel: (() => void) | null = null;
    const timeoutPromise = new Promise<{
      deleted: false;
      archivedAt: null;
      probeStatus: "transient_error";
      errorMessage: string;
    }>((resolve) => {
      let settled = false;
      const settle = (errorMessage: string) => {
        if (settled) return;
        settled = true;
        resolve({
          deleted: false,
          archivedAt: null,
          probeStatus: "transient_error",
          errorMessage,
        });
      };
      cancel = () => settle("reconcile probe disposed");
      this.activeReconcileCancels.add(cancel);
      timer = setTimeout(() => settle(`refresh probe timed out after ${timeoutMs}ms`), timeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
    });
    try {
      return await Promise.race([
        this.inspectManagedAgentRefreshState(agentId, paseo),
        timeoutPromise,
      ]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (cancel !== null) {
        this.activeReconcileCancels.delete(cancel);
      }
    }
  }

  private markManagedAgentArchivedAndCheckChanged(agentId: string, archivedAt?: string): boolean {
    const cleanAgentId = agentId.trim();
    if (
      this.rolloverArchivingAgentIds.has(cleanAgentId) ||
      this.hostSyncArchivingAgentIds.has(cleanAgentId)
    ) {
      return false;
    }
    const existing = this.memoryStore.getThreadByAgentId(agentId);
    if (!existing) return false;
    const wasAlreadyPaseoArchived = Boolean(
      existing.archivedAt && existing.archivedReason === "paseo_archived",
    );
    const bot = this.botStore.getBot(existing.botId);
    const forceFallback = Boolean(bot && bot.primaryAgentId === agentId);
    const res = this.memoryStore.markThreadArchivedByAgentIdWithFallback(
      agentId,
      archivedAt,
      forceFallback,
    );
    if (!res.thread) return false;
    if (bot && (res.wasPrimary || bot.primaryAgentId === agentId)) {
      this.syncBotPrimaryAgentId(bot.id, res.nextPrimary ? res.nextPrimary.agentId : null);
    }
    return !wasAlreadyPaseoArchived && res.thread.archivedReason === "paseo_archived";
  }

  handleManagedAgentArchived(agentId: string, archivedAt?: string): void {
    this.markManagedAgentArchivedAndCheckChanged(agentId, archivedAt);
  }

  handleManagedThreadDeleted(
    botId: string,
    threadId: string,
  ): {
    deleted: boolean;
    wasPrimary: boolean;
    deletedThread: BotThreadSummary | null;
    nextPrimary: BotThreadSummary | null;
  } {
    const existing = this.memoryStore.getThread(threadId);
    const bot = this.botStore.getBot(botId);
    const wasRegistryPrimary = Boolean(existing && bot && bot.primaryAgentId === existing.agentId);
    const res = this.memoryStore.deleteThreadWithPrimaryFallback(botId, threadId);
    if (!res.deleted) {
      return res;
    }
    let nextPrimary = res.nextPrimary;
    if (bot && (res.wasPrimary || wasRegistryPrimary)) {
      if (!nextPrimary) {
        nextPrimary = this.memoryStore.listThreads(bot.id).find((t) => t.isPrimary) ?? null;
      }
      this.syncBotPrimaryAgentId(bot.id, nextPrimary ? nextPrimary.agentId : null);
    }
    return { ...res, nextPrimary };
  }

  private scheduleReconcileProbe(
    botId: string,
    missingThreads: readonly BotThreadSummary[],
    paseo: PaseoApi,
    nowMs: number,
  ): void {
    if (this.disposed || missingThreads.length === 0) {
      return;
    }
    if (this.reconcileProbeInFlightByBot.has(botId)) {
      return;
    }
    const cooldownUntil = this.reconcileProbeCooldownUntilByBot.get(botId) ?? 0;
    if (nowMs < cooldownUntil) {
      return;
    }
    const RECONCILE_PROBE_COOLDOWN_MS = 30_000;
    const RECONCILE_PROBE_MAX_BATCH = 5;
    const RECONCILE_PROBE_MAX_CONCURRENCY = 3;
    const RECONCILE_PROBE_TIMEOUT_MS = 3_000;

    this.reconcileProbeCooldownUntilByBot.set(botId, nowMs + RECONCILE_PROBE_COOLDOWN_MS);
    const startIdx = (this.reconcileProbeCursorByBot.get(botId) ?? 0) % missingThreads.length;
    const batchCount = Math.min(RECONCILE_PROBE_MAX_BATCH, missingThreads.length);
    const batch: BotThreadSummary[] = [];
    for (let i = 0; i < batchCount; i += 1) {
      const candidate = missingThreads[(startIdx + i) % missingThreads.length];
      if (candidate) {
        batch.push(candidate);
      }
    }
    this.reconcileProbeCursorByBot.set(botId, (startIdx + batchCount) % missingThreads.length);

    let nextIndex = 0;
    let anyChanged = false;
    const workerCount = Math.min(RECONCILE_PROBE_MAX_CONCURRENCY, batch.length);
    const probePromise = (async () => {
      try {
        const workers = Array.from({ length: workerCount }, async () => {
          while (!this.disposed) {
            const idx = nextIndex;
            nextIndex += 1;
            const thread = batch[idx];
            if (!thread) {
              return;
            }
            try {
              const refreshState = await this.inspectManagedAgentRefreshStateWithTimeout(
                thread.agentId,
                paseo,
                RECONCILE_PROBE_TIMEOUT_MS,
              );
              if (this.disposed) {
                return;
              }
              if (refreshState.deleted) {
                if (
                  this.markManagedAgentArchivedAndCheckChanged(
                    thread.agentId,
                    new Date().toISOString(),
                  )
                ) {
                  anyChanged = true;
                }
                continue;
              }
              if (refreshState.archivedAt) {
                if (
                  this.markManagedAgentArchivedAndCheckChanged(
                    thread.agentId,
                    refreshState.archivedAt,
                  )
                ) {
                  anyChanged = true;
                }
              }
            } catch {
              // Swallow per-thread background probe failures to prevent unhandledRejection.
            }
          }
        });
        await Promise.all(workers);
        if (anyChanged && !this.disposed) {
          try {
            this.onBrainStateChanged?.(botId);
          } catch {
            // Swallow cache invalidation callback failures.
          }
        }
      } finally {
        this.reconcileProbeInFlightByBot.delete(botId);
      }
    })();

    this.reconcileProbeInFlightByBot.set(botId, probePromise);
    void probePromise.catch(() => {});
  }

  async reconcileArchivedThreads(
    botId: string,
    paseo: PaseoApi | null | undefined,
    options?: { mode?: "sync" | "throttled_background"; nowMs?: number },
  ): Promise<Map<string, LiveAgentState>> {
    if (!paseo) return new Map();
    const candidates = this.memoryStore
      .listThreads(botId, { includeArchived: true })
      .filter((thread) => thread.archivedReason !== "paseo_archived");
    if (candidates.length === 0) return new Map();

    const mode = options?.mode ?? "sync";
    const nowMs = options?.nowMs ?? Date.now();
    const { map: liveMap, complete } = await this.fetchLiveAgentStatusSnapshot(paseo);
    const missingThreads: BotThreadSummary[] = [];
    let syncChanged = false;

    for (const thread of candidates) {
      const listedState = liveMap.get(thread.agentId);
      if (listedState) {
        if (listedState.archivedAt) {
          if (
            this.markManagedAgentArchivedAndCheckChanged(thread.agentId, listedState.archivedAt)
          ) {
            syncChanged = true;
          }
        }
        continue;
      }
      if (!complete) {
        continue;
      }
      if (mode === "throttled_background") {
        missingThreads.push(thread);
        continue;
      }
      const refreshState = await this.inspectManagedAgentRefreshState(thread.agentId, paseo);
      if (refreshState.deleted) {
        if (
          this.markManagedAgentArchivedAndCheckChanged(thread.agentId, new Date().toISOString())
        ) {
          syncChanged = true;
        }
        continue;
      }
      if (refreshState.archivedAt) {
        if (this.markManagedAgentArchivedAndCheckChanged(thread.agentId, refreshState.archivedAt)) {
          syncChanged = true;
        }
      }
    }

    if (syncChanged && !this.disposed) {
      try {
        this.onBrainStateChanged?.(botId);
      } catch {
        // Swallow cache invalidation callback failures.
      }
    }

    if (mode === "throttled_background" && missingThreads.length > 0 && !this.disposed) {
      this.scheduleReconcileProbe(botId, missingThreads, paseo, nowMs);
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

  private resolveBotInheritedProfile(bot: BotDefinition): {
    scope: BotProfileScope;
    targetId: string;
    markdown: string;
  } {
    if (bot.scope === "personal") {
      const targetId = normalizeProfileId(bot.ownerMemberId);
      const profile = this.botStore.readMemberProfile(targetId);
      return { scope: "member", targetId, markdown: profile.markdown };
    }
    const targetId = normalizeProfileId(bot.teamSlug ?? "default");
    const profile = this.botStore.readTeamProfile(targetId);
    return { scope: "team", targetId, markdown: profile.markdown };
  }

  private buildTeamRosterSummaryLine(bot: BotDefinition): string {
    if (bot.scope !== "team") {
      return "";
    }
    const roster = this.getRosterMembers().filter((m) => m.enabled !== false);
    if (roster.length === 0) {
      return "";
    }
    const targetTeam = bot.teamSlug?.trim().toLowerCase() ?? "";
    const scoped = targetTeam
      ? roster.filter((m) =>
          (m.teams ?? []).some((team) => team.trim().toLowerCase() === targetTeam),
        )
      : roster;
    if (scoped.length === 0) {
      return "";
    }
    const items = scoped
      .slice(0, 20)
      .map((m) => (m.name && m.name !== m.id ? `@${m.id} (${m.name})` : `@${m.id}`));
    return `Team roster: ${items.join(", ")}`;
  }

  private listAccessibleKnowledgeDocs(bot: BotDefinition): BotKnowledgeDocSummary[] {
    return listAccessibleKnowledgeForBot({
      bot,
      botStore: this.botStore,
      roster: this.getRosterMembers(),
    }).docs;
  }

  private resolveRuntimeMemoryAccess(
    bot: BotDefinition,
    actorMemberId: string | null | undefined,
  ): BotMemoryAccessContext {
    if (bot.scope === "personal") {
      return { allowPrivate: true, memberId: bot.ownerMemberId.trim().toLowerCase() };
    }
    const actor = typeof actorMemberId === "string" ? actorMemberId.trim().toLowerCase() : "";
    return actor
      ? { allowPrivate: true, memberId: actor }
      : { allowPrivate: false, memberId: null };
  }

  private resolveThreadMemoryAccess(
    bot: BotDefinition,
    threadId: string | null | undefined,
    agentId: string | null | undefined,
  ): BotMemoryAccessContext {
    if (bot.scope === "personal") {
      return { allowPrivate: true, memberId: bot.ownerMemberId.trim().toLowerCase() };
    }
    const thread =
      (threadId ? this.memoryStore.getThread(threadId) : null) ??
      (agentId ? this.memoryStore.getThreadByAgentId(agentId) : null);
    if (
      thread &&
      !thread.isPrimary &&
      resolveBotThreadKind(thread) === "human" &&
      thread.createdByMemberId
    ) {
      return {
        allowPrivate: true,
        memberId: thread.createdByMemberId.trim().toLowerCase(),
      };
    }
    return { allowPrivate: false, memberId: null };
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
    const agentsFile = this.botStore.readAgents(bot.id);
    const agentsMarkdown = agentsFile.exists
      ? agentsFile.content
      : getDefaultAgentsMarkdown(bot.templateId);
    const agentsIsDefault = !agentsFile.exists;
    const userMarkdown = this.botStore.readUserOverride(bot.id);
    const inheritedProfile = this.resolveBotInheritedProfile(bot);
    const core = this.botStore.readCoreMemory(bot.id);
    const memAccess = this.resolveRuntimeMemoryAccess(bot, input.actorMemberId);
    const memoryDocs = this.botStore.listArchiveMemories(bot.id, {
      includePrivate: memAccess.allowPrivate,
      allowedPrivateMemberId: memAccess.memberId,
    });
    const rawThreads = this.memoryStore.listThreads(bot.id);
    const alignedBot = this.alignBotPrimaryAgentId(bot, rawThreads);
    const { docs: knowledgeDocs, writableKnowledgeTargets } = listAccessibleKnowledgeForBot({
      bot: alignedBot,
      botStore: this.botStore,
      roster: this.getRosterMembers(),
      hostAdminMemberIds: this.getHostAdminMemberIds(),
      actorMemberId: input.actorMemberId,
      includeWriteMetadata: true,
    });
    const evaluated = this.evaluateThreadsAndRuntimeStatus(
      alignedBot,
      input.actorMemberId,
      rawThreads,
      liveStates,
    );
    const archivedThreads = this.memoryStore.listArchivedThreads(alignedBot.id);
    const evolutionProposals = this.memoryStore
      .listEvolutionProposals(alignedBot.id, {
        limit: 30,
      })
      .map((proposal) => {
        if (proposal.status !== "pending") {
          return proposal;
        }
        const disk = this.readAuthorizedEvolutionDiskState(
          alignedBot,
          proposal,
          input.actorMemberId,
        );
        if (!disk.authorized) {
          return proposal;
        }
        return {
          ...proposal,
          conflictState: computeEvolutionConflictState(proposal, disk),
        };
      });
    const { summaries: skills } = resolveBotSkills(alignedBot, this.botStore, this.hostSkillRoots);
    const scheduler = this.getScheduler?.() ?? null;
    const guardrailStatus = scheduler ? scheduler.getGuardrailStatus(alignedBot) : undefined;
    const recentRuns = this.memoryStore.listTriggerRuns(alignedBot.id, 25);

    return {
      bot: alignedBot,
      hostId: this.getHostId(),
      canEdit: canMemberEditBot(alignedBot, input.actorMemberId),
      soulMarkdown,
      agentsMarkdown,
      agentsIsDefault,
      userMarkdown,
      inheritedProfileScope: inheritedProfile.scope,
      inheritedProfileId: inheritedProfile.targetId,
      inheritedProfileMarkdown: inheritedProfile.markdown,
      coreMemoryMarkdown: core.content,
      coreMemoryBytes: core.bytes,
      memoryDocs,
      knowledgeDocs,
      writableKnowledgeTargets,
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

  private isMemberKnowledgeEvolutionAuthorized(
    bot: BotDefinition,
    memberId: string | undefined,
    actorMemberId: string | null | undefined,
  ): boolean {
    if (bot.scope !== "personal") {
      return false;
    }
    const ownerKey = bot.ownerMemberId.trim().toLowerCase();
    const actorKey = typeof actorMemberId === "string" ? actorMemberId.trim().toLowerCase() : "";
    return Boolean(actorKey) && memberId === ownerKey && actorKey === ownerKey;
  }

  private canActorEditEvolutionProposal(
    bot: BotDefinition,
    proposal: Pick<BotEvolutionProposal, "target" | "targetPath">,
    actorMemberId: string | null | undefined,
  ): boolean {
    if (!canMemberEditBot(bot, actorMemberId)) {
      return false;
    }
    if (proposal.target !== "knowledge") {
      return true;
    }
    try {
      const parsed = parseKnowledgeEvolutionTargetPath(proposal.targetPath);
      if (parsed.scope !== "member") {
        return true;
      }
      return this.isMemberKnowledgeEvolutionAuthorized(bot, parsed.memberId, actorMemberId);
    } catch {
      return false;
    }
  }

  private readAuthorizedEvolutionDiskState(
    bot: BotDefinition,
    proposal: Pick<BotEvolutionProposal, "target" | "skillId" | "targetPath">,
    actorMemberId: string | null | undefined,
  ): {
    authorized: boolean;
    existed: boolean;
    content: string;
    sha256: string;
    relPath: string;
  } {
    if (proposal.target === "knowledge") {
      try {
        const parsed = parseKnowledgeEvolutionTargetPath(proposal.targetPath);
        if (
          parsed.scope === "member" &&
          !this.isMemberKnowledgeEvolutionAuthorized(bot, parsed.memberId, actorMemberId)
        ) {
          return {
            authorized: false,
            existed: false,
            content: "",
            sha256: "",
            relPath: resolveEvolutionProposalRelPath(proposal),
          };
        }
      } catch {
        return {
          authorized: false,
          existed: false,
          content: "",
          sha256: "",
          relPath: resolveEvolutionProposalRelPath(proposal),
        };
      }
    }
    try {
      const disk = readEvolutionTargetDiskState(this.botStore, bot, proposal);
      return { authorized: true, ...disk };
    } catch {
      return {
        authorized: false,
        existed: false,
        content: "",
        sha256: "",
        relPath: resolveEvolutionProposalRelPath(proposal),
      };
    }
  }

  private assertCanEditEvolutionProposal(
    bot: BotDefinition,
    proposal: Pick<BotEvolutionProposal, "proposalId" | "target" | "targetPath">,
    actorMemberId: string | null | undefined,
  ): void {
    this.assertCanEdit(bot, actorMemberId);
    if (proposal.target === "knowledge") {
      const parsed = parseKnowledgeEvolutionTargetPath(proposal.targetPath);
      if (
        parsed.scope === "member" &&
        !this.isMemberKnowledgeEvolutionAuthorized(bot, parsed.memberId, actorMemberId)
      ) {
        throw new Error(
          `Permission denied: member knowledge proposal '${proposal.proposalId}' can only be approved by owner '@${bot.ownerMemberId}'`,
        );
      }
    }
  }

  private readCurrentEvolutionMarkdown(
    bot: BotDefinition,
    proposal: Pick<BotEvolutionProposal, "target" | "skillId" | "targetPath">,
    actorMemberId: string | null | undefined,
  ): string {
    const disk = this.readAuthorizedEvolutionDiskState(bot, proposal, actorMemberId);
    return disk.authorized ? disk.content : "";
  }

  listPendingEvolutionProposals(
    input?: Partial<TeamCollabBotsEvolutionListPendingInput>,
  ): TeamCollabBotsEvolutionListPendingOutput {
    const hostId = this.getHostId();
    const actorMemberId = input?.actorMemberId ?? null;
    const memberTeams = this.getMemberTeams(actorMemberId);
    if (input?.botId) {
      const requestedBot = this.botStore.getBot(input.botId);
      if (requestedBot) {
        this.assertCanView(requestedBot, actorMemberId);
      }
    }
    const visible = this.botStore
      .listBots()
      .filter(
        (bot) =>
          canMemberViewBot(bot, actorMemberId, memberTeams) &&
          (!input?.botId || bot.id === input.botId),
      );
    if (visible.length === 0) {
      return { hostId, items: [] };
    }
    const botById = new Map(visible.map((bot) => [bot.id, bot]));
    const rows = this.memoryStore.listPendingEvolutionProposalsForBots(
      visible.map((bot) => bot.id),
      {
        ...(input?.target ? { target: input.target } : {}),
        limit: 500,
      },
    );
    const items: BotEvolutionPendingItem[] = [];
    for (const proposal of rows) {
      const riskTier = resolveEvolutionRiskTier(proposal.target);
      if (input?.riskTier && riskTier !== input.riskTier) {
        continue;
      }
      const bot = botById.get(proposal.botId)!;
      const disk = this.readAuthorizedEvolutionDiskState(bot, proposal, actorMemberId);
      const conflictState = disk.authorized
        ? computeEvolutionConflictState(proposal, disk)
        : proposal.conflictState;
      items.push({
        proposalId: proposal.proposalId,
        botId: proposal.botId,
        botName: bot.name,
        target: proposal.target,
        skillId: proposal.skillId ?? null,
        targetPath: proposal.targetPath ?? null,
        relPath: resolveEvolutionProposalRelPath(proposal),
        title: proposal.title,
        rationale: proposal.rationale,
        createdAt: proposal.createdAt,
        riskTier,
        currentMarkdown: disk.authorized ? disk.content : "",
        proposedMarkdown: proposal.proposedMarkdown,
        canEdit: this.canActorEditEvolutionProposal(bot, proposal, actorMemberId),
        ...(conflictState ? { conflictState } : {}),
        baseContentSha256: proposal.baseContentSha256 ?? null,
        baseExisted: proposal.baseExisted ?? null,
        currentContentSha256: disk.authorized ? disk.sha256 : null,
        ...(disk.authorized ? { currentExisted: disk.existed } : {}),
        sourceThreadId: proposal.sourceThreadId ?? null,
        sourceTaskId: proposal.sourceTaskId ?? null,
        sourceAgentId: proposal.sourceAgentId ?? null,
      });
    }
    return {
      hostId,
      items: sortPendingEvolutionItems(items),
    };
  }

  private applyKnowledgeEvolutionProposal(
    bot: BotDefinition,
    proposal: Pick<BotEvolutionProposal, "targetPath">,
    markdown: string,
    actorMemberId: string,
  ): string {
    const parsed = parseKnowledgeEvolutionTargetPath(proposal.targetPath);
    if (parsed.scope === "member") {
      if (bot.scope !== "personal") {
        throw new Error(
          "Permission denied: only personal bots can apply member-scoped knowledge proposals",
        );
      }
      const ownerKey = bot.ownerMemberId.trim().toLowerCase();
      const actorKey = actorMemberId.trim().toLowerCase();
      if (!parsed.memberId || parsed.memberId !== ownerKey || actorKey !== ownerKey) {
        throw new Error(
          `Permission denied: member knowledge proposal can only be approved by owner '@${bot.ownerMemberId}'`,
        );
      }
      resolveKnowledgeActor({
        roster: this.getRosterMembers(),
        actorMemberId,
        requireEnabledWhenRosterNonEmpty: true,
        requireNonEmptyActor: true,
      });
      this.botStore.writeKnowledgeDoc("member", parsed.relPath, markdown, parsed.memberId);
      return `knowledge/members/${parsed.memberId}/${parsed.relPath.slice("knowledge/".length)}`;
    }
    this.botStore.writeKnowledgeDoc("bot", parsed.relPath, markdown, bot.id);
    return parsed.relPath;
  }

  private applyEvolutionTargetToDisk(
    bot: BotDefinition,
    proposal: Pick<BotEvolutionProposal, "proposalId" | "target" | "skillId" | "targetPath">,
    markdown: string,
    actorMemberId: string,
  ): string {
    switch (proposal.target) {
      case "soul":
        this.botStore.writeSoul(bot.id, markdown);
        return "SOUL.md";
      case "agents":
        this.botStore.writeAgents(bot.id, markdown);
        return "AGENTS.md";
      case "user_override":
        this.botStore.writeUserOverride(bot.id, markdown);
        return "USER.md";
      case "knowledge":
        return this.applyKnowledgeEvolutionProposal(bot, proposal, markdown, actorMemberId);
      case "private_skill": {
        if (!proposal.skillId) {
          throw new Error(`Evolution proposal '${proposal.proposalId}' is missing skillId`);
        }
        if (proposal.targetPath && proposal.targetPath !== "SKILL.md") {
          this.botStore.writePrivateSkillReference(
            bot.id,
            proposal.skillId,
            proposal.targetPath,
            markdown,
          );
          return `skills/${proposal.skillId}/${proposal.targetPath}`;
        }
        this.botStore.writePrivateSkill(bot.id, proposal.skillId, markdown);
        return `skills/${proposal.skillId}/SKILL.md`;
      }
      default: {
        const _exhaustive: never = proposal.target;
        throw new Error(`Unsupported evolution target '${String(_exhaustive)}'`);
      }
    }
  }

  private checkEvolutionApplyCas(
    bot: BotDefinition,
    proposal: BotEvolutionProposal,
    options?: {
      expectedCurrentSha256?: string;
      forceConflicted?: boolean;
      editedMarkdown?: string;
    },
  ):
    | {
        ok: true;
        disk: ReturnType<typeof readEvolutionTargetDiskState>;
      }
    | {
        ok: false;
        conflict: BotEvolutionConflictDetail;
      } {
    const disk = readEvolutionTargetDiskState(this.botStore, bot, proposal);
    const conflictState = computeEvolutionConflictState(proposal, disk);
    const expected = options?.expectedCurrentSha256;
    const expectedMismatch = expected !== undefined && expected !== disk.sha256;
    const manualMergeVerified =
      options?.editedMarkdown !== undefined && expected !== undefined && expected === disk.sha256;
    const conflictBlocked =
      conflictState === "conflicted" && options?.forceConflicted !== true && !manualMergeVerified;
    if (expectedMismatch || conflictBlocked) {
      return {
        ok: false,
        conflict: {
          proposalId: proposal.proposalId,
          botId: bot.id,
          relPath: disk.relPath,
          reason: "baseline_mismatch",
          baseExisted: proposal.baseExisted ?? null,
          baseContentSha256: proposal.baseContentSha256 ?? null,
          currentExisted: disk.existed,
          currentSha256: disk.sha256,
          currentMarkdown: disk.content,
        },
      };
    }
    return { ok: true, disk };
  }

  batchAcceptEvolutionProposals(
    input: TeamCollabBotsEvolutionBatchAcceptInput,
  ): TeamCollabBotsEvolutionBatchAcceptOutput {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);

    const uniqueIds = Array.from(new Set(input.proposalIds));
    const validated: Array<{
      existing: BotEvolutionProposal;
      targetPath: string;
      preApplyMarkdown: string | null;
      preApplyExisted: boolean;
    }> = [];
    let hasMemberKnowledgeProposal = false;
    for (const proposalId of uniqueIds) {
      const existing = this.memoryStore.getEvolutionProposal(proposalId);
      if (!existing || existing.botId !== bot.id) {
        throw new Error(`Evolution proposal '${proposalId}' not found on bot '${bot.id}'`);
      }
      if (existing.status !== "pending") {
        throw new Error(`Evolution proposal '${proposalId}' is already ${existing.status}`);
      }
      if (existing.target !== "knowledge") {
        throw new Error(
          `Batch accept only supports 'knowledge' proposals; rejected '${existing.proposalId}' with target '${existing.target}'.`,
        );
      }
      const parsed = parseKnowledgeEvolutionTargetPath(existing.targetPath);
      if (parsed.scope === "member") {
        if (!this.isMemberKnowledgeEvolutionAuthorized(bot, parsed.memberId, input.actorMemberId)) {
          throw new Error(
            `Permission denied: member knowledge proposal '${existing.proposalId}' can only be approved by owner '@${bot.ownerMemberId}'`,
          );
        }
        hasMemberKnowledgeProposal = true;
      }
      const cas = this.checkEvolutionApplyCas(bot, existing);
      if (!cas.ok) {
        throw new Error(
          `Evolution proposal '${existing.proposalId}' has a baseline conflict on '${cas.conflict.relPath}'`,
        );
      }
      validated.push({
        existing,
        targetPath:
          parsed.scope === "member"
            ? `knowledge/members/${parsed.memberId}/${parsed.relPath.slice("knowledge/".length)}`
            : parsed.relPath,
        preApplyMarkdown: cas.disk.existed ? cas.disk.content : null,
        preApplyExisted: cas.disk.existed,
      });
    }

    if (hasMemberKnowledgeProposal) {
      resolveKnowledgeActor({
        roster: this.getRosterMembers(),
        actorMemberId: input.actorMemberId,
        requireEnabledWhenRosterNonEmpty: true,
        requireNonEmptyActor: true,
      });
    }

    const nowIso = new Date().toISOString();
    const accepted: BotEvolutionProposal[] = [];
    for (const { existing, targetPath, preApplyMarkdown, preApplyExisted } of validated) {
      this.applyKnowledgeEvolutionProposal(
        bot,
        existing,
        existing.proposedMarkdown,
        input.actorMemberId,
      );
      const appliedContentSha256 = computeEvolutionContentSha256(existing.proposedMarkdown);
      const resolved = this.memoryStore.resolveEvolutionProposal({
        proposalId: existing.proposalId,
        status: "accepted",
        decidedByMemberId: input.actorMemberId,
        decisionNote: input.decisionNote ?? null,
        decidedAt: nowIso,
        preApplyMarkdown,
        preApplyExisted,
        appliedContentSha256,
      })!;
      accepted.push(resolved);
      try {
        this.usageLedger?.recordAuditEvent({
          timestamp: nowIso,
          category: "policy_change",
          action: "bot.evolution.accept",
          riskLevel: "info",
          actorSource: "plugin_rpc",
          actorId: input.actorMemberId,
          summary: `Accepted ${existing.target} evolution proposal '${existing.title}' for bot '${bot.id}'`,
          detail: JSON.stringify({
            proposalId: existing.proposalId,
            targetPath,
            batch: true,
          }),
        });
      } catch {
        // Ignore audit persistence failure
      }
    }

    return {
      ok: true,
      accepted,
      proposals: this.memoryStore.listEvolutionProposals(bot.id, { limit: 30 }),
    };
  }

  batchDecideEvolutionProposals(
    input: TeamCollabBotsEvolutionBatchDecideInput,
  ): TeamCollabBotsEvolutionBatchDecideOutput {
    const seen = new Map<string, string | undefined>();
    const dedupedItems: typeof input.items = [];
    for (const item of input.items) {
      if (seen.has(item.proposalId)) {
        const prevBotId = seen.get(item.proposalId);
        if (item.botId && prevBotId && item.botId !== prevBotId) {
          throw new Error(
            `Conflicting botId entries for proposal '${item.proposalId}' in batch request`,
          );
        }
        continue;
      }
      seen.set(item.proposalId, item.botId);
      dedupedItems.push(item);
    }

    const validated: Array<{
      bot: BotDefinition;
      existing: BotEvolutionProposal;
      expectedCurrentSha256?: string;
      preApplyMarkdown: string | null;
      preApplyExisted: boolean;
    }> = [];
    const conflicts: BotEvolutionConflictDetail[] = [];
    let hasMemberKnowledgeProposal = false;

    for (const item of dedupedItems) {
      const existing = this.memoryStore.getEvolutionProposal(item.proposalId);
      if (!existing) {
        throw new Error(`Evolution proposal '${item.proposalId}' not found`);
      }
      if (item.botId && existing.botId !== item.botId) {
        throw new Error(`Evolution proposal '${item.proposalId}' not found on bot '${item.botId}'`);
      }
      const bot = this.botStore.getBot(existing.botId);
      if (!bot) {
        throw new Error(`Bot '${existing.botId}' not found`);
      }
      this.assertCanEditEvolutionProposal(bot, existing, input.actorMemberId);
      if (existing.status !== "pending") {
        throw new Error(
          `Evolution proposal '${existing.proposalId}' is already ${existing.status}`,
        );
      }
      if (existing.target === "knowledge") {
        const parsed = parseKnowledgeEvolutionTargetPath(existing.targetPath);
        if (parsed.scope === "member") {
          hasMemberKnowledgeProposal = true;
        }
      }
      if (input.decision === "accept") {
        if (existing.target !== "knowledge" && input.confirmHighRisk !== true) {
          throw new Error(
            `Batch accept containing '${existing.target}' (${resolveEvolutionRiskTier(existing.target)} risk) requires confirmHighRisk: true`,
          );
        }
        const cas = this.checkEvolutionApplyCas(bot, existing, {
          expectedCurrentSha256: item.expectedCurrentSha256,
        });
        if (!cas.ok) {
          conflicts.push(cas.conflict);
          continue;
        }
        validated.push({
          bot,
          existing,
          expectedCurrentSha256: item.expectedCurrentSha256,
          preApplyMarkdown: cas.disk.existed ? cas.disk.content : null,
          preApplyExisted: cas.disk.existed,
        });
      } else {
        validated.push({
          bot,
          existing,
          expectedCurrentSha256: item.expectedCurrentSha256,
          preApplyMarkdown: null,
          preApplyExisted: false,
        });
      }
    }

    if (input.decision === "accept" && hasMemberKnowledgeProposal) {
      resolveKnowledgeActor({
        roster: this.getRosterMembers(),
        actorMemberId: input.actorMemberId,
        requireEnabledWhenRosterNonEmpty: true,
        requireNonEmptyActor: true,
      });
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        decided: [],
        conflicts,
      };
    }

    const nowIso = new Date().toISOString();
    const decided: BotEvolutionProposal[] = [];
    for (const entry of validated) {
      const { bot, existing, preApplyMarkdown, preApplyExisted } = entry;
      if (input.decision === "accept") {
        const targetPath = this.applyEvolutionTargetToDisk(
          bot,
          existing,
          existing.proposedMarkdown,
          input.actorMemberId,
        );
        const appliedContentSha256 = computeEvolutionContentSha256(existing.proposedMarkdown);
        const resolved = this.memoryStore.resolveEvolutionProposal({
          proposalId: existing.proposalId,
          status: "accepted",
          decidedByMemberId: input.actorMemberId,
          decisionNote: input.decisionNote ?? null,
          decidedAt: nowIso,
          preApplyMarkdown,
          preApplyExisted,
          appliedContentSha256,
        })!;
        decided.push(resolved);
        try {
          this.usageLedger?.recordAuditEvent({
            timestamp: nowIso,
            category: "policy_change",
            action: "bot.evolution.accept",
            riskLevel: "info",
            actorSource: "plugin_rpc",
            actorId: input.actorMemberId,
            summary: `Accepted ${existing.target} evolution proposal '${existing.title}' for bot '${bot.id}'`,
            detail: JSON.stringify({
              proposalId: existing.proposalId,
              targetPath,
              batch: true,
              confirmHighRisk: input.confirmHighRisk === true,
            }),
          });
        } catch {
          // Ignore audit persistence failure
        }
      } else if (input.decision === "reject") {
        const resolved = this.memoryStore.resolveEvolutionProposal({
          proposalId: existing.proposalId,
          status: "rejected",
          decidedByMemberId: input.actorMemberId,
          decisionNote: input.decisionNote ?? null,
          decidedAt: nowIso,
        })!;
        this.memoryStore.appendEvolutionAntiPreference(
          bot.id,
          existing.target,
          existing.title,
          input.decisionNote,
          nowIso.slice(0, 10),
        );
        decided.push(resolved);
        try {
          this.usageLedger?.recordAuditEvent({
            timestamp: nowIso,
            category: "policy_change",
            action: "bot.evolution.reject",
            riskLevel: "info",
            actorSource: "plugin_rpc",
            actorId: input.actorMemberId,
            summary: `Rejected ${existing.target} evolution proposal '${existing.title}' for bot '${bot.id}'`,
            detail: JSON.stringify({
              proposalId: existing.proposalId,
              decisionNote: input.decisionNote ?? null,
              batch: true,
            }),
          });
        } catch {
          // Ignore audit persistence failure
        }
      } else {
        const resolved = this.memoryStore.resolveEvolutionProposal({
          proposalId: existing.proposalId,
          status: "superseded",
          decidedByMemberId: input.actorMemberId,
          decisionNote: input.decisionNote ?? null,
          decidedAt: nowIso,
        })!;
        decided.push(resolved);
        try {
          this.usageLedger?.recordAuditEvent({
            timestamp: nowIso,
            category: "policy_change",
            action: "bot.evolution.supersede",
            riskLevel: "info",
            actorSource: "plugin_rpc",
            actorId: input.actorMemberId,
            summary: `Superseded ${existing.target} evolution proposal '${existing.title}' for bot '${bot.id}'`,
            detail: JSON.stringify({
              proposalId: existing.proposalId,
              decisionNote: input.decisionNote ?? null,
              batch: true,
            }),
          });
        } catch {
          // Ignore audit persistence failure
        }
      }
    }

    return {
      ok: true,
      decided,
      conflicts: [],
    };
  }

  listEvolutionHistory(
    input?: Partial<TeamCollabBotsEvolutionListHistoryInput>,
  ): TeamCollabBotsEvolutionListHistoryOutput {
    const hostId = this.getHostId();
    const actorMemberId = input?.actorMemberId ?? null;
    const memberTeams = this.getMemberTeams(actorMemberId);
    if (input?.botId) {
      const requestedBot = this.botStore.getBot(input.botId);
      if (!requestedBot) {
        return { hostId, items: [] };
      }
      this.assertCanView(requestedBot, actorMemberId);
    }
    const visible = this.botStore
      .listBots()
      .filter(
        (bot) =>
          canMemberViewBot(bot, actorMemberId, memberTeams) &&
          (!input?.botId || bot.id === input.botId),
      );
    if (visible.length === 0) {
      return { hostId, items: [] };
    }
    const botById = new Map(visible.map((bot) => [bot.id, bot]));
    const rows = this.memoryStore.listEvolutionHistoryForBots(
      visible.map((bot) => bot.id),
      {
        ...(input?.status ? { status: input.status } : {}),
        ...(input?.target ? { target: input.target } : {}),
        ...(input?.risk ? { risk: input.risk } : {}),
        ...(input?.from ? { from: input.from } : {}),
        ...(input?.to ? { to: input.to } : {}),
        limit: input?.limit ?? 100,
      },
    );
    const items: BotEvolutionHistoryItem[] = [];
    for (const proposal of rows) {
      if (proposal.status === "pending") {
        continue;
      }
      const bot = botById.get(proposal.botId)!;
      const hasRollbackSnapshot =
        proposal.preApplyExisted !== null &&
        proposal.preApplyExisted !== undefined &&
        proposal.appliedContentSha256 !== null &&
        proposal.appliedContentSha256 !== undefined &&
        (!proposal.preApplyExisted ||
          (proposal.preApplyMarkdown !== null && proposal.preApplyMarkdown !== undefined));
      const canRollback =
        proposal.status === "accepted" &&
        hasRollbackSnapshot &&
        this.canActorEditEvolutionProposal(bot, proposal, actorMemberId);
      items.push({
        proposalId: proposal.proposalId,
        botId: proposal.botId,
        botName: bot.name,
        target: proposal.target,
        skillId: proposal.skillId ?? null,
        targetPath: proposal.targetPath ?? null,
        relPath: resolveEvolutionProposalRelPath(proposal),
        title: proposal.title,
        rationale: proposal.rationale,
        proposedMarkdown: proposal.proposedMarkdown,
        status: proposal.status,
        riskTier: resolveEvolutionRiskTier(proposal.target),
        decisionNote: proposal.decisionNote ?? null,
        decidedByMemberId: proposal.decidedByMemberId ?? null,
        createdAt: proposal.createdAt,
        decidedAt: proposal.decidedAt ?? null,
        rolledBackAt: proposal.rolledBackAt ?? null,
        rolledBackByMemberId: proposal.rolledBackByMemberId ?? null,
        baseContentSha256: proposal.baseContentSha256 ?? null,
        baseExisted: proposal.baseExisted ?? null,
        preApplyExisted: proposal.preApplyExisted ?? null,
        appliedContentSha256: proposal.appliedContentSha256 ?? null,
        hasRollbackSnapshot,
        canRollback,
        sourceThreadId: proposal.sourceThreadId ?? null,
        sourceTaskId: proposal.sourceTaskId ?? null,
        sourceAgentId: proposal.sourceAgentId ?? null,
      });
    }
    return { hostId, items };
  }

  rollbackEvolutionProposal(
    input: TeamCollabBotsEvolutionRollbackInput,
  ): TeamCollabBotsEvolutionRollbackOutput {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    const existing = this.memoryStore.getEvolutionProposal(input.proposalId);
    if (!existing || existing.botId !== bot.id) {
      throw new Error(`Evolution proposal '${input.proposalId}' not found on bot '${bot.id}'`);
    }
    this.assertCanEditEvolutionProposal(bot, existing, input.actorMemberId);
    if (existing.target === "knowledge") {
      const parsed = parseKnowledgeEvolutionTargetPath(existing.targetPath);
      if (parsed.scope === "member") {
        resolveKnowledgeActor({
          roster: this.getRosterMembers(),
          actorMemberId: input.actorMemberId,
          requireEnabledWhenRosterNonEmpty: true,
          requireNonEmptyActor: true,
        });
      }
    }
    if (existing.status !== "accepted") {
      throw new Error(
        `Only accepted evolution proposals can be rolled back (current status: ${existing.status})`,
      );
    }
    const hasSnapshot =
      existing.preApplyExisted !== null &&
      existing.preApplyExisted !== undefined &&
      existing.appliedContentSha256 !== null &&
      existing.appliedContentSha256 !== undefined &&
      (!existing.preApplyExisted ||
        (existing.preApplyMarkdown !== null && existing.preApplyMarkdown !== undefined));
    if (!hasSnapshot) {
      throw new Error(
        `Evolution proposal '${existing.proposalId}' does not have a pre-apply snapshot for rollback`,
      );
    }

    const disk = readEvolutionTargetDiskState(this.botStore, bot, existing);
    if (!disk.existed || disk.sha256 !== existing.appliedContentSha256) {
      return {
        ok: false,
        proposal: existing,
        proposals: this.memoryStore.listEvolutionProposals(bot.id, { limit: 30 }),
        conflict: {
          proposalId: existing.proposalId,
          botId: bot.id,
          relPath: disk.relPath,
          reason: "rollback_modified_after_apply",
          appliedContentSha256: existing.appliedContentSha256 ?? null,
          currentExisted: disk.existed,
          currentSha256: disk.sha256,
          currentMarkdown: disk.content,
        },
      };
    }

    if (existing.preApplyExisted === false) {
      deleteEvolutionTargetFromDisk(this.botStore, bot, existing);
    } else {
      this.applyEvolutionTargetToDisk(
        bot,
        existing,
        existing.preApplyMarkdown!,
        input.actorMemberId,
      );
    }

    const nowIso = new Date().toISOString();
    const rolledBack = this.memoryStore.rollbackEvolutionProposal({
      proposalId: existing.proposalId,
      rolledBackByMemberId: input.actorMemberId,
      decisionNote: input.decisionNote ?? null,
      rolledBackAt: nowIso,
    });
    if (!rolledBack) {
      throw new Error(
        `Failed to mark evolution proposal '${existing.proposalId}' as rolled_back (status changed concurrently)`,
      );
    }

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: nowIso,
        category: "policy_change",
        action: "bot.evolution.rollback",
        riskLevel: "info",
        actorSource: "plugin_rpc",
        actorId: input.actorMemberId,
        summary: `Rolled back ${existing.target} evolution proposal '${existing.title}' for bot '${bot.id}'`,
        detail: JSON.stringify({
          proposalId: existing.proposalId,
          relPath: disk.relPath,
          preApplyExisted: existing.preApplyExisted,
          appliedContentSha256: existing.appliedContentSha256,
          decisionNote: input.decisionNote ?? null,
        }),
      });
    } catch {
      // Ignore audit persistence failure
    }

    return {
      ok: true,
      proposal: rolledBack,
      proposals: this.memoryStore.listEvolutionProposals(bot.id, { limit: 30 }),
    };
  }

  async previewHubBlueprint(input: {
    botId: string;
    actorMemberId?: string | null;
    memberId?: string;
    forceRefresh?: boolean;
  }): Promise<PreviewBlueprintForBotResult> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanView(bot, input.actorMemberId);
    return previewBlueprintForBot({
      botId: bot.id,
      botStore: this.botStore,
      memberId: input.memberId?.trim() || input.actorMemberId?.trim() || bot.ownerMemberId,
      forceRefresh: input.forceRefresh,
    });
  }

  async applyHubBlueprint(input: {
    botId: string;
    actorMemberId: string;
    memberId?: string;
    expectedDetailDigest: string;
    soulStrategy?: "merge" | "keep_local" | "use_remote";
    agentsStrategy?: "merge" | "keep_local" | "use_remote";
    resolvedSoulMarkdown?: string;
    resolvedAgentsMarkdown?: string;
    confirmed?: true;
  }): Promise<ApplyBlueprintForBotResult> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    // Enforce editor authorization strictly before any network request or disk write.
    this.assertCanEdit(bot, input.actorMemberId);
    return applyBlueprintForBot({
      botId: bot.id,
      botStore: this.botStore,
      usageLedger: this.usageLedger,
      actorMemberId: input.actorMemberId,
      memberId: input.memberId?.trim() || input.actorMemberId.trim() || bot.ownerMemberId,
      expectedDetailDigest: input.expectedDetailDigest,
      soulStrategy: input.soulStrategy,
      agentsStrategy: input.agentsStrategy,
      resolvedSoulMarkdown: input.resolvedSoulMarkdown,
      resolvedAgentsMarkdown: input.resolvedAgentsMarkdown,
    });
  }

  detachHubBinding(input: TeamCollabBotsHubDetachInput): TeamCollabBotsHubDetachOutput {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);

    if (!bot.hubBinding) {
      return { ok: true, detached: false, alreadyDetached: false, binding: null };
    }
    if (bot.hubBinding.state === "detached") {
      return { ok: true, detached: true, alreadyDetached: true, binding: bot.hubBinding };
    }

    const nowIso = new Date().toISOString();
    const updated = this.botStore.patchBot(bot.id, (current) => {
      if (!current.hubBinding) {
        return current;
      }
      return {
        ...current,
        hubBinding: {
          ...current.hubBinding,
          state: "detached",
        },
        updatedAt: nowIso,
      };
    });
    if (!updated) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    if (!updated.hubBinding) {
      return { ok: true, detached: false, alreadyDetached: false, binding: null };
    }
    void this.hubLeaseBroker?.revokeBotLeases(bot.id).catch(() => {});

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: nowIso,
        category: "policy_change",
        action: "bot.hub.detach",
        riskLevel: "info",
        actorSource: "plugin_rpc",
        actorId: input.actorMemberId,
        actorName: bot.name,
        summary: `Detached Hub blueprint binding for bot '${bot.id}'`,
        detail: JSON.stringify({
          hubUrl: updated.hubBinding.hubUrl,
          envId: updated.hubBinding.envId,
          envSlug: updated.hubBinding.envSlug,
          blueprintId: updated.hubBinding.blueprintId,
        }),
      });
    } catch {
      // Ignore audit persistence failure
    }

    return { ok: true, detached: true, alreadyDetached: false, binding: updated.hubBinding };
  }

  async promoteHubSkill(input: {
    botId: string;
    actorMemberId: string;
    memberId?: string;
    proposalId?: string;
    skillId?: string;
    skillSlug?: string;
    title?: string;
    summary?: string;
    sourceId?: number | null;
    confirmScripts?: boolean;
    prTitle?: string;
    prBody?: string;
    idempotencyKey?: string;
    confirmed?: true;
  }): Promise<PromoteSkillForBotResult> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    // Enforce editor authorization strictly before any disk read, preflight, credential load, or network call.
    this.assertCanEdit(bot, input.actorMemberId);
    return promoteSkillForBot({
      botId: bot.id,
      botStore: this.botStore,
      memoryStore: this.memoryStore,
      usageLedger: this.usageLedger,
      actorMemberId: input.actorMemberId,
      memberId: input.memberId?.trim() || input.actorMemberId.trim() || bot.ownerMemberId,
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
    });
  }

  resolveEvolutionProposal(
    input: TeamCollabBotsEvolutionResolveInput,
  ): TeamCollabBotsEvolutionResolveOutput {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    const existing = this.memoryStore.getEvolutionProposal(input.proposalId);
    if (!existing || existing.botId !== bot.id) {
      throw new Error(`Evolution proposal '${input.proposalId}' not found on bot '${bot.id}'`);
    }
    this.assertCanEditEvolutionProposal(bot, existing, input.actorMemberId);
    if (existing.status !== "pending") {
      throw new Error(`Evolution proposal '${input.proposalId}' is already ${existing.status}`);
    }

    const nowIso = new Date().toISOString();
    if (input.decision === "accept") {
      if (existing.target === "knowledge") {
        const parsed = parseKnowledgeEvolutionTargetPath(existing.targetPath);
        if (parsed.scope === "member") {
          resolveKnowledgeActor({
            roster: this.getRosterMembers(),
            actorMemberId: input.actorMemberId,
            requireEnabledWhenRosterNonEmpty: true,
            requireNonEmptyActor: true,
          });
        }
      }
      const cas = this.checkEvolutionApplyCas(bot, existing, {
        expectedCurrentSha256: input.expectedCurrentSha256,
        forceConflicted: input.forceConflicted,
        editedMarkdown: input.editedMarkdown,
      });
      if (!cas.ok) {
        return {
          ok: false,
          proposal: {
            ...existing,
            conflictState: computeEvolutionConflictState(existing, {
              existed: cas.conflict.currentExisted,
              sha256: cas.conflict.currentSha256,
            }),
          },
          proposals: this.memoryStore.listEvolutionProposals(bot.id, { limit: 30 }),
          conflict: cas.conflict,
        };
      }

      const preApplyMarkdown = cas.disk.existed ? cas.disk.content : null;
      const preApplyExisted = cas.disk.existed;
      const finalMarkdown = input.editedMarkdown ?? existing.proposedMarkdown;
      this.applyEvolutionTargetToDisk(bot, existing, finalMarkdown, input.actorMemberId);
      const appliedContentSha256 = computeEvolutionContentSha256(finalMarkdown);

      const resolved = this.memoryStore.resolveEvolutionProposal({
        proposalId: existing.proposalId,
        status: "accepted",
        decidedByMemberId: input.actorMemberId,
        decisionNote: input.decisionNote ?? null,
        decidedAt: nowIso,
        preApplyMarkdown,
        preApplyExisted,
        appliedContentSha256,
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

    if (input.decision === "supersede") {
      const resolved = this.memoryStore.resolveEvolutionProposal({
        proposalId: existing.proposalId,
        status: "superseded",
        decidedByMemberId: input.actorMemberId,
        decisionNote: input.decisionNote ?? null,
        decidedAt: nowIso,
      })!;
      try {
        this.usageLedger?.recordAuditEvent({
          timestamp: nowIso,
          category: "policy_change",
          action: "bot.evolution.supersede",
          riskLevel: "info",
          actorSource: "plugin_rpc",
          actorId: input.actorMemberId,
          summary: `Superseded ${existing.target} evolution proposal '${existing.title}' for bot '${bot.id}'`,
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

    const resolved = this.memoryStore.resolveEvolutionProposal({
      proposalId: existing.proposalId,
      status: "rejected",
      decidedByMemberId: input.actorMemberId,
      decisionNote: input.decisionNote ?? null,
      decidedAt: nowIso,
    })!;

    this.memoryStore.appendEvolutionAntiPreference(
      bot.id,
      existing.target,
      existing.title,
      input.decisionNote,
      nowIso.slice(0, 10),
    );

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
    if (input.memoryPolicy || input.knowledgePolicy) {
      let nextKnowledgePolicy = bot.knowledgePolicy;
      if (input.knowledgePolicy) {
        const validatedTeamSlugs = validateBotKnowledgePolicyForWrite({
          scope: bot.scope,
          teamSlug: bot.teamSlug,
          ownerMemberId: bot.ownerMemberId,
          knowledgePolicy: input.knowledgePolicy,
          roster: this.getRosterMembers(),
        });
        nextKnowledgePolicy = {
          ...input.knowledgePolicy,
          teamSlugs: validatedTeamSlugs,
        };
      }
      updatedBot = {
        ...bot,
        ...(input.memoryPolicy ? { memoryPolicy: input.memoryPolicy } : {}),
        ...(nextKnowledgePolicy ? { knowledgePolicy: nextKnowledgePolicy } : {}),
        updatedAt: new Date().toISOString(),
      };
      this.botStore.upsertBot(updatedBot);
    }

    if (input.soulMarkdown !== undefined) {
      this.botStore.writeSoul(bot.id, input.soulMarkdown);
    }
    if (input.agentsMarkdown !== undefined) {
      this.botStore.writeAgents(bot.id, input.agentsMarkdown);
    }
    if (input.userMarkdown !== undefined) {
      this.botStore.writeUserOverride(bot.id, input.userMarkdown);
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
      const normalizedRel = normalizeArchiveMemoryRelPath(input.archiveRelPath);
      const classified = classifyMemoryRelPath(normalizedRel);
      const actor = input.actorMemberId.trim().toLowerCase();
      if (classified.scope === "private" && classified.ownerMemberId !== actor) {
        throw new Error(
          `Permission denied: cannot write private memory for '@${classified.ownerMemberId}'`,
        );
      }
      const saved = this.botStore.writeArchiveMemory(bot.id, normalizedRel, input.archiveContent);
      this.memoryStore.indexMemoryDoc(bot.id, saved.relPath, input.archiveContent, saved.updatedAt);
    }

    const memAccess = this.resolveRuntimeMemoryAccess(updatedBot, input.actorMemberId);
    const coreAfter = this.botStore.readCoreMemory(bot.id);
    return {
      ok: true,
      bot: updatedBot,
      coreMemoryBytes: coreAfter.bytes,
      memoryDocs: this.botStore.listArchiveMemories(bot.id, {
        includePrivate: memAccess.allowPrivate,
        allowedPrivateMemberId: memAccess.memberId,
      }),
    };
  }

  searchMemory(input: TeamCollabBotsMemorySearchInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanView(bot, input.actorMemberId);
    const access = this.resolveRuntimeMemoryAccess(bot, input.actorMemberId);
    return {
      hits: this.memoryStore.searchMemory(bot.id, input.query, input.limit, access),
    };
  }

  deleteMemory(input: TeamCollabBotsMemoryDeleteInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);
    const memAccess = this.resolveRuntimeMemoryAccess(bot, input.actorMemberId);
    if (input.relPath === "MEMORY.md") {
      const saved = this.botStore.writeCoreMemory(bot.id, "", bot.memoryPolicy.coreMemoryMaxBytes);
      this.memoryStore.indexMemoryDoc(bot.id, "MEMORY.md", "", saved.updatedAt);
      return {
        ok: true,
        deleted: true,
        memoryDocs: this.botStore.listArchiveMemories(bot.id, {
          includePrivate: memAccess.allowPrivate,
          allowedPrivateMemberId: memAccess.memberId,
        }),
      };
    }
    const normalizedRel = normalizeArchiveMemoryRelPath(input.relPath);
    const classified = classifyMemoryRelPath(normalizedRel);
    const actor = input.actorMemberId.trim().toLowerCase();
    if (classified.scope === "private" && classified.ownerMemberId !== actor) {
      throw new Error(
        `Permission denied: cannot delete private memory for '@${classified.ownerMemberId}'`,
      );
    }
    const deleted = this.botStore.deleteArchiveMemory(bot.id, normalizedRel);
    if (deleted) {
      this.memoryStore.removeMemoryDoc(bot.id, normalizedRel);
    }
    return {
      ok: true,
      deleted,
      memoryDocs: this.botStore.listArchiveMemories(bot.id, {
        includePrivate: memAccess.allowPrivate,
        allowedPrivateMemberId: memAccess.memberId,
      }),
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
    const taskCountsMap = this.botTaskService
      ? await this.botTaskService.getBotTaskSummaryCountsMap(
          resolvedBots.map((b) => b.id),
          paseo,
        )
      : null;
    return Promise.all(
      resolvedBots.map((bot) =>
        this.buildSummary(bot, actorMemberId, paseo, liveMap, taskCountsMap?.get(bot.id)),
      ),
    );
  }

  describeAttachedMcpNames(bot: BotDefinition): string[] {
    return this.resolveBotMcpServers(bot).attachedMcpServers.map((item) => item.name || item.id);
  }

  private generateUniqueThreadId(prefix: string): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
      if (!this.memoryStore.getThread(candidate)) {
        return candidate;
      }
    }
    throw new Error(`Failed to allocate unique thread ID with prefix '${prefix}' after 8 attempts`);
  }

  private async ensureIsolatedNamedThread(params: {
    bot: BotDefinition;
    deterministicId: string;
    title: string;
    randomPrefix: string;
    kind: "delegation" | "schedule";
    sourceAgentRef?: string | null;
    titleSource?: BotThreadTitleSource;
    createdByMemberId: string | null;
    matchedThread?: BotThreadSummary;
    paseo: PaseoApi | null | undefined;
    onBeforeCreateThreadAgent?: (threadId: string) => void;
    triggerSource?: RoutingTriggerSource;
  }): Promise<BotThreadSummary> {
    if (params.matchedThread) {
      return params.matchedThread;
    }
    const existingRow = this.memoryStore.getThread(params.deterministicId);
    const threadId = existingRow
      ? this.generateUniqueThreadId(params.randomPrefix)
      : params.deterministicId;
    params.onBeforeCreateThreadAgent?.(threadId);
    const createdAgentId = await this.createManagedThreadAgent({
      bot: params.bot,
      threadId,
      title: params.title,
      paseo: params.paseo,
      triggeredByMemberId: params.kind === "schedule" ? null : params.createdByMemberId,
      triggerSource: params.triggerSource,
    });
    if (!createdAgentId) {
      throw new Error(
        `Failed to create isolated ${params.kind} thread '${params.title}' (${threadId}) for bot '${params.bot.id}': Paseo agents.create returned no agent ID`,
      );
    }
    const now = new Date().toISOString();
    const record: BotThreadSummary = {
      threadId,
      botId: params.bot.id,
      agentId: createdAgentId,
      title: params.title,
      isPrimary: false,
      kind: params.kind,
      sourceAgentRef: params.sourceAgentRef ?? null,
      titleSource: params.titleSource ?? "auto",
      createdByMemberId: params.createdByMemberId,
      createdAt: now,
      lastActivityAt: now,
    };
    this.memoryStore.upsertThread(record);
    return record;
  }

  async ensureDedicatedScheduleThread(
    bot: BotDefinition,
    schedule: Pick<BotSchedule, "id" | "name"> & Partial<BotSchedule>,
    paseo: PaseoApi | null | undefined,
    options?: {
      triggerSource?: RoutingTriggerSource;
      nowMs?: number;
      threadRotation?: BotScheduleThreadRotation;
    },
  ): Promise<BotThreadSummary> {
    const rotation = options?.threadRotation ?? schedule.threadRotation ?? "none";
    const nowMs = options?.nowMs ?? Date.now();
    if (rotation === "per_run") {
      const uniqueId = this.generateUniqueThreadId("thr_sched");
      const dateTimeTag = formatScheduleDateTimeTagInTimeZone(nowMs, schedule.timezone);
      const perRunTitle = buildScheduleThreadTitle(schedule.name, dateTimeTag);
      return this.ensureIsolatedNamedThread({
        bot,
        deterministicId: uniqueId,
        title: perRunTitle,
        randomPrefix: "thr_sched",
        kind: "schedule",
        titleSource: "auto",
        createdByMemberId: bot.scope === "team" ? null : bot.ownerMemberId,
        matchedThread: undefined,
        paseo,
        triggerSource: options?.triggerSource ?? "scheduled",
      });
    }
    if (rotation === "daily") {
      const dateKey = formatScheduleDateKeyInTimeZone(nowMs, schedule.timezone);
      const dailyId = computeDailyScheduleThreadId(bot.id, schedule.id, dateKey);
      const dailyTitle = buildScheduleThreadTitle(schedule.name, dateKey);
      const activeThreads = this.memoryStore.listThreads(bot.id);
      const matchedThread = activeThreads.find(
        (t) =>
          t.threadId === dailyId ||
          (resolveBotThreadKind(t) === "schedule" && t.title === dailyTitle),
      );
      return this.ensureIsolatedNamedThread({
        bot,
        deterministicId: dailyId,
        title: dailyTitle,
        randomPrefix: "thr_sched",
        kind: "schedule",
        titleSource: "auto",
        createdByMemberId: bot.scope === "team" ? null : bot.ownerMemberId,
        matchedThread,
        paseo,
        triggerSource: options?.triggerSource ?? "scheduled",
      });
    }
    const dedicatedTitle = buildScheduleThreadTitle(schedule.name);
    const deterministicId = computeDedicatedScheduleThreadId(bot.id, schedule.id);
    const activeThreads = this.memoryStore.listThreads(bot.id);
    const matchedThread = activeThreads.find(
      (t) => t.threadId === deterministicId || t.title === dedicatedTitle,
    );
    return this.ensureIsolatedNamedThread({
      bot,
      deterministicId,
      title: dedicatedTitle,
      randomPrefix: "thr_sched",
      kind: "schedule",
      titleSource: "auto",
      createdByMemberId: bot.scope === "team" ? null : bot.ownerMemberId,
      matchedThread,
      paseo,
      triggerSource: options?.triggerSource ?? "scheduled",
    });
  }

  async ensureDedicatedEventThread(
    bot: BotDefinition,
    sub: BotEventSubscription,
    paseo: PaseoApi | null | undefined,
    options?: {
      triggerSource?: RoutingTriggerSource;
      nowMs?: number;
      threadRotation?: BotScheduleThreadRotation;
    },
  ): Promise<BotThreadSummary> {
    const rotation = options?.threadRotation ?? sub.threadRotation ?? "none";
    const nowMs = options?.nowMs ?? Date.now();
    if (rotation === "per_run") {
      const uniqueId = this.generateUniqueThreadId("thr_evt");
      const dateTimeTag = formatScheduleDateTimeTagInTimeZone(nowMs);
      const perRunTitle = buildEventThreadTitle(sub.id, sub.eventKind, dateTimeTag);
      return this.ensureIsolatedNamedThread({
        bot,
        deterministicId: uniqueId,
        title: perRunTitle,
        randomPrefix: "thr_evt",
        kind: "schedule",
        titleSource: "auto",
        createdByMemberId: bot.scope === "team" ? null : bot.ownerMemberId,
        matchedThread: undefined,
        paseo,
        triggerSource: options?.triggerSource ?? "background",
      });
    }
    if (rotation === "daily") {
      const dateKey = formatScheduleDateKeyInTimeZone(nowMs);
      const dailyId = computeDailyEventThreadId(bot.id, sub.id, dateKey);
      const dailyTitle = buildEventThreadTitle(sub.id, sub.eventKind, dateKey);
      const flightKey = `${bot.id}:${dailyId}`;
      const existingFlight = this.inFlightEventThreadById.get(flightKey);
      if (existingFlight) {
        return existingFlight;
      }
      const promise = (async (): Promise<BotThreadSummary> => {
        const activeThreads = this.memoryStore.listThreads(bot.id);
        const matchedThread = activeThreads.find(
          (t) =>
            t.threadId === dailyId ||
            (resolveBotThreadKind(t) === "schedule" && t.title === dailyTitle),
        );
        return this.ensureIsolatedNamedThread({
          bot,
          deterministicId: dailyId,
          title: dailyTitle,
          randomPrefix: "thr_evt",
          kind: "schedule",
          titleSource: "auto",
          createdByMemberId: bot.scope === "team" ? null : bot.ownerMemberId,
          matchedThread,
          paseo,
          triggerSource: options?.triggerSource ?? "background",
        });
      })();
      this.inFlightEventThreadById.set(flightKey, promise);
      try {
        return await promise;
      } finally {
        if (this.inFlightEventThreadById.get(flightKey) === promise) {
          this.inFlightEventThreadById.delete(flightKey);
        }
      }
    }
    const dedicatedTitle = buildEventThreadTitle(sub.id, sub.eventKind);
    const deterministicId = computeDedicatedEventThreadId(bot.id, sub.id);
    const flightKey = `${bot.id}:${deterministicId}`;
    const existingFlight = this.inFlightEventThreadById.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }
    const promise = (async (): Promise<BotThreadSummary> => {
      const activeThreads = this.memoryStore.listThreads(bot.id);
      const matchedThread = activeThreads.find(
        (t) =>
          t.threadId === deterministicId ||
          (resolveBotThreadKind(t) === "schedule" && t.title === dedicatedTitle),
      );
      return this.ensureIsolatedNamedThread({
        bot,
        deterministicId,
        title: dedicatedTitle,
        randomPrefix: "thr_evt",
        kind: "schedule",
        titleSource: "auto",
        createdByMemberId: bot.scope === "team" ? null : bot.ownerMemberId,
        matchedThread,
        paseo,
        triggerSource: options?.triggerSource ?? "background",
      });
    })();
    this.inFlightEventThreadById.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightEventThreadById.get(flightKey) === promise) {
        this.inFlightEventThreadById.delete(flightKey);
      }
    }
  }

  async ensureDelegationThread(params: {
    bot: BotDefinition;
    callerAgentId: string;
    callerTitle?: string | null;
    taskSummary?: string | null;
    rawTask?: string | null;
    title?: string | null;
    actorMemberId?: string | null;
    threadMode: "reuse_caller" | "per_task" | "new_thread";
    taskId?: string | null;
    paseo: PaseoApi | null | undefined;
    onBeforeCreateThreadAgent?: (threadId: string) => void;
  }): Promise<BotThreadSummary> {
    const { bot, callerAgentId, callerTitle, taskSummary, actorMemberId, paseo } = params;
    const resolvedMode = params.threadMode;
    if (
      resolvedMode !== "reuse_caller" &&
      resolvedMode !== "per_task" &&
      resolvedMode !== "new_thread"
    ) {
      throw new Error(
        `ensureDelegationThread requires an explicit threadMode ('reuse_caller' | 'per_task' | 'new_thread'), got '${String(resolvedMode)}'`,
      );
    }
    const cleanTaskId = params.taskId?.trim() || null;
    if (resolvedMode === "per_task" && !cleanTaskId) {
      throw new Error(
        "ensureDelegationThread with threadMode='per_task' requires a non-empty taskId",
      );
    }
    const label = callerTitle?.trim() || callerAgentId.slice(0, 8);
    const delegationTitle = formatDelegationThreadTitle(
      label,
      params.rawTask ?? taskSummary,
      params.title,
    );
    const baseCallerRef = `${this.getHostId()}:${callerAgentId}`;
    const createdByMemberId =
      actorMemberId?.trim() || (bot.scope === "team" ? null : bot.ownerMemberId);

    if (resolvedMode === "new_thread") {
      const threadId = this.generateUniqueThreadId("thr_del");
      const sourceAgentRef = `${baseCallerRef}|new`;
      params.onBeforeCreateThreadAgent?.(threadId);
      const createdAgentId = await this.createManagedThreadAgent({
        bot,
        threadId,
        title: delegationTitle,
        paseo,
        triggeredByMemberId: createdByMemberId,
      });
      if (!createdAgentId) {
        throw new Error(
          `Failed to create delegation thread '${delegationTitle}' (${threadId}) for bot '${bot.id}': Paseo agents.create returned no agent ID`,
        );
      }
      const now = new Date().toISOString();
      const record: BotThreadSummary = {
        threadId,
        botId: bot.id,
        agentId: createdAgentId,
        title: delegationTitle,
        isPrimary: false,
        kind: "delegation",
        sourceAgentRef,
        titleSource: "auto",
        createdByMemberId,
        createdAt: now,
        lastActivityAt: now,
      };
      this.memoryStore.upsertThread(record);
      return record;
    }

    const deterministicId =
      resolvedMode === "per_task"
        ? computeTaskDelegationThreadId(bot.id, cleanTaskId!)
        : computeDelegationThreadId(bot.id, callerAgentId);
    const sourceAgentRef =
      resolvedMode === "per_task" ? `${baseCallerRef}|task:${cleanTaskId!}` : baseCallerRef;
    const flightKey = `${bot.id}:${deterministicId}`;
    const existingFlight = this.inFlightDelegationThreadById.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const promise = (async (): Promise<BotThreadSummary> => {
      const activeThreads = this.memoryStore.listThreads(bot.id);
      const matchedThread =
        resolvedMode === "per_task"
          ? (activeThreads.find((t) => t.threadId === deterministicId) ??
            activeThreads.find(
              (t) =>
                resolveBotThreadKind(t) === "delegation" &&
                isTaskDelegationThreadId(t.threadId) &&
                extractTaskKeyFromSourceAgentRef(t.sourceAgentRef) === cleanTaskId,
            ))
          : (activeThreads.find((t) => t.threadId === deterministicId) ??
            activeThreads.find(
              (t) =>
                resolveBotThreadKind(t) === "delegation" &&
                !isTaskDelegationThreadId(t.threadId) &&
                t.sourceAgentRef === sourceAgentRef,
            ));
      if (matchedThread) {
        this.memoryStore.setThreadDelegationSettled(matchedThread.threadId, null);
        return this.memoryStore.getThread(matchedThread.threadId) ?? matchedThread;
      }

      const existingRow = this.memoryStore.getThread(deterministicId);
      if (existingRow?.archivedAt && existingRow.archivedReason === "auto_stale") {
        let agentArchived = false;
        const refreshState = await this.inspectManagedAgentRefreshState(existingRow.agentId, paseo);
        if (refreshState.deleted || refreshState.archivedAt) {
          this.handleManagedAgentArchived(
            existingRow.agentId,
            refreshState.archivedAt ?? new Date().toISOString(),
          );
          agentArchived = true;
        }
        if (!agentArchived) {
          const revived = this.memoryStore.reviveAutoStaleThread(existingRow.threadId, {
            title: delegationTitle,
            sourceAgentRef,
            timestamp: new Date().toISOString(),
          });
          if (revived) {
            if (paseo?.agents?.ref) {
              const ref = paseo.agents.ref(revived.agentId) as {
                setTitle?: (title: string) => Promise<unknown>;
              };
              if (typeof ref?.setTitle === "function") {
                await ref.setTitle(delegationTitle).catch(() => {});
              }
            }
            return revived;
          }
          const current = this.memoryStore.getThread(existingRow.threadId);
          if (current && !current.archivedAt) {
            this.memoryStore.setThreadDelegationSettled(current.threadId, null);
            return this.memoryStore.getThread(current.threadId) ?? current;
          }
        }
      }

      return this.ensureIsolatedNamedThread({
        bot,
        deterministicId,
        title: delegationTitle,
        randomPrefix: resolvedMode === "per_task" ? "thr_del_tsk" : "thr_del",
        kind: "delegation",
        sourceAgentRef,
        titleSource: "auto",
        createdByMemberId,
        matchedThread,
        paseo,
        onBeforeCreateThreadAgent: params.onBeforeCreateThreadAgent,
      });
    })();

    this.inFlightDelegationThreadById.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightDelegationThreadById.get(flightKey) === promise) {
        this.inFlightDelegationThreadById.delete(flightKey);
      }
    }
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
    const hasExplicitTitle = typeof input.title === "string" && input.title.trim().length > 0;
    const baseTitle =
      hasExplicitTitle && input.title
        ? input.title.trim()
        : `${bot.name} · #${allThreads.length + 1}`;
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
      triggeredByMemberId: input.actorMemberId,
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

    const isPrimary = archivedSourcePrimary;
    const thread: BotThreadSummary = {
      threadId,
      botId: bot.id,
      agentId,
      title,
      isPrimary,
      kind: "human",
      titleSource: !hasExplicitTitle && !isPrimary ? "default" : "user",
      createdByMemberId: input.actorMemberId,
      createdAt: now,
      lastActivityAt: now,
    };
    this.memoryStore.upsertThread(thread);
    if (isPrimary) {
      this.syncBotPrimaryAgentId(bot.id, agentId, now);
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

    if (input.syncWritePolicyMode === true || input.setPrimary !== undefined) {
      this.assertCanEdit(bot, input.actorMemberId);
    }

    if (input.setPrimary === true) {
      if (input.archived === true || thread.archivedAt) {
        throw new Error("Cannot set an archived thread as primary");
      }
      const refreshState = await this.inspectManagedAgentRefreshState(thread.agentId, paseo);
      if (refreshState.archivedAt) {
        this.handleManagedAgentArchived(thread.agentId, refreshState.archivedAt);
        throw new Error("Cannot set an archived thread as primary");
      }
      if (refreshState.deleted) {
        this.handleManagedAgentArchived(thread.agentId, new Date().toISOString());
        throw new Error("Cannot set a deleted or archived thread as primary");
      }
    } else if (input.setPrimary === false && thread.archivedAt && input.archived !== false) {
      throw new Error("Cannot update primary status on an archived thread");
    }

    if (input.title !== undefined) {
      thread = this.memoryStore.renameThread(thread.threadId, input.title, "user") ?? thread;
      if (paseo?.agents?.ref) {
        const ref = paseo.agents.ref(thread.agentId) as {
          setTitle?: (title: string) => Promise<unknown>;
        };
        if (typeof ref?.setTitle === "function") {
          await ref.setTitle(input.title.trim()).catch(() => {});
        }
      }
    }

    if (input.pinned !== undefined) {
      thread = this.memoryStore.setThreadPinned(thread.threadId, input.pinned) ?? thread;
    }

    if (input.setPrimary === true) {
      const promoted = this.memoryStore.setPrimaryThread(bot.id, thread.threadId);
      thread = promoted.thread;
      try {
        this.syncBotPrimaryAgentId(bot.id, thread.agentId);
      } catch (err) {
        try {
          if (
            promoted.previousPrimaryThreadId &&
            promoted.previousPrimaryThreadId !== promoted.thread.threadId
          ) {
            this.memoryStore.setPrimaryThread(bot.id, promoted.previousPrimaryThreadId);
          } else if (!promoted.previousPrimaryThreadId) {
            this.memoryStore.clearPrimaryThread(bot.id, promoted.thread.threadId);
          }
        } catch {
          // Best-effort compensation rollback
        }
        throw err;
      }
      try {
        this.usageLedger?.recordAuditEvent({
          category: "policy_change",
          action: "bot.thread.set_primary",
          riskLevel: "info",
          actorSource: "plugin_rpc",
          actorId: input.actorMemberId,
          targetOwnerId: `bot:${bot.id}`,
          targetOwnerName: bot.name,
          agentId: thread.agentId,
          summary: `Set thread '${thread.title}' (${thread.threadId}) as primary for bot '${bot.id}'`,
          detail: JSON.stringify({
            threadId: thread.threadId,
            previousPrimaryThreadId: promoted.previousPrimaryThreadId,
          }),
        });
      } catch {
        // Ignore audit persistence failure
      }
      if (
        bot.scope === "team" &&
        promoted.previousPrimaryThreadId !== thread.threadId &&
        paseo?.agents?.ref
      ) {
        const reloadTargets = [thread.agentId];
        if (promoted.previousPrimaryThreadId) {
          const prevThread = this.memoryStore.getThread(promoted.previousPrimaryThreadId);
          if (prevThread && !prevThread.archivedAt && prevThread.agentId !== thread.agentId) {
            reloadTargets.push(prevThread.agentId);
          }
        }
        await Promise.allSettled(
          reloadTargets.map((agentId) => this.reloadManagedAgentIfIdle(agentId, paseo)),
        );
      }
    } else if (input.setPrimary === false) {
      const cleared = this.memoryStore.clearPrimaryThread(bot.id, thread.threadId);
      thread = cleared.thread;
      const remainingPrimary =
        this.memoryStore.listThreads(bot.id).find((t) => t.isPrimary) ?? null;
      const nextPrimaryAgentId = remainingPrimary ? remainingPrimary.agentId : null;
      try {
        this.syncBotPrimaryAgentId(bot.id, nextPrimaryAgentId);
      } catch (err) {
        if (cleared.previousPrimaryThreadId === thread.threadId) {
          try {
            this.memoryStore.setPrimaryThread(bot.id, thread.threadId);
          } catch {
            // Best-effort compensation rollback
          }
        }
        throw err;
      }
      if (cleared.previousPrimaryThreadId === thread.threadId) {
        try {
          this.usageLedger?.recordAuditEvent({
            category: "policy_change",
            action: "bot.thread.unset_primary",
            riskLevel: "info",
            actorSource: "plugin_rpc",
            actorId: input.actorMemberId,
            targetOwnerId: `bot:${bot.id}`,
            targetOwnerName: bot.name,
            agentId: thread.agentId,
            summary: `Cleared primary status from thread '${thread.title}' (${thread.threadId}) on bot '${bot.id}'`,
            detail: JSON.stringify({
              threadId: thread.threadId,
              previousPrimaryThreadId: cleared.previousPrimaryThreadId,
            }),
          });
        } catch {
          // Ignore audit persistence failure
        }
        if (bot.scope === "team" && paseo?.agents?.ref) {
          await this.reloadManagedAgentIfIdle(thread.agentId, paseo);
        }
      }
    }

    if (input.setPrimary !== true && input.archived === true && !thread.archivedAt) {
      const latestBot = this.botStore.getBot(bot.id) ?? bot;
      const archiveRes = this.memoryStore.archiveThreadWithPrimaryFallback({
        botId: bot.id,
        threadId: thread.threadId,
        reason: "user",
        forceFallback: latestBot.primaryAgentId === thread.agentId,
      });
      thread = archiveRes.thread ?? thread;
      if (archiveRes.wasPrimary || latestBot.primaryAgentId === thread.agentId) {
        this.syncBotPrimaryAgentId(
          bot.id,
          archiveRes.nextPrimary ? archiveRes.nextPrimary.agentId : null,
        );
      }
    } else if (input.setPrimary !== true && input.archived === false && thread.archivedAt) {
      await this.reopenThreadIfSoftArchived({
        threadIds: [thread.threadId],
        expectedBotId: bot.id,
        allowedReasons: ["tasks_completed", "user", "auto_stale"],
        mode: "explicit",
        paseo,
      });
      thread = this.memoryStore.getThread(thread.threadId) ?? thread;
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

  private getThreadAutoArchiveBlockReason(
    thread: BotThreadSummary,
    liveStates?: Map<string, LiveAgentState>,
    options?: { respectPin?: boolean; respectAsksUser?: boolean },
  ): BotThreadAutoArchivePauseReason | "exempt" | null {
    if (thread.isPrimary || thread.archivedAt || (options?.respectPin && thread.pinnedAt)) {
      return "exempt";
    }
    if (
      this.memoryStore.listActiveDelegationsByBotAgentId(thread.agentId).length > 0 ||
      this.memoryStore.listActiveDelegationsByCallerAgentId(thread.agentId).length > 0 ||
      this.memoryStore.hasRunningDispatchForThread(thread.threadId)
    ) {
      return "active_delegation";
    }
    const st = liveStates?.get(thread.agentId);
    if (st) {
      const waitingOn = Math.max(
        st.waitingOn ?? 0,
        st.localWaitingOn ?? 0,
        st.backgroundWorkCount ?? 0,
      );
      const normalizedStatus = typeof st.status === "string" ? st.status.trim().toLowerCase() : "";
      if ((st.pendingPermissions ?? 0) > 0) {
        return "pending_permission";
      }
      if (st.requiresAttention === true) {
        return "requires_attention";
      }
      if (normalizedStatus === "running" || normalizedStatus === "initializing") {
        return "running";
      }
      if (waitingOn > 0) {
        return "waiting_on";
      }
    }
    if (
      options?.respectAsksUser &&
      (thread.lastTurnAsksUser || thread.lastTurnStopKind === "asks_user")
    ) {
      return "asks_user";
    }
    return null;
  }

  private isThreadSafeToAutoArchive(
    thread: BotThreadSummary,
    liveStates?: Map<string, LiveAgentState>,
  ): boolean {
    return (
      this.getThreadAutoArchiveBlockReason(thread, liveStates, {
        respectPin: false,
        respectAsksUser: false,
      }) === null
    );
  }

  async batchArchiveThreads(
    input: TeamCollabBotsThreadsBatchArchiveInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<TeamCollabBotsThreadsBatchArchiveOutput> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanView(bot, input.actorMemberId);

    let liveStates: Map<string, LiveAgentState> | undefined;
    let targetIds: string[];
    if (input.mode.kind === "ids") {
      targetIds = input.mode.threadIds;
    } else {
      const settled = this.memoryStore.listSettledDelegationThreadsForBot(bot.id);
      if (settled.length > 0) {
        liveStates = await this.fetchLiveAgentStatusMap(paseo);
      }
      targetIds = settled
        .filter((thr) => this.isThreadSafeToAutoArchive(thr, liveStates))
        .map((thr) => thr.threadId);
    }

    if (targetIds.length === 0) {
      const rawActive = this.memoryStore.listThreads(bot.id);
      const evaluated = this.evaluateThreadsAndRuntimeStatus(
        bot,
        input.actorMemberId,
        rawActive,
        liveStates,
      );
      return {
        ok: true,
        archivedThreadIds: [],
        failed: [],
        activeThreads: evaluated.threads,
        archivedThreads: this.memoryStore.listArchivedThreads(bot.id),
      };
    }

    const { archivedThreadIds, failed } = this.memoryStore.archiveThreadsBatch({
      botId: bot.id,
      threadIds: targetIds,
      reason: input.reason ?? "user",
    });

    if (archivedThreadIds.length > 0) {
      const remainingRaw = this.memoryStore.listThreads(bot.id);
      const activePrimary = remainingRaw.find((t) => t.isPrimary) ?? null;
      this.syncBotPrimaryAgentId(bot.id, activePrimary ? activePrimary.agentId : null);
    }

    const rawActive = this.memoryStore.listThreads(bot.id);
    const evaluated = this.evaluateThreadsAndRuntimeStatus(
      this.botStore.getBot(bot.id) ?? bot,
      input.actorMemberId,
      rawActive,
      liveStates,
    );
    return {
      ok: failed.length === 0,
      archivedThreadIds,
      failed,
      activeThreads: evaluated.threads,
      archivedThreads: this.memoryStore.listArchivedThreads(bot.id),
    };
  }

  async sweepStaleDelegationThreads(
    paseo: PaseoApi | null | undefined,
    nowMs: number = Date.now(),
    options?: {
      maxScanThreads?: number;
      maxDueArchives?: number;
      backfillHostArchivePending?: boolean;
    },
  ): Promise<{ archivedThreadIds: string[] }> {
    const hostDefaultHours = this.getHostTaskAutoArchiveHours();
    const cooldownByBotId = new Map<string, number>();
    for (const bot of this.botStore.listBots()) {
      const effectiveHours = resolveEffectiveTaskAutoArchiveHours(bot.guardrails, hostDefaultHours);
      if (effectiveHours > 0) {
        cooldownByBotId.set(bot.id, effectiveHours);
      }
    }
    if (cooldownByBotId.size === 0) {
      this.staleDelegationSweepCursor = null;
      return { archivedThreadIds: [] };
    }

    const enabledBotIds = Array.from(cooldownByBotId.keys());
    const PAGE_SIZE = 200;
    const maxScanThreads =
      typeof options?.maxScanThreads === "number" && Number.isFinite(options.maxScanThreads)
        ? Math.max(1, Math.floor(options.maxScanThreads))
        : 1000;
    const maxDueArchives =
      typeof options?.maxDueArchives === "number" && Number.isFinite(options.maxDueArchives)
        ? Math.max(1, Math.floor(options.maxDueArchives))
        : 200;
    const cooldownBaseByThreadId = new Map<string, string>();
    const byBot = new Map<
      string,
      Array<{
        threadId: string;
        expectedDelegationSettledAt: string;
        expectedLastActivityAt: string;
        cooldownHours: number;
      }>
    >();
    let liveStates: Map<string, LiveAgentState> | null = null;
    const startCursor = this.staleDelegationSweepCursor;
    let cursor: { delegationSettledAt: string; threadId: string } | null = startCursor;
    let wrapped = false;
    const seenThreadIds = new Set<string>();
    let scannedCount = 0;
    let selectedCount = 0;
    let truncated = false;
    let lastProcessedCursor: { delegationSettledAt: string; threadId: string } | null = null;

    while (scannedCount < maxScanThreads && selectedCount < maxDueArchives) {
      const pageLimit = Math.min(PAGE_SIZE, maxScanThreads - scannedCount);
      const rawPage = this.memoryStore.findSettledDelegationAutoArchiveCandidateThreads(
        enabledBotIds,
        {
          limit: pageLimit,
          cursor,
        },
      );
      if (rawPage.length === 0) {
        if (startCursor !== null && !wrapped) {
          wrapped = true;
          cursor = null;
          continue;
        }
        break;
      }
      const rawPageHitLimit = rawPage.length >= pageLimit;
      const lastRaw = rawPage[rawPage.length - 1]!;
      const page: typeof rawPage = [];
      let reachedStartAfterWrap = false;
      for (const candidate of rawPage) {
        if (
          wrapped &&
          startCursor &&
          candidate.delegationSettledAt &&
          compareDelegationSweepCursor(
            { delegationSettledAt: candidate.delegationSettledAt, threadId: candidate.threadId },
            startCursor,
          ) > 0
        ) {
          reachedStartAfterWrap = true;
          break;
        }
        if (seenThreadIds.has(candidate.threadId)) {
          if (wrapped) {
            reachedStartAfterWrap = true;
          }
          continue;
        }
        seenThreadIds.add(candidate.threadId);
        page.push(candidate);
        if (
          wrapped &&
          startCursor &&
          candidate.delegationSettledAt &&
          compareDelegationSweepCursor(
            { delegationSettledAt: candidate.delegationSettledAt, threadId: candidate.threadId },
            startCursor,
          ) === 0
        ) {
          reachedStartAfterWrap = true;
        }
      }
      if (page.length === 0) {
        break;
      }
      scannedCount += page.length;

      const closures = this.memoryStore.queryThreadTaskClosures(page.map((c) => c.threadId));
      const dueCandidates: typeof page = [];
      for (const candidate of page) {
        const cooldownHours = cooldownByBotId.get(candidate.botId) ?? 0;
        if (!candidate.delegationSettledAt || cooldownHours <= 0) {
          continue;
        }
        const closure = closures.get(candidate.threadId);
        if (closure && closure.totalCount > 0 && !closure.allTasksTerminal) {
          continue;
        }
        const threadBase = pickLaterIsoTimestamp(
          candidate.delegationSettledAt,
          candidate.lastActivityAt,
        );
        const cooldownBaseAt =
          closure && closure.totalCount > 0
            ? pickLaterIsoTimestamp(threadBase, closure.lastTaskActivityAt)
            : threadBase;
        if (cooldownBaseAt) {
          cooldownBaseByThreadId.set(candidate.threadId, cooldownBaseAt);
        }
        if (isThreadTaskCooldownElapsed(cooldownBaseAt, cooldownHours, nowMs)) {
          dueCandidates.push(candidate);
        }
      }

      let hitDueArchiveLimit = false;
      if (dueCandidates.length > 0) {
        if (liveStates === null) {
          try {
            const snapshot = await this.fetchLiveAgentStatusSnapshot(paseo, {
              throwOnError: true,
              forceRefresh: true,
            });
            if (!snapshot.complete) {
              console.warn(
                "[TeamCollab] Skipping stale delegation thread sweep because agents.list snapshot was incomplete",
              );
              return { archivedThreadIds: [] };
            }
            liveStates = snapshot.map;
          } catch (err) {
            console.warn(
              "[TeamCollab] Skipping stale delegation thread sweep because agents.list failed:",
              err,
            );
            return { archivedThreadIds: [] };
          }
        }

        for (const candidate of dueCandidates) {
          const st = liveStates.get(candidate.agentId);
          if (st?.archivedAt) {
            this.handleManagedAgentArchived(candidate.agentId, st.archivedAt);
            continue;
          }
          if (
            this.getThreadAutoArchiveBlockReason(candidate, liveStates, {
              respectPin: true,
              respectAsksUser: false,
            }) !== null
          ) {
            continue;
          }
          const cooldownHours = cooldownByBotId.get(candidate.botId);
          if (!candidate.delegationSettledAt || !cooldownHours || cooldownHours <= 0) {
            continue;
          }
          const entry = {
            threadId: candidate.threadId,
            expectedDelegationSettledAt: candidate.delegationSettledAt,
            expectedLastActivityAt: candidate.lastActivityAt,
            cooldownHours,
          };
          const bucket = byBot.get(candidate.botId);
          if (bucket) {
            bucket.push(entry);
          } else {
            byBot.set(candidate.botId, [entry]);
          }
          selectedCount += 1;
          if (selectedCount >= maxDueArchives) {
            hitDueArchiveLimit = true;
            truncated = true;
            lastProcessedCursor = {
              delegationSettledAt: candidate.delegationSettledAt,
              threadId: candidate.threadId,
            };
            break;
          }
        }
      }

      if (hitDueArchiveLimit) {
        break;
      }
      const lastPageCandidate = page[page.length - 1];
      if (lastPageCandidate?.delegationSettledAt) {
        lastProcessedCursor = {
          delegationSettledAt: lastPageCandidate.delegationSettledAt,
          threadId: lastPageCandidate.threadId,
        };
      }
      if (reachedStartAfterWrap) {
        break;
      }
      if (scannedCount >= maxScanThreads) {
        truncated = true;
        break;
      }
      if (!rawPageHitLimit) {
        if (startCursor !== null && !wrapped) {
          wrapped = true;
          cursor = null;
          continue;
        }
        break;
      }
      if (!lastRaw.delegationSettledAt) {
        break;
      }
      cursor = { delegationSettledAt: lastRaw.delegationSettledAt, threadId: lastRaw.threadId };
    }

    this.staleDelegationSweepCursor = truncated && lastProcessedCursor ? lastProcessedCursor : null;

    if (selectedCount === 0) {
      return { archivedThreadIds: [] };
    }

    const archivedAtIso = new Date(nowMs).toISOString();
    const archivedThreadIds: string[] = [];
    for (const [botId, botCandidates] of byBot) {
      const res = this.memoryStore.archiveStaleDelegationThreadsBatch({
        botId,
        candidates: botCandidates,
        nowMs,
        timestamp: archivedAtIso,
      });
      if (res.archivedThreadIds.length > 0) {
        archivedThreadIds.push(...res.archivedThreadIds);
        const cooldownHours = cooldownByBotId.get(botId) ?? hostDefaultHours;
        try {
          this.usageLedger?.recordAuditEvent({
            category: "workspace_lifecycle",
            action: "bot.thread.auto_archived_stale_delegation",
            riskLevel: "info",
            actorSource: "system",
            targetOwnerId: `bot:${botId}`,
            summary: `Soft-archived ${res.archivedThreadIds.length} stale settled delegation thread(s) for bot '${botId}'`,
            detail: JSON.stringify({
              botId,
              cooldownHours,
              archivedThreadIds: res.archivedThreadIds,
              cooldownBaseAtByThreadId: Object.fromEntries(
                res.archivedThreadIds.map((tid) => [tid, cooldownBaseByThreadId.get(tid) ?? null]),
              ),
            }),
            timestamp: archivedAtIso,
            referenceNowMs: nowMs,
          });
        } catch {
          // Ignore audit persistence failure
        }
      }
    }

    if (archivedThreadIds.length > 0) {
      await this.syncSoftArchivedThreadsToHost(paseo, {
        priorityThreadIds: archivedThreadIds,
        backfillPending: options?.backfillHostArchivePending,
        nowMs,
      });
    }

    return { archivedThreadIds };
  }

  async sweepStaleScheduleThreads(
    paseo: PaseoApi | null | undefined,
    nowMs: number = Date.now(),
    options?: {
      maxScanThreads?: number;
      maxDueArchives?: number;
      retentionMs?: number;
      backfillHostArchivePending?: boolean;
    },
  ): Promise<{ archivedThreadIds: string[] }> {
    const retentionMs =
      typeof options?.retentionMs === "number" && Number.isFinite(options.retentionMs)
        ? Math.max(0, options.retentionMs)
        : STALE_SCHEDULE_THREAD_RETENTION_MS;
    const cutoffMs = nowMs - retentionMs;
    const cutoffIso = new Date(cutoffMs).toISOString();
    const PAGE_SIZE = 200;
    const maxScanThreads =
      typeof options?.maxScanThreads === "number" && Number.isFinite(options.maxScanThreads)
        ? Math.max(1, Math.floor(options.maxScanThreads))
        : 1000;
    const maxDueArchives =
      typeof options?.maxDueArchives === "number" && Number.isFinite(options.maxDueArchives)
        ? Math.max(1, Math.floor(options.maxDueArchives))
        : 200;

    const byBot = new Map<string, Array<{ threadId: string; expectedLastActivityAt: string }>>();
    let liveStates: Map<string, LiveAgentState> | null = null;
    const startCursor = this.staleScheduleSweepCursor;
    let cursor: { lastActivityAt: string; threadId: string } | null = startCursor;
    let wrapped = false;
    const seenThreadIds = new Set<string>();
    let scannedCount = 0;
    let selectedCount = 0;
    let truncated = false;
    let lastProcessedCursor: { lastActivityAt: string; threadId: string } | null = null;

    const compareCursor = (
      a: { lastActivityAt: string; threadId: string },
      b: { lastActivityAt: string; threadId: string },
    ): number => {
      if (a.lastActivityAt !== b.lastActivityAt) {
        return a.lastActivityAt < b.lastActivityAt ? -1 : 1;
      }
      if (a.threadId === b.threadId) return 0;
      return a.threadId < b.threadId ? -1 : 1;
    };

    while (scannedCount < maxScanThreads && selectedCount < maxDueArchives) {
      const pageLimit = Math.min(PAGE_SIZE, maxScanThreads - scannedCount);
      const rawPage = this.memoryStore.findStaleScheduleAutoArchiveCandidateThreads({
        cutoffIso,
        limit: pageLimit,
        cursor,
      });
      if (rawPage.length === 0) {
        if (startCursor !== null && !wrapped) {
          wrapped = true;
          cursor = null;
          continue;
        }
        break;
      }
      const rawPageHitLimit = rawPage.length >= pageLimit;
      const lastRaw = rawPage[rawPage.length - 1]!;
      const page: typeof rawPage = [];
      let reachedStartAfterWrap = false;
      for (const candidate of rawPage) {
        if (
          wrapped &&
          startCursor &&
          compareCursor(
            { lastActivityAt: candidate.lastActivityAt, threadId: candidate.threadId },
            startCursor,
          ) > 0
        ) {
          reachedStartAfterWrap = true;
          break;
        }
        if (seenThreadIds.has(candidate.threadId)) {
          if (wrapped) {
            reachedStartAfterWrap = true;
          }
          continue;
        }
        seenThreadIds.add(candidate.threadId);
        page.push(candidate);
        if (
          wrapped &&
          startCursor &&
          compareCursor(
            { lastActivityAt: candidate.lastActivityAt, threadId: candidate.threadId },
            startCursor,
          ) === 0
        ) {
          reachedStartAfterWrap = true;
        }
      }
      if (page.length === 0) {
        break;
      }
      scannedCount += page.length;

      let hitDueArchiveLimit = false;
      if (liveStates === null) {
        try {
          const snapshot = await this.fetchLiveAgentStatusSnapshot(paseo, {
            throwOnError: true,
            forceRefresh: true,
          });
          if (!snapshot.complete) {
            console.warn(
              "[TeamCollab] Skipping stale schedule thread sweep because agents.list snapshot was incomplete",
            );
            return { archivedThreadIds: [] };
          }
          liveStates = snapshot.map;
        } catch (err) {
          console.warn(
            "[TeamCollab] Skipping stale schedule thread sweep because agents.list failed:",
            err,
          );
          return { archivedThreadIds: [] };
        }
      }

      for (const candidate of page) {
        const activityMs = Date.parse(candidate.lastActivityAt);
        if (!Number.isFinite(activityMs) || activityMs >= cutoffMs) {
          continue;
        }
        if (this.hasActiveRunTarget(candidate.threadId, candidate.agentId, nowMs)) {
          continue;
        }
        const st = liveStates.get(candidate.agentId);
        if (st?.archivedAt) {
          this.handleManagedAgentArchived(candidate.agentId, st.archivedAt);
          continue;
        }
        if (
          this.getThreadAutoArchiveBlockReason(candidate, liveStates, {
            respectPin: true,
            respectAsksUser: true,
          }) !== null
        ) {
          continue;
        }
        const entry = {
          threadId: candidate.threadId,
          expectedLastActivityAt: candidate.lastActivityAt,
        };
        const bucket = byBot.get(candidate.botId);
        if (bucket) {
          bucket.push(entry);
        } else {
          byBot.set(candidate.botId, [entry]);
        }
        selectedCount += 1;
        if (selectedCount >= maxDueArchives) {
          hitDueArchiveLimit = true;
          truncated = true;
          lastProcessedCursor = {
            lastActivityAt: candidate.lastActivityAt,
            threadId: candidate.threadId,
          };
          break;
        }
      }

      if (hitDueArchiveLimit) {
        break;
      }
      const lastPageCandidate = page[page.length - 1];
      if (lastPageCandidate) {
        lastProcessedCursor = {
          lastActivityAt: lastPageCandidate.lastActivityAt,
          threadId: lastPageCandidate.threadId,
        };
      }
      if (reachedStartAfterWrap) {
        break;
      }
      if (scannedCount >= maxScanThreads) {
        truncated = true;
        break;
      }
      if (!rawPageHitLimit) {
        if (startCursor !== null && !wrapped) {
          wrapped = true;
          cursor = null;
          continue;
        }
        break;
      }
      cursor = { lastActivityAt: lastRaw.lastActivityAt, threadId: lastRaw.threadId };
    }

    this.staleScheduleSweepCursor = truncated && lastProcessedCursor ? lastProcessedCursor : null;

    if (selectedCount === 0) {
      return { archivedThreadIds: [] };
    }

    const archivedAtIso = new Date(nowMs).toISOString();
    const activeRunSinceIso = new Date(nowMs - SCHEDULE_RUN_ACTIVE_WINDOW_MS).toISOString();
    const archivedThreadIds: string[] = [];
    for (const [botId, botCandidates] of byBot) {
      const res = this.memoryStore.archiveStaleScheduleThreadsBatch({
        botId,
        candidates: botCandidates,
        cutoffMs,
        nowMs,
        activeRunSinceIso,
        timestamp: archivedAtIso,
      });
      if (res.archivedThreadIds.length > 0) {
        archivedThreadIds.push(...res.archivedThreadIds);
        try {
          this.usageLedger?.recordAuditEvent({
            category: "workspace_lifecycle",
            action: "bot.thread.auto_archived_stale_schedule",
            riskLevel: "info",
            actorSource: "system",
            targetOwnerId: `bot:${botId}`,
            summary: `Soft-archived ${res.archivedThreadIds.length} stale schedule thread(s) for bot '${botId}'`,
            detail: JSON.stringify({
              botId,
              retentionMs,
              cutoffIso,
              archivedThreadIds: res.archivedThreadIds,
            }),
            timestamp: archivedAtIso,
            referenceNowMs: nowMs,
          });
        } catch {
          // Ignore audit persistence failure
        }
      }
    }

    if (archivedThreadIds.length > 0) {
      await this.syncSoftArchivedThreadsToHost(paseo, {
        priorityThreadIds: archivedThreadIds,
        backfillPending: options?.backfillHostArchivePending,
        nowMs,
      });
    }

    return { archivedThreadIds };
  }

  async sweepTaskCompletedHumanThreads(
    paseo: PaseoApi | null | undefined,
    nowMs: number = Date.now(),
    options?: { backfillHostArchivePending?: boolean },
  ): Promise<{ archivedThreadIds: string[] }> {
    const hostDefaultHours = this.getHostTaskAutoArchiveHours();
    const cooldownByBotId = new Map<string, number>();
    for (const bot of this.botStore.listBots()) {
      const effectiveHours = resolveEffectiveTaskAutoArchiveHours(bot.guardrails, hostDefaultHours);
      if (effectiveHours > 0) {
        cooldownByBotId.set(bot.id, effectiveHours);
      }
    }
    if (cooldownByBotId.size === 0) {
      return { archivedThreadIds: [] };
    }

    const enabledBotIds = Array.from(cooldownByBotId.keys());
    const PAGE_SIZE = 200;
    const MAX_SCAN_THREADS = 1000;
    const MAX_DUE_ARCHIVES = 200;
    const cooldownBaseByThreadId = new Map<string, string>();
    const byBot = new Map<
      string,
      Array<{ threadId: string; expectedLastActivityAt: string; cooldownHours: number }>
    >();
    let liveStates: Map<string, LiveAgentState> | null = null;
    let cursor: { lastActivityAt: string; threadId: string } | null = null;
    let scannedCount = 0;
    let selectedCount = 0;

    while (scannedCount < MAX_SCAN_THREADS && selectedCount < MAX_DUE_ARCHIVES) {
      const pageLimit = Math.min(PAGE_SIZE, MAX_SCAN_THREADS - scannedCount);
      const page = this.memoryStore.findHumanAutoArchiveCandidateThreads(enabledBotIds, {
        limit: pageLimit,
        cursor,
      });
      if (page.length === 0) {
        break;
      }
      scannedCount += page.length;
      const last = page[page.length - 1]!;
      cursor = { lastActivityAt: last.lastActivityAt, threadId: last.threadId };

      const closures = this.memoryStore.queryThreadTaskClosures(page.map((c) => c.threadId));
      const dueCandidates = page.filter((candidate) => {
        const closure = closures.get(candidate.threadId);
        const cooldownHours = cooldownByBotId.get(candidate.botId) ?? 0;
        if (!closure || !closure.allTasksTerminal || cooldownHours <= 0) {
          return false;
        }
        const cooldownBaseAt = pickLaterIsoTimestamp(
          closure.lastTaskActivityAt,
          candidate.lastActivityAt,
        );
        if (cooldownBaseAt) {
          cooldownBaseByThreadId.set(candidate.threadId, cooldownBaseAt);
        }
        return isThreadTaskCooldownElapsed(cooldownBaseAt, cooldownHours, nowMs);
      });

      if (dueCandidates.length > 0) {
        if (liveStates === null) {
          try {
            const snapshot = await this.fetchLiveAgentStatusSnapshot(paseo, {
              throwOnError: true,
              forceRefresh: true,
            });
            if (!snapshot.complete) {
              console.warn(
                "[TeamCollab] Skipping task-completed human thread sweep because agents.list snapshot was incomplete",
              );
              return { archivedThreadIds: [] };
            }
            liveStates = snapshot.map;
          } catch (err) {
            console.warn(
              "[TeamCollab] Skipping task-completed human thread sweep because agents.list failed:",
              err,
            );
            return { archivedThreadIds: [] };
          }
        }

        for (const candidate of dueCandidates) {
          if (selectedCount >= MAX_DUE_ARCHIVES) {
            break;
          }
          const st = liveStates.get(candidate.agentId);
          if (st?.archivedAt) {
            this.handleManagedAgentArchived(candidate.agentId, st.archivedAt);
            continue;
          }
          if (
            this.getThreadAutoArchiveBlockReason(candidate, liveStates, {
              respectPin: true,
              respectAsksUser: true,
            }) !== null
          ) {
            continue;
          }
          const cooldownHours = cooldownByBotId.get(candidate.botId);
          if (!cooldownHours || cooldownHours <= 0) {
            continue;
          }
          const entry = {
            threadId: candidate.threadId,
            expectedLastActivityAt: candidate.lastActivityAt,
            cooldownHours,
          };
          const bucket = byBot.get(candidate.botId);
          if (bucket) {
            bucket.push(entry);
          } else {
            byBot.set(candidate.botId, [entry]);
          }
          selectedCount += 1;
        }
      }

      if (page.length < pageLimit) {
        break;
      }
    }

    if (selectedCount === 0) {
      return { archivedThreadIds: [] };
    }

    const archivedAtIso = new Date(nowMs).toISOString();
    const archivedThreadIds: string[] = [];
    for (const [botId, botCandidates] of byBot) {
      const res = this.memoryStore.archiveTaskCompletedThreadsBatch({
        botId,
        candidates: botCandidates,
        nowMs,
        timestamp: archivedAtIso,
      });
      if (res.archivedThreadIds.length > 0) {
        archivedThreadIds.push(...res.archivedThreadIds);
        const cooldownHours = cooldownByBotId.get(botId) ?? hostDefaultHours;
        try {
          this.usageLedger?.recordAuditEvent({
            category: "workspace_lifecycle",
            action: "bot.thread.auto_archived_tasks_completed",
            riskLevel: "info",
            actorSource: "system",
            targetOwnerId: `bot:${botId}`,
            summary: `Soft-archived ${res.archivedThreadIds.length} human thread(s) for bot '${botId}' after linked tasks completed`,
            detail: JSON.stringify({
              botId,
              cooldownHours,
              archivedThreadIds: res.archivedThreadIds,
              cooldownBaseAtByThreadId: Object.fromEntries(
                res.archivedThreadIds.map((tid) => [tid, cooldownBaseByThreadId.get(tid) ?? null]),
              ),
            }),
            timestamp: archivedAtIso,
            referenceNowMs: nowMs,
          });
        } catch {
          // Ignore audit persistence failure
        }
      }
    }

    if (archivedThreadIds.length > 0) {
      await this.syncSoftArchivedThreadsToHost(paseo, {
        priorityThreadIds: archivedThreadIds,
        backfillPending: options?.backfillHostArchivePending,
        nowMs,
      });
    }

    return { archivedThreadIds };
  }

  private recordHostArchiveFailure(threadId: string, nowMs: number): void {
    const prev = this.hostArchiveBackoffByThreadId.get(threadId);
    const failures = (prev?.failures ?? 0) + 1;
    const delayMs = Math.min(
      HOST_ARCHIVE_BACKOFF_MAX_MS,
      HOST_ARCHIVE_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 7),
    );
    const nextRetryAtMs = nowMs + delayMs;
    this.hostArchiveBackoffByThreadId.set(threadId, {
      failures,
      nextRetryAtMs,
    });
    this.memoryStore.setThreadHostArchiveNextRetryAt(
      threadId,
      new Date(nextRetryAtMs).toISOString(),
    );
  }

  private recordHostArchiveSkip(threadId: string, nowMs: number): void {
    const nextRetryAtMs = nowMs + HOST_ARCHIVE_BACKOFF_BASE_MS;
    const prev = this.hostArchiveBackoffByThreadId.get(threadId);
    this.hostArchiveBackoffByThreadId.set(threadId, {
      failures: prev?.failures ?? 0,
      nextRetryAtMs,
    });
    this.memoryStore.setThreadHostArchiveNextRetryAt(
      threadId,
      new Date(nextRetryAtMs).toISOString(),
    );
  }

  private isHostArchiveInBackoff(threadId: string, nowMs: number): boolean {
    const entry = this.hostArchiveBackoffByThreadId.get(threadId);
    if (entry && nowMs < entry.nextRetryAtMs) {
      return true;
    }
    const persisted = this.memoryStore.getThreadHostArchiveNextRetryAt(threadId);
    if (persisted) {
      const retryMs = Date.parse(persisted);
      if (Number.isFinite(retryMs) && nowMs < retryMs) {
        return true;
      }
    }
    return false;
  }

  private async tryArchiveDedicatedBotWorkspace(params: {
    paseo: PaseoApi;
    botId: string;
    workspaceId: string;
  }): Promise<
    | { outcome: "archived" }
    | { outcome: "already_gone" }
    | { outcome: "skipped"; reason: string }
    | { outcome: "retry"; reason: string }
    | { outcome: "error"; error: string }
  > {
    const workspacesApi = params.paseo.workspaces;
    if (!workspacesApi?.ref) {
      return { outcome: "retry", reason: "workspaces_api_unavailable" };
    }

    let botDirResolved: string;
    try {
      botDirResolved = path.resolve(this.botStore.resolveBotDir(params.botId));
    } catch {
      return { outcome: "skipped", reason: "invalid_bot_id" };
    }

    const wsRef = workspacesApi.ref(params.workspaceId) as {
      refresh?: () => Promise<unknown>;
      current?: () => unknown;
    } | null;
    if (!wsRef) {
      return { outcome: "retry", reason: "workspace_ref_unavailable" };
    }

    let rawSnap: unknown = null;
    if (typeof wsRef.refresh === "function") {
      try {
        rawSnap = await wsRef.refresh();
      } catch (err) {
        if (isAlreadyArchivedOrGoneError(err)) {
          return { outcome: "already_gone" };
        }
        return {
          outcome: "error",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    } else if (typeof wsRef.current === "function") {
      rawSnap = wsRef.current();
    } else {
      return { outcome: "retry", reason: "workspace_unverified" };
    }

    let unwrapped: unknown = null;
    if (rawSnap && typeof rawSnap === "object") {
      unwrapped = "workspace" in rawSnap ? (rawSnap as { workspace?: unknown }).workspace : rawSnap;
    }
    if (!unwrapped || typeof unwrapped !== "object") {
      return { outcome: "retry", reason: "workspace_unverified" };
    }
    const wsSnap = unwrapped as {
      archivedAt?: unknown;
      background?: unknown;
      workspaceDirectory?: unknown;
      directory?: unknown;
      projectRootPath?: unknown;
      cwd?: unknown;
      metadata?: Record<string, unknown> | null;
    };
    if (typeof wsSnap.archivedAt === "string" && wsSnap.archivedAt.trim().length > 0) {
      return { outcome: "already_gone" };
    }
    if (wsSnap.background !== true) {
      return { outcome: "skipped", reason: "not_background" };
    }
    const wsCwd = pickNonEmptyString(
      wsSnap.workspaceDirectory,
      wsSnap.directory,
      wsSnap.projectRootPath,
      wsSnap.cwd,
    );
    if (!wsCwd) {
      return { outcome: "retry", reason: "missing_cwd" };
    }
    const resolvedCwd = path.resolve(wsCwd);
    if (resolvedCwd !== botDirResolved && !resolvedCwd.startsWith(`${botDirResolved}${path.sep}`)) {
      return { outcome: "skipped", reason: "cwd_outside_bot_dir" };
    }
    const metaBotId = wsSnap.metadata?.[TEAM_COLLAB_BOT_ID_META_KEY];
    if (typeof metaBotId === "string" && metaBotId.trim() && metaBotId.trim() !== params.botId) {
      return { outcome: "skipped", reason: "bot_id_mismatch" };
    }

    try {
      const archiveRes = await archiveWorkspaceWithOptions(workspacesApi, params.workspaceId, {
        force: true,
      });
      if (archiveRes === undefined) {
        return { outcome: "retry", reason: "workspace_archive_unavailable" };
      }
      const verified = verifyWorkspaceArchiveResult(archiveRes);
      if (verified.ok) {
        return { outcome: "archived" };
      }
      if (isAlreadyArchivedOrGoneError(verified.error)) {
        return { outcome: "already_gone" };
      }
      return { outcome: "error", error: verified.error };
    } catch (err) {
      if (isAlreadyArchivedOrGoneError(err)) {
        return { outcome: "already_gone" };
      }
      return {
        outcome: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async syncSoftArchivedThreadsToHost(
    paseo: PaseoApi | null | undefined,
    options?: {
      priorityThreadIds?: readonly string[];
      backfillPending?: boolean;
      maxPerTick?: number;
      nowMs?: number;
    },
  ): Promise<{
    syncedThreadIds: string[];
    skippedThreadIds: string[];
    failedThreadIds: string[];
    workspaceArchivedCount: number;
  }> {
    const empty = {
      syncedThreadIds: [] as string[],
      skippedThreadIds: [] as string[],
      failedThreadIds: [] as string[],
      workspaceArchivedCount: 0,
    };
    if (this.hostArchiveSyncInFlight || !paseo?.agents) {
      return empty;
    }

    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const maxPerTick =
      typeof options?.maxPerTick === "number" && Number.isFinite(options.maxPerTick)
        ? Math.max(1, Math.min(200, Math.floor(options.maxPerTick)))
        : MAX_HOST_ARCHIVE_PER_TICK;

    const isEligibleForHostArchive = (thread: BotThreadSummary): boolean =>
      thread.archivedReason === "auto_stale" ||
      thread.archivedReason === "tasks_completed" ||
      this.memoryStore.getThreadHostArchivePending(thread.threadId);

    const backfillPending = options?.backfillPending !== false;

    this.hostArchiveSyncInFlight = true;
    try {
      const candidates: BotThreadSummary[] = [];
      const seenThreadIds = new Set<string>();
      const maxScan = Math.max(maxPerTick * 4, 200);

      for (const rawId of options?.priorityThreadIds ?? []) {
        if (candidates.length >= maxScan) break;
        const threadId = rawId.trim();
        if (!threadId || seenThreadIds.has(threadId)) continue;
        seenThreadIds.add(threadId);
        if (this.isHostArchiveInBackoff(threadId, nowMs)) continue;
        const thread = this.memoryStore.getThread(threadId);
        if (
          !thread ||
          !thread.archivedAt ||
          thread.isPrimary ||
          thread.pinnedAt ||
          this.memoryStore.getThreadHostArchivedAt(thread.threadId) ||
          !isEligibleForHostArchive(thread)
        ) {
          continue;
        }
        candidates.push(thread);
      }

      if (backfillPending && candidates.length < maxScan) {
        let cursor: { archivedAt: string; threadId: string } | null = null;
        let scanned = candidates.length;
        while (scanned < maxScan) {
          const pageLimit = Math.min(200, maxScan - scanned);
          const page = this.memoryStore.listThreadsPendingHostArchive({
            limit: pageLimit,
            cursor,
            nowIso,
          });
          if (page.length === 0) break;
          scanned += page.length;
          const last = page[page.length - 1]!;
          if (last.archivedAt) {
            cursor = { archivedAt: last.archivedAt, threadId: last.threadId };
          }
          for (const thread of page) {
            if (seenThreadIds.has(thread.threadId)) continue;
            seenThreadIds.add(thread.threadId);
            if (this.isHostArchiveInBackoff(thread.threadId, nowMs)) continue;
            candidates.push(thread);
          }
          if (page.length < pageLimit || !last.archivedAt) break;
        }
      }

      if (candidates.length === 0) {
        return empty;
      }

      let liveStates: Map<string, LiveAgentState>;
      let complete: boolean;
      try {
        const snapshot = await this.fetchLiveAgentStatusSnapshot(paseo, {
          throwOnError: true,
          forceRefresh: true,
        });
        liveStates = snapshot.map;
        complete = snapshot.complete;
      } catch (err) {
        console.warn(
          "[TeamCollab] Skipping soft-archived thread host sync because agents.list failed:",
          err,
        );
        return empty;
      }

      const activeAgentIdsByWorkspace = new Map<string, Set<string>>();
      const activeChildParentIds = new Set<string>();
      for (const [agentId, st] of liveStates) {
        if (!st.archivedAt && st.workspaceId) {
          let set = activeAgentIdsByWorkspace.get(st.workspaceId);
          if (!set) {
            set = new Set<string>();
            activeAgentIdsByWorkspace.set(st.workspaceId, set);
          }
          set.add(agentId);
        }
        if (!st.archivedAt && st.parentAgentId) {
          const normalizedChildStatus =
            typeof st.status === "string" ? st.status.trim().toLowerCase() : "";
          const isChildActive =
            normalizedChildStatus !== "closed" ||
            (st.pendingPermissions ?? 0) > 0 ||
            (st.waitingOn ?? 0) > 0 ||
            (st.localWaitingOn ?? 0) > 0 ||
            (st.backgroundWorkCount ?? 0) > 0 ||
            st.requiresAttention === true;
          if (isChildActive) {
            activeChildParentIds.add(st.parentAgentId);
          }
        }
      }

      const closures = this.memoryStore.queryThreadTaskClosures(candidates.map((c) => c.threadId));
      const syncedThreadIds: string[] = [];
      const skippedThreadIds: string[] = [];
      const failedThreadIds: string[] = [];
      let workspaceArchivedCount = 0;
      let attemptedCount = 0;

      for (const candidate of candidates) {
        if (attemptedCount >= maxPerTick) {
          break;
        }
        const thread = this.memoryStore.getThread(candidate.threadId);
        if (
          !thread ||
          !thread.archivedAt ||
          thread.isPrimary ||
          thread.pinnedAt ||
          this.memoryStore.getThreadHostArchivedAt(thread.threadId) ||
          !isEligibleForHostArchive(thread)
        ) {
          skippedThreadIds.push(candidate.threadId);
          continue;
        }
        const bot = this.botStore.getBot(thread.botId);
        if (bot && bot.primaryAgentId === thread.agentId) {
          this.recordHostArchiveSkip(thread.threadId, nowMs);
          skippedThreadIds.push(thread.threadId);
          continue;
        }
        if (
          this.hasActiveRunTarget(thread.threadId, thread.agentId, nowMs) ||
          this.memoryStore.listActiveDelegationsByBotAgentId(thread.agentId).length > 0 ||
          this.memoryStore.listActiveDelegationsByCallerAgentId(thread.agentId).length > 0 ||
          this.memoryStore.hasRunningDispatchForThread(thread.threadId)
        ) {
          this.recordHostArchiveSkip(thread.threadId, nowMs);
          skippedThreadIds.push(thread.threadId);
          continue;
        }
        if (activeChildParentIds.has(thread.agentId)) {
          this.recordHostArchiveSkip(thread.threadId, nowMs);
          skippedThreadIds.push(thread.threadId);
          continue;
        }
        const closure = closures.get(thread.threadId);
        if (closure && closure.totalCount > 0 && !closure.allTasksTerminal) {
          this.recordHostArchiveSkip(thread.threadId, nowMs);
          skippedThreadIds.push(thread.threadId);
          continue;
        }

        const agentRef = paseo.agents.ref?.(thread.agentId) as {
          archive?: () => Promise<unknown>;
          refresh?: () => Promise<unknown>;
        } | null;

        let st = liveStates.get(thread.agentId);
        let didHostAction = false;
        if (!st) {
          if (!complete) {
            this.recordHostArchiveSkip(thread.threadId, nowMs);
            skippedThreadIds.push(thread.threadId);
            continue;
          }
          if (typeof agentRef?.refresh === "function") {
            didHostAction = true;
            attemptedCount += 1;
            try {
              const rawRefreshed = await agentRef.refresh();
              let unwrapped: unknown = null;
              if (rawRefreshed && typeof rawRefreshed === "object") {
                unwrapped =
                  "agent" in rawRefreshed
                    ? (rawRefreshed as { agent?: unknown }).agent
                    : rawRefreshed;
              }
              if (!unwrapped || typeof unwrapped !== "object") {
                this.memoryStore.markThreadHostArchived(thread.threadId, nowIso);
                this.hostArchiveBackoffByThreadId.delete(thread.threadId);
                syncedThreadIds.push(thread.threadId);
                continue;
              }
              const ag = unwrapped as {
                status?: unknown;
                archivedAt?: unknown;
                workspaceId?: unknown;
                parentAgentId?: unknown;
                labels?: unknown;
                cwd?: unknown;
                background?: unknown;
                pendingPermissions?: unknown;
                requiresAttention?: unknown;
                waitingOn?: unknown;
                localWaitingOn?: unknown;
                backgroundWork?: unknown;
              };
              const backgroundWorkCount =
                ag.backgroundWork && typeof ag.backgroundWork === "object"
                  ? toNonNegCount((ag.backgroundWork as { count?: unknown }).count)
                  : 0;
              const labelsRecord =
                ag.labels && typeof ag.labels === "object"
                  ? (ag.labels as Record<string, unknown>)
                  : null;
              st = {
                status: typeof ag.status === "string" ? ag.status : undefined,
                archivedAt:
                  typeof ag.archivedAt === "string" && ag.archivedAt.trim().length > 0
                    ? ag.archivedAt.trim()
                    : null,
                workspaceId: pickNonEmptyString(ag.workspaceId),
                parentAgentId: pickNonEmptyString(
                  ag.parentAgentId,
                  labelsRecord?.["paseo.parent-agent-id"],
                ),
                cwd: pickNonEmptyString(ag.cwd),
                background: ag.background === true,
                pendingPermissions: Array.isArray(ag.pendingPermissions)
                  ? ag.pendingPermissions.length
                  : 0,
                requiresAttention: ag.requiresAttention === true,
                waitingOn: toNonNegCount(ag.waitingOn),
                localWaitingOn: toNonNegCount(ag.localWaitingOn),
                backgroundWorkCount,
              };
            } catch (err) {
              if (isAlreadyArchivedOrGoneError(err)) {
                this.memoryStore.markThreadHostArchived(thread.threadId, nowIso);
                this.hostArchiveBackoffByThreadId.delete(thread.threadId);
                syncedThreadIds.push(thread.threadId);
                continue;
              }
              console.warn(
                `[TeamCollab] Host archive probe failed for thread '${thread.threadId}' (agent '${thread.agentId}'):`,
                err,
              );
              this.recordHostArchiveFailure(thread.threadId, nowMs);
              failedThreadIds.push(thread.threadId);
              continue;
            }
          } else {
            console.warn(
              `[TeamCollab] Cannot verify host agent '${thread.agentId}' for thread '${thread.threadId}': agents.ref().refresh unavailable`,
            );
            this.recordHostArchiveFailure(thread.threadId, nowMs);
            failedThreadIds.push(thread.threadId);
            continue;
          }
        }

        if (!st.archivedAt) {
          if (!complete) {
            this.recordHostArchiveSkip(thread.threadId, nowMs);
            skippedThreadIds.push(thread.threadId);
            continue;
          }
          const normalizedStatus =
            typeof st.status === "string" ? st.status.trim().toLowerCase() : "";
          const waitingOn = Math.max(
            st.waitingOn ?? 0,
            st.localWaitingOn ?? 0,
            st.backgroundWorkCount ?? 0,
          );
          if (
            normalizedStatus === "running" ||
            normalizedStatus === "initializing" ||
            (st.pendingPermissions ?? 0) > 0 ||
            st.requiresAttention === true ||
            waitingOn > 0
          ) {
            this.recordHostArchiveSkip(thread.threadId, nowMs);
            skippedThreadIds.push(thread.threadId);
            continue;
          }
          if (!didHostAction) {
            attemptedCount += 1;
            didHostAction = true;
          }
          if (typeof agentRef?.archive !== "function") {
            console.warn(
              `[TeamCollab] Cannot archive host agent '${thread.agentId}' for thread '${thread.threadId}': agents.ref().archive unavailable`,
            );
            this.recordHostArchiveFailure(thread.threadId, nowMs);
            failedThreadIds.push(thread.threadId);
            continue;
          }
          this.memoryStore.markThreadHostArchivePending(thread.threadId);
          this.hostSyncArchivingAgentIds.add(thread.agentId);
          try {
            await agentRef.archive();
            st.archivedAt = nowIso;
          } catch (err) {
            if (!isAlreadyArchivedOrGoneError(err)) {
              console.warn(
                `[TeamCollab] Failed to archive host agent '${thread.agentId}' for thread '${thread.threadId}':`,
                err,
              );
              this.recordHostArchiveFailure(thread.threadId, nowMs);
              failedThreadIds.push(thread.threadId);
              continue;
            }
            st.archivedAt = nowIso;
          } finally {
            this.hostSyncArchivingAgentIds.delete(thread.agentId);
          }
          if (st.workspaceId) {
            activeAgentIdsByWorkspace.get(st.workspaceId)?.delete(thread.agentId);
          }
        }

        if (st.workspaceId) {
          if (!complete) {
            this.recordHostArchiveSkip(thread.threadId, nowMs);
            skippedThreadIds.push(thread.threadId);
            continue;
          }
          const occupants = activeAgentIdsByWorkspace.get(st.workspaceId);
          const hasOtherActiveAgent =
            occupants !== undefined &&
            Array.from(occupants).some((otherAgentId) => otherAgentId !== thread.agentId);
          if (!hasOtherActiveAgent) {
            const wsOutcome = await this.tryArchiveDedicatedBotWorkspace({
              paseo,
              botId: thread.botId,
              workspaceId: st.workspaceId,
            });
            if (wsOutcome.outcome === "archived") {
              workspaceArchivedCount += 1;
            } else if (wsOutcome.outcome === "error") {
              console.warn(
                `[TeamCollab] Failed to archive background workspace '${st.workspaceId}' for thread '${thread.threadId}': ${wsOutcome.error}`,
              );
              this.recordHostArchiveFailure(thread.threadId, nowMs);
              failedThreadIds.push(thread.threadId);
              continue;
            } else if (wsOutcome.outcome === "retry") {
              console.warn(
                `[TeamCollab] Deferring background workspace '${st.workspaceId}' archive for thread '${thread.threadId}': ${wsOutcome.reason}`,
              );
              this.recordHostArchiveFailure(thread.threadId, nowMs);
              failedThreadIds.push(thread.threadId);
              continue;
            }
          }
        }

        if (this.memoryStore.markThreadHostArchived(thread.threadId, nowIso)) {
          if (!didHostAction) {
            attemptedCount += 1;
          }
          this.hostArchiveBackoffByThreadId.delete(thread.threadId);
          syncedThreadIds.push(thread.threadId);
        } else {
          skippedThreadIds.push(thread.threadId);
        }
      }

      if (syncedThreadIds.length > 0 || failedThreadIds.length > 0) {
        try {
          this.usageLedger?.recordAuditEvent({
            category: "workspace_lifecycle",
            action: "bot.thread.host_archive_synced",
            riskLevel: failedThreadIds.length > 0 ? "medium" : "info",
            actorSource: "system",
            summary: `Synced ${syncedThreadIds.length} soft-archived bot thread(s) to host (${workspaceArchivedCount} workspace(s) archived, ${failedThreadIds.length} failed, ${skippedThreadIds.length} skipped)`,
            detail: JSON.stringify({
              syncedThreadIds,
              skippedThreadIds,
              failedThreadIds,
              workspaceArchivedCount,
              maxPerTick,
              listComplete: complete,
            }),
            timestamp: nowIso,
            referenceNowMs: nowMs,
          });
        } catch {
          // Ignore audit persistence failure
        }
      }

      return {
        syncedThreadIds,
        skippedThreadIds,
        failedThreadIds,
        workspaceArchivedCount,
      };
    } catch (err) {
      console.warn("[TeamCollab] Unexpected error during soft-archived thread host sync:", err);
      return empty;
    } finally {
      this.hostArchiveSyncInFlight = false;
    }
  }

  async sendMessage(
    input: TeamCollabBotsSendInput & {
      allowArchivedFallback?: boolean;
      fallbackThreadTitle?: string;
      strictThreadId?: boolean;
      reopenSoftArchived?: boolean;
    },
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
      reopenSoftArchived: input.reopenSoftArchived ?? true,
      allowArchivedFallback: input.allowArchivedFallback,
      fallbackThreadTitle: input.fallbackThreadTitle,
      strictThreadId: input.strictThreadId,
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
    await this.maybeAutoNameThreadFromMessage({
      bot,
      thread,
      messageText: input.text,
      paseo,
    }).catch(() => {});
    this.maybeWatchThreadFirstByte({
      bot,
      thread,
      promptText: input.text,
      triggerSource: "manual",
      paseo,
    });
    return {
      ok: true,
      threadId: thread.threadId,
      agentId: thread.agentId,
    };
  }

  private hasAlternateFallbackCandidate(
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
    const breaker =
      this.routingFailover?.getCircuitBreaker() ?? this.modelRouter?.getCircuitBreaker();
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

  private maybeWatchThreadFirstByte(params: {
    bot: BotDefinition;
    thread: BotThreadSummary;
    promptText: string;
    triggerSource: RoutingTriggerSource;
    paseo: PaseoApi;
  }): void {
    if (!this.routingFailover || !this.modelRouter) {
      return;
    }
    const hostSettings = this.getHostModelRoutingSettings?.();
    if (hostSettings?.enabled === false) {
      return;
    }
    if (params.bot.routingPolicy?.allowCrossProviderRelay === false) {
      return;
    }
    const isPrimary =
      params.thread.isPrimary || params.bot.primaryAgentId === params.thread.agentId;
    const allowPrimaryRollover =
      params.bot.routingPolicy?.autoRolloverPrimaryThreads ??
      hostSettings?.autoRolloverPrimaryThreads ??
      true;
    if (isPrimary && allowPrimaryRollover === false) {
      return;
    }
    const activeRouting = this.modelRouter.getActiveRouting(params.thread.agentId);
    const relayDepth = this.routingFailover.getRelayDepth({
      agentId: params.thread.agentId,
      threadId: params.thread.threadId,
      modelRouter: this.modelRouter,
    });
    if (relayDepth >= 1) {
      return;
    }
    let currentProvider = activeRouting?.actualProvider || "";
    if (!currentProvider && params.bot.provider) {
      if (params.bot.model && !params.bot.provider.includes("/")) {
        currentProvider = `${params.bot.provider}/${params.bot.model}`;
      } else {
        currentProvider = params.bot.provider;
      }
    }
    if (
      !currentProvider ||
      !this.hasAlternateFallbackCandidate(params.bot, currentProvider, params.triggerSource)
    ) {
      return;
    }
    const timeoutSec =
      activeRouting?.firstByteTimeoutSec ??
      resolveDefaultFirstByteTimeoutSec(activeRouting?.presetId);
    this.routingFailover.watchFirstByte({
      agentId: params.thread.agentId,
      timeoutSec,
      presetId: activeRouting?.presetId ?? null,
      paseo: params.paseo as never,
      onTimeout: async () => {
        this.routingFailover?.getCircuitBreaker().recordFailure(currentProvider, {
          kind: "timeout",
          errorMessage: `first_byte_timeout:${timeoutSec}s`,
        });
        await this.rolloverThreadForProviderRelay({
          botId: params.bot.id,
          sourceThreadId: params.thread.threadId,
          sourceAgentId: params.thread.agentId,
          failedProvider: currentProvider,
          reason: `first_byte_timeout:${timeoutSec}s`,
          interruptedPrompt: params.promptText,
          triggerSource: params.triggerSource,
          paseo: params.paseo,
        });
      },
    });
  }

  private collectTaskContextForRelay(params: {
    threadIds?: readonly (string | null | undefined)[];
    agentIds?: readonly (string | null | undefined)[];
    explicitTaskIds?: readonly (string | null | undefined)[];
  }): { taskIds: string[]; promptTasks: RelayPromptTaskInput[] } {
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

  async rolloverThreadForProviderRelay(input: {
    botId: string;
    sourceThreadId?: string | null;
    sourceAgentId: string;
    failedProvider: string;
    reason: string;
    interruptedPrompt?: string | null;
    rawTimeline?: unknown;
    sourceMetadata?: unknown;
    triggerSource?: RoutingTriggerSource;
    excludeProviders?: readonly string[];
    explicitProfile?: string | null;
    explicitProvider?: string | null;
    explicitTier?: RoutingTier | null;
    explicitThinkingOptionId?: string | null;
    bypassRelayDepthLimit?: boolean;
    routingEvent?: "relayed" | "switched" | "stepped_down";
    auditAction?: string;
    headlineOverride?: string | null;
    explicitTaskId?: string | null;
    paseo: PaseoApi | null | undefined;
    nowMs?: number;
  }): Promise<{
    relayed: boolean;
    reason?: string;
    newThreadId?: string;
    newAgentId?: string;
    plannedProvider?: string;
    actualProvider?: string;
    relayDepth?: number;
    headline?: string;
    decision?: AgentRoutingMetadata;
  }> {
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
    let archivedOldAgent = false;
    let rolloverCommitted = false;
    try {
      const existingMeta =
        parseAgentRoutingMetadata(input.sourceMetadata) ??
        this.modelRouter.getActiveRouting(input.sourceAgentId);
      const plannedProvider =
        existingMeta?.plannedProvider?.trim() || input.failedProvider.trim() || "unknown";
      const normalizedBotSpec = bot.provider
        ? (() => {
            const split = splitBotProviderSpec(bot.provider, bot.model);
            return split.provider && split.model
              ? `${split.provider}/${split.model}`
              : (split.provider ?? bot.provider);
          })()
        : undefined;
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

      // Stop the old managed agent before spawning the continuation agent to avoid dual runs.
      this.rolloverArchivingAgentIds.add(sourceAgentKey);
      const oldRef = input.paseo.agents.ref(input.sourceAgentId) as
        | { archive?: () => Promise<unknown> }
        | undefined;
      if (typeof oldRef?.archive === "function") {
        archivedOldAgent = true;
        await oldRef.archive().catch(() => {});
      }
      this.routingFailover?.releaseConcurrencySlot(input.sourceAgentId);
      clearDispatchToolCallBudget(input.sourceAgentId);
      this.modelRouter.forgetActiveRouting(input.sourceAgentId);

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
      const newThreadId = this.generateUniqueThreadId("thr_relay");
      const newTitle = sourceThread.title.slice(0, 120);
      const sourceIsScheduled = this.isScheduledRunContext(
        sourceThread,
        sourceThread.threadId,
        sourceThread.agentId || input.sourceAgentId,
      );
      const newAgentId = await this.createManagedThreadAgent({
        bot,
        threadId: newThreadId,
        title: newTitle,
        paseo: input.paseo,
        triggeredByMemberId: sourceIsScheduled ? null : sourceThread.createdByMemberId,
        triggerSource: "relay",
        routingOverride: { decision: nextDecision, adapted: routeRes.adapted },
      });
      if (!newAgentId) {
        return { relayed: false, reason: "create_failed" };
      }
      this.routingFailover?.recordRelayDepth({
        agentId: newAgentId,
        threadId: newThreadId,
        depth: nextRelayDepth,
      });

      const nowMs = input.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const headline = redactSecrets(
        input.headlineOverride?.trim() ||
          formatRoutingRelayHeadline(plannedProvider, nextDecision.actualProvider, input.reason),
      );

      // Keep original thread history read-only and archived without deleting or mutating it.
      this.memoryStore.setThreadArchived(sourceThread.threadId, true, "user", nowIso);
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
      if (isPrimary) {
        this.syncBotPrimaryAgentId(bot.id, newAgentId, nowIso);
      }

      // Sync active scheduled runs so completion settles on the continuation thread/agent.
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
        this.memoryStore.patchTriggerRunDispatch(run.runId, {
          threadId: newThreadId,
          threadTitle: newTitle,
          agentId: newAgentId,
          fallbackReason: headline,
        });
      }
      if (activeRunsMap.size > 0) {
        this.registerActiveRunTarget(newThreadId, newAgentId);
        this.refreshActiveRunTarget(sourceThread.threadId, input.sourceAgentId, nowMs);
      }
      rolloverCommitted = true;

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
      await this.sendMarkedTextWithQueueFallback(newAgentId, relayPrompt, input.paseo);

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
      if (archivedOldAgent && !rolloverCommitted) {
        this.handleManagedAgentArchived(input.sourceAgentId);
      }
      this.routingFailover?.endRelay(relayKey);
    }
  }

  async relayDispatchedChildAgent(input: {
    agentId: string;
    workspaceId?: string | null;
    failedProvider: string;
    reason: string;
    interruptedPrompt?: string | null;
    rawTimeline?: unknown;
    metadata?: unknown;
    labels?: Readonly<Record<string, string | undefined>> | null;
    title?: string | null;
    systemPrompt?: string | null;
    turnId?: string | null;
    excludeProviders?: readonly string[];
    explicitProfile?: string | null;
    explicitProvider?: string | null;
    explicitTier?: RoutingTier | null;
    explicitThinkingOptionId?: string | null;
    bypassRelayDepthLimit?: boolean;
    routingEvent?: "relayed" | "switched" | "stepped_down";
    auditAction?: string;
    headlineOverride?: string | null;
    explicitTaskId?: string | null;
    triggerSource?: RoutingTriggerSource;
    paseo: PaseoApi | null | undefined;
    nowMs?: number;
  }): Promise<{
    relayed: boolean;
    reason?: string;
    newAgentId?: string;
    newDispatchId?: string;
    plannedProvider?: string;
    actualProvider?: string;
    relayDepth?: number;
    failoverHops?: number;
    headline?: string;
    decision?: AgentRoutingMetadata;
  }> {
    if (!this.modelRouter) {
      return { relayed: false, reason: "router_unavailable" };
    }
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
    const existingRouting =
      parseAgentRoutingMetadata(input.metadata) ?? this.modelRouter.getActiveRouting(input.agentId);
    const currentRelayDepth =
      this.routingFailover?.getRelayDepth({
        agentId: input.agentId,
        metadata: input.metadata,
        modelRouter: this.modelRouter,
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
      const normalizedBotSpec = bot.provider
        ? (() => {
            const split = splitBotProviderSpec(bot.provider, bot.model);
            return split.provider && split.model
              ? `${split.provider}/${split.model}`
              : (split.provider ?? bot.provider);
          })()
        : undefined;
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
      const triedProviders = Array.from(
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
      const nowMs = input.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      let archivedOld = false;
      const circuitBreaker =
        this.routingFailover?.getCircuitBreaker() ?? this.modelRouter.getCircuitBreaker();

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

      // Prefer full user instruction from rawTimeline (matching turnId first, then first user_message).
      const timelineEntries = readTimelineEntries(input.rawTimeline);
      let fullInstructionFromTimeline: string | null = null;
      const cleanTurnId = input.turnId?.trim() || "";
      if (cleanTurnId) {
        for (const entry of timelineEntries) {
          if (entry.turnId !== cleanTurnId) continue;
          const item = unwrapTimelineItem(entry);
          if (item.type === "user_message") {
            const text = extractMessageText(item);
            if (text && text.trim()) {
              fullInstructionFromTimeline = text.trim();
              break;
            }
          }
        }
      }
      if (!fullInstructionFromTimeline) {
        for (const entry of timelineEntries) {
          const item = unwrapTimelineItem(entry);
          if (item.type === "user_message") {
            const text = extractMessageText(item);
            if (text && text.trim()) {
              fullInstructionFromTimeline = text.trim();
              break;
            }
          }
        }
      }
      const effectiveInterruptedPrompt =
        fullInstructionFromTimeline ??
        input.interruptedPrompt ??
        primaryDispatch?.promptPreview ??
        null;

      const supersedeOldChild = async () => {
        if (archivedOld) return;
        archivedOld = true;
        for (const dsp of activeDispatches) {
          this.settlementGuard.clearDispatchPaused(dsp.dispatchId);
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
        this.modelRouter?.forgetActiveRouting(input.agentId);
      };

      const baseLabels: Record<string, string> = {};
      for (const [k, v] of Object.entries(input.labels ?? {})) {
        if (typeof v === "string") {
          baseLabels[k] = v;
        }
      }

      const startHop =
        isExplicitSwitch || input.bypassRelayDepthLimit ? Math.min(4, currentHop) : currentHop + 1;
      const endHop = isExplicitSwitch || input.bypassRelayDepthLimit ? startHop : 2;
      for (let nextHop = startHop; nextHop <= endHop; nextHop += 1) {
        const hasExplicitProfile = Boolean(input.explicitProfile?.trim());
        const routeRes = await this.modelRouter.resolve({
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
                readonly: existingRouting?.readonly,
                leaf: existingRouting?.leaf,
                lazyToolConfig: existingRouting?.lazyToolConfig ?? null,
              }),
          allowInteractiveOverride,
          fallbackDefaultProvider: normalizedBotSpec,
          excludeProviders: triedProviders,
          plannedProviderOverride: plannedProvider,
        });
        if (!routeRes.ok) {
          return { relayed: false, reason: routeRes.reason };
        }

        const nextProvider = routeRes.decision.actualProvider;
        const reservationKey = this.routingFailover
          ? `pending:relay:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
          : null;
        if (
          reservationKey &&
          this.routingFailover &&
          !this.routingFailover.acquireConcurrencySlot(reservationKey, nextProvider)
        ) {
          triedProviders.push(nextProvider);
          if (nextHop >= endHop) {
            return { relayed: false, reason: "create_failed" };
          }
          continue;
        }
        const headline = redactSecrets(
          input.headlineOverride?.trim() ||
            formatRoutingRelayHeadline(plannedProvider, nextProvider, input.reason),
        );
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
        const attemptSystemPrompt = appendToolCallBudgetSystemPrompt(
          cleanSystemPrompt || undefined,
          routeRes.decision.maxToolCalls,
          {
            softMaxToolCalls: routeRes.decision.softMaxToolCalls,
            maxTurns: routeRes.decision.maxTurns,
          },
        );

        let created: { id: string } | null = null;
        let appliedMode: string | undefined;
        let lastErr: unknown = null;
        const nextLabels: Record<string, string> = {
          ...baseLabels,
          ...(routeRes.decision.leaf ? { [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true" } : {}),
          ...(routeRes.decision.readonly
            ? { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" }
            : {}),
        };
        if (hasExplicitProfile && !routeRes.decision.readonly) {
          delete nextLabels[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY];
        }
        this.botTaskService?.beginPluginDispatchCreate(workspaceId);
        try {
          for (let i = 0; i < routeRes.adapted.modeCandidates.length; i += 1) {
            const candidateMode = routeRes.adapted.modeCandidates[i];
            const attemptMeta: AgentRoutingMetadata = {
              ...routeRes.decision,
              plannedProvider: isExplicitSwitch ? nextProvider : plannedProvider,
              fallbackUsed: isExplicitSwitch ? routeRes.decision.fallbackUsed : true,
              failoverHops: nextHop,
              relayDepth: nextRelayDepth,
              relayFromAgentId: input.agentId,
              firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
              ...(isExplicitSwitch ? { switchedFromProvider: input.failedProvider } : {}),
            };
            if (candidateMode) {
              attemptMeta.modeId = candidateMode;
            } else {
              delete attemptMeta.modeId;
            }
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
                prompt: relayPrompt,
                background: false,
                ...(Object.keys(nextLabels).length > 0 ? { labels: nextLabels } : {}),
                metadata: {
                  [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: bot.id,
                  ...(primaryTaskId ? { [TEAM_COLLAB_TASK_ID_META_KEY]: primaryTaskId } : {}),
                  ...(allowInteractiveOverride
                    ? { [TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]: "true" }
                    : {}),
                  [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(attemptMeta),
                },
                ...(cleanTitle ? { title: cleanTitle } : {}),
              });
              appliedMode = candidateMode;
              break;
            } catch (err) {
              if (
                !candidateMode ||
                !isUnsupportedModeError(err) ||
                i === routeRes.adapted.modeCandidates.length - 1
              ) {
                lastErr = err;
                break;
              }
              lastErr = err;
            }
          }
          if (created && reservationKey && this.routingFailover) {
            this.routingFailover.transferConcurrencySlot(reservationKey, created.id, {
              snapshot: (created as { current?: () => unknown }).current?.(),
            });
          }
        } finally {
          if (!created && reservationKey && this.routingFailover) {
            this.routingFailover.releaseConcurrencySlot(reservationKey);
          }
          this.botTaskService?.endPluginDispatchCreate(workspaceId);
        }

        if (!created) {
          const errClass = classifyFailoverError(lastErr);
          if (errClass.retryable && errClass.kind !== "non_retryable") {
            circuitBreaker.recordFailure(nextProvider, {
              kind: errClass.kind,
              errorMessage: errClass.errorMessage,
              quotaResetAt: errClass.quotaResetAt,
            });
          }
          triedProviders.push(nextProvider);
          if (!errClass.retryable || nextHop >= endHop) {
            return { relayed: false, reason: "create_failed" };
          }
          continue;
        }

        // Supersede the failed child only AFTER successor creation succeeds.
        await supersedeOldChild();

        const finalDecision: AgentRoutingMetadata = {
          ...routeRes.decision,
          plannedProvider: isExplicitSwitch ? nextProvider : plannedProvider,
          fallbackUsed: isExplicitSwitch ? routeRes.decision.fallbackUsed : true,
          failoverHops: nextHop,
          relayDepth: nextRelayDepth,
          relayFromAgentId: input.agentId,
          firstByteTimeoutSec: routeRes.firstByteTimeoutSec,
          ...(isExplicitSwitch ? { switchedFromProvider: input.failedProvider } : {}),
        };
        if (appliedMode) {
          finalDecision.modeId = appliedMode;
        } else {
          delete finalDecision.modeId;
        }
        this.modelRouter.registerActiveRouting(created.id, finalDecision);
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
      }

      return { relayed: false, reason: "max_failover_hops_exceeded" };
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

    const normalizedBotSpec = bot.provider?.trim()
      ? (() => {
          const split = splitBotProviderSpec(bot.provider.trim(), bot.model);
          return split.provider && split.model
            ? `${split.provider}/${split.model}`
            : (split.provider ?? bot.provider.trim());
        })()
      : undefined;

    const hasExplicitProfile = Boolean(input.profile?.trim());
    const isManagedBotThread = Boolean(threadByAgent || managedMeta);
    const preservedMetaOverrides =
      !hasExplicitProfile && existingMeta
        ? {
            readonly: existingMeta.readonly,
            ...(isManagedBotThread ? {} : { leaf: existingMeta.leaf }),
            lazyToolConfig: existingMeta.lazyToolConfig ?? null,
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
    const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();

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
      const relayRes = await this.rolloverThreadForProviderRelay({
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
      const relayRes = await this.relayDispatchedChildAgent({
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

  async maybeAutoNameThreadFromMessage(params: {
    bot: BotDefinition;
    thread: BotThreadSummary;
    messageText: string | null | undefined;
    paseo?: PaseoApi | null;
  }): Promise<BotThreadSummary | null> {
    const latest = this.memoryStore.getThread(params.thread.threadId) ?? params.thread;
    if (
      latest.isPrimary ||
      latest.archivedAt ||
      resolveBotThreadKind(latest) !== "human" ||
      (latest.titleSource ?? "user") !== "default"
    ) {
      return null;
    }
    const autoTitle = formatAutoThreadTitleFromMessage(params.messageText ?? "");
    if (!autoTitle) {
      return null;
    }
    const updated = this.memoryStore.renameThread(latest.threadId, autoTitle, "auto");
    if (updated && params.paseo?.agents?.ref) {
      const ref = params.paseo.agents.ref(updated.agentId) as {
        setTitle?: (title: string) => Promise<unknown>;
      };
      if (typeof ref?.setTitle === "function") {
        await ref.setTitle(autoTitle).catch(() => {});
      }
    }
    return updated;
  }

  maybeAdoptHostThreadTitle(params: {
    bot: BotDefinition;
    thread: BotThreadSummary;
    hostTitle: string | null | undefined;
  }): BotThreadSummary | null {
    const latest = this.memoryStore.getThread(params.thread.threadId) ?? params.thread;
    if (latest.isPrimary || latest.archivedAt || resolveBotThreadKind(latest) !== "human") {
      return null;
    }
    const source = latest.titleSource ?? "user";
    if (source !== "auto" && source !== "default") {
      return null;
    }
    const candidate =
      typeof params.hostTitle === "string" ? params.hostTitle.trim().slice(0, 120) : "";
    if (
      !candidate ||
      candidate === latest.title ||
      isBotThreadPlaceholderTitle(candidate, params.bot.name)
    ) {
      return null;
    }
    return this.memoryStore.renameThread(latest.threadId, candidate, "auto");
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

  private requireActivePrimaryThread(bot: BotDefinition, contextLabel: string): BotThreadSummary {
    const primary = this.memoryStore.listThreads(bot.id).find((t) => t.isPrimary) ?? null;
    if (!primary) {
      throw new Error(
        `${contextLabel} on bot '${bot.id}' is configured with threadMode 'primary', but no active primary thread is set. Set a primary thread first or switch threadMode to 'dedicated'.`,
      );
    }
    return primary;
  }

  async resolveScheduleTargetThread(
    bot: BotDefinition,
    schedule: BotSchedule,
    paseo: PaseoApi,
    options?: { triggerSource?: RoutingTriggerSource; nowMs?: number },
  ): Promise<{
    thread: BotThreadSummary;
    delivery: BotTriggerRunDelivery;
    fallbackReason?: string;
  }> {
    const triggerSource = options?.triggerSource ?? "scheduled";
    const useDedicated = (schedule.threadMode ?? "dedicated") === "dedicated";
    if (useDedicated) {
      const thread = await this.ensureDedicatedScheduleThread(bot, schedule, paseo, {
        triggerSource,
        ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      });
      if (thread.isPrimary && resolveBotThreadKind(thread) !== "schedule") {
        throw new Error(
          `Dedicated schedule thread creation for bot '${bot.id}' schedule '${schedule.name}' (${schedule.id}) unexpectedly returned the primary thread: ${DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON}`,
        );
      }
      return { thread, delivery: "dedicated" };
    }
    const thread = this.requireActivePrimaryThread(
      bot,
      `Schedule '${schedule.name}' (${schedule.id})`,
    );
    return { thread, delivery: "primary" };
  }

  async resolveEventTargetThread(
    bot: BotDefinition,
    sub: BotEventSubscription,
    paseo: PaseoApi,
    options?: {
      triggerSource?: RoutingTriggerSource;
      nowMs?: number;
      threadRotation?: BotScheduleThreadRotation;
    },
  ): Promise<{
    thread: BotThreadSummary;
    delivery: "dedicated" | "primary";
  }> {
    const triggerSource = options?.triggerSource ?? "background";
    const useDedicated = (sub.threadMode ?? "dedicated") === "dedicated";
    if (useDedicated) {
      const thread = await this.ensureDedicatedEventThread(bot, sub, paseo, {
        triggerSource,
        ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
        ...(options?.threadRotation ? { threadRotation: options.threadRotation } : {}),
      });
      if (thread.isPrimary && resolveBotThreadKind(thread) !== "schedule") {
        throw new Error(
          `Dedicated event thread creation for bot '${bot.id}' subscription '${sub.id}' (${sub.eventKind}) unexpectedly returned the primary thread: ${DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON}`,
        );
      }
      return { thread, delivery: "dedicated" };
    }
    const thread = this.requireActivePrimaryThread(
      bot,
      `Event subscription '${sub.id}' (${sub.eventKind})`,
    );
    return { thread, delivery: "primary" };
  }

  async resolveManualRunTargetThread(
    bot: BotDefinition,
    schedule: BotSchedule | null,
    actorMemberId: string | null | undefined,
    paseo: PaseoApi,
    options?: {
      threadMode?: BotScheduleThreadMode;
      threadRotation?: BotScheduleThreadRotation;
      dedicatedTriggerId?: string | null;
      dedicatedTitle?: string | null;
      nowMs?: number;
    },
  ): Promise<{
    thread: BotThreadSummary;
    delivery: BotTriggerRunDelivery;
    fallbackReason?: string;
  }> {
    if (schedule) {
      const effectiveMode = options?.threadMode ?? schedule.threadMode ?? "dedicated";
      if (effectiveMode === "dedicated") {
        const thread = await this.ensureDedicatedScheduleThread(bot, schedule, paseo, {
          ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
          ...(options?.threadRotation ? { threadRotation: options.threadRotation } : {}),
        });
        if (thread.isPrimary && resolveBotThreadKind(thread) !== "schedule") {
          throw new Error(
            `Dedicated schedule thread creation for bot '${bot.id}' schedule '${schedule.name}' (${schedule.id}) unexpectedly returned the primary thread: ${DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON}`,
          );
        }
        return { thread, delivery: "dedicated" };
      }
      const thread = this.requireActivePrimaryThread(
        bot,
        `Schedule '${schedule.name}' (${schedule.id})`,
      );
      return { thread, delivery: "primary" };
    } else if (options?.threadMode === "dedicated") {
      const triggerId = options.dedicatedTriggerId?.trim() || "manual";
      const name =
        options.dedicatedTitle?.trim() ||
        (triggerId === BOT_PERIODIC_LEARNING_SCHEDULE_ID ? "Periodic Learning Digest" : triggerId);
      const thread = await this.ensureDedicatedScheduleThread(bot, { id: triggerId, name }, paseo, {
        ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
        ...(options?.threadRotation ? { threadRotation: options.threadRotation } : {}),
      });
      if (thread.isPrimary && resolveBotThreadKind(thread) !== "schedule") {
        throw new Error(
          `Dedicated manual run thread creation for bot '${bot.id}' trigger '${name}' (${triggerId}) unexpectedly returned the primary thread: ${DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON}`,
        );
      }
      return { thread, delivery: "dedicated" };
    } else if (options?.threadMode === "primary") {
      const thread = this.requireActivePrimaryThread(bot, "Manual run");
      return { thread, delivery: "primary" };
    }
    const thread = await this.ensureThreadAgent({
      bot,
      actorMemberId,
      paseo,
    });
    return { thread, delivery: "primary" };
  }

  async sendAutomatedMessage(
    botId: string,
    text: string,
    paseo: PaseoApi | null | undefined,
    options?: {
      schedule?: BotSchedule;
      threadId?: string | null;
      strictThreadId?: boolean;
      alreadyPersisted?: boolean;
      triggerSource?: RoutingTriggerSource;
    },
  ): Promise<{
    ok: boolean;
    threadId: string;
    agentId: string;
    delivery?: BotTriggerRunDelivery;
    fallbackReason?: string;
  }> {
    const bot = this.botStore.getBot(botId);
    if (!bot) {
      throw new Error(`Bot '${botId}' not found`);
    }
    if (!paseo?.agents?.ref) {
      throw new Error("Paseo agents API is unavailable on this host");
    }

    const effectiveTriggerSource: RoutingTriggerSource =
      options?.triggerSource ?? (options?.schedule ? "scheduled" : "background");
    const useDedicated =
      options?.schedule !== undefined &&
      (options.schedule.threadMode ?? "dedicated") === "dedicated";
    let thread: BotThreadSummary;
    let delivery: BotTriggerRunDelivery | undefined;
    if (options?.strictThreadId && options.threadId) {
      const matched = this.memoryStore
        .listThreads(bot.id)
        .find((thr) => thr.threadId === options.threadId);
      if (!matched) {
        throw new Error(
          `Target thread '${options.threadId}' is archived or unavailable; skipped automated callback to avoid cross-routing`,
        );
      }
      thread = matched;
    } else {
      const requestedThreadId =
        options?.threadId &&
        this.memoryStore.listThreads(bot.id).some((thr) => thr.threadId === options.threadId)
          ? options.threadId
          : undefined;
      if (useDedicated) {
        thread = await this.ensureDedicatedScheduleThread(bot, options.schedule!, paseo, {
          triggerSource: effectiveTriggerSource,
        });
        if (thread.isPrimary && resolveBotThreadKind(thread) !== "schedule") {
          throw new Error(
            `Dedicated schedule thread creation for bot '${bot.id}' schedule '${options.schedule!.name}' (${options.schedule!.id}) unexpectedly returned the primary thread: ${DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON}`,
          );
        }
        delivery = "dedicated";
      } else if (options?.schedule !== undefined && !requestedThreadId) {
        thread = this.requireActivePrimaryThread(
          bot,
          `Schedule '${options.schedule.name}' (${options.schedule.id})`,
        );
        delivery = "primary";
      } else {
        thread = await this.ensureThreadAgent({
          bot,
          ...(requestedThreadId ? { requestedThreadId } : {}),
          actorMemberId: bot.ownerMemberId,
          paseo,
          triggerSource: effectiveTriggerSource,
        });
      }
    }
    await this.sendMarkedTextWithQueueFallback(thread.agentId, text, paseo);

    const now = new Date().toISOString();
    this.memoryStore.clearThreadTurnStop(thread.threadId, now);
    this.maybeWatchThreadFirstByte({
      bot,
      thread,
      promptText: text,
      triggerSource: effectiveTriggerSource,
      paseo,
    });
    return {
      ok: true,
      threadId: thread.threadId,
      agentId: thread.agentId,
      ...(delivery ? { delivery } : {}),
    };
  }

  private resolveOverflowDir(): string | null {
    const botsRootDir = this.botStore.botsRootDir;
    if (botsRootDir && botsRootDir.trim()) {
      return resolveResultOverflowDir(botsRootDir.trim());
    }
    return null;
  }

  private resolveDispatchCallbackThread(
    bot: BotDefinition,
    dispatch: BotDispatchRecord,
  ): { kind: "explicit" | "recovered"; threadId: string } | { kind: "missing" } {
    const explicitThreadId = dispatch.sourceThreadId?.trim();
    if (explicitThreadId) {
      return { kind: "explicit", threadId: explicitThreadId };
    }
    const cleanTaskId = dispatch.taskId?.trim();
    if (cleanTaskId) {
      const task = this.memoryStore.getTask(cleanTaskId);
      const taskSourceThreadId = task?.sourceThreadId?.trim();
      if (taskSourceThreadId) {
        const thr = this.memoryStore.getThread(taskSourceThreadId);
        if (thr && thr.botId === bot.id && !thr.archivedAt) {
          return { kind: "recovered", threadId: thr.threadId };
        }
      }
      const links = this.memoryStore.listTaskLinks(cleanTaskId);
      for (const link of links) {
        if (link.kind !== "thread" || link.relation !== "origin") {
          continue;
        }
        const candidateId = link.targetId?.trim();
        if (!candidateId) {
          continue;
        }
        const thr = this.memoryStore.getThread(candidateId);
        if (thr && thr.botId === bot.id && !thr.archivedAt) {
          return { kind: "recovered", threadId: thr.threadId };
        }
      }
    }
    return { kind: "missing" };
  }

  private async notifyMissingDispatchCallbackThread(
    bot: BotDefinition,
    dispatch: BotDispatchRecord,
    errMsg: string,
  ): Promise<void> {
    if (!this.botNotifier) {
      return;
    }
    try {
      await this.botNotifier.notifyTeammates({
        bot,
        hostId: this.getHostId(),
        title: `派发回调「${dispatch.dispatchId}」缺少目标线程`,
        body: errMsg,
        severity: "warning",
        targetMemberIds: [bot.ownerMemberId],
      });
    } catch (notifyErr) {
      console.warn(
        `[TeamCollab] Failed to notify owner for missing dispatch callback thread '${dispatch.dispatchId}':`,
        notifyErr,
      );
    }
  }

  private async notifyPermanentDispatchCallbackFailure(
    dispatch: BotDispatchRecord,
    reason: string,
  ): Promise<void> {
    if (!this.botNotifier) {
      return;
    }
    const cleanReason = reason.trim() || "Callback delivery permanently failed";
    if (cleanReason === CALLBACK_EXPIRED_TTL_ERROR) {
      if (this.failureAlertDeduper.claim("ttl_storm_suppressed:dispatch")) {
        console.warn(
          `[TeamCollab] Suppressing per-row dispatch callback TTL expiry notifications (first dispatchId=${dispatch.dispatchId}).`,
        );
      }
      return;
    }
    const category = classifyCallbackFailureCategory(cleanReason);
    if (!this.failureAlertDeduper.claim(`dispatch:${dispatch.dispatchId}:${category}`)) {
      return;
    }
    const bot = this.botStore.getBot(dispatch.sourceBotId);
    if (!bot) {
      return;
    }
    try {
      await this.botNotifier.notifyTeammates({
        bot,
        hostId: this.getHostId(),
        title: `派发回调「${dispatch.dispatchId}」永久失败`,
        body: redactSecrets(cleanReason).slice(0, 500),
        severity: "warning",
        targetMemberIds: [bot.ownerMemberId],
        ...(dispatch.sourceThreadId ? { threadId: dispatch.sourceThreadId } : {}),
      });
    } catch (notifyErr) {
      console.warn(
        `[TeamCollab] Failed to notify owner for permanent dispatch callback failure '${dispatch.dispatchId}':`,
        notifyErr,
      );
    }
  }

  startDispatchCallbackRetry(paseo?: PaseoApi | null): number | null {
    return this.dispatchCallbackChannel.start(paseo);
  }

  retryPendingDispatchCallbacks(
    paseo: PaseoApi | null | undefined = this.getPaseo?.(),
    nowMs: number = Date.now(),
  ): Promise<{ retried: number; delivered: number }> {
    return this.dispatchCallbackChannel.retryPending(paseo, nowMs);
  }

  private prepareDispatchCallbackMessage(
    dispatch: BotDispatchRecord,
    textOverride?: string | null,
    nowMs: number = Date.now(),
  ):
    | { ok: true; callbackThreadId: string; text: string }
    | {
        ok: false;
        reason: string;
        retryability: "permanent" | "retryable";
        missingThread?: boolean;
      } {
    const bot = this.botStore.getBot(dispatch.sourceBotId);
    if (!bot) {
      return {
        ok: false,
        reason: `Source bot '${dispatch.sourceBotId}' was not found`,
        retryability: "permanent",
      };
    }
    const triggerId = `dispatch:${dispatch.dispatchId}`;
    const scheduler = this.getScheduler?.();
    if (scheduler) {
      const blocked = scheduler.checkAutoRunGuardrailsForSource(bot, "event", triggerId, nowMs, {
        skipHourlyRateLimit: true,
      });
      if (blocked) {
        return {
          ok: false,
          reason: blocked.summary || `Blocked by guardrail (${blocked.status})`,
          retryability: "permanent",
        };
      }
    } else if (bot.guardrails.pausedByGuardrail) {
      return {
        ok: false,
        reason: `Bot '${bot.id}' is paused by guardrail`,
        retryability: "permanent",
      };
    }
    const callbackTarget = this.resolveDispatchCallbackThread(bot, dispatch);
    if (callbackTarget.kind === "missing") {
      const prefix = dispatch.status === "closed" ? "Dispatch close callback" : "Dispatch callback";
      return {
        ok: false,
        reason: `${prefix} '${dispatch.dispatchId}' for agent '${dispatch.targetAgentId}' is missing an active source thread; refusing to fall back to primary thread.`,
        retryability: "permanent",
        missingThread: true,
      };
    }
    const callbackThreadId = callbackTarget.threadId;
    const activeThread = this.memoryStore
      .listThreads(bot.id)
      .find((thr) => thr.threadId === callbackThreadId);
    if (!activeThread) {
      return {
        ok: false,
        reason: `Target thread '${callbackThreadId}' is archived or unavailable; skipped automated callback to avoid cross-routing`,
        retryability: "permanent",
      };
    }
    if (textOverride && textOverride.trim()) {
      return { ok: true, callbackThreadId, text: textOverride };
    }
    if (dispatch.status === "closed") {
      const lines = [
        "[Dispatched Agent Closed]",
        `Dispatch ID: ${dispatch.dispatchId}`,
        ...(dispatch.taskId ? [`Task ID: ${dispatch.taskId}`] : []),
        `Agent ID: ${dispatch.targetAgentId}`,
        ...(dispatch.workspaceId ? [`Workspace ID: ${dispatch.workspaceId}`] : []),
        "Status: closed",
        "Summary: Target agent was closed or archived before completing its active turn.",
      ];
      return { ok: true, callbackThreadId, text: lines.join("\n") };
    }
    const settledCallbackSummary =
      settleDelegationResultWithOverflow({
        raw: dispatch.resultSummary,
        scopeKey: dispatch.dispatchId,
        overflowDir: this.resolveOverflowDir(),
        surface: "dispatchCallbackSummary",
      }).text || "(no summary)";
    const lines = [
      "[Dispatched Agent Result]",
      `Dispatch ID: ${dispatch.dispatchId}`,
      ...(dispatch.taskId ? [`Task ID: ${dispatch.taskId}`] : []),
      `Agent ID: ${dispatch.targetAgentId}`,
      ...(dispatch.workspaceId ? [`Workspace ID: ${dispatch.workspaceId}`] : []),
      `Status: ${dispatch.status}`,
      `Summary:\n${settledCallbackSummary}`,
    ];
    return { ok: true, callbackThreadId, text: lines.join("\n") };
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
    turnId?: string | null;
    turnStartedAtMs?: number | null;
    dispatchId?: string | null;
    paseo: PaseoApi | null | undefined;
    nowMs?: number;
  }): Promise<void> {
    return this.settlementGuard.withAgentLock(params.agentId, () =>
      this.handleDispatchedAgentTurnAfterUnlocked(params),
    );
  }

  private async handleDispatchedAgentTurnAfterUnlocked(params: {
    agentId: string;
    workspaceId?: string | null;
    outcomeKind: string;
    stopKind: string;
    asksUser: boolean;
    resultSummary?: string | null;
    errorMessage?: string | null;
    prUrl?: string | null;
    changedFiles?: readonly string[];
    turnId?: string | null;
    turnStartedAtMs?: number | null;
    dispatchId?: string | null;
    paseo: PaseoApi | null | undefined;
    nowMs?: number;
  }): Promise<void> {
    const active = this.memoryStore.listActiveDispatchesByTargetAgentId(params.agentId);
    if (active.length === 0) {
      return;
    }

    const normalizedDispatchId = params.dispatchId?.trim() || null;
    const normalizedTurnId = params.turnId?.trim() || null;
    let dispatch: BotDispatchRecord | undefined;
    if (normalizedDispatchId) {
      dispatch = active.find((d) => d.dispatchId === normalizedDispatchId);
    } else {
      if (normalizedTurnId) {
        dispatch = active.find((d) => d.turnId === normalizedTurnId);
      }
      if (!dispatch) {
        const eligible = active.filter((d) => {
          if (normalizedTurnId && d.queuedBehindTurnId === normalizedTurnId) {
            return false;
          }
          if (normalizedTurnId && d.turnId && d.turnId !== normalizedTurnId) {
            return false;
          }
          if (
            !d.turnId &&
            d.action === "send" &&
            isTurnStaleForRecord({
              turnStartedAtMs: params.turnStartedAtMs,
              recordCreatedAt: d.createdAt,
            })
          ) {
            return false;
          }
          return true;
        });
        dispatch = eligible[0];
      }
    }
    if (!dispatch) {
      return;
    }

    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const rawSummary = params.resultSummary?.trim() || params.errorMessage?.trim() || null;

    if (params.asksUser || params.stopKind === "asks_user") {
      this.settlementGuard.markDispatchPaused(dispatch.dispatchId);
      if (!dispatch.notifyOnComplete) {
        return;
      }
      const settledPauseNote =
        settleDelegationResultWithOverflow({
          raw: rawSummary,
          scopeKey: dispatch.dispatchId,
          overflowDir: this.resolveOverflowDir(),
          surface: "dispatchCallbackSummary",
        }).text || null;
      await this.dispatchWakeupHooks?.onPaused?.(dispatch, settledPauseNote, params.paseo, nowIso);
      return;
    }

    this.settlementGuard.clearDispatchPaused(dispatch.dispatchId);
    let nextStatus: "completed" | "aborted" | "failed" = "failed";
    if (params.outcomeKind === "completed") {
      nextStatus = "completed";
    } else if (params.outcomeKind === "canceled") {
      nextStatus = "aborted";
    }

    const updatedDispatch = this.memoryStore.updateBotDispatchStatus(dispatch.dispatchId, {
      status: nextStatus,
      resultSummary: rawSummary,
      completedAt: nowIso,
      updatedAt: nowIso,
    }) ?? { ...dispatch, status: nextStatus, resultSummary: rawSummary };
    if (!dispatch.notifyOnComplete) {
      return;
    }
    const filesList = (params.changedFiles ?? []).slice(0, 8);
    const workspaceId = params.workspaceId ?? dispatch.workspaceId;
    const settledCallbackSummary =
      settleDelegationResultWithOverflow({
        raw: rawSummary,
        scopeKey: dispatch.dispatchId,
        overflowDir: this.resolveOverflowDir(),
        surface: "dispatchCallbackSummary",
      }).text || "(no summary)";
    const lines = [
      "[Dispatched Agent Result]",
      `Dispatch ID: ${dispatch.dispatchId}`,
      ...(dispatch.taskId ? [`Task ID: ${dispatch.taskId}`] : []),
      `Agent ID: ${dispatch.targetAgentId}`,
      ...(workspaceId ? [`Workspace ID: ${workspaceId}`] : []),
      `Status: ${nextStatus}`,
      ...(params.prUrl ? [`PR: ${params.prUrl}`] : []),
      ...(filesList.length > 0 ? [`Changed Files: ${filesList.join(", ")}`] : []),
      `Summary:\n${settledCallbackSummary}`,
    ];
    await this.dispatchCallbackChannel.deliverTerminalCallback({
      dispatch: updatedDispatch,
      nowIso,
      paseo: params.paseo,
      textOverride: lines.join("\n"),
    });
  }

  getLastOrphanSweepMs(): number {
    return this.lastOrphanSweepMs;
  }

  getOrphanSweepCount(): number {
    return this.orphanSweepCount;
  }

  private async probeAgentForDispatchClose(
    agentId: string,
    paseo: PaseoApi | null | undefined,
    deadlineMs: number,
    options: { allowTimeline: boolean; requireUnarchivedForTimeline: boolean },
  ): Promise<{
    status: string | null;
    archivedAt: string | null;
    attentionReason: string | null;
    lastActivityAt: string | null;
    workspaceId: string | null;
    timelinePage: unknown;
  }> {
    const empty = {
      status: null,
      archivedAt: null,
      attentionReason: null,
      lastActivityAt: null,
      workspaceId: null,
      timelinePage: null,
    };
    const ref = paseo?.agents?.ref?.(agentId) as
      | {
          refresh?: () => Promise<unknown>;
          current?: () => Record<string, unknown> | null | undefined;
          timeline?: {
            refetch?: (opts: {
              direction: "tail";
              limit: number;
              wholeTurns: boolean;
            }) => Promise<unknown>;
          };
        }
      | undefined;
    if (!ref) {
      return empty;
    }

    const remainingBeforeRefresh = deadlineMs - Date.now();
    let snap: Record<string, unknown> | null = null;
    if (remainingBeforeRefresh > 0 && typeof ref.refresh === "function") {
      const refreshed = await withSettlementTimeout(
        Promise.resolve().then(() => ref.refresh!()),
        remainingBeforeRefresh,
      );
      if (refreshed && typeof refreshed === "object") {
        const unwrapped = (refreshed as { agent?: unknown }).agent;
        snap =
          unwrapped && typeof unwrapped === "object"
            ? (unwrapped as Record<string, unknown>)
            : (refreshed as Record<string, unknown>);
      }
    }
    if (!snap && typeof ref.current === "function") {
      const current = ref.current();
      if (current && typeof current === "object") {
        snap = current;
      }
    }

    const status =
      typeof snap?.status === "string" && snap.status.trim()
        ? snap.status.trim().toLowerCase()
        : null;
    const archivedAt =
      typeof snap?.archivedAt === "string" && snap.archivedAt.trim()
        ? snap.archivedAt.trim()
        : null;
    let rawAttentionReason = "";
    if (typeof snap?.attentionReason === "string") {
      rawAttentionReason = snap.attentionReason;
    } else if (snap?.attention && typeof snap.attention === "object") {
      const attnReason = (snap.attention as { reason?: unknown }).reason;
      if (typeof attnReason === "string") {
        rawAttentionReason = attnReason;
      }
    }
    const attentionReason = rawAttentionReason.trim()
      ? rawAttentionReason.trim().toLowerCase()
      : null;
    const lastActivityAt =
      typeof snap?.lastActivityAt === "string" && snap.lastActivityAt.trim()
        ? snap.lastActivityAt.trim()
        : null;
    const workspaceId =
      typeof snap?.workspaceId === "string" && snap.workspaceId.trim()
        ? snap.workspaceId.trim()
        : null;

    // Hard invariant: NEVER call timeline.refetch on closed agents (or when status is unknown),
    // as refetching can wake a dormant provider session.
    if (
      !options.allowTimeline ||
      !snap ||
      !status ||
      status === "closed" ||
      typeof ref.timeline?.refetch !== "function"
    ) {
      return {
        status,
        archivedAt,
        attentionReason,
        lastActivityAt,
        workspaceId,
        timelinePage: null,
      };
    }
    if (options.requireUnarchivedForTimeline && archivedAt) {
      return {
        status,
        archivedAt,
        attentionReason,
        lastActivityAt,
        workspaceId,
        timelinePage: null,
      };
    }
    const remainingBeforeTimeline = deadlineMs - Date.now();
    if (remainingBeforeTimeline <= 0) {
      return {
        status,
        archivedAt,
        attentionReason,
        lastActivityAt,
        workspaceId,
        timelinePage: null,
      };
    }

    const timelinePage = await withSettlementTimeout(
      Promise.resolve().then(() =>
        ref.timeline!.refetch!({ direction: "tail", limit: 12, wholeTurns: true }),
      ),
      remainingBeforeTimeline,
    );
    return { status, archivedAt, attentionReason, lastActivityAt, workspaceId, timelinePage };
  }

  private evaluateTimelineForDispatch(
    dispatch: BotDispatchRecord,
    timelinePage: unknown,
    lastActivityAt: string | null,
  ):
    | {
        kind: "completed";
        turnId: string | null;
        resultSummary: string | null;
        prUrl: string | null;
        changedFiles: readonly string[];
        latestTimestampMs: number | null;
      }
    | { kind: "asks_user" }
    | { kind: "none" } {
    const entries = readTimelineEntries(timelinePage);
    if (entries.length === 0) {
      return { kind: "none" };
    }

    const dispatchTurnId = dispatch.turnId?.trim() || null;
    const artifacts = extractTurnArtifacts(timelinePage, dispatchTurnId, null);
    if (!artifacts.turnMatched || !artifacts.hasAssistantMessage || artifacts.errorMessage) {
      return { kind: "none" };
    }

    let selectedEntries: Record<string, unknown>[];
    if (dispatchTurnId) {
      selectedEntries = entries.filter(
        (entry) => typeof entry.turnId === "string" && entry.turnId === dispatchTurnId,
      );
    } else {
      let lastUserIdx = -1;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const item = unwrapTimelineItem(entries[i]);
        if (item.type === "user_message") {
          lastUserIdx = i;
          break;
        }
      }
      selectedEntries = lastUserIdx >= 0 ? entries.slice(lastUserIdx) : entries;
    }

    const selectedTurnId =
      dispatchTurnId ??
      selectedEntries
        .map((entry) => (typeof entry.turnId === "string" ? entry.turnId.trim() : ""))
        .filter(Boolean)
        .at(-1) ??
      null;

    if (
      !dispatchTurnId &&
      dispatch.queuedBehindTurnId &&
      selectedTurnId === dispatch.queuedBehindTurnId
    ) {
      return { kind: "none" };
    }

    const createdAtMs = parseIsoTimestampMs(dispatch.createdAt);
    const lastActivityMs = parseIsoTimestampMs(lastActivityAt);

    // Require the final effective business entry to be an assistant_message, and reject
    // any incomplete/failed tool_call within the turn.
    const INCOMPLETE_OR_FAILED_TOOL_STATUSES = new Set([
      "running",
      "in_progress",
      "pending",
      "failed",
      "error",
      "canceled",
      "cancelled",
      "aborted",
      "queued",
      "executing",
    ]);
    let lastBusinessType: string | null = null;
    let latestAssistantTsMs: number | null = null;
    for (const entry of selectedEntries) {
      const item = unwrapTimelineItem(entry);
      const itemType = typeof item.type === "string" ? item.type : "";
      if (
        itemType &&
        itemType !== "thinking" &&
        itemType !== "reasoning" &&
        itemType !== "thought"
      ) {
        lastBusinessType = itemType;
      }
      if (itemType === "tool_call") {
        const detail =
          item.detail && typeof item.detail === "object"
            ? (item.detail as Record<string, unknown>)
            : null;
        const statusRaw = [
          item.status,
          detail?.status,
          entry.status,
          item.state,
          detail?.state,
        ].find((val): val is string => typeof val === "string" && val.trim().length > 0);
        const normalizedStatus = statusRaw ? statusRaw.trim().toLowerCase() : "";
        if (
          INCOMPLETE_OR_FAILED_TOOL_STATUSES.has(normalizedStatus) ||
          item.isError === true ||
          detail?.isError === true ||
          Boolean(item.error) ||
          Boolean(detail?.error)
        ) {
          return { kind: "none" };
        }
      }
      if (itemType === "assistant_message") {
        const candidates = [
          entry.completedAt,
          entry.timestamp,
          entry.createdAt,
          entry.updatedAt,
          item.completedAt,
          item.timestamp,
          item.createdAt,
          item.updatedAt,
        ];
        for (const candidate of candidates) {
          let parsed: number | null = null;
          if (typeof candidate === "number" && Number.isFinite(candidate)) {
            parsed = candidate;
          } else if (typeof candidate === "string") {
            parsed = parseIsoTimestampMs(candidate);
          }
          if (parsed !== null && (latestAssistantTsMs === null || parsed > latestAssistantTsMs)) {
            latestAssistantTsMs = parsed;
          }
        }
      }
    }
    if (lastBusinessType !== "assistant_message") {
      return { kind: "none" };
    }

    // For send dispatches without turnId, never fall back to agent-level lastActivityAt.
    const isUntrackedSend = !dispatchTurnId && dispatch.action === "send";
    const effectiveTsMs = isUntrackedSend
      ? latestAssistantTsMs
      : (latestAssistantTsMs ?? lastActivityMs);
    if (createdAtMs !== null) {
      if (effectiveTsMs !== null && effectiveTsMs < createdAtMs) {
        return { kind: "none" };
      }
      if (isUntrackedSend && effectiveTsMs === null) {
        return { kind: "none" };
      }
    }

    const classification = classifyTurnStop({
      outcomeKind: "completed",
      assistantText: artifacts.assistantText,
      toolCallCount: artifacts.toolCallCount,
      hasAssistantMessage: artifacts.hasAssistantMessage,
    });
    if (classification.asksUser || classification.stopKind === "asks_user") {
      return { kind: "asks_user" };
    }
    if (classification.stopKind !== "completed") {
      return { kind: "none" };
    }

    return {
      kind: "completed",
      turnId: selectedTurnId,
      resultSummary: resolveResultText(artifacts),
      prUrl: artifacts.prUrl,
      changedFiles: artifacts.changedFiles?.files ?? [],
      latestTimestampMs: effectiveTsMs,
    };
  }

  private isWithinSweepClosedGrace(
    dispatch: BotDispatchRecord,
    lastActivityAt: string | null,
    nowMs: number,
  ): boolean {
    const createdAtMs = parseIsoTimestampMs(dispatch.createdAt);
    const lastActivityMs = parseIsoTimestampMs(lastActivityAt);
    const referenceMs = Math.max(createdAtMs ?? 0, lastActivityMs ?? 0);
    return referenceMs > 0 && nowMs - referenceMs < SWEEP_CLOSED_GRACE_MS;
  }

  // Lock-order invariant: waitForInFlightTurnAfter MUST always run before withAgentLock.
  // NEVER call waitForInFlightTurnAfter from inside withAgentLock (would deadlock).
  async handleDispatchedAgentClosedOrArchived(
    agentId: string,
    paseo: PaseoApi | null | undefined,
    nowMs: number = Date.now(),
    options?: {
      dispatchId?: string | null;
      reason?: DispatchCloseReason;
      relayInFlight?: boolean;
    },
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (
      options?.relayInFlight === true ||
      this.routingFailover?.isRelayInFlight(buildChildRelayKey(agentId))
    ) {
      return;
    }

    await this.settlementGuard.waitForInFlightTurnAfter(
      agentId,
      DEFAULT_TURN_AFTER_WAIT_TIMEOUT_MS,
    );
    if (this.disposed) {
      return;
    }
    if (this.routingFailover?.isRelayInFlight(buildChildRelayKey(agentId))) {
      return;
    }

    // Default to "archive" for backward compatibility with direct legacy callers omitting reason.
    const reason: DispatchCloseReason = options?.reason ?? "archive";
    const isCloseLike = reason === "close" || reason === "sweep_closed";
    const normalizedDispatchId = options?.dispatchId?.trim() || null;

    // Quick unlocked pre-check to skip external RPC probes when nothing is eligible.
    const preActive = this.memoryStore.listActiveDispatchesByTargetAgentId(agentId);
    const preFiltered = normalizedDispatchId
      ? preActive.filter((d) => d.dispatchId === normalizedDispatchId)
      : preActive;
    const preEligible = isCloseLike
      ? preFiltered.filter((d) => !this.settlementGuard.isDispatchPaused(d.dispatchId))
      : preFiltered;
    if (preEligible.length === 0) {
      return;
    }

    // Probe outside withAgentLock so bounded network calls never stall turn settlement.
    const probe = await this.probeAgentForDispatchClose(
      agentId,
      paseo,
      Date.now() + DISPATCH_CLOSE_PROBE_TIMEOUT_MS,
      {
        allowTimeline: !isCloseLike,
        requireUnarchivedForTimeline: false,
      },
    );
    if (this.disposed) {
      return;
    }

    const effectiveCloseLike = isCloseLike && !probe.archivedAt;
    if (effectiveCloseLike && reason === "close") {
      return;
    }

    await this.settlementGuard.withAgentLock(agentId, async () => {
      if (this.disposed) {
        return;
      }
      if (this.routingFailover?.isRelayInFlight(buildChildRelayKey(agentId))) {
        return;
      }

      const allActive = this.memoryStore.listActiveDispatchesByTargetAgentId(agentId);
      const active = normalizedDispatchId
        ? allActive.filter((d) => d.dispatchId === normalizedDispatchId)
        : allActive;
      if (active.length === 0) {
        return;
      }

      const eligible = isCloseLike
        ? active.filter((d) => !this.settlementGuard.isDispatchPaused(d.dispatchId))
        : active;
      if (eligible.length === 0) {
        return;
      }

      // Match explicit turnId dispatches first; within each tier preserve oldest-first order.
      const ordered = [...eligible].sort((a, b) => {
        const aHasTurn = Boolean(a.turnId?.trim());
        const bHasTurn = Boolean(b.turnId?.trim());
        if (aHasTurn !== bHasTurn) {
          return aHasTurn ? -1 : 1;
        }
        return (parseIsoTimestampMs(a.createdAt) ?? 0) - (parseIsoTimestampMs(b.createdAt) ?? 0);
      });

      const claimedTurnKeys = new Set<string>();
      const nowIso = new Date(nowMs).toISOString();

      for (const dispatch of ordered) {
        if (this.disposed) {
          return;
        }
        if (effectiveCloseLike && this.settlementGuard.isDispatchPaused(dispatch.dispatchId)) {
          continue;
        }

        const timelineVerdict = probe.timelinePage
          ? this.evaluateTimelineForDispatch(dispatch, probe.timelinePage, probe.lastActivityAt)
          : { kind: "none" as const };
        if (timelineVerdict.kind === "completed") {
          const claimKey = timelineVerdict.turnId?.trim() || "__latest_turn__";
          if (!claimedTurnKeys.has(claimKey)) {
            claimedTurnKeys.add(claimKey);
            await this.handleDispatchedAgentTurnAfterUnlocked({
              agentId: dispatch.targetAgentId,
              dispatchId: dispatch.dispatchId,
              workspaceId: probe.workspaceId ?? dispatch.workspaceId,
              outcomeKind: "completed",
              stopKind: "completed",
              asksUser: false,
              resultSummary: timelineVerdict.resultSummary,
              prUrl: timelineVerdict.prUrl,
              changedFiles: timelineVerdict.changedFiles,
              turnId: timelineVerdict.turnId ?? dispatch.turnId,
              turnStartedAtMs: timelineVerdict.latestTimestampMs,
              paseo,
              nowMs,
            });
            continue;
          }
        }

        if (effectiveCloseLike) {
          if (probe.attentionReason === "asks_user" || timelineVerdict.kind === "asks_user") {
            this.settlementGuard.markDispatchPaused(dispatch.dispatchId);
            continue;
          }
          if (reason === "close") {
            continue;
          }
          if (this.isWithinSweepClosedGrace(dispatch, probe.lastActivityAt, nowMs)) {
            continue;
          }
        }

        this.settlementGuard.clearDispatchPaused(dispatch.dispatchId);
        const updatedDispatch = this.memoryStore.updateBotDispatchStatus(dispatch.dispatchId, {
          status: "closed",
          completedAt: nowIso,
          updatedAt: nowIso,
        }) ?? { ...dispatch, status: "closed" as const };
        if (!dispatch.notifyOnComplete) {
          continue;
        }
        await this.dispatchCallbackChannel.deliverTerminalCallback({
          dispatch: updatedDispatch,
          nowIso,
          paseo,
        });
      }
    });
  }

  async sweepOrphanRunningDispatches(
    paseo: PaseoApi | null | undefined,
    nowMs: number = Date.now(),
    options?: {
      liveMap?: Map<string, SweepLiveAgentInfo>;
      excludeDispatchIds?: ReadonlySet<string>;
      activeDelegationThreadIds?: ReadonlySet<string>;
      daemonStartedAtMs?: number;
    },
  ): Promise<{ scanned: number; recovered: number; silent: number; notified: number }> {
    if (this.orphanDispatchSweepInFlight || !paseo || (!options?.liveMap && !paseo.agents?.list)) {
      return { scanned: 0, recovered: 0, silent: 0, notified: 0 };
    }

    this.orphanDispatchSweepInFlight = true;
    try {
      this.lastOrphanSweepMs = nowMs;
      this.orphanSweepCount += 1;

      const effectiveActiveDelegationThreadIds =
        options?.activeDelegationThreadIds ??
        new Set(this.memoryStore.listAllActiveDelegations(200).map((d) => d.botThreadId));
      const allRunning = this.memoryStore.listAllRunningDispatches(200);
      const candidates = allRunning.filter((dsp) => {
        if (options?.excludeDispatchIds?.has(dsp.dispatchId)) {
          return false;
        }
        if (dsp.sourceThreadId && effectiveActiveDelegationThreadIds.has(dsp.sourceThreadId)) {
          return false;
        }
        return true;
      });
      if (candidates.length === 0) {
        return { scanned: 0, recovered: 0, silent: 0, notified: 0 };
      }

      const liveMap =
        options?.liveMap ??
        (await listLiveAgentsForSweep(paseo, "Orphan dispatch sweep", this.hostSnapshotService));
      if (!liveMap) {
        return { scanned: candidates.length, recovered: 0, silent: 0, notified: 0 };
      }

      const effectiveDaemonStartedAtMs = options?.daemonStartedAtMs ?? this.daemonStartedAtMs;
      const nowIso = new Date(nowMs).toISOString();
      let recovered = 0;
      let silent = 0;
      let notified = 0;

      for (const dsp of candidates) {
        let liveTarget = liveMap.get(dsp.targetAgentId);
        if (!liveTarget && dsp.targetAgentId.length >= 6) {
          let prefixMatch: SweepLiveAgentInfo | undefined;
          let matchCount = 0;
          for (const [id, info] of liveMap) {
            if (id.startsWith(dsp.targetAgentId)) {
              prefixMatch = info;
              matchCount += 1;
              if (matchCount > 1) break;
            }
          }
          if (matchCount === 1 && prefixMatch) {
            liveTarget = prefixMatch;
          }
        }
        if (!liveTarget) {
          const confirmed = await confirmMissingAgentForSweep(
            dsp.targetAgentId,
            paseo,
            "Orphan dispatch sweep",
          );
          if (confirmed.kind === "uncertain") {
            continue;
          }
          if (confirmed.kind === "alive") {
            liveTarget = confirmed.info;
            liveMap.set(dsp.targetAgentId, confirmed.info);
          }
        }

        let targetTerminalKind: "closed" | "completed" | null = null;
        let sweepCloseReason: DispatchCloseReason | null = null;
        if (!liveTarget || liveTarget.archivedAt || liveTarget.status === "closed") {
          targetTerminalKind = "closed";
          sweepCloseReason =
            !liveTarget || liveTarget.archivedAt ? "sweep_missing" : "sweep_closed";
        } else if (
          liveTarget.status === "idle" &&
          !isLiveAgentActive(liveTarget) &&
          isIsoBeforeMs(dsp.createdAt, effectiveDaemonStartedAtMs) &&
          (!liveTarget.lastActivityAt ||
            isIsoBeforeMs(liveTarget.lastActivityAt, effectiveDaemonStartedAtMs))
        ) {
          targetTerminalKind = "completed";
        }
        if (!targetTerminalKind) {
          continue;
        }
        if (
          targetTerminalKind === "closed" &&
          this.routingFailover?.isRelayInFlight(buildChildRelayKey(dsp.targetAgentId))
        ) {
          continue;
        }
        if (sweepCloseReason === "sweep_closed") {
          if (this.settlementGuard.isDispatchPaused(dsp.dispatchId)) {
            continue;
          }
          if (this.isWithinSweepClosedGrace(dsp, liveTarget?.lastActivityAt ?? null, nowMs)) {
            continue;
          }
        }

        const sourceBot = this.botStore.getBot(dsp.sourceBotId);
        const sourceThread = dsp.sourceThreadId
          ? (this.memoryStore.getThread(dsp.sourceThreadId) ?? null)
          : null;
        let shouldSilentClose =
          !dsp.notifyOnComplete ||
          !sourceBot ||
          !dsp.sourceThreadId ||
          !sourceThread ||
          sourceThread.archivedAt != null ||
          sourceThread.botId !== dsp.sourceBotId ||
          sourceThread.kind === "delegation";

        if (!shouldSilentClose && sourceThread) {
          let liveSource = liveMap.get(sourceThread.agentId);
          if (!liveSource) {
            const confirmedSource = await confirmMissingAgentForSweep(
              sourceThread.agentId,
              paseo,
              "Orphan dispatch sweep",
            );
            if (confirmedSource.kind === "uncertain") {
              continue;
            }
            if (confirmedSource.kind === "alive") {
              liveSource = confirmedSource.info;
              liveMap.set(sourceThread.agentId, confirmedSource.info);
            } else {
              shouldSilentClose = true;
            }
          }
          if (liveSource?.archivedAt) {
            shouldSilentClose = true;
          }
        }

        if (shouldSilentClose) {
          let silentClosed = false;
          await this.settlementGuard.waitForInFlightTurnAfter(
            dsp.targetAgentId,
            DEFAULT_TURN_AFTER_WAIT_TIMEOUT_MS,
          );
          if (this.disposed) {
            return { scanned: candidates.length, recovered, silent, notified };
          }
          let probeForSilent: {
            archivedAt: string | null;
            attentionReason: string | null;
            lastActivityAt: string | null;
          } | null = null;
          if (sweepCloseReason === "sweep_closed") {
            probeForSilent = await this.probeAgentForDispatchClose(
              dsp.targetAgentId,
              paseo,
              Date.now() + DISPATCH_CLOSE_PROBE_TIMEOUT_MS,
              {
                allowTimeline: false,
                requireUnarchivedForTimeline: true,
              },
            );
            if (this.disposed) {
              return { scanned: candidates.length, recovered, silent, notified };
            }
          }
          await this.settlementGuard.withAgentLock(dsp.targetAgentId, async () => {
            if (this.disposed) {
              return;
            }
            const current = this.memoryStore.getBotDispatch(dsp.dispatchId);
            if (!current || current.status !== "running") {
              return;
            }
            if (
              targetTerminalKind === "closed" &&
              this.routingFailover?.isRelayInFlight(buildChildRelayKey(dsp.targetAgentId))
            ) {
              return;
            }
            if (sweepCloseReason === "sweep_closed") {
              if (this.settlementGuard.isDispatchPaused(dsp.dispatchId)) {
                return;
              }
              if (probeForSilent && !probeForSilent.archivedAt) {
                if (probeForSilent.attentionReason === "asks_user") {
                  this.settlementGuard.markDispatchPaused(dsp.dispatchId);
                  return;
                }
                if (
                  this.isWithinSweepClosedGrace(
                    current,
                    probeForSilent.lastActivityAt ?? liveTarget?.lastActivityAt ?? null,
                    nowMs,
                  )
                ) {
                  return;
                }
              }
            }
            this.settlementGuard.clearDispatchPaused(dsp.dispatchId);
            const resultSummary =
              targetTerminalKind === "closed"
                ? "Orphan dispatch target agent was closed, archived, or missing; silently reconciled."
                : "Orphan dispatch target agent finished prior to daemon restart; silently reconciled.";
            this.memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
              status: targetTerminalKind,
              resultSummary,
              completedAt: nowIso,
              updatedAt: nowIso,
            });
            this.memoryStore.deliveryGate.claimBotDispatchDelivery(dsp.dispatchId, nowIso);
            this.memoryStore.markTaskLinksTerminalAt("dispatch", dsp.dispatchId, nowIso);
            silentClosed = true;
          });
          if (silentClosed) {
            recovered += 1;
            silent += 1;
          }
          continue;
        }

        if (targetTerminalKind === "closed") {
          await this.handleDispatchedAgentClosedOrArchived(dsp.targetAgentId, paseo, nowMs, {
            dispatchId: dsp.dispatchId,
            reason: sweepCloseReason ?? "sweep_missing",
          });
        } else {
          await this.handleDispatchedAgentTurnAfter({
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
        const after = this.memoryStore.getBotDispatch(dsp.dispatchId);
        if (after && after.status !== "running") {
          this.memoryStore.markTaskLinksTerminalAt("dispatch", dsp.dispatchId, nowIso);
          recovered += 1;
          if (after.callbackDelivered) {
            notified += 1;
          }
        }
      }

      return { scanned: candidates.length, recovered, silent, notified };
    } finally {
      this.orphanDispatchSweepInFlight = false;
    }
  }

  private ensureActiveRunTargetsHydrated(nowMs: number): void {
    if (this.activeRunTargetsHydrated) {
      return;
    }
    const sinceIso = new Date(nowMs - SCHEDULE_RUN_ACTIVE_WINDOW_MS).toISOString();
    const targets = this.memoryStore.listActiveRunTargetsSince(sinceIso);
    for (const target of targets) {
      const threadId = target.threadId?.trim();
      if (threadId) {
        this.activeRunThreadIds.add(threadId);
      }
      const agentId = target.agentId?.trim();
      if (agentId) {
        this.activeRunAgentIds.add(agentId);
      }
    }
    this.activeRunTargetsHydrated = true;
  }

  registerActiveRunTarget(threadId?: string | null, agentId?: string | null): void {
    const trimmedThread = threadId?.trim();
    if (trimmedThread) {
      this.activeRunThreadIds.add(trimmedThread);
    }
    const trimmedAgent = agentId?.trim();
    if (trimmedAgent) {
      this.activeRunAgentIds.add(trimmedAgent);
    }
  }

  refreshActiveRunTarget(
    threadId?: string | null,
    agentId?: string | null,
    nowMs: number = Date.now(),
  ): void {
    const sinceIso = new Date(nowMs - SCHEDULE_RUN_ACTIVE_WINDOW_MS).toISOString();
    const trimmedThread = threadId?.trim();
    if (trimmedThread) {
      if (this.memoryStore.hasActiveScheduleRunForThread(trimmedThread, sinceIso)) {
        this.activeRunThreadIds.add(trimmedThread);
      } else {
        this.activeRunThreadIds.delete(trimmedThread);
      }
    }
    const trimmedAgent = agentId?.trim();
    if (trimmedAgent) {
      if (this.memoryStore.hasActiveScheduleRunForAgent(trimmedAgent, sinceIso)) {
        this.activeRunAgentIds.add(trimmedAgent);
      } else {
        this.activeRunAgentIds.delete(trimmedAgent);
      }
    }
  }

  private hasActiveRunTarget(
    threadId: string | null,
    agentId: string | null,
    nowMs: number,
  ): boolean {
    const trimmedThread = threadId?.trim() || null;
    const trimmedAgent = agentId?.trim() || null;
    if (
      (trimmedThread && this.activeRunThreadIds.has(trimmedThread)) ||
      (trimmedAgent && this.activeRunAgentIds.has(trimmedAgent))
    ) {
      return true;
    }
    const sinceIso = new Date(nowMs - SCHEDULE_RUN_ACTIVE_WINDOW_MS).toISOString();
    return Boolean(
      (trimmedThread && this.memoryStore.hasActiveScheduleRunForThread(trimmedThread, sinceIso)) ||
      (trimmedAgent && this.memoryStore.hasActiveScheduleRunForAgent(trimmedAgent, sinceIso)),
    );
  }

  async settleScheduledRun(params: {
    runId: string;
    botId: string;
    scheduleId: string;
    scheduleName?: string | null;
    source: BotTriggerSource;
    status: ScheduledRunSettlementStatus;
    resultSummary?: string | null;
    errorMessage?: string | null;
    threadId?: string | null;
    threadTitle?: string | null;
    agentId?: string | null;
    alreadyPersisted?: boolean;
    nowMs?: number;
  }): Promise<{ notified: boolean }> {
    if (
      (params.source !== "schedule" && params.source !== "manual" && params.source !== "event") ||
      !params.runId.trim()
    ) {
      return { notified: false };
    }
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const isTerminal = params.status !== "waiting_permission";
    const existingRun = this.memoryStore.getTriggerRunTracking(params.runId);
    const bot = this.botStore.getBot(params.botId);
    const schedule =
      params.source === "event"
        ? undefined
        : bot?.schedules.find((s) => s.id === params.scheduleId);
    const eventSub =
      params.source === "event"
        ? bot?.eventSubscriptions.find((s) => s.id === params.scheduleId)
        : undefined;
    const scheduleName =
      params.source === "event"
        ? params.scheduleName?.trim() ||
          (eventSub ? `${eventSub.id} (${eventSub.eventKind})` : params.scheduleId)
        : schedule?.name?.trim() || params.scheduleName?.trim() || params.scheduleId;
    let resolvedThreadId = params.threadId?.trim() || existingRun?.threadId || null;
    if (
      !resolvedThreadId &&
      params.source !== "event" &&
      (schedule?.threadMode ?? "dedicated") === "dedicated"
    ) {
      const rotation = schedule?.threadRotation ?? "none";
      if (rotation === "none") {
        const deterministicId = computeDedicatedScheduleThreadId(params.botId, params.scheduleId);
        resolvedThreadId = this.memoryStore.getThread(deterministicId)?.threadId ?? null;
      } else if (rotation === "daily") {
        const dateKey = formatScheduleDateKeyInTimeZone(nowMs, schedule?.timezone);
        const dailyId = computeDailyScheduleThreadId(params.botId, params.scheduleId, dateKey);
        resolvedThreadId = this.memoryStore.getThread(dailyId)?.threadId ?? null;
      }
    }
    const thread = resolvedThreadId ? this.memoryStore.getThread(resolvedThreadId) : null;
    const resolvedThreadTitle =
      params.threadTitle?.trim() || thread?.title?.trim() || existingRun?.threadTitle || null;
    const resolvedAgentId =
      params.agentId?.trim() || existingRun?.agentId || thread?.agentId || null;
    const rawSummary =
      params.status === "failed"
        ? params.errorMessage?.trim() || params.resultSummary?.trim() || null
        : params.resultSummary?.trim() || params.errorMessage?.trim() || null;
    const settledSummary = formatSettledTriggerRunSummary(
      scheduleName,
      params.status,
      rawSummary,
      params.source,
    );

    if (!params.alreadyPersisted) {
      if (!existingRun) {
        this.memoryStore.recordTriggerRun(
          {
            runId: params.runId,
            botId: params.botId,
            source: params.source,
            triggerId: params.scheduleId,
            status: mapSettlementStatusToTriggerRunStatus(params.status),
            summary: settledSummary,
            createdAt: nowIso,
          },
          {
            threadId: resolvedThreadId,
            threadTitle: resolvedThreadTitle,
            agentId: resolvedAgentId,
            settlementStatus: params.status,
            settledAt: isTerminal ? nowIso : null,
          },
        );
      } else {
        const updated = this.memoryStore.updateTriggerRunSettlement(params.runId, {
          settlementStatus: params.status,
          summary: settledSummary,
          threadId: resolvedThreadId,
          threadTitle: resolvedThreadTitle,
          agentId: resolvedAgentId,
          ...(isTerminal ? { settledAt: nowIso } : {}),
        });
        if (!updated) {
          if (isTerminal) {
            this.refreshActiveRunTarget(resolvedThreadId, resolvedAgentId, nowMs);
          }
          return { notified: false };
        }
      }
    }

    if (!isTerminal) {
      this.registerActiveRunTarget(resolvedThreadId, resolvedAgentId);
    } else {
      this.refreshActiveRunTarget(resolvedThreadId, resolvedAgentId, nowMs);
      if (
        (existingRun?.threadId && existingRun.threadId !== resolvedThreadId) ||
        (existingRun?.agentId && existingRun.agentId !== resolvedAgentId)
      ) {
        this.refreshActiveRunTarget(
          existingRun?.threadId !== resolvedThreadId ? existingRun?.threadId : null,
          existingRun?.agentId !== resolvedAgentId ? existingRun?.agentId : null,
          nowMs,
        );
      }
    }

    if (!isTerminal || params.source !== "schedule") {
      return { notified: false };
    }

    if (!bot || !schedule || !this.botNotifier) {
      return { notified: false };
    }
    const enabledRosterIds = new Set(
      this.getRosterMembers()
        .filter((m) => m.enabled !== false)
        .map((m) => m.id.trim())
        .filter((id) => id.length > 0),
    );
    const targetMemberIds = Array.from(
      new Set(
        (schedule.notifyMemberIds ?? [])
          .map((id) => id.trim())
          .filter((id) => id.length > 0 && enabledRosterIds.has(id)),
      ),
    ).slice(0, 20);
    if (targetMemberIds.length === 0) {
      return { notified: false };
    }
    if (!this.memoryStore.deliveryGate.claimTriggerRunNotification(params.runId, nowIso)) {
      return { notified: false };
    }

    const statusLabel = formatScheduledRunStatusLabel(params.status);
    const title = truncateCodePoints(`「${scheduleName}」 · ${statusLabel}`, 120);
    const body = buildScheduledRunNotificationBody({
      rawSummary,
      fallbackLabel: statusLabel,
      threadTitle: resolvedThreadTitle,
      threadId: resolvedThreadId,
      targetMemberIds,
    });
    const severity = schedule.notifySeverity ?? "info";

    let inAppSent = false;
    let webhookCount = 0;
    try {
      const res = await this.botNotifier.notifyTeammates({
        bot,
        hostId: this.getHostId(),
        title,
        body,
        severity,
        targetMemberIds,
        threadId: resolvedThreadId,
      });
      inAppSent = res.inAppSent;
      webhookCount = res.webhookResults.length;
      if (!inAppSent) {
        console.warn(
          `[TeamCollab] Scheduled run '${params.runId}' notification was not delivered in-app.`,
        );
      }
    } catch (error) {
      console.error(
        `[TeamCollab] Failed to deliver scheduled run '${params.runId}' notification:`,
        error,
      );
    }
    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: nowIso,
        category: "handoff",
        action: "bot.schedule.notify",
        riskLevel: severity === "urgent" ? "medium" : "info",
        actorSource: "system",
        actorId: `bot:${bot.id}`,
        actorName: bot.name,
        summary: inAppSent
          ? `Scheduled run '${params.runId}' (${scheduleName}) notified teammates: ${statusLabel}`
          : `Scheduled run '${params.runId}' (${scheduleName}) skipped/failed to notify teammates: ${statusLabel}`,
        detail: JSON.stringify({
          runId: params.runId,
          scheduleId: params.scheduleId,
          status: params.status,
          severity,
          targetMemberIds,
          inAppSent,
          webhookCount,
        }),
      });
    } catch {
      // Ignore audit persistence failure
    }
    return { notified: inAppSent };
  }

  async handleScheduledRunTurnAfter(params: {
    botId?: string | null;
    botAgentId: string;
    threadId?: string | null;
    outcomeKind: string;
    stopKind: string;
    asksUser: boolean;
    promptText?: string | null;
    resultSummary?: string | null;
    errorMessage?: string | null;
    nowMs?: number;
  }): Promise<{ settledRunId: string | null; notified: boolean }> {
    const trimmedPrompt = typeof params.promptText === "string" ? params.promptText.trim() : "";
    const trimmedThreadId = params.threadId?.trim() || "";
    const trimmedAgentId = params.botAgentId.trim();
    const nowMs = params.nowMs ?? Date.now();
    const sinceIso = new Date(nowMs - SCHEDULE_RUN_ACTIVE_WINDOW_MS).toISOString();
    let matched: BotTrackedTriggerRunRow | null = null;
    let matchedScheduleName: string | null = null;

    if (!trimmedPrompt) {
      if (!trimmedThreadId) {
        return { settledRunId: null, notified: false };
      }
      this.ensureActiveRunTargetsHydrated(nowMs);
      if (!this.activeRunThreadIds.has(trimmedThreadId)) {
        return { settledRunId: null, notified: false };
      }
      const threadCandidates = this.memoryStore.listActiveScheduleRunsByThreadId(
        trimmedThreadId,
        sinceIso,
      );
      if (threadCandidates.length === 0) {
        this.refreshActiveRunTarget(trimmedThreadId, null, nowMs);
        return { settledRunId: null, notified: false };
      }
      const dedicatedCandidate =
        threadCandidates.find(
          (row) => row.threadId === trimmedThreadId && row.delivery === "dedicated",
        ) ?? null;
      if (!dedicatedCandidate || !dedicatedCandidate.triggerId) {
        console.warn(
          `[TeamCollab] Turn on thread '${trimmedThreadId}' missing promptText; refusing to claim non-dedicated active run(s).`,
        );
        return { settledRunId: null, notified: false };
      }
      matched = dedicatedCandidate;
      const dedicatedBot = this.botStore.getBot(dedicatedCandidate.botId);
      if (dedicatedCandidate.source === "event") {
        const sub = dedicatedBot?.eventSubscriptions.find(
          (s) => s.id === dedicatedCandidate.triggerId,
        );
        matchedScheduleName = sub ? `${sub.id} (${sub.eventKind})` : dedicatedCandidate.triggerId;
      } else {
        matchedScheduleName =
          dedicatedBot?.schedules
            .find((s) => s.id === dedicatedCandidate.triggerId)
            ?.name?.trim() || null;
      }
    } else {
      const tag = parseLeadingTriggerPromptTag(trimmedPrompt);
      if (!tag && !trimmedPrompt.startsWith("[Routing]")) {
        return { settledRunId: null, notified: false };
      }
      if (!this.hasActiveRunTarget(trimmedThreadId || null, trimmedAgentId || null, nowMs)) {
        return { settledRunId: null, notified: false };
      }
      if (!tag) {
        const candidates: BotTrackedTriggerRunRow[] = [];
        const seenRunIds = new Set<string>();
        const addCandidates = (rows: readonly BotTrackedTriggerRunRow[]) => {
          for (const row of rows) {
            if (!seenRunIds.has(row.runId)) {
              seenRunIds.add(row.runId);
              candidates.push(row);
            }
          }
        };
        if (trimmedThreadId) {
          addCandidates(
            this.memoryStore.listActiveScheduleRunsByThreadId(trimmedThreadId, sinceIso),
          );
        }
        addCandidates(
          this.memoryStore.listActiveScheduleRunsByAgentId(params.botAgentId, sinceIso),
        );
        const relayedCandidate =
          candidates.find((row) => row.triggerId && row.fallbackReason?.startsWith("[Routing]")) ??
          null;
        if (!relayedCandidate || !relayedCandidate.triggerId) {
          return { settledRunId: null, notified: false };
        }
        matched = relayedCandidate;
        matchedScheduleName =
          this.botStore
            .getBot(relayedCandidate.botId)
            ?.schedules.find((s) => s.id === relayedCandidate.triggerId)
            ?.name?.trim() || null;
      } else {
        let expectedSource: "schedule" | "manual" | "event" = "manual";
        if (tag.kind === "scheduled") {
          expectedSource = "schedule";
        } else if (tag.kind === "event") {
          expectedSource = "event";
        }
        const candidates: BotTrackedTriggerRunRow[] = [];
        const seenRunIds = new Set<string>();
        const addCandidates = (rows: readonly BotTrackedTriggerRunRow[]) => {
          for (const row of rows) {
            if (!seenRunIds.has(row.runId)) {
              seenRunIds.add(row.runId);
              candidates.push(row);
            }
          }
        };
        if (trimmedThreadId) {
          addCandidates(
            this.memoryStore.listActiveScheduleRunsByThreadId(
              trimmedThreadId,
              sinceIso,
              expectedSource,
            ),
          );
        }
        addCandidates(
          this.memoryStore.listActiveScheduleRunsByAgentId(
            params.botAgentId,
            sinceIso,
            expectedSource,
          ),
        );
        if (candidates.length === 0) {
          this.refreshActiveRunTarget(trimmedThreadId || null, trimmedAgentId || null, nowMs);
          return { settledRunId: null, notified: false };
        }

        for (const candidate of candidates) {
          if (candidate.source !== expectedSource || !candidate.triggerId) {
            continue;
          }
          if (tag.kind === "event") {
            const sub = this.botStore
              .getBot(candidate.botId)
              ?.eventSubscriptions.find((s) => s.id === candidate.triggerId);
            if (!tag.name || sub?.eventKind === tag.name) {
              matched = candidate;
              matchedScheduleName = sub ? `${sub.id} (${sub.eventKind})` : candidate.triggerId;
              break;
            }
            continue;
          }
          if (tag.kind === "manual" && tag.name === null) {
            if (candidate.triggerId === "manual") {
              matched = candidate;
              matchedScheduleName = "manual";
              break;
            }
            continue;
          }
          const schedule = this.botStore
            .getBot(candidate.botId)
            ?.schedules.find((s) => s.id === candidate.triggerId);
          let name = schedule?.name?.trim() ?? "";
          if (
            !name &&
            candidate.source === "manual" &&
            candidate.threadTitle?.startsWith("Auto · ")
          ) {
            name = candidate.threadTitle.slice("Auto · ".length).trim();
          }
          if (name && name === tag.name) {
            matched = candidate;
            matchedScheduleName = name;
            break;
          }
        }
      }
    }
    if (!matched || !matched.triggerId) {
      return { settledRunId: null, notified: false };
    }
    let status: ScheduledRunSettlementStatus = "failed";
    if (params.asksUser || params.stopKind === "asks_user") {
      status = "needs_input";
    } else if (params.outcomeKind === "completed") {
      status = "completed";
    } else if (params.outcomeKind === "canceled") {
      status = "canceled";
    }
    const res = await this.settleScheduledRun({
      runId: matched.runId,
      botId: matched.botId,
      scheduleId: matched.triggerId,
      scheduleName: matchedScheduleName,
      source: matched.source,
      status,
      resultSummary: params.resultSummary,
      errorMessage: params.errorMessage,
      threadId: trimmedThreadId || matched.threadId,
      threadTitle: matched.threadTitle,
      agentId: params.botAgentId,
      nowMs,
    });
    return { settledRunId: matched.runId, notified: res.notified };
  }

  private isScheduledRunContext(
    sourceThread: BotThreadSummary | null,
    threadId: string | null,
    agentId: string | null,
  ): boolean {
    if (sourceThread && resolveBotThreadKind(sourceThread) === "schedule") {
      return true;
    }
    if (threadId && (threadId.startsWith("thr_sched") || threadId.startsWith("thr_evt"))) {
      return true;
    }
    if (agentId) {
      this.ensureActiveRunTargetsHydrated(Date.now());
      if (this.activeRunAgentIds.has(agentId)) {
        return true;
      }
    }
    const isDelegationThread =
      (sourceThread && resolveBotThreadKind(sourceThread) === "delegation") ||
      Boolean(threadId && threadId.startsWith("thr_del"));
    if (isDelegationThread && (threadId || agentId)) {
      this.ensureActiveRunTargetsHydrated(Date.now());
      const visited = new Set<string>();
      let cursorThreadId = threadId?.trim() || null;
      let cursorAgentId = agentId?.trim() || null;
      let resolvedSafe = false;
      for (let hop = 0; hop < 16; hop += 1) {
        let visitKey: string | null = null;
        if (cursorThreadId) {
          visitKey = `t:${cursorThreadId}`;
        } else if (cursorAgentId) {
          visitKey = `a:${cursorAgentId}`;
        }
        if (!visitKey) {
          resolvedSafe = true;
          break;
        }
        if (visited.has(visitKey)) {
          return true;
        }
        visited.add(visitKey);
        const del =
          (cursorThreadId
            ? this.memoryStore.getLatestDelegationByBotThreadId(cursorThreadId)
            : null) ??
          (cursorAgentId ? this.memoryStore.getLatestDelegationByBotAgentId(cursorAgentId) : null);
        if (!del) {
          resolvedSafe = true;
          break;
        }
        const parentAgentId = del.callerAgentId?.trim() || null;
        if (parentAgentId && this.activeRunAgentIds.has(parentAgentId)) {
          return true;
        }
        const parentThreadId =
          del.callerThreadId?.trim() ||
          (parentAgentId
            ? (this.memoryStore.getThreadByAgentId(parentAgentId)?.threadId ?? null)
            : null);
        if (
          parentThreadId &&
          (parentThreadId.startsWith("thr_sched") || parentThreadId.startsWith("thr_evt"))
        ) {
          return true;
        }
        const parentThread = parentThreadId ? this.memoryStore.getThread(parentThreadId) : null;
        if (parentThread && resolveBotThreadKind(parentThread) === "schedule") {
          return true;
        }
        const parentIsDelegation =
          (parentThread && resolveBotThreadKind(parentThread) === "delegation") ||
          Boolean(parentThreadId && parentThreadId.startsWith("thr_del"));
        if (!parentIsDelegation) {
          resolvedSafe = true;
          break;
        }
        cursorThreadId = parentThreadId;
        cursorAgentId = parentAgentId;
      }
      if (!resolvedSafe) {
        return true;
      }
    }
    return false;
  }

  private resolveEffectiveTriggeredByMemberId(
    bot: BotDefinition,
    sourceThread: BotThreadSummary | null,
    threadId: string | null,
    agentId: string | null,
    metadata?: Readonly<Record<string, unknown>> | null,
  ): { triggeredByMemberId: string | null; isScheduledRun: boolean } {
    const isScheduledRun = this.isScheduledRunContext(sourceThread, threadId, agentId);
    if (isScheduledRun) {
      return { triggeredByMemberId: null, isScheduledRun: true };
    }
    const threadCreator = sourceThread?.createdByMemberId?.trim() || null;
    const validThreadCreator =
      threadCreator && threadCreator !== SYSTEM_BOT_MEMBER_ID ? threadCreator : null;
    const rawMetaTrigger =
      metadata && typeof metadata[TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY] === "string"
        ? metadata[TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY].trim()
        : "";
    const validMetaTrigger =
      !sourceThread && rawMetaTrigger && rawMetaTrigger !== SYSTEM_BOT_MEMBER_ID
        ? rawMetaTrigger
        : null;
    const effectiveTrigger = validThreadCreator ?? validMetaTrigger;
    if (bot.scope === "team") {
      // Option A: team bots ONLY use triggeredByMemberId; NEVER fall back to bot.ownerMemberId.
      return { triggeredByMemberId: effectiveTrigger, isScheduledRun: false };
    }
    const ownerId = bot.ownerMemberId?.trim() || null;
    const validOwner = ownerId && ownerId !== SYSTEM_BOT_MEMBER_ID ? ownerId : null;
    return { triggeredByMemberId: effectiveTrigger ?? validOwner, isScheduledRun: false };
  }

  resolvePermissionActorInfo(params: {
    agentId: string;
    metadata?: Readonly<Record<string, unknown>> | null;
    cwd?: string | null;
  }): ManagedBotPermissionActorInfo | null {
    const botMeta = parseManagedBotMetadata(params.metadata);
    let botId = botMeta?.botId ?? null;
    if (!botId && params.cwd && isManagedBotDirectory(params.cwd)) {
      const normalized = params.cwd.replaceAll("\\", "/").replace(/\/+$/, "");
      const match = /\/bots\/([^/]+)(?:\/|$)/.exec(normalized);
      if (match?.[1]) {
        botId = match[1];
      }
    }
    if (!botId) {
      return null;
    }
    const bot = this.botStore.getBot(botId);
    const threadId =
      botMeta?.threadId ??
      (params.agentId
        ? (this.memoryStore.getThreadByAgentId(params.agentId)?.threadId ?? null)
        : null);
    const sourceThread = threadId ? this.memoryStore.getThread(threadId) : null;
    if (bot) {
      const { triggeredByMemberId, isScheduledRun } = this.resolveEffectiveTriggeredByMemberId(
        bot,
        sourceThread,
        threadId,
        params.agentId || null,
        params.metadata,
      );
      return {
        botId: bot.id,
        botScope: bot.scope,
        ownerMemberId: bot.ownerMemberId?.trim() || null,
        triggeredByMemberId,
        isScheduledRun,
      };
    }
    const isScheduledRun = this.isScheduledRunContext(
      sourceThread,
      threadId,
      params.agentId || null,
    );
    const threadCreator = sourceThread?.createdByMemberId?.trim() || null;
    const triggeredByMemberId =
      !isScheduledRun && threadCreator && threadCreator !== SYSTEM_BOT_MEMBER_ID
        ? threadCreator
        : null;
    return {
      botId,
      botScope: botMeta?.scope ?? null,
      ownerMemberId: null,
      triggeredByMemberId,
      isScheduledRun,
    };
  }

  async handleScheduledRunPermissionRequested(
    botAgentId: string,
    summary?: string | null,
    nowMs: number = Date.now(),
  ): Promise<{ settledRunId: string | null; notified: boolean }> {
    const trimmedAgentId = botAgentId.trim();
    if (!trimmedAgentId) {
      return { settledRunId: null, notified: false };
    }
    this.ensureActiveRunTargetsHydrated(nowMs);
    if (!this.activeRunAgentIds.has(trimmedAgentId)) {
      return { settledRunId: null, notified: false };
    }
    const sinceIso = new Date(nowMs - SCHEDULE_RUN_ACTIVE_WINDOW_MS).toISOString();
    const active =
      this.memoryStore.listActiveScheduleRunsByAgentId(trimmedAgentId, sinceIso)[0] ?? null;
    if (!active || !active.triggerId) {
      this.refreshActiveRunTarget(null, trimmedAgentId, nowMs);
      return { settledRunId: null, notified: false };
    }
    const res = await this.settleScheduledRun({
      runId: active.runId,
      botId: active.botId,
      scheduleId: active.triggerId,
      source: active.source,
      status: "waiting_permission",
      resultSummary: summary ?? "Scheduled run is waiting for permission approval.",
      threadId: active.threadId,
      threadTitle: active.threadTitle,
      agentId: trimmedAgentId,
      nowMs,
    });
    return { settledRunId: active.runId, notified: res.notified };
  }

  async handleScheduledRunAgentClosedOrArchived(
    botAgentId: string,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const trimmedAgentId = botAgentId.trim();
    if (!trimmedAgentId || this.rolloverArchivingAgentIds.has(trimmedAgentId)) {
      return;
    }
    this.ensureActiveRunTargetsHydrated(nowMs);
    if (!this.activeRunAgentIds.has(trimmedAgentId)) {
      return;
    }
    const sinceIso = new Date(nowMs - SCHEDULE_RUN_ACTIVE_WINDOW_MS).toISOString();
    const activeRuns = this.memoryStore.listActiveScheduleRunsByAgentId(trimmedAgentId, sinceIso);
    if (activeRuns.length === 0) {
      this.refreshActiveRunTarget(null, trimmedAgentId, nowMs);
      return;
    }
    for (const run of activeRuns) {
      if (!run.triggerId) {
        continue;
      }
      await this.settleScheduledRun({
        runId: run.runId,
        botId: run.botId,
        scheduleId: run.triggerId,
        source: run.source,
        status: "failed",
        errorMessage: "Bot agent closed or archived before scheduled run completed.",
        threadId: run.threadId,
        threadTitle: run.threadTitle,
        agentId: trimmedAgentId,
        nowMs,
      });
    }
  }

  async inspectLiveAgentBusyState(
    agentId: string,
    paseo: PaseoApi | null | undefined,
  ): Promise<{ available: boolean; busy: boolean; status: string | null; waitingOn: number }> {
    const cleanId = agentId.trim();
    if (!cleanId || !paseo?.agents?.ref) {
      return { available: false, busy: false, status: null, waitingOn: 0 };
    }
    try {
      const ref = paseo.agents.ref(cleanId) as {
        refresh?: () => Promise<unknown>;
        current?: () => unknown;
      };
      let raw: unknown = null;
      if (typeof ref?.refresh === "function") {
        const refreshed = await ref.refresh().catch(() => null);
        if (refreshed && typeof refreshed === "object") {
          raw = "agent" in refreshed ? (refreshed as { agent?: unknown }).agent : refreshed;
        }
      }
      if (!raw && typeof ref?.current === "function") {
        raw = ref.current();
      }
      if (!raw || typeof raw !== "object") {
        return { available: false, busy: false, status: null, waitingOn: 0 };
      }
      const ag = raw as {
        status?: unknown;
        waitingOn?: unknown;
        localWaitingOn?: unknown;
        backgroundWork?: unknown;
      };
      const backgroundWorkCount =
        ag.backgroundWork && typeof ag.backgroundWork === "object"
          ? toNonNegCount((ag.backgroundWork as { count?: unknown }).count)
          : 0;
      const status =
        typeof ag.status === "string" && ag.status.trim().length > 0
          ? ag.status.trim().toLowerCase()
          : null;
      const waitingOn = Math.max(
        toNonNegCount(ag.waitingOn),
        toNonNegCount(ag.localWaitingOn),
        backgroundWorkCount,
      );
      return {
        available: true,
        busy: isLiveAgentBusy({ status, waitingOn }),
        status,
        waitingOn,
      };
    } catch {
      return { available: false, busy: false, status: null, waitingOn: 0 };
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

  readPrivateSkillFile(input: TeamCollabBotsSkillFileReadInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanView(bot, input.actorMemberId);
    const bundle = this.botStore.listPrivateSkillBundleFiles(bot.id, input.skillId);
    const rel = input.relPath?.trim() || "SKILL.md";
    if (rel === "SKILL.md") {
      const content = this.botStore.readPrivateSkill(bot.id, input.skillId);
      return {
        found: content !== null,
        skillId: input.skillId,
        relPath: "SKILL.md",
        content: content ?? "",
        ...bundle,
      };
    }
    const normalized = normalizeSkillReferenceRelPath(rel);
    const content = this.botStore.readPrivateSkillReference(bot.id, input.skillId, normalized);
    return {
      found: content !== null,
      skillId: input.skillId,
      relPath: normalized,
      content: content ?? "",
      ...bundle,
    };
  }

  savePrivateSkillFile(input: TeamCollabBotsSkillFileSaveInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);
    const rel = input.relPath.trim();
    if (rel === "SKILL.md") {
      this.botStore.writePrivateSkill(bot.id, input.skillId, input.content);
    } else {
      this.botStore.writePrivateSkillReference(bot.id, input.skillId, rel, input.content);
    }
    const { summaries } = resolveBotSkills(bot, this.botStore, this.hostSkillRoots);
    return { ok: true, skills: summaries };
  }

  deletePrivateSkillFile(input: TeamCollabBotsSkillFileDeleteInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);
    const rel = input.relPath.trim();
    if (rel === "SKILL.md") {
      throw new Error("Use skill_delete to delete the entire skill package");
    }
    const deleted = this.botStore.deletePrivateSkillReference(bot.id, input.skillId, rel);
    const { summaries } = resolveBotSkills(bot, this.botStore, this.hostSkillRoots);
    return { ok: true, deleted, skills: summaries };
  }

  getProfile(input: TeamCollabBotsProfileGetInput) {
    const targetId = normalizeProfileId(input.targetId);
    const actor =
      typeof input.actorMemberId === "string" ? input.actorMemberId.trim().toLowerCase() : "";
    if (input.scope === "member") {
      if (!actor || actor !== targetId) {
        throw new Error(`Permission denied: cannot read profile for member '@${targetId}'`);
      }
      const res = this.botStore.readMemberProfile(targetId);
      return {
        scope: "member" as const,
        targetId,
        markdown: res.markdown,
        updatedAt: res.updatedAt,
        canEdit: true,
      };
    }
    const roster = this.getRosterMembers();
    const memberTeams = this.getMemberTeams(actor).map((team) => team.trim().toLowerCase());
    const canAccessTeam =
      roster.length === 0 ||
      targetId === "default" ||
      (Boolean(actor) && memberTeams.includes(targetId));
    if (!canAccessTeam) {
      throw new Error(`Permission denied: cannot access team profile '${targetId}'`);
    }
    const res = this.botStore.readTeamProfile(targetId);
    return {
      scope: "team" as const,
      targetId,
      markdown: res.markdown,
      updatedAt: res.updatedAt,
      canEdit: Boolean(actor) && canAccessTeam,
    };
  }

  saveProfile(input: TeamCollabBotsProfileSaveInput) {
    const targetId = normalizeProfileId(input.targetId);
    const actor = input.actorMemberId.trim().toLowerCase();
    if (!actor) {
      throw new Error("actorMemberId is required");
    }
    if (input.scope === "member") {
      if (actor !== targetId) {
        throw new Error(`Permission denied: cannot modify profile for member '@${targetId}'`);
      }
      const saved = this.botStore.writeMemberProfile(targetId, input.markdown);
      return {
        ok: true,
        scope: "member" as const,
        targetId,
        markdown: saved.markdown,
        updatedAt: saved.updatedAt,
      };
    }
    const roster = this.getRosterMembers();
    const memberTeams = this.getMemberTeams(actor).map((team) => team.trim().toLowerCase());
    const canEditTeam =
      roster.length === 0 || targetId === "default" || memberTeams.includes(targetId);
    if (!canEditTeam) {
      throw new Error(`Permission denied: cannot modify team profile '${targetId}'`);
    }
    const saved = this.botStore.writeTeamProfile(targetId, input.markdown);
    return {
      ok: true,
      scope: "team" as const,
      targetId,
      markdown: saved.markdown,
      updatedAt: saved.updatedAt,
    };
  }

  listKnowledge(input: TeamCollabBotsKnowledgeListInput): TeamCollabBotsKnowledgeListOutput {
    const roster = this.getRosterMembers();
    const hostAdminMemberIds = this.getHostAdminMemberIds();
    if (input.botId && input.scope === undefined) {
      const bot = this.botStore.getBot(input.botId);
      if (!bot) {
        throw new Error(`Bot '${input.botId}' not found`);
      }
      this.assertCanView(bot, input.actorMemberId);
      const { docs, writableKnowledgeTargets } = listAccessibleKnowledgeForBot({
        bot,
        botStore: this.botStore,
        roster,
        hostAdminMemberIds,
        actorMemberId: input.actorMemberId,
        includeWriteMetadata: true,
      });
      return {
        scope: null,
        scopeId: null,
        knowledgeDocs: docs,
        writableKnowledgeTargets,
      };
    }

    if (input.botId && input.scope !== undefined) {
      const bot = this.botStore.getBot(input.botId);
      if (!bot) {
        throw new Error(`Bot '${input.botId}' not found`);
      }
      this.assertCanView(bot, input.actorMemberId);
    }

    const res = listKnowledgeForScopeRpc({
      scopeInput: input.scope ?? "host",
      scopeId: input.scopeId,
      botId: input.botId,
      actorMemberId: input.actorMemberId,
      botStore: this.botStore,
      roster,
      hostAdminMemberIds,
    });
    return {
      scope: res.scope,
      scopeId: res.scopeId,
      knowledgeDocs: res.docs,
    };
  }

  readKnowledge(
    input: Omit<TeamCollabBotsKnowledgeReadInput, "scope"> & { scope: BotKnowledgeScopeInput },
  ) {
    const roster = this.getRosterMembers();
    const hostAdminMemberIds = this.getHostAdminMemberIds();
    const checked = assertKnowledgeRpcScopeAccess({
      operation: "read",
      scopeInput: input.scope,
      scopeId: input.scopeId,
      botId: input.botId,
      actorMemberId: input.actorMemberId,
      roster,
      hostAdminMemberIds,
    });

    if (checked.scope === "bot") {
      const bot = this.botStore.getBot(checked.scopeId!);
      if (!bot) {
        throw new Error(`Bot '${checked.scopeId}' not found`);
      }
      this.assertCanView(bot, input.actorMemberId);
    } else if (input.botId) {
      const bot = this.botStore.getBot(input.botId);
      if (bot) {
        this.assertCanView(bot, input.actorMemberId);
      }
    }

    const normalized = normalizeKnowledgeRelPath(input.relPath);
    const loaded = this.botStore.readKnowledgeDoc(
      checked.scope,
      normalized,
      checked.scopeId ?? undefined,
    );
    return {
      found: loaded !== null,
      scope: checked.scope,
      scopeId: loaded?.scopeId ?? checked.scopeId,
      relPath: normalized,
      title: loaded?.title ?? normalized,
      whenToUse: loaded?.whenToUse ?? "",
      content: loaded?.content ?? "",
      updatedAt: loaded?.updatedAt ?? null,
    };
  }

  private resolveKnowledgeMutationContext(
    operation: "write",
    scopeInput: BotKnowledgeScopeInput,
    scopeId: string | undefined,
    botId: string | undefined,
    actorMemberId: string,
  ): {
    scope: "host" | "team" | "member" | "bot";
    scopeId: string | null;
    bot: BotDefinition | null;
    canEditDoc: boolean;
  } {
    const roster = this.getRosterMembers();
    const hostAdminMemberIds = this.getHostAdminMemberIds();
    const checked = assertKnowledgeRpcScopeAccess({
      operation,
      scopeInput,
      scopeId,
      botId,
      actorMemberId,
      roster,
      hostAdminMemberIds,
    });

    let bot: BotDefinition | null = null;
    if (checked.scope === "bot") {
      bot = this.botStore.getBot(checked.scopeId!);
      if (!bot) {
        throw new Error(`Bot '${checked.scopeId}' not found`);
      }
      this.assertCanEdit(bot, actorMemberId);
    } else if (botId) {
      bot = this.botStore.getBot(botId);
      if (bot) {
        this.assertCanView(bot, actorMemberId);
      }
    }

    return {
      scope: checked.scope,
      scopeId: checked.scopeId,
      bot,
      canEditDoc: true,
    };
  }

  saveKnowledge(
    input: Omit<TeamCollabBotsKnowledgeSaveInput, "scope"> & { scope: BotKnowledgeScopeInput },
  ) {
    const ctx = this.resolveKnowledgeMutationContext(
      "write",
      input.scope,
      input.scopeId,
      input.botId,
      input.actorMemberId,
    );
    const saved = this.botStore.writeKnowledgeDoc(
      ctx.scope,
      input.relPath,
      input.content,
      ctx.scopeId ?? undefined,
    );
    const doc = { ...saved, canEdit: ctx.canEditDoc };
    const roster = this.getRosterMembers();
    const hostAdminMemberIds = this.getHostAdminMemberIds();
    const knowledgeDocs = ctx.bot
      ? listAccessibleKnowledgeForBot({
          bot: ctx.bot,
          botStore: this.botStore,
          roster,
          hostAdminMemberIds,
          actorMemberId: input.actorMemberId,
          includeWriteMetadata: true,
        }).docs
      : listKnowledgeForScopeRpc({
          scopeInput: ctx.scope,
          scopeId: ctx.scopeId,
          actorMemberId: input.actorMemberId,
          botStore: this.botStore,
          roster,
          hostAdminMemberIds,
        }).docs;
    return { ok: true, doc, knowledgeDocs };
  }

  deleteKnowledge(
    input: Omit<TeamCollabBotsKnowledgeDeleteInput, "scope"> & { scope: BotKnowledgeScopeInput },
  ) {
    const ctx = this.resolveKnowledgeMutationContext(
      "write",
      input.scope,
      input.scopeId,
      input.botId,
      input.actorMemberId,
    );
    const deleted = this.botStore.deleteKnowledgeDoc(
      ctx.scope,
      input.relPath,
      ctx.scopeId ?? undefined,
    );
    const roster = this.getRosterMembers();
    const hostAdminMemberIds = this.getHostAdminMemberIds();
    const knowledgeDocs = ctx.bot
      ? listAccessibleKnowledgeForBot({
          bot: ctx.bot,
          botStore: this.botStore,
          roster,
          hostAdminMemberIds,
          actorMemberId: input.actorMemberId,
          includeWriteMetadata: true,
        }).docs
      : listKnowledgeForScopeRpc({
          scopeInput: ctx.scope,
          scopeId: ctx.scopeId,
          actorMemberId: input.actorMemberId,
          botStore: this.botStore,
          roster,
          hostAdminMemberIds,
        }).docs;
    return { ok: true, deleted, knowledgeDocs };
  }

  moveKnowledge(
    input: Omit<TeamCollabBotsKnowledgeMoveInput, "fromScope" | "toScope"> & {
      fromScope: BotKnowledgeScopeInput;
      toScope: BotKnowledgeScopeInput;
    },
  ) {
    let contextBot: BotDefinition | null = null;
    if (input.botId) {
      contextBot = this.botStore.getBot(input.botId);
      if (!contextBot) {
        throw new Error(`Bot '${input.botId}' not found`);
      }
      this.assertCanView(contextBot, input.actorMemberId);
    }

    const fromNormalizedScope = normalizeBotKnowledgeScope(input.fromScope);
    const toNormalizedScope = normalizeBotKnowledgeScope(input.toScope);
    const crossBotMove =
      fromNormalizedScope === "bot" &&
      toNormalizedScope === "bot" &&
      Boolean(input.fromScopeId?.trim()) &&
      Boolean(input.toScopeId?.trim());

    const fromCtx = this.resolveKnowledgeMutationContext(
      "write",
      input.fromScope,
      input.fromScopeId,
      crossBotMove ? undefined : input.botId,
      input.actorMemberId,
    );
    const toCtx = this.resolveKnowledgeMutationContext(
      "write",
      input.toScope,
      input.toScopeId,
      crossBotMove ? undefined : input.botId,
      input.actorMemberId,
    );

    const moved = this.botStore.moveKnowledgeDoc({
      fromScope: fromCtx.scope,
      fromScopeId: fromCtx.scopeId ?? undefined,
      fromRelPath: input.fromRelPath,
      toScope: toCtx.scope,
      toScopeId: toCtx.scopeId ?? undefined,
      toRelPath: input.toRelPath ?? input.fromRelPath,
      overwrite: input.overwrite === true,
    });

    const doc = { ...moved.doc, canEdit: toCtx.canEditDoc };
    const roster = this.getRosterMembers();
    const hostAdminMemberIds = this.getHostAdminMemberIds();
    const listBot = contextBot ?? toCtx.bot ?? fromCtx.bot;
    const knowledgeDocs = listBot
      ? listAccessibleKnowledgeForBot({
          bot: listBot,
          botStore: this.botStore,
          roster,
          hostAdminMemberIds,
          actorMemberId: input.actorMemberId,
          includeWriteMetadata: true,
        }).docs
      : listKnowledgeForScopeRpc({
          scopeInput: toCtx.scope,
          scopeId: toCtx.scopeId,
          actorMemberId: input.actorMemberId,
          botStore: this.botStore,
          roster,
          hostAdminMemberIds,
        }).docs;

    return {
      ok: true,
      overwritten: moved.overwritten,
      doc,
      knowledgeDocs,
    };
  }

  foldDailyMemories(input: TeamCollabBotsMemoryFoldInput) {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    this.assertCanEdit(bot, input.actorMemberId);

    const dailies = this.botStore.readRecentDailyMemories(bot.id, input.days);
    const coreBefore = this.botStore.readCoreMemory(bot.id).content;
    const existingSet = new Set(
      coreBefore
        .split(/\r?\n/)
        .map((line) =>
          line
            .replace(/^[-*]\s+/, "")
            .trim()
            .toLowerCase(),
        )
        .filter((line) => line.length > 0),
    );

    const novelLines: string[] = [];
    const foldedFiles: string[] = [];
    for (const daily of dailies) {
      foldedFiles.push(daily.relPath);
      for (const rawLine of daily.content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const normalized = trimmed.replace(/^[-*]\s+/, "").trim();
        if (!normalized) continue;
        const key = normalized.toLowerCase();
        if (existingSet.has(key)) continue;
        existingSet.add(key);
        novelLines.push(`- [${daily.date}] ${normalized}`);
      }
    }

    let nextCore = coreBefore;
    if (novelLines.length > 0) {
      const base = coreBefore.trimEnd();
      const block = novelLines.join("\n");
      nextCore = base.length > 0 ? `${base}\n\n${block}\n` : `# Core Memory\n\n${block}\n`;
      const savedCore = this.botStore.writeCoreMemory(
        bot.id,
        nextCore,
        bot.memoryPolicy.coreMemoryMaxBytes,
      );
      this.memoryStore.indexMemoryDoc(bot.id, "MEMORY.md", nextCore, savedCore.updatedAt);
    }

    if (input.archiveFoldedDaily && dailies.length > 0) {
      const ym = dailies[0]?.date.slice(0, 7) || new Date().toISOString().slice(0, 7);
      const topicRel = normalizeArchiveMemoryRelPath(`memory/topics/folded-${ym}.md`);
      const existingTopic = this.botStore.readArchiveMemory(bot.id, topicRel)?.content ?? "";
      const archiveSegments = dailies.map((d) => `## ${d.date}\n${d.content.trim()}`);
      const nextTopic =
        existingTopic.trim().length > 0
          ? `${existingTopic.trimEnd()}\n\n${archiveSegments.join("\n\n")}\n`
          : `# Folded Daily Logs (${ym})\n\n${archiveSegments.join("\n\n")}\n`;
      const savedTopic = this.botStore.writeArchiveMemory(bot.id, topicRel, nextTopic);
      this.memoryStore.indexMemoryDoc(bot.id, savedTopic.relPath, nextTopic, savedTopic.updatedAt);

      for (const daily of dailies) {
        if (this.botStore.deleteArchiveMemory(bot.id, daily.relPath)) {
          this.memoryStore.removeMemoryDoc(bot.id, daily.relPath);
        }
      }
    }

    const coreAfter = this.botStore.readCoreMemory(bot.id);
    const memAccess = this.resolveRuntimeMemoryAccess(bot, input.actorMemberId);
    return {
      ok: true,
      foldedFiles,
      appendedLines: novelLines.length,
      coreMemoryBytes: coreAfter.bytes,
      coreMemoryMarkdown: coreAfter.content,
      memoryDocs: this.botStore.listArchiveMemories(bot.id, {
        includePrivate: memAccess.allowPrivate,
        allowedPrivateMemberId: memAccess.memberId,
      }),
    };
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
    externalKnowledgeMcpNames: string[];
    attachedMcpServers: BotAttachedMcpSummary[];
  } {
    const templatesById = new Map(this.botStore.listMcpTemplates().map((tpl) => [tpl.id, tpl]));
    const mcpServers: Record<string, ProviderMcpServerConfig> = {};
    const externalMemoryMcpNames: string[] = [];
    const externalKnowledgeMcpNames: string[] = [];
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

      const isDesignatedKnowledgeMcp =
        effectiveRole === "knowledge" ||
        (!binding.templateId && (bot.knowledgePolicy?.externalMcpIds ?? []).includes(baseEntry.id));
      if (isDesignatedKnowledgeMcp) {
        externalKnowledgeMcpNames.push(baseEntry.name || baseEntry.id);
      }
    }

    return {
      mcpServers,
      externalMemoryMcpNames,
      externalKnowledgeMcpNames,
      attachedMcpServers,
    };
  }

  async handleAgentOpenBefore(
    payload: PluginHookPayload<"agent.open.before">,
    context: PluginHookContext,
  ): Promise<PluginHookResult<"agent.open.before">> {
    const botMeta = parseManagedBotMetadata(payload.request.metadata);
    if (!botMeta) {
      return undefined;
    }

    const reqAgentId =
      typeof (payload.request as { agentId?: unknown }).agentId === "string"
        ? (payload.request as { agentId: string }).agentId
        : null;
    if (reqAgentId) {
      this.giteaUdsServer?.forgetAgent(reqAgentId);
    }

    const bot = this.botStore.getBot(botMeta.botId);
    if (!bot) {
      return undefined;
    }

    this.botStore.ensureBotDir(bot.id);
    const soulMarkdown = this.botStore.readSoul(bot.id);
    const agentsFile = this.botStore.readAgents(bot.id);
    const agentsMarkdown = agentsFile.exists
      ? agentsFile.content
      : getDefaultAgentsMarkdown(bot.templateId);
    const inheritedProfile = this.resolveBotInheritedProfile(bot);
    const rosterLine = this.buildTeamRosterSummaryLine(bot);
    const effectiveProfileMarkdown = [inheritedProfile.markdown.trim(), rosterLine]
      .filter((part) => part.length > 0)
      .join("\n\n");
    const userOverrideMarkdown = this.botStore.readUserOverride(bot.id);
    const coreMemory = this.botStore.readCoreMemory(bot.id);
    const recentDailyDays = bot.memoryPolicy.recentDailyDays ?? 1;
    const recentDailyMemories = this.botStore.readRecentDailyMemories(bot.id, recentDailyDays);
    const knowledgeDocs = this.listAccessibleKnowledgeDocs(bot);
    const { mcpServers, externalMemoryMcpNames, externalKnowledgeMcpNames, attachedMcpServers } =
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

    const threadMemoryAccess = this.resolveThreadMemoryAccess(bot, botMeta.threadId, reqAgentId);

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

    const sourceThreadId =
      botMeta.threadId ??
      (reqAgentId ? (this.memoryStore.getThreadByAgentId(reqAgentId)?.threadId ?? null) : null);

    const activeTasksPromptBlock =
      allowPrompt && this.botTaskService
        ? await this.botTaskService.buildActiveTasksPromptBlock(
            bot.id,
            sourceThreadId,
            context?.paseo,
          )
        : null;

    const nextPromptBlock = allowPrompt
      ? buildBotPromptInstructions({
          bot,
          soulMarkdown,
          agentsMarkdown,
          profileMarkdown: effectiveProfileMarkdown,
          userOverrideMarkdown,
          coreMemoryMarkdown: coreMemory.content,
          recentDailyMemories,
          knowledgeDocs,
          externalKnowledgeMcpNames,
          externalMemoryMcpNames,
          attachedMcpServers: allowMcp ? attachedMcpServers : [],
          skillsPromptBlock,
          guardrailPromptBlock,
          activeTasksPromptBlock,
          privateMemoryIsolatedNotice: bot.scope === "team" && !threadMemoryAccess.allowPrivate,
        })
      : null;

    const memoryTools = allowTools
      ? this.memoryStore
          .createBotMemoryTools(bot.id, bot.memoryPolicy, () => {
            const liveBot = this.botStore.getBot(bot.id) ?? bot;
            return this.resolveThreadMemoryAccess(liveBot, botMeta.threadId, reqAgentId);
          })
          .filter((tool) => !disabledTools.has(tool.name))
      : [];

    const sourceThread = sourceThreadId ? this.memoryStore.getThread(sourceThreadId) : null;
    const { triggeredByMemberId, isScheduledRun } = this.resolveEffectiveTriggeredByMemberId(
      bot,
      sourceThread,
      sourceThreadId,
      reqAgentId,
      payload.request.metadata,
    );

    const builtinTools = allowTools
      ? createBotBuiltinTools({
          bot,
          hostId: this.getHostId(),
          botStore: this.botStore,
          memoryStore: this.memoryStore,
          botTaskService: this.botTaskService,
          hostSnapshotService: this.hostSnapshotService,
          usageLedger: this.usageLedger,
          triageMonitor: this.triageMonitor,
          attributionGuard: this.attributionGuard,
          botNotifier: this.botNotifier,
          getRosterMembers: this.getRosterMembers,
          getPolicies: this.getPolicies,
          onWorkspaceAssigned: this.onWorkspaceAssigned,
          sourceThreadId,
          sourceAgentId: reqAgentId ?? sourceThread?.agentId ?? null,
          triggeredByMemberId,
          executeWorkspaceHandoff: this.executeWorkspaceHandoff,
          addWorkspaceHandoffAnnotation: this.addWorkspaceHandoffAnnotation,
          disabledTools,
          modelRouter: this.modelRouter,
          routingFailover: this.routingFailover,
          routingEscalation: this.routingEscalation,
          switchAgentModelTier: (switchInput, paseoArg) =>
            this.switchAgentModelTier({
              ...switchInput,
              botId: bot.id,
              paseo: paseoArg,
            }),
          getHostModelRoutingSettings: this.getHostModelRoutingSettings,
        })
      : [];

    const taskTools =
      allowTools && this.botTaskService
        ? createBotTaskTools({
            bot,
            botStore: this.botStore,
            botTaskService: this.botTaskService,
            sourceThreadId,
            sourceAgentId: reqAgentId,
            disabledTools,
          })
        : [];

    const combinedInjectedTools = [...memoryTools, ...builtinTools, ...taskTools];

    const nextEnv: Record<string, string> = {
      ...payload.request.env,
      TEAM_COLLAB_BOT_ID: bot.id,
      TEAM_COLLAB_BOT_SCOPE: bot.scope,
    };

    const reqCwd =
      typeof payload.request.cwd === "string" && payload.request.cwd.trim().length > 0
        ? payload.request.cwd.trim()
        : null;
    const remoteUrls =
      reqCwd && this.gitConfigurator ? await this.gitConfigurator.listRemoteUrls(reqCwd) : [];
    const remoteHosts = remoteUrls
      .map((u) => this.gitConfigurator?.extractHostnameFromRemoteUrl(u) ?? null)
      .filter((h): h is string => Boolean(h));
    const isGitHubHost = (host: string): boolean => {
      const bare = host.trim().toLowerCase().replace(/:\d+$/, "");
      return bare === "github.com" || bare.endsWith(".github.com");
    };
    const isGitHubOnlyWorkspace =
      remoteHosts.length > 0 && remoteHosts.every((h) => isGitHubHost(h));

    const giteaStrictRepoSlugs: string[] = [];
    let giteaStrictTargetHost: string | null = null;
    for (const remoteUrl of remoteUrls) {
      const host = this.gitConfigurator?.extractHostnameFromRemoteUrl(remoteUrl) ?? null;
      const bare = host ? host.trim().toLowerCase().replace(/:\d+$/, "") : null;
      if (bare && this.giteaStrictHosts.has(bare)) {
        if (!giteaStrictTargetHost) {
          giteaStrictTargetHost = bare;
        }
        const slug = parseRepoSlugFromRemoteUrl(remoteUrl, bare);
        if (slug && !giteaStrictRepoSlugs.includes(slug)) {
          giteaStrictRepoSlugs.push(slug);
        }
      }
    }
    const isGiteaStrictWorkspace = Boolean(giteaStrictTargetHost);

    // Explicitly strip legacy host Gitea tokens, UDS session IPC tokens, stale shims,
    // and non-GitHub GIT_SSH_COMMAND inherited via `...payload.request.env`.
    stripGiteaAndCredEnv(nextEnv, this.secretStore.dataDir, {
      stripGitSshCommand: !isGitHubOnlyWorkspace,
    });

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

    let finalMcpServers = nextMcpServers;
    let finalPromptBlock = nextPromptBlock;

    const appendAuthNotice = (notice: string | null | undefined) => {
      if (!allowPrompt || !notice) {
        return;
      }
      finalPromptBlock = finalPromptBlock ? `${finalPromptBlock}\n\n${notice}` : notice;
    };

    const isInternalRequest = (payload.request as { internal?: unknown }).internal === true;
    const shouldResolveLeaseMetadata = payload.request.purpose !== "history" && !isInternalRequest;

    const leaseBotName = shouldResolveLeaseMetadata ? bot.name.trim() || undefined : undefined;
    const leaseWorkspaceName = (() => {
      if (!shouldResolveLeaseMetadata) return undefined;
      const wsId = payload.request.workspaceId;
      if (!wsId) return undefined;
      try {
        const snap = context?.paseo?.workspaces?.ref?.(wsId)?.current?.() as
          | { name?: string | null; title?: string | null }
          | null
          | undefined;
        return snap?.name?.trim() || snap?.title?.trim() || undefined;
      } catch {
        return undefined;
      }
    })();
    const leaseTaskTitle = (() => {
      if (!shouldResolveLeaseMetadata || !sourceThreadId) return undefined;
      try {
        const activeTask = this.memoryStore.listTasks({
          ownerBotIds: [bot.id],
          sourceThreadId,
          limit: 1,
        }).rows[0];
        return activeTask?.title?.trim() || undefined;
      } catch {
        return undefined;
      }
    })();

    // Gitea L2 UDS session registration + Option A enforcement + on-demand git_gitea lease resolution
    if (payload.request.purpose !== "history" && !isInternalRequest) {
      const hubUrlFallback =
        (bot.hubBinding?.state === "attached"
          ? normalizeHubBaseUrl(bot.hubBinding.hubUrl)
          : null) ?? this.getHubUrl();
      const targetHostForPrompt =
        giteaStrictTargetHost ?? Array.from(this.giteaStrictHosts)[0] ?? DEFAULT_GITEA_STRICT_HOST;

      if (isGiteaStrictWorkspace) {
        const wsOwnerInfo = this.attributionGuard
          ? await this.attributionGuard.resolveWorkspaceOwnerForSession(
              payload.request.workspaceId,
              reqCwd,
              context?.paseo,
            )
          : { found: false, owner: null };
        const wsOwner = wsOwnerInfo.owner;

        const bootstrapResult = await bootstrapGiteaSession(
          {
            dataDir: this.secretStore.dataDir,
            giteaStrictHosts: this.giteaStrictHosts,
            getRoster: () => this.getRosterMembers(),
            gitConfigurator: this.gitConfigurator,
            getMemberSecrets: (memberId) => this.secretStore.getMemberSecrets(memberId),
            giteaUdsServer: this.giteaUdsServer,
            hubLeaseBroker: this.hubLeaseBroker,
          },
          {
            mode: "workspace_strict",
            agentId: reqAgentId ?? null,
            workspaceId: payload.request.workspaceId ?? null,
            cwd: reqCwd,
            purpose: payload.request.purpose,
            isInternalRequest,
            isScheduledRun,
            botId: bot.id,
            botScope: bot.scope,
            botOwnerMemberId: bot.ownerMemberId?.trim() || null,
            actorMemberId: triggeredByMemberId ?? null,
            workspaceOwnerId: wsOwner?.id ?? null,
            workspaceOwnerKind: wsOwner?.kind ?? null,
            workspaceOwnerFound: wsOwnerInfo.found,
            targetHost: targetHostForPrompt,
            repoSlugs: giteaStrictRepoSlugs,
            leasePurpose: "Bot 会话启动申请 Gitea 仓库读写租约",
            metadata: {
              ...(leaseBotName ? { botName: leaseBotName } : {}),
              ...(leaseWorkspaceName ? { workspaceName: leaseWorkspaceName } : {}),
              ...(leaseTaskTitle ? { taskTitle: leaseTaskTitle } : {}),
            },
            prewarmLeaseOnOpen: true,
            openTimeoutMs: this.gitLeaseOpenTimeoutMs,
            hostId: this.getHostId(),
            hubUrlFallback,
            ...(bot.hubBinding?.state === "attached" ? { hubBinding: bot.hubBinding } : {}),
            nextEnv,
          },
        );
        appendAuthNotice(bootstrapResult.authNotice);
      } else if (isScheduledRun || (bot.scope === "team" && !triggeredByMemberId)) {
        if (this.giteaUdsServer) {
          // Option A pause prompt even when a team bot / scheduled run starts in its bot dir without a triggering member.
          appendAuthNotice(
            formatGiteaLeaseAuthPrompt({
              code: "MISSING_TRIGGERED_BY_MEMBER",
              memberId: null,
              workspaceOwnerId: null,
              repoSlug: null,
              targetHost: targetHostForPrompt,
              hubUrl: hubUrlFallback,
            }).message,
          );
        }
      } else if (
        this.giteaUdsServer &&
        this.gitConfigurator &&
        this.attributionGuard &&
        reqAgentId &&
        sourceThread?.isPrimary === true &&
        triggeredByMemberId &&
        triggeredByMemberId !== SYSTEM_BOT_MEMBER_ID
      ) {
        // Controlled OPS / Bot main-session scoped lease path (on-demand, short TTL, no open popup).
        let ownedWorkspaces =
          this.attributionGuard.listOwnedWorkspaceCandidatesForMember(triggeredByMemberId);
        if (ownedWorkspaces.length === 0 && context?.paseo) {
          await this.attributionGuard
            .syncWorkspacesFromPaseo(context.paseo, { syncLabels: false })
            .catch(() => {});
          ownedWorkspaces =
            this.attributionGuard.listOwnedWorkspaceCandidatesForMember(triggeredByMemberId);
        }
        const scoped = await computeScopedGiteaRepoSlugs({
          workspaces: ownedWorkspaces,
          triggeredByMemberId,
          guardrails: bot.guardrails,
          giteaStrictHosts: this.giteaStrictHosts,
          listRemoteUrls: (cwd) => this.gitConfigurator!.listRemoteUrls(cwd),
          extractHostnameFromRemoteUrl: (url) =>
            this.gitConfigurator!.extractHostnameFromRemoteUrl(url),
          parseRepoSlugFromRemoteUrl,
        });
        if (scoped.repoSlugs.length > 0 && scoped.targetHost) {
          await bootstrapGiteaSession(
            {
              dataDir: this.secretStore.dataDir,
              giteaStrictHosts: this.giteaStrictHosts,
              getRoster: () => this.getRosterMembers(),
              gitConfigurator: this.gitConfigurator,
              getMemberSecrets: (memberId) => this.secretStore.getMemberSecrets(memberId),
              giteaUdsServer: this.giteaUdsServer,
              hubLeaseBroker: this.hubLeaseBroker,
            },
            {
              mode: "bot_main_scoped",
              agentId: reqAgentId,
              workspaceId: payload.request.workspaceId ?? null,
              cwd: reqCwd,
              purpose: payload.request.purpose,
              isInternalRequest,
              isScheduledRun: false,
              botId: bot.id,
              botScope: bot.scope,
              botOwnerMemberId: bot.ownerMemberId?.trim() || null,
              actorMemberId: triggeredByMemberId,
              workspaceOwnerId: triggeredByMemberId,
              workspaceOwnerKind: "member",
              workspaceOwnerFound: true,
              targetHost: scoped.targetHost,
              repoSlugs: scoped.repoSlugs,
              leaseTtlSec: OPS_MAIN_GIT_LEASE_TTL_SEC,
              leasePurpose: DEFAULT_BOT_MAIN_SCOPED_LEASE_PURPOSE,
              metadata: {
                ...(leaseBotName ? { botName: leaseBotName } : {}),
                ...(leaseWorkspaceName ? { workspaceName: leaseWorkspaceName } : {}),
                ...(leaseTaskTitle ? { taskTitle: leaseTaskTitle } : {}),
              },
              prewarmLeaseOnOpen: false,
              openTimeoutMs: this.gitLeaseOpenTimeoutMs,
              hostId: this.getHostId(),
              hubUrlFallback,
              ...(bot.hubBinding?.state === "attached" ? { hubBinding: bot.hubBinding } : {}),
              nextEnv,
            },
          );
        }
      }
    }
    if (
      this.hubLeaseBroker &&
      payload.request.purpose !== "history" &&
      !isInternalRequest &&
      bot.hubBinding?.state === "attached"
    ) {
      const boundHubUrl = normalizeHubBaseUrl(bot.hubBinding.hubUrl);
      const boundHubOrigin = boundHubUrl
        ? getHttpMcpOrigin({ type: "http", url: boundHubUrl })
        : null;
      if (boundHubUrl && boundHubOrigin) {
        const requestedScopes = resolveHubLeaseScopesForBot({
          bot,
          boundHubOrigin,
          mcpServers,
          attachedMcpServers,
          requestMcpServers: allowMcp ? payload.request.mcpServers : undefined,
        });
        if (requestedScopes.length > 0) {
          // Option A: team bots and unattended scheduled runs MUST use triggeredByMemberId only; NEVER fall back to bot.ownerMemberId.
          const leaseMemberId = (triggeredByMemberId ?? "").trim();
          const maxCostUsd =
            bot.guardrails.dailyBudgetUsd > 0 ? Math.min(1000, bot.guardrails.dailyBudgetUsd) : 5;
          let leaseResult: HubLeaseResult;
          if (!leaseMemberId) {
            leaseResult = {
              status: "denied",
              code: "MISSING_TRIGGERED_BY_MEMBER",
              message:
                "Team bot or unattended scheduled run requires an explicit triggering member (triggeredByMemberId); ownerMemberId fallback is disabled.",
            };
          } else {
            try {
              leaseResult = await this.hubLeaseBroker.resolveLease({
                hubBinding: bot.hubBinding,
                botId: bot.id,
                memberId: leaseMemberId,
                hostId: this.getHostId(),
                scopes: requestedScopes,
                maxCostUsd,
                purpose: "Bot 会话启动申请 Hub 临时凭据",
                ...(leaseBotName ? { botName: leaseBotName } : {}),
                ...(leaseWorkspaceName ? { workspaceName: leaseWorkspaceName } : {}),
                ...(leaseTaskTitle ? { taskTitle: leaseTaskTitle } : {}),
              });
            } catch {
              leaseResult = { status: "error", code: "LEASE_RESOLVE_EXCEPTION" };
            }
          }
          if (leaseResult.status === "active") {
            if (allowMcp && nextMcpServers) {
              finalMcpServers = injectHubLeaseBearerHeader(
                nextMcpServers,
                boundHubOrigin,
                leaseResult.token,
              );
            }
          } else if (leaseResult.status !== "not_needed" && allowPrompt) {
            const statusLine = formatHubLeaseDegradedStatusLine(leaseResult);
            finalPromptBlock = finalPromptBlock
              ? `${finalPromptBlock}\n\n${statusLine}`
              : statusLine;
          }
        }
      }
    }

    const nextAppendSystemPrompt = finalPromptBlock
      ? [...(payload.request.appendSystemPrompt ?? []), finalPromptBlock]
      : payload.request.appendSystemPrompt;

    return {
      ...payload.request,
      env: nextEnv,
      ...(nextAppendSystemPrompt ? { appendSystemPrompt: nextAppendSystemPrompt } : {}),
      tools: nextTools,
      mcpServers: finalMcpServers,
    };
  }

  refreshLegacyLearningSchedules(locale?: string): number {
    let refreshedCount = 0;
    const nowIso = new Date().toISOString();
    const toVersion = `v${BOT_LEARNING_PROMPT_VERSION}`;
    for (const bot of this.botStore.listBots()) {
      const prevSchedule = bot.schedules.find(
        (s) =>
          s.id === BOT_PERIODIC_LEARNING_SCHEDULE_ID && isLegacyDefaultLearningPrompt(s.prompt),
      );
      const { schedules, refreshed } = refreshLegacyLearningSchedule(bot, locale);
      if (!refreshed) {
        continue;
      }
      const fromVersion = detectLegacyLearningPromptVersion(prevSchedule?.prompt);
      this.botStore.upsertBot({
        ...bot,
        schedules,
        updatedAt: nowIso,
      });
      try {
        this.usageLedger?.recordAuditEvent({
          timestamp: nowIso,
          category: "policy_change",
          action: "bot.schedule.auto_refresh",
          riskLevel: "info",
          actorSource: "system",
          actorId: "system",
          targetOwnerId: bot.ownerMemberId,
          summary: `Auto-refreshed periodic-learning schedule for bot '${bot.id}' (${fromVersion} -> ${toVersion})`,
          detail: JSON.stringify({
            botId: bot.id,
            scheduleId: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
            fromVersion,
            toVersion,
          }),
        });
      } catch {
        // Ignore audit persistence failure
      }
      refreshedCount += 1;
    }
    return refreshedCount;
  }
}
