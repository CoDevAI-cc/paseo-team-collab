import {
  classifyPermissionSoundEvent,
  classifyTurnStopSoundEvent,
  serializeWorkspaceSoundOverrideMetadata,
  type HandoffEvent,
  type LiveIssue,
  type SoundAlertEventKind,
  type SoundAlertEventPayload,
  type SoundAlertOwnerKind,
  type TurnNudgeKind,
  type TurnStopKind,
  type WorkspaceOwnerMetadata,
  type WorkspaceSoundOverride,
} from "../shared/contracts.js";
import type { PermissionRequestLike } from "../shared/permission-view.js";

const MAX_RECENT_EVENT_IDS = 1_000;

export type SoundAlertSubscriberPush = (event: SoundAlertEventPayload) => Promise<void> | void;

interface SubscriberEntry {
  push: SoundAlertSubscriberPush;
  signal?: AbortSignal;
  onAbort?: () => void;
  closed: boolean;
}

export interface SoundAlertContextMetadata {
  hostId: string;
  hostLabel?: string | null;
  workspaceId?: string | null;
  workspaceName?: string | null;
  projectName?: string | null;
  branch?: string | null;
  workspaceLabels?: readonly string[] | null;
  workspaceOverride?: WorkspaceSoundOverride | null;
  hostSettingsRevision?: string | null;
  agentId?: string | null;
  agentTitle?: string | null;
  isSubagent?: boolean;
  isBackground?: boolean;
  agentHarnessRole?: string | null;
  owner?: WorkspaceOwnerMetadata | null;
  occurredAt?: string;
}

export interface EmitTurnStopAlertParams extends SoundAlertContextMetadata {
  agentId: string;
  turnId?: string | null;
  stopKind: TurnStopKind | string;
  prUrl?: string | null;
  nudgeKind?: TurnNudgeKind | null;
  durationMs?: number | null;
}

export interface EmitPermissionAlertParams extends SoundAlertContextMetadata {
  agentId: string;
  request: PermissionRequestLike;
  blockedByGuard?: boolean;
}

export interface EmitHandoffAlertParams extends SoundAlertContextMetadata {
  workspaceId: string;
  event: HandoffEvent;
}

export interface EmitLiveIssueAlertParams extends SoundAlertContextMetadata {
  agentId: string;
  liveIssue: LiveIssue;
}

export interface EmitBotNotificationAlertParams {
  hostId: string;
  hostLabel?: string | null;
  botId: string;
  botName: string;
  agentId?: string | null;
  targetMemberId?: string | null;
  targetTeamSlug?: string | null;
  severity: "info" | "warning" | "urgent";
  title: string;
  occurredAt?: string;
}

function resolveOwnerKind(owner: WorkspaceOwnerMetadata | null | undefined): SoundAlertOwnerKind {
  if (!owner) {
    return "unclaimed";
  }
  return owner.kind === "bot" ? "bot" : "member";
}

function normalizeLabels(labels: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(labels) || labels.length === 0) {
    return [];
  }
  const out: string[] = [];
  for (const label of labels) {
    if (typeof label === "string") {
      const trimmed = label.trim();
      if (trimmed) {
        out.push(trimmed);
      }
    }
  }
  return out;
}

/**
 * Daemon-side hub that constructs, deduplicates, and fans out real-time sound alert events
 * to active client subscriptions with backpressure and dead-subscriber isolation.
 */
export class SoundAlertHub {
  private readonly subscribers = new Set<SubscriberEntry>();
  private readonly recentEventIds = new Set<string>();
  private readonly now: () => number;
  private disposed = false;
  private anonSeq = 0;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  getSubscriberCount(): number {
    return this.subscribers.size;
  }

  addSubscriber(push: SoundAlertSubscriberPush, signal?: AbortSignal): () => void {
    if (this.disposed || signal?.aborted) {
      return () => {};
    }
    const entry: SubscriberEntry = {
      push,
      signal,
      closed: false,
    };
    const cleanup = () => {
      if (entry.closed) {
        return;
      }
      entry.closed = true;
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      this.subscribers.delete(entry);
    };
    if (signal) {
      entry.onAbort = cleanup;
      signal.addEventListener("abort", cleanup, { once: true });
    }
    this.subscribers.add(entry);
    return cleanup;
  }

  private rememberEventId(eventId: string): boolean {
    if (this.recentEventIds.has(eventId)) {
      return false;
    }
    if (this.recentEventIds.size >= MAX_RECENT_EVENT_IDS) {
      const oldest = this.recentEventIds.values().next().value;
      if (oldest !== undefined) {
        this.recentEventIds.delete(oldest);
      }
    }
    this.recentEventIds.add(eventId);
    return true;
  }

  private removeEntry(entry: SubscriberEntry): void {
    entry.closed = true;
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    this.subscribers.delete(entry);
  }

  emit(event: SoundAlertEventPayload): boolean {
    if (this.disposed) {
      return false;
    }
    if (!this.rememberEventId(event.eventId)) {
      return false;
    }
    for (const entry of Array.from(this.subscribers)) {
      if (entry.closed || entry.signal?.aborted) {
        this.removeEntry(entry);
        continue;
      }
      try {
        Promise.resolve(entry.push(event)).catch(() => {
          this.removeEntry(entry);
        });
      } catch {
        this.removeEntry(entry);
      }
    }
    return true;
  }

  private buildBasePayload(
    eventId: string,
    eventKind: SoundAlertEventKind,
    ctx: SoundAlertContextMetadata,
  ): SoundAlertEventPayload {
    const occurredAt = ctx.occurredAt?.trim() || new Date(this.now()).toISOString();
    return {
      eventId,
      hostId: ctx.hostId || "local",
      hostLabel: ctx.hostLabel ?? (ctx.hostId || "local"),
      occurredAt,
      eventKind,
      workspaceId: ctx.workspaceId ?? null,
      workspaceName: ctx.workspaceName ?? null,
      projectName: ctx.projectName ?? null,
      branch: ctx.branch ?? null,
      workspaceLabels: normalizeLabels(ctx.workspaceLabels),
      workspaceOverride: serializeWorkspaceSoundOverrideMetadata(ctx.workspaceOverride) ?? null,
      hostSettingsRevision: ctx.hostSettingsRevision?.trim() || null,
      agentId: ctx.agentId ?? null,
      agentTitle: ctx.agentTitle ?? null,
      isSubagent: Boolean(ctx.isSubagent),
      isBackground: Boolean(ctx.isBackground),
      agentHarnessRole: ctx.agentHarnessRole ?? null,
      ownerId: ctx.owner?.id ?? null,
      ownerName: ctx.owner?.name ?? null,
      ownerKind: resolveOwnerKind(ctx.owner),
      durationMs: null,
      prUrl: null,
      stopKind: null,
      nudgeKind: null,
      liveIssueKind: null,
      handoffStatus: null,
      handoffTargetKind: null,
      handoffTargetId: null,
      handoffTargetTeamId: null,
    };
  }

  emitTurnStopAlert(params: EmitTurnStopAlertParams): SoundAlertEventPayload | null {
    const eventKind = classifyTurnStopSoundEvent({
      stopKind: params.stopKind,
      prUrl: params.prUrl,
    });
    if (!eventKind) {
      return null;
    }
    const anchor = params.turnId?.trim() || `anon_${++this.anonSeq}`;
    const eventId = `turn:${params.agentId}:${anchor}:${eventKind}`;
    const payload: SoundAlertEventPayload = {
      ...this.buildBasePayload(eventId, eventKind, params),
      durationMs:
        typeof params.durationMs === "number" && Number.isFinite(params.durationMs)
          ? Math.max(0, Math.round(params.durationMs))
          : null,
      prUrl: params.prUrl?.trim() || null,
      stopKind: params.stopKind,
      nudgeKind: params.nudgeKind ?? null,
    };
    return this.emit(payload) ? payload : null;
  }

  emitPermissionAlert(params: EmitPermissionAlertParams): SoundAlertEventPayload {
    const eventKind = classifyPermissionSoundEvent({
      request: params.request,
      blockedByGuard: params.blockedByGuard,
    });
    const reqId = params.request.id?.trim() || `anon_${++this.anonSeq}`;
    const eventId = `perm:${params.agentId}:${reqId}:${eventKind}`;
    const payload = this.buildBasePayload(eventId, eventKind, params);
    this.emit(payload);
    return payload;
  }

  emitHandoffAlert(params: EmitHandoffAlertParams): SoundAlertEventPayload | null {
    const { event } = params;
    if (event.actionKind !== "handoff" && event.actionKind !== "return_changes") {
      return null;
    }
    const eventId = `handoff:${params.workspaceId}:${event.handoffId}`;
    const payload: SoundAlertEventPayload = {
      ...this.buildBasePayload(eventId, "waiting.handoff", {
        ...params,
        branch: params.branch ?? event.gitBranch ?? null,
        occurredAt: params.occurredAt ?? event.createdAt,
      }),
      prUrl: event.prUrl ?? null,
      handoffStatus: event.status,
      handoffTargetKind: event.toTargetKind,
      handoffTargetId: event.toMemberId ?? null,
      handoffTargetTeamId: event.toTeamId ?? null,
    };
    return this.emit(payload) ? payload : null;
  }

  emitLiveIssueAlert(params: EmitLiveIssueAlertParams): SoundAlertEventPayload | null {
    const { liveIssue } = params;
    const eventId = `live_issue:${params.agentId}:${liveIssue.key}`;
    const payload: SoundAlertEventPayload = {
      ...this.buildBasePayload(eventId, "task.live_issue", {
        ...params,
        occurredAt: params.occurredAt ?? liveIssue.detectedAt,
      }),
      liveIssueKind: liveIssue.kind,
    };
    return this.emit(payload) ? payload : null;
  }

  emitBotNotificationAlert(params: EmitBotNotificationAlertParams): SoundAlertEventPayload | null {
    const seq = ++this.anonSeq;
    const eventId = `bot_notify:${params.botId}:${seq}`;
    const owner: WorkspaceOwnerMetadata = {
      kind: "bot",
      id: `bot:${params.botId}`,
      name: params.botName,
      email: `${params.botId}@bot.local`,
      assignedAt: params.occurredAt ?? new Date(this.now()).toISOString(),
    };
    const hasSpecificTarget = Boolean(params.targetMemberId || params.targetTeamSlug);
    const useWaitingHandoff = hasSpecificTarget || params.severity === "info";

    if (useWaitingHandoff) {
      let targetKind: "member" | "team" = "member";
      if (params.targetTeamSlug && !params.targetMemberId) {
        targetKind = "team";
      }
      const payload: SoundAlertEventPayload = {
        ...this.buildBasePayload(eventId, "waiting.handoff", {
          hostId: params.hostId,
          hostLabel: params.hostLabel,
          agentId: params.agentId ?? null,
          agentTitle: `${params.botName}: ${params.title}`,
          owner,
          occurredAt: params.occurredAt,
        }),
        handoffStatus: "handed_off",
        handoffTargetKind: targetKind,
        handoffTargetId: params.targetMemberId ?? null,
        handoffTargetTeamId: params.targetTeamSlug ?? null,
      };
      return this.emit(payload) ? payload : null;
    }

    const payload: SoundAlertEventPayload = {
      ...this.buildBasePayload(eventId, "task.live_issue", {
        hostId: params.hostId,
        hostLabel: params.hostLabel,
        agentId: params.agentId ?? null,
        agentTitle: `${params.botName}: ${params.title}`,
        owner,
        occurredAt: params.occurredAt,
      }),
      liveIssueKind: params.severity === "urgent" ? "stuck" : "looping",
    };
    return this.emit(payload) ? payload : null;
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of Array.from(this.subscribers)) {
      this.removeEntry(entry);
    }
    this.recentEventIds.clear();
  }
}
