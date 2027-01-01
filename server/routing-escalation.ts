import type { PluginHookContext } from "@getpaseo/plugin/server";
import {
  bumpRoutingTier,
  cloneDefaultHostModelRoutingSettings,
  formatRoutingEscalationHeadline,
  isBotTaskTerminalStatus,
  parseAgentRoutingMetadata,
  resolveCatalogEntryTiers,
  splitBotProviderSpec,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  type AgentRoutingMetadata,
  type BotDefinition,
  type HostModelRoutingSettings,
  type LiveIssue,
  type RoutingEscalationMode,
  type RoutingTier,
} from "../shared/contracts.js";
import { redactSecrets, truncateCodePoints } from "../shared/turn-classifier.js";
import type { BotMemoryStore, BotTaskDbRow } from "./bot-memory.js";
import type { BotNotifier } from "./bot-notifier.js";
import type { BotScheduler } from "./bot-scheduler.js";
import type { BotStore } from "./bot-store.js";
import type { BotTaskService } from "./bot-task-service.js";
import type { ModelRouter } from "./model-router.js";
import { formatLocalDate, type UsageLedger } from "./usage-ledger.js";

type PaseoApi = PluginHookContext["paseo"];

const MAX_BOUNDED_STATE_ENTRIES = 500;
const DEFAULT_SECTION_MAX_CHARS = 700;
const DEFAULT_HANDOFF_MAX_CHARS = 3200;

const LOOP_KEY_PREFIXES = ["loop:contract", "loop:repeat", "loop:pingpong"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isUnsupportedModeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /\bmode(?:id)?\b[^.\n]*(?:unsupported|unknown|invalid|unrecognized|not\s+supported)/i.test(
      msg,
    ) || /(?:unsupported|unknown|invalid|unrecognized)\b[^.\n]*\bmode(?:id)?\b/i.test(msg)
  );
}

function setBoundedMap<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  limit = MAX_BOUNDED_STATE_ENTRIES,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

function isRealWorkspaceId(workspaceId: string | null | undefined): workspaceId is string {
  const trimmed = workspaceId?.trim();
  return Boolean(trimmed && !trimmed.startsWith("bot:"));
}

function buildBotProviderSpec(bot: BotDefinition): string | null {
  const prov = bot.provider?.trim();
  if (!prov) {
    return null;
  }
  const model = bot.model?.trim();
  if (model && !prov.includes("/")) {
    return `${prov}/${model}`;
  }
  return prov;
}

function isLoopTrigger(trigger: string | null | undefined): boolean {
  const clean = trigger?.trim() ?? "";
  if (!clean) {
    return false;
  }
  return LOOP_KEY_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

function buildLoopAdvisorQuotaKey(
  taskId: string,
  sourceAgentId: string | null | undefined,
): string {
  // Fallback to "__no_task__" when taskId is empty so quota accounting stays isolated
  // per source agent rather than collapsing unrelated entries into a blank key.
  const normalizedTaskId = taskId.trim() || "__no_task__";
  const normalizedSourceAgentId = sourceAgentId?.trim() || "__unknown_agent__";
  return `${normalizedTaskId}::${normalizedSourceAgentId}`;
}

/** Matches strictly `kind === "looping"` with `loop:contract` / `loop:repeat` / `loop:pingpong`. Excludes `stuck:*`. */
export function isLoopLiveIssueKey(
  liveIssue: Pick<LiveIssue, "kind" | "key"> | null | undefined,
): boolean {
  if (!liveIssue || liveIssue.kind !== "looping") {
    return false;
  }
  return isLoopTrigger(liveIssue.key);
}

export interface EscalationHandoffPromptInput {
  readonly headline?: string | null;
  readonly goalAndAcceptance?: string | null;
  readonly verifiedFacts?: string | null;
  readonly failedAttempts?: string | null;
  readonly currentBlocker?: string | null;
  readonly sectionMaxChars?: number;
  readonly maxChars?: number;
}

function sanitizeSectionBody(
  raw: string | null | undefined,
  fallback: string,
  maxChars: number,
): string {
  const cleaned = redactSecrets((raw ?? "").trim());
  return truncateCodePoints(cleaned || fallback, Math.max(16, Math.trunc(maxChars)));
}

/** Builds a clean, redacted 4-section escalation handoff prompt. */
export function buildEscalationHandoffPrompt(input: EscalationHandoffPromptInput): string {
  const sectionMaxChars = Math.max(
    60,
    Math.trunc(input.sectionMaxChars ?? DEFAULT_SECTION_MAX_CHARS),
  );
  const maxChars = Math.max(300, Math.trunc(input.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS));
  const headline = input.headline?.trim()
    ? truncateCodePoints(redactSecrets(input.headline.trim()), 280)
    : "";

  const parts = [
    ...(headline ? [headline] : []),
    "## 1. 目标与验收标准",
    sanitizeSectionBody(input.goalAndAcceptance, "未提供额外目标或验收标准。", sectionMaxChars),
    "",
    "## 2. 已核实硬事实",
    sanitizeSectionBody(
      input.verifiedFacts,
      "暂无已核实硬事实，请先核查关键代码与日志。",
      sectionMaxChars,
    ),
    "",
    "## 3. 已试无效路线",
    sanitizeSectionBody(input.failedAttempts, "暂无明确已试无效路线。", sectionMaxChars),
    "",
    "## 4. 当前卡点",
    sanitizeSectionBody(input.currentBlocker, "未提供具体卡点描述。", sectionMaxChars),
  ];

  return truncateCodePoints(redactSecrets(parts.join("\n")), maxChars);
}

export interface RoutingEscalationServiceOptions {
  readonly botStore: BotStore;
  readonly memoryStore: BotMemoryStore;
  readonly modelRouter: ModelRouter;
  readonly usageLedger?: UsageLedger;
  readonly botNotifier?: BotNotifier;
  readonly botTaskService?: BotTaskService;
  readonly getScheduler?: () => BotScheduler | null;
  readonly getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  readonly getHostId: () => string;
  readonly now?: () => number;
}

export interface EscalateTaskInput {
  readonly taskId: string;
  readonly mode: RoutingEscalationMode;
  readonly trigger: string;
  readonly botId?: string | null;
  readonly sourceAgentId?: string | null;
  readonly workspaceId?: string | null;
  readonly cwd?: string | null;
  readonly sourceMetadata?: unknown;
  readonly sourceProvider?: string | null;
  readonly explicitTargetProvider?: string | null;
  readonly goalAndAcceptance?: string | null;
  readonly verifiedFacts?: string | null;
  readonly failedAttempts?: string | null;
  readonly currentBlocker: string;
  readonly paseo: PaseoApi | null | undefined;
  readonly nowMs?: number;
}

export interface EscalateTaskResult {
  readonly escalated: boolean;
  readonly blocked?: boolean;
  readonly reason?: string;
  readonly message?: string;
  readonly mode?: RoutingEscalationMode;
  readonly newAgentId?: string;
  readonly newDispatchId?: string;
  readonly fromProvider?: string;
  readonly toProvider?: string;
  readonly toTier?: RoutingTier;
  readonly stepNumber?: number;
  readonly headline?: string;
  readonly decision?: AgentRoutingMetadata;
}

export interface OuterTaskTurnOutcomeInput {
  readonly agentId: string;
  readonly workspaceId?: string | null;
  readonly cwd?: string | null;
  readonly outcomeKind: string;
  readonly stopKind?: string | null;
  readonly errorMessage?: string | null;
  readonly resultSummary?: string | null;
  readonly metadata?: unknown;
  readonly provider?: string | null;
  readonly relayedAfterTurn?: boolean;
  readonly userInterrupted?: boolean;
  readonly paseo: PaseoApi | null | undefined;
  readonly nowMs?: number;
}

export interface HandleLiveIssueInput {
  readonly agent: {
    readonly id: string;
    readonly workspaceId?: string | null;
    readonly cwd?: string | null;
    readonly provider?: string | null;
    readonly metadata?: unknown;
    readonly title?: string | null;
  };
  readonly liveIssue: LiveIssue;
  readonly paseo: PaseoApi | null | undefined;
  readonly nowMs?: number;
}

function formatTaskGoalAndAcceptance(task: BotTaskDbRow): string {
  const lines = [`任务 [${task.taskId}]: ${task.title}`];
  if (task.summary.trim()) {
    lines.push(task.summary.trim());
  }
  if (task.acceptanceCriteria.length > 0) {
    lines.push("验收标准:");
    for (const item of task.acceptanceCriteria.slice(0, 8)) {
      lines.push(`- [${item.done ? "x" : " "}] ${item.text}`);
    }
  }
  return lines.join("\n");
}

function lookupCatalogTier(
  providerSpec: string,
  catalog: HostModelRoutingSettings["catalog"],
): RoutingTier | null {
  const clean = providerSpec.trim();
  if (!clean) return null;
  const provId = splitBotProviderSpec(clean).provider ?? clean;
  const entry = catalog[clean] ?? catalog[provId];
  if (!entry) return null;
  return resolveCatalogEntryTiers(entry)[0] ?? null;
}

/** Coordinates bounded automatic and explicit task escalation (`advisor` and `takeover`). */
export class RoutingEscalationService {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly modelRouter: ModelRouter;
  private readonly usageLedger?: UsageLedger;
  private readonly botNotifier?: BotNotifier;
  private readonly botTaskService?: BotTaskService;
  private readonly getScheduler?: () => BotScheduler | null;
  private readonly getHostSettings: () => HostModelRoutingSettings;
  private readonly getHostId: () => string;
  private readonly now: () => number;

  private readonly inFlightTaskIds = new Set<string>();
  private readonly failureStreakByTaskId = new Map<string, number>();
  private readonly loopAdvisorCountByKey = new Map<string, number>();
  private readonly seenLoopKeys = new Map<string, number>();
  private disposed = false;

  constructor(options: RoutingEscalationServiceOptions) {
    this.botStore = options.botStore;
    this.memoryStore = options.memoryStore;
    this.modelRouter = options.modelRouter;
    this.usageLedger = options.usageLedger;
    this.botNotifier = options.botNotifier;
    this.botTaskService = options.botTaskService;
    this.getScheduler = options.getScheduler;
    this.getHostSettings = () =>
      options.getHostModelRoutingSettings?.() ?? cloneDefaultHostModelRoutingSettings();
    this.getHostId = options.getHostId;
    this.now = options.now ?? (() => Date.now());
  }

  private resolveBudgetSnapshot(
    bot: BotDefinition,
    nowMs: number,
  ): {
    dailySpentUsd: number;
    dailyBudgetUsd: number;
    pausedByGuardrail: boolean;
    pauseReason: string | null;
  } {
    const scheduler = this.getScheduler?.();
    if (scheduler) {
      const status = scheduler.getGuardrailStatus(bot, nowMs);
      return {
        dailySpentUsd: status.dailySpentUsd,
        dailyBudgetUsd: status.dailyBudgetUsd,
        pausedByGuardrail: status.pausedByGuardrail,
        pauseReason: status.pauseReason ?? null,
      };
    }
    const dailySpentUsd = this.usageLedger
      ? this.usageLedger.getDailyBotSpendUsd(bot.id, formatLocalDate(nowMs))
      : 0;
    return {
      dailySpentUsd,
      dailyBudgetUsd: bot.guardrails.dailyBudgetUsd,
      pausedByGuardrail: bot.guardrails.pausedByGuardrail,
      pauseReason: bot.guardrails.pausedByGuardrail ? "Paused by guardrail circuit breaker" : null,
    };
  }

  private countLoopAdvisorEscalations(
    taskId: string,
    sourceAgentId: string | null | undefined,
  ): number {
    const cleanTaskId = taskId.trim();
    const cleanSourceAgentId = sourceAgentId?.trim() || null;
    const quotaKey = buildLoopAdvisorQuotaKey(cleanTaskId, cleanSourceAgentId);
    const inMemoryCount = this.loopAdvisorCountByKey.get(quotaKey) ?? 0;
    if (!cleanTaskId) {
      return inMemoryCount;
    }

    let persistedCount = 0;
    for (const ev of this.memoryStore.listTaskEvents(cleanTaskId, 200)) {
      if (!ev.detailJson) continue;
      try {
        const parsed = JSON.parse(ev.detailJson) as {
          routingEvent?: unknown;
          mode?: unknown;
          trigger?: unknown;
          fromAgentId?: unknown;
        } | null;
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.routingEvent === "escalated" &&
          parsed.mode === "advisor" &&
          isLoopTrigger(typeof parsed.trigger === "string" ? parsed.trigger : null)
        ) {
          const evSourceAgentId =
            typeof parsed.fromAgentId === "string" && parsed.fromAgentId.trim()
              ? parsed.fromAgentId.trim()
              : null;
          if (evSourceAgentId === cleanSourceAgentId) {
            persistedCount += 1;
          }
        }
      } catch {
        // Ignore malformed detail JSON rows
      }
    }
    return Math.max(inMemoryCount, persistedCount);
  }

  private recordLoopAdvisorSkipped(params: {
    task: BotTaskDbRow;
    bot: BotDefinition;
    reason: string;
    message: string;
    trigger: string;
    mode: RoutingEscalationMode;
    sourceAgentId?: string | null;
    workspaceId?: string | null;
    nowIso: string;
    extraDetail?: Record<string, unknown>;
  }): void {
    const safeMessage = redactSecrets(params.message).slice(0, 400);
    const detailJson = redactSecrets(
      JSON.stringify({
        routingEvent: "escalation_skipped",
        reason: params.reason,
        trigger: params.trigger,
        mode: params.mode,
        fromAgentId: params.sourceAgentId ?? null,
        ...params.extraDetail,
      }),
    );

    // Do not mark the task `blocked` or emit an urgent alert when only extra loop-advisor dispatch is skipped.
    try {
      this.memoryStore.appendTaskEvent({
        taskId: params.task.taskId,
        eventKind: "updated",
        actorKind: "system",
        actorId: `bot:${params.bot.id}`,
        summary: safeMessage,
        detailJson,
        createdAt: params.nowIso,
      });
    } catch {
      // Ignore task event persistence failure
    }

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: params.nowIso,
        category: "policy_guard",
        action: "bot.routing.escalation_skipped",
        riskLevel: "info",
        actorSource: "policy_guard",
        actorId: `bot:${params.bot.id}`,
        actorName: params.bot.name,
        targetOwnerId: params.bot.ownerMemberId,
        workspaceId: params.workspaceId ?? null,
        agentId: params.sourceAgentId ?? null,
        summary: safeMessage,
        detail: detailJson,
      });
    } catch {
      // Ignore audit persistence failure
    }
  }

  private async blockTaskOnEscalationDenied(params: {
    task: BotTaskDbRow;
    bot: BotDefinition;
    reason: string;
    message: string;
    trigger: string;
    mode: RoutingEscalationMode;
    sourceAgentId?: string | null;
    workspaceId?: string | null;
    nowIso: string;
    extraDetail?: Record<string, unknown>;
  }): Promise<void> {
    const safeMessage = redactSecrets(params.message).slice(0, 400);
    const detailJson = redactSecrets(
      JSON.stringify({
        routingEvent: "escalation_blocked",
        reason: params.reason,
        trigger: params.trigger,
        mode: params.mode,
        fromAgentId: params.sourceAgentId ?? null,
        ...params.extraDetail,
      }),
    );

    if (!isBotTaskTerminalStatus(params.task.status)) {
      try {
        this.memoryStore.updateTask(params.task.taskId, {
          status: "blocked",
          blockedReason: safeMessage,
          eventKind: "status_changed",
          eventActorKind: "system",
          eventActorId: `bot:${params.bot.id}`,
          eventSummary: safeMessage,
          eventDetailJson: detailJson,
          nowIso: params.nowIso,
        });
      } catch {
        // Fallback event append if update fails concurrently
        try {
          this.memoryStore.appendTaskEvent({
            taskId: params.task.taskId,
            eventKind: "status_changed",
            actorKind: "system",
            actorId: `bot:${params.bot.id}`,
            summary: safeMessage,
            detailJson,
            createdAt: params.nowIso,
          });
        } catch {
          // Ignore fallback append errors
        }
      }
    }

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: params.nowIso,
        category: "policy_guard",
        action: "bot.routing.escalation_blocked",
        riskLevel: "high",
        actorSource: "policy_guard",
        actorId: `bot:${params.bot.id}`,
        actorName: params.bot.name,
        targetOwnerId: params.bot.ownerMemberId,
        workspaceId: params.workspaceId ?? null,
        agentId: params.sourceAgentId ?? null,
        summary: safeMessage,
        detail: detailJson,
      });
    } catch {
      // Ignore audit persistence failure
    }

    await this.botNotifier
      ?.sendInAppNotification({
        hostId: this.getHostId(),
        botId: params.bot.id,
        botName: params.bot.name,
        title: `Task Escalation Blocked (${params.task.taskId})`,
        body: safeMessage,
        severity: "urgent",
        targetMemberIds: [params.bot.ownerMemberId],
        workspaceId: params.workspaceId ?? null,
        agentId: params.sourceAgentId ?? null,
      })
      .catch(() => {});
  }

  private collectLinkedTaskIds(params: { agentId: string; metadata?: unknown }): string[] {
    const taskIdSet = new Set<string>();
    const cleanAgentId = params.agentId.trim();
    if (!cleanAgentId) return [];

    for (const id of this.memoryStore.findTaskIdsByLink("agent", cleanAgentId)) {
      taskIdSet.add(id);
    }
    for (const dsp of this.memoryStore.listActiveDispatchesByTargetAgentId(cleanAgentId)) {
      if (dsp.taskId?.trim()) {
        taskIdSet.add(dsp.taskId.trim());
      }
    }
    if (isRecord(params.metadata)) {
      const metaTaskId = params.metadata[TEAM_COLLAB_TASK_ID_META_KEY];
      if (typeof metaTaskId === "string" && metaTaskId.trim()) {
        taskIdSet.add(metaTaskId.trim());
      }
      const metaThreadId = params.metadata[TEAM_COLLAB_BOT_THREAD_ID_META_KEY];
      if (typeof metaThreadId === "string" && metaThreadId.trim()) {
        for (const id of this.memoryStore.findTaskIdsByLink("thread", metaThreadId.trim())) {
          taskIdSet.add(id);
        }
        for (const row of this.memoryStore.listThreadScopedTasks(metaThreadId.trim())) {
          taskIdSet.add(row.taskId);
        }
      }
    }
    const thread = this.memoryStore.getThreadByAgentId(cleanAgentId);
    if (thread) {
      for (const id of this.memoryStore.findTaskIdsByLink("thread", thread.threadId)) {
        taskIdSet.add(id);
      }
      for (const row of this.memoryStore.listThreadScopedTasks(thread.threadId)) {
        taskIdSet.add(row.taskId);
      }
    }

    return Array.from(taskIdSet);
  }

  private resolveBotForTaskAndAgent(
    task: BotTaskDbRow,
    agentId?: string | null,
    metadata?: unknown,
  ): BotDefinition | null {
    const candidateIds: string[] = [];
    if (task.ownerBotId?.trim()) {
      candidateIds.push(task.ownerBotId.trim());
    }
    if (isRecord(metadata)) {
      const metaBot = metadata[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY];
      if (typeof metaBot === "string" && metaBot.trim()) {
        candidateIds.push(metaBot.trim());
      }
    }
    if (agentId?.trim()) {
      const dsp = this.memoryStore.listActiveDispatchesByTargetAgentId(agentId.trim())[0];
      if (dsp?.sourceBotId?.trim()) {
        candidateIds.push(dsp.sourceBotId.trim());
      }
      const thread = this.memoryStore.getThreadByAgentId(agentId.trim());
      if (thread?.botId?.trim()) {
        candidateIds.push(thread.botId.trim());
      }
    }
    for (const id of candidateIds) {
      const bot = this.botStore.getBot(id);
      if (bot) return bot;
    }
    return null;
  }

  async escalateTask(input: EscalateTaskInput): Promise<EscalateTaskResult> {
    if (this.disposed) {
      return { escalated: false, reason: "disposed" };
    }
    const taskId = input.taskId.trim();
    if (!taskId) {
      return { escalated: false, reason: "task_not_found" };
    }
    const task = this.memoryStore.getTask(taskId);
    if (!task) {
      return { escalated: false, reason: "task_not_found" };
    }
    if (isBotTaskTerminalStatus(task.status)) {
      return { escalated: false, reason: "task_terminal" };
    }
    const bot =
      (input.botId?.trim() ? this.botStore.getBot(input.botId.trim()) : null) ??
      this.resolveBotForTaskAndAgent(task, input.sourceAgentId, input.sourceMetadata);
    if (!bot) {
      return { escalated: false, reason: "bot_not_found" };
    }

    // 1. Concurrency lock per taskId
    if (this.inFlightTaskIds.has(taskId)) {
      return { escalated: false, reason: "escalation_in_flight" };
    }
    this.inFlightTaskIds.add(taskId);

    try {
      const nowMs = input.nowMs ?? this.now();
      const nowIso = new Date(nowMs).toISOString();
      const hostSettings = this.getHostSettings();

      // 2. Host/bot switches
      if (hostSettings.enabled === false) {
        return { escalated: false, reason: "routing_disabled" };
      }
      if (bot.routingPolicy?.escalationEnabled === false) {
        return { escalated: false, reason: "escalation_disabled" };
      }

      const explicitSourceAgentId = input.sourceAgentId?.trim() || null;
      let inferredSourceAgentId: string | null = null;
      if (!explicitSourceAgentId) {
        const links = this.memoryStore.listTaskLinks(taskId);
        for (let i = links.length - 1; i >= 0; i -= 1) {
          const link = links[i]!;
          if (link.kind !== "agent" || !isRealWorkspaceId(link.workspaceId)) {
            continue;
          }
          if (link.relation === "observes") {
            continue;
          }
          const linkRouting = this.modelRouter.getActiveRouting(link.targetId);
          if (
            linkRouting &&
            (linkRouting.escalationMode === "advisor" || linkRouting.readonly === true)
          ) {
            continue;
          }
          if (this.memoryStore.getThreadByAgentId(link.targetId)) {
            continue;
          }
          inferredSourceAgentId = link.targetId;
          break;
        }
      }
      const sourceAgentId = explicitSourceAgentId ?? inferredSourceAgentId;
      const existingRouting =
        (sourceAgentId ? this.modelRouter.getActiveRouting(sourceAgentId) : null) ??
        parseAgentRoutingMetadata(input.sourceMetadata);
      const fromProvider =
        existingRouting?.actualProvider?.trim() ||
        input.sourceProvider?.trim() ||
        buildBotProviderSpec(bot) ||
        "unknown";
      const currentTier: RoutingTier = existingRouting?.tier ?? "standard";
      const nextTier: RoutingTier = bumpRoutingTier(currentTier, 1);

      // 3. Hard daily budget check + BudgetRoutingAdvisor(isEscalation: true)
      const budget = this.resolveBudgetSnapshot(bot, nowMs);
      let advisorDecision = { forbidEscalation: false, reason: undefined as string | undefined };
      try {
        const res = this.modelRouter.getBudgetAdvisor().evaluate({
          botId: bot.id,
          triggerSource: "escalation",
          dailySpentUsd: budget.dailySpentUsd,
          dailyBudgetUsd: budget.dailyBudgetUsd,
          requestedTier: nextTier,
          isEscalation: true,
        });
        advisorDecision = { forbidEscalation: res.forbidEscalation, reason: res.reason };
      } catch (err) {
        console.warn(
          `[TeamCollab] BudgetRoutingAdvisor.evaluate threw during escalation for bot '${bot.id}':`,
          err instanceof Error ? err.message : String(err),
        );
        advisorDecision = { forbidEscalation: true, reason: "budget_advisor_error" };
      }
      const budgetExceeded =
        budget.pausedByGuardrail ||
        (budget.dailyBudgetUsd > 0 && budget.dailySpentUsd >= budget.dailyBudgetUsd) ||
        advisorDecision.forbidEscalation === true;

      const resolvedWorkspaceId = isRealWorkspaceId(input.workspaceId)
        ? input.workspaceId.trim()
        : (this.memoryStore
            .listTaskLinks(taskId)
            .find((link) => isRealWorkspaceId(link.workspaceId))
            ?.workspaceId?.trim() ?? null);

      if (budgetExceeded) {
        let reasonText: string;
        if (budget.pausedByGuardrail) {
          reasonText =
            budget.pauseReason || `Bot '${bot.id}' is paused by guardrail; escalation blocked.`;
        } else if (budget.dailyBudgetUsd > 0 && budget.dailySpentUsd >= budget.dailyBudgetUsd) {
          reasonText = `Daily budget exceeded ($${budget.dailySpentUsd.toFixed(2)} >= $${budget.dailyBudgetUsd.toFixed(2)}); escalation blocked for task '${taskId}'.`;
        } else {
          reasonText = `Budget advisor forbade escalation for task '${taskId}'${advisorDecision.reason ? `: ${advisorDecision.reason}` : "."}`;
        }
        await this.blockTaskOnEscalationDenied({
          task,
          bot,
          reason: "budget_exceeded",
          message: reasonText,
          trigger: input.trigger,
          mode: input.mode,
          sourceAgentId,
          workspaceId: resolvedWorkspaceId,
          nowIso,
          extraDetail: {
            dailySpentUsd: budget.dailySpentUsd,
            dailyBudgetUsd: budget.dailyBudgetUsd,
            pausedByGuardrail: budget.pausedByGuardrail,
            advisorReason: advisorDecision.reason ?? null,
          },
        });
        return {
          escalated: false,
          blocked: true,
          reason: "budget_exceeded",
          message: reasonText,
        };
      }

      // 4. Max auto escalation steps
      // Loop advisor quota is scoped per `(taskId, sourceAgentId)` and skips with audit on cap
      // so healthy tasks are not forced into `blocked`. Non-loop escalations keep task-wide blocking.
      const isLoopAdvisor = input.mode === "advisor" && isLoopTrigger(input.trigger);
      const maxAutoSteps = hostSettings.escalation?.maxAutoStepsPerTask ?? 1;
      const escalatedCount = isLoopAdvisor
        ? this.countLoopAdvisorEscalations(taskId, sourceAgentId)
        : this.memoryStore.countTaskRoutingEvents(taskId, "escalated");
      if (escalatedCount >= maxAutoSteps) {
        if (isLoopAdvisor) {
          const reasonText = `Loop advisor limit reached for task '${taskId}' and agent '${sourceAgentId ?? "unknown"}' (${escalatedCount}/${maxAutoSteps}); skipped additional read-only advisor dispatch.`;
          this.recordLoopAdvisorSkipped({
            task,
            bot,
            reason: "max_loop_advisor_steps_reached",
            message: reasonText,
            trigger: input.trigger,
            mode: input.mode,
            sourceAgentId,
            workspaceId: resolvedWorkspaceId,
            nowIso,
            extraDetail: {
              quotaKey: buildLoopAdvisorQuotaKey(taskId, sourceAgentId),
              escalatedCount,
              maxAutoStepsPerTask: maxAutoSteps,
            },
          });
          return {
            escalated: false,
            blocked: false,
            reason: "max_loop_advisor_steps_reached",
            message: reasonText,
          };
        }
        const reasonText = `Escalation step limit reached for task '${taskId}' (${escalatedCount}/${maxAutoSteps}); blocked for human intervention.`;
        await this.blockTaskOnEscalationDenied({
          task,
          bot,
          reason: "max_escalation_steps_reached",
          message: reasonText,
          trigger: input.trigger,
          mode: input.mode,
          sourceAgentId,
          workspaceId: resolvedWorkspaceId,
          nowIso,
          extraDetail: {
            escalatedCount,
            maxAutoStepsPerTask: maxAutoSteps,
          },
        });
        return {
          escalated: false,
          blocked: true,
          reason: "max_escalation_steps_reached",
          message: reasonText,
        };
      }

      // Verify Paseo create API availability before stopping an old takeover session
      type CreateAgentReq = {
        config: {
          provider: string;
          modeId?: string;
          thinkingOptionId?: string;
        };
        prompt: string;
        background: boolean;
        cwd?: string;
        title?: string;
        labels?: Record<string, string>;
        metadata?: Record<string, string>;
      };
      type CreateAgentFn = (req: CreateAgentReq) => Promise<{ id: string }>;

      let createFn: CreateAgentFn | null = null;
      if (resolvedWorkspaceId && input.paseo?.workspaces?.ref) {
        const wsRef = input.paseo.workspaces.ref(resolvedWorkspaceId) as {
          agents?: { create?: CreateAgentFn };
        };
        if (typeof wsRef?.agents?.create === "function") {
          createFn = wsRef.agents.create.bind(wsRef.agents);
        }
      }
      if (!createFn && typeof input.paseo?.agents?.create === "function") {
        createFn = (req) => input.paseo!.agents!.create!(req as never) as Promise<{ id: string }>;
      }
      if (!createFn) {
        return {
          escalated: false,
          reason: "paseo_unavailable",
          message: "Host agent creation API is unavailable.",
        };
      }

      // Target selection: support both preset ID targets (e.g. "peak") and explicit "provider/model" specs.
      const effectivePreset = existingRouting?.presetId
        ? this.modelRouter.resolveEffectivePreset(bot, existingRouting.presetId)
        : null;
      const rawTarget =
        input.explicitTargetProvider?.trim() || effectivePreset?.escalationTarget?.trim() || null;
      const isPresetTarget =
        Boolean(rawTarget) &&
        !rawTarget!.includes("/") &&
        Object.prototype.hasOwnProperty.call(hostSettings.presets, rawTarget!);
      const targetPresetId = isPresetTarget ? rawTarget! : (existingRouting?.presetId ?? null);
      const targetPreset = isPresetTarget
        ? this.modelRouter.resolveEffectivePreset(bot, rawTarget!)
        : null;
      const explicitTarget = isPresetTarget ? null : rawTarget;
      let targetTier: RoutingTier = nextTier;
      if (isPresetTarget) {
        targetTier = targetPreset?.tier ?? nextTier;
      } else if (explicitTarget) {
        targetTier = lookupCatalogTier(explicitTarget, hostSettings.catalog) ?? nextTier;
      }

      const routeRes = await this.modelRouter.resolve({
        bot,
        paseo: input.paseo as never,
        cwd: input.cwd ?? null,
        profile: targetPresetId,
        explicitProvider: explicitTarget,
        tierOverride: targetTier,
        triggerSource: "escalation",
        readonly: input.mode === "advisor",
        leaf: true,
        dailySpentUsd: budget.dailySpentUsd,
        fallbackDefaultProvider: buildBotProviderSpec(bot),
        plannedProviderOverride: fromProvider,
      });
      if (!routeRes.ok) {
        return {
          escalated: false,
          reason: routeRes.reason,
          message: routeRes.message,
        };
      }
      const normalizedFromProvider = fromProvider.trim().toLowerCase();
      const normalizedToProvider = routeRes.decision.actualProvider.trim().toLowerCase();
      if (
        normalizedFromProvider &&
        normalizedFromProvider !== "unknown" &&
        normalizedFromProvider === normalizedToProvider
      ) {
        return {
          escalated: false,
          reason: "same_model_noop",
          message: `Escalation target '${routeRes.decision.actualProvider}' matches current model '${fromProvider}'; skipping in-place escalation.`,
        };
      }

      const stepNumber = escalatedCount + 1;
      const headline = redactSecrets(
        formatRoutingEscalationHeadline(
          input.mode,
          fromProvider,
          routeRes.decision.actualProvider,
          input.trigger,
          stepNumber,
        ),
      );
      const handoffPrompt = buildEscalationHandoffPrompt({
        headline,
        goalAndAcceptance: input.goalAndAcceptance ?? formatTaskGoalAndAcceptance(task),
        verifiedFacts: input.verifiedFacts,
        failedAttempts: input.failedAttempts,
        currentBlocker: input.currentBlocker,
      });

      // takeover MUST stop/archive old session BEFORE creating writable replacement to prevent dual writes.
      let archivedOldForTakeover = false;
      let takeoverSourceDispatch: {
        recipeId: string | null;
        recipeVersion: string | null;
        recipeDigest: string | null;
      } | null = null;
      if (input.mode === "takeover" && sourceAgentId) {
        const activeDispatches =
          this.memoryStore.listActiveDispatchesByTargetAgentId(sourceAgentId);
        const primaryTakeoverDispatch = activeDispatches[0] ?? null;
        if (primaryTakeoverDispatch) {
          takeoverSourceDispatch = {
            recipeId: primaryTakeoverDispatch.recipeId,
            recipeVersion: primaryTakeoverDispatch.recipeVersion,
            recipeDigest: primaryTakeoverDispatch.recipeDigest,
          };
        }
        for (const dsp of activeDispatches) {
          this.memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
            status: "aborted",
            resultSummary: redactSecrets(
              `Superseded by escalation takeover (${input.trigger})`,
            ).slice(0, 2000),
            completedAt: nowIso,
            updatedAt: nowIso,
          });
        }
        const oldRef = input.paseo?.agents?.ref?.(sourceAgentId) as
          | { archive?: () => Promise<unknown> }
          | undefined;
        if (typeof oldRef?.archive === "function") {
          await oldRef.archive().catch(() => {});
        }
        this.modelRouter.forgetActiveRouting(sourceAgentId);
        archivedOldForTakeover = true;
      }

      const isAdvisor = input.mode === "advisor";
      const labels: Record<string, string> = isAdvisor
        ? {
            [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true",
            [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true",
            ...(sourceAgentId ? { "paseo.parent-agent-id": sourceAgentId } : {}),
          }
        : {
            [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true",
          };
      const baseDecision: AgentRoutingMetadata = {
        ...routeRes.decision,
        readonly: isAdvisor,
        leaf: true,
        triggerSource: "escalation",
        escalationMode: input.mode,
        escalationSource: input.trigger.slice(0, 64),
        switchedFromProvider: fromProvider,
        ...(sourceAgentId ? { relayFromAgentId: sourceAgentId } : {}),
      };

      const modeCandidates =
        routeRes.adapted.modeCandidates.length > 0 ? routeRes.adapted.modeCandidates : [undefined];
      let created: { id: string } | null = null;
      let appliedMode: string | undefined;
      let lastErr: unknown = null;

      if (resolvedWorkspaceId) {
        this.botTaskService?.beginPluginDispatchCreate(resolvedWorkspaceId);
      }
      try {
        for (let i = 0; i < modeCandidates.length; i += 1) {
          const candidateMode = modeCandidates[i];
          const attemptDecision: AgentRoutingMetadata = { ...baseDecision };
          if (candidateMode) {
            attemptDecision.modeId = candidateMode;
          } else {
            delete attemptDecision.modeId;
          }
          try {
            created = await createFn({
              config: {
                provider: baseDecision.actualProvider,
                ...(candidateMode ? { modeId: candidateMode } : {}),
                ...(routeRes.adapted.thinkingOptionId
                  ? { thinkingOptionId: routeRes.adapted.thinkingOptionId }
                  : {}),
              },
              prompt: handoffPrompt,
              background: false,
              ...(input.cwd && !resolvedWorkspaceId ? { cwd: input.cwd } : {}),
              title: truncateCodePoints(
                `[${isAdvisor ? "Advisor" : "Takeover"}] ${task.title}`,
                120,
              ),
              labels,
              metadata: {
                [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: bot.id,
                [TEAM_COLLAB_TASK_ID_META_KEY]: taskId,
                [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(attemptDecision),
              },
            });
            appliedMode = candidateMode;
            break;
          } catch (err) {
            lastErr = err;
            if (!candidateMode || !isUnsupportedModeError(err) || i === modeCandidates.length - 1) {
              break;
            }
          }
        }
      } finally {
        if (resolvedWorkspaceId) {
          this.botTaskService?.endPluginDispatchCreate(resolvedWorkspaceId);
        }
      }

      if (!created?.id) {
        const createErrMsg =
          lastErr instanceof Error ? lastErr.message : String(lastErr ?? "create_failed");
        if (input.mode === "takeover" && archivedOldForTakeover) {
          const reasonText = `Takeover archived previous session '${sourceAgentId ?? "unknown"}' but failed to create replacement for task '${taskId}': ${createErrMsg}`;
          await this.blockTaskOnEscalationDenied({
            task,
            bot,
            reason: "takeover_create_failed",
            message: reasonText,
            trigger: input.trigger,
            mode: input.mode,
            sourceAgentId,
            workspaceId: resolvedWorkspaceId,
            nowIso,
            extraDetail: { error: redactSecrets(createErrMsg) },
          });
          return {
            escalated: false,
            blocked: true,
            reason: "takeover_create_failed",
            message: reasonText,
          };
        }
        return {
          escalated: false,
          reason: "create_failed",
          message: createErrMsg,
        };
      }

      const finalDecision: AgentRoutingMetadata = { ...baseDecision };
      if (appliedMode) {
        finalDecision.modeId = appliedMode;
      } else {
        delete finalDecision.modeId;
      }
      this.modelRouter.registerActiveRouting(created.id, finalDecision);

      let newDispatchId: string | undefined;
      if (resolvedWorkspaceId) {
        const dispatch = this.memoryStore.createBotDispatch({
          sourceBotId: bot.id,
          sourceThreadId: task.sourceThreadId ?? null,
          targetAgentId: created.id,
          workspaceId: resolvedWorkspaceId,
          action: "create",
          notifyOnComplete: true,
          promptPreview: redactSecrets(input.currentBlocker),
          taskId,
          recipeId: takeoverSourceDispatch?.recipeId ?? null,
          recipeVersion: takeoverSourceDispatch?.recipeVersion ?? null,
          recipeDigest: takeoverSourceDispatch?.recipeDigest ?? null,
          modelTier: finalDecision.tier ?? null,
        });
        newDispatchId = dispatch.dispatchId;
      }

      const detailJson = redactSecrets(
        JSON.stringify({
          routingEvent: "escalated",
          mode: input.mode,
          trigger: input.trigger,
          fromAgentId: sourceAgentId,
          toAgentId: created.id,
          fromProvider,
          toProvider: finalDecision.actualProvider,
          toTier: finalDecision.tier,
          stepNumber,
        }),
      );

      try {
        this.memoryStore.addTaskLink({
          taskId,
          kind: "agent",
          targetId: created.id,
          hostId: this.getHostId(),
          workspaceId: resolvedWorkspaceId,
          targetBotId: bot.id,
          relation: isAdvisor ? "observes" : "executes",
          actorKind: "system",
          actorId: `bot:${bot.id}`,
          nowIso,
        });
        if (newDispatchId) {
          this.memoryStore.addTaskLink({
            taskId,
            kind: "dispatch",
            targetId: newDispatchId,
            hostId: this.getHostId(),
            workspaceId: resolvedWorkspaceId,
            targetBotId: bot.id,
            relation: "executes",
            actorKind: "system",
            actorId: `bot:${bot.id}`,
            nowIso,
          });
        }
        this.memoryStore.appendTaskEvent({
          taskId,
          eventKind: "updated",
          actorKind: "system",
          actorId: `bot:${bot.id}`,
          summary: headline.slice(0, 400),
          detailJson,
          createdAt: nowIso,
        });
      } catch {
        // Best-effort task link/event persistence
      }

      try {
        this.usageLedger?.recordAuditEvent({
          timestamp: nowIso,
          category: "policy_change",
          action: "bot.routing.escalated",
          riskLevel: "medium",
          actorSource: "system",
          actorId: `bot:${bot.id}`,
          actorName: bot.name,
          targetOwnerId: bot.ownerMemberId,
          workspaceId: resolvedWorkspaceId,
          agentId: created.id,
          summary: headline,
          detail: detailJson,
        });
      } catch {
        // Ignore audit persistence failure
      }

      if (isLoopAdvisor) {
        const quotaKey = buildLoopAdvisorQuotaKey(taskId, sourceAgentId);
        setBoundedMap(this.loopAdvisorCountByKey, quotaKey, escalatedCount + 1);
      }

      this.failureStreakByTaskId.delete(taskId);
      return {
        escalated: true,
        mode: input.mode,
        newAgentId: created.id,
        ...(newDispatchId ? { newDispatchId } : {}),
        fromProvider,
        toProvider: finalDecision.actualProvider,
        toTier: finalDecision.tier,
        stepNumber,
        headline,
        decision: finalDecision,
      };
    } finally {
      this.inFlightTaskIds.delete(taskId);
    }
  }

  async handleOuterTaskTurnOutcome(input: OuterTaskTurnOutcomeInput): Promise<void> {
    if (this.disposed || input.relayedAfterTurn) {
      return;
    }
    const hostSettings = this.getHostSettings();
    if (hostSettings.enabled === false) {
      return;
    }

    const stopKind = input.stopKind ?? "";
    const isCleanCompletion =
      input.outcomeKind === "completed" &&
      !input.userInterrupted &&
      stopKind !== "failed" &&
      stopKind !== "quota" &&
      stopKind !== "canceled" &&
      stopKind !== "silent" &&
      stopKind !== "unfinished";
    const taskIds = this.collectLinkedTaskIds({
      agentId: input.agentId,
      metadata: input.metadata,
    });
    const dispatchOnlyTaskIds = new Set<string>();
    if (isCleanCompletion) {
      const seen = new Set(taskIds);
      for (const id of this.memoryStore.listDistinctDispatchTaskIdsByTargetAgentId(input.agentId)) {
        if (!seen.has(id)) {
          seen.add(id);
          taskIds.push(id);
          dispatchOnlyTaskIds.add(id);
        }
      }
    }
    if (taskIds.length === 0) {
      return;
    }

    const routingMeta =
      this.modelRouter.getActiveRouting(input.agentId) ?? parseAgentRoutingMetadata(input.metadata);
    const isReadonlyAdvisor =
      routingMeta?.triggerSource === "escalation" &&
      (routingMeta.escalationMode === "advisor" || routingMeta.readonly === true);
    const nowMs = input.nowMs ?? this.now();
    const nowIso = new Date(nowMs).toISOString();

    if (isReadonlyAdvisor) {
      if (input.outcomeKind === "failed" || stopKind === "failed") {
        if (!input.userInterrupted && stopKind !== "canceled") {
          for (const taskId of taskIds) {
            const task = this.memoryStore.getTask(taskId);
            if (!task || isBotTaskTerminalStatus(task.status)) {
              continue;
            }
            const bot = this.resolveBotForTaskAndAgent(task, input.agentId, input.metadata);
            if (!bot) {
              continue;
            }
            const summary = redactSecrets(
              `Read-only escalation advisor '${input.agentId}' failed for task '${taskId}'${input.errorMessage ? `: ${input.errorMessage}` : ""}`,
            ).slice(0, 400);
            const detail = redactSecrets(
              JSON.stringify({
                routingEvent: "advisor_failed",
                taskId,
                agentId: input.agentId,
                errorMessage: input.errorMessage ?? null,
                stopKind,
              }),
            );
            try {
              this.usageLedger?.recordAuditEvent({
                timestamp: nowIso,
                category: "policy_guard",
                action: "bot.routing.advisor_failed",
                riskLevel: "medium",
                actorSource: "policy_guard",
                actorId: `bot:${bot.id}`,
                actorName: bot.name,
                targetOwnerId: bot.ownerMemberId,
                workspaceId: input.workspaceId ?? null,
                agentId: input.agentId,
                summary,
                detail,
              });
            } catch {
              // Ignore audit persistence failure
            }
          }
        }
      }
      return;
    }

    if (isCleanCompletion) {
      for (const taskId of taskIds) {
        const isDispatchOnly = dispatchOnlyTaskIds.has(taskId);
        if (!isDispatchOnly) {
          this.failureStreakByTaskId.delete(taskId);
        }
        const task = this.memoryStore.getTask(taskId);
        if (!task || task.status !== "blocked") {
          continue;
        }
        const bot = this.resolveBotForTaskAndAgent(task, input.agentId, input.metadata);
        const actorId = `bot:${bot?.id ?? task.ownerBotId}`;
        const recovered = this.memoryStore.recoverAutoEscalationBlockedTask({
          taskId,
          actorId,
          trigger: "linked_turn_completed",
          nowIso,
          ...(isDispatchOnly ? { requireHealthyDispatchForAgentId: input.agentId } : {}),
          extraDetail: {
            agentId: input.agentId,
            workspaceId: input.workspaceId ?? null,
          },
        });
        if (recovered) {
          this.failureStreakByTaskId.delete(taskId);
          this.botTaskService?.notifyTaskUpdated(taskId, recovered.task.ownerBotId, nowIso);
        }
      }
      return;
    }

    if (input.userInterrupted || input.outcomeKind === "canceled" || stopKind === "canceled") {
      return;
    }

    if (input.outcomeKind !== "failed" && stopKind !== "failed") {
      return;
    }

    const escalationSettings = hostSettings.escalation;
    const maxAutoSteps = escalationSettings?.maxAutoStepsPerTask ?? 1;
    const threshold = Math.max(1, escalationSettings?.failureStreakThreshold ?? 2);
    const defaultMode: RoutingEscalationMode =
      escalationSettings?.outerFailureDefaultMode ?? "takeover";

    for (const taskId of taskIds) {
      const task = this.memoryStore.getTask(taskId);
      if (!task || isBotTaskTerminalStatus(task.status)) {
        continue;
      }
      const bot = this.resolveBotForTaskAndAgent(task, input.agentId, input.metadata);
      if (!bot || bot.routingPolicy?.escalationEnabled === false) {
        continue;
      }

      const escalatedCount = this.memoryStore.countTaskRoutingEvents(taskId, "escalated");
      if (
        routingMeta?.triggerSource === "escalation" &&
        !isReadonlyAdvisor &&
        escalatedCount >= maxAutoSteps
      ) {
        await this.blockTaskOnEscalationDenied({
          task,
          bot,
          reason: "escalated_session_failed",
          message: `Escalated session '${input.agentId}' failed after reaching max escalation steps (${escalatedCount}/${maxAutoSteps}); blocked for human review.`,
          trigger: "outer_failure",
          mode: routingMeta.escalationMode ?? defaultMode,
          sourceAgentId: input.agentId,
          workspaceId: input.workspaceId ?? null,
          nowIso,
          extraDetail: {
            escalatedCount,
            maxAutoStepsPerTask: maxAutoSteps,
            errorMessage: input.errorMessage ?? null,
          },
        });
        continue;
      }

      const nextStreak = (this.failureStreakByTaskId.get(taskId) ?? 0) + 1;
      setBoundedMap(this.failureStreakByTaskId, taskId, nextStreak);
      try {
        this.memoryStore.appendTaskEvent({
          taskId,
          eventKind: "updated",
          actorKind: "system",
          actorId: `bot:${bot.id}`,
          summary: redactSecrets(
            `Outer task failure #${nextStreak} on agent '${input.agentId}'${input.errorMessage ? `: ${input.errorMessage}` : ""}`,
          ).slice(0, 400),
          detailJson: redactSecrets(
            JSON.stringify({
              routingEvent: "outer_failure",
              agentId: input.agentId,
              streak: nextStreak,
              threshold,
              errorMessage: input.errorMessage ?? null,
            }),
          ),
          createdAt: nowIso,
        });
      } catch {
        // Ignore task event persistence error
      }

      if (nextStreak >= threshold) {
        await this.escalateTask({
          taskId,
          mode: defaultMode,
          trigger: `outer_failure:${nextStreak}`,
          botId: bot.id,
          sourceAgentId: input.agentId,
          workspaceId: input.workspaceId ?? null,
          cwd: input.cwd ?? null,
          sourceMetadata: input.metadata,
          sourceProvider: input.provider ?? null,
          failedAttempts:
            input.errorMessage ||
            input.resultSummary ||
            `Consecutive outer failures: ${nextStreak}`,
          currentBlocker:
            input.errorMessage?.trim() ||
            `Task hit ${nextStreak} consecutive outer-loop failures (threshold=${threshold}).`,
          paseo: input.paseo,
          nowMs,
        });
      }
    }
  }

  async handleLiveIssue(input: HandleLiveIssueInput): Promise<void> {
    if (this.disposed || !isLoopLiveIssueKey(input.liveIssue)) {
      return;
    }
    const hostSettings = this.getHostSettings();
    if (hostSettings.enabled === false) {
      return;
    }
    const routingMeta =
      this.modelRouter.getActiveRouting(input.agent.id) ??
      parseAgentRoutingMetadata(input.agent.metadata);
    // Do not recurse when an escalation read-only advisor itself hits a loop heuristic.
    if (
      routingMeta?.triggerSource === "escalation" &&
      (routingMeta.escalationMode === "advisor" || routingMeta.readonly)
    ) {
      return;
    }

    const taskIds = this.collectLinkedTaskIds({
      agentId: input.agent.id,
      metadata: input.agent.metadata,
    });
    if (taskIds.length === 0) {
      return;
    }

    const nowMs = input.nowMs ?? this.now();
    const defaultMode: RoutingEscalationMode =
      hostSettings.escalation?.loopDefaultMode ?? "advisor";

    for (const taskId of taskIds) {
      const task = this.memoryStore.getTask(taskId);
      if (!task || isBotTaskTerminalStatus(task.status)) {
        continue;
      }
      const dedupKey = `${taskId}::${input.agent.id}::${input.liveIssue.key}`;
      if (this.seenLoopKeys.has(dedupKey)) {
        continue;
      }
      setBoundedMap(this.seenLoopKeys, dedupKey, nowMs);

      const bot = this.resolveBotForTaskAndAgent(task, input.agent.id, input.agent.metadata);
      if (!bot || bot.routingPolicy?.escalationEnabled === false) {
        continue;
      }

      await this.escalateTask({
        taskId,
        mode: defaultMode,
        trigger: input.liveIssue.key,
        botId: bot.id,
        sourceAgentId: input.agent.id,
        workspaceId: input.agent.workspaceId ?? null,
        cwd: input.agent.cwd ?? null,
        sourceMetadata: input.agent.metadata,
        sourceProvider: input.agent.provider ?? null,
        failedAttempts: `Live issue detected: ${input.liveIssue.key} (${input.liveIssue.summary})`,
        currentBlocker: input.liveIssue.summary || `Loop detected: ${input.liveIssue.key}`,
        paseo: input.paseo,
        nowMs,
      });
    }
  }

  clearTaskState(taskId: string): void {
    const cleanTaskId = taskId.trim();
    if (!cleanTaskId) return;
    this.failureStreakByTaskId.delete(cleanTaskId);
    const prefix = `${cleanTaskId}::`;
    for (const key of Array.from(this.seenLoopKeys.keys())) {
      if (key.startsWith(prefix)) {
        this.seenLoopKeys.delete(key);
      }
    }
    for (const key of Array.from(this.loopAdvisorCountByKey.keys())) {
      if (key.startsWith(prefix)) {
        this.loopAdvisorCountByKey.delete(key);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.inFlightTaskIds.clear();
    this.failureStreakByTaskId.clear();
    this.loopAdvisorCountByKey.clear();
    this.seenLoopKeys.clear();
  }
}
