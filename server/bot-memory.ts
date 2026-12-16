import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type {
  BotDefinition,
  BotDelegationIntent,
  BotDelegationMode,
  BotDelegationRecord,
  BotDelegationStatus,
  BotEvolutionProposal,
  BotEvolutionStatus,
  BotEvolutionTarget,
  BotMcpRole,
  BotMcpTransport,
  BotMemoryPolicy,
  BotReviewVerdict,
  BotThreadSummary,
  BotTriggerRunRecord,
  BotTriggerRunStatus,
  BotTriggerSource,
} from "../shared/contracts.js";

type BotDelegationRow = {
  delegation_id: string;
  caller_agent_id: string;
  caller_workspace_id: string | null;
  caller_title: string | null;
  bot_id: string;
  bot_name: string;
  bot_thread_id: string;
  bot_agent_id: string;
  actor_member_id: string | null;
  task_summary: string;
  intent: string | null;
  mode: string;
  status: string;
  verdict: string | null;
  result_summary: string | null;
  callback_delivered: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

const DELEGATION_SELECT_COLS = `delegation_id, caller_agent_id, caller_workspace_id, caller_title,
                bot_id, bot_name, bot_thread_id, bot_agent_id, actor_member_id,
                task_summary, intent, mode, status, verdict, result_summary, callback_delivered,
                created_at, updated_at, completed_at`;
import { BotStore, normalizeArchiveMemoryRelPath } from "./bot-store.js";

export type BotDispatchStatus = "running" | "completed" | "failed" | "aborted" | "closed";

export interface BotDispatchRecord {
  dispatchId: string;
  sourceBotId: string;
  sourceThreadId: string | null;
  targetAgentId: string;
  workspaceId: string | null;
  action: "send" | "create";
  status: BotDispatchStatus;
  notifyOnComplete: boolean;
  callbackDelivered: boolean;
  promptPreview: string;
  resultSummary: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface BotAttachedMcpSummary {
  id: string;
  name: string;
  transport: BotMcpTransport;
  role: BotMcpRole;
  endpointHint?: string;
}

export interface BotMemorySearchHit {
  relPath: string;
  snippet: string;
  updatedAt: string;
  bytes: number;
}

function buildSafeFtsMatchQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*()^:]/g, "").trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return null;
  }
  return tokens.map((t) => `"${t}"*`).join(" ");
}

function buildSnippet(content: string, rawQuery: string): string {
  const compact = content.replace(/\r?\n/g, " ").trim();
  if (!compact) {
    return "";
  }
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) {
    return compact.slice(0, 160);
  }
  const idx = compact.toLowerCase().indexOf(needle);
  if (idx === -1) {
    return compact.slice(0, 160);
  }
  const start = Math.max(0, idx - 50);
  const end = Math.min(compact.length, start + 180);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < compact.length ? "…" : "";
  return `${prefix}${compact.slice(start, end)}${suffix}`;
}

interface BotThreadRow {
  thread_id: string;
  bot_id: string;
  agent_id: string;
  title: string;
  is_primary: number;
  created_by_member_id: string | null;
  created_at: string;
  last_activity_at: string;
  archived_at: string | null;
  archived_reason: string | null;
  last_turn_stop_kind: string | null;
  last_turn_completed_at: string | null;
  last_turn_asks_user: number | null;
}

interface BotEvolutionRow {
  proposal_id: string;
  bot_id: string;
  target: string;
  skill_id: string | null;
  title: string;
  rationale: string;
  proposed_markdown: string;
  status: string;
  decision_note: string | null;
  decided_by_member_id: string | null;
  created_at: string;
  decided_at: string | null;
}

function mapBotThreadRow(row: BotThreadRow): BotThreadSummary {
  let archivedReason: "user" | "paseo_archived" | null = null;
  if (row.archived_reason === "user" || row.archived_reason === "paseo_archived") {
    archivedReason = row.archived_reason;
  }
  return {
    threadId: row.thread_id,
    botId: row.bot_id,
    agentId: row.agent_id,
    title: row.title,
    isPrimary: row.is_primary === 1,
    createdByMemberId: row.created_by_member_id,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at,
    archivedAt: row.archived_at ?? null,
    archivedReason,
    lastTurnStopKind: row.last_turn_stop_kind ?? null,
    lastTurnCompletedAt: row.last_turn_completed_at ?? null,
    lastTurnAsksUser: row.last_turn_asks_user === 1,
  };
}

function mapEvolutionRow(row: BotEvolutionRow): BotEvolutionProposal {
  const target: BotEvolutionTarget = row.target === "private_skill" ? "private_skill" : "soul";
  let status: BotEvolutionStatus = "pending";
  if (row.status === "accepted" || row.status === "rejected") {
    status = row.status;
  }
  return {
    proposalId: row.proposal_id,
    botId: row.bot_id,
    target,
    skillId: row.skill_id,
    title: row.title,
    rationale: row.rationale,
    proposedMarkdown: row.proposed_markdown,
    status,
    decisionNote: row.decision_note,
    decidedByMemberId: row.decided_by_member_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

export class BotMemoryStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly botStore: BotStore;
  private ftsEnabled = false;
  private closed = false;

  constructor(botStore: BotStore) {
    this.botStore = botStore;
    this.dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
    this.db = new DatabaseSync(this.dbPath);

    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      // Ignore chmod error on non-POSIX filesystems
    }
    this.initializeSchema();
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_threads (
        thread_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_by_member_id TEXT,
        created_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        archived_at TEXT,
        archived_reason TEXT,
        last_turn_stop_kind TEXT,
        last_turn_completed_at TEXT,
        last_turn_asks_user INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_bot_threads_bot_id
        ON bot_threads(bot_id, is_primary DESC, last_activity_at DESC);

      CREATE TABLE IF NOT EXISTS bot_thread_reads (
        thread_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        last_read_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, member_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_thread_reads_member
        ON bot_thread_reads(member_id, thread_id);

      CREATE TABLE IF NOT EXISTS bot_evolution_proposals (
        proposal_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        target TEXT NOT NULL,
        skill_id TEXT,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        proposed_markdown TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decision_note TEXT,
        decided_by_member_id TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bot_evolution_bot_status
        ON bot_evolution_proposals(bot_id, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS bot_memory_docs (
        bot_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        content TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (bot_id, rel_path)
      );

      CREATE TABLE IF NOT EXISTS bot_trigger_runs (
        run_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        source TEXT NOT NULL,
        trigger_id TEXT,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_trigger_runs_bot_created
        ON bot_trigger_runs(bot_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS bot_delegations (
        delegation_id TEXT PRIMARY KEY,
        caller_agent_id TEXT NOT NULL,
        caller_workspace_id TEXT,
        caller_title TEXT,
        bot_id TEXT NOT NULL,
        bot_name TEXT NOT NULL,
        bot_thread_id TEXT NOT NULL,
        bot_agent_id TEXT NOT NULL,
        actor_member_id TEXT,
        task_summary TEXT NOT NULL,
        intent TEXT NOT NULL DEFAULT 'task',
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        verdict TEXT,
        result_summary TEXT,
        callback_delivered INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bot_delegations_caller
        ON bot_delegations(caller_agent_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bot_delegations_bot_agent
        ON bot_delegations(bot_agent_id, status, created_at ASC);
      CREATE TABLE IF NOT EXISTS bot_dispatches (
        dispatch_id TEXT PRIMARY KEY,
        source_bot_id TEXT NOT NULL,
        source_thread_id TEXT,
        target_agent_id TEXT NOT NULL,
        workspace_id TEXT,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        notify_on_complete INTEGER NOT NULL DEFAULT 1,
        callback_delivered INTEGER NOT NULL DEFAULT 0,
        prompt_preview TEXT NOT NULL DEFAULT '',
        result_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_target_agent
        ON bot_dispatches(target_agent_id, status, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_bot_dispatches_source_bot
        ON bot_dispatches(source_bot_id, created_at DESC);
    `);

    const existingDelegationCols = new Set(
      (this.db.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!existingDelegationCols.has("intent")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN intent TEXT NOT NULL DEFAULT 'task'`);
    }
    if (!existingDelegationCols.has("verdict")) {
      this.db.exec(`ALTER TABLE bot_delegations ADD COLUMN verdict TEXT`);
    }

    const existingCols = new Set(
      (this.db.prepare(`PRAGMA table_info(bot_threads)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!existingCols.has("archived_at")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN archived_at TEXT`);
    }
    if (!existingCols.has("archived_reason")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN archived_reason TEXT`);
    }
    if (!existingCols.has("last_turn_stop_kind")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN last_turn_stop_kind TEXT`);
    }
    if (!existingCols.has("last_turn_completed_at")) {
      this.db.exec(`ALTER TABLE bot_threads ADD COLUMN last_turn_completed_at TEXT`);
    }
    if (!existingCols.has("last_turn_asks_user")) {
      this.db.exec(
        `ALTER TABLE bot_threads ADD COLUMN last_turn_asks_user INTEGER NOT NULL DEFAULT 0`,
      );
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bot_threads_active
        ON bot_threads(bot_id, archived_at, is_primary DESC, last_activity_at DESC);
    `);

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_memory_fts
        USING fts5(bot_id UNINDEXED, rel_path, content);
      `);
      this.ftsEnabled = true;
    } catch {
      this.ftsEnabled = false;
    }
  }

  isFtsEnabled(): boolean {
    return this.ftsEnabled;
  }

  upsertThread(thread: BotThreadSummary): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT INTO bot_threads (
           thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
           created_at, last_activity_at, archived_at, archived_reason,
           last_turn_stop_kind, last_turn_completed_at, last_turn_asks_user
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           agent_id = excluded.agent_id,
           title = excluded.title,
           is_primary = excluded.is_primary,
           last_activity_at = excluded.last_activity_at,
           archived_at = COALESCE(excluded.archived_at, bot_threads.archived_at),
           archived_reason = COALESCE(excluded.archived_reason, bot_threads.archived_reason)`,
      )
      .run(
        thread.threadId,
        thread.botId,
        thread.agentId,
        thread.title,
        thread.isPrimary ? 1 : 0,
        thread.createdByMemberId ?? null,
        thread.createdAt,
        thread.lastActivityAt,
        thread.archivedAt ?? null,
        thread.archivedReason ?? null,
        thread.lastTurnStopKind ?? null,
        thread.lastTurnCompletedAt ?? null,
        thread.lastTurnAsksUser ? 1 : 0,
      );
  }

  touchThreadActivity(threadId: string, timestamp: string = new Date().toISOString()): void {
    if (this.closed) return;
    this.db
      .prepare(`UPDATE bot_threads SET last_activity_at = ? WHERE thread_id = ?`)
      .run(timestamp, threadId);
  }

  recordThreadTurnCompletion(
    threadId: string,
    params: { stopKind: string; asksUser: boolean; completedAt?: string },
  ): void {
    if (this.closed) return;
    const completedAt = params.completedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE bot_threads
         SET last_activity_at = ?,
             last_turn_stop_kind = ?,
             last_turn_completed_at = ?,
             last_turn_asks_user = ?
         WHERE thread_id = ?`,
      )
      .run(
        completedAt,
        params.stopKind.slice(0, 64),
        completedAt,
        params.asksUser ? 1 : 0,
        threadId,
      );
  }

  clearThreadTurnStop(threadId: string, timestamp: string = new Date().toISOString()): void {
    if (this.closed) return;
    this.db
      .prepare(
        `UPDATE bot_threads
         SET last_activity_at = ?,
             last_turn_stop_kind = NULL,
             last_turn_asks_user = 0
         WHERE thread_id = ?`,
      )
      .run(timestamp, threadId);
  }

  markThreadRead(
    botId: string,
    memberId: string,
    threadId?: string | null,
    timestamp: string = new Date().toISOString(),
  ): void {
    if (this.closed) return;
    const normalizedMember = memberId.trim().toLowerCase();
    if (!normalizedMember) return;

    const targetRows = threadId
      ? (this.db
          .prepare(
            `SELECT thread_id, last_turn_completed_at
             FROM bot_threads
             WHERE thread_id = ? AND bot_id = ?`,
          )
          .all(threadId, botId) as Array<{
          thread_id: string;
          last_turn_completed_at: string | null;
        }>)
      : (this.db
          .prepare(
            `SELECT thread_id, last_turn_completed_at
             FROM bot_threads
             WHERE bot_id = ? AND archived_at IS NULL`,
          )
          .all(botId) as Array<{ thread_id: string; last_turn_completed_at: string | null }>);

    const stmt = this.db.prepare(
      `INSERT INTO bot_thread_reads (thread_id, member_id, last_read_at)
       VALUES (?, ?, ?)
       ON CONFLICT(thread_id, member_id) DO UPDATE SET
         last_read_at = CASE
           WHEN excluded.last_read_at > bot_thread_reads.last_read_at
             THEN excluded.last_read_at
           ELSE bot_thread_reads.last_read_at
         END`,
    );

    for (const row of targetRows) {
      const completed = row.last_turn_completed_at;
      const effectiveReadAt = completed && completed > timestamp ? completed : timestamp;
      stmt.run(row.thread_id, normalizedMember, effectiveReadAt);
    }
  }

  getThreadReadMap(botId: string, memberId: string | null | undefined): Map<string, string> {
    const result = new Map<string, string>();
    if (this.closed) return result;
    const normalizedMember = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
    if (!normalizedMember) return result;

    const rows = this.db
      .prepare(
        `SELECT r.thread_id, r.last_read_at
         FROM bot_thread_reads r
         INNER JOIN bot_threads t ON t.thread_id = r.thread_id
         WHERE t.bot_id = ? AND r.member_id = ?`,
      )
      .all(botId, normalizedMember) as Array<{ thread_id: string; last_read_at: string }>;

    for (const row of rows) {
      result.set(row.thread_id, row.last_read_at);
    }
    return result;
  }

  getThread(threadId: string): BotThreadSummary | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
                created_at, last_activity_at, archived_at, archived_reason,
                last_turn_stop_kind, last_turn_completed_at, last_turn_asks_user
         FROM bot_threads
         WHERE thread_id = ?`,
      )
      .get(threadId) as BotThreadRow | undefined;
    return row ? mapBotThreadRow(row) : null;
  }

  getThreadByAgentId(agentId: string): BotThreadSummary | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
                created_at, last_activity_at, archived_at, archived_reason,
                last_turn_stop_kind, last_turn_completed_at, last_turn_asks_user
         FROM bot_threads
         WHERE agent_id = ?`,
      )
      .get(agentId) as BotThreadRow | undefined;
    return row ? mapBotThreadRow(row) : null;
  }

  renameThread(threadId: string, title: string): BotThreadSummary | null {
    if (this.closed) return null;
    const trimmed = title.trim();
    if (!trimmed) return null;
    this.db
      .prepare(`UPDATE bot_threads SET title = ? WHERE thread_id = ?`)
      .run(trimmed.slice(0, 120), threadId);
    return this.getThread(threadId);
  }

  setThreadArchived(
    threadId: string,
    archived: boolean,
    reason: "user" | "paseo_archived" = "user",
    timestamp: string = new Date().toISOString(),
  ): BotThreadSummary | null {
    if (this.closed) return null;
    if (archived) {
      this.db
        .prepare(
          `UPDATE bot_threads
           SET archived_at = ?, archived_reason = ?, is_primary = 0
           WHERE thread_id = ?`,
        )
        .run(timestamp, reason, threadId);
    } else {
      this.db
        .prepare(
          `UPDATE bot_threads
           SET archived_at = NULL, archived_reason = NULL, last_activity_at = ?
           WHERE thread_id = ?`,
        )
        .run(timestamp, threadId);
    }
    return this.getThread(threadId);
  }

  markThreadArchivedByAgentId(
    agentId: string,
    archivedAt: string = new Date().toISOString(),
  ): BotThreadSummary | null {
    if (this.closed) return null;
    const existing = this.getThreadByAgentId(agentId);
    if (!existing) return null;
    if (existing.archivedAt && existing.archivedReason === "paseo_archived") {
      return existing;
    }
    return this.setThreadArchived(
      existing.threadId,
      true,
      "paseo_archived",
      existing.archivedAt ?? archivedAt,
    );
  }

  promotePrimaryThread(botId: string, threadId: string): void {
    if (this.closed) return;
    this.db
      .prepare(
        `UPDATE bot_threads
         SET is_primary = CASE WHEN thread_id = ? THEN 1 ELSE 0 END
         WHERE bot_id = ?`,
      )
      .run(threadId, botId);
  }

  listThreads(botId: string, options?: { includeArchived?: boolean }): BotThreadSummary[] {
    if (this.closed) return [];
    const includeArchived = options?.includeArchived === true;
    const rows = includeArchived
      ? (this.db
          .prepare(
            `SELECT thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
                    created_at, last_activity_at, archived_at, archived_reason,
                    last_turn_stop_kind, last_turn_completed_at, last_turn_asks_user
             FROM bot_threads
             WHERE bot_id = ?
             ORDER BY (archived_at IS NOT NULL) ASC, is_primary DESC, COALESCE(archived_at, last_activity_at) DESC`,
          )
          .all(botId) as unknown as BotThreadRow[])
      : (this.db
          .prepare(
            `SELECT thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
                    created_at, last_activity_at, archived_at, archived_reason,
                    last_turn_stop_kind, last_turn_completed_at, last_turn_asks_user
             FROM bot_threads
             WHERE bot_id = ? AND archived_at IS NULL
             ORDER BY is_primary DESC, last_activity_at DESC`,
          )
          .all(botId) as unknown as BotThreadRow[]);

    return rows.map(mapBotThreadRow);
  }

  listArchivedThreads(botId: string): BotThreadSummary[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
                created_at, last_activity_at, archived_at, archived_reason,
                last_turn_stop_kind, last_turn_completed_at, last_turn_asks_user
         FROM bot_threads
         WHERE bot_id = ? AND archived_at IS NOT NULL
         ORDER BY archived_at DESC, last_activity_at DESC`,
      )
      .all(botId) as unknown as BotThreadRow[];
    return rows.map(mapBotThreadRow);
  }

  deleteBotData(botId: string): void {
    if (this.closed) return;
    this.db
      .prepare(
        `DELETE FROM bot_thread_reads
         WHERE thread_id IN (SELECT thread_id FROM bot_threads WHERE bot_id = ?)`,
      )
      .run(botId);
    this.db.prepare(`DELETE FROM bot_threads WHERE bot_id = ?`).run(botId);
    this.db.prepare(`DELETE FROM bot_memory_docs WHERE bot_id = ?`).run(botId);
    this.db.prepare(`DELETE FROM bot_trigger_runs WHERE bot_id = ?`).run(botId);
    this.db.prepare(`DELETE FROM bot_evolution_proposals WHERE bot_id = ?`).run(botId);
    this.db.prepare(`DELETE FROM bot_delegations WHERE bot_id = ?`).run(botId);
    this.db.prepare(`DELETE FROM bot_dispatches WHERE source_bot_id = ?`).run(botId);
    if (this.ftsEnabled) {
      this.db.prepare(`DELETE FROM bot_memory_fts WHERE bot_id = ?`).run(botId);
    }
  }

  private mapBotDispatchRow(row: Record<string, unknown>): BotDispatchRecord {
    const actionRaw = String(row.action ?? "send");
    const statusRaw = String(row.status ?? "running");
    const status: BotDispatchStatus =
      statusRaw === "completed" ||
      statusRaw === "failed" ||
      statusRaw === "aborted" ||
      statusRaw === "closed"
        ? statusRaw
        : "running";
    return {
      dispatchId: String(row.dispatch_id ?? ""),
      sourceBotId: String(row.source_bot_id ?? ""),
      sourceThreadId: typeof row.source_thread_id === "string" ? row.source_thread_id : null,
      targetAgentId: String(row.target_agent_id ?? ""),
      workspaceId: typeof row.workspace_id === "string" ? row.workspace_id : null,
      action: actionRaw === "create" ? "create" : "send",
      status,
      notifyOnComplete: Number(row.notify_on_complete ?? 1) === 1,
      callbackDelivered: Number(row.callback_delivered ?? 0) === 1,
      promptPreview: typeof row.prompt_preview === "string" ? row.prompt_preview : "",
      resultSummary: typeof row.result_summary === "string" ? row.result_summary : null,
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
      completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
    };
  }

  createBotDispatch(input: {
    dispatchId?: string;
    sourceBotId: string;
    sourceThreadId?: string | null;
    targetAgentId: string;
    workspaceId?: string | null;
    action: "send" | "create";
    notifyOnComplete?: boolean;
    promptPreview?: string;
    createdAt?: string;
  }): BotDispatchRecord {
    const nowIso = input.createdAt?.trim() || new Date().toISOString();
    const dispatchId =
      input.dispatchId?.trim() ||
      `dsp_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const record: BotDispatchRecord = {
      dispatchId,
      sourceBotId: input.sourceBotId,
      sourceThreadId: input.sourceThreadId?.trim() || null,
      targetAgentId: input.targetAgentId,
      workspaceId: input.workspaceId?.trim() || null,
      action: input.action,
      status: "running",
      notifyOnComplete: input.notifyOnComplete !== false,
      callbackDelivered: false,
      promptPreview: (input.promptPreview ?? "").trim().slice(0, 240),
      resultSummary: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
    };
    if (this.closed) {
      return record;
    }
    this.db
      .prepare(
        `INSERT INTO bot_dispatches (
           dispatch_id, source_bot_id, source_thread_id, target_agent_id,
           workspace_id, action, status, notify_on_complete, callback_delivered,
           prompt_preview, result_summary, created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, NULL)`,
      )
      .run(
        record.dispatchId,
        record.sourceBotId,
        record.sourceThreadId,
        record.targetAgentId,
        record.workspaceId,
        record.action,
        record.status,
        record.notifyOnComplete ? 1 : 0,
        record.promptPreview,
        record.createdAt,
        record.updatedAt,
      );
    return this.getBotDispatch(record.dispatchId) ?? record;
  }

  getBotDispatch(dispatchId: string): BotDispatchRecord | null {
    if (this.closed || !dispatchId.trim()) return null;
    const row = this.db
      .prepare(`SELECT * FROM bot_dispatches WHERE dispatch_id = ?`)
      .get(dispatchId.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapBotDispatchRow(row) : null;
  }

  listActiveDispatchesByTargetAgentId(targetAgentId: string): BotDispatchRecord[] {
    if (this.closed || !targetAgentId.trim()) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM bot_dispatches
         WHERE target_agent_id = ? AND status = 'running'
         ORDER BY created_at ASC`,
      )
      .all(targetAgentId.trim()) as Record<string, unknown>[];
    return rows.map((row) => this.mapBotDispatchRow(row));
  }

  updateBotDispatchStatus(
    dispatchId: string,
    patch: {
      status?: BotDispatchStatus;
      resultSummary?: string | null;
      updatedAt?: string;
      completedAt?: string | null;
    },
  ): BotDispatchRecord | null {
    if (this.closed || !dispatchId.trim()) return null;
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.resultSummary !== undefined) {
      sets.push("result_summary = ?");
      args.push(patch.resultSummary ? patch.resultSummary.slice(0, 2000) : null);
    }
    if (patch.completedAt !== undefined) {
      sets.push("completed_at = ?");
      args.push(patch.completedAt);
    }
    const updatedAt = patch.updatedAt?.trim() || new Date().toISOString();
    sets.push("updated_at = ?");
    args.push(updatedAt);
    args.push(dispatchId.trim());
    this.db
      .prepare(`UPDATE bot_dispatches SET ${sets.join(", ")} WHERE dispatch_id = ?`)
      .run(...args);
    return this.getBotDispatch(dispatchId);
  }

  claimBotDispatchDelivery(dispatchId: string, nowIso?: string): boolean {
    if (this.closed || !dispatchId.trim()) return false;
    const updatedAt = nowIso?.trim() || new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE bot_dispatches
         SET callback_delivered = 1, updated_at = ?
         WHERE dispatch_id = ? AND callback_delivered = 0`,
      )
      .run(updatedAt, dispatchId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  createEvolutionProposal(
    proposal: Omit<
      BotEvolutionProposal,
      "status" | "decisionNote" | "decidedByMemberId" | "decidedAt"
    >,
  ): BotEvolutionProposal {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    this.db
      .prepare(
        `INSERT INTO bot_evolution_proposals (
           proposal_id, bot_id, target, skill_id, title, rationale, proposed_markdown,
           status, decision_note, decided_by_member_id, created_at, decided_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL)`,
      )
      .run(
        proposal.proposalId,
        proposal.botId,
        proposal.target,
        proposal.skillId ?? null,
        proposal.title.slice(0, 120),
        proposal.rationale.slice(0, 2000),
        proposal.proposedMarkdown.slice(0, 65536),
        proposal.createdAt,
      );
    return this.getEvolutionProposal(proposal.proposalId)!;
  }

  getEvolutionProposal(proposalId: string): BotEvolutionProposal | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT proposal_id, bot_id, target, skill_id, title, rationale, proposed_markdown,
                status, decision_note, decided_by_member_id, created_at, decided_at
         FROM bot_evolution_proposals
         WHERE proposal_id = ?`,
      )
      .get(proposalId) as BotEvolutionRow | undefined;
    return row ? mapEvolutionRow(row) : null;
  }

  countPendingEvolutionProposals(botId: string): number {
    if (this.closed) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM bot_evolution_proposals WHERE bot_id = ? AND status = 'pending'`,
      )
      .get(botId) as { cnt?: number | null } | undefined;
    return Number(row?.cnt) || 0;
  }

  listEvolutionProposals(
    botId: string,
    options?: { status?: BotEvolutionStatus; limit?: number },
  ): BotEvolutionProposal[] {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 30)));
    const rows = options?.status
      ? (this.db
          .prepare(
            `SELECT proposal_id, bot_id, target, skill_id, title, rationale, proposed_markdown,
                    status, decision_note, decided_by_member_id, created_at, decided_at
             FROM bot_evolution_proposals
             WHERE bot_id = ? AND status = ?
             ORDER BY created_at DESC
             LIMIT ?`,
          )
          .all(botId, options.status, bounded) as unknown as BotEvolutionRow[])
      : (this.db
          .prepare(
            `SELECT proposal_id, bot_id, target, skill_id, title, rationale, proposed_markdown,
                    status, decision_note, decided_by_member_id, created_at, decided_at
             FROM bot_evolution_proposals
             WHERE bot_id = ?
             ORDER BY (status = 'pending') DESC, created_at DESC
             LIMIT ?`,
          )
          .all(botId, bounded) as unknown as BotEvolutionRow[]);
    return rows.map(mapEvolutionRow);
  }

  resolveEvolutionProposal(params: {
    proposalId: string;
    status: "accepted" | "rejected";
    decidedByMemberId: string;
    decisionNote?: string | null;
    decidedAt?: string;
  }): BotEvolutionProposal | null {
    if (this.closed) return null;
    const decidedAt = params.decidedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE bot_evolution_proposals
         SET status = ?, decided_by_member_id = ?, decision_note = ?, decided_at = ?
         WHERE proposal_id = ? AND status = 'pending'`,
      )
      .run(
        params.status,
        params.decidedByMemberId,
        params.decisionNote?.trim() || null,
        decidedAt,
        params.proposalId,
      );
    return this.getEvolutionProposal(params.proposalId);
  }

  appendLearnedPreferenceIfNovel(
    botId: string,
    noteLine: string,
    dateIso: string = new Date().toISOString().slice(0, 10),
  ): { appended: boolean; relPath: string } {
    const clean = noteLine.replace(/\s+/g, " ").trim();
    const ym = dateIso.slice(0, 7);
    const relPath = normalizeArchiveMemoryRelPath(`memory/learned-${ym}.md`);
    if (!clean) {
      return { appended: false, relPath };
    }
    const core = this.botStore.readCoreMemory(botId).content;
    const existingArchive = this.botStore.readArchiveMemory(botId, relPath)?.content ?? "";
    const normalizedNeedle = clean.toLowerCase();
    if (
      core.toLowerCase().includes(normalizedNeedle) ||
      existingArchive.toLowerCase().includes(normalizedNeedle)
    ) {
      return { appended: false, relPath };
    }
    const entryLine = `- [${dateIso}] ${clean}`;
    const nextContent =
      existingArchive.trim().length > 0
        ? `${existingArchive.trimEnd()}\n${entryLine}\n`
        : `# Learned User Preferences (${ym})\n\n${entryLine}\n`;
    const saved = this.botStore.writeArchiveMemory(botId, relPath, nextContent);
    this.indexMemoryDoc(botId, saved.relPath, nextContent, saved.updatedAt);
    return { appended: true, relPath: saved.relPath };
  }

  recordTriggerRun(record: BotTriggerRunRecord): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT INTO bot_trigger_runs (
           run_id, bot_id, source, trigger_id, status, summary, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.runId,
        record.botId,
        record.source,
        record.triggerId ?? null,
        record.status,
        record.summary.slice(0, 400),
        record.createdAt,
      );

    this.db
      .prepare(
        `DELETE FROM bot_trigger_runs
         WHERE bot_id = ? AND run_id NOT IN (
           SELECT run_id FROM bot_trigger_runs
           WHERE bot_id = ?
           ORDER BY created_at DESC
           LIMIT 200
         )`,
      )
      .run(record.botId, record.botId);
  }

  listTriggerRuns(botId: string, limit = 25): BotTriggerRunRecord[] {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT run_id, bot_id, source, trigger_id, status, summary, created_at
         FROM bot_trigger_runs
         WHERE bot_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(botId, bounded) as Array<{
      run_id: string;
      bot_id: string;
      source: string;
      trigger_id: string | null;
      status: string;
      summary: string;
      created_at: string;
    }>;

    return rows.map((row) => ({
      runId: row.run_id,
      botId: row.bot_id,
      source: row.source as BotTriggerSource,
      triggerId: row.trigger_id,
      status: row.status as BotTriggerRunStatus,
      summary: row.summary,
      createdAt: row.created_at,
    }));
  }

  countAutoRunsSince(botId: string, sinceIso: string): number {
    if (this.closed) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM bot_trigger_runs
         WHERE bot_id = ?
           AND source IN ('schedule', 'event', 'delegation')
           AND status = 'queued'
           AND created_at >= ?`,
      )
      .get(botId, sinceIso) as { cnt?: number | null } | undefined;
    return Number(row?.cnt) || 0;
  }

  private mapDelegationRow(row: BotDelegationRow): BotDelegationRecord {
    let intent: BotDelegationIntent = "task";
    if (
      row.intent === "review_plan" ||
      row.intent === "review_changes" ||
      row.intent === "decision"
    ) {
      intent = row.intent;
    }
    let mode: BotDelegationMode = "auto";
    if (row.mode === "sync" || row.mode === "async") {
      mode = row.mode;
    }
    let status: BotDelegationStatus = "running";
    if (
      row.status === "waiting_permission" ||
      row.status === "needs_input" ||
      row.status === "completed" ||
      row.status === "failed" ||
      row.status === "canceled"
    ) {
      status = row.status;
    }
    let verdict: BotReviewVerdict | null = null;
    if (
      row.verdict === "approve" ||
      row.verdict === "revise" ||
      row.verdict === "escalate_to_user"
    ) {
      verdict = row.verdict;
    }
    return {
      delegationId: row.delegation_id,
      callerAgentId: row.caller_agent_id,
      callerWorkspaceId: row.caller_workspace_id,
      callerTitle: row.caller_title,
      botId: row.bot_id,
      botName: row.bot_name,
      botThreadId: row.bot_thread_id,
      botAgentId: row.bot_agent_id,
      actorMemberId: row.actor_member_id,
      taskSummary: row.task_summary,
      intent,
      mode,
      status,
      verdict,
      resultSummary: row.result_summary,
      callbackDelivered: row.callback_delivered === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  }

  createDelegation(record: BotDelegationRecord): BotDelegationRecord {
    if (this.closed) {
      throw new Error("BotMemoryStore is closed");
    }
    this.db
      .prepare(
        `INSERT INTO bot_delegations (
           delegation_id, caller_agent_id, caller_workspace_id, caller_title,
           bot_id, bot_name, bot_thread_id, bot_agent_id, actor_member_id,
           task_summary, intent, mode, status, verdict, result_summary, callback_delivered,
           created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.delegationId,
        record.callerAgentId,
        record.callerWorkspaceId ?? null,
        record.callerTitle ?? null,
        record.botId,
        record.botName,
        record.botThreadId,
        record.botAgentId,
        record.actorMemberId ?? null,
        record.taskSummary.slice(0, 1000),
        record.intent ?? "task",
        record.mode,
        record.status,
        record.verdict ?? null,
        record.resultSummary ?? null,
        record.callbackDelivered ? 1 : 0,
        record.createdAt,
        record.updatedAt,
        record.completedAt ?? null,
      );
    return this.getDelegation(record.delegationId)!;
  }

  getDelegation(delegationId: string): BotDelegationRecord | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE delegation_id = ?`,
      )
      .get(delegationId) as BotDelegationRow | undefined;
    return row ? this.mapDelegationRow(row) : null;
  }

  listDelegationsForCaller(callerAgentId: string, limit = 20): BotDelegationRecord[] {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE caller_agent_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(callerAgentId, bounded) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  listActiveDelegationsByBotAgentId(botAgentId: string): BotDelegationRecord[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE bot_agent_id = ?
           AND status IN ('running', 'waiting_permission', 'needs_input')
         ORDER BY CASE status
           WHEN 'running' THEN 0
           WHEN 'waiting_permission' THEN 1
           WHEN 'needs_input' THEN 2
           ELSE 3
         END ASC, created_at ASC`,
      )
      .all(botAgentId) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  getOldestActiveDelegationByBotAgentId(botAgentId: string): BotDelegationRecord | null {
    return this.listActiveDelegationsByBotAgentId(botAgentId)[0] ?? null;
  }

  listActiveDelegationsForBot(botId: string): BotDelegationRecord[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT ${DELEGATION_SELECT_COLS}
         FROM bot_delegations
         WHERE bot_id = ?
           AND status IN ('running', 'waiting_permission', 'needs_input')
         ORDER BY created_at ASC`,
      )
      .all(botId) as BotDelegationRow[];
    return rows.map((row) => this.mapDelegationRow(row));
  }

  updateDelegationStatus(
    delegationId: string,
    patch: {
      status: BotDelegationStatus;
      verdict?: BotReviewVerdict | null;
      resultSummary?: string | null;
      completedAt?: string | null;
      updatedAt?: string;
    },
  ): BotDelegationRecord | null {
    if (this.closed) return null;
    const updatedAt = patch.updatedAt ?? new Date().toISOString();
    const sets: string[] = ["status = ?", "updated_at = ?"];
    const args: Array<string | null> = [patch.status, updatedAt];
    if (patch.verdict !== undefined) {
      sets.push("verdict = ?");
      args.push(patch.verdict);
    }
    if (patch.resultSummary !== undefined) {
      sets.push("result_summary = ?");
      args.push(patch.resultSummary);
    }
    if (patch.completedAt !== undefined) {
      sets.push("completed_at = ?");
      args.push(patch.completedAt);
    }
    args.push(delegationId);
    this.db
      .prepare(`UPDATE bot_delegations SET ${sets.join(", ")} WHERE delegation_id = ?`)
      .run(...args);
    return this.getDelegation(delegationId);
  }

  claimDelegationDelivery(
    delegationId: string,
    updatedAt: string = new Date().toISOString(),
  ): boolean {
    if (this.closed) return false;
    const res = this.db
      .prepare(
        `UPDATE bot_delegations
         SET callback_delivered = 1, updated_at = ?
         WHERE delegation_id = ? AND callback_delivered = 0`,
      )
      .run(updatedAt, delegationId);
    return Number(res.changes) > 0;
  }

  getLastTriggerRunAt(botId: string, triggerId: string): string | null {
    if (this.closed) return null;
    const row = this.db
      .prepare(
        `SELECT created_at
         FROM bot_trigger_runs
         WHERE bot_id = ? AND trigger_id = ? AND status = 'queued'
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(botId, triggerId) as { created_at?: string | null } | undefined;
    return typeof row?.created_at === "string" ? row.created_at : null;
  }

  indexMemoryDoc(botId: string, relPath: string, content: string, updatedAt: string): void {
    if (this.closed) return;
    const bytes = Buffer.byteLength(content, "utf8");
    this.db
      .prepare(
        `INSERT INTO bot_memory_docs (bot_id, rel_path, content, bytes, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(bot_id, rel_path) DO UPDATE SET
           content = excluded.content,
           bytes = excluded.bytes,
           updated_at = excluded.updated_at`,
      )
      .run(botId, relPath, content, bytes, updatedAt);

    if (this.ftsEnabled) {
      this.db
        .prepare(`DELETE FROM bot_memory_fts WHERE bot_id = ? AND rel_path = ?`)
        .run(botId, relPath);
      this.db
        .prepare(`INSERT INTO bot_memory_fts (bot_id, rel_path, content) VALUES (?, ?, ?)`)
        .run(botId, relPath, content);
    }
  }

  removeMemoryDoc(botId: string, relPath: string): void {
    if (this.closed) return;
    this.db
      .prepare(`DELETE FROM bot_memory_docs WHERE bot_id = ? AND rel_path = ?`)
      .run(botId, relPath);
    if (this.ftsEnabled) {
      this.db
        .prepare(`DELETE FROM bot_memory_fts WHERE bot_id = ? AND rel_path = ?`)
        .run(botId, relPath);
    }
  }

  syncBotMemoryIndex(botId: string): void {
    if (this.closed) return;
    const existingRows = this.db
      .prepare(`SELECT rel_path FROM bot_memory_docs WHERE bot_id = ?`)
      .all(botId) as Array<{ rel_path: string }>;
    const seen = new Set<string>();

    const core = this.botStore.readCoreMemory(botId);
    if (core.content.length > 0) {
      this.indexMemoryDoc(botId, "MEMORY.md", core.content, core.updatedAt);
      seen.add("MEMORY.md");
    }

    const archives = this.botStore.listArchiveMemories(botId);
    for (const doc of archives) {
      const loaded = this.botStore.readArchiveMemory(botId, doc.relPath);
      if (loaded) {
        this.indexMemoryDoc(botId, loaded.relPath, loaded.content, loaded.updatedAt);
        seen.add(loaded.relPath);
      }
    }

    for (const row of existingRows) {
      if (!seen.has(row.rel_path)) {
        this.removeMemoryDoc(botId, row.rel_path);
      }
    }
  }

  searchMemory(botId: string, query: string, limit = 20): BotMemorySearchHit[] {
    if (this.closed) return [];
    this.syncBotMemoryIndex(botId);
    const trimmedQuery = query.trim();
    const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)));

    if (!trimmedQuery) {
      const rows = this.db
        .prepare(
          `SELECT rel_path, content, bytes, updated_at
           FROM bot_memory_docs
           WHERE bot_id = ?
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(botId, boundedLimit) as Array<{
        rel_path: string;
        content: string;
        bytes: number;
        updated_at: string;
      }>;
      return rows.map((row) => ({
        relPath: row.rel_path,
        snippet: buildSnippet(row.content, ""),
        updatedAt: row.updated_at,
        bytes: row.bytes,
      }));
    }

    if (this.ftsEnabled) {
      const ftsQuery = buildSafeFtsMatchQuery(trimmedQuery);
      if (ftsQuery) {
        try {
          const rows = this.db
            .prepare(
              `SELECT d.rel_path, d.content, d.bytes, d.updated_at
               FROM bot_memory_fts f
               JOIN bot_memory_docs d
                 ON d.bot_id = f.bot_id AND d.rel_path = f.rel_path
               WHERE f.bot_id = ? AND bot_memory_fts MATCH ?
               ORDER BY bm25(bot_memory_fts)
               LIMIT ?`,
            )
            .all(botId, ftsQuery, boundedLimit) as Array<{
            rel_path: string;
            content: string;
            bytes: number;
            updated_at: string;
          }>;
          return rows.map((row) => ({
            relPath: row.rel_path,
            snippet: buildSnippet(row.content, trimmedQuery),
            updatedAt: row.updated_at,
            bytes: row.bytes,
          }));
        } catch {
          // Fall back to LIKE query below if FTS match expression fails
        }
      }
    }

    const pattern = `%${trimmedQuery}%`;
    const rows = this.db
      .prepare(
        `SELECT rel_path, content, bytes, updated_at
         FROM bot_memory_docs
         WHERE bot_id = ? AND (content LIKE ? OR rel_path LIKE ?)
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(botId, pattern, pattern, boundedLimit) as Array<{
      rel_path: string;
      content: string;
      bytes: number;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      relPath: row.rel_path,
      snippet: buildSnippet(row.content, trimmedQuery),
      updatedAt: row.updated_at,
      bytes: row.bytes,
    }));
  }

  createBotMemoryTools(botId: string, memoryPolicy: BotMemoryPolicy): AgentToolDefinition[] {
    if (memoryPolicy.mode === "mcp") {
      return [];
    }

    const readTool = defineAgentTool({
      name: "bot_memory_read",
      title: "Read Bot Memory",
      description: "Read the bot's core MEMORY.md or an archived markdown file under memory/*.md.",
      input: z.object({
        relPath: z
          .string()
          .trim()
          .optional()
          .describe(
            "Relative path such as 'MEMORY.md' or 'memory/runbook.md'. Defaults to MEMORY.md.",
          ),
      }),
      execute: ({ relPath }) => {
        const target = relPath?.trim() || "MEMORY.md";
        if (target === "MEMORY.md") {
          const core = this.botStore.readCoreMemory(botId);
          return {
            text: core.content || "(MEMORY.md is currently empty)",
            structuredContent: {
              relPath: "MEMORY.md",
              bytes: core.bytes,
              updatedAt: core.updatedAt,
              content: core.content,
            },
          };
        }
        const doc = this.botStore.readArchiveMemory(botId, target);
        if (!doc) {
          return {
            isError: true,
            text: `Memory file not found: ${target}`,
          };
        }
        return {
          text: doc.content,
          structuredContent: doc,
        };
      },
    });

    const writeTool = defineAgentTool({
      name: "bot_memory_write",
      title: "Write Bot Memory",
      description:
        "Persist durable facts to MEMORY.md (core memory) or detailed notes under memory/<topic>.md.",
      input: z.object({
        target: z.enum(["core", "archive"]).default("archive"),
        relPath: z
          .string()
          .trim()
          .optional()
          .describe("Required when target is 'archive', e.g. 'memory/2026-12-15.md'."),
        mode: z.enum(["append", "replace"]).default("append"),
        content: z.string().min(1).max(65536),
      }),
      execute: ({ target, relPath, mode, content }) => {
        if (target === "core") {
          const existing = mode === "append" ? this.botStore.readCoreMemory(botId).content : "";
          const nextContent =
            existing.trim().length > 0
              ? `${existing.trimEnd()}\n\n${content.trim()}\n`
              : `${content.trim()}\n`;
          const saved = this.botStore.writeCoreMemory(
            botId,
            nextContent,
            memoryPolicy.coreMemoryMaxBytes,
          );
          this.indexMemoryDoc(botId, "MEMORY.md", nextContent, saved.updatedAt);
          return {
            text: `Updated MEMORY.md (${saved.bytes} bytes).`,
            structuredContent: { relPath: "MEMORY.md", ...saved },
          };
        }

        const targetPath = normalizeArchiveMemoryRelPath(
          relPath?.trim() || `memory/${new Date().toISOString().slice(0, 10)}.md`,
        );
        const existing =
          mode === "append"
            ? (this.botStore.readArchiveMemory(botId, targetPath)?.content ?? "")
            : "";
        const nextContent =
          existing.trim().length > 0
            ? `${existing.trimEnd()}\n\n${content.trim()}\n`
            : `${content.trim()}\n`;
        const saved = this.botStore.writeArchiveMemory(botId, targetPath, nextContent);
        this.indexMemoryDoc(botId, saved.relPath, nextContent, saved.updatedAt);
        return {
          text: `Saved ${saved.relPath} (${saved.bytes} bytes).`,
          structuredContent: saved,
        };
      },
    });

    const searchTool = defineAgentTool({
      name: "bot_memory_search",
      title: "Search Bot Memory",
      description:
        "Search the bot's local MEMORY.md and archived memory/*.md files using SQLite full-text search.",
      input: z.object({
        query: z.string().trim().min(1).max(256),
        limit: z.number().int().min(1).max(30).default(10),
      }),
      execute: ({ query, limit }) => {
        const hits = this.searchMemory(botId, query, limit);
        if (hits.length === 0) {
          return {
            text: `No local memory hits for "${query}".`,
            structuredContent: { hits: [] },
          };
        }
        const summary = hits
          .map((hit, idx) => `${idx + 1}. [${hit.relPath}] ${hit.snippet}`)
          .join("\n");
        return {
          text: summary,
          structuredContent: { hits },
        };
      },
    });

    return [readTool, writeTool, searchTool];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;

    try {
      this.db.close();
    } catch {
      // Ignore close errors during shutdown
    }
  }
}

export function buildBotPromptInstructions(params: {
  bot: BotDefinition;
  soulMarkdown: string;
  coreMemoryMarkdown: string;
  externalMemoryMcpNames: readonly string[];
  attachedMcpServers?: readonly BotAttachedMcpSummary[];
  skillsPromptBlock?: string | null;
  guardrailPromptBlock?: string | null;
}): string {
  const {
    bot,
    soulMarkdown,
    coreMemoryMarkdown,
    externalMemoryMcpNames,
    attachedMcpServers,
    skillsPromptBlock,
    guardrailPromptBlock,
  } = params;
  const sections: string[] = [];

  let scopeLine = `Scope: personal (@${bot.ownerMemberId})`;
  if (bot.scope === "team") {
    scopeLine = bot.teamSlug ? `Scope: team (${bot.teamSlug})` : "Scope: team (host-wide)";
  }

  sections.push(
    [
      `[Team Collab Bot Identity]`,
      `Bot ID: ${bot.id}`,
      `Name: ${bot.name}`,
      scopeLine,
      ...(bot.scope === "team"
        ? [
            "Team conversation convention: user messages may be prefixed with [from @memberId]; acknowledge the specific teammate and keep responses concise and shared-friendly.",
          ]
        : []),
    ].join("\n"),
  );

  const trimmedSoul = soulMarkdown.trim();
  if (trimmedSoul) {
    sections.push(`[Bot Soul]\n${trimmedSoul}`);
  }

  if (skillsPromptBlock && skillsPromptBlock.trim()) {
    sections.push(skillsPromptBlock.trim());
  }

  if (guardrailPromptBlock && guardrailPromptBlock.trim()) {
    sections.push(guardrailPromptBlock.trim());
  }

  sections.push(
    [
      "[Bot Tooling Conventions]",
      "- Recurring schedules/cron/reminders: ALWAYS use bot_manage_schedule (when available) instead of Paseo create_heartbeat/create_schedule so schedules run in isolated threads, stay visible in Bot Workbench, and obey budget, quiet-hours, and rate-limit guardrails.",
      "- Credentials hygiene: NEVER print plaintext passwords, temporary/initial passwords, API keys, tokens, or SSH private keys in replies or summaries; instruct the user to set/reset credentials out-of-band or via a protected file/admin UI.",
      "- Workspaces & ownership: ALWAYS use bot_create_workspace / bot_assign_workspace / bot_handoff_workspace (when enabled) instead of manually writing team-collab.* metadata.",
      "- Cross-session learning: Use bot_recent_work_digest (when available) to review recent user-agent Q&A, repeated corrections/failures, and permission patterns within your permitted scope.",
      "- Evolution proposals: NEVER expect direct writes to SOUL.md or private SKILL.md; submit rule/skill improvements via bot_propose_evolution for user approval (MEMORY.md and memory/*.md may be merged/deduplicated via bot_memory_write within coreMemoryMaxBytes).",
      "- MCP discovery: Check attached MCP server tools and any MCP aliases noted in SOUL.md or MEMORY.md before scanning host config files.",
    ].join("\n"),
  );

  if (attachedMcpServers && attachedMcpServers.length > 0) {
    const cleanOneLine = (val: string) => val.replace(/[\r\n]+/g, " ").trim();
    const serverLines = attachedMcpServers.map((srv) => {
      const id = cleanOneLine(srv.id);
      const name = cleanOneLine(srv.name);
      return `- ${id} (name: ${name}, role: ${srv.role}, ${srv.transport}${srv.endpointHint ? `: ${srv.endpointHint}` : ""})`;
    });
    sections.push(
      [
        "[Attached MCP Servers]",
        "The following MCP servers are attached to this bot (call their tools directly instead of scanning host config files):",
        ...serverLines,
      ].join("\n"),
    );
  }

  const mode = bot.memoryPolicy.mode;
  if (mode === "mcp") {
    const mcpHint =
      externalMemoryMcpNames.length > 0
        ? `Use your attached external Memory MCP server(s): ${externalMemoryMcpNames.join(", ")}.`
        : "Memory mode is set to external MCP, though no external Memory MCP server is currently attached.";
    sections.push(`[Memory Policy: External MCP]\n${mcpHint}`);
  } else {
    const trimmedCore = coreMemoryMarkdown.trim();
    const maxBytes = bot.memoryPolicy.coreMemoryMaxBytes;
    const truncatedCore =
      Buffer.byteLength(trimmedCore, "utf8") > maxBytes
        ? `${Buffer.from(trimmedCore, "utf8").subarray(0, maxBytes).toString("utf8")}\n...(truncated)`
        : trimmedCore;

    const autoExtractLine = bot.memoryPolicy.autoExtractMemory
      ? "Auto-extract is enabled: whenever the user states a durable rule, preference, or correction, proactively merge and deduplicate it into MEMORY.md (mode='replace' within byte budget) or memory/learned-YYYY-MM.md."
      : null;

    const localNotes = [
      mode === "hybrid"
        ? `[Memory Policy: Hybrid (Local Files + External MCP)]`
        : `[Memory Policy: Local Files + SQLite FTS]`,
      mode === "hybrid" && externalMemoryMcpNames.length > 0
        ? `Use local tools (bot_memory_read/write/search) for curated core rules (MEMORY.md) and dated/topic notes (memory/*.md), and use external Memory MCP server(s) (${externalMemoryMcpNames.join(", ")}) for cross-session semantic recall without duplicating identical entries.`
        : "Use bot_memory_read, bot_memory_write, and bot_memory_search to persist durable conventions in MEMORY.md and detailed notes under memory/*.md.",
      ...(autoExtractLine ? [autoExtractLine] : []),
      truncatedCore
        ? `## Core Memory (MEMORY.md)\n${truncatedCore}`
        : "## Core Memory (MEMORY.md)\n(empty)",
    ];
    sections.push(localNotes.join("\n"));
  }

  return sections.join("\n\n");
}
