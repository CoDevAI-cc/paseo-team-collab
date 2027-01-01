import crypto from "node:crypto";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import {
  isBotTaskIconKey,
  isBotTaskTerminalStatus,
  TEAM_COLLAB_OWNER_META_KEY,
  type BotDefinition,
  type BotTaskIconKey,
  type BotTaskRecord,
  type CommandCenterErrorCode,
  type TeamCollabBotsDirectDelegateInput,
  type TeamCollabBotsDirectDelegateOutput,
  type TeamCollabBotsTaskActionInput,
  type TeamCollabBotsTaskActionOutput,
  type TeamCollabBotsThreadReplyAndDispatchInput,
  type TeamCollabBotsThreadReplyAndDispatchOutput,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import { OptimisticLockConflictError, type BotMemoryStore } from "./bot-memory.js";
import type { BotStore } from "./bot-store.js";
import { canMemberViewBotRecord, canMemberWriteBot } from "./bot-task-auth.js";
import type { BotTaskService } from "./bot-task-service.js";

type PaseoApi = PluginHookContext["paseo"];

export const COMMAND_CENTER_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
export const COMMAND_CENTER_IDEMPOTENCY_MAX_ENTRIES = 1000;

export class CommandCenterError extends Error {
  readonly code: CommandCenterErrorCode;

  constructor(code: CommandCenterErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CommandCenterError";
    this.code = code;
  }
}

export interface CommandCenterWorkspaceSummary {
  id: string;
  ownerKind?: string | null;
  ownerId?: string | null;
}

export type CommandCenterDispatchSender = (params: {
  botId: string;
  threadId?: string | null;
  actorMemberId: string;
  message: string;
  fallbackThreadTitle?: string;
  paseo?: PaseoApi | null;
}) => Promise<{ ok: boolean; threadId: string; agentId: string }>;

export interface CommandCenterWritesServiceOptions {
  botStore: BotStore;
  memoryStore: BotMemoryStore;
  taskService: BotTaskService;
  getHostId: () => string;
  getRosterMembers: () => readonly TeamMemberProfile[];
  listWorkspaces?: (paseo?: PaseoApi | null) => Promise<readonly CommandCenterWorkspaceSummary[]>;
  dispatchSender?: CommandCenterDispatchSender;
  onGraphMutated?: (params: {
    botIds: string[];
    taskId?: string | null;
    eventKind?: "created" | "status_changed" | "reassigned" | "dispatched_to_bot" | "sync";
  }) => void;
  idempotencyCache?: BoundedIdempotencyCache;
  nowMs?: () => number;
}

function normalizeActorId(raw: string | null | undefined): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry);
    }
  }
  return sorted;
}

function computePayloadFingerprint(payload: unknown): string {
  const serialized = JSON.stringify(canonicalizeValue(payload)) ?? "";
  return crypto.createHash("sha256").update(serialized).digest("hex");
}

function extractWorkspaceOwnerFromRaw(raw: unknown): {
  ownerKind: string | null;
  ownerId: string | null;
} {
  if (!raw || typeof raw !== "object") {
    return { ownerKind: null, ownerId: null };
  }
  const obj = raw as {
    ownerKind?: string | null;
    ownerId?: string | null;
    metadata?: Record<string, unknown> | null;
  };
  if (typeof obj.ownerKind === "string" || typeof obj.ownerId === "string") {
    return {
      ownerKind: typeof obj.ownerKind === "string" ? obj.ownerKind : null,
      ownerId: typeof obj.ownerId === "string" ? obj.ownerId : null,
    };
  }
  const metaOwner = obj.metadata?.[TEAM_COLLAB_OWNER_META_KEY];
  if (metaOwner && typeof metaOwner === "object") {
    const owner = metaOwner as { kind?: unknown; id?: unknown };
    return {
      ownerKind: typeof owner.kind === "string" ? owner.kind : null,
      ownerId: typeof owner.id === "string" ? owner.id : null,
    };
  }
  return { ownerKind: null, ownerId: null };
}

interface IdempotencyCacheEntry {
  fingerprint: string;
  value: unknown;
  expiresAtMs: number;
}

interface IdempotencyInFlightEntry {
  fingerprint: string;
  promise: Promise<unknown>;
}

/**
 * Bounded in-memory LRU/TTL idempotency cache with in-flight deduplication.
 * Keys are strictly scoped by normalized `actorMemberId + "\0" + rpcName + "\0" + idempotencyKey`
 * so different members can never share or probe cached responses.
 */
export class BoundedIdempotencyCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, IdempotencyCacheEntry>();
  private readonly inFlight = new Map<string, IdempotencyInFlightEntry>();

  constructor(options?: { ttlMs?: number; maxEntries?: number; nowMs?: () => number }) {
    this.ttlMs = Math.max(1, Math.floor(options?.ttlMs ?? COMMAND_CENTER_IDEMPOTENCY_TTL_MS));
    this.maxEntries = Math.max(
      1,
      Math.floor(options?.maxEntries ?? COMMAND_CENTER_IDEMPOTENCY_MAX_ENTRIES),
    );
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  private buildKey(actorMemberId: string, rpcName: string, idempotencyKey: string): string {
    return `${normalizeActorId(actorMemberId)}\0${rpcName}\0${idempotencyKey.trim()}`;
  }

  private pruneExpired(now: number): void {
    for (const [k, entry] of this.entries.entries()) {
      if (entry.expiresAtMs <= now) {
        this.entries.delete(k);
      }
    }
  }

  async run<T extends { replayed?: boolean }>(params: {
    actorMemberId: string;
    rpcName: string;
    idempotencyKey: string | undefined;
    payload: unknown;
    shouldCache?: (result: T) => boolean;
    execute: () => Promise<T>;
  }): Promise<T> {
    const cleanKey = params.idempotencyKey?.trim();
    if (!cleanKey) {
      return params.execute();
    }
    const cacheKey = this.buildKey(params.actorMemberId, params.rpcName, cleanKey);
    const fingerprint = computePayloadFingerprint(params.payload);
    const now = this.nowMs();

    const cached = this.entries.get(cacheKey);
    if (cached) {
      if (cached.expiresAtMs <= now) {
        this.entries.delete(cacheKey);
      } else {
        if (cached.fingerprint !== fingerprint) {
          throw new CommandCenterError(
            "CONFLICT_IDEMPOTENCY_MISMATCH",
            `Idempotency key '${cleanKey}' was already used with a different payload.`,
          );
        }
        // Promote to most-recently-used position.
        this.entries.delete(cacheKey);
        this.entries.set(cacheKey, cached);
        return { ...(cached.value as T), replayed: true };
      }
    }

    const active = this.inFlight.get(cacheKey);
    if (active) {
      if (active.fingerprint !== fingerprint) {
        throw new CommandCenterError(
          "CONFLICT_IDEMPOTENCY_MISMATCH",
          `Idempotency key '${cleanKey}' is currently in flight with a different payload.`,
        );
      }
      const value = (await active.promise) as T;
      return { ...value, replayed: true };
    }

    const workPromise = params.execute();
    this.inFlight.set(cacheKey, { fingerprint, promise: workPromise });
    try {
      const result = await workPromise;
      if (!params.shouldCache || params.shouldCache(result)) {
        const doneAt = this.nowMs();
        this.pruneExpired(doneAt);
        while (this.entries.size >= this.maxEntries) {
          const oldestKey = this.entries.keys().next().value;
          if (oldestKey === undefined) break;
          this.entries.delete(oldestKey);
        }
        this.entries.set(cacheKey, {
          fingerprint,
          value: result,
          expiresAtMs: doneAt + this.ttlMs,
        });
      }
      return result;
    } finally {
      if (this.inFlight.get(cacheKey)?.promise === workPromise) {
        this.inFlight.delete(cacheKey);
      }
    }
  }
}

export class CommandCenterWritesService {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly taskService: BotTaskService;
  private readonly getHostId: () => string;
  private readonly getRosterMembers: () => readonly TeamMemberProfile[];
  private readonly listWorkspacesFn?: (
    paseo?: PaseoApi | null,
  ) => Promise<readonly CommandCenterWorkspaceSummary[]>;
  private readonly dispatchSender?: CommandCenterDispatchSender;
  private readonly onGraphMutated?: CommandCenterWritesServiceOptions["onGraphMutated"];
  readonly idempotencyCache: BoundedIdempotencyCache;
  private readonly nowMs: () => number;

  constructor(options: CommandCenterWritesServiceOptions) {
    this.botStore = options.botStore;
    this.memoryStore = options.memoryStore;
    this.taskService = options.taskService;
    this.getHostId = options.getHostId;
    this.getRosterMembers = options.getRosterMembers;
    this.listWorkspacesFn = options.listWorkspaces;
    this.dispatchSender = options.dispatchSender;
    this.onGraphMutated = options.onGraphMutated;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.idempotencyCache =
      options.idempotencyCache ?? new BoundedIdempotencyCache({ nowMs: this.nowMs });
  }

  private assertActor(rawActorMemberId: string | null | undefined): string {
    const clean = typeof rawActorMemberId === "string" ? rawActorMemberId.trim() : "";
    if (!clean) {
      throw new CommandCenterError("PERMISSION_DENIED", "actorMemberId is required.");
    }
    return clean;
  }

  private assertWritableTargetBot(targetBotId: string, actor: string): BotDefinition {
    const roster = this.getRosterMembers();
    const bot = this.botStore.getBot(targetBotId);
    if (!bot) {
      throw new CommandCenterError("INVALID_TARGET_BOT", `Target bot '${targetBotId}' not found.`);
    }
    if (!canMemberViewBotRecord(bot, actor, roster) || !canMemberWriteBot(bot, actor, roster)) {
      throw new CommandCenterError(
        "PERMISSION_DENIED",
        `Cannot dispatch or assign work to bot '${targetBotId}'.`,
      );
    }
    if (bot.hidden || bot.guardrails?.pausedByGuardrail === true) {
      throw new CommandCenterError(
        "INVALID_TARGET_BOT",
        `Target bot '${targetBotId}' is hidden or paused by guardrail.`,
      );
    }
    return bot;
  }

  private validateIconKey(raw: string | null | undefined): BotTaskIconKey | null {
    if (raw === undefined || raw === null) return null;
    if (!isBotTaskIconKey(raw)) {
      throw new CommandCenterError("INVALID_ICON_KEY", `Invalid iconKey '${String(raw)}'.`);
    }
    return raw;
  }

  private async assertWorkspaceVisible(
    workspaceId: string | null | undefined,
    actor: string,
    paseo?: PaseoApi | null,
  ): Promise<string | null> {
    const clean = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (!clean) return null;
    const deny = () =>
      new CommandCenterError("PERMISSION_DENIED", `Workspace '${clean}' is not accessible.`);
    if (!this.listWorkspacesFn) {
      throw deny();
    }
    const list = await this.listWorkspacesFn(paseo);
    const ws = list.find((item) => item.id === clean);
    if (!ws) {
      throw deny();
    }
    const { ownerKind, ownerId } = extractWorkspaceOwnerFromRaw(ws);
    const roster = this.getRosterMembers();
    if (ownerKind === "bot" && ownerId) {
      const ownerBot = this.botStore.getBot(ownerId);
      if (!canMemberWriteBot(ownerBot, actor, roster)) {
        throw deny();
      }
    } else if (ownerKind === "member" && ownerId) {
      if (normalizeActorId(ownerId) !== normalizeActorId(actor)) {
        throw deny();
      }
    }
    return clean;
  }

  private notifyMutated(params: {
    botIds: string[];
    taskId?: string | null;
    eventKind?: "created" | "status_changed" | "reassigned" | "dispatched_to_bot" | "sync";
  }): void {
    const uniqueBots = Array.from(new Set(params.botIds.filter(Boolean)));
    if (this.onGraphMutated) {
      this.onGraphMutated({
        botIds: uniqueBots,
        taskId: params.taskId ?? null,
        eventKind: params.eventKind ?? "sync",
      });
      return;
    }
    this.taskService.invalidateTaskCountsCache();
    this.taskService.notifyGraphSync({
      botIds: uniqueBots,
      taskId: params.taskId ?? null,
      eventKind: "sync",
    });
  }

  async threadReplyAndDispatch(
    input: TeamCollabBotsThreadReplyAndDispatchInput,
    paseo?: PaseoApi | null,
  ): Promise<TeamCollabBotsThreadReplyAndDispatchOutput> {
    const actor = this.assertActor(input.actorMemberId);
    const roster = this.getRosterMembers();
    const sourceThread = this.memoryStore.getThread(input.threadId);
    if (!sourceThread) {
      throw new CommandCenterError("NOT_FOUND", `Thread '${input.threadId}' not found.`);
    }
    const sourceBot = this.botStore.getBot(sourceThread.botId);
    if (
      !sourceBot ||
      !canMemberViewBotRecord(sourceBot, actor, roster) ||
      !canMemberWriteBot(sourceBot, actor, roster)
    ) {
      throw new CommandCenterError(
        "PERMISSION_DENIED",
        `Cannot reply on thread '${input.threadId}'.`,
      );
    }
    const targetBot = this.assertWritableTargetBot(input.targetBotId, actor);
    const workspaceId = await this.assertWorkspaceVisible(input.workspaceId, actor, paseo);
    const iconKey = this.validateIconKey(input.iconKey);
    const decisionText = input.decisionText.trim();
    const redactedDecision = redactSecrets(decisionText);
    const rawTitle = input.title?.trim() ? redactSecrets(input.title.trim()) : "";
    const title = (rawTitle || redactedDecision.slice(0, 80) || "Decision dispatch")
      .trim()
      .slice(0, 160);

    return this.idempotencyCache.run<TeamCollabBotsThreadReplyAndDispatchOutput>({
      actorMemberId: actor,
      rpcName: "team_collab.bots.thread_reply_and_dispatch.request",
      idempotencyKey: input.idempotencyKey,
      payload: {
        threadId: input.threadId,
        decisionText,
        targetBotId: targetBot.id,
        title,
        iconKey,
        workspaceId,
      },
      execute: async () => {
        const nowIso = new Date(this.nowMs()).toISOString();
        const taskId = `tsk_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
        const delegationId = `del_cc_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const txRes = this.memoryStore.replyThreadAndDispatchAtomic({
          threadId: input.threadId,
          actorMemberId: actor,
          sourceBotId: sourceBot.id,
          targetBotId: targetBot.id,
          targetBotName: targetBot.name,
          title,
          decisionText: redactedDecision,
          iconKey,
          workspaceId,
          taskId,
          delegationId,
          eventDetailJson: JSON.stringify({
            action: "thread_reply_and_dispatch",
            sourceThreadId: input.threadId,
            sourceBotId: sourceBot.id,
            targetBotId: targetBot.id,
            decisionPreview: redactedDecision.slice(0, 500),
          }),
          nowIso,
        });
        if (!txRes.ok) {
          if (txRes.reason === "thread_not_found") {
            throw new CommandCenterError("NOT_FOUND", `Thread '${input.threadId}' not found.`);
          }
          throw new CommandCenterError(
            "CONFLICT_ALREADY_SETTLED",
            `Thread '${input.threadId}' is already settled.`,
          );
        }

        let targetThreadId: string | null = null;
        if (this.dispatchSender) {
          let sendRes: { ok: boolean; threadId: string; agentId: string };
          try {
            sendRes = await this.dispatchSender({
              botId: targetBot.id,
              actorMemberId: actor,
              fallbackThreadTitle: title,
              message: [
                `[Task Assigned: ${taskId}] ${title}`,
                `Source Thread: ${input.threadId} (${sourceBot.name})`,
                `Decision: ${redactedDecision}`,
              ].join("\n"),
              paseo,
            });
            if (!sendRes?.ok || !sendRes.threadId) {
              throw new Error(`Dispatch sender failed for target bot '${targetBot.id}'.`);
            }
          } catch (err) {
            this.memoryStore.rollbackReplyAndDispatchCompensation({
              threadId: input.threadId,
              settledAt: txRes.settledAt,
              previousThreadState: txRes.previousThreadState,
              taskId,
              delegationId,
            });
            this.notifyMutated({
              botIds: [sourceBot.id, targetBot.id],
              taskId: null,
              eventKind: "sync",
            });
            throw err;
          }
          targetThreadId = sendRes.threadId;
          try {
            const sentAt = new Date(this.nowMs()).toISOString();
            this.memoryStore.recordDispatchedTargetThread({
              delegationId,
              taskId,
              botThreadId: sendRes.threadId,
              botAgentId: sendRes.agentId,
              hostId: this.getHostId(),
              targetBotId: targetBot.id,
              targetBotName: targetBot.name,
              updatedAt: sentAt,
            });
          } catch (linkErr) {
            console.warn(
              "[TeamCollab][CommandCenter] Post-dispatch target thread link failed; keeping settled thread and dispatched task:",
              {
                taskId,
                delegationId,
                targetThreadId,
                error: linkErr instanceof Error ? linkErr.message : String(linkErr),
              },
            );
          }
        }

        this.notifyMutated({
          botIds: [sourceBot.id, targetBot.id],
          taskId,
          eventKind: "dispatched_to_bot",
        });

        return {
          ok: true,
          threadId: input.threadId,
          sourceBotId: sourceBot.id,
          targetBotId: targetBot.id,
          taskId,
          delegationId,
          targetThreadId,
          settledAt: txRes.settledAt,
          iconKey,
          replayed: false,
        };
      },
    });
  }

  async taskAction(
    input: TeamCollabBotsTaskActionInput,
    paseo?: PaseoApi | null,
  ): Promise<TeamCollabBotsTaskActionOutput> {
    const actor = this.assertActor(input.actorMemberId);
    const roster = this.getRosterMembers();
    const existing = this.memoryStore.getTask(input.taskId);
    if (!existing) {
      throw new CommandCenterError("NOT_FOUND", `Task '${input.taskId}' not found.`);
    }
    const currentBot = this.botStore.getBot(existing.ownerBotId);
    if (
      !currentBot ||
      !canMemberViewBotRecord(currentBot, actor, roster) ||
      !canMemberWriteBot(currentBot, actor, roster)
    ) {
      throw new CommandCenterError(
        "PERMISSION_DENIED",
        `Cannot perform '${input.action}' on task '${input.taskId}'.`,
      );
    }

    let transferTargetBot: BotDefinition | null = null;
    if (input.action === "transfer") {
      if (!input.targetBotId?.trim()) {
        throw new CommandCenterError(
          "INVALID_TARGET_BOT",
          "targetBotId is required for transfer action.",
        );
      }
      transferTargetBot = this.assertWritableTargetBot(input.targetBotId, actor);
    }

    const note = input.note?.trim() ? redactSecrets(input.note.trim()).slice(0, 2000) : null;

    return this.idempotencyCache.run<TeamCollabBotsTaskActionOutput>({
      actorMemberId: actor,
      rpcName: "team_collab.bots.task_action.request",
      idempotencyKey: input.idempotencyKey,
      payload: {
        taskId: input.taskId,
        action: input.action,
        targetBotId: transferTargetBot?.id ?? null,
        note,
        expectedUpdatedAt: input.expectedUpdatedAt ?? null,
      },
      execute: async () => {
        const latest = this.memoryStore.getTask(input.taskId);
        if (!latest) {
          throw new CommandCenterError("NOT_FOUND", `Task '${input.taskId}' not found.`);
        }
        if (transferTargetBot && transferTargetBot.id === latest.ownerBotId) {
          throw new CommandCenterError(
            "INVALID_TARGET_BOT",
            `Task '${input.taskId}' is already owned by '${transferTargetBot.id}'.`,
          );
        }
        if (input.expectedUpdatedAt && latest.updatedAt !== input.expectedUpdatedAt) {
          throw new CommandCenterError(
            "CONFLICT_STALE_VERSION",
            `Task '${input.taskId}' was modified concurrently (expected ${input.expectedUpdatedAt}, actual ${latest.updatedAt}).`,
          );
        }
        if (isBotTaskTerminalStatus(latest.status)) {
          throw new CommandCenterError(
            "CONFLICT_ALREADY_SETTLED",
            `Task '${input.taskId}' is already in terminal status '${latest.status}'.`,
          );
        }

        let nextStatus: "done" | "cancelled" | undefined;
        if (input.action === "accept") {
          nextStatus = "done";
        } else if (input.action === "close") {
          nextStatus = "cancelled";
        }
        const nextOwnerBotId = transferTargetBot?.id;
        const eventKind = input.action === "transfer" ? "reassigned" : "status_changed";
        const noteSuffix = note ? `: ${note}` : "";
        let eventSummary: string;
        if (input.action === "accept") {
          eventSummary = `Accepted task (${latest.status} -> done)${noteSuffix}`;
        } else if (input.action === "close") {
          eventSummary = `Closed task (${latest.status} -> cancelled)${noteSuffix}`;
        } else {
          eventSummary = `Transferred task (${latest.ownerBotId} -> ${nextOwnerBotId})${noteSuffix}`;
        }
        const detailJson = JSON.stringify({
          action: input.action,
          actorMemberId: actor,
          note,
          fromStatus: latest.status,
          toStatus: nextStatus ?? latest.status,
          fromBotId: latest.ownerBotId,
          toBotId: nextOwnerBotId ?? latest.ownerBotId,
        });

        let updateRes: Awaited<ReturnType<BotTaskService["updateTaskForMember"]>>;
        try {
          updateRes = await this.taskService.updateTaskForMember({
            actorMemberId: actor,
            taskId: input.taskId,
            ...(nextStatus ? { status: nextStatus } : {}),
            ...(nextOwnerBotId ? { ownerBotId: nextOwnerBotId } : {}),
            ...(input.expectedUpdatedAt ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
            eventKind,
            eventSummary: eventSummary.slice(0, 500),
            eventDetailJson: detailJson,
            paseo,
          });
        } catch (err) {
          if (err instanceof OptimisticLockConflictError) {
            throw new CommandCenterError("CONFLICT_STALE_VERSION", err.message);
          }
          throw err;
        }

        this.notifyMutated({
          botIds: [latest.ownerBotId, ...(nextOwnerBotId ? [nextOwnerBotId] : [])],
          taskId: updateRes.task.taskId,
          eventKind,
        });

        return {
          ok: true,
          task: updateRes.task,
          action: input.action,
          previousStatus: latest.status,
          previousOwnerBotId: latest.ownerBotId,
          eventId: updateRes.eventId ?? null,
          replayed: false,
        };
      },
    });
  }

  async directDelegate(
    input: TeamCollabBotsDirectDelegateInput,
    paseo?: PaseoApi | null,
  ): Promise<TeamCollabBotsDirectDelegateOutput> {
    const actor = this.assertActor(input.actorMemberId);
    const targetBot = this.assertWritableTargetBot(input.targetBotId, actor);
    const workspaceId = await this.assertWorkspaceVisible(input.workspaceId, actor, paseo);
    const iconKey = this.validateIconKey(input.iconKey);
    const title = redactSecrets(input.title.trim()).trim().slice(0, 160);
    const summary = redactSecrets(input.summary ?? "").slice(0, 4000);
    const priority = input.priority ?? "normal";

    return this.idempotencyCache.run<TeamCollabBotsDirectDelegateOutput>({
      actorMemberId: actor,
      rpcName: "team_collab.bots.direct_delegate.request",
      idempotencyKey: input.idempotencyKey,
      payload: {
        targetBotId: targetBot.id,
        title,
        summary,
        priority,
        iconKey,
        workspaceId,
      },
      execute: async () => {
        const nowIso = new Date(this.nowMs()).toISOString();
        const taskId = `tsk_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
        const delegationId = `del_cc_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
        const createdRow = this.memoryStore.directDelegateCreateAtomic({
          actorMemberId: actor,
          targetBotId: targetBot.id,
          targetBotName: targetBot.name,
          title,
          summary,
          priority,
          iconKey,
          workspaceId,
          taskId,
          delegationId,
          eventDetailJson: JSON.stringify({
            action: "direct_delegate",
            actorMemberId: actor,
            targetBotId: targetBot.id,
            iconKey,
            workspaceId,
          }),
          nowIso,
        });

        let threadId: string | null = null;
        let agentId: string | null = null;
        if (this.dispatchSender) {
          let sendRes: { ok: boolean; threadId: string; agentId: string };
          try {
            sendRes = await this.dispatchSender({
              botId: targetBot.id,
              actorMemberId: actor,
              fallbackThreadTitle: title,
              message: [
                `[Task Assigned: ${taskId}] ${title}`,
                ...(summary ? [`Summary: ${summary}`] : []),
              ].join("\n"),
              paseo,
            });
            if (!sendRes?.ok || !sendRes.threadId) {
              throw new Error(`Dispatch sender failed for target bot '${targetBot.id}'.`);
            }
          } catch (err) {
            this.memoryStore.deleteUncommittedDirectDelegateCompensation({
              taskId,
              delegationId,
            });
            this.notifyMutated({
              botIds: [targetBot.id],
              taskId: null,
              eventKind: "sync",
            });
            throw err;
          }
          threadId = sendRes.threadId;
          agentId = sendRes.agentId;
          try {
            this.memoryStore.recordDispatchedTargetThread({
              delegationId,
              taskId,
              botThreadId: sendRes.threadId,
              botAgentId: sendRes.agentId,
              hostId: this.getHostId(),
              targetBotId: targetBot.id,
              targetBotName: targetBot.name,
              updatedAt: new Date(this.nowMs()).toISOString(),
            });
          } catch (linkErr) {
            console.warn(
              "[TeamCollab][CommandCenter] Post-dispatch target thread link failed; keeping dispatched task:",
              {
                taskId,
                delegationId,
                threadId,
                error: linkErr instanceof Error ? linkErr.message : String(linkErr),
              },
            );
          }
        }

        let hydratedTask: BotTaskRecord | null = null;
        try {
          const fetched = await this.taskService.getTaskForMember({
            actorMemberId: actor,
            taskId,
            paseo,
          });
          if (fetched.found && fetched.detail) {
            hydratedTask = fetched.detail.task;
          }
        } catch (readErr) {
          console.warn(
            "[TeamCollab][CommandCenter] Post-dispatch task read failed; returning fallback task snapshot to preserve idempotency:",
            {
              taskId,
              delegationId,
              error: readErr instanceof Error ? readErr.message : String(readErr),
            },
          );
        }

        const taskRecord: BotTaskRecord = hydratedTask ?? {
          ...createdRow,
          ownerBotName: targetBot.name,
          dependsOn: [],
          unmetDependencies: [],
          links: [],
          deliverables: [],
          executionSummary: {
            activeCount: 0,
            terminalCount: 0,
            failedCount: 0,
            lastTerminalAt: null,
            links: [],
          },
          driftState: "none",
          driftReason: null,
        };

        this.notifyMutated({
          botIds: [targetBot.id],
          taskId,
          eventKind: "dispatched_to_bot",
        });

        return {
          ok: true,
          taskId,
          delegationId,
          targetBotId: targetBot.id,
          threadId,
          agentId,
          iconKey,
          task: taskRecord,
          replayed: false,
        };
      },
    });
  }
}
