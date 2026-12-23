import type { PluginHookContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHookContext["paseo"];

export interface SweepLiveAgentInfo {
  id: string;
  parentAgentId: string | null;
  status: string;
  archivedAt: string | null;
  lastActivityAt: string | null;
  pendingPermissions: number;
  waitingOn: number;
  localWaitingOn: number;
}

export function isIsoBeforeMs(rawIso: string | null | undefined, refMs: number): boolean {
  if (!rawIso) return false;
  const parsed = Date.parse(rawIso);
  return Number.isFinite(parsed) && parsed < refMs;
}

export function isAgentNotFoundError(err: unknown): boolean {
  if (!err) return false;
  let msg = "";
  if (err instanceof Error) {
    msg = err.message;
  } else if (typeof err === "string") {
    msg = err;
  } else if (
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    msg = (err as { message: string }).message;
  } else {
    msg = String(err);
  }
  return /\b(?:not\s*found|404|does\s+not\s+exist|unknown\s+agent|no\s+matching\s+agent)\b/i.test(
    msg,
  );
}

export function parseSweepLiveAgentInfo(raw: unknown): SweepLiveAgentInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const unwrapped = (raw as { agent?: unknown }).agent;
  const ag = (unwrapped && typeof unwrapped === "object" ? unwrapped : raw) as {
    id?: unknown;
    parentAgentId?: unknown;
    labels?: Record<string, unknown> | null;
    status?: unknown;
    archivedAt?: unknown;
    lastActivityAt?: unknown;
    pendingPermissions?: unknown;
    waitingOn?: unknown;
    localWaitingOn?: unknown;
  };
  if (typeof ag.id !== "string" || !ag.id.trim()) return null;
  let rawParentId: string | null = null;
  if (typeof ag.parentAgentId === "string" && ag.parentAgentId.trim()) {
    rawParentId = ag.parentAgentId.trim();
  } else if (
    typeof ag.labels?.["paseo.parent-agent-id"] === "string" &&
    ag.labels["paseo.parent-agent-id"].trim()
  ) {
    rawParentId = ag.labels["paseo.parent-agent-id"].trim();
  }
  return {
    id: ag.id,
    parentAgentId: rawParentId,
    status: typeof ag.status === "string" ? ag.status.toLowerCase() : "unknown",
    archivedAt: typeof ag.archivedAt === "string" && ag.archivedAt.trim() ? ag.archivedAt : null,
    lastActivityAt: typeof ag.lastActivityAt === "string" ? ag.lastActivityAt : null,
    pendingPermissions: Array.isArray(ag.pendingPermissions)
      ? ag.pendingPermissions.length
      : Number(ag.pendingPermissions ?? 0),
    waitingOn: Number(ag.waitingOn ?? 0),
    localWaitingOn: Number(ag.localWaitingOn ?? 0),
  };
}

export function isLiveAgentActive(live: SweepLiveAgentInfo | undefined): boolean {
  if (!live || live.archivedAt || live.status === "closed") {
    return false;
  }
  return (
    live.status === "initializing" ||
    live.status === "running" ||
    live.pendingPermissions > 0 ||
    live.waitingOn > 0 ||
    live.localWaitingOn > 0
  );
}

export async function listLiveAgentsForSweep(
  paseo: PaseoApi | null | undefined,
  logLabel = "Sweep",
): Promise<Map<string, SweepLiveAgentInfo> | null> {
  if (!paseo?.agents?.list) {
    return null;
  }
  const out = new Map<string, SweepLiveAgentInfo>();
  let cursor: string | undefined;
  try {
    for (let page = 0; page < 20; page += 1) {
      const res = await paseo.agents.list(
        cursor
          ? ({ includeBackground: true, page: { limit: 200, cursor } } as never)
          : ({ includeBackground: true, page: { limit: 200 } } as never),
      );
      const entries = (res as { entries?: unknown[] })?.entries ?? [];
      for (const raw of entries) {
        const info = parseSweepLiveAgentInfo(raw);
        if (info) {
          out.set(info.id, info);
        }
      }
      const pageInfo = (
        res as {
          pageInfo?: {
            hasMore?: boolean;
            nextCursor?: string | null;
            hasNextPage?: boolean;
            endCursor?: string | null;
          };
        }
      )?.pageInfo;
      const hasMore = pageInfo?.hasMore ?? pageInfo?.hasNextPage ?? false;
      const nextCursor = pageInfo?.nextCursor ?? pageInfo?.endCursor ?? null;
      if (!hasMore || !nextCursor || nextCursor === cursor) {
        break;
      }
      cursor = nextCursor;
    }
    return out;
  } catch (err) {
    console.warn(
      `[TeamCollab] ${logLabel} skipped because agents.list failed:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export async function confirmMissingAgentForSweep(
  agentId: string,
  paseo: PaseoApi,
  logLabel = "Sweep",
): Promise<
  | { kind: "alive"; info: SweepLiveAgentInfo }
  | { kind: "dead"; archivedAt: string | null }
  | { kind: "uncertain" }
> {
  const ref = paseo?.agents?.ref?.(agentId) as { refresh?: () => Promise<unknown> } | undefined;
  if (typeof ref?.refresh !== "function") {
    return { kind: "uncertain" };
  }
  let refreshed: unknown = null;
  try {
    refreshed = await ref.refresh();
  } catch (err) {
    if (isAgentNotFoundError(err)) {
      return { kind: "dead", archivedAt: null };
    }
    console.warn(
      `[TeamCollab] ${logLabel} refresh probe failed for agent ${agentId}; skipping:`,
      err instanceof Error ? err.message : String(err),
    );
    return { kind: "uncertain" };
  }
  if (
    refreshed == null ||
    (typeof refreshed === "object" &&
      "agent" in refreshed &&
      !(refreshed as { agent?: unknown }).agent)
  ) {
    return { kind: "dead", archivedAt: null };
  }
  const info = parseSweepLiveAgentInfo(refreshed);
  if (!info) {
    return { kind: "uncertain" };
  }
  if (info.archivedAt) {
    return { kind: "dead", archivedAt: info.archivedAt };
  }
  return { kind: "alive", info };
}
