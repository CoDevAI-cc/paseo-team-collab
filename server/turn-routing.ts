import { parseManagedBotMetadata } from "../shared/bots.js";

export interface ManagedThreadLike {
  threadId: string;
  botId: string;
  agentId?: string | null;
}

export interface ResolveManagedThreadContextParams<TThread extends ManagedThreadLike> {
  agentId: string;
  metadata: unknown;
  getThreadByAgentId: (agentId: string) => TThread | null | undefined;
  getThread: (threadId: string) => TThread | null | undefined;
  listThreadsForBot?: (botId: string) => readonly TThread[];
}

export interface ResolvedManagedThreadContext<TThread extends ManagedThreadLike> {
  thread: TThread | null;
  threadId: string | null;
  botId: string | null;
}

/**
 * Pure managed-bot thread identity resolution shared by live turn hooks and
 * delegation caller-context lookup.
 *
 * Lookup order:
 * 1. `getThreadByAgentId(agentId)` (fast path; avoids secondary queries on hit)
 * 2. `meta.threadId ? getThread(meta.threadId) : null`
 * 3. Optional `listThreadsForBot(botId).find(t => t.agentId === agentId)` only
 *    when steps 1 and 2 miss and `botId` is known
 *
 * `botId` preserves metadata precedence (`meta.botId ?? thread.botId ?? null`).
 */
export function resolveManagedThreadContext<TThread extends ManagedThreadLike>(
  params: ResolveManagedThreadContextParams<TThread>,
): ResolvedManagedThreadContext<TThread> {
  const meta = parseManagedBotMetadata(params.metadata);
  const threadByAgent = params.getThreadByAgentId(params.agentId) ?? null;
  const threadByMeta =
    !threadByAgent && meta?.threadId ? (params.getThread(meta.threadId) ?? null) : null;
  let thread = threadByAgent ?? threadByMeta;
  const botId = meta?.botId ?? thread?.botId ?? null;
  if (!thread && botId && params.listThreadsForBot) {
    thread = params.listThreadsForBot(botId).find((t) => t.agentId === params.agentId) ?? null;
  }
  const threadId = thread?.threadId ?? meta?.threadId ?? null;
  return { thread, threadId, botId };
}

/**
 * Return true only when `turnStartedAtMs` is a finite timestamp strictly earlier
 * than a valid parsed `recordCreatedAt` timestamp. Missing or invalid inputs
 * return false (fail-open so reload fallbacks without timestamps remain valid).
 */
export function isTurnStaleForRecord(params: {
  turnStartedAtMs: number | null | undefined;
  recordCreatedAt: string | number | null | undefined;
}): boolean {
  const { turnStartedAtMs, recordCreatedAt } = params;
  if (typeof turnStartedAtMs !== "number" || !Number.isFinite(turnStartedAtMs)) {
    return false;
  }
  let createdAtMs: number;
  if (typeof recordCreatedAt === "number") {
    createdAtMs = recordCreatedAt;
  } else if (typeof recordCreatedAt === "string") {
    const trimmed = recordCreatedAt.trim();
    if (!trimmed) {
      return false;
    }
    createdAtMs = Date.parse(trimmed);
  } else {
    return false;
  }
  return Number.isFinite(createdAtMs) && turnStartedAtMs < createdAtMs;
}

/**
 * Return true when an agent carries an attached subagent parent reference via
 * `agent.parentAgentId` or the `paseo.parent-agent-id` label.
 */
export function isChildSubagentAgent(
  agent: { parentAgentId?: string | null },
  labels?: Readonly<Record<string, string | undefined>> | null,
): boolean {
  return Boolean(agent.parentAgentId?.trim() || labels?.["paseo.parent-agent-id"]?.trim());
}
