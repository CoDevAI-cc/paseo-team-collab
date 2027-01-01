import crypto from "node:crypto";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import {
  BOT_LEARNING_PROMPT_VERSION,
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  canMemberEditBot,
  detectLegacyLearningPromptVersion,
  formatIsoWithOffsetInTimeZone,
  getCronDatePartsInTimeZone,
  isBotWithinQuietHours,
  isLegacyDefaultLearningPrompt,
  isProjectAllowedByGuardrails,
  isWithinQuietHours,
  makeScheduleRerunCooldownKey,
  matchesSimpleCron,
  matchesSimpleCronParts,
  refreshLegacyLearningSchedule,
  SCHEDULE_RERUN_COOLDOWN_MS,
  type BotDefinition,
  type BotEventKind,
  type BotEventSubscription,
  type BotGuardrailStatus,
  type BotRuntimeSummary,
  type BotSchedule,
  type BotTriggerRunDelivery,
  type BotTriggerRunRecord,
  type SimpleCronDateParts,
  type TeamCollabBotsScheduleRerunInput,
  type TeamCollabBotsScheduleRerunOutput,
  type TeamCollabBotsScheduleToggleInput,
  type TeamCollabBotsScheduleToggleOutput,
  type TeamCollabBotsTriggerRunInput,
} from "../shared/contracts.js";

export { matchesSimpleCron, matchesSimpleCronParts, type SimpleCronDateParts };
import { parseCanonicalPrUrl } from "../shared/forge-links.js";
import { settleResultText } from "../shared/result-settlement.js";
import type { BotMemoryStore } from "./bot-memory.js";
import type { BotNotifier } from "./bot-notifier.js";
import {
  formatScheduleFallbackReason,
  formatSettledTriggerRunSummary,
  type BotRuntime,
} from "./bot-runtime.js";
import type { BotStore } from "./bot-store.js";
import type {
  BotTaskService,
  PrActivityWatchWakeupOutcome,
  PrActivityWatchWakeupParams,
} from "./bot-task-service.js";
import { BoundedIdempotencyCache, CommandCenterError } from "./command-center-writes.js";
import type { RoutingFailoverManager } from "./routing-failover.js";
import type { UsageLedger } from "./usage-ledger.js";

export type ScheduleActionErrorCode =
  | "SCHEDULE_RERUN_COOLDOWN"
  | "NON_SCHEDULE_TRIGGER"
  | "TRIGGER_NOT_FAILED";

export class ScheduleActionError extends Error {
  readonly code: ScheduleActionErrorCode;
  readonly cooldownUntil: string | null;

  constructor(code: ScheduleActionErrorCode, message: string, cooldownUntil?: string | null) {
    super(`${code}: ${message}`);
    this.name = "ScheduleActionError";
    this.code = code;
    this.cooldownUntil = cooldownUntil ?? null;
  }
}

function isTriggerRunFailureStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const norm = status.trim().toLowerCase();
  return (
    norm === "failed" ||
    norm === "error" ||
    norm === "blocked_budget" ||
    norm === "blocked_rate_limit" ||
    norm === "blocked_paused"
  );
}

type PaseoApi = PluginHookContext["paseo"];

export interface BotPluginEventInput {
  kind: BotEventKind;
  hostId: string;
  projectKey?: string | null;
  projectName?: string | null;
  workspaceId?: string | null;
  workspaceName?: string | null;
  workspaceDir?: string | null;
  agentId?: string | null;
  memberId?: string | null;
  summary: string;
  prUrl?: string | null;
  entityKey?: string | null;
  isBotOrigin?: boolean;
  originBotId?: string | null;
}

const MAX_COOLDOWN_KEY_LEN = 200;

function compactCooldownKey(prefix: string, rawValue: string): string {
  const key = `${prefix}:${rawValue}`;
  if (key.length <= MAX_COOLDOWN_KEY_LEN) {
    return key;
  }
  const digest = crypto.createHash("sha256").update(rawValue).digest("hex").slice(0, 24);
  return `${prefix}:sha256:${digest}`;
}

function normalizeCooldownPrUrl(rawUrl: string): string | null {
  const cleaned = rawUrl.trim().replace(/[.,;)]+$/, "");
  if (!cleaned) {
    return null;
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.host.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${protocol}//${host}${pathname}`;
  } catch {
    return null;
  }
}

export function resolveEventCooldownEntityKey(event: BotPluginEventInput): string | null {
  const explicit = event.entityKey?.trim();
  if (event.kind === "turn.pr_created") {
    if (explicit) {
      const parsedExplicit = parseCanonicalPrUrl(explicit)?.canonicalKey;
      const stripped = explicit.startsWith("pr:") ? explicit.slice(3).trim() : explicit;
      const resolved =
        parsedExplicit ?? (stripped ? stripped.toLowerCase() : explicit.toLowerCase());
      return compactCooldownKey("pr", resolved);
    }
    const rawCandidate =
      event.prUrl?.trim() || event.summary.match(/https?:\/\/[^\s)>\]"']+/)?.[0] || "";
    if (rawCandidate) {
      const normalized =
        parseCanonicalPrUrl(rawCandidate)?.canonicalKey ?? normalizeCooldownPrUrl(rawCandidate);
      if (normalized) {
        return compactCooldownKey("pr", normalized);
      }
    }
  } else if (explicit) {
    return compactCooldownKey("entity", explicit);
  }
  const workspaceId = event.workspaceId?.trim();
  if (workspaceId) {
    return compactCooldownKey("ws", workspaceId);
  }
  const agentId = event.agentId?.trim();
  if (agentId) {
    return compactCooldownKey("agent", agentId);
  }
  const memberId = event.memberId?.trim();
  if (memberId) {
    return compactCooldownKey("member", memberId);
  }
  const projectKey = event.projectKey?.trim();
  if (projectKey) {
    return compactCooldownKey("project", projectKey);
  }
  return null;
}

const MAX_BUFFERED_EVENTS = 50;
const BUFFERED_EVENT_TTL_MS = 5 * 60_000;

export interface BotSchedulerOptions {
  botStore: BotStore;
  memoryStore: BotMemoryStore;
  botRuntime: BotRuntime;
  botTaskService?: BotTaskService;
  usageLedger?: UsageLedger;
  botNotifier?: BotNotifier;
  routingFailover?: RoutingFailoverManager;
  getHostId: () => string;
  onTick?: (paseo: PaseoApi | null, nowMs: number) => void | Promise<void>;
}

function makeRunId(): string {
  return `run_${crypto.randomBytes(6).toString("hex")}`;
}

function formatLocalDate(nowMs: number): string {
  const d = new Date(nowMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatMinuteKey(nowMs: number, timeZone?: string): string {
  const trimmedTz = typeof timeZone === "string" ? timeZone.trim() : "";
  if (trimmedTz) {
    try {
      return formatIsoWithOffsetInTimeZone(nowMs, trimmedTz).slice(0, 16);
    } catch {
      // Fall back to host local wall-clock minute key
    }
  }
  const d = new Date(nowMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hour = String(d.getHours()).padStart(2, "0");
  const minute = String(d.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

function collectEventProjectCandidates(
  event: BotPluginEventInput,
): Array<string | null | undefined> {
  const dir = typeof event.workspaceDir === "string" ? event.workspaceDir.trim() : "";
  const dirBase = dir ? path.basename(dir) : null;
  return [
    event.projectKey,
    event.projectName,
    event.workspaceId,
    event.workspaceName,
    event.workspaceDir,
    dirBase,
  ];
}

function interpolateEventTemplate(template: string, event: BotPluginEventInput): string {
  return template
    .replaceAll("{workspace}", event.workspaceName || event.workspaceId || "-")
    .replaceAll("{agent}", event.agentId || "-")
    .replaceAll("{member}", event.memberId || "-")
    .replaceAll("{summary}", event.summary || "-")
    .replaceAll("{project}", event.projectName || event.projectKey || "-");
}

function matchesProjectFilter(filterText: string | undefined, event: BotPluginEventInput): boolean {
  const cleaned = filterText?.trim().toLowerCase();
  if (!cleaned) {
    return true;
  }
  const candidates = collectEventProjectCandidates(event)
    .map((v) => (typeof v === "string" ? v.trim().toLowerCase() : ""))
    .filter((v) => v.length > 0);
  if (candidates.length === 0) {
    return false;
  }
  return candidates.some((cand) => cand === cleaned || cand.includes(cleaned));
}

export class BotScheduler {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly botRuntime: BotRuntime;
  private readonly botTaskService?: BotTaskService;
  private readonly usageLedger?: UsageLedger;
  private readonly botNotifier?: BotNotifier;
  private readonly getHostId: () => string;
  private readonly onTick?: (paseo: PaseoApi | null, nowMs: number) => void | Promise<void>;

  private readonly lastCronMinuteByTrigger = new Map<string, string>();
  private readonly inFlightTriggerKeys = new Set<string>();
  private readonly inFlightScheduleReruns = new Set<string>();
  private readonly rerunIdempotencyCache = new BoundedIdempotencyCache();
  private readonly bufferedEvents: Array<{ event: BotPluginEventInput; enqueuedAtMs: number }> = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options: BotSchedulerOptions) {
    this.botStore = options.botStore;
    this.memoryStore = options.memoryStore;
    this.botRuntime = options.botRuntime;
    this.botTaskService = options.botTaskService;
    this.usageLedger = options.usageLedger;
    this.botNotifier = options.botNotifier;
    this.getHostId = options.getHostId;
    this.onTick = options.onTick;
  }

  getGuardrailStatus(bot: BotDefinition, nowMs: number = Date.now()): BotGuardrailStatus {
    const dailySpentUsd = this.usageLedger
      ? this.usageLedger.getDailyBotSpendUsd(bot.id, formatLocalDate(nowMs))
      : 0;
    const oneHourAgoIso = new Date(nowMs - 3_600_000).toISOString();
    const autoRunsLastHour = this.memoryStore.countAutoRunsSince(bot.id, oneHourAgoIso);

    let pauseReason: string | null = null;
    if (bot.guardrails.pausedByGuardrail) {
      if (bot.guardrails.dailyBudgetUsd > 0 && dailySpentUsd >= bot.guardrails.dailyBudgetUsd) {
        pauseReason = `Daily budget exceeded ($${dailySpentUsd.toFixed(2)} >= $${bot.guardrails.dailyBudgetUsd.toFixed(2)})`;
      } else if (autoRunsLastHour >= bot.guardrails.maxAutoRunsPerHour) {
        pauseReason = `Hourly auto-run limit reached (${autoRunsLastHour}/${bot.guardrails.maxAutoRunsPerHour})`;
      } else {
        pauseReason = "Paused by guardrail circuit breaker";
      }
    }

    return {
      dailySpentUsd,
      dailyBudgetUsd: bot.guardrails.dailyBudgetUsd,
      autoRunsLastHour,
      maxAutoRunsPerHour: bot.guardrails.maxAutoRunsPerHour,
      pausedByGuardrail: bot.guardrails.pausedByGuardrail,
      pauseReason,
    };
  }

  private pauseBotByGuardrail(bot: BotDefinition, reason: string, nowIso: string): BotDefinition {
    const updated: BotDefinition = {
      ...bot,
      guardrails: {
        ...bot.guardrails,
        pausedByGuardrail: true,
      },
      updatedAt: nowIso,
    };
    this.botStore.upsertBot(updated);

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: nowIso,
        category: "budget_alert",
        action: "budget.limit_100",
        riskLevel: "high",
        actorSource: "system",
        actorId: `bot:${bot.id}`,
        actorName: bot.name,
        targetOwnerId: bot.ownerMemberId,
        workspaceId: `bot:${bot.id}`,
        summary: `Bot '${bot.id}' paused by guardrail: ${reason}`,
      });
    } catch {
      // Ignore audit persistence failure
    }

    void this.botNotifier
      ?.sendInAppNotification({
        hostId: this.getHostId(),
        botId: bot.id,
        botName: bot.name,
        title: "Guardrail Circuit Breaker Triggered",
        body: reason,
        severity: "urgent",
        targetMemberIds: [bot.ownerMemberId],
      })
      .catch(() => {});

    return updated;
  }

  async evaluatePostTurnBudget(botId: string, nowMs: number = Date.now()): Promise<boolean> {
    if (this.disposed) return false;
    const bot = this.botStore.getBot(botId);
    if (!bot || bot.guardrails.pausedByGuardrail || bot.guardrails.dailyBudgetUsd <= 0) {
      return false;
    }
    const spent = this.usageLedger
      ? this.usageLedger.getDailyBotSpendUsd(bot.id, formatLocalDate(nowMs))
      : 0;
    if (spent < bot.guardrails.dailyBudgetUsd) {
      return false;
    }

    const nowIso = new Date(nowMs).toISOString();
    const reason = `Daily budget exceeded ($${spent.toFixed(2)} >= $${bot.guardrails.dailyBudgetUsd.toFixed(2)})`;
    this.pauseBotByGuardrail(bot, reason, nowIso);
    this.memoryStore.recordTriggerRun({
      runId: makeRunId(),
      botId: bot.id,
      source: "event",
      triggerId: "guardrail:budget",
      status: "blocked_budget",
      summary: reason,
      createdAt: nowIso,
    });
    return true;
  }

  checkAutoRunGuardrailsForSource(
    bot: BotDefinition,
    source: "schedule" | "event",
    triggerId: string,
    nowMs: number = Date.now(),
    options?: { skipHourlyRateLimit?: boolean },
  ): BotTriggerRunRecord | null {
    return this.checkAutoRunGuardrails(bot, source, triggerId, nowMs, options);
  }

  linkTriggerRunToTask(runId: string, taskId: string | null): void {
    this.memoryStore.setTriggerRunTaskId(runId, taskId);
  }

  getBufferedEventCount(): number {
    return this.bufferedEvents.length;
  }

  private pruneExpiredBufferedEvents(nowMs: number): void {
    if (this.bufferedEvents.length === 0) return;
    let expiredCount = 0;
    let firstExpiredWorkspaceId: string | null = null;
    const kept: Array<{ event: BotPluginEventInput; enqueuedAtMs: number }> = [];
    for (const item of this.bufferedEvents) {
      if (nowMs - item.enqueuedAtMs > BUFFERED_EVENT_TTL_MS) {
        expiredCount += 1;
        if (!firstExpiredWorkspaceId && item.event.workspaceId) {
          firstExpiredWorkspaceId = item.event.workspaceId;
        }
      } else {
        kept.push(item);
      }
    }
    if (expiredCount > 0) {
      this.bufferedEvents.splice(0, this.bufferedEvents.length, ...kept);
      try {
        this.usageLedger?.recordAuditEvent({
          category: "policy_guard",
          action: "bot.event_buffer.expired",
          riskLevel: "info",
          actorSource: "system",
          workspaceId: firstExpiredWorkspaceId,
          summary: `Dropped ${expiredCount} expired cold-start bot event(s) older than ${Math.round(BUFFERED_EVENT_TTL_MS / 1000)}s`,
        });
      } catch {
        // Ignore audit persistence failure
      }
    }
  }

  async flushBufferedEvents(
    paseo: PaseoApi | null,
    nowMs: number = Date.now(),
  ): Promise<BotTriggerRunRecord[]> {
    if (this.disposed || !paseo || this.bufferedEvents.length === 0) {
      return [];
    }
    this.pruneExpiredBufferedEvents(nowMs);
    if (this.bufferedEvents.length === 0) {
      return [];
    }
    const pending = this.bufferedEvents.splice(0, this.bufferedEvents.length);
    const flushedRuns: BotTriggerRunRecord[] = [];
    for (const item of pending) {
      const runs = await this.handlePluginEvent(item.event, paseo, nowMs);
      flushedRuns.push(...runs);
    }
    return flushedRuns;
  }

  private checkAutoRunGuardrails(
    bot: BotDefinition,
    source: "schedule" | "event",
    triggerId: string,
    nowMs: number,
    options?: { skipHourlyRateLimit?: boolean },
  ): BotTriggerRunRecord | null {
    const nowIso = new Date(nowMs).toISOString();
    if (bot.guardrails.pausedByGuardrail) {
      const rec: BotTriggerRunRecord = {
        runId: makeRunId(),
        botId: bot.id,
        source,
        triggerId,
        status: "blocked_paused",
        summary: "Bot auto-runs are paused by guardrail",
        createdAt: nowIso,
      };
      this.memoryStore.recordTriggerRun(rec);
      return rec;
    }

    const status = this.getGuardrailStatus(bot, nowMs);
    if (status.dailyBudgetUsd > 0 && status.dailySpentUsd >= status.dailyBudgetUsd) {
      const reason = `Daily budget exceeded ($${status.dailySpentUsd.toFixed(2)} >= $${status.dailyBudgetUsd.toFixed(2)})`;
      this.pauseBotByGuardrail(bot, reason, nowIso);
      const rec: BotTriggerRunRecord = {
        runId: makeRunId(),
        botId: bot.id,
        source,
        triggerId,
        status: "blocked_budget",
        summary: reason,
        createdAt: nowIso,
      };
      this.memoryStore.recordTriggerRun(rec);
      return rec;
    }

    if (
      options?.skipHourlyRateLimit !== true &&
      status.autoRunsLastHour >= status.maxAutoRunsPerHour
    ) {
      const reason = `Hourly auto-run limit reached (${status.autoRunsLastHour}/${status.maxAutoRunsPerHour})`;
      this.pauseBotByGuardrail(bot, reason, nowIso);
      const rec: BotTriggerRunRecord = {
        runId: makeRunId(),
        botId: bot.id,
        source,
        triggerId,
        status: "blocked_rate_limit",
        summary: reason,
        createdAt: nowIso,
      };
      this.memoryStore.recordTriggerRun(rec);
      return rec;
    }

    return null;
  }

  private isScheduleDue(botId: string, schedule: BotSchedule, nowMs: number): boolean {
    if (!schedule.enabled) return false;
    const nowDate = new Date(nowMs);
    if (schedule.kind === "cron") {
      const expr = schedule.cronExpr?.trim() ?? "";
      if (!expr) {
        return false;
      }
      const tz = schedule.timezone?.trim();
      let matched = false;
      if (tz) {
        try {
          matched = matchesSimpleCronParts(expr, getCronDatePartsInTimeZone(nowDate, tz));
        } catch {
          return false;
        }
      } else {
        matched = matchesSimpleCron(expr, nowDate);
      }
      if (!matched) {
        return false;
      }
      const key = `${botId}:${schedule.id}`;
      const minuteKey = formatMinuteKey(nowMs, schedule.timezone);
      if (this.lastCronMinuteByTrigger.get(key) === minuteKey) {
        return false;
      }
      const lastIso = this.memoryStore.getLastTriggerRunAt(botId, schedule.id);
      if (lastIso) {
        const lastMs = Date.parse(lastIso);
        if (Number.isFinite(lastMs) && formatMinuteKey(lastMs, schedule.timezone) === minuteKey) {
          return false;
        }
      }
      return true;
    }

    const lastIso = this.memoryStore.getLastTriggerRunAt(botId, schedule.id);
    if (!lastIso) {
      return true;
    }
    const lastMs = Date.parse(lastIso);
    if (!Number.isFinite(lastMs)) {
      return true;
    }
    return nowMs - lastMs >= schedule.intervalMinutes * 60_000;
  }

  private resolveUpToDateSchedule(bot: BotDefinition, schedule: BotSchedule): BotSchedule {
    if (
      schedule.id !== BOT_PERIODIC_LEARNING_SCHEDULE_ID ||
      !isLegacyDefaultLearningPrompt(schedule.prompt)
    ) {
      return schedule;
    }
    const latestBot = this.botStore.getBot(bot.id) ?? bot;
    const prevSchedule = latestBot.schedules.find(
      (s) => s.id === BOT_PERIODIC_LEARNING_SCHEDULE_ID && isLegacyDefaultLearningPrompt(s.prompt),
    );
    const { schedules, refreshed } = refreshLegacyLearningSchedule(latestBot);
    if (refreshed) {
      const nowIso = new Date().toISOString();
      const fromVersion = detectLegacyLearningPromptVersion(prevSchedule?.prompt);
      const toVersion = `v${BOT_LEARNING_PROMPT_VERSION}`;
      this.botStore.upsertBot({
        ...latestBot,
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
          targetOwnerId: latestBot.ownerMemberId,
          summary: `Auto-refreshed periodic-learning schedule for bot '${latestBot.id}' (${fromVersion} -> ${toVersion})`,
          detail: JSON.stringify({
            botId: latestBot.id,
            scheduleId: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
            fromVersion,
            toVersion,
          }),
        });
      } catch {
        // Ignore audit persistence failure
      }
      return schedules.find((s) => s.id === schedule.id) ?? schedule;
    }
    return schedule;
  }

  private async notifyDedicatedThreadFailure(params: {
    bot: BotDefinition;
    title: string;
    body: string;
    threadId?: string | null;
    contextLabel: string;
  }): Promise<void> {
    if (!this.botNotifier) {
      return;
    }
    try {
      await this.botNotifier.notifyTeammates({
        bot: params.bot,
        hostId: this.getHostId(),
        title: params.title,
        body: params.body,
        severity: "warning",
        targetMemberIds: [params.bot.ownerMemberId],
        ...(params.threadId ? { threadId: params.threadId } : {}),
      });
    } catch (notifyErr) {
      console.warn(`[TeamCollab] Failed to notify owner for ${params.contextLabel}:`, notifyErr);
    }
  }

  async tick(paseo: PaseoApi | null, nowMs: number = Date.now()): Promise<BotTriggerRunRecord[]> {
    if (this.disposed || !paseo) return [];
    const orphanSweepCountBeforeOnTick = this.botRuntime.getOrphanSweepCount();
    try {
      await this.onTick?.(paseo, nowMs);
    } catch {
      // Ignore optional onTick callback errors
    }
    const ranOrphanSweepInOnTick =
      this.botRuntime.getOrphanSweepCount() !== orphanSweepCountBeforeOnTick &&
      this.botRuntime.getLastOrphanSweepMs() === nowMs;
    if (!ranOrphanSweepInOnTick) {
      try {
        await this.botRuntime.sweepOrphanRunningDispatches(paseo, nowMs);
      } catch (err) {
        console.warn("[TeamCollab] Orphan dispatch sweep failed:", err);
      }
    }
    const results: BotTriggerRunRecord[] = [...(await this.flushBufferedEvents(paseo, nowMs))];
    const wokenBotIds = new Set<string>();
    const wokenThreadIds = new Set<string>();
    for (const run of results) {
      if (run.status === "queued") {
        if (run.threadId) {
          wokenThreadIds.add(run.threadId);
        } else {
          wokenBotIds.add(run.botId);
        }
      }
    }
    const bots = this.botStore.listBots();
    const nowDate = new Date(nowMs);
    const nowIso = nowDate.toISOString();

    for (const bot of bots) {
      for (const schedule of bot.schedules) {
        if (!this.isScheduleDue(bot.id, schedule, nowMs)) {
          continue;
        }
        const lockKey = `${bot.id}:${schedule.id}`;
        if (this.inFlightTriggerKeys.has(lockKey)) {
          continue;
        }

        if (schedule.kind === "cron") {
          this.lastCronMinuteByTrigger.set(lockKey, formatMinuteKey(nowMs, schedule.timezone));
        }

        if (
          isWithinQuietHours(
            nowDate,
            schedule.quietHoursStart,
            schedule.quietHoursEnd,
            schedule.timezone,
          )
        ) {
          const skipped: BotTriggerRunRecord = {
            runId: makeRunId(),
            botId: bot.id,
            source: "schedule",
            triggerId: schedule.id,
            status: "skipped_quiet_hours",
            summary: `Skipped '${schedule.name}' during quiet hours`,
            createdAt: nowIso,
          };
          this.memoryStore.recordTriggerRun(skipped);
          results.push(skipped);
          continue;
        }

        const currentBot = this.botStore.getBot(bot.id) ?? bot;
        const blocked = this.checkAutoRunGuardrails(currentBot, "schedule", schedule.id, nowMs);
        if (blocked) {
          results.push(blocked);
          continue;
        }

        this.inFlightTriggerKeys.add(lockKey);
        const runId = makeRunId();
        let activeSchedule = schedule;
        let resolvedThreadId: string | null = null;
        let resolvedThreadTitle: string | null = null;
        let resolvedAgentId: string | null = null;
        let resolvedDelivery: BotTriggerRunDelivery | null = null;
        let persistedQueuedRow = false;
        let dedicatedResolveFailed = false;
        let sent: {
          ok: boolean;
          threadId: string;
          agentId: string;
          delivery?: BotTriggerRunDelivery;
          fallbackReason?: string;
        } | null = null;
        try {
          activeSchedule = this.resolveUpToDateSchedule(currentBot, schedule);
          const useDedicated = (activeSchedule.threadMode ?? "dedicated") === "dedicated";
          resolvedDelivery = useDedicated ? "dedicated" : "primary";
          const messageText = `[Scheduled: ${activeSchedule.name}] ${activeSchedule.prompt}`;
          let target: Awaited<ReturnType<BotRuntime["resolveScheduleTargetThread"]>>;
          try {
            target = await this.botRuntime.resolveScheduleTargetThread(
              currentBot,
              activeSchedule,
              paseo,
              { triggerSource: "scheduled", nowMs },
            );
          } catch (resolveErr) {
            if (useDedicated) {
              dedicatedResolveFailed = true;
            }
            throw resolveErr;
          }
          resolvedThreadId = target.thread.threadId;
          resolvedThreadTitle = target.thread.title ?? null;
          resolvedAgentId = target.thread.agentId;
          resolvedDelivery = target.delivery;
          const rec: BotTriggerRunRecord = {
            runId,
            botId: bot.id,
            source: "schedule",
            triggerId: schedule.id,
            status: "queued",
            summary: `Queued scheduled run '${schedule.name}'`,
            ...(resolvedDelivery ? { delivery: resolvedDelivery } : {}),
            ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
            createdAt: nowIso,
          };
          this.memoryStore.recordTriggerRun(rec, {
            threadId: resolvedThreadId,
            threadTitle: resolvedThreadTitle,
            agentId: resolvedAgentId,
            delivery: resolvedDelivery,
            fallbackReason: null,
            settlementStatus: "queued",
            settledAt: null,
          });
          this.botRuntime.registerActiveRunTarget(resolvedThreadId, resolvedAgentId);
          persistedQueuedRow = true;
          sent = await this.botRuntime.sendAutomatedMessage(bot.id, messageText, paseo, {
            schedule: activeSchedule,
            threadId: resolvedThreadId,
            strictThreadId: true,
            alreadyPersisted: true,
            triggerSource: "scheduled",
          });
          if (sent.threadId) {
            wokenThreadIds.add(sent.threadId);
          } else {
            wokenBotIds.add(bot.id);
          }
          const finalDelivery = sent.delivery ?? resolvedDelivery;
          if (
            sent.agentId !== resolvedAgentId ||
            sent.threadId !== resolvedThreadId ||
            finalDelivery !== resolvedDelivery
          ) {
            this.memoryStore.patchTriggerRunDispatch(runId, {
              threadId: sent.threadId,
              agentId: sent.agentId,
              ...(finalDelivery ? { delivery: finalDelivery } : {}),
            });
            this.botRuntime.registerActiveRunTarget(sent.threadId, sent.agentId);
            if (finalDelivery) {
              rec.delivery = finalDelivery;
            }
            rec.threadId = sent.threadId;
          }
          results.push(rec);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const threadId = sent?.threadId ?? resolvedThreadId;
          const threadTitle = threadId
            ? (this.memoryStore.getThread(threadId)?.title ?? resolvedThreadTitle)
            : resolvedThreadTitle;
          const agentId = sent?.agentId ?? resolvedAgentId;
          const failedSummary = formatSettledTriggerRunSummary(
            activeSchedule.name,
            "failed",
            errMsg,
          );
          const rec: BotTriggerRunRecord = {
            runId,
            botId: bot.id,
            source: "schedule",
            triggerId: schedule.id,
            status: "failed",
            summary: failedSummary,
            ...(resolvedDelivery ? { delivery: resolvedDelivery } : {}),
            ...(threadId ? { threadId } : {}),
            createdAt: nowIso,
          };
          if (persistedQueuedRow) {
            this.memoryStore.markTriggerRunDispatchFailed(runId, {
              summary: failedSummary,
              settledAt: nowIso,
              threadId,
              threadTitle,
              agentId,
              delivery: resolvedDelivery,
              fallbackReason: null,
            });
            this.botRuntime.refreshActiveRunTarget(threadId, agentId, nowMs);
          } else {
            this.memoryStore.recordTriggerRun(rec, {
              threadId,
              threadTitle,
              agentId,
              delivery: resolvedDelivery,
              fallbackReason: null,
              settlementStatus: "failed",
              settledAt: nowIso,
            });
          }
          if (dedicatedResolveFailed) {
            await this.notifyDedicatedThreadFailure({
              bot: currentBot,
              title: `定时任务「${activeSchedule.name}」专属线程创建失败`,
              body: `专属线程创建失败（${formatScheduleFallbackReason(err)}），本次执行已中止，未回落至主线程。`,
              contextLabel: `schedule dedicated thread '${activeSchedule.name}' (${activeSchedule.id})`,
            });
          }
          await this.botRuntime
            .settleScheduledRun({
              runId,
              botId: bot.id,
              scheduleId: activeSchedule.id,
              scheduleName: activeSchedule.name,
              source: "schedule",
              status: "failed",
              errorMessage: errMsg,
              threadId,
              threadTitle,
              agentId,
              alreadyPersisted: true,
              nowMs,
            })
            .catch(() => {});
          results.push(rec);
        } finally {
          this.inFlightTriggerKeys.delete(lockKey);
        }
      }
    }

    if (this.botTaskService) {
      try {
        const reconcileRuns = await this.reconcilePendingConfirmTasks(paseo, nowMs, {
          skipBotIds: wokenBotIds,
          skipThreadIds: wokenThreadIds,
        });
        results.push(...reconcileRuns);
      } catch (err) {
        console.warn("[TeamCollab] Idle task reconciliation failed:", err);
      }
    }

    return results;
  }

  async reconcilePendingConfirmTasks(
    paseo: PaseoApi | null,
    nowMs: number = Date.now(),
    options?: { skipBotIds?: ReadonlySet<string>; skipThreadIds?: ReadonlySet<string> },
  ): Promise<BotTriggerRunRecord[]> {
    if (this.disposed || !paseo || !this.botTaskService) {
      return [];
    }
    const batches = await this.botTaskService.collectIdleReconcileCandidates({
      paseo,
      nowMs,
      ...(options?.skipBotIds ? { skipBotIds: options.skipBotIds } : {}),
      ...(options?.skipThreadIds ? { skipThreadIds: options.skipThreadIds } : {}),
    });
    if (batches.length === 0) {
      return [];
    }

    const nowIso = new Date(nowMs).toISOString();
    const runs: BotTriggerRunRecord[] = [];
    for (const batch of batches) {
      if (
        options?.skipBotIds?.has(batch.bot.id) ||
        options?.skipThreadIds?.has(batch.targetThreadId)
      ) {
        continue;
      }
      const lockKey = `reconcile:${batch.bot.id}:${batch.targetThreadId}`;
      if (this.inFlightTriggerKeys.has(lockKey)) {
        continue;
      }
      const latestBot = this.botStore.getBot(batch.bot.id);
      if (!latestBot || latestBot.guardrails.pausedByGuardrail) {
        continue;
      }
      const primaryTask = batch.tasks[0];
      if (!primaryTask) {
        continue;
      }
      const triggerId = `task_reconcile:${primaryTask.taskId}`;
      const blocked = this.checkAutoRunGuardrails(latestBot, "event", triggerId, nowMs);
      if (blocked) {
        runs.push(blocked);
        continue;
      }

      this.inFlightTriggerKeys.add(lockKey);
      try {
        const claimed = batch.tasks.filter((task) =>
          this.memoryStore.deliveryGate.claimTaskReconcileNudge(
            task.taskId,
            task.terminalFingerprint,
            nowIso,
          ),
        );
        if (claimed.length === 0) {
          continue;
        }

        const hasNeedsReview = claimed.some((task) => task.driftState === "needs_review");
        const lines = hasNeedsReview
          ? [
              "[Task Reconciliation Reminder]",
              "The linked execution(s) below reached a terminal state (including failure/closure requiring review) and this thread is idle, while the task status is still in_progress:",
              ...claimed.map((task) => {
                const linksText =
                  task.linkSummaries.length > 0 ? ` | links: ${task.linkSummaries.join(", ")}` : "";
                const stateTag =
                  task.driftState === "needs_review"
                    ? "[needs_review: failed/closed]"
                    : "[pending_confirm]";
                return `- ${stateTag} ${task.taskId}: ${task.title} (lastTerminalAt=${task.lastTerminalAt}${linksText})`;
              }),
              'Please inspect the failure/closure cause and deliverables, then retry or settle each task with bot_task_update(taskId="...", status="blocked" | "waiting" | "cancelled" | "done").',
            ]
          : [
              "[Task Reconciliation Reminder]",
              "The linked execution(s) below finished cleanly and this thread is idle, while the task status is still in_progress:",
              ...claimed.map((task) => {
                const linksText =
                  task.linkSummaries.length > 0 ? ` | links: ${task.linkSummaries.join(", ")}` : "";
                return `- ${task.taskId}: ${task.title} (lastTerminalAt=${task.lastTerminalAt}${linksText})`;
              }),
              'Please verify deliverables and close or update each task with bot_task_update(taskId="...", status="done" | "blocked" | "waiting" | "cancelled"), or dispatch follow-up work if needed.',
            ];

        try {
          await this.botRuntime.sendAutomatedMessage(batch.bot.id, lines.join("\n"), paseo, {
            threadId: batch.targetThreadId,
            strictThreadId: true,
            triggerSource: "background",
          });
          for (const task of claimed) {
            this.memoryStore.appendTaskEvent({
              taskId: task.taskId,
              eventKind: "updated",
              actorKind: "system",
              actorId: "bot-scheduler",
              summary: "Sent idle reconciliation reminder",
              detailJson: JSON.stringify({
                driftState: task.driftState,
                fingerprint: task.terminalFingerprint,
                targetThreadId: batch.targetThreadId,
                lastTerminalAt: task.lastTerminalAt,
              }),
              createdAt: nowIso,
            });
          }
          const rec: BotTriggerRunRecord = {
            runId: makeRunId(),
            botId: batch.bot.id,
            source: "event",
            triggerId,
            status: "completed",
            summary:
              `[audit:reconciled] Sent idle reconciliation reminder for ${claimed.length} task(s)`.slice(
                0,
                240,
              ),
            threadId: batch.targetThreadId,
            taskId: claimed[0]!.taskId,
            createdAt: nowIso,
          };
          this.memoryStore.recordTriggerRun(rec, {
            threadId: batch.targetThreadId,
            settlementStatus: "completed",
            settledAt: nowIso,
          });
          runs.push(rec);
        } catch (err) {
          // Fail-closed: keep fingerprint claimed so transient failures do not cause a retry storm.
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[TeamCollab] Task reconciliation send failed (${batch.bot.id}/${batch.targetThreadId}): ${msg}`,
          );
          const rec: BotTriggerRunRecord = {
            runId: makeRunId(),
            botId: batch.bot.id,
            source: "event",
            triggerId,
            status: "failed",
            summary: settleResultText(msg, { surface: "triggerEventSummary" }) ?? "",
            threadId: batch.targetThreadId,
            taskId: claimed[0]!.taskId,
            createdAt: nowIso,
          };
          this.memoryStore.recordTriggerRun(rec, {
            threadId: batch.targetThreadId,
            settlementStatus: "failed",
            settledAt: nowIso,
          });
          runs.push(rec);
        }
      } finally {
        this.inFlightTriggerKeys.delete(lockKey);
      }
    }

    return runs;
  }

  /**
   * Handles a waiting PR activity watch wakeup under BotScheduler guardrails.
   *
   * Retry semantics:
   * - Quiet hours, `pausedByGuardrail`, daily budget, and hourly rate limit are
   *   checked BEFORE `claimWaitingPrWatchWakeup`, so blocked wakeups never swallow
   *   the `pr_watch:<digest>` fingerprint and will retry on a later tick once
   *   guardrails clear.
   * - After claiming, in-process send failures are fail-closed (fingerprint stays
   *   claimed) to match `claimTaskReconcileNudge` and prevent transient retry storms.
   */
  async wakeWaitingPrWatch(
    params: PrActivityWatchWakeupParams,
  ): Promise<PrActivityWatchWakeupOutcome> {
    if (this.disposed) {
      return { status: "blocked_paused", reason: "Scheduler disposed" };
    }
    const latestBot = this.botStore.getBot(params.bot.id);
    if (!latestBot) {
      return { status: "blocked_paused", reason: "Bot not found" };
    }
    const nowDate = new Date(params.nowMs);
    const triggerId = `pr_watch:${params.task.taskId}`;

    if (latestBot.guardrails.pausedByGuardrail) {
      return { status: "blocked_paused", reason: "Bot paused by guardrail" };
    }
    if (isBotWithinQuietHours(latestBot, nowDate)) {
      const rec: BotTriggerRunRecord = {
        runId: makeRunId(),
        botId: latestBot.id,
        source: "event",
        triggerId,
        status: "skipped_quiet_hours",
        summary: `Skipped PR watch wakeup for '${params.task.taskId}' during quiet hours`,
        threadId: params.targetThreadId,
        taskId: params.task.taskId,
        createdAt: params.nowIso,
      };
      this.memoryStore.recordTriggerRun(rec, {
        threadId: params.targetThreadId,
      });
      return { status: "skipped_quiet_hours", reason: rec.summary };
    }

    const blocked = this.checkAutoRunGuardrails(latestBot, "event", triggerId, params.nowMs);
    if (blocked) {
      let status: PrActivityWatchWakeupOutcome["status"] = "blocked_paused";
      if (blocked.status === "blocked_budget") {
        status = "blocked_budget";
      } else if (blocked.status === "blocked_rate_limit") {
        status = "blocked_rate_limit";
      }
      return { status, reason: blocked.summary };
    }

    const lockKey = `pr_watch:${latestBot.id}:${params.targetThreadId}`;
    if (this.inFlightTriggerKeys.has(lockKey)) {
      return { status: "skipped_duplicate", reason: "Wakeup already in flight for thread" };
    }
    this.inFlightTriggerKeys.add(lockKey);
    try {
      const claimed = this.memoryStore.deliveryGate.claimWaitingPrWatchWakeup(
        params.task.taskId,
        params.digest,
        params.nowIso,
      );
      if (!claimed) {
        return {
          status: "skipped_duplicate",
          reason: "Fingerprint already claimed or task left waiting",
        };
      }
      try {
        await this.botRuntime.sendAutomatedMessage(
          latestBot.id,
          params.prompt,
          params.paseo as PaseoApi,
          {
            threadId: params.targetThreadId,
            strictThreadId: true,
            triggerSource: "background",
          },
        );
        this.memoryStore.appendTaskEvent({
          taskId: params.task.taskId,
          eventKind: "updated",
          actorKind: "system",
          actorId: "pr-watch",
          summary: `Woke bot thread for PR activity (${params.activityEvents.join(", ")})`.slice(
            0,
            500,
          ),
          detailJson: JSON.stringify({
            kind: "pr_activity_watch_wakeup",
            fingerprint: params.fingerprint,
            activityEvents: params.activityEvents,
            targetThreadId: params.targetThreadId,
            prs: params.prSummaries.map((pr) => ({
              canonicalKey: pr.canonicalKey,
              canonicalWebUrl: pr.canonicalWebUrl,
              activityEvents: pr.activityEvents,
              failedChecks: pr.failedChecks,
              reviewDecision: pr.reviewDecision,
              commentCount: pr.commentCount,
              reviewCount: pr.reviewCount,
              latestActivityAt: pr.latestActivityAt,
            })),
          }),
          createdAt: params.nowIso,
        });
        const runId = makeRunId();
        const rec: BotTriggerRunRecord = {
          runId,
          botId: latestBot.id,
          source: "event",
          triggerId,
          status: "completed",
          summary:
            `[audit:pr_watch] Woke thread for ${params.activityEvents.join(", ")} on ${params.prSummaries.length} PR(s)`.slice(
              0,
              240,
            ),
          threadId: params.targetThreadId,
          taskId: params.task.taskId,
          createdAt: params.nowIso,
        };
        this.memoryStore.recordTriggerRun(rec, {
          threadId: params.targetThreadId,
          settlementStatus: "completed",
          settledAt: params.nowIso,
        });
        return { status: "woken", runId };
      } catch (err) {
        // Fail-closed: keep fingerprint claimed so transient send failures do not cause a retry storm.
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[TeamCollab] PR activity watch send failed (${latestBot.id}/${params.targetThreadId}): ${msg}`,
        );
        const rec: BotTriggerRunRecord = {
          runId: makeRunId(),
          botId: latestBot.id,
          source: "event",
          triggerId,
          status: "failed",
          summary: settleResultText(msg, { surface: "triggerEventSummary" }) ?? "",
          threadId: params.targetThreadId,
          taskId: params.task.taskId,
          createdAt: params.nowIso,
        };
        this.memoryStore.recordTriggerRun(rec, {
          threadId: params.targetThreadId,
          settlementStatus: "failed",
          settledAt: params.nowIso,
        });
        return { status: "failed", reason: msg };
      }
    } finally {
      this.inFlightTriggerKeys.delete(lockKey);
    }
  }

  private matchesEventSubscription(
    bot: BotDefinition,
    sub: BotEventSubscription,
    event: BotPluginEventInput,
  ): boolean {
    if (!sub.enabled || sub.eventKind !== event.kind) {
      return false;
    }
    if (
      bot.guardrails.allowedProjectKeys.length > 0 &&
      !isProjectAllowedByGuardrails(bot.guardrails, collectEventProjectCandidates(event))
    ) {
      return false;
    }
    return matchesProjectFilter(sub.projectFilter, event);
  }

  async handlePluginEvent(
    event: BotPluginEventInput,
    paseo: PaseoApi | null,
    nowMs: number = Date.now(),
  ): Promise<BotTriggerRunRecord[]> {
    if (this.disposed || event.isBotOrigin) {
      return [];
    }

    if (!paseo) {
      this.pruneExpiredBufferedEvents(nowMs);
      if (this.bufferedEvents.length >= MAX_BUFFERED_EVENTS) {
        const dropped = this.bufferedEvents.shift();
        try {
          this.usageLedger?.recordAuditEvent({
            category: "policy_guard",
            action: "bot.event_buffer.overflow",
            riskLevel: "medium",
            actorSource: "system",
            workspaceId: dropped?.event.workspaceId ?? null,
            summary: `Cold-start bot event buffer overflow (${MAX_BUFFERED_EVENTS}); dropped oldest event '${dropped?.event.kind ?? "unknown"}'`,
          });
        } catch {
          // Ignore audit persistence failure
        }
      }
      this.bufferedEvents.push({ event, enqueuedAtMs: nowMs });
      return [];
    }

    const results: BotTriggerRunRecord[] = [];
    const nowIso = new Date(nowMs).toISOString();
    const bots = this.botStore.listBots();

    for (const bot of bots) {
      if (event.originBotId && event.originBotId === bot.id) {
        continue;
      }
      for (const sub of bot.eventSubscriptions) {
        if (!this.matchesEventSubscription(bot, sub, event)) {
          continue;
        }
        const cooldownKey = resolveEventCooldownEntityKey(event);
        const lockKey = cooldownKey ? `${bot.id}:${sub.id}:${cooldownKey}` : `${bot.id}:${sub.id}`;
        if (this.inFlightTriggerKeys.has(lockKey)) {
          continue;
        }

        const cooldownSec = bot.guardrails.eventCooldownSec;
        if (cooldownSec > 0) {
          const lastIso = this.memoryStore.getLastTriggerRunAtForCooldown(
            bot.id,
            sub.id,
            cooldownKey,
          );
          if (lastIso) {
            const lastMs = Date.parse(lastIso);
            if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownSec * 1000) {
              const skipped: BotTriggerRunRecord = {
                runId: makeRunId(),
                botId: bot.id,
                source: "event",
                triggerId: sub.id,
                status: "skipped_cooldown",
                summary: `Skipped ${event.kind} due to ${cooldownSec}s cooldown`,
                createdAt: nowIso,
              };
              this.memoryStore.recordTriggerRun(skipped, { cooldownKey });
              results.push(skipped);
              continue;
            }
          }
        }

        const blocked = this.checkAutoRunGuardrails(
          this.botStore.getBot(bot.id) ?? bot,
          "event",
          sub.id,
          nowMs,
        );
        if (blocked) {
          results.push(blocked);
          continue;
        }

        this.inFlightTriggerKeys.add(lockKey);
        const runId = makeRunId();
        const currentBot = this.botStore.getBot(bot.id) ?? bot;
        const useDedicated = (sub.threadMode ?? "dedicated") === "dedicated";
        let resolvedThreadId: string | null = null;
        let resolvedThreadTitle: string | null = null;
        let resolvedAgentId: string | null = null;
        let resolvedDelivery: "dedicated" | "primary" = useDedicated ? "dedicated" : "primary";
        let persistedQueuedRow = false;
        let dedicatedResolveFailed = false;
        try {
          const rendered = interpolateEventTemplate(sub.promptTemplate, event);
          const messageText = `[Event: ${event.kind}] ${rendered}`;
          let target: {
            thread: { threadId: string; title?: string; agentId: string };
            delivery: "dedicated" | "primary";
          };
          try {
            target = await this.botRuntime.resolveEventTargetThread(currentBot, sub, paseo, {
              triggerSource: "background",
              nowMs,
            });
          } catch (resolveErr) {
            if (useDedicated) {
              dedicatedResolveFailed = true;
            }
            throw resolveErr;
          }
          resolvedThreadId = target.thread.threadId;
          resolvedThreadTitle = target.thread.title ?? null;
          resolvedAgentId = target.thread.agentId;
          resolvedDelivery = target.delivery;
          const rec: BotTriggerRunRecord = {
            runId,
            botId: bot.id,
            source: "event",
            triggerId: sub.id,
            status: "queued",
            summary:
              settleResultText(`Queued on ${event.kind}: ${event.summary}`, {
                surface: "triggerEventSummary",
              }) ?? `Queued on ${event.kind}`,
            delivery: resolvedDelivery,
            threadId: resolvedThreadId,
            createdAt: nowIso,
          };
          this.memoryStore.recordTriggerRun(rec, {
            threadId: resolvedThreadId,
            threadTitle: resolvedThreadTitle,
            agentId: resolvedAgentId,
            delivery: resolvedDelivery,
            settlementStatus: "queued",
            settledAt: null,
            cooldownKey,
          });
          this.botRuntime.registerActiveRunTarget(resolvedThreadId, resolvedAgentId);
          persistedQueuedRow = true;
          const sent = await this.botRuntime.sendAutomatedMessage(bot.id, messageText, paseo, {
            threadId: resolvedThreadId,
            strictThreadId: true,
            alreadyPersisted: true,
            triggerSource: "background",
          });
          if (sent.agentId !== resolvedAgentId || sent.threadId !== resolvedThreadId) {
            const prevThreadId = resolvedThreadId;
            const prevAgentId = resolvedAgentId;
            this.memoryStore.patchTriggerRunDispatch(runId, {
              threadId: sent.threadId,
              agentId: sent.agentId,
              delivery: resolvedDelivery,
            });
            this.botRuntime.registerActiveRunTarget(sent.threadId, sent.agentId);
            this.botRuntime.refreshActiveRunTarget(
              prevThreadId !== sent.threadId ? prevThreadId : null,
              prevAgentId !== sent.agentId ? prevAgentId : null,
              nowMs,
            );
            resolvedThreadId = sent.threadId;
            resolvedAgentId = sent.agentId;
            rec.threadId = sent.threadId;
          }
          results.push(rec);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const failedSummary = settleResultText(errMsg, { surface: "triggerEventSummary" }) ?? "";
          const failedRec: BotTriggerRunRecord = {
            runId,
            botId: bot.id,
            source: "event",
            triggerId: sub.id,
            status: "failed",
            summary: failedSummary,
            delivery: resolvedDelivery,
            ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
            createdAt: nowIso,
          };
          if (persistedQueuedRow) {
            this.memoryStore.markTriggerRunDispatchFailed(runId, {
              summary: failedSummary,
              settledAt: nowIso,
              threadId: resolvedThreadId,
              threadTitle: resolvedThreadTitle,
              agentId: resolvedAgentId,
              delivery: resolvedDelivery,
            });
            this.botRuntime.refreshActiveRunTarget(resolvedThreadId, resolvedAgentId, nowMs);
          } else {
            this.memoryStore.recordTriggerRun(failedRec, {
              threadId: null,
              threadTitle: null,
              agentId: null,
              delivery: resolvedDelivery,
              settlementStatus: "failed",
              settledAt: nowIso,
              cooldownKey,
            });
          }
          if (dedicatedResolveFailed) {
            await this.notifyDedicatedThreadFailure({
              bot: currentBot,
              title: `事件订阅「${sub.id}」专属线程创建失败`,
              body: `事件 ${sub.eventKind} 专属线程创建失败（${formatScheduleFallbackReason(err)}），本次执行已中止，未回落至主线程。`,
              contextLabel: `event subscription '${sub.id}' (${sub.eventKind})`,
            });
          } else {
            await this.notifyDedicatedThreadFailure({
              bot: currentBot,
              title: `事件订阅「${sub.id}」投递失败`,
              body: useDedicated
                ? `事件 ${sub.eventKind} 投递失败（${formatScheduleFallbackReason(err)}），未回落至主线程。`
                : `事件 ${sub.eventKind} 投递失败（${formatScheduleFallbackReason(err)}）。`,
              ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
              contextLabel: `event subscription '${sub.id}' (${sub.eventKind})`,
            });
          }
          results.push(failedRec);
        } finally {
          this.inFlightTriggerKeys.delete(lockKey);
        }
      }
    }

    return results;
  }

  async triggerManualRun(
    input: TeamCollabBotsTriggerRunInput,
    paseo: PaseoApi | null,
    nowMs: number = Date.now(),
    options?: {
      source?: "manual" | "schedule";
      cooldownKey?: string | null;
    },
  ): Promise<{ ok: boolean; run: BotTriggerRunRecord }> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    if (!canMemberEditBot(bot, input.actorMemberId)) {
      throw new Error(`Permission denied: member cannot trigger run on bot '${bot.id}'`);
    }

    const runSource: "manual" | "schedule" = options?.source ?? "manual";
    const runCooldownKey = options?.cooldownKey?.trim() || null;

    const rawSchedule = input.scheduleId
      ? (bot.schedules.find((s) => s.id === input.scheduleId) ?? null)
      : null;
    const schedule = rawSchedule ? this.resolveUpToDateSchedule(bot, rawSchedule) : null;
    const rawPrompt = input.prompt?.trim() || schedule?.prompt?.trim() || "";
    if (!rawPrompt) {
      throw new Error("A non-empty prompt or valid scheduleId is required");
    }

    const adHocDedicated = !schedule && input.threadMode === "dedicated";
    let triggerId = "manual";
    if (schedule) {
      triggerId = schedule.id;
    } else if (adHocDedicated) {
      triggerId = input.dedicatedTriggerId?.trim() || "manual";
    }
    let effectiveTitle: string | null = null;
    if (schedule) {
      effectiveTitle = schedule.name;
    } else if (adHocDedicated) {
      effectiveTitle =
        input.dedicatedTitle?.trim() ||
        (triggerId === BOT_PERIODIC_LEARNING_SCHEDULE_ID ? "Periodic Learning Digest" : triggerId);
    }
    const nowIso = new Date(nowMs).toISOString();
    const guardrail = this.getGuardrailStatus(bot, nowMs);

    if (guardrail.pausedByGuardrail) {
      const rec: BotTriggerRunRecord = {
        runId: makeRunId(),
        botId: bot.id,
        source: runSource,
        triggerId,
        status: "blocked_paused",
        summary: guardrail.pauseReason ?? "Paused by guardrail",
        createdAt: nowIso,
      };
      this.memoryStore.recordTriggerRun(
        rec,
        runCooldownKey ? { cooldownKey: runCooldownKey } : undefined,
      );
      return { ok: false, run: rec };
    }

    if (guardrail.dailyBudgetUsd > 0 && guardrail.dailySpentUsd >= guardrail.dailyBudgetUsd) {
      const reason = `Daily budget exceeded ($${guardrail.dailySpentUsd.toFixed(2)} >= $${guardrail.dailyBudgetUsd.toFixed(2)})`;
      this.pauseBotByGuardrail(bot, reason, nowIso);
      const rec: BotTriggerRunRecord = {
        runId: makeRunId(),
        botId: bot.id,
        source: runSource,
        triggerId,
        status: "blocked_budget",
        summary: reason,
        createdAt: nowIso,
      };
      this.memoryStore.recordTriggerRun(
        rec,
        runCooldownKey ? { cooldownKey: runCooldownKey } : undefined,
      );
      return { ok: false, run: rec };
    }

    if (!paseo?.agents?.ref) {
      throw new Error("Paseo agents API is unavailable on this host");
    }
    const baseText = effectiveTitle
      ? `[Manual Run · ${effectiveTitle}] ${rawPrompt}`
      : `[Manual Run] ${rawPrompt}`;
    const runId = makeRunId();
    const expectsDedicated = schedule
      ? (input.threadMode ?? schedule.threadMode ?? "dedicated") === "dedicated"
      : input.threadMode === "dedicated";
    let target: Awaited<ReturnType<BotRuntime["resolveManualRunTargetThread"]>>;
    try {
      target = await this.botRuntime.resolveManualRunTargetThread(
        bot,
        schedule,
        input.actorMemberId,
        paseo,
        {
          ...(input.threadMode ? { threadMode: input.threadMode } : {}),
          ...(input.threadRotation ? { threadRotation: input.threadRotation } : {}),
          ...(input.dedicatedTriggerId ? { dedicatedTriggerId: input.dedicatedTriggerId } : {}),
          ...(input.dedicatedTitle ? { dedicatedTitle: input.dedicatedTitle } : {}),
          nowMs,
        },
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const failedSummary = formatSettledTriggerRunSummary(
        effectiveTitle ?? "manual",
        "failed",
        errMsg,
        runSource,
      );
      const failedRec: BotTriggerRunRecord = {
        runId,
        botId: bot.id,
        source: runSource,
        triggerId,
        status: "failed",
        summary: failedSummary,
        delivery: expectsDedicated ? "dedicated" : "primary",
        createdAt: nowIso,
      };
      this.memoryStore.recordTriggerRun(failedRec, {
        threadId: null,
        threadTitle: null,
        agentId: null,
        delivery: expectsDedicated ? "dedicated" : "primary",
        fallbackReason: null,
        settlementStatus: "failed",
        settledAt: nowIso,
        ...(runCooldownKey ? { cooldownKey: runCooldownKey } : {}),
      });
      if (expectsDedicated) {
        await this.notifyDedicatedThreadFailure({
          bot,
          title: `手动触发「${effectiveTitle ?? triggerId}」专属线程创建失败`,
          body: `专属线程创建失败（${formatScheduleFallbackReason(err)}），本次执行已中止，未回落至主线程。`,
          contextLabel: `manual run dedicated thread '${effectiveTitle ?? triggerId}' (${triggerId})`,
        });
      }
      throw err;
    }
    let runSummary = `Manually ran prompt (${rawPrompt.slice(0, 80)})`;
    if (schedule) {
      runSummary =
        runSource === "schedule"
          ? `Reran schedule '${schedule.name}'`
          : `Manually ran schedule '${schedule.name}'`;
    }
    const rec: BotTriggerRunRecord = {
      runId,
      botId: bot.id,
      source: runSource,
      triggerId,
      status: "queued",
      summary: runSummary,
      delivery: target.delivery,
      threadId: target.thread.threadId,
      createdAt: nowIso,
    };
    this.memoryStore.recordTriggerRun(rec, {
      threadId: target.thread.threadId,
      threadTitle: target.thread.title ?? null,
      agentId: target.thread.agentId,
      delivery: target.delivery,
      fallbackReason: null,
      settlementStatus: "queued",
      settledAt: null,
      ...(runCooldownKey ? { cooldownKey: runCooldownKey } : {}),
    });
    this.botRuntime.registerActiveRunTarget(target.thread.threadId, target.thread.agentId);
    try {
      const sent = await this.botRuntime.sendMessage(
        {
          botId: bot.id,
          threadId: target.thread.threadId,
          actorMemberId: input.actorMemberId,
          text: baseText,
          strictThreadId: target.delivery === "dedicated",
        },
        paseo,
      );
      if (sent.agentId !== target.thread.agentId || sent.threadId !== target.thread.threadId) {
        this.memoryStore.patchTriggerRunDispatch(runId, {
          threadId: sent.threadId,
          agentId: sent.agentId,
        });
        this.botRuntime.registerActiveRunTarget(sent.threadId, sent.agentId);
        rec.threadId = sent.threadId;
      }
      return { ok: true, run: rec };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.memoryStore.markTriggerRunDispatchFailed(runId, {
        summary: formatSettledTriggerRunSummary(
          schedule?.name ?? "manual",
          "failed",
          errMsg,
          runSource,
        ),
        settledAt: nowIso,
        threadId: target.thread.threadId,
        threadTitle: target.thread.title ?? null,
        agentId: target.thread.agentId,
        delivery: target.delivery,
        fallbackReason: null,
      });
      this.botRuntime.refreshActiveRunTarget(target.thread.threadId, target.thread.agentId, nowMs);
      throw err;
    }
  }

  private recordSchedulePermissionDeniedAudit(params: {
    action: "bot.schedule_toggle" | "bot.schedule_rerun";
    actorMemberId: string;
    botId: string;
    targetLabel: string;
    nowMs: number;
  }): void {
    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: new Date(params.nowMs).toISOString(),
        category: "policy_change",
        action: params.action,
        riskLevel: "medium",
        actorSource: "plugin_rpc",
        actorId: params.actorMemberId,
        workspaceId: `bot:${params.botId}`,
        summary: `PERMISSION_DENIED: member @${params.actorMemberId} attempted ${params.action} on '${params.targetLabel}' (bot '${params.botId}')`,
      });
    } catch {
      // Ignore audit persistence failure
    }
  }

  /**
   * Single-field synchronous toggle for a bot schedule's `enabled` flag.
   * Uses `BotStore.patchBot` with strict `expectedUpdatedAt` optimistic locking and
   * never interrupts already running instances.
   */
  toggleSchedule(
    input: TeamCollabBotsScheduleToggleInput,
    nowMs: number = Date.now(),
  ): TeamCollabBotsScheduleToggleOutput {
    const existing = this.botStore.getBot(input.botId);
    if (!existing) {
      throw new CommandCenterError("NOT_FOUND", `Bot '${input.botId}' not found`);
    }
    if (!canMemberEditBot(existing, input.actorMemberId)) {
      this.recordSchedulePermissionDeniedAudit({
        action: "bot.schedule_toggle",
        actorMemberId: input.actorMemberId,
        botId: existing.id,
        targetLabel: input.scheduleId,
        nowMs,
      });
      throw new CommandCenterError(
        "PERMISSION_DENIED",
        `Member cannot toggle schedules on bot '${existing.id}'`,
      );
    }

    let previousEnabled = false;
    let scheduleName = input.scheduleId;
    const updated = this.botStore.patchBot(input.botId, (current) => {
      if (!canMemberEditBot(current, input.actorMemberId)) {
        this.recordSchedulePermissionDeniedAudit({
          action: "bot.schedule_toggle",
          actorMemberId: input.actorMemberId,
          botId: current.id,
          targetLabel: input.scheduleId,
          nowMs,
        });
        throw new CommandCenterError(
          "PERMISSION_DENIED",
          `Member cannot toggle schedules on bot '${current.id}'`,
        );
      }
      if (current.updatedAt !== input.expectedUpdatedAt) {
        throw new CommandCenterError(
          "CONFLICT_STALE_VERSION",
          `Bot '${current.id}' was modified concurrently (expected ${input.expectedUpdatedAt}, actual ${current.updatedAt})`,
        );
      }
      const targetIdx = current.schedules.findIndex((s) => s.id === input.scheduleId);
      if (targetIdx === -1) {
        throw new CommandCenterError(
          "NOT_FOUND",
          `Schedule '${input.scheduleId}' not found on bot '${current.id}'`,
        );
      }
      const target = current.schedules[targetIdx]!;
      previousEnabled = target.enabled;
      scheduleName = target.name;
      const nextSchedules = current.schedules.map((sch, idx) =>
        idx === targetIdx ? { ...sch, enabled: input.enabled } : sch,
      );
      const currentMs = Date.parse(current.updatedAt);
      const nextUpdatedAtMs = Number.isFinite(currentMs) ? Math.max(nowMs, currentMs + 1) : nowMs;
      return {
        ...current,
        schedules: nextSchedules,
        updatedAt: new Date(nextUpdatedAtMs).toISOString(),
      };
    });

    if (!updated) {
      throw new CommandCenterError("NOT_FOUND", `Bot '${input.botId}' not found`);
    }

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: updated.updatedAt,
        category: "policy_change",
        action: "bot.schedule_toggle",
        riskLevel: "info",
        actorSource: "plugin_rpc",
        actorId: input.actorMemberId,
        workspaceId: `bot:${updated.id}`,
        summary: `Member @${input.actorMemberId} ${input.enabled ? "enabled" : "paused"} schedule '${scheduleName}' (${input.scheduleId}) on bot '${updated.id}' (prev=${previousEnabled}, next=${input.enabled}; in_flight_not_interrupted)`,
      });
    } catch {
      // Ignore audit persistence failure
    }

    return {
      ok: true,
      botId: updated.id,
      scheduleId: input.scheduleId,
      enabled: input.enabled,
      updatedAt: updated.updatedAt,
      note: "in_flight_not_interrupted",
    };
  }

  /**
   * Re-runs a failed schedule trigger run only, enforcing fail-closed auth before
   * idempotency cache lookup, 30s cooldown via `bot_trigger_runs.cooldown_key`,
   * and an in-flight guard against concurrent different-key requests.
   */
  async rerunFailedSchedule(
    input: TeamCollabBotsScheduleRerunInput,
    paseo: PaseoApi | null,
    nowMs: number = Date.now(),
  ): Promise<TeamCollabBotsScheduleRerunOutput> {
    const bot = this.botStore.getBot(input.botId);
    if (!bot) {
      throw new CommandCenterError("NOT_FOUND", `Bot '${input.botId}' not found`);
    }
    // Check edit permission before consulting idempotency cache so unauthorized callers
    // cannot replay or probe another member's cached rerun result.
    if (!canMemberEditBot(bot, input.actorMemberId)) {
      this.recordSchedulePermissionDeniedAudit({
        action: "bot.schedule_rerun",
        actorMemberId: input.actorMemberId,
        botId: bot.id,
        targetLabel: input.triggerRunId,
        nowMs,
      });
      throw new CommandCenterError(
        "PERMISSION_DENIED",
        `Member cannot rerun schedules on bot '${bot.id}'`,
      );
    }

    return this.rerunIdempotencyCache.run<TeamCollabBotsScheduleRerunOutput>({
      actorMemberId: input.actorMemberId,
      rpcName: "team_collab.bots.schedule.rerun",
      idempotencyKey: input.idempotencyKey,
      payload: {
        botId: input.botId,
        triggerRunId: input.triggerRunId,
      },
      execute: async () => {
        const currentBot = this.botStore.getBot(input.botId);
        if (!currentBot) {
          throw new CommandCenterError("NOT_FOUND", `Bot '${input.botId}' not found`);
        }
        if (!canMemberEditBot(currentBot, input.actorMemberId)) {
          this.recordSchedulePermissionDeniedAudit({
            action: "bot.schedule_rerun",
            actorMemberId: input.actorMemberId,
            botId: currentBot.id,
            targetLabel: input.triggerRunId,
            nowMs,
          });
          throw new CommandCenterError(
            "PERMISSION_DENIED",
            `Member cannot rerun schedules on bot '${currentBot.id}'`,
          );
        }

        const triggerRun = this.memoryStore.getTriggerRunTracking(input.triggerRunId);
        if (!triggerRun || triggerRun.botId !== currentBot.id) {
          throw new CommandCenterError(
            "NOT_FOUND",
            `Trigger run '${input.triggerRunId}' not found on bot '${currentBot.id}'`,
          );
        }

        const triggerId = triggerRun.triggerId?.trim() || "";
        const schedule =
          triggerRun.source === "schedule" && triggerId
            ? (currentBot.schedules.find((s) => s.id === triggerId) ?? null)
            : null;
        if (!schedule) {
          throw new ScheduleActionError(
            "NON_SCHEDULE_TRIGGER",
            `Trigger run '${input.triggerRunId}' is not a valid schedule trigger on bot '${currentBot.id}'`,
          );
        }

        if (!isTriggerRunFailureStatus(triggerRun.status)) {
          throw new ScheduleActionError(
            "TRIGGER_NOT_FAILED",
            `Trigger run '${input.triggerRunId}' has non-failure status '${triggerRun.status}'`,
          );
        }

        const cooldownKey = makeScheduleRerunCooldownKey(schedule.id);
        const lockKey = `${currentBot.id}\0${schedule.id}`;
        if (this.inFlightScheduleReruns.has(lockKey)) {
          const pendingUntil = new Date(nowMs + SCHEDULE_RERUN_COOLDOWN_MS).toISOString();
          throw new ScheduleActionError(
            "SCHEDULE_RERUN_COOLDOWN",
            `Schedule '${schedule.id}' rerun already in flight; retry after ${pendingUntil}`,
            pendingUntil,
          );
        }

        const lastAttemptIso = this.memoryStore.getLatestTriggerRunCreatedAtForCooldown(
          currentBot.id,
          schedule.id,
          cooldownKey,
        );
        if (lastAttemptIso) {
          const lastAttemptMs = Date.parse(lastAttemptIso);
          if (
            Number.isFinite(lastAttemptMs) &&
            nowMs - lastAttemptMs < SCHEDULE_RERUN_COOLDOWN_MS
          ) {
            const cooldownUntil = new Date(
              lastAttemptMs + SCHEDULE_RERUN_COOLDOWN_MS,
            ).toISOString();
            const remainingSec = Math.max(
              1,
              Math.ceil((lastAttemptMs + SCHEDULE_RERUN_COOLDOWN_MS - nowMs) / 1000),
            );
            throw new ScheduleActionError(
              "SCHEDULE_RERUN_COOLDOWN",
              `Schedule '${schedule.id}' is cooling down (${remainingSec}s remaining until ${cooldownUntil})`,
              cooldownUntil,
            );
          }
        }

        this.inFlightScheduleReruns.add(lockKey);
        const nowIso = new Date(nowMs).toISOString();
        const cooldownUntil = new Date(nowMs + SCHEDULE_RERUN_COOLDOWN_MS).toISOString();
        try {
          const res = await this.triggerManualRun(
            {
              botId: currentBot.id,
              actorMemberId: input.actorMemberId,
              scheduleId: schedule.id,
            },
            paseo,
            nowMs,
            {
              source: "schedule",
              cooldownKey,
            },
          );

          try {
            this.usageLedger?.recordAuditEvent({
              timestamp: nowIso,
              category: "policy_change",
              action: "bot.schedule_rerun",
              riskLevel: "medium",
              actorSource: "plugin_rpc",
              actorId: input.actorMemberId,
              workspaceId: `bot:${currentBot.id}`,
              summary: `Member @${input.actorMemberId} reran failed schedule '${schedule.name}' (${schedule.id}) from run '${input.triggerRunId}' -> '${res.run.runId}' (status=${res.run.status})`,
            });
          } catch {
            // Ignore audit persistence failure
          }

          return {
            ok: res.ok,
            botId: currentBot.id,
            scheduleId: schedule.id,
            sourceTriggerRunId: input.triggerRunId,
            run: res.run,
            cooldownUntil,
            replayed: false,
          };
        } catch (err) {
          try {
            const errMsg = err instanceof Error ? err.message : String(err);
            this.usageLedger?.recordAuditEvent({
              timestamp: nowIso,
              category: "policy_change",
              action: "bot.schedule_rerun",
              riskLevel: "medium",
              actorSource: "plugin_rpc",
              actorId: input.actorMemberId,
              workspaceId: `bot:${currentBot.id}`,
              summary: `Member @${input.actorMemberId} failed to rerun schedule '${schedule.name}' (${schedule.id}) from run '${input.triggerRunId}': ${errMsg}`,
            });
          } catch {
            // Ignore audit persistence failure
          }
          throw err;
        } finally {
          this.inFlightScheduleReruns.delete(lockKey);
        }
      },
    });
  }

  async resetGuardrailPause(
    botId: string,
    actorMemberId: string,
    paseo: PaseoApi | null,
  ): Promise<{ ok: boolean; summary: BotRuntimeSummary; guardrailStatus: BotGuardrailStatus }> {
    const existing = this.botStore.getBot(botId);
    if (!existing) {
      throw new Error(`Bot '${botId}' not found`);
    }
    if (!canMemberEditBot(existing, actorMemberId)) {
      throw new Error(`Permission denied: member cannot reset guardrails on bot '${botId}'`);
    }

    const nowIso = new Date().toISOString();
    const updated: BotDefinition = {
      ...existing,
      guardrails: {
        ...existing.guardrails,
        pausedByGuardrail: false,
      },
      updatedAt: nowIso,
    };
    this.botStore.upsertBot(updated);

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: nowIso,
        category: "policy_change",
        action: "bot.guardrail_reset",
        riskLevel: "medium",
        actorSource: "plugin_rpc",
        actorId: actorMemberId,
        workspaceId: `bot:${updated.id}`,
        summary: `Member @${actorMemberId} resumed bot '${updated.id}' after guardrail pause`,
      });
    } catch {
      // Ignore audit persistence failure
    }

    const botRes = await this.botRuntime.getBot(updated.id, actorMemberId, paseo);
    if (!botRes.summary) {
      throw new Error(`Failed to reload bot '${updated.id}' after guardrail reset`);
    }
    return {
      ok: true,
      summary: botRes.summary,
      guardrailStatus: this.getGuardrailStatus(updated),
    };
  }

  start(getPaseo: () => PaseoApi | null, intervalMs = 60_000): void {
    if (this.disposed || this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick(getPaseo()).catch((err) => {
        console.warn("[TeamCollab] BotScheduler tick failed:", err);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.lastCronMinuteByTrigger.clear();
    this.inFlightTriggerKeys.clear();
    this.inFlightScheduleReruns.clear();
    this.bufferedEvents.length = 0;
  }
}
